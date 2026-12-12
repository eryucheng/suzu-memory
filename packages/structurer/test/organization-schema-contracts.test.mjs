import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { closeAfterTests, createTestDirectory } from '../../../test/support/suite-resources.mjs';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { retrieveMemories } from '@suzu-memory/retriever';
import { modelOutputContract } from '../../../test/support/model-output-fields.mjs';
import { planMemoryConsolidation, runMemoryConsolidation } from '../src/index.mjs';

function fixture(t, databasePath = ':memory:', {
  content = 'Lin planned a museum visit. The museum was closed, so Lin cancelled it and received a refund.',
  metadata, eventFieldsById = {}, beforePlan,
} = {}) {
  const database = closeAfterTests(openMemoryDatabase(databasePath));
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'evidence',
    content, metadata });
  for (const [id, text] of [['old', 'Lin planned a museum visit.'], ['closed', 'The museum was closed.'],
    ['cancelled', 'Lin cancelled the visit.'], ['refund', 'Lin received a refund.']]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: id, content: text,
      subjectRole: 'user', subjectKey: 'lin', ...eventFieldsById[id] });
    repository.linkSource(id, source.id);
  }
  repository.upsertEdge({ agentId, fromMemoryId: 'closed', toMemoryId: 'old', relation: 'associated_with', weight: 1, confidence: 1 });
  beforePlan?.(repository, agentId);
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['closed', 'cancelled', 'refund'], organizeNewMemories: true });
  return { database, repository, agentId, source, plan };
}

const noContinuation = events => ({ matches: events.map(({ memoryId }) => ({ memoryId, resolution: 'new',
  candidateId: '', relation: '', rationale: 'A separate event.' })) });

test('organization json-object mode accepts empty/null continuity quotes for non-contradictions and rejects empty quotes on contradicts', async t => {
  const f = fixture(t);
  let orgCalls = 0;
  let continuityRepairCalls = 0;
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      const input = JSON.parse(payload.messages[1].content);
      if (input.continuityEvents) {
        orgCalls++;
        const matches = input.continuityEvents.map(({ memoryId }, index) => ({
          memoryId, resolution: 'new', candidateId: '', relation: '', rationale: 'Independent event.',
          ...(index === 0 ? { newQuote: '', oldQuote: '' } : index === 1 ? { newQuote: null, oldQuote: null } : {}),
        }));
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          structure: { creations: [], attachments: [] }, relations: { proposals: [] }, continuity: { matches },
        }) } }] });
      }
      continuityRepairCalls++;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ matches: [] }) } }] });
    },
  });
  const result = await runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'no-proposals', result.error);
  assert.equal(orgCalls, 1);
  assert.equal(continuityRepairCalls, 0);
  for (const id of ['closed', 'cancelled', 'refund']) {
    assert.equal(f.repository.getMemory(id).metadata.eventContinuity.resolution, 'new');
  }

  const dispute = fixture(t, ':memory:', {
    content: 'The museum was closed, and later Lin heard it was open.',
    eventFieldsById: {
      closed: { content: 'The museum was closed.' },
      cancelled: { content: 'Lin heard it was open.' },
    },
  });
  let repairRequests = 0;
  let seenRepairProblems = [];
  const disputeGenerator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      const input = JSON.parse(payload.messages[1].content);
      if (input.continuityEvents) {
        const rows = [...input.memories, ...(input.historicalMaterial?.memories || [])];
        const id = title => rows.find(memory => memory.title === title).id;
        const continuity = noContinuation(input.continuityEvents);
        const match = continuity.matches.find(item => item.memoryId === id('cancelled'));
        Object.assign(match, {
          resolution: 'matched', candidateId: id('closed'), relation: 'contradicts',
          newQuote: '', oldQuote: '', rationale: 'The accounts disagree.',
        });
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          structure: { creations: [], attachments: [] }, relations: { proposals: [] }, continuity,
        }) } }] });
      }
      repairRequests++;
      seenRepairProblems.push(...(input.validationErrors || []).flatMap(entry => entry.problems || []));
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        matches: (input.events || []).map(({ memoryId }) => ({
          memoryId, resolution: 'matched', candidateId: input.events[0].candidateIds[0], relation: 'contradicts',
          newQuote: '', oldQuote: null, rationale: 'Still missing quotes.',
        })),
      }) } }] });
    },
  });
  await runMemoryConsolidation({ ...dispute, runId: dispute.plan.id, structureGenerator: disputeGenerator, relationGenerator: disputeGenerator });
  assert.ok(repairRequests >= 1);
  assert.ok(seenRepairProblems.includes('event-contradiction-requires-two-source-quotes'));
  const reviews = dispute.repository.listMaintenanceTasks(dispute.agentId, { taskTypes: ['event-continuity-review'], reviewStates: ['pending'] });
  assert.ok(reviews.some(review => review.payload.memoryId === 'cancelled'));
});

