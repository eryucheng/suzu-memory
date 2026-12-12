import assert from 'node:assert/strict';
import test from 'node:test';
import { stateJudgmentFixture, taskEvidence } from '../../analysis/test/state-judgment-fixture.mjs';
import { extractionModelFixture } from '../../../test/support/extraction-fixtures.mjs';
import { createMemoryService } from '../src/index.mjs';
import { agentId, candidate, directStateAnalysis, event, fixture, occurredAt, process, relationshipCandidate, scope } from './fixtures/agent-memory-extraction-helpers.mjs';

test('a commitment and its progress from one message become one sourced current state', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  const raw = '我答应把木刻画册借给老贺，下周三之前寄出。现在还在书桌上，没寄呢。';
  const later = '给老贺的木刻画册已经打包了，还没寄。';
  memory.appendEventSources({ scope, events: [{ ...event(1, 'agent-b', 'Mio', raw), occurredAt: '2026-06-22T10:31:00.000Z' }] });
  const goal = (kind, title, content) => candidate({ kind, stateFamily: 'goal', stateLabel: title,
    canonicalKey: title, title, content, temporalState: 'current', eventDate: '' });
  const { result: extracted } = await process(memory, [
    goal('commitment', '寄木刻画册给老贺', 'Mio 答应下周三之前寄出木刻画册。'),
    goal('open_loop', '木刻画册尚未寄出', '木刻画册还在书桌上，尚未寄出。'),
  ], undefined, [{ ref: 'M0001', offset: '1week', weekday: 3 }]);
  assert.equal(extracted.stateAnalysisRequestsQueued, 2);

  const generator = async call => stateJudgmentFixture(call,(task,data)=>{
    const source = taskEvidence(task,data)[0];
    assert.ok([raw,later].includes(source.content));
    const same=task.earlierTaskIds.at(-1)||task.candidateIds[0]||'';
    return {matchRef:same, row:{value:'下周三之前寄木刻画册给老贺',intent:'commitment',phase:'in_progress',change:same?'progress':'start' },
      links:same ? [{from:task.memoryIds[0],to:same,relation:'supports',overlap:'exact'}] : []};
  });

  const maintained = await memory.runSemanticMaintenance({ processInputEvents: false, sourceScope: scope,
    generator, structureGenerator: null });
  assert.deepEqual(maintained.automaticStateAcceptance.accepted.map(row => row.resolution.proposal.action), ['create', 'progress_update'],
    JSON.stringify(maintained.stateAnalysis.results.map(({ status, reason, evaluation }) => ({ status, reason,
      errors: Object.values(evaluation?.runs || {}).map(run => run.error_message).filter(Boolean),
    }))));
  assert.deepEqual(maintained.automaticStateAcceptance.deferred, []);
  const [creation, progress] = maintained.automaticStateAcceptance.accepted.map(item => item.resolution.proposal);
  assert.equal(creation.review_state, 'pending');
  assert.equal(progress.review_state, 'pending');
  const [state, duplicate] = memory.listMemories({ kinds: ['commitment', 'open_loop'] }).items;
  assert.equal(duplicate, undefined);
  assert.equal(state.temporal_state, 'in_progress');
  assert.equal(state.event_date, '2026-07-01');
  assert.ok(memory.getMemory(state.id).sources.some(source => source.content === raw));
  const recalled = await memory.search('答应老贺哪天之前寄木刻画册，当时寄了吗？', { sourceScope: scope,
    now: '2026-06-30T12:00:00Z', persistTrace: false });
  assert.match(recalled.context, /2026-07-01/u);
  assert.match(recalled.context, /下周三之前/u);
  assert.match(recalled.context, /状态：进行中/u);
  const beforeConfirmation = memory.getMemory(state.id);
  const confirmed = memory.resolveHighLevelProposal('reported-state', creation.id, { action: 'accept' });
  assert.equal(confirmed.resolution.proposal.review_state, 'accepted');
  assert.deepEqual(memory.getMemory(state.id), beforeConfirmation);
  assert.equal(memory.getReviewConsoleProposal('reported-state', creation.id).permissions.canRevoke, true);
  memory.resolveHighLevelProposal('reported-state', progress.id, { action: 'dismiss' });
  assert.equal(memory.getMemory(state.id).memory.status, 'active');

  memory.appendEventSources({ scope, events: [{ ...event(2, 'agent-b', 'Mio', later), occurredAt: '2026-06-23T10:31:00.000Z' }] });
  await process(memory, [goal('open_loop', '画册已打包', '木刻画册已经打包，尚未寄出。')]);
  const subsequent = await memory.runSemanticMaintenance({ processInputEvents: false, sourceScope: scope,
    generator, structureGenerator: null });
  assert.deepEqual(subsequent.automaticStateAcceptance.accepted.map(item=>item.resolution.proposal.action), ['progress_update']);
  assert.deepEqual(subsequent.automaticStateAcceptance.deferred, []);
  assert.equal(memory.listMemories({ kinds: ['commitment'] }).items[0].id, state.id);
  memory.resolveHighLevelProposal('reported-state', creation.id, { action: 'dismiss' });
  assert.equal(memory.getMemory(state.id).memory.status, 'deleted');
});

