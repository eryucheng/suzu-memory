import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { MemoryRepository, openMemoryDatabase, proposeMemoryRelation } from '@suzu-memory/core';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { retrieveMemories } from '../src/index.mjs';
import { DEFAULT_RETRIEVAL_OPTIONS } from '../src/retriever.mjs';
import { formatRecallCandidate, renderRecallCandidate } from '../src/context-renderer.mjs';
import { readRelationContext } from '../src/relation-context.mjs';

function temporaryDatabase() {
  const root = createTestDirectory(path.join(os.tmpdir(), 'suzu-retriever-budget-'));
  const databasePath = path.join(root, 'memory.db');
  const database = closeAfterTests(openMemoryDatabase(databasePath));
  return { root, databasePath, database, repository: new MemoryRepository(database) };
}

test('includeCandidateContext honors real maximumContextChars budget and reports recallContextTruncated', async () => {
  const { databasePath, database, repository } = temporaryDatabase();
  const tailClause = '北极星项目终验特别约定：程砚与顾言在青港主馆完成复核前不对外发布。';
  const longBody = '程砚在青港北极星项目会议上逐项核对场地布展与设备清单。'.repeat(60) + tailClause;
  assert.ok(longBody.length > 1500);
  repository.upsertMemory({
    id: 'long-candidate', agentId: 'agent-test', kind: 'event', layer: 'episodic',
    title: '青港北极星项目长记录', content: longBody,
    eventDate: '2026-10-12', reality: 'real', temporalState: 'historical',
  });
  repository.upsertMemory({
    id: 'short-candidate', agentId: 'agent-test', kind: 'event', layer: 'episodic',
    title: '青港北极星简短备忘', content: '程砚带核桃去青港公园散步并确认北极星日程。',
    eventDate: '2026-10-13', reality: 'real', temporalState: 'historical',
  });
  database.close();

  // Roomy budget (12,000) outputs >1000-char candidate in full with recallContextTruncated: false
  const roomy = await retrieveMemories({
    databasePath, agentId: 'agent-test', query: '青港 北极星',
    options: { execution: 'inline', includeCandidateContext: true, maximumReturnedCandidates: 5, maximumContextChars: 12_000 },
  });
  const roomyLong = roomy.candidates.find(c => c.memoryId === 'long-candidate');
  const roomyShort = roomy.candidates.find(c => c.memoryId === 'short-candidate');
  assert.ok(roomyLong && roomyShort);
  assert.ok(roomyLong.recallContext.length > 1_000);
  assert.ok(roomyLong.recallContext.includes(tailClause));
  assert.equal(roomyLong.recallContextTruncated, false);
  assert.equal(roomyShort.recallContextTruncated, false);
  assert.equal(roomy.outputBudget.candidateContextTruncationApplied, false);
  assert.equal(roomy.outputBudget.truncatedCandidateCount, 0);
  assert.deepEqual(roomy.trace.metadata.outputBudget, roomy.outputBudget);

  // Default 24,000 budget also outputs >1000-char candidate in full
  const defaultBudget = await retrieveMemories({
    databasePath, agentId: 'agent-test', query: '青港 北极星',
    options: { execution: 'inline', includeCandidateContext: true, maximumReturnedCandidates: 5 },
  });
  const defaultLong = defaultBudget.candidates.find(c => c.memoryId === 'long-candidate');
  assert.ok(defaultLong.recallContext.includes(tailClause));
  assert.equal(defaultLong.recallContextTruncated, false);

  // Narrow budget (400) truncates long candidate while keeping short candidate untruncated and exposing flags
  const narrow = await retrieveMemories({
    databasePath, agentId: 'agent-test', query: '青港 北极星',
    options: { execution: 'inline', includeCandidateContext: true, maximumReturnedCandidates: 5, maximumContextChars: 400 },
  });
  const narrowLong = narrow.candidates.find(c => c.memoryId === 'long-candidate');
  const narrowShort = narrow.candidates.find(c => c.memoryId === 'short-candidate');
  assert.ok(narrowLong.recallContext.length <= 400);
  assert.ok(narrowLong.recallContext.endsWith('…'));
  assert.equal(narrowLong.recallContextTruncated, true);
  assert.equal(narrowShort.recallContextTruncated, false);
  assert.equal(narrow.outputBudget.candidateContextTruncationApplied, true);
  assert.equal(narrow.outputBudget.truncatedCandidateCount, 1);
  assert.deepEqual(narrow.trace.metadata.outputBudget, narrow.outputBudget);

  // Extremely tight budget smaller than candidate header still respects budget and marks truncated
  const tiny = await retrieveMemories({
    databasePath, agentId: 'agent-test', query: '青港 北极星',
    options: { execution: 'inline', includeCandidateContext: true, maximumReturnedCandidates: 5, maximumContextChars: 20 },
  });
  for (const candidate of tiny.candidates) {
    assert.ok(candidate.recallContext.length <= 20);
    assert.equal(candidate.recallContextTruncated, true);
  }
  assert.equal(tiny.outputBudget.candidateContextTruncationApplied, true);

  // formatRecallCandidate stays backward-compatible (returns string) while renderRecallCandidate exposes truncation metadata
  const node = { id: 'en-cand', kind: 'event', content: 'Owen reviewed Northstar notes with Tessa. '.repeat(40), event_date: '2026-10-14' };
  const full = renderRecallCandidate(node, { ...DEFAULT_RETRIEVAL_OPTIONS, language: 'en', maximumContextChars: 12_000 });
  const clipped = renderRecallCandidate(node, { ...DEFAULT_RETRIEVAL_OPTIONS, language: 'en', maximumContextChars: 120 });
  assert.equal(formatRecallCandidate(node, { ...DEFAULT_RETRIEVAL_OPTIONS, language: 'en', maximumContextChars: 120 }), clipped.text);
  assert.equal(full.truncated, false);
  assert.equal(full.sectionTruncationApplied, false);
  assert.equal(full.nextOffset, null);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.sectionTruncationApplied, true);
  assert.ok(clipped.text.length <= 120);
  assert.ok(clipped.nextOffset > 0);
});

