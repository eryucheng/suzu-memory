import { stateJudgmentFixture } from '../../analysis/test/state-judgment-fixture.mjs';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { extractionModelFixture } from '../../../test/support/extraction-fixtures.mjs';
import { modelOutputContract, modelOutputFields } from '../../../test/support/model-output-fields.mjs';
import assert from "node:assert/strict";
import { processStateAnalysisRequest } from "@suzu-memory/analysis";
import { retrieveMemories } from "@suzu-memory/retriever";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateMemoryTaskOutput } from '@suzu-memory/service';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';

import {
  MemoryRepository,
  openMemoryDatabase,
  REALITY_STATES,
} from "@suzu-memory/core";
import {
  LONG_TERM_EXTRACTION_SCHEMA,
  extractionRepairModelSchema,
  archiveLongTermEvidence,
  fallbackStateAnalysisToProvisionalReview,
  buildLongTermExtractionInput,
  buildLongTermExtractionRequest,
  loadLongTermExtractionSystemPrompt,
  collectExtractionActors, createExtractionPersonModel, extractionEntityReferences, mapExtractionDraft,
  detectExtractionLanguage, detectExtractionPersonReviewClues, decodeLongTermExtractionOutput,
  inspectDecodedLongTermExtraction,
  inspectGeneratedLongTermExtraction,
  parseGeneratedLongTermExtraction,
  normalizeGeneratedLongTermExtraction,
  resolveExtractionParticipant,
  resolveExtractionActor,
  resolveExtractedCandidateIdentity,
} from "../src/index.mjs";

function temporaryDatabase() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "suzu-extraction-"));
  const databasePath = path.join(root, "memory.db");
  const database = openMemoryDatabase(databasePath);
  return { root, database, repository: new MemoryRepository(database) };
}

const dialogueOwner = 'dialogue-owner';
const dialogueIdentity = { companionId: dialogueOwner, companionName: 'Suzu', primaryUserId: 'lin', primaryUserName: 'Lin' };

function archiveDialogueTurn(repository, batchId, fields) {
  return archiveLongTermEvidence({ repository, agentId: dialogueOwner, batchId, identity: dialogueIdentity,
    messages: [{ worldId: 'room', worldFrame: 'physical', ...fields }], generatedMemories: [],
    recordedAt: '2026-10-12T12:00:00Z' }).utteranceMemoryIds[0];
}

test('separate extraction calls archive their P1 as distinct stable entities', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'reference-scope';
  const saved = [];
  for (const [index, name] of ['协作者甲', '协作者乙'].entries()) {
    const companionId = 'actor-' + index;
    const identity = { agentId, companionId, companionName: name, primaryUserId: 'reader' };
    const source = '我记下了 P2-Max、P20 和 ⟦P1⟧。';
    const built = buildLongTermExtractionInput({ identity, repository, messages: [{ id: companionId,
      role: 'assistant', speaker: name, text: source, timestamp: '2026-10-10T08:00:00Z' }] });
    assert.equal(built.personModel.people.P1[1], name);
    const draft = { classification: { category: 'event' }, subject: { ref: 'P1' }, actors: [],
      title: '⟦P1⟧记下型号', content: '⟦P1⟧记下了 P2-Max、P20 和 \\⟦P1\\⟧。', reality: 'real',
      evidenceMode: 'explicit', temporalState: 'historical', revisionAction: 'add', confidence: 1, importance: .7, sourceRefs: ['M0001'] };
    const generated = normalizeGeneratedLongTermExtraction({ memories: [draft] }, built);
    const report = archiveLongTermEvidence({ repository, agentId, identity, batchId: companionId, messages: built.messages,
      generatedMemories: generated.memories, recordedAt: '2026-10-10T08:00:00Z' });
    const result = report.candidateResults[0];
    assert.equal(result.status, 'created');
    const actor = repository.getActorEntityBinding({ agentId, actorRole: 'agent', actorKey: companionId });
    const memory = repository.getMemory(result.memoryId);
    assert.equal(memory.content, '助手记下了 P2-Max、P20 和 ⟦P1⟧。');
    assert.equal(repository.listMemorySources(memory.id)[0].content, source);
    assert.deepEqual(repository.listMemoryPersonSpans(memory.id).content.map(span => span.entity_id), [actor.entity_id]);
    const decision = repository.getIngestionDecisionByBatchCandidate(agentId, companionId, 0);
    assert.ok(decision.candidate.metadata.actorIdentity.participants.every(item => item.ref === undefined));
    assert.equal(decision.candidate.subjectEntityId, actor.entity_id);
    saved.push(actor.entity_id);
  }
  assert.notEqual(...saved);
});

test('fictional conversations archive and recall the same host actors within each world', async () => {
  const root = createTestDirectory(path.join(os.tmpdir(), 'suzu-story-archive-'));
  const database = closeAfterTests(openMemoryDatabase(path.join(root, 'memory.db')));
  const repository = new MemoryRepository(database);
  const agentId = 'story-archive';
  const identity = { agentId, companionId: 'melanie', companionName: 'Melanie', primaryUserId: 'caroline', primaryUserName: 'Caroline' };
  const save = (id, worldId, worldFrame, activity, reality) => {
    const built = buildLongTermExtractionInput({ repository, identity, messages: [{ id, worldId, worldFrame,
      role: 'user', speaker: 'Caroline', text: `Melanie and I ${activity}.`, timestamp: '2026-10-10T08:00:00Z' }] });
    const refs = new Map(Object.entries(built.personModel.people).map(([ref, [, name]]) => [name, ref]));
    const [user, companion] = [refs.get('Caroline'), refs.get('Melanie')];
    const draft = { classification: { category: 'event' }, subject: { ref: user },
      actors: [{ role: 'participant', person: { ref: companion } }], title: activity,
      content: `⟦${user}⟧ and ⟦${companion}⟧ ${activity}.`, ...(reality !== undefined && { reality }),
      evidenceMode: 'explicit', temporalState: 'historical', revisionAction: 'add', confidence: 1, importance: .7,
      sourceRefs: [built.messages[0].memoryRef] };
    const expectedReality = worldFrame === 'relational' ? 'real' : 'fictional';
    const { memories } = normalizeGeneratedLongTermExtraction({ memories: [draft] }, built);
    assert.equal(memories[0].reality, expectedReality);
    const archived = archiveLongTermEvidence({ repository, agentId, identity, batchId: id, messages: built.messages,
      generatedMemories: memories, recordedAt: '2026-10-10T08:01:00Z' });
    assert.equal(archived.memoriesStored, 1);
    const memoryId = archived.candidateResults[0].memoryId;
    const stored = repository.getMemory(memoryId);
    assert.equal(stored.subject_key, 'caroline');
    assert.deepEqual([stored.reality, stored.world_id, stored.world_frame], [expectedReality, worldId, worldFrame]);
    assert.equal(repository.listMemorySources(memoryId)[0].content, `Melanie and I ${activity}.`);
    return { memoryId, people: repository.listMemoryPersonSpans(memoryId).content.map(span => span.entity_id) };
  };
  const ordinary = save('ordinary', 'home', 'relational', 'visited the orchard');
  const story = save('first', 'lake', 'fictional', 'lit a blue lantern', 'real');
  const other = save('other', 'garden', 'fictional', 'lit a red lantern');
  const later = save('later', 'lake', 'fictional', 'sailed across the lake', null);
  assert.deepEqual(later.people, story.people);
  assert.equal(new Set([...ordinary.people, ...story.people, ...other.people]).size, 6);
  database.close();

  const recall = await retrieveMemories({ databasePath: path.join(root, 'memory.db'), agentId, query: 'Caroline blue lantern',
    world: { id: 'lake', frame: 'fictional' }, now: '2026-10-10T09:00:00Z' });
  assert.ok(recall.records.some(record => record.memoryId === story.memoryId));
  assert.ok(recall.records.every(record => record.memoryId !== other.memoryId && record.memoryId !== ordinary.memoryId));
  assert.match(recall.context, /Caroline.*Melanie.*blue lantern/u);
  const selectedOpts = { databasePath: path.join(root, 'memory.db'), agentId, query: 'lit a blue lantern', personEntityIds: [story.people[0]], world: { id: 'lake', frame: 'fictional' }, now: '2026-10-10T09:00:00Z' };
  const [selected, selectedRaw] = await Promise.all([retrieveMemories(selectedOpts), retrieveMemories({ ...selectedOpts, options: { excludedMemoryIds: [story.memoryId] } })]);
  assert.ok(selected.records.some(r => r.memoryId === story.memoryId) && selectedRaw.records.some(r => r.kind === 'utterance' && r.text.includes('Melanie and I lit a blue lantern.')));
  assert.ok([...selected.records, ...selectedRaw.records].every(record => record.world.worldId === 'lake'));
});

test('an in-world draft can only use person references from its source world', () => {
  const identity = { companionId: 'suzu', companionName: 'Suzu', primaryUserId: 'lin', primaryUserName: 'Lin' };
  const worlds = [['home', 'relational'], ['lake', 'fictional'], ['garden', 'fictional']];
  const built = buildLongTermExtractionInput({ identity, messages: worlds.map(([worldId, worldFrame]) => ({
    id: worldId, worldId, worldFrame, role: 'user', speaker: 'Lin', text: 'I carried a lantern.',
    timestamp: '2026-10-10T08:00:00Z',
  })) });
  const lin = built.participants.find(person => person.actorRole === 'user');
  const [home, lake, garden] = built.messages.map(message => built.personModel.reference(lin, message));
  assert.equal(new Set([home, lake, garden]).size, 3);
  const draft = { title: 'Lantern', content: `⟦${lake}⟧ carried a lantern.`, subject: { ref: lake },
    classification: { category: 'event' }, reality: 'real', evidenceMode: 'explicit', temporalState: 'completed',
    confidence: 1, importance: 0.7, sourceRefs: [built.messages[1].memoryRef] };
  const normalize = memory => normalizeGeneratedLongTermExtraction({ memories: [memory] }, built).memories[0];
  const local = normalize(draft);
  assert.equal(local.reality, 'fictional');
  assert.deepEqual(local.personSpans.content.map(span => span.entity_id), [local.subjectEntityId]);
  for (const ref of [home, garden]) {
    assert.throws(() => normalize({ ...draft, subject: { ref } }), /Unassigned person reference/u);
    assert.throws(() => normalize({ ...draft, content: `⟦${ref}⟧ carried a lantern.` }), /Unassigned person reference/u);
  }
  assert.throws(() => normalize({ ...draft, sourceRefs: [built.messages[0].memoryRef] }), /Unassigned person reference/u);
});

const evidenceEvent = { classification: { category: 'event' }, title: '试读会', subject: { ref: 'P2' }, actors: [],
  reality: 'real', evidenceMode: 'explicit', temporalState: 'completed', confidence: 1, importance: 0.7,
  evidence: ['M0001'] };

test('real dialogue keeps its speakers and separates them from characters in each narrative world', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = dialogueOwner;
  const seen = new Set();
  for (const [reality, worldFrame, prefix] of [['fictional', 'fictional', '故事里'], ['hypothetical', 'hypothetical', '假设'], ['dream', 'dream', '我梦见']]) {
    const text = `${prefix}，同名的 Lin 举起了蓝灯。`;
    const built = buildLongTermExtractionInput({ repository, identity: { ...dialogueIdentity, agentId }, messages: [{
      id: reality, role: 'user', speaker: 'Lin', timestamp: '2026-06-25T09:00:00Z', worldId: 'room', worldFrame: 'relational', text,
    }] });
    const draft = { entities: [{ ref: 'E1', name: 'Lin', aliases: [], kind: 'person', evidence: { sourceRef: 'M0001.2', quote: 'Lin' } }],
      memories: [{ ...evidenceEvent, reality, content: `⟦P2⟧说${prefix}的⟦E1⟧举起了蓝灯。`, actors: [{ role: 'participant', person: { ref: 'E1' } }] }] };
    const { memories } = normalizeGeneratedLongTermExtraction(draft, built);
    const report = archiveLongTermEvidence({ repository, agentId, identity: dialogueIdentity, batchId: reality, messages: built.messages, generatedMemories: memories });
    assert.equal(report.memoriesStored, 1);
    const memoryId = report.candidateResults[0].memoryId;
    const stored = repository.getMemory(memoryId);
    assert.deepEqual([stored.reality, stored.world_frame], [reality === 'dream' ? 'fictional' : reality, worldFrame]);
    assert.match(stored.content, /^Lin说.*的Lin举起了蓝灯。$/u);
    assert.equal(repository.listMemorySources(memoryId)[0].content, text);
    const origin = repository.getActorEntityBinding({ agentId, actorRole: 'user', actorKey: 'lin' }).entity_id;
    const [character] = repository.listMemoryPersonSpans(memoryId).content.map(span => span.entity_id);
    assert.deepEqual(repository.listMemoryPersonSpans(memoryId).content.map(span => span.start_utf16), [stored.content.lastIndexOf('Lin')]);
    assert.notEqual(character, origin);
    assert.equal(repository.getEntity(agentId, character).metadata.world.world_frame, worldFrame);
    assert.ok(repository.listMemoryEntities(memoryId).some(entity => entity.id === origin));
    seen.add(character);
  }
  assert.equal(seen.size, 3);
});

test('narrative source people come from the primary evidence window and its supplied context', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const message = (id, sender, text) => ({ id, role: sender.kind === 'local-user' ? 'user' : 'other',
    speaker: sender.name, timestamp: '2026-06-25T09:00:00Z', text,
    eventSource: { recipientAgentId: dialogueOwner, sender, topology: { participants: [] } } });
  const lin = { id: 'lin', kind: 'local-user', name: 'Lin' };
  const chen = { id: 'chen', kind: 'remote-user', name: '陈明' };
  const xu = { id: 'xu', kind: 'remote-user', name: '许文' };
  const built = buildLongTermExtractionInput({ identity: dialogueIdentity, repository, archiveWindows: [
    { id: 'A', messages: [message('a', lin, '我梦见小雨拿走了一张车票。')],
      previousContextMessages: [message('context', xu, '我在听。')] },
    { id: 'B', messages: [message('b', chen, '我今天到了南岗图书室。')] },
  ] });
  const ref = key => built.personModel.reference(built.participants.find(person => person.actorKey === key), built.messages[0]);
  const entities = [{ ref: 'E1', kind: 'person', name: '小雨', aliases: [], evidence: { sourceRef: 'M0001', quote: '小雨' } }];
  const draft = { ...evidenceEvent, reality: 'dream', subject: { ref: ref('lin') },
    entityRefs: ['E1'], content: `向⟦${ref('xu')}⟧讲述梦里⟦E1⟧拿走车票的经过。` };
  const normalize = memory => normalizeGeneratedLongTermExtraction({ entities, memories: [memory] }, built).memories[0];
  assert.ok(ref('chen'));
  assert.throws(() => normalize({ ...draft, subject: { ref: ref('chen') } }), /Unassigned person reference/u);
  const memory = normalize(draft);
  const report = archiveLongTermEvidence({ repository, agentId: dialogueOwner, identity: dialogueIdentity,
    messages: built.messages, generatedMemories: [memory], batchId: 'window-source' });
  const [{ memoryId, status }] = report.candidateResults;
  assert.equal(status, 'created');
  assert.deepEqual(repository.listMemoryEntities(memoryId).map(entity => entity.canonical_name).sort(), ['Lin', '小雨', '许文']);
  const [{ start_utf16: start, end_utf16: end }] = repository.listMemoryPersonSpans(memoryId).content;
  assert.equal(repository.getMemory(memoryId).content.slice(start, end), '小雨');
});

test('one form-of-address occurrence cannot bind two different names', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const built = buildLongTermExtractionInput({ identity: dialogueIdentity, repository,
    messages: [{ id: 'coach', role: 'user', text: '教练先来了。', timestamp: '2026-06-25T09:00:00Z' }] });
  const entities = ['张三', '李四'].map((name, index) => ({ ref: 'E' + (index + 1), name, kind: 'person',
    aliases: ['教练'], evidence: { sourceRef: 'M0001', quote: '教练' } }));
  const candidate = { ...evidenceEvent, content: '教练先来了。', entityRefs: ['E1', 'E2'] };
  const both = inspectGeneratedLongTermExtraction({ entities, memories: [candidate] }, built);
  assert.equal(both.output.memories.length, 0);
  assert.match(both.failures[0].error.message, /缺少可定位/u);
  const separate = inspectGeneratedLongTermExtraction({ entities,
    memories: entities.map(entity => ({ ...candidate, subject: { ref: entity.ref }, entityRefs: [entity.ref] })) }, built);
  assert.equal(separate.output.memories.length, 0);
  assert.deepEqual(separate.failures.map(failure => failure.index), [0, 1]);
  const claim = entity => ({ entities: [entity], memories: [{ ...candidate, subject: { ref: entity.ref }, entityRefs: [entity.ref] }] });
  const accepted = normalizeGeneratedLongTermExtraction(claim(entities[0]), built);
  const saved = archiveLongTermEvidence({ repository, agentId: dialogueOwner, identity: dialogueIdentity,
    messages: built.messages, generatedMemories: accepted.memories, batchId: 'one-coach' });
  assert.equal(saved.candidateResults[0].status, 'created');
  assert.throws(() => normalizeGeneratedLongTermExtraction(claim(entities[1]), built), /缺少可定位/u);
});

