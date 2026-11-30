// Each part owns a bipartite comparison and, optionally, the pairs within its
// anchor set. The same scope is persisted, sent to the model and validated.
const relationContext = (anchorMemoryIds, candidateMemoryIds, includeAnchorPairs) =>
  ({ anchorMemoryIds, candidateMemoryIds, includeAnchorPairs });

export function consolidationProgress(run) {
  const saved = run.metadata.organizationProgress;
  if (!saved) {
    const unified = run.metadata.organizationMode === 'unified-v1';
    return { pairCoverageVersion: 1, parts: [{ id: run.id, status: 'pending',
      organizeNewMemories: unified, ...(unified ? { selectLocalHistory: true } : {}),
      relationContext: relationContext(run.triggerIds, run.candidateIds, true) }] };
  }
  if (saved.pairCoverageVersion === 1) return saved;
  // Previous releases covered only new/old pairs. Preserve all their results;
  // give the missing within-batch comparisons a separate, resumable part.
  const parts = saved.parts.map(({ memoryIds, historicalIds = [], ...part }) => ({ ...part,
    relationContext: relationContext(memoryIds, historicalIds, false) }));
  if (run.triggerIds.length >= 2) parts.push({ id: `${run.id}.within-batch`, status: 'pending',
    relationContext: relationContext(run.triggerIds, [], true) });
  return { ...saved, pairCoverageVersion: 1, parts };
}

export function structureContextForPart(part, run) {
  const { anchorMemoryIds, candidateMemoryIds } = part.relationContext;
  if (run.metadata.organizationMode === 'unified-v1') return {
    triggerMemoryIds: anchorMemoryIds, historicalMemoryIds: candidateMemoryIds,
    ...(part.relationContext.includeAnchorPairs ? { includeTriggerPairs: true } : {}),
  };
  return candidateMemoryIds.length && candidateMemoryIds.every(id => run.candidateIds.includes(id))
    ? { triggerMemoryIds: anchorMemoryIds, historicalMemoryIds: candidateMemoryIds } : null;
}

export function sharesAnchorPrefix(part, parts) {
  if (!/\.[01]$/u.test(part.id)) return false;
  const parent = parts.find(item => item.id === part.id.slice(0, -2));
  const scope = part.relationContext, previous = parent?.relationContext;
  return Boolean(previous && scope.candidateMemoryIds.length < previous.candidateMemoryIds.length
    && scope.anchorMemoryIds.length === previous.anchorMemoryIds.length
    && scope.anchorMemoryIds.every((id, index) => id === previous.anchorMemoryIds[index]));
}

export function partitionConsolidationPart(part, { selectHistory, coverAllAnchorPairs = true, compareLocalGroups = false } = {}) {
  const scope = part.relationContext;
  const { anchorMemoryIds, candidateMemoryIds, includeAnchorPairs } = scope;
  const bisect = ids => {
    const middle = Math.ceil(ids.length / 2);
    return [ids.slice(0, middle), ids.slice(middle)];
  };
  const anchorHalves = bisect(anchorMemoryIds);
  const anchorSideLarger = anchorMemoryIds.length >= candidateMemoryIds.length;
  const localHistory = selectHistory && anchorMemoryIds.length > 1 && (compareLocalGroups || anchorSideLarger)
    ? anchorHalves.map(selectHistory) : null;
  // Splitting history repeats all the new memories. Try local new groups when
  // their selected history would carry fewer records overall.
  const localCandidateCount = localHistory?.reduce((total, selection) => total + selection.candidateIds.length, 0);
  const splitAnchors = anchorSideLarger || (compareLocalGroups && localCandidateCount !== undefined
    && localCandidateCount < anchorMemoryIds.length + candidateMemoryIds.length);
  const halves = splitAnchors ? anchorHalves : bisect(candidateMemoryIds);
  if (!halves[1].length) return [];
  const field = splitAnchors ? 'anchorMemoryIds' : 'candidateMemoryIds';
  const coveredOutputs = [...new Set([...(part.coveredOutputs || []),
    ...['structure', 'relations'].filter(key => part[key]
      && !['capacity-reached', 'partial-failure'].includes(part[key].status))])];
  const { structure, relations, result, error, errorCode, providerDiagnostics, ...base } = part;
  const children = halves.map((members, index) => {
    const selected = splitAnchors ? localHistory?.[index] : null;
    return { ...base, id: `${part.id}.${index}`, status: 'pending', coveredOutputs,
      ...(part.selectLocalHistory ? { selectLocalHistory: Boolean(selected) } : {}),
      ...(selected ? { nearbyContainerIds: selected.containers.map(container => container.id) } : {}),
      relationContext: { ...scope, [field]: members,
        ...(selected ? { candidateMemoryIds: selected.candidateIds } : {}),
        includeAnchorPairs: includeAnchorPairs && (splitAnchors || index === 0) },
    };
  });
  if (includeAnchorPairs && splitAnchors && (coverAllAnchorPairs || !localHistory)
    && (!coveredOutputs.includes('relations') || (part.organizeNewMemories && !coveredOutputs.includes('structure')))) {
    // Internal pairs on either side stay in the ordinary children. Only the
    // pairs cut by this partition need another comparison, in both directions.
    children.push({ id: `${part.id}.cross`, status: 'pending',
      organizeNewMemories: part.organizeNewMemories,
      ...(localHistory ? { nearbyContainerIds: [] } : {}),
      coveredOutputs,
      relationContext: relationContext(anchorHalves[0], anchorHalves[1], false),
      requiresFullRelationEvidence: part.requiresFullRelationEvidence });
  }
  return children;
}
