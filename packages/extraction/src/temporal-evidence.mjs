import { calendarArgumentFields, calendarDateKey, dateKeyInTimeZone, instantForLocalClock, isValidCalendarDate, normalizeCalendarRange,
  resolveCalendarArguments, sourceCalendarTimeKnown } from '@suzu-memory/core';
import { EXTRACTION_MODEL_SOURCE_REFERENCE } from './evidence-references.mjs';

export const extractionModelCalendarTime = language => ({
  type: 'object', additionalProperties: false, required: ['ref'],
  properties: {
    ref: { ...EXTRACTION_MODEL_SOURCE_REFERENCE, description: language === 'en'
      ? 'The message or fragment in this memory’s evidence that gives the time. The message date is the anchor.'
      : '时间依据所在的正文消息或片段引用，属于本条证据。程序使用该消息的发言日。' },
    ...calendarArgumentFields(language === 'en' ? 'message date' : '发言日', language),
    spansRange: { type: 'boolean', description: language === 'en'
      ? 'Use true when the event explicitly spans the entire range. Omit when the day within the range is unknown.'
      : '事件明确贯穿整个区间时填 true。区间内哪天发生还不确定时省略。' },
    clock: { type: 'string', pattern: '^(?:now|(?:[01][0-9]|2[0-3]):[0-5][0-9])$', description: language === 'en'
      ? 'Use now with ref to take the message timestamp. Use local HH:mm with a date for a stated clock time.'
      : '用 now 和 ref 取消息时间戳。明确钟点用当地 HH:mm，并填写日期。' },
  },
});

export function resolveExtractionCalendarTime(value, message, timeZone) {
  if (!message) return null;
  const { ref: _ref, spansRange, clock, ...calendar } = value;
  const known = sourceCalendarTimeKnown({ ...message, metadata: message.sourceMetadata || message.metadata });
  const anchor = known ? calendarDateKey(message.timestamp, timeZone) : '';
  if (clock === 'now' && Object.keys(calendar).length === 0) {
    if (!known || !anchor) return null;
    const start = zonedInstant(message.timestamp);
    if (start) return { date: anchor, start, sourceRef: message.memoryRef };
    return isValidCalendarDate(message.timestamp) ? { date: anchor, sourceRef: message.memoryRef } : null;
  }
  const range = resolveCalendarArguments(anchor, calendar, { compact: true });
  if (!range) return null;
  if (range.precision !== 'day') return {
    range: { ...range, ...(spansRange === true ? { spansRange: true } : {}) }, sourceRef: message.memoryRef,
  };
  const date = range.startDate;
  const start = instantForLocalClock(date, clock, timeZone);
  return { date, ...(start ? { start } : {}), sourceRef: message.memoryRef };
}

const clean = value => typeof value === 'string' ? value.trim() : '';

function zonedInstant(value) {
  const text = clean(value);
  return /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(text)
    && isValidCalendarDate(text.slice(0, 10)) && Number.isFinite(Date.parse(text)) ? text : null;
}

/** An unusable time field limits date queries, independently of the event itself. */
export function normalizeExtractionTime(value, timeZone) {
  const suppliedDate = clean(typeof value === 'string' ? value : value?.date);
  const date = isValidCalendarDate(suppliedDate) ? suppliedDate : null;
  const start = zonedInstant(value?.start);
  const end = zonedInstant(value?.end);
  if ((date && start && date !== dateKeyInTimeZone(start, timeZone))
    || (start && end && Date.parse(end) < Date.parse(start))) return null;
  const suppliedExpectedDate = clean(typeof value === 'object' ? value?.expectedDate : '');
  const expectedDate = isValidCalendarDate(suppliedExpectedDate) ? suppliedExpectedDate : null;
  const expectedStart = zonedInstant(value?.expectedStart);
  const expectedEnd = zonedInstant(value?.expectedEnd);
  if ((expectedDate && expectedStart && expectedDate !== dateKeyInTimeZone(expectedStart, timeZone))
    || (expectedStart && expectedEnd && Date.parse(expectedEnd) < Date.parse(expectedStart))) return null;
  const sourceRef = /^M[0-9]{4}$/u.test(clean(value?.sourceRef)) ? clean(value.sourceRef) : '';
  const range = sourceRef && !date && !start && !end ? normalizeCalendarRange(value?.range) : null;
  const expectedTimeRange = sourceRef && !expectedDate && !expectedStart && !expectedEnd
    ? normalizeCalendarRange(value?.expectedTimeRange) : null;
  return date || start || end || range || expectedDate || expectedStart || expectedEnd || expectedTimeRange ? {
    ...(date ? { date } : {}), ...(start ? { start } : {}), ...(end ? { end } : {}),
    ...(range ? { range } : {}),
    ...(expectedDate ? { expectedDate } : {}), ...(expectedStart ? { expectedStart } : {}),
    ...(expectedEnd ? { expectedEnd } : {}), ...(expectedTimeRange ? { expectedTimeRange } : {}),
    ...(sourceRef ? { sourceRef } : {}),
  } : null;
}

export function extractedTimeFields(time) {
  return {
    eventDate: time?.date || '',
    eventStart: time?.start ? new Date(time.start).toISOString() : '',
    eventEnd: time?.end ? new Date(time.end).toISOString() : '',
    ...(time?.range ? { eventTimeRange: time.range } : {}),
    ...(time?.expectedDate ? { expectedDate: time.expectedDate } : {}),
    ...(time?.expectedStart ? { expectedStart: new Date(time.expectedStart).toISOString() } : {}),
    ...(time?.expectedEnd ? { expectedEnd: new Date(time.expectedEnd).toISOString() } : {}),
    ...(time?.expectedTimeRange ? { expectedTimeRange: time.expectedTimeRange } : {}),
    ...(time?.sourceRef ? { eventTimeSourceRef: time.sourceRef } : {}),
  };
}

export function sourcedExtractionTime(value, timeZone, { kind, temporalState, sourceRefs }, readMessage) {
  const time = normalizeExtractionTime(value, timeZone);
  if (!time || (time.sourceRef && !sourceRefs.includes(time.sourceRef))) return null;
  if (kind !== 'event' || !['historical', 'completed'].includes(temporalState) || !readMessage) return time;
  const startDate = time.range?.startDate || time.date || dateKeyInTimeZone(time.start, timeZone);
  if (!startDate || !sourceRefs.length) return time;
  let latestEvidenceDay = '';
  for (const ref of sourceRefs) {
    const source = readMessage(ref);
    if (!source || !sourceCalendarTimeKnown({ ...source, metadata: source.sourceMetadata ?? source.metadata })) return time;
    const day = calendarDateKey(source.knownAt || source.occurredAt || source.timestamp, timeZone);
    if (!day) return time;
    if (!latestEvidenceDay || day > latestEvidenceDay) latestEvidenceDay = day;
  }
  if (startDate <= latestEvidenceDay) return time;
  if (temporalState === 'completed') {
    return {
      ...(time.range ? { expectedTimeRange: time.range } : { expectedDate: startDate }),
      ...(time.start ? { expectedStart: time.start } : {}),
      ...(time.end ? { expectedEnd: time.end } : {}),
      ...(time.sourceRef ? { sourceRef: time.sourceRef } : {}),
    };
  }
  return null;
}
