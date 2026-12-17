import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { retrieveMemories } from '../src/index.mjs';
import { applyRawEvidencePolicy, compareCandidateRank, fuseCandidateLanes } from '../src/candidate-selection.mjs';
import { naturalDecayAdjustment, normalizeNaturalDecayOptions } from '../src/natural-decay.mjs';

const decayPolicy = normalizeNaturalDecayOptions({
  enabled: true,
  configurationVersion: 'dateless-test-v1',
  floor: 0.85,
  scaleDays: 30,
  decayExponent: 0.5,
  maximumScoreReduction: 0.08,
});

function createDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-retriever-dateless-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const databasePath = path.join(dir, 'memory.sqlite');
  const database = openMemoryDatabase(databasePath);
  const repository = new MemoryRepository(database);
  return { databasePath, database, repository };
}

test('naturalDecay bypasses dateless records and null query time while keeping pure-date and timestamp decay active', () => {
  const dateless = naturalDecayAdjustment(
    { known_at: null, recorded_at: '2020-01-01T00:00:00.000Z', metadata: { sourceTimeKnown: false } },
    new Date('2029-01-01T00:00:00.000Z'),
    decayPolicy,
    0.8,
  );
  assert.equal(dateless.scoreAdjustment, 0);
  assert.equal(dateless.bypassed, true);
  assert.equal(dateless.bypassReason, 'unknown-source-time');
  assert.equal(dateless.ageDays, null);
  assert.equal(dateless.timeBasis, 'none');

  const noQueryNow = naturalDecayAdjustment(
    { known_at: '2025-01-01T00:00:00.000Z', recorded_at: '2025-01-01T00:00:00.000Z', metadata: {} },
    null,
    decayPolicy,
    0.8,
  );
  assert.equal(noQueryNow.scoreAdjustment, 0);
  assert.equal(noQueryNow.bypassed, true);
  assert.equal(noQueryNow.bypassReason, 'unknown-query-time');

  const pureDateShanghai = naturalDecayAdjustment(
    { known_at: '2026-09-06', recorded_at: '2026-09-06T00:00:00Z', metadata: { sourceTimeKnown: true, sourceTimePrecision: 'date' } },
    new Date('2026-10-06T12:00:00+08:00'),
    decayPolicy,
    0.8,
    null,
    'Asia/Shanghai',
  );
  const pureDateNewYork = naturalDecayAdjustment(
    { known_at: '2026-09-06', recorded_at: '2026-09-06T00:00:00Z', metadata: { sourceTimeKnown: true, sourceTimePrecision: 'date' } },
    new Date('2026-10-06T12:00:00-04:00'),
    decayPolicy,
    0.8,
    null,
    'America/New_York',
  );
  assert.equal(pureDateShanghai.ageDays, 30);
  assert.equal(pureDateNewYork.ageDays, 30);
  assert.equal(pureDateShanghai.scoreAdjustment, pureDateNewYork.scoreAdjustment);
  assert.ok(pureDateShanghai.scoreAdjustment < 0);
});