test('readRelationContext and retrieveMemories return 3+ explanatory relations and report omissions under explicit limit', async () => {
  const { databasePath, database, repository } = temporaryDatabase();
  const agentId = 'agent-test';
  const source = repository.upsertSource({
    agentId, sourceKind: 'conversation', externalId: 'northstar-delay',
    content: '程砚说北极星发布会延期有四个原因：青港台风、顾言器材晚到、沈柚展板重印、秦川场地改电。',
  });
  repository.upsertMemory({ id: 'delay', agentId, kind: 'event', layer: 'episodic', content: '程砚将北极星发布会延期一周。' });
  repository.linkSource('delay', source.id);
  const causes = [
    ['cause-1', 'causes', 1.0, 0.95, '青港台风导致货运轮渡停航。'],
    ['cause-2', 'reason_for', 0.95, 0.9, '顾言负责的光学器材延后两天抵达。'],
    ['cause-3', 'condition_for', 0.9, 0.85, '沈柚重印的北极星展板需重新校色。'],
    ['cause-4', 'reason_for', 0.85, 0.8, '秦川协调的场馆配电箱需临时扩容。'],
  ];
  for (const [id, relation, weight, confidence, rationale] of causes) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: rationale });
    repository.linkSource(id, source.id);
    proposeMemoryRelation(repository, {
      agentId, relation, fromMemoryId: id, toMemoryId: 'delay',
      evidenceSourceIds: [source.id], weight, confidence, rationale, scope: '北极星发布会',
    });
  }
  const target = repository.getMemory('delay');
  const eligible = new Set(['delay', ...causes.map(([id]) => id)]);

  // Default readRelationContext returns all 4 eligible relations even when maximumActivationWork is 1
  const allRead = readRelationContext({
    database, agentId, nodes: [target], eligibleMemoryIds: eligible,
    options: { ...DEFAULT_RETRIEVAL_OPTIONS, maximumActivationWork: 1 },
  });
  assert.equal(allRead.length, 4);
  assert.deepEqual(allRead.map(item => item.fromMemoryId), ['cause-1', 'cause-2', 'cause-3', 'cause-4']);
  assert.equal(allRead.omittedCount, 0);
  assert.equal(allRead.omittedByMemoryId.size, 0);

  // Explicit maximumExplanatoryRelations surfaces omitted counts instead of silently dropping
  const limitedRead = readRelationContext({
    database, agentId, nodes: [target], eligibleMemoryIds: eligible,
    options: { ...DEFAULT_RETRIEVAL_OPTIONS, maximumExplanatoryRelations: 2 },
  });
  assert.equal(limitedRead.length, 2);
  assert.deepEqual(limitedRead.map(item => item.fromMemoryId), ['cause-1', 'cause-2']);
  assert.equal(limitedRead.omittedCount, 2);
  assert.equal(limitedRead.omittedByMemoryId.get('delay'), 2);
  for (const invalidLimit of [-1, 1.5, '', false, '2']) {
    assert.throws(() => readRelationContext({
      database, agentId, nodes: [target], eligibleMemoryIds: eligible,
      options: { ...DEFAULT_RETRIEVAL_OPTIONS, maximumExplanatoryRelations: invalidLimit },
    }), RangeError);
  }
  database.close();

  // retrieveMemories returns all 4 relations and renders them into outer budget
  const full = await retrieveMemories({
    databasePath, agentId, query: '北极星发布会延期',
    options: { execution: 'inline', maximumContextMemories: 1, maximumContextChars: 4_000 },
  });
  assert.equal(full.graph.relations.length, 4);
  assert.equal(full.graph.omittedExplanatoryRelations, undefined);
  for (const [, , , , rationale] of causes) {
    assert.ok(full.context.includes(rationale), `missing rationale: ${rationale}`);
  }

  // Narrow outer budget paginates all 4 relations via fitRecallRecords
  const narrow = await retrieveMemories({
    databasePath, agentId, query: '北极星发布会延期',
    options: { execution: 'inline', maximumContextMemories: 1, maximumContextChars: 140 },
  });
  assert.equal(narrow.outputBudget.sectionTruncationApplied, true);
  assert.ok(narrow.records[0].nextOffset > 0);

  // Explicit maximumExplanatoryRelations annotates omitted count in both Chinese and English
  const zhLimited = await retrieveMemories({
    databasePath, agentId, query: '北极星发布会延期',
    options: { execution: 'inline', language: 'zh', maximumContextMemories: 1, maximumExplanatoryRelations: 2 },
  });
  assert.equal(zhLimited.graph.relations.length, 2);
  assert.deepEqual(zhLimited.graph.omittedExplanatoryRelations, { delay: 2 });
  assert.equal(zhLimited.records[0].omittedExplanatoryRelationCount, 2);
  assert.match(zhLimited.context, /另有 2 条解释关系因条数上限未展示/u);

  const enLimited = await retrieveMemories({
    databasePath, agentId, query: '北极星发布会延期',
    options: { execution: 'inline', language: 'en', maximumContextMemories: 1, maximumExplanatoryRelations: 3 },
  });
  assert.equal(enLimited.graph.relations.length, 3);
  assert.deepEqual(enLimited.graph.omittedExplanatoryRelations, { delay: 1 });
  assert.match(enLimited.context, /1 additional explanatory relation omitted by limit/u);
});

