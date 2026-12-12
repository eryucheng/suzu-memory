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


test('one organization plan covers new-only and new/history groups without separate summary calls', async t => {
  const f = fixture(t), calls = [];
  const generator = async request => {
    assertMemoryTaskRequest(request); calls.push(request);
    assert.equal(request.schemaName, ORGANIZATION_SCHEMA_NAME);
    assert.ok(request.schema.properties.structure.properties.proposals.items.anyOf[0].properties.content);
    assert.ok(!request.schema.properties.structure.properties.proposals.items.anyOf[1].properties.content);
    const input = JSON.parse(request.input);
    assert.deepEqual(new Set(input.memories.map(memory => memory.id)), new Set(['old','closed','cancelled','refund']));
    assert.deepEqual(input.sourceRecords.map(source => source.id), [f.source.id]);
    const output = { structure: { proposals: [creation(['old','closed','cancelled']), creation(['cancelled','refund'], 'Cancellation and refund'),
      creation(['cancelled','closed','old'], 'The museum visit and closure')] },
      relations: { proposals: [{ relation: 'causes', fromMemoryId: 'closed', toMemoryId: 'cancelled',
        evidenceSourceIds: [f.source.id], confidence: 0.9, rationale: 'The closure caused cancellation.' }] },
      continuity: noContinuation(input.continuityEvents) };
    Object.assign(output.continuity.matches.find(item => item.memoryId === 'cancelled'), {
      resolution: 'matched', candidateId: 'old', relation: 'cancels', memorySourceIds: [f.source.id],
      candidateSourceIds: [f.source.id], rationale: 'The planned visit was cancelled.' });
    validateMemoryTaskOutput(request, output);
    return { output };
  };
  generator.supportsCombinedConsolidation = true;
  generator.supportsPlannedOrganization = true;
  const run = () => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  const result = await run();
  assert.equal(result.status, 'completed', result.error);
  assert.equal(calls.length, 1);
  const proposals = f.repository.listStructureProposals(f.agentId);
  assert.equal(proposals.length, 2);
  assert.deepEqual(proposals.map(p => p.memberIds.slice().sort()).sort(), [['old','closed','cancelled'].sort(), ['cancelled','refund'].sort()].sort());
  assert.ok(proposals.every(p => readStructureSummaryMaterial(f.repository, f.repository.getMemory(p.result_memory_id))?.fixedScope === true));
  assert.equal(f.repository.listRelationProposals(f.agentId).length, 1);
  assert.ok(f.repository.findEdge({ agentId: f.agentId, fromMemoryId: 'cancelled', toMemoryId: 'old', relation: 'cancels' }));
  assert.equal((await run()).status, 'already-finished'); assert.equal(calls.length, 1);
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
  const namedEpisode = creation(['closed','refund'], '参观', '⟦P1⟧此次博物馆参观与退票事项。');
  const generator = Object.assign(async call => {
    assert.equal(call.schemaName, ORGANIZATION_SCHEMA_NAME, 'Fixed-scope creations must not trigger summary generation.');
    const input = JSON.parse(call.input);
    assert.deepEqual(input.people, mapping);
    assert.deepEqual(JSON.parse(call.modelInput).people, mapping);
    return { output: { structure: { proposals: [namedTopic, otherTopic, namedEpisode] },
      relations: { proposals: [] }, continuity: noContinuation(input.continuityEvents) } };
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
  const attachment = await addToVisit(f, episode.id, 'cancelled');
  assert.equal(attachment.metadata.linkOnly, true);
  assert.deepEqual(repository.listMemoryPersonSpans(episode.id).content.map(span => span.entity_id), [person.id]);
  assert.equal(repository.getMemory(episode.id).content, episode.content);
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
  assert.equal(f.repository.getMemory(episode.id).status, 'active');
  const refreshes = f.repository.listMaintenanceTasks(f.agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] });
  assert.deepEqual(refreshes, [], 'Event dispute must not enqueue episode summary refresh.');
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
    const input = JSON.parse(request.input);
    const invalidMatches = (input.continuityEvents || []).map(({ memoryId }) => ({
      memoryId, resolution: 'matched', candidateId: '', relation: '',
    }));
    return { output: { structure: { proposals: [creation(['closed', 'cancelled'])] },
      relations: { proposals: [{ relation: 'causes', fromMemoryId: 'closed', toMemoryId: 'cancelled',
        evidenceSourceIds: [f.source.id], confidence: 0.9, rationale: 'The closure caused cancellation.' }] },
      continuity: { matches: invalidMatches } } };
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
  assert.deepEqual(calls, [ORGANIZATION_SCHEMA_NAME, 'memory-event-continuity-v2']);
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
          creations: projects.map(({ title, first, second }) => ({ kind: 'episode', title, content: `Lin's work and delivery for ${title}.`, firstMemberId: reference(input.memories, first),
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
  assert.deepEqual(calls, ['memory-structure-memberships-v1']);
});

test('a truncated legacy checkpoint summary reply saves the complete group and retries only the unfinished group', async t => {
  const directory = createTestDirectory(path.join(os.tmpdir(), 'planned-organization-'));
  const databasePath = path.join(directory, 'memory.db');
  const f = fixture(t, databasePath); let summaries = 0;
  // Seed an in-flight legacy checkpoint where membership completed before fixed-scope content was required.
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
      structurePlans: [legacyPlan('plan-visit', 'Visit', ['old', 'closed']), legacyPlan('plan-refund', 'Refund', ['cancelled', 'refund'])],
      structureProposalIds: [], relationProposalIds: [],
    },
  });
  f.database.prepare("UPDATE memory_consolidation_runs SET status = 'planned', attempt_count = 0, lease_owner = '', lease_expires_at = NULL WHERE id = ?").run(f.plan.id);
  const generator = async request => {
    summaries++;
    if (summaries === 1) {
      assert.equal(request.schemaName, STRUCTURE_SUMMARY_BATCH_NAME);
      const [visit, refund] = JSON.parse(request.input).groups;
      const completed = JSON.stringify({ [visit.key]: { title: 'Visit', content: 'Lin’s museum visit arrangements.' } });
      const truncated = completed.slice(0, -1) + ',' + JSON.stringify(refund.key) + ':{"title":';
      return summaryJsonReply(truncated, { finishReason: 'length' })(request);
    }
    assert.equal(request.schemaName, singleSummaryName);
    assert.deepEqual(JSON.parse(request.input).members.map(m => m.title).sort(), ['cancelled','refund']);
    return { output: summaryResult(request, { title: 'Refund', content: 'Ticket refunds and cancellations.' }) };
  };
  generator.supportsCombinedConsolidation = true;
  const run = () => runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal((await run()).status, 'completed');
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 2);
  f.database.close();
  f.database = closeAfterTests(openMemoryDatabase(databasePath));
  f.repository = new MemoryRepository(f.database);
  const second = await run(); assert.equal(second.status, 'already-finished', second.error);
  assert.equal(summaries, 2);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 2);
});

