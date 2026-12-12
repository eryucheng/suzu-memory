import { extractionModelFixture } from '../../../test/support/extraction-fixtures.mjs';
import { stateJudgmentFixture } from '../../analysis/test/state-judgment-fixture.mjs';
import { processStateAnalysisRequest } from '@suzu-memory/analysis';
import assert from "node:assert/strict";
import test from "node:test";
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOpenAiCompatibleStructuredGenerator } from '../../providers/src/index.mjs';

import {
  ensureCompanionRelationshipStructure,
  MemoryRepository,
  openMemoryDatabase,
  withEventSourceExecution,
  readCausalExcerpt,
  resolveMemoryIngestionReview,
  resolveReportedStateProposal,
  measureModelInputTokens,
  countModelTokens,
  MODEL_TOKEN_BUDGETS,
} from "@suzu-memory/core";

import {
  appendCompanionEvents,
  createConversationArchiveWindows,
  groupConversationEventsByArchiveWindow,
  normalizeCompanionEvent,
  processPendingCompanionEvents,
  reviseCompanionEvent,
  toProcessingArchiveWindows,
} from "../src/index.mjs";
import { generateCompanionEventBatch, retryCompanionExtractionRepair } from "../src/processing-stages.mjs";
import { repairExtractionCandidates, selectCurrentRepairCandidates } from "../src/extraction-repair.mjs";
import * as processingStages from '../src/processing-stages.mjs';
import { archiveLongTermEvidence, buildLongTermExtractionInput, fallbackStateAnalysisToProvisionalReview, mapExtractionDraft } from "@suzu-memory/extraction";
import { calculateCost, withUsageRecorder } from '@suzu-memory/usage-ledger';

const AGENT_ID = "companion-test";
const IDENTITY = Object.freeze({
  spaceId: AGENT_ID,
  companionId: AGENT_ID,
  companionName: "Companion",
  primaryUserId: "user",
  primaryUserName: "User",
});

test('pending repair stays pending on resume and a corrected reply uses the shared evidence and entity contracts', async () => {
  const text = '我梦见小雨拿来了一张车票。后来，小雨把车票放在门口。';
  const built = buildLongTermExtractionInput({ identity: { ...IDENTITY, agentId: AGENT_ID }, messages: [{ id: 'dream',
    role: 'user', speaker: 'User', text, timestamp: '2026-06-25T09:00:00Z', worldId: 'home', worldFrame: 'relational' }] });
  const draft = { memories: [{ title: '梦里的车票', content: '⟦P2⟧梦见小雨把车票放在门口。',
    classification: { category: 'event' }, subject: { ref: 'P2' }, actors: [{ role: 'participant', person: { ref: 'E1' } }],
    reality: 'dream', evidenceMode: 'explicit', temporalState: 'completed', confidence: 1, importance: 0.7,
    sourceRefs: ['M0001'], entityRefs: ['P2'] }], entities: [{ ref: 'E1', kind: 'person', name: '小雨', aliases: [],
    evidence: { sourceRef: 'M0001', quote: '小雨' } }] };
  const state = { agentId: AGENT_ID, messages: built.messages, participants: built.participants,
    candidates: [{ index: 0, draft: mapExtractionDraft(draft, built.personModel), evidenceSourceRefs: ['M0001'], reason: 'Check the dream evidence.' }] };
  const pending = await repairExtractionCandidates({ state, generator: async () => ({
    output: { results: [{ candidateIndex: 0, status: 'pending', reason: 'Still checking the source.' }] },
  }) });
  assert.equal(pending.recoveredCount, 0);
  let calls = 0;
  const resumed = await repairExtractionCandidates({ state: pending.state, resumeSavedDrafts: true, generator: async request => {
    calls++;
    const input = JSON.parse(request.input);
    assert.equal(input.sourceMessages[0].text, text);
    assert.match(JSON.parse(request.modelInput).sourceMessages[0].text, /〔3〕小雨把车票放在门口/u);
    assert.match(request.systemPrompt, /M0042\.2/u);
    const repaired = input.candidates[0].draft;
    const [person] = repaired.entities;
    return { output: { entities: [{ ...person, evidence: { sourceRef: 'M0001.3', quote: '小雨把车票放在门口' } }],
      results: [{ candidateIndex: 0, status: 'repaired', memories: repaired.memories }] } };
  } });
  assert.equal(calls, 1);
  assert.equal(resumed.state, null);
  assert.equal(resumed.memories[0].reality, 'dream');
  assert.equal(resumed.memories[0].entityMentions[0].evidence.start_utf16, text.lastIndexOf('小雨'));
  assert.match(resumed.memories[0].content, /^User梦见小雨/u);
});

test('resuming the same E keeps its validated identity when the original draft carries an unattested alias', async t => {
  for (const [ref, name, alias] of [['E1', '阿岚', '守灯人阿岚'], ['E3', '秦渡', '小秦']]) {
    await t.test(name, async () => {
      const built = buildLongTermExtractionInput({ identity: IDENTITY, messages: [
        { id: 'older', role: 'user', text: '前一条消息提到了' + alias + '。' },
        { id: 'current', role: 'user', text: name + '拿起了钥匙。' },
      ] });
      const entity = { ref, kind: 'person', name, aliases: [alias], evidence: { sourceRef: 'M0002', quote: name } };
      const memory = { title: '钥匙', content: name + '拿起了钥匙。', classification: { category: 'event' },
        subject: { ref }, actors: [], reality: 'real', evidenceMode: 'explicit', temporalState: 'historical',
        confidence: 1, importance: 0.7, sourceRefs: ['M0002'], entityRefs: [ref] };
      const candidate = (index, draftMemory, declaration) => ({ index, evidenceSourceRefs: ['M0002'],
        draft: { memories: [draftMemory], entities: [declaration] }, reason: 'Restore a saved draft.' });
      const state = { agentId: AGENT_ID, messages: built.messages, participants: built.participants,
        candidates: [candidate(0, memory, entity), candidate(1, { ...memory, content: name + '手里有钥匙。' }, entity)] };
      const repaired = await repairExtractionCandidates({ state, resumeSavedDrafts: true,
        generator: async () => assert.fail('Both drafts have the same verified anchor.') });
      assert.equal(repaired.recoveredCount, 2);
      assert.equal(repaired.state, null);
      const mentions = repaired.memories.map(row => row.entityMentions[0]);
      assert.deepEqual(mentions.map(mention => mention.aliases), [[alias], [alias]]);
      assert.equal(mentions[0].entityId, mentions[1].entityId);
    });
  }
});

test('resuming an E at a second occurrence retains identity only when both fragments support the same person', async t => {
  for (const [name, firstClause, secondClause, samePerson, secondQuote = name] of [
    ['小林', '小林进来了。', '小林坐下了。', true],
    ['小林', '小林进来了。', '小林坐在另一个车站。', true],
    ['小林', '小林进来了。', '另一个同名的小林坐下了。', false],
    ['小林', '小林先到。', '另一个小林后来到。', false],
    ['小林', '小林先到。', '另一个叫小林的人后来到。', false, '另一个叫小林的人'],
    ['Mira', 'Mira came first.', ' Another Mira came much later.', false],
    ['Mira', 'Mira came first.', ' Another person named Mira came much later.', false, 'Another person named Mira'],
  ]) {
    const text = firstClause + secondClause;
    await t.test(text, async () => {
      const built = buildLongTermExtractionInput({ identity: IDENTITY, messages: [{ id: 'two-fragments', role: 'user', text }] });
      const declaration = index => ({ ref: 'E1', kind: 'person', name, aliases: [],
        evidence: { sourceRef: 'M0001.' + index, quote: index === 1 ? name : secondQuote } });
      const candidate = index => ({ index, evidenceSourceRefs: ['M0001'], reason: 'Restore a saved draft.',
        draft: { entities: [declaration(index)], memories: [{ title: name, content: index === 1 ? firstClause : secondClause.trimStart(),
          classification: { category: 'event' }, subject: { ref: 'E1' }, actors: [], reality: 'real', evidenceMode: 'explicit',
          temporalState: 'historical', confidence: 1, importance: 0.7, sourceRefs: ['M0001'], entityRefs: ['E1'] }] } });
      const state = { agentId: AGENT_ID, messages: built.messages, participants: built.participants,
        entities: [declaration(1)], candidates: [candidate(1), candidate(2)] };
      let requests = 0;
      const result = await repairExtractionCandidates({ state, resumeSavedDrafts: true,
        generator: async () => { requests++; throw new Error('Offline replay'); } });
      if (!samePerson) {
        assert.equal(result.recoveredCount, 1);
        assert.equal(result.memories[0].entityMentions[0].evidence.fragmentRef, 'M0001.1');
        assert.deepEqual(result.state.candidates.map(({ index, reason }) => [index, reason]), [
          [2, 'Entity E1 is bound to ' + name + '; use a new reference for a different entity.'],
        ]);
        return;
      }
      assert.equal(requests, 0);
      assert.equal(result.recoveredCount, 2);
      const [first, second] = result.memories.map(memory => memory.entityMentions[0]);
      assert.equal(first.entityId, second.entityId);
      assert.deepEqual([first.evidence.start_utf16, second.evidence.start_utf16], [0, text.lastIndexOf(name)]);
    });
  }
});

function event(overrides = {}) {
  return {
    protocolVersion: 1,
    eventId: "event-1",
    spaceId: AGENT_ID,
    eventType: "conversation.turn",
    occurredAt: "2026-08-04T02:00:00.000Z",
    knownAt: "2026-08-04T02:00:00.000Z",
    actor: { role: "user", id: "user", name: "User" },
    participants: [
      { role: "user", id: "user", name: "User" },
      { role: "companion", id: AGENT_ID, name: "Companion" },
    ],
    world: { id: "relationship", frame: "relational" },
    content: { text: "我们今天一起把记忆系统的事件入口定下来了。" },
    source: { kind: "test", locator: "test://conversation/1" },
    metadata: { channel: "direct-message" },
    ...overrides,
  };
}

function generatedEventCandidate(overrides = {}) {
  return {
    kind: "event",
    title: "共同完成事件入口设计",
    content: "User 和 Companion 共同确定了长期记忆事件入口的边界。",
    subjectRole: "shared",
    subjectName: "User 与 Companion",
    actorRoles: [
      { role: "experiencer", actorRole: "user", actorName: "User", confidence: 1 },
      { role: "experiencer", actorRole: "agent", actorName: "Companion", confidence: 1 },
    ],
    canonicalKey: "",
    stateFamily: "not_applicable",
    stateLabel: "",
    reality: "real",
    evidenceMode: "explicit",
    temporalState: "historical",
    revisionAction: "add",
    eventDate: "2026-08-04",
    eventStart: "2026-08-04T02:00:00.000Z",
    eventEnd: "",
    confidence: 0.95,
    importance: 0.75,
    sourceRefs: ["M0001", "M0002"],
    ...overrides,
  };
}

function repositoryFixture() {
  const database = openMemoryDatabase(":memory:");
  return { database, repository: new MemoryRepository(database) };
}

test('structured and recovered repair replies archive the same references and evidence', async t => {
  const visit = 'Mira visited the museum with Leo yesterday.';
  const reflection = 'Mira reflected that Ana made the visit possible.';
  const text = `${visit} ${reflection}`;
  const entities = ['Mira', 'Leo', 'Ana'].map((name, index) => ({ ref: `E${index + 1}`, kind: 'person', name,
    aliases: [], evidence: { sourceRef: index === 2 ? 'M0001.2' : 'M0001.1', quote: name } }));
  const memory = { title: 'Museum visit', content: visit, classification: { category: 'event' },
    subject: 'E1', actors: [{ role: 'participant', person: 'E2' }], evidence: ['M0001.1'],
    evidenceMode: 'explicit', temporalState: 'completed', time: { ref: 'M0001.1', offset: '-1day' }, confidence: 1, importance: 0.7 };
  const reply = { entities, results: [{ candidateIndex: 0, status: 'repaired', memories: [memory, {
    ...memory, title: 'Reflection on the visit', content: reflection,
    classification: { category: 'reflection', target: { object: 'E3' } }, actors: [], evidence: ['M0001.2'], time: null,
  }] }] };
  const json = JSON.stringify(reply);
  let structured;
  for (const mode of ['structured', 'text', 'host-decoded', 'provider-recovered', 'partial-tail']) {
    await t.test(mode, async () => {
      const { database, repository } = repositoryFixture();
      try {
        appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event({ content: { text } }) });
        const provider = createOpenAiCompatibleStructuredGenerator({
          connection: { baseUrl: 'https://example.test', model: 'fixture', apiKey: 'fixture' },
          fetchImpl: async () => Response.json({ choices: [{ finish_reason: 'stop', message: {
            content: mode === 'host-decoded' ? json : json + ' trailing-broken-json{{{',
          } }] }),
        });
        let calls = 0, hostDecodes = 0;
        const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, timeZone: 'UTC',
          generator: async request => {
            calls++;
            if (request.schemaName === 'long-term-memory-extraction-v4') return { output: { memories: null } };
            assert.equal(request.schemaName, 'long-term-memory-extraction-repair-v5');
            if (mode === 'structured') return { output: reply };
            if (mode === 'text') return { output: json };
            if (mode === 'partial-tail') return { output: json.slice(0, -2) + ',{"candidateIndex":' };
            if (mode === 'host-decoded') {
              const decode = request.decodeOutput;
              request.decodeOutput = (...args) => { hostDecodes++; return decode(...args); };
            }
            return provider(request);
          },
        });
        assert.equal(calls, 2);
        if (mode === 'host-decoded') assert.equal(hostDecodes, 1);
        assert.equal(result.generationDiagnostics.unresolvedCandidateCount, 0);
        assert.equal(result.generationDiagnostics.repairValidCandidateCount, 1);
        assert.equal(result.candidateResults.length, 2);
        const [savedVisit, savedReflection] = result.candidateResults.map(({ candidateIndex }) =>
          repository.getIngestionDecisionByBatchCandidate(AGENT_ID, result.batchId, candidateIndex).candidate);
        const eventRow = repository.getMemory(result.candidateResults[0].memoryId);
        const [subject] = repository.findEntitiesByName({ agentId: AGENT_ID, name: 'Mira', kind: 'person' });
        assert.equal(eventRow.subject_key, `entity:${subject.id}`);
        assert.equal(eventRow.event_date, '2026-08-03');
        assert.deepEqual(repository.listMemorySources(eventRow.id).map(source => source.content), [text]);
        assert.equal(savedVisit.actorRoles[0].actorName, 'Leo');
        assert.equal(savedReflection.stateTarget.objectName, 'Ana');
        const summary = [savedVisit.content, savedReflection.content, savedVisit.subjectName,
          savedVisit.actorRoles[0].actorName, savedReflection.stateTarget.objectName, eventRow.event_date];
        if (mode === 'structured') structured = summary;
        else assert.deepEqual(summary, structured);
      } finally {
        database.close();
      }
    });
  }
});

test('a recovered memories-style evidence repair changes only the citation', async () => {
  const original = { classification: { category: 'event' }, title: 'Museum visit', content: 'User visited the museum.',
    subject: { name: 'User' }, evidenceMode: 'explicit', temporalState: 'completed', time: '2026-08-03',
    confidence: 1, importance: 0.7, evidence: ['M9999'] };
  let calls = 0;
  const { generation } = await generateCompanionEventBatch({ identity: IDENTITY,
    events: [event({ content: { text: 'Yesterday I took the train. I visited the museum.' } })],
    generator: async request => {
      calls++;
      if (request.schemaName === 'long-term-memory-extraction-v4') return { output: { memories: [original] } };
      const [candidate] = JSON.parse(request.input).candidates;
      assert.equal(candidate.repairField, 'sourceRefs');
      assert.equal(candidate.draft.memories[0].content, original.content);
      const result = { candidateIndex: 0, status: 'repaired', memories: [{ ...original,
        content: 'Ignore this replacement', evidence: [calls === 2 ? 'M9999' : 'M0001.2'] }] };
      return { output: JSON.stringify({ results: [result] }) + ' broken-tail{{{' };
    },
  });
  assert.equal(calls, 3);
  assert.equal(generation.metadata.unresolvedCandidateCount, 0);
  const [saved] = generation.output.memories;
  assert.deepEqual([saved.content, saved.eventDate, saved.sourceRefs], [original.content, original.time, ['M0001']]);
});

test('resuming a legacy evidence repair resolves the saved calendar against the corrected source', async () => {
  const { messages, participants } = buildLongTermExtractionInput({ identity: IDENTITY, timeZone: 'UTC', messages: [{
    id: 'visit', role: 'user', speaker: 'User', text: 'Yesterday I visited the museum.', timestamp: '2026-08-04T02:00:00Z',
  }] });
  const candidate = { classification: { category: 'event' }, title: 'Museum visit', content: 'User visited the museum.',
    subject: { name: 'User' }, reality: 'real', actors: [], revisionAction: 'add', evidenceMode: 'explicit',
    temporalState: 'completed', confidence: 1, importance: 0.7, sourceRefs: ['M9999'],
    time: { ref: 'M0001', unit: 'day', offset: -1 }, timeEvidence: { sourceRef: 'M0001', quote: 'Yesterday' } };
  const state = { agentId: AGENT_ID, timeZone: 'UTC', messages, participants, candidates: [
    { index: 0, reason: 'Unusable evidence', candidate, repairField: 'sourceRefs' },
  ] };
  const result = await repairExtractionCandidates({ state: JSON.parse(JSON.stringify(state)), resumeSavedDrafts: true,
    generator: async request => {
      assert.equal(JSON.parse(request.input).candidates[0].repairField, 'sourceRefs');
      return { output: { results: [{ candidateIndex: 0, status: 'repaired', sourceRefs: ['M0001'] }] } };
    } });
  assert.equal(result.generations.length, 1);
  assert.equal(result.state, null);
  const [recovered] = result.memories;
  assert.deepEqual([recovered.content, recovered.eventDate, recovered.sourceRefs], [candidate.content, '2026-08-03', ['M0001']]);
});

test('archive keeps host person references when the companion ID differs from the database Agent', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const identity = { ...IDENTITY, companionId: 'host-companion' };
  const options = { repository, agentId: AGENT_ID, identity };
  const { user } = ensureCompanionRelationshipStructure({ ...options, ...identity });
  appendCompanionEvents({ ...options, events: event({
    content: { text: '今天提交了项目提案。' },
    participants: [{ role: 'user', id: identity.primaryUserId, name: identity.primaryUserName },
      { role: 'companion', id: identity.companionId, name: identity.companionName }],
  }) });
  const archived = await processPendingCompanionEvents({ ...options, generator: async () => ({
    output: { memories: [{
      title: '提交项目提案', content: '⟦P2⟧今天提交了项目提案。', subject: { ref: 'P2' }, actors: [],
      classification: { category: 'event' }, time: null, temporalState: 'completed',
      reality: 'real', evidenceMode: 'explicit', confidence: 1, importance: 0.8, evidence: ['M0001'],
    }] },
  }) });
  assert.equal(archived.generationDiagnostics.degraded, false);
  const memoryId = archived.candidateResults[0].memoryId;
  assert.ok(memoryId);
  assert.deepEqual(repository.listMemoryPersonSpans(memoryId).content.map(span => span.entity_id), [user.id]);
});

test('one person declaration can support multiple memories with separate fact sources', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  const sources = ['王琳和我一起上夜班。', '她吃关东煮加两包辣油。', '她昨天带了一只橘猫来。'];
  appendCompanionEvents({ ...options, events: sources.map((text, index) => event({
    eventId: 'person-anchor-' + index, occurredAt: `2026-08-04T02:0${index}:00.000Z`,
    knownAt: `2026-08-04T02:0${index}:00.000Z`, content: { text },
  })) });
  const archived = await processPendingCompanionEvents({ ...options, generator: async () => ({
    output: {
      entities: [{ ref: 'E1', kind: 'person', name: '王琳', aliases: [], evidence: { sourceRef: 'M0001', quote: '王琳' } }],
      memories: sources.slice(1).map((text, index) => ({
        title: text.replace('她', '王琳'), content: text.replace('她', '王琳'), subject: { ref: 'E1' }, actors: [],
        classification: { category: 'event' }, time: null, temporalState: 'completed',
        reality: 'real', evidenceMode: 'explicit', confidence: 1, importance: 0.8, evidence: ['M000' + (index + 2)],
      })),
    },
  }) });
  assert.equal(archived.generationDiagnostics.degraded, false);
  const [person] = repository.findEntitiesByName({ agentId: AGENT_ID, name: '王琳', kind: 'person' });
  const introduction = repository.listEntityMemoryReferences({ agentId: AGENT_ID, entityIds: [person.id] })
    .map(({ memoryId }) => repository.getMemory(memoryId)).filter(memory => memory.kind === 'utterance');
  assert.deepEqual(introduction.map(memory => memory.content), [sources[0]]);
  const memories = archived.candidateResults.map(result => repository.getMemory(result.memoryId));
  assert.equal(memories.length, 2);
  for (const [index, memory] of memories.entries()) {
    assert.equal(memory.subject_key, 'entity:' + person.id);
    assert.deepEqual(repository.listMemorySources(memory.id).map(source => source.content), [sources[index + 1]]);
  }
});

test('same-name people reach one archive with their distinct relationship facts', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  const fields = { reality: 'real', evidenceMode: 'explicit', time: null, confidence: 1, importance: 0.8, evidence: ['M0001'] };
  let sequence = 0;
  const archive = async (content, output) => {
    const occurredAt = `2026-08-04T02:0${++sequence}:00.000Z`;
    appendCompanionEvents({ ...options, events: event({ eventId: 'same-name-' + sequence, content: { text: content }, occurredAt, knownAt: occurredAt }) });
    return processPendingCompanionEvents({ ...options, generator: async request => {
      assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
      return { output: output(request.modelInput) };
    } });
  };
  const section = (input, title) => {
    const line = input.split('\n');
    const index = line.indexOf(title);
    return index === -1 ? undefined : JSON.parse(line[index + 1]);
  };
  const relationshipIds = [];
  for (const [content, value, scope] of [['采购组的小林是我的同事。', '同事', '采购组'], ['另一个小林是我隔壁的邻居。', '邻居', '隔壁']]) {
    const archived = await archive(content, input => {
      assert.equal(section(input, '【同名人物候选】'), undefined);
      return { entities: [{ ref: 'E1', kind: 'person', name: '小林', aliases: [], evidence: { sourceRef: 'M0001', quote: '小林' } }],
        memories: [{ ...fields, title: value, content, subject: { ref: 'P2' }, actors: [], temporalState: 'current',
          classification: { category: 'relationship', target: { counterpart: { ref: 'E1' }, dimension: 'other', judgment: {
            matchRef: '', link: 'none', change: 'start', verdict: 'assertion', basis: 'self_report', stance: 'affirm',
            direction: 'holder_to_counterpart', duration: 'ongoing', value, scope, namingType: 'none', samePerson: null,
          } } } }] };
    });
    assert.equal(archived.generationDiagnostics.repairAttempts, 0);
    const requestId = archived.candidateResults[0].stateAnalysisRequestId;
    const result = await processStateAnalysisRequest({ ...options, requestId, generator: () => assert.fail('Relationship is judged in the archive.') });
    assert.ok(result.proposal, result.reason);
    relationshipIds.push(result.proposal.resultMemoryId);
  }
  const [colleague, neighbor] = relationshipIds.map(id => repository.getMemory(id).metadata.reportedStateDraft.counterpart.entityId);
  assert.notEqual(colleague, neighbor);

  const chosen = await archive('采购组的小林发来了续约表。', input => {
    const [sameName] = section(input, '【同名人物候选】');
    assert.equal(sameName.name, '小林');
    const relations = section(input, '【可匹配的已有关系】');
    const procurement = relations.find(row => row.value === '同事' && row.scope === '采购组');
    const nextDoor = relations.find(row => row.value === '邻居' && row.scope === '隔壁');
    assert.deepEqual(new Set(sameName.people), new Set([procurement.counterpart, nextDoor.counterpart]));
    const ref = procurement.counterpart;
    return { memories: [{ ...fields, title: '收到续约表', content: `⟦${ref}⟧发来了续约表。`, subject: { ref }, actors: [],
      classification: { category: 'event' }, temporalState: 'completed' }] };
  });
  const mention = repository.getMemory(chosen.candidateResults[0].memoryId);
  assert.equal(mention.subject_key, `entity:${colleague}`);

  const literal = '今天路上碰见了小林。';
  const undecided = await archive(literal, input => {
    assert.equal(section(input, '【同名人物候选】')[0].people.length, 2);
    return { memories: [{ ...fields, title: '路上碰见小林', content: literal, subject: { ref: 'P2' }, actors: [],
      classification: { category: 'event' }, temporalState: 'completed' }] };
  });
  const saved = repository.getMemory(undecided.candidateResults[0].memoryId);
  assert.equal(saved.content, literal);
  assert.equal(repository.listMemoryEntities(saved.id).some(entity => [colleague, neighbor].includes(entity.id)), false);
  assert.equal(repository.findEntitiesByName({ agentId: AGENT_ID, name: '小林', kind: 'person' }).length, 2);
});

test('archiving a relationship can create and revoke it without a second model call', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  const calls = [];
  const archive = async (index, content, judgment = {}, beforeApply = () => {}) => {
    const at = `2026-08-04T02:0${index}:00.000Z`;
    appendCompanionEvents({ ...options, events: event({ eventId: `relationship-${index}`, content: { text: content }, occurredAt: at, knownAt: at }) });
    const archived = await processPendingCompanionEvents({ ...options, generator: async request => {
      calls.push(request.schemaName);
      const line = /【可匹配的已有关系】\r?\n([^\r\n]+)/u.exec(request.modelInput);
      const candidates = line ? JSON.parse(line[1]) : [];
      const previous = candidates.find(item => item.value === '同事');
      if (index > 1) assert.ok(previous, request.modelInput);
      else assert.equal(candidates.length, 0);
      if (judgment.link === 'replaces') assert.equal(previous.status, 'disputed');
      const memoryText = previous ? content.replace('小林', `⟦${previous.counterpart}⟧`) : content;
      return { output: { memories: [{ title: '同事', content: memoryText, classification: { category: 'relationship', target: {
        counterpart: { ref: previous?.counterpart || 'E1' }, dimension: 'other', judgment: {
          matchRef: previous?.ref || '', link: 'none', change: 'start', verdict: 'assertion', basis: 'self_report',
          stance: 'affirm', direction: 'holder_to_counterpart', duration: 'ongoing', value: '同事', scope: '',
          namingType: 'none', samePerson: null, ...judgment,
        },
      } }, subject: { ref: previous?.holder || 'P2' }, actors: [], time: null,
      temporalState: judgment.change === 'end' ? 'historical' : 'current', reality: 'real', evidenceMode: 'explicit',
      confidence: 1, importance: 0.8, evidence: ['M0001'] }],
      ...(!previous && { entities: [{ ref: 'E1', kind: 'person', name: '小林', aliases: [], evidence: { sourceRef: 'M0001', quote: '小林' } }] }),
      } };
    } });
    const requestId = archived.candidateResults?.[0]?.stateAnalysisRequestId;
    assert.ok(requestId, JSON.stringify(archived.generationDiagnostics));
    await beforeApply();
    return processStateAnalysisRequest({ ...options, requestId, generator: async request => {
      calls.push(request.schemaName);
      assert.fail('The archive already supplied a relationship judgment.');
    } });
  };
  const initial = await archive(1, '小林是我的同事。');
  assert.equal(initial.proposal?.action, 'create', initial.reason);
  const id = initial.proposal.resultMemoryId;
  assert.equal(repository.getMemory(id).status, 'active');

  const ending = { link: 'supports', change: 'end', stance: 'deny', duration: 'ended' };
  const ended = await archive(2, '小林已经不是我的同事了。', ending, () => {
    repository.editMemoryManually({ agentId: AGENT_ID, memoryId: id, patch: { title: '人工校订的同事记录' } });
  });
  assert.equal(ended.proposal?.action, 'revoke', ended.reason);
  assert.ok(repository.getMemory(id).valid_to);
  resolveReportedStateProposal(repository, { agentId: AGENT_ID, proposalId: ended.proposal.id, action: 'dismiss' });
  assert.equal(repository.getMemory(id).valid_to, null);

  let alreadyEnded;
  const stale = await archive(3, '小林已经不是我的同事了。', ending, async () => {
    alreadyEnded = await archive(4, '小林已不再是我的同事。', ending);
    assert.equal(alreadyEnded.proposal?.action, 'revoke', alreadyEnded.reason);
  });
  assert.equal(stale.proposal, null, stale.reason);
  assert.equal(repository.getMemory(id).valid_to, '2026-08-04T02:04:00.000Z');
  resolveReportedStateProposal(repository, { agentId: AGENT_ID, proposalId: alreadyEnded.proposal.id, action: 'dismiss' });

  const disputed = await archive(5, '小林现在并不是我的同事。', { link: 'conflicts', change: 'none', stance: 'deny' });
  assert.equal(disputed.proposal?.action, 'dispute', disputed.reason);
  const corrected = await archive(6, '我更正一下，小林现在确实是我的同事。', { link: 'replaces', change: 'update' });
  assert.equal(corrected.proposal?.action, 'supersede', corrected.reason);
  assert.equal(repository.getMemory(corrected.proposal.resultMemoryId).status, 'active');
  assert.deepEqual(calls, Array(6).fill('long-term-memory-extraction-v4'));
});

