import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, memoryPersonText, openMemoryDatabase } from '@suzu-memory/core';
import { NAME_ADDRESS_REVIEW_SCHEMA_NAME, buildLongTermExtractionInput, mapExtractionDraft } from '@suzu-memory/extraction';
import { assertMemoryTaskRequest, validateMemoryExtractionOutput } from '@suzu-memory/service';
import { appendCompanionEvents, processPendingCompanionEvents } from '../src/index.mjs';
import { repairExtractionCandidates } from '../src/extraction-repair.mjs';

const AGENT_ID = 'companion-name-review';
const IDENTITY = Object.freeze({ spaceId: AGENT_ID, companionId: AGENT_ID, companionName: '小铃', primaryUserId: 'user-1', primaryUserName: '林致' });

function makeEvent(id, text, occurredAt) {
  return {
    eventId: id, eventType: 'conversation.turn', occurredAt, knownAt: occurredAt, recordedAt: occurredAt,
    actor: { id: IDENTITY.primaryUserId, role: 'user', name: IDENTITY.primaryUserName },
    content: { text }, source: { kind: 'chat', locator: `chat://${id}` },
  };
}

function eventMemory({ title, content, subject = { ref: 'P2' }, actors = [], entityRefs = [], evidence }) {
  return {
    category: 'event', title, content, subject, actors, entityRefs,
    reality: 'real', evidenceMode: 'explicit', temporalState: 'completed',
    time: null, confidence: 0.9, importance: 0.6, evidence,
  };
}

