import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { stateJudgmentFixture } from '../../analysis/test/state-judgment-fixture.mjs';
import { rankEventContinuityCandidates } from '@suzu-memory/analysis';
import { createPersonModelCodec, readReportedStateDraft } from '@suzu-memory/core';
import { buildConversationTurnEvents } from '@suzu-memory/host-adapter';
import { planMemoryConsolidation, runMemoryConsolidation } from '@suzu-memory/structurer';
import { createMemorySearchSession, createMemoryService } from '../src/index.mjs';

const agentId = 'suzu';
const speaker = { kind: 'local-user', id: 'lin', name: 'Lin' };
const owner = 'conversation-host';
const scope = eventUpperBound => ({ owner, agentId, eventUpperBound, clears: [] });
const queryPerspective = { speakerRole: 'agent', speakerKey: agentId, speakerNames: ['Suzu'],
  addresseeRole: 'user', addresseeKey: speaker.id, addresseeNames: [speaker.name] };
const now = '2026-09-24T00:00:00.000Z';

function fixture(dataRoot = createTestDirectory(path.join(os.tmpdir(), 'suzu-state-lifecycle-'))) {
  return closeAfterTests(createMemoryService({ dataRoot, agentId,
    defaults: { primaryUserId: speaker.id, userName: speaker.name, memoryOwner: 'Suzu' } }));
}

function preference(title, content, { reality = 'real', evidenceMode = 'explicit', key = 'archive-roast' } = {}) {
  return { title, content, reality, subject: { name: speaker.name }, actors: [],
    classification: { category: 'preference', key, label: title }, evidenceMode,
    temporalState: 'current', revisionAction: 'add', time: null, confidence: 0.98, importance: 0.8, evidence: ['M0001'] };
}

async function archive(memory, index, text, candidate, { occurredAt = `2026-09-21T08:0${index}:00.000Z` } = {}) {
  memory.appendEventSources({ scope: scope(index), events: [{ occurredAt, content: { text },
    world: { id: 'conversation', frame: 'relational' }, source: { version: 1, owner,
      recipientAgentId: agentId, eventId: `event-${index}`, commitSequence: index, spaceId: 'conversation',
      eventType: 'user/message', sender: speaker, topology: { kind: 'direct-user-agent-dm',
        participants: [speaker, { kind: 'agent', id: agentId }] } } }] });
  const report = await memory.processPendingEvents({ sourceScope: scope(index), generator: async request => {
    assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
    return { output: { memories: Array.isArray(candidate) ? candidate : [candidate] } };
  } });
  assert.equal(report.messagesArchived, 1);
  assert.equal(report.generationDiagnostics.repaired, false);
  return report;
}

async function analyze(memory, index, decide) {
  const result = await memory.analyzePendingState({ sourceScope: scope(index),
    generator: async request => stateJudgmentFixture(request, decide) });
  assert.equal(result.results.length, 1, JSON.stringify(result.failures));
  return result.results[0];
}

function comparison(task, input, relation, row, status) {
  const candidate = input.candidates.find(item => task.candidateIds.includes(item.id) && item.current);
  assert.ok(candidate, 'the existing state is a legal comparison');
  assert.equal(candidate.current.status, status);
  return { matchRef: candidate.id, row,
    links: [{ from: task.memoryIds[0], to: candidate.id, relation, overlap: 'exact' }] };
}

function status(memory, id) { return memory.getMemory(id)?.memory.status; }

function contradictions(memory, id) {
  return memory.withRepository(repository => repository.expand(agentId, [id], { relations: ['contradicts'], maxDepth: 1 }).edges);
}

