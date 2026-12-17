import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createDatabaseBackup,
  createMemorySearchSession,
  createMemoryService,
  importDatabaseAsAgent,
} from '../src/index.mjs';
import {
  MemoryRepository,
  modelCalendarFields,
  openMemoryDatabase,
  SCHEMA_VERSION,
  withEventSourceExecution,
} from '@suzu-memory/core';
import { isStateJudgmentPredecessor } from '../../analysis/src/state-judgment-batch.mjs';
import { stateJudgmentFixture, taskEvidence } from '../../analysis/test/state-judgment-fixture.mjs';
import { closeRetrievalWorkers } from '@suzu-memory/retriever';

const OWNER = 'product-events';
const AGENT_ID = 'agent-lingyin';
const USER_ID = 'user-chengyan';

const DECAY_POLICY = Object.freeze({
  enabled: true,
  configurationVersion: 'event-time-semantics-v1',
  floor: 0.85,
  scaleDays: 30,
  decayExponent: 0.5,
  maximumScoreReduction: 0.08,
});

function createFixture(t, defaults = {}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-event-time-semantics-'));
  t.after(async () => {
    await closeRetrievalWorkers();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });
  const options = {
    dataRoot,
    agentId: AGENT_ID,
    defaults: {
      primaryUserId: USER_ID,
      userName: '程砚',
      memoryOwner: '铃音',
      companionId: AGENT_ID,
      ...defaults,
    },
  };
  return { dataRoot, options, memory: createMemoryService(options) };
}

function v1Scope(upper = 100, clears = [], agentId = AGENT_ID, owner = OWNER) {
  return { version: 1, owner, agentId, eventUpperBound: upper, clears };
}

function v2Scope(experienceUpperBound, globalEventUpperBound, clearedThroughExperienceSequence = 0, agentId = AGENT_ID, owner = OWNER) {
  return {
    version: 2,
    owner,
    agentId,
    agentGeneration: 1,
    experienceUpperBound,
    globalEventUpperBound,
    clearedThroughExperienceSequence,
    contentRevision: 0,
  };
}

function v1Event(eventId, commitSequence, text, extra = {}) {
  const { spaceId = 'dm-chengyan', owner = OWNER, sender = { kind: 'local-user', id: USER_ID, name: '程砚' }, ...rest } = extra;
  return {
    content: { text },
    source: {
      version: 1,
      owner,
      eventId,
      spaceId,
      commitSequence,
      eventType: 'message.created',
      sender,
      recipientAgentId: AGENT_ID,
      topology: {
        kind: 'direct-user-agent-dm',
        participants: [
          { kind: 'local-user', id: USER_ID },
          { kind: 'agent', id: AGENT_ID },
        ],
      },
    },
    ...rest,
  };
}

function v2Event(eventId, experienceSequence, commitSequence, text, extra = {}) {
  const {
    spaceId = 'dm-chengyan',
    owner = OWNER,
    itemIndex = 0,
    observation,
    sender = { kind: 'local-user', id: USER_ID, name: '程砚' },
    ...rest
  } = extra;
  return {
    content: { text },
    source: {
      version: 2,
      owner,
      eventId,
      spaceId,
      commitSequence,
      eventType: 'message.created',
      sender,
      recipientAgentId: AGENT_ID,
      agentGeneration: 1,
      topology: { kind: 'space' },
      experienceRef: {
        experienceId: `exp-${experienceSequence}`,
        experienceSequence,
        itemIndex,
        sourceEventId: eventId,
      },
      ...(observation ? { observation } : {}),
    },
    ...rest,
  };
}

const emptyArchive = (memory, extra = {}) => memory.processPendingEvents({
  generator: async () => ({ output: { memories: [] }, usage: {} }),
  runMaintenance: false,
  ...extra,
});

// ---------------------------------------------------------------------------
// A1: Timeless idempotency across distant wall clocks + pre-upgrade timestamp
//     row compatibility + backup rebind + v1->v2 adoption replay.
// ---------------------------------------------------------------------------
test('A1: timeless append is idempotent across wall clocks and pre-upgrade timestamps replay cleanly across rebind and v1->v2 adoption', async t => {
  const { dataRoot, memory } = createFixture(t);
  memory.initialize();
  assert.equal(SCHEMA_VERSION, 76);

  // 1. Dateless event under wall clocks 20 months apart.
  const firstAppend = memory.appendEventSources({
    scope: v1Scope(20),
    events: [v1Event('dateless-1', 1, '程砚在青港整理北极星项目的资料。', {
      sourceTimeKnown: false,
      recordedAt: '2025-01-10T01:00:00.000Z',
    })],
  });
  assert.equal(firstAppend.inserted, 1);

  const secondAppend = memory.appendEventSources({
    scope: v1Scope(20),
    events: [v1Event('dateless-1', 1, '程砚在青港整理北极星项目的资料。', {
      recordedAt: '2026-09-20T09:00:00.000Z',
    })],
  });
  assert.equal(secondAppend.inserted, 0);
  assert.equal(secondAppend.reused, 1);
  assert.equal(secondAppend.events[0].id, firstAppend.events[0].id);

  await emptyArchive(memory);
  const datelessSource = memory.withRepository(
    repo => repo.database.prepare('SELECT occurred_at, known_at, metadata_json FROM source_records WHERE content LIKE ?').get('%北极星项目的资料%'),
    { readOnly: true },
  );
  assert.equal(datelessSource.occurred_at, null);
  assert.equal(datelessSource.known_at, null);

  // 2. Pre-upgrade timestamp row (no sourceTimeKnown / sourceTimePrecision in metadata).
  const ts = '2026-09-06T03:00:00.000Z';
  const legacyEvent = v1Event('legacy-ts-1', 2, '程砚和顾言在青港开了北极星立项会。', { occurredAt: ts });
  const initialTs = memory.appendEventSources({ scope: v1Scope(20), events: [legacyEvent] });
  assert.equal(initialTs.inserted, 1);
  // Strip any precision flags if present to simulate an authentic pre-upgrade DB row.
  memory.withRepository(repo => {
    const row = repo.database.prepare('SELECT id, metadata_json FROM memory_input_events WHERE id = ?').get(initialTs.events[0].id);
    const meta = JSON.parse(row.metadata_json);
    delete meta.sourceTimeKnown;
    delete meta.sourceTimePrecision;
    repo.database.prepare('UPDATE memory_input_events SET metadata_json = ? WHERE id = ?').run(JSON.stringify(meta), row.id);
  });

  // Replay with original call AND with explicit default timestamp flags -> reuse without conflict.
  const replayImplicit = memory.appendEventSources({ scope: v1Scope(20), events: [legacyEvent] });
  assert.equal(replayImplicit.reused, 1);
  assert.equal(replayImplicit.events[0].id, initialTs.events[0].id);

  const replayExplicit = memory.appendEventSources({
    scope: v1Scope(20),
    events: [{ ...legacyEvent, sourceTimeKnown: true, sourceTimePrecision: 'timestamp' }],
  });
  assert.equal(replayExplicit.reused, 1);
  assert.equal(replayExplicit.events[0].id, initialTs.events[0].id);

  // Real change in content or time precision throws INPUT_EVENT_CONFLICT.
  assert.throws(() => memory.appendEventSources({
    scope: v1Scope(20),
    events: [{ ...legacyEvent, content: { text: '程砚修改了会议正文。' } }],
  }), { code: 'INPUT_EVENT_CONFLICT' });
  assert.throws(() => memory.appendEventSources({
    scope: v1Scope(20),
    events: [{ ...legacyEvent, occurredAt: '2026-09-06', sourceTimePrecision: 'date' }],
  }), { code: 'INPUT_EVENT_CONFLICT' });

  await emptyArchive(memory);

  // 3. Backup export + importDatabaseAsAgent (rebind) -> replay stays idempotent.
  const backupPath = path.join(dataRoot, 'backup.sqlite');
  createDatabaseBackup({
    databasePath: memory.paths.databasePath,
    destinationPath: backupPath,
    agentId: AGENT_ID,
  });
  const reboundRoot = path.join(dataRoot, 'rebound');
  const reboundAgentId = 'agent-lingyin-rebound';
  const reboundMemory = createMemoryService({
    dataRoot: reboundRoot,
    agentId: reboundAgentId,
    defaults: { primaryUserId: USER_ID, userName: '程砚', memoryOwner: '铃音', companionId: reboundAgentId },
  });
  importDatabaseAsAgent({
    databasePath: reboundMemory.paths.databasePath,
    sourcePath: backupPath,
    agentId: reboundAgentId,
  });
  const reboundEvent = {
    ...legacyEvent,
    source: {
      ...legacyEvent.source,
      recipientAgentId: reboundAgentId,
      topology: {
        kind: 'direct-user-agent-dm',
        participants: [
          { kind: 'local-user', id: USER_ID },
          { kind: 'agent', id: reboundAgentId },
        ],
      },
    },
  };
  const reboundReplay = reboundMemory.appendEventSources({
    scope: v1Scope(20, [], reboundAgentId),
    events: [{ ...reboundEvent, sourceTimeKnown: true, sourceTimePrecision: 'timestamp' }],
  });
  assert.equal(reboundReplay.reused, 1);

  // 4. v1 -> v2 source adoption -> replay as v2 stays idempotent.
  const adoptScope = v2Scope(10, 20, 0, reboundAgentId);
  reboundMemory.adoptExperienceSourceEvidence({
    scope: adoptScope,
    consumedThroughExperienceSequence: 2,
    resolveSource: (ev) => ({
      version: 2,
      owner: ev.owner,
      eventId: ev.eventId,
      spaceId: ev.spaceId,
      commitSequence: ev.commitSequence,
      eventType: ev.eventType,
      sender: ev.sender,
      recipientAgentId: reboundAgentId,
      agentGeneration: 1,
      topology: ev.topology,
      experienceRef: {
        experienceId: `exp-${ev.commitSequence}`,
        experienceSequence: ev.commitSequence,
        itemIndex: 0,
        sourceEventId: ev.eventId,
      },
    }),
  });
  const v2Replay = reboundMemory.appendEventSources({
    scope: adoptScope,
    events: [{
      occurredAt: ts,
      sourceTimeKnown: true,
      sourceTimePrecision: 'timestamp',
      content: legacyEvent.content,
      source: {
        ...reboundEvent.source,
        version: 2,
        agentGeneration: 1,
        experienceRef: {
          experienceId: 'exp-2',
          experienceSequence: 2,
          itemIndex: 0,
          sourceEventId: 'legacy-ts-1',
        },
      },
    }],
  });
  assert.equal(v2Replay.reused, 1);
});

