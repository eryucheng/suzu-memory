import { memoryWorldsCompatible } from "./ontology.mjs";
import { ASSOCIATION_PROVENANCE, EXCLUDED_ASSOCIATION_KINDS, associationWorldsDiffer } from './association-graph-changes.mjs';
import {
  DEFAULT_OPTIONS,
  ASSOCIATION_NODE_FILTER,
  STRUCTURE_ASSOCIATION_PROVENANCE,
  STRUCTURE_NODE_FILTER,
  writeAssociationEdge,
  confirmedEventEdgeLookup,
  retireRedundantEventAssociations,
  eventTime,
  sameWorld,
  buildThreadAssociations,
  pairKey,
  orderedPair,
  pairSimilarity,
  edgeWeight,
  automaticSemanticEligible,
  associationEligible,
  associationDegreeLimit,
  selectAssociationBudget,
  writeSemanticAssociation,
  loadAssociationNodes,
  entityAssociations,
  incidentEdgeIds,
  existingEntityEdges,
  syncEntityAssociations,
  syncChangedEntityAssociations,
} from './association-graph-support.mjs';

export { STRUCTURE_ASSOCIATION_PROVENANCE, retireRedundantEventAssociations };

export function retireStructureAssociations(repository, agentId, memoryId, otherId = null) {
  repository.database.prepare(`UPDATE memory_edges SET weight = 0
    WHERE agent_id = ? AND provenance = ? AND weight > 0
      AND ((from_memory_id = ? AND (? IS NULL OR to_memory_id = ?))
        OR (to_memory_id = ? AND (? IS NULL OR from_memory_id = ?)))`)
    .run(agentId, STRUCTURE_ASSOCIATION_PROVENANCE, memoryId, otherId, otherId, memoryId, otherId, otherId);
}

export function retireIneligibleStructureAssociations(repository, agentId, memoryId) {
  const eligible = repository.database.prepare(`SELECT 1 FROM memory_nodes node
    WHERE node.agent_id = ? AND node.id = ? AND ${STRUCTURE_NODE_FILTER}`).get(agentId, memoryId);
  if (!eligible) retireStructureAssociations(repository, agentId, memoryId);
}

export function updateStructureAssociations(repository, agentId, memoryIds = null, options = DEFAULT_OPTIONS) {
  return repository.transaction(() => {
    const nodes = loadAssociationNodes(repository, agentId, options, { structures: true });
    const byId = new Map(nodes.map(node => [node.id, node]));
    const seeds = memoryIds ? new Set(memoryIds) : new Set(byId.keys());
    const memberships = new Set(repository.database.prepare(`SELECT edge.from_memory_id, edge.to_memory_id
      FROM memory_edges edge JOIN memory_nodes member ON member.id = edge.from_memory_id
      WHERE edge.agent_id = ? AND edge.relation = 'supports_topic' AND member.kind = 'episode'`).all(agentId)
      .map(edge => pairKey(edge.from_memory_id, edge.to_memory_id)));
    const compatible = (left, right, key) => left && right && !memberships.has(key)
      && memoryWorldsCompatible(left, right, { allowRealSpaces: true });
    const existing = repository.database.prepare(`SELECT id, from_memory_id, to_memory_id, weight, confidence
      FROM memory_edges WHERE agent_id = ? AND provenance = ? AND weight > 0`).all(agentId, STRUCTURE_ASSOCIATION_PROVENANCE);
    const candidates = new Map();
    for (const edge of existing) {
      const { from_memory_id: from, to_memory_id: to } = edge;
      const key = pairKey(from, to);
      if (!seeds.has(from) && !seeds.has(to) && compatible(byId.get(from), byId.get(to), key)) {
        candidates.set(key, { existingEdgeId: edge.id, fromMemoryId: from, toMemoryId: to,
          weight: edge.weight, confidence: edge.confidence });
      }
    }
    for (const id of seeds) {
      const seed = byId.get(id);
      if (!seed) continue;
      for (const node of nodes) {
        if (node.id === id || (seeds.has(node.id) && node.id < id)) continue;
        const key = pairKey(id, node.id);
        if (!compatible(seed, node, key)) continue;
        const similarity = pairSimilarity(seed, node);
        if (!associationEligible(seed, node, similarity, options)) continue;
        const [fromMemoryId, toMemoryId] = orderedPair(id, node.id);
        candidates.set(key, { fromMemoryId, toMemoryId, similarity });
      }
    }
    const selected = selectAssociationBudget(candidates.values(), options);
    const retained = new Set(selected.map(edge => pairKey(edge.fromMemoryId, edge.toMemoryId)));
    const changes = selected.filter(edge => !edge.existingEdgeId);
    const retired = existing.filter(edge => !retained.has(pairKey(edge.from_memory_id, edge.to_memory_id)));
    // A retired edge keeps its identity for existing reward and trace records.
    const retire = repository.database.prepare('UPDATE memory_edges SET weight = 0 WHERE id = ?');
    for (const { id } of retired) retire.run(id);
    for (const value of changes) writeSemanticAssociation(repository, agentId, STRUCTURE_ASSOCIATION_PROVENANCE, value, options);
    return { considered: [...seeds].filter(id => byId.has(id)).length, associations: changes.length, retired: retired.length };
  }, { savepoint: true });
}

