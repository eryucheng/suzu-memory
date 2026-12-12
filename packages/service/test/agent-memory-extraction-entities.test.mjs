import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLongTermExtractionInput, normalizeGeneratedLongTermExtraction } from '@suzu-memory/extraction';
import { agentId, candidate, directStateAnalysis, event, fixture, occurredAt, process, relationshipCandidate, requestPeople, scope } from './fixtures/agent-memory-extraction-helpers.mjs';

test('source search uses each utterance’s entity mentions while an event retains all its sources', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  const inspection = '我完成了服务器巡检。';
  const recovery = '同一次维护里，我把备份的 ＲＰＯ 定为十分钟。';
  memory.appendEventSources({ scope, events: [event(1, 'mio', 'Mio', inspection), event(2, 'mio', 'Mio', recovery)] });
  const base = {
    classification: { category: 'event' }, subject: { ref: 'P2' }, actors: [],
    reality: 'real', evidenceMode: 'explicit', temporalState: 'completed', revisionAction: 'add', time: null,
    confidence: 0.95, importance: 0.8,
  };
  const { result } = await process(memory, [
    { ...base, title: '确定备份恢复点目标', content: 'Mio 完成服务器巡检，并将备份的恢复点目标定为十分钟。',
      sourceRefs: ['M0001', 'M0002'], entityRefs: ['E1'] },
    { ...base, title: '完成服务器巡检', content: 'Mio 完成服务器巡检。',
      sourceRefs: ['M0001'], entityRefs: ['E2'], temporalState: 'unknown' },
  ], [
    { ref: 'E1', kind: 'concept', name: '恢复点目标', aliases: ['RPO'] },
    { ref: 'E2', kind: 'concept', name: '服务器巡检', aliases: [] },
  ]);
  const [saved, inspectionEvent] = result.candidateResults;
  assert.equal(saved.status, 'created');
  assert.equal(inspectionEvent.status, 'created');
  assert.equal(memory.getMemory(inspectionEvent.memoryId).memory.temporal_state, 'unknown');
  const archived = memory.listMemories({ kinds: ['utterance'] }).items;
  const inspectionId = archived.find(item => item.content === inspection).id;
  const recoveryId = archived.find(item => item.content === recovery).id;
  assert.deepEqual(memory.getMemory(inspectionId).entities.map(entity => entity.canonical_name), ['服务器巡检']);
  assert.deepEqual(memory.getMemory(recoveryId).entities.map(entity => entity.canonical_name), ['恢复点目标']);
  const detail = memory.getMemory(saved.memoryId);
  assert.ok(detail.entities.some(entity => entity.canonical_name === '恢复点目标'));
  assert.deepEqual(new Set(detail.sources.map(source => source.content)), new Set([inspection, recovery]));
  assert.deepEqual(new Set(detail.edges.filter(edge => edge.relation === 'supported_by').map(edge => edge.to_memory_id)),
    new Set([inspectionId, recoveryId]));
  const recall = await memory.search('恢复点目标', { sourceScope: scope, persistTrace: false, now: '2026-09-22T00:00:00Z' });
  assert.ok(recall.candidates.some(item => item.memoryId === recoveryId && item.routeMatches.some(route => route.route === 'lexical')));
  assert.ok(!recall.candidates.some(item => item.memoryId === inspectionId
    && item.routeMatches.some(route => ['lexical', 'bm25', 'entity'].includes(route.route))));
});