test('long and short quotes compete for the same form of address without changing the stored quotation', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const messages = [{ id: 'coach', role: 'user', text: '那位教练先到车站。' }];
  const built = buildLongTermExtractionInput({ identity: dialogueIdentity, repository, messages });
  const entities = [['张三', '教练'], ['李四', '那位教练']].map(([name, quote], index) => ({
    ref: 'E' + (index + 1), name, kind: 'person', aliases: ['教练'], evidence: { sourceRef: 'M0001', quote },
  }));
  const memories = entities.map(({ ref }) => ({
    ...evidenceEvent, subject: { ref }, content: messages[0].text, entityRefs: [ref],
  }));
  const { output, failures } = inspectGeneratedLongTermExtraction({ entities, memories }, built);
  assert.deepEqual(output.memories, []);
  assert.deepEqual(failures.map(failure => failure.index), [0, 1]);

  const claim = index => ({ entities: [entities[index]], memories: [memories[index]] });
  const longQuote = normalizeGeneratedLongTermExtraction(claim(1), built);
  assert.deepEqual(longQuote.memories[0].entityMentions[0].evidence, {
    sourceRef: 'M0001', quote: '那位教练', start_utf16: 0, end_utf16: 4,
  });
  const shortQuote = normalizeGeneratedLongTermExtraction(claim(0), built);
  const saved = archiveLongTermEvidence({ repository, agentId: dialogueOwner, identity: dialogueIdentity,
    messages: built.messages, generatedMemories: shortQuote.memories, batchId: 'recorded-coach' });
  assert.equal(saved.candidateResults[0].status, 'created');
  assert.throws(() => normalizeGeneratedLongTermExtraction(claim(1), built), /缺少可定位/u);
});

test('two fragments of one message can identify one person while keeping separate quote offsets', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const text = '小林进来了。小林坐下了。';
  const built = buildLongTermExtractionInput({ identity: dialogueIdentity, repository,
    messages: [{ id: 'lin-twice', role: 'user', speaker: 'Lin', text, timestamp: '2026-06-25T09:00:00Z' }] });
  const normalize = index => normalizeGeneratedLongTermExtraction({
    entities: [{ ref: 'E' + index, name: '小林', kind: 'person', aliases: [],
      evidence: { sourceRef: 'M0001.' + index, quote: '小林' } }],
    memories: [{ ...evidenceEvent, subject: { ref: 'E' + index }, content: index === 1 ? '小林进来了。' : '小林坐下了。' }],
  }, built).memories[0];
  const first = normalize(1), second = normalize(2);
  assert.deepEqual([first, second].map(memory => {
    const { start_utf16, end_utf16 } = memory.entityMentions[0].evidence;
    return [start_utf16, end_utf16];
  }), [[0, 2], [text.lastIndexOf('小林'), text.lastIndexOf('小林') + 2]]);
  const report = archiveLongTermEvidence({ repository, agentId: dialogueOwner, identity: dialogueIdentity,
    messages: built.messages, generatedMemories: [first, second], batchId: 'one-person-two-quotes' });
  assert.deepEqual(report.candidateResults.map(result => result.status), ['created', 'created']);
  const subjects = report.candidateResults.map(({ memoryId }) => repository.getMemory(memoryId).subject_key);
  assert.ok(subjects[0]);
  assert.equal(subjects[0], subjects[1]);
});

test('name quotes in separate fragments preserve identities distinguished by the parent message', async t => {
  for (const [first, second, names, secondQuote = names[1]] of [
    ['小林先到。', '另一个小林后来到。', ['小林', '小林']],
    ['小林先到。', '另一个叫小林的人后来到。', ['小林', '小林'], '另一个叫小林的人'],
    ['小林先到。', '另一位小林后来到。', ['小林', '小林']],
    ['小林先到。', '第二个小林后来到。', ['小林', '小林']],
    ['小林先到。', '另外一个小林后来到。', ['小林', '小林']],
    ['Mira came first.', ' Another Mira came much later.', ['Mira', 'Mira']],
    ['Mira came first.', ' Another person named Mira came much later.', ['Mira', 'Mira'], 'Another person named Mira'],
    ['Mira came first.', ' The other Mira came much later.', ['Mira', 'Mira']],
    ['Mira came first.', ' A second Mira came much later.', ['Mira', 'Mira']],
    ['Mira came first.', ' Mira (the other one) came much later.', ['Mira', 'Mira']],
    ['李荔先进去。', '李莉后来坐下。', ['李荔', '李莉']],
  ]) {
    await t.test(first + second, t => {
      const database = openMemoryDatabase(':memory:');
      t.after(() => database.close());
      const repository = new MemoryRepository(database);
      const built = buildLongTermExtractionInput({ identity: dialogueIdentity, repository,
        messages: [{ id: 'two-people', role: 'user', text: first + second }] });
      const entities = names.map((name, index) => ({
        ref: 'E' + (index + 1), kind: 'person', name, aliases: [],
        evidence: { sourceRef: 'M0001.' + (index + 1), quote: index === 0 ? name : secondQuote },
      }));
      const payload = { entities, memories: entities.map(({ ref }, index) => ({
        ...evidenceEvent, content: index ? second.trimStart() : first, subject: { ref },
      })) };
      const { memories } = normalizeGeneratedLongTermExtraction(payload, built);
      const ids = memories.map(memory => memory.entityMentions[0].entityId);
      assert.notEqual(ids[0], ids[1]);
      assert.equal(memories[1].entityMentions[0].evidence.quote, secondQuote);
      const saved = archiveLongTermEvidence({ repository, agentId: dialogueOwner, identity: dialogueIdentity,
        messages: built.messages, generatedMemories: memories, batchId: 'two-people' });
      assert.deepEqual(saved.candidateResults.map(result => result.status), ['created', 'created']);
      const subjects = saved.candidateResults.map(({ memoryId }) => repository.getMemory(memoryId).subject_key);
      assert.notEqual(subjects[0], subjects[1]);
    });
  }
});

test('E and P references in prose share the same escape protocol through draft round trips', () => {
  const built = buildLongTermExtractionInput({ identity: dialogueIdentity,
    messages: [{ id: 'literal', role: 'user', speaker: 'Lin', text: '小林看到纸上有 ⟦E1⟧ 和 ⟦P2⟧。' }] });
  const entities = [{ ref: 'E1', kind: 'person', name: '小林', aliases: [], evidence: { sourceRef: 'M0001', quote: '小林' } }];
  const content = String.raw`⟦P2⟧听说⟦E1⟧看到纸上有 \⟦E1\⟧ 和 \⟦P2\⟧。`;
  const draft = { entities, memories: [{ ...evidenceEvent, entityRefs: ['E1'], content }] };
  const stored = JSON.parse(JSON.stringify(mapExtractionDraft(draft, built.personModel)));
  const restored = mapExtractionDraft(stored, built.personModel, { toWire: true });
  for (const candidate of [draft, restored]) {
    const [memory] = normalizeGeneratedLongTermExtraction(candidate, built).memories;
    assert.equal(memory.content, '用户听说小林看到纸上有 ⟦E1⟧ 和 ⟦P2⟧。');
    assert.deepEqual(memory.personSpans.content.map(span => memory.content.slice(span.start_utf16, span.end_utf16)), ['用户', '小林']);
  }
});

test('the second reading records both participants and resolves repeated anchors to original spans', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = dialogueOwner;
  const text = '第二次试读会今儿在南岗社区图书室办的，林潇和顾南星都来了。林潇带了旧报纸的线索过来，顾南星负责打孔装订，忙了一下午。';
  const built = buildLongTermExtractionInput({ repository, identity: { ...dialogueIdentity, agentId }, messages: [{
    id: '231', role: 'user', speaker: 'Lin', timestamp: '2026-06-25T09:00:00Z', text,
  }] });
  const entities = ['林潇', '顾南星', '南岗社区图书室'].map((name, index) => ({ ref: `E${index + 1}`, kind: index < 2 ? 'person' : 'place', name, aliases: [],
    evidence: { sourceRef: 'M0001', quote: name } }));
  const draft = { entities, memories: [{ ...evidenceEvent, title: '第二次试读会', entityRefs: ['E1', 'E2', 'E3'],
    content: '第二次试读会在南岗社区图书室举办。⟦E1⟧带来旧报纸的线索，⟦E2⟧负责打孔装订。',
    actors: ['E1', 'E2'].map(ref => ({ role: 'participant', person: { ref } })) }] };
  const { memories } = normalizeGeneratedLongTermExtraction(draft, built);
  const report = archiveLongTermEvidence({ repository, agentId, identity: dialogueIdentity, batchId: 'turn-231', messages: built.messages, generatedMemories: memories });
  assert.equal(report.memoriesStored, 1);
  const memoryId = report.candidateResults[0].memoryId;
  assert.match(repository.getMemory(memoryId).content, /南岗社区图书室.*林潇带来旧报纸的线索，顾南星负责打孔装订/u);
  assert.deepEqual(repository.listMemoryEntities(memoryId).map(entity => entity.canonical_name).sort(), ['Lin', '南岗社区图书室', '林潇', '顾南星'].sort());
  assert.equal(repository.listMemorySources(memoryId)[0].content, text);
  for (const person of memories[0].entityMentions.filter(item => item.kind === 'person')) {
    assert.equal(person.evidence.start_utf16, text.indexOf(person.name));
  }
  const [first, ...others] = entities;
  const addressed = normalizeGeneratedLongTermExtraction({ ...draft, entities: [
    { ...first, evidence: { sourceRef: 'M0001.3', quote: '林潇带了旧报纸的线索' } }, ...others,
  ] }, built).memories[0].entityMentions[0];
  assert.equal(addressed.evidence.start_utf16, text.lastIndexOf('林潇'));
  assert.equal(addressed.evidence.fragmentRef, 'M0001.3');
});

test('repeated anchors preserve distinct homophones and require an exact, unambiguous quotation', () => {
  const text = '楼下李荔的水果店开门了。李荔42了，开水果店的。李莉是我的表妹，她们同音不同人。';
  const build = text => buildLongTermExtractionInput({ messages: [{ id: 'names', role: 'user', speaker: 'Lin', text }] });
  const built = build(text);
  const declaration = (ref, name, quote = name) => ({ ref, kind: 'person', name, aliases: [], evidence: { sourceRef: 'M0001', quote } });
  const draft = { ...evidenceEvent, content: '李荔42岁并开水果店。李莉是表妹。', entityRefs: ['E1', 'E2'] };
  const normalize = (entities, context = built, memory = draft) => normalizeGeneratedLongTermExtraction({ entities, memories: [memory] }, context).memories[0];
  const [owner, cousin] = normalize([declaration('E1', '李荔'), declaration('E2', '李莉')]).entityMentions;
  assert.notEqual(owner.entityId, cousin.entityId);
  assert.throws(() => normalize([declaration('E1', '李荔', '李莉'), declaration('E2', '李莉')]), /缺少可定位/u);
  assert.throws(() => normalize([{ ...declaration('E1', '李荔', '李莉'), aliases: ['李莉'] }, declaration('E2', '李莉')]), /缺少可定位/u);
  assert.throws(() => normalize([declaration('E1', '李荔', '李荔四十二岁'), declaration('E2', '李莉')]), /引文应逐字出现/u);
  assert.throws(() => normalize([declaration('E1', '李荔')], build('两个同名的李荔都来了。社区的李荔先走了。'), { ...draft, entityRefs: ['E1'] }), /缺少可定位/u);
  const sharedQuote = '李荔和李莉都来了';
  const shared = normalize([declaration('E1', '李荔', sharedQuote), declaration('E2', '李莉', sharedQuote)], build(sharedQuote));
  assert.notEqual(shared.entityMentions[0].entityId, shared.entityMentions[1].entityId);
  const mixed = buildLongTermExtractionInput({ messages: [
    { id: 'real', role: 'user', speaker: 'Lin', worldId: 'room', worldFrame: 'relational', text: '这一幕发生在故事里。' },
    { id: 'story', role: 'user', speaker: 'Lin', worldId: 'room', worldFrame: 'fictional', text },
  ] });
  const crossWorld = { ...declaration('E1', '李荔'), evidence: { sourceRef: 'M0002', quote: '李荔' } };
  assert.throws(() => normalize([crossWorld], mixed, { ...draft, reality: 'fictional', entityRefs: ['E1'] }), /缺少可定位/u);
});

test('entityRefs drops only verified duplicate people and keeps P identities across repair requests', () => {
  const { built, request } = buildLongTermExtractionRequest({ messages: [{ id: 'tickets', role: 'user', speaker: 'Lin', text: 'Suzu and I found the ticket.' }] });
  const memoryProps = request.modelSchema.properties.memories.items.properties;
  assert.match(memoryProps.entityRefs.description, /only E references declared/u);
  assert.match(memoryProps.category.description, /memory category enum/u);
  assert.equal(Object.hasOwn(memoryProps, 'classification'), false);
  const entities = [{ ref: 'E1', kind: 'object', name: 'ticket', aliases: [] }];
  const draft = { ...evidenceEvent, content: '⟦P1⟧ and Lin found the ticket.', entityRefs: ['P1', 'E1', 'P2'] };
  const parse = memory => parseGeneratedLongTermExtraction({ entities, memories: [memory] }, built).memories[0];
  assert.deepEqual(parse(draft).entityRefs, ['E1']);
  assert.deepEqual(parse({ ...draft, content: 'Lin found the ticket.' }).entityRefs, ['E1']);
  assert.deepEqual(parse({ ...draft, content: '\\⟦P1\\⟧ is printed on the ticket.' }).entityRefs, ['E1']);
  assert.throws(() => parse({ ...draft, entityRefs: ['P42'] }), /invalid entity reference/u);
  assert.throws(() => parse({ ...draft, category: 'support', classification: undefined }), /category.*support/u);
  const relationship = { ...draft, content: 'Lin agreed to use first names.', entityRefs: ['P1', 'E1'],
    category: 'relationship', key: 'first-names', label: 'First names',
    target: { counterpart: { ref: 'P1' }, dimension: 'naming' }, classification: undefined };
  delete relationship.classification;
  const relationshipSchema = memoryProps.target.anyOf
    .find(entry => entry.properties?.counterpart);
  assert.match(relationshipSchema.properties.counterpart.description, /different person from subject/u);
  assert.deepEqual(parse(relationship).entityRefs, ['E1']);
  assert.equal(normalizeGeneratedLongTermExtraction({ entities, memories: [relationship] }, built).memories[0]
    .stateTarget.counterpartEntityId, built.personModel.entityId('P1'));
  assert.throws(() => parse({ ...relationship, subject: { ref: 'P1' } }), /other participant/u);
  const archived = mapExtractionDraft({ entities, memories: [draft] }, built.personModel);
  const rebased = buildLongTermExtractionInput({ messages: [{ id: 'story', role: 'user', speaker: 'Lin', text: 'I found a lantern.',
    worldId: 'story', worldFrame: 'fictional' }, { id: 'tickets', role: 'user', speaker: 'Lin', text: 'Suzu and I found the ticket.' }] });
  const repairDraft = mapExtractionDraft({ ...archived, memories: [{ ...archived.memories[0], evidence: ['M0002'] }] }, rebased.personModel, { toWire: true });
  assert.notEqual(repairDraft.memories[0].subject.ref, draft.subject.ref);
  assert.deepEqual(parseGeneratedLongTermExtraction(repairDraft, rebased).memories[0].entityRefs, ['E1']);
  const legacy = mapExtractionDraft({ entities, memories: [draft] }, null);
  assert.throws(() => parse(mapExtractionDraft(legacy, built.personModel, { toWire: true }).memories[0]), /invalid entity reference/u);
});

test('extraction requires the memory world and derives actor confidence', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const identity = { companionId: 'owner', companionName: 'Suzu', primaryUserId: 'lin', primaryUserName: 'Lin' };
  const { request, built } = buildLongTermExtractionRequest({ identity,
    messages: [{ id: 'walk', role: 'user', speaker: 'Lin', text: 'Suzu and I walked to the pier.',
      timestamp: '2026-11-10T08:00:00Z' }] });
  assert.doesNotMatch(request.systemPrompt, /\p{Script=Han}/u);
  assert.match(request.modelInput, /【Output language: English】[\s\S]*I walked to the pier\./u);
  assert.doesNotMatch(JSON.stringify(request.modelSchema), /\p{Script=Han}/u);
  assert.doesNotMatch(request.modelInput, /\p{Script=Han}/u);
  const draft = { classification: { category: 'event', revisionAction: null }, subject: { ref: 'P2' },
    evidence: ['M0001'], title: 'Walk to the pier', content: 'Lin and Suzu walked to the pier.',
    actors: [{ role: 'participant', person: { ref: 'P1' } }], reality: 'real', evidenceMode: 'explicit',
    temporalState: 'historical', time: null, confidence: 0.87, importance: 0.5 };
  let calls = 0;
  const generate = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://fixture.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      calls++;
      const payload = JSON.parse(body);
      const contract = modelOutputContract(payload);
      assert.deepEqual(modelOutputFields(payload), new Set(['entities', 'memories']));
      assert.ok(contract.includes(`reality?: ${[...REALITY_STATES, 'dream'].map(value => JSON.stringify(value)).join(' | ')}`));
      const actors = contract.slice(contract.indexOf('actors?: Array<'), contract.indexOf('reality?: '));
      assert.match(actors, /\brole: .*\bperson: /su);
      assert.doesNotMatch(actors, /\bconfidence\??: /u);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ entities: null, memories: [{ ...draft, entityRefs: null }] }) } }] });
    },
  });
  const { output } = await generate(request);
  assert.equal(calls, 1);
  const { memories: [decoded] } = validateMemoryTaskOutput(request, output);
  assert.equal(decoded.reality, 'real');
  assert.equal(decoded.actors[0].confidence, draft.confidence);
  const { reality, actors, ...omitted } = draft;
  const defaults = parseGeneratedLongTermExtraction({ memories: [omitted] }, built).memories[0];
  assert.equal(defaults.reality, 'real');
  assert.deepEqual(defaults.actors, []);
  assert.equal(parseGeneratedLongTermExtraction({ memories: [{ ...draft, reality: null }] }, built).memories[0].reality, 'real');
  const dream = { ...draft, subject: { scope: 'world', name: '梦境' }, actors: [], reality: 'dream' };
  assert.equal(parseGeneratedLongTermExtraction({ memories: [dream] }, built).memories[0].reality, 'dream');
  const { memories } = normalizeGeneratedLongTermExtraction(output, built);
  const archived = archiveLongTermEvidence({ repository, agentId: 'owner', identity, messages: built.messages,
    generatedMemories: memories, batchId: 'walk', recordedAt: '2026-11-10T08:01:00Z' });
  assert.equal(archived.memoriesStored, 1);
  const { roles } = repository.getMemoryDetail('owner', archived.candidateResults[0].memoryId);
  assert.deepEqual(roles.map(role => [role.role, role.actor_key]).sort(), [['participant', 'owner'], ['subject', 'lin']]);
});

