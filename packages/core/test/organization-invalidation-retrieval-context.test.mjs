import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MemoryRepository,
  memoryRetrievalContextSourceHash,
  openMemoryDatabase,
  proposeMemoryStructure,
  readStructureSummaryMaterial,
  resolveMemoryStructureProposal,
} from '../src/index.mjs';

function pendingSummaryTasks(repository, agentId, memoryId) {
  return repository
    .listMaintenanceTasks(agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] })
    .filter(task => task.payload.memoryIds.includes(memoryId));
}

function seedFixedScopeTopicFixture(t, { acceptBeforeEdit = false } = {}) {
  const database = openMemoryDatabase(':memory:');
  t.after(() => { if (database.isOpen) database.close(); });
  const repository = new MemoryRepository(database);
  const agentId = 'owner';

  for (let i = 0; i < 6; i++) {
    const id = `m-${i}`;
    repository.upsertMemory({
      id,
      agentId,
      kind: 'event',
      layer: 'episodic',
      title: `Entry ${i}`,
      content: `Hobby note ${i}.`,
      knownAt: `2026-08-0${i + 1}T08:00:00.000Z`,
    });
  }

  const created = proposeMemoryStructure(repository, {
    agentId,
    kind: 'topic',
    fixedScope: true,
    title: 'Hobby log',
    content: 'Recurring hobby notes.',
    memberIds: ['m-0', 'm-1', 'm-2'],
  });
  const topicId = created.result_memory_id;
  const attached = proposeMemoryStructure(repository, {
    agentId,
    kind: 'topic',
    operation: 'attach',
    linkOnly: true,
    targetMemoryId: topicId,
    memberIds: ['m-3', 'm-4', 'm-5'],
  });

  if (acceptBeforeEdit) {
    resolveMemoryStructureProposal(repository, { agentId, proposalId: created.id, action: 'accept' });
    resolveMemoryStructureProposal(repository, { agentId, proposalId: attached.id, action: 'accept' });
  }

  return { repository, agentId, created, attached, topicId };
}

test('editing a fixed-scope topic defining member behaves identically for pending and accepted proposals', t => {
  const pendingCase = seedFixedScopeTopicFixture(t, { acceptBeforeEdit: false });
  const acceptedCase = seedFixedScopeTopicFixture(t, { acceptBeforeEdit: true });

  for (const ctx of [pendingCase, acceptedCase]) {
    ctx.repository.editMemoryManually({
      agentId: ctx.agentId,
      memoryId: 'm-0',
      patch: { content: 'Updated defining hobby note 0.' },
    });
  }

  const pendingTopic = pendingCase.repository.getMemory(pendingCase.topicId);
  const acceptedTopic = acceptedCase.repository.getMemory(acceptedCase.topicId);
  assert.equal(pendingTopic.status, 'active');
  assert.equal(acceptedTopic.status, 'active');

  const pendingMembers = pendingCase.repository.listTopicMembers({
    agentId: pendingCase.agentId,
    topicId: pendingCase.topicId,
  }).map(member => member.id).sort();
  const acceptedMembers = acceptedCase.repository.listTopicMembers({
    agentId: acceptedCase.agentId,
    topicId: acceptedCase.topicId,
  }).map(member => member.id).sort();
  assert.deepEqual(pendingMembers, ['m-0', 'm-1', 'm-2', 'm-3', 'm-4', 'm-5']);
  assert.deepEqual(pendingMembers, acceptedMembers);

  const pendingRefresh = pendingSummaryTasks(pendingCase.repository, pendingCase.agentId, pendingCase.topicId);
  const acceptedRefresh = pendingSummaryTasks(acceptedCase.repository, acceptedCase.agentId, acceptedCase.topicId);
  assert.equal(pendingRefresh.length, 1);
  assert.equal(acceptedRefresh.length, 1);
  assert.equal(pendingRefresh[0].payload.batchId, acceptedRefresh[0].payload.batchId);

  // Proposal stays pending without suspension and can be confirmed later without changing effective state.
  const proposal = pendingCase.repository.getStructureProposal(pendingCase.agentId, pendingCase.created.id);
  assert.equal(proposal.review_state, 'pending');
  assert.equal(proposal.metadata.evidenceSuspended, undefined);
  const confirmed = resolveMemoryStructureProposal(pendingCase.repository, {
    agentId: pendingCase.agentId,
    proposalId: pendingCase.created.id,
    action: 'accept',
  });
  assert.equal(confirmed.status, 'accepted');
  assert.equal(confirmed.memory.id, pendingCase.topicId);
  assert.equal(pendingSummaryTasks(pendingCase.repository, pendingCase.agentId, pendingCase.topicId).length, 1);

  // Stored summary provenance still records the original defining scope for the queued refresh.
  const material = readStructureSummaryMaterial(pendingCase.repository, pendingCase.repository.getMemory(pendingCase.topicId));
  assert.equal(material.fixedScope, true);
  assert.deepEqual(material.memoryIds, ['m-0', 'm-1', 'm-2']);
});

