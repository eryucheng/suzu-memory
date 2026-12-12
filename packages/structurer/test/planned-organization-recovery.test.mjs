import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { modelOutputContract, modelOutputFields } from '../../../test/support/model-output-fields.mjs';
import { countModelTokens, measureModelInputTokens, MODEL_TOKEN_BUDGETS, locateCausalExcerpt, MemoryRepository, openMemoryDatabase, organizationInputIsCurrent, proposeMemoryStructure,
  readOrganizationInput, readStructureSummaryMaterial, resolveMemoryStructureProposal,
  resolveReportedStateProposal, structureSummaryNeedsRefresh, listPersonFacts, runImmediateMemoryMaintenance,
  updateAssociationGraph } from '@suzu-memory/core';
import { planMemoryConsolidation, runMemoryConsolidation, memoryBudgetError, refreshStructureSummary,
  ORGANIZATION_SCHEMA_NAME, STRUCTURE_SUMMARY_BATCH_NAME } from '../src/index.mjs';
import { assertMemoryTaskRequest, validateMemoryTaskOutput } from '@suzu-memory/service';
import { withUsageRecorder } from '@suzu-memory/usage-ledger';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { processStateAnalysisRequest } from '@suzu-memory/analysis';
import { runSemanticTaskMaintenance } from '@suzu-memory/maintenance';
import { stateJudgmentFixture } from '../../analysis/test/state-judgment-fixture.mjs';
import { prepareStructureMemberships, stageStructureMemberships } from '../src/structure-plans.mjs';
import { generateStructureSummary } from '../src/summary-service.mjs';
import { newOrganizationPart, organizationBudget, prepareOrganizationPart, ORGANIZATION_PLAN_VERSION } from '../src/organization-token-budget.mjs';
import { deriveEpisodeBoundary } from '../src/policy.mjs';
import { fixture, creation, noContinuation, singleSummaryName, summaryResult, summaryJsonReply, seedVisitEpisode, addToVisit, splitOrganizationFixture, splitOrganizationGenerator } from './fixtures/planned-organization-helpers.mjs';

for (const fullFits of [true, false]) test(fullFits ? 'a full causal source uses the actual combined request budget'
  : 'when full evidence exceeds the combined budget, excerpted organization can request full evidence and resume', async t => {
  const start = 'The museum was closed,', end = 'Lin cancelled it and received a refund.';
  const excerpt = `${start} so ${end}`;
  const content = 'Details about the planned visit. '.repeat(240) + excerpt;
  const f = fixture(t, ':memory:', { content, metadata: { causalExcerpt: locateCausalExcerpt(content, { start, end }) } });
  const requests = [];
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body), input = JSON.parse(payload.messages[1].content);
      const combined = modelOutputFields(payload).has('structure');
      const memories = [...(input.historicalMaterial?.memories || []), ...input.memories];
      const sources = [...(input.historicalMaterial?.sourceRecords || []), ...input.sourceRecords];
      assert.equal(sources.length, 1);
      const excerpted = /\bneedsFullEvidence\??: /u.test(modelOutputContract(payload));
      assert.equal(sources[0].content, excerpted ? excerpt : content);
      assert.equal(Boolean(sources[0].excerpt), excerpted);
      requests.push({ combined, excerpted });
      const id = title => memories.find(memory => memory.title === title).id;
      const proposal = { relation: 'causes', scope: '', fromMemoryId: id('closed'), toMemoryId: id('cancelled'),
        evidenceSourceIds: [sources[0].id], confidence: 0.9,
        rationale: 'The source says Lin cancelled because the museum was closed.' };
      const relations = { proposals: [proposal], ...(excerpted ? { needsFullEvidence: !fullFits } : {}) };
      const output = combined ? { structure: { creations: [], attachments: [] }, relations }
        : requests.length === 2 ? { links: [] } : relations;
      return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
    },
  });
  generator.assertRequestBudget = request => {
    if (!fullFits && request.schemaName === 'memory-organization-decisions-v2'
      && !Object.hasOwn(request.schema.properties.relations.properties, 'needsFullEvidence')) {
      throw memoryBudgetError('The complete combined request exceeds the provider budget.');
    }
  };
  const run = () => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator,
    structureOptions: { maximumRequestCharacters: 20_000 },
    relationOptions: { maximumRequestCharacters: fullFits ? 4_000 : 20_000 } });
  let result = await run();
  if (!fullFits) {
    assert.equal(result.status, 'retry-pending', result.error);
    assert.equal(result.run.metadata.organizationProgress.parts[0].requiresFullRelationEvidence, true);
    result = await run();
  }
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(requests, fullFits ? [{ combined: true, excerpted: false }]
    : [{ combined: true, excerpted: true }, { combined: false, excerpted: false }, { combined: false, excerpted: false }]);
  assert.ok(f.repository.findEdge({ agentId: f.agentId, fromMemoryId: 'closed', toMemoryId: 'cancelled', relation: 'causes' }));
});

