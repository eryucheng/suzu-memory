import assert from 'node:assert/strict';
import test from 'node:test';

import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { withUsageRecorder } from '@suzu-memory/usage-ledger';
import {
  ORGANIZATION_SCHEMA_NAME,
  STRUCTURE_SUMMARY_BATCH_NAME,
  planMemoryConsolidation,
  runMemoryConsolidation,
} from '../src/index.mjs';
import { generatePlannedStructureSummaries } from '../src/summary-service.mjs';
import { fixture, creation, noContinuation } from './fixtures/planned-organization-helpers.mjs';

test('summary batching commits completed groups from MAX_TOKENS partialOutput and repacks remaining groups with queued groups', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const agentId = 'summary-owner';

  const groups = [];
  for (let i = 1; i <= 6; i++) {
    const idA = `m-${i}-a`;
    const idB = `m-${i}-b`;
    for (const [id, content] of [[idA, `Event ${i} start.`], [idB, `Event ${i} finish.`]]) {
      const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content, occurredAt: `2026-08-0${i}T08:00:00Z` });
      repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: id, content, eventStart: `2026-08-0${i}T08:00:00Z` });
      repository.linkSource(id, source.id);
    }
    groups.push({ id: `plan-${i}`, kind: 'topic', memberIds: [idA, idB] });
  }

  const calls = [];
  const billed = [];
  const committed = [];
  const failures = [];
  let currentRequest;

  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async (_url, { body }) => {
      assert.equal(Object.hasOwn(currentRequest, 'allowPartialOutput'), false);
      const payload = JSON.parse(body);
      const wire = JSON.parse(payload.messages[1].content);
      assert.equal(currentRequest.schemaName, STRUCTURE_SUMMARY_BATCH_NAME);
      const batchGroups = wire.groups.map(group => {
        const firstId = group.memberIds[0];
        const memory = wire.memories.find(item => item.id === firstId);
        return { key: group.key, plan: memory.title.split('-')[1] };
      });
      calls.push(batchGroups.map(item => `plan-${item.plan}`));

      if (calls.length === 1) {
        // Close group1 & group2, truncate mid-way into group3 so group3 & group4 return to queue head and repack with plan-5 & plan-6.
        const g1 = { title: 'Episode 1', content: 'Summary for episode 1.' };
        const g2 = { title: 'Episode 2', content: 'Summary for episode 2.' };
        const truncated = `{"group1":${JSON.stringify(g1)},"group2":${JSON.stringify(g2)},"group3":{"title":"Episode 3","content":"cut`;
        return Response.json({
          id: 'sum-trunc-1',
          model: 'fixture',
          usage: { prompt_tokens: 200, completion_tokens: 180 },
          choices: [{ finish_reason: 'length', message: { content: truncated } }],
        });
      }

      const complete = Object.fromEntries(batchGroups.map(({ key, plan }) => [
        key,
        { title: `Episode ${plan}`, content: `Summary for episode ${plan}.` },
      ]));
      return Response.json({
        id: `sum-ok-${calls.length}`,
        model: 'fixture',
        usage: { prompt_tokens: 200, completion_tokens: 220 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(complete) } }],
      });
    },
  });

  // Fit at most 4 groups per batch so plan-5 and plan-6 stay queued during Call 1.
  const generator = Object.assign(request => {
    currentRequest = request;
    return native(request);
  }, {
    measureInputTokens: request => {
      const parsed = JSON.parse(request.input);
      const count = parsed.groups ? parsed.groups.length : 1;
      return count * 1_000;
    },
    outputTokenLimit: 4_096,
  });

  await generatePlannedStructureSummaries({
    repository,
    agentId,
    groups,
    generator,
    tokenBudget: {
      maximumRequestTokens: 6_200,
      maximumReservedOutputTokens: 1_600,
      templateTokens: 500,
    },
    onGeneration: receipt => { billed.push(receipt.requestId); },
    onSummary: (group, summary) => { committed.push({ id: group.id, title: summary.title }); },
    onFailure: (group, error) => { failures.push({ id: group.id, error }); },
  });

  assert.deepEqual(failures, []);
  // Crucial assertion: NO single-item retryIndividually explosion! Only 2 batch calls total.
  assert.deepEqual(calls, [
    ['plan-1', 'plan-2', 'plan-3', 'plan-4'],
    ['plan-3', 'plan-4', 'plan-5', 'plan-6'],
  ]);
  assert.deepEqual(billed, ['sum-trunc-1', 'sum-ok-2']);
  assert.deepEqual(committed.map(item => item.id), ['plan-1', 'plan-2', 'plan-3', 'plan-4', 'plan-5', 'plan-6']);
});

