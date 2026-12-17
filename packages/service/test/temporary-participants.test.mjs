import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createMemoryPersonModel,
  SCHEMA_VERSION,
  searchPersonLexical,
} from '@suzu-memory/core';
import { listNonHostPersonEntityIdsForMemories } from '../../core/src/person-projection.mjs';
import { closeRetrievalWorkers } from '@suzu-memory/retriever';
import { naturalDecayAdjustment, normalizeNaturalDecayOptions } from '../../retriever/src/natural-decay.mjs';
import { createMemorySearchSession, createMemoryService, importDatabaseAsAgent } from '../src/index.mjs';
import { resolveIngestionReviewInput } from '../src/review-console.mjs';

const OWNER = 'studio-events';
const AGENT_ID = 'agent-lingyin';
const USER_ID = 'user-chengyan';
const PEER_ID = 'agent-guyan';
const PEER2_ID = 'agent-shenyou';
const BASE_AT = '2026-10-12T08:00:00.000Z';

function makeService(t, defaults = {}, agentId = AGENT_ID) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-temp-participants-'));
  t.after(async () => {
    await closeRetrievalWorkers();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });
  const options = {
    dataRoot,
    agentId,
    defaults: {
      memoryOwner: '铃音',
      companionId: agentId,
      primaryUserId: USER_ID,
      userName: '程砚',
      retrieval: { timeZone: 'Asia/Shanghai' },
      ...defaults,
    },
  };
  const service = createMemoryService(options);
  t.after(() => service.close());
  return { dataRoot, options, service };
}

function v1Scope(upper = 100, agentId = AGENT_ID, owner = OWNER) {
  return { version: 1, owner, agentId, eventUpperBound: upper, clears: [] };
}

function makeSpaceEvent(seq, {
  eventId = `evt-${seq}`,
  spaceId = 'stage-hall',
  sender,
  participants,
  text,
  occurredAt,
  knownAt,
  sourceTimeKnown,
  sourceTimePrecision,
  recordedAt,
  agentId = AGENT_ID,
  owner = OWNER,
}) {
  const resolvedOccurredAt = sourceTimeKnown === false || sourceTimePrecision === 'none'
    ? undefined
    : (occurredAt === undefined ? new Date(Date.parse(BASE_AT) + seq * 60_000).toISOString() : occurredAt);
  return {
    ...(resolvedOccurredAt !== undefined ? { occurredAt: resolvedOccurredAt } : {}),
    ...(knownAt !== undefined ? { knownAt } : {}),
    ...(sourceTimeKnown !== undefined ? { sourceTimeKnown } : {}),
    ...(sourceTimePrecision !== undefined ? { sourceTimePrecision } : {}),
    ...(recordedAt !== undefined ? { recordedAt } : {}),
    content: { text },
    source: {
      version: 1,
      owner,
      recipientAgentId: agentId,
      eventId,
      commitSequence: seq,
      spaceId,
      eventType: 'conversation.turn',
      sender,
      topology: {
        kind: 'space',
        spaceKind: 'shared',
        participants,
      },
    },
  };
}

function makeDmEvent(seq, {
  eventId = `dm-${seq}`,
  spaceId = 'dm-room',
  sender,
  participants,
  text,
  occurredAt = new Date(Date.parse(BASE_AT) + seq * 60_000).toISOString(),
  agentId = AGENT_ID,
  owner = OWNER,
}) {
  return {
    occurredAt,
    content: { text },
    source: {
      version: 1,
      owner,
      recipientAgentId: agentId,
      eventId,
      commitSequence: seq,
      spaceId,
      eventType: 'conversation.turn',
      sender,
      topology: {
        kind: 'direct-user-agent-dm',
        participants,
      },
    },
  };
}

function parsePeopleTable(input, language = 'zh') {
  const header = language === 'en' ? /【People】\r?\n([^\r\n]+)/u : /【人物表】\r?\n([^\r\n]+)/u;
  const match = header.exec(input);
  assert.ok(match, `Missing people table in input:\n${input.slice(0, 400)}`);
  return JSON.parse(match[1]).people;
}

function findPersonRef(people, label) {
  return Object.entries(people).find(([, labels]) => Array.isArray(labels) && labels.includes(label))?.[0] || '';
}

function makeDraft(overrides = {}) {
  return {
    category: 'event',
    target: null,
    key: '',
    title: '彩排记录',
    content: '顾言确认周五排练时间。',
    subject: { ref: 'P1' },
    actors: [],
    reality: 'real',
    evidenceMode: 'explicit',
    temporalState: 'historical',
    revisionAction: 'add',
    time: null,
    confidence: 0.92,
    importance: 0.6,
    evidence: ['M0001'],
    ...overrides,
  };
}

function makeRepairDraft(overrides = {}) {
  const { evidence, ...rest } = makeDraft(overrides);
  return { ...rest, sourceRefs: overrides.sourceRefs || evidence };
}
function makeTriggerRepairDraft(subjectRef) {
  // Invalid confidence (> 1) triggers draft-mode repair (mode = 'drafts') cleanly
  return makeDraft({
    title: '触发草稿修复',
    content: '故意构造超范围置信度以进入草稿修复。',
    subject: { ref: subjectRef },
    confidence: 2,
    evidence: ['M0001'],
  });
}

