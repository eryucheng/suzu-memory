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

function fixture(t, databasePath = ':memory:', {
  content = 'Lin planned a museum visit. The museum was closed, so Lin cancelled it and received a refund.',
  metadata, eventFieldsById = {}, beforePlan,
} = {}) {
  const database = closeAfterTests(openMemoryDatabase(databasePath));
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'evidence',
    content, metadata });
  for (const [id, content] of [['old', 'Lin planned a museum visit.'], ['closed', 'The museum was closed.'],
    ['cancelled', 'Lin cancelled the visit.'], ['refund', 'Lin received a refund.']]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: id, content,
      subjectRole: 'user', subjectKey: 'lin', ...eventFieldsById[id] });
    repository.linkSource(id, source.id);
  }
  repository.upsertEdge({ agentId, fromMemoryId: 'closed', toMemoryId: 'old', relation: 'associated_with', weight: 1, confidence: 1 });
  beforePlan?.(repository, agentId);
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['closed','cancelled','refund'], organizeNewMemories: true });
  return { database, repository, agentId, source, plan };
}
const creation = (memberIds, title = 'Museum visit') => ({ operation: 'create', kind: 'episode', title, memberIds,
  subjectRole: 'user', subjectKey: 'lin', actorRoles: [], confidence: 0.9, rationale: 'The source describes this one visit.' });
const noContinuation = events => ({ matches: events.map(({ memoryId }) => ({ memoryId, resolution: 'new',
  candidateId: '', relation: '', rationale: 'A separate event.' })) });

for (const crossChat of [false, true]) test(`organization keeps one continuation and a separate weak relation (cross-chat=${crossChat})`, async () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database), agentId = 'owner', model = 'organization-embedding';
  const seed = (id, content, date, worldId = 'inbox') => {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: content, content,
      eventStart: date, reality: 'real', worldId, worldFrame: worldId === 'inbox' ? 'physical' : 'relational' });
    repository.linkSource(id, repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content }).id);
    repository.upsertEmbedding({ memoryId: id, model, vector: [1, 0], contentHash: id });
  };
  seed('planning', 'North Harbor contract renewal has revised payment terms.', '2026-01-01T00:00:00Z', crossChat ? 'group' : 'inbox');
  for (let index = 0; index < 30; index++) {
    const id = `unrelated-${index}`;
    const content = `The museum closed for a lighting upgrade number ${index}.`;
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content });
    repository.linkSource(id, repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content }).id);
  }
  seed('similar', 'South Harbor contract renewal has revised payment terms.', '2026-11-01T00:00:00Z');
  seed('signed', 'North Harbor contract renewal was signed with revised payment terms.', '2026-11-30T00:00:00Z');
  runImmediateMemoryMaintenance({ repository, agentId, memoryIds: ['signed'] });
  const relationsTo = target => database.prepare(`SELECT relation, provenance FROM memory_edges WHERE agent_id=?
    AND ((from_memory_id=? AND to_memory_id=?) OR (from_memory_id=? AND to_memory_id=?)) ORDER BY relation`)
    .all(agentId, target, 'signed', 'signed', target).map(row => [row.relation, row.provenance]);
  assert.deepEqual(relationsTo('similar'), []);
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['signed'], organizeNewMemories: true });
  const generator = Object.assign(async request => {
    const input = JSON.parse(request.input);
    assert.ok(input.continuityEvents.find(event => event.memoryId === 'signed').candidateIds.includes('planning'));
    const get = id => input.memories.find(memory => memory.id === id);
    return { output: { structure: { proposals: [] }, relations: { proposals: [] }, continuity: { matches: [{
      memoryId: 'signed', resolution: 'matched', candidateId: 'planning', relation: 'completes',
      memorySourceIds: get('signed').sourceIds, candidateSourceIds: get('planning').sourceIds,
      rationale: 'The North Harbor renewal was signed.',
    }] } } };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true, measureInputTokens: () => 300 });
  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id,
    structureGenerator: generator, relationGenerator: generator, embeddingProvider: { model } });
  assert.equal(result.status, 'no-proposals', result.error);
  assert.deepEqual(relationsTo('planning'), [['completes', 'event-continuity-v1'], ['same_thread', 'event-continuity-v1']]);
  assert.deepEqual(relationsTo('similar'), [['associated_with', 'association-builder-v1']]);
  runImmediateMemoryMaintenance({ repository, agentId, memoryIds: ['signed'] });
  assert.deepEqual(relationsTo('similar'), [['associated_with', 'association-builder-v1']]);
  updateAssociationGraph({ repository, agentId, memoryIds: ['signed'] });
  assert.deepEqual(relationsTo('planning'), [['completes', 'event-continuity-v1'], ['same_thread', 'event-continuity-v1']]);
});

const singleSummaryName = 'memory-structure-summary-v1';

function summaryResult(request, summary) {
  const { groups } = JSON.parse(request.input);
  return groups ? Object.fromEntries(groups.map(({ key }) => [key, summary])) : summary;
}

function summaryJsonReply(output, { checkPayload = payload => assert.equal(payload.max_tokens, 32_768), finishReason = 'stop' } = {}) {
  return createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      checkPayload(JSON.parse(body));
      const content = typeof output === 'string' ? output : JSON.stringify(output);
      return Response.json({ choices: [{ finish_reason: finishReason, message: { content } }] });
    },
  });
}

test('one organization plan covers new-only and new/history groups and saves summary replies once', async t => {
  const f = fixture(t), calls = [];
  const generator = async request => {
    assertMemoryTaskRequest(request); calls.push(request);
    let output;
    if (request.schemaName === ORGANIZATION_SCHEMA_NAME) {
      assert.ok(request.schema.properties.structure.properties.proposals.items.anyOf[0].properties.content);
      assert.ok(!request.schema.properties.structure.properties.proposals.items.anyOf[1].properties.content);
      const input = JSON.parse(request.input);
      assert.deepEqual(new Set(input.memories.map(memory => memory.id)), new Set(['old','closed','cancelled','refund']));
      assert.deepEqual(input.sourceRecords.map(source => source.id), [f.source.id]);
      output = { structure: { proposals: [creation(['old','closed','cancelled']), creation(['cancelled','refund'], 'Cancellation and refund'),
        creation(['cancelled','closed','old'], 'The museum visit and closure')] },
        relations: { proposals: [{ relation: 'causes', fromMemoryId: 'closed', toMemoryId: 'cancelled',
          evidenceSourceIds: [f.source.id], confidence: 0.9, rationale: 'The closure caused cancellation.' }] },
        continuity: noContinuation(input.continuityEvents) };
      Object.assign(output.continuity.matches.find(item => item.memoryId === 'cancelled'), {
        resolution: 'matched', candidateId: 'old', relation: 'cancels', memorySourceIds: [f.source.id],
        candidateSourceIds: [f.source.id], rationale: 'The planned visit was cancelled.' });
    } else {
      assert.equal(request.schemaName, STRUCTURE_SUMMARY_BATCH_NAME);
      const input = JSON.parse(request.input);
      assert.equal(input.memories.length, 4, 'Shared summary members are supplied once.');
      assert.equal(input.groups.length, 2, 'An identical episode under another title needs just one summary.');
      output = summaryResult(request, { title: 'Museum visit', content: 'Lin cancelled the museum visit after the closure and received a refund.' });
      const generation = await summaryJsonReply(output)(request);
      validateMemoryTaskOutput(request, generation.output);
      return generation;
    }
    validateMemoryTaskOutput(request, output);
    return { output };
  };
  generator.supportsCombinedConsolidation = true;
  generator.supportsPlannedOrganization = true;
  const run = () => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  const result = await run();
  assert.equal(result.status, 'completed', result.error);
  assert.equal(calls.length, 2);
  const proposals = f.repository.listStructureProposals(f.agentId);
  assert.equal(proposals.length, 2);
  assert.deepEqual(proposals.map(p => p.memberIds.slice().sort()).sort(), [['old','closed','cancelled'].sort(), ['cancelled','refund'].sort()].sort());
  assert.equal(f.repository.listRelationProposals(f.agentId).length, 1);
  assert.ok(f.repository.findEdge({ agentId: f.agentId, fromMemoryId: 'cancelled', toMemoryId: 'old', relation: 'cancels' }));
  assert.equal((await run()).status, 'already-finished'); assert.equal(calls.length, 2);
});

