import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { createMemorySearchSession } from '../../service/src/search-session.mjs';
import {
  applyRawEvidencePolicy,
  isCompanionUtterance,
  isRawEvidenceMemory,
  resolveRecallSlotQuota,
} from '../src/candidate-selection.mjs';
import { formatPrimary } from '../src/context-renderer.mjs';
import { closeRetrievalWorker, retrieveMemories } from '../src/index.mjs';

const AGENT_ID = 'quota-companion-agent';
const BASE_TIME = '2026-09-12T12:15:00Z';

function createFixture(t) {
  const directory = createTestDirectory(path.join(os.tmpdir(), 'suzu-recall-quota-'));
  const databasePath = path.join(directory, 'memory.db');
  const repository = new MemoryRepository(closeAfterTests(openMemoryDatabase(databasePath)));
  t.after(() => closeRetrievalWorker(databasePath));

  const embeddingProvider = Object.assign(
    async () => ({ model: 'test-embed', dimensions: 2, vector: [1, 0], usage: {} }),
    {
      model: 'test-embed',
      dimensions: 2,
      embedMany: async texts => ({
        model: 'test-embed',
        dimensions: 2,
        vectors: texts.map(() => [1, 0]),
        usage: {},
      }),
    },
  );

  function indexVector(memoryId, similarity) {
    const clamped = Math.max(-1, Math.min(1, Number(similarity)));
    repository.upsertEmbedding({
      memoryId,
      agentId: AGENT_ID,
      model: 'test-embed',
      dimensions: 2,
      vector: [clamped, Math.sqrt(Math.max(0, 1 - clamped * clamped))],
      textHash: memoryId,
    });
  }

  function addSource(externalId, content, { occurredAt = BASE_TIME, metadata = {} } = {}) {
    return repository.upsertSource({
      agentId: AGENT_ID,
      externalId,
      sourceKind: 'conversation',
      occurredAt,
      content,
      metadata,
    }).id;
  }

  function addMemory(id, content, {
    kind = 'event',
    layer,
    subjectRole = 'user',
    subjectKey = 'user-1',
    perspective = '',
    importance = 0.7,
    recordedAt = BASE_TIME,
    eventStart = BASE_TIME,
    eventDate = null,
    metadata = {},
    sources = [],
    similarity = null,
    stateFamily,
    canonicalKey,
    statePhase,
    representationLayer,
    temporalState,
  } = {}) {
    const isUtterance = kind === 'utterance';
    const node = repository.upsertMemory({
      agentId: AGENT_ID,
      id,
      kind,
      layer: layer || (isUtterance ? 'evidence' : 'episodic'),
      subjectRole,
      subjectKey,
      perspective,
      importance,
      recordedAt,
      eventStart: isUtterance ? eventStart : eventStart,
      eventDate,
      content,
      metadata,
      ...(stateFamily !== undefined && { stateFamily }),
      ...(canonicalKey !== undefined && { canonicalKey }),
      ...(statePhase !== undefined && { statePhase }),
      ...(representationLayer !== undefined && { representationLayer }),
      ...(temporalState !== undefined && { temporalState }),
    });
    for (const sourceId of sources) {
      repository.linkSource(id, sourceId, isUtterance ? 'verbatim' : 'evidence');
    }
    if (similarity !== null) indexVector(id, similarity);
    return node;
  }

  const recall = (query, options = {}, extra = {}) => retrieveMemories({
    databasePath,
    agentId: AGENT_ID,
    query,
    embeddingProvider,
    options: { execution: 'inline', ...options },
    ...extra,
  });

  return { databasePath, repository, addSource, addMemory, indexVector, recall, embeddingProvider };
}