test('separate archive batches continue a legacy host conversation and recall the paired answer', async () => {
  const databasePath = path.join(createTestDirectory(path.join(os.tmpdir(), 'suzu-archive-dialogue-')), 'memory.db');
  const database = closeAfterTests(openMemoryDatabase(databasePath));
  const repository = new MemoryRepository(database);
  const host = { host: { id: 'test-host', sessionId: 'front-desk' } };
  const question = archiveDialogueTurn(repository, 'morning', { id: 'question', role: 'assistant', speaker: 'Suzu',
    timestamp: '2026-10-12T09:00:00Z', text: '检票机旁的蓝色袋子带回来了吗？', sourceMetadata: { eventMetadata: host } });
  const replyFields = { id: 'reply', role: 'user', speaker: 'Lin', timestamp: '2026-10-12T09:02:00Z',
    text: '带回来了，放在门后的架子上了。', sourceMetadata: { eventMetadata: host } };
  const reply = archiveDialogueTurn(repository, 'later', replyFields);
  const edges = () => database.prepare("SELECT from_memory_id, to_memory_id, provenance, updated_at FROM memory_edges WHERE relation='followed_by'").all();
  const original = edges();
  assert.deepEqual(original.map(row => [row.from_memory_id, row.to_memory_id, row.provenance]),
    [[question, reply, 'suzu-memory-extraction-v1']]);
  assert.equal(archiveDialogueTurn(repository, 'later', replyFields), reply);
  assert.deepEqual(edges(), original);
  database.close();

  const read = await retrieveMemories({ databasePath, agentId: dialogueOwner, query: '检票机旁的蓝色袋子',
    now: '2026-10-12T12:30:00Z', world: { id: 'room', frame: 'physical' }, options: { maximumContextMemories: 1 } });
  assert.deepEqual(read.records.map(row => row.memoryId), [reply]);
  assert.match(read.context, /放在门后的架子上/u);
});

const continuedWindow = { archiveWindowId: 'part-1', archiveContinuityId: 'same-conversation' };
for (const [label, window, override, expected] of [
  ['the same explicit window', { archiveWindowId: 'part-1' }, {}, true],
  ['explicit continuity', continuedWindow, { archiveWindowId: 'part-2' }, true],
  ['another window', continuedWindow, { archiveWindowId: 'elsewhere', archiveContinuityId: 'other-conversation' }, false],
  ['another world', continuedWindow, { worldId: 'other-room' }, false],
  ['an expired gap', continuedWindow, { timestamp: '2026-10-12T11:01:00Z' }, false],
  ['unknown source time', continuedWindow, { sourceMetadata: { sourceTimeKnown: false } }, false],
  ['the unnamed planner group', { archiveWindowId: 'conversation:archive:0001', archiveContinuityId: 'conversation' }, {}, false],
]) test(`cross-batch utterance order handles ${label}`, t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const before = archiveDialogueTurn(repository, 'first', { ...window, id: 'before', role: 'assistant', speaker: 'Suzu',
    timestamp: '2026-10-12T09:00:00Z', text: '蓝色袋子找到了吗？' });
  const after = archiveDialogueTurn(repository, 'second', { ...window, id: 'after', role: 'user', speaker: 'Lin',
    timestamp: '2026-10-12T09:02:00Z', text: '找到了。', ...override });
  assert.equal(Boolean(repository.findEdge({ agentId: dialogueOwner, fromMemoryId: before, toMemoryId: after,
    relation: 'followed_by' })), expected);
});

for (const language of ['en', 'zh']) test(`archives all directly named participants beyond eight: ${language}`, t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const names = Array.from({ length: 10 }, (_, index) => language === 'en' ? `Guest ${index + 1}` : `来宾${index + 1}`);
  const text = language === 'en' ? `Suzu visited the museum with ${names.join(', ')}.` : `Suzu 和${names.join('、')}一起参观了博物馆。`;
  const identity = { companionId: 'agent-test', companionName: 'Suzu', primaryUserId: 'human-test', primaryUserName: 'User' };
  const built = buildLongTermExtractionInput({ identity, memoryOwner: 'Suzu', userName: 'User',
    messages: [{ id: 'museum-visit', role: 'assistant', speaker: 'Suzu', text, timestamp: '2026-08-04T08:00:00Z' }] });
  const candidate = { kind: 'event', title: 'Museum visit', content: text, subjectRole: 'agent', subjectName: 'Suzu',
    actorRoles: names.map(actorName => ({ role: 'participant', actorRole: 'other', actorName, confidence: 1 })),
    canonicalKey: '', stateFamily: 'not_applicable', stateLabel: '', reality: 'real', evidenceMode: 'observed', temporalState: 'historical',
    eventDate: '', eventStart: '', eventEnd: '', revisionAction: 'add', confidence: 1, importance: 0.5, sourceRefs: [built.messages[0].memoryRef] };
  const validated = validateMemoryTaskOutput({ schemaName: 'long-term-memory-extraction-v4', schema: LONG_TERM_EXTRACTION_SCHEMA }, extractionModelFixture({ memories: [candidate] }));
  const generated = normalizeGeneratedLongTermExtraction(validated, built);
  assert.equal(generated.memories[0].actorRoles.length, 10);
  const archived = archiveLongTermEvidence({ repository, agentId: 'agent-test', identity, messages: built.messages,
    generatedMemories: generated.memories, batchId: 'museum-visitors', recordedAt: '2026-08-04T08:01:00Z' });
  assert.equal(archived.memoriesStored, 1, JSON.stringify(archived));
  const saved = repository.getMemoryDetail('agent-test', archived.candidateResults[0].memoryId);
  const participants = saved.roles.filter(role => role.role === 'participant');
  assert.equal(participants.length, 10);
  assert.equal(new Set(participants.map(role => role.actor_key)).size, 10);
  assert.deepEqual(participants.map(role => role.metadata.actorName).sort(), [...names].sort());
  assert.equal(saved.sources.length, 1);
});

test('archived facts, state drafts and review fallback retain first knowledge time and the full interval', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const identity = { companionId: 'owner', companionName: 'Suzu', primaryUserId: 'human', primaryUserName: 'Lin' };
  const built = buildLongTermExtractionInput({ identity, messages: [
    { id: 'first', role: 'user', speaker: 'Lin', timestamp: '2026-11-01T09:00:00Z', knownAt: '2026-11-03T09:00:00Z',
      text: 'I plan a visit from 2026-11-10 through 2026-11-12.' },
    { id: 'second', role: 'user', speaker: 'Lin', timestamp: '2026-11-02T09:00:00Z', knownAt: '2026-11-02T12:00:00Z',
      text: 'The visit is confirmed.' },
  ] });
  const base = { title: 'Planned visit', content: 'Lin plans a visit from 2026-11-10 through 2026-11-12.',
    classification: { category: 'event' }, subject: { ref: 'P2' }, actors: [], reality: 'real', evidenceMode: 'explicit',
    temporalState: 'historical', revisionAction: 'add', time: { start: '2026-11-10T09:00:00Z', end: '2026-11-12T09:00:00Z' },
    confidence: 1, importance: 0.6, sourceRefs: ['M0001', 'M0002'] };
  const generated = normalizeGeneratedLongTermExtraction({ memories: [base,
    { ...base, classification: { category: 'plan', key: 'visit', label: 'Visit' }, temporalState: 'current' }] }, built);
  const archived = archiveLongTermEvidence({ repository, agentId: 'owner', identity, messages: built.messages,
    generatedMemories: generated.memories, batchId: 'visit', recordedAt: '2026-11-04T00:00:00Z' });
  const expectedKnownAt = '2026-11-02T12:00:00.000Z';
  const fact = repository.getMemory(archived.candidateResults[0].memoryId);
  assert.equal(fact.known_at, expectedKnownAt);
  const request = repository.getStateAnalysisRequest('owner', archived.candidateResults[1].stateAnalysisRequestId);
  assert.equal(repository.getIngestionDecisionByBatchCandidate('owner', 'visit', 1).known_at, expectedKnownAt);
  const draft = repository.materializeStateAnalysisMemory('owner', request.id);
  assert.equal(draft.known_at, expectedKnownAt);
  assert.equal(draft.event_start, generated.memories[1].eventStart);
  assert.equal(draft.event_end, generated.memories[1].eventEnd);
  const fallback = fallbackStateAnalysisToProvisionalReview({ repository, request }).provisional;
  assert.equal(fallback.known_at, expectedKnownAt);
  assert.equal(fallback.event_end, generated.memories[1].eventEnd);
  const sources = repository.listMemorySources(fact.id);
  assert.deepEqual(sources.map(source => [source.occurred_at, source.known_at]).sort(), [
    ['2026-11-01T09:00:00.000Z', '2026-11-03T09:00:00.000Z'],
    ['2026-11-02T09:00:00.000Z', '2026-11-02T12:00:00.000Z'],
  ]);
  const undated = buildLongTermExtractionInput({ identity,
    messages: [{ id: 'undated', role: 'user', speaker: 'Lin', timestamp: null, text: 'I visited the museum.' }] });
  const undatedCandidates = normalizeGeneratedLongTermExtraction({ memories: [
    { ...base, content: 'Lin visited the museum.', time: null, sourceRefs: ['M0001'] },
  ] }, undated).memories;
  const undatedArchive = archiveLongTermEvidence({ repository, agentId: 'owner', identity, messages: undated.messages,
    generatedMemories: undatedCandidates, batchId: 'undated', recordedAt: '2026-11-04T00:00:00.000Z' });
  const undatedMemory = repository.getMemory(undatedArchive.candidateResults[0].memoryId);
  assert.equal(undatedMemory.known_at, '2026-11-04T00:00:00.000Z');
  assert.equal(repository.getIngestionDecisionByBatchCandidate('owner', 'undated', 0).known_at, undatedMemory.known_at);
  const undatedSource = repository.listMemorySources(undatedMemory.id)[0];
  assert.equal(undatedSource.known_at, undatedMemory.known_at);
  assert.equal(undatedSource.occurred_at, null);
  assert.equal(repository.getMemory(undatedArchive.utteranceMemoryIds[0]).event_start, null);
});

test('apostrophe folding resolves known names without collapsing distinct host identities', () => {
  const participants = collectExtractionActors([
    { role: 'assistant', speaker: "O'Neill", text: 'I visited the museum.' },
    { role: 'user', speaker: 'O’Neill', text: 'I visited the library.' },
  ], { companionId: 'agent-oneill', companionName: "O'Neill", primaryUserId: 'human-oneill', primaryUserName: 'O’Neill' });
  for (const name of ["O'Neill", 'O’Neill']) {
    assert.equal(resolveExtractionParticipant(name, participants).status, 'ambiguous');
  }
  assert.equal(new Set(participants.map(person => person.actorKey)).size, 2);
  const personModel = createExtractionPersonModel(null, 'agent-oneill', [], participants);
  for (const person of participants) {
    assert.equal(person.ref, undefined);
    const resolved = resolveExtractionActor({ ref: personModel.reference(person) }, { personModel });
    assert.equal(resolved.key, person.actorKey);
    assert.equal(resolved.name, person.name);
  }
  const unresolved = resolveExtractedCandidateIdentity({ subjectRole: 'other', subjectName: 'O’Neill', kind: 'event',
    actorRoles: [{ role: 'experiencer', actorRole: 'other', actorName: "Ｏ'Ｎｅｉｌｌ", confidence: 1 }] },
  'owner', { participants: [], unresolvedActorScope: 'one-window' });
  assert.equal(unresolved.actorRoles[0].actorKey, unresolved.subjectKey);
});

test("long-term extraction schema has no host continuity summary", () => {
  assert.deepEqual(LONG_TERM_EXTRACTION_SCHEMA.required, ["memories"]);
  assert.equal(Object.hasOwn(LONG_TERM_EXTRACTION_SCHEMA.properties, "summary"), false);
  assert.deepEqual(normalizeGeneratedLongTermExtraction({ memories: [] }), { memories: [] });
  assert.throws(
    () => normalizeGeneratedLongTermExtraction({ summary: "host-owned", memories: [] }),
    /不适用：summary/u,
  );
});

test("long-term extraction input only contains submitted standard events", () => {
  const built = buildLongTermExtractionInput({
    memoryOwner: "Companion",
    userName: "User",
    messages: [{
      id: "event-1",
      timestamp: "2026-08-04T00:00:00.000Z",
      role: "user",
      text: "今天去了科技馆。",
      worldFrame: "physical",
      worldId: "primary",
    }],
  });
  assert.equal(built.messages.length, 1);
  assert.equal(built.messages[0].memoryRef, "M0001");
  assert.match(built.input, /【待提取记忆的对话正文】/u);
  assert.doesNotMatch(built.input, /既有记忆摘要|切点|短期上下文/u);
});

test("labels boundary context as read-only and assigns evidence refs only to archive messages", () => {
  const message = (id, role, text) => ({
    id,
    timestamp: "2026-08-04T00:00:00.000Z",
    role,
    text,
    worldFrame: "relational",
    worldId: "relationship",
  });
  const built = buildLongTermExtractionInput({
    memoryOwner: "Companion",
    userName: "User",
    previousContextMessages: [message("previous", "assistant", "之前的问题是什么？")],
    messages: [message("archive", "user", "我今天去了科技馆。")],
    continuationGuidanceMessages: [message("guidance", "user", "这件事还没有讲完。")],
  });
  assert.deepEqual(built.messages.map((item) => item.memoryRef), ["M0001"]);
  assert.equal(built.previousContextMessages[0].memoryRef, undefined);
  assert.equal(built.continuationGuidanceMessages[0].memoryRef, undefined);
  assert.match(built.input, /【只读的前文衔接】[\s\S]*之前的问题是什么/u);
  assert.match(built.input, /【待提取记忆的对话正文】[\s\S]*\[M0001\][\s\S]*我今天去了科技馆/u);
  assert.match(built.input, /【只读的后文衔接】[\s\S]*这件事还没有讲完/u);
  assert.equal((built.input.match(/\[M\d{4}\]/gu) || []).length, 1);
});

test("packs semantic archive windows into one prompt without sharing evidence namespaces", () => {
  const message = (id, text) => ({
    id,
    timestamp: "2026-08-04T00:00:00.000Z",
    role: "user",
    text,
  });
  const built = buildLongTermExtractionInput({
    archiveWindows: [
      { id: "window-a", messages: [message("a", "第一段独立经历。")] },
      { id: "window-b", messages: [message("b", "第二段独立经历。")] },
    ],
  });
  assert.deepEqual(built.messages.map((item) => item.memoryRef), ["M0001", "M0002"]);
  assert.deepEqual(built.messages.map((item) => item.archiveWindowId), ["window-a", "window-b"]);
  assert.match(built.input, /【语义归档窗口 W0001】[\s\S]*\[M0001\][\s\S]*【语义归档窗口 W0002】[\s\S]*\[M0002\]/u);
});

