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
import { newOrganizationPart, organizationBudget, prepareOrganizationPart } from '../src/organization-token-budget.mjs';
import { deriveEpisodeBoundary } from '../src/policy.mjs';
import { fixture, creation, noContinuation, singleSummaryName, summaryResult, summaryJsonReply, seedVisitEpisode, addToVisit, splitOrganizationFixture, splitOrganizationGenerator } from './fixtures/planned-organization-helpers.mjs';

test('each new group selects its own history and keeps cross-group relations through a retry', async t => {
  const directory = createTestDirectory(path.join(os.tmpdir(), 'local-organization-history-'));
  const databasePath = path.join(directory, 'memory.db');
  const f = splitOrganizationFixture(t, databasePath);
  assert.deepEqual(f.plan.candidateIds, ['museum-booking']);
  const calls = [];
  let interrupted = false;
  const generator = splitOrganizationGenerator(async scope => {
    calls.push(scope.candidateMemoryIds);
    if (scope.anchorMemoryIds.includes('c-train') && !interrupted) {
      interrupted = true;
      throw new Error('Temporary provider failure.');
    }
    return scope.includeAnchorPairs ? [] : [{ relation: 'causes', fromMemoryId: 'a-closed', toMemoryId: 'c-train',
      evidenceSourceIds: [f.museumSource.id, f.source.id], confidence: 0.9, rationale: 'Because the museum closed, Lin took the train instead.' }];
  });
  const run = () => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal((await run()).status, 'retry-pending');
  assert.deepEqual(calls, [['museum-booking'], ['rail-ticket']]);
  f.database.close();
  f.database = closeAfterTests(openMemoryDatabase(databasePath));
  f.repository = new MemoryRepository(f.database);
  const result = await run();
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(calls, [['museum-booking'], ['rail-ticket'], ['rail-ticket'], ['c-train', 'd-arrived']]);
  const [proposal] = f.repository.listRelationProposals(f.agentId);
  assert.equal(proposal.from_memory_id, 'a-closed');
  assert.equal(proposal.to_memory_id, 'c-train');
  assert.equal(proposal.review_state, 'pending');
  assert.ok(proposal.result_edge_id);
});

test('token groups organize related earlier memory alongside their own history and resume only failed work', async t => {
  const f = splitOrganizationFixture(t, ':memory:', null);
  f.plan = planMemoryConsolidation({ ...f, triggerMemoryIds: f.plan.triggerIds, organizeNewMemories: true,
    metadata: { newMemoryPlan: { version: 2, groups: [
      { memoryIds: ['a-closed', 'b-refund'] }, { memoryIds: ['c-train', 'd-arrived'] },
    ] } } });
  const calls = [];
  let failSecond = true;
  const generator = Object.assign(async request => {
    assertMemoryTaskRequest(request);
    const { relationContext: scope, continuityEvents } = JSON.parse(request.input);
    calls.push([scope.anchorMemoryIds, [...scope.candidateMemoryIds].sort()]);
    const later = scope.anchorMemoryIds.includes('c-train');
    if (later && failSecond) { failSecond = false; throw new Error('Temporary provider failure.'); }
    const output = { structure: { proposals: [] }, relations: { proposals: later
      ? [{ relation: 'causes', fromMemoryId: 'a-closed', toMemoryId: 'c-train', evidenceSourceIds: [f.museumSource.id, f.source.id],
        confidence: 0.9, rationale: 'Because the museum closed, Lin took the train instead.' }] : [] },
      ...(continuityEvents ? { continuity: noContinuation(continuityEvents) } : {}) };
    validateMemoryTaskOutput(request, output);
    return { output };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });
  const run = () => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  const first = await run();
  assert.equal(first.status, 'retry-pending', JSON.stringify({ calls, parts: first.run.metadata.organizationProgress?.parts }));
  const result = await run();
  assert.equal(result.status, 'completed', JSON.stringify({ calls, rejected: result.relations?.rejected }));
  assert.deepEqual(calls.map(([anchors]) => anchors),
    [['a-closed', 'b-refund'], ['c-train', 'd-arrived'], ['c-train', 'd-arrived']]);
  assert.ok(calls[0][1].includes('museum-booking'));
  assert.ok(calls[0][1].every(id => !['c-train', 'd-arrived'].includes(id)));
  assert.ok(calls[1][1].includes('a-closed') && calls[1][1].includes('rail-ticket'));
  assert.deepEqual(calls[1], calls[2]);
  const [proposal] = f.repository.listRelationProposals(f.agentId);
  assert.equal(proposal.from_memory_id, 'a-closed');
  assert.equal(proposal.to_memory_id, 'c-train');
  assert.ok(proposal.result_edge_id);
});

