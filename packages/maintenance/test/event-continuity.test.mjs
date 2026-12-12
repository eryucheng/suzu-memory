import assert from 'node:assert/strict';
import test from 'node:test';
import { rebuildAssociationGraph, eventContradictionIsGrounded } from '@suzu-memory/core';
import { rankEventContinuityCandidates, prepareEventContinuity, applyEventContinuity } from '@suzu-memory/analysis';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { runImmediateMemoryMaintenance, runEmbeddingMaintenance } from '../src/index.mjs';
import { fixture, matched } from './fixtures/event-continuity-helpers.mjs';

test('event progress shares identity across spaces, preserves records and reuses early embeddings', async t => {
  const f = fixture(t);
  const old = f.seed('event-1');
  await f.run();
  assert.equal(f.calls.length, 0);
  const next = f.seed('event-2', { worldId: 'room-b' });
  await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal(f.embeddings.length, 2);
  const stored = f.repository.getMemory(next.id);
  assert.equal(stored.canonical_key, f.repository.getMemory(old.id).canonical_key);
  assert.equal(stored.content, next.content);
  assert.equal(f.repository.getMemory(old.id).content, old.content);
  assert.equal(f.repository.getMemory(old.id).status, 'active');
  const edges = f.database.prepare("SELECT relation FROM memory_edges WHERE provenance = 'event-continuity-v1'").all();
  assert.deepEqual(edges.map(edge => edge.relation).sort(), ['completes', 'same_thread']);
  await runEmbeddingMaintenance({ repository: f.repository, agentId: 'owner', embeddingProvider: f.embeddingProvider });
  await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal(f.embeddings.length, 2);
});

test('automatic graph refresh preserves evidence-backed event continuity', async t => {
  const f = fixture(t), agentId = 'owner';
  const target = f.seed('event-1', { eventDate: '2026-09-02', content: '小林在冰桶旁找回了唐粟的钥匙。' });
  await f.run();
  const origin = f.seed('event-2', { eventDate: '2026-09-01', content: '小林回忆那串钥匙前一晚就落在冰桶旁。' });
  f.setDecision(({ memory, candidates: [previous] }) => ({ memoryId: memory.id, resolution: 'matched',
    candidateId: previous.id, relation: 'same_thread', rationale: '两条原话指向同一回钥匙遗落。' }));
  await f.run();

  const pair = { agentId, fromMemoryId: origin.id, toMemoryId: target.id, relation: 'same_thread' };
  const confirmed = f.repository.findEdge(pair);
  assert.equal(confirmed.provenance, 'event-continuity-v1');
  assert.equal(confirmed.metadata.evidenceSourceIds.length, 2);

  const refresh = await runEmbeddingMaintenance({ repository: f.repository, agentId, embeddingProvider: f.embeddingProvider });
  assert.equal(refresh.status, 'completed');
  assert.deepEqual(f.repository.findEdge(pair), confirmed);
  rebuildAssociationGraph({ repository: f.repository, agentId });
  assert.deepEqual(f.repository.findEdge(pair), confirmed);

  const edited = f.repository.editMemoryManually({ agentId, memoryId: target.id, patch: { title: '唐粟的钥匙在冰桶旁找到' } });
  assert.ok(edited.eventContinuityInvalidatedMemoryIds.includes(origin.id));
});

for (const scenario of ['open target', 'closed target', 'unbound quotations']) test(`event contradictions require two grounded reports and an open target: ${scenario}`, async t => {
  const f = fixture(t), agentId = 'owner';
  const old = f.seed('event-1', { title: '工作室备用钥匙', content: '那把备用钥匙已经交给小王了。' });
  await f.run();
  if (scenario === 'closed target') f.repository.updateMemoryStatus(old.id, 'superseded');
  const next = f.seed('event-2', { title: '工作室备用钥匙', content: '那把备用钥匙一直在我这里，没交给小王。' });
  const rationale = scenario === 'unbound quotations' ? '「昨天就寄出了」与「交给小王」不能同时成立。'
    : '「一直在我这里，没交给小王」与「已经交给小王了」描述同一把钥匙的不相容去向。';
  f.setDecision(({ memory, candidates: [target], input }) => {
    if (scenario === 'closed target') assert.deepEqual(input.events[0].closedDisputeCandidateIds, [old.id]);
    return { memoryId: memory.id, resolution: 'matched', candidateId: target.id, relation: 'contradicts', rationale };
  });
  const report = await f.run();
  const edge = f.repository.findEdge({ agentId, fromMemoryId: next.id, toMemoryId: old.id, relation: 'contradicts' });
  if (scenario === 'open target') {
    assert.equal(f.repository.getMemory(next.id).revision_action, 'add');
    assert.equal(f.repository.getMemory(old.id).status, 'disputed');
    assert.equal(f.repository.getMemory(next.id).status, 'disputed');
    assert.ok(edge);
    assert.deepEqual(report.repair, { requested: 0, repaired: 0, sentToReview: 0 });
  } else {
    assert.ok(!edge);
    const reason = scenario === 'closed target' ? 'event-contradiction-requires-open-target' : 'event-contradiction-requires-two-source-quotes';
    assert.deepEqual(report.repairReasons, { [reason]: 1 });
    assert.equal(report.reviews[0].reason, 'validation-failed');
  }
});