test('retrieveMemories handles now: null cleanly and distinguishes established_from basis from supersedes', async t => {
  const { databasePath, database, repository } = createDb(t);
  const agentId = 'agent-suzu';

  const source = repository.upsertSource({
    agentId,
    sourceKind: 'conversation',
    externalId: 'src-dateless-1',
    content: '程砚提到自己一直很喜欢在青港海边散步。',
    occurredAt: null,
    knownAt: null,
    recordedAt: '2026-09-01T00:00:00.000Z',
    metadata: {
      sourceTimeKnown: false,
      sourceTimePrecision: 'none',
      eventSource: { version: 1, owner: 'product-events', eventId: 'ev-1', spaceId: 'dm-1', commitSequence: 1 },
    },
  });
  const source2 = repository.upsertSource({
    agentId,
    sourceKind: 'conversation',
    externalId: 'src-dateless-2',
    content: '程砚把北极星项目方案从草案改成了最终版。',
    occurredAt: null,
    knownAt: null,
    recordedAt: '2025-01-01T00:00:00.000Z',
    metadata: {
      sourceTimeKnown: false,
      sourceTimePrecision: 'none',
      eventSource: { version: 1, owner: 'product-events', eventId: 'ev-2', spaceId: 'dm-1', commitSequence: 2 },
    },
  });

  // Inferred state promoted to established (status=superseded + established_from edge, NO supersedes edge).
  repository.upsertMemory({
    id: 'mem-inferred-basis',
    agentId,
    kind: 'preference',
    layer: 'semantic',
    stateFamily: 'preference',
    representationLayer: 'inferred',
    status: 'superseded',
    title: '青港海边散步偏好（推断）',
    content: '程砚似乎喜欢在青港海边散步。',
    subjectRole: 'user',
    subjectKey: 'chengyan',
    recordedAt: '2026-09-01T00:00:00.000Z',
    metadata: { sourceTimeKnown: false, sourceTimePrecision: 'none' },
  });
  repository.linkSource('mem-inferred-basis', source.id, 'evidence');
  repository.upsertMemory({
    id: 'mem-established-walk',
    agentId,
    kind: 'preference',
    layer: 'semantic',
    stateFamily: 'preference',
    representationLayer: 'established',
    status: 'active',
    title: '青港海边散步偏好',
    content: '程砚确立了喜欢在青港海边散步的习惯。',
    subjectRole: 'user',
    subjectKey: 'chengyan',
    recordedAt: '2026-09-02T00:00:00.000Z',
    metadata: { sourceTimeKnown: false, sourceTimePrecision: 'none' },
  });
  repository.linkSource('mem-established-walk', source.id, 'evidence');
  repository.upsertEdge({
    agentId,
    fromMemoryId: 'mem-established-walk',
    toMemoryId: 'mem-inferred-basis',
    relation: 'established_from',
    weight: 0.95,
    confidence: 0.95,
  });

  // Real supersedes pair.
  repository.upsertMemory({
    id: 'mem-plan-old',
    agentId,
    kind: 'event',
    layer: 'episodic',
    status: 'superseded',
    title: '北极星草案',
    content: '程砚在青港整理了北极星项目草案。',
    subjectRole: 'user',
    subjectKey: 'chengyan',
    recordedAt: '2026-09-05T00:00:00.000Z',
    metadata: { sourceTimeKnown: false, sourceTimePrecision: 'none' },
  });
  repository.linkSource('mem-plan-old', source.id, 'evidence');
  repository.upsertMemory({
    id: 'mem-plan-new',
    agentId,
    kind: 'event',
    layer: 'episodic',
    status: 'active',
    title: '北极星最终版',
    content: '程砚把北极星项目方案更新为最终版。',
    subjectRole: 'user',
    subjectKey: 'chengyan',
    recordedAt: '2025-01-01T00:00:00.000Z',
    metadata: { sourceTimeKnown: false, sourceTimePrecision: 'none' },
  });
  repository.linkSource('mem-plan-new', source2.id, 'evidence');
  repository.upsertEdge({
    agentId,
    fromMemoryId: 'mem-plan-new',
    toMemoryId: 'mem-plan-old',
    relation: 'supersedes',
    weight: 0.95,
    confidence: 0.95,
  });

  // Dated memory for absolute query under now: null.
  repository.upsertMemory({
    id: 'mem-dated-sept',
    agentId,
    kind: 'event',
    layer: 'episodic',
    status: 'active',
    title: '青港咖啡馆会面',
    content: '程砚和顾言在青港咖啡馆核对北极星进度。',
    eventDate: '2026-09-06',
    knownAt: '2026-09-06',
    recordedAt: '2026-09-10T00:00:00.000Z',
    subjectRole: 'user',
    subjectKey: 'chengyan',
    metadata: { sourceTimeKnown: true, sourceTimePrecision: 'date' },
  });
  database.close();

  // Relative query with now: null must not throw or backfill today.
  const rel = await retrieveMemories({
    databasePath,
    agentId,
    query: '昨天北极星项目方案怎么改的',
    now: null,
    options: { language: 'zh', naturalDecay: decayPolicy, includeCandidateContext: true },
  });
  assert.equal(rel.status, 'ready');
  assert.equal(rel.temporal.matched, false);
  const newRec = rel.records.find(r => r.memoryId === 'mem-plan-new');
  const oldRec = rel.records.find(r => r.memoryId === 'mem-plan-old');
  assert.ok(newRec);
  assert.deepEqual(newRec.sourceOrder, {
    domain: 'product-events',
    version: 1,
    agentGeneration: null,
    commitSequence: { min: 2, max: 2 },
    observationSequence: null,
    experienceSequence: null,
  });
  assert.match(newRec.text, /来源提交序号：product-events#2（仅表同域提交顺序，非事件发生顺序）/);
  assert.match(newRec.text, /覆盖关系：取代 mem-plan-old/);
  if (oldRec) {
    assert.match(oldRec.text, /已取代（旧版本）/);
    assert.match(oldRec.text, /覆盖关系：已被 mem-plan-new 取代/);
  }

  // Absolute date query with now: null still matches 2026-09-06.
  const abs = await retrieveMemories({
    databasePath,
    agentId,
    query: '2026-09-06 青港咖啡馆',
    now: null,
    options: { language: 'zh' },
  });
  assert.equal(abs.status, 'ready');
  assert.equal(abs.temporal.matched, true);
  assert.ok(abs.records.some(r => r.memoryId === 'mem-dated-sept'));
  assert.match(abs.context, /\[事件日期：2026-09-06\]/);
  assert.doesNotMatch(abs.context, /2026-09-06\s+\d{2}:\d{2}/);

  // established_from basis node must NOT be labeled 已取代（旧版本）.
  const basisResult = await retrieveMemories({
    databasePath,
    agentId,
    query: '青港海边散步',
    now: null,
    anchorMemoryIds: ['mem-inferred-basis'],
    options: { language: 'zh', maximumContextMemories: 5 },
  });
  const basisRec = basisResult.records.find(r => r.memoryId === 'mem-inferred-basis');
  assert.ok(basisRec);
  assert.doesNotMatch(basisRec.text, /已取代（旧版本）/);
  assert.match(basisRec.text, /作为 mem-established-walk 的建立依据/);
  assert.deepEqual(basisRec.provenanceLinks, [
    { relation: 'established_from', direction: 'incoming', targetMemoryId: 'mem-established-walk' },
  ]);
});

test('dateless equal-score ranking is transitive and invariant to swapped recorded_at wall clocks under tight limits', async t => {
  // Unit check: fuseCandidateLanes & applyRawEvidencePolicy ignore recorded_at on sourceTimeKnown=false records.
  const makePair = (recA, recB) => [
    { node: { id: 'mem-a', kind: 'event', importance: 0.7, recorded_at: recA, metadata: { sourceTimeKnown: false } }, score: 0.6 },
    { node: { id: 'mem-b', kind: 'event', importance: 0.7, recorded_at: recB, metadata: { sourceTimeKnown: false } }, score: 0.6 },
  ];
  const fused1 = fuseCandidateLanes(makePair('2025-01-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'), [], 10);
  const fused2 = fuseCandidateLanes(makePair('2026-12-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z'), [], 10);
  assert.deepEqual(fused1.map(c => c.node.id), ['mem-a', 'mem-b']);
  assert.deepEqual(fused2.map(c => c.node.id), ['mem-a', 'mem-b']);
  assert.deepEqual(applyRawEvidencePolicy(makePair('2025-01-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')).map(c => c.node.id), ['mem-a', 'mem-b']);
  assert.deepEqual(applyRawEvidencePolicy(makePair('2026-12-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')).map(c => c.node.id), ['mem-a', 'mem-b']);

  // Transitivity check across dated-2025, dateless, dated-2026.
  const triple = [
    { node: { id: 'a', importance: 0.5, recorded_at: '2025-01-01T00:00:00.000Z', metadata: {} }, score: 0.5 },
    { node: { id: 'b', importance: 0.5, recorded_at: '2029-01-01T00:00:00.000Z', metadata: { sourceTimeKnown: false } }, score: 0.5 },
    { node: { id: 'c', importance: 0.5, recorded_at: '2026-01-01T00:00:00.000Z', metadata: {} }, score: 0.5 },
  ];
  for (const x of triple) {
    for (const y of triple) {
      for (const z of triple) {
        if (compareCandidateRank(x, y) < 0 && compareCandidateRank(y, z) < 0) {
          assert.ok(compareCandidateRank(x, z) < 0, `expected transitivity for ${x.node.id} < ${y.node.id} < ${z.node.id}`);
        }
      }
    }
  }

  // Public retrieveMemories verification: swapped recorded_at must not flip top-1 candidate or truncated context.
  const runWithWallClocks = async (recA, recB) => {
    const { databasePath, database, repository } = createDb(t);
    const agentId = 'agent-tie';
    repository.upsertMemory({
      id: 'mem-tie-a',
      agentId,
      kind: 'event',
      layer: 'episodic',
      status: 'active',
      title: '青港北极星巡检记录',
      content: '程砚在青港完成了北极星灯塔例行巡检。',
      subjectRole: 'user',
      subjectKey: 'chengyan',
      importance: 0.7,
      recordedAt: recA,
      metadata: { sourceTimeKnown: false, sourceTimePrecision: 'none' },
    });
    repository.upsertMemory({
      id: 'mem-tie-b',
      agentId,
      kind: 'event',
      layer: 'episodic',
      status: 'active',
      title: '青港北极星巡检记录',
      content: '程砚在青港完成了北极星灯塔例行巡检。',
      subjectRole: 'user',
      subjectKey: 'chengyan',
      importance: 0.7,
      recordedAt: recB,
      metadata: { sourceTimeKnown: false, sourceTimePrecision: 'none' },
    });
    database.close();
    return retrieveMemories({
      databasePath,
      agentId,
      query: '青港北极星灯塔例行巡检',
      now: null,
      options: {
        language: 'zh',
        naturalDecay: decayPolicy,
        maximumReturnedCandidates: 1,
        maximumContextMemories: 1,
      },
    });
  };

  const first = await runWithWallClocks('2025-01-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
  const second = await runWithWallClocks('2026-12-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
  assert.deepEqual(first.candidates.map(c => c.memoryId), ['mem-tie-a']);
  assert.deepEqual(second.candidates.map(c => c.memoryId), ['mem-tie-a']);
  assert.deepEqual(first.records.map(r => r.memoryId), second.records.map(r => r.memoryId));
});

test('revision and provenance edge loading uses memory_edges_from and memory_edges_to without full agent edge scan', t => {
  const { database, repository } = createDb(t);
  const agentId = 'agent-edge-plan';
  for (let i = 0; i < 40; i++) {
    repository.upsertMemory({
      id: `noise-${i}`,
      agentId,
      kind: 'event',
      layer: 'episodic',
      status: 'active',
      title: `噪声节点 ${i}`,
      content: `噪声内容 ${i}`,
      recordedAt: '2026-09-01T00:00:00.000Z',
    });
    if (i > 0) {
      repository.upsertEdge({
        agentId,
        fromMemoryId: `noise-${i}`,
        toMemoryId: `noise-${i - 1}`,
        relation: 'supersedes',
        weight: 0.9,
        confidence: 0.9,
      });
    }
  }
  const sql = `
    WITH targets(id) AS (SELECT value FROM json_each(?))
    SELECT edge.id, edge.from_memory_id, edge.to_memory_id, edge.relation, edge.metadata_json
    FROM targets
    CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_from
      ON edge.agent_id = ? AND edge.from_memory_id = targets.id
     AND edge.relation IN ('supersedes', 'corrects', 'completes', 'cancels', 'established_from')
    WHERE edge.provenance NOT LIKE 'pending-reported-state-%'
    UNION ALL
    SELECT edge.id, edge.from_memory_id, edge.to_memory_id, edge.relation, edge.metadata_json
    FROM targets
    CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_to
      ON edge.agent_id = ? AND edge.to_memory_id = targets.id
     AND edge.relation IN ('supersedes', 'corrects', 'completes', 'cancels', 'established_from')
    WHERE edge.provenance NOT LIKE 'pending-reported-state-%'
  `;
  const plan = database.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(JSON.stringify(['noise-1', 'noise-2']), agentId, agentId)
    .map(row => row.detail)
    .join('\n');
  database.close();

  assert.match(plan, /USING INDEX memory_edges_from \(agent_id=\? AND from_memory_id=\? AND relation=\?\)/);
  assert.match(plan, /USING INDEX memory_edges_to \(agent_id=\? AND to_memory_id=\? AND relation=\?\)/);
  assert.doesNotMatch(plan, /idx_edges_agent_provenance_relation/);
  assert.doesNotMatch(plan, /USE TEMP B-TREE/);
});
