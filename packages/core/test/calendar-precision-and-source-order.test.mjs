import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateComparableSourceOrder,
  calendarAgeDays,
  calendarDateKey,
  calendarWeekdayLabel,
  compareSourceOrders,
  eventCalendarTimeTrusted,
  modelCalendarFields,
  resolveCalendarExpression,
  resolveEventSourceCalendarTime,
  resolveSearchReferenceTime,
} from '../src/index.mjs';

test('resolveEventSourceCalendarTime validates none, pure date, zoned timestamp, and independent knownAt combinations', () => {
  assert.deepEqual(resolveEventSourceCalendarTime({}), {
    sourceTimeKnown: false,
    sourceTimePrecision: 'none',
    occurredAt: null,
    knownAt: null,
    knownAtPrecision: 'none',
  });
  assert.deepEqual(resolveEventSourceCalendarTime({ sourceTimeKnown: false }), {
    sourceTimeKnown: false,
    sourceTimePrecision: 'none',
    occurredAt: null,
    knownAt: null,
    knownAtPrecision: 'none',
  });
  assert.deepEqual(resolveEventSourceCalendarTime({ occurredAt: '2026-09-06' }), {
    sourceTimeKnown: true,
    sourceTimePrecision: 'date',
    occurredAt: '2026-09-06',
    knownAt: '2026-09-06',
    knownAtPrecision: 'date',
  });
  assert.deepEqual(resolveEventSourceCalendarTime({
    occurredAt: '2026-09-06',
    knownAt: '2026-09-08T10:00:00+08:00',
  }), {
    sourceTimeKnown: true,
    sourceTimePrecision: 'date',
    occurredAt: '2026-09-06',
    knownAt: '2026-09-08T02:00:00.000Z',
    knownAtPrecision: 'timestamp',
  });
  assert.deepEqual(resolveEventSourceCalendarTime({
    occurredAt: '2026-09-06T10:00:00+08:00',
    sourceTimeKnown: true,
    sourceTimePrecision: 'timestamp',
  }), {
    sourceTimeKnown: true,
    sourceTimePrecision: 'timestamp',
    occurredAt: '2026-09-06T02:00:00.000Z',
    knownAt: '2026-09-06T02:00:00.000Z',
    knownAtPrecision: 'timestamp',
  });

  for (const invalid of [
    { occurredAt: '2026-02-30' },
    { occurredAt: '2026-09-06T10:00:00' },
    { sourceTimeKnown: true },
    { sourceTimePrecision: 'date' },
    { sourceTimeKnown: false, occurredAt: '2026-09-06' },
    { sourceTimePrecision: 'date', occurredAt: '2026-09-06T10:00:00Z' },
    { sourceTimePrecision: 'timestamp', occurredAt: '2026-09-06' },
    { knownAt: '2026-09-08T10:00:00Z' },
    { sourceTimeKnown: false, knownAt: '2026-09-08T10:00:00Z' },
  ]) {
    assert.throws(() => resolveEventSourceCalendarTime(invalid), { code: 'EVENT_SOURCE_INVALID' });
  }
});

test('calendarDateKey, calendarWeekdayLabel, and calendarAgeDays keep pure dates timezone-invariant', () => {
  assert.equal(calendarDateKey('2026-09-06', 'Asia/Shanghai'), '2026-09-06');
  assert.equal(calendarDateKey('2026-09-06', 'America/New_York'), '2026-09-06');
  assert.equal(calendarDateKey('2026-02-30', 'Asia/Shanghai'), '');
  assert.equal(calendarWeekdayLabel('2026-09-06'), 'Sun');

  const shanghai = calendarAgeDays('2026-09-06', new Date('2026-09-10T10:00:00+08:00'), 'Asia/Shanghai');
  const newYork = calendarAgeDays('2026-09-06', new Date('2026-09-10T10:00:00-04:00'), 'America/New_York');
  assert.equal(shanghai.ageDays, 4);
  assert.equal(newYork.ageDays, 4);
  assert.equal(shanghai.referenceTime, '2026-09-06');
  assert.equal(calendarAgeDays('2026-09-06', null, 'Asia/Shanghai'), null);
});

