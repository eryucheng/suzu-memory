import assert from 'node:assert/strict';
import test from 'node:test';
import { extractionModelFixture } from '../../../test/support/extraction-fixtures.mjs';
import { createOpenAiCompatibleStructuredGenerator } from '../../providers/src/index.mjs';
import { createMemorySearchSession } from '../src/index.mjs';
import { agentId, candidate, event, fixture, occurredAt, process, requestPeople, scope } from './fixtures/agent-memory-extraction-helpers.mjs';

test('an explicit archive request limit of 24,000 stays hard through the service', async t => {
  for (const maximumRequestTokens of [undefined, 24_000]) {
    const memory = fixture(t, { ingestion: { maximumRequestTokens } });
    t.after(() => memory.close());
    const content = '这是一次项目验收。' + '甲'.repeat(12_300) + '项目已验收。';
    memory.appendEventSources({ scope, events: [event(1, 'mio', 'Mio', content)] });
    let calls = 0;
    const result = await memory.processPendingEvents({ sourceScope: scope, chunkPolicy: { flush: true }, generator: async request => {
      calls++;
      assert.match(request.modelInput, /项目已验收/u);
      assert.ok(request.budgetDiagnostics?.estimatedRequestTokens > 24_000);
      return { output: request.decodeOutput({ memories: [] }) };
    } });
    if (maximumRequestTokens === undefined) {
      assert.equal(calls, 1);
      assert.equal(result.messagesArchived, 1);
    } else {
      assert.equal(calls, 0);
      assert.equal(result.status, 'quarantined');
      assert.equal(result.quarantined[0].details.maximumRequestTokens, 24_000);
    }
  }
});

