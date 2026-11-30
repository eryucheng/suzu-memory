import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRepository, openMemoryDatabase, ensureCompanionRelationshipStructure, readOrganizationInput, readOrganizationWorkInput } from '@suzu-memory/core';
import { MemoryService, assertMemoryTaskRequest } from '../src/index.mjs';
import { runImmediateMemoryMaintenance, runSemanticMemoryMaintenance } from '@suzu-memory/maintenance';
import { prepareEventContinuity, selectEventContinuityCandidates } from '@suzu-memory/analysis';

function fixture(t, resolution = 'matched') {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const service = Object.assign(Object.create(MemoryService.prototype), { paths: { agentId: 'owner' }, withRepository: callback => callback(repository) });
  const embeddingProvider = Object.assign(async () => ({ model: 'test', vector: [1, 0] }), { model: 'test', dimensions: 2 });
  const requests = [];
  const generator = Object.assign(async request => {
    assertMemoryTaskRequest(request);
    requests.push(request);
    const input = JSON.parse(request.input), byId = new Map(input.memories.map(memory => [memory.id, memory]));
    const output = { structure: { proposals: [] }, relations: { proposals: [] } };
    if (!input.continuityEvents) return { output: request.combinedOutputs ? output : output.structure };
    output.continuity = { matches: input.continuityEvents.map(({ memoryId, candidateIds }) => {
      const memory = byId.get(memoryId), candidates = candidateIds.map(id => byId.get(id));
      return {
        memoryId: memory.id, resolution, candidateId: resolution === 'matched' ? candidates[0].id : '',
        relation: resolution === 'matched' ? 'completes' : '', rationale: '对照原始材料判断具体事件。',
        memorySourceIds: resolution === 'matched' ? [memory.sourceIds[0]] : [],
        candidateSourceIds: resolution === 'matched' ? [candidates[0].sourceIds[0]] : [],
      };
    }) };
    return { output };
  }, { supportsPlannedOrganization: true, supportsCombinedConsolidation: true });
  const run = (options = {}) => runSemanticMemoryMaintenance({ repository, agentId: 'owner',
    structureGenerator: generator, embeddingProvider, flushStructure: true, ...options });
  function seed(id, content, actorRoles = [{ role: 'participant', actorRole: 'agent', actorKey: 'owner' },
    { role: 'participant', actorRole: 'other', actorKey: 'friend', metadata: { actorName: '小明' } }]) {
    const memory = repository.upsertMemory({id, agentId: 'owner', kind: 'event', layer: 'episodic', content,
      reality: 'real', worldId: 'room', worldFrame: 'physical', subjectRole: 'agent', subjectKey: 'owner', actorRoles});
    const source = repository.upsertSource({agentId: 'owner', sourceKind: 'conversation', externalId: id, content});
    repository.linkSource(id, source.id);
    const maintenance = runImmediateMemoryMaintenance({repository, agentId: 'owner', memoryIds: [id], batchId: id});
    return {memory, source, maintenance};
  }
  return {repository, database, service, seed, run, requests, setResolution: value => { resolution = value; }, calls: () => requests.length};
}

