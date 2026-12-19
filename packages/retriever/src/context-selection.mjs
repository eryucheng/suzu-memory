import { selectConvergedSeeds, followMemoryChain, createRevisionEvidenceFilter } from './memory-chain.mjs';
import { applyRawEvidencePolicy, fuseCandidateLanes, isRawEvidenceMemory, normalizedEvidenceLimit } from './candidate-selection.mjs';
import { selectRankedContext } from './ranked-context.mjs';
import { compareEventSourceCoordinates, eventSourceCoordinate, isProvisionalMemory, isStructuredStateMemory,
  reportedStateEvidenceAvailable, sourceCalendarTimeKnown, UTTERANCE_EMBEDDING_MINIMUM_WEIGHT } from '@suzu-memory/core';
import { readRelationContext } from './relation-context.mjs';
import { createEvidencePacker, EVIDENCE_FOLD_WINDOW } from './evidence-folding.mjs';

const MAX_UTTERANCE_NEIGHBORS_PER_DIRECTION = 2;

function parseJson(value, fallback = {}) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function utteranceCalendarKey(node) {
  if (!sourceCalendarTimeKnown(node)) return null;
  if (node?.event_start) {
    const value = Date.parse(node.event_start);
    if (Number.isFinite(value)) return { kind: 'instant', value };
  }
  if (node?.event_date) return { kind: 'date', value: String(node.event_date) };
  if (node?.recorded_at) {
    const value = Date.parse(node.recorded_at);
    if (Number.isFinite(value)) return { kind: 'instant', value };
  }
  return null;
}

function compareUtteranceOrder(left, right, coordsById) {
  const leftKey = utteranceCalendarKey(left);
  const rightKey = utteranceCalendarKey(right);
  if (leftKey && rightKey) {
    if (leftKey.kind === 'instant' && rightKey.kind === 'instant' && leftKey.value !== rightKey.value) {
      return leftKey.value - rightKey.value;
    }
    const leftDate = leftKey.kind === 'date' ? leftKey.value : new Date(leftKey.value).toISOString().slice(0, 10);
    const rightDate = rightKey.kind === 'date' ? rightKey.value : new Date(rightKey.value).toISOString().slice(0, 10);
    if (leftDate !== rightDate) return leftDate.localeCompare(rightDate);
  } else {
    const compared = compareEventSourceCoordinates(coordsById?.get(left.id), coordsById?.get(right.id));
    if (compared) return compared;
  }
  return 0;
}

function compareUtteranceAsc(left, right, coordsById) {
  return compareUtteranceOrder(left, right, coordsById)
    || String(left.id).localeCompare(String(right.id));
}

function loadUtteranceSourceCoordinates(database, agentId, nodes) {
  const coordsById = new Map();
  const timelessIds = [...new Set(nodes.filter(node => !sourceCalendarTimeKnown(node)).map(node => node.id))];
  if (!timelessIds.length) return coordsById;
  const rows = database.prepare(`
    SELECT link.memory_id, source.metadata_json
    FROM memory_sources AS link
    JOIN source_records AS source ON source.id = link.source_id AND source.agent_id = ? AND source.lifecycle = 'active'
    WHERE link.memory_id IN (SELECT value FROM json_each(?)) AND ${reportedStateEvidenceAvailable('link')}
    ORDER BY link.memory_id ASC, link.source_id ASC
  `).all(agentId, JSON.stringify(timelessIds));
  for (const row of rows) {
    if (coordsById.has(row.memory_id)) continue;
    const coord = eventSourceCoordinate({ metadata: parseJson(row.metadata_json, {}) });
    if (coord) coordsById.set(row.memory_id, coord);
  }
  return coordsById;
}

function normalizeNeighborRow(row) {
  const { direction: _direction, target_id: _targetId, edge_weight: _edgeWeight, ...node } = row;
  return {
    ...node,
    confidence: Number(node.confidence),
    importance: Number(node.importance),
    metadata: parseJson(node.metadata_json, {}),
  };
}