test('automatic history keeps up to 24 ranked memories and splits heavy history under tight budgets', async t => {
  const { repository, agentId, source } = fixture(t);
  const previousVisits = Array.from({ length: 26 }, (_, index) => `visit-${index + 1}`);
  const events = [...previousVisits, 'same-venue', 'another-venue', 'transcript-detail'];
  for (const id of events) repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id });
  for (const id of previousVisits) repository.upsertEdge({ agentId, fromMemoryId: 'closed', toMemoryId: id,
    relation: 'shares_entity', weight: 0.9, metadata: { entities: [{ entityId: 'museum' }] } });
  for (const [id, entityId] of [['same-venue', 'museum'], ['another-venue', 'cafe']]) {
    repository.upsertEdge({ agentId, fromMemoryId: 'visit-1', toMemoryId: id,
      relation: 'shares_entity', weight: 0.9, metadata: { entities: [{ entityId }] } });
  }
  repository.linkSource('transcript-detail', source.id);
  const expected = new Set([...previousVisits, 'same-venue', 'transcript-detail', 'old']);
  const sent = new Map();
  let budget;
  const generator = Object.assign(async request => {
    assertMemoryTaskRequest(request);
    const { relationContext: { anchorMemoryIds, candidateMemoryIds }, continuityEvents } = JSON.parse(request.input);
    assert.ok(generator.measureInputTokens(request) + 512 + request.maxOutputTokens <= budget);
    assert.equal(request.schema.properties.relations.properties.proposals.maxItems, undefined);
    assert.equal(request.schema.properties.relations.properties.needsFullEvidence, undefined);
    const list = sent.get(budget) || [];
    list.push({ anchorMemoryIds, candidateMemoryIds });
    sent.set(budget, list);
    return { output: { structure: { proposals: [] }, relations: { proposals: [] },
      ...(continuityEvents ? { continuity: noContinuation(continuityEvents) } : {}) } };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true,
    measureInputTokens: request => 1_500 + 100 * (JSON.parse(request.input).relationContext?.candidateMemoryIds.length || 0) });
  for (budget of [8_000, 2_900]) {
    const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['closed','cancelled','refund'],
      organizeNewMemories: true, policyVersion: `budget-test-${budget}` });
    assert.deepEqual(new Set(plan.candidateIds), expected);
    const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator,
      relationGenerator: generator, organizationTokenBudget: { maximumRequestTokens: budget, maximumReservedOutputTokens: 512 } });
    assert.equal(result.status, 'no-proposals', result.error);
    assert.equal(result.run.metadata.organizationProgress.parts.length, budget === 8_000 ? 1 : 3);
  }
  const [roomyCall] = sent.get(8_000);
  const roomy = roomyCall.candidateMemoryIds;
  assert.equal(new Set(roomy).size, 24);
  assert.ok(roomy.every(id => expected.has(id)));
  assert.ok(roomy.includes('transcript-detail') && roomy.includes('old'));
  const tightCalls = sent.get(2_900);
  assert.equal(tightCalls.length, 3);
  assert.deepEqual(tightCalls.flatMap(call => call.anchorMemoryIds).sort(), roomyCall.anchorMemoryIds.slice().sort());
  const tightClosed = tightCalls.find(call => call.anchorMemoryIds.includes('closed'));
  assert.deepEqual(tightClosed.anchorMemoryIds, ['closed']);
  assert.ok(tightClosed.candidateMemoryIds.includes('transcript-detail'));
  assert.ok(tightClosed.candidateMemoryIds.every(id => expected.has(id)));
  assert.ok(tightClosed.candidateMemoryIds.length < roomy.length);
  assert.ok(previousVisits.every(id => repository.getMemory(id)?.status === 'active'));
});

