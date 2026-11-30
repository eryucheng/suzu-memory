import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { buildPreferenceEvidenceSnapshot, rankEventContinuityCandidates } from '@suzu-memory/analysis';
import { planMemoryConsolidation, runMemoryConsolidation } from '@suzu-memory/structurer';
import { processStateAnalysisRequest } from '../../analysis/src/state-analysis-request-service.mjs';
import { stateJudgmentFixture } from '../../analysis/test/state-judgment-fixture.mjs';
import { createMemorySearchSession, createMemoryService } from '../src/index.mjs';

const agentId = 'suzu';
const actor = { kind: 'local-user', id: 'lin', name: 'Lin' };
const owner = 'deepseek-harness';
const scope = eventUpperBound => ({ owner, agentId, eventUpperBound, clears: [] });
const now = '2026-09-23T12:00:00.000Z';
const queryPerspective = { speakerRole: 'agent', speakerKey: agentId, speakerNames: ['Suzu'],
  addresseeRole: 'user', addresseeKey: actor.id, addresseeNames: [actor.name] };

function fixture() {
  const dataRoot = createTestDirectory(path.join(os.tmpdir(), 'suzu-worlds-'));
  return closeAfterTests(createMemoryService({ dataRoot, agentId,
    defaults: { primaryUserId: actor.id, userName: actor.name, memoryOwner: 'Suzu' } }));
}

function message(index, text, world) {
  return { occurredAt: '2026-09-21T08:' + String(index).padStart(2, '0') + ':00.000Z', content: { text },
    ...(world && { world }), source: { version: 1, owner, recipientAgentId: agentId,
      eventId: 'source-' + index, commitSequence: index, spaceId: 'conversation', eventType: 'user/message',
      sender: actor, topology: { kind: 'direct-user-agent-dm', participants: [
        { kind: 'local-user', id: actor.id }, { kind: 'agent', id: agentId },
      ] } } };
}

function draft(title, content, reality, subject = { name: actor.name }) {
  return { title, content, reality, subject, actors: [], classification: { category: 'event' }, evidenceMode: 'explicit',
    temporalState: 'historical', revisionAction: 'add', time: null, confidence: 0.98, importance: 0.8, evidence: ['M0001'] };
}

async function archive(memory, index, text, memories, { world, entities, inspect } = {}) {
  memory.appendEventSources({ scope: scope(index), events: [message(index, text, world)] });
  const result = await memory.processPendingEvents({ sourceScope: scope(index), generator: async request => {
    assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
    inspect?.(request);
    return { output: { memories, ...(entities && { entities }) } };
  } });
  assert.equal(result.messagesArchived, 1);
  assert.equal(result.generationDiagnostics.repaired, false);
  return result;
}

function searchSession(memory, upperBound) {
  return createMemorySearchSession({ memory, maximumSearches: Infinity, maximumContextMemories: 10,
    maximumContextChars: memory.defaults.retrieval.maximumContextChars,
    searchOptions: { sourceScope: scope(upperBound), queryPerspective, now } });
}