test('planned consolidation uses MAX_TOKENS partialOutput for completed blocks and rethrows when partialOutput is null', async t => {
  const f = fixture(t);
  const calls = [];
  const charges = [];
  let currentRequest;

  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async (_url, { body }) => {
      assert.equal(Object.hasOwn(currentRequest, 'allowPartialOutput'), false);
      const payload = JSON.parse(body);
      const input = JSON.parse(payload.messages[1].content);
      calls.push({ schema: currentRequest.schemaName, tasks: input.tasks || null });

      assert.equal(currentRequest.schemaName, ORGANIZATION_SCHEMA_NAME, 'Fixed-scope episode creation must not trigger a separate summary call.');

      if (calls.length === 1) {
        // Complete `structure` block, cut off mid-`relations`.
        const memories = [...(input.historicalMaterial?.memories || []), ...input.memories];
        const id = title => memories.find(memory => memory.title === title).id;
        const structure = {
          creations: [{
            kind: 'episode',
            title: 'Visit',
            content: 'Lin’s planned museum visit and cancellation.',
            firstMemberId: id('closed'),
            secondMemberId: id('cancelled'),
            additionalMemberIds: [],
            subjectRole: 'user',
            subjectKey: 'lin',
            actorRoles: [],
            confidence: 0.9,
            rationale: 'Same visit.',
          }],
          attachments: [],
        };
        const truncated = JSON.stringify({ structure }).slice(0, -1) + ',"relations":{"proposals":[{"relation":"cau';
        return Response.json({
          id: 'cons-trunc-partial',
          model: 'fixture',
          usage: { prompt_tokens: 150, completion_tokens: 180 },
          choices: [{ finish_reason: 'length', message: { content: truncated } }],
        });
      }

      // Second call runs only the missing blocks ['relations', 'continuity'].
      assert.deepEqual(input.tasks, ['relations', 'continuity']);
      return Response.json({
        id: `cons-rest-${calls.length}`,
        model: 'fixture',
        usage: { prompt_tokens: 120, completion_tokens: 90 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
          relations: { proposals: [] },
          continuity: noContinuation(input.continuityEvents || []),
        }) } }],
      });
    },
  });

  const generator = Object.assign(request => { currentRequest = request; return native(request); }, {
    supportsCombinedConsolidation: true,
    supportsPlannedOrganization: true,
    measureRequest: native.measureRequest,
  });

  await withUsageRecorder(event => charges.push(event), async () => {
    const result = await runMemoryConsolidation({
      ...f,
      runId: f.plan.id,
      structureGenerator: generator,
      relationGenerator: generator,
      structureOptions: { usageLedgerPath: 'unused' },
      relationOptions: { usageLedgerPath: 'unused' },
    });
    assert.equal(result.status, 'completed', result.error);
  });

  assert.deepEqual(calls, [
    { schema: ORGANIZATION_SCHEMA_NAME, tasks: ['structure', 'relations', 'continuity'] },
    { schema: ORGANIZATION_SCHEMA_NAME, tasks: ['relations', 'continuity'] },
  ]);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
  assert.deepEqual(charges.map(event => event.requestId), ['cons-trunc-partial', 'cons-rest-2']);

  // Empty/null partialOutput on a single-anchor part must rethrow MAX_TOKENS and block without silent commit.
  const emptyFixture = fixture(t);
  const singlePlan = planMemoryConsolidation({
    ...emptyFixture,
    triggerMemoryIds: ['closed'],
    organizeNewMemories: true,
    metadata: { newMemoryPlan: { version: 2, groups: [{ memoryIds: ['closed'] }] } },
  });
  const emptyCharges = [];
  const emptyNative = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async () => Response.json({
      id: 'cons-trunc-null',
      model: 'fixture',
      usage: { prompt_tokens: 100, completion_tokens: 200 },
      choices: [{ finish_reason: 'length', message: { content: '{"structure":{' } }],
    }),
  });
  const emptyGenerator = Object.assign(request => emptyNative(request), {
    supportsCombinedConsolidation: true,
    supportsPlannedOrganization: true,
    measureRequest: emptyNative.measureRequest,
  });

  const blockedResult = await withUsageRecorder(event => emptyCharges.push(event), () => runMemoryConsolidation({
    ...emptyFixture,
    runId: singlePlan.id,
    structureGenerator: emptyGenerator,
    relationGenerator: emptyGenerator,
    structureOptions: { usageLedgerPath: 'unused' },
    relationOptions: { usageLedgerPath: 'unused' },
  }));

  assert.equal(blockedResult.status, 'completed-with-failures');
  assert.equal(blockedResult.run.metadata.organizationProgress.parts[0].status, 'blocked');
  assert.equal(blockedResult.run.metadata.organizationProgress.parts[0].errorCode, 'MAX_TOKENS');
  assert.deepEqual(emptyCharges.map(event => event.requestId), ['cons-trunc-null']);
});
