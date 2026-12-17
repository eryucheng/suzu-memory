import { aggregateComparableSourceOrder, compareSourceOrders, MODEL_TOKEN_BUDGETS, fitModelRequestBatch,
  fitModelRequestContext, modelRequestTokenBudget, organizationInputIsCurrent, prepareModelRequest,
  splitModelRequestItems, entityLabelKey, memoryWorldsCompatible, createMemoryPersonModel, memoryPersonText,
  memoryTextLanguage, sourceCalendarTimeKnown } from '@suzu-memory/core';
import { rankEventContinuityCandidates, prepareEventContinuity, findOrganizationHistoryCandidates,
  filterHistoryCandidatesBySimilarity, MAXIMUM_HISTORY_MEMORIES } from '@suzu-memory/analysis';
import { selectConsolidationContext } from './consolidation-planner.mjs';
import { prepareStructureMemberships } from './structure-plans.mjs';
import { prepareRelationGeneration } from './relation-service.mjs';
import { buildConsolidationRequest } from './consolidation-generation-batch.mjs';
import { structureGenerationMaterial } from './generation-input.mjs';
import { buildRelationGenerationInput } from './relation-prompt.mjs';

export const ORGANIZATION_TOKEN_BUDGET = MODEL_TOKEN_BUDGETS.organization;
export const ORGANIZATION_PLAN_VERSION = 2;
export const HISTORY_CONTEXT_BUDGET_RATIO = 0.35;
const MAXIMUM_CANDIDATE_CONTAINERS = 10;

function containerKey(repository, container) {
  const row = { ...container, title: container.summary?.title || container.title, content: container.summary?.content || container.content || '' };
  const title = memoryPersonText(repository, row, 'title');
  const content = memoryPersonText(repository, row, 'content');
  if (!content.text.trim()) return null;
  const times = [container.eventDate ?? null, container.eventStart ?? null, container.eventEnd ?? null];
  const actors = (container.actorRoles || []).map(({ actorRole, actorKey, role, isPrimary }) =>
    JSON.stringify([actorRole, actorKey, role, Boolean(isPrimary)])).sort();
  return JSON.stringify([container.kind, container.subjectRole, container.subjectKey, container.reality,
    container.worldId, container.worldFrame, entityLabelKey(title.text), title.personSpans, content,
    [...container.memberIds].sort(), times, actors]);
}

function distinctContainers(repository, containers) {
  const ids = new Set(), keys = new Set();
  return containers.filter(container => {
    if (ids.has(container.id)) return false;
    ids.add(container.id);
    const key = containerKey(repository, container);
    if (key && keys.has(key)) return false;
    if (key) keys.add(key);
    return true;
  });
}

export function organizationBudget(generator, options) {
  const { maximumReservedOutputTokens, templateTokens } = ORGANIZATION_TOKEN_BUDGET;
  return modelRequestTokenBudget(generator, { maximumReservedOutputTokens, templateTokens, ...options });
}

const isDirectHistoryLink = (selection, id) => selection.candidateReasons[id]?.depth === 1
  && selection.candidateReasons[id].relations.some(relation => ['same_thread', 'shared_source'].includes(relation));

function historyCandidates(selection, continuity) {
  const organization = selection.candidateIds;
  const events = continuity.candidateIds;
  const direct = organization.filter(id => isDirectHistoryLink(selection, id));
  const ranked = new Set(direct);
  for (let i = 0; i < Math.max(organization.length, events.length); i++) {
    if (organization[i]) ranked.add(organization[i]);
    if (events[i]) ranked.add(events[i]);
  }
  return [...ranked];
}

export function newOrganizationPart(id, memoryIds) {
  return { id, status: 'pending',
    relationContext: { anchorMemoryIds: memoryIds, candidateMemoryIds: [], includeAnchorPairs: true } };
}

export function partitionOrganizationPart(part) {
  const { anchorMemoryIds } = part.relationContext;
  const pieces = part.completedOutputs?.some(key => key !== 'associations') && part.missingOutputs?.length
    ? [anchorMemoryIds] : splitModelRequestItems(anchorMemoryIds);
  return pieces.map((ids, index) => ({
    ...newOrganizationPart(`${part.id}.${index}`, ids),
    coveredOutputs: [...new Set([...(part.coveredOutputs || []), ...(part.completedOutputs || [])])],
  }));
}

