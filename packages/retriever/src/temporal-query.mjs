import { dateKeyInTimeZone, DEFAULT_MEMORY_TIME_ZONE, recentCalendarWindows, resolveCalendarArguments,
  resolveCalendarExpression, CALENDAR_DATE_EXCLUSION as DATE_EXCLUSION } from '@suzu-memory/core';
import { maskQuotedText, maskRejectedRequests, queryConnectorLength } from './query-text.mjs';
export { addCalendarDays } from '@suzu-memory/core';

export function resolveStructuredTemporalQuery(query, time, now, timeZone) {
  const today = time ? dateKeyInTimeZone(now, timeZone) : '';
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

export function isScheduleOverview(query) {
  return /^(?:有(?:哪些|什么)(?:安排|计划)|(?:安排|计划)有哪些)$/u.test(query.trim().replace(/[？?。！!]+$/u, '').trim());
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
    if (month) {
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
    ...(resolved.ordering === 'latest' ? { cutoffDate: dateKeyInTimeZone(now, timeZone) } : {}),
    expression: text.slice(span.start, span.end),
    remainingQuery: remainingQuery.replace(/\s+/gu, ' ').trim(),
  };
}