function resolveUtteranceContextNeighbors(database, agentId, nodes, {
  neighborBoostedIds,
  eligibleMemoryIds,
  excludedMemoryIds,
}) {
  const result = new Map();
  if (!Array.isArray(nodes) || !nodes.length || !neighborBoostedIds?.size) return result;
  const targets = nodes.filter(node => node.kind === 'utterance' && neighborBoostedIds.has(node.id));
  if (!targets.length) return result;

  const rows = database.prepare(`
    WITH targets(id) AS (SELECT value FROM json_each(?))
    SELECT 'before' AS direction, edge.to_memory_id AS target_id, edge.weight AS edge_weight, neighbor.*
    FROM targets
    CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_to
      ON edge.agent_id = ? AND edge.to_memory_id = targets.id
     AND edge.relation = 'followed_by' AND edge.weight >= ?
    CROSS JOIN memory_nodes AS neighbor
      ON neighbor.agent_id = edge.agent_id AND neighbor.id = edge.from_memory_id
    WHERE neighbor.kind = 'utterance' AND neighbor.status = 'active'
    UNION ALL
    SELECT 'after' AS direction, edge.from_memory_id AS target_id, edge.weight AS edge_weight, neighbor.*
    FROM targets
    CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_from
      ON edge.agent_id = ? AND edge.from_memory_id = targets.id
     AND edge.relation = 'followed_by' AND edge.weight >= ?
    CROSS JOIN memory_nodes AS neighbor
      ON neighbor.agent_id = edge.agent_id AND neighbor.id = edge.to_memory_id
    WHERE neighbor.kind = 'utterance' AND neighbor.status = 'active'
  `).all(
    JSON.stringify(targets.map(node => node.id)),
    agentId,
    UTTERANCE_EMBEDDING_MINIMUM_WEIGHT,
    agentId,
    UTTERANCE_EMBEDDING_MINIMUM_WEIGHT,
  );

  const byTarget = new Map();
  for (const row of rows) {
    if (!byTarget.has(row.target_id)) {
      byTarget.set(row.target_id, { before: new Map(), after: new Map() });
    }
    const bucket = byTarget.get(row.target_id)[row.direction];
    const edgeWeight = Number(row.edge_weight || 0);
    const existing = bucket.get(row.id);
    if (!existing || edgeWeight > existing.edgeWeight) {
      bucket.set(row.id, { node: normalizeNeighborRow(row), edgeWeight });
    }
  }

  const allNeighborNodes = [...byTarget.values()].flatMap(group => [
    ...[...group.before.values()].map(entry => entry.node),
    ...[...group.after.values()].map(entry => entry.node),
  ]);
  const coordsById = loadUtteranceSourceCoordinates(database, agentId, allNeighborNodes);

  const shownIds = new Set(nodes.map(node => node.id));
  for (const node of targets) {
    const grouped = byTarget.get(node.id);
    if (!grouped) continue;
    const canAttach = neighbor => (
      neighbor.id !== node.id
      && !shownIds.has(neighbor.id)
      && !excludedMemoryIds?.has(neighbor.id)
      && (!eligibleMemoryIds || eligibleMemoryIds.has(neighbor.id))
      && neighbor.world_id === node.world_id
      && neighbor.world_frame === node.world_frame
      && neighbor.reality === node.reality
    );

    const before = [...grouped.before.values()]
      .filter(entry => canAttach(entry.node))
      .sort((left, right) => (
        compareUtteranceOrder(right.node, left.node, coordsById)
        || right.edgeWeight - left.edgeWeight
        || String(left.node.id).localeCompare(String(right.node.id))
      ))
      .slice(0, MAX_UTTERANCE_NEIGHBORS_PER_DIRECTION)
      .map(entry => entry.node)
      .sort((left, right) => compareUtteranceAsc(left, right, coordsById));
    for (const neighbor of before) shownIds.add(neighbor.id);

    const after = [...grouped.after.values()]
      .filter(entry => canAttach(entry.node))
      .sort((left, right) => (
        compareUtteranceOrder(left.node, right.node, coordsById)
        || right.edgeWeight - left.edgeWeight
        || String(left.node.id).localeCompare(String(right.node.id))
      ))
      .slice(0, MAX_UTTERANCE_NEIGHBORS_PER_DIRECTION)
      .map(entry => entry.node)
      .sort((left, right) => compareUtteranceAsc(left, right, coordsById));
    for (const neighbor of after) shownIds.add(neighbor.id);

    if (before.length || after.length) {
      result.set(node.id, { before, after });
    }
  }
  return result;
}