test('entry validation, fixed-identity normalization with diagnostics, replay idempotency, import, and v2 experience upgrade', async t => {
  const defaultFixture = makeService(t, { primaryUserId: undefined, userName: '程砚' });
  assert.equal(defaultFixture.service.companionIdentity().primaryUserId, 'user');

  // Invalid temporary types & conflicting duplicate participant entries reject with EVENT_SOURCE_TOPOLOGY_INVALID
  for (const badTemp of ['true', 1, null, {}]) {
    assert.throws(() => defaultFixture.service.appendEventSources({
      scope: v1Scope(),
      events: [makeSpaceEvent(1, {
        sender: { kind: 'agent', id: 'guest-bad', name: '许昭' },
        participants: [
          { kind: 'agent', id: AGENT_ID, name: '铃音' },
          { kind: 'agent', id: 'guest-bad', name: '许昭', temporary: badTemp },
        ],
        text: '非法类型测试。',
      })],
    }), { code: 'EVENT_SOURCE_TOPOLOGY_INVALID' });
  }

  assert.throws(() => defaultFixture.service.appendEventSources({
    scope: v1Scope(),
    events: [makeSpaceEvent(1, {
      sender: { kind: 'agent', id: 'guest-dup', name: '许昭' },
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'agent', id: 'guest-dup', name: '许昭', temporary: true },
        { kind: 'agent', id: 'guest-dup', name: '许昭', temporary: false },
      ],
      text: '冲突声明测试。',
    })],
  }), { code: 'EVENT_SOURCE_TOPOLOGY_INVALID' });

  // Recipient agent and default primary user ('user') mislabeled temporary: true normalize without throwing
  const normalizedRes = defaultFixture.service.appendEventSources({
    scope: v1Scope(),
    events: [
      makeSpaceEvent(1, {
        eventId: 'evt-mis-space',
        sender: { kind: 'agent', id: AGENT_ID, name: '铃音' },
        participants: [
          { kind: 'agent', id: AGENT_ID, name: '铃音', temporary: true },
          { kind: 'local-user', id: 'user', name: '程砚', temporary: true },
          { kind: 'local-user', id: 'guest-visitor', name: '许昭', temporary: true },
        ],
        text: '排练厅已经开门了。',
      }),
      makeDmEvent(2, {
        eventId: 'evt-mis-dm',
        spaceId: 'dm-primary',
        sender: { kind: 'local-user', id: 'user', name: '程砚' },
        participants: [
          { kind: 'local-user', id: 'user', name: '程砚', temporary: true },
          { kind: 'agent', id: AGENT_ID, name: '铃音', temporary: true },
        ],
        text: '今晚七点在青港集合。',
      }),
      makeSpaceEvent(3, {
        eventId: 'evt-omitted-vs-false',
        sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
        participants: [
          { kind: 'agent', id: AGENT_ID, name: '铃音' },
          { kind: 'agent', id: PEER_ID, name: '顾言' },
        ],
        text: '资料已经归档。',
      }),
    ],
  });
  assert.equal(normalizedRes.inserted, 3);
  assert.equal(normalizedRes.warnings?.length, 4);
  assert.deepEqual(
    normalizedRes.warnings.map(w => [w.eventId, w.participantKind, w.participantId, w.reason]),
    [
      ['evt-mis-space', 'agent', AGENT_ID, 'recipient-agent-cannot-be-temporary'],
      ['evt-mis-space', 'local-user', 'user', 'primary-user-cannot-be-temporary'],
      ['evt-mis-dm', 'local-user', 'user', 'primary-user-cannot-be-temporary'],
      ['evt-mis-dm', 'agent', AGENT_ID, 'recipient-agent-cannot-be-temporary'],
    ],
  );

  // Persistent diagnostics inspectable via listEventSourceInputs; normalized snapshot removes fixed-identity temporary flags
  const storedSpace = defaultFixture.service.listEventSourceInputs({
    owner: OWNER, spaceId: 'stage-hall', commitSequence: 1,
  }).items[0];
  assert.equal(storedSpace.metadata.eventSourceDiagnostics.warnings.length, 2);
  const storedParticipants = storedSpace.metadata.eventSource.topology.participants;
  assert.equal('temporary' in storedParticipants.find(p => p.id === AGENT_ID), false);
  assert.equal('temporary' in storedParticipants.find(p => p.id === 'user'), false);
  assert.equal(storedParticipants.find(p => p.id === 'guest-visitor').temporary, true);

  // Replay after upstream fixes mislabeled temporary flag reuses cleanly (no INPUT_EVENT_CONFLICT)
  const fixedReplay = defaultFixture.service.appendEventSources({
    scope: v1Scope(),
    events: [
      makeSpaceEvent(1, {
        eventId: 'evt-mis-space',
        sender: { kind: 'agent', id: AGENT_ID, name: '铃音' },
        participants: [
          { kind: 'agent', id: AGENT_ID, name: '铃音' },
          { kind: 'local-user', id: 'user', name: '程砚' },
          { kind: 'local-user', id: 'guest-visitor', name: '许昭', temporary: true },
        ],
        text: '排练厅已经开门了。',
      }),
      makeSpaceEvent(3, {
        eventId: 'evt-omitted-vs-false',
        sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
        participants: [
          { kind: 'agent', id: AGENT_ID, name: '铃音', temporary: false },
          { kind: 'agent', id: PEER_ID, name: '顾言', temporary: false },
        ],
        text: '资料已经归档。',
      }),
    ],
  });
  assert.equal(fixedReplay.inserted, 0);
  assert.equal(fixedReplay.reused, 2);
  assert.equal(fixedReplay.warnings, undefined);

  // Changing an effective guest temporary flag between true and omitted triggers INPUT_EVENT_CONFLICT
  assert.throws(() => defaultFixture.service.appendEventSources({
    scope: v1Scope(),
    events: [makeSpaceEvent(1, {
      eventId: 'evt-mis-space',
      sender: { kind: 'agent', id: AGENT_ID, name: '铃音' },
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'local-user', id: 'user', name: '程砚' },
        { kind: 'local-user', id: 'guest-visitor', name: '许昭' },
      ],
      text: '排练厅已经开门了。',
    })],
  }), { code: 'INPUT_EVENT_CONFLICT' });

  // Explicit empty primaryUserId (createPrimaryRelationship: false, primaryUserId: '') allows temporary DM user
  const emptyPrimary = makeService(t, { createPrimaryRelationship: false, primaryUserId: '', userName: '' });
  assert.equal(emptyPrimary.service.companionIdentity().primaryUserId, '');
  const oneOffDmRes = emptyPrimary.service.appendEventSources({
    scope: v1Scope(),
    events: [makeDmEvent(1, {
      eventId: 'evt-oneoff-dm',
      spaceId: 'dm-oneoff',
      sender: { kind: 'local-user', id: 'guest-dm-user', name: '许昭' },
      participants: [
        { kind: 'local-user', id: 'guest-dm-user', name: '许昭', temporary: true },
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
      ],
      text: '你好，请问演出入场口在北门吗？',
    })],
  });
  assert.equal(oneOffDmRes.inserted, 1);
  assert.equal(oneOffDmRes.warnings, undefined);
  const storedDm = emptyPrimary.service.listEventSourceInputs({
    owner: OWNER, spaceId: 'dm-oneoff', commitSequence: 1,
  }).items[0];
  assert.equal(storedDm.metadata.eventSource.topology.participants.find(p => p.id === 'guest-dm-user').temporary, true);

  // Explicit non-empty primaryUserId with createPrimaryRelationship: false still protects fixed primaryUserId
  const explicitPrimary = makeService(t, { createPrimaryRelationship: false, primaryUserId: USER_ID, userName: '程砚' });
  const explicitRes = explicitPrimary.service.appendEventSources({
    scope: v1Scope(),
    events: [makeDmEvent(1, {
      eventId: 'evt-explicit-primary-dm',
      spaceId: 'dm-fixed',
      sender: { kind: 'local-user', id: USER_ID, name: '程砚' },
      participants: [
        { kind: 'local-user', id: USER_ID, name: '程砚', temporary: true },
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
      ],
      text: '明天继续校对演出单。',
    })],
  });
  assert.equal(explicitRes.warnings?.length, 1);
  assert.equal(explicitRes.warnings[0].reason, 'primary-user-cannot-be-temporary');

  // adoptExperienceSourceEvidence & importDatabaseAsAgent preserve temporary: true cleanly
  const v2Scope = {
    version: 2,
    owner: OWNER,
    agentId: AGENT_ID,
    agentGeneration: 1,
    experienceUpperBound: 10,
    globalEventUpperBound: 10,
    clearedThroughExperienceSequence: 0,
    contentRevision: 0,
  };
  const adopted = defaultFixture.service.adoptExperienceSourceEvidence({
    scope: v2Scope,
    consumedThroughExperienceSequence: 3,
    resolveSource: old => ({
      ...old,
      version: 2,
      agentGeneration: 1,
      experienceRef: {
        experienceId: `exp-${old.commitSequence}`,
        experienceSequence: old.commitSequence,
        itemIndex: 0,
        sourceEventId: old.eventId,
      },
    }),
  });
  assert.equal(adopted.updated, 3);
  const upgradedSpace = defaultFixture.service.listEventSourceInputs({
    owner: OWNER, spaceId: 'stage-hall', commitSequence: 1,
  }).items[0];
  assert.equal(upgradedSpace.metadata.eventSource.version, 2);
  assert.equal(
    upgradedSpace.metadata.eventSource.topology.participants.find(p => p.id === 'guest-visitor').temporary,
    true,
  );

  const importedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-temp-imported-'));
  t.after(() => fs.rmSync(importedRoot, { recursive: true, force: true }));
  const importedPath = path.join(importedRoot, 'imported.sqlite');
  defaultFixture.service.close();
  importDatabaseAsAgent({
    sourcePath: defaultFixture.service.paths.databasePath,
    databasePath: importedPath,
    agentId: 'agent-lingyin-copy',
  });
  const importedService = createMemoryService({
    dataRoot: importedRoot,
    databasePath: importedPath,
    agentId: 'agent-lingyin-copy',
    defaults: { memoryOwner: '铃音', companionId: 'agent-lingyin-copy', primaryUserId: 'user', userName: '程砚' },
  });
  t.after(() => importedService.close());
  const importedItem = importedService.listEventSourceInputs({
    owner: OWNER, spaceId: 'stage-hall', commitSequence: 1,
  }).items[0];
  assert.equal(importedItem.metadata.eventSource.recipientAgentId, 'agent-lingyin-copy');
  assert.equal(
    importedItem.metadata.eventSource.topology.participants.find(p => p.id === 'guest-visitor').temporary,
    true,
  );
  assert.equal(importedService.info().database.schemaVersion, SCHEMA_VERSION);
});

test('Chinese and English initial and repair prompts align rules and schemas for temporary participants while leaving control batches unchanged', async t => {
  // Control batch (no temporary participants): base systemPrompt and modelSchema stay unchanged
  const control = makeService(t);
  control.service.appendEventSources({
    scope: v1Scope(),
    events: [makeSpaceEvent(1, {
      sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'agent', id: PEER_ID, name: '顾言' },
      ],
      text: '周五下午三点复核灯光表。',
    })],
  });
  let controlRequest = null;
  await control.service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => {
      controlRequest = request;
      return { output: request.decodeOutput({ memories: [] }) };
    },
  });
  assert.ok(controlRequest);
  assert.doesNotMatch(controlRequest.systemPrompt, /临时参与者/u);
  assert.doesNotMatch(JSON.stringify(controlRequest.modelSchema), /临时参与者/u);

  // Chinese batch with active speaking temporary guest + topology-only temporary visitor, exercising initial + repair
  const zh = makeService(t);
  const zhParticipants = [
    { kind: 'agent', id: AGENT_ID, name: '铃音' },
    { kind: 'agent', id: PEER_ID, name: '顾言' },
    { kind: 'agent', id: 'guest-xuzhao', name: '许昭', temporary: true },
    { kind: 'agent', id: 'guest-guqing', name: '顾清', temporary: true },
  ];
  zh.service.appendEventSources({
    scope: v1Scope(),
    events: [
      makeSpaceEvent(1, {
        sender: { kind: 'agent', id: 'guest-xuzhao', name: '许昭' },
        participants: zhParticipants,
        text: '大家好，我是今天替班调音的许昭，这套主音箱已经校好了。',
      }),
      makeSpaceEvent(2, {
        sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
        participants: zhParticipants,
        text: '多谢许昭帮忙，铃音记一下今晚七点正式联排，北极星开场曲顺序不变。',
      }),
    ],
  });
  const zhRequests = [];
  await zh.service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => {
      zhRequests.push({
        schemaName: request.schemaName,
        systemPrompt: request.systemPrompt,
        modelSchema: request.modelSchema,
        input: request.input,
        modelInput: request.modelInput,
      });
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        const people = parsePeopleTable(request.input, 'zh');
        const guyanRef = findPersonRef(people, '顾言');
        return { output: request.decodeOutput({ memories: [makeTriggerRepairDraft(guyanRef)] }) };
      }
      return { output: request.decodeOutput({ results: [{ candidateIndex: 0, status: 'rejected', reason: 'not-needed' }] }) };
    },
  });
  assert.equal(zhRequests.length, 2);
  assert.equal(zhRequests[0].schemaName, 'long-term-memory-extraction-v4');
  assert.equal(zhRequests[1].schemaName, 'long-term-memory-extraction-repair-v5');
  for (const req of zhRequests) {
    const people = req.schemaName === 'long-term-memory-extraction-v4'
      ? parsePeopleTable(req.input, 'zh')
      : JSON.parse(req.input).people;
    const xuzhaoRef = findPersonRef(people, '许昭');
    const guqingRef = findPersonRef(people, '顾清');
    const guyanRef = findPersonRef(people, '顾言');
    assert.ok(xuzhaoRef && people[xuzhaoRef].includes('临时参与者'));
    assert.ok(guqingRef && people[guqingRef].includes('临时参与者'));
    assert.ok(guyanRef && !people[guyanRef].includes('临时参与者'));
    assert.match(req.systemPrompt, /临时参与者/u);
    assert.match(req.systemPrompt, /不将临时参与者用作[\s\S]*entities/u);
    assert.doesNotMatch(req.input, /不将临时参与者用作/u);
    assert.doesNotMatch(req.systemPrompt, /每位说话人和已知参与者都已有 P 编号/u);
    assert.match(JSON.stringify(req.modelSchema), /临时参与者/u);
  }

  // English batch with active speaking temporary guest + topology-only temporary visitor, initial + repair
  const en = makeService(t, {
    memoryOwner: 'Suzu',
    primaryUserId: 'user-owen',
    userName: 'Owen',
    retrieval: { timeZone: 'America/Los_Angeles' },
  }, 'agent-suzu');
  const enScope = v1Scope(100, 'agent-suzu');
  const enParticipants = [
    { kind: 'agent', id: 'agent-suzu', name: 'Suzu' },
    { kind: 'local-user', id: 'user-owen', name: 'Owen' },
    { kind: 'agent', id: 'guest-miles', name: 'Miles', temporary: true },
    { kind: 'agent', id: 'guest-tessa', name: 'Tessa', temporary: true },
  ];
  en.service.appendEventSources({
    scope: enScope,
    events: [
      makeSpaceEvent(1, {
        agentId: 'agent-suzu',
        sender: { kind: 'agent', id: 'guest-miles', name: 'Miles' },
        participants: enParticipants,
        text: 'Hi everyone, I am Miles covering sound check today; the stage monitors are calibrated.',
      }),
      makeSpaceEvent(2, {
        agentId: 'agent-suzu',
        sender: { kind: 'local-user', id: 'user-owen', name: 'Owen' },
        participants: enParticipants,
        text: 'Thanks Miles. Suzu, please note that the Northstar rehearsal starts at 7 PM tonight.',
      }),
    ],
  });
  const enRequests = [];
  await en.service.processPendingEvents({
    sourceScope: enScope,
    generator: async request => {
      enRequests.push({
        schemaName: request.schemaName,
        systemPrompt: request.systemPrompt,
        modelSchema: request.modelSchema,
        input: request.input,
      });
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        const people = parsePeopleTable(request.input, 'en');
        const owenRef = findPersonRef(people, 'Owen');
        return { output: request.decodeOutput({ memories: [makeTriggerRepairDraft(owenRef)] }) };
      }
      return { output: request.decodeOutput({ results: [{ candidateIndex: 0, status: 'rejected', reason: 'not-needed' }] }) };
    },
  });
  assert.equal(enRequests.length, 2);
  for (const req of enRequests) {
    const people = req.schemaName === 'long-term-memory-extraction-v4'
      ? parsePeopleTable(req.input, 'en')
      : JSON.parse(req.input).people;
    const milesRef = findPersonRef(people, 'Miles');
    const tessaRef = findPersonRef(people, 'Tessa');
    const owenRef = findPersonRef(people, 'Owen');
    assert.ok(milesRef && people[milesRef].includes('Temporary participant'));
    assert.ok(tessaRef && people[tessaRef].includes('Temporary participant'));
    assert.ok(owenRef && !people[owenRef].includes('Temporary participant'));
    assert.match(req.systemPrompt, /Temporary participant/u);
    assert.doesNotMatch(req.input, /Do not declare them in entities/u);
    assert.doesNotMatch(req.systemPrompt, /Every speaker and known participant already has a P ID/u);
    assert.match(JSON.stringify(req.modelSchema), /temporary participant/iu);
  }
});

