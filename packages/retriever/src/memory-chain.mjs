import { calendarDateKey, isProvisionalMemory as isProvisionalNode, isStructuredStateMemory, MEMORY_EXPLANATORY_RELATIONS,
  memoryWorldsCompatible, reportedStateEvidenceAvailable, sourceCalendarTimeKnown,
  STRUCTURE_ASSOCIATION_PROVENANCE, MEMORY_DISPUTE_PROVENANCE } from '@suzu-memory/core';
import { appliedPlasticityAudit, edgeRelationUtilityAdjustment } from './plasticity-ranking.mjs';
import { normalizedEvidenceLimit } from './candidate-selection.mjs';
import { createNodeReader } from './node-reader.mjs';
import { APPLIED_RELATION_JOIN, minimumRelationStrength } from './relation-context.mjs';
const parseJson = (value, fallback = {}) => { try { return JSON.parse(value); } catch { return fallback; } };
const RELATION_UTILITY_BY_VIEW = Object.freeze({
  associative: Object.freeze({
    associated_with: 1,
    ...Object.fromEntries(Object.keys(MEMORY_EXPLANATORY_RELATIONS).map(relation => [relation, 1])),
    timeline_next: 1,
    part_of_episode: 1,
    supports_topic: 0.9,
    shares_entity: 0.9,
    same_thread: 0.8,
    corrects: 0.9,
    supersedes: 0.9,
    established_from: 1,
    contradicts: 0.7,
    completes: 0.9,
    cancels: 0.9,
    scoped_exception_to: 1,
  }),
});

const MANDATORY_PROPAGATION_RELATIONS = new Set([
  "contradicts",
  "corrects",
  "supersedes",
  "established_from",
  "completes",
  "cancels",
  "scoped_exception_to",
]);

const REVERSE_CHRONOLOGY_RELATIONS = new Set([
  "corrects",
  "supersedes",
  "established_from",
  "completes",
  "cancels",
]);


const CONVERGENCE_RELATIONS = Object.freeze([
  "part_of_episode",
  "supports_topic",
  "same_thread",
  "shares_entity",
  "timeline_next",
  "corrects",
  "supersedes",
  "completes",
  "cancels",
  "scoped_exception_to",
  "established_from",
  ...Object.keys(MEMORY_EXPLANATORY_RELATIONS),
]);


function propagationPolicy(relation) {
  if (MANDATORY_PROPAGATION_RELATIONS.has(relation)) return "mandatory";
  if ([
    "timeline_next",
    "same_thread",
    "part_of_episode",
    "supports_topic",
    ...Object.keys(MEMORY_EXPLANATORY_RELATIONS),
  ].includes(relation)) return "conditional";
  return "associative";
}

function traversalPropagationPolicy(edge, currentId, view) {
  const basePolicy = propagationPolicy(edge.relation);
  if (
    basePolicy !== "mandatory"
    || view !== "associative"
    || !REVERSE_CHRONOLOGY_RELATIONS.has(edge.relation)
  ) return basePolicy;
  return edge.to_memory_id === currentId ? "mandatory" : "conditional";
}

function relationUtility(relation, view) {
  return Number(RELATION_UTILITY_BY_VIEW[view]?.[relation] || 0);
}

function relationFactor(relation) {
  if (relation === "part_of_episode") return 1;
  if (relation === "same_thread") return 1;
  if (relation === "supports_topic") return 0.95;
  if (relation === "shares_entity") return 0.97;
  if (relation === "timeline_next") return 0.98;
  if (relation === "associated_with") return 0.95;
  if (Object.hasOwn(MEMORY_EXPLANATORY_RELATIONS, relation)) return 1;
  if (relation === "scoped_exception_to") return 1;
  return 0.9;
}

function edgeTraversalStrength(edge, view, learningMultiplier = 1) {
  return Math.max(0, Number(edge.weight))
    * Math.max(0, Number(edge.confidence))
    * relationFactor(edge.relation)
    * relationUtility(edge.relation, view)
    * Math.max(0, Number(learningMultiplier));
}