test('relative event dates and ranges flow from the model response through archive and recall', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  const weekRange = { offset: '1week', weekday: 3, through: { offset: '1week', weekday: 5 } };
  const scenarios = [
    ['和吴越改到下周三下午两点看展。', { ref: 'M0001', offset: '1week', weekday: 3, clock: '14:00' }],
    ['仓库改造下个月开工，具体日期待定。', { ref: 'M0002', offset: '1month' }],
    ['下一年办安全讲座，具体月份待定。', { ref: 'M0003', offset: '1year' }],
    ['已经和场地方确定办培训。', { ref: 'M0002', offset: '1month' }],
    ['下个月15号要签15号楼的施工合同。', { ref: 'M0005', offset: '1month', day: 15 }],
    ['新系统培训从下周三到周五连续进行。', { ref: 'M0006', ...weekRange, spansRange: true }],
    ['下周三到周五之间挑一天做计费验收，具体哪天待定。', { ref: 'M0007', ...weekRange }],
    ['我现在把项目验收报告发给你。', { ref: 'M0008', clock: 'now' }],
  ];
  memory.appendEventSources({ scope, events: scenarios.map(([text], index) => ({
    ...event(index + 1, 'agent-b', 'Mio', text),
    occurredAt: new Date(Date.parse(occurredAt) + index * 60_000).toISOString(),
  })) });
  const drafts = extractionModelFixture(scenarios.map(([content, time], index) => candidate({
    title: content, content, temporalState: time.clock === 'now' ? 'completed' : 'planned', actorRoles: [],
    sourceRefs: ['M000' + (index + 1)],
  }))).map(({ sourceRefs, ...draft }, index) => ({ ...draft, evidence: sourceRefs, time: scenarios[index][1] }));
  let calls = 0;
  const result = await memory.processPendingEvents({ sourceScope: scope, generator: createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://example.test', model: 'fixture', apiKey: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      calls++;
      const system = JSON.parse(body).messages[0].content;
      assert.doesNotMatch(system, /\bunit\??: /u);
      assert.match(system, /through\?: \{[\s\S]*?weekday\?: integer \(1–7\)/u);
      assert.ok(system.includes(JSON.stringify('^(-?\\d+)(day|week|month|year)$')));
      return Response.json({ choices: [{ finish_reason: 'stop',
        message: { content: JSON.stringify({ memories: drafts }) } }] });
    },
  }) });
  assert.equal(calls, 1);
  assert.equal(result.memoriesStored, scenarios.length);
  const [meeting, month, year, badTime, contract, training, acceptance, report] = result.candidateResults
    .map(({ memoryId }) => memory.getMemory(memoryId).memory);
  assert.equal(meeting.event_date, '2026-09-30');
  assert.equal(meeting.event_start, '2026-09-30T06:00:00.000Z');
  assert.deepEqual(month.metadata.eventTimeRange, { startDate: '2026-10-01', endDate: '2026-10-31', precision: 'month' });
  assert.deepEqual(year.metadata.eventTimeRange, { startDate: '2027-01-01', endDate: '2027-12-31', precision: 'year' });
  assert.equal(badTime.event_date, null);
  assert.equal(badTime.metadata.eventTimeRange, undefined);
  assert.equal(badTime.status, 'active');
  const expectedRange = { startDate: '2026-09-30', endDate: '2026-10-02' };
  assert.deepEqual(training.metadata.eventTimeRange, { ...expectedRange, precision: 'range', spansRange: true });
  assert.deepEqual(acceptance.metadata.eventTimeRange, { ...expectedRange, precision: 'range' });
  assert.equal(report.event_date, '2026-09-21');
  assert.equal(report.event_start, '2026-09-21T08:07:00.000Z');

  const options = { sourceScope: scope, now: '2026-09-22T10:00:00Z', persistTrace: false };
  const monthQuery = await memory.search('10月有哪些安排', options);
  assert.ok(monthQuery.candidates.some(item => item.memoryId === month.id && item.temporalRanking.timeScore === 1));
  assert.match(monthQuery.context, /事件月份：2026-10/u);
  const yearQuery = await memory.search('下一年有哪些计划', options);
  assert.ok(yearQuery.candidates.some(item => item.memoryId === year.id && item.temporalRanking.timeScore === 1));
  assert.match(yearQuery.context, /事件年份：2027/u);
  const dayQuery = await memory.search('2026年10月15日', options);
  assert.ok(!dayQuery.candidates.some(item => item.memoryId === month.id && item.temporalRanking.timeScore > 0));

  const search = async (args, extra = {}) => {
    const session = createMemorySearchSession({ memory, searchOptions: { ...options, options: { execution: 'worker' }, ...extra } });
    try {
      const response = await session.execute(args);
      assert.equal(response.status, 'ready', response.text);
      assert.ok(response.result, response.text);
      return { ...response.result, context: response.text, records: response.records };
    } finally { session.close(); }
  };
  const intervalQuery = { query: '下周三到周五有哪些安排',
    time: { offset: '1week', weekday: 3, through: { offset: '1week', weekday: 5 }, topic: '' } };
  const send = await search({ query: '项目验收报告', time: { offset: '0day', topic: '项目验收报告' } },
    { now: '2026-09-21T10:00:00Z' });
  const sentEvent = send.records.find(record => record.memoryId === report.id && record.text.includes(scenarios[7][0]));
  assert.match(sentEvent?.text || '', /事件日期：2026-09-21/u);
  const interval = await search(intervalQuery);
  assert.deepEqual(interval.temporal.coreWindow, expectedRange);
  assert.equal(interval.temporal.source, 'tool-arguments');
  assert.match(interval.context, /事件期间：2026-09-30 至 2026-10-02/u);
  assert.ok(interval.candidates.some(item => item.memoryId === acceptance.id && item.temporalRanking.timeScore === 1));
  const thursday = await search({ query: '下周四有哪些安排', time: { offset: '1week', weekday: 4, topic: '' } });
  assert.ok(thursday.records.some(record => record.memoryId === training.id));
  assert.ok(!thursday.records.some(record => record.memoryId === acceptance.id));

  const embeddingInputs = [];
  const embeddingProvider = async text => {
    embeddingInputs.push(text);
    return { vector: [1, 0], model: 'fixture' };
  };
  const day = await search({ query: '下个月15号有哪些安排', time: { offset: '1month', day: 15, topic: '' } }, { embeddingProvider });
  assert.deepEqual(day.temporal.coreWindow, { startDate: '2026-10-15', endDate: '2026-10-15' });
  assert.ok(day.records.some(record => record.memoryId === contract.id));
  assert.ok(!day.records.some(record => record.memoryId === month.id));
  assert.deepEqual(embeddingInputs, []);

  const topicSearch = await search({ query: '下个月15号楼要签什么合同',
    time: { offset: '1month', topic: '15号楼施工合同' } }, { embeddingProvider });
  assert.deepEqual(embeddingInputs, ['15号楼施工合同']);
  assert.deepEqual(topicSearch.temporal.coreWindow, { startDate: '2026-10-01', endDate: '2026-10-31' });
  assert.ok(topicSearch.records.some(record => record.memoryId === contract.id));

  embeddingInputs.length = 0;
  const sameText = await search({ query: '15号楼施工合同',
    time: { date: '2026-10-15', topic: '15号楼施工合同' } }, { embeddingProvider });
  assert.ok(sameText.records.some(record => record.memoryId === contract.id));
  assert.ok(!sameText.records.some(record => record.memoryId === training.id));
  assert.deepEqual(embeddingInputs, ['15号楼施工合同']);

  for (const [query, time, startDate, endDate] of [
    ['2026年10月有哪些安排', { date: '2026-10' }, '2026-10-01', '2026-10-31'],
    ['2027年有哪些安排', { date: '2027' }, '2027-01-01', '2027-12-31'],
    ['2026年9月到10月有哪些安排', { date: '2026-09..2026-10' }, '2026-09-01', '2026-10-31'],
  ]) {
    const result = await search({ query, time: { ...time, topic: '' } });
    assert.deepEqual(result.temporal.coreWindow, { startDate, endDate });
  }

  for (const time of [{ offset: '1month', day: 32 }, { date: '2026-02-29' },
    { offset: '1week', weekday: 3, through: { offset: '1week', weekday: 2 } }]) {
    await assert.rejects(search({ query: '施工合同', time: { ...time, topic: '施工合同' } }, { embeddingProvider }),
      { code: 'INVALID_MEMORY_QUERY' });
  }
  assert.deepEqual(embeddingInputs, ['15号楼施工合同']);

  for (const time of [undefined, null]) {
    const fallback = await search({ query: '15号楼的施工合同', time });
    assert.equal(fallback.temporal.matched, false);
    const contractRecord = fallback.records.find(record => record.memoryId === contract.id && record.text.includes(scenarios[4][0]));
    assert.match(contractRecord?.text || '', /事件日期：2026-10-15/u);
  }
  const elapsed = await search({ query: '两个月前有什么施工合同' }, { now: '2026-12-22T10:00:00Z' });
  assert.equal(elapsed.temporal.precision, 'approximate');
  assert.deepEqual(elapsed.temporal.coreWindow, { startDate: '2026-10-07', endDate: '2026-11-06' });

  const input = memory.listEventSourceInputs({ owner: scope.owner, spaceId: 'group-only', commitSequence: 6 }).items[0];
  memory.reviseEvent(input.external_id, { action: 'retract', revisionId: 'retract-training-source' });
  const after = await search(intervalQuery);
  assert.ok(!after.records.some(record => record.memoryId === training.id));
  assert.ok(after.records.some(record => record.memoryId === acceptance.id));
});