test('a lost legacy summary lease cannot commit, and its successor reuses the durable membership decisions', async t => {
  const f = fixture(t), charges = []; let summaries = 0;
  f.repository.claimConsolidationRun({ agentId: f.agentId, runId: f.plan.id, workerId: 'legacy-worker' });
  f.repository.checkpointConsolidationRun({
    agentId: f.agentId, runId: f.plan.id, workerId: 'legacy-worker',
    progress: {
      pairCoverageVersion: 1,
      parts: [{ id: f.plan.id, status: 'completed', organizeNewMemories: true,
        relationContext: { anchorMemoryIds: ['closed', 'cancelled', 'refund'], candidateMemoryIds: ['old'], includeAnchorPairs: true },
        structureResult: { status: 'planned' }, relationResult: { status: 'skipped' } }],
      structurePlans: [{
        id: 'legacy-plan-1', operation: 'create', kind: 'topic', title: 'Visit', targetMemoryId: '',
        memberIds: ['closed', 'cancelled'], subjectRole: 'user', subjectKey: 'lin', actorRoles: [],
        confidence: 0.9, rationale: 'Same visit.', contributionIds: [f.plan.id],
        inputVersion: readOrganizationInput(f.repository, f.agentId, ['closed', 'cancelled']),
      }],
      structureProposalIds: [], relationProposalIds: [],
    },
  });
  f.database.prepare("UPDATE memory_consolidation_runs SET status = 'planned', attempt_count = 0, lease_owner = '', lease_expires_at = NULL WHERE id = ?").run(f.plan.id);
  const generator = async request => {
    assert.equal(request.schemaName, singleSummaryName);
    if (++summaries === 1) {
      f.database.prepare("UPDATE memory_consolidation_runs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(f.plan.id);
      f.repository.claimConsolidationRun({ agentId: f.agentId, runId: f.plan.id, workerId: 'successor' });
    }
    return { output: summaryResult(request, { title: 'Visit', content: 'Museum visit topic.' }), model: 'fixture', requestId: `summary-${summaries}`,
      usage: { prompt_tokens: 100, completion_tokens: 20 } };
  };
  const run = workerId => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, workerId,
    structureOptions: { usageLedgerPath: 'unused' } });
  await withUsageRecorder(charge => charges.push(charge), async () => {
    await assert.rejects(run('original'), /lease|worker/i);
    assert.equal(f.repository.listStructureProposals(f.agentId).length, 0);
    f.repository.failConsolidationRun({ agentId: f.agentId, runId: f.plan.id, workerId: 'successor', errorMessage: 'Resume after takeover.' });
    assert.equal((await run('successor')).status, 'completed');
  });
  assert.equal(summaries, 2);
  assert.deepEqual(charges.map(charge => charge.requestId), ['summary-1','summary-2']);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
});

test('a proposal checkpoint rollback preserves the fixed-scope plan and retries persistence without another model call', async t => {
  const f = fixture(t); let calls = 0;
  const generator = async request => {
    calls++;
    assert.equal(request.schemaName, 'memory-structure-memberships-v1');
    return { output: { proposals: [creation(['closed','cancelled'])] } };
  };
  const checkpoint = f.repository.checkpointConsolidationRun.bind(f.repository);
  f.repository.checkpointConsolidationRun = input => {
    if (input.progress.structurePlans.some(group => group.proposalId)) throw new Error('Proposal checkpoint unavailable.');
    return checkpoint(input);
  };
  const run = () => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator });
  const first = await run();
  assert.equal(first.status, 'retry-pending');
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 0);
  assert.deepEqual(first.run.structureProposalIds, []);
  assert.ok(first.run.metadata.organizationProgress.structurePlans[0].summary);
  f.repository.checkpointConsolidationRun = checkpoint;
  const second = await run();
  assert.equal(second.status, 'completed', second.error);
  assert.equal(calls, 1, 'The completed membership decision survives the failed commit without another model call.');
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
});