function fanoutFactors(traversals, exponent, view, currentId) {
  const factors = new Map();
  const policies = new Map(traversals.map(({ edge }) => [
    edge.id,
    traversalPropagationPolicy(edge, currentId, view),
  ]));
  const budgeted = traversals.filter(({ edge }) => policies.get(edge.id) !== "mandatory");
  const totalStrength = budgeted.reduce(
    (sum, traversal) => sum + traversal.strength,
    0,
  );
  const normalizedExponent = Math.max(0, Math.min(1, Number(exponent)));
  for (const traversal of traversals) {
    const { edge } = traversal;
    if (policies.get(edge.id) === "mandatory") {
      factors.set(edge.id, 1);
      continue;
    }
    const share = totalStrength > 0
      ? traversal.strength / totalStrength
      : 0;
    factors.set(edge.id, share > 0 ? Math.pow(share, normalizedExponent) : 0);
  }
  return { factors, policies, budgetedFanout: budgeted.length };
}

function nodeAllowedForTraversal(node) {
  return node && node.layer !== 'provisional' && !isProvisionalNode(node)
    && ['active', 'superseded', 'disputed'].includes(node.status);
}

const MAXIMUM_REVISION_DEPTH = 4;
const REVISION_PATH_RELATIONS = new Set(['corrects', 'supersedes', 'same_thread']);
const knowledgeTime = node => (sourceCalendarTimeKnown(node) ? node.known_at || node.recorded_at || '' : '');

export function createRevisionEvidenceFilter({ database, agentId, eligibleSourceIds, cutoffDate, timeZone }) {
  const source = database.prepare(`SELECT known_at, occurred_at, metadata_json FROM source_records
    WHERE agent_id = ? AND id = ? AND lifecycle = 'active'`);
  const sources = new Map();
  return edge => {
    if (!REVISION_PATH_RELATIONS.has(edge.relation)) return true;
    const ids = parseJson(edge.metadata_json, {})?.evidenceSourceIds;
    return !Array.isArray(ids) || ids.every(id => {
      if (eligibleSourceIds && !eligibleSourceIds.has(id)) return false;
      if (!sources.has(id)) {
        const row = source.get(agentId, id);
        if (!row) {
          sources.set(id, false);
        } else if (!cutoffDate || !sourceCalendarTimeKnown({ metadata: parseJson(row.metadata_json, {}) })) {
          sources.set(id, true);
        } else {
          const date = calendarDateKey(row.known_at || row.occurred_at, timeZone);
          sources.set(id, Boolean(date && date <= cutoffDate));
        }
      }
      return sources.get(id);
    });
  };
}

function revisionNodeAllowed(node) {
  // Structured state already resolves its current version from the canonical
  // subject, scope and representation. Event revisions have no such state.
  return nodeAllowedForTraversal(node) && node.kind !== 'utterance'
    && !node.metadata?.stateAnalysisDraft && !isStructuredStateMemory(node);
}