test('a plan for this month keeps the month while an explicit month-end boundary keeps the day', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  const occurredAt = '2023-07-03T10:00:00Z';
  const plans = [
    ['Transgender conference', "I'm going to a transgender conference this month.", { ref: 'M0001', offset: '0month' }],
    ['Submit the paperwork', "I'll submit the paperwork by the end of this month.", { ref: 'M0002', offset: '0month', boundary: 'end' }],
  ];
  memory.appendEventSources({ scope, events: plans.map(([, content], index) => ({
    ...event(index + 1, 'agent-b', 'Mio', content), occurredAt,
  })) });
  await process(memory, plans.map(([title, content], index) => candidate({
    kind: 'plan', stateFamily: 'goal', stateLabel: title, canonicalKey: title, title, content,
    temporalState: 'planned', eventDate: '', sourceRefs: ['M000' + (index + 1)],
  })), undefined, plans.map(([, , time]) => time));
  await memory.runSemanticMaintenance({ processInputEvents: false, sourceScope: scope, structureGenerator: null,
    generator: async call => stateJudgmentFixture(call, (task, data) => ({
      row: { value: taskEvidence(task, data)[0].content },
    })),
  });
  const stored = memory.listMemories({ kinds: ['plan'] }).items;
  const conference = stored.find(node => node.title === plans[0][0]);
  const paperwork = stored.find(node => node.title === plans[1][0]);
  assert.equal(conference.event_date, null);
  assert.deepEqual(conference.metadata.eventTimeRange, { startDate: '2023-07-01', endDate: '2023-07-31', precision: 'month' });
  assert.equal(paperwork.event_date, '2023-07-31');
  const recalled = await memory.search('What conference is Mio going to in July 2023?', {
    sourceScope: scope, now: occurredAt, persistTrace: false,
  });
  assert.match(recalled.context, /going to a transgender conference this month/u);
  assert.match(recalled.context, /Event month: 2023-07/u);
});