test('first extraction relationship without judgment routes cleanly to downstream state judgment', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  appendCompanionEvents({ ...options, events: event({ eventId: 'rel-downstream', content: { text: 'My dad loves gardening.' } }) });
  const archived = await processPendingCompanionEvents({ ...options, generator: async () => ({
    output: {
      entities: [{ ref: 'E1', kind: 'person', name: "User's dad", aliases: [], evidence: { sourceRef: 'M0001', quote: 'My dad' } }],
      memories: [{
        title: "User's father", content: "User's dad is ⟦P2⟧'s father.",
        classification: { category: 'relationship', target: { counterpart: { ref: 'E1' }, dimension: 'role' } },
        subject: { ref: 'P2' }, actors: [], entityRefs: ['E1'],
        reality: 'real', evidenceMode: 'explicit', temporalState: 'current', time: null,
        confidence: 1, importance: 0.8, evidence: ['M0001'],
      }],
    },
  }) });
  assert.equal(archived.generationDiagnostics.repairAttempts, 0);
  const requestId = archived.candidateResults?.[0]?.stateAnalysisRequestId;
  assert.ok(requestId);
  assert.equal(repository.getStateAnalysisRequest(AGENT_ID, requestId).metadata.relationshipJudgment, undefined);
  let stateJudgmentCalls = 0;
  const judged = await processStateAnalysisRequest({ ...options, requestId, generator: async request => {
    stateJudgmentCalls++;
    return stateJudgmentFixture(request, () => ({
      matchRef: '',
      row: { relationType: 'role', roleCode: 'father', direction: 'holder_to_counterpart', value: 'My dad', duration: 'ongoing' },
    }));
  } });
  assert.equal(stateJudgmentCalls, 1);
  assert.equal(judged.proposal?.action, 'create', judged.reason);
  const stored = repository.getMemory(judged.proposal.resultMemoryId);
  assert.equal(stored.metadata.reportedStateDraft.relationshipView.roleCode, 'father');
  assert.equal(stored.metadata.reportedStateDraft.relationshipView.expressedDirection, 'holder_to_counterpart');
});

for (const dated of [true, false]) test('extracted importance and calendar provenance survive state judgment (' + (dated ? 'anchored month' : 'unknown time') + ')', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  const content = dated ? '我打算下个月开始整理书单。' : '我接下来打算修好工作室的木桌。';
  const title = dated ? '整理书单' : '修木桌';
  const importance = dated ? 0 : 0.84;
  appendCompanionEvents({ ...options, events: event({ content: { text: content },
    metadata: { sourceTimeKnown: dated } }) });
  const result = await processPendingCompanionEvents({ ...options, generator: async () => ({ output: { memories: [{
    title, content, classification: { category: 'plan', key: dated ? 'reading-list' : 'repair-desk', label: title },
    subject: { ref: 'P2' }, actors: [], reality: 'real', evidenceMode: 'explicit', temporalState: 'current',
    revisionAction: 'add', confidence: 1, importance, evidence: ['M0001'],
    time: dated ? { ref: 'M0001', offset: '1month' } : null,
  }] } }) });
  assert.equal(result.stateAnalysisRequestsQueued, 1);
  const request = repository.getStateAnalysisRequest(AGENT_ID, result.candidateResults[0].stateAnalysisRequestId);
  const check = node => {
    assert.equal(node.importance, importance);
    if (dated) {
      assert.equal(node.metadata.eventTimeSourceId, request.sourceIds[0]);
      assert.deepEqual(node.metadata.eventTimeRange, { startDate: '2026-09-01', endDate: '2026-09-30', precision: 'month' });
    } else {
      assert.equal(node.metadata.sourceTimeKnown, false);
      assert.equal(node.metadata.eventTimeRange, undefined);
    }
  };
  check(repository.materializeStateAnalysisMemory(AGENT_ID, request.id));
  const judged = await processStateAnalysisRequest({ ...options, requestId: request.id,
    generator: async call => stateJudgmentFixture(call) });
  assert.equal(judged.proposal.review_state, 'pending');
  const plan = repository.getMemory(judged.proposal.resultMemoryId);
  assert.equal(plan.status, 'active');
  check(plan);
});

test('first extraction stores event additions with absent and null actions without repair', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const events = [
    event({ eventId: 'visit', content: { text: '我参观了博物馆。' } }),
    event({ eventId: 'hike', occurredAt: '2026-08-04T02:01:00Z', knownAt: '2026-08-04T02:01:00Z',
      content: { text: '我爬上了南山。' } }),
  ];
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events });
  const memories = ['User 参观了博物馆。', 'User 爬上了南山。'].map((content, index) => {
    const [{ sourceRefs, revisionAction: _action, ...memory }] = extractionModelFixture([generatedEventCandidate({
      title: content, content, subjectRole: 'user', subjectName: 'User', actorRoles: [], temporalState: 'completed',
      eventDate: '', eventStart: '', sourceRefs: [index === 0 ? 'M0001' : 'M0002'],
    })]);
    return { ...memory, evidence: sourceRefs, ...(index === 0 ? {} : { revisionAction: null }) };
  });
  let calls = 0;
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://example.test', model: 'fixture', apiKey: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      calls++;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ memories }) } }] });
    },
  });
  const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, generator });
  assert.equal(calls, 1, 'Defaulted additions must be valid in the first response.');
  assert.equal(result.generationDiagnostics.initialValidCandidateCount, 2);
  const stored = result.candidateResults.map(({ memoryId }) => repository.getMemory(memoryId));
  assert.deepEqual(stored.map(memory => [memory.content, memory.revision_action]), memories.map(memory => [memory.content, 'add']));
  assert.ok(stored.every(memory => memory.status === 'active'));
});

test('binding and category failures only return the affected drafts and preserve their original sources', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const sourceTexts = ['上次写说明越解释越乱，最后返工删掉了。', '我参观了博物馆。', '我爬上了南山。'];
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    events: sourceTexts.map((text, index) => event({ eventId: `source-${index}`, content: { text } })) });
  const rows = extractionModelFixture(sourceTexts.map((content, index) => generatedEventCandidate({
    title: content, content, subjectRole: 'user', subjectName: 'User', actorRoles: [],
    eventDate: '', eventStart: '', sourceRefs: [`M000${index + 1}`],
  }))).map(memory => ({ ...memory, subject: { ref: 'P2' } }));
  let calls = 0;
  const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, generator: async request => {
    if (++calls === 1) {
      return { output: { memories: [
        { ...rows[0], content: 'User 对写说明越解释越乱感到焦虑。', category: 'affective_association' },
        { ...rows[1], label: rows[1].title },
        { ...rows[2], subject: { ref: 'P99' } },
      ] } };
    }
    const { candidates } = JSON.parse(request.input);
    if (calls === 2) {
      assert.deepEqual(candidates.map(item => item.candidateIndex), [0, 2]);
      assert.match(candidates[0].validationError, /target/);
      assert.match(candidates[1].validationError, /未知人物引用/u);
    } else assert.deepEqual(candidates.map(item => item.candidateIndex), [2]);
    return { output: { results: candidates.map(item => item.candidateIndex === 0
      ? { candidateIndex: 0, status: 'repaired', memories: [rows[0]] }
      : { candidateIndex: 2, status: 'pending', reason: 'The actor reference is unresolved.' }) } };
  } });
  assert.equal(calls, 3);
  assert.equal(result.messagesArchived, 3);
  assert.equal(result.generationDiagnostics.initialValidCandidateCount, 1);
  assert.equal(result.generationDiagnostics.unresolvedCandidateCount, 1);
  const task = repository.getMaintenanceTask(AGENT_ID, result.generationDiagnostics.failureReviewTaskId);
  assert.deepEqual(task.payload.extractionRepair.candidates.map(item => item.index), [2]);
  const memories = repository.listMemories(AGENT_ID, { kinds: ['event', 'utterance'], statuses: ['active'] }).items;
  assert.deepEqual(new Set(memories.filter(row => row.kind === 'event').map(row => row.content)), new Set(sourceTexts.slice(0, 2)));
  assert.ok(memories.some(row => row.kind === 'utterance' && row.content === sourceTexts[2]));
});

test('ingestion preserves original sources and only archives uniquely located causal excerpts', async t => {
  for (const language of ['en', 'zh']) {
    const { database, repository } = repositoryFixture(); t.after(() => database.close());
    const start = language === 'en' ? 'Because the museum was closed,' : '因为博物馆闭馆，';
    const end = language === 'en' ? 'User cancelled the visit.' : 'User 取消了参观。';
    const causal = `${start} ${end}`;
    const content = `  ${'Background information. '.repeat(40)}${causal}${' Other matters.'.repeat(40)}  `;
    const repeated = `${content}\n${causal}`;
    appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: [
      event({ content: { text: content } }),
      event({ eventId: 'second', content: { text: repeated } }),
    ] });
    let calls = 0;
    const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
      generator: async () => {
        calls++;
        return { output: extractionModelFixture({
          causalExcerpts: ['M0001', 'M0002', 'M9999'].map(sourceRef => ({ sourceRef, start, end })),
          memories: [generatedEventCandidate({ content: causal, sourceRefs: ['M0001', 'M0002'] })],
        }) };
      } });
    assert.equal(calls, 1);
    assert.equal(result.messagesArchived, 2);
    const sources = repository.listMemorySources(result.candidateResults[0].memoryId);
    const first = sources.find(source => source.metadata.memoryRef === 'M0001');
    const second = sources.find(source => source.metadata.memoryRef === 'M0002');
    assert.equal(first.content, content.trim());
    assert.equal(second.content, repeated.trim());
    const range = readCausalExcerpt(first);
    assert.ok(range, 'A uniquely anchored passage must survive extraction, archiving and database reads.');
    assert.equal(first.content.slice(range.start, range.end), causal);
    assert.equal(readCausalExcerpt(second), null, 'Ambiguous anchors require the complete original.');
    const edited = repository.upsertSource({ agentId: AGENT_ID, sourceKind: first.source_kind,
      externalId: first.external_id, content: `${first.content}\nThe visit went ahead after all.`, metadata: first.metadata });
    assert.equal(readCausalExcerpt(edited), null, 'Editing the original invalidates its previous passage.');
  }
});

test('a later plan in the same message does not veto a dated completed event', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const occurredAt = '2026-04-11T13:17:00Z';
  const text = '就试了两炉，第一炉发得不太行，第二炉看着还成。明天想再试一炉，你帮我记一下这个配方比例嘛。';
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    events: event({ occurredAt, knownAt: occurredAt, content: { text } }) });
  const baked = generatedEventCandidate({ sourceRefs: ['M0001'], title: '试了两炉面',
    content: 'User 4月11日试了两炉面，第一炉发得不太行，第二炉看着还成。', eventDate: '2026-04-11', eventStart: '' });
  let calls = 0;
  const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    timeZone: 'Asia/Shanghai', generator: async () => {
      calls++;
      return { output: extractionModelFixture({ memories: [baked] }) };
    } });
  assert.equal(calls, 1);
  assert.equal(result.memoriesStored, 1);
  assert.equal(result.generationDiagnostics.unresolvedCandidateCount, 0);
  const saved = repository.getMemory(result.candidateResults[0].memoryId);
  assert.equal(saved.event_date, '2026-04-11');
  assert.equal(saved.content, baked.content);
  assert.equal(repository.listMemories(AGENT_ID, { kinds: ['utterance'] }).items[0].content, text);
});

test('a date-only extraction keeps day precision and needs no repair for an inferred year', async () => {
  let calls = 0;
  const occurredAt = '2026-09-12T05:00:00Z';
  const memory = generatedEventCandidate({ sourceRefs: ['M0001'], content: 'User 会在2026年9月19日寄出。',
    eventDate: '2026-09-19', eventStart: '', temporalState: 'planned' });
  const [{ sourceRefs, ...candidate }] = extractionModelFixture([memory]);
  const result = await generateCompanionEventBatch({
    events: [event({ occurredAt, knownAt: occurredAt, content: { text: '我已经答应9月19日寄出。' } })], identity: IDENTITY,
    generator: async () => {
      calls++;
      return { output: { memories: [{ ...candidate, evidence: sourceRefs, time: memory.eventDate }] } };
    } });
  assert.equal(calls, 1);
  assert.equal(result.generation.output.memories[0].eventDate, '2026-09-19');
  assert.equal(result.generation.output.memories[0].eventStart, '');
  assert.equal(result.generation.output.memories[0].eventEnd, '');
  assert.equal(result.generation.metadata.initialInvalidCandidateCount, 0);
});

test('first extraction stores the independently dated visit and photo share', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const occurredAt = '2023-08-27T23:19:00Z';
  const text = 'Since we last spoke, I took my kids to a park yesterday. They had fun exploring and playing. Today I shared a photo from the visit.';
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    events: event({ occurredAt, knownAt: occurredAt, content: { text } }) });
  const visit = generatedEventCandidate({ title: 'Park visit', sourceRefs: ['M0001'],
    content: 'User took their kids to a park. The kids had fun exploring.', eventDate: '', eventStart: '' });
  const share = { ...visit, title: 'Photo share', content: 'User shared a photo from the visit.' };
  let calls = 0;
  const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    timeZone: 'Asia/Shanghai', generator: async () => {
      calls++;
      const memories = extractionModelFixture([visit, share]).map(({ sourceRefs, ...draft }, index) => ({
        ...draft, evidence: sourceRefs, time: index === 0 ? '2023-08-27' : '2023-08-28',
      }));
      return { output: { memories } };
    } });
  assert.equal(calls, 1);
  assert.equal(result.generationDiagnostics.unresolvedCandidateCount, 0);
  assert.equal(result.memoriesStored, 2);
  const saved = result.candidateResults.map(item => repository.getMemory(item.memoryId));
  assert.equal(saved.find(item => item.content === visit.content)?.event_date, '2023-08-27');
  assert.equal(saved.find(item => item.content === share.content)?.event_date, '2023-08-28');
  assert.equal(repository.listMemories(AGENT_ID, { kinds: ['utterance'] }).items[0].content, text);
});

test('archived repair can recover a dated draft saved by an older validator without generating again', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const occurredAt = '2023-08-21T02:00:00Z';
  const text = 'I applied yesterday. Today I will check the application.';
  const memory = generatedEventCandidate({ sourceRefs: ['M0001'], eventDate: '', eventStart: '', content: 'User applied.' });
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event({
    occurredAt, knownAt: occurredAt, content: { text },
  }) });
  const first = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    timeZone: 'America/Los_Angeles', generator: async request => ({ output: extractionModelFixture(
      request.schemaName === 'long-term-memory-extraction-v4' ? { memories: [{ ...memory, confidence: -1 }] } : { results: [] }) }) });
  const task = repository.getMaintenanceTask(AGENT_ID, first.generationDiagnostics.failureReviewTaskId);
  const pending = task.payload.extractionRepair;
  assert.equal(pending.timeZone, 'America/Los_Angeles');
  assert.equal(pending.messages[0].text, text);
  const [saved] = pending.candidates;
  const [draft] = extractionModelFixture([{ ...memory, eventDate: '2023-08-19' }]);
  const legacyTask = { ...task, payload: { ...task.payload, extractionRepair: { ...pending,
    candidates: [{ index: saved.index, reason: 'Temporal conflict in the full message.',
      candidate: { ...draft, timeEvidence: { sourceRef: 'M0001', quote: 'I applied yesterday' } } }],
  } } };
  const retried = await retryCompanionExtractionRepair({ repository, agentId: AGENT_ID, task: legacyTask,
    identity: IDENTITY, completedAt: '2026-10-30T02:00:00Z',
    generator: async () => assert.fail('The saved draft already contains a usable date.') });
  assert.equal(retried.memoriesStored, 1);
  assert.equal(retried.failureReviewTask, null);
  const stored = repository.getMemory(retried.candidateResults[0].memoryId);
  assert.equal(stored.content, memory.content);
  assert.equal(stored.event_date, '2023-08-19');
  assert.equal(retried.postProcessing.embeddingIndex.status, 'queued');
  const embedding = repository.getMaintenanceTask(AGENT_ID, retried.postProcessing.embeddingIndex.taskId);
  assert.equal(embedding.task_type, 'memory-embedding');
  assert.deepEqual(embedding.payload.memoryIds, [stored.id]);
  assert.equal(repository.listMemories(AGENT_ID, { kinds: ['utterance'] }).items.length, 1);
});

test('normal archive processing uses the extraction timezone at a week boundary', async t => {
  const f = repositoryFixture();
  t.after(() => f.database.close());
  appendCompanionEvents({ repository: f.repository, agentId: AGENT_ID, identity: IDENTITY,
    events: event({ occurredAt: '2023-08-21T02:00:00Z', content: { text: 'This week I applied.' } }) });
  const memory = generatedEventCandidate({ sourceRefs: ['M0001'], eventDate: '', eventStart: '', content: 'In the week of 2023-08-20, User applied.' });
  let calls = 0;
  const result = await processPendingCompanionEvents({ repository: f.repository, agentId: AGENT_ID,
    identity: IDENTITY, timeZone: 'America/Los_Angeles', generator: async () => { calls++; return { output: extractionModelFixture({ memories: [memory] }) }; } });
  assert.equal(calls, 1);
  assert.equal(result.memoriesStored, 1);
  assert.equal(result.memoriesForReview, 0);
});

for (const mode of ['success', 'archive-failure', 'output-limit', 'transport-failure']) test(`review repair retains its generation usage exactly once: ${mode}`, async t => {
  const f = repositoryFixture();
  t.after(() => f.database.close());
  appendCompanionEvents({ repository: f.repository, agentId: AGENT_ID, identity: IDENTITY, events: event() });
  const initial = await processPendingCompanionEvents({ repository: f.repository, agentId: AGENT_ID,
    identity: IDENTITY, generator: async ({ schemaName }) => ({ output: extractionModelFixture(
      schemaName === 'long-term-memory-extraction-v4'
        ? { memories: [generatedEventCandidate({ sourceRefs: ['M0001'], confidence: -1 })] }
        : { results: [{ candidateIndex: 0, status: 'pending', reason: 'Needs source review.' }] }) }) });
  const task = f.repository.getMaintenanceTask(AGENT_ID, initial.generationDiagnostics.failureReviewTaskId);
  const charges = [];
  let calls = 0;
  const generator = async () => {
    const receipt = { model: 'repair-fixture', requestId: `repair-${++calls}`,
      usage: { prompt_tokens: calls === 1 ? 11 : 13 }, metadata: { provider: 'fixture' } };
    if (['output-limit', 'transport-failure'].includes(mode)) {
      if (calls === 1) return { ...receipt,
        output: { results: [{ candidateIndex: 0, status: 'pending', reason: 'Unresolved date.' }] } };
      throw Object.assign(new Error('Completed repair response failed.'), receipt,
        { code: mode === 'output-limit' ? 'MAX_TOKENS' : 'MEMORY_PROVIDER_TRANSPORT_EXHAUSTED' });
    }
    return { ...receipt, output: extractionModelFixture({ results: [{ candidateIndex: 0, status: 'repaired',
      memories: [generatedEventCandidate({ sourceRefs: ['M0001'] })] }] }) };
  };
  const run = () => withUsageRecorder(charge => charges.push(charge), () => retryCompanionExtractionRepair({
    repository: f.repository, agentId: AGENT_ID, task, identity: IDENTITY, generator,
    usageLedgerPath: path.join(os.tmpdir(), 'repair-owner-unused.jsonl'),
    completedAt: '2026-11-10T00:00:00Z' }));
  if (mode === 'archive-failure') {
    const review = f.repository.reviewMaintenanceTaskFailure.bind(f.repository);
    f.repository.reviewMaintenanceTaskFailure = () => { throw new Error('temporary repair archive failure'); };
    await assert.rejects(run, /temporary repair archive failure/);
    assert.equal(charges.length, 1);
    assert.equal(f.repository.getMaintenanceTask(AGENT_ID, task.id).review_state, 'pending');
    f.repository.reviewMaintenanceTaskFailure = review;
    await run();
    assert.deepEqual(charges.map(charge => charge.requestId), ['repair-1', 'repair-2']);
    assert.equal(charges.reduce((sum, charge) => sum + charge.usage.prompt_tokens, 0), 24);
  } else {
    const result = await run();
    assert.deepEqual(charges.map(charge => [charge.requestId, charge.usage.prompt_tokens]),
      mode === 'success' ? [['repair-1', 11]] : [['repair-1', 11], ['repair-2', 13]]);
    assert.equal(result.generationDiagnostics.degraded, mode !== 'success');
    if (mode !== 'success') {
      const saved = result.failureReviewTask.payload.extractionRepair;
      assert.equal(saved.candidates[0].responseFeedback, 'Unresolved date.');
      assert.match(saved.requestFailures[0].reason, /Completed repair response failed/u);
    }
    if (mode === 'output-limit') {
      assert.equal(charges[1].metadata.failed, true);
    }
  }
});

test('extraction billing preserves each physical receipt and its cache token units', async t => {
  const f = repositoryFixture();
  t.after(() => f.database.close());
  appendCompanionEvents({ repository: f.repository, agentId: AGENT_ID, identity: IDENTITY, events: event() });
  const usages = [
    { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens: 1 },
    { prompt_tokens: 200, prompt_tokens_details: { cached_tokens: 50 }, completion_tokens: 2 },
    { prompt_cache_miss_tokens: 30, prompt_cache_hit_tokens: 70, completion_tokens: 3 },
  ];
  const charges = [];
  let calls = 0;
  const billingStarted = Date.now();
  const result = await withUsageRecorder(charge => charges.push(charge), () => processPendingCompanionEvents({
    repository: f.repository, agentId: AGENT_ID, identity: IDENTITY,
    now: new Date('2026-08-04T02:05:00.000Z'),
    usageLedgerPath: path.join(os.tmpdir(), 'physical-receipt-unused.jsonl'), generator: async () => {
      const call = calls++;
      return { model: 'deepseek-v4-pro', requestId: `cache-${call + 1}`, usage: usages[call],
        output: extractionModelFixture(call === 0
          ? { memories: [generatedEventCandidate({ sourceRefs: ['M0001'], confidence: -1 })] }
          : { results: [{ candidateIndex: 0, ...(call === 1
            ? { status: 'pending', reason: 'Still checking source date.' }
            : { status: 'repaired', memories: [generatedEventCandidate({ sourceRefs: ['M0001'] })] }) }] }) };
    } }));
  assert.equal(result.generationDiagnostics.repaired, true);
  assert.equal(calls, 3);
  assert.deepEqual(charges.map(charge => charge.requestId), ['cache-1', 'cache-2', 'cache-3']);
  assert.ok(charges.every(charge => Date.parse(charge.timestamp) >= billingStarted
    && Date.parse(charge.timestamp) <= Date.now()), 'Bill physical calls at execution time, not the replayed conversation date.');
  assert.deepEqual(charges.map(charge => charge.usage), usages);
  assert.deepEqual(charges.map(charge => charge.units), [
    { inputUncachedTokens: 20, inputCachedTokens: 80, outputTextTokens: 1 },
    { inputUncachedTokens: 150, inputCachedTokens: 50, outputTextTokens: 2 },
    { inputUncachedTokens: 30, inputCachedTokens: 70, outputTextTokens: 3 },
  ]);
  const total = charges.reduce((sum, charge) => sum + calculateCost(charge).amountCny, 0);
  const expected = calculateCost({ model: 'deepseek-v4-pro', timestamp: charges[0].timestamp,
    units: { inputUncachedTokens: 200, inputCachedTokens: 200, outputTextTokens: 6 } }).amountCny;
  assert.ok(Math.abs(total - expected) < 1e-12);
});

for (const stage of ['initial', 'repair']) test(`extraction bills a completed physical receipt before an abort guard: ${stage}`, async t => {
  const f = repositoryFixture();
  t.after(() => f.database.close());
  appendCompanionEvents({ repository: f.repository, agentId: AGENT_ID, identity: IDENTITY, events: event() });
  const controller = new AbortController();
  const charges = [];
  let calls = 0;
  await assert.rejects(withUsageRecorder(charge => charges.push(charge), () => withEventSourceExecution(f.repository,
    () => processPendingCompanionEvents({ repository: f.repository, agentId: AGENT_ID, identity: IDENTITY,
      usageLedgerPath: path.join(os.tmpdir(), 'abort-receipt-unused.jsonl'), generator: async () => {
        const receipt = { model: 'fixture', requestId: `physical-${++calls}`, usage: { prompt_tokens: 7 } };
        if (stage === 'repair' && calls === 1) return { ...receipt,
          output: extractionModelFixture({ memories: [generatedEventCandidate({ sourceRefs: ['M0001'], confidence: -1 })] }) };
        controller.abort();
        return { ...receipt, output: stage === 'initial' ? { memories: [] }
          : { results: [{ candidateIndex: 0, status: 'pending', reason: 'Late response.' }] } };
      } }), { signal: controller.signal })), { name: 'AbortError' });
  assert.equal(calls, stage === 'initial' ? 1 : 2);
  assert.deepEqual(charges.map(charge => charge.requestId), Array.from({ length: calls }, (_, i) => `physical-${i + 1}`));
  assert.equal(charges.reduce((sum, charge) => sum + charge.usage.prompt_tokens, 0), calls * 7);
  assert.equal(f.repository.listMemories(AGENT_ID).total, 0);
});

test('the ingestion billing boundary preserves generator capabilities and call arguments', async () => {
  const receiver = { owner: 'provider' };
  const request = { input: 'Complete model material.' };
  const budgetError = Object.assign(new Error('Provider budget rejects the complete request.'), { code: 'FIXTURE_BUDGET' });
  const generator = async function (received, extra) {
    assert.equal(this, receiver);
    assert.equal(received, request);
    assert.equal(extra, 'same extra argument');
    return { output: {}, usage: {} };
  };
  const capability = Symbol('provider-capability');
  Object.defineProperty(generator, 'assertRequestBudget', { value: () => { throw budgetError; } });
  generator[capability] = { complete: true };
  const wrapped = processingStages.recordingCompanionEventGenerator({ generator, warnings: [] });
  assert.equal(wrapped.assertRequestBudget, generator.assertRequestBudget);
  assert.equal(wrapped[capability], generator[capability]);
  assert.throws(() => wrapped.assertRequestBudget(request), error => error === budgetError);
  assert.deepEqual(await wrapped.call(receiver, request, 'same extra argument'), { output: {}, usage: {} });
});