test('candidate-selection policy helpers classify nodes, resolve adaptive quotas, and scale companion utterances', () => {
  assert.equal(isRawEvidenceMemory({ id: 'u1', kind: 'utterance' }), true);
  assert.equal(isRawEvidenceMemory({ id: 'state-evidence-abc', kind: 'fact' }), true);
  assert.equal(isRawEvidenceMemory({ id: 'preference-evidence-xyz', kind: 'fact' }), true);
  assert.equal(isRawEvidenceMemory({ id: 'n1', kind: 'fact', metadata: { stateEvidence: { memoryId: 'u1' } } }), true);
  assert.equal(isRawEvidenceMemory({ id: 'n2', kind: 'fact', metadata: { preferenceEvidence: { memoryId: 'u1' } } }), true);
  assert.equal(isRawEvidenceMemory({ id: 'f1', kind: 'fact', layer: 'evidence' }), false);
  assert.equal(isRawEvidenceMemory({ id: 'e1', kind: 'event' }), false);
  assert.equal(isRawEvidenceMemory({ id: 'r1', kind: 'relationship' }), false);

  assert.equal(isCompanionUtterance({ kind: 'utterance', subject_role: 'agent' }), true);
  assert.equal(isCompanionUtterance({ kind: 'utterance', subject_role: 'unknown', perspective: 'assistant' }), true);
  assert.equal(isCompanionUtterance({ kind: 'utterance', subject_role: 'unknown', perspective: 'Companion' }), true);
  assert.equal(isCompanionUtterance({ kind: 'utterance', subject_role: 'user', perspective: 'user' }), false);
  assert.equal(isCompanionUtterance({ kind: 'fact', subject_role: 'agent', perspective: 'assistant' }), false);

  assert.deepEqual(resolveRecallSlotQuota(1), { maximum: 1, distilledFloor: 0, rawCap: 1 });
  assert.deepEqual(resolveRecallSlotQuota(2), { maximum: 2, distilledFloor: 0, rawCap: 2 });
  assert.deepEqual(resolveRecallSlotQuota(3), { maximum: 3, distilledFloor: 2, rawCap: 1 });
  assert.deepEqual(resolveRecallSlotQuota(4), { maximum: 4, distilledFloor: 3, rawCap: 1 });
  assert.deepEqual(resolveRecallSlotQuota(5), { maximum: 5, distilledFloor: 3, rawCap: 2 });
  assert.deepEqual(resolveRecallSlotQuota(8), { maximum: 8, distilledFloor: 6, rawCap: 2 });
  assert.deepEqual(resolveRecallSlotQuota(9), { maximum: 9, distilledFloor: 6, rawCap: 3 });
  assert.deepEqual(resolveRecallSlotQuota(10), { maximum: 10, distilledFloor: 7, rawCap: 3 });
  assert.deepEqual(resolveRecallSlotQuota(8, { maximumRawEvidenceMemories: 1 }), { maximum: 8, distilledFloor: 7, rawCap: 1 });
  assert.deepEqual(resolveRecallSlotQuota(8, { minimumDistilledMemories: 7, maximumRawEvidenceMemories: 2 }),
    { maximum: 8, distilledFloor: 7, rawCap: 2 });

  const scaled = applyRawEvidencePolicy([
    { node: { id: 'agent-u', kind: 'utterance', subject_role: 'agent', importance: 0.9, recorded_at: BASE_TIME }, score: 1.0 },
    { node: { id: 'anchor-u', kind: 'utterance', subject_role: 'agent', importance: 0.9, recorded_at: BASE_TIME }, score: 1.0, continuationAnchor: true },
    { node: { id: 'user-u', kind: 'utterance', subject_role: 'user', importance: 0.5, recorded_at: BASE_TIME }, score: 0.8 },
    { node: { id: 'distilled-f', kind: 'fact', subject_role: 'user', importance: 0.5, recorded_at: BASE_TIME }, score: 0.8 },
  ]);
  const byId = new Map(scaled.map(item => [item.node.id, item]));
  assert.equal(byId.get('anchor-u').score, 1.0);
  assert.equal(byId.get('distilled-f').score, 0.8);
  assert.ok(Math.abs(byId.get('user-u').score - 0.64) < 1e-9);
  assert.ok(byId.get('user-u').routeContributions['raw-evidence'] < 0);
  assert.ok(Math.abs(byId.get('agent-u').score - 0.65) < 1e-9);
  assert.ok(byId.get('agent-u').routeContributions['companion-utterance'] < 0);

  const zeroed = applyRawEvidencePolicy(
    [{ node: { id: 'agent-u', kind: 'utterance', subject_role: 'agent', recorded_at: BASE_TIME }, score: 0.9 }],
    { companionUtteranceScoreMultiplier: 0 },
  );
  assert.equal(zeroed[0].score, 0);
});