test('numbered structures keep their membership and wording when current participant names are withdrawn', async t => {
  let person;
  const f = fixture(t, ':memory:', { beforePlan(repository, agentId) {
    person = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'lin', displayName: '用户' }).entity;
    repository.editMemoryManually({ agentId, memoryId: 'closed', patch: { content: {
      text: '用户看见博物馆闭馆。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: person.id }] } } });
  } });
  const { repository, agentId } = f;
  const prepare = () => prepareStructureMemberships({ repository, agentId, memoryIds: ['closed', 'refund'],
    batchId: 'membership', structurePlans: [], snapshotOptions: { discoverContainers: false } });
  assert.deepEqual(JSON.parse(prepare().request.modelInput).people, { P1: ['用户', '用户'] });
  const content = '我叫祁野。';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'later-name', content,
    speaker: '用户', metadata: { speakerIdentity: { actorRole: 'user', actorKey: 'lin' } } });
  const utterance = repository.upsertMemory({ agentId, id: 'name-utterance', kind: 'utterance', layer: 'evidence',
    subjectRole: 'user', subjectKey: 'lin', content, actorRoles: [{ role: 'speaker', actorRole: 'user', actorKey: 'lin' }] });
  repository.linkSource(utterance.id, source.id, 'verbatim');
  const request = repository.recordStateAnalysisRequest({ agentId, batchId: 'later-name', candidateIndex: 0,
    stateFamily: 'identity', subjectRole: 'user', subjectKey: 'lin', canonicalKey: 'user:identity:name',
    targetLabel: '姓名', targetSpec: { identityField: 'name', fieldCardinality: 'single' }, representationLayer: 'reported',
    evidenceMode: 'explicit', memoryIds: [utterance.id], sourceIds: [source.id] });
  repository.recordIngestionDecision({ agentId, batchId: request.batch_id, candidateIndex: 0, decision: 'store',
    resultStatus: 'analysis_pending', candidate: { kind: 'fact', title: '姓名', content, subjectRole: 'user', subjectName: '用户',
      canonicalKey: request.canonical_key, reality: 'real', evidenceMode: 'explicit', stateFamily: 'identity', temporalState: 'current' },
    sourceIds: [source.id], sourceRefs: [source.external_id], knownAt: source.known_at });
  const name = await processStateAnalysisRequest({ repository, agentId, requestId: request.id,
    generator: async call => stateJudgmentFixture(call, () => ({ row: { value: '祁野' } })) });
  assert.ok(name.proposal?.resultMemoryId, name.request.error_message);
  const prepared = prepare();
  const mapping = { P1: ['用户', '祁野'] };
  assert.deepEqual(JSON.parse(prepared.request.modelInput).people, mapping);

  const namedTopic = { ...creation(['closed','refund'], '闭馆'), kind: 'topic', content: '⟦P1⟧遇到博物馆闭馆。' };
  const otherTopic = { ...creation(['closed','cancelled'], '日程'), kind: 'topic', content: '博物馆日程调整。' };
  const generator = Object.assign(async call => {
    if (call.schemaName === ORGANIZATION_SCHEMA_NAME) {
      const input = JSON.parse(call.input);
      assert.deepEqual(input.people, mapping);
      assert.deepEqual(JSON.parse(call.modelInput).people, mapping);
      return { output: { structure: { proposals: [namedTopic, otherTopic, creation(['closed','refund'], '参观')] },
        relations: { proposals: [] }, continuity: noContinuation(input.continuityEvents) } };
    }
    assert.equal(call.schemaName, singleSummaryName);
    assert.deepEqual(JSON.parse(call.modelInput ?? call.input).people, mapping);
    return { output: { title: '参观', content: '⟦P1⟧参观时收到退款。' } };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });
  const result = await runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'completed', result.error || result.reason);
  const proposals = repository.listStructureProposals(agentId);
  assert.equal(proposals.length, 3);
  const published = proposals.map(p => repository.getMemory(p.result_memory_id));
  const named = published.filter(m => repository.listMemoryPersonSpans(m.id).content.length);
  assert.deepEqual(named.map(m => m.kind).sort(), ['episode','topic']);
  const unaffected = published.find(m => m.title === '日程');
  for (const memory of named) {
    const material = readStructureSummaryMaterial(repository, memory);
    assert.deepEqual(repository.listMemoryPersonSpans(memory.id).content.map(span => span.entity_id), [person.id]);
    assert.deepEqual(material.memoryIds.slice().sort(), ['closed','refund']);
  }

  // A name withdrawal during an in-flight membership call changes the next
  // table without invalidating the structure or its source versions.
  const plans = [];
  const stage = await stageStructureMemberships({ repository, agentId, batchId: 'concurrent', preparedGeneration: prepared,
    structurePlans: plans, settlePartial: true, checkpoint() {}, generator: async () => {
      resolveReportedStateProposal(repository, { agentId, proposalId: name.proposal.id, action: 'dismiss' });
      return { output: { proposals: [namedTopic] } };
    } });
  assert.deepEqual(stage.rejected, []);
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].summary.content.personSpans.map(span => span.entity_id), [person.id]);
  assert.equal(repository.getMemory(name.proposal.resultMemoryId).status, 'deleted');
  const queued = repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] });
  assert.deepEqual(queued, []);
  assert.deepEqual(JSON.parse(prepare().request.modelInput).people, { P1: ['用户', '用户'] });
  for (const memory of named) {
    assert.equal(structureSummaryNeedsRefresh(repository, agentId, memory.id), false);
    assert.deepEqual(repository.getMemory(memory.id), memory);
  }
  const episode = named.find(memory => memory.kind === 'episode');
  await generateStructureSummary({ repository, agentId, memoryId: episode.id, extraMemberIds: ['cancelled'], generator: async call => {
    const input = JSON.parse(call.input);
    assert.deepEqual(input.previousSummary, { title: episode.title, content: episode.content.replace('用户', '⟦P1⟧') });
    assert.deepEqual(input.newMembers.map(memory => memory.title), ['cancelled']);
    assert.equal(input.members, undefined);
    assert.deepEqual(input.people, { P1: ['用户', '用户'] });
    return { output: { title: episode.title, content: '⟦P1⟧取消参观并收到退款。' } };
  } });
  assert.deepEqual(repository.getMemory(unaffected.id), unaffected);
});

test('an event dispute refreshes published structures and completes the organization batch containing both reports', async t => {
  const f = fixture(t, ':memory:', {
    content: 'Lin planned a museum visit. One report said the museum was closed and another said it was open.',
    eventFieldsById: { cancelled: { content: 'The museum was open that day.' } },
  });
  const episode = seedVisitEpisode(f);
  const topic = proposeMemoryStructure(f.repository, { agentId: f.agentId, kind: 'topic', memberIds: ['old', 'closed'],
    title: 'Museum closure', content: 'The museum was reported closed when Lin planned to visit.' });
  let calls = 0;
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      calls++;
      const payload = JSON.parse(body);
      const { continuityEvents, memories, historicalMaterial } = JSON.parse(payload.messages[1].content);
      const rows = [...memories, ...(historicalMaterial?.memories || [])];
      const id = title => rows.find(memory => memory.title === title).id;
      const continuity = noContinuation(continuityEvents);
      const match = continuity.matches.find(item => item.memoryId === id('cancelled'));
      assert.ok(continuityEvents.find(item => item.memoryId === match.memoryId).candidateIds.includes(id('closed')));
      Object.assign(match, {
        resolution: 'matched', candidateId: id('closed'), relation: 'contradicts',
        newQuote: 'it was open', oldQuote: 'the museum was closed', rationale: 'The accounts disagree about opening hours.',
      });
      const output = { structure: { creations: [], attachments: [] }, relations: { proposals: [] }, continuity };
      return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
    },
  });
  const run = () => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  const result = await run();
  assert.equal(f.repository.getMemory('cancelled').revision_action, 'add');
  assert.match(f.repository.getMemory('cancelled').metadata.eventContinuity.rationale, /「it was open」.*「the museum was closed」/u);
  assert.ok(f.repository.findEdge({ agentId: f.agentId, fromMemoryId: 'cancelled', toMemoryId: 'closed', relation: 'contradicts' }));
  assert.deepEqual(['closed', 'cancelled'].map(id => f.repository.getMemory(id).status), ['disputed', 'disputed']);
  assert.equal(f.repository.getMemory(topic.result_memory_id).status, 'deleted');
  const refreshes = f.repository.listMaintenanceTasks(f.agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] });
  assert.deepEqual(refreshes.flatMap(task => task.payload.memoryIds), [episode.id]);
  assert.equal(result.status, 'no-proposals', result.error);
  assert.equal((await run()).status, 'already-finished');
  assert.equal(calls, 1);
  f.repository.setMemoryDeleted({ agentId: f.agentId, memoryId: 'cancelled' });
  assert.equal(f.repository.getMemory('closed').status, 'active');
  assert.equal(organizationInputIsCurrent(f.repository, f.agentId, topic.metadata.organizationInput), false);
});

test('an unusable continuity result leaves valid organization and relation results active', async t => {
  const f = fixture(t), calls = [];
  const generator = Object.assign(async request => {
    assertMemoryTaskRequest(request);
    calls.push(request.schemaName);
    if (request.schemaName === 'memory-event-continuity-v2') return { output: { matches: [] } };
    if (request.schemaName === singleSummaryName) return { output: summaryResult(request, {
      title: 'Museum visit', content: 'The museum closure caused cancellation.' }) };
    return { output: { structure: { proposals: [creation(['closed', 'cancelled'])] },
      relations: { proposals: [{ relation: 'causes', fromMemoryId: 'closed', toMemoryId: 'cancelled',
        evidenceSourceIds: [f.source.id], confidence: 0.9, rationale: 'The closure caused cancellation.' }] },
      continuity: { matches: [] } } };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });
  const options = { ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator };
  const result = await runMemoryConsolidation(options);
  assert.equal(result.status, 'completed', result.error);
  assert.ok(f.repository.listStructureProposals(f.agentId)[0]?.result_memory_id);
  assert.ok(f.repository.listRelationProposals(f.agentId)[0]?.result_edge_id);
  const reviews = f.repository.listMaintenanceTasks(f.agentId, { taskTypes: ['event-continuity-review'], reviewStates: ['pending'] });
  assert.deepEqual(reviews.map(review => review.payload.memoryId).sort(), ['cancelled', 'closed', 'refund']);
  assert.ok(reviews.every(review => review.result.diagnostics.origin === 'validation'));
  assert.equal((await runMemoryConsolidation(options)).status, 'already-finished');
  assert.deepEqual(calls, [ORGANIZATION_SCHEMA_NAME, 'memory-event-continuity-v2', singleSummaryName]);
});