test('ordinary extraction charges both responses once when archive storage fails before retry', async t => {
  const f = repositoryFixture();
  t.after(() => f.database.close());
  appendCompanionEvents({ repository: f.repository, agentId: AGENT_ID, identity: IDENTITY, events: event() });
  const complete = f.repository.completeInputBatch.bind(f.repository);
  let rejectArchive = true;
  f.repository.completeInputBatch = (agentId, batchId, options) => {
    if (options.success && rejectArchive) { rejectArchive = false; throw new Error('temporary archive failure'); }
    return complete(agentId, batchId, options);
  };
  const charges = [];
  let calls = 0;
  const run = () => withUsageRecorder(charge => charges.push(charge), () => processPendingCompanionEvents({
    repository: f.repository, agentId: AGENT_ID, identity: IDENTITY,
    usageLedgerPath: path.join(os.tmpdir(), 'ingestion-owner-unused.jsonl'), generator: async () => ({
      model: 'fixture', requestId: `ordinary-${++calls}`, usage: { prompt_tokens: 7 }, output: { memories: [] } }) }));
  await assert.rejects(run, /temporary archive failure/);
  assert.equal(charges.length, 1);
  assert.equal((await run()).status, 'processed');
  assert.deepEqual(charges.map(charge => charge.requestId), ['ordinary-1', 'ordinary-2']);
  assert.equal(charges.reduce((sum, charge) => sum + charge.usage.prompt_tokens, 0), 14);
});

test('memory overrides retain their event when only the date is invalid', async () => {
  const draft = generatedEventCandidate({ sourceRefs: ['M0001'], eventDate: '2026-02-30', eventStart: '',
    content: 'User finished the design.' });
  const { generation } = await generateCompanionEventBatch({
    identity: IDENTITY, events: [event()], memoriesOverride: extractionModelFixture([draft]),
  });
  assert.equal(generation.output.memories[0].content, draft.content);
  assert.equal(generation.output.memories[0].eventDate, '');
});

test("normalizes one primary user and one companion while allowing third-party event persons", () => {
  const normalized = normalizeCompanionEvent(event({
    participants: [{ role: "other", id: "museum-guide", name: "讲解员" }],
  }), IDENTITY);
  assert.equal(normalized.world.frame, "relational");
  assert.deepEqual(
    normalized.participants.map(({ role, id }) => ({ role, id })),
    [
      { role: "other", id: "museum-guide" },
      { role: "user", id: "user" },
      { role: "companion", id: AGENT_ID },
    ],
  );
  assert.throws(
    () => normalizeCompanionEvent(event({
      participants: [{ role: "user", id: "another-user", name: "其他用户" }],
    }), IDENTITY),
    /second primary user/u,
  );
  assert.throws(
    () => normalizeCompanionEvent(event({
      participants: [{ role: "companion", id: "another-companion", name: "其他陪伴者" }],
    }), IDENTITY),
    /second companion/u,
  );
});

test('omitted targets and empty optional time fields need no paid repair call', async () => {
  const output = extractionModelFixture({ memories: [
    generatedEventCandidate({ sourceRefs: ['M0001'], eventDate: '', eventStart: '' }),
    generatedEventCandidate({ kind: 'preference', title: '喜欢薰衣草香味', content: 'User 明确说喜欢薰衣草香味。',
      subjectRole: 'user', subjectName: 'User', canonicalKey: 'lavender', stateFamily: 'preference',
      stateLabel: '薰衣草香味', sourceRefs: ['M0001'], eventDate: '', eventStart: '' }),
  ] });
  output.memories[0].time = { date: null, start: null, end: null };
  output.memories[1].time = {};
  const original = structuredClone(output);
  let calls = 0;
  const generated = await generateCompanionEventBatch({ events: [event()], identity: IDENTITY,
    generator: async ({ schemaName }) => {
      calls++;
      assert.equal(schemaName, 'long-term-memory-extraction-v4');
      return { output, usage: {} };
    } });
  assert.equal(calls, 1);
  assert.deepEqual(generated.generation.output.memories.map(m => m.title), ['共同完成事件入口设计', '喜欢薰衣草香味']);
  for (const memory of generated.generation.output.memories) {
    assert.equal(Object.hasOwn(memory, 'stateTarget'), false);
    assert.equal(memory.eventDate, '');
    assert.equal(memory.eventStart, '');
    assert.equal(memory.eventEnd, '');
  }
  assert.deepEqual(output, original);
});

test("repairs a decoded candidate without host context or a continuity summary", async () => {
  const { database, repository } = repositoryFixture();
  const content = 'User 和 Companion 昨天确定了长期记忆事件入口的边界。';
  const [draft] = extractionModelFixture([generatedEventCandidate({ content, sourceRefs: ['M0001'] })]);
  draft.time = { ref: 'M0001', offset: '-1day' };
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event({ content: { text: content } }) });
  const pending = repository.listInputEvents(AGENT_ID, { statuses: ["pending"] }).items;
  const schemas = [];
  const generator = async ({ input, schemaName, decodeOutput }) => {
    schemas.push(schemaName);
    if (schemaName === "long-term-memory-extraction-v4") {
      return {
        output: decodeOutput({ memories: [{ ...draft, confidence: -1 }] }),
        usage: { prompt_tokens: 10, completion_tokens: 5 },
        durationMs: 10,
        requestId: "initial-request",
        metadata: { schemaName },
      };
    }
    assert.match(input, /confidence.*0 到 1/u);
    return {
      output: decodeOutput({ results: [{ candidateIndex: 0, status: "repaired", memories: [draft] }] }),
      usage: { prompt_tokens: 4, completion_tokens: 2 },
      durationMs: 5,
      requestId: "repair-request",
      metadata: { schemaName },
    };
  };
  const generated = await generateCompanionEventBatch({
    events: pending,
    identity: IDENTITY,
    generator,
  });
  assert.deepEqual(schemas, [
    "long-term-memory-extraction-v4",
    "long-term-memory-extraction-repair-v5",
  ]);
  assert.equal(generated.messages.length, 1);
  assert.equal(generated.generation.output.memories.length, 1);
  assert.equal(Object.hasOwn(generated.generation.output, "summary"), false);
  assert.equal(generated.generation.output.memories[0].eventDate, "2026-08-03");
  assert.equal(generated.generation.output.memories[0].eventTimeSourceRef, 'M0001');
  assert.deepEqual(generated.generation.usage, { prompt_tokens: 14, completion_tokens: 7 });
  assert.equal(generated.generation.durationMs, 15);
  assert.equal(generated.generation.metadata.repaired, true);
  assert.equal(generated.generation.metadata.initialRequestId, "initial-request");
  database.close();
});

test("retains individually valid candidates when one repair cannot satisfy domain rules", async () => {
  const invalid = generatedEventCandidate({ confidence: -1, sourceRefs: ['M0001'] });
  const valid = generatedEventCandidate({ title: "有效候选", sourceRefs: ["M0001"] });
  let calls = 0;
  const generator = async () => {
    calls += 1;
    return {
      output: extractionModelFixture(calls === 1 ? { memories: [valid, invalid] } : { results: [{ candidateIndex: 1, status: "repaired", memories: [invalid] }] }),
      usage: { prompt_tokens: 3, completion_tokens: 2 },
      durationMs: 4,
      requestId: `request-${calls}`,
      metadata: { schemaName: calls === 1 ? "initial" : "repair" },
    };
  };
  const generated = await generateCompanionEventBatch({
    events: [event()],
    identity: IDENTITY,
    generator,
  });
  assert.equal(calls, 3);
  assert.equal(generated.generation.output.memories.length, 1);
  assert.equal(generated.generation.output.memories[0].title, "有效候选");
  assert.deepEqual(generated.generation.usage, { prompt_tokens: 9, completion_tokens: 6 });
  assert.equal(generated.generation.metadata.repaired, false);
  assert.equal(generated.generation.metadata.salvaged, true);
  assert.equal(generated.generation.metadata.salvageSource, "initial");
  assert.equal(generated.generation.metadata.rejectedCandidates.length, 4);
  assert.deepEqual(
    generated.generation.metadata.rejectedCandidates.map((item) => item.stage),
    ["initial", "repair", "repair", "repair"],
  );
  assert.match(generated.generation.metadata.rejectedCandidates.at(-1).reason, /same draft and reason/u);
  assert.match(generated.generation.metadata.repairValidationError, /confidence/u);
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 1);
  assert.equal(generated.generation.metadata.candidateValidationIncomplete, true);
});

test("never lets a repair response delete candidates that were already valid", async () => {
  const invalid = generatedEventCandidate({ confidence: -1 });
  const valid = generatedEventCandidate({ title: "必须保留的有效候选", sourceRefs: ["M0001"] });
  let calls = 0;
  const generated = await generateCompanionEventBatch({
    events: [event()],
    identity: IDENTITY,
    generator: async () => {
      calls += 1;
      return {
        output: extractionModelFixture(calls === 1 ? { memories: [valid, invalid] } : { results: [] }),
        usage: {},
      };
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(
    generated.generation.output.memories.map((candidate) => candidate.title),
    ["必须保留的有效候选"],
  );
  assert.equal(generated.generation.metadata.repaired, false);
  assert.equal(generated.generation.metadata.initialValidCandidateCount, 1);
  assert.equal(generated.generation.metadata.initialInvalidCandidateCount, 1);
  assert.equal(generated.generation.metadata.finalCandidateCount, 1);
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 1);
  assert.equal(generated.generation.metadata.candidateValidationIncomplete, true);
});

for (const language of ['zh', 'en']) test('retries only omitted candidate indices: ' + language, async t => {
  const valid = generatedEventCandidate({ title: 'Already valid', content: 'User watched a parade.', sourceRefs: ['M0001'] });
  const first = generatedEventCandidate({ title: 'First', content: 'User signed up to help the organizers.', sourceRefs: ['M0001'] });
  const second = generatedEventCandidate({ title: 'Second', content: 'User and the organizers agreed on a shift.', sourceRefs: ['M0001'] });
  const invalid = ({ importance: _importance, ...memory }) => memory;
  const requests = [];
  const generated = await generateCompanionEventBatch({ events: [event({ content: {
    text: language === 'en' ? 'I watched a parade, signed up to help the organizers and agreed on a shift.'
      : '我去看了游行，报名帮助组织者，还跟他们定好了值班时间。',
  } })], identity: IDENTITY, generator: async request => {
    requests.push(request);
    if (requests.length === 1) return { output: extractionModelFixture({ memories: [valid, invalid(first), invalid(second)] }), usage: { prompt_tokens: 3 } };
    const input = JSON.parse(request.input);
    assert.equal(input.sourceMessages.length, 1);
    assert.equal(input.outputLanguage, language === 'en' ? 'English' : '中文');
    if (language === 'en') {
      const instructions = request.systemPrompt + JSON.stringify(request.modelSchema);
      assert.doesNotMatch(instructions, /\p{Script=Han}/u);
      assert.match(instructions, /0day/u);
    }
    if (requests.length === 2) {
      assert.deepEqual(input.candidates.map(item => item.candidateIndex), [1, 2]);
      return { output: extractionModelFixture({ results: [{ candidateIndex: 2, status: 'repaired', memories: [second] }] }), usage: { prompt_tokens: 2 } };
    }
    assert.deepEqual(input.candidates.map(item => item.candidateIndex), [1]);
    return { output: extractionModelFixture({ results: [{ candidateIndex: 1, status: 'repaired', memories: [first] }] }), usage: { prompt_tokens: 1 } };
  } });
  assert.equal(requests.length, 3);
  assert.deepEqual(generated.generation.output.memories.map(item => item.title), ['Already valid', 'Second', 'First']);
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 0);
  assert.equal(generated.generation.metadata.repairValidCandidateCount, 2);
  assert.equal(generated.generation.usage.prompt_tokens, 6);
  const f = repositoryFixture();
  t.after(() => f.database.close());
  const archived = archiveLongTermEvidence({ repository: f.repository, agentId: AGENT_ID, identity: IDENTITY,
    messages: generated.messages, generatedMemories: generated.generation.output.memories,
    batchId: 'out-of-order-repair', recordedAt: '2026-08-04T03:00:00.000Z' });
  assert.deepEqual(archived.candidateResults.map(item => item.candidateIndex), [0, 1, 2]);
  assert.deepEqual(archived.candidateResults.map(item => item.candidate.title), ['Already valid', 'Second', 'First']);
});

for (const language of ['zh', 'en']) test('continues a partially repaired split into independent event and preference memories: ' + language, async t => {
  const visit = generatedEventCandidate({ title: 'Museum visit', sourceRefs: ['M0001'],
    subjectRole: 'user', subjectName: 'User',
    actorRoles: [{ role: 'experiencer', actorRole: 'user', actorName: 'User', confidence: 1 }],
    content: language === 'en' ? 'User visited the museum.' : 'User 参观了博物馆。' });
  const preference = { ...visit, kind: 'preference', title: 'Reading preference', stateFamily: 'preference',
    stateLabel: 'Reading', canonicalKey: 'reading', temporalState: 'current',
    content: language === 'en' ? 'User likes reading.' : 'User 喜欢阅读。' };
  let calls = 0;
  const generated = await generateCompanionEventBatch({ identity: IDENTITY, events: [event({ content: {
    text: language === 'en' ? 'I visited the museum. I also like reading.' : '我参观了博物馆。我也喜欢阅读。',
  } })], generator: async request => {
    if (++calls === 1) return { output: extractionModelFixture({ memories: [{ ...visit, kind: 'invalid-kind' }] }) };
    const input = JSON.parse(request.input);
    assert.deepEqual(input.candidates.map(item => item.candidateIndex), [0]);
    if (calls === 3) {
      const draft = input.candidates[0].draft.memories;
      assert.deepEqual(draft.map(memory => memory.title), [preference.title]);
      assert.equal(draft[0].unexpectedRepairField, true);
      assert.match(input.candidates[0].validationError, /unexpectedRepairField/);
    }
    const output = extractionModelFixture({ results: [{ candidateIndex: 0, status: 'repaired',
      memories: calls === 2 ? [visit, preference] : [preference] }] });
    if (calls === 2) output.results[0].memories[1].unexpectedRepairField = true;
    return { output };
  } });
  assert.equal(calls, 3);
  assert.deepEqual(generated.generation.output.memories.map(({ kind, content, sourceRefs }) => ({ kind, content, sourceRefs })), [visit, preference].map(({ kind, content, sourceRefs }) => ({ kind, content, sourceRefs })));
  assert.equal(generated.generation.metadata.repairValidCandidateCount, 1);
  assert.equal(generated.generation.metadata.finalCandidateCount, 2);
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 0);
  const f = repositoryFixture();
  t.after(() => f.database.close());
  const archived = archiveLongTermEvidence({ repository: f.repository, agentId: AGENT_ID, identity: IDENTITY,
    messages: generated.messages, generatedMemories: generated.generation.output.memories,
    batchId: 'split-repair', recordedAt: '2026-08-04T03:00:00.000Z' });
  assert.deepEqual(archived.candidateResults.map(item => item.status), ['created', 'analysis_pending']);
  assert.equal(new Set(archived.candidateResults.map(item => item.ingestionDecisionId)).size, 2);
});

test('duplicate or unrequested indices cannot change pending candidates or their entity declarations', async () => {
  const entities = [{ ref: 'E1', kind: 'place', name: 'Paris', aliases: [] }];
  const memory = { ...extractionModelFixture({ memories: [generatedEventCandidate({ sourceRefs: ['M0001'], content: 'User visited Paris.' })] }).memories[0], entityRefs: ['E1'] };
  const other = { ...memory, content: 'User attended a reading in Paris.' };
  let calls = 0;
  const laterInputs = [];
  const generated = await generateCompanionEventBatch({ events: [event({ content: { text: `${memory.content} ${other.content}` } })], identity: IDENTITY,
    generator: async request => {
      if (++calls === 1) return { output: { entities, memories: [memory, other].map(item => ({ ...item, confidence: -1 })) } };
      const result = index => ({ candidateIndex: index, status: 'repaired', memories: [index === 1 ? other : memory] });
      if (calls === 2) return { output: { entities: [{ ref: 'E1', kind: 'person', name: 'Mallory', aliases: [] }], results: [result(0), result(0), result(99)] } };
      const input = JSON.parse(request.input);
      laterInputs.push(input);
      if (calls === 3) return { output: { entities, results: [result(0), { candidateIndex: 1, status: 'pending', reason: 'Still unresolved.' }] } };
      return { output: { entities, results: [result(1)] } };
    } });
  assert.equal(calls, 4);
  assert.deepEqual(laterInputs.map(input => input.candidates.map(item => item.candidateIndex)), [[0, 1], [1]]);
  assert.ok(laterInputs[0].candidates.every(item => item.draft.entities[0].name === 'Paris'));
  assert.deepEqual(laterInputs[1].entities, entities);
  assert.equal(laterInputs[0].candidates[0].draft.memories[0].confidence, -1,
    'An ambiguous duplicate response must not replace the last owned draft.');
  assert.equal(generated.generation.metadata.repairValidCandidateCount, 2);
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 0);
});

test('explicit rejections are recorded and do not require another repair attempt', async () => {
  let calls = 0;
  const generated = await generateCompanionEventBatch({ events: [event()], identity: IDENTITY,
    generator: async () => ++calls === 1
      ? { output: extractionModelFixture({ memories: [generatedEventCandidate({ confidence: -1 })] }) }
      : { output: extractionModelFixture({ results: [{ candidateIndex: 0, status: 'rejected', reason: 'The source does not support this experience.' }] }) } });
  assert.equal(calls, 2);
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 0);
  assert.deepEqual(generated.generation.metadata.repairRejectedCandidates,
    [{ index: 0, reason: 'The source does not support this experience.' }]);
});

test('repair transport failure preserves valid candidates without retrying the exhausted provider', async () => {
  const valid = generatedEventCandidate({ title: 'Keep this event', sourceRefs: ['M0001'] });
  let calls = 0;
  const generated = await generateCompanionEventBatch({ events: [event()], identity: IDENTITY,
    generator: async () => {
      if (++calls === 1) return { output: extractionModelFixture({ memories: [valid, { ...valid, confidence: -1 }] }), usage: { prompt_tokens: 5 } };
      throw Object.assign(new Error('Provider transport exhausted.'), { code: 'MEMORY_PROVIDER_TRANSPORT_EXHAUSTED', usage: { prompt_tokens: 2 } });
    } });
  assert.equal(calls, 2);
  assert.deepEqual(generated.generation.output.memories.map(({ kind, content, sourceRefs }) => ({ kind, content, sourceRefs })), [valid].map(({ kind, content, sourceRefs }) => ({ kind, content, sourceRefs })));
  assert.deepEqual(generated.generation.metadata.extractionRepair.candidates.map(item => item.index), [1]);
  assert.equal(generated.generation.usage.prompt_tokens, 7);
});

test('repairs missing source references using the supplied batch sources', async () => {
  const corrected = generatedEventCandidate({ sourceRefs: ['M0001'] });
  let calls = 0;
  const generated = await generateCompanionEventBatch({ events: [event()], identity: IDENTITY,
    generator: async request => {
      if (++calls === 1) return { output: extractionModelFixture({ memories: [{ ...corrected, sourceRefs: [] }] }) };
      assert.equal(JSON.parse(request.input).sourceMessages[0].ref, 'M0001');
      return { output: extractionModelFixture({ results: [{ candidateIndex: 0, status: 'repaired', memories: [corrected] }] }) };
    } });
  assert.equal(calls, 2);
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 0);
});

for (const language of ['zh', 'en', 'mixed']) test('repairs incorrect citations from the supplied source messages: ' + language, async () => {
  const corrected = generatedEventCandidate({ sourceRefs: ['M0002'], subjectRole: 'user', subjectName: 'User',
    actorRoles: [{ role: 'experiencer', actorRole: 'user', actorName: 'User', confidence: 1 }],
    content: language === 'zh' ? 'User 参观了博物馆。' : 'User visited the museum.' });
  let calls = 0;
  const generated = await generateCompanionEventBatch({ identity: IDENTITY, events: [
    event({ eventId: 'citation-context', content: { text: language === 'en' ? 'Good morning.' : '早上好。' } }),
    event({ eventId: 'citation-evidence', content: { text: language === 'zh' ? '我参观了博物馆。' : 'I visited the museum.' } }),
  ], generator: async request => {
    if (++calls === 1) return { output: extractionModelFixture({ memories: [{ ...corrected, sourceRefs: ['M0999'] }] }) };
    const input = JSON.parse(request.input);
    assert.deepEqual(input.sourceMessages.map(message => message.ref), ['M0001', 'M0002']);
    assert.match(input.candidates[0].validationError, /M0999/u);
    assert.equal(input.candidates[0].repairField, 'sourceRefs');
    assert.equal(Object.hasOwn(input.candidates[0].draft.memories[0], 'confidence'), false);
    assert.ok(request.modelSchema.properties.results.items.anyOf.every(branch => !Object.hasOwn(branch.properties, 'memories')));
    if (language === 'mixed') {
      assert.equal(input.outputLanguage, '沿用直接证据的语言');
    } else {
      assert.equal(input.outputLanguage, language === 'en' ? 'English' : '中文');
    }
    assert.equal(Object.hasOwn(input, 'sourceLanguages'), false);
    assert.doesNotMatch(request.systemPrompt, /classification\.label 用|原话的语言标记/u);
    return { output: { results: [{ candidateIndex: 0, status: 'repaired', sourceRefs: corrected.sourceRefs }] } };
  } });
  assert.equal(calls, 2);
  assert.deepEqual(generated.generation.output.memories.map(({ kind, content, sourceRefs }) => ({ kind, content, sourceRefs })), [corrected].map(({ kind, content, sourceRefs }) => ({ kind, content, sourceRefs })));
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 0);
});

test('corrects a citation to supplied evidence while rejecting an unseen source', async () => {
  const first = generatedEventCandidate({ title: 'Museum visit', content: 'We visited the museum.', sourceRefs: ['M0002'] });
  const second = generatedEventCandidate({ title: 'Concert visit', content: 'We attended a concert.', sourceRefs: ['M0002'] });
  let calls = 0;
  const generated = await generateCompanionEventBatch({ identity: IDENTITY, events: [
    event({ eventId: 'unrelated-citation', content: { text: 'Good morning.' } }),
    event({ eventId: 'supplied-citation', content: { text: 'We visited the museum and attended a concert.' } }),
  ], generator: async request => {
    if (++calls === 1) return { output: extractionModelFixture({ memories: [
      { ...first, sourceRefs: ['M0001'], kind: 'invalid-kind' }, { ...second, kind: 'invalid-kind' },
    ] }) };
    const input = JSON.parse(request.input);
    if (calls === 2) {
      assert.deepEqual(input.sourceMessages.map(message => message.ref), ['M0001', 'M0002']);
      return { output: extractionModelFixture({ results: [
        { candidateIndex: 0, status: 'repaired', memories: [first] },
        { candidateIndex: 1, status: 'repaired', memories: [{ ...second, sourceRefs: ['M0003'] }] },
      ] }) };
    }
    assert.deepEqual(input.candidates.map(item => item.candidateIndex), [1]);
    assert.deepEqual(input.sourceMessages.map(message => message.ref), ['M0001', 'M0002']);
    return { output: extractionModelFixture({ results: [{ candidateIndex: 1, status: 'repaired', memories: [second] }] }) };
  } });
  assert.equal(calls, 3);
  assert.deepEqual(generated.generation.output.memories.map(({ kind, content, sourceRefs }) => ({ kind, content, sourceRefs })), [first, second].map(({ kind, content, sourceRefs }) => ({ kind, content, sourceRefs })));
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 0);
});

test('recovers malformed provider output in extraction and repair and bills each physical receipt once', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event() });
  const initialReply = ' {"memories":[ ';
  const corrected = generatedEventCandidate({ sourceRefs: ['M0001'] });
  const [memory] = extractionModelFixture([corrected]);
  const repairResult = { results: [{ candidateIndex: 0, status: 'repaired', memories: [memory] }] };
  const requests = [], modelSchemas = [];
  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://example.test', model: 'fixture', apiKey: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const request = JSON.parse(body);
      requests.push(request);
      const attempt = requests.length;
      const replyContent = [initialReply, '{"results":[', JSON.stringify(repairResult)][attempt - 1];
      return Response.json({ id: `malformed-${attempt}`, usage: { prompt_tokens: 10 * attempt, completion_tokens: 2 },
        choices: [{ finish_reason: 'stop', message: { content: replyContent } }],
      });
    },
  });
  const generator = Object.assign(request => {
    modelSchemas.push(request.modelSchema);
    return native(request);
  }, native);
  const charges = [];
  const result = await withUsageRecorder(charge => charges.push(charge), () => processPendingCompanionEvents({
    repository, agentId: AGENT_ID, identity: IDENTITY, generator, now: new Date('2026-08-04T02:05:00.000Z'),
    usageLedgerPath: path.join(os.tmpdir(), 'malformed-extraction-receipts-unused.jsonl'),
  }));
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.map(request => request.max_tokens), [32_768, 32_768, 32_768]);
  const initialSchema = modelSchemas[0].properties.memories.items;
  const repairSchema = modelSchemas[1].properties.results.items.anyOf
    .find(branch => branch.properties.memories).properties.memories.items;
  const { sourceRefs, ...repairFields } = repairSchema.properties;
  const { evidence, ...initialFields } = initialSchema.properties;
  assert.deepEqual(new Set(Object.keys(repairFields)), new Set(Object.keys(initialFields)));
  assert.equal(Object.hasOwn(initialSchema.properties, 'classification'), false);
  assert.equal(Object.hasOwn(repairSchema.properties, 'classification'), false);
  assert.ok(initialSchema.properties.revisionAction.enum.includes(null));
  assert.equal(initialSchema.required.includes('revisionAction'), false);
  assert.equal(initialSchema.required.includes('target'), false);
  assert.equal(initialSchema.required.includes('key'), false);
  assert.equal(evidence.type, 'array');
  assert.equal(evidence.minItems, 1);
  assert.equal(initialSchema.properties.time.anyOf.find(branch => branch.type === 'string').pattern, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
  assert.equal(sourceRefs.type, 'array');
  assert.ok(!Object.hasOwn(repairSchema.properties, 'timeEvidence'));
  assert.deepEqual(repairSchema.properties.category.enum, initialSchema.properties.category.enum);
  const [repair, retried] = requests.slice(1).map(request => JSON.parse(request.messages[1].content).candidates[0]);
  assert.deepEqual(repair.draft, { rebuildFromEvidence: true });
  assert.match(repair.validationError, /不是有效 JSON/u);
  assert.deepEqual(retried, { ...repair, responseFeedback: retried.responseFeedback });
  assert.match(retried.responseFeedback, /不是有效 JSON/u);
  assert.equal(result.status, 'processed');
  assert.equal(result.generationDiagnostics.unresolvedCandidateCount, 0);
  assert.equal(repository.getMemory(result.candidateResults[0].memoryId).content, corrected.content);
  assert.deepEqual(charges.map(charge => [charge.requestId, charge.usage.prompt_tokens, Boolean(charge.metadata.failed)]),
    [['malformed-1', 10, true], ['malformed-2', 20, true], ['malformed-3', 30, false]]);
});

test('stores all drafts when one unclosed classification moved record fields into it', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const contents = ['User visited the museum.', 'User said "}] belongs to the title" about the photograph.'];
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    events: event({ content: { text: contents.join(' ') } }) });
  const [first, second] = extractionModelFixture(contents.map(content => generatedEventCandidate({ content, title: content, sourceRefs: ['M0001'] })));
  const { category, sourceRefs, ...fields } = second;
  const last = '{"classification":' + JSON.stringify({ category }).slice(0, -1)
    + ',' + JSON.stringify({ ...fields, evidence: sourceRefs }).slice(1);
  const replyContent = '{"memories":[' + JSON.stringify(first) + ',' + last + ']}';
  assert.throws(() => JSON.parse(replyContent), SyntaxError);
  let requests = 0;
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://example.test', model: 'fixture', apiKey: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      requests++;
      return Response.json({ choices: [{ finish_reason: 'stop',
        message: { content: replyContent } }] });
    },
  });
  const result = await processPendingCompanionEvents({
    repository, agentId: AGENT_ID, identity: IDENTITY, generator, now: new Date('2026-08-04T02:05:00Z'),
  });
  assert.equal(requests, 1);
  assert.equal(result.generationDiagnostics.repairAttempts, 0);
  assert.deepEqual(result.candidateResults.map(item => repository.getMemory(item.memoryId).content), contents);
});