test('a reported preference change and its scoped exception are usable before confirmation', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  const object = '无糖热茶';
  const original = '我平时喜欢喝无糖热茶。';
  const changed = '以前喜欢无糖热茶，现在我不喜欢喝无糖热茶了。';
  const exception = '我平时还是不喜欢无糖热茶，唯独夜班时喜欢喝不加糖的热茶。';
  const now = '2026-10-01T10:00:00Z';
  async function analyze(sequence, raw, {
    expressionType, revisionCue = 'none', contextLabel = '', objectLabel = object, previous, confirmsPrior = false, overlap,
    spaceId = 'group-only',
  }) {
    const when = `2026-09-${20 + sequence}T09:00:00.000Z`;
    memory.appendEventSources({ scope, events: [{ ...event(sequence, 'agent-b', 'Mio', raw, { spaceId }), occurredAt: when }] });
    const { result } = await process(memory, [candidate({
      kind: 'preference', stateFamily: 'preference', stateLabel: object, canonicalKey: `mio-tea-${sequence}`,
      title: object, content: raw, temporalState: 'current', eventDate: '',
      actorRoles: [{ role: 'preference_holder', actorRole: 'other', actorName: 'Mio', confidence: 1 }],
    })]);
    assert.equal(result.stateAnalysisRequestsQueued, 1);
    const generator= async call=>stateJudgmentFixture(call,(task,data)=>{
      assert.ok(taskEvidence(task,data).some(source=>source.content===raw));
      const expected=previous&&memory.getMemory(previous)?.memory?.content;
      const matchRef=previous?task.candidateIds.find(id=>data.candidates.find(c=>c.id===id)?.current?.content===expected):'';
      if(previous)assert.ok(matchRef);
      const relation=confirmsPrior?'supports':contextLabel&&revisionCue!=='changed'?'narrows':revisionCue==='changed'?'replaces':'conflicts';
      return {matchRef,row:{stance:expressionType==='dislikes'?'deny':'affirm',scopeKind:contextLabel?'context_only':'exact_object',
        scope:contextLabel,change:revisionCue==='none'?'none':'update',value:objectLabel},
        links:matchRef?[{from:task.memoryIds[0],to:matchRef,relation,overlap:overlap ?? (relation==='narrows'?'partial':'exact')}]:[]};
    });

    const report = await memory.runSemanticMaintenance({ processInputEvents: false, sourceScope: scope,
      generator, structureGenerator: null, retrievalContextGenerator: null });
    assert.equal(report.automaticStateAcceptance.accepted.length, 0);
    return report.stateAnalysis.results[0];
  }
  const recall = query => memory.search(query, { sourceScope: scope, now, persistTrace: false });
  const initial = await analyze(1, original, { expressionType: 'likes' });
  assert.equal(initial.proposal?.review_state, 'pending', initial.reason);
  const originalId = initial.proposal.resultMemoryId;
  assert.equal(memory.getMemory(originalId).memory.status, 'active');

  const conflicting = await analyze(2, '这杯放凉了的无糖热茶我不喜欢。', {
    expressionType: 'dislikes', previous: originalId, overlap: 'partial',
  });
  assert.ok(!conflicting.proposal?.resultMemoryId);
  assert.equal(memory.getMemory(originalId).memory.status, 'active');

  const replacement = await analyze(3, changed, { expressionType: 'dislikes', revisionCue: 'changed', previous: originalId });
  assert.equal(replacement.proposal?.action, 'supersede', replacement.reason);
  const replacementId = replacement.proposal.resultMemoryId;
  assert.equal(replacement.proposal.review_state, 'pending');
  assert.equal(memory.getMemory(originalId).memory.status, 'superseded');
  assert.equal(memory.getMemory(originalId).memory.valid_to, '2026-09-23T09:00:00.000Z');
  assert.equal(memory.getMemory(replacementId).memory.status, 'active');
  assert.ok((await recall('Mio 现在喜欢喝无糖热茶吗？')).graph.selectedMemoryIds.includes(replacementId));

  const scoped = await analyze(4, exception, { expressionType: 'likes', revisionCue: 'clarified',
    contextLabel: '夜班', objectLabel: '不加糖的热茶', previous: replacementId });
  assert.equal(scoped.proposal?.action, 'add_scoped_exception', scoped.reason);
  assert.equal(scoped.proposal.review_state, 'pending');
  const scopedId = scoped.proposal.resultMemoryId;
  const edge = { agentId, fromMemoryId: scopedId, toMemoryId: replacementId, relation: 'scoped_exception_to' };
  assert.ok(memory.withRepository(repository => repository.findEdge(edge)));
  const visible = await recall('Mio 夜班时喜欢喝无糖热茶吗？');
  assert.ok(visible.graph.selectedMemoryIds.includes(scopedId), visible.context);
  assert.ok(visible.graph.selectedMemoryIds.includes(replacementId), visible.context);

  const restated = '夜班的时候我还是喜欢喝无糖热茶。';
  const reinforcement = await analyze(5, restated, {
    expressionType: 'likes', contextLabel: '值夜班', previous: scopedId, confirmsPrior: true,
  });
  assert.equal(reinforcement.proposal?.action, 'reinforce', reinforcement.reason);
  assert.equal(reinforcement.proposal.resultMemoryId, scopedId);
  assert.ok(memory.getMemory(scopedId).sources.some(source => source.content === restated));

  const allScopes = await analyze(6, '我改主意了，平时和夜班我都喜欢喝无糖热茶了。', {
    expressionType: 'likes', revisionCue: 'changed', previous: replacementId,
  });
  assert.equal(allScopes.proposal?.action, 'supersede', allScopes.reason);
  const allScopesId = allScopes.proposal.resultMemoryId;
  const carriedEdge = { ...edge, toMemoryId: allScopesId };
  assert.equal(memory.getMemory(scopedId).memory.status, 'active');
  assert.ok(memory.withRepository(repository => repository.findEdge(carriedEdge)));
  memory.resolveHighLevelProposal('reported-state', allScopes.proposal.id, { action: 'dismiss' });
  assert.equal(memory.getMemory(replacementId).memory.status, 'active');
  assert.equal(memory.getMemory(scopedId).memory.status, 'active');
  assert.equal(memory.withRepository(repository => repository.findEdge(carriedEdge)), null);
  assert.ok(memory.withRepository(repository => repository.findEdge(edge)));

  const changedScope = await analyze(7, '夜班的时候我也改主意了，不喜欢喝无糖热茶了。', {
    expressionType: 'dislikes', contextLabel: '夜班', revisionCue: 'changed', previous: scopedId,
  });
  assert.equal(changedScope.proposal?.action, 'supersede', changedScope.reason);
  const changedScopeId = changedScope.proposal.resultMemoryId;
  assert.equal(memory.getMemory(changedScopeId).memory.state_scope_key, memory.getMemory(scopedId).memory.state_scope_key);
  assert.equal(memory.getMemory(scopedId).memory.status, 'superseded');
  assert.equal(memory.getMemory(replacementId).memory.status, 'active');
  assert.ok(memory.withRepository(repository => repository.findEdge({ ...edge, fromMemoryId: changedScopeId })));
  memory.resolveHighLevelProposal('reported-state', changedScope.proposal.id, { action: 'dismiss' });
  assert.equal(memory.getMemory(scopedId).memory.status, 'active');

  const before = memory.getMemory(replacementId).memory;
  const confirmed = memory.resolveHighLevelProposal('reported-state', replacement.proposal.id, { action: 'accept' });
  assert.equal(confirmed.resolution.proposal.review_state, 'accepted');
  assert.equal(confirmed.maintenance.status, 'not-required');
  assert.deepEqual(memory.getMemory(replacementId).memory, before);
  assert.equal(memory.getReviewConsoleProposal('reported-state', replacement.proposal.id).permissions.canRevoke, true);
  memory.resolveHighLevelProposal('reported-state', scoped.proposal.id, { action: 'dismiss' });
  assert.equal(memory.withRepository(repository => repository.findEdge(edge)), null);
  assert.equal(memory.getMemory(replacementId).memory.status, 'active');
  memory.resolveHighLevelProposal('reported-state', replacement.proposal.id, { action: 'dismiss' });
  assert.equal(memory.getMemory(originalId).memory.status, 'active');
  assert.equal(memory.getMemory(originalId).memory.valid_to, null);
  assert.ok(!(await recall('Mio 现在喜欢喝无糖热茶吗？')).graph.selectedMemoryIds.includes(replacementId));

  const later = await analyze(8, '我还是改主意了，现在不喜欢无糖热茶。', { expressionType: 'dislikes',
    revisionCue: 'changed', previous: originalId, spaceId: 'preference-update' });
  assert.equal(later.proposal?.action, 'supersede', later.reason);
  assert.equal(memory.getMemory(originalId).memory.status, 'superseded');
  const cleared = { ...scope, clears: [{ spaceId: 'preference-update', throughSequence: 8 }] };
  assert.equal(memory.eraseEventSources({ id: 'erase-preference-update', scope: cleared }).complete, true);
  assert.equal(memory.getMemory(originalId).memory.status, 'active');
  assert.equal(memory.getMemory(originalId).memory.valid_to, null);
});

