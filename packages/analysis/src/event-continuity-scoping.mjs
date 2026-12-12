import { memoryWorldsCompatible } from '@suzu-memory/core';
import { lexicalScore, prepareLexicalQuery } from '@suzu-memory/retriever';

export const MAXIMUM_PEER_CANDIDATES = 6;
export const MAXIMUM_FALLBACK_HISTORY_CANDIDATES = 6;

export function selectBoundedPeers(memory, peers, { memoryIndex, peerIndex, vector, embeddings, query, limit = MAXIMUM_PEER_CANDIDATES }) {
  if (peers.length <= limit) return peers;
  const scored = peers.map(candidate => {
    const other = embeddings?.get(candidate.id);
    const score = vector && other?.length === vector.length
      ? vector.reduce((sum, value, i) => sum + value * other[i], 0) : -1;
    const lexical = lexicalScore(query, `${candidate.title}\n${candidate.content}`).score;
    const distance = Math.abs((peerIndex.get(candidate.id) ?? 0) - memoryIndex);
    return { memory: candidate, score, lexical, distance };
  });
  const byRelevance = [...scored].sort((a, b) => b.score - a.score || b.lexical - a.lexical || a.distance - b.distance);
  const byLexical = [...scored].sort((a, b) => b.lexical - a.lexical || b.score - a.score || a.distance - b.distance);
  const byProximity = [...scored].sort((a, b) => a.distance - b.distance || b.score - a.score || b.lexical - a.lexical);
  return [...new Map([
    ...byRelevance.slice(0, 3),
    ...byLexical.slice(0, 1),
    ...byProximity.slice(0, 2),
    ...byRelevance.slice(0, limit),
  ].map(item => [item.memory.id, item.memory])).values()].slice(0, limit);
}

export function selectBoundedHistory(memory, candidates, limit = MAXIMUM_FALLBACK_HISTORY_CANDIDATES) {
  if (candidates.length <= limit) return candidates;
  const query = prepareLexicalQuery(`${memory.title}\n${memory.content}`);
  const scored = candidates.map((candidate, index) => ({
    memory: candidate,
    lexical: lexicalScore(query, `${candidate.title}\n${candidate.content}`).score,
    index,
  }));
  const byLexical = [...scored].sort((a, b) => b.lexical - a.lexical || a.index - b.index);
  return [...new Map([
    ...byLexical.slice(0, Math.max(1, limit - 2)),
    ...scored.slice(0, 2),
    ...byLexical.slice(0, limit),
  ].map(item => [item.memory.id, item.memory])).values()].slice(0, limit);
}

export function selectScopedEventCandidates({
  memory, memoryId, candidateIds = [], leadingCandidateId, strongCandidateIds = [], peerCandidateIds,
  byId, anchorIds, visibleAnchors, visibleHistory, visibleAnchorIndex,
}) {
  const isCompatible = candidate => candidate && candidate.id !== memoryId
    && memoryWorldsCompatible(memory, candidate, { allowRealSpaces: true });
  const preferredHistoryIds = [...new Set([
    ...candidateIds,
    ...(leadingCandidateId ? [leadingCandidateId] : []),
    ...strongCandidateIds,
  ])];
  const selectedHistory = preferredHistoryIds.length
    ? preferredHistoryIds.map(id => byId.get(id)).filter(isCompatible)
    : selectBoundedHistory(memory, visibleHistory.filter(isCompatible));
  const compatiblePeers = visibleAnchors.filter(isCompatible);
  let selectedPeers;
  if (compatiblePeers.length <= MAXIMUM_PEER_CANDIDATES) {
    selectedPeers = compatiblePeers;
  } else {
    const fromSelection = Array.isArray(peerCandidateIds) && peerCandidateIds.length
      ? [...new Set(peerCandidateIds)].filter(id => anchorIds.has(id)).map(id => byId.get(id)).filter(isCompatible)
      : [];
    selectedPeers = fromSelection.length
      ? fromSelection.slice(0, MAXIMUM_PEER_CANDIDATES)
      : selectBoundedPeers(memory, compatiblePeers, {
        memoryIndex: visibleAnchorIndex.get(memoryId) ?? 0,
        peerIndex: visibleAnchorIndex,
        query: prepareLexicalQuery(`${memory.title}\n${memory.content}`),
      });
  }
  return [...new Map([...selectedHistory, ...selectedPeers].map(candidate => [candidate.id, candidate])).values()];
}

export function buildMemoryOrder(items, anchorIds, baseOrder) {
  const counts = new Map();
  for (const { memory, candidates } of items) {
    const seen = new Set([memory.id, ...candidates.map(candidate => candidate.id)]);
    for (const id of seen) counts.set(id, (counts.get(id) || 0) + 1);
  }
  return (left, right) => {
    const leftAnchor = anchorIds.has(left.id) ? 1 : 0;
    const rightAnchor = anchorIds.has(right.id) ? 1 : 0;
    if (leftAnchor !== rightAnchor) return leftAnchor - rightAnchor;
    if (!leftAnchor) {
      const countDiff = (counts.get(right.id) || 0) - (counts.get(left.id) || 0);
      if (countDiff) return countDiff;
    }
    const leftBase = baseOrder?.get(left.id) ?? Infinity;
    const rightBase = baseOrder?.get(right.id) ?? Infinity;
    if (leftBase !== rightBase) return leftBase - rightBase;
    return left.id.localeCompare(right.id);
  };
}

export function eventMemories(items, compare) {
  const unique = [...new Map(items.flatMap(({ memory, candidates }) => [memory, ...candidates])
    .map(memory => [memory.id, memory])).values()];
  return compare ? unique.sort(compare) : unique;
}