// ---------------------------------------------------------------------------
// A2: Pure date, invalid/contradictory inputs, pure date + full knownAt,
//     and knownAt without occurredAt rejection.
// ---------------------------------------------------------------------------
test('A2: appendEventSources validates pure dates, independent knownAt precision, and rejects invalid/contradictory inputs', async t => {
  const { memory } = createFixture(t);

  // Valid pure date (omitted knownAt).
  const pureDate = memory.appendEventSources({
    scope: v1Scope(20),
    events: [v1Event('pure-date-1', 1, '程砚决定在青港办读书会。', { occurredAt: '2026-09-06' })],
  });
  assert.equal(pureDate.inserted, 1);
  assert.equal(pureDate.events[0].occurred_at, '2026-09-06');
  assert.equal(pureDate.events[0].known_at, '2026-09-06');

  // Invalid date & contradictory flags -> EVENT_SOURCE_INVALID.
  assert.throws(() => memory.appendEventSources({
    scope: v1Scope(20),
    events: [v1Event('bad-date', 2, '非法日期', { occurredAt: '2026-02-30' })],
  }), { code: 'EVENT_SOURCE_INVALID' });
  assert.throws(() => memory.appendEventSources({
    scope: v1Scope(20),
    events: [v1Event('contradict', 2, '矛盾标志', { sourceTimeKnown: true })],
  }), { code: 'EVENT_SOURCE_INVALID' });

  // Absent occurredAt / sourceTimeKnown: false with valid knownAt -> EVENT_SOURCE_INVALID.
  assert.throws(() => memory.appendEventSources({
    scope: v1Scope(20),
    events: [v1Event('known-no-occ', 2, '无发生时间但带获知时间', { knownAt: '2026-09-08T10:00:00Z' })],
  }), { code: 'EVENT_SOURCE_INVALID' });
  assert.throws(() => memory.appendEventSources({
    scope: v1Scope(20),
    events: [v1Event('false-with-known', 2, '显式未知但带获知时间', {
      sourceTimeKnown: false,
      knownAt: '2026-09-08T10:00:00Z',
    })],
  }), { code: 'EVENT_SOURCE_INVALID' });

  // Pure date occurredAt + full timestamp knownAt.
  const mixed = memory.appendEventSources({
    scope: v1Scope(20),
    events: [v1Event('date-plus-known', 2, '程砚在青港寄出了北极星合同。', {
      occurredAt: '2026-09-06',
      knownAt: '2026-09-08T10:00:00+08:00',
    })],
  });
  assert.equal(mixed.inserted, 1);
  assert.equal(mixed.events[0].occurred_at, '2026-09-06');
  assert.equal(mixed.events[0].known_at, '2026-09-08T02:00:00.000Z');

  // Changing knownAt on replay throws INPUT_EVENT_CONFLICT.
  assert.throws(() => memory.appendEventSources({
    scope: v1Scope(20),
    events: [v1Event('date-plus-known', 2, '程砚在青港寄出了北极星合同。', {
      occurredAt: '2026-09-06',
      knownAt: '2026-09-09T10:00:00+08:00',
    })],
  }), { code: 'INPUT_EVENT_CONFLICT' });

  await emptyArchive(memory);
  const utterance = memory.withRepository(
    repo => repo.database.prepare("SELECT event_date, event_start, known_at FROM memory_nodes WHERE kind = 'utterance' AND content LIKE ?").get('%北极星合同%'),
    { readOnly: true },
  );
  assert.equal(utterance.event_date, '2026-09-06');
  assert.equal(utterance.event_start, null);
  assert.equal(utterance.known_at, '2026-09-08T02:00:00.000Z');
});

// ---------------------------------------------------------------------------
// A3: Dual-timezone extraction prompt headers & clock: 'now' on pure date.
// ---------------------------------------------------------------------------
test('A3: extraction renders three-state headers and independent knownAt across Shanghai and New York without drifting pure dates', async t => {
  for (const [timeZone, expectedKnownAtHeader, expectedTsHeader] of [
    ['Asia/Shanghai', '2026-09-08T10:00:00.000+08:00', '2026-09-06T10:30:00.000+08:00 (Sun)'],
    ['America/New_York', '2026-09-07T22:00:00.000-04:00', '2026-09-05T22:30:00.000-04:00 (Sat)'],
  ]) {
    const { memory } = createFixture(t, { retrieval: { timeZone } });
    memory.appendEventSources({
      scope: v1Scope(20),
      events: [
        v1Event('m-none', 1, '程砚平时喜欢喝青港手冲咖啡。', {
          sourceTimeKnown: false,
          recordedAt: '2026-12-01T12:00:00.000Z',
        }),
        v1Event('m-date', 2, '我现在把北极星周报发给顾言。', {
          occurredAt: '2026-09-06',
          knownAt: '2026-09-08T10:00:00+08:00',
        }),
        v1Event('m-ts', 3, '程砚和沈柚约在青港书店见面。', {
          occurredAt: '2026-09-06T02:30:00.000Z',
        }),
      ],
    });

    let sentInput = '';
    const res = await memory.processPendingEvents({
      sourceScope: v1Scope(20),
      runMaintenance: false,
      generator: async (request) => {
        if (!sentInput) sentInput = request.input;
        return {
          output: {
            memories: [{
              category: 'event',
              title: '发送北极星周报',
              content: '⟦P2⟧把北极星周报发给了顾言。',
              subject: { ref: 'P2' },
              actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
              temporalState: 'completed',
              time: { ref: 'M0002', clock: 'now' },
              importance: 0.7,
              confidence: 0.9,
              evidence: ['M0002'],
            }],
          },
          usage: {},
        };
      },
    });
    assert.equal(res.eventsProcessed, 3);
    assert.match(sentInput, /\[M0001\] \[unknown\] /);
    assert.doesNotMatch(sentInput, /2026-12-01/);
    assert.match(sentInput, /\[M0002\] \[2026-09-06 \(Sun\)\] /);
    assert.ok(sentInput.includes(`[获知时间=${expectedKnownAtHeader}]`), `expected knownAt header ${expectedKnownAtHeader} in:\n${sentInput}`);
    assert.ok(sentInput.includes(`[M0003] [${expectedTsHeader}]`), `expected timestamp header ${expectedTsHeader} in:\n${sentInput}`);

    const archivedEvent = memory.withRepository(
      repo => repo.database.prepare("SELECT event_date, event_start FROM memory_nodes WHERE kind = 'event' AND title = '发送北极星周报'").get(),
      { readOnly: true },
    );
    assert.equal(archivedEvent.event_date, '2026-09-06');
    assert.equal(archivedEvent.event_start, null);
  }
});

// ---------------------------------------------------------------------------
// A4: Same-DB contrast between historical ungrounded sourceTimeKnown: false
//     placeholders and newly archived explicitEventTime: true dateless events.
// ---------------------------------------------------------------------------
test('A4: suppresses historical sourceTimeKnown=false placeholders while honoring verified explicitEventTime without natural decay', async t => {
  const { memory } = createFixture(t);
  memory.initialize();

  // 1. Historical ungrounded sourceTimeKnown: false row with placeholder times.
  memory.withRepository(repo => {
    repo.upsertMemory({
      id: 'legacy-placeholder-node',
      agentId: AGENT_ID,
      kind: 'event',
      layer: 'episodic',
      title: '历史占位记录',
      content: '程砚提到过一盏旧台灯。',
      subjectRole: 'user',
      subjectKey: USER_ID,
      eventDate: '2025-05-01',
      eventStart: '2025-05-01T00:00:00.000Z',
      knownAt: '2025-05-01T00:00:00.000Z',
      recordedAt: '2025-05-01T00:00:00.000Z',
      metadata: {
        sourceTimeKnown: false,
        expectedDate: '2025-05-01',
      },
    });
  });

  // 2. Newly archived dateless source explicitly stating 2025-05-01.
  memory.appendEventSources({
    scope: v1Scope(20),
    events: [v1Event('dateless-stated-date', 1, '程砚在 2025-05-01 去过青港灯塔。', {
      sourceTimeKnown: false,
      recordedAt: '2026-08-01T00:00:00.000Z',
    })],
  });
  await memory.processPendingEvents({
    sourceScope: v1Scope(20),
    runMaintenance: false,
    generator: async () => ({
      output: {
        memories: [{
          category: 'event',
          title: '青港灯塔之行',
          content: '⟦P2⟧在 2025-05-01 去过青港灯塔。',
          subject: { ref: 'P2' },
          actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
          temporalState: 'completed',
          time: { date: '2025-05-01' },
          importance: 0.7,
          confidence: 0.9,
          evidence: ['M0001'],
        }],
      },
      usage: {},
    }),
  });

  const rows = memory.withRepository(repo => ({
    legacy: repo.getMemory('legacy-placeholder-node'),
    stated: repo.database.prepare("SELECT * FROM memory_nodes WHERE kind = 'event' AND title = '青港灯塔之行'").get(),
  }), { readOnly: true });
  rows.stated.metadata = JSON.parse(rows.stated.metadata_json);

  // Verify modelCalendarFields on both.
  const legacyModel = modelCalendarFields(rows.legacy, ['eventDate', 'eventStart', 'knownAt', 'expectedDate']);
  assert.equal(legacyModel.sourceTimeKnown, false);
  assert.equal(legacyModel.eventDate, null);
  assert.equal(legacyModel.eventStart, null);
  assert.equal(legacyModel.expectedDate, undefined);

  assert.equal(rows.stated.metadata.sourceTimeKnown, false);
  assert.equal(rows.stated.metadata.explicitEventTime, true);
  assert.equal(rows.stated.known_at, null);
  const statedModel = modelCalendarFields(rows.stated, ['eventDate', 'eventStart', 'knownAt']);
  assert.equal(statedModel.eventDate, '2025-05-01');
  assert.equal(statedModel.knownAt, null);

  // Absolute date search hits ONLY the verified stated-date node, never the historical placeholder.
  const dateSearch = await memory.search('2025-05-01', {
    now: new Date('2026-09-10T00:00:00Z'),
    persistTrace: false,
    options: { strictCalendar: true, language: 'zh' },
  });
  assert.equal(dateSearch.status, 'ready');
  assert.ok(dateSearch.records.some(r => r.memoryId === rows.stated.id));
  assert.ok(!dateSearch.records.some(r => r.memoryId === 'legacy-placeholder-node'));
  assert.match(dateSearch.context, /\[事件日期：2025-05-01\]/);
  assert.doesNotMatch(dateSearch.context, /来源发言日/);
  assert.doesNotMatch(dateSearch.context, /获知时间/);

  // Searching the legacy placeholder directly must never leak its placeholder 2025-05-01.
  const legacySearch = await memory.search('旧台灯', {
    now: new Date('2026-09-10T00:00:00Z'),
    persistTrace: false,
    options: { language: 'zh' },
  });
  const legacyRec = legacySearch.records.find(r => r.memoryId === 'legacy-placeholder-node');
  assert.ok(legacyRec);
  assert.match(legacyRec.text, /\[时间未知\]/);
  assert.doesNotMatch(legacyRec.text, /2025-05-01/);

  // Natural decay under distant wall clocks -> scoreAdjustment === 0 and identical score/ranking.
  const near = await memory.search('青港灯塔', {
    now: new Date('2026-06-01T00:00:00Z'),
    persistTrace: false,
    options: { naturalDecay: DECAY_POLICY },
  });
  const far = await memory.search('青港灯塔', {
    now: new Date('2029-06-01T00:00:00Z'),
    persistTrace: false,
    options: { naturalDecay: DECAY_POLICY },
  });
  const nearCand = near.candidates.find(c => c.memoryId === rows.stated.id);
  const farCand = far.candidates.find(c => c.memoryId === rows.stated.id);
  assert.equal(nearCand.naturalDecay.scoreAdjustment, 0);
  assert.equal(farCand.naturalDecay.scoreAdjustment, 0);
  assert.equal(nearCand.score, farCand.score);
  assert.deepEqual(near.candidates.map(c => c.memoryId), far.candidates.map(c => c.memoryId));
});

