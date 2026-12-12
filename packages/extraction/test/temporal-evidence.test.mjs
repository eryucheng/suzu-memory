import { extractionModelFixture } from '../../../test/support/extraction-fixtures.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase, resolveCalendarExpression } from '@suzu-memory/core';
import { archiveLongTermEvidence, buildLongTermExtractionInput, buildLongTermExtractionRequest, normalizeGeneratedLongTermExtraction,
  parseGeneratedExtractionRepair } from '../src/index.mjs';

const timestamp = '2023-08-23T07:31:00.000Z';
const message = (text, overrides = {}) => ({ id: 'source', role: 'user', speaker: 'User', timestamp, text, ...overrides });
const candidate = (content, overrides = {}) => ({ kind: 'event', title: 'Application', content,
  subjectRole: 'user', subjectName: 'User', actorRoles: [{ role: 'experiencer', actorRole: 'user', actorName: 'User', confidence: 1 }],
  canonicalKey: '', stateFamily: 'not_applicable', stateLabel: '', reality: 'real', evidenceMode: 'explicit',
  temporalState: 'historical', revisionAction: 'add', eventDate: '', eventStart: '', eventEnd: '', confidence: 1, importance: 0.6, sourceRefs: ['M0001'], ...overrides });

function extractWithTime(built, time, evidence = ['M0001'], temporalState = 'historical') {
  const [{ sourceRefs, ...draft }] = extractionModelFixture([candidate('User submitted the application.', { temporalState })]);
  return normalizeGeneratedLongTermExtraction({ memories: [{ ...draft, evidence, time }] }, built).memories[0];
}

test('a date mentioned in original evidence never fills an unknown event date', () => {
  const built = buildLongTermExtractionInput({ messages: [message('我上周提交了申请，明天查申请进度。')] });
  assert.equal(extractWithTime(built, null).eventDate, '');
  assert.throws(() => extractWithTime(built, null, ['M9999']), /\.evidence/u);
});

test('English sentences expose separate evidence references without splitting a decimal', () => {
  const text = 'The reserve tank had 3.5 litres left. water is still running normally.';
  const built = buildLongTermExtractionInput({ messages: [message(text)] });
  assert.ok(built.modelInput.includes('〔1〕The reserve tank had 3.5 litres left.〔2〕 water is still running normally.'));
  assert.deepEqual(extractWithTime(built, null, ['M0001.2']).sourceRefs, ['M0001']);
  assert.throws(() => extractWithTime(built, null, ['M0001.3']), /\.evidence/u);
});

test('a date resolved by the model from broader context remains a usable old-style date', () => {
  const built = buildLongTermExtractionInput({ messages: [message('7 月 1 日寄出。')] });
  assert.equal(extractWithTime(built, '2023-07-01').eventDate, '2023-07-01');
  assert.equal(extractWithTime(built, { date: '2023-07-01' }).eventDate, '2023-07-01');
});

test('calendar arguments use the selected source day and preserve the supplied precision', () => {
  const built = buildLongTermExtractionInput({ messages: [message('和吴越说好了，改到下周三下午两点。', {
    timestamp: '2026-07-06T13:10:00Z',
  }), message('下一年开工，具体月份待定。', { timestamp: '2026-12-20T13:00:00Z', id: 'year' })] });
  const meeting = extractWithTime(built, { ref: 'M0001.2', offset: '1week', weekday: 3, clock: '14:00' }, ['M0001.2'], 'planned');
  assert.equal(meeting.eventDate, '2026-07-15');
  assert.equal(meeting.eventStart, '2026-07-15T06:00:00.000Z');
  assert.equal(meeting.eventTimeSourceRef, 'M0001');
  const nextYear = extractWithTime(built, { ref: 'M0002', offset: '1year' }, ['M0002'], 'planned');
  assert.deepEqual(nextYear.eventTimeRange, { startDate: '2027-01-01', endDate: '2027-12-31', precision: 'year' });
  assert.equal(nextYear.eventDate, '');
  const badAnchor = extractWithTime(built, { ref: 'M0002', offset: '1year' }, ['M0001'], 'planned');
  assert.equal(badAnchor.eventDate, '');
  assert.equal(badAnchor.eventTimeRange, undefined);
  const invalidDay = extractWithTime(built, { ref: 'M0001', offset: '7month', day: 30 });
  assert.equal(invalidDay.eventDate, '');
  assert.equal(invalidDay.content, meeting.content);
});

