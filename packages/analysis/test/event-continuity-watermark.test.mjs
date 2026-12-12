import assert from 'node:assert/strict';
import test from 'node:test';

import { MemoryRepository, openMemoryDatabase, MODEL_TOKEN_BUDGETS, markDecodedModelOutput } from '@suzu-memory/core';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { withUsageRecorder } from '@suzu-memory/usage-ledger';
import { rankEventContinuityCandidates, prepareEventContinuity, applyEventContinuity } from '../src/event-continuity.mjs';

const AGENT_ID = 'event-continuity-watermark-owner';

function seedEvents(t, count) {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const seed = (id, title, content, day) => {
    const memory = repository.upsertMemory({
      id,
      agentId: AGENT_ID,
      kind: 'event',
      layer: 'episodic',
      title,
      content,
      subjectRole: 'agent',
      subjectKey: AGENT_ID,
      reality: 'real',
      worldId: 'room-a',
      worldFrame: 'physical',
      knownAt: `2026-09-${String(day).padStart(2, '0')}T08:00:00.000Z`,
    });
    const source = repository.upsertSource({ agentId: AGENT_ID, sourceKind: 'conversation', externalId: id, content });
    repository.linkSource(memory.id, source.id);
    return memory;
  };
  seed('hist-1', '整理书单初稿', '我和小明开始整理年度书单。', 1);
  repository.bindEventContinuity({
    agentId: AGENT_ID, memoryId: 'hist-1', resolution: 'new', rationale: '初始历史事件。', contentHash: 'hist-1',
  });
  const newIds = [];
  for (let i = 1; i <= count; i++) {
    const id = `ev-${i}`;
    seed(id, `整理书单阶段 ${i}`, `今天继续整理年度书单第 ${i} 批条目。`, i + 1);
    newIds.push(id);
  }
  const selection = rankEventContinuityCandidates({ repository, agentId: AGENT_ID, memoryIds: newIds });
  const prepared = prepareEventContinuity({ repository, agentId: AGENT_ID, selection, historyMemoryIds: ['hist-1'] });
  return { database, repository, prepared, newIds };
}

test('event-continuity salvages MAX_TOKENS partialOutput with allowImplicitNew=false and repacks missing events at flat queue head', async t => {
  const { repository, prepared } = seedEvents(t, 6);
  const calls = [];
  const charges = [];
  let currentRequest;

  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      const wire = JSON.parse(payload.messages[1].content);
      const canonical = JSON.parse(currentRequest.input);
      const isRepair = Boolean(canonical.validationErrors);
      const ids = canonical.events.map(event => event.memoryId);
      calls.push({ phase: isRepair ? 'repair' : 'initial', ids });

      const wireIdByCanonical = new Map(canonical.events.map((event, idx) => [event.memoryId, wire.events[idx].memoryId]));
      const wireHistByCanonical = id => {
        const idx = canonical.events.findIndex(event => event.memoryId === id);
        return wire.events[idx].candidateIds[0];
      };

      if (!isRepair) {
        // Initial call: close ev-1 & ev-2, truncate mid-JSON on ev-3.
        const m1 = { memoryId: wireIdByCanonical.get('ev-1'), resolution: 'matched', candidateId: wireHistByCanonical('ev-1'), relation: 'same_thread' };
        const m2 = { memoryId: wireIdByCanonical.get('ev-2'), resolution: 'matched', candidateId: wireHistByCanonical('ev-2'), relation: 'same_thread' };
        const truncated = `{"matches":[${JSON.stringify(m1)},${JSON.stringify(m2)},{"memoryId":"${wireIdByCanonical.get('ev-3')}","resolution":"mat`;
        return Response.json({
          id: 'ec-init-trunc',
          model: 'fixture',
          usage: { prompt_tokens: 150, completion_tokens: 200 },
          choices: [{ finish_reason: 'length', message: { content: truncated } }],
        });
      }

      if (calls.length === 2) {
        // Repair Call 1 ([ev-3, ev-4, ev-5]): close ev-3 as explicit new, truncate mid-JSON on ev-4.
        const m3 = { memoryId: wireIdByCanonical.get('ev-3'), resolution: 'new' };
        const truncated = `{"matches":[${JSON.stringify(m3)},{"memoryId":"${wireIdByCanonical.get('ev-4')}","resolution":"matched","rel`;
        return Response.json({
          id: 'ec-rep-trunc',
          model: 'fixture',
          usage: { prompt_tokens: 120, completion_tokens: 180 },
          choices: [{ finish_reason: 'length', message: { content: truncated } }],
        });
      }

      // Repair Call 2 ([ev-4, ev-5, ev-6]): completes repacked batch cleanly.
      const matches = ids.map(id => id === 'ev-5'
        ? { memoryId: wireIdByCanonical.get(id), resolution: 'new' }
        : { memoryId: wireIdByCanonical.get(id), resolution: 'matched', candidateId: wireHistByCanonical(id), relation: 'same_thread' });
      return Response.json({
        id: `ec-rep-ok-${calls.length}`,
        model: 'fixture',
        usage: { prompt_tokens: 110, completion_tokens: 140 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ matches }) } }],
      });
    },
  });

  // Cap repair batch size to 3 events so [ev-6] stays queued during Repair Call 1 and repacks with [ev-4, ev-5].
  const { maximumReservedOutputTokens, templateTokens } = MODEL_TOKEN_BUDGETS.organization;
  const generator = Object.assign(request => {
    currentRequest = request;
    return native(request);
  }, {
    measureInputTokens: request => JSON.parse(request.input).events.length * 5_000,
    contextTokenLimit: 3 * 5_000 + maximumReservedOutputTokens + templateTokens,
    outputTokenLimit: 4_096,
  });

  const report = await withUsageRecorder(event => charges.push(event), () => applyEventContinuity({
    repository,
    agentId: AGENT_ID,
    prepared,
    generator,
    usageLedgerPath: 'unused-event-continuity-watermark.jsonl',
  }));

  assert.deepEqual(calls, [
    { phase: 'initial', ids: ['ev-1', 'ev-2', 'ev-3', 'ev-4', 'ev-5', 'ev-6'] },
    { phase: 'repair', ids: ['ev-3', 'ev-4', 'ev-5'] },
    { phase: 'repair', ids: ['ev-4', 'ev-5', 'ev-6'] },
  ]);
  assert.deepEqual(charges.map(event => event.requestId), ['ec-init-trunc', 'ec-rep-trunc', 'ec-rep-ok-3']);
  assert.equal(report.status, 'completed');
  assert.deepEqual(report.repair, { requested: 4, repaired: 4, sentToReview: 0 });
  for (const id of ['ev-1', 'ev-2', 'ev-4', 'ev-6']) {
    assert.equal(repository.getMemory(id).metadata.eventContinuity.resolution, 'matched');
  }
  for (const id of ['ev-3', 'ev-5']) {
    assert.equal(repository.getMemory(id).metadata.eventContinuity.resolution, 'new');
  }
});