function findMemoryRevisions({ database, agentId, roots, readNode, revisionEvidenceAvailable, excludedMemoryIds,
  maximumWork, minimumStrength }) {
  const eligibleRoots = roots.filter(({ node }) => revisionNodeAllowed(node));
  if (!eligibleRoots.length) return new Map();
  const neighbors = database.prepare(`
    SELECT edge.*, edge.from_memory_id AS neighbor_id, edge.relation <> 'same_thread' AS revises
    FROM memory_edges edge WHERE edge.agent_id = ? AND edge.to_memory_id = ?
      AND edge.relation IN ('corrects', 'supersedes', 'same_thread') AND ${reportedStateEvidenceAvailable('edge')}
    UNION ALL
    SELECT edge.*, edge.to_memory_id AS neighbor_id, 0 AS revises
    FROM memory_edges edge WHERE edge.agent_id = ? AND edge.from_memory_id = ?
      AND edge.relation = 'same_thread' AND ${reportedStateEvidenceAvailable('edge')}
    ORDER BY revises DESC, weight DESC, updated_at DESC, id LIMIT ?
  `);
  const steps = new Map();
  const revisions = new Map();
  let remaining = maximumWork;
  for (const seed of eligibleRoots) {
    if (!remaining) break;
    const queue = [{ node: seed.node, path: [] }];
    const visited = new Set([seed.id]);
    const candidates = new Map();
    const continued = new Set();
    for (let index = 0; index < queue.length && remaining > 0; index++) {
      const { node, path } = queue[index];
      if (path.length >= MAXIMUM_REVISION_DEPTH) continue;
      remaining--;
      if (!steps.has(node.id)) steps.set(node.id, neighbors.all(agentId, node.id, agentId, node.id, maximumWork));
      for (const edge of steps.get(node.id)) {
        if (!revisionEvidenceAvailable(edge)) continue;
        const next = readNode(edge.neighbor_id);
        if (!revisionNodeAllowed(next)
          || !memoryWorldsCompatible(node, next, { allowRealSpaces: true })
          || edgeTraversalStrength(edge, 'associative') < minimumStrength) continue;
        // A thread can carry the search forward. A thread step alone supplies
        // no evidence that the newer record revises an older one.
        if (!edge.revises && knowledgeTime(node) && knowledgeTime(next) && knowledgeTime(next) < knowledgeTime(node)) continue;
        const alreadyOnPath = path.some(step => step.traversalFromMemoryId === next.id) || next.id === seed.id;
        if (alreadyOnPath) continue;
        const nextPath = [...path, { edgeId: edge.id, relation: edge.relation,
          fromMemoryId: edge.from_memory_id, toMemoryId: edge.to_memory_id,
          traversalFromMemoryId: node.id, traversalToMemoryId: next.id }];
        if (edge.revises && next.status === 'active' && !excludedMemoryIds.has(next.id)) {
          candidates.set(next.id, { node: next, path: nextPath });
          for (const step of path) if (step.relation !== 'same_thread') continued.add(step.traversalToMemoryId);
        }
        if (visited.has(next.id)) continue;
        visited.add(next.id);
        queue.push({ node: next, path: nextPath });
      }
    }
    const latest = [...candidates.values()].filter(({ node }) => !continued.has(node.id))
      .sort((left, right) => knowledgeTime(right.node).localeCompare(knowledgeTime(left.node))
        || right.path.length - left.path.length || left.node.id.localeCompare(right.node.id))[0];
    if (latest) revisions.set(seed.id, latest);
  }
  return revisions;
}

