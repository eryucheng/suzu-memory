import { calendarDateKey, DEFAULT_MEMORY_TIME_ZONE, recentCalendarWindows, resolveCalendarArguments,
  resolveCalendarExpression, CALENDAR_DATE_EXCLUSION as DATE_EXCLUSION } from '@suzu-memory/core';
import { maskQuotedText, maskRejectedRequests, queryConnectorLength } from './query-text.mjs';
export { addCalendarDays } from '@suzu-memory/core';

export function resolveStructuredTemporalQuery(query, time, now, timeZone) {
  const today = time && now !== null ? calendarDateKey(now, timeZone) : '';
  const ordering = today && ['latest', 'recent'].includes(time?.order) ? time.order : 'relevance';
  const dates = ordering === 'relevance' ? resolveCalendarArguments(today, time) : null;
  const exactWindow = dates ? { startDate: dates.startDate, endDate: dates.endDate } : null;
  const { coreWindow, toleranceWindow } = ordering === 'recent' ? recentCalendarWindows(today)
    : { coreWindow: exactWindow, toleranceWindow: exactWindow };
  const { startDate = null, endDate = null } = coreWindow ?? {};
  const matched = Boolean(coreWindow) || ordering === 'latest';
  const topic = matched && typeof time.topic === 'string' && time.topic.length <= 2000 ? time.topic.trim() : query;
  return {
    source: 'tool-arguments', matched, precision: dates ? 'exact' : matched ? 'vague' : null,
    kind: coreWindow ? (startDate === endDate ? 'day' : 'range') : ordering === 'latest' ? 'latest' : null,
    expression: '', startDate, endDate, coreWindow, toleranceWindow, ordering,
    ...(ordering === 'latest' ? { cutoffDate: today } : {}),
    remainingQuery: topic,
  };
}

const ZH_SCHEDULE_OVERVIEW_PATTERNS = [
  /^(?:我(?:们)?|咱(?:们)?)?(?:还)?(?:有(?:没有)?|需要|要)(?:哪些|什么|啥)?(?:(?:需要|要)?(?:提醒(?:我(?:们)?|咱(?:们)?)?|(?:我(?:们)?|咱(?:们)?)?(?:记得|注意|办|做|处理))的?)?(?:安排|计划|日程|行程|待办(?:事项)?|提醒(?:事项)?|事项|备忘)(?:吗|呢|啊|呀|吧)?$/u,
  /^(?:我(?:们)?|咱(?:们)?)?(?:还)?(?:有(?:哪些|什么|啥)|有没有)(?:(?:需要|要)?(?:提醒(?:我(?:们)?|咱(?:们)?)?|(?:我(?:们)?|咱(?:们)?)?(?:记得|注意|办|做|处理))的?)?事(?:情)?(?:吗|呢|啊|呀|吧)?$/u,
  /^(?:我(?:们)?|咱(?:们)?)?(?:还)?(?:有(?:没有)?|需要|要)(?:哪些|什么|啥)?(?:需要|要)(?:提醒(?:我(?:们)?|咱(?:们)?)?|(?:我(?:们)?|咱(?:们)?)?(?:记得|注意|办|做|处理))的?事(?:情)?(?:吗|呢|啊|呀|吧)?$/u,
  /^(?:我(?:们)?|咱(?:们)?)?(?:还)?(?:需要|要)(?:提醒(?:我(?:们)?|咱(?:们)?)?|记得|注意|办|做|处理)(?:哪些|什么|啥)(?:事(?:情)?)?(?:吗|呢|啊|呀|吧)?$/u,
  /^(?:(?:我(?:们)?|咱(?:们)?)?的?)?(?:安排|计划|日程|行程|待办(?:事项)?|提醒(?:事项)?|事项|备忘)(?:有(?:哪些|什么|啥)|是什么)(?:吗|呢|啊|呀|吧)?$/u,
];

