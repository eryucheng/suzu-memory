import assert from 'node:assert/strict';
import test from 'node:test';

import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { withUsageRecorder } from '@suzu-memory/usage-ledger';
import { createStateJudgmentBatch } from '../src/state-judgment-batch.mjs';

const AGENT_ID = 'agent-truncation-queue';

function submitJob({ batch, repository, id, stateFamily, subjectKey }) {
  const finish = Promise.withResolvers();
  const request = {
    id,
    agent_id: AGENT_ID,
    batch_id: 'trunc-batch',
    state_family: stateFamily,
    subject_role: 'user',
    subject_key: subjectKey,
    created_at: '2026-07-10T12:00:00Z',
    metadata: {},
  };
  return batch.submit({
    request,
    repository,
    context: { candidates: [] },
    language: 'zh',
    snapshot: {
      world: { reality: 'real', worldFrame: 'physical' },
      target: { stateLabel: id },
      memories: [],
      sourceRecords: [],
    },
    checkpoint: { generation: null },
    execution: { assertCurrent() {}, finishAnalysis() {} },
    finished: finish.promise,
    refresh: async () => ({}),
  }).finally(finish.resolve);
}

test('state judgment commits completed prefix from MAX_TOKENS partialOutput and repacks remaining tasks with queued tasks', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);

  const ids = ['j1', 'j2', 'j3', 'j4', 'j5', 'j6'];
  const calls = [];
  const charges = [];
  let currentRequest;

  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async () => {
      assert.equal(Object.hasOwn(currentRequest, 'allowPartialOutput'), false);
      const tasks = currentRequest.stateAnalysisTasks;
      calls.push(tasks.map(task => task.stateAnalysisRequestId));
      const rows = tasks.map(({ taskId, family }) => ({
        taskId,
        family,
        matchRef: '',
        observations: [],
        links: [],
      }));
      if (calls.length === 1) {
        // Close j1 and j2, truncate mid-object at j3 so j3..j4 return to flat queue head and merge with j5..j6.
        const content = '{"results":[' + JSON.stringify(rows[0]) + ',' + JSON.stringify(rows[1]) + ',{"taskId":"t3"';
        return Response.json({
          id: 'state-trunc-1',
          model: 'fixture',
          usage: { prompt_tokens: 100, completion_tokens: 200 },
          choices: [{ finish_reason: 'length', message: { content } }],
        });
      }
      return Response.json({
        id: `state-ok-${calls.length}`,
        model: 'fixture',
        usage: { prompt_tokens: 100, completion_tokens: 180 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ results: rows }) } }],
      });
    },
  });

  // Cap each batch to at most 4 tasks so j1..j4 run first while j5..j6 wait in the flat queue.
  const generator = Object.assign(request => {
    currentRequest = request;
    return native(request);
  }, {
    measureInputTokens: request => request.stateAnalysisTasks.length * 1_000,
    outputTokenLimit: 4_096,
  });

  const results = await withUsageRecorder(event => charges.push(event), () => {
    const batch = createStateJudgmentBatch({
      generator,
      requestIds: ids,
      agentId: AGENT_ID,
      usageLedgerPath: 'test-usage.jsonl',
      maximumRequestTokens: 4_800,
      maximumReservedOutputTokens: 400,
      templateTokens: 400,
    });
    return Promise.all(ids.map((id, index) => submitJob({
      batch,
      repository,
      id,
      stateFamily: 'goal',
      subjectKey: `subject-${index}`,
    })));
  });

  assert.equal(results.length, 6);
  // Call 1 runs [j1, j2, j3, j4]; j1 & j2 commit; [j3, j4] returns to head and repacks with [j5, j6] into ONE 4-task call!
  assert.deepEqual(calls, [
    ['j1', 'j2', 'j3', 'j4'],
    ['j3', 'j4', 'j5', 'j6'],
  ]);
  assert.deepEqual(charges.map(event => event.requestId), ['state-trunc-1', 'state-ok-2']);
});

test('state judgment handles MAX_TOKENS with null partialOutput via defense 1 halving and defense 2 isolation', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);

  const ids = ['bad', 'good'];
  const calls = [];
  const charges = [];
  let currentRequest;

  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async () => {
      const tasks = currentRequest.stateAnalysisTasks;
      const reqIds = tasks.map(task => task.stateAnalysisRequestId);
      calls.push(reqIds);
      if (reqIds.includes('bad')) {
        // No closed JSON prefix -> partialOutput === null.
        return Response.json({
          id: `state-empty-${calls.length}`,
          model: 'fixture',
          usage: { prompt_tokens: 60, completion_tokens: 300 },
          choices: [{ finish_reason: 'length', message: { content: '{"results":[' } }],
        });
      }
      const rows = tasks.map(({ taskId, family }) => ({ taskId, family, matchRef: '', observations: [], links: [] }));
      return Response.json({
        id: `state-ok-${calls.length}`,
        model: 'fixture',
        usage: { prompt_tokens: 40, completion_tokens: 50 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ results: rows }) } }],
      });
    },
  });

  const generator = Object.assign(request => { currentRequest = request; return native(request); }, {
    outputTokenLimit: 4_096,
  });

  const settled = await withUsageRecorder(event => charges.push(event), () => {
    const batch = createStateJudgmentBatch({
      generator,
      requestIds: ids,
      agentId: AGENT_ID,
      usageLedgerPath: 'test-usage.jsonl',
    });
    return Promise.allSettled(ids.map((id, index) => submitJob({
      batch,
      repository,
      id,
      stateFamily: 'goal',
      subjectKey: `subject-${index}`,
    })));
  });

  assert.deepEqual(calls, [['bad', 'good'], ['bad'], ['good']]);
  assert.equal(settled[0].status, 'rejected');
  assert.equal(settled[0].reason.code, 'MAX_TOKENS');
  assert.equal(settled[0].reason.retryReason, 'output-truncated');
  assert.equal(settled[1].status, 'fulfilled');
  assert.deepEqual(charges.map(event => event.requestId), ['state-empty-1', 'state-empty-2', 'state-ok-3']);
});