test('archives of the same relationship resume as one state with separately withdrawable sources', async () => {
  const memory = fixture();
  const relationship = content => ({ title: '同事', content, subject: { name: speaker.name }, actors: [],
    classification: { category: 'relationship', target: { counterpart: { name: 'Suzu' }, dimension: 'other',
      judgment: { matchRef: '', link: 'none', change: 'start', verdict: 'assertion', basis: 'self_report',
        stance: 'affirm', direction: 'holder_to_counterpart', duration: 'ongoing', value: '同事', scope: '',
        namingType: 'none', samePerson: null } } },
    evidenceMode: 'explicit', reality: 'real', temporalState: 'current', confidence: 1, importance: 0.8,
    time: null, evidence: ['M0001'] });
  for (const [index, content] of [[1, '我和 Suzu 是同事。'], [2, 'Suzu 是我的同事。'], [3, 'Suzu 和我是同事。'], [4, '我是 Suzu 的同事。']]) {
    await archive(memory, index, content, relationship(content));
  }
  await memory.close();
  const reopened = fixture(memory.paths.dataRoot);
  const organize = index => reopened.analyzePendingState({ sourceScope: scope(index),
    generator: () => assert.fail('Relationship decisions are already in the archive.') });
  const result = await organize(2);
  assert.deepEqual(result.results.map(item => item.proposal?.action), ['create', 'reinforce'],
    JSON.stringify(result.results.map(item => item.reason)));
  const [first, second] = result.results;
  const id = first.proposal.resultMemoryId;
  assert.equal(second.proposal.resultMemoryId, id);
  const sourceIds = () => new Set(reopened.getMemory(id).sources.map(source => source.id));
  await reopened.withRepository(async repository => {
    const { holderEntityId, counterpart } = readReportedStateDraft(repository.getMemory(id));
    const model = createPersonModelCodec({ repository, agentId, entityIds: [holderEntityId, counterpart.entityId] });
    assert.equal(model.relationships.length, 1);
    const [third] = (await organize(3)).results;
    assert.equal(third.proposal?.action, 'reinforce', third.reason);
    assert.equal(third.proposal.resultMemoryId, id);
    assert.deepEqual(sourceIds(), new Set([first, second, third].flatMap(item => item.request.sourceIds)));
    assert.equal(model.isCurrent(), true);

    const earlier = await reopened.search('同事', { sourceScope: scope(1), anchors: [id], persistTrace: false });
    const recalled = earlier.records.find(record => record.memoryId === id);
    assert.ok(recalled, earlier.context);
    assert.deepEqual(recalled.eventSources.map(source => source.eventId), ['event-1']);

    reopened.resolveHighLevelProposal('reported-state', second.proposal.id, { action: 'dismiss' });
    assert.equal(status(reopened, id), 'active');
    assert.deepEqual(sourceIds(), new Set([...first.request.sourceIds, ...third.request.sourceIds]));
    const [fourth] = (await organize(4)).results;
    assert.equal(fourth.proposal?.action, 'reinforce', fourth.reason);
    assert.equal(fourth.proposal.resultMemoryId, id);
    reopened.deleteMemory(first.request.memoryIds[0]);
    assert.equal(status(reopened, id), 'active');
    assert.equal(model.isCurrent(), true);
    const surviving = await reopened.search('同事', { sourceScope: scope(3), anchors: [id], persistTrace: false });
    assert.deepEqual(surviving.records.find(record => record.memoryId === id)?.eventSources.map(source => source.eventId), ['event-3']);
    reopened.resolveHighLevelProposal('reported-state', third.proposal.id, { action: 'dismiss' });
    assert.equal(status(reopened, id), 'active');
    assert.deepEqual(sourceIds(), new Set(fourth.request.sourceIds));
    reopened.resolveHighLevelProposal('reported-state', fourth.proposal.id, { action: 'dismiss' });
    assert.equal(status(reopened, id), 'deleted');
    assert.equal(model.isCurrent(), false);
    reopened.restoreMemory(first.request.memoryIds[0]);
    assert.equal(status(reopened, id), 'active');
    assert.deepEqual(sourceIds(), new Set(first.request.sourceIds));
  }, { readOnly: true });
});