function resolveSelectedEpisodeParents(database, agentId, nodes) {
  const parentByChildId = new Map();
  if (!Array.isArray(nodes) || nodes.length < 2) return parentByChildId;
  const episodeIds = [];
  const childIds = [];
  const rankById = new Map();
  nodes.forEach((node, index) => {
    rankById.set(node.id, index);
    if (node.kind === 'episode') episodeIds.push(node.id);
    else childIds.push(node.id);
  });
  if (!episodeIds.length || !childIds.length) return parentByChildId;
  const rows = database.prepare(`
    SELECT from_memory_id, to_memory_id
    FROM memory_edges INDEXED BY memory_edges_from
    WHERE agent_id = ?
      AND relation = 'part_of_episode'
      AND from_memory_id IN (SELECT value FROM json_each(?))
      AND to_memory_id IN (SELECT value FROM json_each(?))
  `).all(agentId, JSON.stringify(childIds), JSON.stringify(episodeIds));
  for (const row of rows) {
    const current = parentByChildId.get(row.from_memory_id);
    if (!current || (rankById.get(row.to_memory_id) ?? Infinity) < (rankById.get(current) ?? Infinity)) {
      parentByChildId.set(row.from_memory_id, row.to_memory_id);
    }
  }
  return parentByChildId;
}