test('Top-8 mixed retrieval guarantees at least 6 distilled slots and caps raw evidence at 2', async t => {
  const { addSource, addMemory, recall } = createFixture(t);
  for (let i = 0; i < 4; i++) {
    const src = addSource(`raw-u-${i}`, `蓝鲸港灯塔修缮日志原文第${i}段。`);
    addMemory(`raw-u-${i}`, `蓝鲸港灯塔修缮日志原文第${i}段。`, {
      kind: 'utterance', sources: [src], similarity: 0.99 - i * 0.01, importance: 0.95,
    });
  }
  for (let i = 0; i < 4; i++) {
    const src = addSource(`raw-se-${i}`, `蓝鲸港灯塔修缮状态证据第${i}段。`);
    addMemory(`state-evidence-${i}`, `用户：蓝鲸港灯塔修缮状态证据第${i}段。`, {
      kind: 'fact', layer: 'evidence', sources: [src], similarity: 0.94 - i * 0.01, importance: 0.9,
      metadata: { stateEvidence: { kind: 'statement', memoryId: `missing-u-${i}` } },
    });
  }
  const distilledSpecs = [
    ['dist-event', 'event', 'episodic', '蓝鲸港灯塔在九月初完成了外墙防水修缮。'],
    ['dist-fact', 'fact', 'semantic', '蓝鲸港灯塔的旧铜锁由值班员老周保管。'],
    ['dist-pref', 'preference', 'semantic', '参观蓝鲸港灯塔时偏好傍晚顺着西侧木栈道上山。'],
    ['dist-loop', 'open_loop', 'prospective', '蓝鲸港灯塔二层玻璃更换方案待下周复核。'],
    ['dist-rel', 'relationship', 'relational', '林夏与蓝鲸港灯塔守塔人阿明是多年的摄影同好。'],
    ['dist-plan', 'plan', 'prospective', '计划十月中旬回蓝鲸港灯塔补拍秋分日落。'],
  ];
  distilledSpecs.forEach(([id, kind, layer, content], index) => {
    const src = addSource(`dist-src-${index}`, content);
    addMemory(id, content, { kind, layer, sources: [src], similarity: 0.62 - index * 0.01, importance: 0.7 });
  });

  const result = await recall('蓝鲸港灯塔修缮安排与细节', { maximumContextMemories: 8 });
  assert.equal(result.records.length, 8);
  const selectedIds = result.records.map(record => record.memoryId);
  const distilledCount = selectedIds.filter(id => id.startsWith('dist-')).length;
  const rawCount = selectedIds.filter(id => id.startsWith('raw-u-') || id.startsWith('state-evidence-')).length;
  assert.equal(distilledCount, 6);
  assert.equal(rawCount, 2);
  assert.deepEqual(result.graph.contextSelection.slotQuota, {
    maximum: 8,
    distilledFloor: 6,
    rawCap: 2,
    quotaApplied: true,
    selectedDistilledCount: 6,
    selectedRawCount: 2,
    skippedByQuota: 6,
    skippedByTurnDedup: 0,
  });
});

test('scarce distilled memories still enforce raw cap, while pure-raw libraries fall back to full recall', async t => {
  const scarce = createFixture(t);
  for (let i = 0; i < 8; i++) {
    const src = scarce.addSource(`noise-${i}`, `星河书店搬迁讨论原话碎片${i}。`);
    scarce.addMemory(i < 4 ? `noise-u-${i}` : `state-evidence-noise-${i}`, `星河书店搬迁讨论原话碎片${i}。`, {
      kind: i < 4 ? 'utterance' : 'fact',
      layer: 'evidence',
      sources: [src],
      similarity: 0.99 - i * 0.01,
      metadata: i < 4 ? {} : { stateEvidence: { kind: 'statement', memoryId: `src-u-${i}` } },
    });
  }
  for (let i = 0; i < 2; i++) {
    const src = scarce.addSource(`scarce-d-${i}`, `星河书店迁至南门新址第${i + 1}条结论。`);
    scarce.addMemory(`scarce-d-${i}`, `星河书店迁至南门新址第${i + 1}条结论。`, {
      kind: 'event', sources: [src], similarity: 0.8 - i * 0.01,
    });
  }
  const scarceResult = await scarce.recall('星河书店搬迁', { maximumContextMemories: 8 });
  assert.equal(scarceResult.records.length, 4);
  assert.equal(scarceResult.graph.contextSelection.slotQuota.quotaApplied, true);
  assert.equal(scarceResult.graph.contextSelection.slotQuota.selectedDistilledCount, 2);
  assert.equal(scarceResult.graph.contextSelection.slotQuota.selectedRawCount, 2);

  const pureRaw = createFixture(t);
  for (let i = 0; i < 6; i++) {
    const src = pureRaw.addSource(`pure-u-${i}`, `青苔茶室手冲咖啡体验第${i}条原话。`);
    pureRaw.addMemory(`pure-u-${i}`, `青苔茶室手冲咖啡体验第${i}条原话。`, {
      kind: 'utterance', sources: [src], similarity: 0.98 - i * 0.02,
    });
  }
  const pureResult = await pureRaw.recall('青苔茶室手冲咖啡', { maximumContextMemories: 8 });
  assert.equal(pureResult.graph.contextSelection.slotQuota.quotaApplied, false);
  assert.equal(pureResult.records.length, 6);
  assert.equal(pureResult.graph.contextSelection.slotQuota.selectedRawCount, 6);
});