test('initial extraction batches synthesized forms of address, multi-sentence name, typo fix, long epithet, and clean name into 1 review call with deduplicated sourceMessages', async t => {
  const database = openMemoryDatabase(':memory:');
  const repository = new MemoryRepository(database);
  t.after(() => database.close());

  const messages = [
    ['ev-1', '昨晚跟方宁聊了一小时，她顺口提到楼下茶馆老板姓唐。', '2026-09-10T10:00:00.000Z'],
    ['ev-2', '这丫头比我狠，直接把合同改完了。', '2026-09-10T10:01:00.000Z'],
    ['ev-3', '回家路上遇到三楼的老太太和邻座一位大哥在聊天。', '2026-09-10T10:02:00.000Z'],
    ['ev-4', '今天和陆青约了见面，可陆青其实不想去。', '2026-09-10T10:03:00.000Z'],
    ['ev-5', '新闻里那位联邦建筑学会首席工程师来演讲了。', '2026-09-10T10:04:00.000Z'],
    ['ev-6', '王阿姨送了饺子。', '2026-09-10T10:05:00.000Z'],
  ];
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: messages.map(([id, text, at]) => makeEvent(id, text, at)),
  });

  const calls = [];
  const result = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => {
      assertMemoryTaskRequest(request);
      calls.push({ schemaName: request.schemaName, reviewStage: request.reviewStage, input: request.input });
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        const output = {
          entities: [
            { ref: 'E1', kind: 'person', name: '方宁', aliases: [], evidence: { sourceRef: 'M0002', quote: '这丫头比我狠' } },
            { ref: 'E2', kind: 'person', name: '唐老板', aliases: [], evidence: { sourceRef: 'M0001', quote: '茶馆老板姓唐' } },
            { ref: 'E3', kind: 'person', name: '三楼老太太', aliases: [], evidence: { sourceRef: 'M0003', quote: '三楼的老太太' } },
            { ref: 'E4', kind: 'person', name: '邻座大哥', aliases: [], evidence: { sourceRef: 'M0003', quote: '邻座一位大哥' } },
            { ref: 'E5', kind: 'person', name: '可青', aliases: [], evidence: { sourceRef: 'M0004', quote: '可陆青' } },
            { ref: 'E6', kind: 'person', name: '联邦建筑学会首席工程师', aliases: [], evidence: { sourceRef: 'M0005', quote: '联邦建筑学会首席工程师' } },
            { ref: 'E7', kind: 'person', name: '王阿姨', aliases: [], evidence: { sourceRef: 'M0006', quote: '王阿姨' } },
          ],
          memories: [
            eventMemory({ title: '方宁改完合同', content: '方宁直接把合同改完了。', subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M0002'] }),
            eventMemory({ title: '提到唐老板', content: '方宁提到楼下茶馆的唐老板。', subject: { ref: 'E1' }, actors: [{ role: 'participant', person: { ref: 'E2' } }], entityRefs: ['E1', 'E2'], evidence: ['M0001'] }),
            eventMemory({ title: '遇到三楼老太太和邻座大哥', content: '⟦P2⟧回家路上遇到三楼老太太和邻座大哥聊天。', entityRefs: ['E3', 'E4'], evidence: ['M0003'] }),
            eventMemory({ title: '可青不想去', content: '可青其实不想去。', subject: { ref: 'E5' }, entityRefs: ['E5'], evidence: ['M0004'] }),
            eventMemory({ title: '首席工程师演讲', content: '联邦建筑学会首席工程师来演讲了。', subject: { ref: 'E6' }, entityRefs: ['E6'], evidence: ['M0005'] }),
            eventMemory({ title: '王阿姨送饺子', content: '王阿姨送了饺子。', subject: { ref: 'E7' }, entityRefs: ['E7'], evidence: ['M0006'] }),
          ],
        };
        validateMemoryExtractionOutput(request, output);
        return { model: 'extract-model', requestId: 'ext-batch-1', usage: { inputTokens: 400, outputTokens: 200, totalTokens: 600 }, durationMs: 120, output };
      }
      assert.equal(request.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      assert.equal(request.reviewStage, 'extraction_person');
      const reviewInput = JSON.parse(request.input);
      const reviewItems = reviewInput.items.map(item => (
        item.ref === 'E5'
          ? { itemId: item.itemId, decision: 'fix', name: '陆青', quote: '陆青' }
          : { itemId: item.itemId, decision: 'confirm' }
      ));
      const output = { items: reviewItems };
      validateMemoryExtractionOutput(request, output);
      return { model: 'review-model', requestId: 'rev-batch-1', usage: { inputTokens: 180, outputTokens: 60, totalTokens: 240 }, durationMs: 45, output };
    },
  });

  // 1) Exactly 2 model calls: extraction-v4 x1 + name-address-review-v1 x1
  assert.equal(result.status, 'processed');
  assert.deepEqual(calls.map(c => c.schemaName), ['long-term-memory-extraction-v4', NAME_ADDRESS_REVIEW_SCHEMA_NAME]);
  assert.equal(calls[1].reviewStage, 'extraction_person');

  // 2) Zero heavy repair-v5 calls
  assert.equal(result.generationDiagnostics.repairAttempts, 0);
  assert.deepEqual(result.generationDiagnostics.nameAddressReview, {
    reviewedCount: 6,
    decisions: { confirm: 5, fix: 1, not_a_name: 0 },
    requestId: 'rev-batch-1',
  });

  // 3) Review items include only E1..E6 (excluding clean E7 王阿姨)
  const reviewInput = JSON.parse(calls[1].input);
  assert.equal(reviewInput.stage, 'extraction_person');
  assert.deepEqual(reviewInput.items.map(i => i.ref), ['E1', 'E2', 'E3', 'E4', 'E5', 'E6']);

  // 4) sourceMessages has M0001..M0005 strictly once each; E1 cites both M0001 and M0002
  assert.deepEqual(reviewInput.sourceMessages.map(m => m.ref), ['M0001', 'M0002', 'M0003', 'M0004', 'M0005']);
  const e1Item = reviewInput.items.find(i => i.ref === 'E1');
  assert.ok(e1Item.relatedSourceRefs.includes('M0001'));
  assert.ok(e1Item.relatedSourceRefs.includes('M0002'));

  // 5) Persisted entities and E5 fixed content + personSpans
  const persistedPeople = repository.listEntities(AGENT_ID, { kind: 'person' });
  const names = new Set(persistedPeople.map(e => e.canonical_name));
  for (const expected of ['方宁', '唐老板', '三楼老太太', '邻座大哥', '陆青', '联邦建筑学会首席工程师', '王阿姨']) {
    assert.ok(names.has(expected), `Expected persisted entity ${expected}`);
  }
  assert.equal(names.has('可青'), false);

  const luqingEntity = persistedPeople.find(e => e.canonical_name === '陆青');
  const storedMemories = result.candidateResults.map(r => repository.getMemory(r.memoryId)).filter(Boolean);
  const luqingMemory = storedMemories.find(m => m.content === '陆青其实不想去。');
  assert.ok(luqingMemory, 'Expected E5 memory content to be replaced with 陆青其实不想去。');
  const personText = memoryPersonText(repository, luqingMemory, 'content');
  assert.ok(personText.personSpans.some(span =>
    span.entity_id === luqingEntity.id && personText.text.slice(span.start_utf16, span.end_utf16) === '陆青'));
});