test('organization json-object mode requires nonempty fixed-scope content for episode creations while accepting omitted/null additionalMemberIds', async t => {
  for (const variant of [
    { name: 'omitted content rejected while valid sibling commits', extra: {} },
    { name: 'null content rejected while valid sibling commits', extra: { content: null } },
    { name: 'empty content rejected while valid sibling commits', extra: { content: '' } },
  ]) {
    await t.test(variant.name, async t => {
      const f = fixture(t);
      let calls = 0;
      const generator = createOpenAiCompatibleStructuredGenerator({
        connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
        fetchImpl: async (_url, { body }) => {
          calls++;
          const payload = JSON.parse(body);
          const contract = modelOutputContract(payload);
          const creationsContract = contract.slice(contract.indexOf('creations:'), contract.indexOf('attachments:'));
          assert.match(creationsContract, /\bcontent: nonempty string\b/u);
          assert.doesNotMatch(creationsContract, /\bcontent\?:/u);
          const attachmentsContract = contract.slice(contract.indexOf('attachments:'), contract.indexOf('relations:'));
          assert.doesNotMatch(attachmentsContract, /\btitle\??:/u);
          assert.doesNotMatch(attachmentsContract, /\bcontent\??:/u);
          const input = JSON.parse(payload.messages[1].content);
          assert.ok(input.tasks, 'No separate summary request should be sent.');
          const memories = [...(input.historicalMaterial?.memories || []), ...input.memories];
          const id = title => memories.find(memory => memory.title === title).id;
          const badEpisode = {
            kind: 'episode', title: 'Missing scope',
            firstMemberId: id('old'), secondMemberId: id('closed'),
            confidence: 0.9,
            ...variant.extra,
          };
          const goodEpisode = {
            kind: 'episode', title: 'Museum visit',
            content: 'Lin’s planned museum visit and its cancellation.',
            firstMemberId: id('closed'), secondMemberId: id('cancelled'),
            confidence: 0.9,
            ...(variant.extra.content === null ? { additionalMemberIds: null } : {}),
          };
          return Response.json({ choices: [{ message: { content: JSON.stringify({
            structure: { creations: [badEpisode, goodEpisode], attachments: [] },
            relations: { proposals: [] },
            ...(input.continuityEvents ? { continuity: noContinuation(input.continuityEvents) } : {}),
          }) } }] });
        },
      });
      const result = await runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
      assert.equal(calls, 1);
      assert.equal(result.status, 'completed', result.error);
      assert.equal(result.structure.rejected.length, 1);
      const proposals = f.repository.listStructureProposals(f.agentId);
      assert.equal(proposals.length, 1);
      assert.equal(proposals[0].kind, 'episode');
      assert.equal(proposals[0].content, 'Lin’s planned museum visit and its cancellation.');
      assert.ok(proposals[0].result_memory_id);
      assert.deepEqual(proposals[0].memberIds.sort(), ['cancelled', 'closed']);
    });
  }
});