test('reported disputes recall both statements, obey the source cutoff and unwind without human approval', async t => {
  const memory = fixture();
  const label = 'Archive Roast coffee';
  const write = (index, text) => archive(memory, index, text, preference(label, text));
  await write(1, 'I have always liked Archive Roast coffee.');
  const initial = await analyze(memory, 1);
  assert.equal(initial.proposal?.action, 'create', initial.reason);
  const base = initial.proposal.resultMemoryId;
  assert.equal(status(memory, base), 'active');
  const firstConflict = 'I have never liked Archive Roast coffee.';
  await write(2, firstConflict);
  const disputed = await analyze(memory, 2, (task, input) => comparison(task, input, 'conflicts', { stance: 'deny' }));
  assert.equal(disputed.proposal?.action, 'dispute', disputed.reason);
  assert.equal(disputed.proposal.review_state, 'pending');
  const side = disputed.proposal.resultMemoryId;
  assert.deepEqual([status(memory, base), status(memory, side)], ['disputed', 'disputed']);
  assert.equal(contradictions(memory, base).length, 1);
  const searchOptions = { sourceScope: scope(2), queryPerspective, now, persistTrace: false };
  const direct = await memory.search(label, { ...searchOptions, anchors: [base] });
  assert.ok([base, side].every(id => direct.records.some(record => record.memoryId === id)), direct.context);
  assert.match(direct.context, /存在争议/u);
  const session = createMemorySearchSession({ memory, searchOptions, maximumSearches: Infinity,
    maximumContextMemories: 5, maximumContextChars: 10_000 });
  t.after(() => session.close());
  const recalled = await session.execute({ query: label, limit: 5 });
  assert.ok([base, side].every(id => recalled.memoryIds.includes(id)), recalled.text);
  assert.match(recalled.text, /存在争议/u);
  const fromAnchor = await memory.search('unrelated unique query', { ...searchOptions, anchors: [base] });
  assert.ok(fromAnchor.trace.paths.some(path => path.memoryId === side && path.edges.some(edge => edge.relation === 'contradicts')));
  const earlier = await memory.search(label, { ...searchOptions, sourceScope: scope(1), anchors: [base],
    options: { sqlPrefilterThreshold: 1 } });
  assert.ok(earlier.records.some(record => record.memoryId === base), earlier.context);
  assert.ok(earlier.records.every(record => record.memoryId !== side));
  assert.doesNotMatch(earlier.context, /存在争议|never liked/u);
  assert.ok(earlier.trace.paths.every(path => path.edges.every(edge => edge.relation !== 'contradicts')));

  await write(3, 'I have avoided Archive Roast coffee for as long as I can remember.');
  const other = await analyze(memory, 3, (task, input) => comparison(task, input, 'conflicts', { stance: 'deny' }, 'disputed'));
  assert.equal(other.proposal?.action, 'dispute', other.reason);
  const otherSide = other.proposal.resultMemoryId;
  assert.equal(contradictions(memory, base).length, 2);
  const accepted = memory.resolveHighLevelProposal('reported-state', disputed.proposal.id, { action: 'accept' });
  assert.equal(accepted.resolution.proposal.resultMemoryId, side);
  memory.resolveHighLevelProposal('reported-state', disputed.proposal.id, { action: 'dismiss' });
  assert.equal(status(memory, side), 'deleted');
  assert.equal(status(memory, base), 'disputed');
  assert.equal(contradictions(memory, base).length, 1);

  await write(4, 'Since switching to decaf yesterday, I now avoid Archive Roast coffee.');
  const clarified = await analyze(memory, 4, (task, input) => comparison(task, input, 'replaces',
    { change: 'update', stance: 'deny' }, 'disputed'));
  assert.equal(clarified.proposal?.action, 'supersede', clarified.reason);
  assert.equal(status(memory, base), 'superseded');
  assert.equal(status(memory, clarified.proposal.resultMemoryId), 'active');
  assert.equal(contradictions(memory, base).length, 0);
  memory.resolveHighLevelProposal('reported-state', clarified.proposal.id, { action: 'dismiss' });
  assert.equal(status(memory, base), 'disputed');
  assert.equal(status(memory, otherSide), 'disputed');
  const raw = other.request.memoryIds[0];
  memory.deleteMemory(raw);
  assert.equal(status(memory, base), 'active');
  assert.equal(status(memory, otherSide), 'deleted');
  assert.equal(contradictions(memory, base).length, 0);
  memory.restoreMemory(raw);
  assert.equal(status(memory, base), 'disputed');
  assert.equal(contradictions(memory, base).length, 1);
  await session.close();
  await memory.close();
  const reopened = fixture(memory.paths.dataRoot);
  assert.equal(reopened.initialize().status, 'ready');
  assert.equal(status(reopened, base), 'disputed');
  assert.equal(contradictions(reopened, base).length, 1);
  reopened.resolveHighLevelProposal('reported-state', other.proposal.id, { action: 'dismiss' });
  await reopened.close();
  const afterDismissal = fixture(memory.paths.dataRoot);
  assert.equal(afterDismissal.initialize().status, 'ready');
  assert.equal(status(afterDismissal, base), 'active');
  assert.equal(status(afterDismissal, otherSide), 'deleted');
  assert.equal(contradictions(afterDismissal, base).length, 0);
});

