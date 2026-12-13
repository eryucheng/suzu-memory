import assert from "node:assert/strict";
import test from "node:test";
import { MemoryRepository, openMemoryDatabase, locateCausalExcerpt } from "@suzu-memory/core";
import { planMemoryConsolidation, runMemoryConsolidation, processPlannedConsolidationRuns, proposeRelationsForBatch, memoryBudgetError, runBudgetedMemoryParts, blockedMemoryPartsError } from "../src/index.mjs";
import { prepareRelationGeneration } from '../src/relation-service.mjs';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { readUsageEvents } from '@suzu-memory/usage-ledger';
import { createTestDirectory } from '../../../test/support/suite-resources.mjs';
import { modelOutputContract } from '../../../test/support/model-output-fields.mjs';
import os from 'node:os';
import path from 'node:path';
import { assertMemoryTaskRequest, validateMemoryTaskOutput } from '@suzu-memory/service';

test("organization budget splits preserve new/old and same-batch pairs and resume completed parts", async t => {
  const database = openMemoryDatabase(":memory:");
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const source = repository.upsertSource({ agentId: "owner", sourceKind: "conversation", externalId: "source",
    content: "因为上次遇到这些情况，这次大家一起调整了安排。" });
  for (const prefix of ["new", "old"]) for (let i = 0; i < 4; i += 1) {
    const id = `${prefix}-${i}`;
    repository.upsertMemory({ id, agentId: "owner", kind: "event", layer: "episodic",
      content: `${id}:` + "完整事件".repeat(60) + "尾部", eventStart: "2026-09-20T08:00:00Z" });
    repository.linkSource(id, source.id);
  }
  for (let i = 0; i < 4; i += 1) for (let j = 0; j < 4; j += 1) repository.upsertEdge({ agentId: "owner",
    fromMemoryId: `new-${i}`, toMemoryId: `old-${j}`, relation: "associated_with", weight: 0.9, confidence: 0.9 });
  const plan = planMemoryConsolidation({ repository, agentId: "owner", triggerMemoryIds: [0, 1, 2, 3].map(i => `new-${i}`) });
  const calls = [];
  const succeeded = [];
  const generator = async request => {
    assert.ok(request.input.length <= 4000);
    calls.push(request);
    if (calls.length === 2) throw new Error("transient provider failure");
    succeeded.push(request);
    return { output: request.schemaName === 'memory-consolidation-combined-v2'
      ? { structure: { proposals: [] }, relations: { proposals: [] } } : { proposals: [] } };
  };
  generator.supportsCombinedConsolidation = true;
  generator.assertRequestBudget = request => {
    if (request.input.length > 4000) throw memoryBudgetError("Test complete-request budget exceeded.");
  };
  const run = () => runMemoryConsolidation({ repository, agentId: "owner", runId: plan.id,
    structureGenerator: generator, relationGenerator: generator });
  assert.equal((await run()).status, "retry-pending");
  assert.equal((await run()).status, "no-proposals");
  assert.equal(calls[1].input, calls[2].input);
  assert.equal(calls[1].modelInput, calls[2].modelInput);
  assert.equal(new Set(succeeded.map(request => request.input)).size, succeeded.length);
  const pairs = new Set();
  const currentPairs = new Set(), pairCounts = new Map();
  const historicalPrefixes = new Map();
  const quotedEvidence = JSON.stringify(source.content);
  for (const request of succeeded) {
    const snapshot = JSON.parse(request.input);
    const evidenceStart = request.modelInput.indexOf(quotedEvidence);
    assert.ok(evidenceStart >= 0, 'The model receives the complete source evidence.');
    const prefix = request.modelInput.slice(0, evidenceStart + quotedEvidence.length);
    const scope = snapshot.relationContext || { anchorMemoryIds: snapshot.retrospectiveContext.triggerMemoryIds,
      candidateMemoryIds: snapshot.retrospectiveContext.historicalMemoryIds, includeAnchorPairs: false };
    const candidates = [...scope.candidateMemoryIds, ...(scope.includeAnchorPairs ? scope.anchorMemoryIds : [])];
    for (const a of scope.anchorMemoryIds) for (const b of candidates) {
      if (a !== b && a.startsWith('new-') && b.startsWith('new-')) currentPairs.add([a, b].sort().join(':'));
    }
    const requestPairs = new Set(scope.anchorMemoryIds.flatMap(a => candidates.filter(b => b !== a).map(b => [a, b].sort().join(':'))));
    for (const pair of requestPairs) pairCounts.set(pair, (pairCounts.get(pair) || 0) + 1);
    if (!snapshot.retrospectiveContext) continue;
    const historicalIds = JSON.stringify(snapshot.retrospectiveContext.historicalMemoryIds);
    if (historicalPrefixes.has(historicalIds)) {
      assert.ok(prefix === historicalPrefixes.get(historicalIds), 'The common prefix must extend through the historical evidence.');
    } else historicalPrefixes.set(historicalIds, prefix);
    for (const current of snapshot.retrospectiveContext.triggerMemoryIds) {
      for (const old of snapshot.retrospectiveContext.historicalMemoryIds) pairs.add(`${current}:${old}`);
    }
    assert.ok(snapshot.memories.every(memory => memory.content.endsWith("尾部")));
  }
  assert.ok(historicalPrefixes.size < succeeded.length, 'Distinct parts must share a historical prefix.');
  assert.equal(pairs.size, 16);
  assert.equal(currentPairs.size, 6, 'Splitting must also examine pairs of new memories on opposite sides of a split.');
  assert.ok([...pairCounts.values()].every(count => count === 1), 'A historical split must not duplicate within-batch comparisons.');
});