/** All searches use the same evidence selection, including anchored follow-ups. */
export function selectRetrievalContext({ database, repository, reader, structureMaterials, agentId, primaryCandidate, candidates,
  convergenceCandidates, overflowDistilledCandidates = [], traversalCandidates, graphMemoryIds, eligibleMemoryIds, plasticityPolicy, preparedQuery, scoreLexical,
  embeddingVectors, stateView, preferredMemoryId, disputes, nodeById, eligibleSourceIds, allowsSource, cutoffDate, calendarWindow,
  requestedPeople, speakerEntity, actorNames, options }) {
  const revisionEvidenceAvailable = createRevisionEvidenceFilter({ database, agentId, eligibleSourceIds, cutoffDate, timeZone: options.timeZone });
  const seeds = selectConvergedSeeds({ database, agentId, candidates: traversalCandidates, eligibleMemoryIds: graphMemoryIds,
    revisionEvidenceAvailable, options });
  const graphPrimary = seeds.candidates.find(candidate => !isProvisionalMemory(candidate.node));
  // The event date scopes discovery. An explicitly followed event can be
  // supported by a quotation recorded on a different date.
  const readAnchorQuotation = calendarWindow && seeds.candidates.some(candidate => candidate.continuationAnchor)
    ? (id, anchor) => {
      const quote = nodeById.get(id);
      return quote?.kind === 'utterance' && quote.world_id === anchor.world_id ? quote : null;
    } : null;
  const discovered = graphPrimary
    ? followMemoryChain({ database, agentId, reader, primary: graphPrimary.node,
      seedCandidates: seeds.candidates, eligibleMemoryIds: graphMemoryIds, revisionEvidenceAvailable,
      readAnchorQuotation, plasticityPolicy, options })
    : { nodes: [], paths: [], candidates: [], activation: null };
  // A valid path supplies the missing support for a weak match. Reuse its
  // measured query relevance when the result pool ranks that match.
  const reached = new Set(discovered.paths.map(path => path.memoryId));
  const admitted = convergenceCandidates.filter(candidate => candidate.admission !== 'convergence-only'
    || reached.has(candidate.node.id));
  const focus = primaryCandidate || seeds.candidates[0];
  const primary = focus?.node;
  const relatedStates = stateView && isStructuredStateMemory(primary) && !isProvisionalMemory(primary)
    ? [...(stateView.scopes(primary)?.nodes || []),
      ...(stateView.representations(primary)?.nodes || [])].filter(node => node && node.id !== primary.id)
      .map(node => ({ node, score: focus.score * 0.9, admission: 'state-linked' })) : [];
  const maximum = Math.max(1, normalizedEvidenceLimit(options.maximumContextMemories, 5));
  const discoveredCandidates = applyRawEvidencePolicy(discovered.candidates || [], options);
  const fusedCandidates = fuseCandidateLanes(
    [...admitted, ...candidates, ...overflowDistilledCandidates, ...seeds.candidates, ...relatedStates],
    discoveredCandidates,
    Number.MAX_SAFE_INTEGER,
  );
  const neighborBoostedIds = new Set(
    fusedCandidates
      .filter(candidate => candidate.neighborBoostedUtterance)
      .map(candidate => candidate.node.id),
  );
  const selection = selectRankedContext({ database, repository, agentId, preparedQuery, scoreLexical,
    candidates: fusedCandidates,
    eligibleMemoryIds: readAnchorQuotation ? { has: id => eligibleMemoryIds.has(id) || reached.has(id) } : eligibleMemoryIds,
    embeddingVectors, preferredMemoryId,
    revisions: discovered.revisions, disputes, nodeById, allowsSource,
    maximum, stateView, options });
  const relationsByTarget = new Map();
  const omittedRelationsByTarget = new Map();
  function relationsFor(nodes) {
    const unread = nodes.filter(node => !relationsByTarget.has(node.id));
    for (const node of unread) relationsByTarget.set(node.id, []);
    const read = readRelationContext({ database, agentId, nodes: unread, eligibleMemoryIds, options });
    for (const relation of read) {
      relationsByTarget.get(relation.toMemoryId).push(relation);
    }
    for (const [memoryId, count] of read.omittedByMemoryId || []) {
      if (count > 0) omittedRelationsByTarget.set(memoryId, count);
    }
    return nodes.flatMap(node => relationsByTarget.get(node.id));
  }
  let nodes = selection.nodes, folded = [], audit = selection.audit;
  // Keep the same documents and offsets for a page already in progress.
  if (nodes.length > 1 && !Object.keys(options.recordOffsets || {}).length) {
    const protectedIds = new Set([...traversalCandidates.filter(candidate => candidate.continuationAnchor)
      .map(candidate => candidate.node.id), preferredMemoryId]);
    for (const [id, revision] of discovered.revisions || []) {
      protectedIds.add(id);
      protectedIds.add(revision.node.id);
    }
    const pack = createEvidencePacker({ repository, database, structureMaterials, agentId, eligibleMemoryIds, allowsSource,
      relationsFor, protectedIds, maximum, requestedPeople, speakerEntity, actorNames, preparedQuery });
    let extended;
    ({ nodes, folded } = pack(selection.nodes, () => {
      extended = selection.rankUntil(EVIDENCE_FOLD_WINDOW);
      return extended.nodes;
    }));
    if (folded.length) {
      if (extended) audit = extended.audit;
      const packedIds = new Set([...nodes.map(node => node.id), ...folded.map(({ node }) => node.id)]);
      audit = { ...audit, selectedRecordCount: nodes.length,
        ...(audit.slotQuota && {
          slotQuota: {
            ...audit.slotQuota,
            selectedDistilledCount: nodes.filter(node => !isRawEvidenceMemory(node)).length,
            selectedRawCount: nodes.filter(isRawEvidenceMemory).length,
          },
        }),
        decisions: audit.decisions.filter(decision => decision.memoryIds.some(id => packedIds.has(id))),
        evidenceFolds: folded.map(({ node, recipientId }) => ({ memoryId: node.id, recipientId })) };
    }
  }
  const material = [...new Map([...nodes, ...selection.nodes, ...folded.map(({ node }) => node)]
    .map(node => [node.id, node])).values()];
  const selected = new Set(material.map(node => node.id));
  const scopedExceptionIds = new Set(material.filter(node => node.state_scope_key?.startsWith('scope:')
    && stateView?.scopes(node)?.mode === 'exception-with-root').map(node => node.id));
  const excluded = new Set(Array.isArray(options.excludedMemoryIds) ? options.excludedMemoryIds : []);
  const episodeParentByChildId = resolveSelectedEpisodeParents(database, agentId, nodes);
  const unfoldedEpisodeParentByChildId = folded.length
    ? resolveSelectedEpisodeParents(database, agentId, selection.nodes)
    : undefined;
  const utteranceContextNeighborsById = resolveUtteranceContextNeighbors(database, agentId, nodes, {
    neighborBoostedIds, eligibleMemoryIds, excludedMemoryIds: excluded,
  });
  const unfoldedUtteranceContextNeighborsById = folded.length
    ? resolveUtteranceContextNeighbors(database, agentId, selection.nodes, {
      neighborBoostedIds, eligibleMemoryIds, excludedMemoryIds: excluded,
    })
    : undefined;
  const relations = relationsFor(material);
  const omittedRelationsByMemoryId = new Map();
  for (const node of material) {
    const omitted = omittedRelationsByTarget.get(node.id);
    if (omitted > 0) omittedRelationsByMemoryId.set(node.id, omitted);
  }
  return { nodes, paths: discovered.paths.filter(path => selected.has(path.memoryId)),
    relations,
    ...(omittedRelationsByMemoryId.size && { omittedRelationsByMemoryId }),
    revisionEvidenceAvailable,
    scopedExceptionIds, episodeParentByChildId, utteranceContextNeighborsById,
    activation: discovered.activation, selection: audit, seeds,
    ...(folded.length && {
      folded, unfoldedNodes: selection.nodes, unfoldedSelection: selection.audit,
      unfoldedEpisodeParentByChildId, unfoldedUtteranceContextNeighborsById,
    }) };
}