test('explicit non-state contradictions use the same graph and release after their evidence is withdrawn', async () => {
  const memory = fixture();
  const title = 'Lighthouse rehearsal assessment';
  const reflection = (text, revisionAction) => ({ ...preference(title, text),
    classification: { category: 'reflection', key: 'lighthouse-rehearsal' }, revisionAction });
  const first = 'My assessment of the lighthouse rehearsal was a resounding success.';
  const next = 'My assessment of that same lighthouse rehearsal was a complete failure.';
  const before = await archive(memory, 1, first, reflection(first, 'add'));
  const after = await archive(memory, 2, next, reflection(next, 'contradict'));
  const [base, side] = [before, after].map(result => result.candidateResults[0].memoryId);
  assert.equal(after.candidateResults[0].status, 'contradict');
  assert.deepEqual([status(memory, base), status(memory, side)], ['disputed', 'disputed']);
  const recalled = await memory.search(title, { sourceScope: scope(2), queryPerspective, now, persistTrace: false, anchors: [base] });
  assert.ok([base, side].every(id => recalled.records.some(record => record.memoryId === id)), recalled.context);
  assert.match(recalled.context, /存在争议/u);
  const raw = memory.listMemories({ kinds: ['utterance'], limit: 10 }).items.find(node => node.content === next);
  memory.deleteMemory(raw.id);
  assert.equal(status(memory, base), 'active');
  assert.equal(contradictions(memory, base).length, 0);
  const released = await memory.search(title, { sourceScope: scope(2), queryPerspective, now, persistTrace: false, anchors: [base] });
  assert.ok(released.records.every(record => record.memoryId !== side));
});

test('a reported goal with mutually inconsistent descriptions can still close on completion', async () => {
  const memory = fixture();
  const title = 'Visit the clockwork museum';
  const write = (index, text) => archive(memory, index, text, { ...preference(title, text),
    classification: { category: 'plan', label: title, key: 'museum-visit' } });
  await write(1, 'I plan to visit the clockwork museum next Monday.');
  const original = await analyze(memory, 1);
  const base = original.proposal?.resultMemoryId;
  assert.ok(base, original.reason);
  await write(2, 'I plan to visit the clockwork museum next Tuesday.');
  const contrary = await analyze(memory, 2, (task, input) => comparison(task, input, 'conflicts', {}));
  assert.equal(contrary.proposal?.action, 'dispute', contrary.reason);
  const side = contrary.proposal.resultMemoryId;
  assert.equal(status(memory, base), 'disputed');
  await write(3, 'I visited the clockwork museum today, so that plan is complete.');
  const completed = await analyze(memory, 3, (task, input) => comparison(task, input, 'replaces',
    { phase: 'completed', change: 'complete', time: 'past' }, 'disputed'));
  assert.equal(completed.proposal?.action, 'complete', completed.reason);
  const closed = memory.getMemory(base).memory;
  assert.deepEqual([closed.status, closed.state_phase], ['superseded', 'completed']);
  assert.equal(status(memory, side), 'archived');
  assert.deepEqual(contradictions(memory, base), []);
});

test('dismissing a dispute never replaces an edited prior statement or deletes an edited conflict side', async () => {
  const memory = fixture();
  const title = 'Night ferry';
  const write = (index, text) => archive(memory, index, text, preference(title, text));
  await write(1, 'I always like the night ferry.');
  const original = await analyze(memory, 1);
  const base = original.proposal.resultMemoryId;
  await write(2, 'I never like the night ferry.');
  const conflict = await analyze(memory, 2, (task, input) => comparison(task, input, 'conflicts', { stance: 'deny' }));
  const side = conflict.proposal.resultMemoryId;
  memory.editMemory(side, { content: 'I dislike an enclosed cabin when the sea is rough.' });
  assert.equal(status(memory, side), 'active');
  const edited = await memory.search('enclosed cabin', { queryPerspective, now, persistTrace: false, anchors: [side] });
  assert.ok(edited.records.some(record => record.memoryId === side), edited.context);
  memory.editMemory(base, { content: 'I like the night ferry in calm weather.' });
  assert.equal(status(memory, base), 'active');
  assert.equal(contradictions(memory, base).length, 0);
  memory.resolveHighLevelProposal('reported-state', conflict.proposal.id, { action: 'dismiss' });
  assert.equal(memory.getMemory(base).memory.content, 'I like the night ferry in calm weather.');
  assert.equal(memory.getMemory(side).memory.content, 'I dislike an enclosed cabin when the sea is rough.');
  assert.notEqual(status(memory, side), 'deleted');
});