export function followMemoryChain({
  database,
  agentId,
  reader = createNodeReader(database, agentId),
  primary,
  seedCandidates = [],
  eligibleMemoryIds = null,
  plasticityPolicy,
  revisionEvidenceAvailable = () => true,
  readAnchorQuotation,
  options,
}) {
  if (!primary) return { nodes: [], paths: [], activation: null };
  const seeds = seedCandidates.length
    ? seedCandidates
    : [{ node: primary, score: 1 }];
  const anchorIds = readAnchorQuotation && new Set(seeds.filter(candidate => candidate.continuationAnchor)
    .map(candidate => candidate.node.id));
  const relationView = 'associative';
  const maximumWork = Math.max(1, Math.trunc(Number(options.maximumActivationWork) || 100));
  const edgeLimit = ` LIMIT ${Math.trunc(maximumWork)}`;
  const useLearnedUtility = plasticityPolicy?.enabled;
  const learnedFields = useLearnedUtility ? `, learned.value AS learned_utility_value,
      learned.policy_version AS learned_utility_policy_version,
      learned.last_observation_window_id AS learned_utility_window_id,
      learned.last_applied_at AS learned_utility_applied_at` : '';
  const learnedJoin = useLearnedUtility ? `LEFT JOIN memory_edge_relation_utility_state AS learned
      ON learned.agent_id = edge.agent_id AND learned.edge_id = edge.id AND learned.intent_view = ?` : '';
  const prepareEdges = endpoint => database.prepare(`
    SELECT edge.*, proposal.review_state AS relation_review_state${learnedFields}
    FROM memory_edges AS edge
    ${APPLIED_RELATION_JOIN}
    ${learnedJoin}
    WHERE edge.agent_id = ? AND edge.${endpoint} = ? AND ${reportedStateEvidenceAvailable('edge')}
      AND (edge.provenance NOT IN ('${STRUCTURE_ASSOCIATION_PROVENANCE}', '${MEMORY_DISPUTE_PROVENANCE}') OR edge.weight > 0)
    ORDER BY edge.weight DESC, edge.updated_at DESC${edgeLimit}
  `);
  const outgoing = prepareEdges('from_memory_id'), incoming = prepareEdges('to_memory_id');
  const maximumDepth = Math.max(1, Number(options.maximumChainDepth));
  const maximumNodes = Math.max(1, Number(options.maximumConvergenceCandidates));
  const minimumScore = Math.max(0, Number(options.minimumChainPathScore));
  const minimumContribution = Math.max(0, Number(options.minimumActivationContribution));
  const primarySeedScore = Math.max(0.0001, Number(seeds[0]?.score) || 1);
  const contributions = new Map();
  const seedValues = seeds.map((candidate, index) => ({
    id: candidate.node.id,
    node: candidate.node,
    score: index === 0
      ? 1
      : Math.max(0.45, Math.min(1, (Number(candidate.score) || 0) / primarySeedScore)),
    depth: 0,
    path: [],
    seedId: candidate.node.id,
  }));
  const queue = [];
  for (const seed of seedValues) {
    if (!contributions.has(seed.id)) contributions.set(seed.id, new Map());
    contributions.get(seed.id).set(seed.seedId, seed);
    if (!isProvisionalNode(seed.node) && seed.node.kind !== 'utterance') queue.push(seed);
  }
  const traversalCache = new Map(), lookedUp = new Set();
  const readNode = id => {
    if (eligibleMemoryIds && !eligibleMemoryIds.has(id)) return null;
    lookedUp.add(id);
    const node = reader.get(id);
    return node?.status === 'deleted' ? null : node;
  };
  let processedStates = 0;
  while (queue.length && processedStates < maximumWork) {
    queue.sort((left, right) => right.score - left.score);
    const current = queue.shift();
    processedStates += 1;
    if (current.depth >= maximumDepth) continue;
    let view = traversalCache.get(current.id);
    if (!view) {
      const parameters = useLearnedUtility ? [relationView, agentId, current.id] : [agentId, current.id];
      const edges = [
        ...outgoing.all(...parameters),
        ...incoming.all(...parameters),
      ].filter((edge) => (relationUtility(edge.relation, relationView) > 0
        && revisionEvidenceAvailable(edge)
        && (!Object.hasOwn(MEMORY_EXPLANATORY_RELATIONS, edge.relation) || ['pending', 'accepted'].includes(edge.relation_review_state)))
        || (edge.relation === 'supported_by' && edge.from_memory_id === current.id));
      const neighbor = edge => edge.from_memory_id === current.id ? edge.to_memory_id : edge.from_memory_id;
      eligibleMemoryIds?.prefetch?.(edges.map(neighbor));
      const traversable = edges
        .map((edge) => {
          const neighborId = neighbor(edge);
          const node = readNode(neighborId) || (edge.relation === 'supported_by' && anchorIds?.has(current.id)
            ? readAnchorQuotation(neighborId, current.node) : null);
          if (!nodeAllowedForTraversal(node)) return null;
          if (edge.provenance === STRUCTURE_ASSOCIATION_PROVENANCE && (current.node.status !== 'active'
            || node.status !== 'active' || !memoryWorldsCompatible(current.node, node, { allowRealSpaces: true }))) return null;

          const propagation = traversalPropagationPolicy(edge, current.id, relationView);
          const learned = propagation === "mandatory" || (edge.relation === 'supported_by') ? null : edgeRelationUtilityAdjustment(
            edge.learned_utility_value === null || edge.learned_utility_value === undefined
              ? null
              : {
                value: edge.learned_utility_value,
                policy_version: edge.learned_utility_policy_version,
                last_observation_window_id: edge.learned_utility_window_id,
                last_applied_at: edge.learned_utility_applied_at,
              },
            plasticityPolicy,
          );
          return {
            edge,
            neighborId,
            node,
            propagationPolicy: propagation,
            learned,
            strength: edge.relation === 'supported_by'
              ? Math.max(0, Number(edge.weight)) * Math.max(0, Number(edge.confidence))
              : edgeTraversalStrength(edge, relationView, learned?.multiplier ?? 1),
          };
        })
        .filter((value) => Boolean(value?.node));
      const fanout = fanoutFactors(
        traversable.filter(value => value.edge.relation !== 'supported_by'),
        options.fanoutSuppressionExponent,
        relationView,
        current.id,
      );
      view = { traversable, fanout };
      traversalCache.set(current.id, view);
    }
    const { traversable, fanout } = view;
    for (const traversal of traversable) {
      const { edge, neighborId, node } = traversal;
      const directEvidence = edge.relation === 'supported_by';
      const fanoutFactor = directEvidence ? 1 : fanout.factors.get(edge.id) || 0;
      const score = current.score
        * traversal.strength
        * fanoutFactor
        * 0.82;
      if (score < minimumContribution) continue;
      if (!contributions.has(neighborId)) contributions.set(neighborId, new Map());
      const previous = contributions.get(neighborId).get(current.seedId);
      if (score <= (previous?.score || 0)) continue;
      const value = {
        id: neighborId,
        node,
        score,
        depth: current.depth + 1,
        seedId: current.seedId,
        path: [...current.path, {
          edgeId: edge.id,
          relation: edge.relation,
          fromMemoryId: edge.from_memory_id,
          toMemoryId: edge.to_memory_id,
          weight: Number(edge.weight),
          confidence: Number(edge.confidence),
          relationView,
          relationUtility: edge.relation === 'supported_by' ? 1 : relationUtility(edge.relation, relationView),
          learnedRelationUtility: traversal.learned ? {
            value: traversal.learned.value,
            policyVersion: traversal.learned.policyVersion,
            configurationVersion: traversal.learned.configurationVersion,
            multiplier: traversal.learned.multiplier,
          } : null,
          appliedRelationUtility: (edge.relation === 'supported_by' ? 1 : relationUtility(edge.relation, relationView))
            * (traversal.learned?.multiplier ?? 1),
          propagationPolicy: directEvidence ? 'direct-evidence' : fanout.policies.get(edge.id),
          traversalFromMemoryId: current.id,
          traversalToMemoryId: neighborId,
          chronologyDirection: "not-applicable",
          fanout: fanout.budgetedFanout,
          fanoutFactor,
        }],
      };
      contributions.get(neighborId).set(current.seedId, value);
      // Sources are terminal evidence. Adjacent dialogue is resolved as an
      // exchange by context selection, never as arbitrary graph propagation.
      if (node.kind !== 'utterance') queue.push(value);
    }
  }
  const aggregated = [...contributions.entries()].map(([id, bySeed]) => {
    const values = [...bySeed.values()];
    const activation = 1 - values.reduce(
      (remaining, value) => remaining * (1 - Math.max(0, Math.min(1, value.score))),
      1,
    );
    const best = values.sort((left, right) => right.score - left.score)[0];
    return {
      id,
      node: best.node,
      activation,
      sourceCount: bySeed.size,
      best,
      contributions: [...bySeed.values()]
        .sort((left, right) => right.score - left.score)
        .map((value) => ({ seedMemoryId: value.seedId, score: value.score })),
    };
  });
  const seedIds = new Set(seedValues.map((seed) => seed.id));
  const selectedSeeds = seedValues
    .map((seed) => aggregated.find((value) => value.id === seed.id))
    .filter(Boolean);
  const related = aggregated
    .filter((value) => !seedIds.has(value.id) && value.activation >= minimumScore)
    .sort((left, right) => (
      right.activation - left.activation
      || right.sourceCount - left.sourceCount
      || right.node.importance - left.node.importance
    ));
  const values = [...selectedSeeds, ...related].sort((left, right) => right.activation - left.activation).slice(0, maximumNodes);
  const nodeLookupCount = lookedUp.size;
  const roots = [...new Map([...seedValues, ...values].map(value => [value.id, value])).values()];
  const revisions = findMemoryRevisions({ database, agentId, roots, readNode, revisionEvidenceAvailable, maximumWork,
    excludedMemoryIds: new Set(Array.isArray(options.excludedMemoryIds) ? options.excludedMemoryIds : []),
    minimumStrength: minimumContribution });
  reader.hydrate([...values, ...revisions.values()].map(value => value.node));

  return {
    revisions,
    nodes: values.map((value) => value.node),
    candidates: values.map(value => ({
      node: value.node,
      score: value.best.score * primarySeedScore,
      admission: 'graph-linked',
    })),
    paths: values.filter((value) => value.best.path.length).map((value) => ({
      memoryId: value.id,
      score: value.activation,
      sourceCount: value.sourceCount,
      seedContributions: value.contributions,
      edges: value.best.path,
    })),
    activation: {
      relationView,
      seedMemoryIds: seedValues.map((seed) => seed.id),
      processedStates,
      edgeLookupCount: traversalCache.size * 2,
      nodeLookupCount,
      truncated: queue.length > 0,
      selected: values.map((value) => ({
        memoryId: value.id,
        activation: value.activation,
        sourceCount: value.sourceCount,
      })),
      plasticity: {
        ...appliedPlasticityAudit(plasticityPolicy),
        adjustedEdgeTraversalCount: [...new Set(values
          .flatMap((value) => value.best.path)
          .filter((step) => step.learnedRelationUtility)
          .map((step) => step.edgeId))].length,
      },
    },
  };
}