test("keeps each archive window in its detected language", () => {
  const message = (id, role, text) => ({
    id,
    timestamp: "2026-08-04T00:00:00.000Z",
    role,
    text,
  });
  assert.equal(detectExtractionLanguage("今天去科技馆看AI展。"), "zh");
  assert.equal(detectExtractionLanguage("I went to the science museum today."), "en");
  assert.equal(detectExtractionLanguage("今天我和你一起看 a science museum video。"), "mixed");
  assert.equal(detectExtractionLanguage("用 Codex"), "mixed");

  const built = buildLongTermExtractionInput({
    archiveWindows: [
      { id: "zh", messages: [message("zh-1", "user", "我今天去了科技馆。")] },
      { id: "en", messages: [message("en-1", "assistant", "I painted a sunrise last year.")] },
      {
        id: "mixed",
        messages: [
          message("mixed-1", "user", "我今天去了科技馆。"),
          message("mixed-2", "assistant", "I loved the science exhibit."),
        ],
      },
    ],
  });
  assert.deepEqual(built.archiveWindows.map((window) => window.sourceLanguage), ["zh", "en", "mixed"]);
  assert.match(built.modelInput, /^【输出语言：W0001：中文；W0002：English。[^】]+】/u);
  assert.match(built.modelInput, /I painted a sunrise last year/u);
  assert.match(built.modelInput, /我今天去了科技馆/u);
  assert.match(built.modelInput, /I loved the science exhibit/u);
  assert.doesNotMatch(built.modelInput, /\[source-language=/u);
});

test('a dominant Chinese window retains both languages in its source text', () => {
  const built = buildLongTermExtractionInput({ messages: [
    { id: 'long-chinese', role: 'assistant', text: '今天一起整理了读书群的书单。'.repeat(30) },
    { id: 'short-chinese', role: 'user', text: '用 Codex' },
    { id: 'short-english', role: 'user', text: 'I prefer mysteries.' },
  ] });
  assert.equal(built.archiveWindows[0].sourceLanguage, 'zh');
  assert.match(built.modelInput, /^【输出语言：中文】/u);
  assert.ok(built.messages.every(message => message.sourceLanguage === undefined));
  assert.match(built.modelInput, /用 Codex/u);
  assert.match(built.modelInput, /I prefer mysteries\./u);
});

test('the extraction parser preserves supplied multilingual names, time ranges and state labels without mutating its input', () => {
  const narratives = [
    { title: 'Reading—at home', content: 'Caroline prefers reading at 18:00–19:00—after dinner.', stateLabel: 'Reading at 18:00–19:00' },
    { title: '阅读《海边—灯塔》', content: '小夏说：“我喜欢《海边—灯塔》，每天18:00–19:00读。”', stateLabel: '喜欢《海边—灯塔》' },
    { title: '小夏每晚阅读《Sea–Light》', content: '小夏说：“我喜欢每天晚上安静地阅读Sea–Light。”', stateLabel: '喜欢安静阅读《Sea–Light》' },
  ];
  const input = { memories: narratives.map(narrative => ({
    kind: 'preference', ...narrative, subjectRole: 'user', subjectName: '小夏', actorRoles: [],
    canonicalKey: 'reading', stateFamily: 'preference', reality: 'real', evidenceMode: 'explicit',
    temporalState: 'current', revisionAction: 'add', eventDate: '', eventStart: '', eventEnd: '', confidence: 1, importance: 0.5, sourceRefs: ['M0001'],
  })) };
  const original = structuredClone(input);
  const parsed = normalizeGeneratedLongTermExtraction(extractionModelFixture(input));
  assert.deepEqual(parsed.memories.map(({ title, content, stateLabel }) => ({ title, content, stateLabel })), narratives);
  assert.deepEqual(input, original);
});

test('owner and same-name speakers use supplied identities throughout core and boundary context', () => {
  const message = (id, senderId, text, spaceId) => ({ id, text, role: 'user', speaker: 'Echo',
    timestamp: '2026-09-22T08:00:00Z',
    eventSource: { recipientAgentId: 'owner', spaceId, sender: { kind: 'agent', id: senderId, name: 'Echo' },
      topology: { kind: 'space', spaceKind: 'group' } },
  });
  const source = {
    memoryOwner: 'Echo', identity: { companionId: 'owner', companionName: 'Echo' },
    previousContextMessages: [message('before', 'owner', '前文内容', 'group-a')],
    messages: [message('core', 'peer', '正文内容', 'group-b')],
    continuationGuidanceMessages: [message('after', 'owner', '后文内容', 'group-b')],
  };
  const original = structuredClone(source);
  const built = buildLongTermExtractionInput(source);
  assert.match(built.input, /^记忆拥有者：P1$/mu);
  const lines = built.input.split('\n');
  for (const [body, name, spaceId] of [
    ['前文内容', 'P1', 'group-a'],
    ['正文内容', 'P2', 'group-b'],
    ['后文内容', 'P1', 'group-b'],
  ]) {
    const line = lines.find(value => value.endsWith(`：${body}`));
    assert.ok(line.endsWith(`${name}：${body}`));
    const provenance = JSON.parse(line.match(/\[来源 (.+?)\] /u)[1]);
    assert.deepEqual(provenance, { spaceId, spaceKind: 'group' });
    assert.doesNotMatch(line, /\(user\)|\(assistant\)/u);
  }
  assert.equal((built.input.match(/\[M\d{4}\]/gu) || []).length, 1);
  assert.deepEqual(source, original, 'Presentation must not rewrite captured messages or source material.');
});

test('captured speakers supply an unconfigured owner name to the extraction model', () => {
  for (const name of ['Suzu', '铃']) {
    const built = buildLongTermExtractionInput({ memoryOwner: '', identity: { companionId: 'owner' },
      messages: [{ id: 'owner-message', role: 'assistant', speaker: name, text: 'A museum visit.',
        eventSource: { recipientAgentId: 'owner', sender: { kind: 'agent', id: 'owner', name },
          topology: { kind: 'space', spaceKind: 'group' } } }] });
    const owner = built.participants.find(person => person.actorRole === 'agent');
    assert.equal(owner.name, name);
    assert.equal(owner.actorKey, 'owner');
    assert.ok(built.input.split('\n').includes(`Memory owner: ${built.personModel.reference(owner)}`));
    assert.equal(resolveExtractionActor({ ref: built.personModel.reference(owner) }, built).name, name);
  }
  assert.equal(collectExtractionActors([], { agentId: 'unnamed-owner' })[0].name, '未命名人物');
});

test('named human and Agents omit person IDs from model input while retaining source attribution', () => {
  const source = { recipientAgentId: 'private-owner-id', spaceId: 'reading-group',
    sender: { kind: 'local-user', id: 'private-human-id', name: '小夏' },
    topology: { kind: 'space', spaceKind: 'group' } };
  const built = buildLongTermExtractionInput({ memoryOwner: 'Suzu', userName: '私聊角色',
    identity: { companionId: 'private-owner-id', primaryUserId: 'private-human-id' },
    messages: [{ id: 'source-message', role: 'user', text: '我负责整理书单。', eventSource: source }] });
  assert.match(built.input, /^记忆拥有者：P1$/mu);
  assert.match(built.input, /"P2":\["用户","小夏"\]/u);
  assert.match(built.input, /P2：我负责整理书单。/u);
  assert.doesNotMatch(built.input, /private-owner-id|private-human-id|私聊角色|"id":/u);
  assert.equal(built.participants.find(person => person.name === '小夏').actorKey, 'private-human-id');
  assert.deepEqual(built.messages[0].eventSource, source);
});

test("persists the window language with its original evidence", () => {
  const { root, database, repository } = temporaryDatabase();
  try {
    const built = buildLongTermExtractionInput({
      archiveWindows: [{
        id: "english-window",
        messages: [{
          id: "english-message",
          timestamp: "2026-08-04T00:00:00.000Z",
          role: "assistant",
          text: "I painted a sunrise last year.",
        }],
      }],
    });
    const archive = archiveLongTermEvidence({
      repository,
      agentId: "agent-test",
      messages: built.messages,
      generatedMemories: [],
      batchId: "batch-language-test",
      recordedAt: "2026-08-04T00:01:00.000Z",
    });
    const utterance = repository.getMemory(archive.utteranceMemoryIds[0]);
    assert.equal(utterance.metadata.outputLanguage, "en");
    assert.equal(repository.listMemorySources(utterance.id)[0].metadata.outputLanguage, "en");
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const [language, text] of [["en", "Xia's hands were shaking."], ["zh", "小夏的双手在发抖。"]]) {
  for (const evidenceMode of ["observed", "inferred"]) test(`routes ${language} ${evidenceMode} state evidence to its family judgment`, async t => {
    const { root, database, repository } = temporaryDatabase();
    t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const name = language === "en" ? "Xia" : "小夏";
    const identity = { primaryUserId: "human-xia", primaryUserName: name, companionId: "agent-test", companionName: "Suzu" };
    const built = buildLongTermExtractionInput({ memoryOwner: "Suzu", userName: name, identity,
      messages: [{ id: "observation", role: "assistant", speaker: "Suzu", timestamp: "2026-08-04T08:00:00Z", text }] });
    const generated = normalizeGeneratedLongTermExtraction(extractionModelFixture({ memories: [{ kind: "fact", title: text, content: text, subjectRole: "user", subjectName: name,
      actorRoles: [{ role: "experiencer", actorRole: "user", actorName: name, confidence: 0.9 }],
      canonicalKey: "user:condition:shaking", stateFamily: "condition", stateLabel: "shaking hands", reality: "real", evidenceMode,
      temporalState: "current", eventDate: "", eventStart: "", eventEnd: "", revisionAction: "add", confidence: 0.8, importance: 0.5, sourceRefs: [built.messages[0].memoryRef] }] })).memories;
    const result = archiveLongTermEvidence({ repository, agentId: "agent-test", messages: built.messages, generatedMemories: generated,
      batchId: "observation-batch", recordedAt: "2026-08-04T08:01:00Z", identity });
    assert.equal(result.stateAnalysisRequestsQueued, 1, JSON.stringify(result));
    assert.equal(result.memoriesForReview, 0);
    const [request] = repository.listStateAnalysisRequests("agent-test", { statuses: ["pending"] });
    assert.equal(request.canonical_key, 'user:condition:shaking');
    assert.equal(request.evidence_mode, evidenceMode);
    assert.equal(request.representation_layer, "inferred");
    assert.deepEqual(request.memoryIds, result.utteranceMemoryIds);
    const processed = await processStateAnalysisRequest({ repository, agentId: "agent-test", requestId: request.id, embeddingProvider: async () => { throw new Error("Evidence-only analysis must not pre-embed a temporary semantic draft."); }, generator: async call => stateJudgmentFixture(call,()=>({row:{
      verdict:evidenceMode==='observed'?'evidence':'uncertain',basis:evidenceMode==='observed'?'observation':'inference',
      conditionKind:'health',effect:'none',time:'temporary',scope:'this moment',value:'shaking hands',
    }})) });
    assert.equal(processed.status, "provisional-review", JSON.stringify(processed));
    assert.equal(processed.merged.observations.length, 1);
    assert.equal(processed.merged.observations[0].qualification, evidenceMode === "observed" ? "qualified" : "unresolved");
    const recalled = await retrieveMemories({ databasePath: path.join(root, "memory.db"), agentId: "agent-test", query: language === "en" ? "shaking hands" : "双手在发抖",
      now: new Date("2026-08-04T08:05:00Z"), options: { topK: 5, maximumContextChars: 4000 } });
    assert.ok(recalled.candidates.some(item => item.memoryId === processed.provisional.id), JSON.stringify(recalled.candidates));
  });
}

test('event action defaults preserve explicit actions and keep cancellation, state and source validation', () => {
  const visit = { title: '参观博物馆', content: '小夏参观了博物馆。', classification: { category: 'event' },
    subject: { name: '小夏' }, actors: [], reality: 'real', evidenceMode: 'explicit', temporalState: 'completed',
    time: null, confidence: 1, importance: 0.5, sourceRefs: ['M0001'] };
  const cancelled = { ...visit, title: '取消参观', content: '小夏取消了参观。', temporalState: 'cancelled' };
  const correction = { ...visit, content: '小夏更正参观地点为科技馆。', revisionAction: 'correct' };
  const parse = (...memories) => parseGeneratedLongTermExtraction({ memories }).memories;
  assert.deepEqual(parse(visit, correction, cancelled, { ...cancelled, revisionAction: null },
    { ...cancelled, revisionAction: 'cancel' }).map(memory => memory.revisionAction), ['add', 'correct', 'cancel', 'cancel', 'cancel']);
  assert.throws(() => parse({ ...correction, revisionAction: '更正' }), /revisionAction.*"更正".*add, reinforce, update, correct, contradict, complete, cancel/u);
  assert.throws(() => parse({ ...cancelled, classification: { category: 'event', revisionAction: '取消' } }),
    /revisionAction.*"取消".*correct.*cancel/u);
  assert.throws(() => parse({ ...visit, classification: { category: 'boundary' } }),
    /\.category.*"boundary".*event.*relationship/u);
  assert.equal(Object.hasOwn(visit, 'revisionAction'), false);
  const preference = { ...visit, classification: { category: 'preference', key: 'museums', label: '爱逛博物馆' },
    content: '小夏爱逛博物馆。', temporalState: 'current' };
  assert.throws(() => parse({ ...preference, subject: { scope: 'shared', name: '小夏和小林' } }), /subject.*个人/u);
  const relationship = { ...preference, subject: { ref: 'P1' }, classification: {
    category: 'relationship', key: 'counterpart-boundary', label: '只帮看格式', target: { counterpart: { ref: 'P1' }, dimension: 'boundary' },
  } };
  assert.throws(() => parse(relationship), /counterpart.*另一名参与者/u);
  assert.equal(parse({ ...relationship, classification: { ...relationship.classification,
    target: { counterpart: { ref: 'P2' }, dimension: 'boundary' } } })[0].category, 'relationship');
  assert.deepEqual(parse(preference, { ...preference, revisionAction: null }).map(memory => memory.revisionAction), [null, null]);
  assert.equal(parse({ ...cancelled, classification: { category: 'event', revisionAction: 'cancel' } })[0].revisionAction, 'cancel');
  assert.throws(() => parse({ ...correction, classification: { category: 'event', revisionAction: 'cancel' } }), /revisionAction/u);
  for (const candidate of [{ ...visit, revisionAction: '' }, { ...visit, revisionAction: 'unrecognized' }]) {
    assert.throws(() => parse(candidate), /revisionAction/u);
  }

  const built = buildLongTermExtractionInput({ timeZone: 'Asia/Shanghai',
    messages: [{ id: 'museum', role: 'user', speaker: '小夏', timestamp: '2026-08-04T08:00:00Z', text: '昨天我参观了博物馆。' }] });
  assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ ...visit, sourceRefs: ['M0002'] }] }, built), /sourceRefs/u);
  const { sourceRefs, ...wire } = visit;
  const dated = parseGeneratedLongTermExtraction({ memories: [{ ...wire, evidence: sourceRefs,
    time: '2026-08-03' }] }, built).memories[0];
  assert.deepEqual(dated.time, { date: '2026-08-03' });

  const saved = { ...preference, evidence: ['M0001'] };
  assert.deepEqual(parseGeneratedLongTermExtraction({ memories: [saved] }, { messages: built.messages }).memories[0].sourceRefs, ['M0001']);
  assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ ...saved, sourceRefs: ['M0002'] }] }, built), /evidence/u);
});