test('the source date and the exact moment of sending have different stored precision', () => {
  const sentAt = '2026-04-13T16:14:07.520Z';
  const built = buildLongTermExtractionInput({ messages: [message('我现在把申请发给你。', { timestamp: sentAt })] });
  const day = extractWithTime(built, { ref: 'M0001', offset: '0day' });
  assert.equal(day.eventDate, '2026-04-14');
  assert.equal(day.eventStart, '');
  const instant = extractWithTime(built, { ref: 'M0001', clock: 'now' });
  assert.equal(instant.eventDate, day.eventDate);
  assert.equal(instant.eventStart, sentAt);
  assert.equal(instant.eventTimeSourceRef, 'M0001');
  const unknown = buildLongTermExtractionInput({ messages: [message('我现在把申请发给你。', {
    timestamp: sentAt, sourceMetadata: { sourceTimeKnown: false },
  })] });
  assert.equal(extractWithTime(unknown, { ref: 'M0001', clock: 'now' }).eventStart, '');
});

test('extraction resolves the previous weekday from a Sunday message', () => {
  for (const [text, timestamp, previousWeekday, expected] of [
    ['Last Friday at dance class with a group of friends I felt it.', '2023-07-23T10:46:00.005Z', 5, '2023-07-21'],
    ['My son had an accident last Tuesday.', '2023-12-17T10:48:00.002Z', 2, '2023-12-12'],
    ['On Friday, I got great news.', '2024-01-07T09:24:00.000Z', 5, '2024-01-05'],
  ]) {
    const { built, request } = buildLongTermExtractionRequest({ messages: [message(text, { timestamp })] });
    assert.match(built.modelInput, / \(Sun\)\]/u);
    const { properties } = request.modelSchema.properties.memories.items.properties.time.anyOf[0];
    assert.equal(properties.previousWeekday.type, 'integer');
    const time = { ref: 'M0001.1', previousWeekday };
    const event = extractWithTime(built, time, ['M0001.1']);
    assert.equal(event.eventDate, expected, text);
    assert.equal(event.eventTimeSourceRef, 'M0001');
    const legacy = extractWithTime(built, { ref: 'M0001.1', offset: '-1week', weekday: previousWeekday }, ['M0001.1']);
    assert.equal(legacy.eventDate, ({ '2023-07-21': '2023-07-14', '2023-12-12': '2023-12-05',
      '2024-01-05': '2023-12-29' })[expected]);
  }
});

test('extraction keeps the full most recently completed summer relative to the source', () => {
  const { built, request } = buildLongTermExtractionRequest({ messages: [message('I organized a basketball camp last summer.', {
    timestamp: '2023-12-26T07:35:00.022Z',
  })] });
  const { properties } = request.modelSchema.properties.memories.items.properties.time.anyOf[0];
  assert.ok(properties.season.enum.includes('summer') && properties.seasonOrder.enum.includes('last'));
  const time = { ref: 'M0001', season: 'summer', seasonOrder: 'last' };
  const event = extractWithTime(built, time);
  assert.equal(event.eventDate, '');
  assert.deepEqual(event.eventTimeRange, { startDate: '2023-06-01', endDate: '2023-08-31', precision: 'range' });
  assert.equal(event.eventTimeSourceRef, 'M0001');

  const unknown = buildLongTermExtractionInput({ messages: [message('I organized a basketball camp last summer.', {
    sourceMetadata: { sourceTimeKnown: false },
  })] });
  assert.equal(extractWithTime(unknown, time).eventTimeRange, undefined);
});

test('local clock resolution uses the event day’s offset and keeps the date for a skipped clock time', () => {
  const built = buildLongTermExtractionInput({ timeZone: 'America/Los_Angeles', messages: [
    message('明天上午十点在博物馆碰面。', { timestamp: '2026-03-08T03:00:00Z' }),
  ] });
  const argumentsForDay = { ref: 'M0001', offset: '1day' };
  const valid = extractWithTime(built, { ...argumentsForDay, clock: '10:00' }, ['M0001'], 'planned');
  assert.equal(valid.eventDate, '2026-03-08');
  assert.equal(valid.eventStart, '2026-03-08T17:00:00.000Z');
  const gap = extractWithTime(built, { ...argumentsForDay, clock: '02:30' }, ['M0001'], 'planned');
  assert.equal(gap.eventDate, valid.eventDate);
  assert.equal(gap.eventStart, '');
});