test('scoped exceptions stay current and recallable while either preference version is disputed', async () => {
  const memory = fixture();
  const label = 'Green tea';
  const write = (index, text) => archive(memory, index, text, preference(label, text));
  const scoped = { scopeKind: 'context_only', scope: 'late study' };
  const compareScope = (which, relation, row, overlap = 'exact') => (task, input) => {
    const candidate = input.candidates.find(item => task.candidateIds.includes(item.id)
      && item.current && item.anchor.preferenceClaim?.scope.kind === which);
    assert.ok(candidate, `Missing current ${which} preference`);
    return { matchRef: candidate.id, row, links: [{ from: task.memoryIds[0], to: candidate.id, relation, overlap }] };
  };

  await write(1, 'I dislike green tea.');
  const root = (await analyze(memory, 1, () => ({ row: { stance: 'deny' } }))).proposal.resultMemoryId;
  await write(2, 'I have always loved green tea.');
  await analyze(memory, 2, compareScope('exact_object', 'conflicts', { stance: 'affirm' }));
  assert.equal(status(memory, root), 'disputed');
  await write(3, 'When studying late I like green tea.');
  const added = await analyze(memory, 3, compareScope('exact_object', 'narrows', scoped, 'partial'));
  assert.equal(added.proposal?.action, 'add_scoped_exception', added.reason);
  const exception = added.proposal.resultMemoryId;
  const exceptionIds = () => memory.withRepository(repository =>
    repository.listCurrentScopedExceptions({ agentId, rootMemoryId: root }).map(node => node.id));
  assert.deepEqual(exceptionIds(), [exception]);

  await write(4, 'When studying late I actually hate green tea.');
  const disputed = await analyze(memory, 4, compareScope('context_only', 'conflicts', { ...scoped, stance: 'deny' }));
  assert.equal(disputed.proposal?.action, 'dispute', disputed.reason);
  assert.equal(status(memory, exception), 'disputed');
  assert.deepEqual(exceptionIds(), [exception]);
  for (const anchor of [root, exception]) {
    const recall = await memory.search(label, { sourceScope: scope(4), queryPerspective, now,
      persistTrace: false, anchors: [anchor] });
    assert.ok([root, exception].every(id => recall.records.some(row => row.memoryId === id)), recall.context);
    assert.match(recall.context, /适用范围：局部例外/u);
  }
  const accepted = memory.resolveHighLevelProposal('reported-state', added.proposal.id, { action: 'accept' });
  assert.equal(accepted.resolution.proposal.resultMemoryId, exception);
  assert.equal(status(memory, exception), 'disputed');

  await write(5, 'When studying late I really like green tea.');
  const duplicate = await analyze(memory, 5, compareScope('exact_object', 'narrows', scoped, 'partial'));
  assert.ok(!duplicate.proposal?.resultMemoryId, 'a disputed exception still occupies its scope');
  await write(6, 'My overall preference has changed: I now dislike green tea.');
  const replacement = await analyze(memory, 6, compareScope('exact_object', 'replaces', { stance: 'deny', change: 'update' }));
  assert.ok(!replacement.proposal?.resultMemoryId, 'an incompatible root replacement still requires reconciliation');
  assert.equal(status(memory, root), 'disputed');
  assert.deepEqual(exceptionIds(), [exception]);
});

test('recall from a superseded statement carries the disputed current statement and its opposing evidence', async () => {
  const memory = fixture();
  const label = 'Hometown';
  const write = (index, text) => archive(memory, index, text, preference(label, text));
  await write(1, 'I live in Zephyr Harbor.');
  const prior = (await analyze(memory, 1)).proposal.resultMemoryId;
  await write(2, 'I moved away and now live in Quartz Valley.');
  const updated = await analyze(memory, 2, (task, input) => comparison(task, input, 'replaces', { change: 'update' }));
  const current = updated.proposal.resultMemoryId;
  assert.equal(status(memory, prior), 'superseded');
  await write(3, 'I have never lived in Quartz Valley.');
  const conflict = await analyze(memory, 3, (task, input) => comparison(task, input, 'conflicts', { stance: 'deny' }));
  const side = conflict.proposal.resultMemoryId;
  const recall = await memory.search('Zephyr Harbor', { sourceScope: scope(3), queryPerspective, now, persistTrace: false });
  assert.ok([current, side].every(id => recall.records.some(record => record.memoryId === id)), recall.context);
  assert.match(recall.context, /存在争议/u);
});

