import { executionEventSourceView, memoryWorldsCompatible, DIRECT_INGESTION_MEMORY_KINDS,
  isStatefulMemoryKind, reportedStateEvidenceAvailable } from '@suzu-memory/core';
import { planBm25Queries } from '@suzu-memory/retriever';

export const MAXIMUM_HISTORY_MEMORIES = 24;
export const MINIMUM_HISTORY_SIMILARITY = 0.5;

export function isValidVector(vector) {
  if (!vector || !vector.length) return false;
  let norm = 0;
  for (let index = 0; index < vector.length; index += 1) {
    const value = vector[index];
    if (!Number.isFinite(value)) return false;
    norm += value * value;
  }
  return norm > 0;
}

export function cosineSimilarity(left, right) {
  if (!left || !right || left.length !== right.length || !left.length) return null;
  let dot = 0, leftNorm = 0, rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index], b = right[index];
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (!leftNorm || !rightNorm) return null;
  const score = dot / Math.sqrt(leftNorm * rightNorm);
  return Number.isFinite(score) ? score : null;
}

export function findDirectStrongLinks({ repository, agentId, anchorIds, candidateIds, sourceView }) {
  if (!repository || !anchorIds.length || !candidateIds.length) return new Set();
  const anchorsJson = JSON.stringify(anchorIds);
  const candidatesJson = JSON.stringify(candidateIds);
  const linked = new Set();
  for (const row of repository.database.prepare(`
    SELECT from_memory_id, to_memory_id
    FROM memory_edges
    WHERE agent_id = ? AND relation = 'same_thread'
      AND ((from_memory_id IN (SELECT value FROM json_each(?)) AND to_memory_id IN (SELECT value FROM json_each(?)))
        OR (to_memory_id IN (SELECT value FROM json_each(?)) AND from_memory_id IN (SELECT value FROM json_each(?))))
  `).all(agentId, anchorsJson, candidatesJson, anchorsJson, candidatesJson)) {
    linked.add(row.from_memory_id);
    linked.add(row.to_memory_id);
  }
  for (const row of repository.database.prepare(`
    SELECT DISTINCT seed.memory_id AS anchor_id, related.memory_id AS memory_id, source.id AS source_id
    FROM json_each(?) AS anchors
    JOIN memory_sources AS seed ON seed.memory_id = anchors.value
    JOIN source_records AS source ON source.id = seed.source_id
    JOIN memory_sources AS related ON related.source_id = seed.source_id AND related.memory_id <> seed.memory_id
    WHERE source.agent_id = ? AND source.lifecycle = 'active'
      AND related.memory_id IN (SELECT value FROM json_each(?))
      AND ${reportedStateEvidenceAvailable('seed')} AND ${reportedStateEvidenceAvailable('related')}
  `).all(anchorsJson, agentId, candidatesJson)) {
    if (sourceView && (!sourceView.sourceIds.has(row.source_id) || !sourceView.memoryIds.has(row.anchor_id))) continue;
    linked.add(row.memory_id);
  }
  return linked;
}

export function filterHistoryCandidatesBySimilarity({
  repository,
  agentId,
  anchorMemoryIds,
  candidateIds,
  embeddings,
  embeddingModel,
  includeArchived = false,
  protectedIds = new Set(),
  minimumSimilarity = MINIMUM_HISTORY_SIMILARITY,
  sourceView = repository ? executionEventSourceView(repository, agentId) : null,
}) {
  if (!candidateIds.length || !anchorMemoryIds.length) return candidateIds;
  const vectorMap = embeddings ?? new Map();
  if (!embeddingModel && !vectorMap.size) return candidateIds;
  const missingAnchors = anchorMemoryIds.filter(id => !vectorMap.has(id));
  if (embeddingModel && repository && missingAnchors.length) {
    for (const row of repository.listEmbeddings(agentId, embeddingModel, {
      memoryIds: missingAnchors, includeArchived, sourceView,
    })) vectorMap.set(row.memory_id, row.vector);
  }
  const validAnchorVectors = anchorMemoryIds.map(id => vectorMap.get(id)).filter(isValidVector);
  if (!validAnchorVectors.length) return candidateIds;
  const missingCandidates = [...new Set(candidateIds)].filter(id => !protectedIds.has(id) && !vectorMap.has(id));
  if (embeddingModel && repository && missingCandidates.length) {
    for (const row of repository.listEmbeddings(agentId, embeddingModel, {
      memoryIds: missingCandidates, includeArchived, excludeStateAnalysisDrafts: true,
      cache: true, copy: false, sourceView,
    })) vectorMap.set(row.memory_id, row.vector);
  }
  const kept = new Set();
  const belowThreshold = [];
  for (const id of candidateIds) {
    if (protectedIds.has(id)) { kept.add(id); continue; }
    const other = vectorMap.get(id);
    if (!isValidVector(other)) { kept.add(id); continue; }
    let maxScore = -Infinity;
    let comparable = true;
    for (const anchorVector of validAnchorVectors) {
      const score = cosineSimilarity(anchorVector, other);
      if (score === null) { comparable = false; break; }
      if (score > maxScore) maxScore = score;
    }
    if (!comparable || maxScore >= minimumSimilarity) kept.add(id);
    else belowThreshold.push(id);
  }
  if (belowThreshold.length && repository) {
    const direct = findDirectStrongLinks({
      repository, agentId, anchorIds: anchorMemoryIds, candidateIds: belowThreshold, sourceView,
    });
    for (const id of belowThreshold) if (direct.has(id)) kept.add(id);
  }
  return candidateIds.filter(id => kept.has(id));
}