test('overflow distilled candidates bypass Top-50 raw convergence truncation and claim guaranteed slots', async t => {
  const { addSource, addMemory, recall } = createFixture(t);
  for (let i = 0; i < 60; i++) {
    const src = addSource(`flood-u-${i}`, `云杉林露营地补给清单闲聊原话编号${i}。`);
    addMemory(`flood-u-${i}`, `云杉林露营地补给清单闲聊原话编号${i}。`, {
      kind: 'utterance', sources: [src], similarity: 0.99 - i * 0.002, importance: 0.9,
    });
  }
  for (let i = 0; i < 6; i++) {
    const src = addSource(`overflow-d-${i}`, `云杉林露营地核心确认事项第${i}条。`);
    addMemory(`overflow-d-${i}`, `云杉林露营地核心确认事项第${i}条。`, {
      kind: 'fact', layer: 'semantic', sources: [src], similarity: 0.72 - i * 0.005, importance: 0.6,
    });
  }

  const result = await recall('云杉林露营地', {
    maximumConvergenceCandidates: 50,
    maximumContextMemories: 8,
  });
  const selectedIds = result.records.map(record => record.memoryId);
  const overflowHits = selectedIds.filter(id => id.startsWith('overflow-d-'));
  assert.equal(overflowHits.length, 6);
  assert.equal(result.graph.contextSelection.slotQuota.selectedDistilledCount, 6);
  assert.equal(result.graph.contextSelection.slotQuota.selectedRawCount, 2);
});