test('resolveSearchReferenceTime and resolveCalendarExpression support three-state now without backfilling today', () => {
  assert.deepEqual(resolveSearchReferenceTime(null), { precision: 'none', value: null, date: null });
  assert.deepEqual(resolveSearchReferenceTime('2026-09-06'), { precision: 'date', value: '2026-09-06', date: null });
  assert.throws(() => resolveSearchReferenceTime('2026-02-30'), /不是有效时间/u);
  assert.throws(() => resolveSearchReferenceTime('not-a-date'), /不是有效时间/u);

  const relativeNoAnchor = resolveCalendarExpression('昨天聊了什么', null, 'Asia/Shanghai');
  assert.equal(relativeNoAnchor.matched, false);
  assert.equal(relativeNoAnchor.coreWindow, null);

  const absoluteNoAnchor = resolveCalendarExpression('2026-09-06 聊了什么', null, 'Asia/Shanghai');
  assert.equal(absoluteNoAnchor.matched, true);
  assert.deepEqual(absoluteNoAnchor.coreWindow, { startDate: '2026-09-06', endDate: '2026-09-06' });

  const relativePureDate = resolveCalendarExpression('昨天聊了什么', '2026-09-06', 'America/New_York');
  assert.equal(relativePureDate.matched, true);
  assert.deepEqual(relativePureDate.coreWindow, { startDate: '2026-09-05', endDate: '2026-09-05' });
});

test('modelCalendarFields suppresses historical ungrounded sourceTimeKnown=false placeholders while exposing explicitEventTime', () => {
  const historical = {
    event_date: '2025-05-01',
    event_start: '2025-05-01T00:00:00Z',
    known_at: '2025-05-01T00:00:00Z',
    metadata: { sourceTimeKnown: false, expectedDate: '2025-05-02' },
  };
  assert.equal(eventCalendarTimeTrusted(historical), false);
  const historicalFields = modelCalendarFields(historical, ['eventDate', 'eventStart', 'knownAt', 'expectedDate']);
  assert.equal(historicalFields.sourceTimeKnown, false);
  assert.equal(historicalFields.eventDate, null);
  assert.equal(historicalFields.eventStart, null);
  assert.equal(historicalFields.knownAt, null);
  assert.equal(historicalFields.expectedDate, undefined);

  const explicit = {
    event_date: '2025-05-01',
    event_start: null,
    known_at: null,
    metadata: { sourceTimeKnown: false, sourceTimePrecision: 'none', explicitEventTime: true },
  };
  assert.equal(eventCalendarTimeTrusted(explicit), true);
  const explicitFields = modelCalendarFields(explicit, ['eventDate', 'eventStart', 'knownAt']);
  assert.equal(explicitFields.sourceTimeKnown, false);
  assert.equal(explicitFields.eventDate, '2025-05-01');
  assert.equal(explicitFields.eventStart, null);
  assert.equal(explicitFields.knownAt, null);
});

test('aggregateComparableSourceOrder and compareSourceOrders detect strict order, domain mismatch, and delayed-observation conflict', () => {
  const v2 = (commitSequence, experienceSequence, gen = 1, owner = 'product-events') => ({
    metadata: {
      eventSource: {
        version: 2,
        owner,
        commitSequence,
        recipientAgentId: 'agent-a',
        agentGeneration: gen,
        experienceRef: { experienceSequence, itemIndex: 0 },
      },
    },
  });
  const first = aggregateComparableSourceOrder([v2(1, 1)]);
  const second = aggregateComparableSourceOrder([v2(2, 2)]);
  assert.equal(compareSourceOrders(first, second), -1);
  assert.equal(compareSourceOrders(second, first), 1);

  // Delayed observation: commitSequence 10 arrived at experienceSequence 1, while commitSequence 2 arrived at experienceSequence 2.
  const delayedA = aggregateComparableSourceOrder([v2(10, 1)]);
  const delayedB = aggregateComparableSourceOrder([v2(2, 2)]);
  assert.equal(compareSourceOrders(delayedA, delayedB), 'conflict');
  assert.equal(compareSourceOrders(delayedB, delayedA), 'conflict');

  // Cross-domain and cross-generation are incomparable.
  assert.equal(compareSourceOrders(first, aggregateComparableSourceOrder([v2(2, 2, 2)])), null);
  assert.equal(compareSourceOrders(first, aggregateComparableSourceOrder([v2(2, 2, 1, 'other-owner')])), null);
  assert.equal(aggregateComparableSourceOrder([v2(1, 1, 1, 'owner-a'), v2(2, 2, 1, 'owner-b')]), null);
});