for (const withHistory of [false, true]) test(`causal organization includes within-batch links ${withHistory ? 'alongside historical links' : 'without historical candidates'}`, async t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'first',
    content: 'Because the venue was closed, Lin cancelled the museum visit. This cancellation led to a refund.' });
  for (const [id, content] of [['closure', 'The venue was closed.'], ['cancellation', 'Lin cancelled the museum visit.']]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content });
    repository.linkSource(id, source.id);
  }
  if (withHistory) {
    repository.upsertMemory({ id: 'refund', agentId, kind: 'event', layer: 'episodic', content: 'Lin received a refund.' });
    repository.linkSource('refund', source.id);
    repository.upsertEdge({ agentId, fromMemoryId: 'cancellation', toMemoryId: 'refund', relation: 'associated_with', weight: 1, confidence: 1 });
  }
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['closure', 'cancellation'] });
  assert.deepEqual(plan.candidateIds, withHistory ? ['refund'] : []);
  let calls = 0;
  const generator = async request => {
    calls++;
    assert.equal(request.schemaName, withHistory ? 'memory-consolidation-combined-v2' : 'memory-relation-proposals-v2');
    const relations = { proposals: [{ relation: 'causes', fromMemoryId: 'closure', toMemoryId: 'cancellation',
      evidenceSourceIds: [source.id], confidence: 0.9, rationale: 'The source explicitly gives closure as the cause.' }] };
    if (withHistory) relations.proposals.push({ relation: 'causes', fromMemoryId: 'cancellation', toMemoryId: 'refund',
      evidenceSourceIds: [source.id], confidence: 0.9, rationale: 'The cancellation led to the refund.' });
    return { output: withHistory ? { structure: { proposals: [] }, relations } : relations };
  };
  generator.supportsCombinedConsolidation = true;
  const args = { repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator,
    relationOptions: { candidatePolicy: { requireRetrospectiveParticipation: true,
      requiredTriggerMemoryIds: ['outside'], requiredHistoricalMemoryIds: ['outside'] } } };
  const result = await runMemoryConsolidation(args);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(calls, 1);
  const proposals = repository.listRelationProposals(agentId);
  assert.equal(proposals.length, withHistory ? 2 : 1);
  const proposal = proposals.find(item => item.from_memory_id === 'closure');
  assert.equal(proposal.from_memory_id, 'closure'); assert.equal(proposal.to_memory_id, 'cancellation');
  assert.equal(proposal.review_state, 'pending');
  const applied = repository.findEdge({ agentId, fromMemoryId: 'closure', toMemoryId: 'cancellation', relation: 'causes' });
  assert.ok(applied, 'Validated same-batch causality must be usable before human review.');
  assert.equal(repository.getRelationProposal(agentId, applied.metadata.relationProposalId).review_state, 'pending');
  assert.equal((await runMemoryConsolidation(args)).status, 'already-finished');
  assert.equal(calls, 1);
});

