import assert from 'node:assert/strict';
import test from 'node:test';
import { closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { assertMemoryTaskRequest, validateMemoryTaskOutput } from '@suzu-memory/service';
import { planMemoryConsolidation, runMemoryConsolidation, ORGANIZATION_SCHEMA_NAME } from '../src/index.mjs';
import { newOrganizationPart, organizationBudget, prepareOrganizationPart, selectSharedOrganizationHistory } from '../src/organization-token-budget.mjs';

const noContinuation = events => ({
  matches: events.map(({ memoryId }) => ({
    memoryId,
    resolution: 'new',
    candidateId: '',
    relation: '',
    rationale: 'A separate event.',
  })),
});

function createRepo(agentId = 'owner') {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'lin', displayName: 'Lin' });
  const addRecord = ({
    id, content, knownAt, kind = 'event', layer = 'episodic', temporalState = 'completed',
    subjectRole = 'user', subjectKey = 'lin', personSpans = [], status = 'active',
  }) => {
    const source = repository.upsertSource({
      agentId, sourceKind: 'conversation', externalId: id, content, occurredAt: knownAt, knownAt,
    });
    repository.upsertMemory({
      id, agentId, kind, layer, temporalState, status, title: id,
      content: personSpans.length ? { text: content, personSpans } : content,
      knownAt, ...(kind === 'event' ? { eventStart: knownAt } : {}),
      subjectRole, subjectKey,
    });
    repository.linkSource(id, source.id);
    return source;
  };
  return { repository, agentId, addRecord };
}

function createCapturingGenerator(buildProposals = () => ({ proposals: [] })) {
  const captured = [];
  const generator = Object.assign(async request => {
    assert.equal(request.schemaName, ORGANIZATION_SCHEMA_NAME);
    assertMemoryTaskRequest(request);
    const wire = request.modelInput;
    const input = JSON.parse(wire);
    captured.push({ wire, input, systemPrompt: request.systemPrompt, modelSchema: request.modelSchema });
    const output = request.decodeOutput({
      structure: { creations: [], attachments: [] },
      relations: buildProposals(input),
      ...(input.continuityEvents ? { continuity: noContinuation(input.continuityEvents) } : {}),
    });
    validateMemoryTaskOutput(request, output);
    return { output };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });
  return { captured, generator };
}

function commonPrefixLength(left, right) {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) index += 1;
  return index;
}

test('planned organization places stable shared history before varying new memories for prefix caching', async () => {
  const { repository, agentId, addRecord } = createRepo();
  repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'alice', displayName: 'Alice' });
  repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'bob', displayName: 'Bob' });
  const h1Source = addRecord({ id: 'hist-early', content: 'Lin booked tickets for the lantern festival.', knownAt: '2026-01-01T08:00:00.000Z' });
  const h2Source = addRecord({ id: 'hist-later', content: 'Lin checked the lantern festival map.', knownAt: '2026-01-02T08:00:00.000Z' });
  const newASource = addRecord({ id: 'new-a', content: 'Alice asked Lin about the lantern festival route.', knownAt: '2026-01-03T08:00:00.000Z', subjectRole: 'other', subjectKey: 'alice' });
  addRecord({ id: 'new-b', content: 'Lin packed a camera for the lantern festival.', knownAt: '2026-01-04T08:00:00.000Z' });
  addRecord({ id: 'new-c', content: 'Bob met Lin outside the lantern festival gate.', knownAt: '2026-01-05T08:00:00.000Z', subjectRole: 'other', subjectKey: 'bob' });
  addRecord({ id: 'new-d', content: 'Lin walked into the lantern festival hall.', knownAt: '2026-01-06T08:00:00.000Z' });

  repository.upsertEdge({ agentId, fromMemoryId: 'new-a', toMemoryId: 'hist-later', relation: 'associated_with', weight: 1, confidence: 1 });
  repository.upsertEdge({ agentId, fromMemoryId: 'new-a', toMemoryId: 'hist-early', relation: 'associated_with', weight: 0.7, confidence: 1 });
  repository.upsertEdge({ agentId, fromMemoryId: 'new-c', toMemoryId: 'hist-early', relation: 'associated_with', weight: 1, confidence: 1 });
  repository.upsertEdge({ agentId, fromMemoryId: 'new-c', toMemoryId: 'hist-later', relation: 'associated_with', weight: 0.7, confidence: 1 });

  const plan = planMemoryConsolidation({
    repository, agentId, triggerMemoryIds: ['new-a', 'new-b', 'new-c', 'new-d'], organizeNewMemories: true,
    metadata: { newMemoryPlan: { version: 2, groups: [{ memoryIds: ['new-a', 'new-b'] }, { memoryIds: ['new-c', 'new-d'] }] } },
  });
  const { captured, generator } = createCapturingGenerator(input => {
    const rows = [...input.historicalMaterial.memories, ...input.memories];
    const sources = [...input.historicalMaterial.sourceRecords, ...input.sourceRecords];
    const id = title => rows.find(memory => memory.title === title)?.id;
    return id('new-a') ? {
      proposals: [{
        relation: 'reason_for', scope: 'lantern festival', fromMemoryId: id('hist-early'), toMemoryId: id('new-a'),
        evidenceSourceIds: [
          sources.find(source => source.content === h1Source.content).id,
          sources.find(source => source.content === newASource.content).id,
        ],
        confidence: 0.9, rationale: 'Booking tickets prompted planning the route.',
      }],
    } : { proposals: [] };
  });

  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(captured.length, 2);
  assert.equal(captured[0].systemPrompt, captured[1].systemPrompt);
  for (const { wire, input } of captured) {
    assert.deepEqual(Object.keys(input).slice(0, 3), ['historicalMaterial', 'memories', 'sourceRecords']);
    assert.ok(wire.startsWith('{"historicalMaterial":'));
    assert.deepEqual(input.historicalMaterial.memories.slice(0, 2).map(memory => [memory.title, memory.id]), [['hist-early', 'e1'], ['hist-later', 'e2']]);
    assert.deepEqual(input.historicalMaterial.sourceRecords.slice(0, 2).map(source => [source.content, source.id]), [[h1Source.content, 's1'], [h2Source.content, 's2']]);
    assert.equal(input.historicalMaterial.memories[0].subject, 'P1');
    assert.equal(input.people.P1[1], 'Lin');
  }
  const sharedMemoriesPrefix = '{"historicalMaterial":{"memories":' + JSON.stringify(captured[0].input.historicalMaterial.memories).slice(0, -1);
  assert.ok(captured[0].wire.startsWith(sharedMemoriesPrefix));
  assert.ok(captured[1].wire.startsWith(sharedMemoriesPrefix));
  assert.deepEqual(captured[1].input.historicalMaterial.memories.slice(2).map(memory => memory.title), ['new-a', 'new-b']);
  const relation = repository.listRelationProposals(agentId)[0];
  assert.equal(relation.from_memory_id, 'hist-early');
  assert.equal(relation.to_memory_id, 'new-a');

  const budget = organizationBudget(generator);
  const partA = prepareOrganizationPart(newOrganizationPart('prefix-a', ['new-a', 'new-b']), {
    repository, agentId, budget, excludedIds: ['new-c', 'new-d'],
  });
  const partB = prepareOrganizationPart(newOrganizationPart('prefix-b', ['new-c', 'new-d']), {
    repository, agentId, budget, excludedIds: ['new-a', 'new-b'],
  });
  const historyA = JSON.parse(partA.request.modelInput).historicalMaterial;
  assert.deepEqual(historyA, JSON.parse(partB.request.modelInput).historicalMaterial);
  const fullHistoryPrefix = '{"historicalMaterial":' + JSON.stringify(historyA);
  assert.ok(partA.request.modelInput.startsWith(fullHistoryPrefix));
  assert.ok(partB.request.modelInput.startsWith(fullHistoryPrefix));
});

