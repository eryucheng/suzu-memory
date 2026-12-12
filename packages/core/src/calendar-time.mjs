export const DEFAULT_MEMORY_TIME_ZONE = 'Asia/Shanghai';
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/u;

export function sourceCalendarTimeKnown(record) {
  const metadata = record?.metadata || {};
  return record?.sourceTimeKnown !== false && record?.timelineOrder !== 'synthetic-only'
    && metadata.sourceTimeKnown !== false && metadata.timelineOrder !== 'synthetic-only'
    && metadata.eventMetadata?.sourceTimeKnown !== false && metadata.eventMetadata?.timelineOrder !== 'synthetic-only';
}

export function eventSourceCalendarDate(source, timeZone) {
  return source?.lifecycle === 'active' && sourceCalendarTimeKnown(source)
    ? dateKeyInTimeZone(source.occurred_at, timeZone) : '';
}

export function eventCalendarRange(record) {
  const range = record?.metadata?.eventTimeRange;
  return range && sourceCalendarTimeKnown(record) && !record.event_date && !record.eventDate && !record.event_start && !record.eventStart
    ? range : null;
}

export function expectedCalendarDate(record) {
  if (!sourceCalendarTimeKnown(record)) return '';
  const date = String(record?.expectedDate ?? record?.metadata?.expectedDate ?? '').trim();
  return isValidCalendarDate(date) ? date : '';
}

export function expectedCalendarRange(record) {
  if (!sourceCalendarTimeKnown(record)) return null;
  const range = record?.expectedTimeRange ?? record?.metadata?.expectedTimeRange;
  if (!range || typeof range !== 'object') return null;
  const { startDate, endDate } = range;
  return isValidCalendarDate(startDate) && isValidCalendarDate(endDate) && startDate <= endDate ? range : null;
}

export function legacyGoalCalendarDate(record) {
  if ((record?.state_family ?? record?.stateFamily) !== 'goal') return '';
  if (record.event_date || record.eventDate || record.event_start || record.eventStart
    || record.event_end || record.eventEnd || eventCalendarRange(record)) return '';
  const metadata = record.metadata;
  const date = (metadata?.reportedStateDraft?.goalClaim ?? metadata?.goalClaim)?.deadlineDate;
  return isValidCalendarDate(date) ? date : '';
}

/** Model material must not present internal ordering timestamps as calendar evidence. */
export function modelCalendarFields(record, fields, sources = []) {
  const ownTimeKnown = sourceCalendarTimeKnown(record);
  const sourceTimeKnown = ownTimeKnown && sources.every(sourceCalendarTimeKnown);
  return {
    ...(sourceTimeKnown ? {} : { sourceTimeKnown: false }),
    ...Object.fromEntries(fields.flatMap(field => {
      if (field === 'eventTimeRange') {
        const range = eventCalendarRange(record);
        return range ? [[field, range]] : [];
      }
      if (field === 'expectedDate') {
        const date = expectedCalendarDate(record);
        return date ? [[field, date]] : [];
      }
      if (field === 'expectedTimeRange') {
        const range = expectedCalendarRange(record);
        return range ? [[field, range]] : [];
      }
      const eventField = ['eventDate', 'eventStart', 'eventEnd'].includes(field);
      const trusted = eventField ? ownTimeKnown : sourceTimeKnown;
      const column = field.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
      return [[field, trusted ? (record?.[field] ?? record?.[column] ?? null) : null]];
    })),
  };
}

const formatters = new Map();

function formatterFor(timeZone) {
  const zone = String(timeZone);
  if (formatters.has(zone)) return formatters.get(zone);
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
      hourCycle: 'h23', timeZoneName: 'longOffset',
    });
  } catch (error) {
    if (!(error instanceof RangeError) || zone === 'UTC') throw error;
    return formatterFor('UTC');
  }
  formatters.set(zone, formatter);
  return formatter;
}

function calendarParts(value, timeZone) {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return Object.fromEntries(formatterFor(timeZone).formatToParts(date)
    .map(part => [part.type, part.value]));
}

export function dateKeyInTimeZone(value, timeZone = DEFAULT_MEMORY_TIME_ZONE) {
  const parts = calendarParts(value, timeZone);
  return parts ? `${parts.year}-${parts.month}-${parts.day}` : '';
}

