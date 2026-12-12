import assert from 'node:assert/strict';
import { closeAfterTests } from '../../../../test/support/suite-resources.mjs';
import { MemoryRepository, openMemoryDatabase, proposeMemoryStructure } from '@suzu-memory/core';
import { planMemoryConsolidation, runMemoryConsolidation, memoryBudgetError } from '../../src/index.mjs';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';

export function fixture(t, databasePath = ':memory:', {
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

export const creation = (memberIds, title = 'Museum visit', content = `Lin's ${title.toLowerCase()} and its follow-up.`) => ({
  operation: 'create', kind: 'episode', title, content, memberIds,
  subjectRole: 'user', subjectKey: 'lin', actorRoles: [], confidence: 0.9, rationale: 'The source describes this one visit.',
});

export const noContinuation = events => ({ matches: events.map(({ memoryId }) => ({ memoryId, resolution: 'new',
  candidateId: '', relation: '', rationale: 'A separate event.' })) });

export const singleSummaryName = 'memory-structure-summary-v1';

export function summaryResult(request, summary) {
  const { groups } = JSON.parse(request.input);
  return groups ? Object.fromEntries(groups.map(({ key }) => [key, summary])) : summary;
}

export function summaryJsonReply(output, { checkPayload = payload => assert.equal(payload.max_tokens, 32_768), finishReason = 'stop' } = {}) {
  return createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      checkPayload(JSON.parse(body));
      const content = typeof output === 'string' ? output : JSON.stringify(output);
      return Response.json({ choices: [{ finish_reason: finishReason, message: { content } }] });
    },
  });
}

export function seedVisitEpisode({ repository, agentId }, { fixedScope = true } = {}) {
  const proposal = proposeMemoryStructure(repository, { ...creation(['old', 'closed']), agentId,
    content: 'Lin planned a visit and learned that the museum was closed.', fixedScope });
  return repository.getMemory(proposal.result_memory_id);
}

export async function addToVisit(f, episodeId, memberId, summarize = null, sibling = null) {
  f.repository.upsertEdge({ agentId: f.agentId, fromMemoryId: memberId, toMemoryId: 'closed', relation: 'associated_with', weight: 1 });
  const plan = planMemoryConsolidation({ ...f, triggerMemoryIds: [memberId], organizeNewMemories: true });
  const result = await runMemoryConsolidation({ ...f, runId: plan.id, structureGenerator: async request => {
    if (request.schemaName !== 'memory-structure-memberships-v1') {
      if (!summarize) assert.fail(`Unexpected summary generation request: ${request.schemaName}`);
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

export function splitOrganizationFixture(t, databasePath, maximumCandidates = 1) {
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

export function splitOrganizationGenerator(generate) {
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
