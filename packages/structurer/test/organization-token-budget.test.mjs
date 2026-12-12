import assert from 'node:assert/strict';
import test from 'node:test';
import { closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import {
  HISTORY_CONTEXT_BUDGET_RATIO,
  newOrganizationPart,
  organizationBudget,
  planNewMemoryGroups,
  prepareOrganizationPart,
  selectSharedOrganizationHistory,
} from '../src/organization-token-budget.mjs';

function cosineVector(similarity) {
  return [similarity, Math.sqrt(Math.max(0, 1 - similarity * similarity))];
}

function createRepo(agentId = 'owner') {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'lin', displayName: 'Lin' });
  const addMemory = ({
    id, content, knownAt, kind = 'event', layer = 'episodic', vector, model = 'test-embed',
  }) => {
    const source = repository.upsertSource({
      agentId,
      sourceKind: 'conversation',
      externalId: `src-${id}`,
      content,
      occurredAt: knownAt,
      knownAt,
    });
    repository.upsertMemory({
      id,
      agentId,
      kind,
      layer,
      title: id,
      content,
      knownAt,
      ...(kind === 'event' ? { eventStart: knownAt } : {}),
      subjectRole: 'user',
      subjectKey: 'lin',
      reality: 'real',
      worldId: 'primary',
      worldFrame: 'physical',
    });
    repository.linkSource(id, source.id);
    if (vector) {
      repository.upsertEmbedding({ memoryId: id, model, vector, contentHash: id });
    }
    return source;
  };
  return { repository, agentId, addMemory };
}