async function arrangeDisputedEvent() {
  const memory = fixture();
  const title = 'Harbor lantern rehearsal';
  const event = (text, revisionAction) => ({ ...preference(title, text),
    classification: { category: 'event' }, temporalState: 'historical', revisionAction });
  const originalText = 'The harbor lantern lit at eight during the rehearsal.';
  const conflictingText = 'The harbor lantern did not light at all during the rehearsal.';
  const first = await archive(memory, 1, originalText, event(originalText, 'add'));
  const second = await archive(memory, 2, conflictingText, event(conflictingText, 'contradict'));
  const [base, side] = [first, second].map(result => result.candidateResults[0].memoryId);
  let modelCalls = 0;
  await memory.withRepository(async repository => {
    const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: [side], organizeNewMemories: true });
    const generator = Object.assign(async request => {
      modelCalls++;
      const input = JSON.parse(request.input);
      const task = input.continuityEvents?.find(item => item.memoryId === side);
      assert.ok(task?.candidateIds.includes(base), 'organization includes the earlier statement');
      for (const evidence of [originalText, conflictingText]) assert.ok(request.input.includes(evidence));
      return { output: { structure: { proposals: [] }, relations: { proposals: [] }, continuity: { matches: [
        { memoryId: side, resolution: 'matched', candidateId: base, relation: 'contradicts', rationale: '「' + conflictingText + '」「' + originalText + '」 The reports disagree on whether the light came on.' },
      ] } } };
    }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });
    const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
    assert.equal(result.status, 'no-proposals', JSON.stringify({ status: result.status, reason: result.error || result.run.error_message }));
    assert.equal(result.run.metadata.organizationProgress.parts[0].continuity.status, 'completed');
  }, { sourceScope: scope(2) });
  assert.equal(modelCalls, 1);
  assert.deepEqual([status(memory, base), status(memory, side)], ['disputed', 'disputed']);
  return { memory, title, base, side, conflictingText };
}

test('an explicit conflicting event is bound to its earlier event by the combined organization call', async () => {
  const { memory, title, base, side, conflictingText } = await arrangeDisputedEvent();
  const recalled = await memory.search(title, { sourceScope: scope(2), queryPerspective, now, persistTrace: false, anchors: [base] });
  assert.ok([base, side].every(id => recalled.records.some(record => record.memoryId === id)), recalled.context);
  const raw = memory.listMemories({ kinds: ['utterance'], limit: 10 }).items.find(node => node.content === conflictingText);
  memory.deleteMemory(raw.id);
  assert.equal(status(memory, base), 'active');
  assert.equal(contradictions(memory, base).length, 0);
});

test('invalidating an event dispute clears its old binding and puts the remaining report back into organization', async t => {
  for (const [name, change] of [
    ['delete and restore', (memory, base) => { memory.deleteMemory(base); memory.restoreMemory(base); }],
    ['edit', (memory, base) => memory.editMemory(base, { content: 'The original report referred to a different rehearsal.' })],
  ]) await t.test(name, async () => {
    const { memory, base, side } = await arrangeDisputedEvent();
    change(memory, base);
    assert.deepEqual([status(memory, base), status(memory, side)], ['active', 'active']);
    memory.withRepository(repository => {
      for (const relation of ['same_thread', 'contradicts']) {
        assert.equal(repository.findEdge({ agentId, fromMemoryId: side, toMemoryId: base, relation }), null);
      }
      const remaining = repository.getMemory(side);
      assert.equal(remaining.metadata.eventContinuity, undefined);
      assert.equal(remaining.metadata.memoryDisputeSide, undefined);
      assert.equal(repository.getMemory(base).metadata.memoryDisputeBase, undefined);
      const selection = rankEventContinuityCandidates({ repository, agentId, memoryIds: [side] });
      assert.ok(selection.origins.some(row => row.memoryId === side));
    }, { sourceScope: scope(2) });
  });
});