test('deterministic persistence isolation across initial extraction, repair, one-off DM, reopen, retry utterance reuse, search, and review choices', async t => {
  const { options, service } = makeService(t);
  const participants = [
    { kind: 'agent', id: AGENT_ID, name: '铃音' },
    { kind: 'agent', id: PEER_ID, name: '顾言' },
    { kind: 'agent', id: PEER2_ID, name: '沈柚' },
    { kind: 'agent', id: 'guest-xuzhao', name: '许昭', temporary: true },
    { kind: 'agent', id: 'guest-silent', name: '顾清', temporary: true },
  ];
  service.appendEventSources({
    scope: v1Scope(),
    events: [
      // M0001: speaker-header-only temporary speaker ("顾清" never appears inside text body)
      makeSpaceEvent(1, {
        sender: { kind: 'agent', id: 'guest-silent', name: '顾清' },
        participants,
        text: '前台签到表和临时通行证已经摆在入口了。',
      }),
      // M0002: temporary speaker actively speaking and mentioning own name
      makeSpaceEvent(2, {
        sender: { kind: 'agent', id: 'guest-xuzhao', name: '许昭' },
        participants,
        text: '我是今天临时来演出的吉他手许昭，习惯演前先喝一杯温水。',
      }),
      // M0003: persistent peers discussing valid event mentioning temporary guest + independent persistent fact
      makeSpaceEvent(3, {
        sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
        participants,
        text: '顾言和沈柚今晚在青港剧场和临时吉他手许昭一起完成了北极星压轴曲彩排；另外沈柚下周三负责器材盘点。',
      }),
    ],
  });

  // Initial extraction attempting EVERY prohibited persistent write for temporary participants
  const result = await service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => {
      assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
      const people = parsePeopleTable(request.input, 'zh');
      const xuzhaoRef = findPersonRef(people, '许昭');
      const guqingRef = findPersonRef(people, '顾清');
      const guyanRef = findPersonRef(people, '顾言');
      const shenyouRef = findPersonRef(people, '沈柚');
      assert.ok(xuzhaoRef && guqingRef && guyanRef && shenyouRef);

      const rawOutput = {
        entities: [
          { ref: 'E1', kind: 'person', name: '许昭', aliases: ['吉他手许昭'], evidence: { sourceRef: 'M0002', quote: '许昭' } },
          // Speaker-header-only temporary participant whose name never appears in message text
          { ref: 'E2', kind: 'person', name: '顾清', aliases: [], evidence: { sourceRef: 'M0001', quote: '顾清' } },
        ],
        memories: [
          // 1. Temporary subject via P*
          makeDraft({
            category: 'preference',
            key: 'warm-water',
            title: '许昭演前习惯喝温水',
            content: `⟦${xuzhaoRef}⟧习惯在演出前喝温水。`,
            subject: { ref: xuzhaoRef },
            actors: [{ role: 'preference_holder', person: { ref: xuzhaoRef } }],
            temporalState: 'current',
            evidence: ['M0002'],
          }),
          // 2. Temporary subject via E*
          makeDraft({
            title: '许昭带吉他来演出',
            content: '⟦E1⟧来青港剧场客串演出。',
            subject: { ref: 'E1' },
            actors: [{ role: 'experiencer', person: { ref: 'E1' } }],
            evidence: ['M0002'],
          }),
          // 3. Temporary subject via literal name
          makeDraft({
            title: '顾清摆放签到表',
            content: '顾清把前台签到表摆在入口。',
            subject: { name: '顾清' },
            actors: [],
            evidence: ['M0001'],
          }),
          // 4. Temporary relationship counterpart
          makeDraft({
            category: 'relationship',
            key: 'gratitude',
            target: { counterpart: { ref: xuzhaoRef }, dimension: 'other' },
            title: '顾言感谢许昭',
            content: `⟦${guyanRef}⟧觉得⟦${xuzhaoRef}⟧很配合彩排。`,
            subject: { ref: guyanRef },
            actors: [],
            temporalState: 'current',
            evidence: ['M0003'],
          }),
          // 5. Temporary belief object
          makeDraft({
            category: 'belief',
            key: 'guitar-skill',
            target: { ref: xuzhaoRef },
            title: '顾言认为许昭擅长吉他',
            content: `⟦${guyanRef}⟧认为⟦${xuzhaoRef}⟧很擅长吉他。`,
            subject: { ref: guyanRef },
            actors: [],
            temporalState: 'current',
            evidence: ['M0003'],
          }),
          // 6. Temporary affective_association trigger
          makeDraft({
            category: 'affective_association',
            key: 'reassured',
            target: { ref: xuzhaoRef },
            title: '顾言见到许昭很安心',
            content: `⟦${guyanRef}⟧见到⟦${xuzhaoRef}⟧调音很安心。`,
            subject: { ref: guyanRef },
            actors: [],
            temporalState: 'current',
            evidence: ['M0003'],
          }),
          // 7. Temporary reflection object
          makeDraft({
            category: 'reflection',
            key: 'rehearsal-review',
            target: { ref: xuzhaoRef },
            title: '顾言复盘与许昭的合作',
            content: `⟦${guyanRef}⟧回想和⟦${xuzhaoRef}⟧的合作很顺畅。`,
            subject: { ref: guyanRef },
            actors: [],
            evidence: ['M0003'],
          }),
          // 8. Temporary relationship.judgment.samePerson
          makeDraft({
            category: 'relationship',
            key: 'peer-link',
            target: {
              counterpart: { ref: shenyouRef },
              dimension: 'naming',
              judgment: {
                matchRef: '',
                link: 'none',
                change: 'start',
                verdict: 'assertion',
                basis: 'self_report',
                stance: 'affirm',
                direction: 'holder_to_counterpart',
                duration: 'ongoing',
                value: '许昭',
                scope: '',
                namingType: 'same_person',
                samePerson: {
                  person: { ref: xuzhaoRef },
                  sourceRef: 'M0003',
                  anchors: [
                    { person: { ref: shenyouRef }, quote: '沈柚' },
                    { person: { ref: xuzhaoRef }, quote: '许昭' },
                  ],
                },
              },
            },
            title: '顾言与沈柚关系附带临时同人判定',
            content: `⟦${guyanRef}⟧和⟦${shenyouRef}⟧是搭档。`,
            subject: { ref: guyanRef },
            actors: [],
            temporalState: 'current',
            evidence: ['M0003'],
          }),
          // 8. shared subject with 1 persistent + 1 temporary -> must fail shared-memory-needs-explicit-participants
          makeDraft({
            title: '顾言和许昭试音',
            content: `⟦${guyanRef}⟧和⟦${xuzhaoRef}⟧一起试音。`,
            subject: { scope: 'shared', name: '' },
            actors: [
              { role: 'participant', person: { ref: guyanRef } },
              { role: 'participant', person: { ref: xuzhaoRef } },
            ],
            evidence: ['M0003'],
          }),
          // 9. shared subject with 2 persistent + 1 temporary -> MUST persist with ONLY the 2 persistent actors, and readable name "许昭"
          makeDraft({
            title: `⟦${guyanRef}⟧和⟦${shenyouRef}⟧与⟦${xuzhaoRef}⟧完成彩排`,
            content: `⟦${guyanRef}⟧和⟦${shenyouRef}⟧在青港剧场与临时吉他手⟦${xuzhaoRef}⟧（⟦E1⟧）完成了北极星压轴曲彩排。`,
            subject: { scope: 'shared', name: '' },
            actors: [
              { role: 'participant', person: { ref: guyanRef } },
              { role: 'participant', person: { ref: shenyouRef } },
              { role: 'participant', person: { ref: xuzhaoRef } },
            ],
            evidence: ['M0003'],
          }),
          // 10. Independent persistent event mentioning temporary guest via token
          makeDraft({
            title: '沈柚下周三负责器材盘点',
            content: `⟦${shenyouRef}⟧下周三负责青港剧场器材盘点，接手⟦${xuzhaoRef}⟧用过的音箱线。`,
            subject: { ref: shenyouRef },
            actors: [
              { role: 'experiencer', person: { ref: shenyouRef } },
              { role: 'participant', person: { ref: xuzhaoRef } },
            ],
            temporalState: 'planned',
            evidence: ['M0003'],
          }),
        ],
      };
      return { output: request.decodeOutput(rawOutput) };
    },
  });

  // Verify candidate-level deterministic rejection vs preservation
  assert.equal(result.memoriesStored, 2);
  for (let i = 0; i < 8; i++) {
    assert.equal(result.candidateResults[i].status, 'reject', `Candidate ${i} should reject`);
    assert.ok(
      result.candidateResults[i].reasons.includes('temporary-participant-memory'),
      `Candidate ${i} expected temporary-participant-memory, got ${JSON.stringify(result.candidateResults[i].reasons)}`,
    );
  }
  assert.equal(result.candidateResults[8].status, 'review');
  assert.ok(result.candidateResults[8].reasons.includes('shared-memory-needs-explicit-participants'));

  // Shared event (#10) & independent persistent event (#11) preserved cleanly with readable temporary name and zero temp actor roles
  const sharedMem = service.getMemory(result.candidateResults[9].memoryId);
  assert.equal(sharedMem.memory.subject_role, 'shared');
  assert.ok(sharedMem.memory.subject_key.includes(PEER_ID));
  assert.ok(sharedMem.memory.subject_key.includes(PEER2_ID));
  assert.ok(!sharedMem.memory.subject_key.includes('guest-xuzhao'));
  assert.match(sharedMem.memory.title, /与许昭完成彩排/u);
  assert.match(sharedMem.memory.content, /临时吉他手许昭（许昭）/u);
  assert.ok(sharedMem.roles.every(r => !r.actor_key.includes('guest-')));

  const shenyouMem = service.getMemory(result.candidateResults[10].memoryId);
  assert.equal(shenyouMem.memory.subject_key, PEER2_ID);
  assert.match(shenyouMem.memory.content, /接手许昭用过的音箱线/u);
  assert.ok(shenyouMem.roles.every(r => !r.actor_key.includes('guest-')));

  // Verify repair path ALSO enforces the exact same deterministic constraints
  service.appendEventSources({
    scope: v1Scope(),
    events: [makeSpaceEvent(4, {
      sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
      participants,
      text: '顾言把今晚的曲目单交给了许昭，并且确认自己明早十点去北极星排练室。',
    })],
  });
  const repairCallLog = [];
  const repairResult = await service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => {
      repairCallLog.push({
        schemaName: request.schemaName,
        reviewStage: request.reviewStage || '',
        candidates: request.schemaName === 'long-term-memory-extraction-repair-v5'
          ? JSON.parse(request.input).candidates?.map(c => ({ idx: c.candidateIndex, err: c.validationError, fb: c.responseFeedback }))
          : [],
      });
      const people = request.schemaName === 'long-term-memory-extraction-v4'
        ? parsePeopleTable(request.input, 'zh')
        : JSON.parse(request.input).people;
      const xuzhaoRef = findPersonRef(people, '许昭');
      const guyanRef = findPersonRef(people, '顾言')
        || (request.schemaName === 'long-term-memory-extraction-v4'
          ? /\[M0001\][^\r\n]*? (P\d+)：/u.exec(request.input)?.[1]
          : JSON.parse(request.input).sourceMessages.find(m => m.ref === 'M0001')?.speaker)
        || '';
      assert.ok(xuzhaoRef && guyanRef, `Missing refs in repair test: ${JSON.stringify({ people, xuzhaoRef, guyanRef })}`);
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return { output: request.decodeOutput({ memories: [makeTriggerRepairDraft(guyanRef)] }) };
      }
      return {
        output: request.decodeOutput({
          entities: [{ ref: 'E1', kind: 'person', name: '许昭', aliases: [], evidence: { sourceRef: 'M0001', quote: '许昭' } }],
          results: [{
            candidateIndex: 0,
            status: 'repaired',
            memories: [
              makeRepairDraft({
                title: '许昭拿到曲目单',
                content: `⟦${xuzhaoRef}⟧拿到了曲目单。`,
                subject: { ref: xuzhaoRef },
                sourceRefs: ['M0001'],
              }),
              makeRepairDraft({
                title: '顾言明早十点去排练室',
                content: `⟦${guyanRef}⟧把曲目单交给了⟦${xuzhaoRef}⟧，明早十点去北极星排练室。`,
                subject: { ref: guyanRef },
                actors: [
                  { role: 'experiencer', person: { ref: guyanRef } },
                  { role: 'participant', person: { ref: xuzhaoRef } },
                ],
                sourceRefs: ['M0001'],
              }),
            ],
          }],
        }),
      };
    },
  });
  assert.equal(repairCallLog.length, 2, JSON.stringify(repairCallLog));
  assert.equal(repairResult.memoriesStored, 1);
  assert.ok(repairResult.candidateResults[0].reasons.includes('temporary-participant-memory'));
  const repairedMem = service.getMemory(repairResult.candidateResults[1].memoryId);
  assert.match(repairedMem.memory.content, /交给了许昭/u);
  assert.ok(repairedMem.roles.every(r => !r.actor_key.includes('guest-')));

  // Retry/utterance reuse when a batch fails extraction before retry
  service.appendEventSources({
    scope: v1Scope(),
    events: [makeSpaceEvent(5, {
      sender: { kind: 'agent', id: 'guest-xuzhao', name: '许昭' },
      participants,
      text: '试音线已经收回舞台左侧箱子。',
    })],
  });
  let retryAttempt = 0;
  await assert.rejects(service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async () => {
      retryAttempt++;
      throw new Error('simulated-transient-model-outage');
    },
  }), /simulated-transient-model-outage/u);
  assert.equal(retryAttempt, 1);
  const retryRecovery = await service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => ({ output: request.decodeOutput({ memories: [] }) }),
  });
  assert.equal(retryRecovery.status, 'processed');

  // Review-console disambiguation excludes temporary participants
  service.withRepository(repository => {
    const src = repository.database
      .prepare('SELECT id, content FROM source_records WHERE agent_id = ?')
      .all(AGENT_ID)
      .find(s => s.content.includes('吉他手许昭'));
    const reviewResolved = resolveIngestionReviewInput(repository, AGENT_ID, {
      candidate: {
        kind: 'event',
        title: '复核人物消歧',
        content: '顾言和许昭对过流程。',
        subjectRole: 'other',
        subjectName: '许昭',
        actorRoles: [{ role: 'participant', actorRole: 'other', actorName: '许昭', confidence: 0.9 }],
        metadata: {
          actorIdentity: {
            primaryUserId: USER_ID,
            companionId: AGENT_ID,
            participants: [
              { actorRole: 'other', actorKey: 'guest-xuzhao', name: '许昭', aliases: [], temporary: true },
              { actorRole: 'other', actorKey: 'pers-xuzhao-1', name: '许昭', aliases: [] },
              { actorRole: 'other', actorKey: 'pers-xuzhao-2', name: '许昭', aliases: [] },
            ],
          },
        },
      },
      sourceIds: [src.id],
    });
    const keys = reviewResolved.identityChoices.flatMap(choice => choice.options.map(opt => opt.actorKey));
    assert.ok(!keys.includes('guest-xuzhao'));
    assert.deepEqual([...new Set(keys)].sort(), ['pers-xuzhao-1', 'pers-xuzhao-2']);
  }, { readOnly: true });

  // Close and reopen DB from disk and inspect ALL persistence tables, brainSnapshot, and search
  service.close();
  const reopened = createMemoryService(options);
  t.after(() => reopened.close());

  reopened.withRepository(repository => {
    const entities = repository.database.prepare('SELECT * FROM entities WHERE agent_id = ?').all(AGENT_ID);
    const bindings = repository.database.prepare('SELECT * FROM actor_entity_bindings WHERE agent_id = ?').all(AGENT_ID);
    const memEntities = repository.database.prepare(
      'SELECT me.* FROM memory_entities me JOIN memory_nodes mn ON mn.id = me.memory_id WHERE mn.agent_id = ?',
    ).all(AGENT_ID);
    const spans = repository.database.prepare('SELECT * FROM memory_person_spans WHERE agent_id = ?').all(AGENT_ID);
    const roles = repository.database.prepare('SELECT * FROM memory_actor_roles WHERE agent_id = ?').all(AGENT_ID);

    assert.ok(entities.every(e => !['许昭', '顾清', '吉他手许昭'].includes(e.canonical_name) && !e.id.includes('guest-')));
    assert.ok(bindings.every(b => !b.actor_key.includes('guest-')));
    assert.ok(memEntities.every(me => !me.entity_id.includes('guest-') && !me.entity_id.startsWith('temporary-actor-')));
    assert.ok(spans.every(s => !s.entity_id.includes('guest-') && !s.entity_id.startsWith('temporary-actor-')));
    assert.ok(roles.every(r => !r.actor_key.includes('guest-')));

    // Temporary speaker utterances stored with subject_role='unknown', subject_key='', speakerIdentity=null
    const xuzhaoUtt = repository.listMemories(AGENT_ID, { kinds: ['utterance'] }).items.find(m => m.content.includes('喝一杯温水'));
    assert.ok(xuzhaoUtt);
    assert.equal(xuzhaoUtt.subject_role, 'unknown');
    assert.equal(xuzhaoUtt.subject_key, '');
    const xuzhaoSrc = repository.listMemorySources(xuzhaoUtt.id)[0];
    assert.equal(xuzhaoSrc.metadata.speakerIdentity, null);
  }, { readOnly: true });

  const snapshot = reopened.brainSnapshot();
  assert.ok(snapshot.nodes.every(n => n.label !== '许昭' && n.label !== '顾清' && !String(n.id).includes('guest-')));

  // Reopened search retrieves temporary utterance and persistent event mentioning temporary guest
  const uttSearch = await reopened.search('演前先喝一杯温水', {
    sourceScope: v1Scope(),
    now: '2026-10-12T12:00:00Z',
    persistTrace: false,
  });
  assert.equal(uttSearch.status, 'ready');
  assert.match(uttSearch.context, /喝一杯温水/u);

  const eventSearch = await reopened.search('北极星压轴曲彩排', {
    sourceScope: v1Scope(),
    now: '2026-10-12T12:00:00Z',
    persistTrace: false,
  });
  assert.equal(eventSearch.status, 'ready');
  assert.match(eventSearch.context, /顾言/u);
  assert.match(eventSearch.context, /沈柚/u);
  assert.match(eventSearch.context, /许昭/u);
  assert.doesNotMatch(eventSearch.context, /与人物完成彩排|临时吉他手人物/u);

  // One-off direct-user-agent-dm bidirectional turns (empty primaryUserId)
  const dmFixture = makeService(t, { createPrimaryRelationship: false, primaryUserId: '', userName: '' });
  const dmParticipants = [
    { kind: 'local-user', id: 'guest-dm-visitor', name: '程岚', temporary: true },
    { kind: 'agent', id: AGENT_ID, name: '铃音' },
  ];
  dmFixture.service.appendEventSources({
    scope: v1Scope(),
    events: [
      makeDmEvent(1, {
        spaceId: 'dm-oneoff-chat',
        sender: { kind: 'local-user', id: 'guest-dm-visitor', name: '程岚' },
        participants: dmParticipants,
        text: '请问今晚音乐会的临时存包处在哪里？',
      }),
      makeDmEvent(2, {
        spaceId: 'dm-oneoff-chat',
        sender: { kind: 'agent', id: AGENT_ID, name: '铃音' },
        participants: dmParticipants,
        text: '在一楼大厅东侧服务台，凭入场券免费寄存。',
      }),
    ],
  });
  await dmFixture.service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => ({ output: request.decodeOutput({ memories: [] }) }),
  });
  dmFixture.service.close();
  const dmReopened = createMemoryService(dmFixture.options);
  t.after(() => dmReopened.close());
  dmReopened.withRepository(repository => {
    const utterances = repository.listMemories(AGENT_ID, { kinds: ['utterance'] }).items;
    const guestUtt = utterances.find(u => u.content.includes('临时存包处'));
    const agentUtt = utterances.find(u => u.content.includes('东侧服务台'));
    assert.ok(guestUtt && agentUtt);
    assert.equal(guestUtt.subject_role, 'unknown');
    assert.equal(guestUtt.subject_key, '');
    assert.equal(repository.listMemorySources(guestUtt.id)[0].metadata.speakerIdentity, null);
    assert.ok(repository.listMemoryRoles(guestUtt.id).every(r => r.actor_key !== 'guest-dm-visitor'));
    assert.ok(repository.listMemoryRoles(guestUtt.id).some(r => r.actor_role === 'agent' && r.actor_key === AGENT_ID));
    assert.equal(agentUtt.subject_role, 'agent');
    assert.ok(repository.listMemoryRoles(agentUtt.id).every(r => r.actor_key !== 'guest-dm-visitor'));
    const entities = repository.database.prepare('SELECT * FROM entities WHERE agent_id = ?').all(AGENT_ID);
    assert.ok(entities.every(e => e.canonical_name !== '程岚' && !e.id.includes('guest-dm-visitor')));
  }, { readOnly: true });
});