for (const [open, close, retry] of [['「', '」', false], ['“', '”', false], ['"', '"', true], [null, null, true]]) {
  test(`manual event contradictions bind projected quotations ${open ? open + close : 'from separate fields'}${retry ? ' on repair' : ''}`, async t => {
    const f = fixture(t), agentId = 'owner';
    const save = (id, role, key, day, text) => {
      const person = f.repository.ensureActorEntity({ agentId, actorRole: role, actorKey: key, displayName: role === 'agent' ? '助手' : '用户' }).entity;
      const content = { text, personSpans: [{ start_utf16: 0, end_utf16: 3, entity_id: person.id }] };
      const event = f.repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: id, content,
        reality: 'real', worldFrame: 'physical', worldId: 'office', evidenceMode: 'manual',
        subjectRole: role, subjectKey: key, knownAt: '2026-09-' + day + 'T08:00:00Z' });
      const source = f.repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id,
        content: '这段对话记录需要核对实际签到。' });
      f.repository.linkSource(id, source.id);
      return event;
    };
    const old = save('event-1', 'agent', agentId, '01', 'P20周二签到。');
    const next = save('event-2', 'user', 'participant', '02', 'P20说周五才有人签到。');
    let calls = 0;
    const report = await f.run({ memoryIds: [next.id], generator: async request => {
      calls++;
      const input = JSON.parse(request.modelInput);
      const shownOld = input.memories.find(memory => memory.title === old.id).content;
      const shownNew = input.memories.find(memory => memory.title === next.id).content;
      assert.match(shownOld, /^⟦P\d+⟧周二签到。$/u);
      assert.match(shownNew, /^⟦P\d+⟧说周五才有人签到。$/u);
      assert.notEqual(shownOld.slice(0, 4), shownNew.slice(0, 4));
      const first = retry && calls === 1;
      if (retry && !first) {
        assert.deepEqual(input.validationErrors[0].problems, ['event-contradiction-requires-two-source-quotes']);
        assert.equal(input.validationErrors[0].previousDecision.rationale, undefined);
      }
      return { output: { matches: [{ memoryId: next.id, candidateId: old.id, resolution: 'matched', relation: 'contradicts',
        ...(open ? { rationale: open + (first ? '凭空编造的日期' : shownNew.replace('。', '！')) + close + '与'
          + open + shownOld + close + '记录了不同日期。' }
          : { newQuote: first ? '凭空编造的日期' : shownNew, oldQuote: shownOld,
            rationale: '两份记录对"签到"日期的描述不相容。' }) }] } };
    } });
    assert.equal(calls, retry ? 2 : 1);
    assert.deepEqual(report.repair, { requested: retry ? 1 : 0, repaired: retry ? 1 : 0, sentToReview: 0 });
    assert.ok(f.repository.findEdge({ agentId, fromMemoryId: next.id, toMemoryId: old.id, relation: 'contradicts' }));
    const stored = f.repository.getMemory(next.id).metadata.eventContinuity.rationale;
    assert.match(stored, /「P20说周五才有人签到」.*「P20周二签到」/u);
    if (!open) assert.match(stored, /两份记录对"签到"日期的描述不相容/u);
    assert.doesNotMatch(stored, /⟦P\d+⟧/u);
    assert.equal(f.repository.getMemory(next.id).metadata.eventContinuity.personSpans.rationale.length, 2);
  });
}

