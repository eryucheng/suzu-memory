import assert from 'node:assert/strict';
import test from 'node:test';
import { stateJudgmentFixture } from '../../analysis/test/state-judgment-fixture.mjs';
import { extractionModelFixture } from '../../../test/support/extraction-fixtures.mjs';
import { agentId, candidate, event, fixture, occurredAt, process, relationshipCandidate, requestPeople, scope } from './fixtures/agent-memory-extraction-helpers.mjs';

test('legacy owner-only input preserves the absence of a human through extraction and archive', async t => {
  const memory = fixture(t, { primaryUserId: '', userName: '' });
  memory.appendEvents([{ protocolVersion: 1, eventId: 'owner-only', spaceId: agentId, eventType: 'conversation.turn',
    occurredAt, actor: { id: agentId, role: 'companion', name: 'Suzu' },
    participants: [{ id: agentId, role: 'companion', name: 'Suzu' }], content: { text: '我独自整理好了书单。' } }]);
  let input;
  await memory.processPendingEvents({ generator: async request => { input = request.input; return { output: { memories: [] } }; } });
  assert.doesNotMatch(input, /"role":"user"/);
  const utterances = memory.listMemories({ kinds: ['utterance'] }).items;
  assert.equal(utterances.length, 1);
  assert.ok(memory.getMemory(utterances[0].id).roles.every(role => role.actor_key === agentId));
});

test('unresolved names are evidence-scoped references instead of global person IDs', async t => {
  const memory = fixture(t, { primaryUserId: '', userName: '' });
  for (let index = 1; index <= 2; index++) {
    const text = `第 ${index} 组的小明整理好了书单。`;
    memory.appendEventSources({ scope, events: [event(index, `reporter-${index}`, `讲述者${index}`, text, { spaceId: `group-${index}` })] });
    await process(memory, [candidate({ subjectName: '小明', content: text, evidenceMode: 'observed',
      actorRoles: [{ role: 'experiencer', actorRole: 'other', actorName: '小明', confidence: 1 }] })]);
  }
  const nodes = memory.listMemories({ kinds: ['event'] }).items;
  assert.equal(nodes.length, 2);
  assert.equal(new Set(nodes.map(node => node.subject_key)).size, 2);
  for (const node of nodes) {
    assert.match(node.subject_key, /^unresolved-person-/);
    const actor = memory.getMemory(node.id).roles.find(role => role.role === 'experiencer');
    assert.equal(actor.actor_key, node.subject_key);
    assert.equal(actor.metadata.identityStatus, 'unresolved');
  }
});

test('human approval preserves known people separately from the memory owner', async t => {
  const memory = fixture(t, { primaryUserId: '', userName: '' });
  memory.appendEventSources({ scope, events: [event(1, 'ren', 'Ren', '你好。'), event(2, 'mio', 'Mio', '我想和 Ren 再合作一次。')] });
  const { result } = await process(memory, [relationshipCandidate({
    title: 'Mio 对 Ren 的信任', content: '我觉得 Mio 对 Ren 渐渐有了信任。',
    canonicalKey: 'trust-ren', stateLabel: '对 Ren 的信任', stateTarget: { counterpartRole: 'other', counterpartName: 'Ren', relationshipDimension: 'trust' },
    evidenceMode: 'inferred', sourceRefs: ['M0002'], relationshipJudgment: { verdict: 'uncertain', basis: 'inference', stance: 'uncertain' },
    actorRoles: [{ role: 'experiencer', actorRole: 'other', actorName: 'Mio', confidence: .9 },
      { role: 'participant', actorRole: 'other', actorName: 'Ren', confidence: .9 }] })]);
  const review = result.candidateResults[0];
  let calls = 0;
  await memory.runSemanticMaintenance({ processInputEvents: false, sourceScope: scope,
    generator: async () => { calls++; throw new Error('Unexpected second relationship judgment.'); }, structureGenerator: null });
  assert.equal(calls, 0);
  const detail = memory.getReviewConsoleProposal('ingestion', review.ingestionDecisionId);
  const before = memory.getMemory(detail.members.find(item => item.memory.layer === 'provisional').memory.id).roles;
  assert.ok(before.some(role => role.actor_key === 'ren'));
  const accepted = memory.resolveHighLevelProposal('ingestion', review.ingestionDecisionId, { action: 'accept' });
  assert.equal(accepted.resolution.status, 'accepted');
  const after = memory.getMemory(accepted.resolution.memory.id).roles;
  assert.ok(after.some(role => role.role === 'participant' && role.actor_key === 'ren'));
  assert.ok(after.some(role => role.role === 'experiencer' && role.actor_key === 'mio'));
  assert.equal(accepted.resolution.memory.agent_id, agentId);
  assert.equal(accepted.resolution.memory.world_id, 'group-only');
  assert.equal(accepted.resolution.memory.metadata.stateTarget?.counterpartKey, 'ren');
  assert.equal(after.some(role => role.role === 'experiencer' && role.actor_key === agentId), false);
});