test('targetless reflections by an Agent or human persist and explicitly named objects stay bound', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  const texts = ['我觉得做夜班最难的是跟家人的时间错开。', '说不上来原因，回头想想还是有点感慨。',
    '一路走过来，回想一下还是觉得不容易。', '回想这次排练，我意识到自己一开始留的时间太短了。'];
  memory.appendEventSources({ scope, events: [
    ...texts.slice(0, 2).map((text, index) => event(index + 1, 'agent-b', 'Mio', text)),
    event(3, 'absent-human', 'Absent Human', texts[2], { sender: { kind: 'local-user', id: 'absent-human', name: 'Absent Human' } }),
    event(4, agentId, 'Suzu', texts[3]),
  ] });
  const memories = extractionModelFixture(texts.map((content, index) => candidate({ kind: 'reflection',
    title: ['夜班与家人时间冲突', '回顾近况', '回想走过的路', '复盘排练'][index], content, actorRoles: [],
    ...(index === 2 && { subjectRole: 'user', subjectName: 'Absent Human' }),
    ...(index === 3 && { subjectRole: 'agent', subjectName: 'Suzu' }), sourceRefs: ['M000' + (index + 1)],
  }))).map((draft, index) => ({ ...draft,
    target: index === 0 ? { world: '做夜班' } : index === 3 ? { world: '这次排练' } : null }));
  let calls = 0;
  const result = await memory.processPendingEvents({ sourceScope: scope, generator: async request => {
    calls++;
    assert.ok(request.modelSchema.properties.memories.items.properties.target);
    assert.ok(request.modelSchema.properties.memories.items.properties.category.enum.includes('reflection'));
    return { output: request.decodeOutput({ memories }) };
  } });
  assert.equal(calls, 1);
  assert.equal(result.stateAnalysisRequestsQueued, 0);
  assert.equal(result.memoriesStored, 4);
  const firstReflection = memory.getMemory(result.candidateResults[0].memoryId).memory;
  assert.equal(firstReflection.kind, 'reflection');
  assert.equal(firstReflection.subject_role, 'other');
  assert.equal(firstReflection.subject_key, 'agent-b');
  assert.equal(firstReflection.metadata.reflectionTarget.objectName, '做夜班');
  for (const [index, subjectRole, subjectKey] of [[1, 'other', 'agent-b'], [2, 'user', 'absent-human']]) {
    const detail = memory.getMemory(result.candidateResults[index].memoryId);
    assert.equal(detail.memory.kind, 'reflection');
    assert.equal(detail.memory.subject_role, subjectRole);
    assert.equal(detail.memory.subject_key, subjectKey);
    assert.equal(detail.memory.metadata.reflectionTarget, undefined);
    assert.deepEqual(detail.sources.map(source => source.content), [texts[index]]);
  }
  const ownReflection = memory.getMemory(result.candidateResults[3].memoryId).memory;
  assert.equal(ownReflection.kind, 'reflection');
  assert.equal(ownReflection.subject_role, 'agent');
  assert.equal(ownReflection.metadata.reflectionTarget.objectName, '这次排练');
  const utterances = memory.listMemories({ kinds: ['utterance'] }).items;
  assert.deepEqual(new Set(utterances.map(item => item.content)), new Set(texts));
});