export function selectConvergedSeeds({
  database,
  agentId,
  candidates,
  eligibleMemoryIds = null,
  revisionEvidenceAvailable = () => true,
  options,
}) {
  const pool = candidates.filter(candidate => (!eligibleMemoryIds || eligibleMemoryIds.has(candidate.node.id))
    && (!isProvisionalNode(candidate.node) || candidate.node.metadata?.epistemicStatus === 'reported_state'));
  const primaryCandidate = pool.find(candidate => candidate.admission !== 'convergence-only');
  const disabled = { enabled: false, candidates: primaryCandidate ? [primaryCandidate] : [], connections: [] };
  // Discovery is bounded independently from the final context budget.
  const maximumSeeds = Math.max(1, normalizedEvidenceLimit(options.maximumCandidates, 20),
    pool.filter(candidate => candidate.continuationAnchor).length);
  if (!primaryCandidate || maximumSeeds <= 1) return disabled;
  const eligible = pool.filter(candidate => candidate.node.id !== primaryCandidate.node.id);
  if (!eligible.length) return disabled;
  const ids = pool.map((candidate) => candidate.node.id);
  const relationPlaceholders = CONVERGENCE_RELATIONS.map(() => "?").join(", ");
  const explanations = Object.keys(MEMORY_EXPLANATORY_RELATIONS);
  const edges = database.prepare(`
    WITH seed_ids AS (SELECT value FROM json_each(?))
    SELECT edge.* FROM memory_edges edge
    ${APPLIED_RELATION_JOIN}
    WHERE edge.agent_id = ? AND ${reportedStateEvidenceAvailable('edge')}
      AND edge.relation IN (${relationPlaceholders})
      AND (edge.from_memory_id IN (SELECT value FROM seed_ids) OR edge.to_memory_id IN (SELECT value FROM seed_ids))
      AND (edge.relation NOT IN (${explanations.map(() => '?').join(',')})
        OR (proposal.review_state IN ('pending','accepted') AND edge.weight * edge.confidence >= ?))
  `).all(JSON.stringify(ids), agentId, ...CONVERGENCE_RELATIONS, ...explanations, minimumRelationStrength(options))
    .filter(edge => revisionEvidenceAvailable(edge));
  eligibleMemoryIds?.prefetch?.(edges.flatMap(edge => [edge.from_memory_id, edge.to_memory_id]));
  const neighbors = new Map(ids.map((id) => [id, new Map()]));
  for (const edge of edges) {
    if (eligibleMemoryIds && (!eligibleMemoryIds.has(edge.from_memory_id) || !eligibleMemoryIds.has(edge.to_memory_id))) continue;
    if (neighbors.has(edge.from_memory_id)) {
      neighbors.get(edge.from_memory_id).set(edge.to_memory_id, edge);
    }
    if (neighbors.has(edge.to_memory_id)) {
      neighbors.get(edge.to_memory_id).set(edge.from_memory_id, edge);
    }
  }
  const selected = [primaryCandidate];
  const connections = [];
  for (const candidate of eligible) {
    if (selected.length >= maximumSeeds) break;
    let connection = null;
    for (const current of selected) {
      const direct = neighbors.get(current.node.id)?.get(candidate.node.id);
      if (direct) {
        connection = {
          fromMemoryId: current.node.id,
          toMemoryId: candidate.node.id,
          relation: direct.relation,
          viaMemoryId: "",
        };
        break;
      }
      const leftNeighbors = neighbors.get(current.node.id) || new Map();
      const rightNeighbors = neighbors.get(candidate.node.id) || new Map();
      const shared = [...leftNeighbors.keys()].find((id) => rightNeighbors.has(id));
      if (shared) {
        connection = {
          fromMemoryId: current.node.id,
          toMemoryId: candidate.node.id,
          relation: "converges_via",
          viaMemoryId: shared,
        };
        break;
      }
    }
    // Directly admitted matches share the same budget regardless of kind.
    // Weak text-only clues still need a graph relation to a selected match.
    if (!connection && candidate.admission === "convergence-only") continue;
    selected.push(candidate);
    if (connection) connections.push(connection);
  }
  return selected.length > 1
    ? { enabled: true, candidates: selected, connections }
    : disabled;
}