export function selectSharedOrganizationHistory(parts, {
  repository, agentId, selectionPolicy, excludedIds = [], embeddingModel, includeContinuity = true,
} = {}) {
  const groups = [];
  for (const part of parts) {
    const activeAnchors = (part.relationContext?.anchorMemoryIds || [])
      .filter(id => repository.getMemory(id)?.status === 'active');
    if (activeAnchors.length) groups.push(activeAnchors);
  }
  if (groups.length < 2) return [];
  const allAnchors = [...new Set(groups.flat())];
  const baseExcluded = [...new Set([...excludedIds, ...allAnchors])];
  const perPart = [];
  const stats = new Map();
  for (const anchors of groups) {
    const excludeMemoryIds = baseExcluded.filter(id => !anchors.includes(id));
    const selection = selectConsolidationContext({
      ...selectionPolicy, repository, agentId, triggerMemoryIds: anchors,
      excludeNewMemoryIds: excludeMemoryIds, organizeNewMemories: true, discoverNearbyContainers: false,
    });
    const { candidateIds: indexed, embeddings } = findOrganizationHistoryCandidates({
      repository, agentId, memoryIds: anchors, excludeMemoryIds, includeContinuity, embeddingModel,
    });
    const directIds = new Set(selection.candidateIds.filter(id => isDirectHistoryLink(selection, id)));
    const filteredSelectionIds = filterHistoryCandidatesBySimilarity({
      repository, agentId, anchorMemoryIds: anchors, candidateIds: selection.candidateIds,
      embeddings, embeddingModel, includeArchived: includeContinuity, protectedIds: directIds,
    });
    const filteredSelection = { ...selection, candidateIds: filteredSelectionIds };
    const continuitySelection = !includeContinuity ? { origins: [], candidateIds: [] }
      : rankEventContinuityCandidates({
        repository, agentId, memoryIds: anchors, excludeMemoryIds, embeddingModel, protectedIds: directIds,
        history: { candidateIds: [...filteredSelectionIds, ...indexed], embeddings },
      });
    const list = [...new Set([...historyCandidates(filteredSelection, continuitySelection), ...indexed])];
    perPart.push(list);
    for (const [rank, id] of list.entries()) {
      const entry = stats.get(id) || { id, parts: 0, score: 0, bestRank: rank };
      entry.parts += 1;
      entry.score += 1 / (rank + 1);
      if (rank < entry.bestRank) entry.bestRank = rank;
      stats.set(id, entry);
    }
  }
  const shared = [...stats.values()]
    .filter(entry => entry.parts > 1)
    .sort((a, b) => b.parts - a.parts || b.score - a.score || a.bestRank - b.bestRank || a.id.localeCompare(b.id))
    .map(entry => entry.id);
  const chosen = new Set(shared.slice(0, MAXIMUM_HISTORY_MEMORIES));
  for (let rank = 0; chosen.size < MAXIMUM_HISTORY_MEMORIES && perPart.some(list => rank < list.length); rank++) {
    for (const list of perPart) {
      const id = list[rank];
      if (id && !chosen.has(id)) {
        chosen.add(id);
        if (chosen.size >= MAXIMUM_HISTORY_MEMORIES) break;
      }
    }
  }
  return [...chosen];
}

const completedPartHistory = part =>
  part.status === 'completed' && (part.historicalOrder?.length || part.relationContext?.candidateMemoryIds?.length);

export function resolveOrganizationHistoryPrefix({
  repository, agentId, runId, parts, index, selectionPolicy, excludedIds = [], embeddingModel, includeContinuity = true,
}) {
  const previousWithHistory = [...parts.slice(0, index)].reverse().find(completedPartHistory);
  const priorRunPart = !previousWithHistory
    ? repository.listConsolidationRuns(agentId, { statuses: ['completed', 'no_proposals'], limit: 2, order: 'desc' })
      .filter(item => item.id !== runId)
      .flatMap(item => [...(item.metadata?.organizationProgress?.parts || [])].reverse())
      .find(completedPartHistory)
    : null;
  const prefixHistoryIds = previousWithHistory
    ? (previousWithHistory.historicalOrder || previousWithHistory.relationContext.candidateMemoryIds)
    : [];
  const preferredPrefixOrder = priorRunPart
    ? (priorRunPart.historicalOrder || priorRunPart.relationContext.candidateMemoryIds)
    : [];
  const preferredMemoryDefaults = (previousWithHistory || priorRunPart)?.historicalMemoryDefaults;
  const pendingSiblings = parts.slice(index).filter(item => item.status === 'pending');
  const sharedHistoryCandidates = prefixHistoryIds.length < MAXIMUM_HISTORY_MEMORIES && pendingSiblings.length >= 2
    ? selectSharedOrganizationHistory(pendingSiblings, {
      repository, agentId, selectionPolicy, excludedIds, embeddingModel, includeContinuity,
    })
    : [];
  return { prefixHistoryIds, sharedHistoryCandidates, preferredPrefixOrder, preferredMemoryDefaults };
}