test('event-continuity zero-progress MAX_TOKENS halves repair window and isolates unfinishable event to review without infinite loop', async t => {
  const { repository, prepared } = seedEvents(t, 4);
  const calls = [];
  let currentRequest;

  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      const wire = JSON.parse(payload.messages[1].content);
      const canonical = JSON.parse(currentRequest.input);
      const ids = canonical.events.map(event => event.memoryId);
      calls.push({ phase: canonical.validationErrors ? 'repair' : 'initial', ids });

      if (ids.includes('ev-1')) {
        // Unclosed JSON -> partialOutput === null (0 progress).
        return Response.json({
          id: `ec-zero-${calls.length}`,
          model: 'fixture',
          usage: { prompt_tokens: 80, completion_tokens: 250 },
          choices: [{ finish_reason: 'length', message: { content: '{"matches":[' } }],
        });
      }

      const matches = canonical.events.map((event, idx) => ({
        memoryId: wire.events[idx].memoryId,
        resolution: 'matched',
        candidateId: wire.events[idx].candidateIds[0],
        relation: 'same_thread',
      }));
      return Response.json({
        id: `ec-ok-${calls.length}`,
        model: 'fixture',
        usage: { prompt_tokens: 80, completion_tokens: 100 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ matches }) } }],
      });
    },
  });

  const generator = request => {
    currentRequest = request;
    return native(request);
  };

  const report = await applyEventContinuity({ repository, agentId: AGENT_ID, prepared, generator });

  // Initial [ev-1..ev-4] truncates with null partialOutput -> allowImplicitNew=false -> all 4 enter repair.
  // Repair halves [ev-1..ev-4] -> [ev-1,ev-2] -> [ev-1] -> isolates ev-1 and restores full window for [ev-2,ev-3,ev-4].
  assert.deepEqual(calls, [
    { phase: 'initial', ids: ['ev-1', 'ev-2', 'ev-3', 'ev-4'] },
    { phase: 'repair', ids: ['ev-1', 'ev-2', 'ev-3', 'ev-4'] },
    { phase: 'repair', ids: ['ev-1', 'ev-2'] },
    { phase: 'repair', ids: ['ev-1'] },
    { phase: 'repair', ids: ['ev-2', 'ev-3', 'ev-4'] },
  ]);
  assert.deepEqual(report.repair, { requested: 4, repaired: 3, sentToReview: 1 });
  assert.equal(repository.getMemory('ev-1').metadata.eventContinuity.resolution, 'ambiguous');
  for (const id of ['ev-2', 'ev-3', 'ev-4']) {
    assert.equal(repository.getMemory(id).metadata.eventContinuity.resolution, 'matched');
  }
  const [review] = repository.listMaintenanceTasks(AGENT_ID, { taskTypes: ['event-continuity-review'] });
  assert.equal(review.payload.memoryId, 'ev-1');
  assert.match(review.result.diagnostics.repairError, /token limit/i);
});