test('same-turn unitId, host.turnId, and source_id dedup keeps distilled memory and skips raw copies regardless of score order', async t => {
  const { repository, addSource, addMemory, recall } = createFixture(t);

  // Turn 1: shared source_id where distilled scores HIGHER than raw & state-evidence
  const src1 = addSource('turn-1-src', '我把备用钥匙放在玄关瓷碗里了。');
  addMemory('t1-distilled', '备用钥匙放在玄关瓷碗里。', {
    kind: 'fact', layer: 'semantic', sources: [src1], similarity: 0.96,
  });
  addMemory('t1-raw', '我把备用钥匙放在玄关瓷碗里了。', {
    kind: 'utterance', sources: [src1], similarity: 0.88,
  });
  addMemory('state-evidence-t1', '用户：我把备用钥匙放在玄关瓷碗里了。', {
    kind: 'fact', layer: 'evidence', sources: [src1], similarity: 0.87,
    metadata: { stateEvidence: { kind: 'statement', memoryId: 't1-raw' } },
  });

  // Turn 2: shared source_id where raw & state-evidence score HIGHER than distilled (Rule D3 -> D1)
  const src2 = addSource('turn-2-src', '周三上午十点在城东医院复查膝盖，挂的是骨科专家号。');
  addMemory('t2-raw', '周三上午十点在城东医院复查膝盖，挂的是骨科专家号。', {
    kind: 'utterance', sources: [src2], similarity: 0.99,
  });
  addMemory('state-evidence-t2', '用户：周三上午十点在城东医院复查膝盖，挂的是骨科专家号。', {
    kind: 'fact', layer: 'evidence', sources: [src2], similarity: 0.98,
    metadata: { stateEvidence: { kind: 'statement', memoryId: 't2-raw' } },
  });
  addMemory('t2-distilled', '预约周三上午十点在城东医院骨科复查膝盖。', {
    kind: 'event', sources: [src2], similarity: 0.82,
  });

  // Turn 3: user + companion utterances sharing eventMetadata.memoryWindow.unitId (with followed_by edge)
  const unitMeta = { eventMetadata: { memoryWindow: { unitId: 'win-turn-003' } } };
  const src3User = addSource('turn-3-user', '老周说画室钥匙已经交回物业了。', { metadata: unitMeta });
  const src3Agent = addSource('turn-3-agent', '那画室钥匙是不是还压在物业抽屉里？', {
    occurredAt: '2026-09-12T12:15:10Z', metadata: unitMeta,
  });
  addMemory('t3-user-raw', '老周说画室钥匙已经交回物业了。', {
    kind: 'utterance', sources: [src3User], similarity: 0.95,
  });
  addMemory('t3-agent-raw', '那画室钥匙是不是还压在物业抽屉里？', {
    kind: 'utterance', subjectRole: 'agent', subjectKey: AGENT_ID,
    eventStart: '2026-09-12T12:15:10Z', sources: [src3Agent], similarity: 0.94,
  });
  repository.upsertEdge({
    agentId: AGENT_ID, fromMemoryId: 't3-user-raw', toMemoryId: 't3-agent-raw',
    relation: 'followed_by', weight: 1, confidence: 1,
  });
  addMemory('t3-distilled', '老周已将画室钥匙交回物业。', {
    kind: 'event', sources: [src3User], similarity: 0.81,
  });

  // Turn 4: user + companion sharing eventMetadata.host.turnId
  const hostMeta = { eventMetadata: { host: { id: 'host-a', sessionId: 'sess-9', turnId: 'turn-44' } } };
  const src4User = addSource('turn-4-user', '门禁卡补办手续周四下午去办。', { metadata: hostMeta });
  const src4Agent = addSource('turn-4-agent', '补办门禁卡记得带上旧卡回执。', {
    occurredAt: '2026-09-12T12:15:20Z', metadata: hostMeta,
  });
  addMemory('t4-user-raw', '门禁卡补办手续周四下午去办。', {
    kind: 'utterance', sources: [src4User], similarity: 0.93,
  });
  addMemory('t4-agent-raw', '补办门禁卡记得带上旧卡回执。', {
    kind: 'utterance', subjectRole: 'agent', subjectKey: AGENT_ID,
    eventStart: '2026-09-12T12:15:20Z', sources: [src4Agent], similarity: 0.92,
  });
  addMemory('t4-distilled', '计划周四下午办理门禁卡补办手续。', {
    kind: 'plan', layer: 'prospective', sources: [src4User], similarity: 0.80,
  });

  const result = await recall('钥匙 复查 门禁卡 物业', { maximumContextMemories: 8 });
  const selectedIds = new Set(result.records.map(record => record.memoryId));
  assert.deepEqual(selectedIds, new Set(['t1-distilled', 't2-distilled', 't3-distilled', 't4-distilled']));
  assert.ok(result.graph.contextSelection.slotQuota.skippedByTurnDedup >= 4);
});

test('duplicate state-evidence copies and utterance from the same source occupy at most one slot', async t => {
  const { addSource, addMemory, recall } = createFixture(t);
  const longText = '今天收到老韩寄来的木工刨子和两块胡桃木料，打算周末在阳台工作台试做书立。';
  const sharedSrc = addSource('long-turn-src', longText);
  addMemory('long-raw', longText, { kind: 'utterance', sources: [sharedSrc], similarity: 0.94 });
  for (let i = 0; i < 4; i++) {
    addMemory(`state-evidence-dup-${i}`, `用户：${longText}（片段${i}）`, {
      kind: 'fact', layer: 'evidence', sources: [sharedSrc], similarity: 0.99 - i * 0.01,
      metadata: { stateEvidence: { kind: 'statement', memoryId: 'long-raw' } },
    });
  }
  const otherSrc1 = addSource('other-turn-1', '阳台的折叠木工桌已经加固好。');
  addMemory('other-dist-1', '阳台折叠木工桌已完成加固。', { kind: 'event', sources: [otherSrc1], similarity: 0.82 });
  const otherSrc2 = addSource('other-turn-2', '胡桃木料需要涂两遍木蜡油。');
  addMemory('other-dist-2', '胡桃木料计划涂两遍木蜡油。', { kind: 'fact', layer: 'semantic', sources: [otherSrc2], similarity: 0.81 });

  const result = await recall('老韩 木工 胡桃木料 阳台', { maximumContextMemories: 5 });
  const selectedIds = result.records.map(record => record.memoryId);
  const sameTurnHits = selectedIds.filter(id => id === 'long-raw' || id.startsWith('state-evidence-dup-'));
  assert.equal(sameTurnHits.length, 1);
  assert.ok(selectedIds.includes('other-dist-1'));
  assert.ok(selectedIds.includes('other-dist-2'));
  assert.ok(result.graph.contextSelection.slotQuota.skippedByTurnDedup >= 4);
});

