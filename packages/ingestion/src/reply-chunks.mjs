import { currentEventSourceExecution, MODEL_TOKEN_BUDGETS, countInputEventTokens, fittingPrefix, modelRequestTokenBudget } from '@suzu-memory/core';
import { logicalArchiveEventId } from './archive-windows.mjs';

export const DEFAULT_LENGTH_ARCHIVE_POLICY = Object.freeze({
  maximumCoreCharacters: 12_000, maximumCoreMessages: 100,
  maximumContextCharacters: 12_000, maximumRequestCharacters: 64_000,
});

const defaultTokenArchivePolicy = Object.freeze({ maximumCoreTokens: MODEL_TOKEN_BUDGETS.archive.coreTokens,
  maximumCoreMessages: DEFAULT_LENGTH_ARCHIVE_POLICY.maximumCoreMessages,
  maximumContextTokens: MODEL_TOKEN_BUDGETS.archive.contextTokens });

export function archiveChunkPolicyDefaults(options = {}) {
  const hasTokens = ['maximumCoreTokens', 'maximumContextTokens', 'maximumRequestTokens'].some(key => options?.[key] != null);
  const hasCharacters = ['maximumCoreCharacters', 'maximumContextCharacters', 'maximumRequestCharacters'].some(key => options?.[key] != null);
  return !hasTokens && hasCharacters ? DEFAULT_LENGTH_ARCHIVE_POLICY : defaultTokenArchivePolicy;
}

const sourceOf = row => row.metadata?.eventSource || {};
const companionReply = row => row.actor_role === 'companion' ? {
  id: row.metadata?.host?.turnId || logicalArchiveEventId(row), complete: true,
  lastEventId: sourceOf(row).eventId || logicalArchiveEventId(row),
} : null;

// Fragment rows remain one indivisible source message. No source text is lost
// to meet a request budget, and no partial fragment group reaches extraction.
function logicalGroups(rows) {
  const groups = [];
  for (let index = 0; index < rows.length;) {
    const fragment = rows[index].metadata?.suzuMemoryFragment;
    const group = rows.slice(index, index + (fragment?.count || 1));
    if (fragment && (fragment.index !== 1 || group.length !== fragment.count
      || group.some((row, n) => row.metadata?.suzuMemoryFragment?.parentEventId !== fragment.parentEventId
        || row.metadata.suzuMemoryFragment.index !== n + 1))) break;
    groups.push(group);
    index += group.length;
  }
  return groups;
}

async function roundEnds(groups, resolveReply, maximum, reverse = false) {
  const ends = [];
  const seen = new Set();
  for (let step = 0; step < groups.length; step++) {
    const index = reverse ? groups.length - step - 1 : step;
    const row = groups[index].at(-1);
    const reply = await resolveReply(row);
    if (reply?.complete && (sourceOf(row).eventId || logicalArchiveEventId(row)) === reply.lastEventId && !seen.has(reply.id)) {
      seen.add(reply.id);
      ends.push(index + 1);
      if (ends.length >= maximum) break;
    }
  }
  return ends.sort((a, b) => a - b);
}

const characters = rows => rows.reduce((sum, row) => sum + String(row.content?.text || '').length, 0);