test('event continuity ranks compatible history without expanding unrelated worlds or every historical detail', async t => {
  const f = fixture(t);
  const seed = (id, fields = {}) => {
    f.repository.upsertMemory({ id, agentId: 'owner', kind: 'event', layer: 'episodic', content: `Book list progress ${id}`,
      reality: 'real', worldId: 'room', worldFrame: 'physical', ...fields });
    const source = f.repository.upsertSource({ agentId: 'owner', sourceKind: 'conversation', externalId: id, content: id });
    f.repository.linkSource(id, source.id);
  };
  f.repository.transaction(() => {
    for (let i = 0; i < 128; i++) seed(`unrelated-${i}`, { reality: 'fictional', worldId: `story-${i}`, worldFrame: 'fictional' });
    for (let i = 0; i < 30; i++) seed(`historical-${i}`, { worldId: 'another-real-space', worldFrame: 'relational', subjectRole: 'other', subjectKey: 'friend' });
    seed('new-event');
    seed('future-event');
  });
  const details = [], bodies = [], vectorIds = [];
  const detail = f.repository.getMemoryDetail.bind(f.repository), list = f.repository.listMemories.bind(f.repository), vectors = f.repository.readEmbeddingRows.bind(f.repository);
  f.repository.getMemoryDetail = (...args) => { details.push(args[1]); return detail(...args); };
  f.repository.listMemories = (...args) => { const page = list(...args); bodies.push(...page.items.map(row => row.id)); return page; };
  f.repository.readEmbeddingRows = (...args) => { const rows = vectors(...args); vectorIds.push(...rows.map(row => row.memory_id)); return rows; };
  const embeddingProvider = Object.assign(async () => ({ model: 'test', vector: [1, 0] }), { model: 'test', dimensions: 2 });
  const selection = await selectEventContinuityCandidates({ repository: f.repository, agentId: 'owner', memoryIds: ['new-event'], embeddingProvider });
  const prepared = prepareEventContinuity({ repository: f.repository, agentId: 'owner', selection });
  assert.ok(prepared.request);
  assert.ok(prepared.items[0].candidates.length > 0);
  assert.ok(prepared.items[0].candidates.every(row => row.id.startsWith('historical-')));
  assert.equal(details.length, new Set(details).size);
  assert.deepEqual(new Set(details), new Set(JSON.parse(prepared.request.input).memories.map(row => row.id)));
  assert.ok(details.length <= 11);
  assert.ok(bodies.every(id => id === 'new-event' || id.startsWith('historical-')));
  assert.deepEqual(new Set(vectorIds), new Set(['new-event']));
});

test('editing an event invalidates its affected chain, preserves unrelated links and requeues every affected decision', async t => {
  const f = fixture(t);
  f.seed('old', '我们约好整理书单。'); await f.run();
  f.seed('middle', '我们开始整理书单。'); await f.run();
  f.seed('last', '我们完成了书单。'); await f.run();
  f.repository.upsertEdge({ agentId: 'owner', fromMemoryId: 'old', toMemoryId: 'middle', relation: 'associated_with', provenance: 'human' });
  const original = f.repository.getMemoryDetail('owner', 'middle');
  const enqueue = f.repository.enqueueMaintenanceTask.bind(f.repository);
  f.repository.enqueueMaintenanceTask = () => { throw new Error('queue unavailable'); };
  assert.throws(() => f.service.editMemory('middle', {content: '人工更正：这是另一件事，我独自修好了自行车。'}), /queue unavailable/);
  assert.deepEqual(f.repository.getMemoryDetail('owner', 'middle'), original, 'Failed requeue rolls back both content and dependent graph edits.');
  f.repository.enqueueMaintenanceTask = enqueue;
  const edited = f.service.editMemory('middle', {content: '人工更正：这是另一件事，我独自修好了自行车。'});
  assert.equal(edited.metadata.eventContinuity, undefined);
  assert.equal(f.repository.getMemory('last').metadata.eventContinuity, undefined);
  assert.notEqual(edited.canonical_key, f.repository.getMemory('old').canonical_key);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE provenance='event-continuity-v1'").get().n, 0);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE provenance='human'").get().n, 1);
  const task = f.repository.listMaintenanceTasks('owner', {statuses: ['pending'], taskTypes: ['structure-proposal']});
  assert.deepEqual(new Set(task.flatMap(item => item.payload.memoryIds)), new Set(['middle', 'last']));
  f.setResolution('new');
  assert.equal((await f.run()).status, 'completed');
  assert.equal(new Set(['old', 'middle', 'last'].map(id => f.repository.getMemory(id).canonical_key)).size, 3);
  const calls = f.calls(); await f.run(); assert.equal(f.calls(), calls);
});