test('third-party reports retain the described identity and their hearsay authority', async t => {
  const memory = fixture(t);
  memory.appendEventSources({ scope, events: [event(1, 'ren', 'Ren', 'Mio 今天参观了博物馆。'), event(2, 'mio', 'Mio', '你好。')] });
  const { result } = await process(memory, [candidate()]);
  assert.equal(result.candidateResults[0].status, 'created');
  const stored = memory.listMemories({ kinds: ['event'] }).items[0];
  assert.equal(stored.subject_key, 'mio');
  const detail = memory.getMemory(stored.id);
  assert.ok(detail.roles.some(role => role.actor_key === 'mio'));
  assert.equal(detail.sources[0].speaker, 'Ren');
  assert.equal(detail.sources[0].authority, 'hearsay');
});

test('ambiguous people can only be bound to a supplied identity during human review', async t => {
  const memory = fixture(t);
  memory.appendEventSources({ scope, events: [event(1, 'mio-one', 'Mio', '我去了博物馆。'), event(2, 'mio-two', 'Mio', '我去了公园。')] });
  const { result } = await process(memory, [candidate()]);
  const id = result.candidateResults[0].ingestionDecisionId;
  const detail = memory.getReviewConsoleProposal('ingestion', id);
  assert.equal(detail.identityChoices.length, 1);
  const choice = detail.identityChoices[0];
  const pending = memory.resolveHighLevelProposal('ingestion', id, { action: 'accept' });
  assert.equal(pending.resolution.status, 'needs-correction');
  assert.equal(pending.resolution.decision.review_state, 'pending');
  assert.throws(() => memory.resolveHighLevelProposal('ingestion', id, { action: 'accept',
    identityBindings: { [choice.key]: JSON.stringify(['other', 'not-in-this-batch']) } }), /not an identity candidate/);
  const bindings = { [choice.key]: choice.options.find(option => option.actorKey === 'mio-one').value };
  const accepted = memory.resolveHighLevelProposal('ingestion', id, { action: 'accept', identityBindings: bindings });
  assert.equal(accepted.resolution.status, 'accepted');
  assert.equal(accepted.resolution.memory.subject_key, 'mio-one');
  assert.ok(memory.getMemory(accepted.resolution.memory.id).roles.every(role => role.actor_key === 'mio-one'));
  assert.deepEqual(accepted.resolution.decision.resolvedCandidate.metadata.humanIdentityBindings, bindings);
});

test('group-only Agent extracts another Agent experience with stable identity and no invented human relationship', async t => {
  const memory = fixture(t);
  assert.equal(memory.initialize().identityStructure.userEntityId, '');
  const source = event(1, 'agent-b', 'Mio', '我今天参观了博物馆。');
  memory.appendEventSources({ scope, events: [source] });
  const { result, request } = await process(memory, [candidate({ subjectRole: 'agent',
    actorRoles: [{ role: 'experiencer', actorRole: 'agent', actorName: 'Mio', confidence: 1 }] })]);
  assert.equal(result.memoriesStored, 1);
  const node = memory.listMemories({ kinds: ['event'] }).items[0];
  assert.equal(node.subject_role, 'other');
  assert.equal(node.subject_key, 'agent-b');
  assert.doesNotMatch(request.input, /Absent Human|absent-human|对方名字|INTERNAL_HASH_NOT_MODEL_CONTEXT|INTERNAL_RUN_NOT_MODEL_CONTEXT/u);
  const speaker = Object.entries(requestPeople(request.input)).find(([, labels]) => labels.includes('Mio'))?.[0];
  assert.ok(speaker && request.input.includes(speaker + '：我今天参观了博物馆。'));
  assert.doesNotMatch(request.input, /agent-a|agent-b/u);
  assert.deepEqual(request.sourceMaterial.eventSources, [source.source], 'Full audit provenance remains in code.');
  memory.withRepository(repository => {
    assert.deepEqual(repository.listRelationships(agentId), []);
    assert.ok(repository.listMemoryRoles(node.id).some(role => role.actor_key === 'agent-b'));
  });
});

