import assert from 'node:assert/strict';
import test from 'node:test';
import { runImmediateMemoryMaintenance } from '../src/index.mjs';
import { fixture } from './fixtures/event-continuity-helpers.mjs';

test('non-matched rationale decodes candidate people while rejecting out-of-scope references', async t => {
  const f = fixture(t), agentId = 'owner';
  const lin = f.repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'person-lin', displayName: '林岚' }).entity;
  const zhou = f.repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'person-zhou', displayName: '周野' }).entity;
  const seedWithPerson = (id, entity, text, options = {}) => {
    const memory = f.repository.upsertMemory({
      id, agentId, kind: 'event', layer: 'episodic', title: id,
      content: { text, personSpans: [{ start_utf16: 0, end_utf16: entity.canonical_name.length, entity_id: entity.id }] },
      reality: options.reality || 'real', worldFrame: options.worldFrame || 'physical', worldId: options.worldId || 'room-a',
      subjectRole: 'other', subjectKey: options.subjectKey || `entity:${entity.id}`,
      knownAt: options.knownAt || '2026-09-01T08:00:00.000Z',
    });
    const source = f.repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content: text });
    f.repository.linkSource(memory.id, source.id);
    return memory;
  };
  const candidate = seedWithPerson('event-1', zhou, '周野周三去了书店。', { knownAt: '2026-09-01T08:00:00.000Z' });
  await f.run({ memoryIds: [candidate.id] });
  const incoming = seedWithPerson('event-2', lin, '林岚周五准备看展。', { knownAt: '2026-09-02T08:00:00.000Z' });
  const report = await f.run({
    memoryIds: [incoming.id],
    generator: async request => {
      const input = JSON.parse(request.input);
      const linRef = input.memories.find(memory => memory.id === incoming.id)?.subject;
      const zhouRef = input.memories.find(memory => memory.id === candidate.id)?.subject;
      assert.ok(linRef && zhouRef && linRef !== zhouRef);
      assert.ok(input.people[linRef] && input.people[zhouRef]);
      return { output: { matches: [{ memoryId: incoming.id, resolution: 'new', candidateId: '', relation: '',
        rationale: `⟦${linRef}⟧的看展安排与候选事件中⟦${zhouRef}⟧去书店无关。` }] } };
    },
  });
  assert.deepEqual(report.repair, { requested: 0, repaired: 0, sentToReview: 0 });
  const continuity = f.repository.getMemory(incoming.id).metadata.eventContinuity;
  assert.equal(continuity.resolution, 'new');
  assert.doesNotMatch(continuity.rationale, /⟦P\d+⟧/u);
  assert.equal(continuity.personSpans.rationale.length, 2);
  assert.deepEqual(new Set(continuity.personSpans.rationale.map(span => span.entity_id)), new Set([lin.id, zhou.id]));

  // Unassigned or cross-world references outside this event's candidates must still fail validation.
  const other = seedWithPerson('event-3', lin, '林岚周六去登山。', { knownAt: '2026-09-03T08:00:00.000Z' });
  const fictional = f.repository.upsertEntity({
    agentId, kind: 'person', canonicalName: '虚构主角',
    metadata: { world: { reality: 'fictional', worldId: 'novel-a', worldFrame: 'fictional' } },
  });
  const fictional1 = seedWithPerson('event-4', fictional, '虚构主角出发去北方。', {
    reality: 'fictional', worldId: 'novel-a', worldFrame: 'fictional', knownAt: '2026-09-01T08:00:00.000Z',
  });
  await f.run({ memoryIds: [fictional1.id] });
  const fictional2 = seedWithPerson('event-5', fictional, '虚构主角抵达北方。', {
    reality: 'fictional', worldId: 'novel-a', worldFrame: 'fictional', knownAt: '2026-09-03T08:00:00.000Z',
  });
  let fictionalRef = '';
  const invalidReport = await f.run({
    memoryIds: [other.id, fictional2.id],
    generator: async request => {
      const input = JSON.parse(request.input);
      fictionalRef ||= input.memories.find(memory => memory.id === fictional2.id)?.subject || '';
      assert.ok(fictionalRef);
      return { output: { matches: input.events.map(({ memoryId }) => memoryId === other.id
        ? { memoryId: other.id, resolution: 'new', candidateId: '', relation: '',
          rationale: `与另一个世界里的⟦${fictionalRef}⟧无关。` }
        : { memoryId: fictional2.id, resolution: 'new', candidateId: '', relation: '',
          rationale: '与⟦P99⟧的安排无关。' }) } };
    },
  });
  assert.deepEqual(invalidReport.repair, { requested: 2, repaired: 0, sentToReview: 2 });
  assert.deepEqual(invalidReport.repairReasons, { 'event-person-reference-invalid': 2 });
  assert.equal(f.repository.getMemory(other.id).metadata.eventContinuity.resolution, 'ambiguous');
  assert.equal(f.repository.getMemory(fictional2.id).metadata.eventContinuity.resolution, 'ambiguous');
});

