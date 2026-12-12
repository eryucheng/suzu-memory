import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase, measureModelInputTokens, MODEL_TOKEN_BUDGETS } from '@suzu-memory/core';
import { rankEventContinuityCandidates, prepareEventContinuity, applyEventContinuity } from '@suzu-memory/analysis';

function fixture(t) {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  function seed(id, { agentId = 'owner', worldId = 'room-a', reality = 'real', worldFrame = 'physical',
    eventDate = null, title = '整理书单', content = `${id}：我和小明整理同一份书单。` } = {}) {
    const memory = repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic',
      title, content, subjectRole: 'agent', subjectKey: agentId,
      canonicalKey: 'unreliable-model-key', reality, worldId, worldFrame, eventDate,
      knownAt: `2026-09-${String(Number(id.replace(/\D/g, '')) || 1).padStart(2, '0')}T08:00:00.000Z` });
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content: memory.content });
    repository.linkSource(memory.id, source.id);
    return memory;
  }
  return { database, repository, seed };
}

test('per-event candidate scoping avoids mounting the whole visible pool and keeps repair batched', async t => {
  const f = fixture(t), agentId = 'owner', model = 'scoped-event-test';
  const topics = [
    '牙科正畸复诊', '交响乐团彩排', '厨房橱柜定制', '羽毛球双打联赛', '海滨公路自驾',
    '老城书店签售', '阳台多肉换盆', '摄影暗房冲印', '天文台流星观测', '咖啡豆烘焙实验',
    '滑雪场夜场教学', '陶瓷拉坯工作坊', '登山装备清单核对', '话剧排练厅走台', '帆船码头靠泊培训',
    '古琴调音养护', '社区公益读书会', '马拉松配速训练', '水彩风景写生课', '手工皮具缝制',
  ];
  const vectorFor = index => topics.map((_, i) => (i === index ? 1 : 0));
  const detailTail = label => `关于${label}的详细过程记录与现场安排说明，参与人逐项核对地点、准备物资及后续跟进节点。`.repeat(6);
  const historyIds = [];
  for (let i = 0; i < topics.length; i++) {
    const id = `hist-${String(i + 1).padStart(2, '0')}`;
    const label = topics[i];
    f.seed(id, { title: `${label}初版安排`, content: `${label}：先记下初版安排。${detailTail(label)}` });
    f.repository.upsertEmbedding({ memoryId: id, model, vector: vectorFor(i), contentHash: id });
    f.repository.bindEventContinuity({ agentId, memoryId: id, resolution: 'new', rationale: '独立历史起点。', contentHash: id });
    historyIds.push(id);
  }
  const newIds = [];
  for (let i = 0; i < 12; i++) {
    const id = `new-${String(i + 1).padStart(2, '0')}`;
    const label = topics[i];
    f.seed(id, { title: `${label}最新进展`, content: `${label}：今天按计划推进并确认新进度。${detailTail(label)}` });
    f.repository.upsertEmbedding({ memoryId: id, model, vector: vectorFor(i), contentHash: id });
    newIds.push(id);
  }
  const selection = rankEventContinuityCandidates({ repository: f.repository, agentId, memoryIds: newIds,
    embeddingModel: model, embeddingDimensions: topics.length });
  const prepared = prepareEventContinuity({ repository: f.repository, agentId, selection, historyMemoryIds: historyIds });
  const originsById = new Map(selection.origins.map(origin => [origin.memoryId, origin]));
  const byMemory = new Map(prepared.items.map(item => [item.memory.id, item]));
  for (let i = 0; i < newIds.length; i++) {
    const item = byMemory.get(newIds[i]);
    const origin = originsById.get(newIds[i]);
    const ids = item.candidates.map(candidate => candidate.id);
    const historicalAttached = ids.filter(id => id.startsWith('hist-'));
    const peerAttached = ids.filter(id => id.startsWith('new-'));
    assert.ok(ids.includes(historyIds[i]), `Expected ${newIds[i]} to keep its own relevant historical candidate ${historyIds[i]}.`);
    assert.deepEqual(historicalAttached, origin.candidateIds.filter(id => historyIds.includes(id)),
      `Expected ${newIds[i]} to attach only its own ranked historical candidates, not the full batch history.`);
    assert.ok(historicalAttached.length < historyIds.length,
      `Expected ${newIds[i]} to exclude unrelated historical events (${historicalAttached.length}/${historyIds.length}).`);
    assert.ok(peerAttached.length > 0 && peerAttached.length <= 6,
      `Expected bounded same-batch peers for ${newIds[i]}, got ${peerAttached.length}.`);
    assert.ok(ids.length < historyIds.length + newIds.length - 1,
      `Expected ${newIds[i]} not to attach the full visible pool (${ids.length} candidates).`);
  }

  // Calibrate the repair context window below the full 32-memory request size so an
  // unfiltered item carrying all visible events would collapse into 12 single-item calls.
  const fullInitialTokens = measureModelInputTokens(prepared.request);
  const { maximumReservedOutputTokens, templateTokens } = MODEL_TOKEN_BUDGETS.organization;
  const repairContextLimit = Math.floor(fullInitialTokens * 0.72) + maximumReservedOutputTokens + templateTokens;
  const repairBatches = [];
  const repairGenerator = Object.assign(async request => {
    const input = JSON.parse(request.input);
    repairBatches.push({ events: input.events.map(event => event.memoryId), memories: input.memories.map(memory => memory.id) });
    return { output: { matches: input.events.map(event => ({
      memoryId: event.memoryId, resolution: 'matched', candidateId: event.candidateIds[0],
      relation: 'same_thread', rationale: '与对应主题的既有安排属于同一事项进展。',
    })) } };
  }, { contextTokenLimit: repairContextLimit });
  const initialGenerator = async request => {
    const input = JSON.parse(request.input);
    return { output: { matches: input.events.map(event => ({
      memoryId: event.memoryId, resolution: 'matched', candidateId: event.candidateIds[0],
      relation: '', rationale: '故意缺少关系以触发整批修复。',
    })) } };
  };
  const report = await applyEventContinuity({ repository: f.repository, agentId, prepared,
    generator: initialGenerator, repairGenerator });
  assert.deepEqual(report.repair, { requested: 12, repaired: 12, sentToReview: 0 });
  assert.ok(repairBatches.length < newIds.length,
    `Expected repair to batch multiple items instead of ${newIds.length} singleton calls, got ${repairBatches.length}.`);
  assert.ok(Math.max(...repairBatches.map(batch => batch.events.length)) >= 3,
    `Expected multi-item repair batches, got sizes ${repairBatches.map(batch => batch.events.length).join(',')}.`);
});

