import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { stateJudgmentFixture } from '../../analysis/test/state-judgment-fixture.mjs';
import { createMemoryService } from '../src/index.mjs';

const agentId = 'suzu';
const speaker = { kind: 'local-user', id: 'lin', name: 'Lin' };
const owner = 'conversation-host';
const scope = eventUpperBound => ({ owner, agentId, eventUpperBound, clears: [] });

function fixture() {
  const dataRoot = createTestDirectory(path.join(os.tmpdir(), 'suzu-state-lease-recovery-'));
  return closeAfterTests(createMemoryService({
    dataRoot,
    agentId,
    defaults: { primaryUserId: speaker.id, userName: speaker.name, memoryOwner: 'Suzu' },
  }));
}

function preference(title, content, { key = 'archive-roast' } = {}) {
  return {
    title,
    content,
    reality: 'real',
    subject: { name: speaker.name },
    actors: [],
    classification: { category: 'preference', key, label: title },
    evidenceMode: 'explicit',
    temporalState: 'current',
    revisionAction: 'add',
    time: null,
    confidence: 0.98,
    importance: 0.8,
    evidence: ['M0001'],
  };
}

async function archive(memory, index, text, candidate) {
  memory.appendEventSources({
    scope: scope(index),
    events: [{
      occurredAt: `2026-09-21T08:0${index}:00.000Z`,
      content: { text },
      world: { id: 'conversation', frame: 'relational' },
      source: {
        version: 1,
        owner,
        recipientAgentId: agentId,
        eventId: `event-${index}`,
        commitSequence: index,
        spaceId: 'conversation',
        eventType: 'user/message',
        sender: speaker,
        topology: {
          kind: 'direct-user-agent-dm',
          participants: [speaker, { kind: 'agent', id: agentId }],
        },
      },
    }],
  });
  const report = await memory.processPendingEvents({
    sourceScope: scope(index),
    generator: async request => {
      assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
      return { output: { memories: Array.isArray(candidate) ? candidate : [candidate] } };
    },
  });
  assert.equal(report.messagesArchived, 1);
  assert.equal(report.generationDiagnostics.repaired, false);
  return report;
}

test('aborting analyzePendingState releases claimed leases so immediate retry runs without deferral', async () => {
  const memory = fixture();
  const goalCandidate = {
    ...preference('Autumn marathon', 'Lin plans to run a marathon this autumn.', { key: 'autumn-marathon' }),
    classification: { category: 'plan', key: 'autumn-marathon', label: 'Autumn marathon' },
  };
  await archive(memory, 1, 'I love black coffee every morning and I plan to run a marathon this autumn.', [
    preference('Black coffee', 'Lin loves black coffee every morning.', { key: 'black-coffee' }),
    goalCandidate,
  ]);

  const controller = new AbortController();
  let abortedCalls = 0;
  await assert.rejects(
    memory.analyzePendingState({
      sourceScope: scope(1),
      maxRequests: 2,
      signal: controller.signal,
      generator: async request => {
        abortedCalls++;
        if (abortedCalls === 1) return stateJudgmentFixture(request);
        controller.abort(new DOMException('Cancelled mid-batch', 'AbortError'));
        throw controller.signal.reason;
      },
    }),
    error => error?.name === 'AbortError',
  );
  assert.equal(abortedCalls, 2);

  const leasesAfterAbort = memory.withRepository(repository =>
    repository.listStateAnalysisRequests(agentId, { statuses: ['pending'], limit: 10 })
      .map(row => ({ status: row.status, leaseOwner: row.lease_owner, leaseExpiresAt: row.lease_expires_at })));
  assert.ok(leasesAfterAbort.length >= 1);
  assert.ok(leasesAfterAbort.every(row => row.leaseOwner === '' && row.leaseExpiresAt === null));

  let retryCalls = 0;
  const followUp = await memory.analyzePendingState({
    sourceScope: scope(1),
    maxRequests: 2,
    generator: async request => {
      retryCalls++;
      return stateJudgmentFixture(request);
    },
  });
  assert.ok(retryCalls >= 1);
  assert.equal(followUp.status, 'completed');
  assert.equal(followUp.counts.deferred, 0);
  assert.ok(followUp.results.every(row => row.request.status === 'completed' && row.reason !== 'state-analysis-already-processing'));
});

test('concurrent reviseEvent retract during analyzePendingState clears cancelled lease and does not block unrelated pending requests', async () => {
  const memory = fixture();
  await archive(memory, 1, 'I love drinking black coffee every morning.',
    preference('Black coffee', 'Lin loves drinking black coffee every morning.', { key: 'black-coffee' }));
  await archive(memory, 2, 'I love playing piano on weekends.',
    preference('Playing piano', 'Lin loves playing piano on weekends.', { key: 'playing-piano' }));

  await assert.rejects(
    memory.analyzePendingState({
      maxRequests: 1,
      generator: async request => {
        memory.reviseEvent(`${owner}:event-1`, { action: 'retract', reason: 'user retracted message' });
        return stateJudgmentFixture(request);
      },
    }),
    error => String(error?.code || '').startsWith('EVENT_SOURCE_'),
  );

  const rowsAfterRevise = memory.withRepository(repository =>
    repository.database.prepare(
      'SELECT id, canonical_key, status, lease_owner, lease_expires_at FROM memory_state_analysis_requests WHERE agent_id = ? ORDER BY created_at ASC, id ASC',
    ).all(agentId));
  assert.equal(rowsAfterRevise.length, 2);
  assert.equal(rowsAfterRevise[0].status, 'cancelled');
  assert.equal(rowsAfterRevise[0].lease_owner, '');
  assert.equal(rowsAfterRevise[0].lease_expires_at, null);
  assert.equal(rowsAfterRevise[1].status, 'pending');
  assert.equal(rowsAfterRevise[1].lease_owner, '');
  assert.equal(rowsAfterRevise[1].lease_expires_at, null);

  let followUpCalls = 0;
  const followUp = await memory.analyzePendingState({
    maxRequests: 1,
    generator: async request => {
      followUpCalls++;
      return stateJudgmentFixture(request);
    },
  });
  assert.equal(followUpCalls, 1);
  assert.equal(followUp.status, 'completed');
  assert.equal(followUp.counts.deferred, 0);
  assert.equal(followUp.results.length, 1);
  assert.equal(followUp.results[0].request.status, 'completed');
  assert.equal(followUp.results[0].request.id, rowsAfterRevise[1].id);
});