for (const fits of [true, false]) test(`historical event evidence uses the shared history budget even after supersession (fits=${fits})`, async () => {
  const repository = new MemoryRepository(closeAfterTests(openMemoryDatabase(':memory:'))), agentId = 'owner';
  for (const [id, content] of [['plan', 'Lin scheduled the museum visit before the closure.'], ['visit', 'Lin completed the postponed visit.']]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content });
    repository.linkSource(id, repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content }).id);
  }
  repository.updateMemoryStatus('plan', 'superseded');
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['visit'], organizeNewMemories: true });
  const calls = [];
  const generator = Object.assign(async request => {
    assertMemoryTaskRequest(request);
    calls.push(request);
    assert.deepEqual(request.combinedOutputs, ['continuity']);
    assert.equal(JSON.parse(request.modelInput).historicalMaterial.memories[0].continuityOnly, true);
    const input = JSON.parse(request.input), byId = new Map(input.memories.map(memory => [memory.id, memory]));
    return { output: { continuity: { matches: [{ memoryId: 'visit', candidateId: 'plan',
      resolution: 'matched', relation: 'completes', memorySourceIds: byId.get('visit').sourceIds,
      candidateSourceIds: byId.get('plan').sourceIds, rationale: 'The postponed visit was completed.' }] } } };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true,
    measureInputTokens: request => 100 + (JSON.parse(request.input).memories.some(memory => memory.id === 'plan') ? 500 : 0) });
  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator,
    relationGenerator: generator, organizationTokenBudget: { maximumRequestTokens: fits ? 1_700 : 1_300, maximumReservedOutputTokens: 512 } });
  assert.equal(result.status, 'no-proposals', result.error);
  assert.equal(calls.length, fits ? 1 : 0);
  assert.equal(repository.getMemory('visit').metadata.eventContinuity.resolution, fits ? 'matched' : 'ambiguous');
  assert.equal(repository.getMemory('plan').status, 'superseded');
});

for (const creationCount of [10, 11]) test(`automatic membership stores ${creationCount + 10} valid groups from one model response`, async t => {
  const { repository, agentId } = fixture(t);
  const triggerMemoryIds = [];
  const addEvent = (title, content, trigger = true) => {
    const memory = repository.upsertMemory({ id: title, agentId, kind: 'event', layer: 'episodic', title, content,
      subjectRole: 'user', subjectKey: 'lin' });
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: title, content });
    repository.linkSource(memory.id, source.id);
    if (trigger) triggerMemoryIds.push(memory.id);
    return memory.id;
  };
  const projects = Array.from({ length: creationCount }, (_, index) => {
    const title = `Project ${index + 1}`;
    return { title, first: addEvent(`${title} started`, `Lin started ${title}.`),
      second: addEvent(`${title} delivered`, `Lin delivered ${title}.`) };
  });
  const classes = Array.from({ length: 10 }, (_, index) => {
    const title = `Class ${index + 1}`;
    const registered = addEvent(`${title} registration`, `Lin registered for ${title}.`, false);
    const attended = addEvent(`${title} attendance`, `Lin attended ${title}.`);
    const topic = repository.upsertTopic({ agentId, title, content: `Lin's participation in ${title}.`,
      subjectRole: 'user', subjectKey: 'lin' });
    repository.linkMemoryToTopic({ agentId, topicId: topic.id, memoryId: registered });
    repository.upsertEdge({ agentId, fromMemoryId: attended, toMemoryId: registered, relation: 'associated_with', weight: 1 });
    return { title, attended };
  });
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds, organizeNewMemories: true });
  const calls = [];
  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture',
      maximumTransportAttempts: 1 },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body), input = JSON.parse(payload.messages[1].content);
      let output;
      if (input.groups) {
        assert.equal(input.groups.length, projects.length);
        output = Object.fromEntries(input.groups.map(group => [group.key, {
          title: input.memories.find(memory => memory.id === group.memberIds[0]).title,
          content: input.memories.filter(memory => group.memberIds.includes(memory.id)).map(memory => memory.content).join(' '),
        }]));
      } else {
        const reference = (items, title) => {
          const item = items.find(entry => entry.title === title);
          assert.ok(item, `Missing model reference for ${title}`);
          return item.id;
        };
        output = {
          creations: projects.map(({ title, first, second }) => ({ kind: 'episode', title, content: '', firstMemberId: reference(input.memories, first),
            secondMemberId: reference(input.memories, second), additionalMemberIds: [], subjectRole: 'user', subjectKey: 'lin',
            actorRoles: [], confidence: 0.9, rationale: 'The same project was started and delivered.' })),
          attachments: classes.map(({ title, attended }) => ({
            targetMemoryId: reference(input.candidateContainers, title),
            memberIds: [reference(input.memories, attended)], confidence: 0.9 })),
        };
      }
      return Response.json({ model: 'fixture', choices: [{ message: { content: JSON.stringify(output) } }] });
    },
  });
  const generator = Object.assign(async request => {
    calls.push(request.schemaName);
    assertMemoryTaskRequest(request);
    const { creations, attachments } = (request.modelSchema || request.schema).properties;
    if (creations && attachments) {
      assert.equal(creations.maxItems, undefined);
      assert.equal(attachments.maxItems, undefined);
    }
    const generation = await native(request);
    validateMemoryTaskOutput(request, generation.output);
    return generation;
  }, { measureRequest: native.measureRequest });
  const run = () => runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator,
    structureOptions: { maximumRequestCharacters: 80_000 } });
  const result = await run();
  assert.equal(result.status, 'completed', result.run.error_message);
  const proposals = repository.listStructureProposals(agentId);
  assert.equal(proposals.filter(proposal => proposal.operation === 'create').length, creationCount);
  assert.equal(proposals.filter(proposal => proposal.operation === 'attach').length, classes.length);
  assert.ok(proposals.every(proposal => proposal.review_state === 'pending'
    && repository.getMemory(proposal.result_memory_id)?.status === 'active'));
  assert.equal((await run()).status, 'already-finished');
  assert.deepEqual(calls, ['memory-structure-memberships-v1', STRUCTURE_SUMMARY_BATCH_NAME]);
});

test('a truncated summary reply saves the complete group and retries only the unfinished group', async t => {
  const directory = createTestDirectory(path.join(os.tmpdir(), 'planned-organization-'));
  const databasePath = path.join(directory, 'memory.db');
  const f = fixture(t, databasePath); let decisions = 0, summaries = 0;
  const generator = async request => {
    if (request.schemaName === 'memory-organization-decisions-v2') {
      decisions++;
      return { output: { structure: { proposals: [creation(['old','closed']), creation(['cancelled','refund'], 'Refund')] }, relations: { proposals: [] } } };
    }
    summaries++;
    if (summaries === 1) {
      assert.equal(request.schemaName, STRUCTURE_SUMMARY_BATCH_NAME);
      const [visit, refund] = JSON.parse(request.input).groups;
      const completed = JSON.stringify({ [visit.key]: { title: 'Visit', content: 'The planned museum visit encountered a closure.' } });
      const truncated = completed.slice(0, -1) + ',' + JSON.stringify(refund.key) + ':{"title":';
      return summaryJsonReply(truncated, { finishReason: 'length' })(request);
    }
    assert.equal(request.schemaName, singleSummaryName);
    assert.deepEqual(JSON.parse(request.input).members.map(m => m.title).sort(), ['cancelled','refund']);
    return { output: summaryResult(request, { title: 'Refund', content: 'Cancellation led to a refund.' }) };
  };
  generator.supportsCombinedConsolidation = true;
  const run = () => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal((await run()).status, 'completed');
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 2);
  f.database.close();
  f.database = closeAfterTests(openMemoryDatabase(databasePath));
  f.repository = new MemoryRepository(f.database);
  const second = await run(); assert.equal(second.status, 'already-finished', second.error);
  assert.equal(decisions, 1); assert.equal(summaries, 2);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 2);
});

test('partitioned membership decisions extend one planned group and summarize all final members once', async t => {
  const f = fixture(t); let summaries = 0, decisions = 0;
  ['old','closed','cancelled','refund'].forEach((id, index) => f.database.prepare('UPDATE memory_nodes SET event_start = ? WHERE id = ?')
    .run(`2026-01-0${index + 1}T08:00:00.000Z`, id));
  f.plan = planMemoryConsolidation({ ...f, triggerMemoryIds: ['closed','cancelled','refund'], organizeNewMemories: true });
  const generator = Object.assign(async request => {
    const input = JSON.parse(request.input);
    if (request.schemaName === singleSummaryName) {
      summaries++;
      assert.deepEqual(new Set(JSON.parse(request.input).members.map(memory => memory.title)), new Set(['old','closed','cancelled','refund']));
      return { output: summaryResult(request, { title: 'Museum visit', content: 'The planned visit was cancelled because the museum closed; Lin received a refund.' }) };
    }
    assert.equal(request.schemaName, 'memory-structure-memberships-v1'); decisions++;
    assert.equal(f.repository.listStructureProposals(f.agentId).length, 0, 'Incomplete membership has no materialized intermediate summary.');
    const target = input.candidateContainers.find(container => container.planned);
    if (target) assert.ok(target.eventStart, 'Later parts can distinguish a planned episode by its derived time boundary.');
    const additions = input.memories.filter(memory => !target?.memberIds.includes(memory.id)).map(memory => memory.id);
    return { output: { proposals: !additions.length ? [] : target
      ? [{ operation: 'attach', targetMemoryId: target.id, memberIds: additions, confidence: 0.9, rationale: 'Later stages of the same visit.' }]
      : additions.length >= 2 ? [creation(additions)] : [] } };
  }, { assertRequestBudget(request) {
    if (request.schemaName === 'memory-structure-memberships-v1' && JSON.parse(request.input).memories.length > 2) throw memoryBudgetError('Two complete memories fit this fixture budget.');
  } });
  const result = await runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator });
  assert.equal(result.status, 'completed', result.error);
  assert.ok(decisions > 1); assert.equal(summaries, 1);
  const proposals = f.repository.listStructureProposals(f.agentId);
  assert.equal(proposals.length, 1);
  assert.deepEqual(new Set(proposals[0].memberIds), new Set(['old','closed','cancelled','refund']));
  assert.equal(proposals[0].event_start, '2026-01-01T08:00:00.000Z');
  assert.equal(proposals[0].event_end, '2026-01-04T08:00:00.000Z');
});