test('multi-part consolidation keeps byte-identical historical prefix despite differing new-part defaults, people, and older part-specific history', async () => {
  const { repository, agentId, addRecord } = createRepo();
  const zhao = repository.upsertEntity({ agentId, id: 'person-zhao', kind: 'person', canonicalName: 'Zhao' });
  repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'alice', displayName: 'Alice' });
  repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'bob', displayName: 'Bob' });
  repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'carol', displayName: 'Carol' });

  addRecord({ id: 'hist-older-part1-only', content: 'December cellar inventory completed by Bob.', knownAt: '2025-12-15T08:00:00.000Z', subjectRole: 'other', subjectKey: 'bob' });
  const zhaoText1 = 'Lin met 人物 at the harbor to pick up studio lamps.';
  addRecord({
    id: 'hist-shared-1', content: zhaoText1, knownAt: '2026-01-01T08:00:00.000Z',
    personSpans: [{ start_utf16: zhaoText1.indexOf('人物'), end_utf16: zhaoText1.indexOf('人物') + 2, entity_id: zhao.id }],
  });
  const zhaoText2 = 'Lin confirmed with 人物 that the studio lamps arrived safely.';
  addRecord({
    id: 'hist-shared-2', content: zhaoText2, knownAt: '2026-01-02T08:00:00.000Z',
    personSpans: [{ start_utf16: zhaoText2.indexOf('人物'), end_utf16: zhaoText2.indexOf('人物') + 2, entity_id: zhao.id }],
  });
  addRecord({ id: 'hist-shared-3', content: 'Lin hung the studio lamps over the drafting desk.', knownAt: '2026-01-03T08:00:00.000Z' });
  addRecord({ id: 'p0-a', content: 'Alice inspected the studio lamps with Lin.', knownAt: '2026-01-10T08:00:00.000Z', subjectRole: 'other', subjectKey: 'alice' });
  addRecord({ id: 'p0-b', content: 'Lin adjusted the lamp dimmer after talking with Alice.', knownAt: '2026-01-10T09:00:00.000Z' });
  addRecord({ id: 'p1-a', kind: 'fact', layer: 'semantic', temporalState: 'current', content: 'Bob prefers warm lighting over the drafting desk.', knownAt: '2026-01-11T08:00:00.000Z', subjectRole: 'other', subjectKey: 'bob' });
  addRecord({ id: 'p1-b', kind: 'fact', layer: 'semantic', temporalState: 'current', content: 'Carol keeps spare bulbs in the hall cabinet.', knownAt: '2026-01-11T09:00:00.000Z', subjectRole: 'other', subjectKey: 'carol' });
  addRecord({ id: 'p1-c', kind: 'fact', layer: 'semantic', temporalState: 'current', content: 'Lin leaves the harbor studio desk light on until midnight.', knownAt: '2026-01-11T10:00:00.000Z' });
  addRecord({ id: 'p1-d', kind: 'fact', layer: 'semantic', temporalState: 'current', content: 'Bob checks the studio switches before locking up.', knownAt: '2026-01-11T11:00:00.000Z', subjectRole: 'other', subjectKey: 'bob' });

  for (const h of ['hist-shared-1', 'hist-shared-2', 'hist-shared-3']) {
    repository.upsertEdge({ agentId, fromMemoryId: 'p0-a', toMemoryId: h, relation: 'associated_with', weight: 0.9, confidence: 1 });
    repository.upsertEdge({ agentId, fromMemoryId: 'p1-a', toMemoryId: h, relation: 'associated_with', weight: 0.9, confidence: 1 });
  }
  repository.upsertEdge({ agentId, fromMemoryId: 'p1-a', toMemoryId: 'hist-older-part1-only', relation: 'associated_with', weight: 0.85, confidence: 1 });

  const plan = planMemoryConsolidation({
    repository, agentId, triggerMemoryIds: ['p0-a', 'p0-b', 'p1-a', 'p1-b', 'p1-c', 'p1-d'], organizeNewMemories: true,
    metadata: { newMemoryPlan: { version: 2, groups: [{ memoryIds: ['p0-a', 'p0-b'] }, { memoryIds: ['p1-a', 'p1-b', 'p1-c', 'p1-d'] }] } },
  });
  const { captured, generator } = createCapturingGenerator();
  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'no-proposals', result.error);
  assert.equal(captured.length, 2);
  assert.equal(captured[0].systemPrompt, captured[1].systemPrompt);
  assert.deepEqual(captured[0].modelSchema, captured[1].modelSchema);
  assert.deepEqual(captured[0].input.memoryDefaults, captured[1].input.memoryDefaults);

  const part0HistoryMemoriesPrefix = '{"historicalMaterial":{"memories":' + JSON.stringify(captured[0].input.historicalMaterial.memories).slice(0, -1);
  assert.ok(commonPrefixLength(captured[0].wire, captured[1].wire) >= part0HistoryMemoriesPrefix.length);
  assert.ok(captured[0].wire.startsWith(part0HistoryMemoriesPrefix));
  assert.ok(captured[1].wire.startsWith(part0HistoryMemoriesPrefix));
  const part0Titles = captured[0].input.historicalMaterial.memories.map(m => m.title);
  assert.deepEqual(captured[1].input.historicalMaterial.memories.slice(0, part0Titles.length).map(m => m.title), part0Titles);

  const budget = organizationBudget(generator);
  const isolatedPart0 = prepareOrganizationPart(newOrganizationPart('iso-0', ['p0-a', 'p0-b']), {
    repository, agentId, budget, excludedIds: ['p1-a', 'p1-b', 'p1-c', 'p1-d'],
  });
  const isolatedPart1 = prepareOrganizationPart(newOrganizationPart('iso-1', ['p1-a', 'p1-b', 'p1-c', 'p1-d']), {
    repository, agentId, budget, excludedIds: ['p0-a', 'p0-b'],
    prefixHistoryIds: isolatedPart0.historicalOrder, preferredMemoryDefaults: isolatedPart0.historicalMemoryDefaults,
  });
  const iso0Input = JSON.parse(isolatedPart0.request.modelInput);
  const iso1Input = JSON.parse(isolatedPart1.request.modelInput);
  assert.deepEqual(iso0Input.memoryDefaults, iso1Input.memoryDefaults);
  assert.deepEqual(iso1Input.historicalMaterial.memories.slice(0, iso0Input.historicalMaterial.memories.length).map(m => m.title), iso0Input.historicalMaterial.memories.map(m => m.title));
  assert.equal(iso1Input.historicalMaterial.memories.at(-1).title, 'hist-older-part1-only');
  const isoPrefix = '{"historicalMaterial":{"memories":' + JSON.stringify(iso0Input.historicalMaterial.memories).slice(0, -1);
  assert.ok(isolatedPart0.request.modelInput.startsWith(isoPrefix));
  assert.ok(isolatedPart1.request.modelInput.startsWith(isoPrefix));
});