test('previousContextMessages supports multi-sentence name inference and preserves confirmed cross-context aliases while stripping fabricated ones', async t => {
  // Part 1: confirm preserves cross-context name (方宁) and cross-context alias (王姐)
  const db1 = openMemoryDatabase(':memory:');
  const repo1 = new MemoryRepository(db1);
  t.after(() => db1.close());

  const prevEvent = makeEvent('prev-1', '昨晚跟方宁聊工作了，大家私下也叫王阿姨王姐。', '2026-09-10T09:50:00.000Z');
  const coreEvent = makeEvent('core-1', '这丫头比我狠，直接把合同改完了；王阿姨今天又送了饺子。', '2026-09-10T10:00:00.000Z');
  appendCompanionEvents({ repository: repo1, agentId: AGENT_ID, identity: IDENTITY, events: [coreEvent] });

  const calls1 = [];
  const res1 = await processPendingCompanionEvents({
    repository: repo1,
    agentId: AGENT_ID,
    identity: IDENTITY,
    previousContextEvents: [prevEvent],
    generator: async request => {
      assertMemoryTaskRequest(request);
      calls1.push({ schemaName: request.schemaName, input: request.input });
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          output: {
            entities: [
              { ref: 'E1', kind: 'person', name: '方宁', aliases: [], evidence: { sourceRef: 'M0001', quote: '这丫头比我狠' } },
              { ref: 'E2', kind: 'person', name: '王阿姨', aliases: ['王姐'], evidence: { sourceRef: 'M0001', quote: '王阿姨' } },
            ],
            memories: [
              eventMemory({ title: '方宁改合同', content: '方宁直接把合同改完了。', subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M0001'] }),
              eventMemory({ title: '王阿姨送饺子', content: '王阿姨今天又送了饺子。', subject: { ref: 'E2' }, entityRefs: ['E2'], evidence: ['M0001'] }),
            ],
          },
        };
      }
      assert.equal(request.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      const reviewInput = JSON.parse(request.input);
      const output = { items: reviewInput.items.map(i => ({ itemId: i.itemId, decision: 'confirm' })) };
      validateMemoryExtractionOutput(request, output);
      return { model: 'review-model', requestId: 'rev-ctx-1', output };
    },
  });

  assert.equal(res1.status, 'processed');
  assert.equal(res1.generationDiagnostics.repairAttempts, 0);
  assert.deepEqual(calls1.map(c => c.schemaName), ['long-term-memory-extraction-v4', NAME_ADDRESS_REVIEW_SCHEMA_NAME]);
  const revInput1 = JSON.parse(calls1[1].input);
  assert.deepEqual(revInput1.items.map(i => i.ref), ['E1', 'E2']);
  assert.ok(revInput1.items.find(i => i.ref === 'E2').clues.includes('alias_not_literal_in_source'));
  assert.deepEqual(revInput1.sourceMessages.map(m => m.ref), ['C0001', 'M0001']);
  for (const item of revInput1.items) {
    assert.deepEqual(item.relatedSourceRefs, ['C0001', 'M0001']);
  }

  const people1 = repo1.listEntities(AGENT_ID, { kind: 'person' });
  const fangning = people1.find(e => e.canonical_name === '方宁');
  const wang = people1.find(e => e.canonical_name === '王阿姨');
  assert.ok(fangning);
  assert.ok(wang);
  assert.ok(wang.aliases.includes('王姐'), `Expected 王姐 alias to survive confirmation, got ${JSON.stringify(wang.aliases)}`);

  // Part 2: control group — fabricated alias removed via fix
  const db2 = openMemoryDatabase(':memory:');
  const repo2 = new MemoryRepository(db2);
  t.after(() => db2.close());
  appendCompanionEvents({ repository: repo2, agentId: AGENT_ID, identity: IDENTITY, events: [coreEvent] });

  const res2 = await processPendingCompanionEvents({
    repository: repo2,
    agentId: AGENT_ID,
    identity: IDENTITY,
    previousContextEvents: [prevEvent],
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          output: {
            entities: [
              { ref: 'E3', kind: 'person', name: '王阿姨', aliases: ['编造外号'], evidence: { sourceRef: 'M0001', quote: '王阿姨' } },
            ],
            memories: [
              eventMemory({ title: '王阿姨送饺子', content: '王阿姨今天又送了饺子。', subject: { ref: 'E3' }, entityRefs: ['E3'], evidence: ['M0001'] }),
            ],
          },
        };
      }
      assert.equal(request.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      return {
        model: 'review-model',
        output: { items: [{ itemId: 'r1', decision: 'fix', name: '王阿姨', aliases: [] }] },
      };
    },
  });

  assert.equal(res2.status, 'processed');
  assert.equal(res2.generationDiagnostics.repairAttempts, 0);
  const wang2 = repo2.listEntities(AGENT_ID, { kind: 'person' }).find(e => e.canonical_name === '王阿姨');
  assert.ok(wang2);
  assert.deepEqual(wang2.aliases, []);
});