test('owner perspective works without a primary human and preserves who experienced each event', async t => {
  const memory = fixture(t, {primaryUserId: '', userName: ''});
  assert.equal(memory.companionIdentity().primaryUserId, '');
  assert.equal(memory.initialize().identityStructure.userEntityId, '');
  memory.appendEventSources({scope, events: [event(1, 'agent-b', 'Mio', '我今天参观了博物馆。'),
    event(2, 'agent-a', 'Suzu', '我今天独自去了书店。')]});
  const {result, request} = await process(memory, [candidate({content: 'Mio 告诉我，他今天参观了博物馆。'}),
    candidate({subjectRole: 'agent', subjectName: 'Suzu', content: '我今天独自去了书店。', sourceRefs: ['M0002'],
      actorRoles: [{role: 'experiencer', actorRole: 'agent', actorName: 'Suzu', confidence: 1}]})]);
  assert.equal(result.memoriesStored, 2);
  assert.doesNotMatch(request.input, /"role":"user"|Absent Human|absent-human/);
  const nodes = memory.listMemories({kinds: ['event']}).items;
  assert.equal(nodes.find(node => node.content.startsWith('我今天')).subject_key, 'agent-a');
  assert.equal(nodes.find(node => node.content.startsWith('Mio 告诉我')).subject_key, 'agent-b');
});

test('Direct extraction does not create a privileged human relationship from the conversation alone', async t => {
  const memory = fixture(t, {primaryUserId: 'human', userName: '小夏'});
  memory.appendEventSources({scope, events: [event(1, 'human', '小夏', '你好。', {
    sender: {kind: 'local-user', id: 'human', name: '小夏'},
    topology: {kind: 'direct-user-agent-dm', spaceKind: 'direct', participants: [
      {kind: 'local-user', id: 'human', name: '小夏'}, {kind: 'agent', id: agentId, name: 'Suzu'}]},
  })]});
  await process(memory, []);
  memory.withRepository(repository => assert.equal(repository.listRelationships(agentId).length, 0));
});

test('same-name Agents use distinct supplied names and unresolved names are reviewed', async t => {
  const memory = fixture(t);
  memory.appendEventSources({ scope, events: [event(1, 'agent-b', 'Mio', '我去了博物馆。'), event(2, 'agent-c', 'Mio', '我去了公园。')] });
  const { result, request } = await process(memory, [candidate(), { ...extractionModelFixture({ memories: [candidate()] }).memories[0], subject: { ref: 'P2' },
    actors: [{ role: 'experiencer', person: { ref: 'P2' }, confidence: 1 }] }]);
  const namesakes = Object.entries(requestPeople(request.input)).filter(([, labels]) => labels.includes('Mio'));
  assert.equal(namesakes.length, 2);
  for (const [ref] of namesakes) assert.ok(request.input.includes(ref + '：'));
  assert.doesNotMatch(request.input, /agent-b|agent-c|absent-human/u);
  assert.ok(result.candidateResults[0].reasons.includes('ambiguous-participant-identity'));
  assert.equal(result.candidateResults[1].status, 'created');
  assert.equal(memory.listMemories({ kinds: ['event'] }).items[0].subject_key, 'agent-b');
  const detail = memory.getReviewConsoleProposal('ingestion', result.candidateResults[1].ingestionDecisionId);
  assert.deepEqual(detail.identityChoices, []);
  assert.equal(detail.writePreview.subjectKey, 'agent-b');
});