test('real chat keeps its raw world while narrated worlds stay recallable through the DSH search defaults', async t => {
  const memory = fixture();
  const original = '我看了铜制日晷。《盐湖书》里的白鹭使者打开了沉星观测台。';
  const entities = [{ ref: 'E1', kind: 'person', name: '白鹭使者', aliases: ['白鹭'],
    evidence: { sourceRef: 'M0001', quote: '白鹭使者' } }];
  const mixed = await archive(memory, 1, original, [
    draft('铜制日晷', 'Lin 看了铜制日晷。', 'real'),
    draft('沉星观测台', '白鹭使者打开了沉星观测台。', 'fictional', { ref: 'E1' }),
  ], { entities, world: { id: 'conversation', frame: 'relational' } });
  assert.equal(mixed.memoriesStored, 2, JSON.stringify(mixed.candidateResults));
  const [realId, fictionId] = mixed.candidateResults.map(row => row.memoryId);
  const continuation = [];
  const follow = await archive(memory, 2, '白鹭在台阶下取走了青砂罗盘。', continuation, { inspect(request) {
    const hints = request.modelInput.match(/【已知实体】\r?\n([^\r\n]+)/u);
    assert.ok(JSON.parse(hints[1]).some(hint => hint.name === '白鹭' && hint.reality === 'fictional'));
    const table = JSON.parse(request.modelInput.match(/【人物表】\r?\n([^\r\n]+)/u)[1]);
    const matched = Object.entries(table.people).filter(([, labels]) => labels.includes('白鹭')
      && labels.includes('fictional/conversation/fictional'));
    assert.equal(matched.length, 1, JSON.stringify(table));
    const [[ref]] = matched;
    continuation.push(draft('青砂罗盘', '⟦' + ref + '⟧取走了青砂罗盘。', 'fictional', { ref }));
  } });
  const followedId = follow.candidateResults[0].memoryId;
  assert.equal(memory.getMemory(followedId).memory.subject_key, memory.getMemory(fictionId).memory.subject_key);
  const scenarios = [
    ['dream', 'fictional', 'dream', '象牙雪船'],
    ['roleplay', 'roleplay', 'fictional', '黑曜日冕'],
    ['hypothetical', 'hypothetical', 'hypothetical', '天鹅灯塔'],
  ];
  const session = searchSession(memory, 5);
  t.after(() => session.close());
  for (const [index, [reality, storedReality, frame, keyword]] of scenarios.entries()) {
    const prefix = reality === 'dream' ? '我梦见' : reality === 'roleplay' ? '刚才在扮演故事人物，我说' : '假如我去了';
    const result = await archive(memory, index + 3, prefix + keyword + '在风暴中突然熄灭。', [
      draft(keyword, 'Lin 目睹' + keyword + '在风暴中熄灭。', reality),
    ]);
    const { memoryId } = result.candidateResults[0];
    const stored = memory.getMemory(memoryId).memory;
    assert.deepEqual([stored.reality, stored.world_frame, stored.world_id], [storedReality, frame, 'conversation']);
    const search = await session.execute({ query: keyword, limit: 5 });
    assert.ok(search.memoryIds.includes(memoryId), search.text);
    assert.equal(search.status, 'ready');
  }
  const real = memory.getMemory(realId).memory, fiction = memory.getMemory(fictionId).memory;
  assert.deepEqual([real.reality, real.world_frame], ['real', 'relational']);
  assert.deepEqual([fiction.reality, fiction.world_frame], ['fictional', 'fictional']);
  const raw = memory.listMemories({ kinds: ['utterance'], limit: 20 }).items.find(row => row.content === original);
  assert.deepEqual([raw.reality, raw.world_id, raw.world_frame], ['real', 'conversation', 'relational']);
  const searched = await memory.search('沉星观测台', { sourceScope: scope(5), queryPerspective, now, persistTrace: false });
  assert.ok(searched.records.some(record => record.memoryId === fictionId), searched.context);
  const realOnly = await memory.search('沉星观测台', { sourceScope: scope(5), queryPerspective, now, persistTrace: false,
    world: { id: 'conversation', frame: 'relational' } });
  assert.ok(!realOnly.records.some(record => record.memoryId === fictionId));
  const rankings = memory.withRepository(repository => ({
    fictional: rankEventContinuityCandidates({ repository, agentId, memoryIds: [followedId] }),
    real: rankEventContinuityCandidates({ repository, agentId, memoryIds: [realId], earlierMemoryIds: [fictionId, followedId] }),
  }), { sourceScope: scope(5) });
  assert.ok(rankings.fictional.candidateIds.includes(fictionId));
  assert.ok(!rankings.fictional.candidateIds.includes(realId));
  assert.ok(!rankings.real.candidateIds.some(id => [fictionId, followedId].includes(id)));
});