test('state holders use resolved identities across English apostrophes and Chinese name typography', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  memory.appendEventSources({ scope, events: [
    event(1, 'agent-b', 'O’Neill', 'I like sunrise painting.'),
    event(2, 'agent-c', 'Ｍｉｏ', '我喜欢灯塔画。'),
  ] });
  const preference = (subjectName, holderName, sourceRef) => candidate({
    kind: 'preference', stateFamily: 'preference', stateLabel: 'painting', canonicalKey: 'painting',
    title: sourceRef === 'M0001' ? 'Sunrise painting' : '灯塔画',
    content: sourceRef === 'M0001' ? `${subjectName} likes sunrise painting.` : `${subjectName}喜欢灯塔画。`,
    temporalState: 'current', subjectName,
    actorRoles: [{ role: 'preference_holder', actorRole: 'other', actorName: holderName, confidence: 1 }],
    sourceRefs: [sourceRef],
  });
  const { result } = await process(memory, [preference("O'Neill", 'O’Neill', 'M0001'),
    preference('Mio', 'Ｍｉｏ', 'M0002'), preference("O'Neill", 'Mio', 'M0001')]);
  for (const [index, expectedKey] of ['agent-b', 'agent-c'].entries()) {
    const id = result.candidateResults[index].stateAnalysisRequestId;
    assert.ok(id, JSON.stringify(result.candidateResults[index]));
    memory.withRepository(repository => assert.equal(repository.getStateAnalysisRequest(agentId, id).subject_key, expectedKey));
  }
  assert.ok(result.candidateResults[2].reasons.includes('holder-conflicts-with-subject'));
});