test('prepareOrganizationPart and selectSharedOrganizationHistory filter < 0.50 graph/vector candidates while retaining >= 0.50, direct links, and no-vector fallbacks', () => {
  const { repository, agentId, addMemory } = createRepo();
  const model = 'test-embed';

  addMemory({ id: 'hist-high-graph', content: 'Booked botanical garden conservatory tickets.', knownAt: '2026-01-01T08:00:00Z', vector: cosineVector(0.65), model });
  addMemory({ id: 'hist-low-entity', content: 'Replaced kitchen faucet washer.', knownAt: '2026-01-02T08:00:00Z', vector: cosineVector(0.42), model });
  addMemory({ id: 'hist-low-assoc', content: 'Sorted winter wool socks.', knownAt: '2026-01-03T08:00:00Z', vector: cosineVector(0.45), model });
  addMemory({ id: 'hist-low-same-thread-d1', content: 'Verified botanical ticket QR code.', knownAt: '2026-01-04T08:00:00Z', vector: cosineVector(0.12), model });
  const sharedSource = addMemory({ id: 'hist-low-shared-source', content: 'Packed umbrella for the botanical visit.', knownAt: '2026-01-05T08:00:00Z', vector: cosineVector(0.15), model });
  addMemory({ id: 'hist-low-same-thread-d2', content: 'Archived two-hop unrelated thread note.', knownAt: '2026-01-06T08:00:00Z', vector: cosineVector(0.1), model });
  addMemory({ id: 'hist-no-vector', content: 'Wrote down greenhouse opening hours.', knownAt: '2026-01-07T08:00:00Z' });
  addMemory({ id: 'hist-low-vector-only', content: 'Painted wooden shed doors blue.', knownAt: '2026-01-08T08:00:00Z', vector: cosineVector(0.46), model });
  addMemory({ id: 'hist-high-vector-only', content: 'Checked orchid exhibition schedule.', knownAt: '2026-01-09T08:00:00Z', vector: cosineVector(0.55), model });

  addMemory({ id: 'new-1', content: 'Arrived at the botanical garden gate.', knownAt: '2026-02-01T08:00:00Z', vector: [1, 0], model });
  addMemory({ id: 'new-2', content: 'Entered the glasshouse orchid wing.', knownAt: '2026-02-02T08:00:00Z', vector: [1, 0], model });

  for (const anchor of ['new-1', 'new-2']) {
    repository.upsertEdge({ agentId, fromMemoryId: anchor, toMemoryId: 'hist-high-graph', relation: 'shares_entity', weight: 0.9, metadata: { entities: [{ entityId: 'garden' }] } });
    repository.upsertEdge({ agentId, fromMemoryId: anchor, toMemoryId: 'hist-low-entity', relation: 'shares_entity', weight: 0.9, metadata: { entities: [{ entityId: 'garden' }] } });
    repository.upsertEdge({ agentId, fromMemoryId: anchor, toMemoryId: 'hist-low-assoc', relation: 'associated_with', weight: 0.9, confidence: 1 });
    repository.upsertEdge({ agentId, fromMemoryId: anchor, toMemoryId: 'hist-no-vector', relation: 'shares_entity', weight: 0.9, metadata: { entities: [{ entityId: 'garden' }] } });
  }
  repository.upsertEdge({ agentId, fromMemoryId: 'new-1', toMemoryId: 'hist-low-same-thread-d1', relation: 'same_thread', weight: 1, confidence: 1 });
  repository.upsertEdge({ agentId, fromMemoryId: 'hist-low-same-thread-d1', toMemoryId: 'hist-low-same-thread-d2', relation: 'same_thread', weight: 1, confidence: 1 });
  repository.linkSource('new-1', sharedSource.id);

  const budget = organizationBudget({ supportsCombinedConsolidation: true, supportsPlannedOrganization: true });
  const packet = prepareOrganizationPart(newOrganizationPart('p0', ['new-1']), {
    repository,
    agentId,
    budget,
    excludedIds: ['new-2'],
    embeddingModel: model,
  });
  const selected = new Set(packet.relationContext.candidateMemoryIds);
  assert.ok(selected.has('hist-high-graph'), '>= 0.50 shares_entity candidate must be kept.');
  assert.ok(selected.has('hist-high-vector-only'), '>= 0.50 vector candidate must be kept.');
  assert.ok(selected.has('hist-low-same-thread-d1'), 'Direct depth=1 same_thread candidate must be kept.');
  assert.ok(selected.has('hist-low-shared-source'), 'Direct depth=1 shared_source candidate must be kept.');
  assert.ok(selected.has('hist-no-vector'), 'No-vector graph candidate must be kept as fallback.');
  assert.ok(!selected.has('hist-low-entity'), '< 0.50 shares_entity candidate must be filtered.');
  assert.ok(!selected.has('hist-low-assoc'), '< 0.50 associated_with candidate must be filtered.');
  assert.ok(!selected.has('hist-low-vector-only'), '< 0.50 vector-only candidate must be filtered.');
  assert.ok(!selected.has('hist-low-same-thread-d2'), '2-hop same_thread candidate with < 0.50 cosine must be filtered.');

  const shared = new Set(selectSharedOrganizationHistory(
    [newOrganizationPart('p0', ['new-1']), newOrganizationPart('p1', ['new-2'])],
    { repository, agentId, embeddingModel: model, includeContinuity: true },
  ));
  assert.ok(shared.has('hist-high-graph'));
  assert.ok(shared.has('hist-high-vector-only'));
  assert.ok(shared.has('hist-low-same-thread-d1'));
  assert.ok(shared.has('hist-low-shared-source'));
  assert.ok(shared.has('hist-no-vector'));
  assert.ok(!shared.has('hist-low-entity'));
  assert.ok(!shared.has('hist-low-assoc'));
  assert.ok(!shared.has('hist-low-vector-only'));
  assert.ok(!shared.has('hist-low-same-thread-d2'));

  // Without embeddingModel, graph fallback retains low-similarity graph edges.
  const noModelPacket = prepareOrganizationPart(newOrganizationPart('p0-no-embed', ['new-1']), {
    repository,
    agentId,
    budget,
    excludedIds: ['new-2'],
  });
  assert.ok(noModelPacket.relationContext.candidateMemoryIds.includes('hist-low-entity'));
  assert.ok(noModelPacket.relationContext.candidateMemoryIds.includes('hist-low-assoc'));
});