test('first extraction describes calendar arguments and still accepts legacy absolute event times', () => {
  const { built, request } = buildLongTermExtractionRequest({ timeZone: 'UTC', messages: [
    { id: 'museum', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T09:00:00Z', text: 'My museum visit was yesterday at 13:00.' },
  ] });
  const timeOptions = request.modelSchema.properties.memories.items.properties.time.anyOf;
  assert.ok(timeOptions.some(option => option.properties?.ref && option.properties?.through && option.properties?.clock));
  assert.ok(timeOptions.some(option => option.type === 'string' && option.pattern));
  assert.ok(timeOptions.some(option => option.type === 'null'));
  assert.ok(timeOptions.every(option => !option.properties?.start && !option.properties?.end));
  const event = { classification: { category: 'event' }, title: 'Museum visit', content: 'Lin visited the museum.',
    subject: { name: 'Lin' }, actors: [], reality: 'real', evidenceMode: 'explicit', temporalState: 'completed',
    time: { date: '2026-08-03', start: '2026-08-03T13:00:00Z', end: '2026-08-03T14:00:00Z' },
    confidence: 1, importance: 0.5, sourceRefs: ['M0001'] };
  const { memories: [memory] } = normalizeGeneratedLongTermExtraction({ memories: [event] }, built);
  assert.deepEqual([memory.eventDate, memory.eventStart, memory.eventEnd],
    ['2026-08-03', '2026-08-03T13:00:00.000Z', '2026-08-03T14:00:00.000Z']);
});

test('first extraction normalizes person references before the wire and identity checks', () => {
  const { request, built } = buildLongTermExtractionRequest({ identity: { companionId: 'host', primaryUserId: 'lin', primaryUserName: 'Lin' },
    messages: [{ id: 'walk', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T09:00:00Z', text: 'I walked with Mina after lunch.' }] });
  const base = { classification: { category: 'event' }, title: 'Walk', content: 'Lin walked with Mina.',
    actors: [{ role: 'participant', person: 'E1' }], subject: { ref: 'P2', name: 'Lin' },
    reality: 'real', evidenceMode: 'explicit', temporalState: 'completed', time: null,
    confidence: 1, importance: 0.5, evidence: ['M0001'] };
  const entities = [{ ref: 'E1', kind: 'person', name: 'Mina', aliases: [], evidence: { sourceRef: 'M0001', quote: 'Mina' } }];
  const memories = [base, { ...base, subject: 'E1', actors: [{ role: 'participant', person: 'P2' }] }, {
    ...base, subject: 'P2', classification: { category: 'relationship', target: { counterpart: 'E1', dimension: 'trust' } },
  }];
  const parsed = validateMemoryTaskOutput(request, { entities, memories }).memories;
  assert.deepEqual(parsed.map(memory => memory.subject), [{ ref: 'P2' }, { ref: 'E1' }, { ref: 'P2' }]);
  assert.deepEqual(parsed[0].actors[0].person, { ref: 'E1' });
  assert.deepEqual(parsed[2].target.counterpart, { ref: 'E1' });
  const normalized = normalizeGeneratedLongTermExtraction({ entities, memories }, built).memories;
  assert.equal(normalized[0].subjectKey, 'lin');
  assert.equal(normalized[1].subjectEntityRef, 'E1');
  for (const subject of ['P99', 'Mina', { ref: 'P99', name: 'Lin' }, { ref: 'P2', name: 'Lin', scope: 'shared' }]) {
    assert.throws(() => parseGeneratedLongTermExtraction({ entities, memories: [{ ...base, subject }] }, built));
  }
  const named = [{ ...entities[0], name: "Lin's friend" }];
  assert.equal(normalizeGeneratedLongTermExtraction({ entities: named, memories: [base] }, built).memories.length, 1);
  assert.ok(detectExtractionPersonReviewClues(named[0], built.messages).includes('anchor_not_literal_name'));
  named[0].aliases = ['Mina'];
  assert.equal(normalizeGeneratedLongTermExtraction({ entities: named, memories: [base] }, built).memories.length, 1);
  assert.deepEqual(detectExtractionPersonReviewClues(named[0], built.messages), []);
});

test('inspection shares decoded declarations and preserves partial recovery diagnostics', () => {
  const context = { promptLanguage: 'en' };
  const entity = { ref: 'E1', kind: 'place', name: 'Paris', aliases: [] };
  const invalidEntity = { ...entity, ref: 'E2', aliases: 'not an array' };
  const entities = [entity, invalidEntity];
  const memories = [{ classification: { category: 'event' }, title: 'Visit', content: 'I visited Paris.',
    subject: { name: 'Lin' }, entityRefs: ['E1'], evidenceMode: 'explicit', temporalState: 'completed',
    confidence: 1, importance: 0.5, sourceRefs: ['M0001'] }];
  memories.push({ ...memories[0], entityRefs: ['E2'] });
  const wire = { entities: entities.map(item => ({ ...item, evidence: null, extra: true })), memories };
  const decoded = inspectDecodedLongTermExtraction(decodeLongTermExtractionOutput(wire, context), context);
  const generated = inspectGeneratedLongTermExtraction(wire, context);
  const partial = inspectGeneratedLongTermExtraction(JSON.stringify(wire).slice(0, -2) + ',{"title":', context);
  for (const inspected of [decoded, generated, partial]) {
    assert.deepEqual(inspected.entities, entities);
    assert.equal(inspected.originalCount, 2);
    assert.equal(inspected.output.memories.length, 1);
    assert.deepEqual(inspected.failures.map(({ index }) => index), [1]);
    assert.match(inspected.validationError.message, /entities\[1\]/u);
  }
  assert.equal(partial.rawRemainder, '{"title":');
  const rawPassedAsDecoded = inspectDecodedLongTermExtraction(wire, context);
  assert.equal(rawPassedAsDecoded.output.memories.length, 0);
  assert.deepEqual(rawPassedAsDecoded.failures.map(({ index }) => index), [0, 1]);
});

test('extraction preserves the explicitly named kinship counterpart', () => {
  const identity = { companionId: 'helper', primaryUserId: 'speaker' };
  const { request, built } = buildLongTermExtractionRequest({ identity, systemPrompt: loadLongTermExtractionSystemPrompt(),
    messages: [
      { id: 'mother', role: 'user', speaker: '用户', timestamp: '2026-08-04T08:00:00Z', text: '我妈熊丽珍。' },
      { id: 'father', role: 'user', speaker: '用户', timestamp: '2026-08-04T08:01:00Z', text: '我爸谈国华。' },
    ] });
  assert.doesNotMatch(request.systemPrompt, /熊丽珍|谈国华/u);
  const memories = [['熊丽珍', '母亲'], ['谈国华', '父亲']].map(([name, role], i) => ({
    title: name, content: `P2的${role}是${name}。`, subject: { ref: 'P2' }, actors: [],
    classification: { category: 'relationship', key: role, label: role, target: { counterpart: { name }, dimension: 'role' } },
    evidenceMode: 'explicit', temporalState: 'current', reality: 'real', revisionAction: 'add',
    time: null, confidence: 0.9, importance: 0.75, sourceRefs: [`M000${i + 1}`],
  }));
  const normalized = normalizeGeneratedLongTermExtraction({ memories }, built).memories;
  assert.deepEqual(normalized.map(memory => [memory.subjectKey, memory.stateTarget.counterpartName, memory.stateTarget.relationshipDimension]),
    [['speaker', '熊丽珍', 'role'], ['speaker', '谈国华', 'role']]);
});

for (const language of ['zh', 'en']) test(`compact references preserve directed state targets, changes and evidence: ${language}`, () => {
  const owner = language === 'zh' ? '小铃' : 'Suzu';
  const user = language === 'zh' ? '小夏' : 'Xia';
  const content = language === 'zh' ? '小夏不再信任小铃。' : 'Xia no longer trusts Suzu.';
  const built = buildLongTermExtractionInput({ memoryOwner: owner, userName: user,
    identity: { companionId: 'owner-private', primaryUserId: 'human-private' },
    messages: [{ id: 'correction', role: 'user', speaker: user, timestamp: '2026-08-04T08:00:00Z', text: content }] });
  const candidate = { title: content, content, classification: { category: 'relationship', key: 'trust', label: content,
    target: { counterpart: { ref: 'P1' }, dimension: 'trust' } },
    subject: { ref: 'P2' }, actors: [{ role: 'experiencer', person: { ref: 'P2' }, confidence: 0.8 }],
    reality: 'real', evidenceMode: 'explicit', temporalState: 'current', revisionAction: 'correct',
    time: null, confidence: 0.9, importance: 0.7, sourceRefs: ['M0001'] };
  const original = structuredClone(candidate);
  const memory = normalizeGeneratedLongTermExtraction({ memories: [candidate] }, built).memories[0];
  assert.equal(memory.kind, 'relationship');
  assert.equal(memory.subjectRole, 'user');
  assert.equal(memory.subjectName, user);
  assert.deepEqual(memory.stateTarget, { counterpartRole: 'agent', counterpartName: owner, counterpartKey: 'owner-private', counterpartIdentityStatus: 'bound', relationshipDimension: 'trust', counterpartKind: 'agent',
    counterpartEntityId: built.personModel.actor('P1').entityId });
  assert.equal(memory.revisionAction, 'correct');
  assert.equal(memory.canonicalKey, 'trust');
  assert.equal(memory.content, content);
  assert.deepEqual(memory.actorRoles, [{ role: 'experiencer', actorRole: 'user', actorKey: 'human-private', actorName: user, identityStatus: 'bound', confidence: 0.8,
    entityId: built.personModel.actor('P2').entityId }]);
  assert.deepEqual(memory.sourceRefs, ['M0001']);
  assert.equal(memory.eventDate, '');
  assert.equal(memory.confidence, 0.9);
  assert.equal(memory.importance, 0.7);
  assert.deepEqual(candidate, original);
  assert.doesNotMatch(built.input, /owner-private|human-private/);
});

test('each semantic category retains its domain kind without a second classification decision', () => {
  const expected = { event: ['event', 'not_applicable'], reflection: ['reflection', 'not_applicable'],
    identity: ['fact', 'identity'], belief: ['belief_state', 'belief'], preference: ['preference', 'preference'],
    habit: ['belief_state', 'habit'], disposition: ['belief_state', 'disposition'], value: ['belief_state', 'value'],
    plan: ['plan', 'goal'], commitment: ['commitment', 'goal'], open_loop: ['open_loop', 'goal'],
    capability: ['fact', 'capability'], relationship: ['relationship', 'relationship'],
    affective_association: ['belief_state', 'affective_association'], self_concept: ['belief_state', 'self_concept'], condition: ['fact', 'condition'] };
  const targets = { identity: { identityField: 'relationship_status', fieldCardinality: 'single' },
    belief: { object: { world: 'weather' } }, relationship: { counterpart: { name: 'Suzu' }, dimension: 'trust' },
    affective_association: { trigger: { world: 'rain' } } };
  for (const [category, kinds] of Object.entries(expected)) {
    const classification = { category, ...(category === 'event' ? {} : { key: 'same-fact' }),
      ...(['event', 'reflection'].includes(category) ? {} : { label: 'A supported fact' }),
      ...(targets[category] ? { target: targets[category] } : {}) };
    const memory = normalizeGeneratedLongTermExtraction({ memories: [{ title: 'A supported fact', content: 'Xia stated a fact.',
      classification, subject: category === 'reflection' ? { scope: 'shared', name: '' } : { name: 'Xia' },
      actors: [], reality: 'real', evidenceMode: 'inferred',
      temporalState: 'unknown', revisionAction: 'update', time: null, confidence: 0.8, importance: 0.5, sourceRefs: ['M0001'] }] }).memories[0];
    assert.deepEqual([memory.kind, memory.stateFamily], kinds, category);
    assert.equal(memory.evidenceMode, 'inferred');
    assert.equal(memory.revisionAction, 'update');
    assert.equal(memory.canonicalKey, category === 'event' ? '' : 'same-fact');
  }
});

const shadowSource = { id: 'adoption', role: 'user', speaker: 'Lin', timestamp: '2026-10-12T11:00:00Z',
  text: 'I adopted a puppy. Her name is Shadow!' };
const shadowDeclaration = { ref: 'E1', kind: 'animal', name: 'Shadow', aliases: [],
  evidence: { sourceRef: 'M0001.2', quote: 'Her name is Shadow!' } };
const shadowMemory = { classification: { category: 'event' }, subject: { name: 'Lin' }, actors: [],
  title: 'Adopted Shadow', content: 'Lin adopted a puppy named Shadow.', entityRefs: ['E1'],
  reality: 'real', evidenceMode: 'explicit', temporalState: 'historical', time: null,
  confidence: 1, importance: 0.6, evidence: ['M0001.1', 'M0001.2'] };

test('entity evidence in a numbered fragment resolves to the original message in the archive', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const identity = { companionId: 'owner', primaryUserId: 'lin', primaryUserName: 'Lin' };
  const built = buildLongTermExtractionInput({ identity, repository, messages: [shadowSource] });
  const { output } = inspectGeneratedLongTermExtraction({ entities: [shadowDeclaration], memories: [shadowMemory] }, built);
  assert.equal(output.memories.length, 1);
  const [memory] = output.memories;
  assert.deepEqual(memory.sourceRefs, ['M0001']);
  assert.equal(memory.entityMentions[0].evidence.sourceRef, 'M0001');
  const archived = archiveLongTermEvidence({ repository, agentId: 'owner', identity,
    messages: built.messages, generatedMemories: output.memories, batchId: 'adoption' });
  const [{ memoryId, status }] = archived.candidateResults;
  assert.equal(status, 'created');
  assert.equal(repository.listMemorySources(memoryId)[0].content, shadowSource.text);
  assert.ok(repository.listMemoryEntities(memoryId).some(entity => entity.kind === 'animal' && entity.canonical_name === 'Shadow'));
});

test('entity evidence corrects only a unique verbatim quote within the cited parent message', () => {
  const built = buildLongTermExtractionInput({ messages: [shadowSource,
    { ...shadowSource, id: 'repeated', text: 'Shadow! Shadow! The puppy is napping.' },
    { ...shadowSource, id: 'other', text: 'The puppy went outside.' }] });
  const { entityRefs, ...independent } = shadowMemory;
  const otherMemory = { ...independent, title: 'Adopted a puppy', content: 'Lin adopted a puppy.', evidence: ['M0001.1'] };
  const supported = { ...shadowDeclaration, evidence: { sourceRef: 'M0001', quote: shadowDeclaration.evidence.quote } };
  assert.equal(parseGeneratedLongTermExtraction({ entities: [supported], memories: [shadowMemory] }, built).memories.length, 1);
  for (const sourceRef of ['M0001.1', 'M0001.3']) {
    const quote = shadowDeclaration.evidence.quote;
    const entities = [{ ...shadowDeclaration, evidence: { sourceRef, quote } }];
    const [memory] = normalizeGeneratedLongTermExtraction({ entities, memories: [shadowMemory] }, built).memories;
    const start = shadowSource.text.indexOf(quote);
    assert.deepEqual(memory.entityMentions[0].evidence,
      { sourceRef: 'M0001', fragmentRef: 'M0001.2', quote, start_utf16: start, end_utf16: start + quote.length });
  }
  for (const [sourceRef, quote] of [
    ['M0004.2', shadowDeclaration.evidence.quote],
    ['M0001', 'Her name is Luna!'],
  ]) {
    const entities = [{ ...shadowDeclaration, kind: 'person', evidence: { sourceRef, quote } }];
    assert.throws(() => parseGeneratedLongTermExtraction({ entities, memories: [shadowMemory] }, built));
    const { output, failures } = inspectGeneratedLongTermExtraction({ entities, memories: [shadowMemory, otherMemory] }, built);
    assert.deepEqual(failures.map(failure => failure.index), [0]);
    assert.deepEqual(output.memories.map(memory => memory.content), [otherMemory.content]);
  }
});

test('a person cited in a fragment keeps the occurrence selected within the message', () => {
  const text = 'Mira called first. Mira called again.';
  const built = buildLongTermExtractionInput({ messages: [{ ...shadowSource, id: 'calls', text }] });
  const entities = [{ ref: 'E1', kind: 'person', name: 'Mira', aliases: [], evidence: { sourceRef: 'M0001.2', quote: 'Mira' } }];
  const memories = [{ ...shadowMemory, subject: { ref: 'E1' }, title: 'Second call', content: 'Mira called again.', evidence: ['M0001.2'] }];
  const [memory] = normalizeGeneratedLongTermExtraction({ entities, memories }, built).memories;
  const { sourceRef, quote, start_utf16: start, end_utf16: end } = memory.entityMentions[0].evidence;
  assert.equal(sourceRef, 'M0001');
  assert.equal(start, text.lastIndexOf('Mira'));
  assert.equal(text.slice(start, end), quote);
});


test('separate archive connections preserve distinct homonyms in the same batch', () => {
  const directory = createTestDirectory(path.join(os.tmpdir(), 'entity-archive-lock-'));
  const databasePath = path.join(directory, 'memory.db');
  const databaseA = closeAfterTests(openMemoryDatabase(databasePath, { timeout: 20 }));
  const databaseB = closeAfterTests(openMemoryDatabase(databasePath, { timeout: 20 }));
  const repositoryA = new MemoryRepository(databaseA), repositoryB = new MemoryRepository(databaseB);
  const identity = { companionId: 'a', companionName: 'Suzu', primaryUserId: 'u', primaryUserName: 'Lin' };
  const built = buildLongTermExtractionInput({ identity, messages: [
    { id: 'france', role: 'user', speaker: 'Lin', text: 'I visited Paris in France.' },
    { id: 'texas', role: 'user', speaker: 'Lin', text: 'I visited Paris in Texas.' },
  ] });
  const base = { title: 'Paris', content: 'Lin visited Paris in France.', classification: { category: 'event' }, subject: { ref: 'P2' },
    actors: [], reality: 'real', evidenceMode: 'explicit', temporalState: 'historical', revisionAction: 'add', time: null,
    confidence: 1, importance: 0.5, sourceRefs: ['M0001'], entityRefs: ['E1'] };
  const rows = normalizeGeneratedLongTermExtraction({ entities: [
    { ref: 'E1', kind: 'place', name: 'Paris', aliases: ['Paris France'] },
    { ref: 'E2', kind: 'place', name: 'Paris', aliases: ['Paris Texas'] },
  ], memories: [base, { ...base, content: 'Lin visited Paris in Texas.', sourceRefs: ['M0002'], entityRefs: ['E2'] }] }, built).memories;
  repositoryA.upsertEntity({ id: 'existing-paris', agentId: 'a', kind: 'place', canonicalName: 'Paris' });
  const archive = (repository, row, index) => archiveLongTermEvidence({ repository, agentId: 'a', identity, messages: built.messages,
    generatedMemories: [row], batchId: 'shared-batch', candidateIndexOffset: index });
  const firstResult = archive(repositoryA, rows[1], 1);
  const secondResult = archive(repositoryB, rows[0], 0);
  assert.equal(firstResult.memoriesStored, 1); assert.equal(secondResult.memoriesStored, 1);
  const entity = (repository, result) => repository.listMemoryEntities(result.candidateResults[0].memoryId).find(item => item.kind === 'place');
  const texas = entity(repositoryA, firstResult), france = entity(repositoryB, secondResult);
  assert.notEqual(texas.id, france.id, 'Distinct places with the same name keep their own identities.');
  assert.equal(repositoryA.getIngestionDecisionByBatchCandidate('a', 'shared-batch', 0).candidate.entityBindings.E1, france.id);
  assert.equal(repositoryA.getIngestionDecisionByBatchCandidate('a', 'shared-batch', 1).candidate.entityBindings.E2, texas.id);
});

test('first extraction omits relationship judgment and roleCode from the model contract while keeping prompt wording clear', () => {
  for (const [language, text] of [['zh', '测试对话。'], ['en', 'Hello there.']]) {
    const { request } = buildLongTermExtractionRequest({
      messages: [{ id: '1', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T08:00:00Z', text }],
    });
    const relationshipTarget = request.modelSchema.properties.memories.items.properties.target.anyOf
      .find(branch => branch.properties?.counterpart);
    assert.deepEqual(Object.keys(relationshipTarget.properties).sort(), ['counterpart', 'dimension']);
    assert.deepEqual(relationshipTarget.required.sort(), ['counterpart', 'dimension']);
    assert.doesNotMatch(request.systemPrompt, /same_person|matchRef|counterpart_name/u);
    if (language === 'en') {
      assert.doesNotMatch(request.systemPrompt, /\bholder\b/u);
      assert.match(request.systemPrompt, /\[subject, relation, counterpart\]/u);
    } else {
      assert.doesNotMatch(request.systemPrompt, /持有人/u);
      assert.match(request.systemPrompt, /\[主体, 关系, 对端\]/u);
    }
  }
});

test('person anchor allows possessive and relational forms of address while rejecting mismatched names', () => {
  const identity = { companionId: 'host', companionName: 'Suzu', primaryUserId: 'jolene', primaryUserName: 'Jolene' };
  const built = buildLongTermExtractionInput({ identity, messages: [
    { id: 'm1', role: 'user', speaker: 'Jolene', timestamp: '2026-08-04T09:00:00Z', text: 'I went hiking with my partner and called my dad.' },
    { id: 'm2', role: 'user', speaker: 'Jolene', timestamp: '2026-08-04T09:05:00Z', text: 'My husband cooked dinner.' },
  ] });
  const entities = [
    { ref: 'E1', kind: 'person', name: "Jolene's partner", aliases: [], evidence: { sourceRef: 'M0001', quote: 'my partner' } },
    { ref: 'E2', kind: 'person', name: "Jolene's dad", aliases: [], evidence: { sourceRef: 'M0001', quote: 'my dad' } },
    { ref: 'E3', kind: 'person', name: "Jolene's husband", aliases: [], evidence: { sourceRef: 'M0002', quote: 'My husband' } },
  ];
  const memories = [
    { classification: { category: 'event' }, title: 'Hiking', content: "⟦P2⟧ went hiking with Jolene's partner.",
      subject: { ref: 'P2' }, actors: [{ role: 'participant', person: { ref: 'E1' } }], entityRefs: ['E1'],
      reality: 'real', evidenceMode: 'explicit', temporalState: 'completed', time: null, confidence: 1, importance: 0.7, evidence: ['M0001'] },
    { classification: { category: 'relationship', target: { counterpart: { ref: 'E2' }, dimension: 'role' } },
      title: 'Dad', content: "Jolene's dad is ⟦P2⟧'s father.", subject: { ref: 'P2' }, actors: [], entityRefs: ['E2'],
      reality: 'real', evidenceMode: 'explicit', temporalState: 'current', time: null, confidence: 1, importance: 0.7, evidence: ['M0001'] },
    { classification: { category: 'event' }, title: 'Dinner', content: "Jolene's husband cooked dinner.",
      subject: { ref: 'E3' }, actors: [], entityRefs: ['E3'],
      reality: 'real', evidenceMode: 'explicit', temporalState: 'completed', time: null, confidence: 1, importance: 0.7, evidence: ['M0002'] },
  ];
  const normalized = normalizeGeneratedLongTermExtraction({ entities, memories }, built).memories;
  assert.equal(normalized.length, 3);
  assert.equal(normalized[0].entityMentions[0].evidence.quote, 'my partner');
  assert.ok(normalized[0].personSpans.content.some(span => span.entity_id === normalized[0].entityMentions[0].entityId));
  assert.equal(normalized[1].entityMentions[0].evidence.quote, 'my dad');
  assert.equal(normalized[2].entityMentions[0].evidence.quote, 'My husband');

  const zhBuilt = buildLongTermExtractionInput({ identity: { companionId: 'host', companionName: '小铃', primaryUserId: 'xia', primaryUserName: '小夏' },
    messages: [{ id: 'z1', role: 'user', speaker: '小夏', timestamp: '2026-08-04T09:00:00Z', text: '我妈今天来家里做饭了。' }] });
  const zhMemories = normalizeGeneratedLongTermExtraction({
    entities: [{ ref: 'E1', kind: 'person', name: '小夏的妈', aliases: [], evidence: { sourceRef: 'M0001', quote: '我妈' } }],
    memories: [{ classification: { category: 'event' }, title: '做饭', content: '小夏的妈来家里做饭了。',
      subject: { ref: 'E1' }, actors: [], entityRefs: ['E1'], reality: 'real', evidenceMode: 'explicit',
      temporalState: 'completed', time: null, confidence: 1, importance: 0.7, evidence: ['M0001'] }],
  }, zhBuilt).memories;
  assert.equal(zhMemories.length, 1);

  const mismatched = { ref: 'E2', kind: 'person', name: "Jolene's mom", aliases: [], evidence: { sourceRef: 'M0001', quote: 'my dad' } };
  assert.equal(normalizeGeneratedLongTermExtraction({ entities: [mismatched], memories: [memories[1]] }, built).memories.length, 1);
  assert.ok(detectExtractionPersonReviewClues(mismatched, built.messages).includes('anchor_not_literal_name'));
});

test('person anchor aligns kinship synonyms and word-bounded phrase quotes while rejecting mismatches', () => {
  const identity = { companionId: 'host', companionName: 'Jolene', primaryUserId: 'deborah', primaryUserName: 'Deborah' };
  const built = buildLongTermExtractionInput({ identity, messages: [
    { id: 'm1', role: 'user', speaker: 'Deborah', timestamp: '2026-08-04T09:00:00Z', text: 'I lost my dad two days ago, and I still miss my mom every day.' },
    { id: 'm2', role: 'assistant', speaker: 'Jolene', timestamp: '2026-08-04T09:05:00Z', text: 'me and my partner played Detroit last week with our friend Mina.' },
  ] });
  const entities = [
    { ref: 'E1', kind: 'person', name: "Deborah's father", aliases: [], evidence: { sourceRef: 'M0001', quote: 'my dad' } },
    { ref: 'E2', kind: 'person', name: "Deborah's mother", aliases: [], evidence: { sourceRef: 'M0001', quote: 'my mom' } },
    { ref: 'E3', kind: 'person', name: "Jolene's partner", aliases: [], evidence: { sourceRef: 'M0002', quote: 'me and my partner' } },
  ];
  const memories = [
    { classification: { category: 'event' }, title: "Deborah's father passed away", content: "Deborah's father passed away two days earlier.",
      subject: { ref: 'E1' }, actors: [{ role: 'experiencer', person: { ref: 'P2' } }], entityRefs: ['E1'],
      reality: 'real', evidenceMode: 'explicit', temporalState: 'completed', time: null, confidence: 1, importance: 0.9, evidence: ['M0001'] },
    { classification: { category: 'identity', target: { identityField: 'other', fieldCardinality: 'single' } },
      title: "Deborah's mother", content: "Deborah's mother is missed by ⟦P2⟧.", subject: { ref: 'E2' }, actors: [], entityRefs: ['E2'],
      reality: 'real', evidenceMode: 'explicit', temporalState: 'current', time: null, confidence: 0.9, importance: 0.7, evidence: ['M0001'] },
    { classification: { category: 'event' }, title: 'Gaming', content: "⟦P1⟧ played Detroit with Jolene's partner.",
      subject: { ref: 'P1' }, actors: [{ role: 'participant', person: { ref: 'E3' } }], entityRefs: ['E3'],
      reality: 'real', evidenceMode: 'explicit', temporalState: 'completed', time: null, confidence: 0.9, importance: 0.6, evidence: ['M0002'] },
  ];
  const normalized = normalizeGeneratedLongTermExtraction({ entities, memories }, built).memories;
  assert.equal(normalized.length, 3);
  assert.equal(normalized[0].entityMentions[0].evidence.quote, 'my dad');
  assert.equal(normalized[1].entityMentions[0].evidence.quote, 'my mom');
  assert.equal(normalized[2].entityMentions[0].evidence.quote, 'me and my partner');
  assert.ok(normalized[0].personSpans.content.some(span => span.entity_id === normalized[0].entityMentions[0].entityId));
  assert.ok(normalized[2].personSpans.content.some(span => span.entity_id === normalized[2].entityMentions[0].entityId));

  const zhBuilt = buildLongTermExtractionInput({ identity: { companionId: 'host', companionName: '小铃', primaryUserId: 'xia', primaryUserName: '小夏' },
    messages: [{ id: 'z1', role: 'user', speaker: '小夏', timestamp: '2026-08-04T09:00:00Z', text: '我和我爸去看了我继爸。' }] });
  const zhMemories = normalizeGeneratedLongTermExtraction({
    entities: [{ ref: 'E1', kind: 'person', name: '小夏的父亲', aliases: [], evidence: { sourceRef: 'M0001', quote: '我和我爸' } }],
    memories: [{ classification: { category: 'event' }, title: '出门', content: '小夏的父亲和⟦P2⟧一起出门。',
      subject: { ref: 'E1' }, actors: [], entityRefs: ['E1'], reality: 'real', evidenceMode: 'explicit',
      temporalState: 'completed', time: null, confidence: 1, importance: 0.7, evidence: ['M0001'] }],
  }, zhBuilt).memories;
  assert.equal(zhMemories.length, 1);

  for (const [name, sourceRef, quote] of [
    ["Deborah's mother", 'M0001', 'my dad'], ["Deborah's father", 'M0001', 'my mom'],
    ['Mina', 'M0002', 'friend'], ["Jolene's art", 'M0002', 'me and my partner'],
  ]) {
    const decl = { ref: 'E1', kind: 'person', name, aliases: [], evidence: { sourceRef, quote } };
    assert.equal(normalizeGeneratedLongTermExtraction({ entities: [decl], memories: [{ ...memories[0], evidence: [sourceRef] }] }, built).memories.length, 1);
    assert.ok(detectExtractionPersonReviewClues(decl, built.messages).includes('anchor_not_literal_name'), `${name} vs ${quote}`);
  }
  const stepfatherDecl = { ref: 'E1', kind: 'person', name: '小夏的父亲', aliases: [], evidence: { sourceRef: 'M0001', quote: '我继爸' } };
  assert.equal(normalizeGeneratedLongTermExtraction({
    entities: [stepfatherDecl],
    memories: [{ classification: { category: 'event' }, title: '探望', content: '小夏的父亲。', subject: { ref: 'E1' }, actors: [], entityRefs: ['E1'], reality: 'real', evidenceMode: 'explicit', temporalState: 'completed', time: null, confidence: 1, importance: 0.7, evidence: ['M0001'] }],
  }, zhBuilt).memories.length, 1);
  assert.ok(detectExtractionPersonReviewClues(stepfatherDecl, zhBuilt.messages).includes('anchor_not_literal_name'));
});

test('extraction decoder normalizes temporalState ongoing to in_progress', () => {
  const built = buildLongTermExtractionInput({
    messages: [{ id: 'm1', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T09:00:00Z', text: 'I am working on my thesis.' }],
  });
  const memories = [
    { classification: { category: 'event' }, title: 'Thesis work', content: 'Lin is working on their thesis.',
      subject: { ref: 'P2' }, actors: [], reality: 'real', evidenceMode: 'explicit', temporalState: 'ongoing',
      time: null, confidence: 0.9, importance: 0.7, evidence: ['M0001'] },
    { classification: { category: 'plan' }, title: 'Thesis plan', content: 'Lin plans to finish the thesis.',
      subject: { ref: 'P2' }, actors: [], reality: 'real', evidenceMode: 'explicit', temporalState: 'ongoing',
      time: null, confidence: 0.9, importance: 0.7, evidence: ['M0001'] },
  ];
  const parsed = parseGeneratedLongTermExtraction({ memories }, built).memories;
  assert.deepEqual(parsed.map(item => [item.temporalState, item.revisionAction]), [['in_progress', 'add'], ['in_progress', null]]);
});

test('non-person E declarations decode across title, content, state labels and retrieval even without entityId, evidence or entityRefs', async t => {
  const { root, database, repository } = temporaryDatabase();
  const databasePath = path.join(root, 'memory.db');
  t.after(() => { database.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const agentId = dialogueOwner;
  const built = buildLongTermExtractionInput({
    repository,
    identity: { ...dialogueIdentity, agentId },
    messages: [{
      id: 'm-non-person',
      role: 'user',
      speaker: 'Lin',
      timestamp: '2026-09-05T09:45:00Z',
      text: '今天带小橘路过清溪茶馆，回来又给它下单了一盏台灯。',
    }],
  });
  const entities = [
    { ref: 'E4', kind: 'animal', name: '小橘', aliases: [], evidence: { sourceRef: 'M0001', quote: '小橘' } },
    { ref: 'E5', kind: 'place', name: '清溪茶馆', aliases: [] },
    { ref: 'E8', kind: 'object', name: '台灯', aliases: [] },
  ];
  const eventDraft = {
    ...evidenceEvent,
    title: '⟦P2⟧带⟦E4⟧路过⟦E5⟧并买⟦E8⟧',
    content: String.raw`⟦P2⟧带⟦E4⟧路过⟦E5⟧，给⟦E4⟧买了⟦E8⟧，笔记里留着 \⟦E4\⟧ 和 ⟦E99⟧。`,
    entityRefs: ['E4', 'E8'],
  };
  const planDraft = {
    category: 'plan',
    title: '给⟦E4⟧换上⟦E8⟧',
    content: '⟦P2⟧计划给⟦E4⟧用上新买的⟦E8⟧。',
    subject: { ref: 'P2' },
    actors: [],
    reality: 'real',
    evidenceMode: 'explicit',
    temporalState: 'planned',
    confidence: 0.9,
    importance: 0.6,
    evidence: ['M0001'],
  };
  assert.deepEqual(extractionEntityReferences(eventDraft).sort(), ['E4', 'E5', 'E8', 'E99']);
  assert.deepEqual(extractionEntityReferences(planDraft).sort(), ['E4', 'E8']);
  assert.deepEqual(extractionEntityReferences({ category: 'plan', label: '给⟦E4⟧', key: '换上⟦E8⟧' }).sort(), ['E4', 'E8']);
  assert.deepEqual(extractionEntityReferences({ content: String.raw`字面 \⟦E4\⟧ 不算引用，真正引用 \\⟦E5⟧。` }), ['E5']);

  const draft = { entities, memories: [eventDraft, planDraft] };
  const storedDraft = JSON.parse(JSON.stringify(mapExtractionDraft(draft, built.personModel)));
  assert.deepEqual(extractionEntityReferences(storedDraft.memories[0]).sort(), ['E4', 'E5', 'E8', 'E99']);
  const restoredDraft = mapExtractionDraft(storedDraft, built.personModel, { toWire: true });

  const { memories } = normalizeGeneratedLongTermExtraction(restoredDraft, built);
  assert.equal(memories[0].title, '用户带小橘路过清溪茶馆并买台灯');
  assert.equal(memories[0].content, '用户带小橘路过清溪茶馆，给小橘买了台灯，笔记里留着 ⟦E4⟧ 和 ⟦E99⟧。');
  assert.equal(memories[1].title, '给小橘换上台灯');
  assert.equal(memories[1].content, '用户计划给小橘用上新买的台灯。');
  assert.equal(memories[1].stateLabel, '给小橘换上台灯');
  assert.doesNotMatch(memories[1].stateLabel, /⟦E[1-9]\d*⟧/u);

  const report = archiveLongTermEvidence({
    repository,
    agentId,
    identity: dialogueIdentity,
    batchId: 'non-person-e-decode',
    messages: built.messages,
    generatedMemories: memories,
  });
  assert.equal(report.memoriesStored, 1);
  assert.equal(report.stateAnalysisRequestsQueued, 1);

  const eventId = report.candidateResults[0].memoryId;
  const stored = repository.getMemory(eventId);
  assert.equal(stored.title, '用户带小橘路过清溪茶馆并买台灯');
  assert.equal(stored.content, '用户带小橘路过清溪茶馆，给小橘买了台灯，笔记里留着 ⟦E4⟧ 和 ⟦E99⟧。');
  assert.doesNotMatch(stored.title, /⟦E[1-9]\d*⟧/u);
  assert.doesNotMatch(stored.content, /⟦E(?:5|8)⟧/u);
  const spans = repository.listMemoryPersonSpans(eventId);
  for (const span of [...spans.title, ...spans.content]) {
    const entity = repository.getEntity(agentId, span.entity_id);
    assert.ok(['person', 'agent'].includes(entity.kind), `Unexpected non-person span for ${entity.kind}`);
  }
  assert.deepEqual(
    repository.listMemoryEntities(eventId).map(entity => entity.canonical_name).sort(),
    ['Lin', '小橘', '台灯', '清溪茶馆'].sort(),
  );

  const retrieved = await retrieveMemories({
    databasePath,
    agentId,
    query: '小橘 清溪茶馆 台灯',
    options: { execution: 'inline' },
  });
  assert.match(retrieved.context, /小橘/u);
  assert.match(retrieved.context, /清溪茶馆/u);
  assert.match(retrieved.context, /台灯/u);
  assert.doesNotMatch(retrieved.context, /⟦E(?:5|8)⟧/u);
});

test('clause-length person evidence quote anchors only the person name or alias span rather than the full clause', async t => {
  const { root, database, repository } = temporaryDatabase();
  const databasePath = path.join(root, 'memory.db');
  t.after(() => { database.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const agentId = dialogueOwner;
  const built = buildLongTermExtractionInput({
    repository,
    identity: { ...dialogueIdentity, agentId },
    messages: [{
      id: 'm-weigh',
      role: 'user',
      speaker: 'Lin',
      timestamp: '2026-09-05T10:00:00Z',
      text: '今天带小橘去宠物诊所称体重，四公斤，苏禾说刚刚好。后来苏店长说刚刚好不用减肥。',
    }],
  });
  const entities = [
    { ref: 'E3', kind: 'person', name: '苏禾', aliases: ['苏店长'], evidence: { sourceRef: 'M0001', quote: '苏禾说刚刚好' } },
    { ref: 'E4', kind: 'animal', name: '小橘', aliases: [] },
    { ref: 'E5', kind: 'place', name: '宠物诊所', aliases: [] },
  ];
  const { memories } = normalizeGeneratedLongTermExtraction({
    entities,
    memories: [{
      ...evidenceEvent,
      title: '带⟦E4⟧去⟦E5⟧称体重',
      content: '⟦P2⟧当天带⟦E4⟧去⟦E5⟧称体重，称得四公斤，苏禾说刚刚好。',
      entityRefs: ['E3', 'E4', 'E5'],
    }],
  }, built);
  const [memory] = memories;
  assert.equal(memory.content, '用户当天带小橘去宠物诊所称体重，称得四公斤，苏禾说刚刚好。');
  const suheId = memory.entityMentions.find(item => item.ref === 'E3').entityId;
  const suheSpans = memory.personSpans.content.filter(span => span.entity_id === suheId);
  assert.deepEqual(
    suheSpans.map(span => memory.content.slice(span.start_utf16, span.end_utf16)),
    ['苏禾'],
  );

  const aliasNormalized = normalizeGeneratedLongTermExtraction({
    entities: [{ ref: 'E3', kind: 'person', name: '苏禾', aliases: ['苏店长'], evidence: { sourceRef: 'M0001', quote: '苏店长说刚刚好' } }],
    memories: [{ ...evidenceEvent, title: '称重评价', content: '苏店长说刚刚好不用减肥。', entityRefs: ['E3'] }],
  }, built).memories[0];
  const aliasId = aliasNormalized.entityMentions[0].entityId;
  assert.deepEqual(
    aliasNormalized.personSpans.content.filter(span => span.entity_id === aliasId)
      .map(span => aliasNormalized.content.slice(span.start_utf16, span.end_utf16)),
    ['苏店长'],
  );

  archiveLongTermEvidence({
    repository,
    agentId,
    identity: dialogueIdentity,
    batchId: 'clause-quote-anchor',
    messages: built.messages,
    generatedMemories: [memory],
  });
  const retrieved = await retrieveMemories({
    databasePath,
    agentId,
    query: '带小橘去宠物诊所称体重',
    options: { execution: 'inline' },
  });
  assert.match(retrieved.context, /苏禾说刚刚好/u);
  assert.doesNotMatch(retrieved.context, /称得四公斤，人物/u);
});

test('flattened initial and repair model contracts omit classification and object/trigger wrappers without duplicating fields', async () => {
  for (const [language, text] of [['zh', '今天去了公园。'], ['en', 'I went to the park today.']]) {
    const { request } = buildLongTermExtractionRequest({
      messages: [{ id: '1', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T08:00:00Z', text }],
    });
    const repairRequest = { schemaName: 'long-term-memory-extraction-repair-v5', schema: extractionRepairModelSchema('drafts', language),
      modelSchema: extractionRepairModelSchema('drafts', language) };
    for (const req of [request, repairRequest]) {
      let contract = '';
      const generate = createOpenAiCompatibleStructuredGenerator({
        connection: { baseUrl: 'https://fixture.test', apiKey: 'fixture', model: 'fixture' },
        fetchImpl: async (_url, { body }) => {
          contract = modelOutputContract(JSON.parse(body));
          return Response.json({ choices: [{ message: { content: req === request ? '{"memories":[]}' : '{"results":[]}' } }] });
        },
      });
      await generate(req);
      assert.doesNotMatch(contract, /^\s*classification\??:/mu);
      assert.doesNotMatch(contract, /\{\s*object:/u);
      assert.doesNotMatch(contract, /\{\s*trigger:/u);
      assert.equal(contract.match(/^\s*category: /gmu).length, 1);
      assert.equal(contract.match(/^\s*target\?: /gmu).length, 1);
      assert.equal(contract.match(/^\s*temporalState: /gmu).length, 1);
    }
  }
});

test('flattened extraction parses and normalizes all 16 categories, strips optional blanks, and rejects invalid target nesting', () => {
  const identity = { companionId: 'suzu', companionName: 'Suzu', primaryUserId: 'lin', primaryUserName: 'Lin' };
  const built = buildLongTermExtractionInput({ identity, messages: [
    { id: 'm1', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T09:00:00Z', text: 'I walked in the park with Mina.' },
  ] });
  const entities = [{ ref: 'E1', kind: 'person', name: 'Mina', aliases: [], evidence: { sourceRef: 'M0001', quote: 'Mina' } }];
  const base = { title: 'Note', content: '⟦P2⟧ walked in the park with ⟦E1⟧.', subject: { ref: 'P2' }, actors: [],
    reality: 'real', evidenceMode: 'explicit', temporalState: 'current', time: null, confidence: 0.9, importance: 0.6, evidence: ['M0001'] };
  const cases = [
    { category: 'event', target: null, key: '', expected: ['event', 'not_applicable'] },
    { category: 'reflection', target: null, expected: ['reflection', 'not_applicable'] },
    { category: 'reflection', subject: { ref: 'P1' }, target: { world: '公园' }, expected: ['reflection', 'not_applicable'], targetRole: 'world', targetName: '公园', prefix: 'object' },
    { category: 'identity', target: { identityField: 'occupation', fieldCardinality: 'single' }, expected: ['fact', 'identity'] },
    { category: 'belief', target: { ref: 'E1' }, expected: ['belief_state', 'belief'], targetRole: 'other', targetName: 'Mina', prefix: 'object', entityRef: 'E1' },
    { category: 'affective_association', target: { world: '公园' }, expected: ['belief_state', 'affective_association'], targetRole: 'world', targetName: '公园', prefix: 'trigger' },
    { category: 'relationship', target: { counterpart: { ref: 'P1' }, dimension: 'trust' }, expected: ['relationship', 'relationship'], targetRole: 'agent', targetName: 'Suzu', prefix: 'counterpart' },
    ...['preference', 'habit', 'disposition', 'value', 'plan', 'commitment', 'open_loop', 'capability', 'self_concept', 'condition']
      .map(category => ({ category, target: null, expected: [
        ['preference', 'plan', 'commitment', 'open_loop'].includes(category) ? category
          : ['capability', 'condition'].includes(category) ? 'fact' : 'belief_state',
        ['plan', 'commitment', 'open_loop'].includes(category) ? 'goal' : category,
      ] })),
  ];
  for (const item of cases) {
    const draft = { ...base, category: item.category, ...(item.subject ? { subject: item.subject } : {}),
      ...(Object.hasOwn(item, 'target') ? { target: item.target } : {}), ...(Object.hasOwn(item, 'key') ? { key: item.key } : {}) };
    const [memory] = normalizeGeneratedLongTermExtraction({ entities, memories: [draft] }, built).memories;
    assert.deepEqual([memory.kind, memory.stateFamily], item.expected, item.category);
    if (item.category === 'identity') {
      assert.deepEqual(memory.stateTarget, { identityField: 'occupation', fieldCardinality: 'single' });
    } else if (item.prefix) {
      assert.equal(memory.stateTarget[`${item.prefix}Role`], item.targetRole);
      assert.equal(memory.stateTarget[`${item.prefix}Name`], item.targetName);
      if (item.entityRef) assert.equal(memory.stateTarget[`${item.prefix}EntityRef`], item.entityRef);
    } else {
      assert.equal(memory.stateTarget, undefined);
    }
    if (item.category === 'belief') {
      assert.ok(memory.entityMentions.some(entity => entity.ref === 'E1'));
    }
  }
  const reflectionWithoutTarget = normalizeGeneratedLongTermExtraction({ memories: [{ ...base, category: 'reflection' }] }, built).memories[0];
  assert.equal(reflectionWithoutTarget.kind, 'reflection');
  assert.equal(reflectionWithoutTarget.stateTarget, undefined);
  assert.equal(Object.hasOwn(parseGeneratedLongTermExtraction({ memories: [{ ...base, category: 'event', key: 'unexpected-key' }] }, built).memories[0], 'key'), false);
  assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ ...base, category: 'relationship',
    target: { counterpart: { ref: 'P2' }, dimension: 'trust' } }] }, built), /target\.counterpart/u);
  for (const invalidTarget of [
    { trigger: { object: { world: '公园' } } },
    { object: { world: '公园' }, extra: 1 },
    { trigger: { world: '公园' } },
  ]) {
    assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ ...base, category: 'belief', target: invalidTarget }] }, built), /target/u);
  }
  assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ ...base, category: 'affective_association',
    target: { object: { world: '公园' } } }] }, built), /target/u);
});

test('legacy classification and object/trigger target wrappers decode losslessly while top-level conflicts still fail', () => {
  const identity = { companionId: 'suzu', companionName: 'Suzu', primaryUserId: 'lin', primaryUserName: 'Lin' };
  const built = buildLongTermExtractionInput({ identity, messages: [
    { id: 'm1', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T09:00:00Z', text: 'Rain reminds me of the park.' },
  ] });
  const common = { title: 'Rain and park', content: 'Rain reminds ⟦P2⟧ of the park.', subject: { ref: 'P2' }, actors: [],
    reality: 'real', evidenceMode: 'explicit', temporalState: 'current', time: null, confidence: 0.9, importance: 0.5, sourceRefs: ['M0001'] };
  const legacyOutputs = [
    { ...common, classification: { category: 'belief', key: 'park-belief', label: 'Park belief', target: { object: { world: 'the park' } } } },
    { ...common, classification: { category: 'affective_association', key: 'rain-calm', label: 'Rain calm', target: { trigger: { world: 'rain' } } } },
    { ...common, classification: { category: 'reflection', key: 'rain-reflection', target: { object: { world: 'rain' } } }, subject: { ref: 'P1' } },
  ];
  const flatOutputs = [
    { ...common, category: 'belief', key: 'park-belief', label: 'Park belief', target: { world: 'the park' } },
    { ...common, category: 'affective_association', key: 'rain-calm', label: 'Rain calm', target: { world: 'rain' } },
    { ...common, category: 'reflection', key: 'rain-reflection', target: { world: 'rain' }, subject: { ref: 'P1' } },
  ];
  assert.deepEqual(
    normalizeGeneratedLongTermExtraction({ memories: legacyOutputs }, built).memories,
    normalizeGeneratedLongTermExtraction({ memories: flatOutputs }, built).memories,
  );
  assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ ...flatOutputs[0],
    classification: { category: 'belief', target: { object: { world: 'other' } } } }] }, built), /target/u);
  assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ ...common, category: 'event',
    classification: { category: 'preference' } }] }, built), /category/u);
});