test('event quotation punctuation and ellipses preserve the words and sentence boundaries', () => {
  const newer = { evidenceMode: 'manual', content: '周五才有人签到。另一次周六来访。' };
  const older = { evidenceMode: 'manual', content: '周二，已经有人签到。' };
  for (const rationale of ['“周五才有人签到！”与“周二,已经有人签到”',
    '"周五…签到"和"周二,已经有人签到"']) {
    assert.ok(eventContradictionIsGrounded(rationale, newer, older, [], []), rationale);
  }
  for (const rationale of ['「周五…周六来访」与「周二」', '「周六签到」与「周二」', '「周二」与「周五」']) {
    assert.equal(eventContradictionIsGrounded(rationale, newer, older, [], []), false, rationale);
  }

  // Typographic normalization: curly/straight quotes, English case, repeated/fullwidth spaces, NFKC ligatures & fullwidth letters.
  const typographicNew = { evidenceMode: 'manual', content: 'Lin’s  \t\u3000Museum Was “OPEN” for ＡＢＣ ﬁle review.' };
  const typographicOld = { evidenceMode: 'manual', content: 'Lin\'s museum was "CLOSED" for ABC file review.' };
  assert.ok(eventContradictionIsGrounded(
    '',
    typographicNew,
    typographicOld,
    [],
    [],
    undefined,
    undefined,
    ['Lin\'s museum was "open" for ABC file review', 'Lin’s MUSEUM WAS “closed” for ＡＢＣ ﬁle review'],
  ));

  // Newline across ellipsis must still be blocked, and identical quotes differing only by case/curly-quotes must be rejected.
  const multiLineNew = { evidenceMode: 'manual', content: '周五才有人签到\n周六来访' };
  assert.equal(eventContradictionIsGrounded('「周五…周六来访」与「周二」', multiLineNew, older, [], []), false);
  assert.equal(eventContradictionIsGrounded(
    '',
    typographicNew,
    typographicNew,
    [],
    [],
    undefined,
    undefined,
    ['Lin’s Museum Was “OPEN”', 'lin\'s museum was "open"'],
  ), false);
});

test('event contradiction end-to-end accepts curly quotes, case differences, and manual personSpans without repair', async t => {
  const f = fixture(t), agentId = 'owner';
  const old = f.seed('event-1', { title: 'Museum status', content: 'Lin’s note said the Museum Was “CLOSED” on Friday.' });
  await f.run();
  const next = f.seed('event-2', { title: 'Museum status', content: 'Lin\'s update said the museum was "OPEN" on Friday.' });
  f.setDecision(({ memory, candidates: [target] }) => ({
    memoryId: memory.id, resolution: 'matched', candidateId: target.id, relation: 'contradicts',
    newQuote: 'Lin’s update said the Museum Was “open”',
    oldQuote: 'Lin\'s note said the museum was "closed"',
  }));
  const report = await f.run();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(report.repair, { requested: 0, repaired: 0, sentToReview: 0 });
  assert.ok(f.repository.findEdge({ agentId, fromMemoryId: next.id, toMemoryId: old.id, relation: 'contradicts' }));
  assert.deepEqual([old.id, next.id].map(id => f.repository.getMemory(id).status), ['disputed', 'disputed']);

  // Manual mode with personSpans slices back accurately under case/quote normalization.
  const person = f.repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'lin', displayName: 'Lin' }).entity;
  const manualOld = f.repository.upsertMemory({
    id: 'manual-1', agentId, kind: 'event', layer: 'episodic', title: 'manual-1',
    content: { text: 'Lin’s file was OPEN.', personSpans: [{ start_utf16: 0, end_utf16: 3, entity_id: person.id }] },
    evidenceMode: 'manual', subjectRole: 'user', subjectKey: 'lin', knownAt: '2026-09-05T08:00:00Z',
  });
  const manualNew = f.repository.upsertMemory({
    id: 'manual-2', agentId, kind: 'event', layer: 'episodic', title: 'manual-2',
    content: { text: 'Lin’s ﬁle was CLOSED.', personSpans: [{ start_utf16: 0, end_utf16: 3, entity_id: person.id }] },
    evidenceMode: 'manual', subjectRole: 'user', subjectKey: 'lin', knownAt: '2026-09-06T08:00:00Z',
  });
  for (const id of ['manual-1', 'manual-2']) {
    const src = f.repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content: 'Manual audit note.' });
    f.repository.linkSource(id, src.id);
  }
  const manualReport = await f.run({
    memoryIds: [manualNew.id],
    generator: async request => {
      const input = JSON.parse(request.modelInput);
      const shownOld = input.memories.find(memory => memory.title === manualOld.id).content;
      const shownNew = input.memories.find(memory => memory.title === manualNew.id).content;
      return { output: { matches: [{
        memoryId: manualNew.id, resolution: 'matched', candidateId: manualOld.id, relation: 'contradicts',
        newQuote: shownNew.replace('’', "'").replace('ﬁle', 'file').toLowerCase(),
        oldQuote: shownOld.replace('’', "'").toLowerCase(),
      }] } };
    },
  });
  assert.deepEqual(manualReport.repair, { requested: 0, repaired: 0, sentToReview: 0 });
  assert.ok(f.repository.findEdge({ agentId, fromMemoryId: manualNew.id, toMemoryId: manualOld.id, relation: 'contradicts' }));
  assert.equal(f.repository.getMemory(manualNew.id).metadata.eventContinuity.personSpans.rationale.length, 2);
});