test('multi-part consolidation with >24 mixed historical candidates aligns sibling parts onto one shared full historicalMaterial prefix when no uncovered critical local candidates exist', async () => {
  const { repository, agentId, addRecord } = createRepo();
  for (let i = 0; i < 10; i++) {
    const day = String(i + 1).padStart(2, '0');
    addRecord({ id: `hist-${day}`, content: `Studio lease invoice ledger entry ${day} recorded.`, knownAt: `2026-01-${day}T08:00:00.000Z` });
  }
  for (let i = 10; i < 20; i++) {
    const day = String(i + 1).padStart(2, '0');
    addRecord({ id: `hist-${day}`, content: `North plaster wall primer swatch ${day} tested.`, knownAt: `2026-01-${day}T08:00:00.000Z` });
  }
  for (let i = 20; i < 30; i++) {
    const day = String(i + 1).padStart(2, '0');
    addRecord({ id: `hist-${day}`, content: `Hallway oak bookcase plank ${day} measured.`, knownAt: `2026-01-${day}T08:00:00.000Z` });
  }
  addRecord({ id: 'part0-new-1', kind: 'fact', layer: 'semantic', temporalState: 'current', content: 'Lin keeps north plaster swatch samples in binder alpha.', knownAt: '2026-02-01T08:00:00.000Z' });
  addRecord({ id: 'part0-new-2', kind: 'fact', layer: 'semantic', temporalState: 'current', content: 'Lin prefers matte plaster finish for the north wall.', knownAt: '2026-02-01T09:00:00.000Z' });
  addRecord({ id: 'part1-new-1', kind: 'fact', layer: 'semantic', temporalState: 'current', content: 'Lin stores oak bookcase brackets inside drawer beta.', knownAt: '2026-02-02T08:00:00.000Z' });
  addRecord({ id: 'part1-new-2', kind: 'fact', layer: 'semantic', temporalState: 'current', content: 'Lin prefers waxed oak planks for hallway shelving.', knownAt: '2026-02-02T09:00:00.000Z' });

  for (let i = 0; i < 10; i++) {
    const sharedId = `hist-${String(i + 1).padStart(2, '0')}`;
    const p0OnlyId = `hist-${String(i + 11).padStart(2, '0')}`;
    const p1OnlyId = `hist-${String(i + 21).padStart(2, '0')}`;
    repository.upsertEdge({ agentId, fromMemoryId: 'part0-new-1', toMemoryId: sharedId, relation: 'associated_with', weight: 0.9, confidence: 1 });
    repository.upsertEdge({ agentId, fromMemoryId: 'part1-new-1', toMemoryId: sharedId, relation: 'associated_with', weight: 0.9, confidence: 1 });
    repository.upsertEdge({ agentId, fromMemoryId: 'part0-new-1', toMemoryId: p0OnlyId, relation: 'associated_with', weight: 0.95, confidence: 1 });
    repository.upsertEdge({ agentId, fromMemoryId: 'part1-new-1', toMemoryId: p1OnlyId, relation: 'associated_with', weight: 0.95, confidence: 1 });
  }

  const plan = planMemoryConsolidation({
    repository, agentId, triggerMemoryIds: ['part0-new-1', 'part0-new-2', 'part1-new-1', 'part1-new-2'], organizeNewMemories: true,
    metadata: { newMemoryPlan: { version: 2, groups: [{ memoryIds: ['part0-new-1', 'part0-new-2'] }, { memoryIds: ['part1-new-1', 'part1-new-2'] }] } },
  });
  const { captured, generator } = createCapturingGenerator();
  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'no-proposals', result.error);
  assert.equal(captured.length, 2);
  assert.equal(captured[0].input.historicalMaterial.memories.length, 24);
  assert.equal(captured[1].input.historicalMaterial.memories.length, 24);
  assert.deepEqual(captured[0].input.historicalMaterial, captured[1].input.historicalMaterial);
  const fullHistoryPrefix = '{"historicalMaterial":' + JSON.stringify(captured[0].input.historicalMaterial);
  assert.ok(captured[0].wire.startsWith(fullHistoryPrefix));
  assert.ok(captured[1].wire.startsWith(fullHistoryPrefix));
  const titles = new Set(captured[0].input.historicalMaterial.memories.map(m => m.title));
  for (let i = 1; i <= 10; i++) assert.ok(titles.has(`hist-${String(i).padStart(2, '0')}`));
});