test('a truncated organization group leaves the other token group usable', async t => {
  const f = splitOrganizationFixture(t, ':memory:', null);
  f.plan = planMemoryConsolidation({ ...f, triggerMemoryIds: f.plan.triggerIds, organizeNewMemories: true,
    metadata: { newMemoryPlan: { version: 2, groups: [
      { memoryIds: ['a-closed', 'b-refund'] }, { memoryIds: ['c-train', 'd-arrived'] },
    ] } } });
  const anchors = [];
  const generator = Object.assign(async request => {
    const { relationContext: { anchorMemoryIds }, continuityEvents } = JSON.parse(request.input);
    anchors.push(anchorMemoryIds);
    if (anchorMemoryIds.includes('a-closed')) throw Object.assign(new Error('Model output was truncated.'), { code: 'MAX_TOKENS' });
    return { output: { structure: { proposals: [] }, relations: { proposals: anchorMemoryIds.includes('c-train') ? [
      { relation: 'causes', fromMemoryId: 'a-closed', toMemoryId: 'c-train', evidenceSourceIds: [f.museumSource.id, f.source.id],
        confidence: 0.9, rationale: 'Because the museum closed, Lin took the train instead.' },
    ] : [] }, ...(continuityEvents ? { continuity: noContinuation(continuityEvents) } : {}) } };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });
  const result = await runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'completed-with-failures');
  assert.deepEqual(anchors[0], ['a-closed', 'b-refund']);
  assert.deepEqual(anchors.at(-1), ['c-train', 'd-arrived']);
  const parts = result.run.metadata.organizationProgress.parts;
  assert.ok(parts.some(part => part.status === 'blocked' && part.errorCode === 'MAX_TOKENS'));
  assert.equal(parts.at(-1).status, 'completed');
  assert.equal(f.repository.getMemory('a-closed').status, 'active');
  assert.ok(f.repository.listRelationProposals(f.agentId)[0]?.result_edge_id, JSON.stringify(result.relations?.rejected));
});

for (const fault of ['invalid JSON', 'branch decode']) test(`a malformed organization response preserves independent work after ${fault}`, async t => {
  const f = fixture(t), received = [], shapes = new Set(), system = new Set();
  const tasks = [];
  const provider = createOpenAiCompatibleStructuredGenerator({ connection: {
    baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture',
  }, fetchImpl: async (_url, { body }) => {
    const payload = JSON.parse(body);
    const input = JSON.parse(payload.messages[1].content);
    assert.equal(payload.max_tokens, 32_768);
    const { maximumReservedOutputTokens, templateTokens, maximumRequestTokens } = MODEL_TOKEN_BUDGETS.organization;
    assert.ok(provider.measureInputTokens(currentRequest, countModelTokens) + maximumReservedOutputTokens + templateTokens <= maximumRequestTokens);
    shapes.add(modelOutputContract(payload));
    system.add(payload.messages[0].content);
    received.push(JSON.parse(currentRequest.input).retrospectiveContext.triggerMemoryIds);
    tasks.push(input.tasks);
    const first = received.length === 1;
    const args = first && fault === 'invalid JSON' ? '{"structure":' : JSON.stringify({
      structure: first && fault === 'branch decode' ? { creations: false, attachments: false } : { creations: [], attachments: [] },
      relations: { proposals: [] },
      continuity: noContinuation(input.continuityEvents || []),
    });
    return Response.json({ choices: [{ message: { content: args } }] });
  } });
  let currentRequest;
  const generator = Object.assign(request => { currentRequest = request; return provider(request); }, {
    supportsPlannedOrganization: true, supportsCombinedConsolidation: true,
    measureInputTokens: provider.measureInputTokens, outputTokenLimit: provider.outputTokenLimit,
  });
  const result = await runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'no-proposals', result.error);
  assert.ok(received.length > 1);
  assert.deepEqual(received.slice(1).flat().sort(), received[0].slice().sort());
  if (fault === 'branch decode') {
    assert.deepEqual(tasks, [['structure', 'relations', 'continuity'], ['structure']]);
    const parts = result.run.metadata.organizationProgress.parts;
    assert.match(parts.find(part => part.decodeErrors)?.decodeErrors.structure, /creations/u);
    assert.ok(received[0].every(id => f.repository.getMemory(id).metadata.eventContinuity));
  }
  assert.equal(shapes.size, 1);
  assert.equal(system.size, 1);
});