test('partitioned membership decisions extend one planned fixed-scope episode with zero summary calls', async t => {
  const f = fixture(t); let summaries = 0, decisions = 0;
  ['old','closed','cancelled','refund'].forEach((id, index) => f.database.prepare('UPDATE memory_nodes SET event_start = ? WHERE id = ?')
    .run(`2026-01-0${index + 1}T08:00:00.000Z`, id));
  f.plan = planMemoryConsolidation({ ...f, triggerMemoryIds: ['closed','cancelled','refund'], organizeNewMemories: true });
  const scopeContent = 'Lin’s planned museum visit and its closure follow-up.';
  const generator = Object.assign(async request => {
    const input = JSON.parse(request.input);
    if (request.schemaName === singleSummaryName) {
      summaries++;
      assert.fail('Fixed-scope planned episode must not invoke summary generation.');
    }
    assert.equal(request.schemaName, 'memory-structure-memberships-v1'); decisions++;
    assert.equal(f.repository.listStructureProposals(f.agentId).length, 0, 'Incomplete membership has no materialized intermediate summary.');
    const target = input.candidateContainers.find(container => container.planned);
    if (target) {
      assert.ok(target.eventStart, 'Later parts can distinguish a planned episode by its derived time boundary.');
      assert.equal(target.content, scopeContent, 'Later parts receive the fixed-scope content of the planned episode.');
    }
    const additions = input.memories.filter(memory => !target?.memberIds.includes(memory.id)).map(memory => memory.id);
    return { output: { proposals: !additions.length ? [] : target
      ? [{ operation: 'attach', targetMemoryId: target.id, memberIds: additions, confidence: 0.9, rationale: 'Later stages of the same visit.' }]
      : additions.length >= 2 ? [creation(additions, 'Museum visit', scopeContent)] : [] } };
  }, { assertRequestBudget(request) {
    if (request.schemaName === 'memory-structure-memberships-v1' && JSON.parse(request.input).memories.length > 2) throw memoryBudgetError('Two complete memories fit this fixture budget.');
  } });
  const result = await runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator });
  assert.equal(result.status, 'completed', result.error);
  assert.ok(decisions > 1); assert.equal(summaries, 0);
  const proposals = f.repository.listStructureProposals(f.agentId);
  assert.equal(proposals.length, 2, 'Initial creation and later additions commit as independent create and attach proposals.');
  const created = proposals.find(proposal => proposal.operation === 'create');
  const attached = proposals.find(proposal => proposal.operation === 'attach');
  assert.equal(attached.metadata.linkOnly, true);
  assert.equal(attached.result_memory_id, created.result_memory_id);
  const episode = f.repository.getMemory(created.result_memory_id);
  assert.equal(episode.content, scopeContent);
  assert.equal(readStructureSummaryMaterial(f.repository, episode).fixedScope, true);
  assert.deepEqual(new Set(f.repository.listEpisodeMembers({ agentId: f.agentId, episodeId: episode.id }).map(m => m.id)), new Set(['old','closed','cancelled','refund']));
  assert.equal(episode.event_start, '2026-01-01T08:00:00.000Z');
  assert.equal(episode.event_end, '2026-01-04T08:00:00.000Z');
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
      assert.equal(input.selectionScope, undefined);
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