test('same-name different-identity, historical entity hints, cross-batch and same-batch dual-source isolation (including swapped order)', async t => {
  // Part A: Same-name different-identity (same batch + historical persistent entity hint check)
  const sameName = makeService(t);
  sameName.service.appendEventSources({
    scope: v1Scope(),
    events: [makeSpaceEvent(1, {
      sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'agent', id: PEER_ID, name: '顾言' },
      ],
      text: '我是老同事顾言，下周一提交青港方案。',
    })],
  });
  const batch1Res = await sameName.service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => {
      const people = parsePeopleTable(request.input, 'zh');
      const guyanRef = findPersonRef(people, '顾言');
      return {
        output: request.decodeOutput({
          memories: [makeDraft({
            title: '顾言下周一提交青港方案',
            content: `⟦${guyanRef}⟧下周一提交青港方案。`,
            subject: { ref: guyanRef },
            actors: [{ role: 'experiencer', person: { ref: guyanRef } }],
            evidence: ['M0001'],
          })],
        }),
      };
    },
  });
  assert.equal(batch1Res.memoriesStored, 1);

  // Batch 2: Temporary stranger ALSO named "顾言" + another source mentioning historical persistent "顾言"
  sameName.service.appendEventSources({
    scope: v1Scope(),
    events: [
      makeSpaceEvent(2, {
        sender: { kind: 'agent', id: 'guest-guyan', name: '顾言' },
        participants: [
          { kind: 'agent', id: AGENT_ID, name: '铃音' },
          { kind: 'agent', id: 'guest-guyan', name: '顾言', temporary: true },
        ],
        text: '你好，我也叫顾言，是今天临时配送鲜花的。',
      }),
      makeSpaceEvent(3, {
        sender: { kind: 'agent', id: PEER2_ID, name: '沈柚' },
        participants: [
          { kind: 'agent', id: AGENT_ID, name: '铃音' },
          { kind: 'agent', id: PEER2_ID, name: '沈柚' },
        ],
        text: '刚刚顾言发消息说青港方案已经打印好了。',
      }),
    ],
  });
  const batch2Res = await sameName.service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => {
      const people = parsePeopleTable(request.input, 'zh');
      const tempGuyanRef = Object.entries(people).find(([, labels]) => labels.includes('顾言') && labels.includes('临时参与者'))?.[0];
      assert.ok(tempGuyanRef, 'Temporary stranger named 顾言 should appear in people table');
      const persGuyanRef = Object.entries(people).find(([, labels]) => labels.includes('顾言') && !labels.includes('临时参与者'))?.[0];
      assert.ok(persGuyanRef, `Historical persistent 顾言 must remain visible in hints:\n${request.input}`);
      return {
        output: request.decodeOutput({
          memories: [
            makeDraft({
              title: '临时鲜花配送员顾言',
              content: `⟦${tempGuyanRef}⟧今天来配送鲜花。`,
              subject: { ref: tempGuyanRef },
              evidence: ['M0001'],
            }),
            makeDraft({
              title: '老同事顾言打印好青港方案',
              content: `⟦${persGuyanRef}⟧把青港方案打印好了。`,
              subject: { ref: persGuyanRef },
              actors: [{ role: 'experiencer', person: { ref: persGuyanRef } }],
              evidence: ['M0002'],
            }),
          ],
        }),
      };
    },
  });
  assert.equal(batch2Res.memoriesStored, 1);
  assert.ok(batch2Res.candidateResults[0].reasons.includes('temporary-participant-memory'));
  const persistentGuyanBinding = sameName.service.withRepository(
    repository => repository.getActorEntityBinding({ agentId: AGENT_ID, actorRole: 'other', actorKey: PEER_ID }),
    { readOnly: true },
  );
  assert.ok(persistentGuyanBinding);
  assert.equal(
    sameName.service.getMemory(batch2Res.candidateResults[1].memoryId).memory.subject_key,
    `entity:${persistentGuyanBinding.entity_id}`,
  );
  sameName.service.withRepository(repository => {
    const guyanEntities = repository.database.prepare(
      "SELECT * FROM entities WHERE agent_id = ? AND canonical_name = '顾言'",
    ).all(AGENT_ID);
    assert.equal(guyanEntities.length, 1);
    const bindings = repository.listActorEntityBindings(AGENT_ID);
    assert.ok(bindings.every(b => b.actor_key !== 'guest-guyan'));
  }, { readOnly: true });

  // Part B: Cross-batch same-world same-key dual-source (both persistent->temp AND temp->persistent)
  for (const order of ['persistent-first', 'temporary-first']) {
    const cross = makeService(t);
    const sharedKey = 'actor-dual-key';
    const persEvt = seq => makeSpaceEvent(seq, {
      eventId: `cross-pers-${order}`,
      spaceId: 'shared-studio',
      sender: { kind: 'agent', id: sharedKey, name: '秦川' },
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'agent', id: sharedKey, name: '秦川' },
      ],
      text: '秦川长期负责青港站灯光总控。',
    });
    const tempEvt = seq => makeSpaceEvent(seq, {
      eventId: `cross-temp-${order}`,
      spaceId: 'shared-studio',
      sender: { kind: 'agent', id: sharedKey, name: '秦川' },
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'agent', id: sharedKey, name: '秦川', temporary: true },
      ],
      text: '临时客串场次里同号演职员代念了一段开场词。',
    });

    const firstEvt = order === 'persistent-first' ? persEvt(1) : tempEvt(1);
    const secondEvt = order === 'persistent-first' ? tempEvt(2) : persEvt(2);

    const runStep = async evt => {
      cross.service.appendEventSources({ scope: v1Scope(), events: [evt] });
      await cross.service.processPendingEvents({
        sourceScope: v1Scope(),
        generator: async request => {
          const people = parsePeopleTable(request.input, 'zh');
          const qinchuanPers = Object.entries(people).find(([, labels]) => labels.includes('秦川') && !labels.includes('临时参与者'))?.[0];
          if (!qinchuanPers) return { output: request.decodeOutput({ memories: [] }) };
          return {
            output: request.decodeOutput({
              memories: [makeDraft({
                title: '秦川负责青港站灯光总控',
                content: `⟦${qinchuanPers}⟧长期负责青港站灯光总控。`,
                subject: { ref: qinchuanPers },
                actors: [{ role: 'experiencer', person: { ref: qinchuanPers } }],
                evidence: ['M0001'],
              })],
            }),
          };
        },
      });
    };
    await runStep(firstEvt);
    await runStep(secondEvt);

    cross.service.close();
    const reopenedCross = createMemoryService(cross.options);
    t.after(() => reopenedCross.close());

    reopenedCross.withRepository(repository => {
      const binding = repository.getActorEntityBinding({ agentId: AGENT_ID, actorRole: 'other', actorKey: sharedKey });
      assert.ok(binding, `Persistent binding must exist for ${order}`);
      const utterances = repository.listMemories(AGENT_ID, { kinds: ['utterance'] }).items;
      const persUtt = utterances.find(u => u.content.includes('灯光总控'));
      const tempUtt = utterances.find(u => u.content.includes('代念了一段开场词'));
      assert.ok(persUtt && tempUtt);
      assert.equal(tempUtt.subject_role, 'unknown');
      assert.equal(tempUtt.subject_key, '');

      const refs = repository.listEntityMemoryReferences({ agentId: AGENT_ID, entityIds: [binding.entity_id] });
      assert.ok(!refs.some(r => r.memoryId === tempUtt.id));
      assert.equal(repository.listMemoryActorEntities(tempUtt.id).length, 0);
      assert.deepEqual(listNonHostPersonEntityIdsForMemories(repository, AGENT_ID, [tempUtt.id]), []);

      const model = createMemoryPersonModel(repository, AGENT_ID, [persUtt, tempUtt]);
      assert.ok(model.row(persUtt.id).subject);
      assert.equal(model.row(tempUtt.id).subject, undefined);

      const lex = searchPersonLexical(repository, AGENT_ID, '秦川', { world: { worldId: 'shared-studio', worldFrame: 'unknown' } });
      assert.ok(!lex.some(hit => hit.memoryId === tempUtt.id));
    }, { readOnly: true });

    const session = createMemorySearchSession({
      memory: reopenedCross,
      searchOptions: { sourceScope: v1Scope(), now: '2026-10-12T12:00:00Z', persistTrace: false, options: { execution: 'worker' } },
    });
    try {
      const res = await session.execute({ query: '代念了一段开场词' });
      assert.equal(res.status, 'ready');
      assert.match(res.text, /代念了一段开场词/u);
    } finally {
      session.close();
    }
  }

  // Part C: Same-batch same-world same-key dual-source with SWAPPED source order (initial + repair)
  const outcomesByOrder = [];
  for (const tempFirst of [false, true]) {
    const sameBatch = makeService(t);
    const dualKey = 'dual-same-batch';
    const persSpec = seq => makeSpaceEvent(seq, {
      eventId: `sb-pers-${tempFirst}`,
      spaceId: 'dual-room',
      sender: { kind: 'agent', id: dualKey, name: '秦川' },
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'agent', id: dualKey, name: '秦川' },
      ],
      text: '秦川提交了正式演职表。',
    });
    const tempSpec = seq => makeSpaceEvent(seq, {
      eventId: `sb-temp-${tempFirst}`,
      spaceId: 'dual-room',
      sender: { kind: 'agent', id: dualKey, name: '秦川' },
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'agent', id: dualKey, name: '秦川', temporary: true },
      ],
      text: '临时替班场次秦川帮忙搬了谱架。',
    });
    sameBatch.service.appendEventSources({
      scope: v1Scope(),
      events: tempFirst ? [tempSpec(1), persSpec(2)] : [persSpec(1), tempSpec(2)],
    });
    const persRefMsg = tempFirst ? 'M0002' : 'M0001';
    const tempRefMsg = tempFirst ? 'M0001' : 'M0002';

    const runRes = await sameBatch.service.processPendingEvents({
      sourceScope: v1Scope(),
      generator: async request => {
        const people = request.schemaName === 'long-term-memory-extraction-v4'
          ? parsePeopleTable(request.input, 'zh')
          : JSON.parse(request.input).people;
        const persRef = Object.entries(people).find(([, labels]) => labels.includes('秦川') && !labels.includes('临时参与者'))?.[0];
        const tempRef = Object.entries(people).find(([, labels]) => labels.includes('秦川') && labels.includes('临时参与者'))?.[0];
        assert.ok(persRef && tempRef && persRef !== tempRef, `Same-batch dual-source must split persistent and temporary P* refs: ${JSON.stringify(people)}`);
        if (request.schemaName === 'long-term-memory-extraction-v4') {
          return { output: request.decodeOutput({ memories: [makeTriggerRepairDraft(persRef)] }) };
        }
        return {
          output: request.decodeOutput({
            results: [{
              candidateIndex: 0,
              status: 'repaired',
              memories: [
                makeRepairDraft({
                  title: '秦川提交正式演职表',
                  content: `⟦${persRef}⟧提交了正式演职表。`,
                  subject: { ref: persRef },
                  actors: [{ role: 'experiencer', person: { ref: persRef } }],
                  sourceRefs: [persRefMsg],
                }),
                makeRepairDraft({
                  title: '临时替班秦川搬谱架',
                  content: `⟦${tempRef}⟧帮忙搬了谱架。`,
                  subject: { ref: tempRef },
                  sourceRefs: [tempRefMsg],
                }),
                makeRepairDraft({
                  title: '排练前后衔接记录',
                  content: `⟦${persRef}⟧提交演职表并在场衔接谱架。`,
                  subject: { ref: persRef },
                  actors: [{ role: 'experiencer', person: { ref: persRef } }],
                  sourceRefs: tempFirst ? [tempRefMsg, persRefMsg] : [persRefMsg, tempRefMsg],
                }),
              ],
            }],
          }),
        };
      },
    });
    outcomesByOrder.push(runRes.candidateResults.map(c => ({ status: c.status, reasons: c.reasons })));
  }
  assert.deepEqual(outcomesByOrder[0], outcomesByOrder[1]);
  assert.equal(outcomesByOrder[0][0].status, 'created');
  assert.equal(outcomesByOrder[0][1].status, 'reject');
  assert.ok(outcomesByOrder[0][1].reasons.includes('temporary-participant-memory'));
  assert.equal(outcomesByOrder[0][2].status, 'created');
});