test('editing an old memory discovered for one split group replans that stale input', async t => {
  const f = splitOrganizationFixture(t, ':memory:');
  let edited = false;
  const generator = splitOrganizationGenerator(scope => {
    if (scope.candidateMemoryIds.includes('rail-ticket') && !edited) {
      edited = true;
      f.repository.editMemoryManually({ agentId: f.agentId, memoryId: 'rail-ticket',
        patch: { content: 'Lin booked the train on a later date.' } });
    }
    return [];
  });
  const run = runId => runMemoryConsolidation({ ...f, runId, structureGenerator: generator, relationGenerator: generator });
  const first = await run(f.plan.id);
  assert.equal(first.status, 'replanned', first.error);
  assert.equal(first.run.status, 'cancelled');
  assert.notEqual(first.replacementRun.id, f.plan.id);
  assert.equal((await run(first.replacementRun.id)).status, 'no-proposals');
});

for (const changed of ['source', 'target']) test(`planned memberships invalidate changed ${changed} and replan with current evidence`, async t => {
  const f = fixture(t);
  const episode = f.repository.upsertEpisode({ agentId: f.agentId, title: 'Museum', content: 'The planned visit.', subjectRole: 'user', subjectKey: 'lin' });
  f.repository.linkMemoryToEpisode({ agentId: f.agentId, episodeId: episode.id, memoryId: 'old' });
  const plan = planMemoryConsolidation({ ...f, triggerMemoryIds: ['closed','cancelled'], organizeNewMemories: true });
  let decisions = 0;
  const generator = async request => {
    assert.equal(request.schemaName, 'memory-structure-memberships-v1');
    decisions++;
    assert.ok(JSON.parse(request.input).candidateContainers.some(container => container.id === episode.id));
    if (decisions === 1) {
      if (changed === 'source') f.repository.upsertSource({ ...f.source, agentId: f.agentId, sourceKind: 'conversation', externalId: 'evidence', content: 'Correction: the closure was temporary; Lin cancelled this visit.' });
      if (changed === 'target') f.repository.editMemoryManually({ agentId: f.agentId, memoryId: episode.id, patch: { content: 'Reviewed museum plans.' } });
    }
    return { output: { proposals: [{ operation: 'attach', targetMemoryId: episode.id, memberIds: ['closed','cancelled'], confidence: 0.9, rationale: 'Same visit.' }] } };
  };
  const first = await runMemoryConsolidation({ ...f, runId: plan.id, structureGenerator: generator });
  assert.equal(first.status, 'replanned', first.error);
  assert.notEqual(first.replacementRun.id, plan.id);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 0);
  const second = await runMemoryConsolidation({ ...f, runId: first.replacementRun.id, structureGenerator: generator });
  assert.equal(second.status, 'completed', second.error);
  assert.equal(decisions, 2);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
});

test('invalid membership is rejected while a valid sibling commits without summary calls', async t => {
  const f = fixture(t); let summaries = 0;
  const generator = async request => {
    if (request.schemaName === 'memory-structure-memberships-v1') {
      assertMemoryTaskRequest(request);
      assert.equal(request.schema.properties.proposals.maxItems, 4);
      assert.throws(() => validateMemoryTaskOutput(request, { proposals: Array.from({ length: 5 }, () => creation(['old','closed'])) }),
        { code: 'MEMORY_TASK_SCHEMA_INVALID' });
      return { output: { proposals: [null,
        { ...creation(['old','closed']), actorRoles: [{ role: 'subject', actorRole: 'user', actorKey: 'someone-else', isPrimary: true, confidence: 0.9 }] },
        creation(['cancelled','refund']),
      ] } };
    }
    summaries++;
    assert.fail('Fixed-scope episode creation must not invoke summary generation.');
  };
  const result = await runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator,
    structureOptions: { maximumProposals: 4 } });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(summaries, 0); assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
  assert.equal(result.structure.rejected.length, 2);
  assert.ok(result.structure.rejected.some(item => item.code === 'MEMORY_STRUCTURE_INVALID_SUBJECT'));
});