test('multi-part consolidation with >=24 historical memories keeps long byte prefix while reserving tail slots for earlierMemoryIds and non-active continuity targets', async () => {
  const { repository, agentId, addRecord } = createRepo();
  for (let i = 0; i < 26; i++) {
    const day = String(i + 1).padStart(2, '0');
    addRecord({ id: `hist-${day}`, content: `Archive ledger checkpoint ${day} confirmed.`, knownAt: `2026-01-${day}T08:00:00.000Z` });
  }
  const supersededOld = addRecord({
    id: 'hist-superseded-booking', status: 'superseded',
    content: 'Lin booked a Friday night sleeper ticket to Suzhou station.',
    knownAt: '2026-01-27T08:00:00.000Z',
  });
  const museumClosedSource = addRecord({
    id: 'p0-closed',
    content: 'The Suzhou ceramic museum announced an emergency Monday closure.',
    knownAt: '2026-02-01T08:00:00.000Z',
  });
  const trainSwitchSource = addRecord({
    id: 'p1-train',
    content: 'Because the Suzhou ceramic museum announced an emergency Monday closure, Lin switched to the Friday night sleeper ticket to Suzhou station.',
    knownAt: '2026-02-02T08:00:00.000Z',
  });
  assert.ok(supersededOld);

  for (let i = 0; i < 26; i++) {
    const id = `hist-${String(i + 1).padStart(2, '0')}`;
    repository.upsertEdge({ agentId, fromMemoryId: 'p0-closed', toMemoryId: id, relation: 'associated_with', weight: 0.9, confidence: 1 });
    repository.upsertEdge({ agentId, fromMemoryId: 'p1-train', toMemoryId: id, relation: 'associated_with', weight: 0.9, confidence: 1 });
  }

  const plan = planMemoryConsolidation({
    repository, agentId, triggerMemoryIds: ['p0-closed', 'p1-train'], organizeNewMemories: true,
    metadata: { newMemoryPlan: { version: 2, groups: [{ memoryIds: ['p0-closed'] }, { memoryIds: ['p1-train'] }] } },
  });
  const { captured, generator } = createCapturingGenerator(input => {
    const rows = [...input.historicalMaterial.memories, ...input.memories];
    const sources = [...input.historicalMaterial.sourceRecords, ...input.sourceRecords];
    const id = title => rows.find(memory => memory.title === title)?.id;
    return id('p1-train') && id('p0-closed') ? {
      proposals: [{
        relation: 'causes', scope: 'Suzhou museum trip', fromMemoryId: id('p0-closed'), toMemoryId: id('p1-train'),
        evidenceSourceIds: [
          sources.find(source => source.content === museumClosedSource.content).id,
          sources.find(source => source.content === trainSwitchSource.content).id,
        ],
        confidence: 0.92, rationale: 'Museum closure caused switching travel plans.',
      }],
    } : { proposals: [] };
  });

  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(captured.length, 2);

  const part0Hist = captured[0].input.historicalMaterial.memories;
  const part1Hist = captured[1].input.historicalMaterial.memories;
  assert.equal(part0Hist.length, 24);
  assert.equal(part1Hist.length, 24);
  const part1Titles = part1Hist.map(m => m.title);
  assert.ok(part1Titles.includes('p0-closed'), 'Part 1 must see Part 0 earlierMemoryIds even when >=24 older histories exist.');
  assert.ok(part1Titles.includes('hist-superseded-booking'), 'Part 1 must retain non-active superseded continuity target.');

  // Leading shared prefix stays byte-identical on the raw wire payload.
  const sharedCount = part1Hist.findIndex((m, idx) => m.title !== part0Hist[idx]?.title);
  assert.ok(sharedCount >= 20, `Expected >=20 leading shared historical memories, got ${sharedCount}`);
  const sharedWirePrefix = '{"historicalMaterial":{"memories":' + JSON.stringify(part0Hist.slice(0, sharedCount)).slice(0, -1);
  assert.ok(captured[0].wire.startsWith(sharedWirePrefix));
  assert.ok(captured[1].wire.startsWith(sharedWirePrefix));

  const proposals = repository.listRelationProposals(agentId);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].from_memory_id, 'p0-closed');
  assert.equal(proposals[0].to_memory_id, 'p1-train');
});