test('state judgment compares and writes preferences inside their described world', async () => {
  const memory = fixture();
  const label = 'Jasmine black tea';
  const cases = [
    ['real', undefined, 'I like jasmine black tea in everyday life.', 'affirm', 'unknown', 'conversation'],
    ['fictional', undefined, 'In the Sunken Observatory story I dislike jasmine black tea.', 'deny', 'fictional', 'conversation'],
    ['fictional', { id: 'other-novel', frame: 'fictional' }, 'In my other novel I like jasmine black tea.', 'affirm', 'fictional', 'other-novel'],
    ['fictional', undefined, 'Back in the Sunken Observatory story I still dislike jasmine black tea.', 'deny', 'fictional', 'conversation'],
  ];
  const applied = [];
  const evidenceIds = [];
  for (const [index, [reality, world, text, stance, frame, id]] of cases.entries()) {
    const sequence = index + 1;
    const extracted = await archive(memory, sequence, text, [{ ...draft(label, text, reality),
      classification: { category: 'preference', key: 'jasmine-black-tea', label }, temporalState: 'current' },
    draft('Tea statement', text, reality)], { world });
    assert.equal(extracted.stateAnalysisRequestsQueued, 1, JSON.stringify(extracted.candidateResults));
    evidenceIds.push(extracted.candidateResults[1].memoryId);
    const result = await memory.runMaintenance({ lane: 'semantic', processInputEvents: false, sourceScope: scope(sequence),
      generator: async request => stateJudgmentFixture(request, (task, input) => {
        assert.deepEqual(input.world, { reality, worldId: id, worldFrame: frame });
        assert.equal(task.candidateIds.length, index === 3 ? 1 : 0);
        assert.ok(input.candidates.every(candidate => candidate.anchor.worldFrame === frame));
        const matchRef = task.candidateIds[0] || '';
        return { matchRef, row: { value: label, stance },
          links: matchRef ? [{ from: task.memoryIds[0], to: matchRef, relation: 'supports', overlap: 'exact' }] : [] };
      }) });
    assert.equal(result.status, 'completed', JSON.stringify(result.failures));
    const analysis = result.semantic.stateAnalysis.results[0];
    const proposal = analysis.proposal;
    assert.ok(proposal?.resultMemoryId, analysis.reason || analysis.status);
    if (index === 3) assert.equal(proposal.previousMemoryId, applied[1]);
    const saved = memory.getMemory(proposal.resultMemoryId).memory;
    assert.deepEqual([saved.reality, saved.world_frame, saved.world_id, saved.status], [reality, frame, id, 'active']);
    applied.push(saved.id);
  }
  const snapshot = world => memory.withRepository(repository => buildPreferenceEvidenceSnapshot({
    repository, agentId, memoryIds: evidenceIds,
    subjectRole: 'user', subjectKey: actor.id, canonicalKey: 'jasmine-black-tea', world,
  }), { sourceScope: scope(4) });
  assert.deepEqual(snapshot().memories.map(row => row.id), [evidenceIds[0]]);
  const fiction = snapshot({ reality: 'fictional', worldId: 'conversation', worldFrame: 'fictional' });
  assert.deepEqual(fiction.memories.map(row => row.id), [evidenceIds[1], evidenceIds[3]]);
  assert.ok(fiction.sourceRecords.every(source => /Sunken Observatory/u.test(source.content)));
  assert.deepEqual(snapshot({ reality: 'fictional', worldId: 'other-novel', worldFrame: 'fictional' }).memories.map(row => row.id),
    [evidenceIds[2]]);
});