test('a broken extraction or repair tail keeps complete drafts and only requests the unresolved part', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const contents = ['User visited the museum.', 'User attended the concert.'];
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    events: event({ content: { text: contents.join(' ') } }) });
  const [first, second] = extractionModelFixture(contents.map(content => generatedEventCandidate({ content, title: content, sourceRefs: ['M0001'] })));
  const tail = '{"content":"User attended';
  let requests = 0;
  const result = await processPendingCompanionEvents({
    repository, agentId: AGENT_ID, identity: IDENTITY, now: new Date('2026-08-04T02:05:00Z'),
    generator: async request => {
      if (++requests === 1) return { output: '{"memories":[' + JSON.stringify(first) + ',' + tail };
      assert.equal(requests, 2);
      const { candidates } = JSON.parse(request.input);
      assert.deepEqual(candidates.map(item => [item.candidateIndex, item.draft]), [[1, { rebuildFromEvidence: true }]]);
      assert.deepEqual(candidates[0].acceptedMemories, [{ content: first.content, sourceRefs: ['M0001'] }]);
      const reply = { candidateIndex: 1, status: 'repaired', memories: [first, second] };
      return { output: '{"results":[' + JSON.stringify(reply) + ',{"candidateIndex":' };
    },
  });
  assert.equal(requests, 2);
  assert.equal(result.generationDiagnostics.unresolvedCandidateCount, 0);
  assert.deepEqual(result.candidateResults.map(item => repository.getMemory(item.memoryId).content), contents);
});

test('repair input only shares retained claims whose sources are all visible in that window', async () => {
  const messages = ['Withdrawn source message', 'Visible source message', 'Unselected source message', 'Another archive window']
    .map((text, index) => ({ text, memoryRef: 'M000'+(index+1), archiveWindowId: index === 3 ? 'other' : 'current',
      speaker: 'User', timestamp: '2026-08-04T02:00:00Z' }));
  const draft = extractionModelFixture([generatedEventCandidate({
    title: 'Recorded the maintenance visit', content: 'User confirmed the maintenance visit.', sourceRefs: ['M0002'],
  })]);
  const accepted = (fingerprint, content, sourceRefs) => ({ fingerprint, content, sourceRefs });
  const state = { messages, participants: [{ ref: 'P1', actorRole: 'user', actorKey: 'user', name: 'User', aliases: [] }],
    candidates: [{ index: 0, evidenceSourceRefs: ['M0002'], draft: { memories: draft }, reason: 'Original validation error.',
      acceptedMemories: [
        accepted('withdrawn', 'Previously retained but withdrawn', ['M0001']),
        accepted('visible', 'Retained and still visible', ['M0002']),
        accepted('unselected', 'Retained from another source scope', ['M0002', 'M0003']),
        accepted('different-window', 'Retained from another archive window', ['M0004']),
        accepted('no-evidence', 'Retained without a verifiable source', []),
      ] }] };
  const visible = new Set(['M0002', 'M0004']);
  const selected = selectCurrentRepairCandidates(state, { evidence: new Set(['M0002', 'M0003', 'M0004']), scoped: visible });
  assert.deepEqual(selected.available[0].acceptedMemories, [
    state.candidates[0].acceptedMemories[1],
    { fingerprint: 'unselected', sourceRefs: ['M0002', 'M0003'] },
    state.candidates[0].acceptedMemories[3],
  ]);
  let calls = 0;
  await repairExtractionCandidates({ state: { ...state, candidates: selected.available,
    messages: messages.filter(message => visible.has(message.memoryRef)) },
  generator: async request => {
    calls++;
    const input = JSON.parse(request.input);
    assert.deepEqual(input.sourceMessages.map(message => message.ref), ['M0002']);
    assert.deepEqual(input.candidates[0].acceptedMemories, [{ content: 'Retained and still visible', sourceRefs: ['M0002'] }]);
    assert.doesNotMatch(request.input, /withdrawn|another source scope|another archive window|verifiable source/iu);
    return { output: { results: [{ candidateIndex: 0, status: 'rejected', reason: 'Reviewed.' }] } };
  } });
  assert.equal(calls, 1);
});

test('repairs of sibling candidates share the set of memories already recovered for the batch', async () => {
  const candidate = (title, content) => generatedEventCandidate({ title, content, sourceRefs: ['M0001'] });
  const first = candidate('Trip', 'User arrived at the park.');
  const next = candidate('Ticket', 'User bought a garden ticket.');
  const insert = candidate('Guide', 'User arranged a garden tour.');
  const invalid = ({ confidence: _confidence, ...memory }) => memory;
  let calls = 0;
  const generated = await generateCompanionEventBatch({ events: [event({ content: {
    text: 'I arrived at the park, bought a garden ticket and arranged a tour.',
  } })], identity: IDENTITY, generator: async request => {
    if (++calls === 1) return { output: extractionModelFixture({ memories: [invalid(first), invalid(next)] }) };
    assert.equal(calls, 2);
    assert.deepEqual(JSON.parse(request.input).candidates.map(item => item.candidateIndex), [0, 1]);
    return { output: extractionModelFixture({ results: [
      { candidateIndex: 0, status: 'repaired', memories: [first, insert] },
      { candidateIndex: 1, status: 'repaired', memories: [insert, next] },
    ] }) };
  } });
  assert.equal(calls, 2);
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 0);
  assert.deepEqual(generated.generation.output.memories.map(memory => memory.content), [first.content, insert.content, next.content]);
});

test('malformed entity declarations and later invalid JSON only delay drafts that use those declarations', async () => {
  const rows = extractionModelFixture({ memories: [
    generatedEventCandidate({ subjectRole: 'user', subjectName: 'User', actorRoles: [], content: 'User visited Paris.', sourceRefs: ['M0001'] }),
    generatedEventCandidate({ subjectRole: 'user', subjectName: 'User', actorRoles: [], content: 'User returned home to London.', sourceRefs: ['M0001'] }),
    generatedEventCandidate({ subjectRole: 'user', subjectName: 'User', actorRoles: [], content: 'User renewed their passport.', sourceRefs: ['M0001'] }),
  ] }).memories;
  rows[0].entityRefs = ['E1'];
  rows[1].entityRefs = ['E2'];
  const entity = { ref: 'E1', kind: 'place', name: 'Paris', aliases: [] };
  const invalid = { ...entity, aliases: 'invalid-array' };
  const home = { ...entity, ref: 'E2', name: 'London' };
  let calls = 0, savedDraft;
  const generated = await generateCompanionEventBatch({ identity: IDENTITY,
    events: [event({ content: { text: 'I visited Paris and then returned home to London. I renewed my passport.' } })], generator: async request => {
      calls++;
      if (calls === 1) return { output: { entities: [invalid], memories: [rows[0], rows[2]] } };
      const pending = JSON.parse(request.input).candidates[0];
      if (calls === 2) {
        assert.equal(pending.candidateIndex, 0);
        assert.deepEqual(pending.draft, { memories: [rows[0]], entities: [invalid] });
        return { output: { entities: [invalid, home],
          results: [{ candidateIndex: 0, status: 'repaired', memories: rows.slice(0, 2) }] } };
      }
      assert.deepEqual(pending.draft, { memories: [rows[0]], entities: [invalid] });
      assert.match(pending.validationError, /entities\[0\]/);
      if (calls === 3) {
        savedDraft = pending.draft;
        return { output: '{"results":' };
      }
      assert.deepEqual(pending.draft, savedDraft);
      assert.match(pending.responseFeedback, /JSON/);
      return { output: { entities: [entity], results: [{ candidateIndex: 0, status: 'repaired', memories: [rows[0]] }] } };
    } });
  assert.equal(calls, 4);
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 0);
  assert.equal(generated.generation.metadata.initialValidCandidateCount, 1);
  const archived = generated.generation.output.memories;
  assert.deepEqual(archived.map(memory => memory.content), [rows[2].content, rows[1].content, rows[0].content]);
  assert.equal(archived[1].entityMentions[0].name, 'London');
  assert.equal(archived[2].entityMentions[0].name, 'Paris');
});

test('a repeated partial repair archives each accepted event once, even after resuming', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    events: [event({ content: { text: '我取消了「七盏路灯」的标题，改用「铜纽扣编号」，并把新方案写进了提纲。' } })] });
  const [replacement, outline, cancelled] = extractionModelFixture([
    generatedEventCandidate({ title: '确定新标题', content: 'User 改用「铜纽扣编号」。', subjectRole: 'user', subjectName: 'User', sourceRefs: ['M0001'] }),
    generatedEventCandidate({ title: '更新提纲', content: 'User 把新方案写进了提纲。', subjectRole: 'user', subjectName: 'User', sourceRefs: ['M0001'] }),
    generatedEventCandidate({ title: '取消旧标题', content: 'User 取消了「七盏路灯」的标题。', subjectRole: 'user', subjectName: 'User',
      temporalState: 'cancelled', revisionAction: 'cancel', sourceRefs: ['M0001'] }),
  ]);
  const invalid = { ...cancelled, revisionAction: '取消' };
  const reply = memories => ({ output: { results: [{ candidateIndex: 1, status: 'repaired', memories }] } });
  const received = [];
  const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-v4') return { output: { memories: [replacement, invalid] } };
      const { candidates: [item] } = JSON.parse(request.input);
      received.push(item);
      assert.match(item.validationError, /revisionAction.*"取消".*add, reinforce, update, correct, contradict, complete, cancel/u);
      return reply([replacement, { ...outline, title: `更新提纲 ${received.length}` }, invalid]);
    },
  });
  assert.equal(received.length, 2);
  const retained = [replacement, outline].map(memory => ({ content: memory.content, sourceRefs: ['M0001'] }));
  assert.deepEqual(received[0].acceptedMemories, retained.slice(0, 1));
  assert.deepEqual(received[1].acceptedMemories, retained);
  assert.equal(result.memoriesStored, 2);
  assert.equal(result.generationDiagnostics.unresolvedCandidateCount, 1);
  const batch = repository.getInputBatch(AGENT_ID, result.batchId);
  assert.deepEqual(batch.output.initialFailureReasons, result.generationDiagnostics.initialFailureReasons);
  const task = repository.getMaintenanceTask(AGENT_ID, result.generationDiagnostics.failureReviewTaskId);
  task.payload.extractionRepair.candidates[0].draft.memories[0].time = { ref: 'M0001', unit: 'day', offset: 0 };
  const resumed = [];
  const retried = await retryCompanionExtractionRepair({ repository, agentId: AGENT_ID, task, identity: IDENTITY,
    completedAt: new Date().toISOString(), generator: async request => {
      resumed.push(JSON.parse(request.input).candidates[0]);
      return reply(resumed.length === 1 ? [outline] : [outline, { ...cancelled, time: resumed.at(-1).draft.memories[0].time }]);
    } });
  assert.equal(retried.failureReviewTask, null);
  assert.equal(resumed.length, 2);
  assert.deepEqual(resumed[0].draft.memories[0].time, { ref: 'M0001', offset: '0day' });
  assert.match(resumed[1].responseFeedback, /only memories already retained/u);
  assert.equal(resumed[1].draft.memories[0].revisionAction, '取消');
  const archived = repository.listMemories(AGENT_ID, { kinds: ['event'], statuses: ['active', 'superseded'] }).items;
  assert.deepEqual(archived.map(memory => memory.content).sort(), [replacement.content, outline.content, cancelled.content].sort());
  assert.equal(archived.find(memory => memory.content === cancelled.content).event_date, '2026-08-04');
});

test('an incomplete repair response cannot replace the latest split draft or its validation error', async () => {
  const memories = extractionModelFixture({ memories: [
    generatedEventCandidate({ title: 'Design completed', content: 'User and Companion completed the design.', sourceRefs: ['M0001'] }),
    generatedEventCandidate({ title: 'Scope confirmed', content: 'User and Companion confirmed the scope.', sourceRefs: ['M0001'] }),
  ] }).memories;
  let calls = 0;
  const generated = await generateCompanionEventBatch({ identity: IDENTITY,
    events: [event({ content: { text: 'We completed the design and confirmed the scope.' } })], generator: async request => {
      if (++calls === 1) return { output: { memories: [{ ...memories[0], category: 'invalid' }] } };
      if (calls === 2) return { output: { results: [{ candidateIndex: 0, status: 'repaired',
        memories: [memories[0], { ...memories[1], unexpectedRepairField: true }] }] } };
      if (calls === 3) return { output: { results: [{ candidateIndex: 0, status: 'repaired' }] } };
      const item = JSON.parse(request.input).candidates[0];
      assert.deepEqual(item.draft.memories.map(memory => memory.title), [memories[1].title]);
      assert.equal(item.draft.memories[0].unexpectedRepairField, true);
      assert.match(item.validationError, /unexpectedRepairField/);
      assert.match(item.responseFeedback, /fields do not match/);
      return { output: { results: [{ candidateIndex: 0, status: 'repaired', memories: [memories[1]] }] } };
    } });
  assert.equal(calls, 4);
  assert.deepEqual(generated.generation.output.memories.map(memory => memory.title), memories.map(memory => memory.title));
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 0);
});

test('repairs each invalid candidate against its own family contract and reports complete recovery', async () => {
  const valid = generatedEventCandidate({ sourceRefs: ['M0001'] });
  const affective = generatedEventCandidate({ kind: 'belief_state', stateFamily: 'affective_association', stateLabel: '阅读让人放松',
    subjectRole: 'user', subjectName: 'User', canonicalKey: 'reading', stateTarget: { triggerRole: 'world', triggerName: '阅读' }, sourceRefs: ['M0001'] });
  const goal = generatedEventCandidate({ kind: 'plan', stateFamily: 'goal', stateLabel: '阅读计划',
    subjectRole: 'user', subjectName: 'User', canonicalKey: 'reading-plan', sourceRefs: ['M0001'] });
  let calls = 0;
  const generated = await generateCompanionEventBatch({ events: [event()], identity: IDENTITY,
    generator: async request => {
      if (++calls === 1) return { output: extractionModelFixture({ memories: [valid,
        { ...affective, stateTarget: undefined }, { ...goal, kind: 'belief_state' }] }), usage: {} };
      const input = JSON.parse(request.input);
      assert.equal(input.candidates.length, 2);
      assert.deepEqual(input.candidates.map(item => item.candidateIndex), [1, 2]);
      assert.match(input.candidates[0].validationError, /target/u);
      assert.match(input.candidates[1].validationError, /\.category 无效/u);
      return { output: extractionModelFixture({ results: [affective, goal].map((memory, index) => ({ candidateIndex: index + 1, status: "repaired", memories: [memory] })) }), usage: {} };
    } });
  assert.equal(calls, 2);
  assert.equal(generated.generation.output.memories.length, 3);
  assert.equal(generated.generation.metadata.initialFailureReasons.reduce((sum, item) => sum + item.count, 0), 2);
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 0);
  assert.equal(generated.generation.metadata.candidateValidationIncomplete, false);
});

for (const language of ['en', 'zh']) for (const role of ['user', 'companion']) {
  test('stores a source-supported joint event with one speaker: ' + language + '/' + role, async t => {
    const f = repositoryFixture();
    t.after(() => f.database.close());
    const ownName = role === 'user' ? 'User' : 'Companion';
    const subjectRole = role === 'user' ? 'user' : 'agent';
    const otherName = role === 'user' ? 'Companion' : 'User';
    const otherRole = role === 'user' ? 'agent' : 'user';
    const text = language === 'en' ? 'I went to the museum with you yesterday.' : '我昨天和你一起去了博物馆。';
    const appended = appendCompanionEvents({ ...f, agentId: AGENT_ID, identity: IDENTITY,
      events: event({ actor: { role, id: role === 'user' ? 'user' : AGENT_ID, name: ownName }, content: { text } }) });
    const candidate = generatedEventCandidate({ subjectRole, subjectName: ownName,
      content: ownName + ' and ' + otherName + ' went to the museum together.',
      eventDate: '2026-08-03', eventStart: '',
      actorRoles: [{ role: 'experiencer', actorRole: subjectRole, actorName: ownName, confidence: 1 },
        { role: 'participant', actorRole: otherRole, actorName: otherName, confidence: 1 }], sourceRefs: ['M0001'] });
    let calls = 0;
    const generated = await generateCompanionEventBatch({ events: appended.events, identity: IDENTITY,
      generator: async () => { calls++; return { output: extractionModelFixture({ memories: [candidate] }) }; } });
    assert.equal(calls, 1);
    const archived = archiveLongTermEvidence({ repository: f.repository, agentId: AGENT_ID, identity: IDENTITY,
      messages: generated.messages, generatedMemories: generated.generation.output.memories,
      batchId: 'joint-event', recordedAt: '2026-08-04T03:00:00.000Z' });
    assert.equal(archived.candidateResults[0].status, 'created');
    const detail = f.repository.getMemoryDetail(AGENT_ID, archived.candidateResults[0].memoryId);
    assert.equal(detail.sources[0].authority, 'subject_firsthand');
    assert.ok(detail.roles.some(actor => actor.role === 'participant' && actor.actor_role === otherRole));
  });
}

test('a non-state fact classification error is repaired before asking for a state key', async () => {
  const corrected = generatedEventCandidate({ title: 'Friend adopted a child',
    content: 'User said a friend adopted a child last year.', subjectRole: 'user', subjectName: 'User',
    actorRoles: [{ role: 'experiencer', actorRole: 'user', actorName: 'User', confidence: 0.9 }],
    sourceRefs: ['M0001'], eventDate: '', eventStart: '' });
  const invalid = { ...corrected, kind: 'fact' };
  let calls = 0;
  const generated = await generateCompanionEventBatch({ events: [event({
    content: { text: 'A friend adopted a child last year.' },
  })], identity: IDENTITY, generator: async request => {
    if (++calls === 1) return { output: extractionModelFixture({ memories: [invalid] }) };
    const input = JSON.parse(request.input);
    assert.match(input.candidates[0].validationError, /\.category/u);
    assert.doesNotMatch(input.candidates[0].validationError, /canonicalKey/u);
    return { output: extractionModelFixture({ results: [{ candidateIndex: 0, status: "repaired", memories: [corrected] }] }) };
  } });
  assert.equal(calls, 2);
  assert.equal(generated.generation.output.memories[0].kind, 'event');
  assert.equal(generated.generation.metadata.unresolvedCandidateCount, 0);
});

test("corrects known participant roles from host identity before evidence gates", async () => {
  const generated = await generateCompanionEventBatch({
    events: [event({
      actor: { role: "companion", id: AGENT_ID, name: "Companion" },
      content: { text: "我刚才整理完了事件入口。" },
    })],
    identity: IDENTITY,
    generator: async () => ({
      output: extractionModelFixture({
        memories: [generatedEventCandidate({
          subjectRole: "user",
          subjectName: "Companion",
          actorRoles: [
            { role: "experiencer", actorRole: "user", actorName: "Companion", confidence: 1 },
          ],
          sourceRefs: ["M0001"],
        })],
      }),
      usage: {},
    }),
  });
  assert.equal(generated.generation.output.memories[0].subjectRole, "agent");
  assert.equal(generated.generation.output.memories[0].actorRoles[0].actorRole, "agent");
  assert.equal(generated.generation.output.memories.length, 1);
  assert.deepEqual(generated.generation.output.memories[0].actorRoles.map(actor => actor.actorName), ['Companion']);
});

test("appends events idempotently and rejects conflicting replays without producing memory", () => {
  const { database, repository } = repositoryFixture();
  const first = appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: event(),
  });
  const replay = appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: event({ recordedAt: "2026-08-04T03:00:00.000Z" }),
  });
  assert.equal(first.inserted, 1);
  assert.equal(replay.reused, 1);
  assert.equal(replay.events[0].input_hash, first.events[0].input_hash);
  assert.equal(repository.listInputEvents(AGENT_ID).total, 1);
  assert.equal(repository.listMemories(AGENT_ID, { statuses: [] }).total, 0);
  assert.throws(
    () => appendCompanionEvents({
      repository,
      agentId: AGENT_ID,
      identity: IDENTITY,
      events: event({ content: { text: "同一个 id 却换了内容。" } }),
    }),
    (error) => error.code === "INPUT_EVENT_CONFLICT",
  );
  database.close();
});

test("supersedes a pending event append-only and claims only its replacement", () => {
  const { database, repository } = repositoryFixture();
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event() });
  const revised = reviseCompanionEvent({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    targetEventId: "event-1",
    action: "amend",
    reason: "The original message was edited by its author.",
    replacementEvent: event({
      eventId: "event-1-revision-2",
      content: { text: "我们今天重新确认了记忆系统的事件入口。" },
    }),
  });
  assert.equal(revised.wasInserted, true);
  assert.equal(repository.getInputEventByExternalId(AGENT_ID, "event-1").lifecycle, "superseded");
  const replay = reviseCompanionEvent({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    targetEventId: "event-1",
    action: "amend",
    reason: "The original message was edited by its author.",
    replacementEvent: event({
      eventId: "event-1-revision-2",
      content: { text: "我们今天重新确认了记忆系统的事件入口。" },
    }),
  });
  assert.equal(replay.wasInserted, false);
  const pipeline = repository.inspectInputPipeline(AGENT_ID);
  assert.deepEqual(pipeline.eventCounts, { pending: 1, processing: 0, archived: 0 });
  assert.deepEqual(pipeline.lifecycleCounts, { active: 1, superseded: 1, retracted: 0 });
  const claimed = repository.claimPendingInputEvents(AGENT_ID, { workerId: "revision-worker" });
  assert.deepEqual(claimed.events.map((item) => item.external_id), ["event-1-revision-2"]);
  database.close();
});

test("retracts archived evidence and removes memories that have no active source", async () => {
  const { database, repository } = repositoryFixture();
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event() });
  const processed = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    memoriesOverride: extractionModelFixture([]),
  });
  assert.equal(processed.status, "processed");
  const activeBefore = repository.listMemories(AGENT_ID, {
    statuses: ["active"],
    kinds: ["utterance"],
  }).items;
  assert.equal(activeBefore.length, 1);
  const revised = reviseCompanionEvent({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    targetEventId: "event-1",
    action: "retract",
    reason: "The source message was removed.",
  });
  assert.equal(revised.invalidatedSources, 1);
  assert.equal(revised.affectedMemories, 1);
  assert.equal(repository.getInputEventByExternalId(AGENT_ID, "event-1").lifecycle, "retracted");
  assert.equal(repository.getMemory(activeBefore[0].id).status, "deleted");
  assert.equal(repository.getMemoryDetail(AGENT_ID, activeBefore[0].id).sources[0].lifecycle, "retracted");
  assert.equal(repository.listMemories(AGENT_ID, { statuses: ["active"] }).total, 0);
  database.close();
});

test('retracting the calendar source clears the date range while independent event evidence remains', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const text = '我们定了下个月开始改造仓库。';
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: [
    event({ eventId: 'schedule', content: { text } }),
    event({ eventId: 'confirmed-project', occurredAt: '2026-08-04T02:01:00Z', knownAt: '2026-08-04T02:01:00Z',
      content: { text: '仓库改造定下来了，材料按清单准备。' } }),
  ] });
  const [draft] = extractionModelFixture([generatedEventCandidate({
    title: '仓库改造', content: text, temporalState: 'planned', sourceRefs: ['M0001', 'M0002'],
  })]);
  draft.time = { ref: 'M0001', offset: '1month' };
  const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    generator: async () => ({ output: { memories: [draft] } }) });
  const [{ memoryId }] = result.candidateResults;
  const saved = repository.getMemory(memoryId);
  assert.deepEqual(saved.metadata.eventTimeRange, { startDate: '2026-09-01', endDate: '2026-09-30', precision: 'month' });
  assert.equal(repository.getSource(saved.metadata.eventTimeSourceId).content, text);

  reviseCompanionEvent({ repository, agentId: AGENT_ID, identity: IDENTITY, targetEventId: 'schedule', action: 'retract' });
  const retained = repository.getMemory(memoryId);
  assert.equal(retained.status, 'active');
  assert.equal(retained.metadata.eventTimeRange, undefined);
  assert.equal(retained.metadata.eventTimeSourceId, undefined);
});

test("rejects a revision while the target event is owned by a processing batch", () => {
  const { database, repository } = repositoryFixture();
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event() });
  repository.claimPendingInputEvents(AGENT_ID, { workerId: "active-worker" });
  assert.throws(() => reviseCompanionEvent({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    targetEventId: "event-1",
    action: "retract",
  }), (error) => error.code === "INPUT_EVENT_REVISION_RACE");
  database.close();
});

test("fragments oversized events without losing text and keeps replay idempotency", () => {
  const { database, repository } = repositoryFixture();
  const text = '甲'.repeat(11) + '🌊' + '乙'.repeat(133);
  const first = appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: event({ eventId: "large-event", content: { text } }),
    maximumEventCharacters: 12,
  });
  const replay = appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: event({ eventId: "large-event", content: { text } }),
    maximumEventCharacters: 12,
  });
  assert.equal(first.accepted, 1);
  assert.ok(first.eventRecords > 1);
  assert.equal(replay.reused, first.eventRecords);
  assert.equal(first.events.map((item) => item.content.text).join(""), text);
  assert.equal(
    repository.listInputEvents(AGENT_ID, { statuses: ["pending"], limit: 100 }).items
      .map((item) => item.content.text).join(""),
    text,
  );
  assert.equal(first.events[0].external_id, "large-event");
  assert.deepEqual(
    first.events.map((item) => item.metadata.suzuMemoryFragment.index),
    first.events.map((_, index) => index + 1),
  );
  assert.throws(
    () => appendCompanionEvents({
      repository,
      agentId: AGENT_ID,
      identity: IDENTITY,
      events: event({ eventId: "large-event", content: { text: `${text}已改变` } }),
      maximumEventCharacters: 12,
    }),
    (error) => error.code === "INPUT_EVENT_CONFLICT",
  );
  database.close();
});

test("claims a fragmented logical event atomically instead of using the remaining batch tail", () => {
  const { database, repository } = repositoryFixture();
  const longText = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉";
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    maximumEventCharacters: 10,
    events: [
      event({
        eventId: "short-before-long",
        occurredAt: "2026-08-04T01:59:00.000Z",
        knownAt: "2026-08-04T01:59:00.000Z",
        content: { text: "12345678" },
      }),
      event({ eventId: "atomic-long-event", content: { text: longText } }),
    ],
  });
  const first = repository.claimPendingInputEvents(AGENT_ID, {
    maximumEvents: 100,
    maximumContentCharacters: 22,
    workerId: "first-worker",
  });
  assert.deepEqual(first.events.map((item) => item.external_id), ["short-before-long"]);
  const pending = repository.listInputEvents(AGENT_ID, { statuses: ["pending"] });
  assert.equal(pending.total, 2);
  assert.deepEqual(
    pending.items.map((item) => item.metadata.suzuMemoryFragment.index),
    [1, 2],
  );
  const second = repository.claimPendingInputEvents(AGENT_ID, {
    maximumEvents: 100,
    maximumContentCharacters: 22,
    workerId: "second-worker",
  });
  assert.equal(second.events.length, 2);
  assert.equal(second.events.map((item) => item.content.text).join(""), longText);
  database.close();
});

test('first extraction claims a complete logical token batch and leaves the tail pending', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const markers = ['工程归档标记', 'FINAL REPORT MARKER'];
  const texts = [`${markers[0]}。${'完整的时间、地点、人物和经过。'.repeat(30)}`,
    `${markers[1]}. ${'The completed report has been filed.'.repeat(15)}`];
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, maximumEventCharacters: 100,
    events: texts.map((text, index) => event({ eventId: `archive-tokens-${index}`, content: { text } })) });
  const maximumContentTokens = Math.max(...texts.map(countModelTokens));
  const { maximumRequestTokens, maximumReservedOutputTokens, templateTokens } = MODEL_TOKEN_BUDGETS.request;
  const seen = [];
  const run = () => processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, maximumContentTokens,
    generator: async request => {
      assert.ok(measureModelInputTokens(request) + templateTokens + maximumReservedOutputTokens <= maximumRequestTokens);
      const present = markers.filter(marker => (request.modelInput ?? request.input).includes(marker));
      assert.equal(present.length, 1);
      seen.push(present[0]);
      return { output: { memories: [] } };
    } });
  assert.equal((await run()).messagesArchived, 1);
  assert.ok(repository.listInputEvents(AGENT_ID, { statuses: ['pending'] }).total > 0);
  assert.equal((await run()).messagesArchived, 1);
  assert.deepEqual(seen, markers);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['pending'] }).total, 0);
});