test('technical DM and host-adapter chunks do not turn adjacent choices into independent contexts', async t => {
  for (const ingest of ['direct-user-agent-dm', 'host-adapter']) await t.test(ingest, async () => {
    const memory = fixture();
    const agent = { kind: 'agent', id: agentId, name: 'Suzu' };
    const texts = ['I just chose hojicha tea from the counter.', 'That tea is freshly made.',
      'I just got a refill of hojicha tea.', 'There is enough left for another cup.'];
    const times = ['08:00:00', '08:00:30', '08:01:00', '08:01:30'].map(time => `2026-09-21T${time}.000Z`);
    const sourceScope = ingest === 'direct-user-agent-dm' ? scope(texts.length) : undefined;
    if (sourceScope) {
      memory.appendEventSources({ scope: sourceScope, events: texts.map((text, i) => ({
        occurredAt: times[i], content: { text }, world: { id: 'conversation', frame: 'relational' },
        source: { version: 1, owner, recipientAgentId: agentId, eventId: `dm-${i}`, commitSequence: i + 1, spaceId: 'conversation',
          eventType: i % 2 ? 'agent/message' : 'user/message', sender: i % 2 ? agent : speaker,
          topology: { kind: ingest, participants: [speaker, agent] } },
      })) });
    } else {
      const identity = { spaceId: agentId, primaryUserId: speaker.id, primaryUserName: speaker.name,
        companionId: agentId, companionName: agent.name };
      memory.appendEvents([0, 2].flatMap(i => buildConversationTurnEvents({
        identity, hostId: 'chat-app', sessionId: 'same-session', turnId: `turn-${i}`,
        userMessage: { id: `user-${i}`, text: texts[i], occurredAt: times[i] },
        assistantMessage: { id: `assistant-${i}`, text: texts[i + 1], occurredAt: times[i + 1] },
      })));
    }
    for (const i of [0, 2]) {
      const archived = await memory.processPendingEvents({ sourceScope, chunkPolicy: { maximumCoreMessages: 2, flush: true,
        ...(!sourceScope && { hostId: 'chat-app', sessionId: 'same-session' }) },
        generator: async () => ({ output: { memories: [preference('Hojicha tea', texts[i], { evidenceMode: 'inferred', key: `hojicha-${i}` })] } }),
      });
      assert.equal(archived.messagesArchived, 2, JSON.stringify({ archived: archived.messagesArchived,
        processed: archived.eventsProcessed, chunk: archived.chunk, warnings: archived.warnings }));
      const analyzed = await memory.analyzePendingState({ sourceScope, generator: async request =>
        stateJudgmentFixture(request, (task, input) => {
          const candidate = input.candidates.find(row => task.candidateIds.includes(row.id) && row.anchor.evidenceOnly);
          return { matchRef: candidate?.id || '', row: { verdict: 'evidence', basis: 'choice', signal: 'active_choice' },
            formation: [{ level: 'selection_tendency', supportIds: [...task.comparisonMemoryIds, ...task.memoryIds],
              oppositionIds: [], reason: 'Two choices of hojicha tea.' }] };
        }) });
      assert.equal(analyzed.results.length, 1, JSON.stringify(analyzed.failures));
      const [result] = analyzed.results;
      assert.equal(result.preferenceProposal, null);
      assert.equal(result.request.metadata.outcome, 'accumulating');
      assert.equal(result.inferredPreference.preview.independentSupport, i ? 2 : 1);
      assert.equal(result.inferredPreference.preview.distinctSupportContexts, 1);
    }
  });
});