test('three-state time (timeless, pure date across timezones, full timestamp) combined with temporary participants', async t => {
  const decayPolicy = normalizeNaturalDecayOptions({
    enabled: true,
    configurationVersion: 'temp-time-v1',
    floor: 0.85,
    scaleDays: 30,
    decayExponent: 0.5,
    maximumScoreReduction: 0.08,
  });

  // 1. Timeless (sourceTimePrecision: 'none'): dual wall-clock replay idempotency, no borrowed wall clock, decay exempt, sourceOrder intact
  const timeless = makeService(t);
  const timelessParticipants = [
    { kind: 'agent', id: AGENT_ID, name: '铃音' },
    { kind: 'agent', id: PEER_ID, name: '顾言' },
    { kind: 'agent', id: 'guest-xuzhao', name: '许昭', temporary: true },
  ];
  const makeTimelessBatch = recordedAt => [
    makeSpaceEvent(1, {
      eventId: 'tl-1',
      sender: { kind: 'agent', id: 'guest-xuzhao', name: '许昭' },
      participants: timelessParticipants,
      text: '无日期场次里临时嘉宾许昭先做了自我介绍。',
      sourceTimeKnown: false,
      recordedAt,
    }),
    makeSpaceEvent(2, {
      eventId: 'tl-2',
      sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
      participants: timelessParticipants,
      text: '随后顾言确认北极星演出台本终稿已锁定。',
      sourceTimeKnown: false,
      recordedAt,
    }),
  ];
  const firstAppend = timeless.service.appendEventSources({ scope: v1Scope(), events: makeTimelessBatch('2026-10-12T08:00:00.000Z') });
  const secondAppend = timeless.service.appendEventSources({ scope: v1Scope(), events: makeTimelessBatch('2026-10-15T19:30:00.000Z') });
  assert.equal(firstAppend.inserted, 2);
  assert.equal(secondAppend.inserted, 0);
  assert.equal(secondAppend.reused, 2);

  await timeless.service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => {
      const people = parsePeopleTable(request.input, 'zh');
      const guyanRef = findPersonRef(people, '顾言');
      const xuzhaoRef = findPersonRef(people, '许昭');
      return {
        output: request.decodeOutput({
          memories: [
            makeDraft({
              title: '许昭自我介绍',
              content: `⟦${xuzhaoRef}⟧做了自我介绍。`,
              subject: { ref: xuzhaoRef },
              evidence: ['M0001'],
            }),
            makeDraft({
              title: '顾言确认北极星台本终稿锁定',
              content: `⟦${guyanRef}⟧在⟦${xuzhaoRef}⟧介绍后确认北极星演出台本终稿已锁定。`,
              subject: { ref: guyanRef },
              actors: [{ role: 'experiencer', person: { ref: guyanRef } }],
              evidence: ['M0002'],
            }),
          ],
        }),
      };
    },
  });
  timeless.service.close();
  const reopenedTimeless = createMemoryService(timeless.options);
  t.after(() => reopenedTimeless.close());

  reopenedTimeless.withRepository(repository => {
    const utterances = repository.listMemories(AGENT_ID, { kinds: ['utterance'] }).items;
    const tempUtt = utterances.find(u => u.content.includes('自我介绍'));
    const persUtt = utterances.find(u => u.content.includes('台本终稿'));
    const eventMem = repository.listMemories(AGENT_ID, { kinds: ['event'] }).items[0];
    assert.ok(tempUtt && persUtt && eventMem);
    for (const mem of [tempUtt, persUtt, eventMem]) {
      assert.equal(mem.event_date, null);
      assert.equal(mem.event_start, null);
      assert.equal(mem.known_at, null);
      assert.equal(mem.metadata.sourceTimeKnown, false);
      const decay = naturalDecayAdjustment(mem, new Date('2029-01-01T00:00:00.000Z'), decayPolicy, 0.8);
      assert.equal(decay.bypassed, true);
      assert.equal(decay.bypassReason, 'unknown-source-time');
      assert.equal(decay.scoreAdjustment, 0);
    }
    assert.equal(tempUtt.metadata.eventSource.commitSequence, 1);
    assert.equal(persUtt.metadata.eventSource.commitSequence, 2);
    assert.ok(repository.database.prepare('SELECT * FROM entities WHERE agent_id = ?').all(AGENT_ID).every(e => e.canonical_name !== '许昭'));
  }, { readOnly: true });

  const timelessSearch = await reopenedTimeless.search('北极星演出台本终稿', {
    sourceScope: v1Scope(),
    now: null,
    persistTrace: false,
  });
  assert.equal(timelessSearch.status, 'ready');
  assert.match(timelessSearch.context, /北极星/u);

  // 2. Pure date ('2026-10-12') with independent knownAt across two timezones (Asia/Shanghai & America/Los_Angeles)
  for (const timeZone of ['Asia/Shanghai', 'America/Los_Angeles']) {
    const pureDate = makeService(t, { retrieval: { timeZone } });
    pureDate.service.appendEventSources({
      scope: v1Scope(),
      events: [
        makeSpaceEvent(1, {
          eventId: `pd-1-${timeZone}`,
          sender: { kind: 'agent', id: 'guest-xuzhao', name: '许昭' },
          participants: timelessParticipants,
          text: '纯日期场次临时嘉宾许昭到场签到。',
          occurredAt: '2026-10-12',
          knownAt: '2026-10-14T10:00:00+08:00',
        }),
        makeSpaceEvent(2, {
          eventId: `pd-2-${timeZone}`,
          sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
          participants: timelessParticipants,
          text: '顾言当天在青港礼堂验收了主舞台设备。',
          occurredAt: '2026-10-12',
          knownAt: '2026-10-14T10:00:00+08:00',
        }),
      ],
    });
    await pureDate.service.processPendingEvents({
      sourceScope: v1Scope(),
      generator: async request => {
        const people = parsePeopleTable(request.input, 'zh');
        const guyanRef = findPersonRef(people, '顾言');
        return {
          output: request.decodeOutput({
            memories: [makeDraft({
              title: '顾言验收青港礼堂主舞台设备',
              content: `⟦${guyanRef}⟧在青港礼堂验收了主舞台设备。`,
              subject: { ref: guyanRef },
              actors: [{ role: 'experiencer', person: { ref: guyanRef } }],
              evidence: ['M0002'],
              time: { ref: 'M0002', offset: '0day' },
            })],
          }),
        };
      },
    });
    pureDate.service.close();
    const reopenedDate = createMemoryService(pureDate.options);
    t.after(() => reopenedDate.close());

    reopenedDate.withRepository(repository => {
      const utt = repository.listMemories(AGENT_ID, { kinds: ['utterance'] }).items.find(u => u.content.includes('到场签到'));
      const ev = repository.listMemories(AGENT_ID, { kinds: ['event'] }).items[0];
      assert.equal(utt.event_date, '2026-10-12');
      assert.equal(utt.event_start, null, `Pure date must not fabricate HH:mm:ss in ${timeZone}`);
      assert.equal(utt.known_at, '2026-10-14T02:00:00.000Z');
      assert.equal(utt.metadata.sourceTimePrecision, 'date');
      assert.equal(ev.event_date, '2026-10-12');
      assert.equal(ev.event_start, null);
      assert.ok(repository.database.prepare('SELECT * FROM entities WHERE agent_id = ?').all(AGENT_ID).every(e => e.canonical_name !== '许昭'));
    }, { readOnly: true });

    const recalled = await reopenedDate.search('2026-10-12 验收了什么', {
      sourceScope: v1Scope(),
      now: '2026-10-15T06:00:00Z',
      persistTrace: false,
    });
    assert.equal(recalled.status, 'ready');
    assert.match(recalled.context, /主舞台设备/u);
  }

  // 3. Full zoned timestamp with temporary participant
  const stamped = makeService(t);
  stamped.service.appendEventSources({
    scope: v1Scope(),
    events: [
      makeSpaceEvent(1, {
        eventId: 'ts-1',
        sender: { kind: 'agent', id: 'guest-xuzhao', name: '许昭' },
        participants: timelessParticipants,
        text: '完整时间戳场次临时嘉宾许昭完成了麦克风测试。',
        occurredAt: '2026-10-12T18:30:00+08:00',
      }),
      makeSpaceEvent(2, {
        eventId: 'ts-2',
        sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
        participants: timelessParticipants,
        text: '顾言确认明晚八点正式开演。',
        occurredAt: '2026-10-12T18:35:00+08:00',
      }),
    ],
  });
  await stamped.service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => {
      const people = parsePeopleTable(request.input, 'zh');
      const guyanRef = findPersonRef(people, '顾言');
      return {
        output: request.decodeOutput({
          memories: [makeDraft({
            title: '顾言确认明晚八点开演',
            content: `⟦${guyanRef}⟧确认明晚八点正式开演。`,
            subject: { ref: guyanRef },
            actors: [{ role: 'experiencer', person: { ref: guyanRef } }],
            temporalState: 'planned',
            evidence: ['M0002'],
            time: { ref: 'M0002', offset: '1day', clock: '20:00' },
          })],
        }),
      };
    },
  });
  stamped.service.close();
  const reopenedStamped = createMemoryService(stamped.options);
  t.after(() => reopenedStamped.close());
  reopenedStamped.withRepository(repository => {
    const tempUtt = repository.listMemories(AGENT_ID, { kinds: ['utterance'] }).items.find(u => u.content.includes('麦克风测试'));
    const ev = repository.listMemories(AGENT_ID, { kinds: ['event'] }).items[0];
    assert.equal(tempUtt.event_start, '2026-10-12T10:30:00.000Z');
    assert.equal(tempUtt.subject_role, 'unknown');
    assert.equal(ev.event_date, '2026-10-13');
    assert.equal(ev.event_start, '2026-10-13T12:00:00.000Z');
    assert.ok(repository.database.prepare('SELECT * FROM entities WHERE agent_id = ?').all(AGENT_ID).every(e => e.canonical_name !== '许昭'));
  }, { readOnly: true });
});