test('independent analysis writes separate states for same-name Agents and humans across group spaces', async t => {
  const memory = fixture(t);
  const people = [
    { kind: 'agent', id: 'agent-b', name: 'Mio' },
    { kind: 'agent', id: 'agent-c', name: 'Mio' },
    { kind: 'local-user', id: 'human-b', name: '小夏' },
    { kind: 'local-user', id: 'human-c', name: '小夏' },
  ];
  memory.appendEventSources({ scope, events: people.map((person, index) => event(index + 1, person.id, person.name,
    '我打算整理书单。', { sender: person, spaceId: `group-${index % 2}` })) });
  await process(memory, people.map((person, index) => {
    const wire = extractionModelFixture({ memories: [candidate({ kind: 'plan', stateFamily: 'goal', stateLabel: '整理书单',
      canonicalKey: 'goal:reading-list', title: '整理书单', content: `${person.name} 打算整理书单。`,
      subjectName: person.name, temporalState: 'current', sourceRefs: [`M000${index + 1}`] })] }).memories[0];
    return { ...wire, subject: { ref: `P${index + 2}` },
      actors: [{ role: 'experiencer', person: { ref: `P${index + 2}` }, confidence: 1 }] };
  }));
  const result = await memory.analyzePendingState({ sourceScope: scope, generator: directStateAnalysis });
  assert.equal(result.results.length, people.length, JSON.stringify(result));
  assert.ok(result.results.every(item => item.request.status === 'completed'
    && item.proposal.review_state === 'pending' && item.proposal.resultMemoryId));
  const states = memory.listMemories({ kinds: ['plan'] }).items;
  assert.equal(states.length, people.length);
  assert.deepEqual(new Set(states.map(state => state.subject_key)), new Set(people.map(person => person.id)));
  assert.ok(states.every(state => state.agent_id === agentId && state.subject_role === 'other'));
  memory.withRepository(repository => {
    assert.deepEqual(repository.listRelationships(agentId), [], 'No default human dyad is invented.');
    for (const state of states) {
      const sources = repository.getMemoryDetail(agentId, state.id).sources;
      assert.ok(sources.length > 0);
      assert.equal(new Set(sources.map(source => source.id)).size, 1, 'Other speakers do not become evidence for this holder.');
    }
  });
  const state = states.find(item => item.subject_key === 'agent-b');
  const originalId = result.results.find(item => item.proposal.resultMemoryId === state.id).request.memoryIds[0];
  memory.deleteMemory(originalId);
  assert.equal(memory.getMemory(state.id).memory.status, 'deleted');
  assert.equal(memory.listMemories({ kinds: ['plan'] }).total, people.length - 1);

  await memory.close();
  const reopened = createMemoryService({ dataRoot: memory.paths.dataRoot, agentId, defaults: memory.defaults });
  t.after(() => reopened.close());
  reopened.initialize();
  assert.equal(reopened.getMemory(state.id).memory.status, 'deleted');
  reopened.restoreMemory(originalId);
  assert.equal(reopened.getMemory(state.id).memory.status, 'active');
  assert.equal(reopened.listMemories({ kinds: ['plan'] }).total, people.length);

  reopened.deleteMemory(originalId);
  const owner = result.results.find(item => item.proposal.resultMemoryId === state.id).proposal.id;
  reopened.resolveHighLevelProposal('reported-state', owner, { action: 'dismiss' });
  reopened.restoreMemory(originalId);
  assert.equal(reopened.getMemory(state.id).memory.status, 'deleted', 'Restoring the original cannot undo a separate withdrawal.');
});

