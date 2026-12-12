import { memoryWorldsCompatible, OrganizationCandidateError, MEMORY_EXPLANATORY_RELATIONS } from '@suzu-memory/core';

function clean(value) {
  return String(value ?? "").trim();
}

export function relationPairScope({ relationContext, retrospectiveContext }) {
  return relationContext ?? (retrospectiveContext && {
    anchorMemoryIds: retrospectiveContext.triggerMemoryIds,
    candidateMemoryIds: retrospectiveContext.historicalMemoryIds,
    includeAnchorPairs: false,
  });
}

export function enforceRelationCandidatePolicy(candidate, snapshot, {
  requiredTriggerMemoryIds = [],
  requiredHistoricalMemoryIds = [],
  requireRetrospectiveParticipation = false,
} = {}) {
  const relation = clean(candidate?.relation);
  const fromMemoryId = clean(candidate?.fromMemoryId);
  const toMemoryId = clean(candidate?.toMemoryId);
  if (!Object.hasOwn(MEMORY_EXPLANATORY_RELATIONS, relation)) {
    throw new OrganizationCandidateError("Relation candidate must use an explanatory relation.");
  }
  if (!fromMemoryId || !toMemoryId || fromMemoryId === toMemoryId) {
    throw new OrganizationCandidateError("Relation candidate requires two distinct directed endpoints.");
  }
  const memories = new Map(snapshot.memories.map((memory) => [memory.id, memory]));
  const from = memories.get(fromMemoryId);
  const to = memories.get(toMemoryId);
  if (!from || !to) {
    throw new OrganizationCandidateError("Every relation endpoint must come from the bounded snapshot.");
  }
  if (!memoryWorldsCompatible(from, to, { allowRealSpaces: true })) {
    throw new OrganizationCandidateError('Relation endpoints must belong to compatible worlds.');
  }
  const availableSourceIds = new Set(snapshot.sourceRecords.map((source) => source.id));
  const fromAvailable = [...new Set((Array.isArray(from.sourceIds) ? from.sourceIds : []).map(clean).filter(id => availableSourceIds.has(id)))];
  const toAvailable = [...new Set((Array.isArray(to.sourceIds) ? to.sourceIds : []).map(clean).filter(id => availableSourceIds.has(id)))];
  let evidenceSourceIds = [...new Set(
    (Array.isArray(candidate?.evidenceSourceIds) ? candidate.evidenceSourceIds : [])
      .map(clean)
      .filter(Boolean),
  )];
  if (!evidenceSourceIds.length && fromAvailable.length === 1 && toAvailable.length === 1) {
    evidenceSourceIds = [...new Set([...fromAvailable, ...toAvailable])];
  }
  if (!evidenceSourceIds.length
    || evidenceSourceIds.some((sourceId) => !availableSourceIds.has(sourceId))) {
    throw new OrganizationCandidateError("Relation evidence must come from the bounded source records.");
  }
  const fromSources = new Set(from.sourceIds);
  const toSources = new Set(to.sourceIds);
  if (!evidenceSourceIds.some((sourceId) => fromSources.has(sourceId))
    || !evidenceSourceIds.some((sourceId) => toSources.has(sourceId))) {
    throw new OrganizationCandidateError("Relation evidence must cover both endpoints in the bounded snapshot.");
  }
  if (!clean(candidate?.rationale)) {
    throw new OrganizationCandidateError("Relation candidate requires a reviewable rationale.");
  }
  const scope = relationPairScope(snapshot);
  if (scope) {
    const { anchorMemoryIds, candidateMemoryIds, includeAnchorPairs } = scope;
    const anchor = new Set(anchorMemoryIds), candidates = new Set(candidateMemoryIds);
    const cross = (anchor.has(fromMemoryId) && candidates.has(toMemoryId))
      || (candidates.has(fromMemoryId) && anchor.has(toMemoryId));
    if (!cross && !(includeAnchorPairs && anchor.has(fromMemoryId) && anchor.has(toMemoryId))) {
      throw new OrganizationCandidateError('Relation proposal is outside the selected anchor/candidate pairs.');
    }
  }
  if (requireRetrospectiveParticipation) {
    const triggers = new Set(
      (Array.isArray(requiredTriggerMemoryIds) ? requiredTriggerMemoryIds : []).map(clean).filter(Boolean),
    );
    const historical = new Set(
      (Array.isArray(requiredHistoricalMemoryIds) ? requiredHistoricalMemoryIds : []).map(clean).filter(Boolean),
    );
    const endpoints = new Set([fromMemoryId, toMemoryId]);
    if (!triggers.size || !historical.size) {
      throw new Error("Retrospective relation policy requires trigger and historical partitions.");
    }
    if (![...triggers].some((id) => endpoints.has(id))
      || ![...historical].some((id) => endpoints.has(id))) {
      throw new OrganizationCandidateError("Retrospective relation proposal must connect a trigger memory with a historical memory.");
    }
  }
  return {
    ...candidate,
    relation,
    fromMemoryId,
    toMemoryId,
    evidenceSourceIds,
  };
}