// ---------------------------------------------------------------------------
// A5 & A6: search & searchSession with now: null, plus naturalDecay invariance
//          vs pure-date / timestamp controls.
// ---------------------------------------------------------------------------
test('A5 & A6: search and searchSession support now: null and exempt dateless records from naturalDecay while decaying controls', async t => {
  const { memory } = createFixture(t);
  memory.appendEventSources({
    scope: v1Scope(20),
    events: [
      v1Event('a5-dateless', 1, '程砚在青港码头修好了旧望远镜。', {
        sourceTimeKnown: false,
        recordedAt: '2024-01-01T00:00:00.000Z',
      }),
      v1Event('a5-date', 2, '程砚在青港天文台调试望远镜支架。', {
        occurredAt: '2026-09-06',
      }),
      v1Event('a5-ts', 3, '程砚和顾言在青港屋顶测试望远镜镜片。', {
        occurredAt: '2026-09-06T03:00:00.000Z',
      }),
    ],
  });
  await emptyArchive(memory);

  // A5: relative query with now: null does not throw or backfill today.
  const rel = await memory.search('昨天青港望远镜怎么样', {
    now: null,
    persistTrace: false,
    options: { naturalDecay: DECAY_POLICY },
  });
  assert.equal(rel.status, 'ready');
  assert.equal(rel.temporal.matched, false);
  assert.ok(rel.candidates.length >= 3);

  // A5: absolute date query with now: null matches 2026-09-06.
  const abs = await memory.search('2026-09-06 青港望远镜', {
    now: null,
    persistTrace: false,
    options: { strictCalendar: true },
  });
  assert.equal(abs.status, 'ready');
  assert.equal(abs.temporal.matched, true);
  assert.ok(abs.records.some(r => r.text.includes('天文台调试望远镜支架')));

  // A5: createMemorySearchSession with now: null.
  const session = createMemorySearchSession({ memory, searchOptions: { now: null }, language: 'zh' });
  t.after(() => session.close());
  await assert.rejects(() => session.execute({ query: '望远镜', offset: '-1day' }), { code: 'INVALID_MEMORY_QUERY' });
  await assert.rejects(() => session.execute({ query: '望远镜', order: 'latest' }), { code: 'INVALID_MEMORY_QUERY' });
  const sessAbs = await session.execute({ query: '望远镜', date: '2026-09-06' });
  assert.equal(sessAbs.status, 'ready');
  assert.match(sessAbs.text, /\[2026-09-06\] .*天文台调试望远镜支架/);
  assert.match(sessAbs.text, /\[2026-09-06 11:00 \+08:00\] .*测试望远镜镜片/);

  // A6: naturalDecay across 3-year wall-clock shift & dual timezone pure-date stability.
  const queryText = '青港望远镜';
  const at2026 = await memory.search(queryText, {
    now: new Date('2026-09-10T10:00:00+08:00'),
    persistTrace: false,
    options: { naturalDecay: DECAY_POLICY, timeZone: 'Asia/Shanghai' },
  });
  const at2029 = await memory.search(queryText, {
    now: new Date('2029-09-10T10:00:00+08:00'),
    persistTrace: false,
    options: { naturalDecay: DECAY_POLICY, timeZone: 'Asia/Shanghai' },
  });
  const at2026Ny = await memory.search(queryText, {
    now: new Date('2026-09-10T10:00:00-04:00'),
    persistTrace: false,
    options: { naturalDecay: DECAY_POLICY, timeZone: 'America/New_York' },
  });

  const findByContent = (res, snippet) => res.candidates.find(c => c.content.includes(snippet));
  const dateless2026 = findByContent(at2026, '旧望远镜');
  const dateless2029 = findByContent(at2029, '旧望远镜');
  assert.equal(dateless2026.naturalDecay.scoreAdjustment, 0);
  assert.equal(dateless2026.naturalDecay.bypassed, true);
  assert.equal(dateless2026.naturalDecay.bypassReason, 'unknown-source-time');
  assert.equal(dateless2029.naturalDecay.scoreAdjustment, 0);
  assert.equal(dateless2026.score, dateless2029.score);

  const date2026 = findByContent(at2026, '天文台调试望远镜支架');
  const date2029 = findByContent(at2029, '天文台调试望远镜支架');
  const date2026Ny = findByContent(at2026Ny, '天文台调试望远镜支架');
  assert.ok(date2026.naturalDecay.scoreAdjustment < 0);
  assert.ok(date2029.naturalDecay.scoreAdjustment < date2026.naturalDecay.scoreAdjustment);
  assert.equal(date2026.naturalDecay.ageDays, 4);
  assert.equal(date2026Ny.naturalDecay.ageDays, 4);
  assert.equal(date2026.naturalDecay.scoreAdjustment, date2026Ny.naturalDecay.scoreAdjustment);

  const ts2026 = findByContent(at2026, '测试望远镜镜片');
  const ts2029 = findByContent(at2029, '测试望远镜镜片');
  assert.ok(ts2026.naturalDecay.scoreAdjustment < 0);
  assert.ok(ts2029.naturalDecay.scoreAdjustment < ts2026.naturalDecay.scoreAdjustment);
});

// ---------------------------------------------------------------------------
// A7: >500 Product Events with chunkPolicy enabled + EXPLAIN QUERY PLAN
//     partial-index coverage + no COUNT(*) + processing blocker + global order.
// ---------------------------------------------------------------------------
test('A7: chunkPolicy maintenance and claimPendingInputEvents use unified partial indexes without full scan or COUNT(*)', async t => {
  const { memory } = createFixture(t);
  const totalEvents = 510;
  // Insert in reverse experienceSequence order with inverted commitSequence to prove ordering uses unified index, not rowid or commitSequence.
  const events = [];
  for (let exp = totalEvents; exp >= 1; exp--) {
    const commit = totalEvents - exp + 1;
    events.push(v2Event(`v2-ev-${exp}`, exp, commit, `第 ${exp} 条北极星无日期记录。`, {
      sourceTimeKnown: false,
      sender: exp % 2 === 0
        ? { kind: 'agent', id: AGENT_ID, name: '铃音' }
        : { kind: 'local-user', id: USER_ID, name: '程砚' },
      metadata: { host: { turnId: `turn-${Math.ceil(exp / 2)}` } },
    }));
  }
  // Scope covers 1..510; we also append 10 future events (511..520) under wider scope, then run under scope(510, 600, cleared=5).
  const futureEvents = Array.from({ length: 10 }, (_, i) => {
    const exp = totalEvents + i + 1;
    return v2Event(`v2-future-${exp}`, exp, 600 + i, `未来越界记录 ${exp}。`, { sourceTimeKnown: false });
  });
  memory.appendEventSources({ scope: v2Scope(520, 700, 0), events: [...events, ...futureEvents] });
  // Other-domain noise.
  memory.appendEventSources({
    scope: v1Scope(50, [], AGENT_ID, 'other-owner'),
    events: [v1Event('other-domain-1', 1, '他域干扰记录。', { owner: 'other-owner', sourceTimeKnown: false })],
  });

  // Scope excludes exp 1..5 (cleared) and exp 511..520 (future) and other-owner.
  const runScope = v2Scope(510, 600, 5);

  // Capture the ACTUAL SQL queries executed by listInputEvents (pending, processing, archived DESC),
  // verify EXPLAIN QUERY PLAN uses memory_input_events_source_order_v2 without SCAN or TEMP B-TREE, and assert zero COUNT(*).
  const countSqlSeen = [];
  const explainedPlans = [];
  const inspectDb = openMemoryDatabase(memory.paths.databasePath, { readOnly: true });
  try {
    const inspectRepo = new MemoryRepository(inspectDb);
    const origPrepare = inspectDb.prepare.bind(inspectDb);
    inspectDb.prepare = (sql) => {
      if (/COUNT\(\*\)/i.test(sql)) countSqlSeen.push(sql);
      const stmt = origPrepare(sql);
      if (/SELECT \* FROM memory_input_events/i.test(sql) && /ORDER BY/i.test(sql)) {
        const origAll = stmt.all.bind(stmt);
        stmt.all = (...args) => {
          const plan = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(r => r.detail).join(' | ');
          explainedPlans.push({ sql: sql.replace(/\s+/g, ' ').trim(), plan });
          return origAll(...args);
        };
      }
      return stmt;
    };
    withEventSourceExecution(inspectRepo, () => {
      const pendingPage = inspectRepo.listInputEvents(AGENT_ID, { statuses: ['pending'], limit: 500, includeTotal: false, sourceOrder: true });
      assert.equal(pendingPage.items.length, 500);
      assert.equal(pendingPage.hasMore, true);
      assert.equal(pendingPage.total, undefined);
      assert.equal(pendingPage.items[0].metadata.eventSource.experienceRef.experienceSequence, 6);
      assert.equal(pendingPage.items[499].metadata.eventSource.experienceRef.experienceSequence, 505);

      inspectRepo.listInputEvents(AGENT_ID, {
        statuses: ['processing'],
        limit: 1,
        includeTotal: false,
        sourceOrder: true,
        beforeSourceEvent: pendingPage.items[0],
      });
      inspectRepo.listInputEvents(AGENT_ID, {
        statuses: ['archived'],
        limit: 500,
        includeTotal: false,
        sourceOrder: true,
        descending: true,
        beforeSourceEvent: pendingPage.items[20],
      });
    }, { sourceScope: runScope });
  } finally {
    inspectDb.close();
  }
  assert.deepEqual(countSqlSeen, []);
  assert.equal(explainedPlans.length, 3);
  for (const { plan } of explainedPlans) {
    assert.match(plan, /USING INDEX memory_input_events_source_order_v2/);
    assert.doesNotMatch(plan, /USE TEMP B-TREE/);
    assert.doesNotMatch(plan, /\bSCAN memory_input_events\b/);
  }

  // Verify preceding processing event blocks chunk selection.
  const blockerId = memory.withRepository((repo) => {
    const first = repo.listInputEvents(AGENT_ID, { statuses: ['pending'], limit: 1, includeTotal: false, sourceOrder: true }).items[0];
    repo.database.prepare("UPDATE memory_input_events SET status = 'processing' WHERE id = ?").run(first.id);
    return first.id;
  }, { sourceScope: runScope });
  const blocked = await memory.processPendingEvents({
    sourceScope: runScope,
    chunkPolicy: { maximumCoreMessages: 20, maximumCoreCharacters: 20_000, maximumContextCharacters: 4_000, maximumRequestCharacters: 40_000, flush: true },
    generator: async () => ({ output: { memories: [] }, usage: {} }),
    runMaintenance: false,
  });
  assert.equal(blocked.status, 'waiting');
  assert.equal(blocked.reason, 'processing-preceding-events');

  // Restore blocker to pending and run two real chunkPolicy batches, verifying exact global experienceSequence order & previous archived context.
  memory.withRepository((repo) => {
    repo.database.prepare("UPDATE memory_input_events SET status = 'pending' WHERE id = ?").run(blockerId);
  });
  const capturedBatches = [];
  const chunkPolicy = {
    maximumCoreMessages: 20,
    maximumCoreCharacters: 20_000,
    maximumContextCharacters: 4_000,
    maximumRequestCharacters: 40_000,
    flush: true,
  };
  const processedCounts = [];
  for (let round = 0; round < 2; round++) {
    const res = await memory.processPendingEvents({
      sourceScope: runScope,
      chunkPolicy,
      runMaintenance: false,
      generator: async (req) => {
        capturedBatches.push(req.input);
        return { output: { memories: [] }, usage: {} };
      },
    });
    assert.equal(res.status, 'processed');
    processedCounts.push(res.eventsProcessed);
  }
  assert.deepEqual(processedCounts, [19, 20]);
  assert.match(capturedBatches[0], /\[M0001\] \[unknown\] .*第 6 条北极星无日期记录/);
  assert.match(capturedBatches[0], /\[M0019\] \[unknown\] .*第 24 条北极星无日期记录/);
  assert.match(capturedBatches[1], /第 24 条北极星无日期记录/); // previous archived boundary context
  assert.match(capturedBatches[1], /\[M0001\] \[unknown\] .*第 25 条北极星无日期记录/);
  assert.match(capturedBatches[1], /\[M0020\] \[unknown\] .*第 44 条北极星无日期记录/);

  // Verify v1 partial index EXPLAIN QUERY PLAN as well.
  const v1Plans = [];
  const v1Db = openMemoryDatabase(memory.paths.databasePath, { readOnly: true });
  try {
    const v1Repo = new MemoryRepository(v1Db);
    const origPrepare = v1Db.prepare.bind(v1Db);
    v1Db.prepare = (sql) => {
      const stmt = origPrepare(sql);
      if (/SELECT \* FROM memory_input_events/i.test(sql) && /ORDER BY/i.test(sql)) {
        const origAll = stmt.all.bind(stmt);
        stmt.all = (...args) => {
          v1Plans.push(origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(r => r.detail).join(' | '));
          return origAll(...args);
        };
      }
      return stmt;
    };
    withEventSourceExecution(v1Repo, () => {
      v1Repo.listInputEvents(AGENT_ID, { statuses: ['pending'], limit: 50, includeTotal: false, sourceOrder: true });
    }, { sourceScope: v1Scope(50, [], AGENT_ID, 'other-owner') });
  } finally {
    v1Db.close();
  }
  assert.equal(v1Plans.length, 1);
  assert.match(v1Plans[0], /USING INDEX memory_input_events_source_order_v1/);
  assert.doesNotMatch(v1Plans[0], /USE TEMP B-TREE/);

  // Direct claimPendingInputEvents also respects global order & never claims future/cleared/other-domain records.
  const claimed = memory.withRepository((repo) => repo.claimPendingInputEvents(AGENT_ID, {
    workerId: 'worker-a7',
    maximumEvents: 10,
  }), { sourceScope: runScope });
  assert.deepEqual(
    claimed.events.map(ev => ev.metadata.eventSource.experienceRef.experienceSequence),
    [45, 46, 47, 48, 49, 50, 51, 52, 53, 54],
  );
  // Confirm future (511..520), cleared (1..5), and other-owner remain pending (never claimed or archived).
  const untouched = memory.withRepository(repo => repo.database.prepare(`
    SELECT COUNT(*) AS count FROM memory_input_events
    WHERE status = 'pending'
      AND (json_extract(metadata_json, '$.eventSource.experienceRef.experienceSequence') <= 5
        OR json_extract(metadata_json, '$.eventSource.experienceRef.experienceSequence') > 510
        OR json_extract(metadata_json, '$.eventSource.owner') = 'other-owner')
  `).get().count, { readOnly: true });
  assert.equal(untouched, 16);
});