test('organization json-object mode accepts slim continuity (omitting new and rationale), empty matches, and quote-only contradicts', async t => {
  // 1) Partial match omitting independent new events and rationale -> 0 repair calls.
  const f = fixture(t);
  let orgCalls = 0;
  let repairCalls = 0;
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      const input = JSON.parse(payload.messages[1].content);
      if (input.continuityEvents) {
        orgCalls++;
        const rows = [...(input.historicalMaterial?.memories || []), ...input.memories];
        const id = title => rows.find(memory => memory.title === title).id;
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          structure: { creations: [], attachments: [] },
          relations: { proposals: [] },
          continuity: { matches: [{ memoryId: id('cancelled'), resolution: 'matched', candidateId: id('old'), relation: 'cancels' }] },
        }) } }] });
      }
      repairCalls++;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ matches: [] }) } }] });
    },
  });
  const result = await runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'no-proposals', result.error);
  assert.equal(orgCalls, 1);
  assert.equal(repairCalls, 0);
  assert.equal(f.repository.getMemory('cancelled').metadata.eventContinuity.resolution, 'matched');
  assert.equal(f.repository.getMemory('cancelled').metadata.eventContinuity.relation, 'cancels');
  assert.equal(f.repository.getMemory('cancelled').metadata.eventContinuity.targetMemoryId, 'old');
  assert.equal(f.repository.getMemory('cancelled').metadata.eventContinuity.rationale, '');
  for (const id of ['closed', 'refund']) {
    const decision = f.repository.getMemory(id).metadata.eventContinuity;
    assert.equal(decision.resolution, 'new');
    assert.equal(decision.targetMemoryId, '');
    assert.equal(decision.relation, '');
    assert.equal(decision.rationale, '');
  }

  // 2) Empty matches on clean non-truncated response -> all settled as new with 0 repair calls.
  const empty = fixture(t);
  let emptyRepairCalls = 0;
  const emptyGenerator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const input = JSON.parse(JSON.parse(body).messages[1].content);
      if (input.continuityEvents) {
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          structure: { creations: [], attachments: [] }, relations: { proposals: [] }, continuity: { matches: [] },
        }) } }] });
      }
      emptyRepairCalls++;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ matches: [] }) } }] });
    },
  });
  const emptyResult = await runMemoryConsolidation({ ...empty, runId: empty.plan.id, structureGenerator: emptyGenerator, relationGenerator: emptyGenerator });
  assert.equal(emptyResult.status, 'no-proposals', emptyResult.error);
  assert.equal(emptyRepairCalls, 0);
  for (const id of ['closed', 'cancelled', 'refund']) {
    assert.equal(empty.repository.getMemory(id).metadata.eventContinuity.resolution, 'new');
  }

  // 3) Quote-only contradicts without rationale -> clean '「newQuote」 / 「oldQuote」' (no trailing space), disputed nodes, contradicts edge.
  const dispute = fixture(t, ':memory:', {
    content: 'The museum was closed, and later Lin heard it was open.',
    eventFieldsById: {
      closed: { content: 'The museum was closed.' },
      cancelled: { content: 'Lin heard it was open.' },
    },
  });
  let disputeRepairCalls = 0;
  const disputeGenerator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const input = JSON.parse(JSON.parse(body).messages[1].content);
      if (input.continuityEvents) {
        const rows = [...(input.historicalMaterial?.memories || []), ...input.memories];
        const id = title => rows.find(memory => memory.title === title).id;
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          structure: { creations: [], attachments: [] },
          relations: { proposals: [] },
          continuity: { matches: [{
            memoryId: id('cancelled'), resolution: 'matched', candidateId: id('closed'), relation: 'contradicts',
            newQuote: 'it was open', oldQuote: 'The museum was closed',
          }] },
        }) } }] });
      }
      disputeRepairCalls++;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ matches: [] }) } }] });
    },
  });
  await runMemoryConsolidation({ ...dispute, runId: dispute.plan.id, structureGenerator: disputeGenerator, relationGenerator: disputeGenerator });
  assert.equal(disputeRepairCalls, 0);
  assert.equal(dispute.repository.getMemory('cancelled').metadata.eventContinuity.rationale, '「it was open」 / 「The museum was closed」');
  assert.ok(dispute.repository.findEdge({ agentId: dispute.agentId, fromMemoryId: 'cancelled', toMemoryId: 'closed', relation: 'contradicts' }));
  assert.deepEqual(['closed', 'cancelled'].map(id => dispute.repository.getMemory(id).status), ['disputed', 'disputed']);

  // 4) Wire-rejected continuity match isolates ONLY the failed event without breaking allowImplicitNew for omitted siblings.
  const malformed = fixture(t);
  let malformedRepairCalls = 0;
  let capturedRepairEvents = null;
  let capturedRepairErrors = null;
  const malformedGenerator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const input = JSON.parse(JSON.parse(body).messages[1].content);
      if (input.continuityEvents) {
        const rows = [...(input.historicalMaterial?.memories || []), ...input.memories];
        const id = title => rows.find(memory => memory.title === title).id;
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          structure: { creations: [], attachments: [] },
          relations: { proposals: [] },
          continuity: { matches: [{ memoryId: id('cancelled'), resolution: 'matched', candidateId: id('old'), relation: 'invalid_relation' }] },
        }) } }] });
      }
      malformedRepairCalls++;
      const rows = input.memories || [];
      const titleById = new Map(rows.map(memory => [memory.id, memory.title]));
      capturedRepairEvents = input.events.map(event => titleById.get(event.memoryId));
      capturedRepairErrors = input.validationErrors.map(entry => ({
        title: titleById.get(entry.memoryId),
        previousDecision: entry.previousDecision,
        problems: entry.problems,
      }));
      const id = title => rows.find(memory => memory.title === title)?.id;
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        matches: input.events.map(({ memoryId }) => memoryId === id('cancelled')
          ? { memoryId, resolution: 'matched', candidateId: id('old'), relation: 'cancels' }
          : { memoryId, resolution: 'new' }),
      }) } }] });
    },
  });
  await runMemoryConsolidation({ ...malformed, runId: malformed.plan.id, structureGenerator: malformedGenerator, relationGenerator: malformedGenerator });
  assert.equal(malformedRepairCalls, 1);
  assert.deepEqual(capturedRepairEvents, ['cancelled']);
  assert.equal(capturedRepairErrors.length, 1);
  assert.equal(capturedRepairErrors[0].title, 'cancelled');
  assert.deepEqual(capturedRepairErrors[0].problems, ['invalid-relation']);
  assert.equal(capturedRepairErrors[0].previousDecision.resolution, 'matched');
  assert.equal(capturedRepairErrors[0].previousDecision.relation, 'invalid_relation');
  assert.equal(malformed.repository.getMemory('cancelled').metadata.eventContinuity.resolution, 'matched');
  assert.equal(malformed.repository.getMemory('cancelled').metadata.eventContinuity.relation, 'cancels');
  assert.equal(malformed.repository.getMemory('closed').metadata.eventContinuity.resolution, 'new');
  assert.equal(malformed.repository.getMemory('refund').metadata.eventContinuity.resolution, 'new');
});