test('repair requests place stable memories before events/validationErrors and keep historical reference order stable across batches', async t => {
  const f = fixture(t), agentId = 'owner', model = 'prefix-cache-test';
  const filler = '同一项目跨阶段跟进记录，包含会议纪要、时间表核对与负责人确认细节。'.repeat(8);
  const sharedIds = ['hist-shared-1', 'hist-shared-2', 'hist-shared-3', 'hist-shared-4'];
  for (const id of sharedIds) {
    f.seed(id, { title: `共享里程碑 ${id}`, content: `共享里程碑 ${id} 进度记录。${filler}` });
    f.repository.upsertEmbedding({ memoryId: id, model, vector: [1, 0], contentHash: id });
    f.repository.bindEventContinuity({ agentId, memoryId: id, resolution: 'new', rationale: '历史基线。', contentHash: id });
  }
  const uniqueA = 'hist-unique-a';
  const uniqueB = 'hist-unique-b';
  f.seed(uniqueA, { title: '独有支线甲', content: `独有支线甲记录。${filler}` });
  f.repository.upsertEmbedding({ memoryId: uniqueA, model, vector: [0.2, 0.98], contentHash: uniqueA });
  f.repository.bindEventContinuity({ agentId, memoryId: uniqueA, resolution: 'new', rationale: '历史支线。', contentHash: uniqueA });
  f.seed(uniqueB, { title: '独有支线乙', content: `独有支线乙记录。${filler}` });
  f.repository.upsertEmbedding({ memoryId: uniqueB, model, vector: [0.2, -0.98], contentHash: uniqueB });
  f.repository.bindEventContinuity({ agentId, memoryId: uniqueB, resolution: 'new', rationale: '历史支线。', contentHash: uniqueB });

  const newIds = Array.from({ length: 10 }, (_, index) => {
    const id = `anchor-${index + 1}`;
    const extra = index === 0 ? '独有支线甲' : index === 9 ? '独有支线乙' : '';
    f.seed(id, { title: `共享里程碑更新 ${id}`, content: `共享里程碑更新 ${id} ${extra}。${filler}` });
    const vector = index === 0 ? [0.85, 0.52] : index === 9 ? [0.85, -0.52] : [1, 0];
    f.repository.upsertEmbedding({ memoryId: id, model, vector, contentHash: id });
    return id;
  });
  const selection = rankEventContinuityCandidates({ repository: f.repository, agentId, memoryIds: newIds,
    embeddingModel: model, embeddingDimensions: 2 });
  const prepared = prepareEventContinuity({ repository: f.repository, agentId, selection,
    historyMemoryIds: [...sharedIds, uniqueA, uniqueB] });
  const fullTokens = measureModelInputTokens(prepared.request);
  const { maximumReservedOutputTokens, templateTokens } = MODEL_TOKEN_BUDGETS.organization;
  // Force at least two repair batches while keeping every batch big enough for shared history + multiple anchors.
  const repairContextLimit = Math.floor(fullTokens * 0.85) + maximumReservedOutputTokens + templateTokens;
  const repairRequests = [];
  const repairGenerator = Object.assign(async request => {
    repairRequests.push(request);
    const input = JSON.parse(request.input);
    return { output: { matches: input.events.map(event => ({
      memoryId: event.memoryId, resolution: 'matched', candidateId: event.candidateIds[0],
      relation: 'same_thread', rationale: '延续共享里程碑事项。',
    })) } };
  }, { contextTokenLimit: repairContextLimit });
  const initialGenerator = async request => {
    const input = JSON.parse(request.input);
    return { output: { matches: input.events.map(event => ({
      memoryId: event.memoryId, resolution: 'matched', candidateId: event.candidateIds[0],
      relation: '', rationale: '触发修复。',
    })) } };
  };
  const report = await applyEventContinuity({ repository: f.repository, agentId, prepared,
    generator: initialGenerator, repairGenerator });
  assert.deepEqual(report.repair, { requested: 10, repaired: 10, sentToReview: 0 });
  assert.ok(repairRequests.length >= 2, `Expected at least 2 repair batches to verify cross-batch prefix stability, got ${repairRequests.length}.`);

  for (const request of repairRequests) {
    const canonicalKeys = Object.keys(JSON.parse(request.input));
    const wireKeys = Object.keys(JSON.parse(request.modelInput));
    assert.ok(canonicalKeys.indexOf('memories') > canonicalKeys.indexOf('narrativePolicy'));
    assert.ok(canonicalKeys.indexOf('memories') < canonicalKeys.indexOf('events'));
    assert.ok(canonicalKeys.indexOf('events') < canonicalKeys.indexOf('validationErrors'));
    assert.ok(wireKeys.indexOf('memories') > wireKeys.indexOf('narrativePolicy'));
    assert.ok(wireKeys.indexOf('memories') < wireKeys.indexOf('events'));
    assert.ok(wireKeys.indexOf('events') < wireKeys.indexOf('validationErrors'));
  }

  const [first, second] = repairRequests;
  const firstCanonical = JSON.parse(first.input);
  const secondCanonical = JSON.parse(second.input);
  const firstWire = JSON.parse(first.modelInput);
  const secondWire = JSON.parse(second.modelInput);
  assert.deepEqual(firstCanonical.memories.slice(0, sharedIds.length).map(memory => memory.id),
    secondCanonical.memories.slice(0, sharedIds.length).map(memory => memory.id));
  assert.deepEqual(new Set(firstCanonical.memories.slice(0, sharedIds.length).map(memory => memory.id)), new Set(sharedIds));
  assert.deepEqual(firstWire.memories.slice(0, sharedIds.length), secondWire.memories.slice(0, sharedIds.length));
  assert.deepEqual(firstWire.memories.slice(0, sharedIds.length).map(memory => memory.id), ['e1', 'e2', 'e3', 'e4']);
  assert.deepEqual(firstWire.memories.slice(0, sharedIds.length).map(memory => memory.sources[0].id), ['s1', 's2', 's3', 's4']);
  // Confirm the serialized modelInput strings share an exact byte prefix through the shared historical memories.
  const sharedBoundary = first.modelInput.indexOf('"e4"');
  assert.ok(sharedBoundary > 0);
  assert.equal(first.modelInput.slice(0, sharedBoundary + 4), second.modelInput.slice(0, sharedBoundary + 4));
});
