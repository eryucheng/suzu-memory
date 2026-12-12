import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { resolveTemporalQuery, retrieveMemories } from '../src/index.mjs';
import { createRetrievalQueryPlan } from '../src/query-plan.mjs';
import { isScheduleOverview } from '../src/temporal-query.mjs';
import { prefilterCandidateIds } from '../src/candidate-prefilter.mjs';
import { prepareLexicalQuery } from '../src/query.mjs';
import { createSeedLexicalScorer } from '../src/seed-routes.mjs';
import { memoryKnownBy } from '../src/temporal-ranking.mjs';

test('yearless Chinese and English recall dates use the most recent occurrence', () => {
  const now = new Date('2027-01-08T12:00:00+08:00');
  for (const query of ['12月25号聊了什么', 'What happened on December 25?', 'What happened on the 25th of December?']) {
    const temporal = resolveTemporalQuery(query, now);
    assert.equal(temporal.startDate, '2026-12-25', query);
    assert.equal(temporal.endDate, '2026-12-25', query);
  }
  for (const query of ['What happened in December?', 'What happened during December?']) {
    const temporal = resolveTemporalQuery(query, now);
    assert.equal(temporal.startDate, '2026-12-01', query);
    assert.equal(temporal.endDate, '2026-12-31', query);
  }
  const combined = resolveTemporalQuery('What happened in December and January?', now);
  assert.equal(combined.startDate, '2026-12-01');
  assert.equal(combined.endDate, '2027-01-31');
});

test('explicit years and current calendar periods retain their meaning', () => {
  const now = new Date('2027-01-08T12:00:00+08:00');
  for (const query of ['2027年12月25号', '2027-12-25', 'December 25, 2027', '今年12月25号']) {
    assert.equal(resolveTemporalQuery(query, now).startDate, '2027-12-25', query);
  }
  assert.equal(resolveTemporalQuery('明年12月25号', now).startDate, '2028-12-25');
  assert.equal(resolveTemporalQuery('去年12月25号', now).startDate, '2026-12-25');
  assert.equal(resolveTemporalQuery('in December 2027', now).startDate, '2027-12-01');
  assert.equal(resolveTemporalQuery('in January', now).startDate, '2027-01-01');
  assert.equal(resolveTemporalQuery('1月8号', now).startDate, '2027-01-08');
  assert.equal(resolveTemporalQuery('明天', now).startDate, '2027-01-09');
});

test('yearless leap dates find a valid past occurrence', () => {
  const now = new Date('2026-01-08T12:00:00+08:00');
  assert.equal(resolveTemporalQuery('2月29号聊了什么', now).startDate, '2024-02-29');
  assert.equal(resolveTemporalQuery('What happened on February 29?', now).startDate, '2024-02-29');
});

test('an invalid date with an explicit year never falls back to another year', () => {
  const now = new Date('2027-01-08T12:00:00+08:00');
  for (const query of ['2027年2月29号', '2027-02-29', 'February 29, 2027', '今年2月29号', '2月30号']) {
    assert.equal(resolveTemporalQuery(query, now).matched, false, query);
  }
  assert.equal(resolveTemporalQuery('2028年2月29号', now).startDate, '2028-02-29');
});

test('calendar year selection uses the query timezone at New Year', () => {
  const now = new Date('2026-12-31T16:30:00Z');
  assert.equal(resolveTemporalQuery('12月31号', now, 'Asia/Shanghai').startDate, '2026-12-31');
  assert.equal(resolveTemporalQuery('in December', now, 'Asia/Shanghai').startDate, '2026-12-01');
});