test('editing a non-defining linkOnly member on a pending fixed-scope topic preserves sibling edges and skips summary refresh', t => {
  const { repository, agentId, attached, topicId } = seedFixedScopeTopicFixture(t, { acceptBeforeEdit: false });

  repository.editMemoryManually({
    agentId,
    memoryId: 'm-3',
    patch: { content: 'Minor detail update on non-defining member 3.' },
  });

  assert.equal(repository.getMemory(topicId).status, 'active');
  assert.deepEqual(
    repository.listTopicMembers({ agentId, topicId }).map(member => member.id).sort(),
    ['m-0', 'm-1', 'm-2', 'm-3', 'm-4', 'm-5'],
  );
  assert.deepEqual(pendingSummaryTasks(repository, agentId, topicId), []);

  const updatedAttach = repository.getStructureProposal(agentId, attached.id);
  assert.equal(updatedAttach.review_state, 'pending');
  assert.equal(updatedAttach.metadata.evidenceSuspended, undefined);
  const accepted = resolveMemoryStructureProposal(repository, {
    agentId,
    proposalId: attached.id,
    action: 'accept',
  });
  assert.equal(accepted.status, 'accepted');
});

test('editing a member of a pending fixed-scope episode does not leave evidenceSuspended permanently stuck', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => { if (database.isOpen) database.close(); });
  const repository = new MemoryRepository(database);
  const agentId = 'owner';

  for (const [id, content, eventStart] of [
    ['ep-1', 'Booked train tickets.', '2026-08-01T08:00:00.000Z'],
    ['ep-2', 'Checked into the hotel.', '2026-08-02T14:00:00.000Z'],
    ['ep-3', 'Visited the seaside promenade.', '2026-08-02T18:00:00.000Z'],
  ]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content, eventStart, knownAt: eventStart });
  }

  const created = proposeMemoryStructure(repository, {
    agentId,
    kind: 'episode',
    fixedScope: true,
    title: 'Coastal trip',
    content: 'Lin’s coastal weekend trip.',
    memberIds: ['ep-1', 'ep-2'],
  });
  const attached = proposeMemoryStructure(repository, {
    agentId,
    kind: 'episode',
    operation: 'attach',
    linkOnly: true,
    targetMemoryId: created.result_memory_id,
    memberIds: ['ep-3'],
  });

  repository.editMemoryManually({ agentId, memoryId: 'ep-1', patch: { content: 'Booked express train tickets.' } });
  repository.editMemoryManually({ agentId, memoryId: 'ep-3', patch: { content: 'Walked along the seaside promenade at sunset.' } });

  assert.equal(repository.getMemory(created.result_memory_id).status, 'active');
  assert.deepEqual(
    repository.listEpisodeMembers({ agentId, episodeId: created.result_memory_id }).map(member => member.id).sort(),
    ['ep-1', 'ep-2', 'ep-3'],
  );
  assert.deepEqual(pendingSummaryTasks(repository, agentId, created.result_memory_id), []);

  for (const proposalId of [created.id, attached.id]) {
    const proposal = repository.getStructureProposal(agentId, proposalId);
    assert.equal(proposal.review_state, 'pending');
    assert.equal(proposal.metadata.evidenceSuspended, undefined);
    const accepted = resolveMemoryStructureProposal(repository, { agentId, proposalId, action: 'accept' });
    assert.equal(accepted.status, 'accepted');
  }
});

test('deleting a member still retires a pending fixed-scope topic proposal and suspends a pending fixed-scope episode proposal', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => { if (database.isOpen) database.close(); });
  const repository = new MemoryRepository(database);
  const agentId = 'owner';

  for (const id of ['d-1', 'd-2']) {
    repository.upsertMemory({
      id,
      agentId,
      kind: 'event',
      layer: 'episodic',
      content: `Event ${id}.`,
      knownAt: '2026-08-10T08:00:00.000Z',
    });
  }

  const topic = proposeMemoryStructure(repository, {
    agentId,
    kind: 'topic',
    fixedScope: true,
    title: 'Short topic',
    content: 'Two-member topic.',
    memberIds: ['d-1', 'd-2'],
  });
  const episode = proposeMemoryStructure(repository, {
    agentId,
    kind: 'episode',
    fixedScope: true,
    title: 'Short episode',
    content: 'Two-member episode.',
    memberIds: ['d-1', 'd-2'],
  });

  repository.setMemoryDeleted({ agentId, memoryId: 'd-1' });

  assert.equal(repository.getStructureProposal(agentId, topic.id).review_state, 'dismissed');
  assert.equal(repository.getMemory(topic.result_memory_id).status, 'deleted');
  assert.equal(repository.getMemory(episode.result_memory_id).status, 'active');
  assert.equal(repository.getStructureProposal(agentId, episode.id).metadata.evidenceSuspended, 1);
});