for (const resolution of ['new', 'ambiguous']) test(`similar events remain independent when ${resolution}`, async t => {
  const f = fixture(t);
  f.seed('event-1'); await f.run();
  f.seed('event-2');
  const report = await f.run({ generator: async request => {
    const { events } = JSON.parse(request.input);
    return { output: { matches: events.map(event => ({ memoryId: event.memoryId, resolution,
      candidateId: '', relation: '',
      rationale: '仅主题相同，无法认定同一具体事项。' })) } };
  } });
  assert.deepEqual(report.repair, { requested: 0, repaired: 0, sentToReview: 0 });
  const decision = f.repository.getMemory('event-2').metadata.eventContinuity;
  assert.equal(decision.resolution, resolution);
  assert.equal(decision.targetMemoryId, '');
  assert.equal(decision.relation, '');
  assert.deepEqual(decision.evidenceSourceIds, []);
  assert.notEqual(f.repository.getMemory('event-1').canonical_key, f.repository.getMemory('event-2').canonical_key);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE provenance = 'event-continuity-v1'").get().n, 0);
});

test('a new event with a link requests one repair and retains the contradiction for review', async t => {
  const f = fixture(t);
  f.seed('event-1');
  await f.run();
  f.seed('event-2');
  f.setDecision(({ memory, candidates: [previous] }) => ({ memoryId: memory.id,
    resolution: 'new', candidateId: previous.id, relation: 'completes', rationale: '这次收尾。' }));

  const result = await f.run();
  assert.deepEqual(result.repair, { requested: 1, repaired: 0, sentToReview: 1 });
  const applied = f.repository.getMemory('event-2').metadata.eventContinuity;
  assert.equal(applied.resolution, 'ambiguous');
  assert.equal(applied.targetMemoryId, '');
  assert.equal(applied.relation, '');
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE provenance='event-continuity-v1'").get().n, 0);
  const reviews = f.repository.listMaintenanceTasks('owner', { taskTypes: ['event-continuity-review'] });
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].review_state, 'pending');
  assert.match(JSON.stringify(reviews[0].result.diagnostics), /non-matched-decision-has-link/u);
});

test('another event’s history cannot hide this event’s missing leading candidate', async t => {
  const f = fixture(t);
  f.seed('dental-1', { title: '牙科复诊预约', content: '周三上午要去医院做牙科复查。' });
  f.seed('concert-2', { title: '周末音乐会门票', content: '买好了周六晚上的交响乐门票。' });
  f.seed('dental-5', { title: '刚做完牙科检查', content: '今天上午刚去医院把牙科复查做完了。' });
  f.seed('concert-6', { title: '准备看演出', content: '周六晚上去听交响乐。' });
  const agentId = 'owner';
  const selection = rankEventContinuityCandidates({ repository: f.repository, agentId, memoryIds: ['dental-5', 'concert-6'] });
  const origins = new Map(selection.origins.map(origin => [origin.memoryId, origin]));
  assert.equal(origins.get('dental-5').leadingCandidateId, 'dental-1');
  assert.equal(origins.get('concert-6').leadingCandidateId, 'concert-2');
  const { request } = prepareEventContinuity({ repository: f.repository, agentId, selection,
    historyMemoryIds: ['concert-2'], generator: f.generator });
  const events = new Map(JSON.parse(request.input).events.map(event => [event.memoryId, event]));
  assert.ok(events.get('dental-5').candidateIds.includes('concert-2'));
  assert.ok(!events.get('dental-5').candidateIds.includes('dental-1'));
  assert.equal(events.get('dental-5').candidateCoverage, 'limited');
  assert.equal(events.get('concert-6').candidateCoverage, undefined);
});

