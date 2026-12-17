import { memoryWorldScope } from './ontology.mjs';
import { REPORTED_STATE_TERMINAL_PHASES } from './reported-state-policy.mjs';
import { currentDisputeAnchorSql, isCurrentStateVersion } from './memory-disputes.mjs';

const clean = value => String(value ?? '').trim();
const TERMINAL_PHASES = new Set(REPORTED_STATE_TERMINAL_PHASES);
export const STATE_REPRESENTATION_LAYERS = Object.freeze(['reported', 'established', 'inferred']);

export function isProvisionalMemory(node) {
  return node?.layer === "provisional"
    && node?.metadata?.provisional === true;
}

export function isStructuredStateMemory(node) {
  return !isProvisionalMemory(node)
    && Boolean(clean(node?.canonical_key))
    && !["", "not_applicable", "unspecified"].includes(clean(node?.state_family));
}

function reportedStateClosureReader(database, agentId, eligibleTransitions) {
  const reviews = new Map();
  return node => {
    if (node?.status !== "superseded" || node.representation_layer !== "reported" || !node.valid_to) return "";
    if (!TERMINAL_PHASES.has(node.state_phase)) return "";
    const transitionId = clean(node.metadata?.reportedStateTransitionId);
    if (transitionId && !eligibleTransitions.has(transitionId)) {
      if (!reviews.has(transitionId)) reviews.set(transitionId, database.prepare(
        `SELECT review_state FROM memory_reported_state_proposals WHERE agent_id = ? AND id = ?
          AND (review_state = 'accepted' OR (review_state = 'pending' AND result_memory_id = previous_memory_id))
          AND json_type(metadata_json, '$.reportedStateTransitionSuspended') IS NULL`,
      ).get(agentId, transitionId)?.review_state);
      if (!reviews.get(transitionId)) return "";
    }
    return node.state_phase;
  };
}

function stateSlot(primary, representationLayer = primary.representation_layer) {
  return { ...memoryWorldScope(primary), agentId: primary.agent_id, subjectRole: primary.subject_role,
    subjectKey: primary.subject_key, canonicalKey: primary.canonical_key, representationLayer,
    stateFamily: primary.state_family, stateScopeKey: primary.state_scope_key };
}

function sourceScopedPromotion(repository, primary, sourceView, allows) {
  if (!sourceView || primary.status !== 'superseded' || primary.state_family !== 'preference'
    || !['inferred', 'established'].includes(primary.representation_layer)) return null;
  const history = repository.listCanonicalStateHistory(stateSlot(primary, 'established'));
  const latest = history.find(node => node.status === 'active');
  if (!latest?.metadata?.automaticPreferencePromotionHash || sourceView.allows(latest)) return null;
  const owner = repository.getStatePromotionProposal(primary.agent_id, latest.metadata.statePromotionProposalId);
  const application = owner?.metadata?.preferencePromotionApplication;
  if (owner?.resultMemoryId !== latest.id || !['pending', 'accepted'].includes(owner.review_state)
    || !application || application.ended) return null;
  const versions = new Set(application.versions.map(item => item.memoryId));
  const visible = history.find(node => node.status === 'superseded' && versions.has(node.id) && allows(node));
  return visible?.id === primary.id ? null : visible;
}

function resolveCurrentState(repository, primary, { includeClosed = false, closurePhase = null } = {}) {
  if (
    !primary
    || primary.status === "active"
    || !clean(primary.canonical_key)
    || [
      "utterance",
      "event",
      "episode",
      "topic",
      "reflection",
      "topic_or_episode",
    ].includes(primary.kind)
  ) return null;
  const current = repository.getCurrentCanonicalMemory({
    ...stateSlot(primary),
    includePending: true,
    includeHistorical: includeClosed,
    includeDisputed: true,
  });
  const closed = Boolean(current && includeClosed && closurePhase?.(current));
  const pending = isProvisionalMemory(current) && current.status === "archived"
    && current.metadata?.epistemicStatus === "reported_state";
  if (current && (isCurrentStateVersion(current) || pending || closed)
    && (current.id !== primary.id || closed)) return current;
  if (primary.representation_layer !== "inferred") return null;
  const established = repository.getCurrentCanonicalMemory(stateSlot(primary, 'established'));
  if (!established || established.id === primary.id) return null;
  if (primary.state_family === 'preference' && established.metadata?.automaticPreferencePromotionHash) return established;
  const promotionEdge = repository.findEdge({
    agentId: primary.agent_id,
    fromMemoryId: established.id,
    toMemoryId: primary.id,
    relation: "established_from",
  });
  return promotionEdge ? established : null;
}

function currentRepresentationCompletion(repository, primary) {
  if (
    !primary
    || primary.status !== "active"
    || !clean(primary.canonical_key)
    || !clean(primary.subject_role)
    || !clean(primary.subject_key)
    || ["", "not_applicable", "unspecified"].includes(clean(primary.state_family))
    || ["", "not_applicable", "unspecified"].includes(clean(primary.state_scope_key))
    || !STATE_REPRESENTATION_LAYERS.includes(clean(primary.representation_layer))
  ) return null;
  const nodes = STATE_REPRESENTATION_LAYERS
    .map((representationLayer) => repository.getCurrentCanonicalMemory({
    ...memoryWorldScope(primary),
      agentId: primary.agent_id,
      subjectRole: primary.subject_role,
      subjectKey: primary.subject_key,
      canonicalKey: primary.canonical_key,
      representationLayer,
      stateFamily: primary.state_family,
      stateScopeKey: primary.state_scope_key,
      worldId: primary.world_id,
      worldFrame: primary.world_frame,
    }))
    .filter(Boolean);
  if (nodes.length < 2 || !nodes.some((node) => node.id === primary.id)) return null;
  return {
    mode: "parallel-current-representations",
    nodes,
  };
}