test('repository retrieval context accepts decoded short names and expanded long person names while rejecting empty or oversized text', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => { if (database.isOpen) database.close(); });
  const repository = new MemoryRepository(database);
  const agentId = 'owner';

  const shortPerson = repository.ensureActorEntity({
    agentId,
    actorRole: 'user',
    actorKey: 'lin',
    displayName: '林晚',
  }).entity;
  const longName = 'Dr. Maximilian Alexander Constantine von Humboldt-Schwarzenberg III';
  const longPerson = repository.ensureActorEntity({
    agentId,
    actorRole: 'other',
    actorKey: 'max',
    displayName: longName,
  }).entity;

  const shortMemory = repository.upsertMemory({
    id: 'short-mem',
    agentId,
    kind: 'fact',
    layer: 'semantic',
    content: '林晚喜欢咖啡。',
    subjectRole: 'user',
    subjectKey: 'lin',
  });
  const longMemory = repository.upsertMemory({
    id: 'long-mem',
    agentId,
    kind: 'fact',
    layer: 'semantic',
    content: `${longName} plays violin.`,
    subjectRole: 'other',
    subjectKey: 'max',
  });

  const shortStored = repository.upsertMemoryRetrievalContext({
    agentId,
    memoryId: shortMemory.id,
    policyVersion: 'retrieval-context-v1',
    sourceHash: memoryRetrievalContextSourceHash(shortMemory),
    contextText: '林晚喜欢咖啡',
    queryTerms: ['林晚咖啡'],
    personSpans: {
      context: [{ start_utf16: 0, end_utf16: 2, entity_id: shortPerson.id }],
      queryTerms: [[{ start_utf16: 0, end_utf16: 2, entity_id: shortPerson.id }]],
    },
    promptVersion: 'retrieval-context-v1',
  });
  assert.equal(shortStored.wasInserted, true);
  assert.equal(shortStored.context_text, '林晚喜欢咖啡');

  const prefix = 'Context about ';
  const filler = ' and classical repertoire studies'.repeat(20);
  const expandedContext = `${prefix}${longName}${filler}`;
  assert.ok(expandedContext.length > 600);
  const expandedTerm = `${longName} violin repertoire`;
  assert.ok(expandedTerm.length > 40);

  const longStored = repository.upsertMemoryRetrievalContext({
    agentId,
    memoryId: longMemory.id,
    policyVersion: 'retrieval-context-v1',
    sourceHash: memoryRetrievalContextSourceHash(longMemory),
    contextText: expandedContext,
    queryTerms: [expandedTerm],
    personSpans: {
      context: [{ start_utf16: prefix.length, end_utf16: prefix.length + longName.length, entity_id: longPerson.id }],
      queryTerms: [[{ start_utf16: 0, end_utf16: longName.length, entity_id: longPerson.id }]],
    },
    promptVersion: 'retrieval-context-v1',
  });
  assert.equal(longStored.wasInserted, true);
  assert.equal(longStored.context_text, expandedContext);
  assert.deepEqual(longStored.queryTerms, [expandedTerm]);

  assert.throws(() => repository.upsertMemoryRetrievalContext({
    agentId,
    memoryId: shortMemory.id,
    policyVersion: 'retrieval-context-v2',
    sourceHash: memoryRetrievalContextSourceHash(shortMemory),
    contextText: '   ',
    queryTerms: [],
    promptVersion: 'retrieval-context-v1',
  }), /between 1 and/u);

  assert.throws(() => repository.upsertMemoryRetrievalContext({
    agentId,
    memoryId: shortMemory.id,
    policyVersion: 'retrieval-context-v2',
    sourceHash: memoryRetrievalContextSourceHash(shortMemory),
    contextText: 'a'.repeat(1201),
    queryTerms: [],
    promptVersion: 'retrieval-context-v1',
  }), /between 1 and/u);

  assert.throws(() => repository.upsertMemoryRetrievalContext({
    agentId,
    memoryId: shortMemory.id,
    policyVersion: 'retrieval-context-v2',
    sourceHash: memoryRetrievalContextSourceHash(shortMemory),
    contextText: 'Valid context text',
    queryTerms: ['q'.repeat(121)],
    promptVersion: 'retrieval-context-v1',
  }), /exceed maximum allowed length/u);

  const twelveTerms = Array.from({ length: 12 }, (_, index) => `青港关键词${index + 1}`);
  const storedTwelve = repository.upsertMemoryRetrievalContext({
    agentId,
    memoryId: shortMemory.id,
    policyVersion: 'retrieval-context-v3',
    sourceHash: memoryRetrievalContextSourceHash(shortMemory),
    contextText: '程砚关于咖啡偏好的补充检索上下文。',
    queryTerms: twelveTerms,
    promptVersion: 'retrieval-context-v1',
  });
  assert.equal(storedTwelve.queryTerms.length, 12);

  assert.throws(() => repository.upsertMemoryRetrievalContext({
    agentId,
    memoryId: shortMemory.id,
    policyVersion: 'retrieval-context-v4',
    sourceHash: memoryRetrievalContextSourceHash(shortMemory),
    contextText: '程砚关于咖啡偏好的补充检索上下文。',
    queryTerms: [...twelveTerms, '青港关键词13'],
    promptVersion: 'retrieval-context-v1',
  }), /cannot exceed 12 query terms/u);
  assert.equal(repository.getCurrentMemoryRetrievalContext(shortMemory.id, { policyVersion: 'retrieval-context-v4' }), null);
});
