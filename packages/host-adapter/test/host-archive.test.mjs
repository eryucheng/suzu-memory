import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createMemoryService } from '@suzu-memory/service';
import { closeAfterTests, createTestDirectory } from '../../../test/support/suite-resources.mjs';
import { createChatHostMemoryAdapter } from '../src/index.mjs';

test('a semantic host flush archives the healthy session and leaves the failed session retryable', async () => {
  const dataRoot = createTestDirectory(path.join(os.tmpdir(), 'suzu-memory-host-archive-'));
  const service = closeAfterTests(createMemoryService({ dataRoot, agentId: 'host-archive-test' }));
  const hostId = 'codex';
  const adapter = createChatHostMemoryAdapter({ memory: service, hostId, identity: service.companionIdentity() });
  const failing = 'failing-session', healthy = 'healthy-session';
  const failingText = 'The first session visited the library.';
  const healthyText = 'The second session visited the museum.';
  const replyText = 'Thanks for telling me.';
  for (const [sessionId, text] of [[failing, failingText], [healthy, healthyText]]) {
    await adapter.afterReply({
      sessionId, turnId: 'turn-1', recordedAt: '2026-08-05T01:00:00Z',
      userMessage: { text }, assistantMessage: { text: replyText },
    });
  }

  const failureMessage = 'Temporary extraction failure.';
  const failureCode = 'TEMPORARY_EXTRACTION_FAILURE';
  let failExtraction = true;
  const options = {
    lane: 'semantic',
    generator: async ({ input }) => {
      if (failExtraction && input.includes(failingText)) {
        throw Object.assign(new Error(failureMessage), { code: failureCode });
      }
      return { output: { memories: [] } };
    },
    structureGenerator: null,
  };
  const result = await adapter.onSessionEnd(options);
  const database = closeAfterTests(openMemoryDatabase(service.paths.databasePath, { readOnly: true }));
  const repository = new MemoryRepository(database);
  const readEvents = sessionId => repository.listInputEvents(service.agentId, {
    hostId, sessionId, statuses: [],
  }).items;
  assert.deepEqual(readEvents(healthy).map(event => event.status), ['archived', 'archived'],
    'Both healthy host events must be durably archived');
  const failedEvents = readEvents(failing);
  assert.deepEqual(failedEvents.map(event => event.status), ['pending', 'pending']);
  assert.ok(failedEvents.every(event => event.last_error === failureMessage));
  const { items: utterances } = repository.listMemories(service.agentId, { kinds: ['utterance'] });
  assert.deepEqual(utterances.map(memory => memory.content).sort(), [healthyText, replyText].sort());

  assert.equal(result.status, 'completed-with-failures');
  assert.deepEqual(result.failures.map(item => item.sessionId), [failing]);
  assert.deepEqual(result.input.map(item => [item.sessionId, item.status]), [
    [failing, 'completed-with-failures'], [healthy, 'completed'],
  ]);
  assert.equal(result.input[0].batches[0].stage, 'input-events');
  assert.equal(result.input[0].batches[0].error.code, failureCode);
  assert.equal(result.input[0].batches[0].error.message, failureMessage);
  assert.equal(result.input[1].batches[0].status, 'processed');

  failExtraction = false;
  const retry = await adapter.onSessionEnd({ ...options, sessionId: failing });
  assert.equal(retry.status, 'completed');
  assert.deepEqual(readEvents(failing).map(event => event.status), ['archived', 'archived']);
});