test('group relationship analysis accepts owner and multiple counterpart identities without inventing reverse relations', async t => {
  const memory = fixture(t);
  const people = [
    { kind: 'agent', id: 'agent-b', name: 'Mio' },
    { kind: 'agent', id: 'agent-c', name: 'Ren' },
    { kind: 'local-user', id: 'human-b', name: '小夏' },
  ];
  const pairs = [['agent-b', 'Mio', 'agent-a', 'Suzu'], ['agent-b', 'Mio', 'agent-c', 'Ren'],
    ['agent-b', 'Mio', 'human-b', '小夏']];
  memory.appendEventSources({ scope, events: [
    event(1, 'agent-c', 'Ren', '我来了。'),
    event(2, 'human-b', '小夏', '我也来了。', { sender: people[2] }),
    ...pairs.map((pair, index) => event(index + 3, pair[0], pair[1], `我信任 ${pair[3]}。`)),
  ] });
  await process(memory, pairs.map(([holder, name, counterpart, counterpartName], index) => relationshipCandidate({
    stateLabel: `对 ${counterpartName} 的信任`,
    canonicalKey: `trust:${counterpart}`, subjectName: name, content: `${name} 信任 ${counterpartName}。`,
    sourceRefs: [`M000${index + 3}`],
    stateTarget: { counterpartRole: 'other', counterpartName, relationshipDimension: 'trust' },
  })));
  const result = await memory.runSemanticMaintenance({ processInputEvents: false, sourceScope: scope,
    generator: () => assert.fail('Archive already decided each relationship.'), structureGenerator: null });
  assert.equal(result.automaticStateAcceptance.accepted.length, pairs.length, JSON.stringify(result));
  const states = memory.listMemories({ kinds: ['relationship'] }).items;
  assert.equal(states.length, pairs.length);
  assert.ok(states.every(state => state.subject_key === 'agent-b' && state.subject_role === 'other'));
  const aboutOwner = states.find(state => state.content === 'Mio 信任 Suzu。');
  assert.ok(aboutOwner, 'State materialization keeps the extracted named narrative without an embedding provider.');
  assert.equal(memory.getMemory(aboutOwner.id).memory.content, 'Mio 信任 Suzu。');
  const requests = result.stateAnalysis.results.map(item => item.request);
  assert.deepEqual(new Set(requests.map(request => request.targetSpec.counterpartKey)), new Set(pairs.map(pair => pair[2])));
});