test('an older pending checkpoint adds same-batch coverage once and keeps its completed comparisons', async t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'history',
    content: 'The closure caused a cancellation. Earlier Lin had planned the visit.' });
  for (const id of ['closure', 'cancellation', 'old-plan']) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id }); repository.linkSource(id, source.id);
  }
  repository.upsertEdge({ agentId, fromMemoryId: 'closure', toMemoryId: 'old-plan', relation: 'associated_with', weight: 1, confidence: 1 });
  const completed = { status: 'no-valid-proposals', proposed: [], duplicates: [], rejected: [] };
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['closure', 'cancellation'], metadata: {
    organizationProgress: { parts: [{ id: 'legacy-part', memoryIds: ['closure', 'cancellation'], historicalIds: ['old-plan'],
      status: 'completed', structure: completed, relations: completed }] },
  } });
  let calls = 0;
  const generator = async request => {
    assert.equal(request.schemaName, 'memory-relation-proposals-v2');
    assert.ok(JSON.parse(request.input).memories.every(memory => memory.id !== 'old-plan'));
    if (++calls === 1) throw new Error('Interrupted before the missing comparisons completed.');
    return { output: { proposals: [] } };
  };
  const args = { repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator };
  assert.equal((await runMemoryConsolidation(args)).status, 'retry-pending');
  const result = await runMemoryConsolidation(args);
  assert.equal(result.status, 'no-proposals', result.error); assert.equal(calls, 2);
  assert.equal(result.run.metadata.organizationProgress.parts.length, 2);
  assert.deepEqual(result.run.metadata.organizationProgress.parts[0].structure, completed);
});

test("consolidation output exhaustion retains diagnostics and stops automatic retry", async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const source = repository.upsertSource({ agentId: 'owner', sourceKind: 'conversation', externalId: 'source', content: '两次相关经历。' });
  for (const id of ['new', 'old']) {
    repository.upsertMemory({ id, agentId: 'owner', kind: 'event', layer: 'episodic', content: id, eventStart: '2026-09-20T08:00:00Z' });
    repository.linkSource(id, source.id);
  }
  repository.upsertEdge({ agentId: 'owner', fromMemoryId: 'new', toMemoryId: 'old', relation: 'associated_with', weight: 1, confidence: 1 });
  const plan = planMemoryConsolidation({ repository, agentId: 'owner', triggerMemoryIds: ['new'] });
  const diagnostics = { maxOutputTokens: 65536, usage: { outputTokens: 65536 } };
  const ledgerPath = path.join(createTestDirectory(path.join(os.tmpdir(), 'organization-usage-')), 'usage.jsonl');
  let calls = 0;
  const generator = async () => { calls++; throw Object.assign(new Error('Output protection reached'), {
    code: 'MAX_TOKENS', diagnostics, model: 'fixture-model', usage: { prompt_tokens: 19, completion_tokens: 65536 } }); };
  generator.supportsCombinedConsolidation = true;
  const result = await runMemoryConsolidation({ repository, agentId: 'owner', runId: plan.id, structureGenerator: generator, relationGenerator: generator,
    structureOptions: { usageLedgerPath: ledgerPath }, relationOptions: { usageLedgerPath: ledgerPath } });
  assert.equal(calls, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.run.review_state, 'pending');
  assert.equal(result.run.attempt_count, 1);
  assert.equal(result.run.failureHistory[0].details.errorCode, 'MAX_TOKENS');
  assert.deepEqual(result.run.failureHistory[0].details.providerDiagnostics, diagnostics);
  const usage = await readUsageEvents(ledgerPath);
  assert.equal(usage.events.length, 1, 'A failed combined HTTP call must be billed once.');
  assert.equal(usage.events[0].usage.prompt_tokens, 19); assert.equal(usage.events[0].usage.completion_tokens, 65536);
});

test("oversized evidence for one new/old pair is preserved and does not retry the model", async t => {
  const database = openMemoryDatabase(":memory:");
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const source = repository.upsertSource({ agentId: "owner", sourceKind: "conversation", externalId: "large-source",
    content: "完整证据".repeat(13000) + "结尾证据" });
  for (const id of ["new", "old"]) {
    repository.upsertMemory({ id, agentId: "owner", kind: "event", layer: "episodic", content: id,
      eventStart: "2026-09-20T08:00:00Z" });
    repository.linkSource(id, source.id);
  }
  repository.upsertEdge({ agentId: "owner", fromMemoryId: "new", toMemoryId: "old", relation: "associated_with", weight: 1, confidence: 1 });
  const plan = planMemoryConsolidation({ repository, agentId: "owner", triggerMemoryIds: ["new"] });
  let calls = 0;
  const generator = async () => { calls += 1; return { output: { proposals: [] } }; };
  const result = await runMemoryConsolidation({ repository, agentId: "owner", runId: plan.id,
    structureGenerator: generator, relationGenerator: generator,
    structureOptions: { maximumRequestCharacters: 8000 }, relationOptions: { maximumRequestCharacters: 8000 } });
  assert.equal(result.status, "failed");
  assert.equal(result.run.review_state, "pending");
  assert.equal(result.run.attempt_count, 1);
  assert.equal(calls, 0);
  assert.ok(repository.getMemoryDetail("owner", "new").sources[0].content.endsWith("结尾证据"));
});