for (const missing of ['structure', 'relations', 'truncated tail']) test(`DeepSeek organization recovers from ${missing} without repeating usable results`, async t => {
  const f = fixture(t), calls = [], charges = [];
  let current;
  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'deepseek-flash' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body), input = JSON.parse(payload.messages[1].content);
      assert.equal(payload.max_tokens, 32_768);
      const truncated = missing === 'truncated tail' && calls.length === 1;
      let message;
      if (current.schemaName === singleSummaryName) {
        const output = { title: 'Visit', content: 'The closure caused cancellation.' };
        message = { content: JSON.stringify(output) };
      } else {
        assert.deepEqual(payload.response_format, { type: 'json_object' });
        assert.equal(payload.tools, undefined);
        assert.equal(payload.tool_choice, undefined);
        assert.deepEqual(modelOutputFields(payload), new Set(Object.keys(current.modelSchema.properties)));
        const memories = [...(input.historicalMaterial?.memories || []), ...input.memories];
        const id = title => memories.find(memory => memory.title === title).id;
        const structure = { creations: [{ kind: 'episode', title: 'Visit', content: 'Lin’s planned museum visit and closure.', firstMemberId: id('closed'), secondMemberId: id('cancelled'),
          additionalMemberIds: [], subjectRole: 'user', subjectKey: 'lin', actorRoles: [], confidence: 0.9, rationale: 'Same visit.' }], attachments: [] };
        const relations = { proposals: [{ relation: 'reason_for', scope: '这次参观',
          fromMemoryId: id('closed'), toMemoryId: id('cancelled'),
          evidenceSourceIds: [...(input.historicalMaterial?.sourceRecords || []), ...(input.sourceRecords || [])].slice(0, 1).map(source => source.id),
          confidence: 0.9, rationale: 'Closure caused cancellation.' }] };
        assert.equal(current.schemaName, ORGANIZATION_SCHEMA_NAME);
        if (missing === 'structure' && calls.length === 1) {
          relations.proposals.push({ ...relations.proposals[0], relation: 'causes', confidence: '0.9' });
        }
        const { matches } = noContinuation(input.continuityEvents || []);
        const output = { structure, relations, continuity: { matches } };
        if (truncated) {
          message = { content: JSON.stringify({ structure }).slice(0, -1) + ',"relations":{"proposals":[' };
        } else if (calls.length === 1 && missing === 'structure') delete output.structure;
        else if (calls.length === 1) output.relations = { proposals: 'invalid' };
        else assert.deepEqual(input.tasks, missing === 'truncated tail' ? ['relations', 'continuity'] : [missing]);
        message ??= { content: JSON.stringify(output) };
      }
      return Response.json({ id: `receipt-${calls.length}`, model: 'fixture', usage: { prompt_tokens: 100, completion_tokens: 20 },
        choices: [{ finish_reason: truncated ? 'length' : 'stop', message }] });
    },
  });
  const generator = Object.assign(request => { current = request; calls.push(request.schemaName); return native(request); },
    { supportsCombinedConsolidation: true, supportsPlannedOrganization: true, measureRequest: native.measureRequest });
  const options = { ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator,
    structureOptions: { usageLedgerPath: 'unused' }, relationOptions: { usageLedgerPath: 'unused' } };
  await withUsageRecorder(charge => charges.push(charge), async () => {
    const first = await runMemoryConsolidation(options);
    assert.equal(first.status, 'completed', first.error);
    assert.ok(f.repository.getMemory('cancelled').metadata.eventContinuity);
    if (missing === 'structure') assert.deepEqual(first.relations.rejected.map(item => item.code), ['MEMORY_TASK_SCHEMA_INVALID']);
    const second = await runMemoryConsolidation(options);
    assert.equal(second.status, 'already-finished', second.error);
  });
  assert.deepEqual(calls, [ORGANIZATION_SCHEMA_NAME, ORGANIZATION_SCHEMA_NAME]);
  assert.equal(charges.length, 2); assert.equal(new Set(charges.map(charge => charge.requestId)).size, 2);
  assert.equal(f.repository.listRelationProposals(f.agentId).length, 1);
  const relation = f.repository.listRelationProposals(f.agentId)[0];
  assert.equal(relation.relation, 'reason_for');
  assert.equal(f.repository.getEdge(f.agentId, relation.result_edge_id).metadata.scope, '这次参观');
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
});