export async function planReplyChunk({ pending, previous = [], resolveReply = companionReply, measure,
  flush = false, scanFull = false, readPrevious = null, requestBudget, ...limits }) {
  const defaults = archiveChunkPolicyDefaults(limits);
  const useCharacters = defaults === DEFAULT_LENGTH_ARCHIVE_POLICY;
  const coreField = useCharacters ? 'maximumCoreCharacters' : 'maximumCoreTokens';
  const contextField = useCharacters ? 'maximumContextCharacters' : 'maximumContextTokens';
  const requestField = useCharacters ? 'maximumRequestCharacters' : 'maximumRequestTokens';
  const estimateField = useCharacters ? 'estimatedRequestCharacters' : 'estimatedRequestTokens';
  const maximumCore = limits[coreField] ?? defaults[coreField];
  const maximumCoreMessages = limits.maximumCoreMessages ?? defaults.maximumCoreMessages;
  const budget = useCharacters ? null : requestBudget ?? modelRequestTokenBudget(null, { maximumRequestTokens: limits[requestField] });
  const maximumRequest = budget?.maximumRequestTokens ?? limits[requestField] ?? defaults[requestField];
  const hardLimit = budget?.hardRequestTokens ?? maximumRequest;
  const maximumContext = limits[contextField] ?? (useCharacters ? maximumCore : defaults[contextField]);
  for (const value of [maximumCore, maximumCoreMessages, maximumRequest, maximumContext]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('Archive limits must be positive integers.');
  }
  const groups = logicalGroups(pending);
  if (!groups.length) return { status: pending.length ? 'blocked' : 'skipped',
    reason: pending.length ? 'incomplete-logical-event' : 'no-pending-events',
    inputEventIds: pending.length ? [pending[0].id] : [], eventsProcessed: 0 };
  const contentSize = useCharacters ? characters : countInputEventTokens;
  const sizes = groups.map(contentSize);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const progress = { [useCharacters ? 'characters' : 'tokens']: total, [coreField]: maximumCore, eventsProcessed: 0 };
  if (!flush && !scanFull && total < maximumCore && groups.length < maximumCoreMessages) return {
    status: 'waiting', reason: 'content-length', ...progress,
  };
  const ends = await roundEnds(groups, resolveReply, groups.length);
  let count = 0, size = 0;
  while (count < Math.min(groups.length, maximumCoreMessages)
    && (count === 0 || size + sizes[count] <= maximumCore)) {
    size += sizes[count++];
  }
  count = ends.filter(end => end <= count).at(-1) || count;
  const followingEnd = ends.find(end => end > count);
  // Waiting for an ordinary following round is bounded by the next batch's
  // budget. A long ongoing round cannot grow the waiting tail forever.
  if (!flush && !scanFull && followingEnd === undefined && total < maximumCore * 2
    && groups.length < maximumCoreMessages * 2) {
    return { status: 'waiting', reason: 'following-round', ...progress };
  }
  if (readPrevious) previous = await readPrevious();
  const historyStart = previous.findIndex(row => !row.metadata?.suzuMemoryFragment || row.metadata.suzuMemoryFragment.index === 1);
  const history = logicalGroups(previous.slice(historyStart < 0 ? previous.length : historyStart));
  const historyEnds = await roundEnds(history, resolveReply, 2, true);
  let beforeGroups = historyEnds.length ? history.slice(historyEnds.at(-2) || 0, historyEnds.at(-1)) : [];
  let afterGroups = groups.slice(count, followingEnd ?? groups.length);
  // Read-only overlap is optional when a whole source message cannot fit. Core
  // messages are never truncated or turned into duplicate evidence.
  while (beforeGroups.length && contentSize(beforeGroups.flat()) > maximumContext) beforeGroups.shift();
  while (afterGroups.length && contentSize(afterGroups.flat()) > maximumContext) afterGroups.pop();
  let before = beforeGroups.flat(), after = afterGroups.flat();
  const requestSize = (n, preceding = before, following = after) => measure({
    events: groups.slice(0, n).flat(), previousContextEvents: preceding, continuationGuidanceEvents: following,
  });
  if (requestSize(count) > maximumRequest) after = [];
  if (requestSize(count) > maximumRequest) before = [];
  if (requestSize(count) > maximumRequest) {
    const low = fittingPrefix(groups.slice(0, count), prefix => requestSize(prefix.length, [], []) <= maximumRequest).length;
    count = ends.filter(end => end <= low).at(-1) || low;
    if (!count) {
      const singleSize = requestSize(1, [], []);
      if (singleSize > hardLimit) return { status: 'blocked', reason: useCharacters ? 'input-event-exceeds-character-limit' : 'input-event-exceeds-token-limit',
        inputEventIds: groups[0].map(row => row.id), [requestField]: hardLimit, [estimateField]: singleSize, eventsProcessed: 0 };
      count = 1;
    }
  }
  const events = groups.slice(0, count).flat();
  return { status: 'ready', reason: flush ? 'flush' : 'content-length', events,
    previousContextEvents: before, continuationGuidanceEvents: after,
    coreCharacters: characters(events), ...(useCharacters ? {} : { coreTokens: contentSize(events) }), [coreField]: maximumCore,
    coreMessages: count, maximumCoreMessages,
    [estimateField]: requestSize(count), [requestField]: maximumRequest };
}



export async function selectReplyChunk({ repository, agentId, policy, measure, requestBudget }) {
  const scope = {
    hostId: policy.hostId,
    sessionId: policy.sessionId,
    sourceOrder: !policy.hostId || Boolean(currentEventSourceExecution()?.sourceScope),
    includeTotal: false,
  };
  const page = repository.listInputEvents(agentId, { ...scope, statuses: ['pending'], limit: 500 });
  if (page.items.length) {
    const preceding = repository.listInputEvents(agentId, {
      ...scope, statuses: ['processing'], beforeSourceEvent: page.items[0], limit: 1,
    });
    if (preceding.items.length) {
      return { status: 'waiting', reason: 'processing-preceding-events', eventsProcessed: 0 };
    }
  }
  const retryTaskId = page.items[0]?.metadata?.suzuMemoryProcessing?.retryRequestedBy;
  const otherWork = retryTaskId ? page.items.findIndex(row => row.metadata?.suzuMemoryProcessing?.retryRequestedBy !== retryTaskId) : -1;
  const pending = otherWork === -1 ? page.items : page.items.slice(0, otherWork);
  const readPrevious = () => page.items.length ? repository.listInputEvents(agentId, { statuses: ['archived'], limit: 500,
    ...scope, descending: true, beforeSourceEvent: page.items[0] }).items
    .filter(row => row.processing_disposition !== 'quarantined').reverse() : [];
  const splitLimit = page.items[0]?.metadata?.suzuMemoryProcessing?.extractionMaximumMessages;
  const splitPolicy = Number.isSafeInteger(splitLimit) && splitLimit > 0 ? { maximumCoreMessages: Math.min(
    policy.maximumCoreMessages ?? DEFAULT_LENGTH_ARCHIVE_POLICY.maximumCoreMessages, splitLimit), flush: true } : {};
  return planReplyChunk({ pending, readPrevious, scanFull: Boolean(page.hasMore),
    ...policy, ...(retryTaskId ? { flush: true } : {}), ...splitPolicy,
    measure, requestBudget });
}