test('entity references survive semantic state materialization and source erasure removes derived names', async t => {
  const memory = fixture(t); t.after(() => memory.close());
  const marker = 'PRIVATE_ENTITY_ASTER';
  const knownAt = '2026-09-22T12:00:00.000Z';
  memory.appendEventSources({ scope, events: [
    { ...event(1, 'mio', 'Mio', `I plan to visit ${marker} with friend Liora from 2026-09-25 through 2026-09-27.`),
      knownAt: '2026-09-23T08:00:00.000Z' },
    { ...event(2, 'mio', 'Mio', 'The visit is confirmed.'), occurredAt: '2026-09-22T08:00:00.000Z', knownAt },
  ] });
  const entities = [{ ref: 'E1', kind: 'place', name: marker, aliases: ['PRIVATE_ALIAS_ASTER'] },
    { ref: 'E2', kind: 'person', name: 'Liora', aliases: [] }];
  const base = { title: marker, content: `Mio plans to visit ${marker} with Liora from 2026-09-25 through 2026-09-27.`,
    subject: { ref: 'P2' }, actors: [], entityRefs: ['E1', 'E2'], reality: 'real', evidenceMode: 'explicit',
    temporalState: 'current', revisionAction: 'add', time: { start: '2026-09-25T08:00:00Z', end: '2026-09-27T08:00:00Z' },
    confidence: 1, importance: 0.5, sourceRefs: ['M0001', 'M0002'] };
  const { result } = await process(memory, [{ ...base, classification: { category: 'plan', key: 'visit-aster', label: 'Visit Aster' } },
    { ...base, subject: { ref: 'E2' }, classification: { category: 'event' } }], entities);
  const requestId = result.candidateResults[0].stateAnalysisRequestId;
  assert.ok(requestId);
  memory.withRepository(repository => {
    const request = repository.getStateAnalysisRequest(agentId, requestId);
    const draft = repository.materializeStateAnalysisMemory(agentId, requestId);
    assert.deepEqual(new Set(repository.listMemoryEntities(draft.id).map(entity => entity.id)), new Set(request.metadata.entityIds));
    assert.equal(draft.known_at, knownAt);
    assert.equal(draft.event_start, '2026-09-25T08:00:00.000Z');
    assert.equal(draft.event_end, '2026-09-27T08:00:00.000Z');
  }, { sourceScope: scope });
  const maintained = await memory.runSemanticMaintenance({ processInputEvents: false, sourceScope: scope,
    generator: directStateAnalysis, structureGenerator: null });
  assert.equal(maintained.automaticStateAcceptance.accepted.length, 1);
  const plan = memory.listMemories({ kinds: ['plan'] }).items[0];
  assert.equal(plan.known_at, knownAt);
  assert.equal(plan.event_start, '2026-09-25T08:00:00.000Z');
  assert.equal(plan.event_end, '2026-09-27T08:00:00.000Z');
  assert.ok(memory.getMemory(plan.id).entities.some(entity => entity.canonical_name === marker));
  const cleared = { ...scope, clears: [{ spaceId: 'group-only', throughSequence: 2 }] };
  assert.equal(memory.eraseEventSources({ id: 'erase-entity-source', scope: cleared }).complete, true);
  memory.withRepository(repository => {
    assert.deepEqual(repository.findEntitiesByName({ agentId, name: marker }), []);
    assert.deepEqual(repository.findEntitiesByName({ agentId, name: 'PRIVATE_ALIAS_ASTER' }), []);
    assert.deepEqual(repository.findEntitiesByName({ agentId, name: 'Liora' }), []);
    assert.ok(repository.listActorEntityBindings(agentId).every(binding => binding.display_name !== 'Liora'));
  });
});