test('organization json-object mode derives structure subjectRole/subjectKey/actorRoles for single and multi-subject creations while keeping explicit conflict checks', async t => {
  // Single subject (user/lin) omitting additionalMemberIds, subjectRole, subjectKey, actorRoles, rationale.
  const single = fixture(t);
  let singleCalls = 0;
  const singleGenerator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      singleCalls++;
      const input = JSON.parse(JSON.parse(body).messages[1].content);
      assert.ok(input.tasks);
      const memories = [...(input.historicalMaterial?.memories || []), ...input.memories];
      const id = title => memories.find(memory => memory.title === title).id;
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        structure: { creations: [{ kind: 'episode', title: 'Museum visit', content: 'Lin’s museum visit and cancellation.', firstMemberId: id('closed'), secondMemberId: id('cancelled'), confidence: 0.9 }], attachments: [] },
        relations: { proposals: [] },
        ...(input.continuityEvents ? { continuity: { matches: [] } } : {}),
      }) } }] });
    },
  });
  const singleResult = await runMemoryConsolidation({ ...single, runId: single.plan.id, structureGenerator: singleGenerator, relationGenerator: singleGenerator });
  assert.equal(singleCalls, 1);
  assert.equal(singleResult.status, 'completed', singleResult.error);
  const [singleProposal] = single.repository.listStructureProposals(single.agentId);
  assert.equal(singleProposal.subject_role, 'user');
  assert.equal(singleProposal.subject_key, 'lin');
  const singleNode = single.repository.getMemory(singleProposal.result_memory_id);
  assert.equal(singleNode.subject_role, 'user');
  assert.equal(singleNode.subject_key, 'lin');
  const singleRoles = single.repository.listMemoryRoles(singleNode.id);
  assert.ok(singleRoles.some(role => role.role === 'subject' && role.actor_role === 'user' && role.actor_key === 'lin' && role.is_primary));

  // Multi-subject (user/lin + other/alice) omitting subjectRole, subjectKey, actorRoles, rationale.
  const multi = fixture(t, ':memory:', {
    eventFieldsById: {
      closed: { subjectRole: 'user', subjectKey: 'lin' },
      cancelled: { subjectRole: 'other', subjectKey: 'alice' },
    },
  });
  let multiCalls = 0;
  const multiGenerator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      multiCalls++;
      const input = JSON.parse(JSON.parse(body).messages[1].content);
      assert.ok(input.tasks);
      const memories = [...(input.historicalMaterial?.memories || []), ...input.memories];
      const id = title => memories.find(memory => memory.title === title).id;
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        structure: { creations: [{ kind: 'episode', title: 'Joint visit', content: 'Lin and Alice’s joint museum visit.', firstMemberId: id('closed'), secondMemberId: id('cancelled'), confidence: 0.9 }], attachments: [] },
        relations: { proposals: [] },
        ...(input.continuityEvents ? { continuity: { matches: [] } } : {}),
      }) } }] });
    },
  });
  const multiResult = await runMemoryConsolidation({ ...multi, runId: multi.plan.id, structureGenerator: multiGenerator, relationGenerator: multiGenerator });
  assert.equal(multiCalls, 1);
  assert.equal(multiResult.status, 'completed', multiResult.error);
  const [multiProposal] = multi.repository.listStructureProposals(multi.agentId);
  assert.equal(multiProposal.subject_role, 'shared');
  assert.equal(multiProposal.subject_key, 'shared:other:alice|user:lin');
  assert.deepEqual(
    multiProposal.actorRoles.map(role => ({ role: role.role, actorRole: role.actorRole, actorKey: role.actorKey, isPrimary: Boolean(role.isPrimary) })),
    [
      { role: 'participant', actorRole: 'other', actorKey: 'alice', isPrimary: false },
      { role: 'participant', actorRole: 'user', actorKey: 'lin', isPrimary: false },
    ],
  );
  const multiRoles = multi.repository.listMemoryRoles(multiProposal.result_memory_id);
  assert.ok(multiRoles.some(role => role.role === 'participant' && role.actor_role === 'other' && role.actor_key === 'alice' && !role.is_primary));
  assert.ok(multiRoles.some(role => role.role === 'participant' && role.actor_role === 'user' && role.actor_key === 'lin' && !role.is_primary));

  // Legacy explicit conflicting actorRoles still rejected with MEMORY_STRUCTURE_INVALID_SUBJECT.
  const conflict = fixture(t);
  const conflictGenerator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const input = JSON.parse(JSON.parse(body).messages[1].content);
      const memories = [...(input.historicalMaterial?.memories || []), ...input.memories];
      const id = title => memories.find(memory => memory.title === title).id;
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        structure: { creations: [{
          kind: 'episode', title: 'Conflicting subject', content: 'Lin’s museum visit.',
          firstMemberId: id('closed'), secondMemberId: id('cancelled'),
          subjectRole: 'user', subjectKey: 'lin',
          actorRoles: [{ role: 'subject', actorRole: 'other', actorKey: 'bob', isPrimary: true, confidence: 1 }],
          confidence: 0.9, rationale: 'Legacy explicit conflict.',
        }], attachments: [] },
        relations: { proposals: [] },
        ...(input.continuityEvents ? { continuity: { matches: [] } } : {}),
      }) } }] });
    },
  });
  const conflictResult = await runMemoryConsolidation({ ...conflict, runId: conflict.plan.id, structureGenerator: conflictGenerator, relationGenerator: conflictGenerator });
  assert.ok(conflictResult.structure.rejected.some(item => item.code === 'MEMORY_STRUCTURE_INVALID_SUBJECT'));
  assert.equal(conflict.repository.listStructureProposals(conflict.agentId).length, 0);
});