test('withdrawing a dream preference preserves real preferences from the same speech and blocks dream replay', async () => {
  const memory = fixture();
  const label = '茉莉花茶';
  const text = '现实里我喜欢茉莉花茶；昨晚梦里我也喜欢它，还告诉茶馆老板我喜欢这种茶。';
  const extracted = await archive(memory, 1, text, [
    ['dream', 'jasmine-dream', '梦里 Lin 喜欢茉莉花茶。'],
    ['real', 'jasmine-real', '现实里 Lin 喜欢茉莉花茶。'],
    ['dream', 'jasmine-dream-repeat', '梦里 Lin 告诉茶馆老板，自己喜欢茉莉花茶。'],
  ].map(([reality, key, content]) => ({ ...draft(label, content, reality),
    classification: { category: 'preference', key, label }, temporalState: 'current' })),
  { world: { id: 'conversation', frame: 'relational' } });
  assert.equal(extracted.stateAnalysisRequestsQueued, 3, JSON.stringify(extracted.candidateResults));
  const requests = memory.withRepository(repository => repository.listStateAnalysisRequests(agentId, { statuses: ['pending'] }))
    .sort((left, right) => left.candidate_index - right.candidate_index);
  assert.equal(requests[0].sourceIds.length, 1);
  assert.ok(requests.every(request => request.target_label === label && request.sourceIds[0] === requests[0].sourceIds[0]));
  const process = ({ id }) => memory.withRepository(repository => processStateAnalysisRequest({ repository, agentId, requestId: id,
    generator: async request => stateJudgmentFixture(request, () => ({ row: { value: label, stance: 'affirm' } })),
  }), { sourceScope: scope(1) });
  const initial = await process(requests[0]);
  const dreamId = initial.proposal?.resultMemoryId;
  assert.ok(dreamId, initial.reason);
  assert.equal(memory.getMemory(dreamId).memory.world_frame, 'dream');
  memory.resolveHighLevelProposal('reported-state', initial.proposal.id, { action: 'dismiss' });
  assert.equal(memory.getMemory(dreamId).memory.status, 'deleted');
  const real = await process(requests[1]);
  const realId = real.proposal?.resultMemoryId;
  assert.ok(realId, real.reason);
  assert.deepEqual([memory.getMemory(realId).memory.reality, memory.getMemory(realId).memory.status], ['real', 'active']);
  const repeated = await process(requests[2]);
  assert.equal(repeated.reason, 'reported-preference-evidence-withdrawn');
  assert.equal(repeated.proposal, null);
  const recalled = await memory.search(label, { sourceScope: scope(1), queryPerspective, now, persistTrace: false });
  assert.ok(recalled.records.some(record => record.memoryId === realId), recalled.context);
  assert.ok(!recalled.records.some(record => record.memoryId === dreamId));
});

test('a non-real state observation retains its described world on derived evidence', async () => {
  const memory = fixture();
  const text = '梦里有六种茶，我选了银芽茶。';
  const extracted = await archive(memory, 1, text, [{ ...draft('银芽茶', text, 'dream'),
    classification: { category: 'preference', key: 'silver-tip-tea', label: '银芽茶' },
    evidenceMode: 'inferred', temporalState: 'current' }]);
  assert.equal(extracted.stateAnalysisRequestsQueued, 1);
  const result = await memory.runMaintenance({ lane: 'semantic', processInputEvents: false, sourceScope: scope(1),
    generator: async request => stateJudgmentFixture(request, () => ({ row: {
      verdict: 'evidence', basis: 'choice', signal: 'active_choice', value: '银芽茶',
    } })) });
  assert.equal(result.status, 'completed');
  const analysis = result.semantic.stateAnalysis.results[0];
  assert.equal(analysis.status, 'completed-without-proposal', analysis.reason);
  const [observation] = analysis.evaluation.observations;
  assert.deepEqual(observation.world, { reality: 'fictional', worldId: 'conversation', worldFrame: 'dream' });
  const evidence = memory.listMemories({ kinds: ['fact'], statuses: ['active'] }).items
    .find(row => row.metadata.preferenceEvidence?.observationId === observation.id);
  assert.ok(evidence);
  assert.deepEqual([evidence.reality, evidence.world_id, evidence.world_frame], ['fictional', 'conversation', 'dream']);
});

