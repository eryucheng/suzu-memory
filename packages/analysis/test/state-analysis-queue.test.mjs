import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase, withEventSourceExecution } from '@suzu-memory/core';
import { processPendingCompanionEvents } from '@suzu-memory/ingestion';
import { runSemanticMemoryMaintenance } from '@suzu-memory/maintenance';
import { processPendingStateAnalysisRequests } from '../src/index.mjs';
import { stateJudgmentFixture } from './state-judgment-fixture.mjs';

const agentId = 'queue-agent';
const at = '2026-09-06T00:00:00.000Z';
const owner = 'queue-events';

function openRepository(t) {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  return new MemoryRepository(database);
}

async function archiveEvidence(repository, agentId, commitSequence, text) {
  const eventId = `event-${agentId}-${commitSequence}`;
  const eventType = 'message.created';
  const { event } = repository.appendInputEvent({ agentId, externalId: eventId, protocolVersion: 2, eventType,
    actorRole: 'user', actorKey: 'user', occurredAt: at, recordedAt: at, content: { text },
    metadata: { eventSource: { version: 1, owner, recipientAgentId: agentId, eventId, eventType, commitSequence, spaceId: 'direct',
      sender: { kind: 'local-user', id: 'user' }, topology: { kind: 'space' } } } });
  const archived = await processPendingCompanionEvents({ repository, agentId, identity: { primaryUserId: 'user' },
    candidateEventIds: [event.id], maximumEvents: 1, memoriesOverride: [] });
  assert.equal(archived.eventsProcessed, 1);
  const memory = repository.listMemories(agentId, { kinds: ['utterance'] }).items.find(row => row.content === text);
  const [source] = repository.getMemoryDetail(agentId, memory.id).sources;
  return { agentId, memoryIds: [memory.id], sourceIds: [source.id] };
}

function queue(repository, evidence, id, options = {}) {
  const { wasInserted, ...request } = repository.recordStateAnalysisRequest({
    ...evidence, id, batchId: id, candidateIndex: 0, stateFamily: 'goal',
    subjectRole: 'user', subjectKey: 'user', canonicalKey: id, targetLabel: id,
    representationLayer: 'reported', evidenceMode: 'explicit', createdAt: at, ...options });
  assert.equal(wasInserted, true);
  return request;
}

function legacyPrefix(repository, evidence, count, batchId) {
  return repository.transaction(() => Array.from({ length: count }, (_, index) =>
    queue(repository, evidence, `legacy-${String(index).padStart(3, '0')}`, {
      stateFamily: 'identity', ...(batchId && { batchId, candidateIndex: index }),
    })));
}

function offlineJudgment(calls) {
  return async call => {
    calls.push(...call.stateAnalysisTasks.map(task => task.stateAnalysisRequestId));
    return stateJudgmentFixture(call);
  };
}

function outcome(run) {
  return { status: run.status, selected: run.selected, results: run.results.map(({ request }) => [request.id, request.status]) };
}

test('semantic maintenance processes the 501st pending request and terminates on a legacy-only queue', async t => {
  const repository = openRepository(t);
  const evidence = await archiveEvidence(repository, agentId, 1, 'I work as a librarian.');
  const legacy = legacyPrefix(repository, evidence, 500, 'archive-batch');
  const valid = queue(repository, evidence, 'librarian', { batchId: 'archive-batch', candidateIndex: 500,
    stateFamily: 'identity', targetLabel: 'Librarian', targetSpec: { identityField: 'occupation', fieldCardinality: 'single' } });
  const calls = [];
  const maintenance = async () => (await runSemanticMemoryMaintenance({ repository, agentId,
    generator: offlineJudgment(calls), structureGenerator: null, maximumStateRequests: 1 })).stateAnalysis;

  const first = await maintenance();
  const second = await maintenance();
  assert.deepEqual([outcome(first), outcome(second), calls, repository.getStateAnalysisRequest(agentId, valid.id).status], [
    { status: 'completed', selected: 1, results: [[valid.id, 'completed']] },
    { status: 'empty', selected: 0, results: [] },
    [valid.id],
    'completed',
  ]);
  assert.deepEqual(repository.listStateAnalysisRequests(agentId, { statuses: ['pending'], limit: 500 }), legacy);
});

test('scoped selection crosses tied keys in ID order, without duplicates or exceeding the selected limit', async t => {
  const repository = openRepository(t);
  const eligible = await archiveEvidence(repository, agentId, 1, 'I plan to run and swim.');
  const future = await archiveEvidence(repository, agentId, 2, 'A future plan.');
  const other = await archiveEvidence(repository, 'other-agent', 1, 'Another agent’s plan.');
  legacyPrefix(repository, eligible, 499);
  // All have the same timestamp and candidate index. The first two eligible IDs
  // straddle the boundary, with an out-of-scope record between them.
  for (const id of ['request-d', 'request-c', 'request-b', 'request-a']) queue(repository, eligible, id);
  const futureRequest = queue(repository, future, 'request-ab-future');
  const otherRequest = queue(repository, other, 'request-ac-other');
  const calls = [];
  const select = maxRequests => withEventSourceExecution(repository, () =>
    processPendingStateAnalysisRequests({ repository, agentId, maxRequests, generator: offlineJudgment(calls) }),
  { sourceScope: { owner, agentId, eventUpperBound: 1, clears: [] } });

  const first = await select(2);
  assert.deepEqual(outcome(first), { status: 'completed', selected: 2, results: [['request-a', 'completed'], ['request-b', 'completed']] });
  assert.deepEqual(calls, ['request-a', 'request-b']);
  const next = await select(1);
  assert.deepEqual(outcome(next), { status: 'completed', selected: 1, results: [['request-c', 'completed']] });
  assert.deepEqual(calls, ['request-a', 'request-b', 'request-c']);
  assert.equal(repository.getStateAnalysisRequest(agentId, 'request-d').status, 'pending');
  assert.deepEqual(repository.getStateAnalysisRequest(agentId, futureRequest.id), futureRequest);
  assert.deepEqual(repository.getStateAnalysisRequest(other.agentId, otherRequest.id), otherRequest);
});