/** A stored calendar date already has a local day. Only instants need projection. */
export function calendarDateKey(value, timeZone) {
  const text = String(value ?? '').trim();
  return DATE_KEY.test(text) ? text : dateKeyInTimeZone(text, timeZone);
}

export function deriveEpisodeBoundary(members, timeZone) {
  const occurred = members.filter(memory => !['plan', 'open_loop'].includes(memory.kind));
  const evidence = (occurred.length ? occurred : members)
    .map(memory => modelCalendarFields(memory, ['eventDate', 'eventStart', 'eventEnd', 'eventTimeRange', 'expectedDate', 'expectedTimeRange']));
  const collectDates = items => items
    .map(value => calendarDateKey(value, timeZone)).filter(isValidCalendarDate).sort();
  let dates = collectDates(evidence.flatMap(({ eventDate, eventStart, eventEnd, eventTimeRange }) => {
    const { startDate, endDate } = eventTimeRange ?? {};
    const hasRange = isValidCalendarDate(startDate) && isValidCalendarDate(endDate) && startDate <= endDate;
    return [eventDate, eventStart, eventEnd, ...(hasRange ? [startDate, endDate] : [])];
  }));
  if (!dates.length) {
    dates = collectDates(evidence.flatMap(({ expectedDate, expectedTimeRange }) => {
      const { startDate, endDate } = expectedTimeRange ?? {};
      const hasRange = isValidCalendarDate(startDate) && isValidCalendarDate(endDate) && startDate <= endDate;
      return [expectedDate, ...(hasRange ? [startDate, endDate] : [])];
    }));
  }
  const byInstant = (left, right) => Date.parse(left) - Date.parse(right);
  const exact = value => Number.isFinite(Date.parse(value));
  const starts = evidence.map(memory => memory.eventStart).filter(exact).sort(byInstant);
  const ends = evidence.flatMap(memory => [memory.eventStart, memory.eventEnd]).filter(exact).sort(byInstant);
  const firstDay = dates[0] || null, lastDay = dates.at(-1) || null;
  const start = starts[0] || null, end = ends.at(-1) || null;
  if (firstDay !== lastDay) {
    const exactRange = start && end && !isValidCalendarDate(start) && !isValidCalendarDate(end)
      && calendarDateKey(start, timeZone) === firstDay
      && calendarDateKey(end, timeZone) === lastDay;
    return { eventDate: null, eventStart: exactRange ? start : firstDay, eventEnd: exactRange ? end : lastDay };
  }
  return { eventDate: firstDay, eventStart: start,
    eventEnd: start && end && Date.parse(end) > Date.parse(start) ? end : null };
}

export function isValidCalendarDate(value) {
  const text = String(value ?? '').trim();
  if (!DATE_KEY.test(text)) return false;
  const parsed = new Date(`${text}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text;
}

export function timestampInTimeZone(value, timeZone = DEFAULT_MEMORY_TIME_ZONE) {
  const parts = calendarParts(value, timeZone);
  if (!parts) return '';
  const offset = /^GMT(?:[+-]00:00)?$/u.test(parts.timeZoneName) ? 'Z' : parts.timeZoneName.replace(/^GMT/u, '');
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond}${offset}`;
}

export function modelTimestampLabel(value, timeZone = DEFAULT_MEMORY_TIME_ZONE, { seconds = false } = {}) {
  const parts = calendarParts(value, timeZone);
  if (!parts) return '';
  const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.slice(3);
  const clock = `${parts.hour}:${parts.minute}${seconds ? ':' + parts.second : ''}`;
  return `${parts.year}-${parts.month}-${parts.day} ${clock} ${offset}`;
}

/** Return the instant only when this local clock time has one interpretation. */
export function instantForLocalClock(date, clock, timeZone) {
  if (typeof clock !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(clock)) return '';
  const wallTime = date + 'T' + clock + ':00.000';
  const wallAsUtc = Date.parse(wallTime + 'Z');
  const offsets = new Set([-86_400_000, 86_400_000].map(delta =>
    timestampInTimeZone(wallAsUtc + delta, timeZone).slice(wallTime.length)));
  const candidates = [...offsets].filter(Boolean).map(offset => wallTime + offset)
    .filter(instant => timestampInTimeZone(instant, timeZone) === instant);
  return candidates.length === 1 ? candidates[0] : '';
}