test('episode boundaries preserve single days and use plan dates only for all-planned members', () => {
  const timeZone = 'America/Los_Angeles';
  const plan = { kind: 'plan', eventDate: '2026-06-01' };
  const open = { kind: 'open_loop', eventDate: '2026-06-05' };
  const fact = { kind: 'event', eventDate: '2026-06-03' };
  assert.deepEqual(deriveEpisodeBoundary([plan, fact, open], timeZone),
    { eventDate: '2026-06-03', eventStart: null, eventEnd: null });
  assert.deepEqual(deriveEpisodeBoundary([plan, open], timeZone),
    { eventDate: null, eventStart: '2026-06-01', eventEnd: '2026-06-05' });
  assert.deepEqual(deriveEpisodeBoundary([plan, { kind: 'event' }], timeZone),
    { eventDate: null, eventStart: null, eventEnd: null });
  assert.deepEqual(deriveEpisodeBoundary([
    { kind: 'event', eventStart: '2026-06-04T02:30:00-02:00' }, { kind: 'event', eventEnd: '2026-06-05' },
  ], timeZone), { eventDate: null, eventStart: '2026-06-03', eventEnd: '2026-06-05' });
  assert.deepEqual(deriveEpisodeBoundary([
    { kind: 'event', eventStart: '2026-06-04T04:30:00Z' }, { kind: 'event', eventEnd: '2026-06-04' },
  ], timeZone), { eventDate: null, eventStart: '2026-06-03', eventEnd: '2026-06-04' });
});

test('a new topic defines its scope in the first batch and later memberships can be withdrawn independently', async () => {
  const databasePath = path.join(createTestDirectory(path.join(os.tmpdir(), 'suzu-topic-scope-')), 'memory.db');
  const database = closeAfterTests(openMemoryDatabase(databasePath));
  const repository = new MemoryRepository(database), agentId = 'owner';
  const records = [['shift-1', 'Lin washed glasses after the evening bar shift.'],
    ['shift-2', 'Lin closed the bar after a quiet shift.'], ['shift-3', 'Lin counted the bar receipts during another shift.'],
    ['at-home', 'Lin kept the window closed at home during the heat.'], ['errand', 'Lin bought new shoelaces.']];
  const memoryIds = records.map(([id, content], index) => {
    const knownAt = `2026-01-0${index + 1}T08:00:00.000Z`;
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content });
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: id, content, knownAt,
      subjectRole: 'user', subjectKey: 'lin' });
    repository.linkSource(id, source.id);
    return id;
  });
  const initialMembers = memoryIds.slice(0, 2), addition = memoryIds[2], laterMembers = memoryIds.slice(2);
  repository.upsertEdge({ agentId, fromMemoryId: addition, toMemoryId: initialMembers[0], relation: 'associated_with', weight: 1 });
  const groups = [initialMembers, laterMembers].map(memoryIds => ({ memoryIds }));
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: memoryIds, organizeNewMemories: true,
    metadata: { newMemoryPlan: { groups, version: 2 } } });
  const content = "Lin's work shifts and closing duties at the bar.";
  const calls = [];
  const generator = Object.assign(async request => {
    calls.push(request.schemaName);
    assertMemoryTaskRequest(request);
    assert.ok(!request.schemaName.startsWith('memory-structure-summary'), 'The first grouping already supplied the topic scope.');
    const input = JSON.parse(request.modelInput);
    const ids = new Map(input.memories.map(memory => [memory.title, memory.id]));
    const later = ids.has(addition);
    const structure = { creations: [], attachments: [] };
    if (later) {
      assert.deepEqual([...ids.keys()].sort(), laterMembers.slice().sort());
      assert.ok(input.historicalMaterial.memories.some(memory => memory.title === initialMembers[0]));
      const target = input.candidateContainers.find(container => container.planned);
      assert.equal(target?.content, content);
      const scope = input.selectionScope.attachments.targets.find(item => item.targetMemoryId === target.id);
      for (const name of laterMembers) assert.ok(scope.memberIds.includes(ids.get(name)));
      structure.attachments.push({ targetMemoryId: target.id, confidence: 0.9, memberIds: [ids.get(addition)] });
    } else {
      structure.creations.push({ kind: 'topic', title: 'Bar shifts', content, subjectRole: 'user', subjectKey: 'lin', actorRoles: [],
        firstMemberId: ids.get(initialMembers[0]), secondMemberId: ids.get(initialMembers[1]), additionalMemberIds: [],
        confidence: 0.9, rationale: 'Repeated work at the same bar.' });
    }
    const output = request.decodeOutput({ structure, relations: { proposals: [] },
      ...(input.continuityEvents ? { continuity: noContinuation(input.continuityEvents) } : {}) });
    validateMemoryTaskOutput(request, output);
    return { output };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });
  const options = { agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator };
  const result = await runMemoryConsolidation({ repository, ...options });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(calls.length, 2);
  const proposals = repository.listStructureProposals(agentId);
  const created = proposals.find(proposal => proposal.operation === 'create');
  const attached = proposals.find(proposal => proposal.operation === 'attach');
  const topicId = created.result_memory_id;
  assert.deepEqual(new Set(result.run.structureProposalIds), new Set([created.id, attached.id]));
  assert.deepEqual(created.memberIds, initialMembers);
  assert.deepEqual(attached.memberIds, [addition]);
  assert.equal(attached.result_memory_id, topicId);
  assert.ok(proposals.every(proposal => proposal.review_state === 'pending'));
  database.close();
  const reopened = new MemoryRepository(closeAfterTests(openMemoryDatabase(databasePath)));
  const topic = () => reopened.getMemory(topicId);
  const members = () => reopened.listTopicMembers({ agentId, topicId }).map(member => member.id).sort();
  assert.deepEqual(members(), [...initialMembers, addition]);
  assert.equal(topic().content, content);
  assert.equal(topic().known_at, '2026-01-02T08:00:00.000Z');
  assert.deepEqual(topic().metadata.structureSummaryMaterial.memoryIds, initialMembers);
  assert.equal((await runMemoryConsolidation({ repository: reopened, ...options })).status, 'already-finished');
  for (const [proposalId, action] of [[created.id, 'accept'], [attached.id, 'dismiss']]) {
    resolveMemoryStructureProposal(reopened, { agentId, proposalId, action });
  }
  assert.equal(topic().content, content);
  assert.equal(topic().metadata.structureSummaryRevision, undefined);
  assert.deepEqual(members(), initialMembers);
  assert.equal(calls.length, 2);
});

test('planned organization decodes and applies attachments across real spaces while excluding imagined events', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const studio = { reality: 'real', worldId: 'studio', worldFrame: 'physical' };
  const group = { reality: 'real', worldId: 'museum-group', worldFrame: 'unknown' };
  const addEvent = (id, content, world, eventStart) => {
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content, occurredAt: eventStart, ...world });
    const memory = repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: id, content,
      eventStart, knownAt: eventStart, subjectRole: 'user', subjectKey: 'lin', ...world });
    repository.linkSource(id, source.id);
    return memory;
  };
  const original = addEvent('visit', 'Lin toured the space exhibit at the museum.', studio, '2026-07-11T08:00:00Z');
  const photos = addEvent('photos', 'Lin shared photos of the space exhibit in the group chat.', group, '2026-07-12T08:00:00Z');
  const imagined = [
    ['novel', 'A novel describes an imaginary tour of the space exhibit.', { reality: 'fictional', worldId: 'novel', worldFrame: 'fictional' }],
    ['dream', 'Lin dreamed of touring an exhibit on the moon.', { reality: 'fictional', worldId: 'dream', worldFrame: 'dream' }],
    ['roleplay', 'Lin pretended to give a tour of the space exhibit.', { reality: 'roleplay', worldId: 'museum-group', worldFrame: 'unknown' }],
  ].map(([id, content, world]) => addEvent(id, content, world, photos.event_start));
  const episode = repository.upsertEpisode({ agentId, title: 'Museum visit', content: original.content, ...studio });
  const topic = repository.upsertTopic({ agentId, title: 'Space exhibits', content: 'Lin takes an interest in space exhibits.', ...studio });
  const reflection = repository.upsertMemory({ id: 'reflection', agentId, kind: 'reflection', layer: 'semantic',
    title: 'Quiet exhibits', content: 'Lin found it easier to concentrate in the quiet exhibit.', subjectRole: 'user',
    subjectKey: 'lin', ...studio });
  const reflectionSource = repository.upsertSource({ agentId, sourceKind: 'conversation_turn', externalId: reflection.id,
    content: reflection.content, occurredAt: photos.event_start, knownAt: '2026-07-12T14:00:00Z' });
  repository.linkSource(reflection.id, reflectionSource.id);
  repository.linkMemoryToEpisode({ agentId, episodeId: episode.id, memoryId: original.id });
  repository.linkMemoryToTopic({ agentId, topicId: topic.id, memoryId: original.id });
  repository.upsertEdge({ agentId, fromMemoryId: photos.id, toMemoryId: original.id, relation: 'associated_with', weight: 1 });
  const plan = planMemoryConsolidation({ repository, agentId, organizeNewMemories: true,
    triggerMemoryIds: [photos.id, reflection.id, ...imagined.map(memory => memory.id)] });

  const summary = 'Lin toured the space exhibit and shared photographs with the group chat.';
  let decisions = 0;
  const generator = Object.assign(async request => {
    if (request.schemaName === singleSummaryName) {
      return { output: { title: episode.title, content: summary } };
    }
    const input = JSON.parse(request.modelInput);
    assert.equal(request.schemaName, ORGANIZATION_SCHEMA_NAME);
    decisions++;
    const references = new Map(input.memories.map(({ title, id }) => [title, id]));
    assert.ok(input.memoryDefaults);
    for (const memory of [photos, reflection, ...imagined]) {
      const wire = input.memories.find(row => row.title === memory.title);
      const withDefaults = { ...input.memoryDefaults, ...wire };
      for (const [camel, snake] of Object.entries({ worldId: 'world_id', worldFrame: 'world_frame',
        reality: 'reality', temporalState: 'temporal_state', layer: 'layer', subjectRole: 'subject_role', subjectKey: 'subject_key' })) {
        assert.equal(withDefaults[camel], memory[snake]);
      }
    }
    assert.match(references.get(photos.title), /^e[1-9][0-9]*$/u);
    assert.match(references.get(reflection.title), /^m[1-9][0-9]*$/u);
    assert.ok(input.candidateContainers.every(container => /^c[1-9][0-9]*$/u.test(container.id)));
    const availableEvents = [...input.memories, ...input.historicalMaterial.memories].filter(row => row.kind === 'event');
    assert.ok(input.continuityEvents.length);
    for (const { memoryId, candidateIds } of input.continuityEvents) {
      assert.ok(candidateIds.every(id => id !== memoryId && availableEvents.some(event => event.id === id)));
    }
    assert.ok(!Object.hasOwn(input, 'candidatePools'));
    const source = input.sourceRecords.find(item => item.content === reflection.content);
    assert.equal(source.knownAt, '2026-07-12T22:00:00.000+08:00');
    assert.ok(!Object.hasOwn(source, 'sourceKind') && !Object.hasOwn(source, 'recordedAt'));
    const { memoryId, candidateId } = request.modelSchema.properties.continuity.properties.matches.items.properties;
    assert.ok(!Object.hasOwn(memoryId, 'pattern') && !Object.hasOwn(candidateId, 'pattern'));
    const decode = attachments => request.decodeOutput({ structure: { creations: [], attachments }, relations: { proposals: [] },
      ...(input.continuityEvents ? { continuity: noContinuation(input.continuityEvents) } : {}) });
    const attachment = (targetMemoryId, memoryId) => ({ targetMemoryId, confidence: 0.9, memberIds: [memoryId] });
    const attachments = [episode, topic].map(container => {
      const target = input.candidateContainers.find(candidate => candidate.title === container.title);
      assert.ok(target);
      const allowed = input.selectionScope.attachments?.targets.find(item => item.targetMemoryId === target.id);
      assert.ok(allowed?.memberIds.includes(references.get(photos.title)), 'The real group event must be a selectable member.');
      for (const memory of imagined) {
        const ref = references.get(memory.title);
        assert.ok(ref);
        assert.ok(!allowed.memberIds.includes(ref));
        assert.equal(decode([attachment(target.id, ref)]).structure.proposals[0].code, 'MEMORY_ORGANIZATION_INVALID_SELECTION');
      }
      return attachment(target.id, references.get(photos.title));
    });
    const output = decode(attachments);
    assert.deepEqual(output.structure.proposals.map(proposal => [proposal.targetMemoryId, proposal.memberIds]), [
      [episode.id, [photos.id]], [topic.id, [photos.id]],
    ]);
    validateMemoryTaskOutput(request, output);
    return { output };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });
  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(decisions, 1);
  const proposals = result.structure.proposed;
  assert.equal(proposals.length, 2);
  assert.ok(proposals.every(proposal => proposal.review_state === 'pending'));
  const episodeMembers = () => repository.listEpisodeMembers({ agentId, episodeId: episode.id }).map(member => member.id).sort();
  const topicMembers = () => repository.listTopicMembers({ agentId, topicId: topic.id }).map(member => member.id).sort();
  assert.deepEqual(episodeMembers(), [photos.id, original.id]);
  assert.deepEqual(topicMembers(), [photos.id, original.id]);
  assert.equal(repository.getMemory(episode.id).event_end, photos.event_start);
  assert.equal(repository.getMemory(episode.id).content, summary);
  assert.equal(repository.getMemory(topic.id).content, topic.content);
  resolveMemoryStructureProposal(repository, { agentId, proposalId: proposals.find(proposal => proposal.kind === 'episode').id, action: 'dismiss' });
  assert.deepEqual(episodeMembers(), [original.id]);
  assert.deepEqual(topicMembers(), [photos.id, original.id]);
});