test('organization relations derive single-source evidenceSourceIds and reject omitted evidenceSourceIds on multi-source endpoints', async t => {
  // Single source per endpoint (s1 for closed, s2 for cancelled) -> auto-filled [s1, s2], scope '', recall renders rationale.
  const directory = createTestDirectory('suzu-org-relation-recall-');
  const databasePath = path.join(directory, 'memory.sqlite');
  const database = closeAfterTests(openMemoryDatabase(databasePath));
  const repository = new MemoryRepository(database), agentId = 'owner';
  const s1 = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 's1', content: '博物馆今天闭馆了。' });
  const s2 = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 's2', content: '因为博物馆闭馆，林取消了参观。' });
  repository.upsertMemory({ id: 'closed', agentId, kind: 'event', layer: 'episodic', title: '博物馆闭馆', content: '博物馆今天闭馆了。', subjectRole: 'user', subjectKey: 'lin' });
  repository.upsertMemory({ id: 'cancelled', agentId, kind: 'event', layer: 'episodic', title: '取消参观', content: '林取消了博物馆参观。', subjectRole: 'user', subjectKey: 'lin' });
  repository.linkSource('closed', s1.id);
  repository.linkSource('cancelled', s2.id);
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['closed', 'cancelled'], organizeNewMemories: true });
  let capturedContractZh = '';
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      const input = JSON.parse(payload.messages[1].content);
      if (input.tasks) {
        capturedContractZh = modelOutputContract(payload);
        const memories = [...(input.historicalMaterial?.memories || []), ...input.memories];
        const id = title => memories.find(memory => memory.title === title).id;
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          structure: { creations: [], attachments: [] },
          relations: { proposals: [{ relation: 'causes', fromMemoryId: id('博物馆闭馆'), toMemoryId: id('取消参观'), confidence: 0.9, rationale: '博物馆闭馆导致取消参观。' }] },
          ...(input.continuityEvents ? { continuity: { matches: [] } } : {}),
        }) } }] });
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify({ matches: [] }) } }] });
    },
  });
  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'completed', result.error);
  const [relation] = repository.listRelationProposals(agentId);
  assert.ok(relation);
  assert.deepEqual(relation.evidence.map(item => item.id).sort(), [s1.id, s2.id].sort());
  assert.equal(relation.scope || '', '');
  assert.ok(repository.findEdge({ agentId, fromMemoryId: 'closed', toMemoryId: 'cancelled', relation: 'causes' }));
  const recalled = await retrieveMemories({ databasePath, agentId, query: '取消参观' });
  assert.match(recalled.context, /原因：博物馆闭馆导致取消参观。/u);

  // Verify zh modelOutputContract for memory-organization-decisions-v4.
  const zhCreations = capturedContractZh.slice(capturedContractZh.indexOf('creations:'), capturedContractZh.indexOf('attachments:'));
  assert.match(zhCreations, /\bcontent: nonempty string\b/u);
  assert.doesNotMatch(zhCreations, /\bcontent\?:/u);
  assert.doesNotMatch(capturedContractZh, /\bsubjectRole\??:/u);
  assert.doesNotMatch(capturedContractZh, /\bsubjectKey\??:/u);
  assert.doesNotMatch(capturedContractZh, /\bactorRoles\??:/u);
  assert.match(capturedContractZh, /\bevidenceSourceIds\?:/u);
  assert.match(capturedContractZh, /\bscope\?:/u);
  const continuitySection = capturedContractZh.slice(capturedContractZh.indexOf('continuity:'));
  assert.doesNotMatch(continuitySection, /\brationale\??:/u);
  assert.doesNotMatch(continuitySection, /"new"/u);

  // Multi-source endpoint (closed has s1 + sExtra) omitting evidenceSourceIds -> rejected, not persisted.
  const multiDb = closeAfterTests(openMemoryDatabase(':memory:'));
  const multiRepo = new MemoryRepository(multiDb);
  const ms1 = multiRepo.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'ms1', content: 'Museum closed today.' });
  const ms2 = multiRepo.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'ms2', content: 'Second source about museum closure.' });
  const ms3 = multiRepo.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'ms3', content: 'Lin cancelled the visit.' });
  multiRepo.upsertMemory({ id: 'closed', agentId, kind: 'event', layer: 'episodic', title: 'closed', content: 'Museum closed.', subjectRole: 'user', subjectKey: 'lin' });
  multiRepo.upsertMemory({ id: 'cancelled', agentId, kind: 'event', layer: 'episodic', title: 'cancelled', content: 'Lin cancelled.', subjectRole: 'user', subjectKey: 'lin' });
  multiRepo.linkSource('closed', ms1.id);
  multiRepo.linkSource('closed', ms2.id);
  multiRepo.linkSource('cancelled', ms3.id);
  const multiPlan = planMemoryConsolidation({ repository: multiRepo, agentId, triggerMemoryIds: ['closed', 'cancelled'], organizeNewMemories: true });
  let capturedContractEn = '';
  const multiGenerator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      const input = JSON.parse(payload.messages[1].content);
      if (input.tasks) {
        capturedContractEn = modelOutputContract(payload);
        const memories = [...(input.historicalMaterial?.memories || []), ...input.memories];
        const id = title => memories.find(memory => memory.title === title).id;
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          structure: { creations: [], attachments: [] },
          relations: { proposals: [{ relation: 'causes', fromMemoryId: id('closed'), toMemoryId: id('cancelled'), confidence: 0.9, rationale: 'Closure caused cancellation.' }] },
          ...(input.continuityEvents ? { continuity: { matches: [] } } : {}),
        }) } }] });
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify({ matches: [] }) } }] });
    },
  });
  const multiResult = await runMemoryConsolidation({ repository: multiRepo, agentId, runId: multiPlan.id, structureGenerator: multiGenerator, relationGenerator: multiGenerator });
  assert.equal(multiRepo.listRelationProposals(agentId).length, 0);
  assert.ok(multiResult.relations.rejected.length >= 1);
  // Verify en modelOutputContract as well.
  const enCreations = capturedContractEn.slice(capturedContractEn.indexOf('creations:'), capturedContractEn.indexOf('attachments:'));
  assert.match(enCreations, /\bcontent: nonempty string\b/u);
  assert.doesNotMatch(enCreations, /\bcontent\?:/u);
  assert.doesNotMatch(capturedContractEn, /\bsubjectRole\??:/u);
  assert.doesNotMatch(capturedContractEn, /\bsubjectKey\??:/u);
  assert.doesNotMatch(capturedContractEn, /\bactorRoles\??:/u);
  assert.match(capturedContractEn, /\bevidenceSourceIds\?:/u);
  assert.match(capturedContractEn, /\bscope\?:/u);
  const enContinuity = capturedContractEn.slice(capturedContractEn.indexOf('continuity:'));
  assert.doesNotMatch(enContinuity, /\brationale\??:/u);
  assert.doesNotMatch(enContinuity, /"new"/u);
});