function removeIncidentAssociationEdges(database, agentId, provenance, memoryIds, condition) {
  if (!memoryIds.size) return;
  database.prepare(`DELETE FROM memory_edges WHERE id IN (${incidentEdgeIds(condition)})`)
    .run({ agent: agentId, provenance, memories: JSON.stringify([...memoryIds]) });
}

function pruneIncompatibleAssociationEdges(database, agentId, provenance, memoryIds, full) {
  if (!full && !memoryIds.size) return;
  const condition = "edge.relation <> 'shares_entity'";
  const scope = full ? `edge.agent_id = $agent AND edge.provenance = $provenance AND ${condition}`
    : `edge.id IN (${incidentEdgeIds(condition)})`;
  database.prepare(`DELETE FROM memory_edges WHERE id IN (
    SELECT edge.id FROM memory_edges AS edge
    CROSS JOIN memory_nodes AS source ON source.id = edge.from_memory_id AND source.agent_id = edge.agent_id
    CROSS JOIN memory_nodes AS target ON target.id = edge.to_memory_id AND target.agent_id = edge.agent_id
    WHERE ${scope} AND (${associationWorldsDiffer('source', 'target')})
  )`).run({ agent: agentId, provenance, ...(!full && { memories: JSON.stringify([...memoryIds]) }) });
}

function existingBudgetEdges(database, agentId, provenance, affected) {
  const condition = "edge.relation = 'associated_with'";
  const columns = 'edge.id, edge.from_memory_id, edge.to_memory_id, edge.weight, edge.confidence';
  if (!affected) return database.prepare(`SELECT ${columns} FROM memory_edges AS edge
    WHERE edge.agent_id = ? AND edge.provenance = ? AND ${condition} ORDER BY edge.rowid`).all(agentId, provenance);
  if (!affected.size) return [];
  // The greedy cap can displace edges along an undirected component.
  // Disconnected, already valid components keep all their stored edges.
  const neighbors = ['from', 'to'].map((end, index) => `SELECT edge.${index ? 'from' : 'to'}_memory_id FROM reachable
    CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_${end}
      ON edge.agent_id = $agent AND edge.${end}_memory_id = reachable.id
    WHERE edge.provenance = $provenance AND ${condition}`);
  return database.prepare(`WITH RECURSIVE reachable(id) AS (
    SELECT value FROM json_each($memories) UNION ${neighbors.join(' UNION ')}
  ) SELECT ${columns} FROM reachable CROSS JOIN memory_edges edge INDEXED BY memory_edges_from
    ON edge.agent_id = $agent AND edge.from_memory_id = reachable.id
    WHERE edge.provenance = $provenance AND ${condition} ORDER BY edge.rowid`)
    .all({ agent: agentId, provenance, memories: JSON.stringify([...affected]) });
}