test('a split of historical candidates keeps the schema and common new evidence at the start of both requests', async t => {
  const f = fixture(t), wires = [];
  const triggerMemoryIds = ['closed','cancelled','refund'];
  for (const id of ['tickets', 'hours', 'parking']) {
    f.repository.upsertMemory({ id, agentId: f.agentId, kind: 'event', layer: 'episodic', title: id, content: 'Museum ' + id + '.' });
    f.repository.linkSource(id, f.source.id);
    f.repository.upsertEdge({ agentId: f.agentId, fromMemoryId: 'closed', toMemoryId: id,
      relation: 'associated_with', weight: 1, confidence: 1 });
  }
  const plan = planMemoryConsolidation({ ...f, triggerMemoryIds, organizeNewMemories: true });
  assert.deepEqual(new Set(plan.candidateIds), new Set(['old', 'tickets', 'hours', 'parking']));
  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      wires.push(payload);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ structure: { creations: [], attachments: [] }, relations: { proposals: [] } }) } }] });
    },
  });
  const generator = Object.assign(request => native(request), { supportsCombinedConsolidation: true,
    measureRequest: native.measureRequest, assertRequestBudget(request) {
      if (JSON.parse(request.input).relationContext.candidateMemoryIds.length > 2) throw memoryBudgetError('Fixture historical budget.');
    },
  });
  const result = await runMemoryConsolidation({ ...f, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'no-proposals', result.error);
  assert.equal(wires.length, 2);
  const [left, right] = wires;
  assert.equal(left.messages[0].content, right.messages[0].content);
  const bodies = wires.map(wire => JSON.parse(wire.messages[1].content));
  const sharedPrefix = JSON.stringify({ memories: bodies[0].memories, sourceRecords: bodies[0].sourceRecords }).slice(0, -1);
  for (const [index, body] of bodies.entries()) {
    assert.deepEqual(new Set(body.memories.map(memory => memory.title)), new Set(triggerMemoryIds));
    assert.deepEqual(body.sourceRecords.map(source => source.content), [f.source.content]);
    assert.ok(wires[index].messages[1].content.startsWith(sharedPrefix), 'The complete common evidence must precede the varying part.');
    const { currentMemoryIds, historicalMemoryIds } = body.selectionScope.relations;
    assert.deepEqual(currentMemoryIds, body.memories.map(memory => memory.id));
    assert.deepEqual(historicalMemoryIds, body.historicalMaterial.memories.map(memory => memory.id));
  }
  assert.deepEqual(new Set(bodies.flatMap(body => body.historicalMaterial.memories.map(memory => memory.title))), new Set(plan.candidateIds));
});