for (const limit of ['input tokens', 'reserved output', 'truncation']) test(`legacy checkpoint summary batching splits complete groups at the ${limit} boundary and bills each request once`, async t => {
  const f = fixture(t), charges = [], measured = []; let summaries = 0;
  const legacyPlan = (id, title, memberIds) => ({
    id, operation: 'create', kind: 'topic', title, targetMemoryId: '', memberIds,
    subjectRole: 'user', subjectKey: 'lin', actorRoles: [], confidence: 0.9, rationale: 'Same subject.',
    contributionIds: ['part-1'],
    inputVersion: readOrganizationInput(f.repository, f.agentId, memberIds),
  });
  f.repository.claimConsolidationRun({ agentId: f.agentId, runId: f.plan.id, workerId: 'legacy-worker' });
  f.repository.checkpointConsolidationRun({
    agentId: f.agentId, runId: f.plan.id, workerId: 'legacy-worker',
    progress: {
      pairCoverageVersion: 1,
      parts: [{ id: f.plan.id, status: 'completed', organizeNewMemories: true,
        relationContext: { anchorMemoryIds: ['closed', 'cancelled', 'refund'], candidateMemoryIds: ['old'], includeAnchorPairs: true },
        structureResult: { status: 'planned' }, relationResult: { status: 'skipped' } }],
      structurePlans: [legacyPlan('plan-1', 'Visit', ['old', 'closed']), legacyPlan('plan-2', 'Refund', ['cancelled', 'refund'])],
      structureProposalIds: [], relationProposalIds: [],
    },
  });
  f.database.prepare("UPDATE memory_consolidation_runs SET status = 'planned', attempt_count = 0, lease_owner = '', lease_expires_at = NULL WHERE id = ?").run(f.plan.id);
  const generator = Object.assign(async request => {
    summaries++;
    const receipt = { model: 'fixture', requestId: `summary-${summaries}`, usage: { prompt_tokens: 100, completion_tokens: 20 } };
    const input = JSON.parse(request.input);
    if (input.groups?.length > 1 && limit === 'truncation') {
      throw Object.assign(new Error('Output limit'), receipt, { code: 'MAX_TOKENS' });
    }
    assert.equal(request.schemaName, singleSummaryName);
    assert.equal(input.members.length, 2);
    return { ...receipt, output: summaryResult(request, { title: 'Visit', content: 'The supplied stage of the visit.' }) };
  }, { measureInputTokens: request => {
    const tokens = measureModelInputTokens(request);
    measured.push({ name: request.schemaName, tokens });
    return tokens;
  } });
  const result = await withUsageRecorder(charge => charges.push(charge), () => runMemoryConsolidation({ ...f, runId: f.plan.id,
    structureGenerator: generator, structureOptions: { usageLedgerPath: 'unused',
      summaryTokenBudget: limit === 'input tokens' ? { maximumRequestTokens: 1_000 + MODEL_TOKEN_BUDGETS.request.templateTokens }
        : limit === 'reserved output' ? { maximumReservedOutputTokens: 500 } : undefined } }));
  assert.equal(result.status, 'completed', result.error);
  assert.equal(summaries, limit === 'truncation' ? 3 : 2, JSON.stringify(measured));
  assert.equal(charges.length, summaries);
  assert.ok(charges.every(charge => charge.feature === 'memory-structure-summary'));
  assert.equal(new Set(charges.map(charge => charge.requestId)).size, summaries);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 2);
});