test('importance-only edits retain event identity without calling the matcher again', async t => {
  const f = fixture(t); f.seed('old', '整理书单。'); await f.run(); f.seed('new', '完成书单。'); await f.run();
  const before = f.repository.getMemory('new');
  const edited = f.service.editMemory('new', { importance: 0.9 });
  assert.deepEqual(edited.metadata.eventContinuity, before.metadata.eventContinuity);
  const calls = f.calls();
  await f.run();
  assert.equal(f.calls(), calls);
});

test('revising a source schedules the changed event and its dependant once each', async t => {
  const f = fixture(t);
  f.seed('old', '我们约好整理书单。'); await f.run();
  f.seed('new', '我们整理完了那份书单。'); await f.run();
  f.repository.upsertSource({ agentId: 'owner', sourceKind: 'conversation', externalId: 'old',
    content: '原话更正，当时约的是整理照片。' });
  assert.equal(f.repository.getMemory('new').metadata.eventContinuity, undefined);
  const queued = f.repository.listMaintenanceTasks('owner', { statuses: ['pending'], taskTypes: ['structure-proposal'] });
  assert.deepEqual(queued.flatMap(task => task.payload.memoryIds).sort(), ['new', 'old']);
  const calls = f.calls();
  f.setResolution('new');
  await f.run();
  assert.equal(f.calls(), calls + 1);
  assert.equal(f.repository.getMemory('new').metadata.eventContinuity.resolution, 'new');
});

test('returning an edited event to earlier text creates a fresh actionable review', async t => {
  const f = fixture(t, 'ambiguous');
  f.seed('old', '整理书单。'); await f.run(); f.seed('new', '完成书单。'); await f.run();
  const original = f.service.listHighLevelProposals().items[0].id;
  f.service.editMemory('new', {content: '完成另一份书单。'}); await f.run();
  f.service.editMemory('new', {content: '完成书单。'}); await f.run();
  const reviews = f.service.listHighLevelProposals().items;
  assert.equal(reviews.length, 1);
  assert.notEqual(reviews[0].id, original);
  f.service.resolveHighLevelProposal('event-continuity', reviews[0].id, {action: 'accept', candidateMemoryId: 'old'});
  assert.equal(f.repository.getMemory('old').canonical_key, f.repository.getMemory('new').canonical_key);
});

for (const resolution of ['matched', 'ambiguous']) test(`deleting an event invalidates its ${resolution} dependents and restore queues fresh analysis`, async t => {
  const f = fixture(t, resolution);
  f.seed('old', '整理书单。'); await f.run(); f.seed('new', '完成书单。'); await f.run();
  const reviewId = f.service.listHighLevelProposals().items[0]?.id;
  const original = f.repository.getMemoryDetail('owner', 'old');
  const enqueue = f.repository.enqueueMaintenanceTask.bind(f.repository);
  f.repository.enqueueMaintenanceTask = () => { throw new Error('queue unavailable'); };
  assert.throws(() => f.service.deleteMemory('old'), /queue unavailable/);
  assert.deepEqual(f.repository.getMemoryDetail('owner', 'old'), original);
  f.repository.enqueueMaintenanceTask = enqueue;
  const deleted = f.service.deleteMemory('old');
  assert.deepEqual(deleted.maintenance.queued.map(task => task.taskType), ['structure-proposal']);
  assert.equal(f.repository.getMemory('old').status, 'deleted');
  assert.equal(f.repository.getMemory('new').metadata.eventContinuity, undefined);
  assert.equal(f.service.listHighLevelProposals().total, 0);
  if (reviewId) assert.throws(() => f.service.resolveHighLevelProposal('event-continuity', reviewId,
    {action: 'accept', candidateMemoryId: 'old'}), /awaiting review/);
  assert.notEqual(f.repository.getMemory('old').canonical_key, f.repository.getMemory('new').canonical_key);
  f.repository.enqueueMaintenanceTask = () => { throw new Error('queue unavailable'); };
  assert.throws(() => f.service.restoreMemory('old'), /queue unavailable/);
  assert.equal(f.repository.getMemory('old').status, 'deleted');
  f.repository.enqueueMaintenanceTask = enqueue;
  f.service.restoreMemory('old');
  assert.equal((await f.run()).status, 'completed');
  assert.equal(f.repository.getMemory('old').status, 'active');
  assert.equal(f.repository.getMemory('new').metadata.eventContinuity.resolution, resolution);
});

