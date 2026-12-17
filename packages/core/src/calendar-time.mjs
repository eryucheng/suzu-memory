export const DEFAULT_MEMORY_TIME_ZONE = 'Asia/Shanghai';
export const UNKNOWN_CALENDAR_TIME = 'unknown';
export const SOURCE_TIME_PRECISIONS = Object.freeze(['none', 'date', 'timestamp']);
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/u;
const ZONED_ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/iu;
const WEEKDAY_LABELS = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);

export function isValidZonedTimestamp(value) {
  const text = String(value ?? '').trim();
  if (!ZONED_ISO_TIMESTAMP.test(text) || !isValidCalendarDate(text.slice(0, 10))) return false;
  return Number.isFinite(Date.parse(text));
}

export function normalizeCalendarTimeValue(value, { allowDate = true, allowNone = false, requireZone = true } = {}) {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? { precision: 'timestamp', value: value.toISOString() } : null;
  }
  const text = String(value ?? '').trim();
  if (!text || (allowNone && text === UNKNOWN_CALENDAR_TIME)) {
    return allowNone ? { precision: 'none', value: null } : null;
  }
  if (DATE_KEY.test(text)) {
    return allowDate && isValidCalendarDate(text) ? { precision: 'date', value: text } : null;
  }
  if (requireZone) {
    return isValidZonedTimestamp(text) ? { precision: 'timestamp', value: new Date(text).toISOString() } : null;
  }
  const parsed = new Date(text);
  return Number.isFinite(parsed.getTime()) ? { precision: 'timestamp', value: parsed.toISOString() } : null;
}

export function calendarValuePrecision(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? 'timestamp' : null;
  const text = String(value ?? '').trim();
  if (!text || text === UNKNOWN_CALENDAR_TIME) return 'none';
  if (DATE_KEY.test(text)) return isValidCalendarDate(text) ? 'date' : null;
  if (isValidZonedTimestamp(text)) return 'timestamp';
  const parsed = new Date(text);
  return Number.isFinite(parsed.getTime()) ? 'timestamp' : null;
}

export function calendarWeekdayLabel(dateKey) {
  const text = String(dateKey ?? '').trim();
  if (!isValidCalendarDate(text)) return '';
  return WEEKDAY_LABELS[new Date(`${text}T12:00:00Z`).getUTCDay()] || '';
}

export function sourceCalendarTimeKnown(record) {
  const metadata = record?.metadata || {};
  const occurred = String(record?.occurred_at ?? record?.occurredAt ?? '').trim();
  return occurred !== UNKNOWN_CALENDAR_TIME
    && record?.sourceTimeKnown !== false && record?.sourceTimePrecision !== 'none' && record?.timelineOrder !== 'synthetic-only'
    && metadata.sourceTimeKnown !== false && metadata.sourceTimePrecision !== 'none' && metadata.timelineOrder !== 'synthetic-only'
    && metadata.eventMetadata?.sourceTimeKnown !== false && metadata.eventMetadata?.sourceTimePrecision !== 'none'
    && metadata.eventMetadata?.timelineOrder !== 'synthetic-only';
}

export function sourceCalendarTimePrecision(record) {
  if (!sourceCalendarTimeKnown(record)) return 'none';
  const metadata = record?.metadata || {};
  for (const explicit of [
    record?.sourceTimePrecision,
    metadata.sourceTimePrecision,
    metadata.eventMetadata?.sourceTimePrecision,
  ]) {
    if (explicit === 'date' || explicit === 'timestamp') return explicit;
    if (explicit === 'none') return 'none';
  }
  const occurred = String(record?.occurred_at ?? record?.occurredAt ?? record?.timestamp ?? '').trim();
  if (occurred) {
    if (occurred === UNKNOWN_CALENDAR_TIME) return 'none';
    if (isValidCalendarDate(occurred)) return 'date';
    if (Number.isFinite(Date.parse(occurred))) return 'timestamp';
  }
  if (record?.kind === 'utterance') {
    if (isValidCalendarDate(record?.event_date ?? record?.eventDate) && !(record?.event_start ?? record?.eventStart)) {
      return 'date';
    }
    if (record?.event_start ?? record?.eventStart) return 'timestamp';
  }
  const known = String(record?.known_at ?? record?.knownAt ?? '').trim();
  if (known) {
    if (known === UNKNOWN_CALENDAR_TIME) return 'none';
    if (isValidCalendarDate(known)) return 'date';
    if (Number.isFinite(Date.parse(known))) return 'timestamp';
  }
  return 'timestamp';
}