for (const language of ['en', 'zh']) test(`world targets keep their meaning when their label matches participants: ${language}`, async t => {
  const label = language === 'en' ? 'Paris' : '巴黎';
  const text = language === 'en' ? 'I think the city Paris is beautiful, and thinking of it calms me.' : '我觉得巴黎这座城市很美，想到它就安心。';
  for (const duplicate of [false, true]) {
    const memory = fixture(t);
    t.after(() => memory.close());
    memory.appendEventSources({ scope, events: [event(1, 'city-name-person', label, text),
      ...(duplicate ? [event(2, 'same-name-peer', label, language === 'en' ? 'Hello.' : '你好。')] : [])] });
    const candidates = ['belief', 'affective_association'].map(category => ({
      title: label, content: text, classification: { category, key: `city-${category}`, label,
        target: { [category === 'belief' ? 'object' : 'trigger']: { world: label } } },
      subject: { ref: 'P2' }, actors: [], reality: 'real', evidenceMode: 'explicit', temporalState: 'current',
      revisionAction: 'add', time: null, confidence: 1, importance: 0.5, sourceRefs: ['M0001'],
    }));
    const { result } = await process(memory, candidates);
    assert.equal(result.stateAnalysisRequestsQueued, 2, JSON.stringify(result.candidateResults));
    assert.equal(result.memoriesForReview, 0);
    const requests = memory.withRepository(repository => repository.listStateAnalysisRequests(agentId, { statuses: ['pending'] }));
    for (const request of requests) {
      const prefix = request.state_family === 'belief' ? 'object' : 'trigger';
      assert.equal(request.subject_key, 'city-name-person');
      assert.equal(request.targetSpec[`${prefix}Role`], 'world');
      assert.equal(request.targetSpec[`${prefix}Key`], '');
      assert.equal(request.targetSpec[`${prefix}Label`], label);
    }
  }
});


for (const language of ['en', 'zh']) test(`named objects reach entity recall without changing the same-name person's identity: ${language}`, async t => {
  const memory = fixture(t); t.after(() => memory.close());
  const city = language === 'en' ? 'Paris' : '巴黎', guild = language === 'en' ? 'Orion Guild' : '猎户公会';
  const raw = language === 'en' ? 'I visited Paris in France, joined the Orion Guild, and bought the Amber Compass. My friend Mira visited Paris in Texas.'
    : '我去了法国的巴黎，加入了猎户公会，还买了琥珀罗盘。我的朋友米拉去了德克萨斯州的巴黎。';
  memory.appendEventSources({ scope, events: [event(1, 'same-name-person', city, raw)] });
  const entities = [{ ref: 'E1', kind: 'place', name: city, aliases: ['City of Light'] },
    { ref: 'E2', kind: 'organization', name: guild, aliases: ['Orion'] },
    { ref: 'E3', kind: 'object', name: 'Amber Compass', aliases: ['琥珀罗盘'] },
    { ref: 'E4', kind: 'person', name: language === 'en' ? 'Mira' : '米拉', aliases: [] },
    { ref: 'E5', kind: 'place', name: city, aliases: ['Paris Texas'] }];
  const base = { title: city, content: raw, classification: { category: 'event' }, actors: [], reality: 'real', evidenceMode: 'explicit',
    temporalState: 'historical', revisionAction: 'add', time: null, confidence: 1, importance: 0.6, sourceRefs: ['M0001'] };
  const { result } = await process(memory, [{ ...base, subject: { ref: 'P2' }, entityRefs: ['E1', 'E2', 'E3'] },
    { ...base, subject: { ref: 'E4' }, entityRefs: ['E5'] }], entities);
  assert.equal(result.memoriesStored, 2, JSON.stringify(result.candidateResults));
  const saved = result.candidateResults.map(item => memory.getMemory(item.memoryId));
  assert.equal(saved[0].memory.subject_key, 'same-name-person');
  assert.ok(saved[1].memory.subject_key.startsWith('entity:'));
  const cities = saved.map(item => item.entities.find(entity => entity.kind === 'place'));
  assert.notEqual(cities[0].id, cities[1].id);
  const organization = saved[0].entities.find(entity => entity.kind === 'organization');
  assert.equal(organization.canonical_name, guild);
  assert.ok(saved[0].entities.some(entity => entity.kind === 'object'));
  assert.equal(saved[0].sources[0].content, raw);
  const recall = await memory.search(guild, { sourceScope: scope, persistTrace: false, now: '2026-09-22T00:00:00Z' });
  const recalled = recall.records.find(record => record.memoryId === saved[0].memory.id && record.text.includes(raw));
  assert.ok(recalled, recall.context);
  assert.ok(recall.matchedEntities.some(match => match.entityId === organization.id
    && match.memoryIds.includes(recalled.memoryId)));
});