test('native consolidation shares full evidence and restores references without changing people, time or membership', async t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const sourceText = '2026-10-21: Because the venue was closed, Lin cancelled the museum visit. '
    + '这是这次参观的相关背景。'.repeat(150) + '最后确认：不是因为下雨，而是场馆闭馆。';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation_turn', externalId: 'conversation-1',
    content: sourceText, occurredAt: '2026-10-21T08:00:00Z', speaker: 'Lin' });
  const update = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'conversation-2',
    content: 'Lin rebooked for Friday.', occurredAt: '2026-10-22T08:00:00Z', knownAt: '2026-10-23T08:00:00Z', speaker: 'Lin' });
  for (const [id, content] of [['old', 'The venue was closed.'], ['new', 'Lin cancelled the museum visit.'],
    ['outside-1', 'An earlier visit to another museum.'], ['outside-2', 'Another earlier museum visit.']]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content,
      subjectRole: 'user', subjectKey: 'r1', worldId: 'shared-history', worldFrame: 'physical',
      eventDate: '2026-10-21', eventStart: '2026-10-21T08:00:00Z' });
    repository.linkSource(id, source.id);
    repository.upsertMemoryRole({ agentId, memoryId: id, role: 'speaker', actorRole: 'user', actorKey: 'r1', isPrimary: true, confidence: 1 });
  }
  repository.linkSource('new', update.id);
  repository.upsertMemoryRole({ agentId, memoryId: 'new', role: 'participant', actorRole: 'other',
    actorKey: 'guest', confidence: 0.8 });
  const topic = repository.upsertTopic({ agentId, title: 'Lin 的博物馆参观', content: 'Lin 的博物馆参观经历。',
    worldId: 'shared-history', worldFrame: 'physical' });
  for (const id of ['old', 'outside-1', 'outside-2']) repository.linkMemoryToTopic({ agentId, topicId: topic.id, memoryId: id });
  repository.upsertEdge({ agentId, fromMemoryId: 'new', toMemoryId: 'old', relation: 'associated_with', weight: 1, confidence: 1 });
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['new'], maximumCandidates: 1 });
  let wire, calls = 0;
  const generator = createOpenAiCompatibleStructuredGenerator({ connection: { baseUrl: 'https://fixture.test/v1',
    apiKey: 'fixture-only', model: 'fixture-model' }, fetchImpl: async (_url, init) => {
    calls++; wire = JSON.parse(init.body);
    assert.equal((wire.messages[1].content.match(/Lin cancelled the museum visit\./g) || []).length, 2,
      'The memory appears once and the unchanged original source contains its own occurrence.');
    const input = JSON.parse(wire.messages[1].content);
    const { memories: historical, sourceRecords: historicalSources } = input.historicalMaterial;
    const [old] = historical, [incoming] = input.memories, [container] = input.candidateContainers;
    assert.deepEqual(historical.map(memory => memory.content), ['The venue was closed.']);
    assert.deepEqual(input.memories.map(memory => memory.content), ['Lin cancelled the museum visit.']);
    assert.deepEqual(historicalSources.map(record => record.content), [sourceText]);
    assert.deepEqual(input.sourceRecords.map(record => record.content), [update.content]);
    assert.equal(input.timeZone, 'Asia/Shanghai');
    assert.equal(input.utcOffset, '+08:00');
    assert.equal(historicalSources[0].occurredAt, '2026-10-21T16:00:00');
    assert.equal(input.sourceRecords[0].occurredAt, '2026-10-22T16:00:00');
    assert.ok(!Object.hasOwn(historicalSources[0], 'knownAt'));
    assert.ok(!Object.hasOwn(historicalSources[0], 'sourceKind'));
    assert.equal(input.sourceRecords[0].knownAt, '2026-10-23T16:00:00');
    assert.equal(input.sourceRecords[0].sourceKind, 'conversation');
    assert.ok([...historicalSources, ...input.sourceRecords].every(record => !Object.hasOwn(record, 'recordedAt')));
    assert.deepEqual(old.sourceIds, [historicalSources[0].id]);
    assert.deepEqual(new Set(incoming.sourceIds), new Set([historicalSources[0].id, input.sourceRecords[0].id]));
    assert.equal(incoming.subjectKey, 'r1'); assert.notEqual(incoming.id, 'r1');
    assert.deepEqual(incoming.actorRoles, [{ role: 'participant', actorRole: 'other', actorKey: 'guest' }]);
    assert.ok(!Object.hasOwn(old, 'actorRoles'));
    for (const row of [old, incoming, container]) {
      for (const field of ['entities', 'confidence', 'importance']) assert.ok(!Object.hasOwn(row, field));
    }
    assert.equal(incoming.eventDate, '2026-10-21'); assert.equal(incoming.worldId, 'shared-history');
    assert.equal(incoming.eventStart, '2026-10-21T16:00:00');
    assert.equal(container.content, 'Lin 的博物馆参观经历。'); assert.equal(container.memberCount, 3);
    assert.deepEqual(container.memberIds, [old.id]);
    assert.equal(input.currentMemories, undefined);
    const output = { structure: { proposals: [{ operation: 'attach', targetMemoryId: container.id,
      title: '', content: 'Lin 参观过博物馆，后来因场馆闭馆取消了一次参观。', memberIds: [incoming.id], confidence: 0.9,
      rationale: 'The new visit belongs to the same ongoing topic.' }] }, relations: { proposals: [{ relation: 'causes',
      fromMemoryId: old.id, toMemoryId: incoming.id, scope: '', evidenceSourceIds: [historicalSources[0].id], confidence: 0.95,
      rationale: 'The original statement explicitly links the closure to cancellation.' }] } };
    output.structure.proposals.push(
      { ...output.structure.proposals[0], memberIds: ['not-in-the-supplied-memories'] },
      { ...output.structure.proposals[0], memberIds: [old.id] },
    );
    output.relations.proposals.push({ ...output.relations.proposals[0], fromMemoryId: 'not-in-the-supplied-memories' });
    output.relations.proposals.push(null, { ...output.relations.proposals[0], fromMemoryId: incoming.id });
    const { proposals } = output.structure;
    output.structure = { creations: [{ kind: 'episode', title: 'Cancelled museum visit',
      content: 'The venue closure caused Lin to cancel the museum visit.', firstMemberId: incoming.id, secondMemberId: old.id, additionalMemberIds: [],
      subjectRole: 'user', subjectKey: 'r1', actorRoles: [], confidence: 0.9, rationale: 'The closure and cancellation describe the same visit.' }],
      attachments: proposals.map(({ operation, rationale, ...item }) => item) };
    const contract = modelOutputContract(wire);
    for (const id of [incoming.id, old.id, container.id]) assert.ok(!contract.includes(JSON.stringify(id)));
    assert.deepEqual(input.selectionScope.creations,
      { firstMemberId: [incoming.id], secondMemberId: [old.id], additionalMemberIds: [old.id, incoming.id] });
    assert.deepEqual(input.selectionScope.attachments.targets, [{ targetMemoryId: container.id, memberIds: [incoming.id] }]);
    assert.doesNotMatch(contract, /\bdecisions\??: |"skip"/u);
    assert.deepEqual(input.selectionScope.relations,
      { currentMemoryIds: [incoming.id], historicalMemoryIds: [old.id], includeCurrentPairs: false });
    return Response.json({ model: wire.model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(output) } }],
      usage: { prompt_tokens: 123, completion_tokens: 33 } });
  } });
  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'completed', result.error); assert.equal(calls, 1);
  assert.equal(result.structure.proposed.length, 2); assert.equal(result.structure.rejected.length, 2);
  assert.deepEqual(new Set(result.structure.proposed.find(proposal => proposal.operation === 'create').memberIds), new Set(['old', 'new']));
  assert.equal(result.relations.proposed.length, 1); assert.equal(result.relations.rejected.length, 3);
  assert.deepEqual(repository.listTopicMembers({ agentId, topicId: topic.id }).map(memory => memory.id).sort(), ['new', 'old', 'outside-1', 'outside-2']);
  const relation = repository.listRelationProposals(agentId)[0];
  assert.equal(relation.from_memory_id, 'old'); assert.equal(relation.to_memory_id, 'new');
  assert.deepEqual(relation.evidence.map(item => item.id), [source.id]);
  assert.equal(repository.getSource(source.id).occurred_at, source.occurred_at);
  assert.ok(JSON.stringify(wire).length <= 80000);
});