test('maintenance associates compatible containers and removes paths after membership, summary and source changes', async t => {
  const memory = fixture();
  const material = [
    ['Beacon gear was installed at the wharf.', 'real', { id: 'port-operations', frame: 'physical' }],
    ['Beacon gear passed the afternoon radio check.', 'real', { id: 'port-operations', frame: 'physical' }],
    ['Dispatch logs record a night crew handoff.', 'real'],
    ['Dispatch logs describe the pilot handoff.', 'real'],
    ['In the novel the relay opened the harbor gates.', 'fictional'],
    ['In the novel the couriers left the harbor.', 'fictional'],
  ];
  const leaves = [];
  for (const [index, [text, reality, world]] of material.entries()) {
    const result = await archive(memory, index + 1, text, [draft(text, text, reality)], { world });
    assert.equal(result.memoriesStored, 1, JSON.stringify(result.candidateResults));
    leaves.push(result.candidateResults[0].memoryId);
  }
  const schemas = [
    { kind: 'episode', title: 'Aster Relay chronology', content: 'Calibration and activation of the harbor relay team.',
      memberIds: leaves.slice(0, 2) },
    { kind: 'topic', title: 'Harbor handoff', content: 'Specialist radio deployment and pilot coordination.',
      memberIds: leaves.slice(2, 4) },
    { kind: 'topic', title: 'Harbor handoff in the novel', content: 'Fictional relay activation and pilot coordination.',
      memberIds: leaves.slice(4) },
  ];
  for (const structure of schemas) {
    const { memberIds, kind, title, content } = structure;
    await memory.withRepository(async repository => {
      const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: memberIds, organizeNewMemories: true });
      const generator = Object.assign(async request => {
        const input = JSON.parse(request.input);
        if (request.schemaName === 'memory-structure-summary-v1') return { output: { title, content } };
        const matches = (input.continuityEvents || []).map(({ memoryId }) => ({ memoryId, resolution: 'new',
          candidateId: '', relation: '', memorySourceIds: [], candidateSourceIds: [], rationale: 'Separate event.' }));
        return { output: { structure: { proposals: [{ kind, title, content, operation: 'create', memberIds,
          subjectRole: 'user', subjectKey: actor.id, actorRoles: [], confidence: 0.98, rationale: 'The members have a common scope.' }] },
          relations: { proposals: [] }, ...(input.continuityEvents && { continuity: { matches } }) } };
      }, { supportsCombinedConsolidation: true });
      const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id,
        structureGenerator: generator, relationGenerator: generator });
      assert.equal(result.status, 'completed', result.error);
      const proposal = repository.listStructureProposals(agentId).find(row => row.title === title);
      assert.ok(proposal?.result_memory_id, title);
      assert.equal(proposal.review_state, 'pending');
      structure.proposal = proposal;
    }, { sourceScope: scope(6) });
  }
  const [episode, topic, fictional] = schemas.map(row => row.proposal.result_memory_id);
  assert.deepEqual(schemas.map(row => memory.getMemory(row.proposal.result_memory_id).memory.world_frame),
    ['physical', 'unknown', 'fictional']);
  const provider = Object.assign(async text => {
    const vector = /Aster Relay chronology|Harbor handoff/u.test(text) ? [1, 0, 0, 0, 0]
      : /Water quality/u.test(text) ? [0, 1, 0, 0, 0] : /Beacon gear/u.test(text) ? [0, 0, 1, 0, 0]
        : /Dispatch logs/u.test(text) ? [0, 0, 0, 1, 0] : [0, 0, 0, 0, 1];
    return { model: 'structure-test', vector };
  }, { model: 'structure-test', dimensions: 5 });
  const runEmbedding = () => memory.runMaintenance({ lane: 'embedding', embeddingProvider: provider, sourceScope: scope(6) });
  assert.equal((await runEmbedding()).status, 'completed');
  const graphEdges = () => memory.withRepository(repository => repository.expand(agentId, [episode], {
    relations: ['associated_with'], maxDepth: 1,
  }).edges);
  assert.ok(graphEdges().some(edge => [edge.from_memory_id, edge.to_memory_id].includes(topic)));
  assert.ok(!graphEdges().some(edge => [edge.from_memory_id, edge.to_memory_id].includes(fictional)));
  const checkPlanner = memory.withRepository(repository => planMemoryConsolidation({ repository, agentId,
    triggerMemoryIds: [leaves[0]], maximumDepth: 4, organizeNewMemories: false }), { sourceScope: scope(6) });
  assert.ok(!checkPlanner.candidateIds.some(id => leaves.slice(2).includes(id)));
  const session = searchSession(memory, 6);
  t.after(() => session.close());
  const related = await session.execute({ query: 'Aster Relay chronology', limit: 5 });
  assert.ok(related.memoryIds.includes(episode));
  assert.ok(related.memoryIds.includes(topic), related.text);
  assert.ok(related.result.trace.paths.some(row => row.memoryId === topic && row.edges.some(edge => edge.relation === 'associated_with')));
  assert.ok(!related.memoryIds.includes(fictional));
  const limited = await memory.search('Aster Relay chronology', { now, sourceScope: scope(2), persistTrace: false });
  assert.ok(limited.records.some(row => row.memoryId === episode));
  assert.ok(!limited.records.some(row => row.memoryId === topic));
  memory.withRepository(repository => repository.linkMemoryToTopic({ agentId, memoryId: episode, topicId: topic }));
  assert.ok(!graphEdges().some(edge => [edge.from_memory_id, edge.to_memory_id].includes(topic)));
  await runEmbedding();
  assert.ok(!graphEdges().some(edge => [edge.from_memory_id, edge.to_memory_id].includes(topic)));
  memory.withRepository(repository => repository.unlinkMemoryFromTopic({ agentId, memoryId: episode, topicId: topic }));
  assert.ok(graphEdges().some(edge => [edge.from_memory_id, edge.to_memory_id].includes(topic)));

  const confirmed = memory.resolveHighLevelProposal('structure', schemas[1].proposal.id, { action: 'accept' });
  assert.equal(confirmed.resolution.proposal.review_state, 'accepted');
  assert.ok(graphEdges().some(edge => [edge.from_memory_id, edge.to_memory_id].includes(topic)));
  const refreshTopic = (title, content) => memory.runMaintenance({ lane: 'all', sourceScope: scope(6), processInputEvents: false,
    flushStructure: false, embeddingProvider: provider, structureGenerator: async request => {
      assert.equal(request.schemaName, 'memory-structure-summary-v1');
      return { output: { title, content } };
    } });
  memory.editMemory(leaves[2], { content: 'The night crew handed the relay duties to the pilot team.' });
  assert.ok(!graphEdges().some(edge => [edge.from_memory_id, edge.to_memory_id].includes(topic)));
  const earlierRefresh = await refreshTopic('Harbor handoff duties', 'The night crew handed off its radio assignments.');
  assert.equal(earlierRefresh.status, 'completed');
  assert.equal(memory.getMemory(topic).memory.title, 'Harbor handoff duties');
  assert.ok(graphEdges().some(edge => [edge.from_memory_id, edge.to_memory_id].includes(topic)));
  memory.editMemory(leaves[2], { content: 'The night crew tested the water and logged salinity.' });
  const refresh = await refreshTopic('Water quality', 'The crew tested salinity and recorded the readings.');
  assert.equal(refresh.status, 'completed', JSON.stringify(refresh));
  assert.equal(memory.getMemory(topic).memory.title, 'Water quality');
  assert.ok(!graphEdges().some(edge => [edge.from_memory_id, edge.to_memory_id].includes(topic)));
  memory.deleteMemory(leaves[2]);
  memory.deleteMemory(leaves[3]);
  const emptyTopic = await memory.search('Water quality', { anchors: [topic], now, persistTrace: false });
  assert.ok(!emptyTopic.records.some(row => row.memoryId === topic));
  memory.resolveHighLevelProposal('structure', schemas[0].proposal.id, { action: 'dismiss' });
  assert.equal(memory.getMemory(episode).memory.status, 'deleted');
  assert.equal(graphEdges().length, 0);
  const revoked = await memory.search('Aster Relay chronology', { now, sourceScope: scope(6), persistTrace: false });
  assert.ok(!revoked.records.some(row => row.memoryId === episode));
});