test('targetless belief archives cleanly and materializes without empty propositionTarget while targeted belief keeps it', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  const text = '我觉得早起确实能让人清醒很多。';
  memory.appendEventSources({ scope, events: [
    event(1, 'agent-b', 'Mio', text),
    event(2, 'agent-b', 'Mio', '我觉得早起这件事很有价值。'),
    event(3, 'agent-b', 'Mio', '我觉得早起能帮人保持状态。'),
  ] });
  const beliefBase = {
    subject: { ref: 'P2' }, actors: [], reality: 'real', evidenceMode: 'explicit',
    temporalState: 'current', revisionAction: null, time: null, confidence: 0.95, importance: 0.6,
  };
  const { result } = await process(memory, [
    { ...beliefBase, category: 'belief', title: '早起让人清醒', content: 'Mio 认为早起确实能让人清醒很多。', sourceRefs: ['M0001'] },
    { ...beliefBase, category: 'belief', target: null, title: '早起很有价值', content: 'Mio 认为早起很有价值。', sourceRefs: ['M0002'] },
    { ...beliefBase, category: 'belief', target: { world: '早起' }, title: '早起保持状态', content: 'Mio 认为早起能帮人保持状态。', sourceRefs: ['M0003'] },
  ]);
  assert.equal(result.stateAnalysisRequestsQueued, 3, JSON.stringify(result.candidateResults));
  const pending = memory.withRepository(repository => repository.listStateAnalysisRequests(agentId, { statuses: ['pending'] }));
  assert.equal(pending.length, 3);
  assert.deepEqual(pending[0].targetSpec, {});
  assert.deepEqual(pending[1].targetSpec, {});
  assert.deepEqual(pending[2].targetSpec, { objectRole: 'world', objectKey: '', objectLabel: '早起' });

  const maintained = await memory.runSemanticMaintenance({
    processInputEvents: false,
    sourceScope: scope,
    generator: async call => stateJudgmentFixture(call, (task, data) => ({
      matchRef: '',
      row: { value: task.target.stateLabel || taskEvidence(task, data)[0].content },
    })),
    structureGenerator: null,
  });
  assert.equal(maintained.automaticStateAcceptance.accepted.length, 3, JSON.stringify(maintained.stateAnalysis.results));
  const beliefs = memory.listMemories({ kinds: ['belief_state'] }).items;
  assert.equal(beliefs.length, 3);
  const byTitle = new Map(beliefs.map(item => [item.title, item]));
  assert.equal(Object.hasOwn(byTitle.get('早起让人清醒').metadata.reportedStateDraft, 'propositionTarget'), false);
  assert.equal(Object.hasOwn(byTitle.get('早起很有价值').metadata.reportedStateDraft, 'propositionTarget'), false);
  assert.deepEqual(byTitle.get('早起保持状态').metadata.reportedStateDraft.propositionTarget, {
    role: 'world', key: '', label: '早起',
  });
});