test('a single extraction archives independent facts and their conditions from another Agent’s message', async t => {
  const memory = fixture(t);
  t.after(() => memory.close());
  const text = '林岚雨天爱听老爵士，晴天少听。她吃辣就胃疼。';
  memory.appendEventSources({ scope, events: [event(1, 'agent-b', 'Mio', text)] });
  const facts = [
    { category: 'preference', key: 'music-rain', content: '林岚雨天爱听老爵士，晴天少听。', evidence: ['M0001.1'] },
    { category: 'condition', key: 'spicy-stomach', content: '林岚吃辣就胃疼。', evidence: ['M0001.3'] },
  ];
  let calls = 0;
  const result = await memory.processPendingEvents({ sourceScope: scope, generator: createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://example.test', model: 'fixture', apiKey: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      calls += 1;
      const packet = JSON.parse(body);
      const source = packet.messages[1].content;
      const speaker = Object.entries(requestPeople(source)).find(([, labels]) => labels.includes('Mio'))?.[0];
      assert.ok(speaker);
      assert.ok(source.includes(speaker + '：〔1〕林岚雨天爱听老爵士，〔2〕晴天少听。〔3〕她吃辣就胃疼。'));
      assert.match(packet.messages[0].content, /\bevidence: Array<SourceRef> \(≥1 items\)/u);
      const memories = facts.map(({ category, key, content, evidence }) => ({
        title: content, content, classification: { category, key, label: content, target: null },
        subject: { ref: 'E1' }, actors: [], reality: 'real', evidenceMode: 'explicit', temporalState: 'current',
        revisionAction: 'add', time: null, confidence: 0.95, importance: 0.5, evidence,
      }));
      const output = { entities: [{ ref: 'E1', kind: 'person', name: '林岚', aliases: [],
        evidence: { sourceRef: 'M0001', quote: '林岚' } }], memories };
      return Response.json({ choices: [{ finish_reason: 'stop',
        message: { content: JSON.stringify(output) } }] });
    },
  }) });
  assert.equal(calls, 1);
  assert.equal(result.stateAnalysisRequestsQueued, 2);
  assert.deepEqual(result.candidateResults.map(item => item.candidate.content), facts.map(fact => fact.content));
  memory.withRepository(repository => {
    const requests = repository.listStateAnalysisRequests(agentId, { statuses: ['pending'] });
    assert.equal(new Set(requests.map(item => item.subject_key)).size, 1);
    for (const item of requests) {
      assert.match(item.subject_key, /^entity:/u);
      assert.equal(item.sourceIds.length, 1);
      const source = repository.getSource(item.sourceIds[0]);
      assert.equal(source.content, text);
      assert.equal(source.speaker, 'Mio');
      assert.equal(repository.getMemory(item.memoryIds[0]).metadata.eventSource.sender.id, 'agent-b');
    }
  });
});

