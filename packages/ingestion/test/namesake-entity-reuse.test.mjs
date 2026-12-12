import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { appendCompanionEvents, processPendingCompanionEvents } from '../src/index.mjs';

const AGENT_ID = 'companion-namesake-reuse';
const IDENTITY = Object.freeze({
  spaceId: AGENT_ID,
  companionId: AGENT_ID,
  companionName: 'Suzu',
  primaryUserId: 'user-1',
  primaryUserName: 'Lin',
});

test('incidental namesake topic word does not block cross-batch person entity reuse', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);

  const makeTurn = (id, text, at) => ({
    eventId: id,
    eventType: 'conversation.turn',
    occurredAt: at,
    knownAt: at,
    recordedAt: at,
    actor: { id: IDENTITY.primaryUserId, role: 'user', name: IDENTITY.primaryUserName },
    content: { text },
    source: { kind: 'chat', locator: `chat://${id}` },
  });

  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [makeTurn('turn-1', '张明上周帮我修好了主板。', '2026-09-10T10:00:00.000Z')],
  });
  const batch1 = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => {
      assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
      return {
        output: {
          entities: [{ ref: 'E1', kind: 'person', name: '张明', aliases: [], evidence: { sourceRef: 'M0001', quote: '张明' } }],
          memories: [{
            category: 'event',
            title: '张明修主板',
            content: '张明帮⟦P2⟧修好了主板。',
            subject: { ref: 'E1' },
            temporalState: 'completed',
            confidence: 0.9,
            importance: 0.6,
            evidence: ['M0001'],
            entityRefs: ['E1'],
          }],
        },
      };
    },
    now: new Date('2026-09-10T10:05:00.000Z'),
  });
  assert.equal(batch1.status, 'processed');
  const firstEntities = repository.listEntities(AGENT_ID, { kind: 'person' }).filter(e => e.canonical_name === '张明');
  assert.equal(firstEntities.length, 1);

  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [makeTurn('turn-2', '张明今天来修电脑，聊到新上映那部同名小说改编剧，张明说原著更好看。', '2026-09-11T10:00:00.000Z')],
  });
  const batch2Calls = [];
  const batch2 = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => {
      batch2Calls.push(request.schemaName);
      assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
      return {
        output: {
          entities: [{ ref: 'E1', kind: 'person', name: '张明', aliases: [], evidence: { sourceRef: 'M0001', quote: '张明' } }],
          memories: [{
            category: 'event',
            title: '张明来修电脑并聊剧',
            content: '张明来修电脑，聊到新上映那部同名小说改编剧并说原著更好看。',
            subject: { ref: 'E1' },
            temporalState: 'completed',
            confidence: 0.9,
            importance: 0.6,
            evidence: ['M0001'],
            entityRefs: ['E1'],
          }],
        },
      };
    },
    now: new Date('2026-09-11T10:05:00.000Z'),
  });
  assert.equal(batch2.status, 'processed');
  assert.deepEqual(batch2Calls, ['long-term-memory-extraction-v4']);
  assert.equal(batch2.generationDiagnostics.repairAttempts, 0);
  const allZhangMing = repository.listEntities(AGENT_ID, { kind: 'person' }).filter(e => e.canonical_name === '张明');
  assert.equal(allZhangMing.length, 1, 'Batch 2 must reuse batch 1 张明 entity without splitting.');
  assert.equal(allZhangMing[0].id, firstEntities[0].id);
});
