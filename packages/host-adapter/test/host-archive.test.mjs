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

test('same-occurredAt host turns keep user-before-assistant order and atomic turn boundaries across idle chunks', async () => {
  const dataRoot = createTestDirectory(path.join(os.tmpdir(), 'suzu-memory-host-order-'));
  const service = closeAfterTests(createMemoryService({
    dataRoot,
    agentId: 'host-order-test',
    defaults: {
      ingestion: {
        maximumCoreTokens: 260,
        maximumContextTokens: 260,
      },
    },
  }));
  const hostId = 'codex';
  const sessionId = 'same-timestamp-session';
  const adapter = createChatHostMemoryAdapter({ memory: service, hostId, identity: service.companionIdentity() });
  const sameOccurredAt = '2026-08-06T10:00:00.000Z';

  // Pick 8 turns where at least half have assistant external_id < user external_id.
  const turnIds = [];
  let invertedCount = 0;
  for (let probe = 1; turnIds.length < 8; probe += 1) {
    const turnId = `turn-${String(probe).padStart(2, '0')}`;
    const saved = await adapter.afterReply({
      sessionId,
      turnId,
      recordedAt: sameOccurredAt,
      userMessage: {
        text: `TURN-${String(turnIds.length + 1).padStart(2, '0')}-USER: We talked about the studio archive plan and checked the detailed notes for week ${probe}.`,
        occurredAt: sameOccurredAt,
      },
      assistantMessage: {
        text: `TURN-${String(turnIds.length + 1).padStart(2, '0')}-ASSISTANT: I noted the studio archive schedule and confirmed the follow-up checklist for week ${probe}.`,
        occurredAt: sameOccurredAt,
      },
    });
    const [userEvent, assistantEvent] = saved.events;
    if (assistantEvent.eventId < userEvent.eventId) invertedCount += 1;
    turnIds.push(turnId);
    if (turnIds.length === 8 && invertedCount < 4) {
      throw new Error(`Expected at least 4 hash-inverted turns, got ${invertedCount}`);
    }
  }
  assert.ok(invertedCount >= 4, `Expected at least half the turns to have assistant hash < user hash, got ${invertedCount}/8`);

  const extractMarkers = (sectionText) => [...sectionText.matchAll(/TURN-(\d{2})-(USER|ASSISTANT)/gu)]
    .map((match) => ({ turn: Number(match[1]), role: match[2] }));

  const assertCompleteOrderedPairs = (markers, label) => {
    assert.equal(markers.length % 2, 0, `${label}: must never split a turn (${JSON.stringify(markers)})`);
    for (let index = 0; index < markers.length; index += 2) {
      assert.equal(markers[index].role, 'USER', `${label}: turn must start with USER (${JSON.stringify(markers)})`);
      assert.equal(markers[index + 1].role, 'ASSISTANT', `${label}: turn must end with ASSISTANT (${JSON.stringify(markers)})`);
      assert.equal(markers[index].turn, markers[index + 1].turn, `${label}: USER and ASSISTANT must belong to the same turn`);
      if (index > 0) {
        assert.ok(markers[index].turn > markers[index - 2].turn, `${label}: turns must stay strictly chronological`);
      }
    }
  };

  const sectionBody = (input, headers) => {
    const pattern = new RegExp(`(?:${headers.join('|')})\\s*\\n([\\s\\S]*?)(?=\\n【|$)`, 'u');
    return input.match(pattern)?.[1] || '';
  };

  const observedBatches = [];
  const generator = async ({ input }) => {
    const previousText = sectionBody(input, ['【Earlier context】', '【只读的前文衔接】']);
    const coreText = sectionBody(input, ['【Conversation evidence】', '【待提取记忆的对话正文】']);
    const previousMarkers = extractMarkers(previousText);
    const coreMarkers = extractMarkers(coreText);
    assert.ok(coreMarkers.length > 0, 'Core evidence section must contain turn markers');
    assertCompleteOrderedPairs(coreMarkers, `batch-${observedBatches.length + 1}-core`);
    if (previousMarkers.length) {
      assertCompleteOrderedPairs(previousMarkers, `batch-${observedBatches.length + 1}-previous`);
      assert.ok(previousMarkers.at(-1).turn < coreMarkers[0].turn, 'Previous context must strictly precede core turns');
    }
    observedBatches.push({ previousMarkers, coreMarkers });
    return { output: { memories: [] } };
  };

  // Run onIdle passes first (chunked by maximumCoreTokens), then flush remaining via onSessionEnd.
  for (let pass = 0; pass < 6; pass += 1) {
    const idle = await adapter.onIdle({ lane: 'semantic', generator, structureGenerator: null });
    assert.equal(idle.status, 'completed');
  }
  const flushed = await adapter.onSessionEnd({ lane: 'semantic', generator, structureGenerator: null });
  assert.equal(flushed.status, 'completed');

  assert.ok(observedBatches.length >= 2, `Expected multiple extraction batches, got ${observedBatches.length}`);
  assert.ok(observedBatches.some((batch) => batch.previousMarkers.length > 0),
    'Expected subsequent batch to receive ordered previousContextEvents');

  const allCoreTurns = observedBatches.flatMap((batch) => batch.coreMarkers);
  assertCompleteOrderedPairs(allCoreTurns, 'combined-core');
  assert.deepEqual(
    allCoreTurns.filter((item) => item.role === 'USER').map((item) => item.turn),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );

  const database = closeAfterTests(openMemoryDatabase(service.paths.databasePath, { readOnly: true }));
  const repository = new MemoryRepository(database);
  const storedEvents = repository.listInputEvents(service.agentId, {
    hostId, sessionId, statuses: ['archived'],
  }).items;
  assert.equal(storedEvents.length, 16);
  for (let index = 0; index < storedEvents.length; index += 2) {
    assert.equal(storedEvents[index].actor_role, 'user');
    assert.equal(storedEvents[index + 1].actor_role, 'companion');
    assert.equal(storedEvents[index].metadata.host.turnId, storedEvents[index + 1].metadata.host.turnId);
  }
});