test('English evidence retains language, names, quotation and source identity through archive and recall', async t => {
  const memory = fixture(t, { primaryUserId: '', userName: '' });
  t.after(() => memory.close());
  const raw = 'I painted a sunrise yesterday. I called it "A New Beginning".';
  memory.appendEventSources({ scope, events: [event(1, 'agent-b', 'Melanie', raw)] });
  const content = 'Melanie painted a sunrise—she named it "A New Beginning".';
  const { request, result } = await process(memory, [candidate({
    title: 'Melanie painted a sunrise', content, subjectName: 'Melanie',
    actorRoles: [{ role: 'experiencer', actorRole: 'other', actorName: 'Melanie', confidence: 1 }],
    eventDate: '2026-09-20',
  })]);
  assert.equal(result.memoriesStored, 1);
  const saved = memory.listMemories({ kinds: ['event'] }).items[0];
  assert.equal(saved.content, content);
  assert.equal(saved.subject_key, 'agent-b');
  const detail = memory.getMemory(saved.id);
  assert.equal(detail.sources[0].content, raw);
  const recalled = await memory.search('When did Melanie paint a sunrise?', { sourceScope: scope,
    now: '2026-09-22T10:00:00Z', persistTrace: false });
  assert.equal(recalled.status, 'ready');
  assert.ok(recalled.candidates.some(item => item.memoryId === saved.id));
  assert.match(recalled.context, /Melanie painted a sunrise/);
  assert.match(recalled.context, /A New Beginning/);
});

test('English name apostrophe typography preserves host identity through extraction and recall', async t => {
  const memory = fixture(t, { primaryUserId: '', userName: '' });
  t.after(() => memory.close());
  memory.appendEventSources({ scope, events: [event(1, 'agent-b', 'O’Neill', 'I visited the lighthouse museum.')] });
  const { result } = await process(memory, [candidate({ subjectName: "O'Neill", title: 'Museum visit',
    content: "O'Neill visited the lighthouse museum.",
    actorRoles: [{ role: 'experiencer', actorRole: 'other', actorName: "O'Neill", confidence: 1 }] })]);
  assert.equal(result.memoriesStored, 1);
  const saved = memory.listMemories({ kinds: ['event'] }).items[0];
  assert.equal(saved.subject_key, 'agent-b');
  assert.ok(memory.getMemory(saved.id).roles.every(actor => actor.actor_key === 'agent-b'));
  for (const name of ["O'Neill", 'O’Neill']) {
    const recalled = await memory.search(`When did ${name} visit the lighthouse museum?`, { sourceScope: scope,
      now: '2026-09-22T10:00:00Z', persistTrace: false });
    assert.equal(recalled.status, 'ready');
    assert.ok(recalled.candidates.some(item => item.memoryId === saved.id));
  }
});