test('same-batch reciprocal contradictions settle cleanly into one dispute anchor and one side', async t => {
  const f = fixture(t), agentId = 'owner';
  const e1 = f.seed('event-1', { queue: false, title: '钥匙去向', content: '那把钥匙已经交给小王了。' });
  const e2 = f.seed('event-2', { queue: false, title: '钥匙去向', content: '那把钥匙一直在我这里，没交给小王。' });
  runImmediateMemoryMaintenance({ repository: f.repository, agentId, memoryIds: [e1.id, e2.id] });
  f.setDecision(({ memory }) => memory.id === e1.id
    ? { memoryId: e1.id, resolution: 'matched', candidateId: e2.id, relation: 'contradicts',
      newQuote: '那把钥匙已经交给小王了', oldQuote: '一直在我这里，没交给小王', rationale: '两份说法互相矛盾。' }
    : { memoryId: e2.id, resolution: 'matched', candidateId: e1.id, relation: 'contradicts',
      newQuote: '一直在我这里，没交给小王', oldQuote: '那把钥匙已经交给小王了', rationale: '两份说法互相矛盾。' });

  const report = await f.run();
  assert.equal(report.status, 'completed');
  assert.deepEqual(report.repair, { requested: 0, repaired: 0, sentToReview: 0 });
  const stored1 = f.repository.getMemory(e1.id);
  const stored2 = f.repository.getMemory(e2.id);
  assert.equal(stored1.status, 'disputed');
  assert.equal(stored2.status, 'disputed');
  assert.equal(stored1.metadata.memoryDisputeBase, true);
  assert.equal(stored1.metadata.memoryDisputeSide, undefined);
  assert.equal(stored2.metadata.memoryDisputeSide, true);
  assert.equal(stored2.metadata.memoryDisputeBase, undefined);
  assert.equal(stored1.canonical_key, stored2.canonical_key);
  assert.ok(f.repository.findEdge({ agentId, fromMemoryId: e2.id, toMemoryId: e1.id, relation: 'contradicts' }));
});

for (const repaired of [true, false]) test(`same-batch peer referencing a dispute side avoids rollback (repaired=${repaired})`, async t => {
  const f = fixture(t), agentId = 'owner';
  const e0 = f.seed('event-1', { title: '钥匙去向', content: '那把备用钥匙已经交给小王了。' });
  await f.run();
  const e1 = f.seed('event-2', { queue: false, title: '钥匙去向', content: '那把备用钥匙一直在我这里，没交给小王。' });
  const e2 = f.seed('event-3', { queue: false, title: '钥匙去向', content: '后来我又确认了一遍钥匙的去向。' });
  runImmediateMemoryMaintenance({ repository: f.repository, agentId, memoryIds: [e1.id, e2.id] });
  f.setDecision(({ memory, input }) => {
    if (memory.id === e1.id) {
      return { memoryId: e1.id, resolution: 'matched', candidateId: e0.id, relation: 'contradicts',
        newQuote: '一直在我这里，没交给小王', oldQuote: '已经交给小王了', rationale: '与旧说法不相容。' };
    }
    if (input.validationErrors) {
      assert.deepEqual(input.validationErrors[0].problems, ['event-target-is-dispute-side']);
      if (repaired) return { memoryId: e2.id, resolution: 'matched', candidateId: e0.id, relation: 'same_thread', rationale: '延续原始钥匙去向事项。' };
    }
    return { memoryId: e2.id, resolution: 'matched', candidateId: e1.id, relation: 'same_thread', rationale: '延续同批争议记录。' };
  });

  const report = await f.run();
  assert.equal(report.status, 'completed');
  assert.deepEqual(report.repairReasons, { 'event-target-is-dispute-side': 1 });
  assert.deepEqual(report.repair, { requested: 1, repaired: repaired ? 1 : 0, sentToReview: repaired ? 0 : 1 });
  assert.equal(f.repository.getMemory(e0.id).metadata.memoryDisputeBase, true);
  assert.equal(f.repository.getMemory(e1.id).metadata.memoryDisputeSide, true);
  assert.equal(f.repository.getMemory(e1.id).metadata.memoryDisputeBase, undefined);
  assert.equal(f.repository.getMemory(e2.id).metadata.eventContinuity.resolution, repaired ? 'matched' : 'ambiguous');
  if (repaired) assert.equal(f.repository.getMemory(e2.id).metadata.eventContinuity.targetMemoryId, e0.id);
});