test('cross-batch same-key temporary source cannot be bypassed via historical entity refs while persistent evidence stays intact', async t => {
  const { options, service } = makeService(t);
  // Batch 1: Archive persistent agent-guyan (顾言) so actor_entity_bindings + entity + spans exist in DB
  service.appendEventSources({
    scope: v1Scope(),
    events: [makeSpaceEvent(1, {
      eventId: 'hist-1',
      spaceId: 'stage-hall',
      sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'agent', id: PEER_ID, name: '顾言' },
      ],
      text: '顾言负责统筹青港年度演出日程。',
    })],
  });
  const b1 = await service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => {
      const people = parsePeopleTable(request.input, 'zh');
      const guyanRef = findPersonRef(people, '顾言');
      return {
        output: request.decodeOutput({
          memories: [makeDraft({
            title: '顾言统筹青港演出日程',
            content: `⟦${guyanRef}⟧负责统筹青港年度演出日程。`,
            subject: { ref: guyanRef },
            actors: [{ role: 'experiencer', person: { ref: guyanRef } }],
            evidence: ['M0001'],
          })],
        }),
      };
    },
  });
  assert.equal(b1.memoriesStored, 1);
  const guyanEntityId = service.withRepository(
    repo => repo.getActorEntityBinding({ agentId: AGENT_ID, actorRole: 'other', actorKey: PEER_ID })?.entity_id,
    { readOnly: true },
  );
  assert.ok(guyanEntityId);

  // Batch 2A: Single message with ONLY same-key temporary:true 顾言 whose body explicitly contains "顾言"
  service.appendEventSources({
    scope: v1Scope(),
    events: [makeSpaceEvent(2, {
      eventId: 'hist-temp-only',
      spaceId: 'stage-hall',
      sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'agent', id: PEER_ID, name: '顾言', temporary: true },
      ],
      text: '大家好，顾言今天只是临时客串后台场务，顺手把谱架放到左侧。',
    })],
  });
  const b2a = await service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => {
      const people = parsePeopleTable(request.input, 'zh');
      const guyanEntries = Object.entries(people).filter(([, labels]) => labels.includes('顾言'));
      assert.equal(guyanEntries.length, 1, `Single temp-only message must not expose redundant historical P*: ${JSON.stringify(people)}`);
      assert.ok(guyanEntries[0][1].includes('临时参与者'));
      const tempRef = guyanEntries[0][0];
      return {
        output: request.decodeOutput({
          memories: [makeDraft({
            title: '临时顾言放谱架',
            content: `⟦${tempRef}⟧把谱架放到左侧。`,
            subject: { ref: tempRef },
            evidence: ['M0001'],
          })],
        }),
      };
    },
  });
  assert.equal(b2a.memoriesStored, 0);
  assert.ok(b2a.candidateResults[0].reasons.includes('temporary-participant-memory'));

  // Batch 2B: Mixed batch where M0001 has same-key temporary:true 顾言 (body contains "顾言") AND M0002 mentions historical 顾言,
  // so historical persistent P* (guyanEntityId) IS legitimately present in table.people; controlled output misuses P_hist on M0001-only!
  service.appendEventSources({
    scope: v1Scope(),
    events: [
      makeSpaceEvent(3, {
        eventId: 'hist-temp-mixed-1',
        spaceId: 'stage-hall',
        sender: { kind: 'agent', id: PEER_ID, name: '顾言' },
        participants: [
          { kind: 'agent', id: AGENT_ID, name: '铃音' },
          { kind: 'agent', id: PEER2_ID, name: '沈柚' },
          { kind: 'agent', id: PEER_ID, name: '顾言', temporary: true },
        ],
        text: '临时场务顾言刚把监听箱推上台，沈柚已经核对完舞台设备清单。',
      }),
      makeSpaceEvent(4, {
        eventId: 'hist-pers-mixed-2',
        spaceId: 'stage-hall',
        sender: { kind: 'agent', id: PEER2_ID, name: '沈柚' },
        participants: [
          { kind: 'agent', id: AGENT_ID, name: '铃音' },
          { kind: 'agent', id: PEER2_ID, name: '沈柚' },
        ],
        text: '另外老同事顾言明天上午会提交北极星最终排期表。',
      }),
    ],
  });
  const b2b = await service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => {
      const people = parsePeopleTable(request.input, 'zh');
      const tempGuyanRef = Object.entries(people).find(([, labels]) => labels.includes('顾言') && labels.includes('临时参与者'))?.[0];
      const histGuyanRef = Object.entries(people).find(([, labels]) => labels.includes('顾言') && !labels.includes('临时参与者'))?.[0];
      const shenyouRef = findPersonRef(people, '沈柚');
      assert.ok(tempGuyanRef && histGuyanRef && shenyouRef && tempGuyanRef !== histGuyanRef,
        `Expected distinct temp & historical refs in mixed batch: ${JSON.stringify(people)}`);
      return {
        output: request.decodeOutput({
          memories: [
            // 1. Misuse historical P* as subject citing ONLY temporary source M0001 -> must reject
            makeDraft({
              title: '借历史编号给临时顾言建主体',
              content: `⟦${histGuyanRef}⟧把监听箱推上台。`,
              subject: { ref: histGuyanRef },
              actors: [{ role: 'experiencer', person: { ref: histGuyanRef } }],
              evidence: ['M0001'],
            }),
            // 2. Misuse historical P* as relationship counterpart citing ONLY M0001 -> must reject
            makeDraft({
              category: 'relationship',
              key: 'stage-coop',
              target: { counterpart: { ref: histGuyanRef }, dimension: 'other' },
              title: '借历史编号建关系目标',
              content: `⟦${shenyouRef}⟧配合⟦${histGuyanRef}⟧核对设备。`,
              subject: { ref: shenyouRef },
              temporalState: 'current',
              evidence: ['M0001'],
            }),
            // 3. Misuse historical P* as belief object citing ONLY M0001 -> must reject
            makeDraft({
              category: 'belief',
              key: 'stage-skill',
              target: { ref: histGuyanRef },
              title: '借历史编号建信念目标',
              content: `⟦${shenyouRef}⟧认为⟦${histGuyanRef}⟧搬运熟练。`,
              subject: { ref: shenyouRef },
              temporalState: 'current',
              evidence: ['M0001'],
            }),
            // 4. Valid event for persistent 沈柚 citing M0001, but model wrongly puts historical P* in actors & content span ->
            //    must persist for 沈柚, strip historical P* from actors/spans/memory_entities, and restore readable literal "顾言"
            makeDraft({
              title: `⟦${shenyouRef}⟧核对与⟦${histGuyanRef}⟧搬运后的设备清单`,
              content: `⟦${shenyouRef}⟧在⟦${histGuyanRef}⟧把监听箱推上台后核对完舞台设备清单。`,
              subject: { ref: shenyouRef },
              actors: [
                { role: 'experiencer', person: { ref: shenyouRef } },
                { role: 'participant', person: { ref: histGuyanRef } },
              ],
              evidence: ['M0001'],
            }),
            // 5. Legitimate persistent candidate citing M0002 (where agent-guyan is NOT temporary) -> must persist bound to guyanEntityId
            makeDraft({
              title: '顾言明天上午提交北极星最终排期表',
              content: `⟦${histGuyanRef}⟧明天上午提交北极星最终排期表。`,
              subject: { ref: histGuyanRef },
              actors: [{ role: 'experiencer', person: { ref: histGuyanRef } }],
              temporalState: 'planned',
              evidence: ['M0002'],
            }),
          ],
        }),
      };
    },
  });

  assert.equal(b2b.memoriesStored, 2);
  for (const idx of [0, 1, 2]) {
    assert.equal(b2b.candidateResults[idx].status, 'reject');
    assert.ok(b2b.candidateResults[idx].reasons.includes('temporary-participant-memory'));
  }
  const shenyouEventId = b2b.candidateResults[3].memoryId;
  const persGuyanEventId = b2b.candidateResults[4].memoryId;
  assert.ok(shenyouEventId && persGuyanEventId);

  // Close & reopen DB from disk and verify ALL database links and search readback
  service.close();
  const reopened = createMemoryService(options);
  t.after(() => reopened.close());

  reopened.withRepository(repo => {
    const shenyouMem = repo.getMemory(shenyouEventId);
    assert.equal(shenyouMem.subject_key, PEER2_ID);
    assert.match(shenyouMem.title, /与顾言搬运后的设备清单/u);
    assert.match(shenyouMem.content, /在顾言把监听箱推上台后核对完舞台设备清单/u);

    const shenyouRoles = repo.listMemoryRoles(shenyouEventId);
    assert.ok(shenyouRoles.every(r => r.actor_key !== PEER_ID && r.actor_key !== `entity:${guyanEntityId}`));

    const shenyouEntityLinks = repo.database
      .prepare('SELECT entity_id FROM memory_entities WHERE memory_id = ?')
      .all(shenyouEventId)
      .map(r => r.entity_id);
    assert.ok(!shenyouEntityLinks.includes(guyanEntityId), `M0001 event must not link to historical guyanEntityId: ${JSON.stringify(shenyouEntityLinks)}`);

    const shenyouSpans = repo.listMemoryPersonSpans(shenyouEventId);
    assert.ok([...shenyouSpans.title, ...shenyouSpans.content].every(s => s.entity_id !== guyanEntityId));

    // Historical guyanEntityId references ONLY Batch 1 and M0002 persistent memories — zero M0001/Batch2A leaks
    const guyanRefs = repo.listEntityMemoryReferences({ agentId: AGENT_ID, entityIds: [guyanEntityId] })
      .map(ref => ref.memoryId);
    assert.ok(guyanRefs.includes(b1.candidateResults[0].memoryId));
    assert.ok(guyanRefs.includes(persGuyanEventId));
    assert.ok(!guyanRefs.includes(shenyouEventId));
    const tempUtts = repo.listMemories(AGENT_ID, { kinds: ['utterance'] }).items
      .filter(u => u.content.includes('谱架放到左侧') || u.content.includes('监听箱推上台'));
    assert.equal(tempUtts.length, 2);
    for (const utt of tempUtts) {
      assert.equal(utt.subject_role, 'unknown');
      assert.equal(utt.subject_key, '');
      assert.ok(!guyanRefs.includes(utt.id));
    }
  }, { readOnly: true });

  const searchRes = await reopened.search('核对完舞台设备清单', {
    sourceScope: v1Scope(),
    now: '2026-10-12T12:00:00Z',
    persistTrace: false,
  });
  assert.equal(searchRes.status, 'ready');
  assert.match(searchRes.context, /沈柚/u);
  assert.match(searchRes.context, /顾言/u);
  assert.doesNotMatch(searchRes.context, /在人物把监听箱推上台/u);
});