export function hasExplicitEventTime(record) {
  const metadata = record?.metadata || {};
  return metadata.explicitEventTime === true
    && record?.timelineOrder !== 'synthetic-only'
    && metadata.timelineOrder !== 'synthetic-only'
    && metadata.eventMetadata?.timelineOrder !== 'synthetic-only';
}

export function eventCalendarTimeTrusted(record) {
  return sourceCalendarTimeKnown(record) || hasExplicitEventTime(record);
}

export function eventSourceCalendarDate(source, timeZone) {
  return source?.lifecycle === 'active' && sourceCalendarTimeKnown(source)
    ? calendarDateKey(source.occurred_at, timeZone) : '';
}

export function eventCalendarRange(record) {
  const range = record?.metadata?.eventTimeRange;
  return range && eventCalendarTimeTrusted(record) && !record.event_date && !record.eventDate && !record.event_start && !record.eventStart
    ? range : null;
}

export function expectedCalendarDate(record) {
  if (!eventCalendarTimeTrusted(record)) return '';
  const date = String(record?.expectedDate ?? record?.metadata?.expectedDate ?? '').trim();
  return isValidCalendarDate(date) ? date : '';
}

export function expectedCalendarRange(record) {
  if (!eventCalendarTimeTrusted(record)) return null;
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
  const eventTrusted = eventCalendarTimeTrusted(record);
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
      const trusted = eventField ? eventTrusted : sourceTimeKnown;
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
export function calendarDateKey(value, timeZone = DEFAULT_MEMORY_TIME_ZONE) {
  if (value === null || value === undefined || value === '') return '';
  if (value instanceof Date) return dateKeyInTimeZone(value, timeZone);
  const text = String(value).trim();
  if (!text || text === UNKNOWN_CALENDAR_TIME) return '';
  if (DATE_KEY.test(text)) return isValidCalendarDate(text) ? text : '';
  return dateKeyInTimeZone(text, timeZone);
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
  const text = String(value ?? '').trim();
  if (!text || text === UNKNOWN_CALENDAR_TIME) return '';
  if (DATE_KEY.test(text)) return isValidCalendarDate(text) ? text : '';
  const parts = calendarParts(value, timeZone);
  if (!parts) return '';
  const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.slice(3);
  const clock = `${parts.hour}:${parts.minute}${seconds ? ':' + parts.second : ''}`;
  return `${parts.year}-${parts.month}-${parts.day} ${clock} ${offset}`;
}

export function formatCalendarTimestamp(value, timeZone = DEFAULT_MEMORY_TIME_ZONE) {
  const text = String(value ?? '').trim();
  if (!text || text === UNKNOWN_CALENDAR_TIME) return '';
  if (DATE_KEY.test(text)) return isValidCalendarDate(text) ? text : '';
  return timestampInTimeZone(value, timeZone);
}

export function calendarAgeDays(referenceValue, now, timeZone = DEFAULT_MEMORY_TIME_ZONE) {
  if (now === null || now === undefined) return null;
  const text = String(referenceValue ?? '').trim();
  if (!text || text === UNKNOWN_CALENDAR_TIME) return null;
  if (DATE_KEY.test(text)) {
    if (!isValidCalendarDate(text)) return null;
    const today = calendarDateKey(now, timeZone);
    if (!today) return null;
    return {
      ageDays: Math.max(0, (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${text}T00:00:00Z`)) / 86_400_000),
      referenceTime: text,
    };
  }
  const timestamp = new Date(text);
  if (!Number.isFinite(timestamp.getTime())) return null;
  if (typeof now === 'string' && DATE_KEY.test(now.trim())) {
    const today = calendarDateKey(now, timeZone);
    const refDay = dateKeyInTimeZone(timestamp, timeZone);
    if (!today || !refDay) return null;
    return {
      ageDays: Math.max(0, (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${refDay}T00:00:00Z`)) / 86_400_000),
      referenceTime: timestamp.toISOString(),
    };
  }
  const nowDate = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(nowDate.getTime())) return null;
  return {
    ageDays: Math.max(0, (nowDate.getTime() - timestamp.getTime()) / 86_400_000),
    referenceTime: timestamp.toISOString(),
  };
}

