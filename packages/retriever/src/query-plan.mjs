import { isScheduleOverview, resolveStructuredTemporalQuery, resolveTemporalQuery } from './temporal-query.mjs';
import { recallCorePhrases } from './query.mjs';

/** Keep ordinary recall intact; exact dates also scope a topic-only search. */
export function createRetrievalQueryPlan({ query, time, now, timeZone }) {
  const retrievalQuery = String(query).trim();
  const structured = time !== undefined;
  const temporal = structured ? resolveStructuredTemporalQuery(retrievalQuery, time, now, timeZone)
    : resolveTemporalQuery(retrievalQuery, now, timeZone);
  const topic = temporal.remainingQuery;
  const hasTopic = recallCorePhrases(topic).length > 0;
  const calendarOverview = temporal.matched && (structured ? topic === ''
    : !hasTopic || (Boolean(temporal.coreWindow) && isScheduleOverview(topic)));
  const calendarQuery = temporal.precision === 'exact' && temporal.coreWindow && hasTopic
    && (structured || topic !== retrievalQuery) && !calendarOverview ? { text: topic, ...temporal.coreWindow } : null;
  return { retrievalQuery: structured && calendarOverview ? '' : retrievalQuery, temporal, calendarQuery, calendarOverview };
}