test('clean extraction batches incur zero extra review calls and not_a_name isolates only the rejected candidate to repair-v5', async t => {
  // Part 1: clean batch -> 0 review calls, 0 repair calls
  const dbClean = openMemoryDatabase(':memory:');
  const repoClean = new MemoryRepository(dbClean);
  t.after(() => dbClean.close());

  appendCompanionEvents({
    repository: repoClean,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      makeEvent('c-1', '王阿姨送了饺子。', '2026-09-10T10:00:00.000Z'),
      makeEvent('c-2', '大家管雾港守灯人叫守灯人，沈青笔名青灯客。', '2026-09-10T10:01:00.000Z'),
      makeEvent('c-3', 'My dad called today.', '2026-09-10T10:02:00.000Z'),
    ],
  });

  const cleanCalls = [];
  const cleanRes = await processPendingCompanionEvents({
    repository: repoClean,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => {
      cleanCalls.push(request.schemaName);
      assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
      return {
        model: 'extract-model',
        output: {
          entities: [
            { ref: 'E1', kind: 'person', name: '王阿姨', aliases: [], evidence: { sourceRef: 'M0001', quote: '王阿姨' } },
            { ref: 'E2', kind: 'person', name: '雾港守灯人', aliases: ['守灯人'], evidence: { sourceRef: 'M0002', quote: '守灯人' } },
            { ref: 'E3', kind: 'person', name: '沈青', aliases: ['青灯客'], evidence: { sourceRef: 'M0002', quote: '青灯客' } },
            { ref: 'E4', kind: 'person', name: "User's dad", aliases: [], evidence: { sourceRef: 'M0003', quote: 'My dad' } },
          ],
          memories: [
            eventMemory({ title: '王阿姨送饺子', content: '王阿姨送了饺子。', subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M0001'] }),
            eventMemory({ title: '守灯人与沈青', content: '雾港守灯人和沈青都在场。', entityRefs: ['E2', 'E3'], evidence: ['M0002'] }),
            eventMemory({ title: 'Dad called', content: "User's dad called.", subject: { ref: 'E4' }, entityRefs: ['E4'], evidence: ['M0003'] }),
          ],
        },
      };
    },
  });

  assert.equal(cleanRes.status, 'processed');
  assert.deepEqual(cleanCalls, ['long-term-memory-extraction-v4']);
  assert.equal(cleanRes.generationDiagnostics.repairAttempts, 0);
  assert.equal(cleanRes.generationDiagnostics.nameAddressReview, undefined);

  // Part 2: not_a_name isolates E2(张三, quote='他') to repair-v5 while E1(王阿姨) archives directly
  const dbMixed = openMemoryDatabase(':memory:');
  const repoMixed = new MemoryRepository(dbMixed);
  t.after(() => dbMixed.close());

  appendCompanionEvents({
    repository: repoMixed,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      makeEvent('m-1', '王阿姨送了饺子。', '2026-09-10T10:00:00.000Z'),
      makeEvent('m-2', '他说下午不下雨。', '2026-09-10T10:01:00.000Z'),
    ],
  });

  const mixedCalls = [];
  let repairInput = null;
  const mixedRes = await processPendingCompanionEvents({
    repository: repoMixed,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => {
      assertMemoryTaskRequest(request);
      mixedCalls.push(request.schemaName);
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          output: {
            entities: [
              { ref: 'E1', kind: 'person', name: '王阿姨', aliases: [], evidence: { sourceRef: 'M0001', quote: '王阿姨' } },
              { ref: 'E2', kind: 'person', name: '张三', aliases: [], evidence: { sourceRef: 'M0002', quote: '他' } },
            ],
            memories: [
              eventMemory({ title: '王阿姨送饺子', content: '王阿姨送了饺子。', subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M0001'] }),
              eventMemory({ title: '下午不下雨', content: '张三说下午不下雨。', subject: { ref: 'E2' }, entityRefs: ['E2'], evidence: ['M0002'] }),
            ],
          },
        };
      }
      if (request.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        const input = JSON.parse(request.input);
        assert.deepEqual(input.items.map(i => i.ref), ['E2']);
        return { model: 'review-model', requestId: 'rev-iso-1', output: { items: [{ itemId: 'r1', decision: 'not_a_name' }] } };
      }
      assert.equal(request.schemaName, 'long-term-memory-extraction-repair-v5');
      repairInput = JSON.parse(request.input);
      return {
        model: 'repair-model',
        output: { results: [{ candidateIndex: 1, status: 'rejected', reason: 'Pronoun has no identifiable person name.' }] },
      };
    },
  });

  assert.equal(mixedRes.status, 'processed');
  assert.deepEqual(mixedCalls, ['long-term-memory-extraction-v4', NAME_ADDRESS_REVIEW_SCHEMA_NAME, 'long-term-memory-extraction-repair-v5']);
  assert.equal(repairInput.candidates.length, 1);
  assert.equal(repairInput.candidates[0].candidateIndex, 1);
  assert.match(repairInput.candidates[0].validationError, /rejected by name\/address review/u);
  const storedNames = repoMixed.listEntities(AGENT_ID, { kind: 'person' }).map(e => e.canonical_name);
  assert.ok(storedNames.includes('王阿姨'));
  assert.equal(storedNames.includes('张三'), false);
});