export function resolveSearchReferenceTime(now, label = 'now') {
  if (now === undefined) {
    const date = new Date();
    return { precision: 'timestamp', value: date, date };
  }
  if (now === null) {
    return { precision: 'none', value: null, date: null };
  }
  if (now instanceof Date) {
    if (!Number.isFinite(now.getTime())) throw new Error(`${label} 不是有效时间。`);
    return { precision: 'timestamp', value: now, date: now };
  }
  if (typeof now === 'string') {
    const text = now.trim();
    if (!text) throw new Error(`${label} 不是有效时间。`);
    if (DATE_KEY.test(text)) {
      if (!isValidCalendarDate(text)) throw new Error(`${label} 不是有效时间。`);
      return { precision: 'date', value: text, date: null };
    }
    const parsed = new Date(text);
    if (!Number.isFinite(parsed.getTime())) throw new Error(`${label} 不是有效时间。`);
    return { precision: 'timestamp', value: parsed, date: parsed };
  }
  const parsed = new Date(now);
  if (!Number.isFinite(parsed.getTime())) throw new Error(`${label} 不是有效时间。`);
  return { precision: 'timestamp', value: parsed, date: parsed };
}

export function resolveEventSourceCalendarTime({
  occurredAt,
  knownAt,
  sourceTimeKnown,
  sourceTimePrecision,
} = {}, makeError = (message) => Object.assign(new Error(message), { code: 'EVENT_SOURCE_INVALID' })) {
  if (sourceTimeKnown !== undefined && typeof sourceTimeKnown !== 'boolean') {
    throw makeError('sourceTimeKnown must be a boolean.');
  }
  if (sourceTimePrecision !== undefined && !SOURCE_TIME_PRECISIONS.includes(sourceTimePrecision)) {
    throw makeError('sourceTimePrecision must be none, date, or timestamp.');
  }
  const rawOccurred = occurredAt === undefined || occurredAt === null ? '' : String(occurredAt).trim();
  const rawKnown = knownAt === undefined || knownAt === null ? '' : String(knownAt).trim();
  const hasOccurred = rawOccurred.length > 0;
  const hasKnown = rawKnown.length > 0;
  const explicitNone = sourceTimeKnown === false || sourceTimePrecision === 'none';

  if (explicitNone || (!hasOccurred && sourceTimeKnown === undefined && sourceTimePrecision === undefined)) {
    if (sourceTimeKnown === true) throw makeError('sourceTimeKnown=true conflicts with missing or none occurredAt.');
    if (sourceTimePrecision && sourceTimePrecision !== 'none') {
      throw makeError(`sourceTimePrecision=${sourceTimePrecision} requires a matching occurredAt.`);
    }
    if (hasOccurred) throw makeError('sourceTimeKnown=false / sourceTimePrecision=none cannot include occurredAt.');
    if (hasKnown) throw makeError('knownAt cannot be supplied when occurredAt is absent or sourceTimeKnown is false.');
    return {
      sourceTimeKnown: false,
      sourceTimePrecision: 'none',
      occurredAt: null,
      knownAt: null,
      knownAtPrecision: 'none',
    };
  }

  if (!hasOccurred) {
    throw makeError('occurredAt is required when sourceTimeKnown is true or sourceTimePrecision is date/timestamp.');
  }
  const parsedOccurred = normalizeCalendarTimeValue(rawOccurred, { allowDate: true, allowNone: false, requireZone: true });
  if (!parsedOccurred) {
    throw makeError(`occurredAt is not a valid YYYY-MM-DD date or zoned ISO 8601 timestamp: ${rawOccurred}`);
  }
  if (sourceTimePrecision !== undefined && sourceTimePrecision !== parsedOccurred.precision) {
    throw makeError(`sourceTimePrecision (${sourceTimePrecision}) does not match occurredAt (${parsedOccurred.precision}).`);
  }
  let resolvedKnown = parsedOccurred;
  if (hasKnown) {
    resolvedKnown = normalizeCalendarTimeValue(rawKnown, { allowDate: true, allowNone: false, requireZone: true });
    if (!resolvedKnown) {
      throw makeError(`knownAt is not a valid YYYY-MM-DD date or zoned ISO 8601 timestamp: ${rawKnown}`);
    }
  }
  return {
    sourceTimeKnown: true,
    sourceTimePrecision: parsedOccurred.precision,
    occurredAt: parsedOccurred.value,
    knownAt: resolvedKnown.value,
    knownAtPrecision: resolvedKnown.precision,
  };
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