test('temporal evidence recall uses the same local date as the query', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-calendar-recall-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const databasePath = path.join(root, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  const repository = new MemoryRepository(database);
  for (const [id, timestamp] of [
    ['morning-0730', '2026-10-22T07:30:00+08:00'],
    ['morning-1030', '2026-10-22T10:30:00+08:00'],
    ['previous-local-day', '2026-10-21T23:59:59+08:00'],
    ['next-local-day', '2026-10-23T00:00:00+08:00'],
    ['christmas', '2026-12-25T07:30:00+08:00'],
    ['los-angeles-evening', '2026-08-04T03:30:00Z'],
  ]) repository.upsertMemory({ id, agentId: 'calendar-agent', kind: 'utterance', layer: 'evidence',
    content: '今天聊了灯塔博物馆的展览。', subjectRole: 'user', subjectKey: 'user',
    eventStart: new Date(timestamp).toISOString(), recordedAt: new Date(timestamp).toISOString(),
    metadata: { speaker: 'User' } });
  database.close();
  const recall = (query, now, timeZone = 'Asia/Shanghai') => retrieveMemories({ databasePath,
    agentId: 'calendar-agent', query, now: new Date(now), options: { timeZone, maximumReturnedCandidates: 10 } });
  const yesterday = await recall('昨天聊了灯塔博物馆', '2026-10-23T12:00:00+08:00');
  assert.equal(yesterday.status, 'ready');
  assert.deepEqual(yesterday.candidates.filter(candidate => candidate.temporalRanking?.timeScore > 0).map(candidate => candidate.memoryId).sort(), ['morning-0730', 'morning-1030']);
  const christmas = await recall('12月25号聊了灯塔博物馆', '2027-01-08T12:00:00+08:00');
  assert.equal(christmas.status, 'ready');
  assert.deepEqual(christmas.candidates.filter(candidate => candidate.temporalRanking?.timeScore > 0).map(candidate => candidate.memoryId), ['christmas']);
  const sharedChristmas = await recall('12月25号我们去干什么了', '2027-01-05T12:00:00+08:00');
  assert.equal(sharedChristmas.status, 'ready');
  assert.deepEqual(sharedChristmas.candidates.map(candidate => candidate.memoryId), ['christmas']);
  const pacific = await recall('昨天聊了灯塔博物馆', '2026-08-04T19:00:00Z', 'America/Los_Angeles');
  assert.equal(pacific.status, 'ready');
  assert.deepEqual(pacific.candidates.filter(candidate => candidate.temporalRanking?.timeScore > 0).map(candidate => candidate.memoryId), ['los-angeles-evening']);
});

test('completed events with metadata.expectedDate stay known before arrival, match arrival date queries, and render expected date labels', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-expected-date-recall-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const databasePath = path.join(root, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  const repository = new MemoryRepository(database);
  const agentId = 'expected-date-recall';
  const ordered = repository.upsertMemory({
    id: 'evt-lamp', agentId, kind: 'event', layer: 'episodic',
    title: '下单护眼台灯', content: '给小周下单了台护眼台灯，快递后天到快递柜。',
    subjectRole: 'user', subjectKey: 'user', temporalState: 'completed',
    eventDate: null, knownAt: '2026-09-05T04:00:00.000Z', recordedAt: '2026-09-05T04:00:00.000Z',
    metadata: { expectedDate: '2026-09-07' },
  });
  const farArrival = repository.upsertMemory({
    id: 'evt-far-package', agentId, kind: 'event', layer: 'episodic',
    title: 'Pre-ordered book shipment', content: 'Ordered a special edition book scheduled to arrive later.',
    subjectRole: 'user', subjectKey: 'user', temporalState: 'completed',
    eventDate: null, knownAt: '2026-09-05T04:00:00.000Z', recordedAt: '2026-09-05T04:00:00.000Z',
    metadata: { expectedDate: '2026-09-18' },
  });
  assert.equal(memoryKnownBy(ordered, '2026-09-06', 'Asia/Shanghai'), true);
  assert.equal(memoryKnownBy(ordered, '2026-09-04', 'Asia/Shanghai'), false);
  assert.equal(memoryKnownBy(farArrival, '2026-09-06', 'Asia/Shanghai'), true);
  database.close();

  const onArrivalZh = await retrieveMemories({
    databasePath, agentId, query: '2026年9月7日有什么事',
    now: new Date('2026-09-07T10:00:00+08:00'),
    options: { timeZone: 'Asia/Shanghai', maximumReturnedCandidates: 10 },
  });
  assert.equal(onArrivalZh.status, 'ready');
  assert.ok(onArrivalZh.candidates.some(candidate => candidate.memoryId === 'evt-lamp'
    && candidate.temporalRanking?.timeScore === 1), JSON.stringify(onArrivalZh.candidates));
  assert.match(onArrivalZh.context, /\[预计日期：2026-09-07\]/u);

  const farArrivalEn = await retrieveMemories({
    databasePath, agentId, query: 'What is arriving on September 18, 2026?',
    now: new Date('2026-09-18T10:00:00+08:00'),
    options: { timeZone: 'Asia/Shanghai', language: 'en', maximumReturnedCandidates: 10 },
  });
  assert.equal(farArrivalEn.status, 'ready');
  assert.ok(farArrivalEn.candidates.some(candidate => candidate.memoryId === 'evt-far-package'
    && candidate.temporalRanking?.timeScore === 1), JSON.stringify(farArrivalEn.candidates));
  assert.match(farArrivalEn.context, /\[Expected date: 2026-09-18\]/u);
});