export function prepareOrganizationPart(part, { repository, agentId, budget, selectionPolicy,
  structurePlans = [], excludedIds = [], earlierMemoryIds, embeddingModel, structureOptions = {}, relationOptions = {},
  readiness = false, includeContinuity = true, prefixHistoryIds = [], sharedHistoryCandidates = [],
  preferredPrefixOrder = [], preferredMemoryDefaults }) {
  const anchorMemoryIds = part.relationContext.anchorMemoryIds;
  const anchors = anchorMemoryIds.map(id => repository.getMemory(id)).filter(Boolean);
  const promptLanguage = memoryTextLanguage(anchors);
  const excludeMemoryIds = excludedIds.filter(id => !anchorMemoryIds.includes(id));
  const selection = selectConsolidationContext({ ...selectionPolicy, repository, agentId,
    triggerMemoryIds: anchorMemoryIds, excludeNewMemoryIds: excludeMemoryIds, organizeNewMemories: true,
    discoverNearbyContainers: true });
  const { candidateIds: indexed, embeddings } = findOrganizationHistoryCandidates({ repository, agentId,
    memoryIds: anchorMemoryIds, excludeMemoryIds, earlierMemoryIds, includeContinuity, embeddingModel });
  const directSet = new Set(selection.candidateIds.filter(id => isDirectHistoryLink(selection, id)));
  const filteredSelectionIds = filterHistoryCandidatesBySimilarity({
    repository, agentId, anchorMemoryIds, candidateIds: selection.candidateIds,
    embeddings, embeddingModel, includeArchived: includeContinuity, protectedIds: directSet,
  });
  const filteredSelection = { ...selection, candidateIds: filteredSelectionIds };
  const continuitySelection = !includeContinuity || part.continuity || part.coveredOutputs?.includes('continuity')
    ? { origins: [], candidateIds: [] }
    : rankEventContinuityCandidates({ repository, agentId, memoryIds: anchorMemoryIds, excludeMemoryIds,
      earlierMemoryIds, embeddingModel, protectedIds: directSet,
      history: { candidateIds: [...filteredSelectionIds, ...indexed], embeddings } });
  const sharedHistory = [...new Set([...historyCandidates(filteredSelection, continuitySelection), ...indexed])];
  const anchorSet = new Set(anchorMemoryIds);
  const excludeSet = new Set(excludeMemoryIds);
  const historyRecords = new Map();
  const historyRecord = id => {
    if (!historyRecords.has(id)) historyRecords.set(id, repository.getMemory(id));
    return historyRecords.get(id);
  };
  const continuitySet = new Set(continuitySelection.candidateIds);
  const eligibleHistory = id => !anchorSet.has(id) && !excludeSet.has(id)
    && (historyRecord(id)?.status === 'active' || continuitySet.has(id));
  const prefixHistory = [...new Set(prefixHistoryIds)].filter(eligibleHistory);
  const prefixSet = new Set(prefixHistory);
  const runSharedHistory = [...new Set(sharedHistoryCandidates)].filter(id => !prefixSet.has(id) && eligibleHistory(id));
  const basePrefix = prefixHistory.length ? prefixHistory : runSharedHistory;
  const basePrefixSet = new Set(basePrefix);
  const earlierSet = new Set(earlierMemoryIds || []);
  const strongContinuitySet = new Set(continuitySelection.origins.flatMap(origin => [
    ...(origin.strongCandidateIds || []),
    ...(origin.leadingCandidateId && earlierSet.has(origin.leadingCandidateId) ? [origin.leadingCandidateId] : []),
  ]));
  const nonActiveContinuitySet = new Set(continuitySelection.candidateIds.filter(id => historyRecord(id)?.status !== 'active'));
  const criticalOrdered = [];
  const criticalSet = new Set();
  const markCritical = id => {
    if (!id || criticalSet.has(id) || !eligibleHistory(id)) return;
    criticalSet.add(id);
    criticalOrdered.push(id);
  };
  if (basePrefix.length) {
    for (const id of sharedHistory) if (earlierSet.has(id)) markCritical(id);
    for (const id of sharedHistory) {
      if (directSet.has(id) || nonActiveContinuitySet.has(id) || strongContinuitySet.has(id)) markCritical(id);
    }
    for (const origin of continuitySelection.origins) {
      if (!origin.leadingCandidateId) continue;
      if (!origin.candidateIds.some(id => basePrefixSet.has(id) || criticalSet.has(id))) markCritical(origin.leadingCandidateId);
    }
    if (!sharedHistory.some(id => basePrefixSet.has(id) || criticalSet.has(id))) {
      for (const id of sharedHistory.slice(0, 4)) markCritical(id);
    }
  }
  const hasPrefixOverlap = sharedHistory.some(id => basePrefixSet.has(id));
  const maxExtraLocal = hasPrefixOverlap
    ? Math.min(6, Math.max(2, Math.floor(basePrefix.length / 3)))
    : Math.min(6, MAXIMUM_HISTORY_MEMORIES);
  const extraLocal = criticalOrdered.filter(id => !basePrefixSet.has(id)).slice(0, maxExtraLocal);
  let keepCount = basePrefix.length;
  const rescuedFromTail = [];
  if (extraLocal.length) {
    keepCount = Math.min(basePrefix.length, Math.max(0, MAXIMUM_HISTORY_MEMORIES - extraLocal.length));
    // Also trim down when prefixHistory itself filled the budget so extraLocal fits behind keptPrefix.
    if (prefixHistory.length && keepCount === basePrefix.length && basePrefix.length >= 4) {
      keepCount = Math.max(1, basePrefix.length - extraLocal.length);
    }
    const cap = prefixHistory.length ? Math.min(MAXIMUM_HISTORY_MEMORIES, basePrefix.length) : MAXIMUM_HISTORY_MEMORIES;
    for (let cursor = basePrefix.length - 1; cursor >= keepCount; cursor -= 1) {
      if (!criticalSet.has(basePrefix[cursor])) continue;
      rescuedFromTail.push(basePrefix[cursor]);
      if (keepCount > 0 && keepCount + extraLocal.length + rescuedFromTail.length > cap) {
        keepCount -= 1;
      }
    }
  }
  const keptBase = basePrefix.slice(0, keepCount);
  const keptPrefix = prefixHistory.length ? keptBase : [];
  const keptPrefixSet = new Set(keptPrefix);
  const cappedEssential = [...extraLocal, ...rescuedFromTail.reverse()].slice(0, MAXIMUM_HISTORY_MEMORIES);
  const ranked = [...new Set([...keptBase, ...cappedEssential,
    ...(prefixHistory.length ? runSharedHistory : []), ...sharedHistory])].slice(0, MAXIMUM_HISTORY_MEMORIES);
  const outstanding = key => !part[key] && !part.coveredOutputs?.includes(key);
  const availablePlans = structurePlans.filter(group => !group.proposalId && !group.failure
    && organizationInputIsCurrent(repository, agentId, group.inputVersion));
  const sourceOrderById = new Map();
  const memorySourceOrder = id => {
    if (!sourceOrderById.has(id)) {
      sourceOrderById.set(id, aggregateComparableSourceOrder(repository.listMemorySources(id)));
    }
    return sourceOrderById.get(id);
  };
  const historySortKey = id => {
    const memory = historyRecord(id);
    if (!sourceCalendarTimeKnown(memory)) return '';
    return memory?.known_at || memory?.recorded_at || memory?.created_at || '';
  };
  const stableHistoryOrder = ids => [...ids].sort((a, b) => {
    const leftKey = historySortKey(a);
    const rightKey = historySortKey(b);
    if (leftKey || rightKey) return leftKey.localeCompare(rightKey) || a.localeCompare(b);
    const compared = compareSourceOrders(memorySourceOrder(a), memorySourceOrder(b));
    if (compared === -1 || compared === 1) return compared;
    return a.localeCompare(b);
  });
  const orderHistory = ids => {
    const included = new Set(ids);
    if (keptPrefix.length) {
      const prefixPart = keptPrefix.filter(id => included.has(id));
      const extraPart = stableHistoryOrder(ids.filter(id => !keptPrefixSet.has(id)));
      return { orderedHistory: [...prefixPart, ...extraPart], sharedHistoryPrefixCount: prefixPart.length, usePreferredDefaults: prefixPart.length > 0 };
    }
    if (preferredPrefixOrder.length) {
      const prefixPart = [];
      for (const id of preferredPrefixOrder) {
        if (!included.has(id)) break;
        prefixPart.push(id);
      }
      if (prefixPart.length) {
        const priorSet = new Set(prefixPart);
        const extraPart = stableHistoryOrder(ids.filter(id => !priorSet.has(id)));
        return { orderedHistory: [...prefixPart, ...extraPart], sharedHistoryPrefixCount: prefixPart.length, usePreferredDefaults: true };
      }
    }
    const orderedHistory = stableHistoryOrder(ids);
    return { orderedHistory, sharedHistoryPrefixCount: orderedHistory.length, usePreferredDefaults: false };
  };
  const buildPersonModel = (records, sourceRows, language, options) =>
    createMemoryPersonModel(repository, agentId, records, { sourceRows, language, ...options });
  let historyView;

  function build(history, nearbyContainerIds = [], plans = []) {
    const { orderedHistory, sharedHistoryPrefixCount, usePreferredDefaults } = orderHistory(history);
    const candidateMemoryIds = history.filter(id => historyRecord(id)?.status === 'active');
    const memoryIds = [...anchorMemoryIds, ...candidateMemoryIds];
    const relationContext = { anchorMemoryIds, candidateMemoryIds, includeAnchorPairs: true };
    const retrospective = { triggerMemoryIds: anchorMemoryIds, historicalMemoryIds: candidateMemoryIds, includeTriggerPairs: true };
    const shared = { repository, agentId, memoryIds, maximumRequestCharacters: Infinity,
      historicalPrefix: true, sharedNewFirst: false, historicalOrder: orderedHistory, promptLanguage };
    const prepared = {};
    if (outstanding('structure')) prepared.structure = prepareStructureMemberships({ ...structureOptions, ...shared,
      batchId: `${part.id}:structure`, structurePlans: plans, nearbyContainerIds,
      snapshotOptions: { ...structureOptions.snapshotOptions, retrospective, discoverContainers: false, maxContainers: Infinity },
    });
    const key = JSON.stringify(history);
    if (historyView?.key !== key) {
      const relations = outstanding('relations') ? prepareRelationGeneration({ ...relationOptions, ...shared,
        batchId: `${part.id}:relations`, maximumProposals: null, useSourceExcerpts: false,
        snapshotOptions: { ...relationOptions.snapshotOptions, retrospective, relationContext, includeEventContinuityEvidence: true },
      }) : null;
      const continuity = continuitySelection.origins.length ? prepareEventContinuity({ repository, agentId,
        selection: continuitySelection, historyMemoryIds: history, promptLanguage }) : null;
      historyView = { key, relations, continuity, relationMaterial: relations?.snapshot
        ? JSON.parse(buildRelationGenerationInput(relations.snapshot)) : null };
    }
    if (historyView.relations) prepared.relations = historyView.relations;
    if (historyView.continuity) prepared.continuity = historyView.continuity;
    const calls = Object.entries(prepared).filter(([, value]) => value.request).map(([key, value]) => ({ key, request: value.request }));
    const baseMaterials = [
      ...(prepared.structure?.snapshot ? [structureGenerationMaterial(prepared.structure.snapshot)] : []),
      ...(historyView.relationMaterial ? [historyView.relationMaterial] : []),
    ];
    const request = buildConsolidationRequest(calls, { fixed: true, sharedNewFirst: false, timeZone: repository.timeZone,
      retrospectiveContext: retrospective, historicalOrder: orderedHistory, sharedHistoryPrefixCount,
      preferredMemoryDefaults: usePreferredDefaults ? preferredMemoryDefaults : undefined,
      baseMaterials, buildPersonModel, promptLanguage });
    return { ...prepareModelRequest(request, budget), prepared, relationContext: { ...relationContext, candidateMemoryIds: history },
      historicalOrder: orderedHistory, historicalMemoryDefaults: request.historicalMemoryDefaults,
      nearbyContainerIds, plannedStructureIds: plans.map(plan => plan.id), continuitySelection,
      associationMemoryIds: [...anchorMemoryIds, ...sharedHistory] };
  }

  const relevance = new Map([...anchorMemoryIds, ...ranked].map((id, index, ids) => [id, ids.length - index]));
  const rank = container => container.memberIds.reduce((best, id) => Math.max(best, relevance.get(id) || 0), 0);
  const nearbyCandidates = distinctContainers(repository, selection.containers
    .filter(container => anchors.some(anchor => memoryWorldsCompatible(anchor, container, { allowRealSpaces: true })))
    .sort((a, b) => rank(b) - rank(a)));
  const firstContainers = new Set([...Map.groupBy(nearbyCandidates, container => container.kind).values()]
    .map(([first]) => first.id));
  const nearby = [...firstContainers].map(container => ({ container }));
  const history = ranked.map(memory => ({ memory }));
  const availableInputBudget = Math.max(
    0,
    budget.maximumRequestTokens - budget.maximumReservedOutputTokens - (budget.templateTokens || 0),
  );
  const contextBudgetLimit = Math.floor(availableInputBudget * HISTORY_CONTEXT_BUDGET_RATIO);
  const minimumContext = new Set([
    ...(history[0] ? [history[0]] : []),
    ...(nearby[0] ? [nearby[0]] : []),
  ]);
  const isMinimumContext = chosen => chosen.every(item => minimumContext.has(item));
  const buildChosen = chosen => {
    const chosenHistory = chosen.flatMap(item => item.memory ? [item.memory] : []);
    const chosenNearby = chosen.flatMap(item => item.container ? [item.container] : []);
    return build(chosenHistory, chosenNearby, []);
  };
  let emptyContextPacket;
  const basePacket = () => (emptyContextPacket ??= build([], [], []));
  const applyContextBudget = (chosen, next, { checkTotalBudget = true } = {}) => {
    if (checkTotalBudget && (next.budgetFailure || next.budgetOverflow)) return next;
    const contextDelta = next.inputTokens - basePacket().inputTokens;
    const capOverflow = contextDelta > contextBudgetLimit && !isMinimumContext(chosen)
      ? `Historical context uses ${contextDelta} tokens, exceeding its ${contextBudgetLimit}-token limit.`
      : '';
    return checkTotalBudget
      ? (capOverflow ? { ...next, budgetOverflow: capOverflow } : next)
      : { ...next, budgetFailure: '', budgetOverflow: capOverflow, _unwrapped: next };
  };

  // Readiness measures the trial group together with its qualifying history and
  // nearest containers capped at the history context budget ratio. A single new
  // memory falls back to fitting as much prioritized context as budget allows.
  if (readiness) {
    const readinessOptional = [...history.slice(0, 1), ...nearby, ...history.slice(1)];
    if (!readinessOptional.length) return basePacket();
    const empty = basePacket();
    if (empty.budgetFailure || empty.budgetOverflow) {
      return anchorMemoryIds.length > 1 ? empty : { ...empty, readinessOverflow: true };
    }
    const full = build(ranked, [...firstContainers], []);
    let capped = full;
    if (full.inputTokens - empty.inputTokens > contextBudgetLimit && !isMinimumContext(readinessOptional)) {
      const fitted = fitModelRequestContext(anchorMemoryIds, readinessOptional, (_, chosen) => {
        if (!chosen.length) return { ...empty, budgetFailure: '', budgetOverflow: '', _unwrapped: empty };
        return applyContextBudget(chosen, buildChosen(chosen), { checkTotalBudget: false });
      });
      capped = fitted.packet._unwrapped || empty;
    }
    if (!capped.budgetFailure && !capped.budgetOverflow) return capped;
    if (anchorMemoryIds.length > 1) return capped;
    const { packet } = fitModelRequestContext(anchorMemoryIds, readinessOptional, (_, chosen) => (
      chosen.length ? applyContextBudget(chosen, buildChosen(chosen)) : empty
    ));
    return { ...packet, readinessOverflow: true };
  }

  const otherContainers = nearbyCandidates.filter(container => !firstContainers.has(container.id))
    .slice(0, MAXIMUM_CANDIDATE_CONTAINERS - firstContainers.size)
    .map(container => ({ container: container.id }));
  // Leave room for the strongest historical match and the nearest of each
  // container kind before spending the rest of the budget on older context.
  const optional = [...history.slice(0, 1), ...nearby, ...history.slice(1), ...otherContainers];
  const empty = basePacket();
  const { packet } = optional.length
    ? fitModelRequestContext(anchorMemoryIds, optional, (_, chosen) => (
      chosen.length ? applyContextBudget(chosen, buildChosen(chosen)) : empty
    ))
    : { packet: empty };
  if (packet.budgetFailure || packet.budgetOverflow || !availablePlans.length) return packet;
  const visible = new Set([...anchorMemoryIds, ...packet.relationContext.candidateMemoryIds]);
  const chosen = new Set(packet.nearbyContainerIds);
  const selected = nearbyCandidates.filter(container => chosen.has(container.id));
  const related = availablePlans.filter(group => group.memberIds.some(id => visible.has(id)));
  if (!related.length) return packet;
  // Plans for stored targets only expand membership. Reserve up to two nearby
  // slots for relevant virtual targets when the stored candidates filled them.
  const expansion = related.filter(plan => chosen.has(plan.targetMemoryId));
  const virtual = related.filter(plan => !plan.targetMemoryId).sort((a, b) => rank(b) - rank(a)).map(group => {
    const memory = repository.getMemory(group.memberIds[0]);
    return { ...group, reality: memory.reality, worldId: memory.world_id, worldFrame: memory.world_frame };
  });
  const available = Math.max(2, MAXIMUM_CANDIDATE_CONTAINERS - selected.length);
  const planned = new Set(virtual.map(plan => plan.id));
  const options = distinctContainers(repository, [...selected, ...virtual]).filter(container => planned.has(container.id)).slice(0, available);
  return fitModelRequestContext(anchorMemoryIds, [...expansion, ...options], (_, plans) => {
    if (!plans.length) return packet;
    const count = plans.filter(group => !group.targetMemoryId).length;
    const nearby = packet.nearbyContainerIds.slice(0, MAXIMUM_CANDIDATE_CONTAINERS - count);
    return build(packet.relationContext.candidateMemoryIds, nearby,
      plans.filter(plan => !plan.targetMemoryId || nearby.includes(plan.targetMemoryId)));
  }).packet;
}