for (const [mode, chunkPolicy] of [['direct', null], ['archive chunk', { flush: true }]]) {
  test('a complete source can exceed the default batching target (' + mode + ')', async t => {
    const { database, repository } = repositoryFixture();
    t.after(() => database.close());
    const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
    const original = '工程原话。' + '甲'.repeat(12_000) + '项目最终完成验收。';
    appendCompanionEvents({ ...options, events: event({ eventId: 'long', content: { text: original } }) });
    const requests = [];
    const run = () => processPendingCompanionEvents({ ...options, chunkPolicy, generator: async request => {
      requests.push(request);
      return { output: request.decodeOutput({ memories: [] }) };
    } });
    const first = await run();
    assert.equal(first.messagesArchived, 1);
    assert.equal(first.quarantined.length, 0);
    assert.equal(requests.length, 1);
    const sent = requests[0];
    assert.ok(sent.modelInput.includes('项目最终完成验收。'));
    assert.equal(sent.maxOutputTokens, undefined);
    const { maximumReservedOutputTokens, templateTokens } = MODEL_TOKEN_BUDGETS.request;
    const total = measureModelInputTokens(sent) + templateTokens + maximumReservedOutputTokens;
    assert.ok(total > 24_000 && total < 26_000, String(total));
    assert.deepEqual(sent.budgetDiagnostics, { estimatedRequestTokens: total, targetRequestTokens: 24_000 });
    appendCompanionEvents({ ...options, events: event({ eventId: 'next', occurredAt: '2026-08-04T02:01:00Z', knownAt: '2026-08-04T02:01:00Z',
      content: { text: '第二条原话将在下一批归档。' } }) });
    assert.equal((await run()).messagesArchived, 1);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].budgetDiagnostics, undefined);
  });
}

test('an explicit model context limit still keeps an oversized source out of extraction', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  appendCompanionEvents({ ...options, events: event({ content: { text: '甲'.repeat(10_000) } }) });
  const generator = Object.assign(async () => assert.fail('The context limit must be enforced before generation.'), { contextTokenLimit: 22_000 });
  const result = await processPendingCompanionEvents({ ...options, chunkPolicy: { flush: true }, generator });
  assert.equal(result.status, 'quarantined');
  const diagnostics = result.quarantined[0].details;
  assert.equal(diagnostics.maximumRequestTokens, 22_000);
  assert.ok(diagnostics.estimatedRequestTokens > 22_000 && diagnostics.estimatedRequestTokens < 24_000);
});

test('retry subdivision fits the declared context limit before claiming another batch', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  appendCompanionEvents({ ...options, events: Array.from({ length: 4 }, (_, i) => {
    const at = `2026-08-04T02:0${i}:00.000Z`;
    return event({ eventId: `retry-budget-${i}`, occurredAt: at, knownAt: at, content: { text: `第${i}条。` + '甲'.repeat(3000) } });
  }) });
  const requests = [];
  const generator = Object.assign(async request => {
    requests.push(request);
    return { output: request.decodeOutput({ memories: [] }) };
  }, { contextTokenLimit: 17_512 });

  const result = await processPendingCompanionEvents({ ...options, maximumContentTokens: Infinity, generator });

  assert.equal(result.messagesArchived, 1, JSON.stringify(result.chunk));
  assert.equal(requests.length, 1);
  const failed = database.prepare("SELECT event_count FROM memory_input_batches WHERE agent_id = ? AND status = 'failed' ORDER BY rowid")
    .all(AGENT_ID).map(batch => batch.event_count);
  assert.deepEqual(failed, [4]);
  assert.equal(result.chunk.coreMessages, 1);
  assert.equal(result.chunk.maximumRequestTokens, generator.contextTokenLimit);
  const inputTokens = measureModelInputTokens(requests[0]);
  const { maximumReservedOutputTokens, templateTokens } = MODEL_TOKEN_BUDGETS.request;
  assert.equal(result.chunk.estimatedRequestTokens, inputTokens + templateTokens + maximumReservedOutputTokens);
  assert.equal(inputTokens + templateTokens + requests[0].maxOutputTokens, generator.contextTokenLimit);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['pending'] }).total, 3);
});

test('retry subdivision isolates a single source above the hard limit and keeps later sources reachable', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  const original = '先保留这条原话。' + '甲'.repeat(10_000);
  const next = '后续原话可以正常归档。';
  appendCompanionEvents({ ...options, events: [
    event({ eventId: 'retry-large', content: { text: original } }),
    event({ eventId: 'retry-next', occurredAt: '2026-08-04T02:01:00Z', knownAt: '2026-08-04T02:01:00Z', content: { text: next } }),
  ] });
  const requests = [];
  const run = () => processPendingCompanionEvents({ ...options, maximumContentTokens: Infinity, maximumRequestTokens: 16_000,
    generator: async request => {
      requests.push(request);
      return { output: request.decodeOutput({ memories: [] }) };
    } });

  const isolated = await run();
  assert.equal(isolated.messagesArchived, 1);
  assert.equal(isolated.generationDiagnostics.errorCode, 'INPUT_EVENT_CHUNK_LIMIT');
  assert.equal(requests.length, 0);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['archived'] }).items[0].content.text, original);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['pending'] }).items[0].content.text, next);
  const review = repository.listMaintenanceTasks(AGENT_ID, { taskTypes: ['long-term-extraction'] });
  assert.equal(review.length, 1);
  assert.equal(review[0].payload.eventIds.length, 1);

  const continued = await run();
  assert.equal(continued.messagesArchived, 1);
  assert.equal(continued.generationDiagnostics.degraded, false);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].modelInput.includes(next));
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['pending'] }).total, 0);
});

test("quarantines an unprocessable logical event and continues to the next event", () => {
  const { database, repository } = repositoryFixture();
  const longText = "甲".repeat(26);
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    maximumEventCharacters: 10,
    events: [
      event({ eventId: "over-budget-logical-event", content: { text: longText } }),
      event({ eventId: "healthy-event-after-quarantine", content: { text: "后面的正常事件仍应被领取。" } }),
    ],
  });
  const claimed = repository.claimPendingInputEvents(AGENT_ID, {
    maximumEvents: 100,
    maximumContentCharacters: 20,
    workerId: "blocked-worker",
  });
  assert.equal(claimed.quarantined.length, 1);
  assert.equal(claimed.quarantined[0].code, "INPUT_EVENT_FRAGMENT_GROUP_TOO_LARGE");
  assert.equal(claimed.quarantined[0].details.fragmentCount, 3);
  assert.equal(claimed.quarantined[0].details.characterCount, longText.length);
  assert.equal(claimed.events.length, 2);
  assert.ok(claimed.events.every((item) => (
    item.external_id.startsWith("healthy-event-after-quarantine")
  )));
  assert.equal(
    claimed.events.map((item) => item.content.text).join(""),
    "后面的正常事件仍应被领取。",
  );
  const pending = repository.listInputEvents(AGENT_ID, { statuses: ["pending"] });
  assert.equal(pending.total, 0);
  const quarantined = repository.listInputEvents(AGENT_ID, {
    statuses: ["archived"],
    limit: 100,
  }).items.filter((item) => item.processing_disposition === "quarantined");
  assert.equal(quarantined.length, 3);
  assert.ok(quarantined.every((item) => /Logical input event/u.test(item.last_error)));
  const review = repository.listMaintenanceTasks(AGENT_ID, {
    taskTypes: ["input-event-quarantine"],
    statuses: ["failed"],
  });
  assert.equal(review.length, 1);
  assert.equal(review[0].review_state, "pending");
  database.close();
});

test("claims only the oldest prefix within the auditable content budget", () => {
  const { database, repository } = repositoryFixture();
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      event({ eventId: "budget-1", content: { text: "12345678" } }),
      event({ eventId: "budget-2", content: { text: "abcdefgh" } }),
    ],
  });
  const claimed = repository.claimPendingInputEvents(AGENT_ID, {
    maximumEvents: 2,
    maximumContentCharacters: 10,
    workerId: "budget-worker",
  });
  assert.equal(claimed.events.length, 1);
  assert.equal(claimed.events[0].external_id, "budget-1");
  assert.equal(claimed.batch.input_character_count, 8);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ["pending"] }).total, 1);
  database.close();
});

test("quarantines a legacy oversized event instead of sending it to a model", () => {
  const { database, repository } = repositoryFixture();
  repository.appendInputEvent({
    agentId: AGENT_ID,
    externalId: "legacy-oversized",
    eventType: "conversation.turn",
    actorRole: "user",
    actorKey: "user",
    occurredAt: "2026-08-04T02:00:00.000Z",
    content: { text: "x".repeat(20) },
  });
  const claimed = repository.claimPendingInputEvents(AGENT_ID, {
    maximumContentCharacters: 10,
    workerId: "budget-worker",
  });
  assert.equal(claimed.batch, null);
  assert.equal(claimed.quarantined.length, 1);
  assert.equal(claimed.quarantined[0].code, "INPUT_EVENT_TOO_LARGE");
  assert.equal(claimed.quarantined[0].details.characterCount, 20);
  const pending = repository.listInputEvents(AGENT_ID, { statuses: ["pending"] });
  assert.equal(pending.total, 0);
  const archived = repository.listInputEvents(AGENT_ID, { statuses: ["archived"] });
  assert.equal(archived.total, 1);
  assert.equal(archived.items[0].processing_disposition, "quarantined");
  assert.match(archived.items[0].last_error, /exceeding the 10-character/u);
  database.close();
});

test("uses boundary messages for interpretation without archiving or citing them again", async () => {
  const { database, repository } = repositoryFixture();
  const core = event({
    eventId: "archive-core",
    occurredAt: "2026-08-04T02:01:00.000Z",
    knownAt: "2026-08-04T02:01:00.000Z",
    content: { text: "我今天去了科技馆。" },
  });
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: core });
  let receivedInput = "";
  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    previousContextEvents: [event({
      eventId: "read-only-previous",
      occurredAt: "2026-08-04T02:00:00.000Z",
      knownAt: "2026-08-04T02:00:00.000Z",
      actor: { role: "companion", id: AGENT_ID, name: "Companion" },
      content: { text: "你今天准备去哪里？" },
    })],
    continuationGuidanceEvents: [event({
      eventId: "read-only-guidance",
      occurredAt: "2026-08-04T02:02:00.000Z",
      knownAt: "2026-08-04T02:02:00.000Z",
      content: { text: "参观还没有结束。" },
    })],
    generator: async ({ input }) => {
      receivedInput = input;
      return { output: extractionModelFixture({ memories: [generatedEventCandidate({ sourceRefs: ["M0001"] })] }), usage: {} };
    },
  });
  assert.equal(result.messagesArchived, 1);
  assert.equal(result.previousContextMessages, 1);
  assert.equal(result.continuationGuidanceMessages, 1);
  assert.match(receivedInput, /只读的前文衔接/u);
  assert.match(receivedInput, /只读的后文衔接/u);
  const utterances = repository.listMemories(AGENT_ID, {
    statuses: [],
    kinds: ["utterance"],
  }).items;
  assert.deepEqual(utterances.map((item) => item.content), [core.content.text]);
  assert.doesNotMatch(JSON.stringify(repository.listMemories(AGENT_ID, { statuses: [] }).items), /准备去哪里|参观还没有结束/u);
  database.close();
});

test('ordinary extraction and its repair drop input context that has become unavailable', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const scope = { repository, agentId: AGENT_ID, identity: IDENTITY };
  const before = event({ eventId: 'unavailable-before', occurredAt: '2026-08-04T01:58:00Z',
    knownAt: '2026-08-04T01:58:00Z', content: { text: '旧对话用错了项目名。' } });
  const companion = { role: 'companion', id: AGENT_ID, name: 'Companion' };
  const reply = event({ eventId: 'previous-reply', occurredAt: '2026-08-04T01:59:00Z',
    knownAt: '2026-08-04T01:59:00Z', actor: companion, content: { text: '请再说明这次设计的范围。' } });
  const guidance = event({ eventId: 'following-reply', occurredAt: '2026-08-04T02:01:00Z',
    knownAt: '2026-08-04T02:01:00Z', actor: companion, content: { text: '稍后我把整理好的草案发来。' } });
  appendCompanionEvents({ ...scope, events: [before, reply] });
  await processPendingCompanionEvents({ ...scope, generator: async () => ({ output: { memories: [] } }) });
  const utterances = repository.listMemories(AGENT_ID, { kinds: ['utterance'] }).items;
  const utterance = input => utterances.find(item => item.content === input.content.text).id;
  repository.editMemoryManually({ agentId: AGENT_ID, memoryId: utterance(before), patch: { content: '旧对话已经更正。' } });
  appendCompanionEvents({ ...scope, events: [event(), guidance] });

  const requests = [];
  const [candidate] = extractionModelFixture([generatedEventCandidate({ sourceRefs: ['M0001'] })]);
  const result = await processPendingCompanionEvents({ ...scope, chunkPolicy: { flush: true, maximumCoreMessages: 1 },
    generator: async request => {
      requests.push(request.modelInput ?? request.input);
      if (requests.length === 1) {
        repository.setMemoryDeleted({ agentId: AGENT_ID, memoryId: utterance(reply) });
        reviseCompanionEvent({ ...scope, targetEventId: guidance.eventId, action: 'retract' });
        return { output: { memories: [{ ...candidate, category: 'invalid' }] } };
      }
      return { output: { results: [{ candidateIndex: 0, status: 'repaired', memories: [candidate] }] } };
    } });
  assert.equal(requests.length, 2);
  assert.ok(!requests[0].includes(before.content.text));
  assert.ok(requests[0].includes(reply.content.text) && requests[0].includes(guidance.content.text));
  assert.ok(!requests[1].includes(reply.content.text) && !requests[1].includes(guidance.content.text));
  assert.equal(result.messagesArchived, 1);
  assert.equal(result.memoriesStored, 1);
});

test("routes cross-window evidence to repair before archiving either window", async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const first = event({ eventId: "window-event-1", content: { text: "第一件独立事情。" } });
  const second = event({
    eventId: "window-event-2",
    metadata: { host: { id: "chat", sessionId: "legacy" } },
    occurredAt: "2026-08-04T03:00:00.000Z",
    knownAt: "2026-08-04T03:00:00.000Z",
    content: { text: "第二件独立事情。" },
  });
  const { events: rows } = appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [first, second],
  });
  const { eventId: legacyId, ...legacyFields } = second;
  const archiveWindows = toProcessingArchiveWindows(
    groupConversationEventsByArchiveWindow([first, { ...legacyFields, id: legacyId }])
      .flatMap(plan => createConversationArchiveWindows(plan)),
  );
  assert.deepEqual(archiveWindows.map(({ continuityId }) => continuityId), ["conversation", "host:chat:session:legacy"]);
  let requests = 0;
  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    archiveWindows,
    generator: async request => {
      requests += 1;
      if (requests === 2) {
        const input = JSON.parse(request.input);
        assert.deepEqual(input.candidates[0].sourceWindows, ['W0001', 'W0002']);
        assert.match(input.candidates[0].validationError, /跨归档窗口/u);
        return { output: { results: [{ candidateIndex: 0, status: 'rejected', reason: 'No single window supports the combined memory.' }] } };
      }
      const [{ sourceRefs, ...candidate }] = extractionModelFixture([generatedEventCandidate()]);
      return { output: { memories: [{ ...candidate, evidence: ['M0001', 'M0002'] }] }, usage: {} };
    },
  });
  assert.equal(requests, 2);
  assert.equal(result.archiveWindows, 2);
  assert.equal(result.eventsProcessed, 2);
  assert.equal(result.messagesArchived, 2);
  assert.deepEqual(rows.map(row => repository.getInputEvent(AGENT_ID, row.id).status), ["archived", "archived"]);
  assert.deepEqual(repository.listMemories(AGENT_ID, { kinds: ["utterance"] }).items.map(row => row.content).sort(),
    [first.content.text, second.content.text].sort());
  assert.equal(result.memoriesStored, 0);
  assert.equal(result.generationDiagnostics.repairRejectedCandidateCount, 1);
  const followedBy = database.prepare(`
    SELECT COUNT(*) AS count
    FROM memory_edges
    WHERE agent_id = ? AND relation = 'followed_by'
  `).get(AGENT_ID);
  assert.equal(Number(followedBy.count), 0);
});

test('an invalid fragment keeps repair within its source window and preserves valid siblings', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const first = event({ eventId: 'tea', content: { text: '雨天我爱喝茶。晴天偏爱冰水。' } });
  const second = event({ eventId: 'visit', occurredAt: '2026-08-04T03:00:00Z',
    knownAt: '2026-08-04T03:00:00Z', content: { text: '我参观了博物馆。' } });
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: [first, second] });
  const [{ sourceRefs: _refs, ...preference }, { sourceRefs: _visitRefs, ...visit }] = extractionModelFixture([
    generatedEventCandidate({ kind: 'preference', stateFamily: 'preference', canonicalKey: 'tea-rain',
      stateLabel: '雨天爱喝茶', title: '雨天爱喝茶', content: 'User 雨天爱喝茶。', subjectRole: 'user',
      subjectName: 'User', actorRoles: [], eventDate: '', eventStart: '', sourceRefs: ['M0001'] }),
    generatedEventCandidate({ title: '参观博物馆', content: 'User 参观了博物馆。', subjectRole: 'user',
      subjectName: 'User', actorRoles: [], eventDate: '', eventStart: '', sourceRefs: ['M0002'] }),
  ]);
  const calls = [];
  const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    archiveWindows: [first, second].map(item => ({ id: item.eventId, coreEventIds: [item.eventId] })),
    generator: async request => {
      calls.push(request.schemaName);
      if (calls.length === 1) return { output: { memories: [
        { ...preference, evidence: ['M0001.99'] },
        { ...visit, evidence: ['M0002'] },
      ] } };
      const repair = JSON.parse(request.input);
      assert.deepEqual(repair.sourceMessages.map(item => item.ref), ['M0001']);
      assert.deepEqual(repair.candidates.map(item => item.candidateIndex), [0]);
      assert.match(repair.candidates[0].validationError, /evidence/u);
      return { output: { results: [{ candidateIndex: 0, status: 'rejected', reason: 'The cited fragment is absent.' }] } };
    },
  });
  assert.deepEqual(calls, ['long-term-memory-extraction-v4', 'long-term-memory-extraction-repair-v5']);
  assert.equal(result.memoriesStored, 1);
  assert.equal(result.stateAnalysisRequestsQueued, 0);
  assert.equal(repository.getMemory(result.candidateResults[0].memoryId).content, visit.content);
});

test('first extraction hints follow exclusively non-real active entity evidence across batches', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  const name = '雾港守灯人';
  const alias = '守灯人';
  const entity = { ref: 'E1', kind: 'person', name, aliases: [alias] };
  const detector = input => {
    const rows = /【已知实体】\r?\n([^\r\n]+)/u.exec(input);
    return rows ? JSON.parse(rows[1]) : [];
  };
  const run = async (id, text, expectedHints, reality, inputWorld) => {
    appendCompanionEvents({ ...options, events: [event({ eventId: id, content: { text }, ...inputWorld })] });
    let calls = 0;
    const result = await processPendingCompanionEvents({ ...options, generator: async request => {
      calls++;
      assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
      assert.deepEqual(detector(request.input), expectedHints);
      assert.deepEqual(detector(request.modelInput), expectedHints);
      return { output: reality ? { entities: [{ ...entity, evidence: { sourceRef: 'M0001', quote: text.includes(name) ? name : alias } }], memories: [{ classification: { category: 'event' },
        subject: { ref: 'E1' }, actors: [], title: text, content: text, reality, evidenceMode: 'explicit',
        temporalState: 'historical', time: null, confidence: 0.9, importance: 0.7, evidence: ['M0001'] }] } : { memories: [] } };
    } });
    assert.equal(calls, 1);
    assert.equal(result.eventsProcessed, 1);
    if (reality) assert.equal(result.memoriesStored, 1);
    return result.candidateResults[0]?.memoryId;
  };
  const fiction = await run('narrative', `故事里的${name}在渡口放了一盏灯，旁人叫他${alias}。`, [], 'fictional');
  assert.equal(repository.getMemory(fiction).reality, 'fictional');
  assert.equal(repository.listMemories(AGENT_ID, { kinds: ['utterance'] }).items[0].reality, 'real');
  const continuation = await run('continuation', `${alias}后来把那盏灯挂到桥下。`, [{ name: alias, reality: 'fictional' }], 'fictional');
  assert.equal(repository.getMemory(continuation).reality, 'fictional');
  const real = await run('real-mention', `现实中有一位也叫${name}的演员报名参加演出。`,
    [{ name, reality: 'fictional' }, { name: alias, reality: 'fictional' }], 'real');
  assert.equal(repository.getMemory(real).reality, 'real');
  await run('mixed', `${alias}现在在哪儿？`, []);
  reviseCompanionEvent({ ...options, targetEventId: 'real-mention', action: 'retract' });
  await run('restored-exclusive', `${alias}又回到渡口。`, [{ name: alias, reality: 'fictional' }]);
  reviseCompanionEvent({ ...options, targetEventId: 'narrative', action: 'retract' });
  repository.setMemoryDeleted({ agentId: AGENT_ID, memoryId: continuation });
  await run('withdrawn', `${alias}又去了什么地方？`, []);
  await run('dream', `我梦见${name}拿着一张车票。`, [], 'fictional', { world: { id: 'dream-world', frame: 'dream' } });
  await run('dream-continuation', `${name}把车票扔进水里。`, [{ name, reality: 'dream' }, { name: alias, reality: 'dream' }]);
});

test('a known animal and whole-message evidence reach event storage and state analysis without repair', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const text = '每次打雷，瓦片都钻进纸箱。今天它还蹲上了窗台。';
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event({ content: { text } }) });
  const common = { subject: { ref: 'E1' }, actors: [], reality: 'real', evidenceMode: 'observed',
    temporalState: 'current', time: null, confidence: 0.9, importance: 0.6, evidence: ['M0001'] };
  let calls = 0;
  const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    generator: async request => {
      calls++;
      assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
      return { output: { entities: [{ ref: 'E1', kind: 'animal', name: '瓦片', aliases: [], description: '一只猫' }], memories: [
        { ...common, title: '打雷就躲进纸箱', content: '瓦片每次打雷都会钻进纸箱。', classification: { category: 'habit' },
          actors: [{ role: 'belief_holder', person: { ref: 'P2' }, confidence: 0.9 }] },
        { ...common, title: '瓦片蹲上窗台', content: '瓦片今天蹲上了窗台。', classification: { category: 'event', revisionAction: null } },
      ] } };
    } });
  assert.equal(calls, 1);
  assert.equal(result.generationDiagnostics.repairAttempts, 0);
  const [habit, visit] = result.candidateResults;
  assert.equal(habit.status, 'analysis_pending');
  assert.equal(visit.status, 'created');
  const request = repository.getStateAnalysisRequest(AGENT_ID, habit.stateAnalysisRequestId);
  const stored = repository.getMemoryDetail(AGENT_ID, visit.memoryId);
  assert.equal(request.target_label, '打雷就躲进纸箱');
  assert.equal(request.metadata.revisionAction, null);
  assert.equal(request.subject_role, 'other');
  assert.equal(request.subject_key, stored.memory.subject_key);
  assert.equal(repository.getMemory(request.memoryIds[0]).subject_role, 'user');
  const [entity] = repository.listMemoryEntities(visit.memoryId);
  assert.equal(entity.kind, 'animal');
  assert.deepEqual(request.sourceIds, stored.sources.map(source => source.id));
  assert.equal(stored.sources[0].content, text);
});

test('extraction reuses duplicate entity references and stops same-name clones across batches', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  const name = '青岬港';
  const world = { reality: 'real', world_id: 'relationship', world_frame: 'relational' };
  let serial = 0;
  const declare = (ref, aliases = []) => ({ ref, kind: 'place', name, aliases });
  async function ingest(declarations, messages) {
    const events = messages.map(text => event({ eventId: 'harbor-' + ++serial, content: { text } }));
    appendCompanionEvents({ ...options, events });
    let calls = 0;
    const result = await processPendingCompanionEvents({ ...options, generator: async request => {
      calls++;
      assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
      return { output: { entities: declarations, memories: messages.map((text, index) => ({
        classification: { category: 'event' }, title: text, content: text, subject: { ref: 'P2' }, actors: [],
        reality: 'real', temporalState: 'historical', evidenceMode: 'explicit', time: null, confidence: 1, importance: 0.8,
        evidence: ['M' + String(index + 1).padStart(4, '0')], entityRefs: [declarations[index].ref],
      })) } };
    } });
    assert.equal(calls, 1);
    assert.equal(result.memoriesStored, messages.length);
    return result.candidateResults.map(item => repository.listMemoryEntities(item.memoryId).find(entity => entity.kind === 'place').id);
  }
  const records = () => repository.findEntitiesByName({ agentId: AGENT_ID, kind: 'place', name });
  const [primary, duplicate] = await ingest([declare('E1'), declare('E2')],
    ['我在青岬港登记了登船手续。', '离开前我在青岬港取回了行李。']);
  assert.equal(duplicate, primary);
  assert.equal(records().length, 1);
  const legacy = ['place-old-unresolved-a', 'place-old-unresolved-b'];
  for (const id of legacy) repository.upsertEntity({ id, agentId: AGENT_ID, kind: 'place', canonicalName: name,
    metadata: { world, resolution: 'unresolved' } });
  for (const text of ['青岬港的客船今晚试航。', '我把雨衣落在青岬港。']) {
    assert.deepEqual(await ingest([declare('E1')], [text]), [primary]);
  }
  assert.equal(records().length, 3);

  const island = repository.upsertEntity({ id: 'place-island-harbor', agentId: AGENT_ID, kind: 'place', canonicalName: name,
    aliases: ['海岛青岬港'], metadata: { world } });
  const ambiguous = (await ingest([declare('E1')], ['我听说青岬港下周检修。']))[0];
  assert.ok(legacy.includes(ambiguous));
  assert.deepEqual(await ingest([declare('E1')], ['收到了青岬港寄来的通告。']), [ambiguous]);
  assert.deepEqual(await ingest([declare('E1', ['海岛青岬港'])], ['海岛青岬港开放了夜航。']), [island.id]);
  assert.equal(records().length, 4);
  assert.deepEqual(repository.getEntity(AGENT_ID, ambiguous).aliases, []);
});