test('shared group events use actual participants instead of a default user pair', async t => {
  const memory = fixture(t);
  memory.appendEventSources({ scope, events: [event(1, 'agent-a', 'Suzu', '我和 Mio 一起整理完了书单。'),
    event(2, 'agent-b', 'Mio', '我们把书单整理完了。')] });
  const { result } = await process(memory, [candidate({ subjectRole: 'shared', subjectName: 'Suzu 与 Mio',
    content: 'Suzu 与 Mio 一起整理完了书单。', sourceRefs: ['M0001', 'M0002'],
    actorRoles: [{ role: 'participant', actorRole: 'agent', actorName: 'Suzu', confidence: 1 },
      { role: 'participant', actorRole: 'other', actorName: 'Mio', confidence: 1 }] })]);
  assert.equal(result.memoriesStored, 1);
  const node = memory.listMemories({ kinds: ['event'] }).items[0];
  assert.equal(node.subject_key, 'shared:agent:agent-a|other:agent-b');
  assert.doesNotMatch(node.subject_key, /user|absent-human/u);
});

test('third-party reports and observed owner events retain separate source authority', async t => {
  const memory = fixture(t);
  memory.appendEventSources({ scope, events: [event(1, 'agent-b', 'Mio', 'Ren 今天参观了博物馆，Suzu 被分配了整理书单的任务。'),
    event(2, 'agent-c', 'Ren', '我去了公园。')] });
  const { result } = await process(memory, [candidate({ subjectName: 'Ren', content: 'Ren 今天参观了博物馆。', actorRoles: [], sourceRefs: ['M0001'] }),
    candidate({ subjectName: 'Suzu', subjectRole: 'agent', actorRoles: [], evidenceMode: 'observed',
      content: 'Mio 报告 Suzu 被分配了整理书单的任务。' })]);
  assert.ok(result.candidateResults.every(item => item.status === 'created'));
  const nodes = memory.listMemories({ kinds: ['event'] }).items;
  const report = memory.getMemory(nodes.find(node => node.subject_key === 'agent-c').id);
  const observation = memory.getMemory(nodes.find(node => node.subject_key === agentId).id);
  assert.equal(report.sources[0].authority, 'hearsay');
  assert.equal(observation.sources[0].authority, 'direct_observation');
  assert.equal(report.sources[0].speaker, 'Mio');
});

test('known relationship target and holder resolve to actual Agent IDs', async t => {
  const memory = fixture(t);
  memory.appendEventSources({ scope, events: [event(1, 'agent-b', 'Mio', '我信任 Suzu，会和它继续合作。')] });
  const { result } = await process(memory, [relationshipCandidate({
    stateLabel: '对 Suzu 的信任', canonicalKey: 'mio-trust-suzu', temporalState: 'current', stateTarget: { counterpartRole: 'other', counterpartName: 'Suzu', relationshipDimension: 'trust' } })]);
  const requestId = result.candidateResults[0].stateAnalysisRequestId;
  assert.ok(requestId, JSON.stringify(result.candidateResults));
  memory.withRepository(repository => {
    const request = repository.getStateAnalysisRequest(agentId, requestId);
    assert.equal(request.subject_key, 'agent-b');
    assert.equal(request.targetSpec.counterpartKey, 'agent-a');
    assert.equal(request.targetSpec.counterpartRole, 'agent');
  });
});

