import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { closeRetrievalWorker, retrieveMemories } from '../src/index.mjs';

const AGENT_ID = 'turn-dedup-pairing-agent';
const BASE_TIME = '2026-09-12T12:15:00Z';

function createFixture(t) {
  const directory = createTestDirectory(path.join(os.tmpdir(), 'suzu-turn-dedup-'));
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

  function addSource(externalId, content, { occurredAt = BASE_TIME, metadata = {} } = {}) {
    return repository.upsertSource({
      agentId: AGENT_ID, externalId, sourceKind: 'conversation', occurredAt, content, metadata,
    }).id;
  }

  function addMemory(id, content, {
    kind = 'event',
    layer,
    subjectRole = 'user',
    subjectKey = 'user-1',
    importance = 0.7,
    recordedAt = BASE_TIME,
    eventStart = BASE_TIME,
    sources = [],
    similarity = null,
  } = {}) {
    const isUtterance = kind === 'utterance';
    const node = repository.upsertMemory({
      agentId: AGENT_ID, id, kind, layer: layer || (isUtterance ? 'evidence' : 'episodic'),
      subjectRole, subjectKey, importance, recordedAt, eventStart, content,
    });
    for (const sourceId of sources) {
      repository.linkSource(id, sourceId, isUtterance ? 'verbatim' : 'evidence');
    }
    if (similarity !== null) {
      const clamped = Math.max(-1, Math.min(1, Number(similarity)));
      repository.upsertEmbedding({
        memoryId: id, agentId: AGENT_ID, model: 'test-embed', dimensions: 2,
        vector: [clamped, Math.sqrt(Math.max(0, 1 - clamped * clamped))], textHash: id,
      });
    }
    return node;
  }

  const recall = (query, options = {}) => retrieveMemories({
    databasePath, agentId: AGENT_ID, query, embeddingProvider,
    options: { execution: 'inline', ...options },
  });

  return { repository, addSource, addMemory, recall };
}

test('multi-topic long message dedup does not let low-score unrelated distilled kill high-score raw evidence in full or sparse pools', async t => {
  const full = createFixture(t);
  const multiSrc = full.addSource('multi-topic-full', '上午买了两袋猫砂；另外晚上打算去海风影院看深夜场老电影。');
  full.addMemory('full-raw-movie', '上午买了两袋猫砂；另外晚上打算去海风影院看深夜场老电影。', {
    kind: 'utterance', sources: [multiSrc], similarity: 0.95, importance: 0.85,
  });
  full.addMemory('full-dist-catlitter', '上午买了两袋猫砂。', {
    kind: 'event', sources: [multiSrc], similarity: 0.45, importance: 0.4,
  });
  for (let i = 0; i < 8; i++) {
    const src = full.addSource(`movie-dist-src-${i}`, `海风影院深夜场老电影放映排期说明第${i + 1}条。`);
    full.addMemory(`movie-dist-${i}`, `海风影院深夜场老电影放映排期说明第${i + 1}条。`, {
      kind: 'fact', layer: 'semantic', sources: [src], similarity: 0.88 - i * 0.02, importance: 0.75,
    });
  }
  const fullResult = await full.recall('海风影院 深夜场 老电影', { maximumContextMemories: 8 });
  const fullIds = fullResult.records.map(record => record.memoryId);
  assert.ok(fullIds.includes('full-raw-movie'), `expected high-score raw utterance in Top-8, got: ${JSON.stringify(fullIds)}`);
  assert.ok(!fullIds.includes('full-dist-catlitter'));

  const sparse = createFixture(t);
  const sparseMultiSrc = sparse.addSource('multi-topic-sparse', '早上浇了阳台多肉；下午要去西湖琴行取修好的古典吉他。');
  sparse.addMemory('sparse-raw-guitar', '早上浇了阳台多肉；下午要去西湖琴行取修好的古典吉他。', {
    kind: 'utterance', sources: [sparseMultiSrc], similarity: 0.96, importance: 0.85,
  });
  sparse.addMemory('sparse-dist-plant', '早上浇了阳台多肉。', {
    kind: 'event', sources: [sparseMultiSrc], similarity: 0.42, importance: 0.3,
  });
  for (let i = 0; i < 2; i++) {
    const src = sparse.addSource(`guitar-other-${i}`, `西湖琴行古典吉他换弦保养记录第${i + 1}条。`);
    sparse.addMemory(`guitar-other-${i}`, `西湖琴行古典吉他换弦保养记录第${i + 1}条。`, {
      kind: 'fact', layer: 'semantic', sources: [src], similarity: 0.78 - i * 0.03, importance: 0.7,
    });
  }
  const sparseResult = await sparse.recall('西湖琴行 古典吉他', { maximumContextMemories: 8 });
  const sparseIds = sparseResult.records.map(record => record.memoryId);
  assert.ok(sparseIds.includes('sparse-raw-guitar'), `expected high-score raw utterance in sparse pool, got: ${JSON.stringify(sparseIds)}`);
});

test('rawCap - 1 never splits a [user, companion] predecessor pair into an orphaned companion utterance', async t => {
  const { repository, addSource, addMemory, recall } = createFixture(t);
  for (let i = 0; i < 5; i++) {
    const src = addSource(`pair-dist-src-${i}`, `南山天文台观星活动安排第${i + 1}项。`);
    addMemory(`pair-dist-${i}`, `南山天文台观星活动安排第${i + 1}项。`, {
      kind: 'fact', layer: 'semantic', sources: [src], similarity: 0.86 - i * 0.01, importance: 0.75,
    });
  }
  const soloSrc = addSource('pair-solo-user', '南山天文台的望远镜预约单已经打印好了。');
  addMemory('pair-solo-user', '南山天文台的望远镜预约单已经打印好了。', {
    kind: 'utterance', subjectRole: 'user', subjectKey: 'user-1', sources: [soloSrc], similarity: 0.98, importance: 0.9,
  });
  const predSrc = addSource('pair-pred-user', '今晚出发前记得检查一下背包和手电。', { occurredAt: '2026-09-12T12:16:00Z' });
  const compSrc = addSource('pair-comp-agent', '南山天文台山顶今晚可能有薄雾，建议带外套。', { occurredAt: '2026-09-12T12:16:10Z' });
  addMemory('pair-pred-user', '今晚出发前记得检查一下背包和手电。', {
    kind: 'utterance', subjectRole: 'user', subjectKey: 'user-1',
    eventStart: '2026-09-12T12:16:00Z', sources: [predSrc], similarity: 0.1, importance: 0.6,
  });
  addMemory('pair-comp-agent', '南山天文台山顶今晚可能有薄雾，建议带外套。', {
    kind: 'utterance', subjectRole: 'agent', subjectKey: AGENT_ID,
    eventStart: '2026-09-12T12:16:10Z', sources: [compSrc], similarity: 0.96, importance: 0.85,
  });
  repository.upsertEdge({
    agentId: AGENT_ID, fromMemoryId: 'pair-pred-user', toMemoryId: 'pair-comp-agent',
    relation: 'followed_by', weight: 1, confidence: 1,
  });

  const result = await recall('南山天文台 观星 望远镜 薄雾', { maximumContextMemories: 8 });
  const selectedIds = result.records.map(record => record.memoryId);
  assert.ok(selectedIds.includes('pair-solo-user'));
  assert.ok(!selectedIds.includes('pair-comp-agent'), `orphaned companion utterance must not be admitted without its user predecessor: ${JSON.stringify(selectedIds)}`);
  assert.ok(result.graph.contextSelection.slotQuota.skippedByQuota >= 1);
});