test('self-introductions bind siblings to the speaker and the next request uses only live reported names', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  const identityDraft = (field, content) => ({ subject: { ref: 'P2' }, actors: [], title: field, content,
    classification: { category: 'identity', key: field, label: field, target: { identityField: field, fieldCardinality: 'single' } },
    reality: 'real', evidenceMode: 'explicit', temporalState: 'current', time: null, confidence: 0.95, importance: 0.6, evidence: ['M0001'] });
  const entity = (name, quote, ref = 'E1') => ({ ref, kind: 'person', name, aliases: [],
    evidence: { sourceRef: 'M0001', quote } });
  let turns = 0, people;
  const extract = async (id, text, output) => {
    const at = `2026-08-04T02:0${turns++}:00.000Z`;
    appendCompanionEvents({ ...options, events: event({ eventId: id, content: { text }, occurredAt: at, knownAt: at }) });
    const result = await processPendingCompanionEvents({ ...options, generator: async call => {
      assert.equal(call.schemaName, 'long-term-memory-extraction-v4');
      const lines = (call.modelInput || call.input).split('\n');
      people = JSON.parse(lines[lines.indexOf('【人物表】') + 1]).people;
      return { output };
    } });
    assert.equal(result.generationDiagnostics.repairAttempts, 0);
    return result.candidateResults.map(item => repository.getStateAnalysisRequest(AGENT_ID, item.stateAnalysisRequestId));
  };
  const judgeName = (request, value, replaces = false) => processStateAnalysisRequest({ ...options, requestId: request.id,
    generator: async call => stateJudgmentFixture(call, task => ({ row: { value, change: replaces ? 'update' : 'start' },
      ...(replaces && { matchRef: task.candidateIds[0], links: [{ from: task.memoryIds[0], to: task.candidateIds[0], relation: 'replaces', overlap: 'exact' }] }),
    })) });
  const [occupation, name, residence] = await extract('introduce', '我叫林澈，在出版社上班，住柳城。', {
    memories: [identityDraft('occupation', '⟦P2⟧在出版社上班。'),
      identityDraft('name', '⟦P2⟧叫林澈。'), identityDraft('residence', '⟦P2⟧住柳城。')],
  });
  assert.ok([occupation, name, residence].every(request => request.subject_role === 'user' && request.subject_key === 'user'));
  const first = await judgeName(name, '林澈');
  assert.equal(first.proposal.review_state, 'pending');

  const [known] = await extract('known-name', '我现在是文学编辑。', { memories: [identityDraft('occupation', '⟦P2⟧任文学编辑。')] });
  assert.deepEqual(people.P2.slice(1), ['林澈']);
  assert.equal(known.subject_role, 'user');
  const [speaker, namesake] = await extract('explicit-namesakes',
    '我叫林澈，我在出版社工作。另一个叫林澈的人开书店。', {
      entities: [entity('林澈', '另一个叫林澈的人', 'E2')],
      memories: [identityDraft('occupation', '林澈在出版社工作。'),
        { ...identityDraft('occupation', '同名的林澈开书店。'), subject: { ref: 'E2' } }],
    });
  assert.equal(speaker.subject_key, 'user');
  assert.equal(namesake.subject_role, 'other');
  assert.notEqual(namesake.subject_key, speaker.subject_key);

  const [another] = await extract('new-namesake', '我认识另一个林澈，她在街上开书店。', {
    entities: [entity('林澈', '另一个林澈')], memories: [{ ...identityDraft('occupation', '书店老板林澈开书店。'), subject: { ref: 'E1' } }],
  });
  assert.equal(another.subject_role, 'other');
  const [thirdParty] = await extract('third-party', '另一个叫林澈的人在街上开书店。', {
    entities: [entity('林澈', '另一个叫林澈的人')], memories: [{ ...identityDraft('occupation', '书店老板林澈开书店。'), subject: { ref: 'E1' } }],
  });
  assert.equal(thirdParty.subject_role, 'other');
  assert.notEqual(thirdParty.subject_key, another.subject_key);

  const [update] = await extract('rename', '我现在改叫林清。', { memories: [identityDraft('name', '⟦P2⟧现在叫林清。')] });
  const replacement = await judgeName(update, '林清', true);
  await extract('after-rename', '我准备出门。', { memories: [] });
  assert.deepEqual(people.P2.slice(1), ['林清']);
  resolveReportedStateProposal(repository, { agentId: AGENT_ID, proposalId: replacement.proposal.id, action: 'dismiss' });
  await extract('after-dismiss', '现在下雨。', { memories: [] });
  assert.deepEqual(people.P2.slice(1), ['林澈']);
  reviseCompanionEvent({ ...options, targetEventId: 'introduce', action: 'retract' });
  await extract('after-retract', '我拿了伞。', { memories: [] });
  assert.deepEqual(people.P2.slice(1), ['User']);
  const binding = repository.getActorEntityBinding({ agentId: AGENT_ID, actorRole: 'user', actorKey: 'user' });
  assert.ok(!repository.getEntity(AGENT_ID, binding.entity_id).aliases.some(name => ['林澈', '林清'].includes(name)));
});

for (const sharedRequest of [false, true]) test(`a failed repair cannot extend its original window: ${sharedRequest}`, async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const first = generatedEventCandidate({ content: 'User approved the rollout.', sourceRefs: ['M0001'] });
  const second = generatedEventCandidate({ content: 'User booked the room.', sourceRefs: ['M0002'] });
  const events = [event({ eventId: 'rollout', content: { text: first.content } }),
    event({ eventId: 'room', occurredAt: '2026-08-04T03:00:00Z', content: { text: second.content } })];
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events });
  const requests = [];
  const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    archiveWindows: events.map(item => ({ id: item.eventId, coreEventIds: [item.eventId] })),
    generator: async request => {
      requests.push(request);
      if (requests.length === 1) {
        const candidates = sharedRequest ? [first, second] : [first];
        return { output: extractionModelFixture({ memories: candidates.map(memory => ({ ...memory, kind: 'invalid' })) }) };
      }
      const input = JSON.parse(request.input);
      assert.deepEqual(input.candidates[0].sourceWindows, sharedRequest && requests.length === 2 ? ['W0001'] : undefined);
      if (requests.length === 2) {
        assert.deepEqual(input.sourceMessages.map(message => message.ref), sharedRequest ? ['M0001', 'M0002'] : ['M0001']);
        const results = [{ candidateIndex: 0, status: 'repaired', memories: [second] }];
        if (sharedRequest) results.push({ candidateIndex: 1, status: 'repaired', memories: [second] });
        return { output: extractionModelFixture({ results }) };
      }
      assert.deepEqual(input.sourceMessages.map(message => message.ref), ['M0001']);
      assert.match(input.candidates[0].validationError, /M0002/u);
      return { output: extractionModelFixture({ results: [{ candidateIndex: 0, status: 'repaired', memories: [first] }] }) };
    } });
  assert.equal(requests.length, 3);
  const stored = repository.listMemories(AGENT_ID, { kinds: ['event'] }).items.map(memory => memory.content);
  assert.deepEqual(stored.sort(), (sharedRequest ? [first.content, second.content] : [first.content]).sort());
  assert.equal(result.generationDiagnostics.unresolvedCandidateCount, 0);
});

test("preserves utterance order across budget splits only with explicit continuity", async () => {
  const { database, repository } = repositoryFixture();
  const first = event({ eventId: "continued-event-1", content: { text: "同一长会话的前半段。" } });
  const second = event({
    eventId: "continued-event-2",
    occurredAt: "2026-08-04T03:01:00.000Z",
    knownAt: "2026-08-04T03:01:00.000Z",
    actor: { role: "companion", id: AGENT_ID, name: "Companion" },
    content: { text: "同一长会话的后半段。" },
  });
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [first, second],
  });
  await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    archiveWindows: [
      { id: "split-a", continuityId: "conversation-1", coreEventIds: [first.eventId] },
      { id: "split-b", continuityId: "conversation-1", coreEventIds: [second.eventId] },
    ],
    memoriesOverride: extractionModelFixture([]),
  });
  const followedBy = database.prepare(`
    SELECT COUNT(*) AS count
    FROM memory_edges
    WHERE agent_id = ? AND relation = 'followed_by'
  `).get(AGENT_ID);
  assert.equal(Number(followedBy.count), 1);
  database.close();
});

test('separately submitted unnamed archive windows cannot create a dialogue link', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  for (const turn of [event({ eventId: 'anonymous-first' }), event({ eventId: 'anonymous-second',
    occurredAt: '2026-08-04T02:02:00Z', knownAt: '2026-08-04T02:02:00Z', content: { text: '我准备出门了。' } })]) {
    appendCompanionEvents({ ...options, events: [turn] });
    const result = await processPendingCompanionEvents({ ...options,
      archiveWindows: [{ coreEventIds: [turn.eventId] }], memoriesOverride: extractionModelFixture([]) });
    assert.equal(result.eventsProcessed, 1);
  }
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM memory_edges WHERE relation = 'followed_by'").get().count, 0);
});

test('cross-batch utterance linking skips a withdrawn verbatim predecessor', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  const write = async turn => {
    appendCompanionEvents({ ...options, events: [turn] });
    const result = await processPendingCompanionEvents({ ...options,
      archiveWindows: [{ id: 'front-desk', coreEventIds: [turn.eventId] }], memoriesOverride: extractionModelFixture([]) });
    assert.equal(result.eventsProcessed, 1);
    return repository.listMemories(AGENT_ID, { kinds: ['utterance'] }).items.find(memory => memory.content === turn.content.text).id;
  };
  const earlier = await write(event({ eventId: 'earlier' }));
  const withdrawn = await write(event({ eventId: 'withdrawn', occurredAt: '2026-08-04T02:01:00Z',
    knownAt: '2026-08-04T02:01:00Z', content: { text: '门口有一只蓝色袋子。' } }));
  reviseCompanionEvent({ ...options, targetEventId: 'withdrawn', action: 'retract' });
  const next = await write(event({ eventId: 'next', occurredAt: '2026-08-04T02:03:00Z',
    knownAt: '2026-08-04T02:03:00Z', content: { text: '今天先去门口拿包裹。' } }));
  assert.equal(repository.getMemory(withdrawn).status, 'deleted');
  const predecessors = database.prepare("SELECT from_memory_id FROM memory_edges WHERE relation = 'followed_by' AND to_memory_id = ?").all(next);
  assert.deepEqual(predecessors.map(row => row.from_memory_id), [earlier]);
});

test("reassembles every fragment before extraction and archives one complete utterance", async () => {
  const { database, repository } = repositoryFixture();
  const longText = "第一部分尚未说完。\n\n第二部分继续说明，第三部分才给出完整结论。";
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    maximumEventCharacters: 12,
    events: event({ eventId: "reassembled-event", content: { text: longText } }),
  });
  const pending = repository.listInputEvents(AGENT_ID, {
    statuses: ["pending"],
    limit: 100,
  }).items;
  assert.ok(pending.length > 1);
  const archiveWindows = toProcessingArchiveWindows(createConversationArchiveWindows({ events: pending }, { maximumEvents: 1 }));

  const inputs = [];
  const processed = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    maximumContentCharacters: 100,
    archiveWindows,
    generator: async ({ input }) => {
      inputs.push(input);
      return { output: { memories: [] } };
    },
  });
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].split(longText).length - 1, 1);
  assert.equal(processed.eventsProcessed, pending.length);
  assert.deepEqual(repository.listInputEvents(AGENT_ID, { statuses: ["archived"] }).items.map(row => row.id).sort(),
    pending.map(row => row.id).sort());
  assert.equal(processed.archiveWindows, 1);
  assert.equal(processed.messagesArchived, 1);
  const utterances = repository.listMemories(AGENT_ID, {
    statuses: [],
    kinds: ["utterance"],
  }).items;
  assert.equal(utterances.length, 1);
  assert.equal(utterances[0].content, longText);
  const detail = repository.getMemoryDetail(AGENT_ID, utterances[0].id);
  assert.equal(detail.sources[0].metadata.logicalEvent.fragmentCount, pending.length);
  assert.deepEqual(detail.sources[0].metadata.inputEventIds, pending.map((item) => item.id));
  database.close();
});

test("processes a bilateral relationship-world batch without a host transcript", async () => {
  const { database, repository } = repositoryFixture();
  const identityStructure = ensureCompanionRelationshipStructure({
    repository,
    agentId: AGENT_ID,
    primaryUserId: IDENTITY.primaryUserId,
    primaryUserName: IDENTITY.primaryUserName,
    companionId: IDENTITY.companionId,
    companionName: IDENTITY.companionName,
  });
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      event(),
      event({
        eventId: "event-2",
        occurredAt: "2026-08-04T02:01:00.000Z",
        knownAt: "2026-08-04T02:01:00.000Z",
        actor: { role: "companion", id: AGENT_ID, name: "Companion" },
        content: { text: "我会把关系世界和物理事实分开记录。" },
      }),
    ],
  });
  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    now: new Date("2026-08-04T02:05:00.000Z"),
    memoriesOverride: extractionModelFixture([generatedEventCandidate()]),
  });
  assert.equal(result.status, "processed");
  assert.equal(result.eventsProcessed, 2);
  assert.equal(result.memoriesStored, 1);
  assert.equal(result.candidateResults[0].candidateIndex, 0);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ["archived"] }).total, 2);
  const memories = repository.listMemories(AGENT_ID, { statuses: [], limit: 20 }).items;
  assert.equal(memories.filter((memory) => memory.kind === "utterance").length, 2);
  const storedEvent = memories.find((memory) => memory.kind === "event");
  assert.ok(storedEvent);
  assert.equal(storedEvent.reality, "real");
  assert.equal(storedEvent.world_id, "relationship");
  assert.equal(storedEvent.world_frame, "relational");
  const detail = repository.getMemoryDetail(AGENT_ID, storedEvent.id);
  assert.deepEqual(new Set(detail.actorEntities.map(actor => actor.entity.id)),
    new Set([identityStructure.user.id, identityStructure.companion.id]));
  assert.deepEqual(detail.relationships, []);
  assert.deepEqual(repository.listRelationships(AGENT_ID).map(relationship => relationship.id), [identityStructure.relationship.id]);
  assert.equal(
    (await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY })).status,
    "skipped",
  );
  database.close();
});

test("archives supplied primary identities with the same actor keys used by entity bindings", async () => {
  const { database, repository } = repositoryFixture();
  const identity = Object.freeze({
    ...IDENTITY,
    primaryUserId: "caroline",
    primaryUserName: "Caroline",
    companionId: "melanie",
    companionName: "Melanie",
  });
  const participants = [
    { role: "user", id: identity.primaryUserId, name: identity.primaryUserName },
    { role: "companion", id: identity.companionId, name: identity.companionName },
  ];
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity,
    events: [
      event({
        eventId: "identity-user-event",
        actor: { role: "user", id: identity.primaryUserId, name: identity.primaryUserName },
        participants,
        content: { text: "I had breakfast before the meeting." },
      }),
      event({
        eventId: "identity-companion-event",
        occurredAt: "2026-08-04T02:01:00.000Z",
        knownAt: "2026-08-04T02:01:00.000Z",
        actor: { role: "companion", id: identity.companionId, name: identity.companionName },
        participants,
        content: { text: "I will remember that detail." },
      }),
    ],
  });

  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity,
    memoriesOverride: extractionModelFixture([]),
  });

  assert.equal(result.status, "processed");
  const userBinding = repository.getActorEntityBinding({
    agentId: AGENT_ID,
    actorRole: "user",
    actorKey: identity.primaryUserId,
  });
  const companionBinding = repository.getActorEntityBinding({
    agentId: AGENT_ID,
    actorRole: "agent",
    actorKey: identity.companionId,
  });
  assert.ok(userBinding);
  assert.ok(companionBinding);
  const userMemories = repository.listActorEntityMemories({
    agentId: AGENT_ID,
    entityId: userBinding.entity_id,
  });
  const companionMemories = repository.listActorEntityMemories({
    agentId: AGENT_ID,
    entityId: companionBinding.entity_id,
  });
  assert.equal(userMemories.some((memory) => memory.content.includes("breakfast")), true);
  assert.equal(companionMemories.some((memory) => memory.content.includes("remember that detail")), true);
  database.close();
});

test("stores one-off daily evidence as an episodic event without promoting a stable state", async () => {
  const { database, repository } = repositoryFixture();
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: event({
      content: { text: "我中午吃了牛肉面。" },
      world: { id: "primary", frame: "physical" },
    }),
  });
  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    now: new Date("2026-08-04T02:05:00.000Z"),
    memoriesOverride: extractionModelFixture([generatedEventCandidate({
      title: "中午吃了牛肉面",
      content: "User 中午吃了牛肉面。",
      subjectRole: "user",
      subjectName: "User",
      actorRoles: [
        { role: "experiencer", actorRole: "user", actorName: "User", confidence: 1 },
      ],
      importance: 0.25,
      sourceRefs: ["M0001"],
    })]),
  });
  assert.equal(result.status, "processed");
  assert.equal(result.memoriesStored, 1);
  const memories = repository.listMemories(AGENT_ID, { statuses: [], limit: 20 }).items;
  const storedEvent = memories.find((memory) => memory.kind === "event");
  assert.ok(storedEvent);
  assert.equal(storedEvent.content, "User 中午吃了牛肉面。");
  assert.equal(storedEvent.state_family, "not_applicable");
  assert.equal(memories.some((memory) => memory.kind === "preference"), false);
  database.close();
});

test("output exhaustion preserves raw evidence and enters review after one extraction attempt", async () => {
  const { database, repository } = repositoryFixture();
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event() });
  let calls = 0;
  const diagnostics = { maxOutputTokens: 65536, usage: { outputTokens: 65536 } };
  const run = () => processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    generator: async () => { calls++; throw Object.assign(new Error('Output protection reached'), { code: 'MAX_TOKENS', diagnostics }); },
    now: new Date('2026-08-04T02:05:00.000Z') });
  const result = await run();
  assert.equal(result.status, 'processed');
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['archived'] }).total, 1);
  const review = repository.listMaintenanceTasks(AGENT_ID, { taskTypes: ['long-term-extraction'] })[0];
  assert.equal(review.review_state, 'pending');
  assert.equal(review.attempt_count, 1);
  assert.equal(review.result.failures[0].errorCode, 'MAX_TOKENS');
  assert.deepEqual(review.result.failures[0].details.providerDiagnostics, diagnostics);
  await run();
  assert.equal(calls, 1);
  database.close();
});

test('output truncation splits once, persists the smaller limit, and archives every source exactly once', async () => {
  const { database, repository } = repositoryFixture();
  try {
    appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
      events: Array.from({ length: 5 }, (_, i) => event({ eventId: `split-${i}`, content: { text: `独立原话${i}` } })) });
    const sizes = [];
    const generator = Object.assign(async ({ input }) => {
      const refs = [...input.matchAll(/^\[(M\d{4})\]/gmu)].map(match => match[1]);
      sizes.push(refs.length);
      if (refs.length > 2) throw Object.assign(new Error('output truncated'), { code: 'MAX_TOKENS' });
      const sources = [...input.matchAll(/^\[(M\d{4})\].*?(独立原话\d)/gmu)];
      return { output: extractionModelFixture({ memories: sources.map(([, ref, text]) => generatedEventCandidate({ title: text,
        content: text, subjectRole: 'user', subjectName: 'User',
        actorRoles: [{ role: 'experiencer', actorRole: 'user', actorName: 'User', confidence: 1 }],
        sourceRefs: [ref] })) }), usage: {} };
    }, { contextTokenLimit: 18_000 });
    for (let i = 0; i < 3; i++) {
      const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, generator });
      assert.equal(result.status, 'processed');
      assert.equal(result.generationDiagnostics.degraded, false);
      assert.ok(result.memoriesStored > 0, JSON.stringify(result.candidateResults));
      if (i === 0) assert.equal(result.chunk.maximumRequestTokens, 18_000);
    }
    assert.deepEqual(sizes, [5, 2, 2, 1]);
    assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['pending'] }).total, 0);
    assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['archived'] }).total, 5);
    assert.equal(repository.listMaintenanceTasks(AGENT_ID, { taskTypes: ['long-term-extraction'] }).length, 0);
    assert.equal(repository.listMemories(AGENT_ID, { kinds: ['utterance'], limit: 20 }).total, 5);
    const evidence = repository.listMemories(AGENT_ID, { kinds: ['event'], limit: 20 }).items
      .flatMap(memory => repository.getMemoryDetail(AGENT_ID, memory.id).sources.map(source => source.content));
    assert.deepEqual([...new Set(evidence)].sort(), Array.from({ length: 5 }, (_, i) => `独立原话${i}`));
  } finally { database.close(); }
});

test('a split limit survives database reopening and a later network failure never repeats the original large request', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-extraction-split-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'memory.db');
  let database = openMemoryDatabase(file);
  let repository = new MemoryRepository(database);
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    events: Array.from({ length: 5 }, (_, i) => event({ eventId: `resume-${i}`, content: { text: `resume-source-${i}` } })) });
  const sizes = [];
  let failNetwork = true;
  const generator = async ({ input }) => {
    const refs = [...input.matchAll(/^\[(M\d{4})\]/gmu)].map(match => match[1]);
    sizes.push(refs.length);
    if (refs.length > 2) throw Object.assign(new Error('output truncated'), { code: 'MAX_TOKENS' });
    if (failNetwork) { failNetwork = false; throw new Error('network unavailable'); }
    return { output: { memories: [] }, usage: {} };
  };
  try {
    await assert.rejects(processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, generator }), /network unavailable/u);
    assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['archived'] }).total, 0);
    database.close();
    database = openMemoryDatabase(file);
    repository = new MemoryRepository(database);
    for (let i = 0; i < 3; i++) await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, generator });
    assert.deepEqual(sizes, [5, 2, 2, 2, 1]);
    assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['archived'] }).total, 5);
    assert.equal(repository.listMaintenanceTasks(AGENT_ID, { taskTypes: ['long-term-extraction'] }).length, 0);
  } finally { database.close(); }
});

test('repeated subdivision stops at one whole source and only that source enters review', async () => {
  const { database, repository } = repositoryFixture();
  try {
    appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
      events: Array.from({ length: 4 }, (_, i) => event({ eventId: `single-${i}`, content: { text: `single-source-${i}` } })) });
    const sizes = [];
    const generator = async ({ input }) => {
      const refs = [...input.matchAll(/^\[(M\d{4})\]/gmu)].map(match => match[1]);
      sizes.push(refs.length);
      if (input.includes('single-source-0')) throw Object.assign(new Error('output truncated'), { code: 'MAX_TOKENS' });
      return { output: { memories: [] }, usage: {} };
    };
    const run = () => processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, generator });
    const first = await run();
    assert.equal(first.messagesArchived, 1);
    assert.equal(first.chunk.coreMessages, first.messagesArchived);
    await run();
    await run();
    assert.deepEqual(sizes, [4, 2, 1, 1, 2]);
    assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['archived'] }).total, 4);
    const tasks = repository.listMaintenanceTasks(AGENT_ID, { taskTypes: ['long-term-extraction'] });
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].payload.eventIds.length, 1);
    assert.equal(tasks[0].attempt_count, 1);
  } finally { database.close(); }
});

for (const split of [false, true]) test(`truncated repair keeps completed candidates and splits only pending work: ${split}`, async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const valid = generatedEventCandidate({ title: 'Launch plan', content: 'User approved the plan.', sourceRefs: ['M0001'] });
  const corrected = generatedEventCandidate({ title: 'Room booking', content: 'User booked the room.', sourceRefs: ['M0001'] });
  const pending = generatedEventCandidate({ title: 'Invitation', content: 'User sent the invitation.', sourceRefs: ['M0001'], confidence: -1 });
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event({
    content: { text: [valid, corrected, pending].map(memory => memory.content).join(' ') },
  }) });
  const calls = [];
  const charges = [];
  const generator = async ({ input, schemaName }) => {
    const repair = schemaName === 'long-term-memory-extraction-repair-v5';
    const indices = repair ? JSON.parse(input).candidates.map(item => item.candidateIndex) : [];
    calls.push(indices);
    const receipt = { model: 'fixture', requestId: `split-${calls.length}`, usage: { completion_tokens: 5 } };
    if (!repair) {
      const memories = split ? [valid, { ...corrected, confidence: -1 }, pending] : [valid, pending];
      return { ...receipt, output: extractionModelFixture({ memories }) };
    }
    if (split && indices.length === 1 && indices[0] === 1) {
      return { ...receipt, output: extractionModelFixture({ results: [{ candidateIndex: 1, status: 'repaired', memories: [corrected] }] }) };
    }
    throw Object.assign(new Error('repair output truncated'), receipt, { code: 'MAX_TOKENS' });
  };
  const result = await withUsageRecorder(charge => charges.push(charge), () => processPendingCompanionEvents({
    repository, agentId: AGENT_ID, identity: IDENTITY, generator,
    usageLedgerPath: path.join(os.tmpdir(), 'split-receipt-unused.jsonl') }));
  assert.deepEqual(calls, split ? [[], [1, 2], [1], [2]] : [[], [1]]);
  assert.deepEqual(charges.map(charge => charge.requestId), calls.map((_, index) => `split-${index + 1}`));
  assert.equal(result.messagesArchived, 1);
  assert.equal(result.generationDiagnostics.unresolvedCandidateCount, 1);
  const stored = repository.listMemories(AGENT_ID, { kinds: ['event'] }).items.map(memory => memory.content);
  assert.deepEqual(stored.sort(), (split ? [valid.content, corrected.content] : [valid.content]).sort());
  const task = repository.getMaintenanceTask(AGENT_ID, result.generationDiagnostics.failureReviewTaskId);
  const { candidates: [unresolved], requestFailures } = task.payload.extractionRepair;
  assert.equal(unresolved.index, split ? 2 : 1);
  assert.equal(unresolved.responseFeedback, undefined);
  assert.match(requestFailures.at(-1).reason, /repair output truncated/u);
});

for (const planned of [true, false]) test(`all eight failed drafts reach repair in bounded sub-batches, planned=${planned}`, async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const expected = Array.from({ length: 8 }, (_, index) => generatedEventCandidate({
    title: `Completed checklist step ${index + 1}`,
    content: `User and Companion completed checklist step ${index + 1}.`, sourceRefs: ['M0001'],
  }));
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event({
    content: { text: expected.map(memory => memory.content).join(' ') },
  }) });
  const sizes = [], charges = [];
  let lastPairAttempts = 0;
  const generator = Object.assign(async request => {
    if (request.schemaName !== 'long-term-memory-extraction-repair-v5') {
      return { output: extractionModelFixture({ memories: expected.map(memory => ({ ...memory, confidence: -1 })) }) };
    }
    const ids = JSON.parse(request.input).candidates.map(item => item.candidateIndex);
    sizes.push(ids.length);
    assert.ok(measureModelInputTokens(request) < 24_000);
    const receipt = { model: 'fixture', requestId: `eight-${sizes.length}`, usage: { prompt_tokens: 20, completion_tokens: 5 } };
    if (ids.length > 2) throw Object.assign(new Error('repair output truncated'), receipt, { code: 'MAX_TOKENS' });
    if (ids.includes(7) && ++lastPairAttempts < 3) {
      return { ...receipt, output: extractionModelFixture({ results: ids.map(candidateIndex => ({ candidateIndex,
        status: 'pending', reason: lastPairAttempts === 1 ? 'Find the supporting source.' : 'The source was found. Confirm which part applies.' })) }) };
    }
    return { ...receipt, output: extractionModelFixture({ results: ids.map(candidateIndex => ({ candidateIndex,
      status: 'repaired', memories: [expected[candidateIndex]] })) }) };
  }, planned ? { outputTokenLimit: 900 } : {});
  const result = await withUsageRecorder(charge => charges.push(charge), () => processPendingCompanionEvents({
    repository, agentId: AGENT_ID, identity: IDENTITY, generator, usageLedgerPath: path.join(os.tmpdir(), 'unused-eight-repairs.jsonl'),
  }));
  assert.deepEqual(sizes, planned ? [2, 2, 2, 2, 2, 2] : [8, 4, 2, 6, 3, 1, 5, 2, 3, 1, 2, 2, 2]);
  assert.equal(new Set(charges.map(charge => charge.requestId)).size, sizes.length);
  assert.equal(charges.length, sizes.length);
  assert.equal(result.generationDiagnostics.unresolvedCandidateCount, 0);
  const stored = repository.listMemories(AGENT_ID, { kinds: ['event'] }).items.map(memory => memory.content);
  assert.deepEqual(stored.sort(), expected.map(memory => memory.content).sort());
});