function seedVisitEpisode({ repository, agentId }) {
  const proposal = proposeMemoryStructure(repository, { ...creation(['old', 'closed']), agentId,
    content: 'Lin planned a visit and learned that the museum was closed.' });
  return repository.getMemory(proposal.result_memory_id);
}

async function addToVisit(f, episodeId, memberId, summarize, sibling) {
  f.repository.upsertEdge({ agentId: f.agentId, fromMemoryId: memberId, toMemoryId: 'closed', relation: 'associated_with', weight: 1 });
  const plan = planMemoryConsolidation({ ...f, triggerMemoryIds: [memberId], organizeNewMemories: true });
  const result = await runMemoryConsolidation({ ...f, runId: plan.id, structureGenerator: async request => {
    if (request.schemaName !== 'memory-structure-memberships-v1') {
      const output = summarize(request);
      return { output };
    }
    assert.ok(JSON.parse(request.input).candidateContainers.some(container => container.id === episodeId));
    return { output: { proposals: [{ operation: 'attach', targetMemoryId: episodeId, memberIds: [memberId], confidence: 0.92 },
      ...(sibling ? [sibling] : [])] } };
  } });
  assert.equal(result.status, 'completed', result.error);
  return result.structure.proposed.find(proposal => proposal.operation === 'attach');
}

test('a planned episode publishes only occurred bounds and recalculates them after an attachment is withdrawn', async t => {
  const f = fixture(t, ':memory:', { eventFieldsById: {
    old: { kind: 'plan', eventDate: '2026-05-06', temporalState: 'planned', stateFamily: 'goal' },
    closed: { eventDate: '2026-05-10' },
    cancelled: { eventStart: '2026-05-16T09:30:00Z' },
    refund: { eventEnd: '2026-05-19' },
  } });
  const plan = planMemoryConsolidation({ ...f, triggerMemoryIds: ['closed', 'cancelled'], organizeNewMemories: true });
  const generate = async request => request.schemaName === 'memory-structure-memberships-v1'
    ? { output: { proposals: [creation(['old', 'closed', 'cancelled'])] } }
    : { output: summaryResult(request, { title: 'Museum visit', content: 'The closure was announced and Lin cancelled the visit.' }) };
  const result = await runMemoryConsolidation({ ...f, runId: plan.id, structureGenerator: generate });
  assert.equal(result.status, 'completed', result.error);
  const [creationProposal] = result.structure.proposed;
  const read = () => f.repository.getMemory(creationProposal.result_memory_id);
  const dates = () => { const episode = read(); return [episode.event_date, episode.event_start, episode.event_end]; };
  assert.equal(creationProposal.review_state, 'pending');
  assert.deepEqual(dates(), [null, '2026-05-10', '2026-05-16']);

  const attachment = await addToVisit(f, read().id, 'refund', () => ({
    title: 'Museum visit', content: 'The closure was announced. Lin cancelled the visit and got a refund.',
  }));
  assert.deepEqual(dates(), [null, '2026-05-10', '2026-05-19']);
  resolveMemoryStructureProposal(f.repository, { agentId: f.agentId, proposalId: attachment.id, action: 'dismiss' });
  assert.deepEqual(dates(), [null, '2026-05-10', '2026-05-16']);
});

test('a mixed summary batch transmits only new episode members and can withdraw a same-text summary after restart', async t => {
  const databasePath = path.join(createTestDirectory(path.join(os.tmpdir(), 'episode-summary-')), 'memory.db');
  const f = fixture(t, databasePath), episode = seedVisitEpisode(f);
  f.repository.upsertEdge({ agentId: f.agentId, fromMemoryId: 'cancelled', toMemoryId: 'refund', relation: 'associated_with', weight: 1 });
  const attachment = await addToVisit(f, episode.id, 'cancelled', request => {
    assert.equal(request.schemaName, STRUCTURE_SUMMARY_BATCH_NAME);
    const { groups, memories } = JSON.parse(request.modelInput);
    const update = groups.find(group => group.previousSummary), creation = groups.find(group => group.memberIds);
    assert.deepEqual(update.previousSummary, { title: episode.title, content: episode.content });
    assert.deepEqual(memories.map(memory => memory.title).sort(), ['cancelled', 'refund']);
    assert.deepEqual(update.newMemberIds, [memories.find(memory => memory.title === 'cancelled').id]);
    assert.equal(creation.memberIds.length, 2);
    return { [update.key]: update.previousSummary,
      [creation.key]: { title: 'Refund', content: 'Lin cancelled the visit and received a refund.' } };
  }, creation(['cancelled', 'refund'], 'Refund'));
  assert.ok(attachment);
  const material = () => readStructureSummaryMaterial(f.repository, f.repository.getMemory(episode.id));
  assert.deepEqual(material().memoryIds, ['cancelled', 'closed', 'old']);
  assert.equal(f.repository.getMemory(episode.id).metadata.structureSummaryProposalId, attachment.id);
  resolveMemoryStructureProposal(f.repository, { agentId: f.agentId, proposalId: attachment.id, action: 'accept' });
  f.database.close();
  f.repository = new MemoryRepository(closeAfterTests(openMemoryDatabase(databasePath)));
  resolveMemoryStructureProposal(f.repository, { agentId: f.agentId, proposalId: attachment.id, action: 'dismiss' });
  assert.equal(f.repository.getMemory(episode.id).content, episode.content);
  assert.deepEqual(material().memoryIds, ['closed', 'old']);
  assert.deepEqual(f.repository.listEpisodeMembers({ agentId: f.agentId, episodeId: episode.id }).map(memory => memory.id).sort(), ['closed', 'old']);
});

for (const changed of ['edit', 'delete', 'source']) test(`episode append uses full surviving evidence after ${changed}`, async t => {
  const f = fixture(t), episode = seedVisitEpisode(f);
  if (changed === 'edit') f.repository.editMemoryManually({ agentId: f.agentId, memoryId: 'old', patch: { content: 'Lin planned a morning visit.' } });
  if (changed === 'delete') f.repository.setMemoryDeleted({ agentId: f.agentId, memoryId: 'old' });
  if (changed === 'source') f.repository.upsertSource({ agentId: f.agentId, sourceKind: 'conversation', externalId: 'evidence',
    content: 'Correction: Lin cancelled the planned visit because the museum was closed.' });
  const summary = await generateStructureSummary({ ...f, memoryId: episode.id, extraMemberIds: ['cancelled'], generator: async request => {
    const input = JSON.parse(request.input);
    assert.equal(input.previousSummary, undefined);
    assert.deepEqual(input.members.map(memory => memory.title).sort(), changed === 'delete' ? ['cancelled', 'closed'] : ['cancelled', 'closed', 'old']);
    if (changed === 'edit') assert.equal(input.members.find(memory => memory.title === 'old').content, 'Lin planned a morning visit.');
    return { output: { title: 'Museum', content: 'Lin cancelled the visit after learning that the museum was closed.' } };
  } });
  summary.assertCurrent();
});

