import { MODEL_TOKEN_BUDGETS, fitModelRequestBatch, fitModelRequestContext, modelRequestTokenBudget,
  organizationInputIsCurrent, prepareModelRequest, splitModelRequestItems, entityLabelKey, memoryWorldsCompatible,
  createMemoryPersonModel, memoryPersonText, memoryTextLanguage } from '@suzu-memory/core';
import { rankEventContinuityCandidates, prepareEventContinuity, findOrganizationHistoryCandidates,
  MAXIMUM_HISTORY_MEMORIES } from '@suzu-memory/analysis';
import { selectConsolidationContext } from './consolidation-planner.mjs';
import { prepareStructureMemberships } from './structure-plans.mjs';
import { prepareRelationGeneration } from './relation-service.mjs';
import { buildConsolidationRequest } from './consolidation-generation-batch.mjs';
import { structureGenerationMaterial } from './generation-input.mjs';
import { buildRelationGenerationInput } from './relation-prompt.mjs';

export const ORGANIZATION_TOKEN_BUDGET = MODEL_TOKEN_BUDGETS.organization;
export const ORGANIZATION_PLAN_VERSION = 2;
const MAXIMUM_CANDIDATE_CONTAINERS = 10;

function containerKey(repository, container) {
  const row = { ...container, title: container.summary?.title || container.title, content: container.summary?.content || container.content || '' };
  const title = memoryPersonText(repository, row, 'title');
  const content = memoryPersonText(repository, row, 'content');
  if (!content.text.trim() || container.memberIdsTruncated) return null;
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

function historyCandidates(selection, continuity) {
  const organization = selection.candidateIds;
  const events = continuity.candidateIds;
  const direct = organization.filter(id => selection.candidateReasons[id].depth === 1
    && selection.candidateReasons[id].relations.some(relation => ['same_thread', 'shared_source'].includes(relation)));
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

export function prepareOrganizationPart(part, { repository, agentId, budget, selectionPolicy,
  structurePlans = [], excludedIds = [], earlierMemoryIds, embeddingModel, structureOptions = {}, relationOptions = {},
  readiness = false, includeContinuity = true }) {
  const anchorMemoryIds = part.relationContext.anchorMemoryIds;
  const anchors = anchorMemoryIds.map(id => repository.getMemory(id)).filter(Boolean);
  const promptLanguage = memoryTextLanguage(anchors);
  const excludeMemoryIds = excludedIds.filter(id => !anchorMemoryIds.includes(id));
  const selection = selectConsolidationContext({ ...selectionPolicy, repository, agentId,
    triggerMemoryIds: anchorMemoryIds, excludeNewMemoryIds: excludeMemoryIds, organizeNewMemories: true,
    discoverNearbyContainers: !readiness });
  const { candidateIds: indexed, embeddings } = findOrganizationHistoryCandidates({ repository, agentId,
    memoryIds: anchorMemoryIds, excludeMemoryIds, earlierMemoryIds, includeContinuity, embeddingModel });
  const continuitySelection = !includeContinuity || part.continuity || part.coveredOutputs?.includes('continuity')
    ? { origins: [], candidateIds: [] }
    : rankEventContinuityCandidates({ repository, agentId, memoryIds: anchorMemoryIds, excludeMemoryIds,
      earlierMemoryIds, history: { candidateIds: [...selection.candidateIds, ...indexed], embeddings } });
  const sharedHistory = [...new Set([...historyCandidates(selection, continuitySelection), ...indexed])];
  const ranked = sharedHistory.slice(0, MAXIMUM_HISTORY_MEMORIES);
  const preferred = ranked[0];
  const outstanding = key => !part[key] && !part.coveredOutputs?.includes(key);
  const availablePlans = structurePlans.filter(group => !group.proposalId && !group.failure
    && organizationInputIsCurrent(repository, agentId, group.inputVersion));
  const historyStatus = new Map();
  const buildPersonModel = (records, sourceRows, language) => createMemoryPersonModel(repository, agentId, records, { sourceRows, language });
  let historyView;

  function build(history, nearbyContainerIds = [], plans = []) {
    const candidateMemoryIds = history.filter(id => {
      if (!historyStatus.has(id)) historyStatus.set(id, repository.getMemory(id)?.status);
      return historyStatus.get(id) === 'active';
    });
    const memoryIds = [...anchorMemoryIds, ...candidateMemoryIds];
    const relationContext = { anchorMemoryIds, candidateMemoryIds, includeAnchorPairs: true };
    const retrospective = { triggerMemoryIds: anchorMemoryIds, historicalMemoryIds: candidateMemoryIds, includeTriggerPairs: true };
    const shared = { repository, agentId, memoryIds, maximumRequestCharacters: Infinity, sharedNewFirst: true, promptLanguage };
    const prepared = {};
    if (outstanding('structure')) prepared.structure = prepareStructureMemberships({ ...structureOptions, ...shared,
      batchId: `${part.id}:structure`, structurePlans: plans, nearbyContainerIds,
      snapshotOptions: { ...structureOptions.snapshotOptions, retrospective, discoverContainers: false, maxContainers: Infinity },
    });
    const key = JSON.stringify(history);
    if (historyView?.key !== key) {
      const relations = outstanding('relations') ? prepareRelationGeneration({ ...relationOptions, ...shared,
        batchId: `${part.id}:relations`, maximumProposals: null, useSourceExcerpts: false, selectionInBody: true,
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
    const request = buildConsolidationRequest(calls, { fixed: true, sharedNewFirst: true, timeZone: repository.timeZone,
      retrospectiveContext: retrospective, baseMaterials, buildPersonModel, promptLanguage });
    return { ...prepareModelRequest(request, budget), prepared, relationContext: { ...relationContext, candidateMemoryIds: history },
      nearbyContainerIds, plannedStructureIds: plans.map(plan => plan.id), continuitySelection,
      associationMemoryIds: [...anchorMemoryIds, ...sharedHistory] };
  }

  // Readiness can reserve the strongest related old item. The selected packet
  // is still measured as a whole, and a single impossible addition is optional.
  if (readiness) {
    const base = build([]);
    if (base.budgetFailure || base.budgetOverflow || !preferred) return { ...base, preferred };
    const withPreferred = build([preferred]);
    const preferredIncluded = !withPreferred.budgetFailure && !withPreferred.budgetOverflow;
    return { ...(preferredIncluded ? withPreferred : base), preferred, preferredIncluded };
  }

  const relevance = new Map([...anchorMemoryIds, ...ranked].map((id, index, ids) => [id, ids.length - index]));
  const rank = container => container.memberIds.reduce((best, id) => Math.max(best, relevance.get(id) || 0), 0);
  const nearbyCandidates = distinctContainers(repository, selection.containers
    .filter(container => anchors.some(anchor => memoryWorldsCompatible(anchor, container, { allowRealSpaces: true })))
    .sort((a, b) => rank(b) - rank(a)));
  const firstContainers = new Set([...Map.groupBy(nearbyCandidates, container => container.kind).values()]
    .map(([first]) => first.id));
  const nearby = [...firstContainers].map(container => ({ container }));
  const otherContainers = nearbyCandidates.filter(container => !firstContainers.has(container.id))
    .slice(0, MAXIMUM_CANDIDATE_CONTAINERS - firstContainers.size)
    .map(container => ({ container: container.id }));
  const history = ranked.map(memory => ({ memory }));
  // Leave room for the strongest historical match and the nearest of each
  // container kind before spending the rest of the budget on older context.
  const optional = [...history.slice(0, 1), ...nearby, ...history.slice(1), ...otherContainers];
  const { packet } = fitModelRequestContext(anchorMemoryIds, optional, (_, chosen) => {
    const history = chosen.flatMap(item => item.memory ? [item.memory] : []);
    const nearby = chosen.flatMap(item => item.container ? [item.container] : []);
    return build(history, nearby, []);
  });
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
  const times = new Map(memoryIds.map(id => {
    const memory = repository.getMemory(id);
    return [id, memory.known_at || memory.recorded_at || memory.created_at];
  }));
  let remaining = [...times.keys()].sort((a, b) => times.get(a).localeCompare(times.get(b)) || a.localeCompare(b));
  const groups = [];
  const excluded = [...excludedIds, ...remaining];
  while (remaining.length) {
    const tested = new Map();
    const prepare = ids => {
      if (!tested.has(ids.length)) tested.set(ids.length, prepareOrganizationPart(newOrganizationPart('plan', ids), {
        repository, agentId, budget, embeddingModel, excludedIds: excluded, readiness: true }));
      return tested.get(ids.length);
    };
    let packet = fitModelRequestBatch(remaining, prepare, budget);
    if (packet.items.length === remaining.length && !flush && !packet.budgetFailure
      && packet.totalTokens < budget.maximumRequestTokens) break;
    if (packet.preferred && !packet.preferredIncluded && packet.items.length > 1) {
      const smaller = packet.items.slice(0, -1);
      const alternative = prepare(smaller);
      if (alternative.preferred === packet.preferred && alternative.preferredIncluded) packet = { ...alternative, items: smaller };
    }
    groups.push({ memoryIds: packet.items });
    remaining = remaining.slice(packet.items.length);
  }
  return { version: ORGANIZATION_PLAN_VERSION, groups, waitingMemoryIds: remaining };
}