test('causal consolidation uses verified passages and restores full evidence on request without repeating structure', async t => {
  for (const needsFullEvidence of [false, true]) {
    const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
    const repository = new MemoryRepository(database), agentId = 'owner';
    const start = needsFullEvidence ? '因为场馆闭馆，' : 'Because the venue was closed,';
    const end = needsFullEvidence ? '林取消了参观。' : 'Lin cancelled the visit.';
    const passage = `${start} ${end}`;
    const content = `Background: ${'Other activities. '.repeat(200)}${passage} ${'Other plans. '.repeat(100)}`;
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'causal', content,
      occurredAt: '2026-10-21T08:00:00Z', speaker: 'Lin', metadata: { causalExcerpt: locateCausalExcerpt(content, { start, end }) } });
    const legacy = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'legacy',
      content: 'Lin booked another visit for Friday, subject to reopening.', occurredAt: '2026-10-22T08:00:00Z', speaker: 'Lin' });
    for (const [id, text] of [['old', 'The venue was closed.'], ['new', 'Lin cancelled the visit.']]) {
      repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: text, eventDate: '2026-10-21' });
      repository.linkSource(id, source.id);
    }
    repository.linkSource('new', legacy.id);
    repository.upsertEdge({ agentId, fromMemoryId: 'new', toMemoryId: 'old', relation: 'associated_with', weight: 1, confidence: 1 });
    const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['new'] });
    const ledgerPath = path.join(createTestDirectory(path.join(os.tmpdir(), 'causal-usage-')), 'usage.jsonl');
    const schemas = [];
    const native = createOpenAiCompatibleStructuredGenerator({ connection: { baseUrl: 'https://fixture.test/v1',
      apiKey: 'fixture-only', model: 'fixture-model' }, fetchImpl: async (_url, init) => {
      const wire = JSON.parse(init.body), input = JSON.parse(wire.messages[1].content);
      const combined = schemas.at(-1) === 'memory-consolidation-combined-v2';
      const sources = [...(input.historicalMaterial?.sourceRecords || []), ...input.sourceRecords];
      const records = [...(input.historicalMaterial?.memories || []), ...input.memories];
      const older = records.find(memory => memory.content === 'The venue was closed.');
      const newer = records.find(memory => memory.content === 'Lin cancelled the visit.');
      const original = sources.find(item => item.speaker === 'Lin' && item.content.includes(start));
      assert.equal(original.content, combined ? passage : content);
      assert.equal(original.excerpt, combined ? true : undefined);
      assert.equal(sources.find(item => item.id !== original.id).content, legacy.content);
      assert.notEqual(older.id, 'old'); assert.notEqual(newer.id, 'new');
      assert.equal(newer.eventDate, '2026-10-21');
      const proposal = { relation: 'reason_for', scope: '这次场馆参观',
        fromMemoryId: older.id, toMemoryId: newer.id,
        evidenceSourceIds: [original.id], confidence: 0.95, rationale: passage };
      const relations = combined ? { needsFullEvidence, proposals: needsFullEvidence ? [] : [proposal] } : { proposals: [proposal] };
      const output = combined ? { structure: { creations: [], attachments: [] }, relations } : relations;
      return Response.json({ model: wire.model, choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
    } });
    const generator = Object.assign(async request => {
      schemas.push(request.schemaName);
      assertMemoryTaskRequest(request);
      const result = await native(request);
      validateMemoryTaskOutput(request, result.output);
      return result;
    }, { supportsCombinedConsolidation: true, measureRequest: native.measureRequest });
    const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id,
      structureGenerator: generator, relationGenerator: generator,
      structureOptions: { usageLedgerPath: ledgerPath }, relationOptions: { usageLedgerPath: ledgerPath } });
    assert.equal(result.status, 'completed', result.error);
    assert.deepEqual(schemas, ['memory-consolidation-combined-v2', ...(needsFullEvidence ? ['memory-relation-proposals-v2'] : [])]);
    assert.deepEqual(result.relations.rejected, []);
    const relation = repository.listRelationProposals(agentId)[0];
    assert.equal(relation.from_memory_id, 'old'); assert.equal(relation.to_memory_id, 'new');
    assert.equal(relation.relation, 'reason_for');
    assert.equal(relation.metadata.scope, '这次场馆参观');
    assert.equal(repository.getEdge(agentId, relation.result_edge_id).metadata.scope, '这次场馆参观');
    assert.deepEqual(relation.evidence.map(item => item.id), [source.id]);
    assert.equal(repository.getSource(source.id).content, content);
    const usage = await readUsageEvents(ledgerPath);
    assert.equal(usage.events.length, schemas.length);
    assert.equal(usage.events.reduce((total, item) => total + item.usage.prompt_tokens, 0), schemas.length * 100);
  }
});