test('selectSharedOrganizationHistory covers parts beyond index 6 without blind spots', () => {
  const { repository, agentId, addRecord } = createRepo();
  for (let i = 0; i < 8; i++) {
    const day = String(i + 1).padStart(2, '0');
    addRecord({ id: `shared-${day}`, content: `Shared studio inventory audit ${day}.`, knownAt: `2026-01-${day}T08:00:00.000Z` });
  }
  const parts = [];
  for (let p = 0; p < 8; p++) {
    const day = String(p + 10).padStart(2, '0');
    const localHistId = `local-hist-p${p}`;
    const anchorId = `anchor-p${p}`;
    addRecord({ id: localHistId, content: `Unique kiln calibration note alpha${p} recorded.`, knownAt: `2026-01-${day}T08:00:00.000Z` });
    addRecord({ id: anchorId, content: `Followed up on unique kiln calibration note alpha${p}.`, knownAt: `2026-02-${day}T08:00:00.000Z` });
    for (let s = 0; s < 8; s++) {
      repository.upsertEdge({ agentId, fromMemoryId: anchorId, toMemoryId: `shared-${String(s + 1).padStart(2, '0')}`, relation: 'associated_with', weight: 0.9, confidence: 1 });
    }
    repository.upsertEdge({ agentId, fromMemoryId: anchorId, toMemoryId: localHistId, relation: 'associated_with', weight: 1, confidence: 1 });
    parts.push(newOrganizationPart(`part-${p}`, [anchorId]));
  }

  const chosen = selectSharedOrganizationHistory(parts, { repository, agentId, includeContinuity: true });
  assert.ok(chosen.includes('local-hist-p6'), 'Part 7 (index 6) must be sampled by selectSharedOrganizationHistory.');
  assert.ok(chosen.includes('local-hist-p7'), 'Part 8 (index 7) must be sampled by selectSharedOrganizationHistory.');
});