function reconcileAssociationBudget(database, agentId, options, candidates, dirty, full) {
  const affected = new Set(dirty.map(row => row.value));
  for (const { fromMemoryId, toMemoryId } of candidates.values()) {
    affected.add(fromMemoryId);
    affected.add(toMemoryId);
  }
  const existing = existingBudgetEdges(database, agentId, options.provenance, full ? null : affected);
  const readEndpoint = database.prepare(`SELECT node.kind FROM memory_nodes node
    WHERE node.agent_id=? AND node.id=? AND ${ASSOCIATION_NODE_FILTER}`);
  const eligible = new Map();
  const active = id => {
    if (!eligible.has(id)) eligible.set(id, automaticSemanticEligible(readEndpoint.get(agentId, id)));
    return eligible.get(id);
  };
  const confirmed = confirmedEventEdgeLookup(database, agentId);
  const budgetCandidates = new Map();
  for (const edge of existing) {
    const { from_memory_id: from, to_memory_id: to } = edge;
    if (active(from) && active(to) && !confirmed(from, to)) budgetCandidates.set(pairKey(from, to), {
      existingEdgeId: edge.id, fromMemoryId: from, toMemoryId: to, weight: edge.weight, confidence: edge.confidence,
    });
  }
  for (const [key, candidate] of candidates) budgetCandidates.set(key, candidate);
  const selected = selectAssociationBudget(budgetCandidates.values(), options);
  const retained = new Set(selected.map(candidate => candidate.existingEdgeId));
  const remove = database.prepare('DELETE FROM memory_edges WHERE id = ?');
  let pruned = 0;
  for (const edge of existing) {
    if (retained.has(edge.id)) continue;
    remove.run(edge.id);
    pruned++;
  }
  return { associations: selected.filter(candidate => !candidate.existingEdgeId), pruned };
}

function finishGraphChanges(database, agentId, budgetLimit, previousLimit) {
  database.prepare(`DELETE FROM association_graph_changes WHERE agent_id = ?
    AND scope NOT IN ('budget-limit', 'foreign-shares') AND (? OR scope <> 'budget')`)
    .run(agentId, Number(budgetLimit != null));
  if (budgetLimit == null || budgetLimit === previousLimit) return;
  database.prepare("DELETE FROM association_graph_changes WHERE agent_id = ? AND scope = 'budget-limit'").run(agentId);
  database.prepare("INSERT INTO association_graph_changes VALUES (?, 'budget-limit', ?)").run(agentId, String(budgetLimit));
}

export function rebuildAssociationGraph({
  repository,
  agentId,
  options: overrides = {},
} = {}) {
  if (!repository) throw new Error("rebuildAssociationGraph 需要 repository。");
  const normalizedAgentId = String(agentId || "").trim();
  if (!normalizedAgentId) throw new Error("rebuildAssociationGraph 需要 agentId。");
  const options = { ...DEFAULT_OPTIONS, ...overrides };
  return repository.transaction(() => rebuildGraph(repository, normalizedAgentId, options), { savepoint: true });
}