test('event candidates exclude other owners and incompatible fictional worlds', async t => {
  const f = fixture(t);
  f.seed('event-1', { agentId: 'other' });
  f.seed('event-2', { reality: 'fictional', worldId: 'story-a', worldFrame: 'fictional' }); await f.run();
  f.seed('event-3', { reality: 'fictional', worldId: 'story-b', worldFrame: 'fictional' }); await f.run();
  f.seed('event-4'); await f.run();
  assert.equal(f.calls.length, 0);
});

test('one batch resolves a chain in storage order and uses one matching call', async t => {
  const f = fixture(t);
  for (let i = 1; i <= 3; i++) f.seed(`event-${i}`, { queue: false });
  runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds: ['event-3', 'event-1', 'event-2'] });
  await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal(new Set([1, 2, 3].map(i => f.repository.getMemory(`event-${i}`).canonical_key)).size, 1);
});

test('shared candidates are transmitted once with complete source evidence', async t => {
  const f = fixture(t);
  for (let i = 1; i <= 5; i++) f.seed(`event-${i}`, { queue: false });
  const original = new Map([1, 2, 3, 4, 5].map(i => [`event-${i}`, f.repository.getMemoryDetail('owner', `event-${i}`)]));
  runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds: [...original.keys()] });
  await f.run();
  assert.equal(f.calls.length, 1);
  const input = JSON.parse(f.calls[0].input), byId = new Map(input.memories.map(memory => [memory.id, memory]));
  assert.equal(input.memories.length, 5);
  assert.equal(byId.size, 5);
  assert.deepEqual(input.events.map(event => event.memoryId), ['event-1', 'event-2', 'event-3', 'event-4', 'event-5']);
  for (const [id, detail] of original) {
    assert.equal(byId.get(id).content, detail.memory.content);
    assert.deepEqual(byId.get(id).sources.map(source => [source.id, source.content]), detail.sources.map(source => [source.id, source.content]));
  }
  for (const event of input.events) {
    assert.deepEqual(new Set(Object.keys(event)), new Set(['memoryId', 'candidateIds']));
    assert.deepEqual(new Set(event.candidateIds), new Set([...original.keys()].filter(id => id !== event.memoryId)));
  }
});

for (const reciprocal of [false, true]) test(`same-batch forward references share one event identity without repeated execution (reciprocal=${reciprocal})`, async t => {
  const f = fixture(t);
  f.seed('event-1'); await f.run();
  f.seed('event-2', { queue: false }); f.seed('event-3', { queue: false });
  runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds: ['event-2', 'event-3'] });
  f.setDecision(({ memory, candidates }) => {
    if (memory.id === 'event-3' && !reciprocal) return { memoryId: memory.id, resolution: 'new', candidateId: '',
      relation: '', rationale: '本条为同一事件的起点。' };
    const target = candidates.find(candidate => candidate.id === (memory.id === 'event-2' ? 'event-3' : 'event-2'));
    assert.ok(target, 'A same-batch event in the shared materials remains selectable.');
    return { memoryId: memory.id, resolution: 'matched', candidateId: target.id, relation: 'same_thread',
      rationale: '两条原文描述同一件具体事情。' };
  });
  await f.run();
  assert.equal(f.repository.getMemory('event-2').canonical_key, f.repository.getMemory('event-3').canonical_key);
  assert.notEqual(f.repository.getMemory('event-1').canonical_key, f.repository.getMemory('event-2').canonical_key);
  assert.equal(f.calls.length, 1);
  await f.run();
  assert.equal(f.calls.length, 1);
});

test('sharing materials never binds a match across incompatible fictional worlds, including repair', async t => {
  const f = fixture(t);
  for (const [id, worldId] of [['event-1', 'story-a'], ['event-2', 'story-a'], ['event-3', 'story-b'], ['event-4', 'story-b']]) {
    f.seed(id, { queue: false, reality: 'fictional', worldFrame: 'fictional', worldId });
  }
  runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds: ['event-1', 'event-2', 'event-3', 'event-4'] });
  await f.run({
    generator: async request => {
      const input = JSON.parse(request.input), byId = new Map(input.memories.map(memory => [memory.id, memory]));
      assert.equal(byId.size, 4);
      return { output: { matches: input.events.map(({ memoryId }) => ({ memoryId, resolution: 'matched',
        candidateId: 'event-3', relation: 'same_thread',
        rationale: '越过世界范围的错误判断。' })) } };
    } });
  assert.equal(f.repository.getMemory('event-2').metadata.eventContinuity.resolution, 'ambiguous');
  assert.equal(f.repository.getMemory('event-4').metadata.eventContinuity.resolution, 'matched');
  const edges = f.database.prepare("SELECT from_memory_id, to_memory_id FROM memory_edges WHERE provenance = 'event-continuity-v1'").all();
  assert.ok(edges.length);
  for (const edge of edges) assert.equal(f.repository.getMemory(edge.from_memory_id).world_id, f.repository.getMemory(edge.to_memory_id).world_id);
});