test('qualified behavior stays matchable across batches, earns independent preference levels, and recedes when evidence is removed', async () => {
  const memory = fixture();
  const tea = 'Yuzu tea';
  const behavior = { verdict: 'evidence', basis: 'choice', signal: 'active_choice', stance: 'affirm' };
  const write = (index, text, name, settings, occurredAt) => archive(memory, index, text,
    preference(name, text, settings), { occurredAt });
  const formation = (task, level) => [{ level, supportIds: [...task.comparisonMemoryIds, ...task.memoryIds], oppositionIds: [],
    reason: 'Separate voluntary choices of the same tea.' }];
  await write(1, 'At lunch I chose yuzu tea from the menu.', tea, { key: 'yuzu' }, '2026-09-21T04:00:00.000Z');
  const first = await analyze(memory, 1, task => ({ row: behavior, formation: formation(task, 'selection_tendency') }));
  assert.equal(first.request.metadata.outcome, 'accumulating', first.reason);
  assert.ok(!first.preferenceProposal);
  const key = first.request.canonical_key;
  await write(2, 'I chose citrus peel tea with dinner.', 'Citrus peel tea', { key: 'citrus-tea' }, '2026-09-21T10:00:00.000Z');
  const second = await analyze(memory, 2, (task, input) => {
    const candidate = input.candidates.find(row => task.candidateIds.includes(row.id) && row.anchor.title === tea);
    assert.ok(candidate?.anchor.evidenceOnly && candidate.current === null, 'the first observation is visible without a formal preference');
    assert.equal(task.comparisonMemoryIds.length, 1);
    return { matchRef: candidate.id, row: behavior, formation: formation(task, 'selection_tendency') };
  });
  assert.equal(second.request.canonical_key, key);
  assert.deepEqual([first.request.representation_layer, second.request.representation_layer], ['reported', 'reported']);
  assert.equal(second.proposal, null);
  assert.equal(second.preferenceProposal?.proposed_level, 'selection_tendency', JSON.stringify({
    reason: second.reason, proof: second.inferredPreference?.preview,
  }));
  assert.equal(second.preferenceProposal?.metrics.distinctSupportDays, 1);
  assert.equal(second.preferenceProposal?.metrics.distinctSupportContexts, 2);
  const tendency = second.preferenceProposal.resultMemoryId;
  assert.equal(memory.getMemory(tendency).memory.kind, 'derived_hypothesis');

  await write(3, 'Today I picked yuzu tea again when offered a choice.', tea,
    { evidenceMode: 'inferred', key: 'yuzu-again' }, '2026-09-22T08:00:00.000Z');
  const third = await analyze(memory, 3, (task, input) => {
    const candidate = input.candidates.find(row => task.candidateIds.includes(row.id) && row.current);
    assert.ok(candidate);
    return { matchRef: candidate.id, row: behavior, formation: formation(task, 'stable_preference') };
  });
  assert.equal(third.preferenceProposal?.proposed_level, 'stable_preference', third.reason);
  const stable = third.preferenceProposal.resultMemoryId;
  assert.equal(third.request.canonical_key, key);
  memory.deleteMemory(third.request.memoryIds[0]);
  assert.equal(status(memory, stable), 'deleted');
  assert.equal(status(memory, tendency), 'active');

  const keys = new Set([key]);
  for (const [index, reality, text] of [
    [4, 'dream', 'In a dream I picked yuzu tea at a café.'],
    [5, 'fictional', 'In the café story I picked yuzu tea.'],
    [6, 'roleplay', 'While playing the barista in our scene, I picked yuzu tea.'],
  ]) {
    await write(index, text, tea, { reality, evidenceMode: 'inferred', key: `yuzu-${reality}` }, `2026-09-22T09:0${index}:00.000Z`);
    const result = await analyze(memory, index, task => {
      assert.deepEqual(task.candidateIds, []);
      assert.deepEqual(task.comparisonMemoryIds, []);
      return { row: behavior, formation: formation(task, 'selection_tendency') };
    });
    assert.ok(!keys.has(result.request.canonical_key));
    keys.add(result.request.canonical_key);
    assert.equal(result.preferenceProposal, null);
  }
  memory.deleteMemory(second.request.memoryIds[0]);
  assert.equal(status(memory, tendency), 'deleted');
});

test('two model interpretations of the same original choice never establish an inferred preference', async () => {
  const memory = fixture();
  const text = 'Today I ordered the same mug of yuzu tea I just mentioned.';
  await archive(memory, 1, text, [
    preference('Yuzu tea', text, { evidenceMode: 'inferred', key: 'yuzu' }),
    preference('Citrus tea', 'Lin voluntarily chose yuzu tea today.', { evidenceMode: 'inferred', key: 'citrus' }),
  ]);
  const result = await memory.analyzePendingState({ sourceScope: scope(1), generator: async request =>
    stateJudgmentFixture(request, task => ({ matchRef: task.earlierTaskIds[0] || '',
      row: { verdict: 'evidence', basis: 'choice', signal: 'active_choice' }, formation: [{ level: 'selection_tendency',
        supportIds: [...task.memoryIds, ...task.memoryIds], oppositionIds: [], reason: 'The same order is mentioned again.' }],
    })) });
  assert.equal(result.results.length, 2, JSON.stringify(result.failures));
  assert.equal(result.results[0].request.canonical_key, result.results[1].request.canonical_key);
  assert.ok(result.results.every(row => row.request.metadata.outcome === 'accumulating' && !row.preferenceProposal));
  assert.equal(memory.listMemories({ kinds: ['derived_hypothesis'], limit: 10 }).items.length, 0);
});
