import assert from 'node:assert/strict';
import test from 'node:test';
import { compactModelSourceRecord, deriveEpisodeBoundary, expectedCalendarDate, expectedCalendarRange, modelCalendarFields } from '../src/index.mjs';

test('model calendar fields retain real dates and suppress synthetic ordering timestamps', () => {
  const fields = ['eventDate', 'eventStart', 'knownAt', 'recordedAt'];
  const record = { event_date: '2025-12-25', event_start: null,
    known_at: '2000-01-02T12:00:00Z', recorded_at: '2000-01-02T12:00:01Z' };
  assert.equal(modelCalendarFields(record, fields).knownAt, record.known_at);
  const unknown = modelCalendarFields({ ...record, metadata: { sourceTimeKnown: false } }, fields);
  assert.deepEqual(unknown, { sourceTimeKnown: false, eventDate: null, eventStart: null, knownAt: null, recordedAt: null });
  const source = { occurred_at: record.known_at, metadata: { eventMetadata: { timelineOrder: 'synthetic-only' } } };
  assert.deepEqual(modelCalendarFields(source, ['occurredAt']), { sourceTimeKnown: false, occurredAt: null });
  const explicitEventDate = modelCalendarFields(record, fields, [source]);
  assert.equal(explicitEventDate.eventDate, '2025-12-25');
  assert.equal(explicitEventDate.knownAt, null);
  assert.equal(explicitEventDate.recordedAt, null);
  assert.equal(record.known_at, '2000-01-02T12:00:00Z');
});

test('compactModelSourceRecord omits default conversation sourceKinds and null time fields while preserving non-default metadata', () => {
  const inputEvent = compactModelSourceRecord({
    id: 's1',
    sourceKind: 'input-event:conversation.turn',
    occurredAt: '2026-09-01T13:14:51',
    knownAt: '2026-09-01T13:14:51',
    recordedAt: '2026-09-01T13:14:52',
    speaker: 'Lin',
    content: 'Hello.',
  });
  assert.deepEqual(inputEvent, { id: 's1', occurredAt: '2026-09-01T13:14:51', speaker: 'Lin', content: 'Hello.' });

  const legacyTurn = compactModelSourceRecord({
    id: 's2',
    sourceKind: 'conversation_turn',
    occurredAt: null,
    knownAt: null,
    sourceTimeKnown: false,
    content: 'Synthetic timestamp source.',
  });
  assert.deepEqual(legacyTurn, { id: 's2', sourceTimeKnown: false, content: 'Synthetic timestamp source.' });

  const nonDefault = compactModelSourceRecord({
    id: 's3',
    sourceKind: 'transcript-message',
    occurredAt: '2026-09-01T13:14:51',
    knownAt: '2026-09-02T09:00:00',
    content: 'Transcript note.',
  });
  assert.deepEqual(nonDefault, {
    id: 's3',
    sourceKind: 'transcript-message',
    occurredAt: '2026-09-01T13:14:51',
    knownAt: '2026-09-02T09:00:00',
    content: 'Transcript note.',
  });
});

test('expectedCalendarDate, expectedCalendarRange, modelCalendarFields, and deriveEpisodeBoundary handle expected dates without leaking null or synthetic time', () => {
  const fields = ['eventDate', 'eventStart', 'eventEnd', 'eventTimeRange', 'expectedDate', 'expectedTimeRange'];
  const withExpected = {
    event_date: '2026-09-05',
    metadata: { expectedDate: '2026-09-07' },
  };
  const withRange = {
    event_date: null,
    metadata: { expectedTimeRange: { startDate: '2026-09-10', endDate: '2026-09-12', precision: 'range' } },
  };
  const plain = { event_date: '2026-09-05', metadata: {} };

  assert.equal(expectedCalendarDate(withExpected), '2026-09-07');
  assert.deepEqual(expectedCalendarRange(withRange), { startDate: '2026-09-10', endDate: '2026-09-12', precision: 'range' });
  assert.equal(expectedCalendarDate(plain), '');
  assert.equal(expectedCalendarRange(plain), null);

  const projectedPoint = modelCalendarFields(withExpected, fields);
  assert.equal(projectedPoint.expectedDate, '2026-09-07');
  assert.equal(Object.hasOwn(projectedPoint, 'expectedTimeRange'), false);

  const projectedRange = modelCalendarFields(withRange, fields);
  assert.deepEqual(projectedRange.expectedTimeRange, { startDate: '2026-09-10', endDate: '2026-09-12', precision: 'range' });
  assert.equal(Object.hasOwn(projectedRange, 'expectedDate'), false);

  // Missing expected fields omit keys completely instead of emitting null.
  const projectedPlain = modelCalendarFields(plain, fields);
  assert.equal(Object.hasOwn(projectedPlain, 'expectedDate'), false);
  assert.equal(Object.hasOwn(projectedPlain, 'expectedTimeRange'), false);

  // Unknown/synthetic source time suppresses expectedDate and expectedTimeRange.
  const suppressed = modelCalendarFields({
    ...withExpected,
    metadata: { ...withExpected.metadata, expectedTimeRange: withRange.metadata.expectedTimeRange, sourceTimeKnown: false },
  }, fields);
  assert.equal(suppressed.sourceTimeKnown, false);
  assert.equal(Object.hasOwn(suppressed, 'expectedDate'), false);
  assert.equal(Object.hasOwn(suppressed, 'expectedTimeRange'), false);

  // deriveEpisodeBoundary keeps actual occurrence dates when present and only falls back to expected dates when actual dates are absent.
  assert.deepEqual(deriveEpisodeBoundary([
    { kind: 'event', event_date: '2026-09-05', metadata: { expectedDate: '2026-09-07' } },
  ], 'Asia/Shanghai'), { eventDate: '2026-09-05', eventStart: null, eventEnd: null });

  assert.deepEqual(deriveEpisodeBoundary([
    { kind: 'event', event_date: null, metadata: { expectedDate: '2026-09-07' } },
    { kind: 'event', event_date: null, metadata: { expectedTimeRange: { startDate: '2026-09-10', endDate: '2026-09-12', precision: 'range' } } },
  ], 'Asia/Shanghai'), { eventDate: null, eventStart: '2026-09-07', eventEnd: '2026-09-12' });
});