test('planNewMemoryGroups reserves budget for all qualifying old memories and firstContainers, while packing high throughput when no old memories qualify', () => {
  const { repository, agentId, addMemory } = createRepo();
  const model = 'test-embed';

  // Seed 10 qualifying (>= 0.50) historical memories and 10 low-similarity (< 0.50) noise memories.
  const highHistIds = [];
  for (let i = 0; i < 10; i++) {
    const id = `high-hist-${i + 1}`;
    addMemory({
      id,
      content: `High relevance ceramics kiln milestone ${i + 1}.`,
      knownAt: `2026-01-${String(i + 1).padStart(2, '0')}T08:00:00Z`,
      vector: cosineVector(0.8),
      model,
    });
    highHistIds.push(id);
  }
  const lowHistIds = [];
  for (let i = 0; i < 10; i++) {
    const id = `low-hist-${i + 1}`;
    addMemory({
      id,
      content: `Unrelated accounting spreadsheet entry ${i + 1}.`,
      knownAt: `2026-01-${String(i + 11).padStart(2, '0')}T08:00:00Z`,
      vector: cosineVector(0.2),
      model,
    });
    lowHistIds.push(id);
  }

  // Create a topic and an episode container linked to high-hist-1 so firstContainers includes both kinds.
  const topic = repository.upsertTopic({
    agentId,
    title: 'Ceramics kiln work',
    content: 'Ongoing studio ceramics firing.',
    subjectRole: 'user',
    subjectKey: 'lin',
    reality: 'real',
    worldId: 'primary',
    worldFrame: 'physical',
  });
  repository.linkMemoryToTopic({ agentId, topicId: topic.id, memoryId: highHistIds[0] });
  const episode = repository.upsertEpisode({
    agentId,
    title: 'January firing cycle',
    content: 'First glaze batch firing.',
    subjectRole: 'user',
    subjectKey: 'lin',
    reality: 'real',
    worldId: 'primary',
    worldFrame: 'physical',
  });
  repository.linkMemoryToEpisode({ agentId, episodeId: episode.id, memoryId: highHistIds[0] });

  // 6 new memories matching highHistIds (vector [1, 0]) and 6 new memories matching nothing (vector [0, -1], cosine <= 0 with all history).
  const denseNewIds = [];
  for (let i = 0; i < 6; i++) {
    const id = `dense-new-${i + 1}`;
    addMemory({
      id,
      content: `New ceramics glaze update ${i + 1}.`,
      knownAt: `2026-02-${String(i + 1).padStart(2, '0')}T08:00:00Z`,
      vector: [1, 0],
      model,
    });
    repository.upsertEdge({ agentId, fromMemoryId: id, toMemoryId: highHistIds[0], relation: 'associated_with', weight: 0.9, confidence: 1 });
    denseNewIds.push(id);
  }
  const isolatedNewIds = [];
  for (let i = 0; i < 6; i++) {
    const id = `isolated-new-${i + 1}`;
    addMemory({
      id,
      content: `Fresh astrophysics telescope observation ${i + 1}.`,
      knownAt: `2026-03-${String(i + 1).padStart(2, '0')}T08:00:00Z`,
      vector: [0, -1],
      model,
    });
    isolatedNewIds.push(id);
  }

  // Input budget = 11_024 - 512 (template) - 512 (output) = 10_000 tokens; 35% history+container cap = 3_500.
  // Cost model: 500 base + 1_200/new + 250/history + 300/container.
  // With 10 old memories (2_500) + 2 firstContainers (600) = 3_100 <= 3_500 (within 35% cap):
  //   5 new -> 500 + 6_000 + 3_100 = 9_600 <= 10_000 (fits)
  //   6 new -> 500 + 7_200 + 3_100 = 10_800 > 10_000 (overflows -> cuts batch to protect qualifying history!)
  // Without any qualifying old memories or containers:
  //   6 new -> 500 + 7_200 = 7_700 <= 10_000 (all 6 packed into 1 group!)
  const generator = Object.assign(async () => assert.fail('Planning should not invoke generator.'), {
    supportsCombinedConsolidation: true,
    supportsPlannedOrganization: true,
    measureInputTokens: request => {
      const input = JSON.parse(request.input);
      const newCount = input.relationContext?.anchorMemoryIds?.length || 0;
      const historyCount = input.relationContext?.candidateMemoryIds?.length || 0;
      const containerCount = input.candidateContainers?.length || 0;
      return 500 + 1_200 * newCount + 250 * historyCount + 300 * containerCount;
    },
  });
  const tokenBudget = { maximumRequestTokens: 11_024, maximumReservedOutputTokens: 512 };

  const densePlan = planNewMemoryGroups({
    repository,
    agentId,
    memoryIds: denseNewIds,
    generator,
    embeddingModel: model,
    tokenBudget,
  });
  assert.equal(densePlan.groups.length, 2, 'Qualifying history + firstContainers within 35% cap must split new memories so history is not squeezed out.');
  assert.deepEqual(densePlan.groups.map(group => group.memoryIds.length), [5, 1]);
  assert.deepEqual(densePlan.groups.flatMap(group => group.memoryIds), denseNewIds);

  // Verify execution-time prepareOrganizationPart on each planned group fits all 10 >= 0.50 old memories + both containers.
  const budget = organizationBudget(generator, tokenBudget);
  const executed = prepareOrganizationPart(newOrganizationPart('exec-0', densePlan.groups[0].memoryIds), {
    repository,
    agentId,
    budget,
    excludedIds: denseNewIds.slice(5),
    embeddingModel: model,
  });
  assert.equal(executed.budgetOverflow, '');
  assert.equal(executed.relationContext.candidateMemoryIds.length, 10);
  assert.ok(highHistIds.every(id => executed.relationContext.candidateMemoryIds.includes(id)));
  assert.ok(executed.nearbyContainerIds.includes(topic.id));
  assert.ok(executed.nearbyContainerIds.includes(episode.id));

  // Without any >= 0.50 old memories, all 6 isolated new memories pack into one high-throughput group.
  const isolatedPlan = planNewMemoryGroups({
    repository,
    agentId,
    memoryIds: isolatedNewIds,
    generator,
    embeddingModel: model,
    tokenBudget,
  });
  assert.equal(isolatedPlan.groups.length, 1, 'No qualifying old memories should pack all 6 new memories in a single group.');
  assert.deepEqual(isolatedPlan.groups[0].memoryIds, isolatedNewIds);
});

