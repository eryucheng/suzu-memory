import {
  clean,
  cleanStringList,
  normalizeRecallReactivationState,
} from './repository-shared.mjs';

function normalizeAccessibilityState(row) {
  if (!row) return null;
  return {
    ...row,
    value: Number(row.value),
  };
}

function normalizeConsolidationState(row) {
  if (!row) return null;
  return {
    ...row,
    value: Number(row.value),
  };
}

function normalizeContextUtilityState(row) {
  if (!row) return null;
  return {
    ...row,
    value: Number(row.value),
  };
}

function normalizeEdgeRelationUtilityState(row) {
  if (!row) return null;
  return {
    ...row,
    value: Number(row.value),
  };
}

export const learningStateMethods = {
  getMemoryAccessibilityState(agentId, memoryId) {
    return normalizeAccessibilityState(this.database.prepare(`
      SELECT * FROM memory_accessibility_state
      WHERE agent_id = ? AND memory_id = ?
    `).get(clean(agentId), clean(memoryId)));
  },

  getMemoryRecallReactivationState(agentId, memoryId) {
    return normalizeRecallReactivationState(this.database.prepare(`
      SELECT * FROM memory_recall_reactivation_state
      WHERE agent_id = ? AND memory_id = ?
    `).get(clean(agentId), clean(memoryId)));
  },

  listMemoryRecallReactivationStates(agentId, { policyVersions = [] } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) {
      throw new Error("listMemoryRecallReactivationStates requires agentId.");
    }
    const versions = cleanStringList(policyVersions);
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (versions.length) {
      clauses.push(`policy_version IN (${versions.map(() => "?").join(", ")})`);
      parameters.push(...versions);
    }
    return this.database.prepare(`
      SELECT * FROM memory_recall_reactivation_state
      WHERE ${clauses.join(" AND ")}
      ORDER BY memory_id ASC
    `).all(...parameters).map(normalizeRecallReactivationState);
  },

  getMemoryConsolidationState(agentId, memoryId) {
    return normalizeConsolidationState(this.database.prepare(`
      SELECT * FROM memory_consolidation_state
      WHERE agent_id = ? AND memory_id = ?
    `).get(clean(agentId), clean(memoryId)));
  },

  listMemoryConsolidationStates(agentId, { policyVersions = [] } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listMemoryConsolidationStates requires agentId.");
    const versions = cleanStringList(policyVersions);
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (versions.length) {
      clauses.push(`policy_version IN (${versions.map(() => "?").join(", ")})`);
      parameters.push(...versions);
    }
    return this.database.prepare(`
      SELECT * FROM memory_consolidation_state
      WHERE ${clauses.join(" AND ")}
      ORDER BY memory_id ASC
    `).all(...parameters).map(normalizeConsolidationState);
  },

  getMemoryContextUtilityState(agentId, memoryId, contextKey) {
    return normalizeContextUtilityState(this.database.prepare(`
      SELECT * FROM memory_context_utility_state
      WHERE agent_id = ? AND memory_id = ? AND context_key = ?
    `).get(clean(agentId), clean(memoryId), clean(contextKey)));
  },

  listMemoryContextUtilityStates(agentId, { contextKeys = [], policyVersions = [] } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listMemoryContextUtilityStates requires agentId.");
    const keys = cleanStringList(contextKeys);
    const versions = cleanStringList(policyVersions);
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (keys.length) {
      clauses.push(`context_key IN (${keys.map(() => "?").join(", ")})`);
      parameters.push(...keys);
    }
    if (versions.length) {
      clauses.push(`policy_version IN (${versions.map(() => "?").join(", ")})`);
      parameters.push(...versions);
    }
    return this.database.prepare(`
      SELECT * FROM memory_context_utility_state
      WHERE ${clauses.join(" AND ")}
      ORDER BY memory_id ASC, context_key ASC
    `).all(...parameters).map(normalizeContextUtilityState);
  },

  listMemoryAccessibilityStates(agentId, { policyVersions = [] } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listMemoryAccessibilityStates requires agentId.");
    const versions = cleanStringList(policyVersions);
    if (!versions.length) return [];
    return this.database.prepare(`
      SELECT * FROM memory_accessibility_state
      WHERE agent_id = ? AND policy_version IN (${versions.map(() => "?").join(", ")})
      ORDER BY memory_id ASC
    `).all(normalizedAgentId, ...versions).map(normalizeAccessibilityState);
  },

  getEdgeRelationUtilityState(agentId, edgeId, intentView) {
    return normalizeEdgeRelationUtilityState(this.database.prepare(`
      SELECT * FROM memory_edge_relation_utility_state
      WHERE agent_id = ? AND edge_id = ? AND intent_view = ?
    `).get(clean(agentId), clean(edgeId), clean(intentView)));
  },
};