function stateScopeCompletion(database, primary, eligibleMemoryIds) {
  if (!isCurrentStateVersion(primary) || !eligibleMemoryIds.has(primary.id)) return null;
  const scopeKey = clean(primary.state_scope_key);
  if (scopeKey === "root") {
    const rows = database.prepare(`
      SELECT exception.*, edge.id AS scope_edge_id
      FROM memory_edges AS edge
      JOIN memory_nodes AS exception
        ON exception.agent_id = edge.agent_id AND exception.id = edge.from_memory_id
      WHERE edge.agent_id = ?
        AND edge.to_memory_id = ?
        AND edge.relation = 'scoped_exception_to'
        AND (exception.status = 'active' OR ${currentDisputeAnchorSql('exception')})
        AND exception.state_scope_key LIKE 'scope:%'
        AND exception.subject_role = ?
        AND exception.subject_key = ?
        AND exception.canonical_key = ?
        AND exception.representation_layer = ?
        AND exception.state_family = ?
        AND memory_worlds_compatible(exception.reality, exception.world_id, exception.world_frame, ?, ?, ?)
      ORDER BY COALESCE(
          exception.valid_from,
          exception.known_at,
          CASE WHEN COALESCE(json_extract(exception.metadata_json, '$.sourceTimeKnown'), 1) = 0 THEN '' ELSE exception.recorded_at END
        ) DESC,
        CASE WHEN COALESCE(json_extract(exception.metadata_json, '$.sourceTimeKnown'), 1) = 0 THEN '' ELSE exception.updated_at END DESC,
        exception.id ASC
    `).all(
      primary.agent_id,
      primary.id,
      primary.subject_role,
      primary.subject_key,
      primary.canonical_key,
      primary.representation_layer,
      primary.state_family,
      primary.reality,
      primary.world_id,
      primary.world_frame,
    ).filter((node) => eligibleMemoryIds.has(node.id));
    if (!rows.length) return null;
    return {
      mode: "root-with-exceptions",
      nodes: [primary, ...rows],
      edgeIds: rows.map((row) => row.scope_edge_id),
    };
  }
  if (!/^scope:[0-9a-f]{64}$/u.test(scopeKey)) return null;
  const root = database.prepare(`
    SELECT broad.*, edge.id AS scope_edge_id
    FROM memory_edges AS edge
    JOIN memory_nodes AS broad
      ON broad.agent_id = edge.agent_id AND broad.id = edge.to_memory_id
    WHERE edge.agent_id = ?
      AND edge.from_memory_id = ?
      AND edge.relation = 'scoped_exception_to'
      AND (broad.status = 'active' OR ${currentDisputeAnchorSql('broad')})
      AND broad.state_scope_key = 'root'
      AND broad.subject_role = ?
      AND broad.subject_key = ?
      AND broad.canonical_key = ?
      AND broad.representation_layer = ?
      AND broad.state_family = ?
      AND memory_worlds_compatible(broad.reality, broad.world_id, broad.world_frame, ?, ?, ?)
    ORDER BY broad.updated_at DESC, broad.id ASC
  `).all(
    primary.agent_id,
    primary.id,
    primary.subject_role,
    primary.subject_key,
    primary.canonical_key,
    primary.representation_layer,
    primary.state_family,
    primary.reality,
    primary.world_id,
    primary.world_frame,
  ).find((node) => eligibleMemoryIds.has(node.id));
  if (!root) return null;
  return {
    mode: "exception-with-root",
    nodes: [primary, root],
    edgeIds: [root.scope_edge_id],
  };
}

// State identity, review provenance and lifecycle are core read semantics.
// The caller supplies the eligible nodes from its fixed read snapshot.
export function createStateReadView({ repository, agentId, provisionalNodes = [], eligibleMemoryIds = null, sourceView = null }) {
  const eligible = eligibleMemoryIds || { has: () => true };
  const allows = node => Boolean(node && node.agent_id === agentId && eligible.has(node.id));
  const transitions = new Map(provisionalNodes.filter(allows)
    .filter(node => node.metadata?.reportedStateProposalId)
    .map(node => [node.metadata.reportedStateProposalId, node]));
  const closure = reportedStateClosureReader(repository.database, agentId, transitions);
  const closurePhase = node => allows(node) ? closure(node) : '';
  const currentById = new Map();
  const scopesById = new Map();
  return {
    closurePhase,
    current(primary, options = {}) {
      if (!allows(primary)) return null;
      const key = JSON.stringify([primary.id, Boolean(options.includeClosed)]);
      if (!currentById.has(key)) {
        let node;
        try { node = resolveCurrentState(repository, primary, { ...options, closurePhase }); }
        catch (error) {
          if (error.code !== 'EVENT_SOURCE_TASK_DEFERRED') throw error;
        }
        const transition = transitions.get((node || primary).metadata?.reportedStateTransitionId);
        currentById.set(key, allows(transition) ? transition : allows(node) ? node
          : sourceScopedPromotion(repository, primary, sourceView, allows) || null);
      }
      return currentById.get(key);
    },
    representations(primary) {
      if (!allows(primary)) return null;
      const result = currentRepresentationCompletion(repository, primary);
      if (!result) return null;
      const nodes = result.nodes.filter(allows);
      return nodes.length > 1 ? { ...result, nodes } : null;
    },
    scopes(primary) {
      if (!allows(primary)) return null;
      if (!scopesById.has(primary.id)) scopesById.set(primary.id, stateScopeCompletion(repository.database, primary, eligible));
      return scopesById.get(primary.id);
    },
  };
}