test('planNewMemoryGroups and readiness fall back cleanly for a single oversized new memory with multiple old memories without throwing or looping', () => {
  const { repository, agentId, addMemory } = createRepo();
  const model = 'test-embed';

  const histIds = [];
  for (let i = 0; i < 8; i++) {
    const id = `hist-${i + 1}`;
    addMemory({
      id,
      content: `Prior renovation log ${i + 1}.`,
      knownAt: `2026-01-${String(i + 1).padStart(2, '0')}T08:00:00Z`,
      vector: cosineVector(0.85),
      model,
    });
    histIds.push(id);
  }
  addMemory({ id: 'huge-new', content: 'Very long single new memory.', knownAt: '2026-02-01T08:00:00Z', vector: [1, 0], model });
  addMemory({ id: 'normal-new', content: 'Short follow-up memory.', knownAt: '2026-02-02T08:00:00Z', vector: [0, -1], model });
  addMemory({ id: 'mega-new', content: 'Exceeds budget even alone.', knownAt: '2026-02-03T08:00:00Z', vector: [1, 0], model });

  // Input budget = 4_024 - 512 - 512 = 3_000; 35% history cap = 1_050 (allows 2 histories = 800).
  // huge-new alone = 2_300 -> huge-new + 2 capped history = 3_100 > 3_000 (overflow), huge-new + 1 history = 2_700 <= 3_000 (fits subset).
  // normal-new alone = 300 -> fits.
  // mega-new alone = 4_000 > 3_000 -> overflows even with 0 history.
  const generator = Object.assign(async () => assert.fail('Planning should not invoke generator.'), {
    supportsCombinedConsolidation: true,
    supportsPlannedOrganization: true,
    measureInputTokens: request => {
      const input = JSON.parse(request.input);
      const anchors = input.relationContext?.anchorMemoryIds || [];
      const historyCount = input.relationContext?.candidateMemoryIds?.length || 0;
      const anchorCost = anchors.reduce((sum, id) => sum + (id === 'mega-new' ? 4_000 : id === 'huge-new' ? 2_300 : 300), 0);
      return anchorCost + 400 * historyCount;
    },
  });
  const tokenBudget = { maximumRequestTokens: 4_024, maximumReservedOutputTokens: 512 };
  const budget = organizationBudget(generator, tokenBudget);

  // Direct readiness check on single oversized new memory falls back to prioritized subset via fitModelRequestContext.
  const readinessPacket = prepareOrganizationPart(newOrganizationPart('single-huge', ['huge-new']), {
    repository,
    agentId,
    budget,
    excludedIds: ['normal-new', 'mega-new'],
    embeddingModel: model,
    readiness: true,
  });
  assert.equal(readinessPacket.budgetFailure, '');
  assert.equal(readinessPacket.budgetOverflow, '');
  assert.equal(readinessPacket.readinessOverflow, true);
  assert.equal(readinessPacket.relationContext.candidateMemoryIds.length, 1);

  // With flush: false, single huge-new whose capped history exceeds budget is immediately ready rather than stuck waiting.
  const readySingle = planNewMemoryGroups({
    repository,
    agentId,
    memoryIds: ['huge-new'],
    generator,
    embeddingModel: model,
    tokenBudget,
    flush: false,
  });
  assert.deepEqual(readySingle.groups, [{ memoryIds: ['huge-new'] }]);
  assert.deepEqual(readySingle.waitingMemoryIds, []);

  // Multi-item queue containing huge-new, normal-new, and mega-new forms groups cleanly with no error or infinite loop.
  const fullPlan = planNewMemoryGroups({
    repository,
    agentId,
    memoryIds: ['huge-new', 'normal-new', 'mega-new'],
    generator,
    embeddingModel: model,
    tokenBudget,
    flush: true,
  });
  assert.deepEqual(fullPlan.groups, [
    { memoryIds: ['huge-new'] },
    { memoryIds: ['normal-new'] },
    { memoryIds: ['mega-new'] },
  ]);
  assert.deepEqual(fullPlan.waitingMemoryIds, []);
});