test('preferredMemoryDefaults preserves byte-identical historical prefix when budget trims tail history and would flip field majority', () => {
  const { repository, agentId, addRecord } = createRepo();
  const historySpec = [
    ['h1', '2026-01-01T08:00:00.000Z', 'event', 'episodic', 'completed', 'Lin picked up cedar boards from the lumber yard.'],
    ['h2', '2026-01-02T08:00:00.000Z', 'event', 'episodic', 'completed', 'Lin planed the cedar boards on the patio bench.'],
    ['h3', '2026-01-03T08:00:00.000Z', 'fact', 'semantic', 'current', 'Lin keeps wood glue on the upper workshop shelf.'],
    ['h4', '2026-01-04T08:00:00.000Z', 'fact', 'semantic', 'current', 'Lin prefers matte wax finish for cedar bookshelves.'],
    ['h5', '2026-01-05T08:00:00.000Z', 'fact', 'semantic', 'current', 'Lin stores brass screws inside labeled tin boxes.'],
    ['h6', '2026-01-06T08:00:00.000Z', 'event', 'episodic', 'completed', 'Lin sanded the bookshelf side panels before dinner.'],
    ['h7', '2026-01-07T08:00:00.000Z', 'event', 'episodic', 'completed', 'Lin dry-fitted the bookshelf joints in the study.'],
  ];
  for (const [id, knownAt, kind, layer, temporalState, content] of historySpec) {
    addRecord({ id, knownAt, kind, layer, temporalState, content });
  }
  addRecord({ id: 'new-p0', knownAt: '2026-02-01T08:00:00.000Z', kind: 'event', layer: 'episodic', temporalState: 'completed', content: 'Lin checked the cedar bookshelf alignment.' });
  addRecord({ id: 'new-p1', knownAt: '2026-02-02T08:00:00.000Z', kind: 'fact', layer: 'semantic', temporalState: 'current', content: 'Lin plans to anchor the cedar bookshelf to the wall.' });
  for (const [id] of historySpec) repository.upsertEdge({ agentId, fromMemoryId: 'new-p0', toMemoryId: id, relation: 'associated_with', weight: 0.9, confidence: 1 });
  for (const [id] of historySpec.slice(0, 5)) repository.upsertEdge({ agentId, fromMemoryId: 'new-p1', toMemoryId: id, relation: 'associated_with', weight: 0.9, confidence: 1 });

  const budget = organizationBudget({ supportsCombinedConsolidation: true, supportsPlannedOrganization: true });
  const part0 = prepareOrganizationPart(newOrganizationPart('flip-0', ['new-p0']), { repository, agentId, budget, excludedIds: ['new-p1'] });
  const part1 = prepareOrganizationPart(newOrganizationPart('flip-1', ['new-p1']), {
    repository, agentId, budget, excludedIds: ['new-p0', 'h6', 'h7'],
    prefixHistoryIds: part0.historicalOrder, preferredMemoryDefaults: part0.historicalMemoryDefaults,
  });

  const input0 = JSON.parse(part0.request.modelInput);
  const input1 = JSON.parse(part1.request.modelInput);
  assert.equal(input0.historicalMaterial.memories.length, 7);
  assert.equal(input1.historicalMaterial.memories.length, 5);
  assert.equal(input0.memoryDefaults.layer, 'episodic');
  assert.equal(input1.memoryDefaults.layer, 'episodic');
  assert.equal(input0.memoryDefaults.temporalState, 'completed');
  assert.equal(input1.memoryDefaults.temporalState, 'completed');
  const trimmedPrefix = '{"historicalMaterial":{"memories":' + JSON.stringify(input1.historicalMaterial.memories).slice(0, -1);
  assert.ok(part0.request.modelInput.startsWith(trimmedPrefix));
  assert.ok(part1.request.modelInput.startsWith(trimmedPrefix));
});

test('adjacent consolidation runs align shared historical prefix without injecting unrelated memories', async () => {
  const { repository, agentId, addRecord } = createRepo();
  repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'alice', displayName: 'Alice' });
  repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'bob', displayName: 'Bob' });

  addRecord({ id: 'hist-older-run2-only', content: 'Alice keeps December archive ledger keys in the vault.', knownAt: '2025-12-20T08:00:00.000Z', kind: 'fact', layer: 'semantic', subjectRole: 'other', subjectKey: 'alice' });
  addRecord({ id: 'hist-shared-1', content: 'Lin booked a pottery kiln slot for Saturday.', knownAt: '2026-01-02T08:00:00.000Z' });
  addRecord({ id: 'hist-shared-2', content: 'Lin mixed celadon glaze for the stoneware bowls.', knownAt: '2026-01-03T08:00:00.000Z' });
  addRecord({ id: 'hist-shared-3', content: 'Lin trimmed three stoneware bowls on the wheel.', knownAt: '2026-01-04T08:00:00.000Z' });
  addRecord({ id: 'hist-run1-only', content: 'Bob prefers oak frames for gallery signage.', knownAt: '2026-01-05T08:00:00.000Z', kind: 'fact', layer: 'semantic', subjectRole: 'other', subjectKey: 'bob' });
  addRecord({ id: 'run1-new', content: 'Lin loaded the stoneware bowls onto the drying rack.', knownAt: '2026-02-01T08:00:00.000Z' });
  addRecord({ id: 'run2-new', content: 'Lin checked the celadon glaze temperature chart.', knownAt: '2026-02-02T08:00:00.000Z' });

  for (const h of ['hist-shared-1', 'hist-shared-2', 'hist-shared-3', 'hist-run1-only']) {
    repository.upsertEdge({ agentId, fromMemoryId: 'run1-new', toMemoryId: h, relation: 'associated_with', weight: 0.9, confidence: 1 });
  }
  for (const h of ['hist-older-run2-only', 'hist-shared-1', 'hist-shared-2', 'hist-shared-3']) {
    repository.upsertEdge({ agentId, fromMemoryId: 'run2-new', toMemoryId: h, relation: 'associated_with', weight: 0.9, confidence: 1 });
  }

  const { captured, generator } = createCapturingGenerator();
  const plan1 = planMemoryConsolidation({
    repository, agentId, triggerMemoryIds: ['run1-new'], organizeNewMemories: true,
    metadata: { excludeNewMemoryIds: ['run2-new'], newMemoryPlan: { version: 2, groups: [{ memoryIds: ['run1-new'] }] } },
  });
  assert.equal((await runMemoryConsolidation({ repository, agentId, runId: plan1.id, structureGenerator: generator, relationGenerator: generator })).status, 'no-proposals');

  const plan2 = planMemoryConsolidation({
    repository, agentId, triggerMemoryIds: ['run2-new'], organizeNewMemories: true,
    metadata: { newMemoryPlan: { version: 2, groups: [{ memoryIds: ['run2-new'] }] } },
  });
  assert.equal((await runMemoryConsolidation({ repository, agentId, runId: plan2.id, structureGenerator: generator, relationGenerator: generator })).status, 'no-proposals');
  assert.equal(captured.length, 2);

  const run1Titles = captured[0].input.historicalMaterial.memories.map(m => m.title);
  const run2Titles = captured[1].input.historicalMaterial.memories.map(m => m.title);
  assert.deepEqual(run1Titles, ['hist-shared-1', 'hist-shared-2', 'hist-shared-3', 'hist-run1-only']);
  assert.ok(!run2Titles.includes('hist-run1-only'));
  assert.deepEqual(run2Titles.slice(0, 3), ['hist-shared-1', 'hist-shared-2', 'hist-shared-3']);
  assert.ok(run2Titles.includes('hist-older-run2-only'));
  const sharedPrefix = '{"historicalMaterial":{"memories":' + JSON.stringify(captured[0].input.historicalMaterial.memories.slice(0, 3)).slice(0, -1);
  assert.ok(captured[0].wire.startsWith(sharedPrefix));
  assert.ok(captured[1].wire.startsWith(sharedPrefix));
});

