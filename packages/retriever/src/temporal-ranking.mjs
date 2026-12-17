import { calendarDateKey, eventCalendarRange, eventCalendarTimeTrusted, hasExplicitEventTime,
  isStatefulMemoryKind, isValidCalendarDate, legacyGoalCalendarDate,
  normalizeCalendarRange, sourceCalendarTimeKnown } from '@suzu-memory/core';

const DAY_MS = 86_400_000;
const dayNumber = day => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
const clean = value => String(value ?? '').trim();
const isState = node => isStatefulMemoryKind(node.kind)
  || !['', 'not_applicable', 'unspecified'].includes(clean(node.state_family));

export function memoryRecordedCalendarDate(node, timeZone) {
  if (!sourceCalendarTimeKnown(node)) return '';
  return calendarDateKey(node.known_at || node.valid_from || node.recorded_at, timeZone);
}

export function memoryCalendarDate(node, timeZone) {
  if (!sourceCalendarTimeKnown(node)) {
    if (node.kind === 'utterance') return '';
    if (hasExplicitEventTime(node)) {
      return calendarDateKey(node.event_date || node.event_start, timeZone) || legacyGoalCalendarDate(node);
    }
    return legacyGoalCalendarDate(node);
  }
  if (node.kind === 'utterance') return calendarDateKey(node.event_date || node.event_start || node.recorded_at, timeZone);
  const eventDate = calendarDateKey(node.event_date || node.event_start, timeZone);
  if (isState(node)) {
    return eventDate || legacyGoalCalendarDate(node) || memoryRecordedCalendarDate(node, timeZone);
  }
  return eventDate || (['event', 'episode'].includes(node.kind) ? '' : calendarDateKey(node.known_at || node.recorded_at, timeZone));
}

const point = date => ({ startDate: date, endDate: date });

export function memoryCalendarRange(node, timeZone) {
  const range = eventCalendarRange(node);
  if (range || node.kind !== 'episode' || !eventCalendarTimeTrusted(node)) return range;
  const startDate = calendarDateKey(node.event_start, timeZone);
  const endDate = calendarDateKey(node.event_end, timeZone);
  return startDate && endDate > startDate ? { startDate, endDate, precision: 'range', spansRange: true } : null;
}

export function memoryExpectedCalendarExtent(node, timeZone) {
  if (!node || node.kind === 'utterance' || !eventCalendarTimeTrusted(node)) return null;
  const range = normalizeCalendarRange(node.metadata?.expectedTimeRange);
  if (range) return range;
  const date = calendarDateKey(node.metadata?.expectedDate || node.metadata?.expectedStart, timeZone);
  return date ? point(date) : null;
}

function memoryCalendarExtents(node, timeZone) {
  const range = memoryCalendarRange(node, timeZone);
  const expected = memoryExpectedCalendarExtent(node, timeZone);
  const extents = [];
  const seen = new Set();
  const push = extent => {
    if (!extent) return;
    const key = `${extent.startDate}|${extent.endDate}|${extent.precision || ''}|${Boolean(extent.spansRange)}`;
    if (seen.has(key)) return;
    seen.add(key);
    extents.push(extent);
  };
  if (range && !isState(node)) {
    push(range);
    push(expected);
    return extents;
  }
  push(range);
  const date = memoryCalendarDate(node, timeZone);
  if (date) push(point(date));
  if (isState(node)) {
    const recorded = memoryRecordedCalendarDate(node, timeZone);
    if (recorded) push(point(recorded));
  }
  push(expected);
  return extents;
}

export function memoryKnownBy(node, cutoff, timeZone) {
  if (isState(node)) return !(memoryRecordedCalendarDate(node, timeZone) > cutoff);
  const primary = memoryCalendarRange(node, timeZone)?.endDate || memoryCalendarDate(node, timeZone);
  const date = primary || (memoryExpectedCalendarExtent(node, timeZone) ? memoryRecordedCalendarDate(node, timeZone) : '');
  return !(date > cutoff);
}

function matchingExtent(extent, window) {
  if (!extent || !window) return null;
  if (!extent.spansRange) return extent.startDate >= window.startDate && extent.endDate <= window.endDate ? extent : null;
  const startDate = extent.startDate > window.startDate ? extent.startDate : window.startDate;
  const endDate = extent.endDate < window.endDate ? extent.endDate : window.endDate;
  return startDate <= endDate ? { startDate, endDate } : null;
}

export function memoryWithinCalendarWindow(node, window, timeZone) {
  return memoryCalendarExtents(node, timeZone).some(extent => matchingExtent(extent, window));
}