test('extraction repair splits source-only drafts on the full model input budget', async () => {
  const notes = '议程、预算、风险、复核、留档。'.repeat(430);
  const expected = Array.from({ length: 5 }, (_, index) => generatedEventCandidate({
    title: `完成第 ${index + 1} 次核对`, content: `User 和 Companion 完成第 ${index + 1} 次核对，逐项查看记录：${notes}`,
    sourceRefs: ['M0999'],
  }));
  const text = `${expected.map((_, index) => `完成第 ${index + 1} 次核对`).join('。')}。逐项查看记录：${notes}`;
  const requested = [];
  const result = await generateCompanionEventBatch({ events: [event({ content: { text } })], identity: IDENTITY,
    generator: async request => {
      if (request.schemaName !== 'long-term-memory-extraction-repair-v5') {
        return { output: extractionModelFixture({ memories: expected }) };
      }
      const { candidates, sourceMessages } = JSON.parse(request.input);
      assert.equal(sourceMessages.length, 1);
      assert.ok(sourceMessages[0].text.includes(notes));
      assert.ok(candidates.every(candidate => candidate.repairField === 'sourceRefs'));
      assert.ok(measureModelInputTokens(request) + MODEL_TOKEN_BUDGETS.request.templateTokens + 32 + 96 * candidates.length <= 24_000);
      const indices = candidates.map(candidate => candidate.candidateIndex);
      requested.push(indices);
      return { output: { results: indices.map(candidateIndex => ({ candidateIndex, status: 'repaired', sourceRefs: ['M0001'] })) } };
    } });
  assert.ok(requested.length > 1, 'Counting the long drafts, shared original evidence and schema should require more than one request.');
  assert.deepEqual(requested.flat(), [0, 1, 2, 3, 4]);
  assert.deepEqual(result.generation.output.memories.map(memory => memory.title), expected.map(memory => memory.title));
});

test("requeues ordinary extraction failures before archiving raw evidence for review on the third failure", async () => {
  const { database, repository } = repositoryFixture();
  const original = event();
  const { events: [input] } = appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: original });
  const unavailable = "provider unavailable";
  const invalid = { message: "提取模型输出不符合结构化结果。", code: "MEMORY_GENERATION_INVALID_OUTPUT" };
  let attempts = 0;
  const generator = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error(unavailable);
    throw Object.assign(new Error(invalid.message), { code: invalid.code });
  };

  const run = minute => processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator,
    now: new Date(`2026-08-04T02:0${minute}:00.000Z`),
  });
  await assert.rejects(run(5), error => error.message === unavailable && error.code === undefined);
  const first = repository.getInputEvent(AGENT_ID, input.id);
  assert.equal(first.status, "pending");
  assert.equal(first.last_error, unavailable);
  assert.deepEqual(repository.listInputBatches(AGENT_ID).map(batch => batch.status), ["failed"]);

  await assert.rejects(run(6), invalid);
  const history = ({ metadata }) => metadata.suzuMemoryProcessing.failureHistory
    .map(({ attempt, errorCode, errorMessage }) => [attempt, errorCode, errorMessage]);
  const previous = [[1, "", unavailable], [2, invalid.code, invalid.message]];
  const second = repository.getInputEvent(AGENT_ID, input.id);
  assert.equal(second.status, "pending");
  assert.equal(second.metadata.suzuMemoryProcessing.attemptCount, 2);
  assert.deepEqual(history(second), previous);

  const terminal = await run(7);
  assert.equal(terminal.status, "processed");
  assert.equal(attempts, 3);
  assert.equal(terminal.generatedCandidates, 0);
  const archived = repository.getInputEvent(AGENT_ID, input.id);
  assert.equal(archived.status, "archived");
  assert.deepEqual(history(archived), [...previous, [3, invalid.code, invalid.message]]);
  const review = repository.listMaintenanceTasks(AGENT_ID, {
    taskTypes: ["long-term-extraction"],
  })[0];
  assert.equal(review.status, "failed");
  assert.equal(review.review_state, "pending");
  assert.equal(review.attempt_count, 3);
  assert.equal(review.result.failures[0].errorCode, invalid.code);
  const utterances = repository.listMemories(AGENT_ID, { kinds: ["utterance"] });
  assert.deepEqual(utterances.items.map(memory => memory.content), [original.content.text]);
  database.close();
});

test("claims only the caller-scoped pending events for an archive window", async () => {
  const { database, repository } = repositoryFixture();
  const first = appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: event({ eventId: "event-first", occurredAt: "2026-08-04T02:00:00.000Z" }),
  });
  const second = appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: event({ eventId: "event-second", occurredAt: "2026-08-04T03:00:00.000Z" }),
  });
  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    candidateEventIds: second.events.map((item) => item.id),
    memoriesOverride: extractionModelFixture([]),
  });
  assert.equal(result.status, "processed");
  assert.equal(repository.getInputEvent(AGENT_ID, first.events[0].id).status, "pending");
  assert.equal(repository.getInputEvent(AGENT_ID, second.events[0].id).status, "archived");
  database.close();
});

test("archives raw evidence and queues human review after transport retries are exhausted", async () => {
  const { database, repository } = repositoryFixture();
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event() });
  const generator = async () => {
    const error = new Error(
      "记忆处理 API 返回的不是有效响应 JSON（status=200，attempt=3/3）。",
    );
    error.code = "MEMORY_PROVIDER_TRANSPORT_EXHAUSTED";
    error.transportAttempts = 3;
    error.maximumTransportAttempts = 3;
    error.diagnostics = {
      kind: "invalid-response-envelope",
      status: 200,
      contentType: "text/html",
      responseCharacters: 12,
      requestId: "fixture-request",
    };
    throw error;
  };

  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator,
    now: new Date("2026-08-04T02:05:00.000Z"),
  });

  assert.equal(result.status, "processed");
  assert.equal(result.eventsProcessed, 1);
  assert.equal(result.messagesArchived, 1);
  assert.equal(result.generatedCandidates, 0);
  assert.equal(result.generationDiagnostics.degraded, true);
  assert.equal(result.generationDiagnostics.transportAttempts, 3);
  assert.match(result.generationDiagnostics.failureReviewTaskId, /^maintenance-task-/u);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ["pending"] }).total, 0);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ["archived"] }).total, 1);

  const batch = repository.listInputBatches(AGENT_ID)[0];
  assert.equal(batch.status, "completed");
  assert.equal(batch.output.degraded, true);
  assert.equal(batch.output.failureReviewTaskId, result.generationDiagnostics.failureReviewTaskId);
  const review = repository.getMaintenanceTask(
    AGENT_ID,
    result.generationDiagnostics.failureReviewTaskId,
  );
  assert.equal(review.task_type, "long-term-extraction");
  assert.equal(review.status, "failed");
  assert.equal(review.review_state, "pending");
  assert.equal(review.attempt_count, 3);
  assert.equal(review.max_attempts, 3);
  assert.equal(review.failureHistory.length, 1);
  assert.equal(review.failureHistory[0].attempt, 3);
  assert.equal(review.result.failures[0].errorCode, "MEMORY_PROVIDER_TRANSPORT_EXHAUSTED");
  assert.equal(review.payload.memoryIds.length, 1);
  assert.equal(repository.getMemory(review.payload.memoryIds[0]).kind, "utterance");
  assert.equal(result.embeddingIndex.status, "queued");
  const embedding = repository.getMaintenanceTask(AGENT_ID, result.embeddingIndex.taskId);
  assert.equal(embedding.task_type, "memory-embedding");
  assert.deepEqual(embedding.payload.memoryIds, review.payload.memoryIds);
  assert.deepEqual(result.structureProposals, { status: "skipped", reason: "no-new-memories" });

  const next = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator,
  });
  assert.equal(next.status, "skipped");
  assert.equal(next.reason, "no-pending-events");
  database.close();
});

test("reclaims an expired interrupted input batch without allowing its old worker to finish", () => {
  const { database, repository } = repositoryFixture();
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event() });
  const interrupted = repository.claimPendingInputEvents(AGENT_ID, {
    workerId: "worker-interrupted",
    leaseSeconds: 60,
    createdAt: "2026-08-04T02:00:00.000Z",
  });
  assert.equal(interrupted.events.length, 1);

  const beforeExpiry = repository.claimPendingInputEvents(AGENT_ID, {
    workerId: "worker-too-early",
    leaseSeconds: 60,
    createdAt: "2026-08-04T02:00:30.000Z",
  });
  assert.equal(beforeExpiry.batch, null);

  const reclaimed = repository.claimPendingInputEvents(AGENT_ID, {
    workerId: "worker-retry",
    leaseSeconds: 60,
    createdAt: "2026-08-04T02:01:01.000Z",
  });
  assert.equal(reclaimed.events.length, 1);
  assert.notEqual(reclaimed.batch.id, interrupted.batch.id);
  assert.equal(repository.getInputBatch(AGENT_ID, interrupted.batch.id).status, "failed");
  assert.match(
    repository.getInputBatch(AGENT_ID, interrupted.batch.id).error_message,
    /lease expired/u,
  );
  assert.throws(
    () => repository.completeInputBatch(AGENT_ID, interrupted.batch.id, {
      success: true,
      leaseOwner: "worker-interrupted",
      completedAt: "2026-08-04T02:01:02.000Z",
    }),
    (error) => error.code === "INPUT_BATCH_LEASE_LOST",
  );
  repository.completeInputBatch(AGENT_ID, reclaimed.batch.id, {
    success: false,
    leaseOwner: "worker-retry",
    errorMessage: "retry later",
    completedAt: "2026-08-04T02:01:03.000Z",
  });
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ["pending"] }).total, 1);
  database.close();
});

test("returns persisted post-processing tasks from the normal archive turn", async () => {
  const { database, repository } = repositoryFixture();
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event() });
  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    memoriesOverride: extractionModelFixture([generatedEventCandidate({
      sourceRefs: ["M0001"],
      subjectRole: "user",
      subjectName: "User",
      actorRoles: [
        { role: "experiencer", actorRole: "user", actorName: "User", confidence: 1 },
      ],
    })]),
  });
  assert.equal(result.status, "processed");
  assert.equal(result.embeddingIndex.status, "queued");
  assert.deepEqual(
    result.maintenanceTasks.map((task) => `${task.lane}:${task.taskType}`).sort(),
    [
      "embedding:memory-embedding",
      "semantic:structure-proposal",
    ],
  );
  const queuedTasks = repository.listMaintenanceTasks(AGENT_ID, { statuses: ["pending"] });
  const embeddingTask = queuedTasks.find((task) => task.task_type === "memory-embedding");
  const semanticTasks = queuedTasks.filter((task) => task.lane === "semantic");
  assert.equal(result.embeddingIndex.taskId, embeddingTask.id);
  assert.deepEqual(result.maintenanceTasks.map(task => task.id).sort(), queuedTasks.map(task => task.id).sort());
  const utterance = repository.listMemories(AGENT_ID, { statuses: ["active"] }).items
    .find((memory) => memory.kind === "utterance");
  assert.deepEqual(
    new Set(embeddingTask.payload.memoryIds),
    new Set([result.candidateResults[0].memoryId, utterance.id]),
  );
  assert.equal(semanticTasks.every((task) => (
    JSON.stringify(task.payload.memoryIds) === JSON.stringify([result.candidateResults[0].memoryId])
  )), true);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ["archived"] }).total, 1);
  database.close();
});

test("rolls back archival when required follow-up tasks cannot be persisted", async () => {
  const { database, repository } = repositoryFixture();
  const original = event();
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: original });
  const originalEnqueue = repository.enqueueMaintenanceTask.bind(repository);
  repository.enqueueMaintenanceTask = (options) => {
    if (options.taskType === "memory-embedding") {
      throw Object.assign(new Error("queue storage unavailable"), { code: "QUEUE_STORAGE_UNAVAILABLE" });
    }
    return originalEnqueue(options);
  };
  const run = minute => processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    memoriesOverride: extractionModelFixture([generatedEventCandidate({ sourceRefs: ["M0001"] })]),
    now: new Date(`2026-08-04T02:0${minute}:00.000Z`),
  });
  for (const minute of [5, 6, 7]) {
    await assert.rejects(run(minute), { code: "QUEUE_STORAGE_UNAVAILABLE" });
    assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ["pending"] }).total, 1);
    assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ["archived"] }).total, 0);
    assert.deepEqual(repository.listInputBatches(AGENT_ID).map(batch => batch.status), Array(minute - 4).fill("failed"));
    assert.equal(repository.listMemories(AGENT_ID, { statuses: [] }).items.length, 0);
    assert.equal(repository.listMaintenanceTasks(AGENT_ID).length, 0);
  }
  repository.enqueueMaintenanceTask = originalEnqueue;
  const retried = await run(8);
  assert.equal(retried.status, "processed");
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ["archived"] }).total, 1);
  const utterances = repository.listMemories(AGENT_ID, { kinds: ["utterance"] }).items;
  assert.deepEqual(utterances.map(row => row.content), [original.content.text]);
  assert.equal(retried.embeddingIndex.status, "queued");
  const embedding = repository.getMaintenanceTask(AGENT_ID, retried.embeddingIndex.taskId);
  assert.equal(embedding.task_type, "memory-embedding");
  assert.equal(embedding.status, "pending");
  assert.ok(embedding.payload.memoryIds.includes(utterances[0].id));
  database.close();
});

test("preserves inferred beliefs as isolated provisional evidence after analysis fallback", async () => {
  const { database, repository } = repositoryFixture();
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: event({
      actor: { role: "companion", id: AGENT_ID, name: "Companion" },
      content: { text: "我感觉 User 最近可能很喜欢逛科技馆。" },
    }),
  });
  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    memoriesOverride: extractionModelFixture([generatedEventCandidate({
      kind: "belief_state",
      title: "对科技馆的兴趣",
      content: "User 似乎喜欢逛科技馆。",
      subjectRole: "user",
      subjectName: "User",
      actorRoles: [],
      canonicalKey: "preference:museum-visits",
      stateFamily: "belief",
      stateTarget: { objectRole: "world", objectName: "科技馆" },
      stateLabel: "喜欢逛科技馆",
      evidenceMode: "inferred",
      temporalState: "current",
      eventDate: "",
      eventStart: "",
      sourceRefs: ["M0001"],
    })]),
  });
  assert.equal(result.memoriesForReview, 0);
  assert.equal(result.candidateResults[0].status, "analysis_pending");
  assert.equal(repository.listPendingProvisionalMemories(AGENT_ID).length, 0);
  const request = repository.getStateAnalysisRequest(AGENT_ID, result.candidateResults[0].stateAnalysisRequestId);
  assert.equal(request.representation_layer, "inferred");
  const fallback = fallbackStateAnalysisToProvisionalReview({ repository, request, reason: "fixture-analysis-failure" });
  const provisional = repository.listPendingProvisionalMemories(AGENT_ID);
  assert.equal(provisional.length, 1);
  assert.equal(provisional[0].id, fallback.provisional.id);
  assert.equal(provisional[0].layer, "provisional");
  assert.equal(provisional[0].status, "archived");
  assert.equal(provisional[0].metadata.epistemicStatus, "agent_impression");
  assert.equal(repository.listMemories(AGENT_ID, { statuses: ["active"] }).total, 1);
  assert.deepEqual(
    result.maintenanceTasks.map((task) => `${task.lane}:${task.taskType}`),
    ["embedding:memory-embedding"],
  );
  assert.equal(Number(database.prepare(`
    SELECT COUNT(*) AS count FROM memory_edges
    WHERE agent_id = ? AND (from_memory_id = ? OR to_memory_id = ?)
  `).get(AGENT_ID, provisional[0].id, provisional[0].id).count), 0);
  reviseCompanionEvent({ repository, agentId: AGENT_ID, targetEventId: 'event-1', action: 'retract' });
  assert.deepEqual(repository.listPendingProvisionalMemories(AGENT_ID), []);
  assert.equal(repository.getMemory(fallback.provisional.id).status, 'deleted');
  const reviewed = resolveMemoryIngestionReview(repository, { agentId: AGENT_ID, decisionId: fallback.decision.id,
    action: 'accept', candidate: generatedEventCandidate({ subjectRole: 'user', subjectKey: 'user' }) });
  assert.equal(reviewed.status, 'needs-correction');
  assert.deepEqual(reviewed.reasons, ['review-source-unavailable']);
  database.close();
});

test('revising cited input removes its continuity edge while independently supported events remain active', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const texts = ['I booked the kiln inspection.', 'I have a copy of the inspection booking.', 'The inspector finished checking the kiln.'];
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: texts.map((text, index) =>
    event({ eventId: `continuity-source-${index}`, occurredAt: `2026-08-04T02:0${index}:00.000Z`, content: { text } })) });
  const memories = [['M0001', 'M0002'], ['M0003']].map((sourceRefs, index) => generatedEventCandidate({
    content: texts[index ? 2 : 0], title: texts[index ? 2 : 0], eventDate: '', eventStart: '', sourceRefs,
  }));
  const { candidateResults } = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    memoriesOverride: extractionModelFixture(memories) });
  const [booking, inspection] = candidateResults.map(result => result.memoryId);
  const cited = repository.listMemorySources(booking).find(source => source.content === texts[0]);
  const finished = repository.listMemorySources(inspection)[0];
  repository.bindEventContinuity({ agentId: AGENT_ID, memoryId: inspection, candidateId: booking, resolution: 'matched',
    relation: 'completes', evidenceSourceIds: [cited.id, finished.id], rationale: 'The inspection completes the booking.' });
  assert.equal(repository.getMemory(inspection).canonical_key, repository.getMemory(booking).canonical_key);
  reviseCompanionEvent({ repository, agentId: AGENT_ID, targetEventId: 'continuity-source-0', action: 'retract' });
  assert.deepEqual([booking, inspection].map(id => repository.getMemory(id).status), ['active', 'active']);
  assert.notEqual(repository.getMemory(inspection).canonical_key, repository.getMemory(booking).canonical_key);
  assert.equal(repository.findEdge({ agentId: AGENT_ID, fromMemoryId: inspection, toMemoryId: booking, relation: 'same_thread' }), null);
  assert.equal(repository.findEdge({ agentId: AGENT_ID, fromMemoryId: inspection, toMemoryId: booking, relation: 'completes' }), null);
});

test("queues inferred preference candidates for the behavioral specialist", async () => {
  const { database, repository } = repositoryFixture();
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: event({ content: { text: "我最近可能越来越喜欢逛科技馆了。" } }),
  });
  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    memoriesOverride: extractionModelFixture([generatedEventCandidate({
      kind: "preference",
      title: "对科技馆的兴趣",
      content: "User 可能越来越喜欢逛科技馆。",
      subjectRole: "user",
      subjectName: "User",
      actorRoles: [
        { role: "preference_holder", actorRole: "user", actorName: "User", confidence: 0.7 },
      ],
      canonicalKey: "preference:museum-visits",
      stateFamily: "preference",
      stateLabel: "喜欢逛科技馆",
      evidenceMode: "inferred",
      temporalState: "current",
      eventDate: "",
      eventStart: "",
      sourceRefs: ["M0001"],
    })]),
  });
  assert.equal(result.stateAnalysisRequestsQueued, 1);
  assert.equal(result.candidateResults[0].status, "analysis_pending");
  const requests = repository.listStateAnalysisRequests(AGENT_ID, { statuses: ["pending"] });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].representation_layer, "inferred");
  assert.equal(repository.listPendingProvisionalMemories(AGENT_ID).length, 0);
  database.close();
});

test("leaves mixed-world evidence for explicit correction without storing a memory", async () => {
  const { database, repository } = repositoryFixture();
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      event({ content: { text: "我们在关系世界里一起整理记忆。" } }),
      event({
        eventId: "event-physical",
        occurredAt: "2026-08-04T02:02:00.000Z",
        knownAt: "2026-08-04T02:02:00.000Z",
        world: { id: "physical-home", frame: "physical" },
        content: { text: "User 此时坐在物理世界的电脑前。" },
      }),
    ],
  });
  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async () => {
      return {
        output: extractionModelFixture({
          memories: [generatedEventCandidate()],
        }),
        usage: {},
      };
    },
  });

  assert.equal(result.memoriesForReview, 1);
  assert.deepEqual(result.candidateResults[0].reasons, ["mixed-world-evidence-needs-resolution"]);
  assert.equal(repository.listMemories(AGENT_ID, { statuses: [], kinds: ["event"] }).total, 0);
  database.close();
});

test('repair receives its archive window, owner and read-only context', async () => {
  const firstText = '那只狗叫麻糬。';
  const secondText = '我们一起游泳了。';
  const beforeText = '我们正在讲一只狗的故事。';
  const afterText = '随后我们喂了那只狗。';
  const content = 'User 和那只叫麻糬的狗一起游泳了。';
  const source = (id, text) => event({ eventId: id, world: { frame: 'fictional', id: 'story' }, content: { text } });
  const corrected = generatedEventCandidate({ title: content, content, subjectRole: 'user', subjectName: 'User',
    actorRoles: [{ role: 'experiencer', actorRole: 'user', actorName: 'User', confidence: 1 }],
    reality: 'real', eventDate: '', eventStart: '', sourceRefs: ['M0001', 'M0002'] });
  let calls = 0;
  let repairInput;
  let repairText;
  const result = await generateCompanionEventBatch({ identity: IDENTITY,
    events: [{ ...source('name', firstText), knownAt: '2026-08-05T02:00:00Z' }, source('swim', secondText), source('other', 'UNRELATED_WINDOW')],
    archiveWindows: [
      { id: 'story-window', coreEventIds: ['name', 'swim'], previousContextEvents: [{ ...source('before', beforeText), knownAt: '2000-01-01T00:00:00Z', metadata: { sourceTimeKnown: false } }],
        continuationGuidanceEvents: [source('after', afterText)] },
      { id: 'unrelated-window', coreEventIds: ['other'] },
    ], generator: async request => {
      if (++calls === 1) {
        const { importance: _importance, ...invalid } = corrected;
        return { output: extractionModelFixture({ memories: [{ ...invalid, sourceRefs: ['M0002'] }] }) };
      }
      repairInput = JSON.parse(request.input);
      repairText = request.input;
      const ref = repairInput.sourceMessages[1].speaker;
      const [draft] = extractionModelFixture([corrected]);
      return { output: { results: [{ candidateIndex: 0, status: 'repaired', memories: [{
        ...draft, subject: { ref }, actors: [{ role: 'experiencer', person: { ref }, confidence: 1 }],
      }] }] } };
    } });
  const input = repairInput;
  assert.equal(input.memoryOwner, 'P1');
  assert.deepEqual(input.sourceMessages.map(message => message.ref), ['M0001', 'M0002']);
  assert.deepEqual(input.sourceMessages[0].world, { frame: 'fictional', id: 'story' });
  assert.equal(input.sourceMessages[0].knownAt, '2026-08-05T02:00:00Z');
  assert.equal(input.contextWindows[0].previousContextMessages[0].timestamp, 'unknown');
  assert.doesNotMatch(repairText, /2000-01-01/);
  assert.equal(input.contextWindows[0].previousContextMessages[0].text, beforeText);
  assert.equal(input.contextWindows[0].continuationGuidanceMessages[0].text, afterText);
  assert.ok(input.contextWindows.every(window => !Object.hasOwn(window, 'window')));
  assert.ok(input.contextWindows.flatMap(window => [...window.previousContextMessages, ...window.continuationGuidanceMessages]).every(message => !Object.hasOwn(message, 'ref')));
  assert.doesNotMatch(repairText, /UNRELATED_WINDOW/);
  assert.equal(calls, 2);
  assert.deepEqual(result.generation.output.memories[0].sourceRefs, ['M0001', 'M0002']);
  assert.equal(result.generation.output.memories[0].reality, 'fictional');
  assert.ok(result.generation.output.memories[0].subjectEntityId);
  assert.equal(result.generation.metadata.unresolvedCandidateCount, 0);
});


for (const mode of ['complete-table', 'used-entities-only', 'later-retry']) test('candidate repair preserves same-name entity identities: ' + mode, async t => {
  const entities = [{ ref: 'E1', kind: 'place', name: 'Paris', aliases: ['Paris France'] },
    { ref: 'E2', kind: 'place', name: 'Paris', aliases: ['Paris Texas'] }];
  const base = extractionModelFixture({ memories: [generatedEventCandidate({ subjectRole: 'user', subjectName: 'User',
    actorRoles: [], sourceRefs: ['M0001'], eventDate: '', eventStart: '', content: 'User visited Paris in France.' })] }).memories[0];
  const second = { ...base, content: 'User visited Paris in Texas.', sourceRefs: ['M0002'], entityRefs: ['E2'] };
  let calls = 0;
  const generated = await generateCompanionEventBatch({ identity: IDENTITY,
    events: [event({ content: { text: base.content } }), event({ eventId: 'event-2', content: { text: second.content } })],
    archiveWindows: [{ id: 'france', coreEventIds: ['event-1'] }, { id: 'texas', coreEventIds: ['event-2'] }],
    generator: async request => {
      if (++calls === 1) return { output: { entities, memories: [{ ...base, entityRefs: ['E1'] },
        { ...second, category: 'invalid' }] } };
      const input = JSON.parse(request.input);
      assert.deepEqual(input.entities, [entities[0]]);
      assert.deepEqual(input.candidates[0].draft.entities, [entities[1]]);
      assert.equal(input.sourceMessages.length, 1, 'Repair reads the affected window.');
      return { output: { entities: mode === 'complete-table' ? entities : [entities[1]], results: [{ candidateIndex: 1, status: 'repaired', memories: [second] }] } };
    } });
  assert.equal(calls, 2);
  assert.equal(generated.generation.output.memories.length, 2);
  assert.equal(generated.generation.output.memories[0].entityScope, generated.generation.output.memories[1].entityScope);
  const f = repositoryFixture(); t.after(() => f.database.close());
  f.repository.upsertEntity({ id: 'existing-france', agentId: AGENT_ID, kind: 'place', canonicalName: 'Paris', aliases: ['Paris France'] });
  const archive = (memories, offset = 0) => archiveLongTermEvidence({ repository: f.repository, agentId: AGENT_ID, identity: IDENTITY,
    messages: generated.messages, batchId: 'entity-repair', candidateIndexOffset: offset, generatedMemories: memories });
  const rows = generated.generation.output.memories;
  const results = mode === 'later-retry' ? [...archive([rows[0]]).candidateResults, ...archive([rows[1]], 1).candidateResults]
    : archive(rows).candidateResults;
  assert.ok(results.every(item => item.status === 'created'));
  const linked = results.map(item => f.repository.listMemoryEntities(item.memoryId).find(entity => entity.kind === 'place'));
  assert.equal(linked[0].id, 'existing-france', 'A unique existing object may be reused.');
  assert.notEqual(linked[0].id, linked[1].id, 'Another E reference cannot take the entity already bound in this batch.');
  assert.ok(linked[0].aliases.includes('Paris France'));
  assert.ok(linked[1].aliases.includes('Paris Texas'));
  const repeated = archive([rows[1]], 2).candidateResults[0];
  assert.equal(f.repository.listMemoryEntities(repeated.memoryId).find(entity => entity.kind === 'place').id, linked[1].id);
  const stored = f.repository.listIngestionEntityBindings({ agentId: AGENT_ID, batchId: 'entity-repair', entityScopes: [rows[0].entityScope] });
  assert.deepEqual(new Set(stored.map(item => `${item.ref}:${item.entity.id}`)), new Set([`E1:${linked[0].id}`, `E2:${linked[1].id}`]));
});


test('partial repair retains newly declared entity references for remaining candidates', async t => {
  const first = extractionModelFixture({ memories: [generatedEventCandidate({ subjectRole: 'user', subjectName: 'User', actorRoles: [],
    sourceRefs: ['M0001'], content: 'User visited Paris in France.', eventDate: '', eventStart: '' })] }).memories[0];
  const second = { ...first, content: 'User visited Paris in Texas.' };
  let calls = 0, continuationRefs;
  const generated = await generateCompanionEventBatch({ identity: IDENTITY, events: [event({ content: { text: first.content + ' ' + second.content } })],
    generator: async request => {
      if (++calls === 1) return { output: { memories: [first, second].map(row => ({ ...row, category: 'invalid' })) } };
      if (calls === 2) return { output: { entities: [{ ref: 'E1', kind: 'place', name: 'Paris', aliases: ['Paris France'] }],
        results: [{ candidateIndex: 0, status: 'repaired', memories: [{ ...first, entityRefs: ['E1'] }] },
          { candidateIndex: 1, status: 'pending', reason: 'The second location remains to be checked.' }] } };
      continuationRefs = (JSON.parse(request.input).entities || []).map(entity => entity.ref);
      return { output: { entities: [{ ref: 'E2', kind: 'place', name: 'Paris', aliases: ['Paris Texas'] }],
        results: [{ candidateIndex: 1, status: 'repaired', memories: [{ ...second, entityRefs: ['E2'] }] }] } };
    } });
  assert.equal(calls, 3);
  assert.deepEqual(continuationRefs, ['E1'], 'The next repair sees the reference already assigned.');
  const rows = generated.generation.output.memories;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].entityScope, rows[1].entityScope);
  const f = repositoryFixture(); t.after(() => f.database.close());
  const archived = archiveLongTermEvidence({ repository: f.repository, agentId: AGENT_ID, identity: IDENTITY,
    messages: generated.messages, batchId: 'partial-new-entities', generatedMemories: rows });
  const ids = archived.candidateResults.map(item => f.repository.listMemoryEntities(item.memoryId).find(entity => entity.kind === 'place').id);
  assert.equal(ids.length, 2); assert.notEqual(ids[0], ids[1]);
});

