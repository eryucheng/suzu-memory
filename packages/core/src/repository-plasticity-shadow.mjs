import { randomUUID } from "node:crypto";
import {
  clean,
  nowIso,
  json,
  parseJson,
  unitInterval,
  stableId,
  validTimestamp,
  normalizeTimeWindow,
} from './repository-shared.mjs';

function normalizePlasticityShadowChange(row) {
  if (!row) return null;
  return {
    ...row,
    blocked: Boolean(row.blocked),
    currentValue: Number(row.current_value),
    decayedValue: Number(row.decayed_value),
    positiveStep: Number(row.positive_step),
    negativeStep: Number(row.negative_step),
    proposedValue: Number(row.proposed_value),
    targetPolicyVersion: row.target_policy_version || "",
    baseState: {
      exists: Boolean(row.base_state_exists),
      value: row.base_state_value === null ? null : Number(row.base_state_value),
      policyVersion: row.base_state_policy_version || "",
      observationWindowId: row.base_state_observation_window_id || "",
      appliedAt: row.base_state_applied_at || null,
    },
    evidence: parseJson(row.evidence_json, {}),
  };
}

function normalizePlasticityShadowRun(row, changes = []) {
  if (!row) return null;
  return {
    ...row,
    candidateCount: Number(row.candidate_count),
    metadata: parseJson(row.metadata_json, {}),
    changes,
  };
}