for (const fault of ['missing', 'duplicate', 'unexpected']) test(`keeps valid decisions when the initial response has ${fault} entries`, async t => {
  const f = fixture(t);
  f.seed('event-1'); await f.run();
  const memoryIds = ['event-2', 'event-3', 'event-4', 'event-5'];
  for (const id of memoryIds) f.seed(id, { queue: false });
  runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds });
  const prior = f.repository.getMemory('event-1').metadata.eventContinuity;
  const defectiveId = memoryIds.at(-1);
  const calls = [];
  const generator = async request => {
    const input = JSON.parse(request.input);
    calls.push(input);
    const memories = new Map(input.memories.map(memory => [memory.id, memory]));
    const matches = input.events.map(({ memoryId }) => matched(memories.get(memoryId), memories.get('event-1')));
    if (!input.validationErrors) {
      if (fault === 'missing') matches.pop();
      if (fault !== 'missing') matches.push({ memoryId: fault === 'duplicate' ? defectiveId : 'event-1',
        resolution: 'new', candidateId: '', relation: '', rationale: '这是一件独立事件。' });
    }
    return { output: { matches }, ...(fault === 'missing' && !input.validationErrors ? { metadata: { outputTruncated: true } } : {}) };
  };
  const part = await f.run({ generator });
  assert.deepEqual(part.coverage.initial, { expectedCount: 4, returnedCount: fault === 'missing' ? 3 : 5,
    missingMemoryIds: fault === 'missing' ? [defectiveId] : [], duplicateMemoryIds: fault === 'duplicate' ? [defectiveId] : [],
    unexpectedMemoryIds: fault === 'unexpected' ? ['event-1'] : [] });
  assert.equal(calls.length, fault === 'unexpected' ? 1 : 2);
  if (fault !== 'unexpected') {
    assert.deepEqual(calls[1].events.map(event => event.memoryId), [defectiveId]);
    assert.deepEqual(calls[1].events[0], calls[0].events.find(event => event.memoryId === defectiveId));
    assert.deepEqual(calls[1].validationErrors, [{ memoryId: defectiveId, problems: [`${fault}-decision`] }]);
  }
  for (const id of memoryIds) assert.equal(f.repository.getMemory(id).metadata.eventContinuity.targetMemoryId, 'event-1');
  assert.deepEqual(f.repository.getMemory('event-1').metadata.eventContinuity, prior);
});

test('a late-arriving account can reference an already stored event with a later knowledge date', async t => {
  const f = fixture(t);
  f.seed('event-9'); await f.run();
  f.seed('event-1');
  await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal(f.repository.getMemory('event-9').canonical_key, f.repository.getMemory('event-1').canonical_key);
});

test('retrying an older event carries its already linked descendants into the resolved identity', async t => {
  const f = fixture(t);
  f.seed('event-1'); await f.run();
  f.seed('event-2');
  f.setDecision(() => { throw new Error('temporary outage'); });
  await assert.rejects(f.run(), /temporary outage/);
  f.seed('event-3');
  f.setDecision(({ memory, candidates }) => {
    const target = candidates.find(candidate => candidate.id === (memory.id === 'event-3' ? 'event-2' : 'event-1'));
    return { memoryId: memory.id, resolution: 'matched', candidateId: target.id, relation: 'same_thread',
      rationale: '同一事项的进展。' };
  });
  await f.run({ memoryIds: ['event-3'] });
  assert.equal(f.repository.getMemory('event-3').canonical_key, f.repository.getMemory('event-2').canonical_key);
  await f.run();
  assert.equal(new Set([1, 2, 3].map(i => f.repository.getMemory(`event-${i}`).canonical_key)).size, 1);
});

