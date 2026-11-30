import { calendarArgumentFields, dateKeyInTimeZone, instantForLocalClock, isValidCalendarDate, normalizeCalendarRange,
  resolveCalendarArguments, sourceCalendarTimeKnown } from '@suzu-memory/core';
import { EXTRACTION_MODEL_SOURCE_REFERENCE } from './evidence-references.mjs';

export const EXTRACTION_MODEL_CALENDAR_TIME = {
  type: 'object', additionalProperties: false, required: ['ref'],
  properties: {
    ref: { ...EXTRACTION_MODEL_SOURCE_REFERENCE, description: '时间依据所在的正文消息或片段引用，属于本条证据。程序使用该消息的发言日。' },
    ...calendarArgumentFields('发言日'),
    spansRange: { type: 'boolean', description: '事件明确贯穿整个区间时填 true。区间内哪天发生还不确定时省略。' },
    clock: { type: 'string', pattern: '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$', description: '已确定到具体日且有明确钟点时填写当地 24 小时制 HH:mm。只说早晚或下午时为空。' },
  },
};

export function resolveExtractionCalendarTime(value, message, timeZone) {
  if (!message) return null;
  const anchor = sourceCalendarTimeKnown({ ...message, metadata: message.sourceMetadata || message.metadata })
    ? dateKeyInTimeZone(message.timestamp, timeZone) : '';
  const range = resolveCalendarArguments(anchor, value);
  if (!range) return null;
  if (range.precision !== 'day') return {
    range: { ...range, ...(value.spansRange === true ? { spansRange: true } : {}) }, sourceRef: message.memoryRef,
  };
  const date = range.startDate;
  const start = instantForLocalClock(date, value.clock, timeZone);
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
  const sourceRef = /^M[0-9]{4}$/u.test(clean(value?.sourceRef)) ? clean(value.sourceRef) : '';
  const range = sourceRef && !date && !start && !end ? normalizeCalendarRange(value?.range) : null;
  return date || start || end || range ? {
    ...(date ? { date } : {}), ...(start ? { start } : {}), ...(end ? { end } : {}),
    ...(range ? { range } : {}), ...(sourceRef ? { sourceRef } : {}),
  } : null;
}