for (const revisionAction of ['add', 'correct']) test('pending ingestion review preserves person references on successful acceptance: ' + revisionAction, async t => {
  const memory = fixture(t); t.after(() => memory.close());
  const identity = { companionId: agentId, companionName: 'Suzu', primaryUserId: 'u', primaryUserName: 'Lin' };
  const built = buildLongTermExtractionInput({ identity, messages: [{ id: 'review-source', role: 'user', speaker: 'Lin',
    text: 'In the story, Lin visited the park with Mira.', worldId: 'story-park', worldFrame: 'fictional' }] });
  const entities = ['Mira', 'Lin'].map((name, index) => ({ ref: 'E' + (index + 1), kind: 'person', name, aliases: [],
    evidence: { sourceRef: 'M0001', quote: name } }));
  const row = normalizeGeneratedLongTermExtraction({ entities, memories: [{
    title: 'Park visit', content: 'Lin visited the park with Mira.', classification: { category: 'event' }, subject: { ref: 'E2' },
    actors: [{ role: 'participant', person: { ref: 'E1' }, confidence: 1 }], reality: 'fictional', evidenceMode: 'explicit',
    temporalState: revisionAction === 'correct' ? 'unknown' : 'historical', revisionAction,
    time: null, confidence: 1, importance: 0.5, sourceRefs: ['M0001'] }] }, built).memories[0];
  const decision = memory.withRepository(repository => {
    const source = repository.upsertSource({ agentId, sourceKind: 'test', externalId: 'review-source', content: built.messages[0].text,
      worldId: 'story-park', worldFrame: 'fictional' });
    return repository.recordIngestionDecision({ agentId, batchId: 'review-with-entity', candidateIndex: 0, decision: 'review', resultStatus: 'review',
      candidate: { ...row, metadata: { actorIdentity: { ...identity, participants: built.participants } } }, sourceIds: [source.id] });
  });
  memory.getReviewConsoleProposal('ingestion', decision.id);
  memory.withRepository(repository => assert.deepEqual(repository.findEntitiesByName({ agentId, name: 'Mira' }), [], 'Reading a review does not create entities.'));
  const entityState = () => memory.withRepository(repository => ({ entities: repository.listEntities(agentId),
    bindings: repository.listActorEntityBindings(agentId), names: repository.database.prepare('SELECT * FROM entity_names ORDER BY entity_id,name_key').all() }));
  const before = entityState();
  const accepted = memory.resolveHighLevelProposal('ingestion', decision.id, { action: 'accept' });
  if (revisionAction === 'correct') {
    assert.equal(accepted.resolution.status, 'needs-correction');
    assert.ok(accepted.resolution.reasons.includes('unknown-temporal-state'));
    assert.deepEqual(entityState(), before, 'An unsuccessful review leaves no new entities, aliases or actor bindings.');
    memory.withRepository(repository => assert.equal(repository.getIngestionDecision(agentId, decision.id).review_state, 'pending'));
    return;
  }
  assert.equal(accepted.resolution.status, 'accepted');
  const detail = memory.getMemory(accepted.resolution.memory.id);
  assert.equal(detail.memory.world_id, 'story-park');
  assert.equal(detail.memory.world_frame, 'fictional');
  const guest = detail.entities.find(entity => entity.canonical_name === 'Mira');
  assert.ok(guest);
  assert.equal(guest.metadata.world.world_id, 'story-park');
  assert.ok(detail.roles.some(role => role.role === 'participant' && role.actor_key === `entity:${guest.id}`));
  assert.ok(detail.personSpans.content.some(span => span.entity_id === guest.id));
});


test('review keeps mixed-world evidence pending until its scope is resolved', async t => {
  const memory = fixture(t); t.after(() => memory.close());
  memory.appendEventSources({ scope, events: [
    { ...event(1, 'mio', 'Mio', 'I saw a gate.'), world: { id: 'story-a', frame: 'fictional' } },
    { ...event(2, 'mio', 'Mio', 'I saw a gate again.'), world: { id: 'story-b', frame: 'fictional' } },
  ] });
  const { result } = await process(memory, [candidate({ title: 'The gate', content: 'Mio saw a gate twice.',
    reality: 'fictional', eventDate: '', sourceRefs: ['M0001', 'M0002'] })]);
  const review = result.candidateResults[0];
  assert.ok(review.reasons.includes('mixed-world-evidence-needs-resolution'));
  const outcome = memory.resolveHighLevelProposal('ingestion', review.ingestionDecisionId, { action: 'accept' });
  assert.equal(outcome.resolution.status, 'needs-correction');
  assert.equal(outcome.resolution.memory, null);
  assert.equal(outcome.resolution.decision.review_state, 'pending');
  assert.equal(memory.listMemories({ kinds: ['event'] }).items.length, 0);
});

for (const variant of ['alias', 'normalized-name']) test('source erasure retains the remaining supported entity name: ' + variant, async t => {
  const memory = fixture(t); t.after(() => memory.close());
  const secondText = variant === 'alias' ? '我再次参观了巴黎。' : 'I visited ＰＡＲＩＳ again.';
  memory.appendEventSources({ scope, events: [
    event(1, 'visitor', 'Lin', 'I visited Paris.', { spaceId: 'first-room' }),
    event(2, 'visitor', 'Lin', secondText, { spaceId: 'second-room' }),
  ] });
  const base = { title: 'Paris', content: 'Lin visited Paris.', classification: { category: 'event' }, subject: { ref: 'P2' },
    actors: [], entityRefs: ['E1'], reality: 'real', evidenceMode: 'explicit', temporalState: 'historical', revisionAction: 'add',
    time: null, confidence: 1, importance: 0.5, sourceRefs: ['M0001'] };
  const secondContent = variant === 'alias' ? 'Lin 再次参观了巴黎。' : 'Lin visited Paris again.';
  const { result } = await process(memory, [base, { ...base, content: secondContent, sourceRefs: ['M0002'] }],
    [{ ref: 'E1', kind: 'place', name: 'Paris', aliases: ['巴黎'] }]);
  assert.equal(result.memoriesStored, 2);
  const id = memory.getMemory(result.candidateResults[0].memoryId).entities.find(entity => entity.kind === 'place').id;
  const cleared = { ...scope, clears: [{ spaceId: 'first-room', throughSequence: 1 }] };
  assert.equal(memory.eraseEventSources({ id: 'clear-first-room', scope: cleared }).complete, true);
  const retained = memory.getMemory(result.candidateResults[1].memoryId);
  assert.equal(retained.memory.content, secondContent);
  const expectedName = variant === 'alias' ? '巴黎' : 'Paris';
  memory.withRepository(repository => {
    assert.equal(repository.getEntity(agentId, id).canonical_name, expectedName);
    assert.equal(repository.findEntitiesByName({ agentId, name: expectedName })[0].id, id);
  });
  assert.ok(retained.entities.some(entity => entity.id === id && entity.canonical_name === expectedName));
});