test('runSharedHistory filling 24 slots still protects part 0 exclusive direct/superseded candidates and post-empty-part-0 earlierMemoryIds while keeping sibling prefix sharing', async () => {
  const { repository, agentId, addRecord } = createRepo();
  for (let i = 0; i < 26; i++) {
    const day = String(i + 1).padStart(2, '0');
    addRecord({ id: `shared-${day}`, content: `Shared studio audit checkpoint ${day} logged.`, knownAt: `2026-01-${day}T08:00:00.000Z` });
  }
  const sharedDirectSource = addRecord({
    id: 'p0-direct-old', content: 'Lin verified the bronze latch blueprint on the studio desk.', knownAt: '2026-01-27T08:00:00.000Z',
  });
  addRecord({
    id: 'p0-superseded-old', status: 'superseded',
    content: 'Lin reserved an evening ferry berth from Ningbo harbor.', knownAt: '2026-01-28T08:00:00.000Z',
  });
  const p0Source = addRecord({
    id: 'p0-anchor',
    content: 'Lin updated the evening ferry berth from Ningbo harbor after inspecting the bronze latch.',
    knownAt: '2026-02-01T08:00:00.000Z',
  });
  repository.linkSource('p0-anchor', sharedDirectSource.id);
  const p1Source = addRecord({
    id: 'p1-anchor',
    content: 'Lin confirmed the updated evening ferry berth from Ningbo harbor with the clerk.',
    knownAt: '2026-02-02T08:00:00.000Z',
  });
  addRecord({
    id: 'p2-anchor',
    content: 'Lin filed the quarterly studio audit binder after closing.',
    knownAt: '2026-02-03T08:00:00.000Z',
  });

  for (let i = 0; i < 26; i++) {
    const id = `shared-${String(i + 1).padStart(2, '0')}`;
    for (const anchor of ['p0-anchor', 'p1-anchor', 'p2-anchor']) {
      repository.upsertEdge({ agentId, fromMemoryId: anchor, toMemoryId: id, relation: 'associated_with', weight: 0.9, confidence: 1 });
    }
  }
  assert.ok(p0Source && p1Source);

  // Path 1: part 0 has prefixHistory=[] and 24 shared runSharedHistory candidates (parts > 1),
  // yet must retain its exclusive shared_source direct candidate & superseded continuity target.
  const plan1 = planMemoryConsolidation({
    repository, agentId, triggerMemoryIds: ['p0-anchor', 'p1-anchor'], organizeNewMemories: true,
    metadata: { excludeNewMemoryIds: ['p2-anchor'], newMemoryPlan: { version: 2, groups: [{ memoryIds: ['p0-anchor'] }, { memoryIds: ['p1-anchor'] }] } },
  });
  const cap1 = createCapturingGenerator();
  const res1 = await runMemoryConsolidation({ repository, agentId, runId: plan1.id, structureGenerator: cap1.generator, relationGenerator: cap1.generator });
  assert.equal(res1.status, 'no-proposals', res1.error);
  const p0Hist = cap1.captured[0].input.historicalMaterial.memories;
  const p1Hist = cap1.captured[1].input.historicalMaterial.memories;
  assert.equal(p0Hist.length, 24);
  assert.ok(p0Hist.some(m => m.title === 'p0-direct-old'), 'Part 0 must keep its exclusive direct shared_source candidate.');
  assert.ok(p0Hist.some(m => m.title === 'p0-superseded-old'), 'Part 0 must keep its exclusive superseded continuity target.');
  const prefixCount1 = p1Hist.findIndex((m, idx) => m.title !== p0Hist[idx]?.title);
  const shared1 = prefixCount1 < 0 ? Math.min(p0Hist.length, p1Hist.length) : prefixCount1;
  assert.ok(shared1 >= 18, `Expected >=18 leading shared memories between part 0 and part 1, got ${shared1}`);
  const wirePrefix1 = '{"historicalMaterial":{"memories":' + JSON.stringify(p0Hist.slice(0, shared1)).slice(0, -1);
  assert.ok(cap1.captured[0].wire.startsWith(wirePrefix1));
  assert.ok(cap1.captured[1].wire.startsWith(wirePrefix1));

  // Path 2: part 0 finishes with 0 historical memories (budget-full new memories), so part 1 receives
  // prefixHistory=[] plus 24 runSharedHistory candidates from [part 1, part 2]. Part 1 must retain
  // part 0's earlierMemoryIds and share a long byte prefix with part 2.
  const repo2 = createRepo();
  for (let i = 0; i < 26; i++) {
    const day = String(i + 1).padStart(2, '0');
    repo2.addRecord({ id: `shared-${day}`, content: `Shared studio audit checkpoint ${day} logged.`, knownAt: `2026-01-${day}T08:00:00.000Z` });
  }
  const r2P0Source = repo2.addRecord({ id: 'p0-a', content: 'Lin updated the evening ferry berth from Ningbo harbor.', knownAt: '2026-02-01T08:00:00.000Z' });
  repo2.addRecord({ id: 'p0-b', content: 'Lin packed the harbor boarding pass into the satchel.', knownAt: '2026-02-01T09:00:00.000Z' });
  const r2P1Source = repo2.addRecord({ id: 'p1-a', content: 'Lin confirmed the updated evening ferry berth from Ningbo harbor with the clerk.', knownAt: '2026-02-02T08:00:00.000Z' });
  repo2.addRecord({ id: 'p2-a', content: 'Lin filed the quarterly studio audit binder after closing.', knownAt: '2026-02-03T08:00:00.000Z' });
  for (let i = 0; i < 26; i++) {
    const id = `shared-${String(i + 1).padStart(2, '0')}`;
    for (const anchor of ['p0-a', 'p1-a', 'p2-a']) {
      repo2.repository.upsertEdge({ agentId: repo2.agentId, fromMemoryId: anchor, toMemoryId: id, relation: 'associated_with', weight: 0.9, confidence: 1 });
    }
  }
  const plan2 = planMemoryConsolidation({
    repository: repo2.repository, agentId: repo2.agentId, triggerMemoryIds: ['p0-a', 'p0-b', 'p1-a', 'p2-a'], organizeNewMemories: true,
    metadata: { newMemoryPlan: { version: 2, groups: [{ memoryIds: ['p0-a', 'p0-b'] }, { memoryIds: ['p1-a'] }, { memoryIds: ['p2-a'] }] } },
  });
  const cap2 = createCapturingGenerator(input => {
    const rows = [...input.historicalMaterial.memories, ...input.memories];
    const sources = [...input.historicalMaterial.sourceRecords, ...input.sourceRecords];
    const id = title => rows.find(memory => memory.title === title)?.id;
    return id('p1-a') && id('p0-a') ? {
      proposals: [{
        relation: 'causes', scope: 'Ningbo ferry berth', fromMemoryId: id('p0-a'), toMemoryId: id('p1-a'),
        evidenceSourceIds: [
          sources.find(source => source.content === r2P0Source.content).id,
          sources.find(source => source.content === r2P1Source.content).id,
        ],
        confidence: 0.9, rationale: 'Updating the berth led to clerk confirmation.',
      }],
    } : { proposals: [] };
  });
  const budgetGenerator = Object.assign(cap2.generator, {
    measureInputTokens: request => {
      const parsed = JSON.parse(request.input);
      const isP0 = parsed.retrospectiveContext?.triggerMemoryIds?.includes('p0-a');
      const histCount = parsed.retrospectiveContext?.historicalMemoryIds?.length || 0;
      return isP0 ? (histCount > 0 ? 9_000 : 2_000) : 1_500 + histCount * 100;
    },
  });
  const res2 = await runMemoryConsolidation({
    repository: repo2.repository, agentId: repo2.agentId, runId: plan2.id,
    structureGenerator: budgetGenerator, relationGenerator: budgetGenerator,
    organizationTokenBudget: { maximumRequestTokens: 8_000, maximumReservedOutputTokens: 512 },
  });
  assert.equal(res2.status, 'completed', res2.error);
  assert.equal(cap2.captured.length, 3);
  assert.equal(cap2.captured[0].input.historicalMaterial.memories.length, 0, 'Part 0 should complete with 0 history.');
  const postEmptyP1 = cap2.captured[1].input.historicalMaterial.memories;
  const postEmptyP2 = cap2.captured[2].input.historicalMaterial.memories;
  assert.ok(postEmptyP1.some(m => m.title === 'p0-a'), 'Part 1 after 0-history part 0 must keep earlierMemoryIds.');
  const prefixCount2 = postEmptyP2.findIndex((m, idx) => m.title !== postEmptyP1[idx]?.title);
  const shared2 = prefixCount2 < 0 ? Math.min(postEmptyP1.length, postEmptyP2.length) : prefixCount2;
  assert.ok(shared2 >= 18, `Expected >=18 leading shared memories between part 1 and part 2, got ${shared2}`);
  const wirePrefix2 = '{"historicalMaterial":{"memories":' + JSON.stringify(postEmptyP1.slice(0, shared2)).slice(0, -1);
  assert.ok(cap2.captured[1].wire.startsWith(wirePrefix2));
  assert.ok(cap2.captured[2].wire.startsWith(wirePrefix2));
  assert.ok(repo2.repository.listRelationProposals(repo2.agentId).some(p => p.from_memory_id === 'p0-a' && p.to_memory_id === 'p1-a'));
});