test('extraction decodes person and entity placeholders in person.name, entities[].name/aliases, and target.world while rejecting dangling refs', () => {
  const identity = {
    agentId: 'extraction-agent',
    companionId: 'extraction-agent',
    companionName: '小安',
    primaryUserId: 'test-user',
    primaryUserName: '用户',
    unresolvedActorScope: 'scope-decode-placeholders',
  };
  const built = buildLongTermExtractionInput({
    identity,
    messages: [
      { id: 'm1', role: 'user', speaker: '用户', timestamp: '2026-09-10T10:00:00Z',
        text: '我爸过两天来苏州住几天，他腰不行坐不了软的；下午和方宁以及她朋友去清溪茶馆喝茶聊天，心里挺松快。' },
    ],
  });
  const userRef = built.personModel.reference(built.participants.find(p => p.actorRole === 'user'));
  const agentRef = built.personModel.reference(built.participants.find(p => p.actorRole === 'agent'));

  const entities = [
    { ref: 'E1', kind: 'person', name: `⟦${userRef}⟧的父亲`, aliases: [`⟦${userRef}⟧爸`], evidence: { sourceRef: 'M0001', quote: '我爸' } },
    { ref: 'E2', kind: 'person', name: '方宁', aliases: [], evidence: { sourceRef: 'M0001', quote: '方宁' } },
    { ref: 'E3', kind: 'place', name: '清溪茶馆', aliases: [] },
    { ref: 'E4', kind: 'person', name: '⟦E2⟧的朋友', aliases: ['⟦E2⟧同行人'], evidence: { sourceRef: 'M0001', quote: '她朋友' } },
  ];
  const base = {
    reality: 'real', evidenceMode: 'explicit', temporalState: 'current',
    time: null, confidence: 0.9, importance: 0.6, sourceRefs: ['M0001'],
  };
  const draftOutput = {
    entities,
    memories: [
      // subject.name and actor.person.name containing ⟦P*⟧ / ⟦E*⟧, plus entities[].name/aliases containing ⟦P*⟧ / ⟦E*⟧.
      {
        ...base, category: 'condition',
        title: `关于⟦${userRef}⟧的父亲腰不好`, content: `⟦${userRef}⟧说我爸腰不行坐不了软椅子。`,
        subject: { name: `⟦${userRef}⟧的父亲` },
        actors: [{ role: 'observer', person: { name: '⟦E2⟧' } }],
      },
      {
        ...base, category: 'event',
        title: '带父亲去喝茶', content: '⟦E1⟧来苏州住几天，一起去⟦E3⟧。',
        subject: { ref: 'E1' }, actors: [], entityRefs: ['E1', 'E3'],
      },
      // target.world containing ⟦P*⟧ and ⟦E*⟧ (affective_association & belief & reflection).
      {
        ...base, category: 'affective_association',
        title: '喝茶聊天觉得松快', content: `⟦${userRef}⟧和⟦E2⟧喝茶聊天，觉得心里松快。`,
        subject: { ref: userRef }, actors: [],
        target: { world: '与⟦E2⟧在⟦E3⟧喝茶聊天' },
      },
      {
        ...base, category: 'belief',
        title: '交谈后松快', content: `⟦${userRef}⟧觉得与⟦${agentRef}⟧的交谈让心里的事松了下来。`,
        subject: { ref: userRef }, actors: [],
        target: { world: `与⟦${agentRef}⟧的交谈` },
      },
    ],
  };

  // Verify extractionEntityReferences scans target.world and person.name.
  assert.deepEqual(extractionEntityReferences(draftOutput.memories[0]).sort(), ['E2']);
  assert.deepEqual(extractionEntityReferences(draftOutput.memories[2]).sort(), ['E2', 'E3']);
  assert.deepEqual(extractionEntityReferences({ category: 'affective_association', target: { trigger: { world: '去⟦E3⟧' } } }), ['E3']);

  // Verify parseDecodedLongTermExtraction decodes entities[].name/aliases, person.name, and target.world.
  const parsed = parseGeneratedLongTermExtraction(draftOutput, built);
  assert.equal(parsed.entities.find(e => e.ref === 'E1').name, '用户的父亲');
  assert.deepEqual(parsed.entities.find(e => e.ref === 'E1').aliases, ['用户爸']);
  assert.equal(parsed.entities.find(e => e.ref === 'E4').name, '方宁的朋友');
  assert.deepEqual(parsed.entities.find(e => e.ref === 'E4').aliases, ['方宁同行人']);
  assert.equal(parsed.memories[0].subject.name, '用户的父亲');
  assert.equal(parsed.memories[0].actors[0].person.name, '方宁');
  assert.equal(parsed.memories[2].target.world, '与方宁在清溪茶馆喝茶聊天');
  assert.equal(parsed.memories[3].target.world, '与小安的交谈');

  const context = { ...built, unresolvedActorScope: 'scope-decode-placeholders' };
  // Verify normalizeGeneratedLongTermExtraction produces clean subjectName, actorName, entityMentions, and stateTarget.
  const { memories } = normalizeGeneratedLongTermExtraction(draftOutput, context);
  assert.equal(memories[0].subjectName, '用户的父亲');
  assert.match(memories[0].subjectKey, /^unresolved-person-/u);
  assert.equal(memories[0].subjectKey, resolveExtractionActor({ name: '用户的父亲' }, context).key);
  assert.doesNotMatch(memories[0].subjectName, /⟦/u);
  assert.equal(memories[0].actorRoles[0].actorName, '方宁');
  assert.equal(memories[1].subjectName, '用户的父亲');
  assert.equal(memories[1].entityMentions.find(m => m.ref === 'E1').name, '用户的父亲');
  assert.equal(memories[2].stateTarget.triggerRole, 'world');
  assert.equal(memories[2].stateTarget.triggerName, '与方宁在清溪茶馆喝茶聊天');
  assert.ok(memories[2].entityMentions.some(m => m.ref === 'E3'));
  assert.equal(memories[3].stateTarget.objectRole, 'world');
  assert.equal(memories[3].stateTarget.objectName, '与小安的交谈');

  // Verify mapExtractionDraft preserves P references across draft save/restore for target.world, person.name, entities[].name/aliases.
  const savedDraft = mapExtractionDraft({
    entities: [{ ref: 'E1', kind: 'person', name: `⟦${userRef}⟧的父亲`, aliases: [`⟦${userRef}⟧爸`] }],
    memories: [
      { category: 'affective_association', subject: { name: `⟦${userRef}⟧的父亲` }, target: { world: `与⟦${agentRef}⟧的交谈` } },
    ],
  }, built.personModel);
  assert.equal(savedDraft.memories[0].target.world.personSpans.length, 1);
  assert.equal(savedDraft.memories[0].subject.name.personSpans.length, 1);
  assert.equal(savedDraft.entities[0].name.personSpans.length, 1);
  assert.equal(savedDraft.entities[0].aliases[0].personSpans.length, 1);
  const restoredWire = mapExtractionDraft(savedDraft, built.personModel, { toWire: true });
  assert.equal(restoredWire.memories[0].target.world, `与⟦${agentRef}⟧的交谈`);
  assert.equal(restoredWire.memories[0].subject.name, `⟦${userRef}⟧的父亲`);
  assert.equal(restoredWire.entities[0].name, `⟦${userRef}⟧的父亲`);
  assert.equal(restoredWire.entities[0].aliases[0], `⟦${userRef}⟧爸`);

  // Verify direct resolveExtractionActor decodes known ⟦P*⟧ and rejects unresolved placeholders.
  assert.equal(resolveExtractionActor({ name: `⟦${userRef}⟧的父亲` }, built).name, '用户的父亲');
  assert.throws(() => resolveExtractionActor({ name: '⟦P99⟧的父亲' }, built), /Unassigned person reference/u);
  assert.throws(() => resolveExtractionActor({ name: '⟦P2⟧的父亲' }, {}), /占位符|placeholder/u);

  // Verify dangling / unknown ⟦P*⟧ and ⟦E*⟧ are rejected in validation for person.name, entities[].name/aliases, and target.world.
  for (const bad of [
    { memories: [{ ...draftOutput.memories[0], subject: { name: '⟦P99⟧的父亲' } }] },
    { memories: [{ ...draftOutput.memories[0], subject: { name: '⟦E99⟧的父亲' } }] },
    { memories: [{ ...draftOutput.memories[3], target: { world: '与⟦P99⟧的交谈' } }] },
    { memories: [{ ...draftOutput.memories[3], target: { world: '去⟦E99⟧喝茶' } }] },
    { entities: [{ ref: 'E1', kind: 'person', name: '⟦P99⟧的父亲', aliases: [] }], memories: [draftOutput.memories[1]] },
    { entities: [{ ref: 'E1', kind: 'person', name: '父亲', aliases: ['⟦P99⟧爸'] }], memories: [draftOutput.memories[1]] },
    { entities: [{ ref: 'E1', kind: 'person', name: '⟦E1⟧的父亲', aliases: [] }], memories: [draftOutput.memories[1]] },
  ]) {
    assert.throws(() => parseGeneratedLongTermExtraction(bad, built), /占位符|placeholder|循环|circular/u);
  }
});