test('repeated mentions of the same third-party person across 5 batches reuse one entity row, merge aliases, and recall into people table', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  const eventBase = {
    actors: [], reality: 'real', evidenceMode: 'explicit', temporalState: 'completed',
    revisionAction: 'add', time: null, confidence: 0.95, importance: 0.6,
  };
  const zhaoEntities = () => memory.withRepository(repository =>
    repository.listEntities(agentId, { kind: 'person' }).filter(entity => entity.canonical_name === '赵总'));

  // Batch 1: unmaterialized state_analysis_request (open_loop) referencing E1: 赵总.
  memory.appendEventSources({ scope, events: [event(1, 'mio', 'Mio', '赵总让下周前发预算表。')] });
  const batch1 = await process(memory, [{
    ...eventBase, category: 'open_loop', title: '给赵总发预算表', content: '下周前需要给赵总发预算表。',
    subject: { ref: 'P2' }, entityRefs: ['E1'], temporalState: 'planned', revisionAction: null, sourceRefs: ['M0001'],
  }], [{ ref: 'E1', kind: 'person', name: '赵总', aliases: [], evidence: { sourceRef: 'M0001', quote: '赵总' } }]);
  assert.equal(batch1.result.stateAnalysisRequestsQueued, 1);
  assert.equal(zhaoEntities().length, 1);
  const zhaoId = zhaoEntities()[0].id;

  // Batch 2: event whose span stores generic placeholder '人物' (decoded via ⟦E1⟧ -> replaced span text) while still citing 赵总.
  memory.appendEventSources({ scope, events: [event(2, 'mio', 'Mio', '赵总批准了预算方案。')] });
  const batch2 = await process(memory, [{
    ...eventBase, category: 'event', title: '预算方案获批', content: '赵总批准了预算方案。',
    subject: { ref: 'E1' }, entityRefs: ['E1'], sourceRefs: ['M0001'],
  }], [{ ref: 'E1', kind: 'person', name: '赵总', aliases: [], evidence: { sourceRef: 'M0001', quote: '赵总' } }]);
  assert.equal(batch2.result.memoriesStored, 1);
  assert.equal(zhaoEntities().length, 1);
  assert.equal(zhaoEntities()[0].id, zhaoId);
  // Rewrite span surface text to '人物' to exercise listObservedPersonNames fallback in extraction-entity-hints.
  const batch2MemId = batch2.result.candidateResults[0].memoryId;
  memory.withRepository(repository => {
    repository.database.prepare("UPDATE memory_nodes SET content = '人物批准了预算方案。' WHERE id = ?").run(batch2MemId);
    repository.database.prepare("UPDATE memory_person_spans SET start_utf16 = 0, end_utf16 = 2 WHERE memory_id = ? AND field = 'content'").run(batch2MemId);
  });

  // Batch 3: extraction input should list 赵总 in people table without same-name candidates; model still re-declares E1: 赵总.
  memory.appendEventSources({ scope, events: [event(3, 'mio', 'Mio', '赵总安排了周五复盘。')] });
  const batch3 = await process(memory, [{
    ...eventBase, category: 'event', title: '周五复盘安排', content: '赵总安排了周五复盘。',
    subject: { ref: 'E1' }, entityRefs: ['E1'], sourceRefs: ['M0001'],
  }], [{ ref: 'E1', kind: 'person', name: '赵总', aliases: [], evidence: { sourceRef: 'M0001', quote: '赵总' } }]);
  const people3 = requestPeople(batch3.request.input);
  assert.ok(Object.values(people3).some(labels => labels.includes('赵总')), JSON.stringify(people3));
  assert.doesNotMatch(batch3.request.input, /【同名人物候选】/u);
  assert.equal(zhaoEntities().length, 1);
  assert.equal(zhaoEntities()[0].id, zhaoId);

  // Batch 4: model declares E1: 赵总 with new alias '老赵' -> reuses same row and merges alias.
  memory.appendEventSources({ scope, events: [event(4, 'mio', 'Mio', '赵总（大家也叫老赵）发来了会议纪要。')] });
  await process(memory, [{
    ...eventBase, category: 'event', title: '收到会议纪要', content: '赵总发来了会议纪要。',
    subject: { ref: 'E1' }, entityRefs: ['E1'], sourceRefs: ['M0001'],
  }], [{ ref: 'E1', kind: 'person', name: '赵总', aliases: ['老赵'], evidence: { sourceRef: 'M0001', quote: '赵总' } }]);
  assert.equal(zhaoEntities().length, 1);
  assert.equal(zhaoEntities()[0].id, zhaoId);
  assert.ok(zhaoEntities()[0].aliases.includes('老赵'), JSON.stringify(zhaoEntities()[0].aliases));

  // Batch 5: two messages in the same batch declaring E1: 赵总 and E2: 赵总 across separate candidates.
  memory.appendEventSources({ scope, events: [
    event(5, 'mio', 'Mio', '赵总上午审核了设计稿。'),
    event(6, 'mio', 'Mio', '赵总下午确认了排期。'),
  ] });
  const batch5 = await process(memory, [
    { ...eventBase, category: 'event', title: '审核设计稿', content: '赵总上午审核了设计稿。',
      subject: { ref: 'E1' }, entityRefs: ['E1'], sourceRefs: ['M0001'] },
    { ...eventBase, category: 'event', title: '确认排期', content: '赵总下午确认了排期。',
      subject: { ref: 'E2' }, entityRefs: ['E2'], sourceRefs: ['M0002'] },
  ], [
    { ref: 'E1', kind: 'person', name: '赵总', aliases: [], evidence: { sourceRef: 'M0001', quote: '赵总' } },
    { ref: 'E2', kind: 'person', name: '赵总', aliases: [], evidence: { sourceRef: 'M0002', quote: '赵总' } },
  ]);
  assert.equal(batch5.result.memoriesStored, 2);
  assert.equal(zhaoEntities().length, 1);
  assert.equal(zhaoEntities()[0].id, zhaoId);

  memory.withRepository(repository => {
    const allEntityIds = new Set(repository.listEntities(agentId).map(entity => entity.id));
    const spans = repository.database.prepare('SELECT entity_id FROM memory_person_spans WHERE agent_id = ?').all(agentId);
    assert.ok(spans.length > 0);
    assert.ok(spans.every(span => allEntityIds.has(span.entity_id)));
    const zhaoSpans = spans.filter(span => span.entity_id === zhaoId);
    assert.ok(zhaoSpans.length >= 4);
    const bindings = repository.listActorEntityBindings(agentId).filter(binding => binding.display_name === '赵总');
    assert.ok(bindings.every(binding => binding.entity_id === zhaoId));
  });
});