test('verified causal passages fit independently of unused full evidence, including an indivisible fallback', async t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const passage = 'Because the venue was closed, Lin cancelled the visit.';
  const content = 'Unrelated background. '.repeat(5000) + passage;
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'long-causal-source', content,
    metadata: { causalExcerpt: locateCausalExcerpt(content, { start: 'Because the venue was closed,', end: 'Lin cancelled the visit.' }) } });
  for (const [id, text] of [['old', 'The venue was closed.'], ['new', 'Lin cancelled the visit.']]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: text });
    repository.linkSource(id, source.id);
  }
  repository.upsertEdge({ agentId, fromMemoryId: 'new', toMemoryId: 'old', relation: 'associated_with', weight: 1, confidence: 1 });
  let needsFullEvidence = false;
  let allowLargeFullEvidence = false;
  const calls = [];
  const generator = Object.assign(async request => {
    calls.push(request);
    const input = JSON.parse(request.input);
    if (input.sourceRecords[0].content === content) {
      assert.ok(allowLargeFullEvidence);
      assert.ok(request.budgetDiagnostics?.estimatedRequestTokens > 24_000);
      return { output: { needsFullEvidence: false, proposals: [] } };
    }
    assert.equal(input.sourceRecords[0].content, passage);
    return { output: request.schemaName === 'memory-consolidation-combined-v2'
      ? { structure: { proposals: [] }, relations: { needsFullEvidence, proposals: [] } }
      : { needsFullEvidence, proposals: [] } };
  }, { supportsCombinedConsolidation: true });
  const standalone = await proposeRelationsForBatch({ repository, agentId, memoryIds: ['old', 'new'],
    generator, maximumRequestCharacters: 10000 });
  assert.equal(standalone.status, 'no-valid-proposals');
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['new'] });
  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id,
    structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'no-proposals', result.error);
  assert.equal(calls.length, 2, 'Unused full evidence must not partition or block a request.');
  needsFullEvidence = true;
  generator.contextTokenLimit = 24_000;
  const fallback = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['new'], policyVersion: 'fallback-review' });
  const blocked = await runMemoryConsolidation({ repository, agentId, runId: fallback.id,
    structureGenerator: generator, relationGenerator: generator });
  assert.equal(blocked.status, 'failed');
  assert.equal(blocked.run.review_state, 'pending');
  assert.equal(calls.length, 3, 'An indivisible full request must enter review before contacting the provider.');
  assert.equal(repository.getSource(source.id).content, content);

  delete generator.contextTokenLimit;
  allowLargeFullEvidence = true;
  const allowed = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['new'], policyVersion: 'fallback-default-budget' });
  const sent = await runMemoryConsolidation({ repository, agentId, runId: allowed.id,
    structureGenerator: generator, relationGenerator: generator });
  assert.equal(sent.status, 'no-proposals', sent.error);
  assert.equal(calls.length, 5, 'Only the requested full pair goes over the soft target.');
});

