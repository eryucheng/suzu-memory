import assert from "node:assert/strict";
import test from "node:test";
import { MemoryRepository, openMemoryDatabase } from "@suzu-memory/core";
import { planMemoryConsolidation, runMemoryConsolidation, processPlannedConsolidationRuns, runBudgetedMemoryParts, blockedMemoryPartsError } from "../src/index.mjs";
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { assertMemoryTaskRequest, validateMemoryTaskOutput } from '@suzu-memory/service';

test('a relation persistence failure stays retryable and does not replay successful structure work', async t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'cause',
    content: 'Because the venue was closed, Lin cancelled the visit.' });
  for (const [id, content] of [['old', 'The venue was closed.'], ['new', 'Lin cancelled the visit.']]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content });
    repository.linkSource(id, source.id);
  }
  repository.upsertEdge({ agentId, fromMemoryId: 'new', toMemoryId: 'old', relation: 'associated_with', weight: 1, confidence: 1 });
  const original = repository.recordRelationProposal.bind(repository);
  let writes = 0, structureCalls = 0, relationCalls = 0;
  repository.recordRelationProposal = value => {
    if (++writes === 1) throw new Error('Temporary persistence failure.');
    return original(value);
  };
  const structureGenerator = async () => { structureCalls++; return { output: { proposals: [] } }; };
  const relationGenerator = async () => {
    relationCalls++;
    return { output: { proposals: [{ relation: 'causes', fromMemoryId: 'old', toMemoryId: 'new',
      evidenceSourceIds: [source.id], confidence: 0.95, rationale: source.content }] } };
  };
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['new'] });
  const run = () => runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator, relationGenerator });
  const first = await run();
  assert.equal(first.status, 'retry-pending');
  assert.match(first.relations.rejected[0].error, /Temporary persistence failure/);
  assert.equal(repository.listRelationProposals(agentId).length, 0);
  assert.equal((await run()).status, 'completed');
  assert.equal(repository.listRelationProposals(agentId).length, 1);
  assert.equal(structureCalls, 1);
  assert.equal(relationCalls, 2);
});

test('organization rejects unrelated causal evidence once, preserves valid siblings and records actionable diagnostics', async t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'cause',
    content: 'Because the venue was closed, Lin cancelled the visit.' });
  const unrelated = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'other', content: 'Lin likes tea.' });
  for (const [id, evidence] of [['closed', source], ['cancelled', source], ['tea', unrelated]]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id });
    repository.linkSource(id, evidence.id);
  }
  let calls = 0;
  const relationGenerator = async () => {
    calls++;
    const valid = { relation: 'causes', fromMemoryId: 'closed', toMemoryId: 'cancelled',
      evidenceSourceIds: [source.id], confidence: 0.9, rationale: source.content };
    return { requestId: 'provider-request-1', output: { proposals: [
      { ...valid, evidenceSourceIds: [source.id, unrelated.id] }, valid,
    ] } };
  };
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['closed', 'cancelled', 'tea'] });
  const run = () => runMemoryConsolidation({ repository, agentId, runId: plan.id, relationGenerator });
  const report = await run();
  assert.equal(report.status, 'completed');
  assert.equal(report.relations.proposed.length, 1);
  const rejection = report.relations.rejected[0];
  assert.equal(rejection.category, 'invalid-candidate');
  assert.equal(rejection.retryable, false);
  assert.deepEqual(rejection.candidate.evidenceSourceIds, [source.id, unrelated.id]);
  assert.ok(rejection.inputHash);
  assert.equal(rejection.requestId, 'provider-request-1');
  assert.equal((await run()).status, 'already-finished');
  assert.equal(calls, 1, 'A deterministic candidate error must not purchase another generation.');
  assert.deepEqual(repository.getConsolidationRun(agentId, plan.id).metadata.organizationProgress.parts[0].relations.rejected, [rejection]);
});