test('reusing an existing person entity remaps relationshipJudgment valuePersonSpans and scopePersonSpans end-to-end', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());

  // Batch 1: create unmaterialized 赵总 so Batch 2 exercises repository-level reuse + span remapping.
  memory.appendEventSources({ scope, events: [event(1, 'mio', 'Mio', '赵总今天开了项目会。')] });
  await process(memory, [{
    category: 'open_loop', title: '跟进赵总项目会', content: '需要跟进赵总今天开的项目会。',
    subject: { ref: 'P2' }, actors: [], entityRefs: ['E1'], reality: 'real', evidenceMode: 'explicit',
    temporalState: 'planned', revisionAction: null, time: null, confidence: 0.95, importance: 0.6, sourceRefs: ['M0001'],
  }], [{ ref: 'E1', kind: 'person', name: '赵总', aliases: [], evidence: { sourceRef: 'M0001', quote: '赵总' } }]);
  const existingZhaoId = memory.withRepository(repository =>
    repository.listEntities(agentId, { kind: 'person' }).find(entity => entity.canonical_name === '赵总').id);
  assert.ok(existingZhaoId);

  // Batch 2: re-declare E1: 赵总 and E2: 老周 with relationshipJudgment referencing ⟦E1⟧ in value and scope.
  memory.appendEventSources({ scope, events: [event(2, 'mio', 'Mio', '我和老周是赵总项目组里协助赵总的同事。')] });
  const batch2 = await process(memory, [{
    category: 'relationship', title: 'Mio与赵总的关系', content: '⟦P2⟧和老周在赵总项目组里是协助赵总的同事。',
    subject: { ref: 'P2' }, actors: [], entityRefs: ['E1', 'E2'],
    target: {
      counterpart: { ref: 'E1' }, dimension: 'other',
      judgment: {
        matchRef: '', link: 'none', change: 'start', verdict: 'assertion', basis: 'self_report',
        stance: 'affirm', direction: 'holder_to_counterpart', duration: 'ongoing',
        value: '协助⟦E1⟧的同事', scope: '⟦E1⟧项目组', namingType: 'none', samePerson: null,
      },
    },
    reality: 'real', evidenceMode: 'explicit', temporalState: 'current', revisionAction: null,
    time: null, confidence: 0.95, importance: 0.7, sourceRefs: ['M0001'],
  }], [
    { ref: 'E1', kind: 'person', name: '赵总', aliases: [], evidence: { sourceRef: 'M0001', quote: '赵总' } },
    { ref: 'E2', kind: 'person', name: '老周', aliases: [], evidence: { sourceRef: 'M0001', quote: '老周' } },
  ]);
  const relRequestId = batch2.result.candidateResults[0].stateAnalysisRequestId;
  assert.ok(relRequestId);

  memory.withRepository(repository => {
    const zhaoRows = repository.listEntities(agentId, { kind: 'person' }).filter(entity => entity.canonical_name === '赵总');
    assert.equal(zhaoRows.length, 1);
    assert.equal(zhaoRows[0].id, existingZhaoId);
    const req = repository.getStateAnalysisRequest(agentId, relRequestId);
    assert.equal(req.targetSpec.counterpartEntityId, existingZhaoId);
    const judgment = req.metadata.relationshipJudgment;
    assert.ok(judgment.valuePersonSpans?.length > 0);
    assert.ok(judgment.scopePersonSpans?.length > 0);
    assert.ok(judgment.valuePersonSpans.every(span => span.entity_id === existingZhaoId));
    assert.ok(judgment.scopePersonSpans.every(span => span.entity_id === existingZhaoId));
  });

  const maintained = await memory.runSemanticMaintenance({
    processInputEvents: false,
    sourceScope: scope,
    generator: directStateAnalysis,
    structureGenerator: null,
  });
  const relMemories = memory.listMemories({ kinds: ['relationship'] }).items;
  assert.equal(relMemories.length, 1, JSON.stringify(maintained.stateAnalysis.results));
  const detail = memory.getMemory(relMemories[0].id);
  const view = detail.memory.metadata.reportedStateDraft.relationshipView;
  assert.ok(view.labelPersonSpans?.length > 0);
  assert.ok(view.scopePersonSpans?.length > 0);
  assert.ok(view.labelPersonSpans.every(span => span.entity_id === existingZhaoId));
  assert.ok(view.scopePersonSpans.every(span => span.entity_id === existingZhaoId));
});

