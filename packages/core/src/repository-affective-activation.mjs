import { randomUUID } from "node:crypto";
import { readReportedStateDraft } from './reported-state-evidence-review.mjs';
import { memoryWorldScope } from "./ontology.mjs";
import {
  clean,
  nowIso,
  cleanStringList,
} from './repository-shared.mjs';

function normalizeAffectiveActivationDecision(row) {
  if (!row) return null;
  return {
    ...row,
    memoryId: clean(row.memory_id),
    policyVersion: clean(row.policy_version),
    enabled: Boolean(row.enabled),
  };
}

export const affectiveActivationMethods = {
  recordAffectiveActivationDecision({
    id = "",
    agentId,
    memoryId,
    enabled,
    policyVersion,
    actor,
    reason,
    createdAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedMemoryId = clean(memoryId);
    const normalizedPolicyVersion = clean(policyVersion);
    const normalizedActor = clean(actor);
    const normalizedReason = clean(reason);
    if (!normalizedAgentId || !normalizedMemoryId || !normalizedPolicyVersion
      || !normalizedActor || !normalizedReason || typeof enabled !== "boolean") {
      throw new Error("Affective activation decision requires memory, enabled, policy, actor, and reason.");
    }
    const memory = this.getMemory(normalizedMemoryId);
    if (!memory || memory.agent_id !== normalizedAgentId
      || memory.state_family !== "affective_association"
      || !["reported", "established"].includes(memory.representation_layer)) {
      throw new Error("Affective activation decision requires an affective state for the same Agent.");
    }
    if (enabled) {
      const claim = readReportedStateDraft(memory).affectiveClaim;
      if (memory.status !== "active" || memory.temporal_state !== "current"
        || (!clean(claim?.trigger?.key) && claim?.trigger?.role !== 'world') || !clean(claim?.trigger?.label)
        || !clean(claim?.emotion?.label)
        || !["positive", "negative", "mixed", "neutral"].includes(clean(claim?.emotion?.valence))
        || !["low", "medium", "high"].includes(clean(claim?.emotion?.intensity))) {
        throw new Error("Only a current structured affective state can be enabled for activation.");
      }
      const current = this.getCurrentCanonicalMemory({
      ...memoryWorldScope(memory),
        agentId: normalizedAgentId,
        subjectRole: memory.subject_role,
        subjectKey: memory.subject_key,
        canonicalKey: memory.canonical_key,
        representationLayer: memory.representation_layer,
        stateFamily: "affective_association",
        stateScopeKey: memory.state_scope_key,
      });
      if (current?.id !== memory.id) {
        throw new Error("Only the current affective state can be enabled for activation.");
      }
    }
    const timestamp = new Date(clean(createdAt));
    if (!Number.isFinite(timestamp.getTime())) {
      throw new Error("Affective activation decision createdAt is invalid.");
    }
    const decisionId = clean(id) || `affective-activation-${randomUUID()}`;
    this.database.prepare(`
      INSERT INTO memory_affective_activation_decisions (
        id, memory_id, agent_id, enabled, policy_version, actor, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      decisionId,
      normalizedMemoryId,
      normalizedAgentId,
      enabled ? 1 : 0,
      normalizedPolicyVersion,
      normalizedActor,
      normalizedReason,
      timestamp.toISOString(),
    );
    return normalizeAffectiveActivationDecision(this.database.prepare(`
      SELECT * FROM memory_affective_activation_decisions
      WHERE agent_id = ? AND id = ?
    `).get(normalizedAgentId, decisionId));
  },

  listAffectiveActivationDecisions(agentId, { memoryId = "", limit = 100 } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listAffectiveActivationDecisions requires agentId.");
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (clean(memoryId)) {
      clauses.push("memory_id = ?");
      parameters.push(clean(memoryId));
    }
    return this.database.prepare(`
      SELECT * FROM memory_affective_activation_decisions
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(
      ...parameters,
      Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100))),
    ).map(normalizeAffectiveActivationDecision);
  },

  listEnabledAffectiveActivations(agentId, {
    policyVersions = [],
    representationLayers = [],
    subjectRole = "",
    subjectKey = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listEnabledAffectiveActivations requires agentId.");
    const policies = cleanStringList(policyVersions);
    const layers = cleanStringList(representationLayers);
    if (!policies.length || !layers.length) return [];
    if (layers.some((layer) => !["reported", "established"].includes(layer))) {
      throw new Error("Affective activation representation layer must be reported or established.");
    }
    const clauses = [
      "decision.agent_id = ?",
      "decision.enabled = 1",
      `decision.policy_version IN (${policies.map(() => "?").join(", ")})`,
      `memory.representation_layer IN (${layers.map(() => "?").join(", ")})`,
      "memory.state_family = 'affective_association'",
      "memory.status = 'active'",
      "memory.temporal_state = 'current'",
    ];
    const parameters = [normalizedAgentId, ...policies, ...layers];
    if (clean(subjectRole)) {
      clauses.push("memory.subject_role = ?");
      parameters.push(clean(subjectRole));
    }
    if (clean(subjectKey)) {
      clauses.push("memory.subject_key = ?");
      parameters.push(clean(subjectKey));
    }
    return this.database.prepare(`
      SELECT decision.id AS decision_id
      FROM memory_affective_activation_decisions AS decision
      JOIN memory_nodes AS memory
        ON memory.id = decision.memory_id AND memory.agent_id = decision.agent_id
      WHERE ${clauses.join(" AND ")}
        AND NOT EXISTS (
          SELECT 1 FROM memory_affective_activation_decisions AS newer
          WHERE newer.agent_id = decision.agent_id
            AND newer.memory_id = decision.memory_id
            AND (
              newer.created_at > decision.created_at
              OR (newer.created_at = decision.created_at AND newer.id > decision.id)
            )
        )
      ORDER BY decision.created_at DESC, decision.id DESC
    `).all(...parameters).map(({ decision_id: decisionId }) => {
      const decision = normalizeAffectiveActivationDecision(this.database.prepare(`
        SELECT * FROM memory_affective_activation_decisions
        WHERE agent_id = ? AND id = ?
      `).get(normalizedAgentId, decisionId));
      return { decision, memory: this.getMemory(decision.memoryId) };
    });
  },
};