test('archived entities and state analysis requests never persist raw P placeholders from person.name or target.world', t => {
  const { root, database, repository } = temporaryDatabase();
  t.after(() => { database.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const agentId = 'extraction-agent';
  const identity = {
    agentId,
    companionId: agentId,
    companionName: '小安',
    primaryUserId: 'test-user',
    primaryUserName: '用户',
  };
  const fangning = repository.upsertEntity({ agentId, id: 'entity-fangning', kind: 'person', canonicalName: '方宁' });
  const built = buildLongTermExtractionInput({
    repository,
    identity,
    readEntityHints: () => [{ name: '方宁', people: [{ entityId: fangning.id, world: { reality: 'real' }, memoryIds: [] }] }],
    messages: [{
      id: 'm1', role: 'user', speaker: '用户', timestamp: '2026-09-10T10:00:00Z',
      text: '我爸过两天来苏州住几天，腰不行坐不了软的；今天跟方宁喝茶聊天，心里挺松快。',
    }],
  });
  const userRef = built.personModel.reference(built.participants.find(p => p.actorRole === 'user'));
  const fangningRef = built.personModel.referenceFor(fangning.id);
  assert.ok(fangningRef && /^P[1-9][0-9]*$/u.test(fangningRef));

  const { memories } = normalizeGeneratedLongTermExtraction({
    memories: [
      {
        category: 'condition',
        title: `⟦${userRef}⟧的父亲腰不好`,
        content: `⟦${userRef}⟧说我爸腰不行坐不了软椅子。`,
        subject: { name: `⟦${userRef}⟧的父亲` },
        actors: [],
        reality: 'real', evidenceMode: 'explicit', temporalState: 'current',
        time: null, confidence: 0.9, importance: 0.6, sourceRefs: ['M0001'],
      },
      {
        category: 'affective_association',
        title: `与⟦${fangningRef}⟧喝茶聊天觉得松快`,
        content: `⟦${userRef}⟧和⟦${fangningRef}⟧喝茶聊天，觉得心里松快。`,
        subject: { ref: userRef },
        target: { world: `与⟦${fangningRef}⟧喝茶聊天` },
        actors: [],
        reality: 'real', evidenceMode: 'explicit', temporalState: 'current',
        time: null, confidence: 0.9, importance: 0.6, sourceRefs: ['M0001'],
      },
    ],
  }, { ...built, unresolvedActorScope: 'evidence-decode-placeholders' });

  const archived = archiveLongTermEvidence({
    repository,
    agentId,
    identity,
    batchId: 'batch-decode-placeholders',
    messages: built.messages,
    generatedMemories: memories,
  });
  assert.equal(archived.stateAnalysisRequestsQueued, 2);

  const dirtyEntities = database.prepare("SELECT canonical_name FROM entities WHERE canonical_name LIKE '%⟦%'").all();
  assert.deepEqual(dirtyEntities, []);
  const fatherEntity = database.prepare("SELECT canonical_name FROM entities WHERE canonical_name = '用户的父亲'").get();
  assert.equal(fatherEntity?.canonical_name, '用户的父亲');

  const requests = database.prepare("SELECT state_family, target_spec_json, metadata_json FROM memory_state_analysis_requests WHERE agent_id = ?").all(agentId);
  const conditionReq = requests.find(r => r.state_family === 'condition');
  const affectiveReq = requests.find(r => r.state_family === 'affective_association');
  assert.equal(JSON.parse(conditionReq.metadata_json).subjectName, '用户的父亲');
  assert.doesNotMatch(conditionReq.metadata_json, /⟦P/u);
  assert.equal(JSON.parse(affectiveReq.target_spec_json).triggerLabel, '与方宁喝茶聊天');
  assert.doesNotMatch(affectiveReq.target_spec_json, /⟦P/u);
});

test('identity() decodes and guards shared scope names, entityBindings, escaped wire tokens, and relationship counterpart_name', t => {
  const { root, database, repository } = temporaryDatabase();
  t.after(() => { database.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const agentId = 'test-agent-shared';
  const identity = {
    agentId,
    companionId: agentId,
    companionName: '小安',
    primaryUserId: 'test-user',
    primaryUserName: '用户',
    unresolvedActorScope: 'scope-shared',
  };
  const built = buildLongTermExtractionInput({
    repository,
    identity,
    messages: [{
      id: 'm1', role: 'user', speaker: '用户', timestamp: '2026-09-10T10:00:00Z',
      text: '我们俩约好周末一起去公园；我爸还让我帮他取件，邻居家老陈也一起去。',
    }],
  });
  const userRef = built.personModel.reference(built.participants.find(p => p.actorRole === 'user'));
  const agentRef = built.personModel.reference(built.participants.find(p => p.actorRole === 'agent'));
  const base = {
    reality: 'real', evidenceMode: 'explicit', temporalState: 'current',
    time: null, confidence: 0.9, importance: 0.6, sourceRefs: ['M0001'],
  };

  // 1) Shared scope name containing ⟦P*⟧ and ⟦E*⟧ decodes cleanly and never leaks into ingestion decisions.
  const sharedDraft = {
    entities: [{ ref: 'E1', kind: 'person', name: '老陈', aliases: [], evidence: { sourceRef: 'M0001', quote: '老陈' } }],
    memories: [{
      ...base,
      category: 'event',
      title: '周末去公园',
      content: `⟦${agentRef}⟧和⟦${userRef}⟧约好和⟦E1⟧周末一起去公园。`,
      subject: { scope: 'shared', name: `⟦${agentRef}⟧与⟦${userRef}⟧及⟦E1⟧` },
      actors: [
        { role: 'participant', person: { ref: userRef } },
        { role: 'participant', person: { name: `⟦${userRef}⟧的父亲` } },
      ],
    }],
  };
  const normalized = normalizeGeneratedLongTermExtraction(sharedDraft, { ...built, unresolvedActorScope: 'scope-shared' });
  assert.equal(normalized.memories[0].subjectRole, 'shared');
  assert.equal(normalized.memories[0].subjectName, '小安与用户及老陈');
  assert.doesNotMatch(normalized.memories[0].subjectName, /⟦[PE]/u);
  assert.equal(normalized.memories[0].actorRoles[1].actorName, '用户的父亲');
  assert.doesNotMatch(normalized.memories[0].actorRoles[1].actorName, /⟦[PE]/u);

  const archived = archiveLongTermEvidence({
    repository,
    agentId,
    identity,
    batchId: 'batch-shared',
    messages: built.messages,
    generatedMemories: normalized.memories,
  });
  assert.equal(archived.memoriesStored, 1);
  const decisions = database.prepare('SELECT candidate_json FROM memory_ingestion_decisions WHERE agent_id = ?').all(agentId);
  assert.equal(decisions.length, 1);
  assert.equal(JSON.parse(decisions[0].candidate_json).subjectName, '小安与用户及老陈');
  assert.doesNotMatch(decisions[0].candidate_json, /⟦[PE]/u);

  // 2) Unresolved placeholder in shared scope name or escaped-mixed label is rejected.
  assert.throws(() => normalizeGeneratedLongTermExtraction({
    memories: [{
      ...base, category: 'event', title: '周末去公园', content: `⟦${userRef}⟧约好去公园。`,
      subject: { scope: 'shared', name: `⟦${agentRef}⟧与⟦P99⟧` }, actors: [],
    }],
  }, built), /占位符|placeholder/u);
  assert.throws(() => normalizeGeneratedLongTermExtraction({
    memories: [{
      ...base, category: 'event', title: '周末去公园', content: `⟦${userRef}⟧约好去公园。`,
      subject: { scope: 'shared', name: String.raw`⟦${agentRef}⟧和\⟦${userRef}\⟧` }, actors: [],
    }],
  }, built), /占位符|placeholder/u);

  // 3) entityBindings with raw ⟦P*⟧ are decoded when valid (even when parsed.entities is omitted or redeclared) and rejected when unresolved.
  const validBindings = new Map([
    ['E1', { ref: 'E1', kind: 'person', name: `⟦${userRef}⟧的父亲`, aliases: [`⟦${userRef}⟧爸`], evidence: { sourceRef: 'M0001', quote: '我爸' } }],
  ]);
  const fromBinding = inspectDecodedLongTermExtraction({
    memories: [{
      ...base, category: 'event', title: '帮父亲取件', content: '⟦E1⟧让帮忙取件。',
      subject: { ref: 'E1' }, actors: [], entityRefs: ['E1'], revisionAction: 'add',
    }],
  }, built, validBindings);
  assert.equal(fromBinding.failures.length, 0);
  assert.equal(fromBinding.output.memories[0].subjectName, '用户的父亲');
  assert.equal(fromBinding.output.memories[0].content, '用户的父亲让帮忙取件。');
  assert.equal(fromBinding.output.memories[0].entityMentions[0].name, '用户的父亲');
  assert.doesNotMatch(fromBinding.output.memories[0].subjectName, /⟦[PE]/u);
  assert.doesNotMatch(fromBinding.output.memories[0].content, /⟦[PE]/u);
  assert.doesNotMatch(fromBinding.output.memories[0].entityMentions[0].name, /⟦[PE]/u);

  // Shared scope name citing bound E1 expands cleanly without leaking nested ⟦P*⟧.
  const sharedFromBinding = inspectDecodedLongTermExtraction({
    memories: [{
      ...base, category: 'event', title: '一起取件', content: `⟦${agentRef}⟧和⟦E1⟧一起取件。`,
      subject: { scope: 'shared', name: `⟦${agentRef}⟧与⟦E1⟧` }, actors: [], entityRefs: ['E1'], revisionAction: 'add',
    }],
  }, built, validBindings);
  assert.equal(sharedFromBinding.failures.length, 0);
  assert.equal(sharedFromBinding.output.memories[0].subjectName, '小安与用户的父亲');
  assert.equal(sharedFromBinding.output.memories[0].content, '助手和用户的父亲一起取件。');
  assert.doesNotMatch(sharedFromBinding.output.memories[0].content, /⟦[PE]/u);

  // Redeclaring the same E1 in parsed.entities with decoded name does not trigger false entityBindingConflict.
  const redeclaredFromBinding = inspectDecodedLongTermExtraction({
    entities: [{ ref: 'E1', kind: 'person', name: '用户的父亲', aliases: ['用户爸'], evidence: { sourceRef: 'M0001', quote: '我爸' } }],
    memories: [{
      ...base, category: 'event', title: '帮父亲取件', content: '⟦E1⟧让帮忙取件。',
      subject: { ref: 'E1' }, actors: [], entityRefs: ['E1'], revisionAction: 'add',
    }],
  }, built, validBindings);
  assert.equal(redeclaredFromBinding.failures.length, 0);
  assert.equal(redeclaredFromBinding.output.memories[0].subjectName, '用户的父亲');
  assert.equal(redeclaredFromBinding.output.memories[0].content, '用户的父亲让帮忙取件。');
  assert.equal(redeclaredFromBinding.output.memories[0].entityMentions[0].name, '用户的父亲');

  const badBindings = new Map([
    ['E1', { ref: 'E1', kind: 'person', name: '⟦P99⟧的父亲', aliases: [], evidence: { sourceRef: 'M0001', quote: '我爸' } }],
  ]);
  for (const badCandidate of [
    {
      ...base, category: 'event', title: '帮父亲取件', content: '⟦E1⟧让帮忙取件。',
      subject: { ref: 'E1' }, actors: [], entityRefs: ['E1'], revisionAction: 'add',
    },
    {
      ...base, category: 'event', title: '帮父亲取件', content: `⟦${userRef}⟧帮⟦E1⟧取件。`,
      subject: { ref: userRef }, actors: [], entityRefs: ['E1'], revisionAction: 'add',
    },
    {
      ...base, category: 'event', title: '帮父亲取件', content: `⟦${userRef}⟧帮⟦E1⟧取件。`,
      subject: { ref: userRef }, actors: [], revisionAction: 'add',
    },
  ]) {
    const fromBadBinding = inspectDecodedLongTermExtraction({ memories: [badCandidate] }, built, badBindings);
    assert.equal(fromBadBinding.output.memories.length, 0);
    assert.equal(fromBadBinding.failures.length, 1);
  }

  // 4) relationship counterpart_name judgment.value decodes known ⟦P*⟧ and rejects unresolved ⟦P99⟧.
  const relBase = {
    ...base,
    category: 'relationship',
    title: '称呼父亲',
    content: `⟦${userRef}⟧称呼⟦E1⟧为我爸。`,
    label: '称呼父亲',
    key: 'rel-father-name',
    subject: { ref: userRef },
    actors: [],
    target: {
      counterpart: { ref: 'E1' },
      dimension: 'naming',
      judgment: {
        matchRef: '', link: 'none', change: 'start', verdict: 'assertion', basis: 'self_report',
        stance: 'affirm', direction: 'holder_to_counterpart', duration: 'ongoing',
        value: `⟦${userRef}⟧的父亲`, scope: '', namingType: 'counterpart_name', samePerson: null,
      },
    },
  };
  const relEntities = [{ ref: 'E1', kind: 'person', name: '我爸', aliases: [], evidence: { sourceRef: 'M0001', quote: '我爸' } }];
  const relNorm = normalizeGeneratedLongTermExtraction({ entities: relEntities, memories: [relBase] }, built);
  assert.equal(relNorm.memories[0].relationshipJudgment.value, '用户的父亲');
  assert.doesNotMatch(relNorm.memories[0].relationshipJudgment.value, /⟦[PE]/u);
  assert.throws(() => normalizeGeneratedLongTermExtraction({
    entities: relEntities,
    memories: [{ ...relBase, target: { ...relBase.target, judgment: { ...relBase.target.judgment, value: '⟦P99⟧的父亲' } } }],
  }, built), /Unassigned person reference|placeholder|占位符/u);
});

test('mapExtractionDraft preserves title/content and invalid tokens on decode errors while rebasing valid P refs', () => {
  const built = buildLongTermExtractionInput({
    identity: { companionId: 'suzu', companionName: 'Suzu', primaryUserId: 'lin', primaryUserName: 'Lin' },
    messages: [{ id: 'm1', role: 'user', speaker: 'Lin', timestamp: '2026-09-10T10:00:00Z', text: 'Suzu told someone the meeting moved.' }],
  });
  const agentRef = built.personModel.reference(built.participants.find(p => p.actorRole === 'agent'));
  const draft = {
    entities: [{ ref: 'E1', kind: 'person', name: `⟦${agentRef}⟧和⟦P99⟧`, aliases: ['⟦P99⟧同事', '⟦P0⟧别名'] }],
    memories: [{
      category: 'event',
      title: `⟦${agentRef}⟧通知⟦P99⟧改期`,
      content: `⟦${agentRef}⟧告诉⟦P99⟧会议改到周四下午三点。`,
      label: '⟦P0⟧待修复标签',
      subject: { ref: agentRef },
      actors: [],
      sourceRefs: ['M0001'],
    }],
  };

  // Saving draft must not wipe fields with unassigned ⟦P99⟧ or malformed ⟦P0⟧ to "".
  const saved = mapExtractionDraft(draft, built.personModel);
  assert.ok(saved.memories[0].title && typeof saved.memories[0].title === 'object');
  assert.ok(saved.memories[0].content && typeof saved.memories[0].content === 'object');
  assert.equal(saved.memories[0].label, '⟦P0⟧待修复标签');
  assert.equal(saved.entities[0].aliases[1], '⟦P0⟧别名');

  // Re-encoding to wire in the same model restores both valid P refs and invalid ⟦P99⟧ intact.
  const restored = mapExtractionDraft(saved, built.personModel, { toWire: true });
  assert.equal(restored.memories[0].title, `⟦${agentRef}⟧通知⟦P99⟧改期`);
  assert.equal(restored.memories[0].content, `⟦${agentRef}⟧告诉⟦P99⟧会议改到周四下午三点。`);
  assert.equal(restored.memories[0].label, '⟦P0⟧待修复标签');
  assert.equal(restored.entities[0].name, `⟦${agentRef}⟧和⟦P99⟧`);
  assert.deepEqual(restored.entities[0].aliases, ['⟦P99⟧同事', '⟦P0⟧别名']);

  // Re-encoding in a rebased model with different P numbering still rebases the valid agent ref and keeps ⟦P99⟧.
  const rebased = buildLongTermExtractionInput({
    identity: { companionId: 'suzu', companionName: 'Suzu', primaryUserId: 'lin', primaryUserName: 'Lin' },
    messages: [
      { id: 'story', role: 'user', speaker: 'Lin', timestamp: '2026-09-10T09:00:00Z', text: 'A fictional scene.', worldId: 'story', worldFrame: 'fictional' },
      { id: 'm1', role: 'user', speaker: 'Lin', timestamp: '2026-09-10T10:00:00Z', text: 'Suzu told someone the meeting moved.' },
    ],
  });
  const rebasedAgentRef = rebased.personModel.reference(
    rebased.participants.find(p => p.actorRole === 'agent'),
    rebased.messages[1],
  );
  const rebasedWire = mapExtractionDraft({
    ...saved,
    memories: [{ ...saved.memories[0], sourceRefs: ['M0002'] }],
  }, rebased.personModel, { toWire: true });
  assert.equal(rebasedWire.memories[0].content, `⟦${rebasedAgentRef}⟧告诉⟦P99⟧会议改到周四下午三点。`);
});

test('buildLongTermExtractionRequest omits allowPartialOutput and keeps prompt constraints across languages', () => {
  const identity = { companionId: 'suzu', companionName: 'Suzu', primaryUserId: 'lin', primaryUserName: 'Lin' };
  const zh = buildLongTermExtractionRequest({
    identity,
    messages: [{ id: 'm1', role: 'user', speaker: 'Lin', timestamp: '2026-09-10T10:00:00Z', text: '我明天去档案馆查资料。' }],
  });
  const en = buildLongTermExtractionRequest({
    identity,
    messages: [{ id: 'm2', role: 'user', speaker: 'Lin', timestamp: '2026-09-10T10:00:00Z', text: 'I am visiting the archive tomorrow.' }],
  });
  assert.equal(Object.hasOwn(zh.request, 'allowPartialOutput'), false);
  assert.equal(Object.hasOwn(en.request, 'allowPartialOutput'), false);
  assert.equal(zh.request.promptLanguage, 'zh');
  assert.equal(en.request.promptLanguage, 'en');
  assert.deepEqual(zh.request.modelSchema.required, ['memories']);
  assert.deepEqual(en.request.modelSchema.required, ['memories']);
  assert.equal(Object.hasOwn(zh.request.modelSchema.properties, 'entries'), false);
  assert.equal(Object.hasOwn(en.request.modelSchema.properties, 'entries'), false);
  const stripDescriptions = schema => JSON.parse(JSON.stringify(schema, (key, value) => key === 'description' ? undefined : value));
  assert.deepEqual(stripDescriptions(zh.request.modelSchema), stripDescriptions(en.request.modelSchema));
  assert.doesNotMatch(zh.request.systemPrompt, /\bentries\b/u);
  assert.doesNotMatch(en.request.systemPrompt, /\bentries\b/u);
  assert.match(zh.request.systemPrompt, /\p{Script=Han}/u);
  assert.doesNotMatch(en.request.systemPrompt, /\p{Script=Han}/u);
  assert.doesNotMatch(JSON.stringify(en.request.modelSchema), /\p{Script=Han}/u);
});