test('a completed event can keep its evidence when the model supplies an impossible future date', () => {
  for (const quote of ['I sent the application last Saturday.', '我上周六提交了申请。']) {
    const built = buildLongTermExtractionInput({ messages: [message(quote, { timestamp: '2023-08-15T08:20:00Z' })] });
    const time = { ref: 'M0001', weekday: 6 };
    const past = extractWithTime(built, { ...time, offset: '-1week' }, ['M0001'], 'completed');
    const contradicted = extractWithTime(built, { ...time, offset: '0week' }, ['M0001'], 'completed');
    assert.equal(past.eventDate, '2023-08-12');
    assert.equal(contradicted.eventDate, '');
    assert.equal(contradicted.content, past.content);
    assert.deepEqual(contradicted.sourceRefs, past.sourceRefs);
  }
});

test('a previous repair quote mentioning the date of an object cannot change the date of the action', () => {
  const quote = '昨天那炉面我早上切开看了';
  const built = buildLongTermExtractionInput({ messages: [message(quote + '，里面还是有点实。', {
    timestamp: '2026-04-12T04:38:00Z',
  })] });
  const [draft] = extractionModelFixture([candidate('罗杏子于 4 月 12 日切开昨天做的面。', { eventDate: '2026-04-12' })]);
  const result = parseGeneratedExtractionRepair({
    results: [{ candidateIndex: 0, status: 'repaired', memories: [{ ...draft, timeEvidence: { sourceRef: 'M0001', quote } }] }],
  }, built);
  assert.deepEqual(result.results[0].memories[0].time, { date: '2026-04-12' });
  assert.ok(!Object.hasOwn(result.results[0].memories[0], 'timeEvidence'));
});

test('direct archive preserves the event and original evidence when its date and instant disagree', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const text = 'Yesterday I attended the review. Tomorrow I send the report.';
  const built = buildLongTermExtractionInput({ messages: [message(text)] });
  const visit = candidate('User attended the review.', { eventDate: '2023-08-22', eventStart: timestamp });
  const plan = candidate('User plans to send the report.', { eventDate: '2023-08-24', temporalState: 'planned' });
  const result = archiveLongTermEvidence({ repository, agentId: 'time-test', messages: built.messages,
    generatedMemories: [visit, plan], batchId: 'time-batch', recordedAt: timestamp, timeZone: built.timeZone });
  assert.equal(result.messagesArchived, 1);
  assert.equal(result.memoriesStored, 2);
  const [savedVisit, savedPlan] = result.candidateResults.map(item => repository.getMemory(item.memoryId));
  assert.equal(savedVisit.content, visit.content);
  assert.ok(!savedVisit.event_date && !savedVisit.event_start);
  assert.equal(savedPlan.event_date, '2023-08-24');
  assert.equal(repository.getMemory(result.utteranceMemoryIds[0]).content, text);
});

test('calendar periods anchored to an explicit date share the retrieval calendar convention', () => {
  for (const [text, start, end] of [
    ['the week before 2023-08-23', '2023-08-14', '2023-08-20'],
    ['the week of 2023-08-23', '2023-08-21', '2023-08-27'],
    ['2023年8月23日的前一周', '2023-08-14', '2023-08-20'],
    ['2023 年 8 月 23 日的前一周', '2023-08-14', '2023-08-20'],
    ['从 2023　年 8 月 22 日到 8 月 23 日', '2023-08-22', '2023-08-23'],
    ['the month after 2023-12-23', '2024-01-01', '2024-01-31'],
    ['the day after 2024-02-28', '2024-02-29', '2024-02-29'],
  ]) {
    const parsed = resolveCalendarExpression(text, timestamp);
    assert.deepEqual([parsed.startDate, parsed.endDate], [start, end], text);
    assert.equal(text.slice(parsed.span.start, parsed.span.end), text);
  }
});

test('invalid calendar dates and unzoned timestamps limit only the affected time', () => {
  for (const field of ['eventStart', 'eventEnd']) {
    for (const invalid of ['2026-02-30T08:00:00Z', '2026-08-04T08:00:00', 'August 4, 2026']) {
      const output = normalizeGeneratedLongTermExtraction(extractionModelFixture({ memories: [candidate('User visited the museum.', {
        [field]: invalid, eventDate: '2026-08-04',
      })] }));
      assert.equal(output.memories[0][field], '');
      assert.equal(output.memories[0].eventDate, '2026-08-04');
    }
  }
  const [draft] = extractionModelFixture([candidate('User visited the museum.', { eventDate: '2026-02-30' })]);
  assert.equal(normalizeGeneratedLongTermExtraction({ memories: [draft] }).memories[0].eventDate, '');
  const { time, ...withoutTime } = draft;
  assert.equal(normalizeGeneratedLongTermExtraction({ memories: [withoutTime] }).memories[0].eventDate, '');
});