test('idempotent replay merges fixed-identity temporary normalization diagnostics without altering hash, snapshot, or status', async t => {
  const { options, service } = makeService(t, { primaryUserId: USER_ID, userName: '程砚' });
  const baseEvent = (agentTemp, userTemp) => makeSpaceEvent(1, {
    eventId: 'evt-replay-diag',
    spaceId: 'diag-hall',
    sender: { kind: 'local-user', id: USER_ID, name: '程砚' },
    participants: [
      { kind: 'agent', id: AGENT_ID, name: '铃音', ...(agentTemp ? { temporary: true } : {}) },
      { kind: 'local-user', id: USER_ID, name: '程砚', ...(userTemp ? { temporary: true } : {}) },
    ],
    text: '正常先落库，后续重放出现固定身份误标。',
  });

  // 1. Initial clean write (no warnings) + process so status becomes 'archived'
  const first = service.appendEventSources({ scope: v1Scope(), events: [baseEvent(false, false)] });
  assert.equal(first.inserted, 1);
  assert.equal(first.warnings, undefined);
  await service.processPendingEvents({
    sourceScope: v1Scope(),
    generator: async request => ({ output: request.decodeOutput({ memories: [] }) }),
  });
  const afterClean = service.listEventSourceInputs({ owner: OWNER, spaceId: 'diag-hall', commitSequence: 1 }).items[0];
  assert.equal(afterClean.status, 'archived');
  assert.equal(afterClean.metadata.eventSourceDiagnostics, undefined);
  const originalHash = afterClean.input_hash;
  const originalSourceSnapshot = afterClean.metadata.eventSource;

  // 2. Replay with recipient Agent mislabeled temporary: true -> merges diagnostic onto existing archived row
  const replayAgentMis = service.appendEventSources({ scope: v1Scope(), events: [baseEvent(true, false)] });
  assert.equal(replayAgentMis.inserted, 0);
  assert.equal(replayAgentMis.reused, 1);
  assert.equal(replayAgentMis.warnings?.length, 1);
  assert.equal(replayAgentMis.warnings[0].reason, 'recipient-agent-cannot-be-temporary');
  const afterAgentMis = service.listEventSourceInputs({ owner: OWNER, spaceId: 'diag-hall', commitSequence: 1 }).items[0];
  assert.equal(afterAgentMis.input_hash, originalHash);
  assert.equal(afterAgentMis.status, 'archived');
  assert.deepEqual(afterAgentMis.metadata.eventSource, originalSourceSnapshot);
  assert.equal(afterAgentMis.metadata.eventSourceDiagnostics?.warnings?.length, 1);
  assert.equal(afterAgentMis.metadata.eventSourceDiagnostics.warnings[0].reason, 'recipient-agent-cannot-be-temporary');

  // 3. Repeat identical mislabeled replay -> idempotent, zero duplicate warnings
  const replayAgentDup = service.appendEventSources({ scope: v1Scope(), events: [baseEvent(true, false)] });
  assert.equal(replayAgentDup.reused, 1);
  const afterAgentDup = service.listEventSourceInputs({ owner: OWNER, spaceId: 'diag-hall', commitSequence: 1 }).items[0];
  assert.equal(afterAgentDup.metadata.eventSourceDiagnostics?.warnings?.length, 1);

  // 4. Subsequent replay with fixed primaryUserId mislabeled temporary: true -> preserves old warning & appends new one
  const replayUserMis = service.appendEventSources({ scope: v1Scope(), events: [baseEvent(false, true)] });
  assert.equal(replayUserMis.reused, 1);
  assert.equal(replayUserMis.warnings?.length, 1);
  assert.equal(replayUserMis.warnings[0].reason, 'primary-user-cannot-be-temporary');
  const afterUserMis = service.listEventSourceInputs({ owner: OWNER, spaceId: 'diag-hall', commitSequence: 1 }).items[0];
  assert.equal(afterUserMis.input_hash, originalHash);
  assert.equal(afterUserMis.status, 'archived');
  assert.deepEqual(afterUserMis.metadata.eventSource, originalSourceSnapshot);
  assert.deepEqual(
    afterUserMis.metadata.eventSourceDiagnostics?.warnings?.map(w => [w.participantKind, w.participantId, w.reason]),
    [
      ['agent', AGENT_ID, 'recipient-agent-cannot-be-temporary'],
      ['local-user', USER_ID, 'primary-user-cannot-be-temporary'],
    ],
  );

  // 5. Close & reopen DB from disk -> merged diagnostics remain inspectable via listEventSourceInputs
  service.close();
  const reopened = createMemoryService(options);
  t.after(() => reopened.close());
  const persisted = reopened.listEventSourceInputs({ owner: OWNER, spaceId: 'diag-hall', commitSequence: 1 }).items[0];
  assert.equal(persisted.input_hash, originalHash);
  assert.equal(persisted.status, 'archived');
  assert.deepEqual(persisted.metadata.eventSource, originalSourceSnapshot);
  assert.deepEqual(
    persisted.metadata.eventSourceDiagnostics?.warnings?.map(w => [w.participantKind, w.participantId, w.reason]),
    [
      ['agent', AGENT_ID, 'recipient-agent-cannot-be-temporary'],
      ['local-user', USER_ID, 'primary-user-cannot-be-temporary'],
    ],
  );
});