// ---------------------------------------------------------------------------
// A8: End-to-end relative order, revision direction, established_from vs
//     supersedes, delayed-observation dual-order conflict, cross-domain
//     non-comparability, inverted wall clocks, DB reopen, dual system dates,
//     inline + worker + searchSession, plus pure-date & timestamp controls.
// ---------------------------------------------------------------------------
test('A8: dateless end-to-end preserves relevance ranking, renders verifiable source order & revision links, handles delayed-observation conflict, and stays invariant across reopen and system dates', async t => {
  const { options, memory } = createFixture(t);

  // 1. Append same-domain dateless v2 events:
  //    - ev-old (exp 1, commit 1): HIGHER write wall clock (2026-09-20) and boosted lexical match ("北极星灯塔核心部署方案")
  //    - ev-new (exp 2, commit 2): EARLIER write wall clock (2025-01-01), supersedes ev-old
  //    - ev-fix (exp 3, commit 3): SAME wall clock (2025-01-01), corrects ev-new
  //    - ev-delay-a (exp 4, commit 20): delayed observation A (commit 20 arrived at exp 4)
  //    - ev-delay-b (exp 5, commit 10): delayed observation B (commit 10 arrived at exp 5, opposite commitSequence vs experienceSequence!)
  //    - controls: pure date (2026-09-06) & full timestamp (2026-09-06T14:30:00+08:00)
  const mainScope = v2Scope(10, 50, 0);
  memory.appendEventSources({
    scope: mainScope,
    events: [
      v2Event('ev-old', 1, 1, '程砚起草了北极星灯塔核心部署方案初稿，计划部署在青港西区。', {
        sourceTimeKnown: false,
        recordedAt: '2026-09-20T00:00:00.000Z',
      }),
      v2Event('ev-new', 2, 2, '程砚把北极星灯塔部署方案改为青港东区码头。', {
        sourceTimeKnown: false,
        recordedAt: '2025-01-01T00:00:00.000Z',
      }),
      v2Event('ev-fix', 3, 3, '程砚更正北极星灯塔部署细节，由顾言负责东区码头复核。', {
        sourceTimeKnown: false,
        recordedAt: '2025-01-01T00:00:00.000Z',
      }),
      v2Event('ev-delay-a', 4, 20, '延后观察记录甲：北极星信号站设定为夜间巡检模式。', {
        sourceTimeKnown: false,
        recordedAt: '2025-02-01T00:00:00.000Z',
      }),
      v2Event('ev-delay-b', 5, 10, '延后观察记录乙：北极星信号站设定为全天值守模式。', {
        sourceTimeKnown: false,
        recordedAt: '2025-02-01T00:00:00.000Z',
        observation: { eventId: 'obs-delay-b', commitSequence: 30 },
      }),
      v2Event('ev-ctrl-date', 6, 31, '程砚在青港记录了北极星纯日期对照条目。', {
        occurredAt: '2026-09-06',
      }),
      v2Event('ev-ctrl-ts', 7, 32, '程砚在青港记录了北极星完整时间戳对照条目。', {
        occurredAt: '2026-09-06T14:30:00+08:00',
      }),
    ],
  });

  // Archive via real offline extraction pipeline with controlled deterministic output.
  await memory.processPendingEvents({
    sourceScope: mainScope,
    runMaintenance: false,
    generator: async () => ({
      output: {
        memories: [
          {
            category: 'event',
            title: '北极星灯塔核心部署方案初稿',
            content: '⟦P2⟧起草了北极星灯塔核心部署方案初稿，计划部署在青港西区。',
            subject: { ref: 'P2' },
            actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
            temporalState: 'completed',
            importance: 0.9,
            confidence: 0.95,
            evidence: ['M0001'],
          },
          {
            category: 'event',
            title: '北极星灯塔部署方案更新',
            content: '⟦P2⟧把北极星灯塔部署方案更新为青港东区码头。',
            subject: { ref: 'P2' },
            actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
            temporalState: 'completed',
            importance: 0.7,
            confidence: 0.95,
            evidence: ['M0002'],
          },
          {
            category: 'event',
            title: '北极星灯塔部署细节更正',
            content: '⟦P2⟧更正北极星灯塔部署细节，由顾言负责东区码头复核。',
            subject: { ref: 'P2' },
            actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
            temporalState: 'completed',
            importance: 0.7,
            confidence: 0.95,
            evidence: ['M0003'],
          },
          {
            category: 'event',
            title: '北极星信号站模式甲',
            content: '北极星信号站设定为夜间巡检模式。',
            subject: { ref: 'P2' },
            actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
            temporalState: 'completed',
            importance: 0.7,
            confidence: 0.9,
            evidence: ['M0004'],
          },
          {
            category: 'event',
            title: '北极星信号站模式乙',
            content: '北极星信号站设定为全天值守模式。',
            subject: { ref: 'P2' },
            actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
            temporalState: 'completed',
            importance: 0.7,
            confidence: 0.9,
            evidence: ['M0005'],
          },
        ],
      },
      usage: {},
    }),
  });

  // Wire revision edges (supersedes & corrects), established_from basis-only pair, and an unsequenced cross-domain node.
  const ids = memory.withRepository(repo => {
    const byTitle = title => repo.database.prepare("SELECT id FROM memory_nodes WHERE kind = 'event' AND title = ?").get(title).id;
    const oldId = byTitle('北极星灯塔核心部署方案初稿');
    const newId = byTitle('北极星灯塔部署方案更新');
    const fixId = byTitle('北极星灯塔部署细节更正');
    const delayAId = byTitle('北极星信号站模式甲');
    const delayBId = byTitle('北极星信号站模式乙');

    repo.database.prepare("UPDATE memory_nodes SET status = 'superseded' WHERE id = ?").run(oldId);
    repo.upsertEdge({ agentId: AGENT_ID, fromMemoryId: newId, toMemoryId: oldId, relation: 'supersedes', weight: 0.95, confidence: 0.95 });
    repo.upsertEdge({ agentId: AGENT_ID, fromMemoryId: fixId, toMemoryId: newId, relation: 'corrects', weight: 0.95, confidence: 0.95 });

    // established_from pair (basis node has status = 'superseded' with ONLY established_from incoming edge).
    const src1 = repo.listMemorySources(oldId)[0].id;
    repo.upsertMemory({
      id: 'mem-basis-inferred',
      agentId: AGENT_ID,
      kind: 'preference',
      layer: 'semantic',
      stateFamily: 'preference',
      representationLayer: 'inferred',
      status: 'superseded',
      title: '北极星巡检偏好推断',
      content: '程砚似乎偏好青港东区码头巡检路线。',
      subjectRole: 'user',
      subjectKey: USER_ID,
      recordedAt: '2025-01-01T00:00:00.000Z',
      metadata: { sourceTimeKnown: false, sourceTimePrecision: 'none' },
    });
    repo.linkSource('mem-basis-inferred', src1, 'evidence');
    repo.upsertMemory({
      id: 'mem-basis-established',
      agentId: AGENT_ID,
      kind: 'preference',
      layer: 'semantic',
      stateFamily: 'preference',
      representationLayer: 'established',
      status: 'active',
      title: '北极星巡检偏好已确立',
      content: '程砚确立偏好青港东区码头巡检路线。',
      subjectRole: 'user',
      subjectKey: USER_ID,
      recordedAt: '2025-01-01T00:00:00.000Z',
      metadata: { sourceTimeKnown: false, sourceTimePrecision: 'none' },
    });
    repo.linkSource('mem-basis-established', src1, 'evidence');
    repo.upsertEdge({
      agentId: AGENT_ID,
      fromMemoryId: 'mem-basis-established',
      toMemoryId: 'mem-basis-inferred',
      relation: 'established_from',
      weight: 0.95,
      confidence: 0.95,
    });

    // Unsequenced plain memory (no eventSource) -> must NOT fabricate sourceOrder.
    repo.upsertMemory({
      id: 'mem-unsequenced',
      agentId: AGENT_ID,
      kind: 'event',
      layer: 'episodic',
      status: 'active',
      title: '北极星无序号备忘',
      content: '沈柚顺手记录了一条北极星无序号备忘。',
      subjectRole: 'user',
      subjectKey: USER_ID,
      recordedAt: '2026-09-22T00:00:00.000Z',
      metadata: { sourceTimeKnown: false, sourceTimePrecision: 'none' },
    });

    // Check delayed-observation dual-order conflict in state-judgment predecessor check (must return false both ways).
    const srcDelayA = repo.listMemorySources(delayAId)[0];
    const srcDelayB = repo.listMemorySources(delayBId)[0];
    const makeJob = (id, src) => ({
      repository: repo,
      language: 'zh',
      request: {
        id,
        agent_id: AGENT_ID,
        state_family: 'belief',
        subject_role: 'user',
        subject_key: USER_ID,
        canonical_key: 'user:belief:signal-station-mode',
        representation_layer: 'reported',
        targetSpec: { canonicalKey: 'user:belief:signal-station-mode' },
        created_at: '2025-02-01T00:00:00.000Z',
        metadata: {},
      },
      snapshot: {
        world: { reality: 'real', worldId: 'primary', worldFrame: 'physical' },
        memories: [{ knownAt: null }],
        sourceRecords: [{ id: src.id }],
      },
    });
    const jobA = makeJob('job-delay-a', srcDelayA);
    const jobB = makeJob('job-delay-b', srcDelayB);
    assert.equal(isStateJudgmentPredecessor(jobB, jobA), false);
    assert.equal(isStateJudgmentPredecessor(jobA, jobB), false);

    return { oldId, newId, fixId, delayAId, delayBId };
  });

  // Close and reopen DB with a fresh MemoryService instance.
  await closeRetrievalWorkers();
  const reopened = createMemoryService(options);

  const date1 = new Date('2026-09-25T10:00:00+08:00');
  const date2 = new Date('2028-11-15T10:00:00+08:00');

  // Verify inline + worker execution modes & dual system dates.
  for (const execution of ['inline', 'worker']) {
    const run1 = await reopened.search('北极星灯塔核心部署方案初稿', {
      now: date1,
      persistTrace: false,
      options: { execution, language: 'zh', naturalDecay: DECAY_POLICY, includeCandidateContext: true, maximumContextMemories: 6 },
    });
    const run2 = await reopened.search('北极星灯塔核心部署方案初稿', {
      now: date2,
      persistTrace: false,
      options: { execution, language: 'zh', naturalDecay: DECAY_POLICY, includeCandidateContext: true, maximumContextMemories: 6 },
    });

    // ① Relevance ordering stays intact (older ev-old with stronger match stays ranked ahead of newer ev-new).
    const oldIdx = run1.candidates.findIndex(c => c.memoryId === ids.oldId);
    const newIdx = run1.candidates.findIndex(c => c.memoryId === ids.newId);
    assert.ok(oldIdx >= 0 && newIdx >= 0 && oldIdx < newIdx, `expected older high-relevance event (${oldIdx}) to outrank newer event (${newIdx})`);
    assert.deepEqual(run1.candidates.map(c => c.memoryId), run2.candidates.map(c => c.memoryId));
    assert.deepEqual(run1.candidates.map(c => c.score), run2.candidates.map(c => c.score));
    assert.equal(run1.context, run2.context);
    assert.equal(run1.fragments[0].text, run2.fragments[0].text);

    // ② Source order with boundary note & revision links on records and candidates.
    const oldRec = run1.records.find(r => r.memoryId === ids.oldId);
    const newRec = run1.records.find(r => r.memoryId === ids.newId);
    const fixRec = run1.records.find(r => r.memoryId === ids.fixId);
    assert.ok(oldRec && newRec);
    assert.match(oldRec.text, /经历序号：product-events\/g1#1；来源提交序号：#1（仅表同域提交与接纳顺序，非事件发生顺序）/);
    assert.match(oldRec.text, /已取代（旧版本）/);
    assert.match(oldRec.text, new RegExp(`覆盖关系：已被 ${ids.newId} 取代`));
    assert.match(newRec.text, /经历序号：product-events\/g1#2；来源提交序号：#2（仅表同域提交与接纳顺序，非事件发生顺序）/);
    assert.match(newRec.text, new RegExp(`覆盖关系：取代 ${ids.oldId}`));
    if (fixRec) {
      assert.match(fixRec.text, new RegExp(`覆盖关系：更正 ${ids.newId}`));
    }
    const candOld = run1.candidates.find(c => c.memoryId === ids.oldId);
    assert.equal(candOld.sourceOrder.commitSequence.min, 1);
    assert.ok(candOld.revisionLinks.some(l => l.relation === 'supersedes' && l.direction === 'incoming' && l.targetMemoryId === ids.newId));
  }

  // ② searchSession remaps revision link targets to session short refs (m1, m2, ...).
  const session = createMemorySearchSession({
    memory: reopened,
    searchOptions: {
      now: date1,
      options: { naturalDecay: DECAY_POLICY, maximumContextMemories: 6 },
    },
    language: 'zh',
  });
  t.after(() => session.close());
  const sessRes = await session.execute({ query: '北极星灯塔核心部署方案初稿' });
  assert.equal(sessRes.status, 'ready');
  assert.match(sessRes.text, /覆盖关系：已被 m\d+ 取代/);
  assert.match(sessRes.text, /覆盖关系：取代 m\d+/);
  assert.match(sessRes.text, /仅表同域提交与接纳顺序，非事件发生顺序/);

  // ③ established_from basis node is ONLY marked as basis, NEVER 已取代（旧版本）.
  const basisRes = await reopened.search('青港东区码头巡检路线', {
    now: date1,
    anchors: ['mem-basis-inferred'],
    persistTrace: false,
    options: { language: 'zh', maximumContextMemories: 5 },
  });
  const basisRec = basisRes.records.find(r => r.memoryId === 'mem-basis-inferred');
  assert.ok(basisRec);
  assert.doesNotMatch(basisRec.text, /已取代（旧版本）/);
  assert.match(basisRec.text, /作为 mem-basis-established 的建立依据/);

  // ④ Delayed observation dual-order conflict: both sequences shown separately, neither auto-superseded.
  const delayRes = await reopened.search('北极星信号站设定模式', {
    now: date1,
    persistTrace: false,
    options: { language: 'zh', maximumContextMemories: 5 },
  });
  const recA = delayRes.records.find(r => r.memoryId === ids.delayAId);
  const recB = delayRes.records.find(r => r.memoryId === ids.delayBId);
  assert.ok(recA && recB);
  assert.match(recA.text, /经历序号：product-events\/g1#4；来源提交序号：#20（仅表同域提交与接纳顺序，非事件发生顺序）/);
  assert.match(recB.text, /经历序号：product-events\/g1#5；来源提交序号：#10；观察序号：#30（仅表同域提交与接纳顺序，非事件发生顺序）/);
  assert.doesNotMatch(recA.text, /已取代|覆盖关系/);
  assert.doesNotMatch(recB.text, /已取代|覆盖关系/);

  // ⑤ Unsequenced node produces NO sourceOrder and fabricates no total order.
  const unseqRes = await reopened.search('北极星无序号备忘', {
    now: date1,
    persistTrace: false,
    options: { language: 'zh' },
  });
  const unseqRec = unseqRes.records.find(r => r.memoryId === 'mem-unsequenced');
  assert.ok(unseqRec);
  assert.equal(unseqRec.sourceOrder, undefined);
  assert.doesNotMatch(unseqRec.text, /来源提交序号|经历序号/);

  // ⑥ Pure-date & full-timestamp controls work accurately in the same reopened DB.
  const ctrlRes = await reopened.search('北极星对照条目', {
    now: date1,
    persistTrace: false,
    options: { language: 'zh', timeZone: 'Asia/Shanghai', maximumContextMemories: 5 },
  });
  assert.match(ctrlRes.context, /\[2026-09-06\] .*北极星纯日期对照条目/);
  assert.match(ctrlRes.context, /\[2026-09-06 14:30 \+08:00\] .*北极星完整时间戳对照条目/);
});

// ---------------------------------------------------------------------------
// State calendar precision regression:
// 1. Pure-date state preserves literal YYYY-MM-DD through observation, draft,
//    materialization, and cross-timezone display (Shanghai vs New York).
// 2. Dateless revision closing a dated state keeps valid_to === null instead
//    of fabricating processing wall clock as end time.
// ---------------------------------------------------------------------------
test('state calendar precision: pure-date states do not drift across timezones and dateless revisions close dated states with valid_to=null', async t => {
  const { options, memory } = createFixture(t, { retrieval: { timeZone: 'Asia/Shanghai' } });
  const scope1 = v2Scope(5, 20, 0);
  memory.appendEventSources({
    scope: scope1,
    events: [
      v2Event('state-date-1', 1, 1, '程砚认为青港深烘手冲咖啡风味最稳。', {
        occurredAt: '2026-09-06',
        recordedAt: '2026-09-12T04:00:00.000Z',
      }),
    ],
  });
  await memory.processPendingEvents({
    sourceScope: scope1,
    runMaintenance: false,
    generator: async () => ({
      output: {
        memories: [{
          category: 'belief',
          key: '青港手冲咖啡烘焙判断',
          label: '青港手冲咖啡烘焙判断',
          title: '青港手冲咖啡烘焙判断',
          content: '⟦P2⟧认为青港深烘手冲咖啡风味最稳。',
          subject: { ref: 'P2' },
          actors: [{ role: 'belief_holder', person: { ref: 'P2' } }],
          temporalState: 'current',
          importance: 0.75,
          confidence: 0.95,
          evidence: ['M0001'],
        }],
      },
      usage: {},
    }),
  });
  const m1 = await memory.runSemanticMaintenance({
    processInputEvents: false,
    sourceScope: scope1,
    structureGenerator: null,
    generator: async call => stateJudgmentFixture(call, () => ({
      row: { value: '青港深烘手冲咖啡风味最稳', stance: 'affirm', time: 'current', change: 'none' },
    })),
  });
  assert.equal(m1.automaticStateAcceptance.accepted.length, 1);

  const initialState = memory.withRepository(repo => {
    const obs = repo.database.prepare('SELECT observed_at FROM memory_state_evidence_observations').get();
    const state = repo.database.prepare(
      "SELECT * FROM memory_nodes WHERE representation_layer = 'reported' AND state_family = 'belief' AND COALESCE(json_extract(metadata_json, '$.stateAnalysisDraft'), 0) = 0",
    ).get();
    return { obs, state };
  }, { readOnly: true });
  assert.equal(initialState.obs.observed_at, '2026-09-06');
  assert.equal(initialState.state.known_at, '2026-09-06');
  assert.equal(initialState.state.valid_from, '2026-09-06');
  assert.equal(initialState.state.valid_to, null);

  for (const timeZone of ['Asia/Shanghai', 'America/New_York']) {
    const recalled = await memory.search('青港手冲咖啡烘焙判断', {
      now: new Date('2026-09-20T12:00:00Z'),
      persistTrace: false,
      options: { language: 'zh', timeZone },
    });
    const rec = recalled.records.find(r => r.memoryId === initialState.state.id);
    assert.ok(rec, `expected pure-date reported state in ${timeZone}`);
    assert.match(rec.text, /\[状态记录日期：2026-09-06；状态生效时间：2026-09-06\]/);
    assert.doesNotMatch(rec.text, /2026-09-05/);
    assert.doesNotMatch(rec.text, /2026-09-06\s+\d{2}:\d{2}/);
  }

  // Now revise the dated state with a DATELESS source recorded years later.
  const scope2 = v2Scope(5, 20, 0);
  memory.appendEventSources({
    scope: scope2,
    events: [
      v2Event('state-dateless-rev', 2, 2, '程砚改口认为青港浅烘手冲咖啡更平衡。', {
        sourceTimeKnown: false,
        recordedAt: '2028-04-10T08:00:00.000Z',
      }),
    ],
  });
  await memory.processPendingEvents({
    sourceScope: scope2,
    runMaintenance: false,
    generator: async () => ({
      output: {
        memories: [{
          category: 'belief',
          key: '青港手冲咖啡烘焙判断',
          label: '青港手冲咖啡烘焙判断',
          title: '青港手冲咖啡烘焙判断',
          content: '⟦P2⟧改口认为青港浅烘手冲咖啡更平衡。',
          subject: { ref: 'P2' },
          actors: [{ role: 'belief_holder', person: { ref: 'P2' } }],
          temporalState: 'current',
          importance: 0.75,
          confidence: 0.95,
          evidence: ['M0001'],
        }],
      },
      usage: {},
    }),
  });
  const m2 = await memory.runSemanticMaintenance({
    processInputEvents: false,
    sourceScope: scope2,
    structureGenerator: null,
    generator: async call => stateJudgmentFixture(call, (task) => {
      const targetRef = task.candidateIds[0] || '';
      return {
        matchRef: targetRef,
        row: { value: '青港浅烘手冲咖啡更平衡', stance: 'affirm', time: 'current', change: 'update' },
        links: targetRef ? [{ from: task.memoryIds[0], to: targetRef, relation: 'replaces', overlap: 'exact' }] : [],
      };
    }),
  });
  assert.equal(m2.automaticStateAcceptance.accepted.length, 1);
  assert.equal(m2.automaticStateAcceptance.accepted[0].resolution.proposal.action, 'supersede');

  const reopened = createMemoryService(options);
  const after = reopened.withRepository(repo => {
    const oldState = repo.getMemory(initialState.state.id);
    const newState = repo.database.prepare(
      "SELECT * FROM memory_nodes WHERE representation_layer = 'reported' AND state_family = 'belief' AND status = 'active'",
    ).get();
    return { oldState, newState };
  }, { readOnly: true });

  assert.equal(after.oldState.status, 'superseded');
  assert.equal(after.oldState.temporal_state, 'historical');
  assert.equal(after.oldState.valid_from, '2026-09-06');
  assert.equal(after.oldState.valid_to, null, 'dateless revision must not fabricate processing wall clock as old valid_to');
  assert.equal(after.newState.known_at, null);
  assert.equal(after.newState.valid_from, null);

  const histRecall = await reopened.search('青港深烘手冲咖啡风味最稳', {
    now: new Date('2028-05-01T10:00:00+08:00'),
    anchors: [initialState.state.id],
    persistTrace: false,
    options: { language: 'zh', timeZone: 'America/New_York', maximumContextMemories: 4 },
  });
  const oldRec = histRecall.records.find(r => r.memoryId === initialState.state.id);
  assert.ok(oldRec);
  assert.match(oldRec.text, /状态：已取代（旧版本）/);
  assert.match(oldRec.text, /\[状态记录日期：2026-09-06；状态生效时间：2026-09-06\]/);
  assert.doesNotMatch(oldRec.text, /至 /);
  assert.doesNotMatch(oldRec.text, /2028-04-10|2026-09-05/);
  assert.match(oldRec.text, new RegExp(`覆盖关系：已被 ${after.newState.id} 取代`));
});

// ---------------------------------------------------------------------------
// A8 (Real full lifecycle across two isolated system dates):
// Sets a verifiable system clock BEFORE creating each service and calling
// appendEventSources, running through offline extraction, archival, real state
// judgment & automatic application, DB close & reopen, and public search /
// fragments / searchSession (inline & worker) under two isolated system dates.
// Covers explicit state revision, real delayed-observation dual-order conflict
// remaining undecided, wall-clock-invariant equal-score ranking, plus pure-date
// (YYYY-MM-DD, timezone-invariant) and full zoned timestamp controls.
// ---------------------------------------------------------------------------
test('A8-lifecycle: identical inputs across two isolated system dates run real append, extraction, state judgment, reopen, and public recall with identical relative order, undecided conflict, and dated controls', async t => {
  async function runIsolatedLifecycle({ systemNowIso, expectedSystemDate, tieWallClocks }) {
    const expectedInstant = new Date(systemNowIso).toISOString();
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(systemNowIso) });
    try {
      assert.equal(new Date().toISOString(), expectedInstant);
      const { options, memory } = createFixture(t);
      const scopeWave1 = v2Scope(10, 50, 0);
      // Wave 1:
      // - Group 1 (explicit revision): exp #1/commit #1 (newer wall clock) -> exp #2/commit #2 (older wall clock)
      // - Group 2 (delayed-observation conflict, part A): exp #3/commit #20 (same wall clock as part B)
      // - Group 4 (dated controls): exp #5/commit #21 pure date 2026-09-06; exp #6/commit #22 full zoned timestamp
      memory.appendEventSources({
        scope: scopeWave1,
        events: [
          v2Event('lc-office-1', 1, 1, '程砚目前常驻青港西区办公。', {
            sourceTimeKnown: false,
            recordedAt: '2026-09-20T00:00:00.000Z',
          }),
          v2Event('lc-office-2', 2, 2, '程砚改到青港东区码头办公。', {
            sourceTimeKnown: false,
            recordedAt: '2025-01-01T00:00:00.000Z',
          }),
          v2Event('lc-signal-a', 3, 20, '程砚判断北极星信号站处于夜间巡检模式。', {
            sourceTimeKnown: false,
            recordedAt: '2025-02-01T00:00:00.000Z',
          }),
          v2Event('lc-date-ctrl', 5, 21, '程砚记录海湾潮汐观测标尺纯日期校准：基准设为七号标尺（逐字备忘甲）。', {
            sourceTimeKnown: true,
            occurredAt: '2026-09-06',
          }),
          v2Event('lc-ts-ctrl', 6, 22, '程砚记录海湾潮汐观测标尺时刻校准：基准设为八号标尺（逐字备忘乙）。', {
            sourceTimeKnown: true,
            occurredAt: '2026-09-06T14:30:00+08:00',
          }),
        ],
      });

      let extractionInput = '';
      const extractedWave1 = await memory.processPendingEvents({
        sourceScope: scopeWave1,
        runMaintenance: false,
        generator: async req => {
          if (!extractionInput) extractionInput = req.input;
          return {
            output: {
              memories: [
                {
                  category: 'belief',
                  key: '青港办公地点',
                  label: '青港办公地点',
                  title: '青港办公地点',
                  content: '⟦P2⟧目前常驻青港西区办公。',
                  subject: { ref: 'P2' },
                  actors: [{ role: 'belief_holder', person: { ref: 'P2' } }],
                  temporalState: 'current',
                  importance: 0.85,
                  confidence: 0.95,
                  evidence: ['M0001'],
                },
                {
                  category: 'belief',
                  key: '青港办公地点',
                  label: '青港办公地点',
                  title: '青港办公地点',
                  content: '⟦P2⟧改到青港东区码头办公。',
                  subject: { ref: 'P2' },
                  actors: [{ role: 'belief_holder', person: { ref: 'P2' } }],
                  temporalState: 'current',
                  importance: 0.75,
                  confidence: 0.95,
                  evidence: ['M0002'],
                },
                {
                  category: 'belief',
                  key: '北极星信号站模式',
                  label: '北极星信号站模式',
                  title: '北极星信号站模式',
                  content: '⟦P2⟧判断北极星信号站处于夜间巡检模式。',
                  subject: { ref: 'P2' },
                  actors: [{ role: 'belief_holder', person: { ref: 'P2' } }],
                  temporalState: 'current',
                  importance: 0.75,
                  confidence: 0.95,
                  evidence: ['M0003'],
                },
                {
                  category: 'event',
                  title: '海湾潮汐观测纯日期校准',
                  content: '⟦P2⟧记录海湾潮汐观测标尺纯日期校准：基准设为七号标尺。',
                  subject: { ref: 'P2' },
                  actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
                  temporalState: 'completed',
                  time: { ref: 'M0004', clock: 'now' },
                  importance: 0.75,
                  confidence: 0.95,
                  evidence: ['M0004'],
                },
                {
                  category: 'event',
                  title: '海湾潮汐观测时刻校准',
                  content: '⟦P2⟧记录海湾潮汐观测标尺时刻校准：基准设为八号标尺。',
                  subject: { ref: 'P2' },
                  actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
                  temporalState: 'completed',
                  time: { ref: 'M0005', clock: 'now' },
                  importance: 0.75,
                  confidence: 0.95,
                  evidence: ['M0005'],
                },
              ],
            },
            usage: {},
          };
        },
      });
      assert.equal(extractedWave1.eventsProcessed, 5);

      const stateTasksSeen = [];
      const runStateJudgment = async (scopeToRun) => memory.runSemanticMaintenance({
        processInputEvents: false,
        sourceScope: scopeToRun,
        structureGenerator: null,
        generator: async call => stateJudgmentFixture(call, (task, data) => {
          const src = taskEvidence(task, data)[0];
          stateTasksSeen.push({
            taskId: task.taskId,
            label: task.target.stateLabel,
            content: src?.content || '',
            earlierTaskIds: [...task.earlierTaskIds],
            candidateIds: [...task.candidateIds],
          });
          const findCandidate = snippet => (
            data.candidates.find(c => task.candidateIds.includes(c.id) && (c.current?.content?.includes(snippet) || c.anchor?.content?.includes(snippet)))?.id
            || data.tasks.find(other => task.earlierTaskIds.includes(other.taskId)
              && other.sourceIds.some(sid => data.sourceRecords.find(s => s.id === sid)?.content?.includes(snippet)))?.taskId
            || ''
          );
          if (src?.content.includes('西区办公')) {
            return { row: { value: '常驻青港西区办公', stance: 'affirm', time: 'current', change: 'none' } };
          }
          if (src?.content.includes('东区码头办公')) {
            const prevRef = findCandidate('西区办公');
            return {
              matchRef: prevRef,
              row: { value: '改到青港东区码头办公', stance: 'affirm', time: 'current', change: 'update' },
              links: prevRef ? [{ from: task.memoryIds[0], to: prevRef, relation: 'replaces', overlap: 'exact' }] : [],
            };
          }
          if (src?.content.includes('夜间巡检模式')) {
            return { row: { value: '北极星信号站处于夜间巡检模式', stance: 'affirm', time: 'current', change: 'none' } };
          }
          if (src?.content.includes('全天值守模式')) {
            // Delayed observation arrives with opposite commitSequence (10 < 20) and NO explicit revision cue.
            const prevRef = findCandidate('夜间巡检模式');
            return {
              matchRef: prevRef,
              row: { value: '北极星信号站处于全天值守模式', stance: 'affirm', time: 'current', change: 'none' },
              links: prevRef ? [{ from: task.memoryIds[0], to: prevRef, relation: 'conflicts', overlap: 'exact' }] : [],
            };
          }
          return {};
        }),
      });

      await runStateJudgment(scopeWave1);

      // Wave 2: delayed observation B (exp #4, commit #10, observation.commitSequence #30) arrives after A is current.
      memory.appendEventSources({
        scope: scopeWave1,
        events: [
          v2Event('lc-signal-b', 4, 10, '程砚判断北极星信号站处于全天值守模式。', {
            sourceTimeKnown: false,
            recordedAt: '2025-02-01T00:00:00.000Z',
            observation: { eventId: 'obs-lc-signal-b', commitSequence: 30 },
          }),
        ],
      });
      const extractedWave2 = await memory.processPendingEvents({
        sourceScope: scopeWave1,
        runMaintenance: false,
        generator: async () => ({
          output: {
            memories: [{
              category: 'belief',
              key: '北极星信号站模式',
              label: '北极星信号站模式',
              title: '北极星信号站模式',
              content: '⟦P2⟧判断北极星信号站处于全天值守模式。',
              subject: { ref: 'P2' },
              actors: [{ role: 'belief_holder', person: { ref: 'P2' } }],
              temporalState: 'current',
              importance: 0.75,
              confidence: 0.95,
              evidence: ['M0001'],
            }],
          },
          usage: {},
        }),
      });
      assert.equal(extractedWave2.eventsProcessed, 1);
      const maintained = await runStateJudgment(scopeWave1);

      // Group 3: equal-score, equal-importance dateless records with deterministic IDs and swapped write wall clocks.
      memory.withRepository(repo => {
        repo.upsertMemory({
          id: 'mem-tie-alpha',
          agentId: AGENT_ID,
          kind: 'event',
          layer: 'episodic',
          status: 'active',
          title: '北极星巡检清单条目',
          content: '程砚整理了北极星灯塔巡检清单条目。',
          subjectRole: 'user',
          subjectKey: USER_ID,
          importance: 0.7,
          recordedAt: tieWallClocks[0],
          metadata: { sourceTimeKnown: false, sourceTimePrecision: 'none' },
        });
        repo.upsertMemory({
          id: 'mem-tie-beta',
          agentId: AGENT_ID,
          kind: 'event',
          layer: 'episodic',
          status: 'active',
          title: '北极星巡检清单条目',
          content: '程砚整理了北极星灯塔巡检清单条目。',
          subjectRole: 'user',
          subjectKey: USER_ID,
          importance: 0.7,
          recordedAt: tieWallClocks[1],
          metadata: { sourceTimeKnown: false, sourceTimePrecision: 'none' },
        });
      });

      // Close workers & reopen DB with fresh services (Asia/Shanghai default + America/New_York cross-TZ check).
      await closeRetrievalWorkers();
      const reopened = createMemoryService(options);
      const reopenedNy = createMemoryService({
        ...options,
        defaults: { ...options.defaults, timeZone: 'America/New_York' },
      });

      const dbAudit = reopened.withRepository(repo => {
        const inputCreated = repo.database.prepare(
          'SELECT id, created_at FROM memory_input_events ORDER BY id',
        ).all();
        const requestCreated = repo.database.prepare(
          'SELECT created_at FROM memory_state_analysis_runs ORDER BY created_at',
        ).all();
        const states = repo.database.prepare(
          "SELECT id, status, valid_from, valid_to, recorded_at, created_at, content FROM memory_nodes WHERE representation_layer = 'reported' AND state_family = 'belief' AND COALESCE(json_extract(metadata_json, '$.stateAnalysisDraft'), 0) = 0 ORDER BY content",
        ).all();
        const controls = repo.database.prepare(
          "SELECT id, kind, title, event_date, event_start, recorded_at, created_at, metadata_json FROM memory_nodes WHERE title IN ('海湾潮汐观测纯日期校准', '海湾潮汐观测时刻校准') ORDER BY title",
        ).all();
        const controlUtterances = repo.database.prepare(
          "SELECT id, content, event_date, event_start, recorded_at, created_at, metadata_json FROM memory_nodes WHERE kind = 'utterance' AND content LIKE '%海湾潮汐观测标尺%' ORDER BY content",
        ).all();
        const edges = repo.database.prepare(
          "SELECT from_memory_id, to_memory_id, relation FROM memory_edges WHERE relation IN ('supersedes', 'contradicts')",
        ).all();
        return { inputCreated, requestCreated, states, controls, controlUtterances, edges };
      }, { readOnly: true });

      // Prove the mocked system clock genuinely drove append, archival, and state maintenance.
      assert.ok(dbAudit.inputCreated.length >= 6);
      assert.ok(dbAudit.inputCreated.every(row => String(row.created_at).startsWith(expectedSystemDate)));
      assert.ok(dbAudit.requestCreated.length >= 1);
      assert.ok(dbAudit.requestCreated.every(row => String(row.created_at).startsWith(expectedSystemDate)));
      assert.ok(dbAudit.states.length === 4);
      assert.ok(dbAudit.states.every(row => String(row.created_at).startsWith(expectedSystemDate)));
      assert.ok(dbAudit.controls.length === 2);
      assert.ok(dbAudit.controls.every(row => String(row.created_at).startsWith(expectedSystemDate)));

      // Omit explicit `now` so public search & searchSession consume the active system clock directly,
      // and verify both inline and worker execution paths.
      const officeSearch = await reopened.search('青港办公地点', {
        persistTrace: false,
        options: { execution: 'inline', language: 'zh', naturalDecay: DECAY_POLICY, maximumContextMemories: 2, includeCandidateContext: true },
      });
      const officeSearchWorker = await reopened.search('青港办公地点', {
        persistTrace: false,
        options: { execution: 'worker', language: 'zh', naturalDecay: DECAY_POLICY, maximumContextMemories: 2, includeCandidateContext: true },
      });
      assert.equal(officeSearchWorker.context, officeSearch.context);

      const officeSession = createMemorySearchSession({
        memory: reopened,
        searchOptions: { options: { execution: 'inline', naturalDecay: DECAY_POLICY, maximumContextMemories: 2 } },
        language: 'zh',
      });
      const officeSessRes = await officeSession.execute({ query: '青港办公地点' });
      officeSession.close();

      const signalSearch = await reopened.search('北极星信号站模式', {
        persistTrace: false,
        options: { execution: 'inline', language: 'zh', naturalDecay: DECAY_POLICY, maximumContextMemories: 2 },
      });
      const signalSearchWorker = await reopened.search('北极星信号站模式', {
        persistTrace: false,
        options: { execution: 'worker', language: 'zh', naturalDecay: DECAY_POLICY, maximumContextMemories: 2 },
      });
      assert.equal(signalSearchWorker.context, signalSearch.context);

      const signalSearchShifted = await reopened.search('北极星信号站模式', {
        now: new Date('2030-05-01T10:00:00+08:00'),
        persistTrace: false,
        options: { execution: 'inline', language: 'zh', naturalDecay: DECAY_POLICY, maximumContextMemories: 2 },
      });
      assert.equal(signalSearch.context, signalSearchShifted.context);

      const signalSession = createMemorySearchSession({
        memory: reopened,
        searchOptions: { options: { execution: 'inline', naturalDecay: DECAY_POLICY, maximumContextMemories: 2 } },
        language: 'zh',
      });
      const signalSessRes = await signalSession.execute({ query: '北极星信号站模式' });
      signalSession.close();

      const tieSearch = await reopened.search('北极星灯塔巡检清单条目', {
        persistTrace: false,
        options: { execution: 'inline', language: 'zh', naturalDecay: DECAY_POLICY, maximumReturnedCandidates: 1, maximumContextMemories: 1 },
      });
      const tieSearchWorker = await reopened.search('北极星灯塔巡检清单条目', {
        persistTrace: false,
        options: { execution: 'worker', language: 'zh', naturalDecay: DECAY_POLICY, maximumReturnedCandidates: 1, maximumContextMemories: 1 },
      });
      assert.equal(tieSearchWorker.context, tieSearch.context);

      // Group 4 controls under active mocked system clock (inline, worker, session, and America/New_York).
      const ctrlSearch = await reopened.search('海湾潮汐观测标尺校准', {
        persistTrace: false,
        options: { execution: 'inline', language: 'zh', naturalDecay: DECAY_POLICY, maximumContextMemories: 4 },
      });
      const ctrlSearchWorker = await reopened.search('海湾潮汐观测标尺校准', {
        persistTrace: false,
        options: { execution: 'worker', language: 'zh', naturalDecay: DECAY_POLICY, maximumContextMemories: 4 },
      });
      assert.equal(ctrlSearchWorker.context, ctrlSearch.context);

      const ctrlUttSearch = await reopened.search('逐字备忘', {
        persistTrace: false,
        options: { execution: 'inline', language: 'zh', timeZone: 'Asia/Shanghai', naturalDecay: DECAY_POLICY, maximumContextMemories: 4 },
      });
      const ctrlUttSearchWorker = await reopened.search('逐字备忘', {
        persistTrace: false,
        options: { execution: 'worker', language: 'zh', timeZone: 'Asia/Shanghai', naturalDecay: DECAY_POLICY, maximumContextMemories: 4 },
      });
      assert.equal(ctrlUttSearchWorker.context, ctrlUttSearch.context);

      const ctrlUttSearchNy = await reopenedNy.search('逐字备忘', {
        persistTrace: false,
        options: { execution: 'inline', language: 'zh', timeZone: 'America/New_York', naturalDecay: DECAY_POLICY, maximumContextMemories: 4 },
      });

      const ctrlSession = createMemorySearchSession({
        memory: reopened,
        searchOptions: { options: { execution: 'inline', timeZone: 'Asia/Shanghai', naturalDecay: DECAY_POLICY, maximumContextMemories: 4 } },
        language: 'zh',
      });
      const ctrlSessRes = await ctrlSession.execute({ query: '逐字备忘' });
      ctrlSession.close();

      await closeRetrievalWorkers();
      return {
        extractionInput,
        stateTasksSeen,
        maintained,
        dbAudit,
        officeSearch,
        officeSessText: officeSessRes.text,
        signalSearch,
        signalSessText: signalSessRes.text,
        tieSearch,
        ctrlSearch,
        ctrlUttSearch,
        ctrlUttSearchNy,
        ctrlSessText: ctrlSessRes.text,
      };
    } finally {
      t.mock.timers.reset();
    }
  }

  const runA = await runIsolatedLifecycle({
    systemNowIso: '2026-09-25T10:00:00+08:00',
    expectedSystemDate: '2026-09-25',
    tieWallClocks: ['2025-01-01T00:00:00.000Z', '2026-09-20T00:00:00.000Z'],
  });
  const runB = await runIsolatedLifecycle({
    systemNowIso: '2028-11-15T10:00:00+08:00',
    expectedSystemDate: '2028-11-15',
    tieWallClocks: ['2026-09-20T00:00:00.000Z', '2025-01-01T00:00:00.000Z'],
  });

  // 1. Extraction input is identical across both isolated system dates, renders all three calendar precisions,
  //    and leaks zero audit/system wall clocks.
  assert.equal(runA.extractionInput, runB.extractionInput);
  assert.match(runA.extractionInput, /\[M0001\] \[unknown\] /);
  assert.match(runA.extractionInput, /\[M0004\] \[2026-09-06 \(Sun\)\] /);
  assert.match(runA.extractionInput, /\[M0005\] \[2026-09-06T14:30:00\.000\+08:00 \(Sun\)\] /);
  assert.doesNotMatch(runA.extractionInput, /2026-09-06T00:00|2026-09-20|2025-01-01|2026-09-25|2028-11-15/);

  // 2. Group 1 (explicit revision through real state processing):
  //    east supersedes west, west has valid_to === null, both runs produce identical session text & revision direction.
  for (const run of [runA, runB]) {
    const west = run.dbAudit.states.find(s => s.content.includes('西区办公'));
    const east = run.dbAudit.states.find(s => s.content.includes('东区码头办公'));
    assert.ok(west && east);
    assert.equal(west.status, 'superseded');
    assert.equal(west.valid_from, null);
    assert.equal(west.valid_to, null);
    assert.equal(east.status, 'active');
    assert.equal(east.valid_from, null);
    assert.ok(run.dbAudit.edges.some(e => e.relation === 'supersedes' && e.from_memory_id === east.id && e.to_memory_id === west.id));
    assert.match(run.officeSearch.context, /状态：已取代（旧版本）/);
    assert.match(run.officeSearch.context, new RegExp(`覆盖关系：取代 ${west.id}`));
    assert.match(run.officeSearch.context, new RegExp(`覆盖关系：已被 ${east.id} 取代`));
    assert.doesNotMatch(run.officeSearch.context, /2026-09-25|2028-11-15|2026-09-20|2025-01-01/);
    assert.match(run.officeSearch.fragments[0].text, /经历序号：product-events\/g1#2；来源提交序号：#2（仅表同域提交与接纳顺序，非事件发生顺序）/);
    assert.match(run.officeSessText, /覆盖关系：取代 m\d+/);
    assert.match(run.officeSessText, /覆盖关系：已被 m\d+ 取代/);
    assert.doesNotMatch(run.officeSessText, /2026-09-25|2028-11-15/);
  }

  // 3. Group 2 (real delayed-observation dual-order conflict without explicit revision):
  //    real state application keeps BOTH as disputed (neither superseded, NO supersedes edge),
  //    and public recall displays BOTH dual sequences separately!
  for (const run of [runA, runB]) {
    const signalTasks = run.stateTasksSeen.filter(task => task.label === '北极星信号站模式');
    assert.equal(signalTasks.length, 2);

    const night = run.dbAudit.states.find(s => s.content.includes('夜间巡检模式'));
    const allDay = run.dbAudit.states.find(s => s.content.includes('全天值守模式'));
    assert.ok(night && allDay);
    assert.equal(night.status, 'disputed');
    assert.equal(allDay.status, 'disputed');
    assert.ok(!run.dbAudit.edges.some(e => e.relation === 'supersedes'
      && ((e.from_memory_id === night.id && e.to_memory_id === allDay.id)
        || (e.from_memory_id === allDay.id && e.to_memory_id === night.id))));
    assert.ok(run.dbAudit.edges.some(e => e.relation === 'contradicts'));

    const nightRec = run.signalSearch.records.find(r => r.memoryId === night.id);
    const allDayRec = run.signalSearch.records.find(r => r.memoryId === allDay.id);
    assert.ok(nightRec && allDayRec);
    assert.match(nightRec.text, /状态：存在争议/);
    assert.match(nightRec.text, /经历序号：product-events\/g1#3；来源提交序号：#20（仅表同域提交与接纳顺序，非事件发生顺序）/);
    assert.doesNotMatch(nightRec.text, /已取代（旧版本）|覆盖关系：取代|2026-09-25|2028-11-15/);
    assert.match(allDayRec.text, /状态：存在争议/);
    assert.match(allDayRec.text, /经历序号：product-events\/g1#4；来源提交序号：#10；观察序号：#30（仅表同域提交与接纳顺序，非事件发生顺序）/);
    assert.doesNotMatch(allDayRec.text, /已取代（旧版本）|覆盖关系：取代|2026-09-25|2028-11-15/);
    assert.match(run.signalSessText, /状态：存在争议/);
    assert.match(run.signalSessText, /经历序号：product-events\/g1#3；来源提交序号：#20/);
    assert.match(run.signalSessText, /经历序号：product-events\/g1#4；来源提交序号：#10；观察序号：#30/);
    assert.doesNotMatch(run.signalSessText, /2026-09-25|2028-11-15/);
  }
  const normalizedRecordSet = text => text
    .split(/\n\n+/u)
    .filter(block => block.startsWith('记忆编号：'))
    .map(block => block.replace(/^记忆编号：m\d+\n/u, '').replace(/reported-state-[a-f0-9]+/gu, '<state-id>'))
    .sort();
  assert.deepEqual(normalizedRecordSet(runA.officeSessText), normalizedRecordSet(runB.officeSessText));
  assert.deepEqual(normalizedRecordSet(runA.signalSessText), normalizedRecordSet(runB.signalSessText));

  // 4. Group 3 & timeless invariance: naturalDecay === 0 and equal-score ranking invariant to swapped wall clocks & system dates.
  assert.deepEqual(
    runA.officeSearch.candidates.map(c => ({ score: c.score, decay: c.naturalDecay.scoreAdjustment })),
    runB.officeSearch.candidates.map(c => ({ score: c.score, decay: c.naturalDecay.scoreAdjustment })),
  );
  assert.ok(runA.officeSearch.candidates.every(c => c.naturalDecay.scoreAdjustment === 0));
  assert.deepEqual(runA.tieSearch.candidates.map(c => c.memoryId), ['mem-tie-alpha']);
  assert.deepEqual(runB.tieSearch.candidates.map(c => c.memoryId), ['mem-tie-alpha']);
  assert.equal(runA.tieSearch.candidates[0].score, runB.tieSearch.candidates[0].score);
  assert.equal(runA.tieSearch.context, runB.tieSearch.context);

  // 5. Group 4 (pure-date & full zoned timestamp controls across both real system dates & New York timezone):
  const findCtrlDecay = (run, title) => {
    const row = run.dbAudit.controls.find(c => c.title === title);
    assert.ok(row, `missing control ${title}`);
    const cand = run.ctrlSearch.candidates.find(c => c.memoryId === row.id);
    assert.ok(cand, `missing control candidate ${title}`);
    return { row, cand };
  };
  for (const run of [runA, runB]) {
    const dateRow = run.dbAudit.controls.find(c => c.title === '海湾潮汐观测纯日期校准');
    const tsRow = run.dbAudit.controls.find(c => c.title === '海湾潮汐观测时刻校准');
    const dateUtt = run.dbAudit.controlUtterances.find(u => u.content.includes('纯日期校准'));
    const tsUtt = run.dbAudit.controlUtterances.find(u => u.content.includes('时刻校准'));
    assert.ok(dateRow && tsRow && dateUtt && tsUtt);
    assert.equal(dateRow.event_date, '2026-09-06');
    assert.equal(dateRow.event_start, null);
    assert.equal(dateUtt.event_date, '2026-09-06');
    assert.equal(dateUtt.event_start, null);
    assert.equal(JSON.parse(dateUtt.metadata_json).sourceTimePrecision, 'date');
    assert.equal(tsRow.event_date, '2026-09-06');
    assert.equal(tsRow.event_start, '2026-09-06T06:30:00.000Z');
    assert.equal(tsUtt.event_date, null);
    assert.equal(tsUtt.event_start, '2026-09-06T06:30:00.000Z');
    assert.notEqual(JSON.parse(tsUtt.metadata_json).sourceTimeKnown, false);
    assert.equal(JSON.parse(tsUtt.metadata_json).sourceTimePrecision ?? 'timestamp', 'timestamp');

    assert.match(run.ctrlSearch.context, /\[事件日期：2026-09-06\]/);
    assert.doesNotMatch(run.ctrlSearch.context, /2026-09-06T00:00|2026-09-06 00:00|2026-09-25|2028-11-15/);
    assert.match(run.ctrlUttSearch.context, /\[2026-09-06\] .*逐字备忘甲/);
    assert.doesNotMatch(run.ctrlUttSearch.context, /\[2026-09-06 00:00/);
    assert.match(run.ctrlUttSearch.context, /\[2026-09-06 14:30 \+08:00\] .*逐字备忘乙/);
    assert.match(run.ctrlUttSearchNy.context, /\[2026-09-06\] .*逐字备忘甲/);
    assert.doesNotMatch(run.ctrlUttSearchNy.context, /2026-09-05/);
    assert.match(run.ctrlUttSearchNy.context, /\[2026-09-06 02:30 -04:00\] .*逐字备忘乙/);
    assert.match(run.ctrlSessText, /\[2026-09-06\] .*逐字备忘甲/);
    assert.match(run.ctrlSessText, /\[2026-09-06 14:30 \+08:00\] .*逐字备忘乙/);
    assert.doesNotMatch(run.ctrlSessText, /2026-09-25|2028-11-15/);
  }
  const dateCtrlA = findCtrlDecay(runA, '海湾潮汐观测纯日期校准');
  const dateCtrlB = findCtrlDecay(runB, '海湾潮汐观测纯日期校准');
  const tsCtrlA = findCtrlDecay(runA, '海湾潮汐观测时刻校准');
  const tsCtrlB = findCtrlDecay(runB, '海湾潮汐观测时刻校准');
  assert.ok(dateCtrlA.cand.naturalDecay.scoreAdjustment < 0, 'pure-date control decays under 2026-09-25 clock');
  assert.ok(dateCtrlB.cand.naturalDecay.scoreAdjustment < dateCtrlA.cand.naturalDecay.scoreAdjustment, 'pure-date control decays strictly more under 2028-11-15 clock');
  assert.ok(tsCtrlA.cand.naturalDecay.scoreAdjustment < 0, 'timestamp control decays under 2026-09-25 clock');
  assert.ok(tsCtrlB.cand.naturalDecay.scoreAdjustment < tsCtrlA.cand.naturalDecay.scoreAdjustment, 'timestamp control decays strictly more under 2028-11-15 clock');
});