test('requested full evidence partitions and resumes without repeating excerpts or completed structure work', async t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const incoming = ['visit-a', 'visit-b', 'visit-c', 'visit-d'];
  repository.upsertMemory({ id: 'closure', agentId, kind: 'event', layer: 'episodic', content: 'The venue was closed.' });
  for (const id of incoming) {
    const passage = `Because the venue was closed, Lin cancelled ${id}.`;
    const content = 'Other background. '.repeat(260) + passage;
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content,
      metadata: { causalExcerpt: locateCausalExcerpt(content, { start: 'Because the venue was closed,', end: `Lin cancelled ${id}.` }) } });
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: `Lin cancelled ${id}.` });
    repository.linkSource(id, source.id);
    repository.upsertEdge({ agentId, fromMemoryId: id, toMemoryId: 'closure', relation: 'associated_with', weight: 1, confidence: 1 });
  }
  let excerptCalls = 0, fullCalls = 0;
  const pairs = new Set(), successfulInputs = new Set();
  const generator = Object.assign(async request => {
    const input = JSON.parse(request.input);
    if (request.schemaName === 'memory-consolidation-combined-v2') {
      excerptCalls++;
      assert.ok(input.sourceRecords.every(source => source.excerpt));
      return { output: { structure: { proposals: [] }, relations: { needsFullEvidence: true, proposals: [] } } };
    }
    fullCalls++;
    assert.ok(input.sourceRecords.every(source => !source.excerpt && source.content.startsWith('Other background. ')));
    if (fullCalls === 2) throw new Error('Temporary full-evidence provider failure.');
    const scope = input.relationContext;
    for (const a of scope.anchorMemoryIds) for (const b of [...scope.candidateMemoryIds,
      ...(scope.includeAnchorPairs ? scope.anchorMemoryIds : [])]) if (a !== b) pairs.add([a, b].sort().join(':'));
    assert.ok(!successfulInputs.has(request.input), 'Completed full-evidence scopes must not replay.');
    successfulInputs.add(request.input);
    return { output: { proposals: [] } };
  }, { supportsCombinedConsolidation: true });
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: incoming });
  // Full evidence for two incoming memories plus the closure fits exactly;
  // the complete four-memory batch must split. The newly covered incoming
  // pairs each have two full sources and must also fit this same budget.
  const sample = prepareRelationGeneration({ repository, agentId, memoryIds: [...incoming.slice(0, 2), 'closure'],
    snapshotOptions: { retrospective: { triggerMemoryIds: incoming.slice(0, 2), historicalMemoryIds: ['closure'] },
      relationContext: { anchorMemoryIds: incoming.slice(0, 2), candidateMemoryIds: ['closure'], includeAnchorPairs: true } },
    useSourceExcerpts: false, maximumRequestCharacters: Infinity }).request;
  const fullBudget = sample.input.length + sample.systemPrompt.length + JSON.stringify(sample.schema).length;
  const run = () => runMemoryConsolidation({ repository, agentId, runId: plan.id,
    structureGenerator: generator, relationGenerator: generator,
    structureOptions: { maximumRequestCharacters: 5000 }, relationOptions: { maximumRequestCharacters: fullBudget } });
  assert.equal((await run()).status, 'retry-pending');
  const result = await run();
  assert.equal(result.status, 'no-proposals', result.error);
  assert.equal(excerptCalls, 1, 'A request for full evidence survives partitioning and provider retries.');
  const expected = new Set(incoming.map(id => ['closure', id].sort().join(':')));
  for (const a of incoming) for (const b of incoming) if (a !== b) expected.add([a, b].sort().join(':'));
  assert.deepEqual(pairs, expected);
  assert.equal(fullCalls, successfulInputs.size + 1, 'Only the failed full-evidence call repeats.');
});