test('maintenance after deletion cannot reuse the removed event as an association candidate', async t => {
  const f = fixture(t);
  f.seed('old', '整理书单。'); await f.run(); f.seed('new', '完成书单。'); await f.run();
  const version = () => readOrganizationWorkInput(f.repository, 'owner', ['new']).hash;
  const before = version();
  const evidenceBefore = readOrganizationInput(f.repository, 'owner', ['new']).hash;
  f.service.deleteMemory('old');
  assert.notEqual(version(), before, 'A stale continuity must be reconsidered by the organization owner.');
  assert.equal(readOrganizationInput(f.repository, 'owner', ['new']).hash, evidenceBefore,
    'The active event remains unchanged evidence for its unrelated summaries and relations.');
  const calls = f.calls();
  assert.equal((await f.run()).consolidation.counts['no-proposals'], 1);
  assert.equal(f.calls(), calls, 'Without any remaining older event no model call is needed.');
  assert.equal(f.repository.getMemory('new').metadata.eventContinuity.resolution, 'new');
  assert.equal(f.repository.getMemory('old').status, 'deleted');
  assert.equal(f.repository.listMemoryRelationships('old').length, 0);
});

for (const action of ['accept', 'dismiss']) test(`uncertain event association has one selectable review and can ${action} without another model call`, async t => {
  const f = fixture(t, 'ambiguous'); f.seed('old', '整理书单。'); await f.run(); f.seed('new', '那份书单完成了。'); await f.run();
  const reviews = f.service.listHighLevelProposals();
  assert.equal(reviews.total, 1); assert.equal(reviews.items[0].type, 'event-continuity');
  const id = reviews.items[0].id;
  const detail = f.service.getReviewConsoleProposal('event-continuity', id);
  assert.deepEqual(detail.eventContinuity.candidates.map(memory => memory.id), ['old']);
  assert.equal(detail.permissions.canAccept, true);
  assert.throws(() => f.service.resolveHighLevelProposal('event-continuity', id, {action: 'accept', candidateMemoryId: 'not-a-candidate'}), /reviewed candidates/);
  const calls = f.calls();
  f.service.resolveHighLevelProposal('event-continuity', id, {action, candidateMemoryId: 'old'});
  assert.equal(f.calls(), calls); assert.equal(f.service.listHighLevelProposals().total, 0);
  assert.equal(f.repository.getMemory('new').canonical_key === f.repository.getMemory('old').canonical_key, action === 'accept');
  assert.equal(f.repository.getMemory('new').content, '那份书单完成了。');
  assert.throws(() => f.service.resolveHighLevelProposal('event-continuity', id, {action, candidateMemoryId: 'old'}), /awaiting review/);
  if (action === 'accept') {
    f.service.editMemory('old', { content: '更正：那次实际是修自行车。' });
    assert.notEqual(f.repository.getMemory('new').canonical_key, f.repository.getMemory('old').canonical_key);
  }
});