test('organization replans changed input after a partial run while retaining its recorded outputs', async t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'cause', content: 'Because the old event happened, the new event followed.' });
  for (const id of ['old', 'new']) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id });
    repository.linkSource(id, source.id);
  }
  repository.upsertEdge({ agentId, fromMemoryId: 'new', toMemoryId: 'old', relation: 'associated_with', weight: 1, confidence: 1 });
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['new'] });
  let calls = 0;
  const first = await runMemoryConsolidation({ repository, agentId, runId: plan.id,
    structureGenerator: async () => { calls++; return { output: { proposals: [{ operation: 'create', kind: 'topic',
      memberIds: ['new', 'old'], content: 'These events form a topic.' }] } }; },
    relationGenerator: async () => { throw new Error('Provider temporarily unavailable.'); } });
  assert.equal(first.status, 'retry-pending');
  assert.equal(first.run.structureProposalIds.length, 1);
  repository.editMemoryManually({ agentId, memoryId: 'old', patch: { content: 'Corrected historical event.' } });
  const resumed = await runMemoryConsolidation({ repository, agentId, runId: plan.id,
    structureGenerator: async () => { throw new Error('Stale work must be replanned before generation.'); } });
  assert.equal(resumed.status, 'replanned');
  assert.equal(resumed.run.status, 'cancelled');
  assert.deepEqual(resumed.run.structureProposalIds, first.run.structureProposalIds, 'Retiring a run must preserve its audit trail.');
  assert.notEqual(resumed.replacementRun.id, plan.id);
  const preservedProposal = repository.getStructureProposal(agentId, first.run.structureProposalIds[0]);
  assert.equal(preservedProposal.review_state, 'pending');
  assert.equal(repository.getMemory(preservedProposal.result_memory_id)?.status, 'active');
  assert.equal(
    repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] }).length,
    1,
    'Editing a defining member of a fixed-scope pending topic must retain the topic and enqueue bounded summary refresh.',
  );
  const generator = async request => {
    calls++;
    assert.match(request.input, /Corrected historical event/);
    return { output: { proposals: [] } };
  };
  const finished = await processPlannedConsolidationRuns({ repository, agentId, generator, maximumRuns: 10 });
  assert.equal(finished.selected, 1, 'A replacement for already started work continues from its recorded plan.');
  assert.equal(finished.results[0].runId, resumed.replacementRun.id);
  assert.equal(finished.results[0].status, 'no-proposals');
  assert.equal(calls, 3);
});

test('organization preserves an unaffected causal sibling when evidence changes while the model is running', async t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'cause', content: 'Because A, B. Because C, D.' });
  for (const id of ['a', 'b', 'c', 'd']) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id });
    repository.linkSource(id, source.id);
  }
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['a', 'b', 'c', 'd'] });
  const report = await runMemoryConsolidation({ repository, agentId, runId: plan.id, relationGenerator: async () => {
    repository.editMemoryManually({ agentId, memoryId: 'a', patch: { content: 'Corrected A.' } });
    return { output: { proposals: [['a', 'b'], ['c', 'd']].map(([fromMemoryId, toMemoryId]) => ({ relation: 'causes',
      fromMemoryId, toMemoryId, evidenceSourceIds: [source.id], rationale: source.content, confidence: 0.9 })) } };
  } });
  assert.equal(report.status, 'replanned');
  const pending = repository.listRelationProposals(agentId);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].from_memory_id, 'c');
  assert.deepEqual(report.run.relationProposalIds, [pending[0].id]);
  assert.equal(report.run.metadata.organizationProgress.parts[0].relations.rejected[0].category, 'stale-input');
});

