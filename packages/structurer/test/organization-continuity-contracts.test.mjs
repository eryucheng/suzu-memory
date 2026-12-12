import assert from 'node:assert/strict';
import test from 'node:test';
import { closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { planMemoryConsolidation, runMemoryConsolidation, MEMORY_RELATION_OUTPUT_SCHEMA, relationOutputSchema } from '../src/index.mjs';

function fixture({
  content = 'Lin planned a museum visit. The museum was closed, so Lin cancelled it and received a refund.',
  eventFieldsById = {},
} = {}) {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'evidence', content });
  for (const [id, text] of [['old', 'Lin planned a museum visit.'], ['closed', 'The museum was closed.'],
    ['cancelled', 'Lin cancelled the visit.'], ['refund', 'Lin received a refund.']]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: id, content: text,
      subjectRole: 'user', subjectKey: 'lin', ...eventFieldsById[id] });
    repository.linkSource(id, source.id);
  }
  repository.upsertEdge({ agentId, fromMemoryId: 'closed', toMemoryId: 'old', relation: 'associated_with', weight: 1, confidence: 1 });
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['closed', 'cancelled', 'refund'], organizeNewMemories: true });
  return { database, repository, agentId, source, plan };
}

test('organization v4 delivers complete >220-char historical sourceRecords so continuity contradicts succeeds in round 1', async () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database), agentId = 'owner';
  const padding = '会议记录前半段讨论了日程协调、人员分工、交通路线与场地物资准备等例行安排。'.repeat(6);
  const keyClause = '现场确认东门展馆周三全天正常开放，无需改期。';
  const longHistoricalContent = padding + keyClause;
  assert.ok(longHistoricalContent.length > 220);
  assert.ok(longHistoricalContent.indexOf(keyClause) > 180);

  const histSource = repository.upsertSource({
    agentId, sourceKind: 'conversation', externalId: 'hist-long',
    content: longHistoricalContent, occurredAt: '2026-09-01T08:00:00Z', knownAt: '2026-09-01T08:00:00Z',
  });
  const newSource = repository.upsertSource({
    agentId, sourceKind: 'conversation', externalId: 'new-contradict',
    content: '刚才接到通知，东门展馆周三全天闭馆，不能入场。', occurredAt: '2026-09-02T08:00:00Z', knownAt: '2026-09-02T08:00:00Z',
  });
  repository.upsertMemory({
    id: 'hist-open', agentId, kind: 'event', layer: 'episodic', title: '东门展馆开放',
    content: '东门展馆周三全天正常开放。', subjectRole: 'user', subjectKey: 'lin',
    knownAt: '2026-09-01T08:00:00Z', eventStart: '2026-09-01T08:00:00Z',
  });
  repository.linkSource('hist-open', histSource.id);
  repository.upsertMemory({
    id: 'new-closed', agentId, kind: 'event', layer: 'episodic', title: '东门展馆闭馆',
    content: '东门展馆周三全天闭馆。', subjectRole: 'user', subjectKey: 'lin',
    knownAt: '2026-09-02T08:00:00Z', eventStart: '2026-09-02T08:00:00Z',
  });
  repository.linkSource('new-closed', newSource.id);
  repository.upsertEdge({ agentId, fromMemoryId: 'new-closed', toMemoryId: 'hist-open', relation: 'associated_with', weight: 1, confidence: 1 });

  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['new-closed'], organizeNewMemories: true });
  let orgCalls = 0;
  let repairCalls = 0;
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const input = JSON.parse(JSON.parse(body).messages[1].content);
      if (input.continuityEvents) {
        orgCalls++;
        assert.ok(input.historicalMaterial.sourceRecords.some(source => source.content === longHistoricalContent),
          'Complete >220-char historical source must be visible in round 1.');
        const rows = [...input.historicalMaterial.memories, ...input.memories];
        const id = title => rows.find(memory => memory.title === title).id;
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          structure: { creations: [], attachments: [] },
          relations: { proposals: [] },
          continuity: { matches: [{
            memoryId: id('东门展馆闭馆'), resolution: 'matched', candidateId: id('东门展馆开放'), relation: 'contradicts',
            newQuote: '东门展馆周三全天闭馆', oldQuote: '东门展馆周三全天正常开放',
          }] },
        }) } }] });
      }
      repairCalls++;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ matches: [] }) } }] });
    },
  });
  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'no-proposals', result.error);
  assert.equal(orgCalls, 1);
  assert.equal(repairCalls, 0);
  assert.ok(repository.findEdge({ agentId, fromMemoryId: 'new-closed', toMemoryId: 'hist-open', relation: 'contradicts' }));
  assert.deepEqual(['hist-open', 'new-closed'].map(id => repository.getMemory(id).status), ['disputed', 'disputed']);
});