test('an episode summary uses the stored plan date', async t => {
  const f = fixture(t), episode = seedVisitEpisode(f);
  const source = f.repository.upsertSource({ agentId: f.agentId, sourceKind: 'conversation', externalId: 'invite',
    occurredAt: '2026-09-05T16:23:00Z', speaker: 'Lin', content: 'Would you like to join our museum visit next Sunday?' });
  f.repository.upsertMemory({ id: 'invite', agentId: f.agentId, kind: 'event', layer: 'episodic', title: 'Museum visit',
    content: 'Lin and Mira agreed to visit the museum next Sunday.', eventDate: '2026-09-13', temporalState: 'planned',
    knownAt: '2026-09-07T01:00:00Z',
    metadata: { eventTimeSourceId: source.id } });
  f.repository.linkSource('invite', source.id);
  const summary = await generateStructureSummary({ ...f, memoryId: episode.id, extraMemberIds: ['invite'], generator: async request => {
    const { newMembers, members } = JSON.parse(request.modelInput ?? request.input);
    const [invite] = (newMembers ?? members).filter(member => member.eventDate === '2026-09-13');
    assert.equal(invite.temporalState, 'planned');
    assert.equal(invite.sourceDate, '2026-09-06');
    assert.equal(invite.source, undefined);
    return { output: { title: 'Museum visit', content: 'Lin and Mira agreed to visit the museum on September 13.' } };
  } });
  assert.match(summary.content, /on September 13/u);
  assert.equal(f.repository.getMemory('invite').metadata.eventTimeSourceId, source.id);
});

test('episode summaries receive the original report dates alongside member event weeks', async t => {
  const f = fixture(t), { repository, agentId } = f;
  const cocoWeek = { startDate: '2023-07-24', endDate: '2023-07-30', precision: 'week' };
  const shadowWeek = { startDate: '2023-07-31', endDate: '2023-08-06', precision: 'week' };
  const report = (id, occurredAt, content) => repository.upsertSource({ agentId, sourceKind: 'conversation',
    externalId: id, occurredAt, content });
  const coco = report('coco-report', '2023-08-10T16:10:00Z', 'I got a puppy named Coco two weeks ago.');
  const shadow = report('shadow-report', '2023-08-13T07:14:00Z', 'I adopted Shadow from a shelter last week.');
  for (const [id, content, source, range] of [
    ['coco', 'Lin got Coco two weeks before the message.', coco, cocoWeek],
    ['shadow', 'Lin adopted Shadow the week before the message.', shadow, shadowWeek],
  ]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: id, content,
      metadata: { eventTimeRange: range, ...(id === 'coco' && { eventTimeSourceId: source.id }) } });
    repository.linkSource(id, source.id);
  }
  repository.linkSource('coco', shadow.id);
  repository.upsertMemory({ id: 'puppy-state', agentId, kind: 'fact', layer: 'semantic',
    content: 'Lin named the shelter puppy Shadow.', eventDate: '2023-08-13' });
  const memberIds = ['coco', 'shadow', 'puppy-state'];
  const bounds = deriveEpisodeBoundary(memberIds.map(id => repository.getMemory(id)), repository.timeZone);
  assert.deepEqual(bounds, { eventDate: null, eventStart: '2023-07-24', eventEnd: '2023-08-13' });
  const proposal = proposeMemoryStructure(repository, { ...creation(memberIds, 'Puppy adoptions'), ...bounds,
    agentId, content: 'Lin adopted two puppies.' });
  const episode = repository.getMemory(proposal.result_memory_id);
  assert.deepEqual([episode.event_date, episode.event_start, episode.event_end], [null, '2023-07-24', '2023-08-13']);

  await generateStructureSummary({ ...f, memoryId: episode.id, generator: async request => {
    const { members } = JSON.parse(request.modelInput ?? request.input);
    const byTitle = new Map(members.map(member => [member.title, member]));
    assert.deepEqual(byTitle.get('coco').eventTimeRange, cocoWeek);
    assert.equal(byTitle.get('coco').sourceDate, '2023-08-11');
    assert.deepEqual(byTitle.get('shadow').eventTimeRange, shadowWeek);
    assert.equal(byTitle.get('shadow').sourceDate, '2023-08-13');
    assert.equal(members.find(member => member.eventDate === '2023-08-13').sourceDate, undefined);
    return { output: { title: 'Puppy adoptions', content: 'Lin adopted Coco and Shadow.' } };
  } });
});

test('typed episodes append only previousSummary and the new members on consecutive requests', async t => {
  const f = fixture(t), { repository, agentId } = f;
  const user = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'lin', displayName: '用户' }).entity;
  const assistant = repository.ensureActorEntity({ agentId, actorRole: 'agent', actorKey: 'owner', displayName: '助手' }).entity;
  const text = (person, suffix) => ({ text: '人物' + suffix, personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: person.id }] });
  for (const [id, person, suffix] of [['old', user, '订了票。'], ['closed', user, '发现闭馆。'],
    ['cancelled', assistant, '帮忙取消了订单。'], ['refund', user, '收到退款。']]) {
    repository.editMemoryManually({ agentId, memoryId: id, patch: { content: text(person, suffix) } });
  }
  const proposal = proposeMemoryStructure(repository, { ...creation(['old', 'closed'], '参观'), agentId,
    content: text(user, '订票后发现了闭馆。') });
  const episode = repository.getMemory(proposal.result_memory_id);
  let calls = 0;
  const firstText = '⟦P1⟧订票后发现闭馆，⟦P2⟧帮忙取消订单。';
  for (const [member, previous, addition, result] of [
    ['cancelled', '⟦P1⟧订票后发现了闭馆。', '⟦P2⟧帮忙取消了订单。', firstText],
    ['refund', firstText, '⟦P1⟧收到退款。', '⟦P2⟧帮助取消订单后，⟦P1⟧收到了退款。'],
  ]) {
    const attached = await addToVisit(f, episode.id, member, request => {
      calls++;
      const { previousSummary, newMembers, members, people, relationships } = JSON.parse(request.input);
      assert.equal(previousSummary.content, previous);
      assert.deepEqual(newMembers.map(row => row.content), [addition]);
      assert.equal(members, undefined);
      assert.deepEqual(people, { P1: ['用户', '用户'], P2: ['助手', '助手'] });
      assert.deepEqual(relationships, []);
      return { title: episode.title, content: result };
    });
    assert.ok(attached);
  }
  assert.equal(calls, 2);
  const current = repository.getMemory(episode.id);
  assert.deepEqual(repository.listMemoryPersonSpans(episode.id).content.map(span => span.entity_id), [assistant.id, user.id]);
  assert.deepEqual(readStructureSummaryMaterial(repository, current).memoryIds, ['cancelled', 'closed', 'old', 'refund']);

  const assertUnchanged = async () => {
    assert.equal(structureSummaryNeedsRefresh(repository, agentId, episode.id), false);
    const pending = repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] });
    assert.ok(!pending.some(task => task.payload.memoryIds.includes(episode.id)));
    await runSemanticTaskMaintenance({ repository, agentId,
      structureGenerator: async () => { calls++; throw new Error('Unexpected summary generation.'); } });
    assert.equal(calls, 2);
    assert.deepEqual(repository.getMemory(episode.id), current);
  };
  const report = (id, stateFamily, content, draft) => {
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content });
    repository.upsertMemory({ id, agentId, kind: stateFamily === 'relationship' ? 'relationship' : 'fact',
      layer: stateFamily === 'relationship' ? 'relational' : 'semantic', content, stateFamily,
      representationLayer: 'reported', subjectRole: 'user', subjectKey: 'lin', temporalState: 'current',
      metadata: { reportedStateDraft: draft } });
    repository.linkSource(id, source.id, 'reported_state_create', { authority: 'subject_firsthand' });
  };
  report('visit-host-name', 'identity', '我叫许弦。', { identityClaim: { identityField: 'name', valueText: '许弦' } });
  assert.ok(listPersonFacts(repository, agentId, { name: '许弦' }).some(fact => fact.holder_entity_id === user.id));
  await assertUnchanged();
  report('visit-host-relation', 'relationship', '我和助手是搭档。', {
    holderEntityId: user.id, counterpart: { role: 'agent', key: 'owner', entityId: assistant.id },
    relationshipView: { relationType: 'other', expressedDirection: 'holder_to_counterpart', polarity: 'affirmed' },
  });
  assert.ok(listPersonFacts(repository, agentId, { entityIds: [user.id] }).some(fact => fact.counterpart_entity_id === assistant.id));
  await assertUnchanged();
  for (const memoryId of ['visit-host-name', 'visit-host-relation']) repository.setMemoryDeleted({ agentId, memoryId });
  assert.deepEqual(listPersonFacts(repository, agentId, { entityIds: [user.id, assistant.id] }), []);
  await assertUnchanged();
});

