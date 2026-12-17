import { createHash } from "node:crypto";

import { DIRECT_INGESTION_MEMORY_KINDS, executionEventSourceView, hasExplicitEventTime, readOrganizationInput,
  readOrganizationWorkInput, memoryWorldsCompatible, reportedStateEvidenceAvailable, sourceCalendarTimeKnown,
  STRUCTURE_ASSOCIATION_PROVENANCE } from "@suzu-memory/core";
import { buildStructureSnapshot } from './snapshot.mjs';

export const CONSOLIDATION_POLICY_VERSION = "consolidation-plan-v3";

const DEFAULT_RELATIONS = Object.freeze([
  "associated_with",
  "shares_entity",
  "same_thread",
  "timeline_next",
  "part_of_episode",
  "supports_topic",
]);

const RELATION_PRIORITY = Object.freeze({
  same_thread: 1,
  part_of_episode: 1,
  supports_topic: 0.95,
  shares_entity: 0.9,
  associated_with: 0.8,
  timeline_next: 0.75,
});

function clean(value) {
  return String(value ?? "").trim();
}

function bounded(value, fallback, minimum, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, number));
}

function stableHash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function orderingTime(memory) {
  const candidates = sourceCalendarTimeKnown(memory)
    ? [memory.event_start, memory.known_at, memory.recorded_at]
    : hasExplicitEventTime(memory)
      ? [memory.event_start, memory.event_date]
      : [];
  for (const value of candidates) {
    const timestamp = Date.parse(value || "");
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return Number.NEGATIVE_INFINITY;
}

function edgeStrength(edge) {
  return Math.max(0, Number(edge.weight || 0))
    * Math.max(0, Number(edge.confidence || 0))
    * Number(RELATION_PRIORITY[edge.relation] || 0);
}

function activeDirectMemory(memory) {
  return memory?.status === 'active' && DIRECT_INGESTION_MEMORY_KINDS.includes(memory.kind);
}

function continuesSameLink(first, second, middle) {
  if (first.relation !== second.relation) return false;
  switch (first.relation) {
    case 'same_thread': return true;
    case 'part_of_episode': return middle.kind === 'episode';
    case 'supports_topic': return middle.kind === 'topic';
    case 'shares_entity': {
      const firstEntities = first.metadata?.entities, secondEntities = second.metadata?.entities;
      return Array.isArray(firstEntities) && Array.isArray(secondEntities) && firstEntities.some(entity =>
        entity?.entityId && secondEntities.some(other => other?.entityId === entity.entityId));
    }
    default: return false;
  }
}

function relatedCandidates({ repository, agentId, triggers, triggerSet, graph, allowedMemoryIds, sourceView, includeTwoHops }) {
  const memories = new Map([...triggers, ...graph.nodes].map(memory => [memory.id, memory]));
  const neighbors = new Map(), selected = new Map();
  for (const edge of graph.edges) {
    for (const [id, other] of [[edge.from_memory_id, edge.to_memory_id], [edge.to_memory_id, edge.from_memory_id]]) {
      if (!neighbors.has(id)) neighbors.set(id, []);
      neighbors.get(id).push({ id: other, edge });
    }
  }
  const include = (anchor, id, depth, score, reason) => {
    if (triggerSet.has(id) || (allowedMemoryIds && !allowedMemoryIds.has(id))) return;
    if (!memories.has(id)) memories.set(id, repository.getMemory(id));
    const memory = memories.get(id);
    if (!activeDirectMemory(memory) || !memoryWorldsCompatible(anchor, memory, { allowRealSpaces: true })) return;
    const entry = selected.get(id);
    if (!entry) {
      selected.set(id, { memory, depth, score, reasons: new Set([reason]) });
      return;
    }
    entry.reasons.add(reason);
    if (depth < entry.depth || (depth === entry.depth && score > entry.score)) Object.assign(entry, { depth, score });
  };
  for (const anchor of triggers) {
    for (const first of neighbors.get(anchor.id) || []) {
      include(anchor, first.id, 1, edgeStrength(first.edge), first.edge.relation);
      const middle = memories.get(first.id);
      // A path across unrelated edges does not make an old memory relevant to
      // this group. Each step must carry the same thread, entity or membership.
      if (!includeTwoHops || middle?.status !== 'active') continue;
      for (const second of neighbors.get(first.id) || []) {
        if (!continuesSameLink(first.edge, second.edge, middle)) continue;
        include(anchor, second.id, 2, Math.min(edgeStrength(first.edge), edgeStrength(second.edge)) / 2, first.edge.relation);
      }
    }
  }
  const sharedSources = repository.database.prepare(`
    SELECT DISTINCT seed.memory_id AS anchor_id, related.memory_id AS memory_id, source.id AS source_id
    FROM json_each(?) AS anchors
    JOIN memory_sources AS seed ON seed.memory_id = anchors.value
    JOIN source_records AS source ON source.id = seed.source_id
    JOIN memory_sources AS related ON related.source_id = seed.source_id AND related.memory_id <> seed.memory_id
    JOIN memory_nodes AS memory ON memory.id = related.memory_id AND memory.agent_id = source.agent_id
    WHERE source.agent_id = ? AND source.lifecycle = 'active' AND memory.status = 'active'
      AND ${reportedStateEvidenceAvailable('seed')} AND ${reportedStateEvidenceAvailable('related')}
  `).all(JSON.stringify([...triggerSet]), agentId);
  for (const row of sharedSources) {
    if (sourceView && (!sourceView.sourceIds.has(row.source_id) || !sourceView.memoryIds.has(row.anchor_id))) continue;
    include(memories.get(row.anchor_id), row.memory_id, 1, 1, 'shared_source');
  }
  return [...selected.values()].map(entry => ({ ...entry, reasons: [...entry.reasons].sort() }));
}

function consolidationPlanningScope({
  repository,
  agentId,
  triggerMemoryIds = [],
  maximumCandidates,
  maximumDepth = 2,
  minimumEdgeWeight = 0.65,
  relations = DEFAULT_RELATIONS,
  organizeNewMemories = false,
} = {}) {
  if (!repository) throw new Error("Memory consolidation planning requires a repository.");
  const normalizedAgentId = clean(agentId);
  const triggerIds = [...new Set(
    (Array.isArray(triggerMemoryIds) ? triggerMemoryIds : []).map(clean).filter(Boolean),
  )].sort();
  if (!normalizedAgentId || !triggerIds.length) {
    throw new Error("Memory consolidation planning requires agentId and trigger memories.");
  }
  const triggers = triggerIds.map((id) => repository.getMemory(id));
  if (triggers.some(memory => !activeDirectMemory(memory) || memory.agent_id !== normalizedAgentId)) {
    throw new Error("Every consolidation trigger must be an active direct memory for the same Agent.");
  }
  const requestedCandidateLimit = Number(maximumCandidates);
  const evidenceBased = organizeNewMemories && maximumCandidates == null;
  const candidateLimit = evidenceBased ? null : Number.isFinite(requestedCandidateLimit)
    ? Math.min(100, Math.max(0, Math.trunc(requestedCandidateLimit))) : 24;
  const depthLimit = Math.min(4, Math.max(1, Math.trunc(Number(maximumDepth) || 2)));
  const minimumWeight = bounded(minimumEdgeWeight, 0.65, 0, 1);
  const allowedRelations = [...new Set(
    (Array.isArray(relations) ? relations : []).map(clean).filter((value) => DEFAULT_RELATIONS.includes(value)),
  )].sort();
  if (!allowedRelations.length) {
    throw new Error("Memory consolidation planning requires at least one safe relation.");
  }
  return { normalizedAgentId, triggerIds, triggers, selectionPolicy: {
    maximumCandidates: candidateLimit,
    maximumDepth: depthLimit,
    minimumEdgeWeight: minimumWeight,
    relations: allowedRelations,
    ...(organizeNewMemories ? { organizeNewMemories: true } : {}),
  } };
}

export function selectConsolidationContext(options = {}) {
  const { repository, organizeNewMemories = false, discoverNearbyContainers = true, excludeNewMemoryIds = [] } = options;
  const { normalizedAgentId, triggerIds, triggers, selectionPolicy } = consolidationPlanningScope(options);
  const { maximumCandidates: candidateLimit, maximumDepth: depthLimit, minimumEdgeWeight: minimumWeight,
    relations: allowedRelations } = selectionPolicy;
  const evidenceBased = candidateLimit === null;
  const sourceView = executionEventSourceView(repository, normalizedAgentId);
  const triggerSet = new Set(triggerIds);
  const excluded = new Set(excludeNewMemoryIds.filter(id => !triggerSet.has(id)));
  const allowedMemoryIds = excluded.size
    ? { has: id => !excluded.has(id) && (!sourceView || sourceView.memoryIds.has(id)) }
    : sourceView?.memoryIds;
  const graph = repository.expand(normalizedAgentId, triggerIds, {
    maxDepth: evidenceBased ? Math.min(2, depthLimit) : depthLimit,
    maxNodes: evidenceBased ? Infinity : triggerIds.length + Math.max(candidateLimit * 4, 20),
    minimumWeight,
    relations: allowedRelations,
    excludeProvenance: STRUCTURE_ASSOCIATION_PROVENANCE,
    allowedMemoryIds,
  });
  // The initial organization plan must discover existing containers before any
  // generated attachment adds graph edges. Their members remain candidates even
  // when the new memory has not yet been linked to the container.
  let containers = organizeNewMemories && (discoverNearbyContainers || !evidenceBased) ? buildStructureSnapshot({ repository, agentId: normalizedAgentId,
    memoryIds: triggerIds, excludedGraphMemoryIds: excluded, maxSnapshotChars: Infinity,
    ...(evidenceBased ? { maxContainers: Infinity } : {}) }).candidateContainers : [];
  const containerMembers = new Map();
  if (!evidenceBased) for (const container of containers) for (const id of container.memberIds) {
    if (allowedMemoryIds && !allowedMemoryIds.has(id)) continue;
    const memory = repository.getMemory(id);
    if (memory && triggers.some(trigger => memoryWorldsCompatible(trigger, memory, { allowRealSpaces: true }))) containerMembers.set(id, memory);
  }
  const matches = evidenceBased ? relatedCandidates({ repository, agentId: normalizedAgentId, triggers, triggerSet,
    graph, allowedMemoryIds, sourceView, includeTwoHops: depthLimit >= 2 })
    : [...new Map([...graph.nodes, ...containerMembers.values()].map(memory => [memory.id, memory])).values()]
    .filter((memory) => (
      !triggerSet.has(memory.id)
      && activeDirectMemory(memory)
    ))
    .map((memory) => {
      const incident = graph.edges.filter((edge) => (
        edge.from_memory_id === memory.id || edge.to_memory_id === memory.id
      ));
      const reasons = [...new Set([...incident.map((edge) => edge.relation),
        ...(containerMembers.has(memory.id) ? ['container_member'] : [])])].sort();
      const strongestEdge = incident.reduce(
        (maximum, edge) => Math.max(maximum, edgeStrength(edge)),
        0,
      );
      return {
        memory,
        depth: Number(memory.depth || (containerMembers.has(memory.id) ? 2 : 0)),
        score: Math.max(strongestEdge, containerMembers.has(memory.id) ? 0.9 : 0)
          / Math.max(1, Number(memory.depth || (containerMembers.has(memory.id) ? 2 : 1))),
        reasons,
      };
    });
  const candidates = matches
    .sort((left, right) => (
      left.depth - right.depth
      || right.score - left.score
      || Number(right.memory.importance) - Number(left.memory.importance)
      || orderingTime(right.memory) - orderingTime(left.memory)
      || left.memory.id.localeCompare(right.memory.id)
    ))
    .slice(0, candidateLimit ?? undefined);
  const candidateIds = candidates.map((candidate) => candidate.memory.id);
  if (organizeNewMemories && discoverNearbyContainers) containers = buildStructureSnapshot({ repository, agentId: normalizedAgentId,
    memoryIds: [...triggerIds, ...candidateIds], nearbyContainerIds: containers.map(container => container.id),
    excludedGraphMemoryIds: excluded, maxSnapshotChars: Infinity,
    ...(evidenceBased ? { maxContainers: Infinity } : {}) }).candidateContainers;
  const selectedIds = new Set([...triggerIds, ...candidateIds]);
  const graphEdgeIds = graph.edges
    .filter((edge) => (
      selectedIds.has(edge.from_memory_id) && selectedIds.has(edge.to_memory_id)
    ))
    .map((edge) => edge.id)
    .sort();
  const candidateReasons = Object.fromEntries(candidates.map((candidate) => [
    candidate.memory.id,
    {
      depth: candidate.depth,
      score: Number(candidate.score.toFixed(6)),
      relations: candidate.reasons,
    },
  ]));
  return {
    triggerIds,
    candidateIds,
    candidateReasons,
    graphEdgeIds,
    containers,
    selectionPolicy,
  };
}

export function planMemoryConsolidation({ metadata = {}, policyVersion = CONSOLIDATION_POLICY_VERSION, ...options } = {}) {
  const { repository, organizeNewMemories } = options;
  const newMemoryPlan = organizeNewMemories ? metadata.newMemoryPlan : undefined;
  // Queued token groups select history just before execution. Only their new
  // memories are dependencies until a group has chosen its historical input.
  const { triggerIds, candidateIds = [], candidateReasons = {}, graphEdgeIds = [], selectionPolicy, containers = [] } =
    newMemoryPlan ? consolidationPlanningScope(options) : selectConsolidationContext(options);
  const normalizedAgentId = clean(options.agentId);
  const normalizedPolicyVersion = clean(policyVersion) || CONSOLIDATION_POLICY_VERSION;
  const read = organizeNewMemories ? readOrganizationWorkInput : readOrganizationInput;
  const organizationInput = read(repository, normalizedAgentId, [...triggerIds, ...candidateIds]);
  const organizationMode = 'unified-v1';
  const nearbyContainerIds = containers.map(container => container.id);
  const excludeNewMemoryIds = [...new Set(options.excludeNewMemoryIds || [])].sort();
  const input = {
    triggerIds,
    candidateIds,
    candidateReasons,
    graphEdgeIds,
    organizationInput: { version: organizationInput.version, memories: organizationInput.memories, hash: organizationInput.hash },
    ...(organizeNewMemories ? { organizationMode } : {}),
    ...(newMemoryPlan ? { newMemoryPlan } : organizeNewMemories ? { nearbyContainerIds,
      containerInput: readOrganizationInput(repository, normalizedAgentId, containers.map(container => container.id)) } : {}),
    selectionPolicy,
    ...(excludeNewMemoryIds.length ? { excludeNewMemoryIds } : {}),
    // A child can discover evidence outside the initial candidate list. An edit
    // to that evidence must still produce a distinct replacement for this run.
    ...(metadata.replannedInputHash ? { replannedFrom: metadata.replannedFrom, replannedInputHash: metadata.replannedInputHash } : {}),
  };
  const inputHash = stableHash(input);
  const id = `consolidation-run-${createHash("sha256")
    .update(`${normalizedAgentId}\u001f${normalizedPolicyVersion}\u001f${inputHash}`)
    .digest("hex")
    .slice(0, 24)}`;
  return repository.recordConsolidationRun({
    id,
    agentId: normalizedAgentId,
    policyVersion: normalizedPolicyVersion,
    triggerIds,
    candidateIds,
    candidateReasons,
    graphEdgeIds,
    inputHash,
    metadata: {
      ...metadata,
      selectionPolicy,
      organizationInput,
      ...(excludeNewMemoryIds.length ? { excludeNewMemoryIds } : {}),
      ...(organizeNewMemories ? { organizationMode } : {}),
      ...(organizeNewMemories && !newMemoryPlan ? { nearbyContainerIds } : {}),
    },
  });
}