const EN_SCHEDULE_OVERVIEW_PATTERNS = [
  /^what(?:'s|’s|\s+is|\s+are)?\s+(?:(?:my|our|the|any|upcoming|open|pending)\s+)*(?:schedule|plans?|agenda|reminders?|to-?dos?|tasks?|errands?)(?:\s+(?:do\s+(?:i|we)\s+have|are\s+there|for|on|in))*$/iu,
  /^(?:(?:do\s+(?:i|we)\s+have|are\s+there|is\s+there)\s+)?(?:any\s+)?(?:(?:upcoming|open|pending)\s+)?(?:reminders?|plans?|tasks?|to-?dos?|errands?|schedule|agenda)(?:\s+(?:due|scheduled|planned|coming\s+up|to\s+do|to\s+remember|to\s+handle|arriving|expected|for|on|in))*$/iu,
  /^(?:what(?:'s|’s|\s+is|\s+are)|(?:is\s+there\s+)?anything)\s+(?:due|scheduled|planned|coming\s+up|to\s+do|to\s+remember|to\s+handle|arriving|expected)(?:\s+(?:for|on|in))?$/iu,
];

export function isScheduleOverview(query) {
  const normalized = String(query || '').trim().replace(/[？?。！!]+$/u, '').replace(/\s+/gu, ' ').trim();
  if (!normalized) return false;
  const compactZh = normalized.replace(/\s+/gu, '');
  return ZH_SCHEDULE_OVERVIEW_PATTERNS.some(pattern => pattern.test(compactZh))
    || EN_SCHEDULE_OVERVIEW_PATTERNS.some(pattern => pattern.test(normalized));
}

export function resolveTemporalQuery(query, now = new Date(), timeZone = DEFAULT_MEMORY_TIME_ZONE) {
  const text = String(query || '');
  let grammar = maskQuotedText(maskRejectedRequests(text));
  const scanExclusions = DATE_EXCLUSION.test(grammar);
  const excluded = [];
  let selected = null, last;
  for (;;) {
    const parsed = resolveCalendarExpression(grammar, now, timeZone);
    last = parsed;
    const span = parsed.span;
    if (!span) break;
    if (span.excluded) {
      span.end += queryConnectorLength(text.slice(span.end));
      excluded.push(span);
    } else if (!selected) selected = parsed;
    // Ordinary single-window queries retain the existing one-pass path.
    // Corrections also inspect trailing exclusions after the selected date.
    if (!scanExclusions) break;
    grammar = `${grammar.slice(0, span.start)}${' '.repeat(span.end - span.start)}${grammar.slice(span.end)}`;
  }
  if (!selected) {
    // A standalone month or schedule overview uses the caller's local year.
    const month = /^\s*((?:1[0-2]|0?[1-9])\s*月)\s*/u.exec(grammar);
    if (month && now !== null) {
      const remainingQuery = text.slice(month[0].length).trim();
      if (/^[？?。！!]*$/u.test(remainingQuery) || isScheduleOverview(remainingQuery)) {
        const { span: inferredSpan, ...inferred } = resolveCalendarExpression('今年' + month[1], now, timeZone);
        if (inferredSpan) return { ...inferred, expression: month[1], remainingQuery };
      }
    }
    const { span, ...unresolved } = last;
    return { ...unresolved, remainingQuery: text };
  }
  const { span, ...resolved } = selected;
  let remainingQuery = text;
  for (const removed of [span, ...excluded]) {
    remainingQuery = `${remainingQuery.slice(0, removed.start)}${' '.repeat(removed.end - removed.start)}${remainingQuery.slice(removed.end)}`;
  }
  return {
    ...resolved,
    ...(resolved.ordering === 'latest' && now !== null ? { cutoffDate: calendarDateKey(now, timeZone) } : {}),
    expression: text.slice(span.start, span.end),
    remainingQuery: remainingQuery.replace(/\s+/gu, ' ').trim(),
  };
}