test('combined consolidation adapter truncated continuity reply preserves allowImplicitNew=false and repacks repair truncation', async t => {
  const { repository, prepared } = seedEvents(t, 5);
  const repairCalls = [];

  // Simulate consolidation-service.mjs adapter handing a truncated combined continuity block to applyEventContinuity.
  const combinedAdapter = async task => markDecodedModelOutput(task, {
    output: { matches: [{ memoryId: 'ev-1', resolution: 'matched', candidateId: 'hist-1', relation: 'same_thread' }] },
    metadata: { outputTruncated: true },
    usage: null,
    costAmount: 0,
    personModel: prepared.request.personModel,
  });

  const { maximumReservedOutputTokens, templateTokens } = MODEL_TOKEN_BUDGETS.organization;
  const repairGenerator = Object.assign(async request => {
    const canonical = JSON.parse(request.input);
    const ids = canonical.events.map(event => event.memoryId);
    repairCalls.push(ids);
    if (repairCalls.length === 1) {
      throw Object.assign(new Error('Repair batch truncated'), {
        code: 'MAX_TOKENS',
        partialOutput: { matches: [{ memoryId: 'ev-2', resolution: 'new' }] },
        metadata: { outputTruncated: true },
      });
    }
    return {
      output: { matches: ids.map(id => ({ memoryId: id, resolution: 'matched', candidateId: 'hist-1', relation: 'same_thread' })) },
    };
  }, {
    measureInputTokens: request => JSON.parse(request.input).events.length * 5_000,
    contextTokenLimit: 3 * 5_000 + maximumReservedOutputTokens + templateTokens,
    outputTokenLimit: 4_096,
  });

  const report = await applyEventContinuity({
    repository,
    agentId: AGENT_ID,
    prepared,
    generator: combinedAdapter,
    repairGenerator,
    settlePartial: true,
  });

  // ev-1 accepted from combined adapter; ev-2..ev-5 enter repair (cap=3 -> [ev-2,ev-3,ev-4], queued [ev-5]).
  // Repair 1 commits ev-2 and returns [ev-3,ev-4] to queue head, repacking with [ev-5] into [ev-3,ev-4,ev-5].
  assert.deepEqual(repairCalls, [
    ['ev-2', 'ev-3', 'ev-4'],
    ['ev-3', 'ev-4', 'ev-5'],
  ]);
  assert.deepEqual(report.repair, { requested: 4, repaired: 4, sentToReview: 0 });
  assert.equal(repository.getMemory('ev-1').metadata.eventContinuity.resolution, 'matched');
  assert.equal(repository.getMemory('ev-2').metadata.eventContinuity.resolution, 'new');
  for (const id of ['ev-3', 'ev-4', 'ev-5']) {
    assert.equal(repository.getMemory(id).metadata.eventContinuity.resolution, 'matched');
  }
});

test('prepareEventContinuity passes through expectedDate and expectedTimeRange while omitting absent or unknown-time fields', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const seed = (id, title, content, metadata) => {
    const memory = repository.upsertMemory({
      id, agentId: AGENT_ID, kind: 'event', layer: 'episodic', title, content,
      subjectRole: 'agent', subjectKey: AGENT_ID, reality: 'real', worldId: 'room-a', worldFrame: 'physical',
      eventDate: '2026-09-05', knownAt: '2026-09-05T08:00:00.000Z', metadata,
    });
    const source = repository.upsertSource({ agentId: AGENT_ID, sourceKind: 'conversation', externalId: id, content });
    repository.linkSource(memory.id, source.id);
    return memory;
  };
  seed('ec-hist-point', '下单咖啡机', '给家里下单了咖啡机。', { expectedDate: '2026-09-07' });
  repository.bindEventContinuity({ agentId: AGENT_ID, memoryId: 'ec-hist-point', resolution: 'new', rationale: '初始下单。', contentHash: 'h1' });
  seed('ec-new-range', '修改配送时间', '咖啡机配送窗口改为十号到十二号。', {
    expectedTimeRange: { startDate: '2026-09-10', endDate: '2026-09-12', precision: 'range' },
  });
  seed('ec-new-plain', '普通跟进', '确认咖啡机款式。', {});
  seed('ec-new-unknown', '时间未知跟进', '咖啡机备注信息。', { expectedDate: '2026-09-08', sourceTimeKnown: false });

  const selection = rankEventContinuityCandidates({
    repository, agentId: AGENT_ID, memoryIds: ['ec-new-range', 'ec-new-plain', 'ec-new-unknown'],
  });
  const prepared = prepareEventContinuity({
    repository, agentId: AGENT_ID, selection, historyMemoryIds: ['ec-hist-point'],
  });
  const input = JSON.parse(prepared.request.input);
  const byId = new Map(input.memories.map(memory => [memory.id, memory]));
  assert.equal(byId.get('ec-hist-point').expectedDate, '2026-09-07');
  assert.equal(Object.hasOwn(byId.get('ec-hist-point'), 'expectedTimeRange'), false);
  assert.deepEqual(byId.get('ec-new-range').expectedTimeRange, { startDate: '2026-09-10', endDate: '2026-09-12', precision: 'range' });
  assert.equal(Object.hasOwn(byId.get('ec-new-plain'), 'expectedDate'), false);
  assert.equal(Object.hasOwn(byId.get('ec-new-unknown'), 'expectedDate'), false);
});