export function temporalAffinity(date, temporal) {
  const core = temporal?.coreWindow;
  const tolerance = temporal?.toleranceWindow;
  if (!date || !core || !tolerance) return 0;
  const day = dayNumber(date);
  const start = dayNumber(core.startDate), end = dayNumber(core.endDate);
  const lower = dayNumber(tolerance.startDate), upper = dayNumber(tolerance.endDate);
  if (!Number.isFinite(day) || day < lower || day > upper) return 0;
  if (day < start) return (day - lower) / Math.max(1, start - lower) * (temporal.ordering === 'recent' ? 0.5 : 1);
  if (day > end) return (upper - day) / Math.max(1, upper - end);
  return temporal.ordering === 'recent' ? 0.5 + 0.5 * (day - start) / Math.max(1, end - start) : 1;
}

function extentAffinity(extent, temporal) {
  const match = matchingExtent(extent, temporal.toleranceWindow);
  if (!match) return 0;
  if (extent.spansRange) {
    const target = temporal.ordering === 'recent' ? temporal.coreWindow.endDate : temporal.coreWindow.startDate;
    const day = target < match.startDate ? match.startDate : target > match.endDate ? match.endDate : target;
    return temporalAffinity(day, temporal);
  }
  const score = temporalAffinity(extent.startDate, temporal);
  return extent.startDate === extent.endDate ? score : Math.min(score, temporalAffinity(extent.endDate, temporal));
}

const rankingStartDate = ranking => ranking.range?.startDate || ranking.date;

function bestExtent(node, temporal, timeZone) {
  if (isState(node) && !temporal.coreWindow) {
    const date = memoryRecordedCalendarDate(node, timeZone);
    return date ? point(date) : undefined;
  }
  const extents = memoryCalendarExtents(node, timeZone);
  return extents.sort((a, b) => extentAffinity(b, temporal) - extentAffinity(a, temporal)
    || Number(Boolean(matchingExtent(b, temporal.toleranceWindow))) - Number(Boolean(matchingExtent(a, temporal.toleranceWindow))))[0];
}

function dateOrder(candidate, timeZone) {
  const date = candidate.temporalRanking ? rankingStartDate(candidate.temporalRanking)
    : memoryCalendarExtents(candidate.node, timeZone)[0]?.startDate;
  const node = candidate.node;
  const known = sourceCalendarTimeKnown(node);
  const instant = !known
    ? (hasExplicitEventTime(node) && node.kind !== 'utterance' ? node.event_start : '')
    : node.kind === 'utterance' ? node.event_start || (node.event_date ? '' : node.recorded_at)
    : isState(node) ? node.known_at || node.valid_from : node.event_start;
  const parsed = instant && !isValidCalendarDate(instant) && Number.isFinite(Date.parse(instant))
    ? Date.parse(instant) : 0;
  return [date || '', parsed];
}

// A topicless, unbounded past query should cover the history rather than spend
// every available slot on the most recent burst of conversation.
function historicalCoverage(candidates, limit) {
  const remaining = [...candidates].sort((a, b) => Number(b.node.importance || 0) - Number(a.node.importance || 0)
    || rankingStartDate(a.temporalRanking).localeCompare(rankingStartDate(b.temporalRanking))
    || clean(a.node.id).localeCompare(clean(b.node.id)));
  const selected = [];
  const selectedDays = [];
  while (remaining.length && selected.length < limit) {
    let best = 0, bestDistance = -1;
    if (selectedDays.length) for (let index = 0; index < remaining.length; index++) {
      const day = dayNumber(rankingStartDate(remaining[index].temporalRanking));
      const distance = Math.min(...selectedDays.map(previous => Math.abs(previous - day)));
      if (distance > bestDistance) { best = index; bestDistance = distance; }
    }
    const [candidate] = remaining.splice(best, 1);
    selected.push(candidate);
    selectedDays.push(dayNumber(rankingStartDate(candidate.temporalRanking)));
  }
  const ids = new Set(selected.map(candidate => candidate.node.id));
  return [...selected, ...candidates.filter(candidate => !ids.has(candidate.node.id))];
}