test('legacy pending episode summary tasks are skipped without blocking topic member attachment or topic refresh', async t => {
  const f = fixture(t);
  const episode = f.repository.upsertEpisode({ agentId: f.agentId, title: 'Planning', content: 'The planned museum visit.' });
  f.repository.linkMemoryToEpisode({ agentId: f.agentId, episodeId: episode.id, memoryId: 'old' });
  const topic = f.repository.upsertTopic({ agentId: f.agentId, title: 'Museum', content: 'Museum visits.' });
  for (const id of [episode.id, 'closed']) f.repository.linkMemoryToTopic({ agentId: f.agentId, topicId: topic.id, memoryId: id });
  const task = f.repository.enqueueMaintenanceTask({ agentId: f.agentId, lane: 'semantic', taskType: 'structure-summary',
    payload: { memoryIds: [episode.id], expectedSummary: { title: episode.title, content: episode.content } } });
  const plan = planMemoryConsolidation({ ...f, triggerMemoryIds: ['closed','cancelled'], organizeNewMemories: true });
  let decisions = 0, summaries = 0;
  const generator = async request => {
    if (request.schemaName === 'memory-structure-memberships-v1') {
      decisions++; return { output: { proposals: [{ operation: 'attach', targetMemoryId: topic.id, memberIds: ['cancelled'], confidence: 0.9, rationale: 'Same visit.' }] } };
    }
    summaries++; return { output: { title: 'Museum', content: 'Museum visits and related arrangements.' } };
  };
  const run = () => runMemoryConsolidation({ ...f, runId: plan.id, structureGenerator: generator });
  const first = await run();
  assert.equal(first.status, 'completed', first.error); assert.equal(summaries, 0);
  assert.equal(f.repository.getMemory(topic.id).content, topic.content);
  assert.ok(f.repository.listTopicMembers({ agentId: f.agentId, topicId: topic.id }).some(member => member.id === 'cancelled'));
  const skipped = await refreshStructureSummary({ ...f, memoryId: episode.id, expectedSummary: task.payload.expectedSummary,
    generator: async () => { assert.fail('Episode summary refresh must be skipped with zero LLM calls.'); } });
  assert.deepEqual(skipped, { status: 'skipped', reason: 'episode-fixed-scope', warnings: [] });
  assert.equal((await refreshStructureSummary({ ...f, memoryId: topic.id, generator })).status, 'completed');
  assert.equal((await run()).status, 'already-finished');
  assert.equal(decisions, 1); assert.equal(summaries, 1);
});

test('planned organization requeues a blocked malformed part, preserves completed outputs, and fills only missing work on retry', async t => {
  const f = splitOrganizationFixture(t, ':memory:', null);
  f.plan = planMemoryConsolidation({ ...f, triggerMemoryIds: f.plan.triggerIds, organizeNewMemories: true,
    metadata: { newMemoryPlan: { version: 2, groups: [
      { memoryIds: ['a-closed', 'b-refund'] }, { memoryIds: ['c-train', 'd-arrived'] },
    ] } } });
  const calls = [];
  let attempt = 1;
  const generator = Object.assign(async request => {
    if (request.schemaName === singleSummaryName || request.schemaName === STRUCTURE_SUMMARY_BATCH_NAME) {
      const input = JSON.parse(request.input);
      calls.push({ schema: request.schemaName, members: (input.members || input.memories || []).map(m => m.title).sort() });
      return { output: summaryResult(request, { title: 'Itinerary stage', content: 'The museum closure and subsequent train travel.' }) };
    }
    assert.equal(request.schemaName, ORGANIZATION_SCHEMA_NAME);
    const input = JSON.parse(request.input);
    const anchors = input.relationContext?.anchorMemoryIds || input.retrospectiveContext.triggerMemoryIds;
    calls.push({ schema: request.schemaName, anchors, tasks: input.tasks });
    if (attempt === 1 && anchors.includes('a-closed') && anchors.includes('b-refund')) {
      throw Object.assign(new Error('Unexpected non-whitespace character after JSON'), {
        code: 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT',
      });
    }
    if (attempt === 1 && anchors.length === 1 && anchors[0] === 'a-closed') {
      return { output: {
        relations: { proposals: [{ relation: 'causes', fromMemoryId: 'museum-booking', toMemoryId: 'a-closed',
          evidenceSourceIds: [f.museumSource.id], confidence: 0.9, rationale: 'Booking preceded the closure discovery.' }] },
        continuity: noContinuation(input.continuityEvents || []),
      } };
    }
    if (anchors.includes('c-train')) {
      return { output: {
        structure: { proposals: [creation(['c-train', 'd-arrived'], 'Train journey')] },
        relations: { proposals: [{ relation: 'causes', fromMemoryId: 'a-closed', toMemoryId: 'c-train',
          evidenceSourceIds: [f.museumSource.id, f.source.id], confidence: 0.9, rationale: 'Because the museum closed, Lin took the train instead.' }] },
        continuity: noContinuation(input.continuityEvents || []),
      } };
    }
    if (anchors.length === 1 && anchors[0] === 'a-closed') {
      assert.deepEqual(input.tasks, ['structure']);
      return { output: { structure: { proposals: [creation(['museum-booking', 'a-closed'], 'Museum closure')] } } };
    }
    return { output: { structure: { proposals: [] }, relations: { proposals: [] }, continuity: noContinuation(input.continuityEvents || []) } };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });

  const run = () => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  const first = await run();
  assert.equal(first.status, 'retry-pending', first.error);
  assert.equal(first.run.status, 'planned');
  assert.equal(first.run.attempt_count, 1);
  assert.equal(first.run.failureHistory.length, 1);
  assert.equal(first.run.failureHistory[0].details.errorCode, 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT');
  assert.deepEqual(first.run.failureHistory[0].details.blockedParts.map(item => item.anchorMemoryIds), [['a-closed']]);
  assert.deepEqual(first.run.failureHistory[0].details.blockedParts[0].missingOutputs, ['structure']);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1, 'Healthy group structure proposal must be committed on attempt 1.');
  assert.equal(f.repository.listRelationProposals(f.agentId).length, 2, 'Completed relations from both groups must be preserved.');
  assert.ok(f.repository.listClaimableConsolidationRuns(f.agentId).some(run => run.id === f.plan.id));

  attempt = 2;
  const callsBeforeRetry = calls.length;
  const second = await run();
  assert.equal(second.status, 'completed', second.error);
  assert.equal(second.run.status, 'completed');
  assert.equal(second.run.error_message, '');
  const retryCalls = calls.slice(callsBeforeRetry);
  assert.deepEqual(retryCalls.filter(item => item.schema === ORGANIZATION_SCHEMA_NAME), [
    { schema: ORGANIZATION_SCHEMA_NAME, anchors: ['a-closed'], tasks: ['structure'] },
  ]);
  assert.equal(retryCalls.filter(item => item.schema === singleSummaryName).length, 0, 'Fixed-scope creations need no separate summary call.');
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 2);
  assert.equal(f.repository.listRelationProposals(f.agentId).length, 2);
  assert.equal(second.run.structureProposalIds.length, 2);
  assert.equal(second.run.relationProposalIds.length, 2);

  const callsAfterFinish = calls.length;
  assert.equal((await run()).status, 'already-finished');
  assert.equal(calls.length, callsAfterFinish);
});