export function planNewMemoryGroups({ repository, agentId, memoryIds, generator, embeddingModel,
  flush = true, tokenBudget, excludedIds = [] }) {
  const budget = organizationBudget(generator, tokenBudget);
  const times = new Map();
  const orders = new Map();
  for (const id of memoryIds) {
    const memory = repository.getMemory(id);
    if (sourceCalendarTimeKnown(memory)) {
      times.set(id, memory.known_at || memory.recorded_at || memory.created_at || '');
    } else {
      times.set(id, '');
      orders.set(id, aggregateComparableSourceOrder(repository.listMemorySources(id)));
    }
  }
  let remaining = [...times.keys()].sort((a, b) => {
    const leftKey = times.get(a);
    const rightKey = times.get(b);
    if (leftKey || rightKey) return leftKey.localeCompare(rightKey) || a.localeCompare(b);
    const compared = compareSourceOrders(orders.get(a), orders.get(b));
    if (compared === -1 || compared === 1) return compared;
    return a.localeCompare(b);
  });
  const groups = [];
  const excluded = [...excludedIds, ...remaining];
  while (remaining.length) {
    const tested = new Map();
    const prepare = ids => {
      if (!tested.has(ids.length)) tested.set(ids.length, prepareOrganizationPart(newOrganizationPart('plan', ids), {
        repository, agentId, budget, embeddingModel, excludedIds: excluded, readiness: true }));
      return tested.get(ids.length);
    };
    const first = prepare(remaining.slice(0, 1));
    const packet = first.readinessOverflow
      ? { ...first, items: remaining.slice(0, 1) }
      : fitModelRequestBatch(remaining, prepare, budget);
    if (packet.items.length === remaining.length && !flush && !packet.budgetFailure
      && !packet.budgetOverflow && !packet.readinessOverflow
      && packet.totalTokens < budget.maximumRequestTokens) break;
    groups.push({ memoryIds: packet.items });
    remaining = remaining.slice(packet.items.length);
  }
  return { version: ORGANIZATION_PLAN_VERSION, groups, waitingMemoryIds: remaining };
}