test('checks agreement among structured fields in the configured time zone', () => {
  const fields = { eventDate: '2026-08-04', eventStart: '2026-08-05T03:00:00Z', eventEnd: '2026-08-06T04:00:00Z' };
  const value = fields => extractionModelFixture([candidate('User visited the museum.', fields)]);
  const valid = normalizeGeneratedLongTermExtraction({ memories: value(fields) }, { timeZone: 'America/Los_Angeles' }).memories[0];
  assert.equal(valid.eventDate, '2026-08-04');
  assert.equal(valid.eventEnd, '2026-08-06T04:00:00.000Z');
  for (const [input, timeZone] of [[fields, 'Asia/Shanghai'], [{ ...fields, eventEnd: '2026-08-04T03:00:00Z' }, 'America/Los_Angeles']]) {
    const output = normalizeGeneratedLongTermExtraction({ memories: value(input) }, { timeZone }).memories[0];
    assert.equal(output.content, valid.content);
    assert.ok(!output.eventDate && !output.eventStart && !output.eventEnd);
  }
});

test('completed events with future arrival dates preserve expectedDate across normalization and archive while historical future dates clear', t => {
  const sentAt = '2026-09-05T04:00:00Z';
  const built = buildLongTermExtractionInput({
    messages: [message('今天寄出了合同文件，快递后天送达前台。', { timestamp: sentAt })],
    timeZone: 'Asia/Shanghai',
  });
  const completedFuture = extractWithTime(built, { ref: 'M0001', offset: '2day' }, ['M0001'], 'completed');
  assert.equal(completedFuture.eventDate, '');
  assert.equal(completedFuture.expectedDate, '2026-09-07');
  assert.equal(completedFuture.eventTimeSourceRef, 'M0001');

  const historicalFuture = extractWithTime(built, { ref: 'M0001', offset: '2day' }, ['M0001'], 'historical');
  assert.equal(historicalFuture.eventDate, '');
  assert.equal(historicalFuture.expectedDate, undefined);

  // Split extraction: completed action on action date + planned open_loop on future delivery date
  const actionEvent = extractWithTime(built, { ref: 'M0001', offset: '0day' }, ['M0001'], 'completed');
  const [{ sourceRefs: _s, ...loopDraft }] = extractionModelFixture([candidate('合同文件预计 2026-09-07 送达前台待签收。', {
    kind: 'open_loop', stateFamily: 'goal', stateLabel: '签收合同文件快递', canonicalKey: 'receive-contract-parcel', temporalState: 'planned',
  })]);
  const arrivalLoop = normalizeGeneratedLongTermExtraction({
    memories: [{ ...loopDraft, evidence: ['M0001'], time: { ref: 'M0001', offset: '2day' } }],
  }, built).memories[0];
  assert.equal(actionEvent.eventDate, '2026-09-05');
  assert.equal(arrivalLoop.eventDate, '2026-09-07');

  // Two-stage archive preserves expectedDate idempotently, and direct archive converts completed future date to expectedDate.
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const directFuture = candidate('今天寄出了合同文件，快递预计后天送达前台。', {
    temporalState: 'completed', eventDate: '2026-09-07', eventTimeSourceRef: 'M0001',
  });
  const archived = archiveLongTermEvidence({
    repository, agentId: 'expected-date-agent', messages: built.messages,
    generatedMemories: [completedFuture, directFuture], batchId: 'expected-batch',
    recordedAt: sentAt, timeZone: 'Asia/Shanghai',
  });
  assert.equal(archived.memoriesStored, 2);
  for (const item of archived.candidateResults) {
    const saved = repository.getMemory(item.memoryId);
    assert.equal(saved.event_date, null);
    assert.equal(saved.metadata.expectedDate, '2026-09-07');
    assert.ok(saved.metadata.eventTimeSourceId);
  }

  // Both zh and en extraction requests expose open_loop and planned in the structured model contract.
  for (const text of ['今天寄出了合同文件，快递预计后天送达前台。', 'Mailed the contract today, arriving in two days.']) {
    const { request } = buildLongTermExtractionRequest({ messages: [message(text, { timestamp: sentAt })], timeZone: 'Asia/Shanghai' });
    const memoryProperties = request.modelSchema.properties.memories.items.properties;
    assert.ok(memoryProperties.category.enum.includes('open_loop'));
    assert.ok(memoryProperties.temporalState.enum.includes('planned'));
  }
});