export function findOrganizationHistoryCandidates({ repository, agentId, memoryIds, excludeMemoryIds = [], earlierMemoryIds = [],
  limit = MAXIMUM_HISTORY_MEMORIES, includeContinuity = false, embeddingModel, minimumSimilarity = MINIMUM_HISTORY_SIMILARITY }) {
  const view = executionEventSourceView(repository, agentId);
  const excluded = new Set([...memoryIds, ...excludeMemoryIds]);
  const kinds = DIRECT_INGESTION_MEMORY_KINDS.filter(kind => !isStatefulMemoryKind(kind));
  const anchors = memoryIds.map(id => repository.getMemory(id)).filter(memory => memory && kinds.includes(memory.kind));
  const compatible = (anchor, candidate) => !excluded.has(candidate.id) && candidate.layer !== 'provisional'
    && (includeContinuity && anchor.kind === 'event' && candidate.kind === 'event'
      && ['active','superseded','disputed'].includes(candidate.status)
      ? memoryWorldsCompatible(anchor, candidate, { allowRealSpaces: true })
      : candidate.status === 'active' && memoryWorldsCompatible(anchor, candidate));
  const anchorVectors = embeddingModel && anchors.length ? repository.listEmbeddings(agentId, embeddingModel,
    { memoryIds: anchors.map(memory => memory.id), includeArchived: includeContinuity, sourceView: view }) : [];
  const embeddings = new Map(anchorVectors.map(row => [row.memory_id, row.vector]));
  const vectorAnchors = anchors.filter(anchor => isValidVector(embeddings.get(anchor.id)));
  const positions = new Map(includeContinuity && vectorAnchors.some(anchor => anchor.kind === 'event')
    ? repository.database.prepare(`SELECT id, rowid AS storageOrder FROM memory_nodes
      WHERE agent_id=? AND id IN (SELECT value FROM json_each(?))`)
      .all(agentId, JSON.stringify(vectorAnchors.map(anchor => anchor.id))).map(row => [row.id, row.storageOrder]) : []);
  const earlier = new Set(earlierMemoryIds);
  const vectorCandidate = (anchor, node) => compatible(anchor, node)
    && (!positions.has(anchor.id) || anchor.kind !== 'event' || node.kind !== 'event'
      || node.storageOrder < positions.get(anchor.id) || earlier.has(node.id));
  // Filter on node metadata before reading or decoding vector blobs.
  const vectorHistory = vectorAnchors.length ? repository.database.prepare(`SELECT id, kind, status, layer, reality, world_id, world_frame,
    rowid AS storageOrder FROM memory_nodes WHERE agent_id=? AND layer<>'provisional'
      AND status IN ('active','superseded','disputed') AND kind IN (SELECT value FROM json_each(?))
      AND id NOT IN (SELECT value FROM json_each(?))`)
    .all(agentId, JSON.stringify(kinds), JSON.stringify([...excluded]))
    .filter(node => (!view || view.memoryIds.has(node.id)) && vectorAnchors.some(anchor => vectorCandidate(anchor, node))) : [];
  if (vectorHistory.length) for (const row of repository.listEmbeddings(agentId, embeddingModel,
    { memoryIds: vectorHistory.map(node => node.id), includeArchived: includeContinuity,
      excludeStateAnalysisDrafts: true, cache: true, copy: false, sourceView: view })) embeddings.set(row.memory_id, row.vector);
  const bm25ByAnchor = [];
  const allBm25 = new Set();
  const vectorByAnchor = [];
  for (const memory of anchors) {
    const event = includeContinuity && memory.kind === 'event';
    const matches = new Set();
    for (const { text } of planBm25Queries(`${memory.title}\n${memory.content}`)) {
      for (const candidate of repository.search(agentId, text, {
        indexedOnly: true, limit, kinds, includeArchived: event,
        ...(event ? {} : { worldId: memory.world_id, worldFrame: memory.world_frame }),
        acceptMatch: candidate => compatible(memory, candidate) && (!view || view.allows(candidate)),
      })) matches.add(candidate.id);
      if (matches.size >= limit) break;
    }
    const anchorBm25 = [...matches].slice(0, limit);
    bm25ByAnchor.push(anchorBm25);
    for (const candidate of anchorBm25) allBm25.add(candidate);
    const vector = embeddings.get(memory.id);
    const nearest = [];
    if (isValidVector(vector) && memory.status === 'active') {
      for (const candidate of vectorHistory) {
        const other = embeddings.get(candidate.id);
        if (other?.length !== vector.length || !vectorCandidate(memory, candidate)) continue;
        const score = cosineSimilarity(vector, other);
        if (score === null || score < minimumSimilarity) continue;
        if (nearest.length === limit && score <= nearest.at(-1).score) continue;
        nearest.push({ id: candidate.id, score });
        nearest.sort((left, right) => right.score - left.score);
        if (nearest.length > limit) nearest.pop();
      }
    }
    vectorByAnchor.push(nearest);
  }
  const keptBm25 = new Set(filterHistoryCandidatesBySimilarity({
    repository, agentId, anchorMemoryIds: anchors.map(anchor => anchor.id),
    candidateIds: [...allBm25], embeddings, embeddingModel, includeArchived: includeContinuity,
    minimumSimilarity, sourceView: view,
  }));
  const candidates = new Set();
  for (let index = 0; index < anchors.length; index += 1) {
    for (const id of bm25ByAnchor[index]) if (keptBm25.has(id)) candidates.add(id);
    for (const { id } of vectorByAnchor[index]) candidates.add(id);
  }
  return { candidateIds: [...candidates], embeddings };
}