test('same-batch chained contradictions never create a dual-state dispute base and side node', async t => {
  const f = fixture(t), agentId = 'owner';
  const e3 = f.seed('event-1', { title: '会议日期', content: '项目评审定在周二上午举行。' });
  await f.run();
  const e1 = f.seed('event-2', { queue: false, title: '会议日期', content: '项目评审改在周四下午举行。' });
  const e2 = f.seed('event-3', { queue: false, title: '会议日期', content: '项目评审一直定在周五晚上举行。' });
  runImmediateMemoryMaintenance({ repository: f.repository, agentId, memoryIds: [e1.id, e2.id] });
  f.setDecision(({ memory, input }) => {
    if (memory.id === e2.id) {
      return { memoryId: e2.id, resolution: 'matched', candidateId: e3.id, relation: 'contradicts',
        newQuote: '一直定在周五晚上举行', oldQuote: '定在周二上午举行', rationale: '与周二上午矛盾。' };
    }
    if (input.validationErrors) {
      assert.deepEqual(input.validationErrors[0].problems, ['event-contradiction-chain-conflict']);
    }
    return { memoryId: e1.id, resolution: 'matched', candidateId: e2.id, relation: 'contradicts',
      newQuote: '改在周四下午举行', oldQuote: '一直定在周五晚上举行', rationale: '与周五晚上矛盾。' };
  });

  const report = await f.run();
  assert.equal(report.status, 'completed');
  assert.deepEqual(report.repairReasons, { 'event-contradiction-chain-conflict': 1 });
  assert.deepEqual(report.repair, { requested: 1, repaired: 0, sentToReview: 1 });
  for (const id of [e1.id, e2.id, e3.id]) {
    const node = f.repository.getMemory(id);
    assert.ok(!(node.metadata?.memoryDisputeBase && node.metadata?.memoryDisputeSide), `${id} must not hold both dispute flags`);
  }
  assert.equal(f.repository.getMemory(e3.id).metadata.memoryDisputeBase, true);
  assert.equal(f.repository.getMemory(e2.id).metadata.memoryDisputeSide, true);
  assert.equal(f.repository.getMemory(e1.id).metadata.eventContinuity.resolution, 'ambiguous');
});

test('an existing dispute anchor cannot initiate a new contradiction when re-evaluated', async t => {
  const f = fixture(t), agentId = 'owner';
  const e3 = f.seed('event-1', { title: '钥匙去向', content: '那把备用钥匙锁在公司保险箱里。' });
  await f.run({ memoryIds: [e3.id] });
  const e1 = f.seed('event-2', { title: '钥匙去向', content: '那把备用钥匙已经交给小王了。' });
  await f.run({
    memoryIds: [e1.id],
    generator: async () => ({ output: { matches: [{ memoryId: e1.id, resolution: 'new', candidateId: '', relation: '', rationale: '' }] } }),
  });
  const e2 = f.seed('event-3', { queue: false, title: '钥匙去向', content: '那把备用钥匙一直在我这里，没交给小王。' });
  await f.run({
    memoryIds: [e2.id],
    generator: async () => ({ output: { matches: [{ memoryId: e2.id, resolution: 'matched', candidateId: e1.id,
      relation: 'contradicts', newQuote: '一直在我这里，没交给小王', oldQuote: '已经交给小王了', rationale: '不相容。' }] } }),
  });
  assert.equal(f.repository.getMemory(e1.id).metadata.memoryDisputeBase, true);
  const meta = { ...f.repository.getMemory(e1.id).metadata };
  delete meta.eventContinuity;
  f.database.prepare('UPDATE memory_nodes SET metadata_json = ? WHERE id = ?').run(JSON.stringify(meta), e1.id);

  const report = await f.run({
    memoryIds: [e1.id],
    generator: async request => {
      const event = JSON.parse(request.input).events.find(item => item.memoryId === e1.id);
      assert.ok(event.candidateIds.includes(e3.id));
      assert.deepEqual(new Set(event.closedDisputeCandidateIds), new Set(event.candidateIds));
      return { output: { matches: [{ memoryId: e1.id, resolution: 'matched', candidateId: e3.id, relation: 'contradicts',
        newQuote: '已经交给小王了', oldQuote: '锁在公司保险箱里', rationale: '试图制造双态。' }] } };
    },
  });
  assert.deepEqual(report.repairReasons, { 'event-contradiction-requires-open-target': 1 });
  assert.equal(f.repository.getMemory(e1.id).metadata.memoryDisputeBase, true);
  assert.equal(f.repository.getMemory(e1.id).metadata.memoryDisputeSide, undefined);
});