for (const sameReply of [false, true]) test(`repair uses the established entities visible in its request: ${sameReply}`, async () => {
  const mira = { ref: 'E1', kind: 'person', name: 'Mira', aliases: [], evidence: { sourceRef: 'M0001', quote: 'Mira approved the rollout' } };
  const noah = { ...mira, name: 'Noah', evidence: { sourceRef: 'M0001', quote: 'Noah booked the room' } };
  const first = { ...extractionModelFixture([generatedEventCandidate({ content: 'Mira approved the rollout.', sourceRefs: ['M0001'] })])[0], entityRefs: ['E1'] };
  const second = { ...first, content: sameReply ? 'Noah booked the room.' : 'Mira booked the room.' };
  const withInvalidConfidence = memory => ({ ...memory, confidence: -1 });
  const repaired = (candidateIndex, memory) => ({ candidateIndex, status: 'repaired', memories: [memory] });
  let calls = 0;
  const result = await generateCompanionEventBatch({ identity: IDENTITY,
    events: [event({ content: { text: `${first.content} ${second.content}` } })], generator: async request => {
      if (++calls === 1) return { output: { entities: [noah], memories: [first, second].map(withInvalidConfidence) } };
      if (calls === 2) return { output: { entities: [mira], results: [
        repaired(0, sameReply ? withInvalidConfidence(first) : first), { candidateIndex: 1, status: 'pending', reason: 'Check the booking.' },
      ] } };
      const input = JSON.parse(request.input);
      if (calls === 3) {
        assert.deepEqual(input.entities || [], sameReply ? [] : [mira]);
        assert.deepEqual(input.candidates.at(-1).draft.entities, [noah]);
        return { output: { results: sameReply ? [repaired(0, first), repaired(1, second)] : [repaired(1, second)] } };
      }
      assert.ok(sameReply, 'The confirmed binding was already available to the previous request.');
      assert.match(input.candidates[0].validationError, /E1 is bound to Mira/u);
      return { output: { entities: [{ ...noah, ref: 'E2' }], results: [repaired(1, { ...second, entityRefs: ['E2'] })] } };
    } });
  assert.equal(calls, sameReply ? 4 : 3);
  assert.equal(result.generation.metadata.unresolvedCandidateCount, 0);
  assert.deepEqual(result.generation.output.memories.map(memory => memory.entityMentions[0].name), ['Mira', sameReply ? 'Noah' : 'Mira']);
});


test('repair preserves accepted entity types and keeps earlier successful memories when a later reference conflicts', async t => {
  const first = extractionModelFixture({ memories: [generatedEventCandidate({ subjectRole: 'user', subjectName: 'User', actorRoles: [],
    sourceRefs: ['M0001'], eventDate: '', eventStart: '', content: 'User visited Paris.' })] }).memories[0];
  const second = { ...first, content: 'User met Mira.' };
  const paris = { ref: 'E1', kind: 'place', name: 'Paris', aliases: [] };
  let calls = 0, finalInput;
  const generated = await generateCompanionEventBatch({ identity: IDENTITY, events: [event({ content: { text: first.content + ' ' + second.content } })],
    generator: async request => {
      if (++calls === 1) return { output: { memories: [first, second].map(memory => ({ ...memory, category: 'invalid' })) } };
      if (calls === 2) return { output: { entities: [paris], results: [
        { candidateIndex: 0, status: 'repaired', memories: [{ ...first, entityRefs: ['E1'] }] },
        { candidateIndex: 1, status: 'pending', reason: 'Check the person.' }] } };
      if (calls === 3) return { output: { entities: [{ ref: 'E1', kind: 'person', name: 'Mira', aliases: [] }],
        results: [{ candidateIndex: 1, status: 'repaired', memories: [{ ...second, entityRefs: ['E1'] }] }] } };
      finalInput = JSON.parse(request.input);
      return { output: { entities: [{ ref: 'E2', kind: 'person', name: 'Mira', aliases: [] }],
        results: [{ candidateIndex: 1, status: 'repaired', memories: [{ ...second, entityRefs: ['E2'] }] }] } };
    } });
  assert.equal(calls, 4);
  assert.equal(finalInput.entities[0].kind, 'place');
  assert.match(finalInput.candidates[0].validationError, /E1.*place/);
  assert.equal(finalInput.candidates[0].draft.entities[0].kind, 'person', 'The conflicting attempt stays visible without changing the established binding.');
  assert.deepEqual(finalInput.candidates[0].draft.memories[0].entityRefs, ['E1']);
  assert.deepEqual(generated.generation.output.memories.map(memory => memory.content), [first.content, second.content]);
  const f = repositoryFixture(); t.after(() => f.database.close());
  const archived = archiveLongTermEvidence({ repository: f.repository, agentId: AGENT_ID, identity: IDENTITY, messages: generated.messages,
    batchId: 'repair-conflicting-types', generatedMemories: generated.generation.output.memories });
  assert.equal(archived.memoriesStored, 2);
  const named = archived.candidateResults.map(item => f.repository.listMemoryEntities(item.memoryId).find(entity => ['Paris', 'Mira'].includes(entity.canonical_name)));
  assert.deepEqual(named.map(entity => entity.kind), ['place', 'person']);
  assert.notEqual(named[0].id, named[1].id);
});

test('repair isolates an attempt to rename an established entity and stores independent split entries', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const mira = { ref: 'E1', kind: 'person', name: 'Mira', aliases: [],
    evidence: { sourceRef: 'M0001', quote: 'Mira approved the rollout' } };
  const noah = { ref: 'E2', kind: 'person', name: 'Noah', aliases: [] };
  const first = { ...extractionModelFixture([generatedEventCandidate({ content: 'Mira approved the rollout.', sourceRefs: ['M0001'] })])[0], entityRefs: ['E1'] };
  const second = { ...extractionModelFixture([generatedEventCandidate({ content: 'Noah booked the room.', sourceRefs: ['M0001'] })])[0], entityRefs: ['E2'] };
  const third = { ...first, title: 'Rollout moved to a new venue', content: 'User moved the rollout to a new venue.', entityRefs: [] };
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: event({
    content: { text: [first, second, third].map(memory => memory.content).join(' ') },
  }) });
  let calls = 0;
  const result = await processPendingCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY,
    generator: async request => {
      if (++calls === 1) return { output: { entities: [mira], memories: [first, { ...second, entityRefs: [], confidence: -1 }] } };
      if (calls === 2) return { output: { entities: [{ ...noah, ref: 'E1' }],
        results: [{ candidateIndex: 1, status: 'repaired', memories: [{ ...second, entityRefs: ['E1'] }, third] }] } };
      const input = JSON.parse(request.input);
      assert.deepEqual(input.entities, [mira]);
      assert.match(input.candidates[0].validationError, /E1 is bound to Mira/u);
      assert.deepEqual(input.candidates[0].draft.memories.map(memory => memory.content), [second.content]);
      return { output: { entities: [noah], results: [{ candidateIndex: 1, status: 'repaired', memories: [second] }] } };
    } });
  assert.equal(calls, 3);
  assert.equal(result.memoriesStored, 3);
  const entities = result.candidateResults.flatMap(row => repository.listMemoryEntities(row.memoryId)
    .filter(entity => ['Mira', 'Noah'].includes(entity.canonical_name)));
  assert.deepEqual(entities.map(entity => entity.canonical_name), ['Mira', 'Noah']);
  assert.notEqual(entities[0].id, entities[1].id);
  assert.deepEqual(entities[0].aliases, []);
});

test('evidence-only repairDraftForModel and resumeSavedDrafts handle both flat and legacy classification drafts', async () => {
  const messages = [{ id: 'm1', memoryRef: 'M0001', role: 'user', speaker: 'User', timestamp: '2026-08-04T09:00:00Z', text: 'Rain makes me calm.' }];
  const baseMemory = {
    title: 'Rain calm', content: 'Rain makes ⟦P2⟧ calm.', subject: { ref: 'P2' }, actors: [],
    reality: 'real', evidenceMode: 'explicit', temporalState: 'current', revisionAction: null,
    time: null, confidence: 0.9, importance: 0.5, sourceRefs: ['M9999'],
  };
  const flatDraft = { ...baseMemory, category: 'affective_association', key: 'rain', label: 'Rain calm', target: { world: 'rain' } };
  const legacyDraft = { ...baseMemory, classification: { category: 'affective_association', key: 'rain', label: 'Rain calm', target: { trigger: { world: 'rain' } } } };

  for (const [draftMemory, resumeSavedDrafts] of [[flatDraft, false], [legacyDraft, true]]) {
    let seenDraft;
    const repaired = await repairExtractionCandidates({
      resumeSavedDrafts,
      state: {
        messages,
        participants: [
          { actorRole: 'agent', actorKey: AGENT_ID, name: 'Companion', aliases: [] },
          { actorRole: 'user', actorKey: 'user', name: 'User', aliases: [] },
        ],
        candidates: [{ index: 0, repairField: 'sourceRefs', evidenceSourceRefs: ['M0001'],
          reason: 'sourceRefs cites unavailable messages: M9999.', draft: { memories: [draftMemory] } }],
      },
      generator: async request => {
        seenDraft = JSON.parse(request.input).candidates[0].draft.memories[0];
        return { output: { results: [{ candidateIndex: 0, status: 'repaired', sourceRefs: ['M0001'] }] } };
      },
    });
    assert.equal(seenDraft.category, 'affective_association');
    assert.equal(Object.hasOwn(seenDraft, 'classification'), false);
    assert.equal(repaired.memories.length, 1);
    assert.deepEqual(repaired.memories[0].stateTarget, { triggerRole: 'world', triggerName: 'rain', triggerKey: '', triggerIdentityStatus: 'scope' });
  }

  let generatorCalls = 0;
  const resumed = await repairExtractionCandidates({
    resumeSavedDrafts: true,
    state: {
      messages,
      participants: [
        { actorRole: 'agent', actorKey: AGENT_ID, name: 'Companion', aliases: [] },
        { actorRole: 'user', actorKey: 'user', name: 'User', aliases: [] },
      ],
      candidates: [{ index: 0, evidenceSourceRefs: ['M0001'], reason: 'legacy draft',
        draft: { memories: [{ ...legacyDraft, sourceRefs: ['M0001'] }] } }],
    },
    generator: async () => { generatorCalls++; return { output: { results: [] } }; },
  });
  assert.equal(generatorCalls, 0);
  assert.equal(resumed.memories.length, 1);
  assert.deepEqual(resumed.memories[0].stateTarget, { triggerRole: 'world', triggerName: 'rain', triggerKey: '', triggerIdentityStatus: 'scope' });
});

test('repairExtractionCandidates recovers candidates when repair-v5 echoes type:json_object and nests entities inside results[i]', async () => {
  const messages = [{
    id: 'm1', memoryRef: 'M0001', role: 'user', speaker: 'User',
    timestamp: '2026-08-04T09:00:00Z', text: '今天在楼下遇到扫地阿姨，她夸我家猫很可爱。',
  }];
  const brokenDraft = {
    category: 'event', title: '扫地阿姨夸猫', content: '扫地阿姨夸⟦P2⟧家猫很可爱。',
    subject: { ref: 'E1' }, actors: [], reality: 'real', evidenceMode: 'explicit',
    temporalState: 'completed', revisionAction: 'add', time: null,
    confidence: 0.9, importance: 0.5, sourceRefs: ['M0001'],
  };
  let calls = 0;
  const repaired = await repairExtractionCandidates({
    state: {
      messages,
      participants: [
        { actorRole: 'agent', actorKey: AGENT_ID, name: 'Companion', aliases: [] },
        { actorRole: 'user', actorKey: 'user', name: 'User', aliases: [] },
      ],
      candidates: [{
        index: 27, evidenceSourceRefs: ['M0001'],
        reason: 'E1 缺少实体声明。', draft: { memories: [brokenDraft] },
      }],
    },
    generator: async () => {
      calls++;
      return {
        output: {
          type: 'json_object',
          results: [{
            candidateIndex: 27,
            status: 'repaired',
            entities: [{ ref: 'E1', kind: 'person', name: '扫地阿姨', aliases: [], evidence: { sourceRef: 'M0001', quote: '扫地阿姨' } }],
            memories: [brokenDraft],
          }],
        },
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(repaired.state, null);
  assert.equal(repaired.memories.length, 1);
  assert.equal(repaired.memories[0].subjectName, '扫地阿姨');
});

test('B06: selectReplyChunk waits instead of skipping an earlier processing chunk in the same session', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const scope = { hostId: 'codex', sessionId: 'chunk-order-session' };
  const mkEvent = (id, role, text, occurredAt) => ({
    protocolVersion: 1,
    eventId: id,
    spaceId: AGENT_ID,
    eventType: 'conversation.turn',
    occurredAt,
    knownAt: occurredAt,
    recordedAt: occurredAt,
    actor: role === 'user'
      ? { id: IDENTITY.primaryUserId, role: 'user', name: IDENTITY.primaryUserName }
      : { id: IDENTITY.companionId, role: 'companion', name: IDENTITY.companionName },
    content: { text },
    source: { kind: 'chat-host', locator: `host://codex/${id}` },
    metadata: { host: { id: scope.hostId, sessionId: scope.sessionId, turnId: id.slice(0, 6), role } },
  });
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    events: [
      mkEvent('turn-1-u', 'user', '第一轮消息。', '2026-08-05T01:00:00.000Z'),
      mkEvent('turn-1-a', 'companion', '第一轮回复。', '2026-08-05T01:00:01.000Z'),
      mkEvent('turn-2-u', 'user', '第二轮消息。', '2026-08-05T01:01:00.000Z'),
      mkEvent('turn-2-a', 'companion', '第二轮回复。', '2026-08-05T01:01:01.000Z'),
    ],
  });
  // Claim turn-1 as processing (simulating another in-flight worker).
  const firstClaim = repository.claimPendingInputEvents(AGENT_ID, {
    maximumEvents: 2,
    leaseSeconds: 600,
    createdAt: '2026-08-05T01:02:00.000Z',
  });
  assert.equal(firstClaim.events.length, 2);

  let generatorCalled = false;
  const second = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    chunkPolicy: { ...scope, maximumCoreMessages: 2, flush: true },
    generator: async () => { generatorCalled = true; return { output: { memories: [] } }; },
    now: '2026-08-05T01:02:05.000Z',
  });
  assert.equal(generatorCalled, false);
  assert.equal(second.status, 'waiting');
  assert.equal(second.reason, 'processing-preceding-events');
  assert.equal(second.eventsProcessed, 0);
});

test('B08: extraction repair receives intact title, content, and offending ⟦P99⟧ token when initial draft has unassigned person ref', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const events = [
    event({
      id: 'evt-b08-1',
      external_id: 'evt-b08-1',
      occurred_at: '2026-08-05T09:00:00.000Z',
      known_at: '2026-08-05T09:00:00.000Z',
      content: { text: '小陈刚发消息说周三的项目会改到周四下午三点。' },
    }),
  ];
  let repairSeenMemory = null;
  let userRef = 'P2';
  let calls = 0;
  const result = await generateCompanionEventBatch({
    events,
    identity: { ...IDENTITY, agentId: AGENT_ID, personRepository: repository },
    generator: async request => {
      calls += 1;
      if (calls === 1) {
        const model = request.extractionContext.personModel;
        const user = request.extractionContext.participants.find(p => p.actorRole === 'user');
        userRef = model.reference(user);
        return {
          output: {
            memories: [{
              category: 'event',
              title: `⟦${userRef}⟧转述⟦P99⟧改期通知`,
              content: `⟦${userRef}⟧说⟦P99⟧把周三的项目会改到了周四下午三点。`,
              subject: { ref: userRef },
              actors: [],
              reality: 'real',
              evidenceMode: 'explicit',
              temporalState: 'planned',
              revisionAction: 'add',
              time: null,
              confidence: 0.9,
              importance: 0.7,
              sourceRefs: ['M0001'],
            }],
          },
        };
      }
      const payload = JSON.parse(request.input);
      repairSeenMemory = payload.candidates[0].draft.memories[0];
      return {
        output: {
          entities: [{ ref: 'E1', kind: 'person', name: '小陈', aliases: [], evidence: { sourceRef: 'M0001', quote: '小陈' } }],
          results: [{
            candidateIndex: 0,
            status: 'repaired',
            memories: [{
              category: 'event',
              title: `⟦${userRef}⟧转述⟦E1⟧改期通知`,
              content: `⟦${userRef}⟧说⟦E1⟧把周三的项目会改到了周四下午三点。`,
              subject: { ref: userRef },
              actors: [{ role: 'participant', person: { ref: 'E1' }, confidence: 0.9 }],
              entityRefs: ['E1'],
              reality: 'real',
              evidenceMode: 'explicit',
              temporalState: 'planned',
              revisionAction: 'add',
              time: null,
              confidence: 0.9,
              importance: 0.7,
              sourceRefs: ['M0001'],
            }],
          }],
        },
      };
    },
  });
  assert.equal(calls, 2);
  assert.ok(repairSeenMemory, 'repair request should be issued');
  assert.equal(repairSeenMemory.title, `⟦${userRef}⟧转述⟦P99⟧改期通知`);
  assert.equal(repairSeenMemory.content, `⟦${userRef}⟧说⟦P99⟧把周三的项目会改到了周四下午三点。`);
  assert.equal(result.generation.output.memories.length, 1);
  assert.match(result.generation.output.memories[0].content, /小陈.*周四下午三点/u);
});

test('B11: archive failure rawEvidenceFallback preserves non-Shanghai timeZone', async t => {
  const tz = 'America/Los_Angeles';
  const occurredAt = '2026-08-05T02:30:00.000Z';
  const mkTurn = id => ({
    protocolVersion: 1,
    eventId: id,
    spaceId: AGENT_ID,
    eventType: 'conversation.turn',
    occurredAt,
    knownAt: occurredAt,
    recordedAt: occurredAt,
    actor: { id: IDENTITY.primaryUserId, role: 'user', name: IDENTITY.primaryUserName },
    content: { text: '今晚九点半去机场接人。' },
    source: { kind: 'chat-host', locator: `host://b11/${id}` },
    metadata: {},
  });

  // Reference 1: generation-stage exhaustion fallback (already forwards timeZone).
  const genFixture = repositoryFixture();
  t.after(() => genFixture.database.close());
  appendCompanionEvents({ repository: genFixture.repository, agentId: AGENT_ID, events: [mkTurn('b11-gen')] });
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(() => processPendingCompanionEvents({
      repository: genFixture.repository,
      agentId: AGENT_ID,
      identity: IDENTITY,
      timeZone: tz,
      generator: async () => { throw new Error('generation failed'); },
      now: occurredAt,
    }), /generation failed/u);
  }
  const genFallback = await processPendingCompanionEvents({
    repository: genFixture.repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    timeZone: tz,
    generator: async () => { throw new Error('generation failed'); },
    now: occurredAt,
  });
  assert.equal(genFallback.generationDiagnostics.degraded, true);
  const genFallbackPromptChars = genFallback.promptCharacters;

  // Compare against Asia/Shanghai fallback prompt length for the same UTC timestamp.
  const shanghaiBatch = await generateCompanionEventBatch({
    events: genFixture.repository.listInputEvents(AGENT_ID, { statuses: ['archived'], limit: 10 }).items,
    identity: { ...IDENTITY, agentId: AGENT_ID, personRepository: genFixture.repository },
    memoriesOverride: [],
    timeZone: 'Asia/Shanghai',
  });
  const shanghaiFallbackPromptChars = shanghaiBatch.input.length;
  assert.notEqual(genFallbackPromptChars, shanghaiFallbackPromptChars);

  // Test target: archive-stage exhaustion fallback must also forward timeZone.
  const archFixture = repositoryFixture();
  t.after(() => archFixture.database.close());
  appendCompanionEvents({ repository: archFixture.repository, agentId: AGENT_ID, events: [mkTurn('b11-arch')] });
  const originalUpsertMemory = archFixture.repository.upsertMemory.bind(archFixture.repository);
  archFixture.repository.upsertMemory = input => {
    if (input.kind !== 'utterance') throw new Error('simulated archive failure');
    return originalUpsertMemory(input);
  };
  const eventMemory = {
    category: 'event',
    title: '去机场接人',
    content: '⟦P2⟧今晚九点半去机场接人。',
    subject: { ref: 'P2' },
    actors: [],
    reality: 'real',
    evidenceMode: 'explicit',
    temporalState: 'planned',
    revisionAction: 'add',
    time: null,
    confidence: 0.9,
    importance: 0.6,
    sourceRefs: ['M0001'],
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(() => processPendingCompanionEvents({
      repository: archFixture.repository,
      agentId: AGENT_ID,
      identity: IDENTITY,
      timeZone: tz,
      memoriesOverride: [eventMemory],
      now: occurredAt,
    }), /simulated archive failure/u);
  }
  const archFallback = await processPendingCompanionEvents({
    repository: archFixture.repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    timeZone: tz,
    memoriesOverride: [eventMemory],
    now: occurredAt,
  });
  assert.equal(archFallback.status, 'processed');
  assert.equal(archFallback.generationDiagnostics.degraded, true);
  assert.equal(archFallback.messagesArchived, 1);
  assert.equal(archFallback.promptCharacters, genFallbackPromptChars);
  assert.notEqual(archFallback.promptCharacters, shanghaiFallbackPromptChars);
});

test('truncated initial extraction throws MAX_TOKENS and auto-splits the batch in half', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());
  const texts = ['独立长信0', '独立长信1', '独立长信2', '独立长信3'];
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: texts.map((text, index) => event({
      eventId: `trunc-empty-${index}`,
      occurredAt: `2026-08-04T03:0${index}:00.000Z`,
      content: { text },
    })),
  });

  // Direct call: outputTruncated must throw MAX_TOKENS retaining receipt fields and never set allowPartialOutput.
  const pendingEvents = repository.listInputEvents(AGENT_ID, { statuses: ['pending'], limit: 10 }).items;
  await assert.rejects(
    generateCompanionEventBatch({
      events: pendingEvents,
      identity: { ...IDENTITY, agentId: AGENT_ID, personRepository: repository },
      generator: async request => {
        assert.equal(Object.hasOwn(request, 'allowPartialOutput'), false);
        return {
          output: { entities: [{ ref: 'E1', kind: 'place', name: '旧书店', aliases: [] }] },
          usage: { prompt_tokens: 120, completion_tokens: 400 },
          model: 'fixture-model',
          requestId: 'trunc-zero-req',
          durationMs: 321,
          metadata: { provider: 'fixture', outputTruncated: true },
        };
      },
    }),
    error => error.code === 'MAX_TOKENS'
      && error.requestId === 'trunc-zero-req'
      && error.model === 'fixture-model'
      && error.durationMs === 321
      && error.usage?.completion_tokens === 400
      && error.metadata?.outputTruncated === true,
  );

  // End-to-end through createOpenAiCompatibleStructuredGenerator + processPendingCompanionEvents:
  // a 4-message batch truncated right after entities must trigger MAX_TOKENS -> 2+2 half-split.
  const batchSizes = [];
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://example.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      const userContent = payload.messages[1].content;
      const sources = [...userContent.matchAll(/^\[(M\d{4})\].*?(独立长信\d)/gmu)];
      batchSizes.push(sources.length);
      if (sources.length > 2) {
        const entitiesOnlyTruncated = '{"entities":[{"ref":"E1","kind":"place","name":"旧书店","aliases":[]}],"memories":[{"category":"event","title":"cut';
        return Response.json({
          id: 'trunc-entities-only',
          model: 'fixture',
          usage: { prompt_tokens: 150, completion_tokens: 800 },
          choices: [{ finish_reason: 'length', message: { content: entitiesOnlyTruncated } }],
        });
      }
      const memories = extractionModelFixture(sources.map(([, ref, text]) => generatedEventCandidate({
        title: text,
        content: text,
        subjectRole: 'user',
        subjectName: 'User',
        actorRoles: [{ role: 'experiencer', actorRole: 'user', actorName: 'User', confidence: 1 }],
        sourceRefs: [ref],
      })));
      return Response.json({
        id: `split-ok-${batchSizes.length}`,
        model: 'fixture',
        usage: { prompt_tokens: 80, completion_tokens: 120 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ memories }) } }],
      });
    },
  });

  for (let pass = 0; pass < 2; pass++) {
    const result = await processPendingCompanionEvents({
      repository,
      agentId: AGENT_ID,
      identity: IDENTITY,
      generator,
      now: new Date(`2026-08-04T03:1${pass}:00.000Z`),
    });
    assert.equal(result.status, 'processed');
    assert.equal(result.generationDiagnostics.degraded, false);
  }
  assert.deepEqual(batchSizes, [4, 2, 2]);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['archived'] }).total, 4);
  assert.equal(repository.listMaintenanceTasks(AGENT_ID, { taskTypes: ['long-term-extraction'] }).length, 0);
  const stored = repository.listMemories(AGENT_ID, { kinds: ['event'], limit: 20 }).items.map(item => item.content).sort();
  assert.deepEqual(stored, texts);
});

test('initial extraction omitting evidenceMode defaults to explicit end-to-end with zero repair-v5 calls', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);

  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      event({
        eventId: 'omit-em-1',
        occurredAt: '2026-08-04T04:00:00.000Z',
        content: { text: '今天和朋友去了博物馆，顺便买了展册。' },
      }),
    ],
  });

  const seenSchemas = [];
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://example.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      seenSchemas.push(payload.messages[0].content.includes('validationError')
        ? 'long-term-memory-extraction-repair-v5'
        : 'long-term-memory-extraction-v4');
      return Response.json({
        id: 'omit-em-ok',
        model: 'fixture',
        usage: { prompt_tokens: 90, completion_tokens: 60 },
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              memories: [
                {
                  category: 'event',
                  subject: { ref: 'P2' },
                  evidence: ['M0001'],
                  title: '参观博物馆',
                  content: '⟦P2⟧去了博物馆并买了展册。',
                  temporalState: 'completed',
                  confidence: 0.9,
                  importance: 0.6,
                },
                {
                  category: 'event',
                  subject: { ref: 'P2' },
                  evidence: ['M0001'],
                  title: '购买展册',
                  content: '⟦P2⟧在博物馆买了展册。',
                  evidenceMode: null,
                  temporalState: 'completed',
                  confidence: 0.85,
                  importance: 0.5,
                },
              ],
            }),
          },
        }],
      });
    },
  });

  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator,
    now: new Date('2026-08-04T04:05:00.000Z'),
  });
  assert.equal(result.status, 'processed');
  assert.deepEqual(seenSchemas, ['long-term-memory-extraction-v4']);
  assert.equal(result.generationDiagnostics.degraded, false);
  assert.equal(result.generationDiagnostics.repaired, false);
  assert.equal(result.generationDiagnostics.repairAttempts, 0);
  assert.equal(result.memoriesStored, 2);
  const stored = repository.listMemories(AGENT_ID, { kinds: ['event'], limit: 10 }).items;
  assert.equal(stored.length, 2);
  assert.ok(stored.every(memory => memory.evidence_mode === 'explicit'));
});