test('an eligible event visible elsewhere in the packet is available for continuity', async t => {
  const f = fixture(t);
  const origin = f.seed('event-1', { queue: false });
  const visible = f.seed('event-2', { queue: false, worldId: 'room-b' });
  const selection = rankEventContinuityCandidates({ repository: f.repository, agentId: 'owner', memoryIds: [origin.id] });
  assert.deepEqual(selection.candidateIds, [], 'Ranking only runs against prior events for this origin.');
  const prepared = prepareEventContinuity({ repository: f.repository, agentId: 'owner', selection, historyMemoryIds: [visible.id] });
  const result = await applyEventContinuity({ repository: f.repository, agentId: 'owner', prepared, generator: f.generator });
  assert.equal(result.repair.requested, 0);
  assert.equal(f.repository.getMemory(origin.id).metadata.eventContinuity.targetMemoryId, visible.id);
});

test('coverage reports a strong omitted history item, while weak omitted history leaves the decision unchanged', async t => {
  const f = fixture(t);
  const weak = f.seed('event-1', { queue: false, title: '花盆搬到窗前', content: '昨晚给它浇水。' });
  const strong = f.seed('event-2', { queue: false, title: '订美术馆门票', content: '小明答应订票。' });
  const origin = f.seed('event-3', { queue: false, title: '订美术馆门票', content: '小明把票订好了。' });
  const selection = rankEventContinuityCandidates({ repository: f.repository, agentId: 'owner', memoryIds: [origin.id] });
  const prepare = id => prepareEventContinuity({ repository: f.repository, agentId: 'owner', selection, historyMemoryIds: [id] });
  assert.equal(JSON.parse(prepare(strong.id).request.input).events[0].candidateCoverage, undefined);
  const prepared = prepare(weak.id);
  assert.equal(JSON.parse(prepared.request.input).events[0].candidateCoverage, 'limited');
  f.setDecision(({ memory, candidates, input }) => input.validationErrors
    ? { memoryId: memory.id, resolution: 'new', rationale: '原话明确这是独立的新安排。', candidateId: '', relation: '' }
    : { ...matched(memory, candidates[0]), relation: '' });
  const result = await applyEventContinuity({ repository: f.repository, agentId: 'owner', prepared, generator: f.generator });
  const sent = f.calls.map(call => JSON.parse(call.input).events[0]);
  assert.deepEqual(sent[1], sent[0]);
  assert.deepEqual(result.repair, { requested: 1, repaired: 1, sentToReview: 0 });
  assert.equal(result.results[0].resolution, 'new');
});

test('embedding-only follow-ups do not schedule event analysis', t => {
  const f = fixture(t);
  f.seed('event-1', { queue: false });
  runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds: ['event-1'],
    followUpTaskTypes: ['memory-embedding'], planConsolidation: false });
  assert.deepEqual(f.repository.listMaintenanceTasks('owner').map(task => task.task_type), ['memory-embedding']);
});

test('retracted historical evidence is excluded from event candidates', async t => {
  const f = fixture(t);
  f.seed('event-1'); await f.run();
  f.database.prepare("UPDATE source_records SET lifecycle = 'retracted'").run();
  f.seed('event-2');
  await f.run();
  assert.equal(f.calls.length, 0);
});