test('retrospective attachments join old evidence to a topic already containing the trigger and preserve identity and dates', async t => {
  for (const language of ['zh', 'en']) {
    const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
    const repository = new MemoryRepository(database), agentId = 'owner';
    const content = language === 'zh' ? '林经常游泳和徒步，后来参加了一个徒步社团。'
      : 'Lin regularly swims and hikes, and later joined a hiking club.';
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'outdoor-life', content,
      speaker: 'Lin', occurredAt: '2026-10-21T08:00:00Z' });
    for (const [id, text, date] of [['incoming', language === 'zh' ? '林参加徒步社团。' : 'Lin joined a hiking club.', '2026-10-21'],
      ['historical', language === 'zh' ? '林经常游泳和徒步。' : 'Lin regularly swims and hikes.', '2026-10-20']]) {
      repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: text, subjectRole: 'user', subjectKey: 'Lin',
        eventDate: date, knownAt: `${date}T08:00:00Z` });
      repository.linkSource(id, source.id);
    }
    const topic = repository.upsertTopic({ agentId, title: language === 'zh' ? '林的户外活动' : "Lin's outdoor activities",
      content: language === 'zh' ? '林通过徒步社团参加户外活动。' : 'Lin takes part in outdoor activities through a hiking club.',
      subjectRole: 'user', subjectKey: 'Lin', actorRoles: [{ role: 'subject', actorRole: 'user', actorKey: 'Lin', isPrimary: true, confidence: 1 }] });
    repository.linkMemoryToTopic({ agentId, topicId: topic.id, memoryId: 'incoming' });
    repository.upsertEdge({ agentId, fromMemoryId: 'incoming', toMemoryId: 'historical', relation: 'associated_with', weight: 1, confidence: 1 });
    const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['incoming'] });
    const summary = language === 'zh' ? '林经常游泳和徒步，并通过徒步社团参与户外活动。'
      : 'Lin regularly swims and hikes, and joins outdoor activities through a hiking club.';
    let calls = 0;
    const native = createOpenAiCompatibleStructuredGenerator({ connection: { baseUrl: 'https://fixture.test/v1', apiKey: 'fixture',
      model: 'fixture' }, fetchImpl: async (_url, init) => {
      calls++; const wire = JSON.parse(init.body), material = JSON.parse(wire.messages[1].content);
      const older = material.historicalMaterial.memories.find(item => item.eventDate === '2026-10-20'), target = material.candidateContainers[0];
      assert.ok(target.memberIds.includes(material.memories[0].id));
      assert.deepEqual(material.selectionScope.attachments.targets, [{ targetMemoryId: target.id, memberIds: [older.id] }]);
      return Response.json({ model: 'fixture', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
          structure: { creations: [], attachments: [{ targetMemoryId: target.id, title: '', content: summary,
            memberIds: [older.id], confidence: 0.9 }] },
          relations: { proposals: [] },
        }) } }], usage: { prompt_tokens: 123, completion_tokens: 45 } });
    } });
    const generator = Object.assign(async request => {
      assertMemoryTaskRequest(request); const result = await native(request);
      validateMemoryTaskOutput(request, result.output); return result;
    }, { supportsCombinedConsolidation: true, measureRequest: native.measureRequest });
    const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
    assert.equal(result.status, 'completed', result.error); assert.equal(calls, 1);
    assert.equal(result.structure.proposed.length, 1); assert.deepEqual(result.structure.rejected, []);
    assert.equal(result.structure.proposed[0].memberIds.length, 1);
    assert.deepEqual(result.structure.proposed[0].memberIds, ['historical']);
    const saved = repository.getMemory(topic.id);
    assert.equal(saved.content, summary); assert.equal(saved.subject_key, 'Lin'); assert.equal(saved.subject_role, 'user');
    assert.equal(saved.event_date, null); assert.equal(repository.getMemory('historical').event_date, '2026-10-20');
    assert.deepEqual(repository.listMemoryRoles(topic.id).map(role => role.actor_key), ['Lin']);
    assert.equal(repository.getMemoryDetail(agentId, 'historical').sources[0].content, content);
    assert.deepEqual(repository.listTopicMembers({ agentId, topicId: topic.id }).map(member => member.id).sort(), ['historical', 'incoming']);
  }
});