function rebuildGraph(repository, normalizedAgentId, options) {
  const confirmed = confirmedEventEdgeLookup(repository.database, normalizedAgentId);
  const nodes = loadAssociationNodes(repository, normalizedAgentId, options);
  const associationCandidates = [];
  const neighbors = new Map(nodes.map((node) => [node.id, []]));
  for (let leftIndex = 0; leftIndex < nodes.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < nodes.length; rightIndex += 1) {
      const left = nodes[leftIndex];
      const right = nodes[rightIndex];
      if (!sameWorld(left, right)) continue;
      const similarity = pairSimilarity(left, right);
      neighbors.get(left.id).push({ node: right, ...similarity });
      neighbors.get(right.id).push({ node: left, ...similarity });
      if (associationEligible(left, right, similarity, options) && !confirmed(left.id, right.id)) {
        const [fromMemoryId, toMemoryId] = orderedPair(left.id, right.id);
        associationCandidates.push({ fromMemoryId, toMemoryId, similarity });
      }
    }
  }

  const associations = selectAssociationBudget(associationCandidates, options);

  const timelines = [];
  for (const node of nodes) {
    if (!automaticSemanticEligible(node) || !Number.isFinite(node.eventTime)) continue;
    const later = neighbors.get(node.id)
      .filter((candidate) => (
        automaticSemanticEligible(candidate.node)
        && Number.isFinite(candidate.node.eventTime)
        && candidate.node.eventTime > node.eventTime
        && candidate.combined >= options.minimumTimelineSimilarity
        && candidate.lexical >= options.minimumTimelineLexicalSimilarity
      ))
      .map((candidate) => {
        const gapDays = (candidate.node.eventTime - node.eventTime) / 86_400_000;
        const proximity = Math.max(0, 1 - gapDays / Math.max(1, options.maximumTimelineGapDays));
        return {
          ...candidate,
          gapDays,
          timelineScore: candidate.combined * 0.85 + proximity * 0.15,
        };
      })
      .filter((candidate) => candidate.gapDays <= options.maximumTimelineGapDays)
      .sort((left, right) => right.timelineScore - left.timelineScore);
    if (later.length) {
      timelines.push({
        fromMemoryId: node.id,
        toMemoryId: later[0].node.id,
        similarity: later[0],
      });
    }
  }

  const threads = buildThreadAssociations(nodes);
  const database = repository.database;
  const { edges: sharedEntities } = entityAssociations(database, normalizedAgentId);

  let associationEdges = 0;
  let timelineEdges = 0;
  let threadEdges = 0;
  const entityEdges = sharedEntities.size;
  repository.transaction(() => {
    repository.database.prepare(`
      DELETE FROM memory_edges WHERE agent_id = ? AND provenance = ? AND relation <> 'shares_entity'
    `).run(normalizedAgentId, options.provenance);
    for (const value of associations) writeSemanticAssociation(repository, normalizedAgentId, options.provenance, value, options);
    associationEdges = associations.length;
    for (const value of timelines) {
      writeAssociationEdge(repository, {
        agentId: normalizedAgentId,
        fromMemoryId: value.fromMemoryId,
        toMemoryId: value.toMemoryId,
        relation: "timeline_next",
        direction: "directed",
        weight: edgeWeight(value.similarity.combined, options.minimumTimelineSimilarity),
        confidence: Math.max(0, Math.min(1, value.similarity.combined)),
        provenance: options.provenance,
        metadata: {
          gapDays: value.similarity.gapDays,
          vectorSimilarity: Number.isFinite(value.similarity.vector)
            ? value.similarity.vector
            : null,
          lexicalSimilarity: value.similarity.lexical,
        },
      });
      timelineEdges += 1;
    }
    for (const value of threads.edges.values()) {
      if (confirmed(value.fromMemoryId, value.toMemoryId)) continue;
      writeAssociationEdge(repository, {
        agentId: normalizedAgentId,
        fromMemoryId: value.fromMemoryId,
        toMemoryId: value.toMemoryId,
        relation: "same_thread",
        direction: "directed",
        weight: 1,
        confidence: 1,
        provenance: options.provenance,
        metadata: { canonicalKey: value.canonicalKey },
      });
      threadEdges += 1;
    }
    syncEntityAssociations(repository, normalizedAgentId, options.provenance, sharedEntities,
      existingEntityEdges(database, normalizedAgentId, options.provenance));
  });
  const structure = updateStructureAssociations(repository, normalizedAgentId, null, options);
  if (options.provenance === ASSOCIATION_PROVENANCE) {
    finishGraphChanges(database, normalizedAgentId, associationDegreeLimit(options));
  }
  associationEdges += structure.associations;

  return {
    status: "completed",
    memoriesConsidered: nodes.length + structure.considered,
    associationEdges,
    prunedAssociationEdges: structure.retired,
    timelineEdges,
    threadEdges,
    entityEdges,
    totalEdges: associationEdges + timelineEdges + threadEdges + entityEdges,
    provenance: options.provenance,
  };
}

export function updateAssociationGraph({
  repository,
  agentId,
  memoryIds = [],
  candidateMemoryIds = null,
  options: overrides = {},
} = {}) {
  if (!repository) throw new Error("updateAssociationGraph 需要 repository。");
  const normalizedAgentId = String(agentId || "").trim();
  if (!normalizedAgentId) throw new Error("updateAssociationGraph 需要 agentId。");
  const requestedIds = new Set(memoryIds.map(String).map((value) => value.trim()).filter(Boolean));
  const options = { ...DEFAULT_OPTIONS, ...overrides };
  return repository.transaction(() => updateGraph(repository, normalizedAgentId, requestedIds, options, candidateMemoryIds), { savepoint: true });
}