test('retrieveMemories preserves more than 3 explicit anchorMemoryIds without slicing', async () => {
  const { databasePath, database, repository } = temporaryDatabase();
  const agentId = 'agent-test';
  const anchors = [
    ['anchor-1', '程砚在青港整理了春季书单。'],
    ['anchor-2', '程岚在海滨步道拍了日出照片。'],
    ['anchor-3', '顾言校准了北极星仪器参数。'],
    ['anchor-4', '沈柚烘焙了核桃坚果司康。'],
    ['anchor-5', '秦川预定了下周港湾会议室。'],
  ];
  for (const [id, content] of anchors) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content, recordedAt: '2026-10-15T08:00:00Z' });
  }
  database.close();

  const anchorIds = anchors.map(([id]) => id);
  const result = await retrieveMemories({
    databasePath, agentId, query: '完全不重合的检索词',
    anchorMemoryIds: anchorIds,
    options: { execution: 'inline', maximumContextMemories: 5, maximumReturnedCandidates: 5 },
  });
  assert.deepEqual(result.trace.metadata.continuationAnchorIds, anchorIds);
  assert.deepEqual(result.candidates.map(c => c.memoryId).sort(), [...anchorIds].sort());
  assert.deepEqual(result.records.map(r => r.memoryId).sort(), [...anchorIds].sort());
});