test('planned organization stops retrying malformed blocked parts at maxAttempts and preserves healthy proposals', async t => {
  const f = splitOrganizationFixture(t, ':memory:', null);
  f.plan = planMemoryConsolidation({ ...f, triggerMemoryIds: f.plan.triggerIds, organizeNewMemories: true,
    metadata: { newMemoryPlan: { version: 2, groups: [
      { memoryIds: ['a-closed', 'b-refund'] }, { memoryIds: ['c-train', 'd-arrived'] },
    ] } } });
  const orgCalls = [];
  const generator = Object.assign(async request => {
    if (request.schemaName === singleSummaryName) {
      return { output: { title: 'Train journey', content: 'Lin took the train and arrived.' } };
    }
    const { relationContext: { anchorMemoryIds }, continuityEvents } = JSON.parse(request.input);
    orgCalls.push(anchorMemoryIds);
    if (anchorMemoryIds.includes('a-closed')) {
      throw Object.assign(new Error('Unexpected non-whitespace character after JSON'), {
        code: 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT',
      });
    }
    return { output: {
      structure: { proposals: anchorMemoryIds.includes('c-train') ? [creation(['c-train', 'd-arrived'], 'Train journey')] : [] },
      relations: { proposals: anchorMemoryIds.includes('c-train') ? [{ relation: 'causes', fromMemoryId: 'a-closed', toMemoryId: 'c-train',
        evidenceSourceIds: [f.museumSource.id, f.source.id], confidence: 0.9, rationale: 'Because the museum closed, Lin took the train instead.' }] : [] },
      continuity: noContinuation(continuityEvents || []),
    } };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });

  const run = () => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  const first = await run();
  assert.equal(first.status, 'retry-pending');
  assert.equal(first.run.attempt_count, 1);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
  assert.equal(f.repository.listRelationProposals(f.agentId).length, 1);

  const second = await run();
  assert.equal(second.status, 'retry-pending');
  assert.equal(second.run.attempt_count, 2);

  const third = await run();
  assert.equal(third.status, 'failed');
  assert.equal(third.run.status, 'failed');
  assert.equal(third.run.review_state, 'pending');
  assert.equal(third.run.attempt_count, 3);
  assert.equal(third.run.failureHistory.length, 3);
  assert.ok(third.run.failureHistory.every(entry => entry.details.errorCode === 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT'));
  assert.equal(third.run.structureProposalIds.length, 1);
  assert.equal(third.run.relationProposalIds.length, 1);
  assert.ok(third.run.metadata.organizationProgress.parts.some(part => part.status === 'blocked'
    && part.errorCode === 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT'));
  assert.equal(orgCalls.filter(anchors => anchors.includes('c-train')).length, 1, 'Completed sibling group must never be replayed.');
  assert.ok(!f.repository.listClaimableConsolidationRuns(f.agentId).some(run => run.id === f.plan.id));

  const totalCalls = orgCalls.length;
  assert.equal((await run()).status, 'already-finished');
  assert.equal(orgCalls.length, totalCalls);
});

test('planned organization retries a malformed legacy checkpoint summary failure without replaying membership or sibling summaries', async t => {
  const f = fixture(t);
  let orgCalls = 0, summaryCalls = 0;
  let failRefundSummary = true;
  const legacyPlan = (id, title, memberIds) => ({
    id, operation: 'create', kind: 'topic', title, targetMemoryId: '', memberIds,
    subjectRole: 'user', subjectKey: 'lin', actorRoles: [], confidence: 0.9, rationale: 'Same subject.',
    contributionIds: ['part-1'],
    inputVersion: readOrganizationInput(f.repository, f.agentId, memberIds),
  });
  f.repository.claimConsolidationRun({ agentId: f.agentId, runId: f.plan.id, workerId: 'legacy-worker' });
  f.repository.checkpointConsolidationRun({
    agentId: f.agentId, runId: f.plan.id, workerId: 'legacy-worker',
    progress: {
      pairCoverageVersion: 1,
      planVersion: ORGANIZATION_PLAN_VERSION,
      parts: [{ id: f.plan.id, status: 'completed', organizeNewMemories: true,
        relationContext: { anchorMemoryIds: ['closed', 'cancelled', 'refund'], candidateMemoryIds: ['old'], includeAnchorPairs: true },
        structureResult: { status: 'planned' }, relationResult: { status: 'skipped' } }],
      structurePlans: [legacyPlan('plan-closure', 'Museum closure', ['old', 'closed']), legacyPlan('plan-refund', 'Refund', ['cancelled', 'refund'])],
      structureProposalIds: [], relationProposalIds: [],
    },
  });
  f.database.prepare("UPDATE memory_consolidation_runs SET status = 'planned', attempt_count = 0, lease_owner = '', lease_expires_at = NULL WHERE id = ?").run(f.plan.id);
  const generator = Object.assign(async request => {
    if (request.schemaName === ORGANIZATION_SCHEMA_NAME) {
      orgCalls++;
      assert.fail('Completed organization membership must not be replayed.');
    }
    summaryCalls++;
    const input = JSON.parse(request.input);
    const hasRefund = (input.memories || input.members || []).some(memory => memory.title === 'refund');
    if (failRefundSummary && hasRefund) {
      if (input.groups?.length === 2) {
        const closure = input.groups.find(group => group.memberIds.every(id =>
          input.memories.find(memory => memory.id === id)?.title !== 'refund'));
        return { output: { [closure.key]: { title: 'Museum closure', content: 'Museum closures affecting Lin’s visits.' } } };
      }
      throw Object.assign(new Error('Summary returned invalid JSON.'), { code: 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT' });
    }
    return { output: summaryResult(request, { title: 'Refund', content: 'Ticket cancellations and refunds.' }) };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });

  const run = () => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  const first = await run();
  assert.equal(first.status, 'retry-pending', first.error);
  assert.equal(first.run.status, 'planned');
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
  assert.equal(first.run.failureHistory[0].details.failedStructurePlans.length, 1);

  failRefundSummary = false;
  const summariesBeforeRetry = summaryCalls;
  const second = await run();
  assert.equal(second.status, 'completed', second.error);
  assert.equal(orgCalls, 0, 'Completed organization membership must not be replayed.');
  assert.equal(summaryCalls, summariesBeforeRetry + 1, 'Only the failed summary should be retried.');
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 2);
});