test('editing a review candidate expires the old review instead of accepting stale evidence', async t => {
  const f = fixture(t, 'ambiguous'); f.seed('old', '整理书单。'); await f.run(); f.seed('new', '完成书单。'); await f.run();
  const id = f.service.listHighLevelProposals().items[0].id;
  f.service.editMemory('old', { content: '更正为修自行车。' });
  assert.equal(f.service.getHighLevelProposal('event-continuity', id).proposal.review_state, 'dismissed');
  assert.throws(() => f.service.resolveHighLevelProposal('event-continuity', id, {action: 'accept', candidateMemoryId: 'old'}), /awaiting review/);
  assert.equal(f.repository.getMemory('new').metadata.eventContinuity, undefined);
  const queued = f.repository.listMaintenanceTasks('owner', {statuses: ['pending'], taskTypes: ['structure-proposal']});
  assert.deepEqual(new Set(queued.flatMap(task => task.payload.memoryIds)), new Set(['old', 'new']));
  assert.equal((await f.run()).status, 'completed');
  const replacement = f.service.listHighLevelProposals().items;
  assert.equal(replacement.length, 1);
  assert.equal(replacement[0].proposal.payload.memoryId, 'new');
  assert.notEqual(replacement[0].id, id);
});

test('human-approved events enter both association and accumulated organization, atomically with approval', t => {
  const f = fixture(t);
  const source = f.repository.upsertSource({agentId: 'owner', sourceKind: 'conversation', externalId: 'review', content: '我整理完书单。'});
  const decision = f.repository.recordIngestionDecision({ agentId: 'owner', batchId: 'human-review', candidateIndex: 0,
    decision: 'review', resultStatus: 'review', sourceIds: [source.id], candidate: {
      kind: 'event', title: '整理书单', content: source.content, subjectRole: 'agent', subjectKey: 'owner',
      reality: 'real', evidenceMode: 'explicit', temporalState: 'historical', revisionAction: 'add',
      eventDate: '2026-09-23', eventStart: '2026-09-23T08:00:00Z', stateFamily: 'not_applicable',
      confidence: 0.9, importance: 0.7,
    } });
  const enqueue = f.repository.enqueueMaintenanceTask.bind(f.repository);
  f.repository.enqueueMaintenanceTask = () => { throw new Error('queue unavailable'); };
  assert.throws(() => f.service.resolveHighLevelProposal('ingestion', decision.id, {action: 'accept'}), /queue unavailable/);
  assert.equal(f.repository.getIngestionDecision('owner', decision.id).review_state, 'pending');
  f.repository.enqueueMaintenanceTask = enqueue;
  const accepted = f.service.resolveHighLevelProposal('ingestion', decision.id, {action: 'accept'});
  assert.deepEqual(new Set(accepted.maintenance.queued.map(task => task.taskType)), new Set(['memory-embedding', 'structure-proposal']));
});

test('shared events keep participant links in the memory graph without creating relationship groups', t => {
  const f = fixture(t);
  ensureCompanionRelationshipStructure({repository: f.repository, agentId: 'owner', createPrimaryRelationship: false});
  const roles = ['owner', 'friend', 'third', 'observer'].map((actorKey, index) => ({actorRole: index === 0 ? 'agent' : 'other', actorKey,
    role: actorKey === 'observer' ? 'observer' : 'participant', metadata: {actorName: actorKey === 'owner' ? '自己' : '同名角色'} }));
  f.seed('first', '我们三人一起完成书单。', roles);
  f.seed('second', '我们三人又去整理工具。', [...roles].reverse());
  const graph = f.service.brainSnapshot({ cachePath: '' });
  const actors = new Map(graph.nodes.filter(node => node.graphNodeType === 'actor').map(node => [node.id, node.actorKey]));
  for (const id of ['first', 'second']) {
    const outgoing = graph.edges.filter(edge => edge.source === id);
    const participants = outgoing.filter(edge => edge.relation === 'about_subject').map(edge => actors.get(edge.target));
    assert.deepEqual(new Set(participants), new Set(['owner', 'friend', 'third']));
    assert.ok(outgoing.some(edge => edge.relation === 'observed_by' && actors.get(edge.target) === 'observer'));
    assert.deepEqual(f.service.getMemory(id).relationships, []);
  }
  assert.deepEqual(f.repository.listRelationships('owner'), []);
});