test('explicit namesakes, cross-world entities, host participants, and kinship labels never falsely merge', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  const eventBase = {
    category: 'event', actors: [], evidenceMode: 'explicit', temporalState: 'completed',
    revisionAction: 'add', time: null, confidence: 0.95, importance: 0.6, sourceRefs: ['M0001'],
  };

  // Real-world 赵总 vs fictional-world 赵总 stay separate.
  memory.appendEventSources({ scope, events: [event(1, 'mio', 'Mio', '赵总今天开会了。')] });
  await process(memory, [{
    ...eventBase, title: '现实赵总开会', content: '赵总今天开会了。', subject: { ref: 'E1' }, entityRefs: ['E1'], reality: 'real',
  }], [{ ref: 'E1', kind: 'person', name: '赵总', aliases: [], evidence: { sourceRef: 'M0001', quote: '赵总' } }]);

  memory.appendEventSources({ scope, events: [{ ...event(2, 'mio', 'Mio', '故事里的赵总登上了飞船。'), world: { id: 'novel-1', frame: 'fictional' } }] });
  await process(memory, [{
    ...eventBase, title: '故事赵总登船', content: '赵总登上了飞船。', subject: { ref: 'E1' }, entityRefs: ['E1'], reality: 'fictional',
  }], [{ ref: 'E1', kind: 'person', name: '赵总', aliases: [], evidence: { sourceRef: 'M0001', quote: '赵总' } }]);

  memory.withRepository(repository => {
    const zhaoRows = repository.listEntities(agentId, { kind: 'person' }).filter(entity => entity.canonical_name === '赵总');
    assert.equal(zhaoRows.length, 2);
  });

  // Two distinct speakers' "我妈" stay separate (bare kinship is ineligible for reuse).
  memory.appendEventSources({ scope, events: [event(3, 'mio', 'Mio', '我妈今天买了苹果。')] });
  await process(memory, [{
    ...eventBase, title: '买苹果', content: '我妈今天买了苹果。', subject: { ref: 'E1' }, entityRefs: ['E1'], reality: 'real',
  }], [{ ref: 'E1', kind: 'person', name: '我妈', aliases: [], evidence: { sourceRef: 'M0001', quote: '我妈' } }]);
  memory.appendEventSources({ scope, events: [event(4, 'other-speaker', 'Kira', '我妈今天煮了面。')] });
  await process(memory, [{
    ...eventBase, title: '煮面', content: '我妈今天煮了面。', subject: { ref: 'E1' }, entityRefs: ['E1'], reality: 'real',
  }], [{ ref: 'E1', kind: 'person', name: '我妈', aliases: [], evidence: { sourceRef: 'M0001', quote: '我妈' } }]);

  memory.withRepository(repository => {
    const momRows = repository.listEntities(agentId, { kind: 'person' }).filter(entity => entity.canonical_name === '我妈');
    assert.equal(momRows.length, 2);
  });
});

