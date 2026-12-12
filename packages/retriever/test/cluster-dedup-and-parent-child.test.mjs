import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { createMemorySearchSession } from '../../service/src/search-session.mjs';
import { closeRetrievalWorker, retrieveMemories } from '../src/index.mjs';
import { prepareLexicalQuery } from '../src/query.mjs';
import { selectRankedContext } from '../src/ranked-context.mjs';

const AGENT_ID = 'cluster-parent-child-agent';
const BASE_TIME = '2026-09-26T10:00:00+08:00';

function unitVector(angle) {
  return [Math.cos(angle), Math.sin(angle), 0, 0];
}

function createFixture(t, { withVectors = true, queryVector = [1, 0, 0, 0] } = {}) {
  const directory = createTestDirectory(path.join(os.tmpdir(), 'suzu-cluster-dedup-'));
  const databasePath = path.join(directory, 'memory.db');
  const repository = new MemoryRepository(closeAfterTests(openMemoryDatabase(databasePath)));
  t.after(() => closeRetrievalWorker(databasePath));

  const embeddingProvider = withVectors ? Object.assign(
    async () => ({ model: 'test-embed', dimensions: queryVector.length, vector: queryVector, usage: {} }),
    {
      model: 'test-embed',
      dimensions: queryVector.length,
      embedMany: async texts => ({
        model: 'test-embed',
        dimensions: queryVector.length,
        vectors: texts.map(() => queryVector),
        usage: {},
      }),
    },
  ) : null;

  function indexVector(memoryId, vector) {
    repository.upsertEmbedding({
      memoryId,
      agentId: AGENT_ID,
      model: 'test-embed',
      dimensions: vector.length,
      vector,
      textHash: memoryId,
    });
  }

  function addSource(externalId, content, occurredAt = BASE_TIME) {
    return repository.upsertSource({
      agentId: AGENT_ID,
      externalId,
      sourceKind: 'conversation',
      occurredAt,
      content,
    }).id;
  }

  function addMemory(id, content, {
    kind = 'event',
    layer = 'episodic',
    title = '',
    subjectRole = 'user',
    subjectKey = 'user-1',
    importance = 0.7,
    recordedAt = BASE_TIME,
    eventDate = null,
    eventStart = null,
    eventEnd = null,
    metadata = {},
    sources = [],
    vector = null,
    entities = [],
    personSpans = null,
  } = {}) {
    const node = repository.upsertMemory({
      agentId: AGENT_ID,
      id,
      kind,
      layer,
      title,
      content,
      subjectRole,
      subjectKey,
      importance,
      recordedAt,
      eventDate,
      eventStart,
      eventEnd,
      metadata,
    });
    for (const sourceId of sources) {
      repository.linkSource(id, sourceId, 'evidence');
    }
    for (const entityId of entities) {
      repository.linkMemoryEntity({ memoryId: id, entityId, role: 'about' });
    }
    if (personSpans?.length) {
      for (const span of personSpans) {
        repository.database.prepare(`
          INSERT OR REPLACE INTO memory_person_spans (memory_id, agent_id, field, start_utf16, end_utf16, entity_id)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(id, AGENT_ID, span.field || 'content', span.start_utf16, span.end_utf16, span.entity_id);
      }
    }
    if (vector) indexVector(id, vector);
    return node;
  }

  const recall = (query, options = {}, extra = {}) => retrieveMemories({
    databasePath,
    agentId: AGENT_ID,
    query,
    now: new Date(BASE_TIME),
    embeddingProvider,
    options: { execution: 'inline', timeZone: 'Asia/Shanghai', ...options },
    ...extra,
  });

  return { databasePath, repository, addSource, addMemory, indexVector, recall };
}

test('episode cluster dynamically elects the best primary, applies marginal decay to extra slots, and never hard-deletes in sparse pools', async t => {
  const { repository, addSource, addMemory, recall } = createFixture(t);
  const xiaoju = repository.upsertEntity({
    agentId: AGENT_ID, kind: 'pet', canonicalName: '小橘',
  });

  const sParent = addSource('s-ep-food', '九月中旬给小橘逐步换新口粮的过程总结', '2026-09-25T10:00:00+08:00');
  const sFood1 = addSource('s-ev-food-1', '9月19日按旧粮七成新粮三成混合过渡', '2026-09-19T10:00:00+08:00');
  const sFood2 = addSource('s-ev-food-2', '9月21日换成旧粮五成新粮五成', '2026-09-21T10:00:00+08:00');
  const sFood3 = addSource('s-ev-food-3', '9月23日换成旧粮三成新粮七成', '2026-09-23T10:00:00+08:00');
  const sFood4 = addSource('s-ev-food-4', '9月25日彻底换完新口粮肠胃稳定', '2026-09-25T10:00:00+08:00');
  const sWeight = addSource('s-ev-weight', '小橘称体重十斤半，苏禾让控制零食', '2026-09-20T10:00:00+08:00');

  const ep = addMemory('ep-food', '九月中旬给小橘逐步换新口粮的过程总述，从七比三过渡到完全换粮。', {
    kind: 'episode', title: '小橘换新口粮过程', eventStart: '2026-09-17T00:00:00+08:00', eventEnd: '2026-09-25T23:00:00+08:00',
    sources: [sParent], entities: [xiaoju.id], vector: [0.98, 0.2, 0, 0],
  });
  const childSpecs = [
    ['ev-food-1', '2026-09-19', '给小橘按旧粮七成新粮三成混合过渡，吃得不错。', sFood1, [0.97, 0.24, 0, 0]],
    ['ev-food-2', '2026-09-21', '给小橘按旧粮五成新粮五成混合喂食，便便正常。', sFood2, [0.96, 0.28, 0, 0]],
    ['ev-food-3', '2026-09-23', '给小橘按旧粮三成新粮七成混合喂食，胃口很好。', sFood3, [0.95, 0.31, 0, 0]],
    ['ev-food-4', '2026-09-25', '小橘彻底换完新口粮，整个换粮周期肠胃稳定。', sFood4, [0.94, 0.34, 0, 0]],
  ];
  for (const [id, eventDate, content, sourceId, vector] of childSpecs) {
    addMemory(id, content, { eventDate, sources: [sourceId], entities: [xiaoju.id], vector });
    repository.upsertEdge({ agentId: AGENT_ID, fromMemoryId: id, toMemoryId: ep.id, relation: 'part_of_episode', weight: 1, confidence: 1 });
  }
  // Distinct topic for the same entity (lower relevance than food cluster items, but above background fillers)
  addMemory('ev-weight', '小橘称体重十斤半，苏禾提醒控制每日零食分量。', {
    eventDate: '2026-09-20', sources: [sWeight], entities: [xiaoju.id], vector: [0.65, 0, 0.76, 0],
  });
  // Other background distinct memories
  for (let index = 1; index <= 5; index++) {
    const src = addSource(`s-bg-${index}`, `背景事件 ${index}`);
    addMemory(`bg-${index}`, `九月下旬安排了不同的家居整理事项第 ${index} 项。`, {
      eventDate: `2026-09-1${index}`, sources: [src], vector: [0.55, 0, 0, 0.835],
    });
  }

  // 1. Direct selectRankedContext verification: broad query (parent highest) -> parent wins slot 1,
  // marginal decay pushes food-2/3/4 below ev-weight and background items so ev-weight enters Top-8.
  const allIds = ['ep-food', 'ev-food-1', 'ev-food-2', 'ev-food-3', 'ev-food-4', 'ev-weight', 'bg-1', 'bg-2', 'bg-3', 'bg-4', 'bg-5'];
  const nodeById = new Map(allIds.map(id => [id, repository.getMemory(id)]));
  const embeddingVectors = new Map([
    ['ep-food', [0.98, 0.2, 0, 0]],
    ['ev-food-1', [0.97, 0.24, 0, 0]],
    ['ev-food-2', [0.96, 0.28, 0, 0]],
    ['ev-food-3', [0.95, 0.31, 0, 0]],
    ['ev-food-4', [0.94, 0.34, 0, 0]],
    ['ev-weight', [0.45, 0, 0.89, 0]],
    ['bg-1', [0.5, 0, 0, 0.86]],
    ['bg-2', [0.5, 0, 0, 0.86]],
    ['bg-3', [0.5, 0, 0, 0.86]],
    ['bg-4', [0.5, 0, 0, 0.86]],
    ['bg-5', [0.5, 0, 0, 0.86]],
  ]);
  const broadCandidates = [
    ['ep-food', 0.98],
    ['ev-food-1', 0.96],
    ['ev-food-2', 0.95],
    ['ev-food-3', 0.94],
    ['ev-food-4', 0.93],
    ['ev-weight', 0.68],
    ['bg-1', 0.64],
    ['bg-2', 0.63],
    ['bg-3', 0.62],
    ['bg-4', 0.61],
    ['bg-5', 0.60],
  ].map(([id, score]) => ({ node: nodeById.get(id), score }));

  const broad = selectRankedContext({
    database: repository.database, repository, agentId: AGENT_ID,
    candidates: broadCandidates, eligibleMemoryIds: new Set(allIds),
    preparedQuery: prepareLexicalQuery('小橘最近怎么样'), embeddingVectors, nodeById, maximum: 8,
  });
  const broadIds = broad.nodes.map(node => node.id);
  assert.equal(broadIds[0], 'ep-food', 'parent episode takes cluster slot 1 on broad query');
  assert.equal(broad.audit.decisions[0].clusterPressure, undefined, 'slot 1 receives zero cluster decay');
  assert.ok(broadIds.includes('ev-weight'), `expected ev-weight in Top-8, got ${JSON.stringify(broadIds)}`);
  assert.ok(broad.audit.clusterDecayedCount >= 3);
  const foodDecisions = broad.audit.decisions.filter(d => d.memoryIds[0].startsWith('ev-food-') || d.memoryIds[0] === 'ep-food');
  assert.ok(foodDecisions.length <= 2, `food cluster should not crowd Top-8, got ${JSON.stringify(foodDecisions)}`);
  if (foodDecisions.length === 2) {
    assert.ok(Math.abs(foodDecisions[1].clusterPressure - 0.55) < 1e-9);
  }

  // 2. Detail query (child highest) -> specific child takes cluster slot 1 without penalty; ev-weight still enters Top-8.
  const detailCandidates = [
    ['ev-food-1', 0.99],
    ['ep-food', 0.92],
    ['ev-food-2', 0.90],
    ['ev-food-3', 0.89],
    ['ev-food-4', 0.88],
    ['ev-weight', 0.66],
    ['bg-1', 0.64],
    ['bg-2', 0.63],
    ['bg-3', 0.62],
    ['bg-4', 0.61],
    ['bg-5', 0.60],
  ].map(([id, score]) => ({ node: nodeById.get(id), score }));
  const detail = selectRankedContext({
    database: repository.database, repository, agentId: AGENT_ID,
    candidates: detailCandidates, eligibleMemoryIds: new Set(allIds),
    preparedQuery: prepareLexicalQuery('七成新粮三成'), embeddingVectors, nodeById, maximum: 8,
  });
  assert.equal(detail.nodes[0].id, 'ev-food-1', 'specific child takes cluster slot 1 on detail query');
  assert.equal(detail.audit.decisions[0].clusterPressure, undefined);
  assert.ok(detail.nodes.some(node => node.id === 'ev-weight'), 'distinct-topic ev-weight still enters Top-8');

  // 3. Sparse pool: only the 5 cluster members exist -> all 5 are retained (marginal decay never hard-deletes).
  const sparseIds = ['ep-food', 'ev-food-1', 'ev-food-2', 'ev-food-3', 'ev-food-4'];
  const sparse = selectRankedContext({
    database: repository.database, repository, agentId: AGENT_ID,
    candidates: broadCandidates.filter(c => sparseIds.includes(c.node.id)),
    eligibleMemoryIds: new Set(sparseIds),
    preparedQuery: prepareLexicalQuery('小橘换粮'), embeddingVectors, nodeById, maximum: 8,
  });
  assert.equal(sparse.nodes.length, 5);
  assert.deepEqual(
    sparse.audit.decisions.map(d => d.clusterPressure ?? 1),
    [1, 0.55, 0.25, 0.125, 0.0625],
  );

  // 4. End-to-end retrieveMemories: specific detail query puts child as primary while keeping ev-weight in Top-8.
  const e2e = await recall('小橘 七成新粮三成 体重', { maximumContextMemories: 8 });
  assert.equal(e2e.status, 'ready');
  const e2eIds = e2e.records.map(r => r.memoryId);
  assert.ok(e2eIds.includes('ev-food-1'), `expected ev-food-1 in ${JSON.stringify(e2eIds)}`);
  assert.ok(e2eIds.includes('ev-weight'), `expected ev-weight in ${JSON.stringify(e2eIds)}`);
});

test('same-entity semantic siblings without shared source_id decay (including unmerged duplicate entity names and lexical fallback) while distinct topics stay untouched', t => {
  const { repository, addSource, addMemory } = createFixture(t);
  // Register host user entity to verify host entities never cause cross-topic decay
  const hostUser = repository.ensureActorEntity({
    agentId: AGENT_ID, actorRole: 'user', actorKey: 'user-1', displayName: '林晚',
  });
  // Two unmerged duplicate-name entities for '方宁'
  const fangningA = repository.upsertEntity({ agentId: AGENT_ID, kind: 'person', canonicalName: '方宁' });
  const fangningB = repository.upsertEntity({ agentId: AGENT_ID, kind: 'person', canonicalName: '方宁' });
  assert.notEqual(fangningA.id, fangningB.id);

  // Four different-day, different-source sibling events about 方宁 writing fight scenes (cosine >= 0.85)
  const fightVectors = [
    [1, 0, 0, 0],
    [0.95, Math.sqrt(1 - 0.95 ** 2), 0, 0],
    [0.92, Math.sqrt(1 - 0.92 ** 2), 0, 0],
    [0.89, Math.sqrt(1 - 0.89 ** 2), 0, 0],
  ];
  const fightIds = ['fangning-fight-1', 'fangning-fight-2', 'fangning-fight-3', 'fangning-fight-4'];
  fightIds.forEach((id, index) => {
    const src = addSource(`s-${id}`, `fight-${index}`, `2026-09-0${index + 1}T20:00:00+08:00`);
    addMemory(id, `方宁晚上写打斗戏在客厅反复比划招式第 ${index + 1} 次。`, {
      eventDate: `2026-09-0${index + 1}`,
      sources: [src],
      entities: [index % 2 === 0 ? fangningA.id : fangningB.id],
    });
  });

  // Distinct topic event with separated vector (cosine ~ 0.1 with fight scene) and lower relevance
  const gaugeSrc = addSource('s-gauge', '旧游标卡尺', '2026-09-10T10:00:00+08:00');
  addMemory('ev-gauge', '用旧游标卡尺测量出一片 0.1mm 厚的薄钢片给模型做卡扣。', {
    eventDate: '2026-09-10', sources: [gaugeSrc], entities: [fangningA.id],
  });
  // 5 other filler items to fill Top-8
  const fillerIds = ['fill-1', 'fill-2', 'fill-3', 'fill-4', 'fill-5'];
  for (const [index, id] of fillerIds.entries()) {
    const src = addSource(`s-${id}`, `filler-${index}`);
    addMemory(id, `工作室其他日常准备事项编号 ${index + 1}。`, {
      eventDate: `2026-09-1${index + 1}`, sources: [src],
    });
  }

  const ids = [...fightIds, 'ev-gauge', ...fillerIds];
  const nodeById = new Map(ids.map(id => [id, repository.getMemory(id)]));
  const vectors = new Map([
    [fightIds[0], fightVectors[0]],
    [fightIds[1], fightVectors[1]],
    [fightIds[2], fightVectors[2]],
    [fightIds[3], fightVectors[3]],
    ['ev-gauge', [0.1, 0, 0.995, 0]],
    ...fillerIds.map((id, i) => [id, [0, 0, 0.2 * i, 1]]),
  ]);
  const candidates = [
    [fightIds[0], 0.95],
    [fightIds[1], 0.94],
    [fightIds[2], 0.93],
    [fightIds[3], 0.92],
    ['fill-1', 0.72],
    ['fill-2', 0.71],
    ['fill-3', 0.70],
    ['fill-4', 0.69],
    ['fill-5', 0.68],
    ['ev-gauge', 0.65],
  ].map(([id, score]) => ({ node: nodeById.get(id), score }));

  const vecResult = selectRankedContext({
    database: repository.database, repository, agentId: AGENT_ID,
    candidates, eligibleMemoryIds: new Set(ids),
    preparedQuery: prepareLexicalQuery('方宁最近在忙什么'), embeddingVectors: vectors, nodeById, maximum: 8,
  });
  const selectedIds = vecResult.nodes.map(node => node.id);
  assert.equal(selectedIds[0], 'fangning-fight-1');
  assert.ok(selectedIds.includes('ev-gauge'), `expected ev-gauge to enter Top-8, got ${JSON.stringify(selectedIds)}`);
  assert.ok(vecResult.audit.clusterDecayedCount >= 3);
  const gaugeDecision = vecResult.audit.decisions.find(d => d.memoryIds[0] === 'ev-gauge');
  assert.equal(gaugeDecision.clusterPressure, undefined, 'same-entity distinct topic with low cosine must not decay');

  // Lexical-only fallback (no embedding vectors): same-entity overlapping siblings decay,
  // while same-entity distinct topic does not decay.
  const suhe = repository.upsertEntity({ agentId: AGENT_ID, kind: 'person', canonicalName: '苏禾' });
  addMemory('suhe-eat-1', '苏禾念叨猫咪太能吃，提醒控制零食分量。', { entities: [suhe.id] });
  addMemory('suhe-eat-2', '苏禾又念叨猫咪多能吃，强调控制零食分量。', { entities: [suhe.id] });
  addMemory('suhe-eat-3', '苏禾念叨猫咪真能吃，再次要求控制零食分量。', { entities: [suhe.id] });
  addMemory('suhe-plant', '苏禾买了一把新园艺剪刀修剪阳台绿植。', { entities: [suhe.id] });
  const lexIds = ['suhe-eat-1', 'suhe-eat-2', 'suhe-eat-3', 'suhe-plant'];
  const lexNodeById = new Map(lexIds.map(id => [id, repository.getMemory(id)]));
  const lexResult = selectRankedContext({
    database: repository.database, repository, agentId: AGENT_ID,
    candidates: [
      ['suhe-eat-1', 0.95],
      ['suhe-eat-2', 0.92],
      ['suhe-eat-3', 0.90],
      ['suhe-plant', 0.70],
    ].map(([id, score]) => ({ node: lexNodeById.get(id), score })),
    eligibleMemoryIds: new Set(lexIds),
    preparedQuery: prepareLexicalQuery('苏禾'), embeddingVectors: new Map(), nodeById: lexNodeById, maximum: 3,
  });
  assert.deepEqual(lexResult.nodes.map(node => node.id), ['suhe-eat-1', 'suhe-plant', 'suhe-eat-2']);
  assert.equal(lexResult.audit.decisions[1].clusterPressure, undefined);
  assert.ok(Math.abs(lexResult.audit.decisions[2].clusterPressure - 0.55) < 1e-9);

  // Host entity exclusion: two memories only sharing the host user entity do NOT decay each other.
  addMemory('host-1', '林晚周末去公园慢跑五公里。', { entities: [hostUser.id] });
  addMemory('host-2', '林晚周末去公园慢跑六公里。', { entities: [hostUser.id] });
  const hostIds = ['host-1', 'host-2'];
  const hostMap = new Map(hostIds.map(id => [id, repository.getMemory(id)]));
  const hostResult = selectRankedContext({
    database: repository.database, repository, agentId: AGENT_ID,
    candidates: [['host-1', 0.95], ['host-2', 0.94]].map(([id, score]) => ({ node: hostMap.get(id), score })),
    eligibleMemoryIds: new Set(hostIds),
    preparedQuery: prepareLexicalQuery('慢跑'),
    embeddingVectors: new Map([['host-1', [1, 0, 0, 0]], ['host-2', [0.99, 0.14, 0, 0]]]),
    nodeById: hostMap, maximum: 2,
  });
  assert.equal(hostResult.audit.clusterDecayedCount, 0);
  assert.equal(hostResult.audit.decisions[1].clusterPressure, undefined);
});

test('parent-child light mounting renders tree hierarchy without leaking unselected children, stays bilingual, and integrates with search-session and worker', async t => {
  const { repository, addSource, addMemory, recall } = createFixture(t);
  const person = repository.upsertEntity({ agentId: AGENT_ID, kind: 'person', canonicalName: '顾明' });
  const parentText = '九月中旬和顾明一起安排秋季露营准备。';
  const child1Text = '和顾明核对了帐篷防水垫与睡袋温标。';
  const child2Text = '和顾明确认了营地出发时间与拼车路线。';

  const ep = addMemory('ep-camp', parentText, {
    kind: 'episode', title: '秋季露营准备',
    eventStart: '2026-09-15T00:00:00+08:00', eventEnd: '2026-09-22T23:00:00+08:00',
    sources: [addSource('s-camp-ep', parentText)],
    vector: [0.98, 0.20, 0, 0],
    personSpans: [{ start_utf16: parentText.indexOf('顾明'), end_utf16: parentText.indexOf('顾明') + 2, entity_id: person.id }],
  });
  addMemory('ev-camp-1', child1Text, {
    eventDate: '2026-09-16', sources: [addSource('s-camp-1', child1Text)],
    vector: [0.99, 0.14, 0, 0],
    personSpans: [{ start_utf16: child1Text.indexOf('顾明'), end_utf16: child1Text.indexOf('顾明') + 2, entity_id: person.id }],
  });
  addMemory('ev-camp-2', child2Text, {
    eventDate: '2026-09-18', sources: [addSource('s-camp-2', child2Text)],
    vector: [0.85, 0.52, 0, 0],
    personSpans: [{ start_utf16: child2Text.indexOf('顾明'), end_utf16: child2Text.indexOf('顾明') + 2, entity_id: person.id }],
  });
  // Two low-scoring sibling children that must NEVER be pulled in when not selected
  addMemory('ev-camp-unselected-1', '顺手查了营地附近一家老字号包子铺。', {
    eventDate: '2026-09-19', sources: [addSource('s-camp-u1', '包子铺')], vector: [0.1, 0, 0.99, 0],
  });
  addMemory('ev-camp-unselected-2', '备选了雨天改去博物馆的备用方案。', {
    eventDate: '2026-09-20', sources: [addSource('s-camp-u2', '博物馆')], vector: [0.1, 0, 0, 0.99],
  });
  for (const childId of ['ev-camp-1', 'ev-camp-2', 'ev-camp-unselected-1', 'ev-camp-unselected-2']) {
    repository.upsertEdge({ agentId: AGENT_ID, fromMemoryId: childId, toMemoryId: ep.id, relation: 'part_of_episode', weight: 1, confidence: 1 });
  }
  addMemory('ev-other', '下周五要给阳台多肉换盆。', {
    eventDate: '2026-09-21', sources: [addSource('s-other', '多肉换盆')], vector: [0.52, 0.85, 0, 0],
  });

  // 1a. Parent ranked #1 + 2 children selected (4 slots) -> display groups parent first with both mounted
  // children underneath in order, unselected children never leak, total records <= 4, inline == worker.
  const zhParentFirst = await recall('秋季露营准备 顾明', { maximumContextMemories: 4, language: 'zh', execution: 'inline' });
  const zhWorker = await recall('秋季露营准备 顾明', { maximumContextMemories: 4, language: 'zh', execution: 'worker' });
  assert.equal(zhParentFirst.status, 'ready');
  assert.ok(zhParentFirst.records.length <= 4);
  assert.deepEqual(zhWorker.records.map(r => r.memoryId), zhParentFirst.records.map(r => r.memoryId));
  assert.equal(zhWorker.context, zhParentFirst.context);
  assert.ok(!zhParentFirst.records.some(r => r.memoryId.startsWith('ev-camp-unselected-')), 'must not leak unselected children');
  assert.equal(zhParentFirst.fragments[0].memoryId, 'ep-camp');
  assert.equal(zhParentFirst.records[0].memoryId, 'ep-camp', 'mounted cluster displays parent before mounted children');
  assert.equal(zhParentFirst.records[0].clusterRootId, 'ep-camp');
  assert.equal(zhParentFirst.records[1].memoryId, 'ev-camp-1');
  assert.equal(zhParentFirst.records[1].parentEpisodeId, 'ep-camp');
  assert.equal(zhParentFirst.records[2].memoryId, 'ev-camp-2');
  assert.equal(zhParentFirst.records[2].parentEpisodeId, 'ep-camp');
  assert.match(zhParentFirst.context, /记忆编号：ep-camp\n[^\n]+\n  └─ \[隶属子事件\] 记忆编号：ev-camp-1\n     \[事件日期：2026-09-16\][^\n]+\n  └─ \[隶属子事件\] 记忆编号：ev-camp-2\n     \[事件日期：2026-09-18\]/u);

  // 1b. Child ranked #1 + parent also selected -> display still mounts parent before child at cluster's earliest
  // slot, while fragments[0].memoryId and graph.selectedMemoryIds[0] retain the highest-scoring child.
  const zhChildFirst = await recall('帐篷防水垫 睡袋温标 顾明', { maximumContextMemories: 4, language: 'zh', execution: 'inline' });
  assert.equal(zhChildFirst.fragments[0].memoryId, 'ev-camp-1');
  assert.equal(zhChildFirst.graph.selectedMemoryIds[0], 'ev-camp-1');
  assert.equal(zhChildFirst.records[0].memoryId, 'ep-camp');
  assert.equal(zhChildFirst.records[1].memoryId, 'ev-camp-1');
  assert.equal(zhChildFirst.records[1].parentEpisodeId, 'ep-camp');
  assert.ok(!zhChildFirst.records.some(r => r.memoryId.startsWith('ev-camp-unselected-')));

  // 2. Single child selected alone (maximumContextMemories: 1) -> flat top-level format, no dangling tree branch.
  const childOnly = await recall('帐篷防水垫 睡袋温标', { maximumContextMemories: 1, language: 'zh' });
  assert.deepEqual(childOnly.records.map(r => r.memoryId), ['ev-camp-1']);
  assert.doesNotMatch(childOnly.context, /└─|隶属子事件/u);
  assert.equal(childOnly.records[0].parentEpisodeId, undefined);

  // 3. Tight character budget still strictly respected with tree prefixes and body indentation.
  const tight = await recall('顾明 帐篷防水垫 露营准备', { maximumContextMemories: 3, maximumContextChars: 130, language: 'zh' });
  assert.ok(tight.context.length <= 130, `expected <= 130 chars, got ${tight.context.length}`);

  // 4. createMemorySearchSession: person placeholders encode/decode cleanly under indented tree mounting,
  // and a subsequent round returning only the 2nd child (after parent is seen) auto-degrades to top-level format.
  const memory = {
    agentId: AGENT_ID,
    withRepository: read => read(repository),
    search: (query, { anchors, options, signal }) => recall(query, { ...options, execution: 'inline' }, { anchorMemoryIds: anchors, signal }),
  };
  const session = createMemorySearchSession({ memory, language: 'zh', maximumSearches: Infinity, maximumContextMemories: 2 });
  t.after(() => session.close());

  const round1 = await session.execute({ query: '顾明 帐篷防水垫 露营准备' });
  assert.deepEqual(round1.memoryIds, ['ep-camp', 'ev-camp-1']);
  assert.match(round1.text, /记忆编号：m1\n[^\n]*⟦P1⟧[^\n]*\n  └─ \[隶属子事件\] 记忆编号：m2\n     \[事件日期：2026-09-16\] 和⟦P1⟧核对了帐篷防水垫与睡袋温标。/u);
  assert.equal(session.decodeReply('⟦P1⟧已经确认了帐篷清单。'), '顾明已经确认了帐篷清单。');

  const round2 = await session.execute({ query: '顾明 营地出发时间 拼车路线' });
  assert.ok(round2.memoryIds.includes('ev-camp-2'), `expected ev-camp-2 in round2, got ${JSON.stringify(round2.memoryIds)}`);
  assert.doesNotMatch(round2.text, /└─|隶属子事件/u, 'child without parent on same page must degrade to top-level format');

  // 5. English rendering: zero Han characters and uses 'Sub-event'.
  const enFixture = createFixture(t);
  const enEp = enFixture.addMemory('en-ep', 'Autumn camping trip preparation summary.', {
    kind: 'episode', title: 'Autumn camping prep',
    eventStart: '2026-09-15T00:00:00Z', eventEnd: '2026-09-22T23:00:00Z',
    sources: [enFixture.addSource('en-s-ep', 'Autumn camping trip preparation summary.')],
    vector: [0.98, 0.2, 0, 0],
  });
  enFixture.addMemory('en-ev-1', 'Checked tent waterproof mat and sleeping bag rating.', {
    eventDate: '2026-09-16', sources: [enFixture.addSource('en-s-1', 'Checked tent waterproof mat.')],
    vector: [0.96, 0.28, 0, 0],
  });
  enFixture.repository.upsertEdge({
    agentId: AGENT_ID, fromMemoryId: 'en-ev-1', toMemoryId: enEp.id, relation: 'part_of_episode', weight: 1, confidence: 1,
  });
  const enResult = await enFixture.recall('autumn camping tent sleeping bag', { maximumContextMemories: 3, language: 'en' });
  assert.match(enResult.context, /Memory reference: en-ep\n[^\n]+\n  └─ \[Sub-event\] Memory reference: en-ev-1\n     \[Event date: 2026-09-16\]/u);
  assert.doesNotMatch(enResult.context, /[\p{Script=Han}]/u);
});

test('cluster-decay batches SQL queries once across candidates (0 queries at maximum=1) without hydrating pruned span bodies', t => {
  const { repository, addSource, addMemory } = createFixture(t);
  const person = repository.upsertEntity({ agentId: AGENT_ID, kind: 'person', canonicalName: '林青' });
  const ids = [];
  for (let index = 1; index <= 20; index++) {
    const id = `batch-ev-${index}`;
    const text = `林青在工作室反复练习水彩渐变技法记录第 ${index} 次。`;
    addMemory(id, text, {
      eventDate: `2026-09-${String(index).padStart(2, '0')}`,
      sources: [addSource(`s-batch-${index}`, text)],
      entities: [person.id],
      personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: person.id }],
    });
    ids.push(id);
  }
  const nodeById = new Map(ids.map(id => [id, repository.getMemory(id)]));
  // Add a low-scoring pruned candidate whose content getter must never be touched during batch preload
  let prunedBodyTouched = false;
  const prunedNode = Object.create(nodeById.get('batch-ev-20'));
  Object.defineProperty(prunedNode, 'content', {
    get() { prunedBodyTouched = true; return '林青在工作室反复练习水彩渐变技法记录第 20 次。'; },
    enumerable: true,
  });
  nodeById.set('batch-ev-20', prunedNode);

  const counts = { episode: 0, entities: 0, spans: 0 };
  const origPrepare = repository.database.prepare.bind(repository.database);
  const countedDb = new Proxy(repository.database, {
    get(target, key) {
      if (key === 'prepare') {
        return sql => {
          const stmt = origPrepare(sql);
          return new Proxy(stmt, {
            get(sTarget, sKey) {
              if (sKey === 'all') {
                return (...args) => {
                  if (sql.includes("relation = 'part_of_episode'")) counts.episode++;
                  else if (sql.includes('FROM memory_entities')) counts.entities++;
                  else if (sql.includes('memory_person_spans')) counts.spans++;
                  return sTarget.all(...args);
                };
              }
              return typeof sTarget[sKey] === 'function' ? sTarget[sKey].bind(sTarget) : sTarget[sKey];
            },
          });
        };
      }
      return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
    },
  });

  const vectors = new Map(ids.map((id, i) => [id, i < 10 ? [1, 0, 0, 0] : [0, 1, 0, 0]]));
  const candidates = ids.map((id, i) => ({ node: nodeById.get(id), score: i === 19 ? 0.01 : 0.98 - i * 0.02 }));

  // maximum: 1 -> strictly 0 cluster-decay SQL queries
  selectRankedContext({
    database: countedDb, repository, agentId: AGENT_ID,
    candidates, eligibleMemoryIds: new Set(ids),
    preparedQuery: prepareLexicalQuery('水彩渐变'), embeddingVectors: vectors, nodeById, maximum: 1,
  });
  assert.deepEqual(counts, { episode: 0, entities: 0, spans: 0 });
  assert.equal(prunedBodyTouched, false);

  // maximum: 8 across 20 candidates -> batched to at most 1 query per table (not 3*20)
  const res = selectRankedContext({
    database: countedDb, repository, agentId: AGENT_ID,
    candidates, eligibleMemoryIds: new Set(ids),
    preparedQuery: prepareLexicalQuery('水彩渐变'), embeddingVectors: vectors, nodeById, maximum: 8,
  });
  assert.equal(res.nodes.length, 8);
  assert.equal(counts.episode, 1);
  assert.equal(counts.entities, 1);
  assert.equal(counts.spans, 1);
  assert.equal(prunedBodyTouched, false, 'pruned candidate body must not be hydrated during batch span preload');
});