test('organization caps persisted and planned targets together and reserves the strongest existing candidates', t => {
  const { repository, agentId } = fixture(t);
  const addTopic = (title, content, memberIds = ['old', 'closed']) => proposeMemoryStructure(repository,
    { ...creation(memberIds, title), kind: 'topic', agentId, content }).result_memory_id;
  const duplicates = ['重复主题 A', '重复主题 Ａ'].map(title => addTopic(title, '同一稳定范围', ['closed', 'refund']));
  assert.equal(new Set(duplicates).size, 2);
  for (let i = 0; i < 14; i++) addTopic('邻近主题 ' + i, '主题范围 ' + i);
  const strongest = addTopic('最直接的主题', '本次参观的资料', ['old', 'refund']);
  const episode = seedVisitEpisode({ repository, agentId });
  const structurePlans = Array.from({ length: 4 }, (_, i) => ({ ...creation(['closed', 'refund'], '待写主题 ' + i),
    id: 'plan-' + i, kind: 'topic', summary: { title: '待写主题 ' + i, content: '主题范围' },
    inputVersion: readOrganizationInput(repository, agentId, ['closed', 'refund']) }));
  const generator = () => { throw new Error('Planning does not call the generator.'); };
  const packet = prepareOrganizationPart(newOrganizationPart('cap', ['refund']), {
    repository, agentId, structurePlans, includeContinuity: false, budget: organizationBudget(generator),
    selectionPolicy: { maximumCandidates: null },
  });
  assert.ok(!packet.budgetOverflow);
  const { candidateContainers } = JSON.parse(packet.request.input);
  assert.equal(candidateContainers.length, 10);
  assert.ok(candidateContainers.some(row => row.id === strongest));
  assert.ok(candidateContainers.some(row => row.id === episode.id));
  assert.ok(candidateContainers.some(row => row.planned));
  assert.equal(candidateContainers.filter(row => duplicates.includes(row.id)).length, 1);
});

test('organization preserves equal titles with different topic contents and separate times on the same day', t => {
  const day = '2026-10-20';
  const { repository, agentId } = fixture(t, ':memory:', { eventFieldsById: {
    old: { eventDate: day, eventStart: day + 'T00:00:00Z' }, closed: { eventDate: day, eventStart: day + 'T01:00:00Z' },
    cancelled: { eventDate: day, eventStart: day + 'T08:00:00Z' }, refund: { eventDate: day, eventStart: day + 'T09:00:00Z' },
  } });
  repository.upsertEdge({ agentId, fromMemoryId: 'refund', toMemoryId: 'closed', relation: 'associated_with', weight: 1 });
  const topics = ['美术馆展览的参观时间及拼车约定。', '社区志愿活动的交通和场地。'].map(content =>
    proposeMemoryStructure(repository, { ...creation(['closed', 'refund'], '活动安排'), kind: 'topic', agentId, content }).result_memory_id);
  const episodes = [['old', 'closed'], ['cancelled', 'refund']].map((memberIds, index) =>
    proposeMemoryStructure(repository, { ...creation(memberIds, '工作室签到'), agentId, content: '工作室进门签到。',
      eventDate: day, eventStart: day + (index ? 'T08:00:00Z' : 'T00:00:00Z'),
      eventEnd: day + (index ? 'T09:00:00Z' : 'T01:00:00Z') }).result_memory_id);
  const packet = prepareOrganizationPart(newOrganizationPart('separate-scopes', ['refund']), {
    repository, agentId, includeContinuity: false, budget: organizationBudget(() => {}),
    selectionPolicy: { maximumCandidates: null },
  });
  const { candidateContainers } = JSON.parse(packet.request.input);
  assert.deepEqual(new Set(candidateContainers.filter(row => topics.includes(row.id)).map(row => row.id)), new Set(topics));
  const retainedEpisodes = candidateContainers.filter(row => episodes.includes(row.id));
  assert.deepEqual(new Set(retainedEpisodes.map(row => row.id)), new Set(episodes));
  assert.equal(new Set(retainedEpisodes.map(row => row.eventStart)).size, 2);
  assert.ok(retainedEpisodes.every(row => row.eventDate === day));
});

test('a complete summary can exceed the default target and still update its container', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const content = '看完了展览。' + '甲'.repeat(24_000) + '末尾还记着展览延长了开放时间。';
  const topic = repository.upsertTopic({ agentId, title: '展览', content: '这次看展的概要。' });
  repository.upsertMemory({ id: 'visit', agentId, kind: 'event', layer: 'episodic', content });
  repository.linkMemoryToTopic({ agentId, topicId: topic.id, memoryId: 'visit' });
  const summary = '参观了临时延长开放时间的展览。';
  let calls = 0;
  const result = await refreshStructureSummary({ repository, agentId, memoryId: topic.id, generator: async request => {
    calls++;
    assert.match(request.input, /末尾还记着展览延长了开放时间/u);
    assert.equal(request.maxOutputTokens, undefined);
    const total = measureModelInputTokens(request) + MODEL_TOKEN_BUDGETS.request.templateTokens + 384;
    assert.ok(total > 24_000, String(total));
    assert.deepEqual(request.budgetDiagnostics, { estimatedRequestTokens: total, targetRequestTokens: 24_000 });
    return { output: { title: topic.title, content: summary } };
  } });
  assert.equal(result.status, 'completed');
  assert.equal(calls, 1);
  assert.equal(repository.getMemory(topic.id).content, summary);
});

test('a summary reserves its template inside the declared context window', async t => {
  const f = fixture(t), episode = seedVisitEpisode(f);
  const contextTokenLimit = 4_000;
  const generator = summaryJsonReply({ title: episode.title, content: episode.content }, { checkPayload(payload) {
    const inputTokens = payload.messages.reduce((sum, { role, content }) => sum + countModelTokens(role) + countModelTokens(content),
      0);
    assert.ok(payload.max_tokens > 0);
    assert.equal(inputTokens + 512 + payload.max_tokens, contextTokenLimit);
  } });
  generator.contextTokenLimit = contextTokenLimit;
  const result = await refreshStructureSummary({ ...f, memoryId: episode.id, generator });
  assert.equal(result.status, 'completed');
});

test('withdrawing an older episode addition retains a later member and rebuilds its dependent summary', async t => {
  const f = fixture(t), episode = seedVisitEpisode(f);
  const before = await addToVisit(f, episode.id, 'cancelled', request => {
    assert.deepEqual(JSON.parse(request.input).newMembers.map(memory => memory.title), ['cancelled']);
    return { title: episode.title, content: 'Lin planned to visit the museum, then cancelled when it was closed.' };
  });
  await addToVisit(f, episode.id, 'refund', request => {
    const input = JSON.parse(request.input);
    assert.match(input.previousSummary.content, /cancelled/u);
    assert.deepEqual(input.newMembers.map(memory => memory.title), ['refund']);
    return { title: episode.title, content: 'Lin cancelled the visit when the museum was closed and received a refund.' };
  });
  resolveMemoryStructureProposal(f.repository, { agentId: f.agentId, proposalId: before.id, action: 'dismiss' });
  const receipts = [];
  const result = await refreshStructureSummary({ ...f, memoryId: episode.id,
    recordUsage: async receipt => receipts.push(receipt.requestId),
    generator: async request => {
      const input = JSON.parse(request.input);
      assert.equal(input.previousSummary, undefined);
      assert.deepEqual(input.members.map(memory => memory.title).sort(), ['closed', 'old', 'refund']);
      return { requestId: 'episode-summary', output: { title: episode.title, content: 'Lin planned to visit the closed museum and received a refund.' } };
    },
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(receipts, ['episode-summary']);
  assert.deepEqual(readStructureSummaryMaterial(f.repository, f.repository.getMemory(result.memoryId)).memoryIds, ['closed', 'old', 'refund']);
});

function splitOrganizationFixture(t, databasePath, maximumCandidates = 1) {
  const database = closeAfterTests(openMemoryDatabase(databasePath));
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'itinerary',
    content: 'Lin booked a museum visit and bought a rail ticket. The museum was closed and issued a refund. Because the museum closed, Lin took the train instead and arrived at the next stop.' });
  const museumSource = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'museum',
    content: 'Lin booked a museum visit. The museum was closed that day and returned the booking fee.' });
  const events = [
    ['a-closed', 'The museum was closed.'], ['b-refund', 'Lin received a museum refund.'],
    ['c-train', 'Lin took the train instead.'], ['d-arrived', 'Lin arrived at the next stop.'],
    ['museum-booking', 'Lin booked a museum visit.'], ['rail-ticket', 'Lin bought a rail ticket.'],
  ];
  for (const [id, content] of events) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: id, content,
      subjectRole: 'user', subjectKey: 'lin' });
    repository.linkSource(id, ['a-closed', 'b-refund', 'museum-booking'].includes(id) ? museumSource.id : source.id);
  }
  repository.upsertEdge({ agentId, fromMemoryId: 'a-closed', toMemoryId: 'museum-booking',
    relation: 'associated_with', weight: 1, confidence: 1 });
  repository.upsertEdge({ agentId, fromMemoryId: 'c-train', toMemoryId: 'rail-ticket',
    relation: 'associated_with', weight: 0.9, confidence: 1 });
  repository.upsertEdge({ agentId, fromMemoryId: 'a-closed', toMemoryId: 'c-train',
    relation: 'same_thread', weight: 1, confidence: 1 });
  const plan = planMemoryConsolidation({ repository, agentId,
    triggerMemoryIds: events.slice(0, 4).map(([id]) => id), maximumCandidates, organizeNewMemories: true });
  return { database, repository, agentId, source, museumSource, plan };
}

function splitOrganizationGenerator(generate) {
  return Object.assign(async request => {
    const scope = JSON.parse(request.input).relationContext;
    const proposals = await generate(scope);
    return { output: { structure: { proposals: [] }, relations: { proposals } } };
  }, {
    supportsCombinedConsolidation: true,
    assertRequestBudget(request) {
      const scope = JSON.parse(request.input).relationContext;
      if (scope?.anchorMemoryIds.length === 4) throw memoryBudgetError('Four anchors and their history exceed the request budget.');
    },
  });
}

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