test('standalone proposeRelationsForBatch only retries with full evidence when needsFullEvidence is explicitly true', async t => {
  for (const mode of ['omitted', 'explicit-true']) {
    await t.test(mode, async t => {
      const database = openMemoryDatabase(':memory:');
      t.after(() => database.close());
      const repository = new MemoryRepository(database), agentId = 'owner';
      const passage = 'Because the venue was closed, Lin cancelled the visit.';
      const content = 'Unrelated background details. '.repeat(200) + passage;
      const source = repository.upsertSource({
        agentId, sourceKind: 'conversation', externalId: `causal-${mode}`, content,
        occurredAt: '2026-10-21T08:00:00Z', speaker: 'Lin',
        metadata: { causalExcerpt: locateCausalExcerpt(content, { start: 'Because the venue was closed,', end: 'Lin cancelled the visit.' }) },
      });
      for (const [id, text] of [['old', 'The venue was closed.'], ['new', 'Lin cancelled the visit.']]) {
        repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: text, eventDate: '2026-10-21' });
        repository.linkSource(id, source.id);
      }
      const seenExcerpts = [];
      let calls = 0;
      const result = await proposeRelationsForBatch({
        repository, agentId, memoryIds: ['old', 'new'],
        generator: async request => {
          calls++;
          const input = JSON.parse(request.input);
          seenExcerpts.push(Boolean(input.sourceRecords[0].excerpt));
          if (calls === 1 && mode === 'omitted') {
            return { output: { proposals: [] } };
          }
          if (calls === 1 && mode === 'explicit-true') {
            return { output: { needsFullEvidence: true, proposals: [] } };
          }
          return { output: { proposals: [] } };
        },
      });
      assert.equal(result.status, 'no-valid-proposals');
      if (mode === 'omitted') {
        assert.equal(calls, 1, 'Omitting needsFullEvidence must not trigger a second full-evidence call.');
        assert.deepEqual(seenExcerpts, [true]);
      } else {
        assert.equal(calls, 2, 'Explicit needsFullEvidence: true must trigger the full-evidence call.');
        assert.deepEqual(seenExcerpts, [true, false]);
      }
    });
  }
});