test('a participant’s accounts about another person stay sourced, recallable and retractable', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  const statements = [
    { family: 'identity', kind: 'fact', label: '测绘工程师', mode: 'explicit',
      text: '林岚告诉我，她退休前是测绘工程师。', stateTarget: { identityField: 'occupation', fieldCardinality: 'single' } },
    { family: 'habit', kind: 'belief_state', label: '周二合唱', mode: 'observed',
      text: '林岚说，她每周二都会去合唱。' },
    { family: 'condition', kind: 'fact', label: '便携制氧机', mode: 'inferred',
      text: '林岚说，她排练时需要使用便携制氧机。' },
    { family: 'habit', kind: 'belief_state', label: '深夜架子鼓', mode: 'explicit',
      text: '我猜林岚应该每天深夜都在打架子鼓。', ownerOnly: true },
  ];
  memory.appendEventSources({ scope, events: statements.map((item, index) =>
    event(index + 1, item.ownerOnly ? agentId : 'agent-b', item.ownerOnly ? 'Suzu' : 'Mio', item.text)) });
  const drafts = statements.map((item, index) => ({
    ...extractionModelFixture([candidate({
      kind: item.kind, stateFamily: item.family, stateLabel: item.label, stateTarget: item.stateTarget,
      title: item.label, content: item.text, subjectName: '林岚', actorRoles: [],
      canonicalKey: item.label, evidenceMode: item.mode, eventDate: '', temporalState: 'current',
      sourceRefs: [`M000${index + 1}`],
    })])[0],
    subject: { ref: 'E1' },
  }));
  const { result: extracted } = await process(memory, drafts, [{ ref: 'E1', kind: 'person', name: '林岚', aliases: [] }]);
  assert.equal(extracted.stateAnalysisRequestsQueued, statements.length);
  const processed = await memory.analyzePendingState({ sourceScope: scope,
    generator: async call => stateJudgmentFixture(call, () => ({ row: { verdict: 'evidence', basis: 'report' } })) });
  assert.equal(processed.status, 'completed');
  assert.equal(processed.results.filter(result => result.status === 'completed-without-proposal').length, 3);
  const offers = memory.withRepository(repository => {
    const rows = repository.listMemories(agentId, { statuses: ['active'], limit: 100 }).items;
    const evidence = rows.filter(row => row.metadata.stateEvidence);
    assert.equal(evidence.length, 3);
    assert.equal(rows.filter(row => ['identity', 'habit', 'condition'].includes(row.state_family)
      && row.representation_layer === 'reported').length, 0);
    return statements.slice(0, 3).map(item => {
      const node = evidence.find(row => row.state_family === item.family);
      assert.ok(node);
      assert.deepEqual([node.layer, node.representation_layer, node.canonical_key], ['evidence', 'unspecified', '']);
      const detail = repository.getMemoryDetail(agentId, node.id);
      assert.deepEqual(detail.sources.map(source => [source.speaker, source.authority, source.content]), [['Mio', 'hearsay', item.text]]);
      assert.ok(detail.entities.some(entity => entity.canonical_name === '林岚'));
      assert.ok(detail.edges.some(edge => edge.from_memory_id === node.id && edge.relation === 'supported_by'
        && edge.to_memory_id === node.metadata.stateEvidence.memoryId));
      assert.equal(node.metadata.stateEvidence.targetLabel, item.label);
      return { node, rawId: node.metadata.stateEvidence.memoryId };
    });
  });
  const repeated = await memory.analyzePendingState({ sourceScope: scope, generator: async () => assert.fail('A settled report is not judged again.') });
  assert.equal(repeated.status, 'empty');
  for (const [index, { node }] of offers.entries()) {
    const result = await memory.search(`林岚 ${statements[index].label}`, { sourceScope: scope, persistTrace: false, now: occurredAt });
    assert.ok(result.graph.selectedMemoryIds.includes(node.id), result.context);
    assert.match(result.context, /转述/u);
  }

  const [occupation, habit, condition] = offers;
  memory.deleteMemory(habit.rawId);
  assert.equal(memory.getMemory(habit.node.id).memory.status, 'archived');
  memory.restoreMemory(habit.rawId);
  assert.equal(memory.getMemory(habit.node.id).memory.status, 'active');
  memory.deleteMemory(habit.node.id);
  memory.deleteMemory(habit.rawId);
  memory.restoreMemory(habit.rawId);
  assert.equal(memory.getMemory(habit.node.id).memory.status, 'deleted');
  memory.editMemory(condition.rawId, { content: '我收回刚才说的排练安排。' });
  assert.equal(memory.getMemory(condition.node.id).memory.status, 'archived');
  assert.throws(() => memory.restoreMemory(condition.node.id), /original current observation and sources/u);

  const erasedScope = { ...scope, clears: [{ spaceId: 'group-only', throughSequence: 1 }] };
  assert.equal(memory.eraseEventSources({ id: 'erase-third-party-occupation', scope: erasedScope }).complete, true);
  assert.equal(memory.getMemory(occupation.node.id).memory.status, 'deleted');
  const after = await memory.search('林岚 测绘工程师', { sourceScope: erasedScope, persistTrace: false, now: occurredAt });
  assert.ok(!after.context.includes('测绘工程师'));
});