test('reminder overview phrasing triggers schedule overview while keeping topical questions out', async t => {
  const now = new Date('2026-09-07T10:00:00+08:00');
  for (const query of [
    '今天有什么提醒？',
    '我今天有哪些待办事项？',
    '今天有什么要办的事？',
    '今天有什么安排？',
    'What reminders do I have today?',
    'Anything due today?',
  ]) {
    const temporal = resolveTemporalQuery(query, now, 'Asia/Shanghai');
    assert.equal(temporal.matched, true, query);
    assert.equal(isScheduleOverview(temporal.remainingQuery), true, `${query} -> ${temporal.remainingQuery}`);
  }
  for (const query of [
    '2026年10月20日中午我吃了什么？',
    '今天下班顺路要不要绕一下？',
    '昨天聊过灯塔博物馆吗？',
    'What was known about peppermint tea on 2026-09-07?',
  ]) {
    const temporal = resolveTemporalQuery(query, now, 'Asia/Shanghai');
    assert.equal(isScheduleOverview(temporal.remainingQuery), false, `${query} -> ${temporal.remainingQuery}`);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-reminder-overview-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const databasePath = path.join(root, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  const repository = new MemoryRepository(database);
  const agentId = 'reminder-overview';
  repository.upsertMemory({
    id: 'evt-parcel', agentId, kind: 'event', layer: 'episodic',
    title: '下单护眼台灯', content: '下单护眼台灯，快递后天到快递柜。',
    subjectRole: 'user', subjectKey: 'user', temporalState: 'completed',
    eventDate: '2026-09-05', knownAt: '2026-09-05T04:00:00.000Z', recordedAt: '2026-09-05T04:00:00.000Z',
    metadata: { expectedDate: '2026-09-07' },
  });
  database.close();

  const zhOverview = await retrieveMemories({
    databasePath, agentId, query: '今天有什么提醒？', now,
    options: { execution: 'inline', timeZone: 'Asia/Shanghai', language: 'zh' },
  });
  assert.ok(zhOverview.records.some(record => record.memoryId === 'evt-parcel'), zhOverview.context);
  assert.match(zhOverview.context, /\[事件日期：2026-09-05；预计日期：2026-09-07\]/u);

  const enOverview = await retrieveMemories({
    databasePath, agentId, query: 'What reminders do I have today?', now,
    options: { execution: 'inline', timeZone: 'Asia/Shanghai', language: 'en' },
  });
  assert.ok(enOverview.records.some(record => record.memoryId === 'evt-parcel'), enOverview.context);
  assert.match(enOverview.context, /\[Event date: 2026-09-05; Expected date: 2026-09-07\]/u);
});

test('same-day non-overview queries admit active expectedDate and due open_loop memories while rejecting closed, later, and ordinary nodes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-due-reminder-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const databasePath = path.join(root, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  const repository = new MemoryRepository(database);
  const agentId = 'due-reminder-agent';
  const now = new Date('2026-09-07T17:30:00+08:00');

  // 1. Active completed event with expectedDate = today (should admit)
  repository.upsertMemory({
    id: 'due-expected-event', agentId, kind: 'event', layer: 'episodic',
    title: '护眼台灯快递', content: '下单护眼台灯，快递后天到快递柜。',
    subjectRole: 'user', subjectKey: 'user', temporalState: 'completed',
    eventDate: '2026-09-05', knownAt: '2026-09-05T04:00:00.000Z', recordedAt: '2026-09-05T04:00:00.000Z',
    metadata: { expectedDate: '2026-09-07' },
  });
  // 2. Active open_loop due today (should admit)
  repository.upsertMemory({
    id: 'due-open-loop', agentId, kind: 'open_loop', layer: 'prospective',
    stateFamily: 'goal', statePhase: 'active', representationLayer: 'reported', temporalState: 'current',
    title: '取快递', content: '取护眼台灯快递。',
    subjectRole: 'user', subjectKey: 'user', eventDate: '2026-09-07',
    knownAt: '2026-09-05T04:00:00.000Z', recordedAt: '2026-09-05T04:00:00.000Z',
  });
  // 3. Closed open_loop due today (must NOT admit)
  repository.upsertMemory({
    id: 'closed-open-loop', agentId, kind: 'open_loop', layer: 'prospective',
    stateFamily: 'goal', statePhase: 'completed', representationLayer: 'reported', temporalState: 'historical',
    title: '已取快递', content: '之前已取完的包裹。',
    subjectRole: 'user', subjectKey: 'user', eventDate: '2026-09-07',
    knownAt: '2026-09-05T04:00:00.000Z', recordedAt: '2026-09-05T04:00:00.000Z',
  });
  // 4. Open loop recorded today but due later on 2026-09-30 (must NOT admit)
  repository.upsertMemory({
    id: 'later-open-loop', agentId, kind: 'open_loop', layer: 'prospective',
    stateFamily: 'goal', statePhase: 'active', representationLayer: 'reported', temporalState: 'current',
    title: '月底交房租', content: '九月底前提交房屋续租材料。',
    subjectRole: 'user', subjectKey: 'user', eventDate: '2026-09-30',
    knownAt: '2026-09-07T02:00:00.000Z', recordedAt: '2026-09-07T02:00:00.000Z',
  });
  // 5. Same-day ordinary event & utterance without expectedDate (must NOT admit)
  repository.upsertMemory({
    id: 'ordinary-today-event', agentId, kind: 'event', layer: 'episodic',
    title: '中午吃面', content: '中午在楼下吃了牛肉面。',
    subjectRole: 'user', subjectKey: 'user', temporalState: 'completed',
    eventDate: '2026-09-07', knownAt: '2026-09-07T04:30:00.000Z', recordedAt: '2026-09-07T04:30:00.000Z',
  });
  repository.upsertMemory({
    id: 'ordinary-today-utterance', agentId, kind: 'utterance', layer: 'evidence',
    content: '今天阳光挺好。', subjectRole: 'user', subjectKey: 'user',
    eventStart: '2026-09-07T03:00:00.000Z', recordedAt: '2026-09-07T03:00:00.000Z',
  });
  database.close();

  const result = await retrieveMemories({
    databasePath, agentId, query: '今天下班顺路要不要绕一下？', now,
    options: { execution: 'inline', timeZone: 'Asia/Shanghai', maximumContextMemories: 8 },
  });
  assert.equal(result.status, 'ready');
  const ids = new Set(result.records.map(record => record.memoryId));
  assert.ok(ids.has('due-expected-event'), `expected due-expected-event in ${JSON.stringify([...ids])}`);
  assert.ok(ids.has('due-open-loop'), `expected due-open-loop in ${JSON.stringify([...ids])}`);
  assert.ok(!ids.has('closed-open-loop'));
  assert.ok(!ids.has('later-open-loop'));
  assert.ok(!ids.has('ordinary-today-event'));
  assert.ok(!ids.has('ordinary-today-utterance'));
});

test('queries without explicit temporal expressions do not inject implicit same-day due reminders', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-no-implicit-due-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const databasePath = path.join(root, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  const repository = new MemoryRepository(database);
  const agentId = 'no-implicit-due-agent';
  const now = new Date('2026-09-07T18:10:27+08:00');

  const plan = createRetrievalQueryPlan({
    query: '下班了好累啊', now, timeZone: 'Asia/Shanghai', strictCalendar: false,
  });
  assert.equal(plan.temporal.matched, false);
  assert.equal(plan.dueReminderWindow, null);

  repository.upsertMemory({
    id: 'due-plan-today', agentId, kind: 'plan', layer: 'prospective',
    stateFamily: 'goal', statePhase: 'active', representationLayer: 'reported', temporalState: 'current',
    title: '护眼台灯到货', content: '护眼台灯快递预计到快递柜，记得顺路取件。',
    subjectRole: 'user', subjectKey: 'user', eventDate: '2026-09-07',
    knownAt: '2026-09-05T04:00:00.000Z', recordedAt: '2026-09-05T04:00:00.000Z',
  });
  repository.upsertMemory({
    id: 'due-commitment-today', agentId, kind: 'commitment', layer: 'prospective',
    stateFamily: 'goal', statePhase: 'active', representationLayer: 'reported', temporalState: 'current',
    title: '提交报销单', content: '给财务发送出差报销单。',
    subjectRole: 'user', subjectKey: 'user', eventDate: '2026-09-05',
    knownAt: '2026-09-05T04:00:00.000Z', recordedAt: '2026-09-05T04:00:00.000Z',
    metadata: { expectedDate: '2026-09-07' },
  });
  repository.upsertMemory({
    id: 'ordinary-commute', agentId, kind: 'fact', layer: 'semantic',
    title: '地铁通勤', content: '平时下班坐地铁回家总是特别累。',
    subjectRole: 'user', subjectKey: 'user', eventDate: '2026-08-20',
    knownAt: '2026-08-20T10:00:00.000Z', recordedAt: '2026-08-20T10:00:00.000Z',
  });
  database.close();

  const noMatch = await retrieveMemories({
    databasePath, agentId, query: '宇宙微波背景辐射', now,
    options: { execution: 'inline', timeZone: 'Asia/Shanghai', maximumContextMemories: 8 },
  });
  assert.equal(noMatch.temporal.matched, false);
  assert.equal(noMatch.status, 'no-match');
  assert.deepEqual(noMatch.records, []);

  const ordinary = await retrieveMemories({
    databasePath, agentId, query: '下班坐地铁好累', now,
    options: { execution: 'inline', timeZone: 'Asia/Shanghai', maximumContextMemories: 8 },
  });
  assert.equal(ordinary.temporal.matched, false);
  assert.equal(ordinary.status, 'ready');
  const ordinaryIds = new Set(ordinary.records.map(record => record.memoryId));
  assert.ok(ordinaryIds.has('ordinary-commute'));
  assert.ok(!ordinaryIds.has('due-plan-today'));
  assert.ok(!ordinaryIds.has('due-commitment-today'));
});

test('SQL prefilter and seed lexical scorer match expectedDate and expectedTimeRange dates directly', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const agentId = 'expected-lexical-agent';
  const pointNode = repository.upsertMemory({
    id: 'exp-point', agentId, kind: 'event', layer: 'episodic',
    title: '下单护眼台灯', content: '下单护眼台灯，快递后天到快递柜。',
    eventDate: '2026-09-05', knownAt: '2026-09-05T04:00:00.000Z', recordedAt: '2026-09-05T04:00:00.000Z',
    metadata: { expectedDate: '2026-09-07' },
  });
  const rangeNode = repository.upsertMemory({
    id: 'exp-range', agentId, kind: 'event', layer: 'episodic',
    title: '定制书架', content: '定制书架预计中旬送达。',
    eventDate: '2026-09-05', knownAt: '2026-09-05T04:00:00.000Z', recordedAt: '2026-09-05T04:00:00.000Z',
    metadata: { expectedTimeRange: { startDate: '2026-09-10', endDate: '2026-09-12', precision: 'range' } },
  });

  for (const [query, targetNode] of [['2026-09-07', pointNode], ['2026-09-12', rangeNode]]) {
    const prepared = prepareLexicalQuery(query);
    const ids = prefilterCandidateIds(database, agentId, prepared, {}, { sqlPrefilterThreshold: 0 }, 2);
    assert.ok(ids?.has(targetNode.id), `expected prefilter to retain ${targetNode.id} for ${query}`);
    const score = createSeedLexicalScorer(prepared, { includeQuestions: true })(targetNode);
    assert.ok(score.score > 0, `expected lexical score > 0 for ${query}, got ${JSON.stringify(score)}`);
  }
});