test('organization v4 isolates unknown-property continuity wire rejections and safely disables allowImplicitNew on unattributable wire failures', async t => {
  // 1) Extra unknown property with valid relation -> still isolated to that 1 event and never silently accepted.
  const extraProp = fixture();
  let extraRepairEvents = null;
  let extraRepairProblems = null;
  const extraGenerator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const input = JSON.parse(JSON.parse(body).messages[1].content);
      if (input.continuityEvents) {
        const rows = [...(input.historicalMaterial?.memories || []), ...input.memories];
        const id = title => rows.find(memory => memory.title === title).id;
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          structure: { creations: [], attachments: [] },
          relations: { proposals: [] },
          continuity: { matches: [{ memoryId: id('cancelled'), resolution: 'matched', candidateId: id('old'), relation: 'cancels', extraField: true }] },
        }) } }] });
      }
      const rows = input.memories || [];
      const titleById = new Map(rows.map(memory => [memory.id, memory.title]));
      extraRepairEvents = input.events.map(event => titleById.get(event.memoryId));
      extraRepairProblems = input.validationErrors.flatMap(entry => entry.problems);
      const id = title => rows.find(memory => memory.title === title)?.id;
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        matches: [{ memoryId: id('cancelled'), resolution: 'matched', candidateId: id('old'), relation: 'cancels' }],
      }) } }] });
    },
  });
  await runMemoryConsolidation({ ...extraProp, runId: extraProp.plan.id, structureGenerator: extraGenerator, relationGenerator: extraGenerator });
  assert.deepEqual(extraRepairEvents, ['cancelled']);
  assert.deepEqual(extraRepairProblems, ['invalid-decision-shape']);
  assert.equal(extraProp.repository.getMemory('cancelled').metadata.eventContinuity.resolution, 'matched');
  assert.equal(extraProp.repository.getMemory('closed').metadata.eventContinuity.resolution, 'new');
  assert.equal(extraProp.repository.getMemory('refund').metadata.eventContinuity.resolution, 'new');

  // 2) Missing memoryId or unknown memoryId in wire-rejected item -> disables allowImplicitNew so all 3 events enter repair.
  for (const variant of [
    { name: 'missing memoryId', buildMatch: () => ({ resolution: 'matched', relation: 'invalid_relation' }) },
    { name: 'unknown memoryId', buildMatch: () => ({ memoryId: 'e999', resolution: 'matched', relation: 'invalid_relation' }) },
  ]) {
    await t.test(variant.name, async () => {
      const f = fixture();
      let repairEventTitles = null;
      const generator = createOpenAiCompatibleStructuredGenerator({
        connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
        fetchImpl: async (_url, { body }) => {
          const input = JSON.parse(JSON.parse(body).messages[1].content);
          if (input.continuityEvents) {
            return Response.json({ choices: [{ message: { content: JSON.stringify({
              structure: { creations: [], attachments: [] },
              relations: { proposals: [] },
              continuity: { matches: [variant.buildMatch()] },
            }) } }] });
          }
          const rows = input.memories || [];
          const titleById = new Map(rows.map(memory => [memory.id, memory.title]));
          repairEventTitles = input.events.map(event => titleById.get(event.memoryId)).sort();
          return Response.json({ choices: [{ message: { content: JSON.stringify({
            matches: input.events.map(({ memoryId }) => ({ memoryId, resolution: 'new' })),
          }) } }] });
        },
      });
      await runMemoryConsolidation({ ...f, runId: f.plan.id, structureGenerator: generator, relationGenerator: generator });
      assert.deepEqual(repairEventTitles, ['cancelled', 'closed', 'refund']);
    });
  }
});

test('Chinese relation schema removes stale 30-char rationale cap and aligns needsFullEvidence descriptions', () => {
  assert.doesNotMatch(MEMORY_RELATION_OUTPUT_SCHEMA.properties.proposals.items.properties.rationale.description, /不超过30字/u);
  const zhSchema = relationOutputSchema(null, { excerpted: true, language: 'zh' });
  const enSchema = relationOutputSchema(null, { excerpted: true, language: 'en' });
  assert.doesNotMatch(zhSchema.properties.proposals.items.properties.rationale.description, /不超过30字/u);
  assert.match(zhSchema.properties.needsFullEvidence.description, /设为 true，否则设为 false/u);
  assert.match(enSchema.properties.needsFullEvidence.description, /otherwise false/u);
});