test('organization keeps model-supplied causal endpoints with either end in history and rejects invalid siblings', async t => {
  const f = fixture(t);
  const topic = f.repository.upsertTopic({ agentId: f.agentId, title: 'Visit', content: 'This visit was planned.',
    subjectRole: 'user', subjectKey: 'lin' });
  f.repository.linkMemoryToTopic({ agentId: f.agentId, topicId: topic.id, memoryId: 'closed' });
  f.repository.upsertMemory({ id: 'booked', agentId: f.agentId, kind: 'event', layer: 'episodic',
    title: 'booked', content: 'Lin had previously booked the visit.' });
  f.repository.linkSource('booked', f.source.id);
  f.repository.upsertEdge({ agentId: f.agentId, fromMemoryId: 'cancelled', toMemoryId: 'booked',
    relation: 'associated_with', weight: 1, confidence: 1 });
  f.repository.upsertEdge({ agentId: f.agentId, fromMemoryId: 'cancelled', toMemoryId: 'refund',
    relation: 'associated_with', weight: 1, confidence: 1 });
  const plan = planMemoryConsolidation({ ...f, triggerMemoryIds: ['closed','cancelled'], organizeNewMemories: true });
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body), input = JSON.parse(payload.messages[1].content);
      const summary = { title: 'Visit', content: 'The closure caused a cancelled visit.' };
      let output = input.groups ? Object.fromEntries(input.groups.map(({ key }) => [key, summary])) : summary;
      if (input.historicalMaterial) {
        assert.match(modelOutputContract(payload), /\bscope\?: string \| null\b/u);
        const memories = [...input.historicalMaterial.memories, ...input.memories];
        const id = title => memories.find(memory => memory.title === title).id;
        const container = input.candidateContainers.find(item => item.title === 'Visit');
        const evidence = [...input.historicalMaterial.sourceRecords, ...input.sourceRecords];
        const { operation, memberIds, ...fields } = creation(['closed','cancelled']);
        const validCreation = { ...fields, firstMemberId: id('closed'), secondMemberId: id('cancelled'), additionalMemberIds: [] };
        const validRelation = { relation: 'causes', scope: null, fromMemoryId: id('closed'), toMemoryId: id('cancelled'),
          evidenceSourceIds: [evidence[0].id], confidence: 0.9, rationale: 'Closure caused cancellation.' };
        const historicalCause = { ...validRelation, relation: 'condition_for', fromMemoryId: id('old'),
          rationale: 'The planned visit was the context for the cancellation.' };
        const { scope: _scope, ...unscoped } = validRelation;
        const currentCause = { ...unscoped, fromMemoryId: id('cancelled'), toMemoryId: id('refund'),
          rationale: 'The cancellation led to the refund.' };
        output = {
          structure: { creations: [validCreation, { ...validCreation, title: 'Invalid history-only creation',
            firstMemberId: id('old'), secondMemberId: id('booked') }],
          attachments: [{ targetMemoryId: container.id, memberIds: [], confidence: 0.9 },
            { targetMemoryId: container.id, memberIds: [id('closed'), id('cancelled')], confidence: 0.9 }] },
          relations: { proposals: [validRelation, historicalCause, currentCause,
            { ...historicalCause, toMemoryId: id('booked') },
            { ...validRelation, toMemoryId: validRelation.fromMemoryId },
            { ...historicalCause, evidenceSourceIds: [''] }] },
          ...(input.continuityEvents ? { continuity: noContinuation(input.continuityEvents) } : {}),
        };
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
    },
  });
  const result = await runMemoryConsolidation({ ...f, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(result.structure.rejected.map(item => item.code), Array(3).fill('MEMORY_ORGANIZATION_INVALID_SELECTION'));
  assert.deepEqual(result.relations.rejected.map(item => item.code),
    ['MEMORY_ORGANIZATION_INVALID_SELECTION', 'MEMORY_ORGANIZATION_INVALID_CANDIDATE', 'MEMORY_TASK_SCHEMA_INVALID']);
  assert.deepEqual(f.repository.listStructureProposals(f.agentId).map(item => item.memberIds.sort()), [['cancelled','closed']]);
  const relations = f.repository.listRelationProposals(f.agentId);
  assert.deepEqual(relations.map(item => [item.from_memory_id, item.to_memory_id]).sort(),
    [['cancelled','refund'], ['closed','cancelled'], ['old','cancelled']]);
  assert.ok(f.repository.findEdge({ agentId: f.agentId, fromMemoryId: 'closed', toMemoryId: 'cancelled', relation: 'causes' }));
  assert.ok(f.repository.findEdge({ agentId: f.agentId, fromMemoryId: 'old', toMemoryId: 'cancelled', relation: 'condition_for' }));
  assert.ok(f.repository.findEdge({ agentId: f.agentId, fromMemoryId: 'cancelled', toMemoryId: 'refund', relation: 'causes' }));
});