export const plasticityShadowMethods = {
  getPlasticityShadowRun(agentId, runId) {
    const normalizedAgentId = clean(agentId);
    const normalizedRunId = clean(runId);
    if (!normalizedAgentId || !normalizedRunId) return null;
    const row = this.database.prepare(`
      SELECT * FROM memory_plasticity_shadow_runs
      WHERE agent_id = ? AND id = ?
    `).get(normalizedAgentId, normalizedRunId);
    if (!row) return null;
    const changes = this.database.prepare(`
      SELECT * FROM memory_plasticity_shadow_changes
      WHERE agent_id = ? AND run_id = ?
      ORDER BY target_type ASC, target_id ASC, intent_view ASC
    `).all(normalizedAgentId, normalizedRunId).map(normalizePlasticityShadowChange);
    return normalizePlasticityShadowRun(row, changes);
  },

  listPlasticityShadowRuns(agentId, { limit = 50, offset = 0 } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listPlasticityShadowRuns requires agentId.");
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 50)));
    const skip = Math.max(0, Math.trunc(Number(offset) || 0));
    return this.database.prepare(`
      SELECT * FROM memory_plasticity_shadow_runs
      WHERE agent_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(normalizedAgentId, maximum, skip)
      .map((row) => normalizePlasticityShadowRun(row));
  },

  recordPlasticityShadowRun({
    id = "",
    agentId,
    policyVersion,
    observationWindowId,
    windowStart,
    windowEnd,
    inputHash,
    changes = [],
    metadata = {},
    createdAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedPolicyVersion = clean(policyVersion);
    const normalizedWindowId = clean(observationWindowId);
    const normalizedInputHash = clean(inputHash).toLowerCase();
    const window = normalizeTimeWindow(windowStart, windowEnd);
    if (!normalizedAgentId || !normalizedPolicyVersion || !normalizedWindowId) {
      throw new Error("Plasticity shadow run requires agentId, policyVersion, and observationWindowId.");
    }
    if (!window.start || !window.end) {
      throw new Error("Plasticity shadow run requires a complete observation window.");
    }
    if (!/^[a-f0-9]{64}$/u.test(normalizedInputHash)) {
      throw new Error("Plasticity shadow run requires a SHA-256 inputHash.");
    }
    if (!Array.isArray(changes)) throw new Error("Plasticity shadow changes must be an array.");
    const existing = this.database.prepare(`
      SELECT * FROM memory_plasticity_shadow_runs
      WHERE agent_id = ? AND policy_version = ? AND observation_window_id = ?
    `).get(normalizedAgentId, normalizedPolicyVersion, normalizedWindowId);
    if (existing) {
      if (existing.input_hash !== normalizedInputHash
        || existing.window_start !== window.start
        || existing.window_end !== window.end) {
        throw new Error("Plasticity observation window was already recorded with different input.");
      }
      return {
        ...this.getPlasticityShadowRun(normalizedAgentId, existing.id),
        wasInserted: false,
      };
    }
    const allowedDirections = new Set(["increase", "decrease", "hold"]);
    const preparedChanges = changes.map((change, index) => {
      const targetType = clean(change?.targetType);
      const targetId = clean(change?.targetId);
      const learningTarget = clean(change?.learningTarget);
      const intentView = clean(change?.intentView);
      const evidenceClass = clean(change?.evidenceClass);
      const evidenceTier = clean(change?.evidenceTier);
      const candidateDirection = clean(change?.candidateDirection);
      const targetPolicyVersion = clean(change?.targetPolicyVersion);
      const baseState = change?.baseState && typeof change.baseState === "object"
        && !Array.isArray(change.baseState) ? change.baseState : {};
      const baseStateExists = Boolean(baseState.exists);
      const baseStateAppliedAt = clean(baseState.appliedAt);
      if (!["memory", "edge"].includes(targetType) || !targetId) {
        throw new Error(`Plasticity shadow change ${index} has an invalid target.`);
      }
      if (!["accessibility", "relation-utility", "manual-review"].includes(learningTarget)) {
        throw new Error(`Plasticity shadow change ${index} has an invalid learning target.`);
      }
      if ((targetType === "memory" && intentView)
        || (targetType === "edge" && !intentView)) {
        throw new Error(`Plasticity shadow change ${index} has an invalid intent view.`);
      }
      if (!evidenceClass || !evidenceTier || !allowedDirections.has(candidateDirection)) {
        throw new Error(`Plasticity shadow change ${index} has incomplete evidence classification.`);
      }
      if (!targetPolicyVersion) {
        throw new Error(`Plasticity shadow change ${index} requires targetPolicyVersion.`);
      }
      if (baseStateAppliedAt && !validTimestamp(baseStateAppliedAt)) {
        throw new Error(`Plasticity shadow change ${index} has an invalid base state timestamp.`);
      }
      const targetExists = targetType === "memory"
        ? this.database.prepare(`
          SELECT 1 FROM memory_nodes WHERE agent_id = ? AND id = ?
        `).get(normalizedAgentId, targetId)
        : this.database.prepare(`
          SELECT 1 FROM memory_edges WHERE agent_id = ? AND id = ?
        `).get(normalizedAgentId, targetId);
      if (!targetExists) {
        throw new Error(`Plasticity shadow change ${index} target is not owned by this Agent.`);
      }
      return {
        id: stableId(
          "plasticity-change",
          normalizedAgentId,
          normalizedPolicyVersion,
          normalizedWindowId,
          targetType,
          targetId,
          learningTarget,
          intentView,
        ),
        targetType,
        targetId,
        learningTarget,
        intentView,
        evidenceClass,
        evidenceTier,
        candidateDirection,
        targetPolicyVersion,
        baseState: {
          exists: baseStateExists,
          value: baseStateExists
            ? unitInterval(baseState.value, `changes[${index}].baseState.value`)
            : null,
          policyVersion: baseStateExists ? clean(baseState.policyVersion) : "",
          observationWindowId: baseStateExists ? clean(baseState.observationWindowId) : "",
          appliedAt: baseStateExists && baseStateAppliedAt
            ? new Date(baseStateAppliedAt).toISOString()
            : null,
        },
        currentValue: unitInterval(change.currentValue, `changes[${index}].currentValue`),
        decayedValue: unitInterval(change.decayedValue, `changes[${index}].decayedValue`),
        positiveStep: unitInterval(change.positiveStep, `changes[${index}].positiveStep`),
        negativeStep: unitInterval(change.negativeStep, `changes[${index}].negativeStep`),
        proposedValue: unitInterval(change.proposedValue, `changes[${index}].proposedValue`),
        blocked: Boolean(change.blocked),
        blockReason: clean(change.blockReason),
        evidence: change.evidence && typeof change.evidence === "object"
          && !Array.isArray(change.evidence) ? change.evidence : {},
      };
    });
    const runId = clean(id) || `plasticity-shadow-${randomUUID()}`;
    const timestamp = clean(createdAt) || nowIso();
    if (!validTimestamp(timestamp)) throw new Error("Plasticity shadow createdAt is invalid.");
    const normalizedCreatedAt = new Date(timestamp).toISOString();
    if (normalizedCreatedAt < window.end) {
      throw new Error("Plasticity shadow observation window has not closed yet.");
    }
    return this.transaction(() => {
      this.database.prepare(`
        INSERT INTO memory_plasticity_shadow_runs (
          id, agent_id, policy_version, observation_window_id,
          window_start, window_end, input_hash, candidate_count,
          metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        runId,
        normalizedAgentId,
        normalizedPolicyVersion,
        normalizedWindowId,
        window.start,
        window.end,
        normalizedInputHash,
        preparedChanges.length,
        json(metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {}, {}),
        normalizedCreatedAt,
      );
      const insertChange = this.database.prepare(`
        INSERT INTO memory_plasticity_shadow_changes (
          id, run_id, agent_id, target_type, target_id, learning_target,
          intent_view, evidence_class, evidence_tier, candidate_direction,
          current_value, decayed_value, positive_step, negative_step,
          proposed_value, blocked, block_reason, evidence_json, created_at,
          target_policy_version, base_state_exists, base_state_policy_version,
          base_state_observation_window_id, base_state_applied_at, base_state_value
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const change of preparedChanges) {
        insertChange.run(
          change.id,
          runId,
          normalizedAgentId,
          change.targetType,
          change.targetId,
          change.learningTarget,
          change.intentView,
          change.evidenceClass,
          change.evidenceTier,
          change.candidateDirection,
          change.currentValue,
          change.decayedValue,
          change.positiveStep,
          change.negativeStep,
          change.proposedValue,
          change.blocked ? 1 : 0,
          change.blockReason,
          json(change.evidence, {}),
          normalizedCreatedAt,
          change.targetPolicyVersion,
          change.baseState.exists ? 1 : 0,
          change.baseState.policyVersion,
          change.baseState.observationWindowId,
          change.baseState.appliedAt,
          change.baseState.value,
        );
      }
      return {
        ...this.getPlasticityShadowRun(normalizedAgentId, runId),
        wasInserted: true,
      };
    });
  },
};