test('evidence folding keeps distilled records and refill after derived folding never exceeds rawCap', async t => {
  const { addSource, addMemory, recall } = createFixture(t);
  const sA = addSource('fold-a', '北馆档案目录已整理完成。');
  const sB = addSource('fold-b', '南馆阅览室档案目录也已同步补齐。');
  // Same-source utterance must not evict distilled event
  addMemory('fold-raw-a', '北馆档案目录已整理完成。', {
    kind: 'utterance', sources: [sA], similarity: 0.99,
  });
  addMemory('fold-superset', '北馆档案目录已整理完成。南馆阅览室档案目录也已同步补齐。', {
    kind: 'event', sources: [sA, sB], similarity: 0.98,
  });
  addMemory('fold-subset', '北馆档案目录已整理完成。', {
    kind: 'event', sources: [sA], eventDate: '2026-08-27', similarity: 0.97,
  });
  for (let i = 0; i < 6; i++) {
    const src = addSource(`extra-raw-${i}`, `档案目录整理期间的临时口头备注第${i}条。`);
    addMemory(`extra-raw-${i}`, `档案目录整理期间的临时口头备注第${i}条。`, {
      kind: 'utterance', sources: [src], similarity: 0.95 - i * 0.01,
    });
  }
  for (let i = 0; i < 4; i++) {
    const src = addSource(`extra-dist-${i}`, `档案目录分类规则第${i}项已定稿。`);
    addMemory(`extra-dist-${i}`, `档案目录分类规则第${i}项已定稿。`, {
      kind: 'fact', layer: 'semantic', sources: [src], similarity: 0.84 - i * 0.01,
    });
  }
  const refillSrc = addSource('extra-dist-refill', '档案目录复核归档流程已确认。');
  addMemory('extra-dist-refill', '档案目录复核归档流程已确认。', {
    kind: 'fact', layer: 'semantic', sources: [refillSrc], similarity: 0.55,
  });

  const result = await recall('档案目录整理', { maximumContextMemories: 8 });
  assert.deepEqual(result.graph.contextSelection.evidenceFolds, [
    { memoryId: 'fold-subset', recipientId: 'fold-superset' },
  ]);
  const selectedIds = result.records.map(record => record.memoryId);
  assert.ok(selectedIds.includes('fold-superset'));
  assert.ok(selectedIds.includes('extra-dist-refill'));
  assert.ok(!selectedIds.includes('fold-raw-a'));
  const supersetRec = result.records.find(record => record.memoryId === 'fold-superset');
  assert.match(supersetRec.text, /事件日期：2026-08-27/u);
  const rawCount = selectedIds.filter(id => id.startsWith('extra-raw-')).length;
  assert.equal(rawCount, 2);
  assert.equal(result.graph.contextSelection.slotQuota.selectedRawCount, 2);
  assert.equal(result.graph.contextSelection.selectedRecordCount, result.records.length);
});