test('organization json-object mode normalizes omitted or null empty structure sibling lists before wire validation', async t => {
  for (const variant of [
    { name: 'omits attachments', buildStructure: creation => ({ creations: [creation] }), expectProposal: true },
    { name: 'null attachments', buildStructure: creation => ({ creations: [creation], attachments: null }), expectProposal: true },
    { name: 'omits creations', buildStructure: () => ({ attachments: [] }), expectProposal: false },
    { name: 'null creations', buildStructure: () => ({ creations: null, attachments: [] }), expectProposal: false },
  ]) {
    await t.test(variant.name, async t => {
      const f = fixture(t);
      let orgCalls = 0;
      const generator = createOpenAiCompatibleStructuredGenerator({
        connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
        fetchImpl: async (_url, { body }) => {
          const input = JSON.parse(JSON.parse(body).messages[1].content);
          assert.ok(input.tasks, 'No summary call should occur for fixed-scope episode creations.');
          orgCalls++;
          const memories = [...(input.historicalMaterial?.memories || []), ...input.memories];
          const id = title => memories.find(memory => memory.title === title).id;
          const creation = {
            kind: 'episode', title: 'Museum visit',
            content: 'Lin’s planned museum visit and cancellation.',
            firstMemberId: id('closed'), secondMemberId: id('cancelled'), confidence: 0.9,
          };
          return Response.json({
            choices: [{
              message: {
                content: JSON.stringify({
                  structure: variant.buildStructure(creation),
                  relations: { proposals: [] },
                  ...(input.continuityEvents ? { continuity: { matches: [] } } : {}),
                }),
              },
            }],
          });
        },
      });
      const result = await runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
      assert.equal(orgCalls, 1);
      assert.equal(result.status, variant.expectProposal ? 'completed' : 'no-proposals', result.error);
      assert.equal(f.repository.listStructureProposals(f.agentId).length, variant.expectProposal ? 1 : 0);
    });
  }

  // Non-null invalid sibling list type (e.g. string instead of array) must still fail wire validation.
  const bad = fixture(t);
  let badOrgCalls = 0;
  const badGenerator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const input = JSON.parse(JSON.parse(body).messages[1].content);
      badOrgCalls++;
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              structure: badOrgCalls === 1 ? { creations: [], attachments: 'invalid' } : { creations: [], attachments: [] },
              relations: { proposals: [] },
              ...(input.continuityEvents ? { continuity: { matches: [] } } : {}),
            }),
          },
        }],
      });
    },
  });
  const badResult = await runMemoryConsolidation({ ...bad, runId: bad.plan.id, structureGenerator: badGenerator, relationGenerator: badGenerator });
  assert.equal(badResult.status, 'no-proposals', badResult.error);
  assert.ok(badOrgCalls > 1, 'Invalid non-null attachments type should trigger retry/split instead of being coerced to []');
});