function updateGraph(repository, normalizedAgentId, requestedIds, options, candidateMemoryIds) {
  const database = repository.database;
  const requested = database.prepare(`SELECT node.id, node.kind, node.status,
    node.kind NOT IN (${EXCLUDED_ASSOCIATION_KINDS}) AS ordinary
    FROM json_each(?) AS requested
    CROSS JOIN memory_nodes AS node ON node.id = requested.value
    WHERE node.agent_id = ?`).all(JSON.stringify([...requestedIds]), normalizedAgentId);
  const structureIds = requested.filter(node => ['episode', 'topic'].includes(node.kind)).map(row => row.id);
  const structure = structureIds.length
    ? updateStructureAssociations(repository, normalizedAgentId, structureIds, options)
    : { considered: 0, associations: 0, retired: 0 };
  const ordinary = requested.filter(node => node.ordinary);
  const graphChanges = requestedIds.size ? database.prepare(`SELECT scope, value FROM association_graph_changes
    WHERE agent_id = ? AND scope <> 'foreign-shares'`).all(normalizedAgentId) : [];
  if (!ordinary.length && !graphChanges.some(row => !['budget', 'budget-limit'].includes(row.scope))) {
    return {
      status: structureIds.length ? 'completed' : 'skipped',
      memoriesConsidered: structure.considered,
      associationEdges: structure.associations,
      prunedAssociationEdges: structure.retired,
      timelineEdges: 0,
      threadEdges: 0,
      entityEdges: 0,
      totalEdges: structure.associations,
      provenance: options.provenance,
    };
  }
  const changes = Map.groupBy(graphChanges, change => change.scope);
  const full = options.provenance !== ASSOCIATION_PROVENANCE || changes.has('full');
  const eligibleSeeds = ordinary.filter(node => node.status === 'active');
  const prepareSemantic = (candidateMemoryIds === null || candidateMemoryIds.length > 0) && eligibleSeeds.some(automaticSemanticEligible);
  const previousLimit = Number(changes.get('budget-limit')?.[0].value ?? -1);
  const budgetLimit = prepareSemantic ? associationDegreeLimit(options) : null;
  const previousThreads = (changes.get('thread') || []).map(row => row.value);
  const semanticNodes = prepareSemantic ? loadAssociationNodes(repository, normalizedAgentId, options, {
    memoryIds: candidateMemoryIds === null ? null : [...new Set([...requestedIds, ...candidateMemoryIds])],
  }).filter(automaticSemanticEligible) : [];
  const semanticSeeds = semanticNodes.filter(node => requestedIds.has(node.id));
  const associationCandidates = new Map();
  const timelines = new Map();
  const threadSeeds = [...ordinary.map(node => node.id), ...previousThreads];
  const threadNodes = candidateMemoryIds === null && prepareSemantic ? semanticNodes : database.prepare(`
    SELECT node.id, node.kind, node.reality, node.world_id, node.world_frame, node.canonical_key,
      node.event_start, node.event_date, node.recorded_at FROM memory_nodes node
    WHERE node.agent_id = ? AND ${ASSOCIATION_NODE_FILTER} AND node.canonical_key <> '' AND node.canonical_key IN (
      SELECT canonical_key FROM memory_nodes WHERE agent_id = ? AND id IN (SELECT value FROM json_each(?))
    )`).all(normalizedAgentId, normalizedAgentId, JSON.stringify(threadSeeds))
    .map(node => ({ ...node, eventTime: eventTime(node) }));
  const threads = buildThreadAssociations(threadNodes, threadSeeds);
  const confirmed = confirmedEventEdgeLookup(database, normalizedAgentId);
  for (const seed of semanticSeeds) {
    const candidates = semanticNodes
      .filter((node) => node.id !== seed.id && sameWorld(seed, node))
      .map((node) => ({ node, ...pairSimilarity(seed, node) }));
    const associated = candidates.filter((candidate) => associationEligible(
      seed,
      candidate.node,
      candidate,
      options,
    ));
    for (const candidate of associated) {
      if (confirmed(seed.id, candidate.node.id)) continue;
      const [fromMemoryId, toMemoryId] = orderedPair(seed.id, candidate.node.id);
      associationCandidates.set(pairKey(fromMemoryId, toMemoryId), {
        fromMemoryId,
        toMemoryId,
        similarity: candidate,
      });
    }
    if (Number.isFinite(seed.eventTime)) {
      const timelineCandidates = candidates
        .filter((candidate) => (
          Number.isFinite(candidate.node.eventTime)
          && candidate.combined >= options.minimumTimelineSimilarity
          && candidate.lexical >= options.minimumTimelineLexicalSimilarity
        ))
        .map((candidate) => {
          const gapDays = Math.abs(candidate.node.eventTime - seed.eventTime) / 86_400_000;
          const proximity = Math.max(0, 1 - gapDays / Math.max(1, options.maximumTimelineGapDays));
          return {
            ...candidate,
            gapDays,
            timelineScore: candidate.combined * 0.85 + proximity * 0.15,
          };
        })
        .filter((candidate) => candidate.gapDays <= options.maximumTimelineGapDays);
      for (const direction of ["earlier", "later"]) {
        const selected = timelineCandidates
          .filter((candidate) => direction === "earlier"
            ? candidate.node.eventTime < seed.eventTime
            : candidate.node.eventTime > seed.eventTime)
          .sort((left, right) => right.timelineScore - left.timelineScore)[0];
        if (!selected) continue;
        const fromMemoryId = direction === "earlier" ? selected.node.id : seed.id;
        const toMemoryId = direction === "earlier" ? seed.id : selected.node.id;
        timelines.set(`${fromMemoryId}\u001f${toMemoryId}`, {
          fromMemoryId,
          toMemoryId,
          similarity: selected,
        });
      }
    }
  }
  const { provenance } = options;
  const seeds = new Set(ordinary.map(node => node.id));
  const worldChanges = new Set((changes.get('world') || []).map(row => row.value));
  pruneIncompatibleAssociationEdges(database, normalizedAgentId, provenance, worldChanges, full);
  const replaced = candidateMemoryIds?.length === 0
    ? new Set(ordinary.filter(node => node.status !== 'active' || !automaticSemanticEligible(node)).map(node => node.id)) : seeds;
  removeIncidentAssociationEdges(database, normalizedAgentId, provenance, replaced, "edge.relation <> 'shares_entity'");
  const { associations, pruned } = prepareSemantic
    ? reconcileAssociationBudget(database, normalizedAgentId, options, associationCandidates,
      changes.get('budget') || [], full || previousLimit < 0 || budgetLimit < previousLimit)
    : { associations: [], pruned: 0 };

  for (const id of previousThreads) threads.affectedMemoryIds.add(id);
  removeIncidentAssociationEdges(database, normalizedAgentId, provenance, threads.affectedMemoryIds, "edge.relation = 'same_thread'");
  for (const value of associations) writeSemanticAssociation(repository, normalizedAgentId, provenance, value, options);
  for (const value of timelines.values()) {
    writeAssociationEdge(repository, {
      agentId: normalizedAgentId,
      fromMemoryId: value.fromMemoryId,
      toMemoryId: value.toMemoryId,
      relation: "timeline_next",
      direction: "directed",
      weight: edgeWeight(value.similarity.combined, options.minimumTimelineSimilarity),
      confidence: Math.max(0, Math.min(1, value.similarity.combined)),
      provenance,
      metadata: {
        gapDays: value.similarity.gapDays,
        vectorSimilarity: Number.isFinite(value.similarity.vector)
          ? value.similarity.vector : null,
        lexicalSimilarity: value.similarity.lexical,
      },
    });
  }
  let threadEdges = 0;
  for (const value of threads.edges.values()) {
    if (confirmed(value.fromMemoryId, value.toMemoryId)) continue;
    writeAssociationEdge(repository, {
      agentId: normalizedAgentId,
      fromMemoryId: value.fromMemoryId,
      toMemoryId: value.toMemoryId,
      relation: "same_thread",
      direction: "directed",
      weight: 1,
      confidence: 1,
      provenance,
      metadata: { canonicalKey: value.canonicalKey },
    });
    threadEdges++;
  }
  const entitySeeds = new Set([...seeds, ...(changes.get('share') || []).map(row => row.value)]);
  const entityEdges = syncChangedEntityAssociations(repository, normalizedAgentId, provenance, entitySeeds,
    (changes.get('entity') || []).map(row => JSON.parse(row.value)), full);
  if (provenance === ASSOCIATION_PROVENANCE) finishGraphChanges(database, normalizedAgentId, budgetLimit, previousLimit);
  return {
    status: "completed",
    memoriesConsidered: eligibleSeeds.length + structure.considered,
    associationEdges: associations.length + structure.associations,
    prunedAssociationEdges: pruned + structure.retired,
    timelineEdges: timelines.size,
    threadEdges,
    entityEdges,
    totalEdges: associations.length + structure.associations + timelines.size + threadEdges + entityEdges,
    provenance,
  };
}
