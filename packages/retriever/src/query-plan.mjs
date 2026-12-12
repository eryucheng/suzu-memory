import { isScheduleOverview, resolveStructuredTemporalQuery, resolveTemporalQuery } from './temporal-query.mjs';
import { recallCorePhrases } from './query.mjs';

/** Keep ordinary recall intact; exact dates also scope a topic-only search. */
export function createRetrievalQueryPlan({ query, time, now, timeZone, strictCalendar }) {
  const retrievalQuery = String(query).trim();
  const structured = time !== undefined;
  const temporal = structured ? resolveStructuredTemporalQuery(retrievalQuery, time, now, timeZone)
    : resolveTemporalQuery(retrievalQuery, now, timeZone);
  const topic = temporal.remainingQuery;
  const hasTopic = recallCorePhrases(topic).length > 0;
  const calendarOverview = temporal.matched && (structured ? topic === ''
    : !hasTopic || (Boolean(temporal.coreWindow) && isScheduleOverview(topic)));
  const calendarWindow = (strictCalendar || (structured && calendarOverview)) && temporal.precision === 'exact' ? temporal.coreWindow : null;
  const calendarQuery = !calendarWindow && temporal.precision === 'exact' && temporal.coreWindow && hasTopic
    && (structured || topic !== retrievalQuery) && !calendarOverview ? { text: topic, ...temporal.coreWindow } : null;
  const dueReminderWindow = !calendarOverview && !strictCalendar && temporal.matched
    && temporal.precision === 'exact' && temporal.coreWindow
    && temporal.coreWindow.startDate === temporal.coreWindow.endDate
    ? temporal.coreWindow : null;
  return { retrievalQuery: calendarWindow ? topic : structured && calendarOverview ? '' : retrievalQuery,
    temporal, calendarQuery, calendarWindow, calendarOverview, dueReminderWindow };
}