export function rankTemporalCandidates(candidates, temporal, { timeZone, temporalWeight = 0.35, topicless = false,
  maximumReturnedCandidates = 5, maximumChainMemories = 3 } = {}) {
  if (!temporal?.matched) return candidates;
  const latest = temporal.ordering === 'latest';
  const weight = Number.isFinite(Number(temporalWeight)) ? Math.max(0, Number(temporalWeight)) : 0.35;
  const unique = new Map();
  for (const candidate of candidates) {
    const existing = unique.get(candidate.node.id);
    if (!existing || Number(candidate.score) > Number(existing.score)) unique.set(candidate.node.id, candidate);
  }
  const ranked = [...unique.values()].map(candidate => {
    const extent = bestExtent(candidate.node, temporal, timeZone);
    const date = extent?.precision ? '' : extent?.startDate || '';
    const timeScore = extentAffinity(extent, temporal);
    const topicScore = candidate.temporalRanking?.topicScore ?? Number(candidate.score);
    const adjustment = temporal.precision === 'exact' ? weight * timeScore : topicScore * weight * timeScore;
    const routeMatches = (candidate.routeMatches || []).filter(route => route.route !== 'temporal');
    if (!topicless && temporal.coreWindow) routeMatches.push({ route: 'temporal', strength: temporal.precision,
      independentlyAdmissible: false, rawScore: timeScore, normalizedScore: timeScore, contribution: adjustment });
    return { ...candidate, score: topicless ? timeScore : temporal.precision === 'exact'
      ? topicScore + adjustment : topicScore * (1 + weight * timeScore), routeMatches,
      routeContributions: { ...candidate.routeContributions, temporal: topicless ? timeScore : adjustment },
      temporalRanking: { date, precision: temporal.precision, topicScore, timeScore, weight,
        ...(extent?.precision ? { range: extent } : {}),
        withinTolerance: Boolean(matchingExtent(extent, temporal.toleranceWindow)) } };
  }).sort((a, b) => {
    const [leftDay, leftInstant] = dateOrder(a, timeZone);
    const [rightDay, rightInstant] = dateOrder(b, timeZone);
    const byDate = rightDay.localeCompare(leftDay) || rightInstant - leftInstant;
    return ((topicless || latest) ? byDate : 0) || (topicless ? 0 : b.score - a.score)
      || Number(b.node.importance || 0) - Number(a.node.importance || 0)
      || byDate || clean(a.node.id).localeCompare(clean(b.node.id));
  });
  return topicless && temporal.kind === 'unbounded'
    ? historicalCoverage(ranked, Math.max(1, Number(maximumReturnedCandidates) || 0, Number(maximumChainMemories) || 0))
    : ranked;
}

export function temporalOverviewCandidates(nodes, temporal, options) {
  const eligible = nodes.flatMap(node => {
    if (['topic', 'reflection'].includes(node.kind)) return [];
    const extent = bestExtent(node, temporal, options.timeZone);
    if (!extent || (temporal.toleranceWindow && !matchingExtent(extent, temporal.toleranceWindow))) return [];
    return [{ node, score: 1,
      lexical: { score: 0, overlap: 0, exactPhrase: false, queryTerms: [], matchedTerms: [] },
      entityScore: 0, similarity: null, admission: 'temporal-overview', routeContributions: {},
      routeMatches: [{ route: 'temporal', strength: temporal.precision, independentlyAdmissible: true,
        rawScore: extentAffinity(extent, temporal), normalizedScore: 1, contribution: 1 }],
    }];
  });
  return rankTemporalCandidates(eligible, temporal, { ...options, topicless: true });
}

const CLOSED_GOAL_PHASES = new Set(['completed', 'cancelled', 'ended', 'retired', 'interrupted']);
const DUE_REMINDER_KINDS = new Set(['open_loop', 'plan', 'commitment']);

export function temporalDueReminderCandidates(nodes, temporal, options) {
  const window = temporal?.coreWindow;
  if (!window) return [];
  const eligible = nodes.flatMap(node => {
    if (node.status !== 'active' || ['utterance', 'topic', 'reflection'].includes(node.kind)) return [];
    if (node.state_family === 'goal' && CLOSED_GOAL_PHASES.has(clean(node.state_phase))) return [];
    const expected = memoryExpectedCalendarExtent(node, options.timeZone);
    let extent = expected && matchingExtent(expected, window) ? expected : null;
    if (!extent && (DUE_REMINDER_KINDS.has(node.kind) || node.state_family === 'goal')) {
      const range = memoryCalendarRange(node, options.timeZone);
      if (range && matchingExtent(range, window)) {
        extent = range;
      } else {
        const explicitDate = !eventCalendarTimeTrusted(node)
          ? legacyGoalCalendarDate(node)
          : (calendarDateKey(node.event_date || node.event_start, options.timeZone) || legacyGoalCalendarDate(node));
        const planned = explicitDate ? point(explicitDate) : null;
        if (planned && matchingExtent(planned, window)) extent = planned;
      }
    }
    if (!extent) return [];
    return [{ node, score: 1,
      lexical: { score: 0, overlap: 0, exactPhrase: false, queryTerms: [], matchedTerms: [] },
      entityScore: 0, similarity: null, admission: 'temporal-overview', routeContributions: {},
      routeMatches: [{ route: 'temporal', strength: temporal.precision, independentlyAdmissible: true,
        rawScore: extentAffinity(extent, temporal), normalizedScore: 1, contribution: 1 }],
    }];
  });
  return rankTemporalCandidates(eligible, temporal, { ...options, topicless: true });
}