test('companion raw utterances are downweighted on both ordinary and graph routes while distilled agent facts are unaffected', async t => {
  const { repository, addSource, addMemory, recall } = createFixture(t);
  const userSrc = addSource('u-fact-src', '旧相册里的铁钥匙是外婆留下的。');
  const agentSrc = addSource('a-guess-src', '旧相册里的铁钥匙是不是公园后门锈锁或者小抽屉的？');
  const agentFactSrc = addSource('a-fact-src', '阿宁整理过旧相册里的铁钥匙线索清单。');

  addMemory('user-quote', '旧相册里的铁钥匙是外婆留下的。', {
    kind: 'utterance', subjectRole: 'user', subjectKey: 'user-1', sources: [userSrc], similarity: 0.9, importance: 0.7,
  });
  addMemory('agent-guess', '旧相册里的铁钥匙是不是公园后门锈锁或者小抽屉的？', {
    kind: 'utterance', subjectRole: 'agent', subjectKey: AGENT_ID, sources: [agentSrc], similarity: 0.9, importance: 0.7,
  });
  addMemory('agent-distilled', '阿宁整理过旧相册里的铁钥匙线索清单。', {
    kind: 'fact', layer: 'semantic', subjectRole: 'agent', subjectKey: AGENT_ID, sources: [agentFactSrc], similarity: 0.9, importance: 0.7,
  });

  const normal = await recall('旧相册 铁钥匙', { maximumReturnedCandidates: 10 });
  const byId = new Map(normal.candidates.map(c => [c.memoryId, c]));
  assert.ok(byId.get('user-quote').score > byId.get('agent-guess').score);
  assert.ok(byId.get('agent-distilled').score > byId.get('agent-guess').score);

  const disabled = await recall('旧相册 铁钥匙', {
    maximumReturnedCandidates: 10,
    companionUtteranceScoreMultiplier: 1,
  });
  const disabledById = new Map(disabled.candidates.map(c => [c.memoryId, c]));
  assert.ok(Math.abs(byId.get('agent-guess').score - disabledById.get('agent-guess').score * 0.65) < 1e-6);
  assert.ok(Math.abs(byId.get('agent-distilled').score - disabledById.get('agent-distilled').score) < 1e-6);

  // Graph-expanded companion utterance via supported_by must also be downweighted
  const graphFixture = createFixture(t);
  graphFixture.addMemory('anchor-event', '讨论过老书架和铁钥匙的去向。', {
    kind: 'event', similarity: 0.98, importance: 0.9,
  });
  graphFixture.addMemory('graph-user-quote', '我记得铁钥匙早就收进书房铁盒了。', {
    kind: 'utterance', subjectRole: 'user', subjectKey: 'user-1', similarity: 0.1, importance: 0.5,
  });
  graphFixture.addMemory('graph-agent-guess', '那会不会其实打算看完就还给老韩？', {
    kind: 'utterance', subjectRole: 'agent', subjectKey: AGENT_ID, similarity: 0.1, importance: 0.5,
  });
  graphFixture.repository.upsertEdge({
    agentId: AGENT_ID, fromMemoryId: 'anchor-event', toMemoryId: 'graph-user-quote',
    relation: 'supported_by', weight: 1, confidence: 1,
  });
  graphFixture.repository.upsertEdge({
    agentId: AGENT_ID, fromMemoryId: 'anchor-event', toMemoryId: 'graph-agent-guess',
    relation: 'supported_by', weight: 1, confidence: 1,
  });
  const graphResult = await graphFixture.recall('老书架 铁钥匙', {
    maximumCandidates: 1,
    maximumContextMemories: 2,
  });
  assert.deepEqual(graphResult.records.map(r => r.memoryId), ['anchor-event', 'graph-user-quote']);
});