test('automatic history keeps up to 24 ranked memories without changing the new groups', async t => {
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
    assert.ok(!sent.has(budget), 'One new group should use one request.');
    sent.set(budget, { anchorMemoryIds, candidateMemoryIds });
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
    assert.equal(result.run.metadata.organizationProgress.parts.length, 1);
  }
  const roomy = sent.get(8_000).candidateMemoryIds;
  assert.equal(new Set(roomy).size, 24);
  assert.ok(roomy.every(id => expected.has(id)));
  assert.ok(roomy.includes('transcript-detail') && roomy.includes('old'));
  assert.deepEqual(sent.get(2_900).anchorMemoryIds, sent.get(8_000).anchorMemoryIds);
  assert.ok(sent.get(2_900).candidateMemoryIds.includes('transcript-detail'));
  assert.deepEqual(sent.get(2_900).candidateMemoryIds, roomy.slice(0, sent.get(2_900).candidateMemoryIds.length));
  assert.ok(sent.get(2_900).candidateMemoryIds.length < roomy.length);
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

for (const changed of ['source', 'target', 'membership']) test(`planned summaries invalidate changed ${changed} and replan with current evidence`, async t => {
  const f = fixture(t);
  const episode = f.repository.upsertEpisode({ agentId: f.agentId, title: 'Museum', content: 'The planned visit.', subjectRole: 'user', subjectKey: 'lin' });
  f.repository.linkMemoryToEpisode({ agentId: f.agentId, episodeId: episode.id, memoryId: 'old' });
  const plan = planMemoryConsolidation({ ...f, triggerMemoryIds: ['closed','cancelled'], organizeNewMemories: true });
  let decisions = 0, summaries = 0;
  const generator = async request => {
    if (request.schemaName === 'memory-structure-memberships-v1') {
      decisions++;
      assert.ok(JSON.parse(request.input).candidateContainers.some(container => container.id === episode.id));
      return { output: { proposals: [{ operation: 'attach', targetMemoryId: episode.id, memberIds: ['closed','cancelled'], confidence: 0.9, rationale: 'Same visit.' }] } };
    }
    summaries++;
    if (summaries === 1) {
      if (changed === 'source') f.repository.upsertSource({ ...f.source, agentId: f.agentId, sourceKind: 'conversation', externalId: 'evidence', content: 'Correction: the closure was temporary; Lin cancelled this visit.' });
      if (changed === 'target') f.repository.editMemoryManually({ agentId: f.agentId, memoryId: episode.id, patch: { content: 'Reviewed museum plans.' } });
      if (changed === 'membership') f.repository.linkMemoryToEpisode({ agentId: f.agentId, episodeId: episode.id, memoryId: 'refund' });
    }
    return { output: summaryResult(request, { title: 'Museum', content: 'The visit was cancelled following a closure.' }) };
  };
  const first = await runMemoryConsolidation({ ...f, runId: plan.id, structureGenerator: generator });
  assert.equal(first.status, 'replanned', first.error);
  assert.notEqual(first.replacementRun.id, plan.id);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 0);
  const second = await runMemoryConsolidation({ ...f, runId: first.replacementRun.id, structureGenerator: generator });
  assert.equal(second.status, 'completed', second.error);
  assert.equal(decisions, 2); assert.equal(summaries, 2);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
});

test('invalid membership is rejected before summary generation while a valid sibling completes', async t => {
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
    assert.deepEqual(JSON.parse(request.input).members.map(m => m.title).sort(), ['cancelled','refund']);
    return { output: summaryResult(request, { title: 'Refund', content: 'Cancellation and refund.' }) };
  };
  const result = await runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator,
    structureOptions: { maximumProposals: 4 } });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(summaries, 1); assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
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
        const structure = { creations: [{ kind: 'episode', title: 'Visit', content: '', firstMemberId: id('closed'), secondMemberId: id('cancelled'),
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
  assert.deepEqual(calls, [ORGANIZATION_SCHEMA_NAME, ORGANIZATION_SCHEMA_NAME, singleSummaryName]);
  assert.equal(charges.length, 3); assert.equal(new Set(charges.map(charge => charge.requestId)).size, 3);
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
        assert.match(modelOutputContract(payload), /\bscope: string\b/u);
        const memories = [...input.historicalMaterial.memories, ...input.memories];
        const id = title => memories.find(memory => memory.title === title).id;
        const container = input.candidateContainers.find(item => item.title === 'Visit');
        const evidence = [...input.historicalMaterial.sourceRecords, ...input.sourceRecords];
        const { operation, memberIds, ...fields } = creation(['closed','cancelled']);
        const validCreation = { ...fields, content: '', firstMemberId: id('closed'), secondMemberId: id('cancelled'), additionalMemberIds: [] };
        const validRelation = { relation: 'causes', scope: null, fromMemoryId: id('closed'), toMemoryId: id('cancelled'),
          evidenceSourceIds: [evidence[0].id], confidence: 0.9, rationale: 'Closure caused cancellation.' };
        const historicalCause = { ...validRelation, relation: 'condition_for', fromMemoryId: id('old'),
          rationale: 'The planned visit was the context for the cancellation.' };
        const { scope: _scope, ...unscoped } = validRelation;
        const currentCause = { ...unscoped, fromMemoryId: id('cancelled'), toMemoryId: id('refund'),
          rationale: 'The cancellation led to the refund.' };
        output = {
          structure: { creations: [validCreation, { ...validCreation, title: 'Invalid history slot',
            firstMemberId: id('old'), secondMemberId: id('cancelled') }],
          attachments: [{ targetMemoryId: container.id, memberIds: [], confidence: 0.9 },
            { targetMemoryId: container.id, memberIds: [id('closed'), id('cancelled')], confidence: 0.9 }] },
          relations: { proposals: [validRelation, historicalCause, currentCause,
            { ...historicalCause, toMemoryId: id('booked') },
            { ...validRelation, toMemoryId: validRelation.fromMemoryId },
            { ...historicalCause, evidenceSourceIds: [] }] },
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

test('a lost summary lease cannot commit, and its successor reuses the durable membership decisions', async t => {
  const f = fixture(t), charges = []; let decisions = 0, summaries = 0;
  const generator = async request => {
    if (request.schemaName === 'memory-structure-memberships-v1') {
      decisions++; return { output: { proposals: [creation(['closed','cancelled'])] } };
    }
    if (++summaries === 1) {
      f.database.prepare("UPDATE memory_consolidation_runs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(f.plan.id);
      f.repository.claimConsolidationRun({ agentId: f.agentId, runId: f.plan.id, workerId: 'successor' });
    }
    return { output: summaryResult(request, { title: 'Visit', content: 'Closure and cancellation.' }), model: 'fixture', requestId: `summary-${summaries}`,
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
  assert.equal(decisions, 1); assert.equal(summaries, 2);
  assert.deepEqual(charges.map(charge => charge.requestId), ['summary-1','summary-2']);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
});

test('a proposal checkpoint rollback preserves the purchased summary and retries persistence without another model call', async t => {
  const f = fixture(t); let calls = 0;
  const generator = async request => {
    calls++;
    return { output: request.schemaName === 'memory-structure-memberships-v1'
      ? { proposals: [creation(['closed','cancelled'])] } : summaryResult(request, { title: 'Visit', content: 'Closure and cancellation.' }) };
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
  assert.equal(calls, 2, 'The completed membership decision and summary survive the failed commit.');
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
});

for (const limit of ['input tokens', 'reserved output', 'truncation']) test(`summary batching splits complete groups at the ${limit} boundary and bills each request once`, async t => {
  const f = fixture(t), charges = [], measured = []; let summaries = 0;
  const generator = Object.assign(async request => {
    if (request.schemaName === 'memory-structure-memberships-v1') return { output: { proposals: [creation(['old','closed']), creation(['cancelled','refund'])] } };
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

test('a nested summary blocks regeneration but does not block adding topic members', async t => {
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
    summaries++; return { output: { title: 'Museum', content: 'The planned museum visit was cancelled.' } };
  };
  const run = () => runMemoryConsolidation({ ...f, runId: plan.id, structureGenerator: generator });
  const first = await run();
  assert.equal(first.status, 'completed', first.error); assert.equal(summaries, 0);
  assert.equal(f.repository.getMemory(topic.id).content, topic.content);
  assert.ok(f.repository.listTopicMembers({ agentId: f.agentId, topicId: topic.id }).some(member => member.id === 'cancelled'));
  await assert.rejects(refreshStructureSummary({ ...f, memoryId: topic.id, generator }), { code: 'MEMORY_STRUCTURE_DEPENDENCY_PENDING' });
  const published = await refreshStructureSummary({ ...f, memoryId: episode.id, expectedSummary: task.payload.expectedSummary,
    generator: async () => ({ output: { title: episode.title, content: episode.content } }) });
  assert.equal(published.status, 'completed');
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
  assert.equal(retryCalls.filter(item => item.schema === singleSummaryName).length, 1, 'Only the newly staged group should be summarized.');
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

test('planned organization retries a malformed structure summary failure without replaying membership or sibling summaries', async t => {
  const f = fixture(t);
  let orgCalls = 0, summaryCalls = 0;
  let failRefundSummary = true;
  const generator = Object.assign(async request => {
    if (request.schemaName === ORGANIZATION_SCHEMA_NAME) {
      orgCalls++;
      const input = JSON.parse(request.input);
      return { output: {
        structure: { proposals: [creation(['old', 'closed'], 'Museum closure'), creation(['cancelled', 'refund'], 'Refund')] },
        relations: { proposals: [] },
        continuity: noContinuation(input.continuityEvents || []),
      } };
    }
    summaryCalls++;
    const input = JSON.parse(request.input);
    const groups = input.groups || [{ key: 'single', members: input.members }];
    const hasRefund = (input.memories || input.members || []).some(memory => memory.title === 'refund');
    if (failRefundSummary && hasRefund) {
      if (input.groups?.length === 2) {
        const closure = input.groups.find(group => group.memberIds.every(id =>
          input.memories.find(memory => memory.id === id)?.title !== 'refund'));
        return { output: { [closure.key]: { title: 'Museum closure', content: 'Lin planned a visit and learned the museum was closed.' } } };
      }
      throw Object.assign(new Error('Summary returned invalid JSON.'), { code: 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT' });
    }
    return { output: summaryResult(request, { title: 'Refund', content: 'Lin cancelled the visit and received a refund.' }) };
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
  assert.equal(orgCalls, 1, 'Completed organization membership must not be replayed.');
  assert.equal(summaryCalls, summariesBeforeRetry + 1, 'Only the failed summary should be retried.');
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 2);
});