test('unresolved-person-* state and event candidates reuse existing named person entity across batches without splitting', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  const suheEntities = () => memory.withRepository(repository =>
    repository.listEntities(agentId, { kind: 'person' }).filter(entity => entity.canonical_name === '苏禾'));

  // Batch 1: E1 declares 苏禾 on an unmaterialized state request (relationship) — no semantic memory materialized yet.
  memory.appendEventSources({ scope, events: [event(1, 'mio', 'Mio', '苏禾是我最好的闺蜜。')] });
  const batch1 = await process(memory, [{
    category: 'relationship',
    title: 'Mio与苏禾的关系',
    content: '苏禾是⟦P2⟧最好的闺蜜。',
    subject: { ref: 'P2' },
    actors: [],
    target: { counterpart: { ref: 'E1' }, dimension: 'closeness' },
    entityRefs: ['E1'],
    reality: 'real',
    evidenceMode: 'explicit',
    temporalState: 'current',
    revisionAction: null,
    time: null,
    confidence: 0.95,
    importance: 0.7,
    sourceRefs: ['M0001'],
  }], [{ ref: 'E1', kind: 'person', name: '苏禾', aliases: [], evidence: { sourceRef: 'M0001', quote: '苏禾' } }]);
  assert.ok(batch1.result.candidateResults[0].stateAnalysisRequestId);
  assert.equal(suheEntities().length, 1);
  const suheId = suheEntities()[0].id;

  // Batch 2: relationship state candidate refers to literal { name: '苏禾' } (unresolved-person-*) as target.counterpart.
  memory.appendEventSources({ scope, events: [event(2, 'mio', 'Mio', '我和苏禾每天都会互相分享日常。')] });
  const batch2 = await process(memory, [{
    category: 'relationship',
    title: 'Mio与苏禾每日分享日常',
    content: '⟦P2⟧和苏禾每天都会互相分享日常。',
    subject: { ref: 'P2' },
    actors: [],
    target: { counterpart: { name: '苏禾' }, dimension: 'trust' },
    entityRefs: [],
    reality: 'real',
    evidenceMode: 'explicit',
    temporalState: 'current',
    revisionAction: null,
    time: null,
    confidence: 0.9,
    importance: 0.6,
    sourceRefs: ['M0001'],
  }], []);
  assert.ok(batch2.result.candidateResults[0].stateAnalysisRequestId);
  assert.equal(suheEntities().length, 1);
  assert.equal(suheEntities()[0].id, suheId);

  // Batch 3: habit state candidate refers to literal { name: '苏禾' } as subject (distinct unresolved-person-* hash).
  memory.appendEventSources({ scope, events: [event(3, 'mio', 'Mio', '苏禾每天早上都会泡一杯拿铁。')] });
  const batch3 = await process(memory, [{
    category: 'habit',
    key: 'morning-latte',
    label: '早起泡拿铁',
    title: '苏禾早起泡拿铁',
    content: '苏禾每天早上都会泡一杯拿铁。',
    subject: { name: '苏禾' },
    actors: [],
    entityRefs: [],
    reality: 'real',
    evidenceMode: 'explicit',
    temporalState: 'current',
    revisionAction: null,
    time: null,
    confidence: 0.9,
    importance: 0.6,
    sourceRefs: ['M0001'],
  }], []);
  assert.ok(batch3.result.candidateResults[0].stateAnalysisRequestId);
  assert.equal(suheEntities().length, 1);
  assert.equal(suheEntities()[0].id, suheId);

  // Batch 4: event candidate refers to literal { name: '苏禾' } as subject (another unresolved-person-* hash).
  memory.appendEventSources({ scope, events: [event(4, 'mio', 'Mio', '苏禾昨天买了新相机。')] });
  const batch4 = await process(memory, [{
    category: 'event',
    title: '苏禾买新相机',
    content: '苏禾昨天买了新相机。',
    subject: { name: '苏禾' },
    actors: [],
    entityRefs: [],
    reality: 'real',
    evidenceMode: 'explicit',
    temporalState: 'completed',
    revisionAction: 'add',
    time: null,
    confidence: 0.9,
    importance: 0.6,
    sourceRefs: ['M0001'],
  }], []);
  assert.equal(batch4.result.memoriesStored, 1);
  assert.equal(suheEntities().length, 1);
  assert.equal(suheEntities()[0].id, suheId);

  // Batch 5: E1 declares 苏禾 again — must reuse the single entity without hitting ambiguous and creating a new row.
  memory.appendEventSources({ scope, events: [event(5, 'mio', 'Mio', '苏禾周末约我去拍照。')] });
  const batch5 = await process(memory, [{
    category: 'event',
    title: '苏禾约去拍照',
    content: '苏禾周末约⟦P2⟧去拍照。',
    subject: { ref: 'E1' },
    actors: [],
    entityRefs: ['E1'],
    reality: 'real',
    evidenceMode: 'explicit',
    temporalState: 'planned',
    revisionAction: 'add',
    time: null,
    confidence: 0.9,
    importance: 0.6,
    sourceRefs: ['M0001'],
  }], [{ ref: 'E1', kind: 'person', name: '苏禾', aliases: [], evidence: { sourceRef: 'M0001', quote: '苏禾' } }]);
  assert.equal(batch5.result.memoriesStored, 1);
  assert.equal(suheEntities().length, 1);
  assert.equal(suheEntities()[0].id, suheId);

  // Check actor_entity_bindings: all unresolved-person-* bindings for 苏禾 point to the single entity_id.
  memory.withRepository(repository => {
    const unresolvedBindings = repository.listActorEntityBindings(agentId, { actorRole: 'other' })
      .filter(binding => binding.display_name === '苏禾' && binding.actor_key.startsWith('unresolved-person-'));
    assert.ok(unresolvedBindings.length >= 3, `expected >= 3 unresolved-person bindings, got ${unresolvedBindings.length}`);
    assert.ok(unresolvedBindings.every(binding => binding.entity_id === suheId));
    const req2 = repository.getStateAnalysisRequest(agentId, batch2.result.candidateResults[0].stateAnalysisRequestId);
    assert.equal(req2.targetSpec.counterpartEntityId, suheId);
  });

  // Downstream semantic maintenance materializes queued state requests cleanly against the single 苏禾 entity.
  const maintained = await memory.runSemanticMaintenance({
    processInputEvents: false,
    sourceScope: scope,
    generator: directStateAnalysis,
    structureGenerator: null,
  });
  assert.equal(maintained.stateAnalysis.status, 'completed');
  assert.equal(suheEntities().length, 1);
  assert.equal(suheEntities()[0].id, suheId);
  const relMemories = memory.listMemories({ kinds: ['relationship'] }).items;
  assert.equal(relMemories.length, 2, JSON.stringify(maintained.stateAnalysis.results));
  for (const rel of relMemories) {
    const detail = memory.getMemory(rel.id);
    assert.equal(detail.memory.metadata.reportedStateDraft.counterpart.entityId, suheId);
    assert.ok(detail.entities.some(entity => entity.id === suheId));
  }
  const req3 = memory.withRepository(repository =>
    repository.getStateAnalysisRequest(agentId, batch3.result.candidateResults[0].stateAnalysisRequestId));
  assert.ok(req3.metadata.entityIds.includes(suheId));
});