test('companion raw utterances carry bilingual non-fact warning labels across direct, session, and inline/worker paths', async t => {
  const { repository, addSource, addMemory, recall } = createFixture(t);
  repository.ensureActorEntity({
    agentId: AGENT_ID, actorRole: 'user', actorKey: 'user-1', displayName: '林晚',
  });
  repository.ensureActorEntity({
    agentId: AGENT_ID, actorRole: 'agent', actorKey: AGENT_ID, displayName: '阿宁',
  });

  const agentSrc = addSource('label-agent', 'Could it be the rusty lock behind the park gate?');
  const userSrc = addSource('label-user', 'The park gate key is on the hallway hook.');
  const factSrc = addSource('label-fact', 'Aning checked the park gate schedule.');

  const agentNode = addMemory('label-agent-u', '是公园后门那个锈锁，还是谁家丢了的小抽屉？', {
    kind: 'utterance', subjectRole: 'agent', subjectKey: AGENT_ID,
    metadata: { speaker: '阿宁' }, sources: [agentSrc], similarity: 0.9,
  });
  const userNode = addMemory('label-user-u', '公园后门的钥匙挂在玄关挂钩上。', {
    kind: 'utterance', subjectRole: 'user', subjectKey: 'user-1',
    metadata: { speaker: '林晚' }, sources: [userSrc], similarity: 0.92,
  });
  addMemory('label-agent-fact', '阿宁记下了公园后门的开放时间。', {
    kind: 'fact', layer: 'semantic', subjectRole: 'agent', subjectKey: AGENT_ID,
    sources: [factSrc], similarity: 0.95,
  });

  // Non-typed formatPrimary path (formatUtterance)
  const zhUntypedAgent = formatPrimary(agentNode, [], { language: 'zh', timeZone: 'Asia/Shanghai', maximumContextChars: 500 });
  assert.match(zhUntypedAgent, /^\[[^\]]+\] \[助手当时猜测\/建议（非用户确认事实）\] 阿宁：是公园后门那个锈锁/u);
  const zhUntypedUser = formatPrimary(userNode, [], { language: 'zh', timeZone: 'Asia/Shanghai', maximumContextChars: 500 });
  assert.doesNotMatch(zhUntypedUser, /助手当时猜测/u);

  const enUntypedAgent = formatPrimary(
    { ...agentNode, content: 'Could it be the rusty lock behind the park gate?', metadata: { speaker: 'Melanie' } },
    [],
    { language: 'en', timeZone: 'Asia/Shanghai', maximumContextChars: 500 },
  );
  assert.match(enUntypedAgent, /^\[[^\]]+\] \[Assistant's prior guess\/suggestion \(not a user-confirmed fact\)\] Melanie: Could it be the rusty lock/u);
  assert.doesNotMatch(enUntypedAgent, /[\p{Script=Han}]/u);

  // Direct inline & worker parity (Chinese)
  const zhInline = await recall('公园后门 锈锁 钥匙', { maximumContextMemories: 5, language: 'zh', execution: 'inline' });
  const zhWorker = await recall('公园后门 锈锁 钥匙', { maximumContextMemories: 5, language: 'zh', execution: 'worker' });
  assert.deepEqual(zhWorker.records.map(r => r.memoryId), zhInline.records.map(r => r.memoryId));
  assert.equal(zhWorker.context, zhInline.context);

  const agentRec = zhInline.records.find(r => r.memoryId === 'label-agent-u');
  const userRec = zhInline.records.find(r => r.memoryId === 'label-user-u');
  const factRec = zhInline.records.find(r => r.memoryId === 'label-agent-fact');
  assert.ok(agentRec && userRec && factRec);
  assert.match(agentRec.text, /\[助手当时猜测\/建议（非用户确认事实）\] 阿宁：是公园后门那个锈锁/u);
  assert.doesNotMatch(userRec.text, /助手当时猜测/u);
  assert.doesNotMatch(factRec.text, /助手当时猜测/u);

  // English typed rendering (no Han chars on English content)
  const enFixture = createFixture(t);
  enFixture.addMemory('en-agent-u', 'Could it be the rusty lock behind the park gate?', {
    kind: 'utterance', subjectRole: 'agent', subjectKey: AGENT_ID,
    metadata: { speaker: 'Melanie' }, similarity: 0.95,
  });
  const enResult = await enFixture.recall('rusty lock park gate', { maximumContextMemories: 3, language: 'en' });
  assert.match(enResult.context, /\[Assistant's prior guess\/suggestion \(not a user-confirmed fact\)\] Melanie: Could it be the rusty lock/u);
  assert.doesNotMatch(enResult.context, /[\p{Script=Han}]/u);

  // createMemorySearchSession person placeholder encoding + decodeReply integrity
  const memory = {
    agentId: AGENT_ID,
    withRepository: read => read(repository),
    search: (query, { anchors, options, signal }) => recall(query, { ...options, execution: 'inline' }, { anchorMemoryIds: anchors, signal }),
  };
  const session = createMemorySearchSession({ memory, language: 'zh', maximumSearches: Infinity, maximumContextMemories: 5 });
  t.after(() => session.close());
  const sessionResult = await session.execute({ query: '公园后门 锈锁 钥匙' });
  const encodedMatch = sessionResult.text.match(/\[助手当时猜测\/建议（非用户确认事实）\] (⟦P\d+⟧)：是公园后门那个锈锁/u);
  assert.ok(encodedMatch, `expected encoded companion speaker token after warning label, got:\n${sessionResult.text}`);
  assert.equal(session.decodeReply(`${encodedMatch[1]}只是当时的猜测。`), '阿宁只是当时的猜测。');
});