test('named extraction preserves its narrative in storage, embeddings, presentation and recall', async t => {
  const memory = fixture(t, { primaryUserId: '', userName: '' });
  const raw = '我想独自练习《海边—灯塔》，时间是18:00–19:00，请Suzu来看。';
  memory.appendEventSources({ scope, events: [event(1, 'agent-b', 'Mio', raw)] });
  const title = 'Mio邀请Suzu看《海边—灯塔》练习';
  const content = 'Mio请Suzu看练习。Mio说：“我想独自练习《海边—灯塔》，时间是18:00–19:00。”';
  await process(memory, [candidate({ title, content })]);
  const saved = memory.listMemories({ kinds: ['event'] }).items[0];
  assert.equal(saved.content, content);
  assert.equal(saved.title, title);
  const detail = memory.getMemory(saved.id);
  assert.equal(detail.memory.content, content, 'The editor receives the stored narrative.');
  assert.equal(detail.memory.title, title);
  assert.equal(detail.sources[0].content, raw);
  const graph = memory.brainSnapshot();
  assert.equal(graph.nodes.find(n => n.id === saved.id).preview, content);
  const calls = [];
  const embeddingProvider = async text => { calls.push(text); return { model: 'perspective-test', vector: new Float32Array([1, 0]), usage: {} }; };
  embeddingProvider.model = 'perspective-test';
  embeddingProvider.dimensions = 2;
  await memory.syncEmbeddings({ embeddingProvider, memoryIds: [saved.id], sourceScope: scope });
  assert.deepEqual(calls, [`标题：${title}\n内容：${content}`]);
  const recallOptions = { sourceScope: scope, persistTrace: false, now: '2026-09-21T10:00:00Z',
    options: { heading: '我想起了：', guidance: '', maximumContextChars: 3000 } };
  const recalled = await memory.search('Mio Suzu 练习', recallOptions);
  assert.equal(recalled.status, 'ready');
  assert.ok(recalled.records.find(record => record.memoryId === saved.id)?.text.includes(content));
  const anchored = await memory.search('Mio Suzu 练习', { ...recallOptions, anchors: [saved.id] });
  assert.ok(anchored.records.find(record => record.memoryId === saved.id)?.text.includes(content));
  assert.equal(memory.getMemory(saved.id).memory.content, content);
});

test('the service uses its retrieval timezone for extraction while retaining UTC source instants', async t => {
  const memory = fixture(t, { retrieval: { timeZone: 'America/Los_Angeles' } });
  const source = { ...event(1, 'agent-b', 'Mio', '今天聊了灯塔博物馆。'), occurredAt: '2026-08-04T03:30:00.000Z' };
  memory.appendEventSources({ scope, events: [source] });
  const { request } = await process(memory, []);
  assert.match(request.input, /America\/Los_Angeles/);
  assert.match(request.input, /2026-08-03T20:30:00\.000-07:00/);
  const utterances = memory.listMemories({ kinds: ['utterance'] }).items;
  assert.equal(utterances.length, 1);
  assert.equal(utterances[0].event_start, source.occurredAt);
  const recalled = await memory.search('昨天聊了灯塔博物馆', { sourceScope: scope,
    now: '2026-08-04T19:00:00Z', persistTrace: false });
  assert.equal(recalled.status, 'ready');
  assert.ok(recalled.candidates.some(candidate => candidate.memoryId === utterances[0].id));
});