test('planNewMemoryGroups and prepareOrganizationPart cap history + containers at 35% of available input budget while always preserving at least first history and nearest container', () => {
  assert.equal(HISTORY_CONTEXT_BUDGET_RATIO, 0.35);
  const { repository, agentId, addMemory } = createRepo();
  const model = 'test-embed';

  // Seed 24 long qualifying historical memories and 6 nearby containers.
  const histIds = [];
  for (let i = 0; i < 24; i++) {
    const id = `long-hist-${String(i + 1).padStart(2, '0')}`;
    addMemory({
      id,
      content: `Long historical correspondence ${i + 1}.`,
      knownAt: `2026-01-${String(i + 1).padStart(2, '0')}T08:00:00Z`,
      vector: cosineVector(0.85),
      model,
    });
    histIds.push(id);
  }
  const containerIds = [];
  for (let i = 0; i < 6; i++) {
    const container = i % 2 === 0
      ? repository.upsertTopic({
        agentId, title: `Topic ${i + 1}`, content: `Long topic scope ${i + 1}.`,
        subjectRole: 'user', subjectKey: 'lin', reality: 'real', worldId: 'primary', worldFrame: 'physical',
      })
      : repository.upsertEpisode({
        agentId, title: `Episode ${i + 1}`, content: `Long episode summary ${i + 1}.`,
        subjectRole: 'user', subjectKey: 'lin', reality: 'real', worldId: 'primary', worldFrame: 'physical',
      });
    repository.linkMemoryToTopic && i % 2 === 0
      ? repository.linkMemoryToTopic({ agentId, topicId: container.id, memoryId: histIds[i] })
      : repository.linkMemoryToEpisode({ agentId, episodeId: container.id, memoryId: histIds[i] });
    containerIds.push(container.id);
  }

  // 20 new memories.
  const newIds = [];
  for (let i = 0; i < 20; i++) {
    const id = `new-letter-${String(i + 1).padStart(2, '0')}`;
    addMemory({
      id,
      content: `New correspondence update ${i + 1}.`,
      knownAt: `2026-02-${String(i + 1).padStart(2, '0')}T08:00:00Z`,
      vector: [1, 0],
      model,
    });
    for (let j = 0; j < 6; j++) {
      repository.upsertEdge({ agentId, fromMemoryId: id, toMemoryId: histIds[j], relation: 'associated_with', weight: 0.9, confidence: 1 });
    }
    newIds.push(id);
  }

  // Available input budget = 24_000 - 6_144 - 512 = 17_344 -> 35% cap = 6_070.
  // Cost model: 1_200 base + 400/new + 600/history + 500/container.
  // Uncapped 24 histories (14_400) + 6 containers (3_000) would eat >100% of budget!
  // Under 35% cap (<= 6_070), history + containers takes <= 6_070, leaving >= 10_074 for new memories (>= 20 new in 1 batch!).
  const generator = Object.assign(async () => assert.fail('Planning should not invoke generator.'), {
    supportsCombinedConsolidation: true,
    supportsPlannedOrganization: true,
    measureInputTokens: request => {
      const input = JSON.parse(request.input);
      const newCount = input.relationContext?.anchorMemoryIds?.length || 0;
      const historyCount = input.relationContext?.candidateMemoryIds?.length || 0;
      const containerCount = input.candidateContainers?.length || 0;
      return 1_200 + 400 * newCount + 600 * historyCount + 500 * containerCount;
    },
  });
  const budget = organizationBudget(generator);
  const availableInputBudget = budget.maximumRequestTokens - budget.maximumReservedOutputTokens - (budget.templateTokens || 0);
  const contextLimit = Math.floor(availableInputBudget * HISTORY_CONTEXT_BUDGET_RATIO);
  assert.equal(contextLimit, 6_070);

  const plan = planNewMemoryGroups({ repository, agentId, memoryIds: newIds, generator, embeddingModel: model });
  assert.equal(plan.groups.length, 1, 'With history+containers capped at 35%, all 20 new memories must fit in 1 batch.');
  assert.deepEqual(plan.groups[0].memoryIds, newIds);

  const readinessPacket = prepareOrganizationPart(newOrganizationPart('cap-readiness', newIds), {
    repository, agentId, budget, embeddingModel: model, readiness: true,
  });
  const baseInput = 1_200 + 400 * newIds.length;
  const readinessDelta = readinessPacket.inputTokens - baseInput;
  assert.ok(readinessDelta <= contextLimit, `Readiness context delta (${readinessDelta}) must stay <= ${contextLimit}.`);
  assert.ok(readinessPacket.relationContext.candidateMemoryIds.length >= 1);
  assert.ok(readinessPacket.nearbyContainerIds.length >= 1);

  const execPacket = prepareOrganizationPart(newOrganizationPart('cap-exec', newIds), {
    repository, agentId, budget, embeddingModel: model,
  });
  const execDelta = execPacket.inputTokens - baseInput;
  assert.ok(execDelta <= contextLimit, `Execution context delta (${execDelta}) must stay <= ${contextLimit}.`);
  assert.ok(execPacket.relationContext.candidateMemoryIds.length >= 1);
  assert.ok(execPacket.nearbyContainerIds.length >= 1);

  // Even when the 1st history + nearest container alone exceed 35%, both are preserved if total budget allows.
  const heavyMinGenerator = Object.assign(async () => assert.fail('Planning should not invoke generator.'), {
    supportsCombinedConsolidation: true,
    supportsPlannedOrganization: true,
    measureInputTokens: request => {
      const input = JSON.parse(request.input);
      const newCount = input.relationContext?.anchorMemoryIds?.length || 0;
      const historyCount = input.relationContext?.candidateMemoryIds?.length || 0;
      const containerCount = input.candidateContainers?.length || 0;
      return 1_200 + 400 * newCount + 4_000 * historyCount + 3_500 * containerCount;
    },
  });
  const heavyBudget = organizationBudget(heavyMinGenerator);
  const heavyExec = prepareOrganizationPart(newOrganizationPart('cap-floor', [newIds[0]]), {
    repository, agentId, budget: heavyBudget, excludedIds: newIds.slice(1), embeddingModel: model,
  });
  assert.equal(heavyExec.budgetOverflow, '');
  assert.equal(heavyExec.relationContext.candidateMemoryIds.length, 1, 'Always preserves at least 1st strongest history when total budget allows.');
  assert.equal(heavyExec.nearbyContainerIds.length, 1, 'Always preserves at least nearest container when total budget allows.');
});