test('proposal saturation preserves accepted work and resumes only unfinished comparisons', async t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'causal-history',
    content: '由于暴雨和道路封闭，参观被取消，聚会也被推迟。' });
  for (const [id, content] of [['new-cancel', '参观被取消。'], ['new-delay', '聚会被推迟。'], ['old-rain', '暴雨。'], ['old-road', '道路封闭。']]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content }); repository.linkSource(id, source.id);
  }
  for (const incoming of ['new-cancel', 'new-delay']) for (const old of ['old-rain', 'old-road']) repository.upsertEdge({
    agentId, fromMemoryId: incoming, toMemoryId: old, relation: 'associated_with', weight: 1, confidence: 1 });
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['new-cancel', 'new-delay'] });
  let structureCalls = 0, interrupted = false; const requests = [];
  const structureGenerator = async () => { structureCalls++; return { output: { proposals: [] } }; };
  const relationGenerator = async request => {
    requests.push(request.input);
    if (requests.length === 2) { interrupted = true; throw new Error('Temporary connection failure.'); }
    const input = JSON.parse(request.input), selected = input.retrospectiveContext;
    if (!selected) return { output: { proposals: [] } }; // The two cancellations do not cause each other.
    return { output: { proposals: selected.triggerMemoryIds.flatMap(incoming => selected.historicalMemoryIds.map(old => ({
      relation: 'causes', fromMemoryId: old, toMemoryId: incoming, evidenceSourceIds: [source.id],
      confidence: 0.95, rationale: '原话明确说明这两个原因导致了取消和推迟。' }))).slice(0, 2) } };
  };
  const run = () => runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator, relationGenerator,
    relationOptions: { maximumProposals: 2 } });
  assert.equal((await run()).status, 'retry-pending'); assert.equal(interrupted, true);
  assert.equal(repository.listRelationProposals(agentId).length, 2, 'Valid parent results must survive the later interruption.');
  const result = await run(); assert.equal(result.status, 'completed', result.error);
  assert.equal(structureCalls, 1, 'The completed structure task covers descendants and must not call the model again.');
  assert.equal(requests[1], requests[2]);
  assert.equal(result.run.relationProposalIds.length, 4);
  assert.deepEqual(new Set(repository.listRelationProposals(agentId).map(proposal => `${proposal.from_memory_id}:${proposal.to_memory_id}`)),
    new Set(['old-rain:new-cancel', 'old-road:new-cancel', 'old-rain:new-delay', 'old-road:new-delay']));
  assert.ok(result.run.metadata.organizationProgress.parts.some(part => part.status === 'partitioned'));
});

test('output truncation partitions the unfinished task while retaining the completed companion task', async t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'history', content: '前后的相关经历。' });
  for (const id of ['new-a', 'new-b', 'old-a', 'old-b']) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id }); repository.linkSource(id, source.id);
  }
  for (const incoming of ['new-a', 'new-b']) for (const old of ['old-a', 'old-b']) repository.upsertEdge({
    agentId, fromMemoryId: incoming, toMemoryId: old, relation: 'associated_with', weight: 1, confidence: 1 });
  const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['new-a', 'new-b'] });
  const completePairs = new Set(); let relationCalls = 0;
  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id,
    structureGenerator: async request => {
      const input = JSON.parse(request.input);
      if (input.memories.length > 2) throw Object.assign(new Error('Output exceeded model capacity.'), { code: 'MAX_TOKENS' });
      for (const incoming of input.retrospectiveContext.triggerMemoryIds) for (const old of input.retrospectiveContext.historicalMemoryIds) completePairs.add(`${incoming}:${old}`);
      return { output: { proposals: [] } };
    }, relationGenerator: async () => { relationCalls++; return { output: { proposals: [] } }; } });
  assert.equal(result.status, 'no-proposals', result.error); assert.equal(completePairs.size, 4);
  assert.equal(relationCalls, 1);
  assert.equal(result.run.metadata.organizationProgress.parts.filter(part => part.status === 'completed').length, 4);
});

test('an irreducible output limit retains its cause and lets independent later work complete without replay', async () => {
  for (const code of ['MAX_TOKENS', 'MEMORY_STRUCTURE_OUTPUT_FULL']) {
    const parts = [{ id: 'too-large', memoryIds: ['large'], status: 'pending' },
      { id: 'independent', memoryIds: ['small'], status: 'pending' }];
    const completed = [];
    const run = () => runBudgetedMemoryParts({ parts, prepare: part => part.memoryIds,
      execute: async part => {
        if (part.id === 'too-large') throw Object.assign(new Error('This single item exceeds the output capacity.'),
          { code, diagnostics: { maxOutputTokens: 17 } });
        completed.push(...part.memoryIds); return { status: 'completed' };
      }, checkpoint() {} });
    await run();
    assert.equal(parts[0].status, 'blocked'); assert.equal(parts[1].status, 'completed');
    assert.equal(blockedMemoryPartsError(parts, 'Remaining work requires review.').code, code);
    assert.equal(parts[0].providerDiagnostics.maxOutputTokens, 17);
    await run(); assert.deepEqual(completed, ['small']);
  }
});