test('event matching uses local references and binds all active evidence without model citations', async t => {
  const f = fixture(t);
  const historical = f.seed(`event-1-${'a'.repeat(512)}`, { content: '小明提出一起整理书单。' });
  await f.run();
  const incoming = f.seed(`event-2-${'b'.repeat(512)}`, { content: '我和小明已完成之前约定的书单。' });
  const extra = f.repository.upsertSource({ agentId: 'owner', sourceKind: 'conversation', externalId: 'more-evidence', content: '两人确认了书单。' });
  f.repository.linkSource(incoming.id, extra.id);
  const evidence = [historical, incoming].map(memory => f.repository.getMemoryDetail('owner', memory.id).sources);
  let calls = 0, limit;
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'test-key', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      assert.ok(body.length <= limit, 'The transmitted request fits the configured budget.');
      const payload = JSON.parse(body);
      const { messages } = payload;
      const input = JSON.parse(messages[1].content);
      const memory = input.memories.find(row => row.content === incoming.content);
      const candidate = input.memories.find(row => row.content === historical.content);
      assert.notEqual(memory.id, incoming.id);
      assert.notEqual(candidate.id, historical.id);
      assert.deepEqual(input.events[0].candidateIds, [candidate.id]);
      assert.equal(input.events[0].memoryId, memory.id);
      for (const [row, sources] of [[candidate, evidence[0]], [memory, evidence[1]]]) {
        assert.deepEqual(row.sources.map(source => source.content), sources.map(source => source.content));
        assert(row.sources.every((source, i) => source.id !== sources[i].id));
      }
      calls++;
      assert.match(payload.messages[0].content, /\bmatches: Array<[\s\S]*?\bmemoryId: [\s\S]*?\bresolution: [\s\S]*?\bcandidateId\?: [\s\S]*?\brelation\?: /u);
      assert.doesNotMatch(payload.messages[0].content, /\brationale\??:/u);
      const match = matched(memory, candidate);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ matches: [match] }) } }] });
    },
  });
  const prepared = await f.prepare({ memoryIds: [incoming.id], generator });
  limit = generator.measureRequest(prepared.request) + 1000;
  assert.ok(prepared.request.input.length + prepared.request.systemPrompt.length + JSON.stringify(prepared.request.schema).length > limit,
    'Canonical IDs exceed the budget even though the complete compact request fits.');
  await f.run({ generator, maximumRequestCharacters: limit });
  assert.equal(calls, 1);
  const decision = f.repository.getMemory(incoming.id).metadata.eventContinuity;
  assert.equal(decision.targetMemoryId, historical.id);
  assert.deepEqual(new Set(decision.evidenceSourceIds), new Set(evidence.flat().map(source => source.id)));
  assert.equal(f.repository.getMemory(incoming.id).content, incoming.content);
  await f.run({ generator, maximumRequestCharacters: limit });
  assert.equal(calls, 1, 'A completed batch does not repeat matching or repair.');
});

test('explicit event candidates preserve mixed-space evidence and reuse the repair prompt', async t => {
  const repairPrompts = new Set();
  for (const count of [16, 3]) {
    const f = fixture(t);
    const ids = Array.from({ length: count }, (_, index) => f.seed(`event-${index + 1}`, { queue: false,
      worldId: index === count - 1 ? 'different-room' : 'room-a', worldFrame: index === count - 1 ? 'relational' : 'physical' }).id);
    runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds: ids });
    let current, calls = 0;
    const native = createOpenAiCompatibleStructuredGenerator({
      connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
      fetchImpl: async (_url, { body }) => {
        const payload = JSON.parse(body), wire = JSON.parse(payload.messages[1].content);
        const { memoryDefaults, ...material } = wire;
        assert.ok(memoryDefaults);
        material.memories = wire.memories.map(memory => ({ ...memoryDefaults, ...memory,
          sources: memory.sources.map(source => ({ occurredAt: null, knownAt: source.occurredAt ?? null, ...source })) }));
        const canonical = JSON.parse(current.input), restored = current.decodeOutput(material);
        assert.deepEqual(restored, canonical, 'Packing preserves evidence and all allowed candidates in order.');
        assert.ok(!Object.hasOwn(wire, 'candidatePools'));
        const eventRef = /^e[1-9][0-9]*$/u;
        for (const { memoryId, candidateIds } of wire.events) {
          assert.match(memoryId, eventRef);
          assert.ok(candidateIds.length && candidateIds.every(id => eventRef.test(id) && id !== memoryId));
        }
        const system = payload.messages[0].content;
        assert.match(system, /\bmemoryId: nonempty string\b(?! matching)/u);
        assert.match(system, /\bcandidateId\?: string\b(?! matching)/u);
        if (++calls === 1) {
          assert.equal(wire.memories.find(memory => memory.worldId === 'different-room').worldFrame, 'relational');
        } else {
          assert.ok(canonical.validationErrors);
          repairPrompts.add(payload.messages[0].content);
        }
        const byId = new Map(material.memories.map(memory => [memory.id, memory]));
        const matches = material.events.map(event => matched(byId.get(event.memoryId), byId.get(event.candidateIds[0])));
        if (calls === 1) matches[0].candidateId = material.memories[0].sources[0].id;
        return Response.json({ choices: [{ message: { content: JSON.stringify({ matches }) } }] });
      },
    });
    const generator = Object.assign(request => { current = request; return native(request); }, { measureRequest: native.measureRequest });
    const result = await f.run({ generator });
    assert.equal(calls, 2);
    assert.equal(result.repair.repaired, 1);
    assert.deepEqual(result.repairReasons, { 'candidate-is-not-available-for-this-event': 1 });
    assert.ok(f.repository.getMemory('event-2').metadata.eventContinuity);
  }
  assert.equal(repairPrompts.size, 1);
});