test('repair-v5 sub-batch runs 1 batch review in send(), commits confirm/fix with usage accounting, retries not_a_name into repair.state, and keeps resumeSavedDrafts zero-call', async () => {
  // Part 1: repair-v5 introduces E1(唐老板) and E2(可青 -> 陆青) shared by 2 candidates in one sub-batch
  const built = buildLongTermExtractionInput({
    identity: { ...IDENTITY, agentId: AGENT_ID },
    messages: [
      { id: 'r-1', role: 'user', speaker: IDENTITY.primaryUserName, text: '楼下茶馆老板姓唐，泡的茶特别好喝。', timestamp: '2026-09-10T10:00:00Z' },
      { id: 'r-2', role: 'user', speaker: IDENTITY.primaryUserName, text: '今天和陆青约了见面，可陆青其实不想去，后来还推迟了晚饭。', timestamp: '2026-09-10T10:01:00Z' },
    ],
  });
  const baseDraft = (title, content, ref) => ({
    category: 'event', title, content, subject: { ref }, actors: [], entityRefs: [ref],
    reality: 'real', evidenceMode: 'explicit', temporalState: 'completed', revisionAction: 'add',
    time: null, confidence: 0.9, importance: 0.6, sourceRefs: ['M9999'],
  });
  const state1 = {
    agentId: AGENT_ID,
    messages: built.messages,
    participants: built.participants,
    candidates: [
      { index: 0, evidenceSourceRefs: ['M0001'], draft: mapExtractionDraft({ memories: [baseDraft('唐老板泡茶', '唐老板泡的茶很好喝。', 'E1')] }, built.personModel), reason: 'sourceRefs invalid' },
      { index: 1, evidenceSourceRefs: ['M0002'], draft: mapExtractionDraft({ memories: [baseDraft('可青不想去', '可青其实不想去。', 'E2')] }, built.personModel), reason: 'sourceRefs invalid' },
      { index: 2, evidenceSourceRefs: ['M0002'], draft: mapExtractionDraft({ memories: [baseDraft('可青推迟晚饭', '可青推迟了晚饭。', 'E2')] }, built.personModel), reason: 'sourceRefs invalid' },
    ],
  };

  const calls1 = [];
  const repaired1 = await repairExtractionCandidates({
    state: state1,
    generator: async request => {
      assertMemoryTaskRequest(request);
      calls1.push(request.schemaName);
      if (request.schemaName === 'long-term-memory-extraction-repair-v5') {
        return {
          model: 'repair-model',
          requestId: 'rep-1',
          usage: { inputTokens: 150, outputTokens: 80, totalTokens: 230 },
          durationMs: 60,
          output: {
            entities: [
              { ref: 'E1', kind: 'person', name: '唐老板', aliases: [], evidence: { sourceRef: 'M0001', quote: '茶馆老板姓唐' } },
              { ref: 'E2', kind: 'person', name: '可青', aliases: [], evidence: { sourceRef: 'M0002', quote: '可陆青' } },
            ],
            results: [
              { candidateIndex: 0, status: 'repaired', memories: [{ ...baseDraft('唐老板泡茶', '唐老板泡的茶很好喝。', 'E1'), sourceRefs: ['M0001'] }] },
              { candidateIndex: 1, status: 'repaired', memories: [{ ...baseDraft('可青不想去', '可青其实不想去。', 'E2'), sourceRefs: ['M0002'] }] },
              { candidateIndex: 2, status: 'repaired', memories: [{ ...baseDraft('可青推迟晚饭', '可青推迟了晚饭。', 'E2'), sourceRefs: ['M0002'] }] },
            ],
          },
        };
      }
      assert.equal(request.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      assert.equal(request.reviewStage, 'extraction_person');
      const reviewInput = JSON.parse(request.input);
      assert.deepEqual(reviewInput.items.map(i => i.ref), ['E1', 'E2']);
      return {
        model: 'review-model',
        requestId: 'rev-rep-1',
        usage: { inputTokens: 90, outputTokens: 30, totalTokens: 120 },
        durationMs: 25,
        output: {
          items: [
            { itemId: 'r1', decision: 'confirm' },
            { itemId: 'r2', decision: 'fix', name: '陆青', quote: '陆青' },
          ],
        },
      };
    },
  });

  assert.deepEqual(calls1, ['long-term-memory-extraction-repair-v5', NAME_ADDRESS_REVIEW_SCHEMA_NAME]);
  assert.equal(repaired1.state, null);
  assert.equal(repaired1.recoveredCount, 3);
  assert.equal(repaired1.memories.length, 3);
  assert.equal(repaired1.memories[0].entityMentions[0].name, '唐老板');
  assert.equal(repaired1.memories[1].entityMentions[0].name, '陆青');
  assert.equal(repaired1.memories[1].content, '陆青其实不想去。');
  assert.equal(repaired1.memories[2].entityMentions[0].name, '陆青');
  assert.equal(repaired1.memories[2].content, '陆青推迟了晚饭。');
  assert.equal(repaired1.memories[1].entityMentions[0].entityId, repaired1.memories[2].entityMentions[0].entityId);
  assert.equal(repaired1.generations.length, 2);
  assert.equal(repaired1.generations.reduce((s, g) => s + (g.usage?.totalTokens || 0), 0), 350);
  assert.equal(repaired1.generations.reduce((s, g) => s + (g.durationMs || 0), 0), 85);

  // Part 1b: repair-v5 sub-batch with 2 candidates sharing E4(王阿姨, aliases=['王姐']) confirmed from previousContextMessages
  const builtSharedAlias = buildLongTermExtractionInput({
    identity: { ...IDENTITY, agentId: AGENT_ID },
    archiveWindows: [{
      id: 'win-shared-alias', label: 'win-shared-alias', continuationGuidanceMessages: [],
      previousContextMessages: [{ id: 'ctx-1', role: 'user', speaker: IDENTITY.primaryUserName, text: '大家私下也叫王阿姨王姐。', timestamp: '2026-09-10T09:50:00Z' }],
      messages: [{ id: 'sa-1', role: 'user', speaker: IDENTITY.primaryUserName, text: '王阿姨今天送了饺子，还帮我们收了快递。', timestamp: '2026-09-10T10:00:00Z' }],
    }],
  });
  const sharedAliasCalls = [];
  const repairedSharedAlias = await repairExtractionCandidates({
    state: {
      agentId: AGENT_ID, messages: builtSharedAlias.messages, participants: builtSharedAlias.participants,
      contextWindows: builtSharedAlias.archiveWindows.map(({ id, label, previousContextMessages, continuationGuidanceMessages }) => ({ id, label, previousContextMessages, continuationGuidanceMessages })),
      candidates: [
        { index: 0, evidenceSourceRefs: ['M0001'], draft: mapExtractionDraft({ memories: [baseDraft('王阿姨送饺子', '王阿姨今天送了饺子。', 'E4')] }, builtSharedAlias.personModel), reason: 'sourceRefs invalid' },
        { index: 1, evidenceSourceRefs: ['M0001'], draft: mapExtractionDraft({ memories: [baseDraft('王阿姨收快递', '王阿姨帮我们收了快递。', 'E4')] }, builtSharedAlias.personModel), reason: 'sourceRefs invalid' },
        { index: 2, evidenceSourceRefs: ['M0001'], draft: mapExtractionDraft({ memories: [baseDraft('待补充事项', '待补充。', 'E4')] }, builtSharedAlias.personModel), reason: 'sourceRefs invalid' },
      ],
    },
    generator: async request => {
      assertMemoryTaskRequest(request);
      sharedAliasCalls.push(request.schemaName);
      if (request.schemaName === 'long-term-memory-extraction-repair-v5') {
        const input = JSON.parse(request.input);
        const drafts = { 0: ['王阿姨送饺子', '王阿姨今天送了饺子。'], 1: ['王阿姨收快递', '王阿姨帮我们收了快递。'] };
        return {
          model: 'repair-model',
          output: {
            entities: [{ ref: 'E4', kind: 'person', name: '王阿姨', aliases: ['王姐'], evidence: { sourceRef: 'M0001', quote: '王阿姨' } }],
            results: input.candidates.map(({ candidateIndex }) => (
              candidateIndex === 2
                ? { candidateIndex, status: 'pending', reason: 'Needs more evidence.' }
                : { candidateIndex, status: 'repaired', memories: [{ ...baseDraft(...drafts[candidateIndex], 'E4'), sourceRefs: ['M0001'] }] }
            )),
          },
        };
      }
      assert.equal(request.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      const reviewInput = JSON.parse(request.input);
      assert.deepEqual(reviewInput.items.map(i => i.ref), ['E4']);
      assert.ok(reviewInput.items[0].clues.includes('alias_not_literal_in_source'));
      assert.deepEqual(reviewInput.sourceMessages.map(m => m.ref), ['C0001', 'M0001']);
      return { model: 'review-model', output: { items: [{ itemId: 'r1', decision: 'confirm' }] } };
    },
  });
  assert.equal(sharedAliasCalls.filter(name => name === NAME_ADDRESS_REVIEW_SCHEMA_NAME).length, 1);
  assert.equal(repairedSharedAlias.recoveredCount, 2);
  assert.equal(repairedSharedAlias.memories.length, 2);
  assert.deepEqual(repairedSharedAlias.memories[0].entityMentions[0].aliases, ['王姐']);
  assert.deepEqual(repairedSharedAlias.memories[1].entityMentions[0].aliases, ['王姐']);
  assert.equal(repairedSharedAlias.memories[0].entityMentions[0].entityId, repairedSharedAlias.memories[1].entityMentions[0].entityId);
  const persistedE4 = repairedSharedAlias.state?.entities?.find(e => e.ref === 'E4');
  assert.ok(persistedE4, 'Expected confirmed E4 to remain in repair.state.entities for pending candidate');
  assert.deepEqual(persistedE4.aliases, ['王姐']);

  // Part 2: repair-v5 returns E3(张三, quote='他') -> not_a_name stays pending, retries, and lands in repair.state
  const built2 = buildLongTermExtractionInput({
    identity: { ...IDENTITY, agentId: AGENT_ID },
    messages: [{ id: 'r-3', role: 'user', speaker: IDENTITY.primaryUserName, text: '他说下午不下雨。', timestamp: '2026-09-10T10:02:00Z' }],
  });
  const state2 = {
    agentId: AGENT_ID,
    messages: built2.messages,
    participants: built2.participants,
    candidates: [
      { index: 0, evidenceSourceRefs: ['M0001'], draft: mapExtractionDraft({ memories: [baseDraft('下午不下雨', '张三说下午不下雨。', 'E3')] }, built2.personModel), reason: 'sourceRefs invalid' },
    ],
  };
  let repairCount2 = 0;
  let reviewCount2 = 0;
  const repaired2 = await repairExtractionCandidates({
    state: state2,
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-repair-v5') {
        repairCount2++;
        return {
          model: 'repair-model',
          output: {
            entities: [{ ref: 'E3', kind: 'person', name: '张三', aliases: [], evidence: { sourceRef: 'M0001', quote: '他' } }],
            results: [{ candidateIndex: 0, status: 'repaired', memories: [{ ...baseDraft('下午不下雨', '张三说下午不下雨。', 'E3'), sourceRefs: ['M0001'] }] }],
          },
        };
      }
      assert.equal(request.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      reviewCount2++;
      return { model: 'review-model', output: { items: [{ itemId: 'r1', decision: 'not_a_name' }] } };
    },
  });

  assert.ok(repairCount2 >= 2, `Expected not_a_name to trigger retry, got ${repairCount2} repair calls`);
  assert.equal(reviewCount2, repairCount2);
  assert.equal(repaired2.memories.length, 0);
  assert.ok(repaired2.state, 'Expected unresolved candidate to persist into repair.state');
  assert.equal(repaired2.state.candidates.length, 1);
  assert.match(repaired2.state.candidates[0].reason, /rejected by name\/address review/u);

  // Part 3: offline resumeSavedDrafts keeps zero model calls
  const resumeDraft = {
    entities: [{ ref: 'E1', kind: 'person', name: '唐老板', aliases: [], evidence: { sourceRef: 'M0001', quote: '茶馆老板姓唐' } }],
    memories: [{ ...baseDraft('唐老板泡茶', '唐老板泡的茶很好喝。', 'E1'), sourceRefs: ['M0001'] }],
  };
  const resumed = await repairExtractionCandidates({
    state: {
      agentId: AGENT_ID,
      messages: built.messages,
      participants: built.participants,
      candidates: [{ index: 0, evidenceSourceRefs: ['M0001'], draft: mapExtractionDraft(resumeDraft, built.personModel), reason: 'Resume verified draft.' }],
    },
    resumeSavedDrafts: true,
    generator: async () => assert.fail('resumeSavedDrafts must make zero model calls.'),
  });
  assert.equal(resumed.recoveredCount, 1);
  assert.equal(resumed.state, null);
  assert.equal(resumed.memories[0].entityMentions[0].name, '唐老板');
});
