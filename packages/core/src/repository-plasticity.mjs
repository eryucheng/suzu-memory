import {
  clean,
  nowIso,
  stableId,
  validTimestamp,
  sameNumericValue,
} from './repository-shared.mjs';
import { plasticityShadowMethods } from './repository-plasticity-shadow.mjs';

function normalizePlasticityApplicationChange(row) {
  if (!row) return null;
  return {
    ...row,
    previousExists: Boolean(row.previous_exists),
    previousValue: row.previous_value === null ? null : Number(row.previous_value),
    appliedValue: Number(row.applied_value),
  };
}

function normalizePlasticityApplication(row, changes = []) {
  if (!row) return null;
  return {
    ...row,
    appliedCount: Number(row.applied_count),
    skippedCount: Number(row.skipped_count),
    changes,
  };
}

export const plasticityMethods = {
  ...plasticityShadowMethods,

  getPlasticityApplication(agentId, applicationId) {
    const normalizedAgentId = clean(agentId);
    const normalizedApplicationId = clean(applicationId);
    if (!normalizedAgentId || !normalizedApplicationId) return null;
    const row = this.database.prepare(`
      SELECT * FROM memory_plasticity_applications
      WHERE agent_id = ? AND id = ?
    `).get(normalizedAgentId, normalizedApplicationId);
    if (!row) return null;
    const changes = this.database.prepare(`
      SELECT * FROM memory_plasticity_application_changes
      WHERE agent_id = ? AND application_id = ?
      ORDER BY target_type ASC, target_id ASC, intent_view ASC
    `).all(normalizedAgentId, normalizedApplicationId)
      .map(normalizePlasticityApplicationChange);
    return normalizePlasticityApplication(row, changes);
  },

  listPlasticityApplications(agentId, { limit = 50, offset = 0 } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listPlasticityApplications requires agentId.");
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 50)));
    const skip = Math.max(0, Math.trunc(Number(offset) || 0));
    return this.database.prepare(`
      SELECT * FROM memory_plasticity_applications
      WHERE agent_id = ?
      ORDER BY applied_at DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(normalizedAgentId, maximum, skip)
      .map((row) => normalizePlasticityApplication(row));
  },

  applyPlasticityShadowRun({
    agentId,
    runId,
    expectedInputHash,
    actor,
    reason = "",
    appliedAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedRunId = clean(runId);
    const normalizedInputHash = clean(expectedInputHash).toLowerCase();
    const normalizedActor = clean(actor);
    if (!normalizedAgentId || !normalizedRunId || !normalizedActor) {
      throw new Error("Applying plasticity requires agentId, runId, and an explicit actor.");
    }
    if (!/^[a-f0-9]{64}$/u.test(normalizedInputHash)) {
      throw new Error("Applying plasticity requires the expected SHA-256 input hash.");
    }
    const run = this.getPlasticityShadowRun(normalizedAgentId, normalizedRunId);
    if (!run) throw new Error("Plasticity shadow run does not exist for this Agent.");
    if (run.input_hash !== normalizedInputHash) {
      throw new Error("Plasticity shadow input hash does not match the explicit approval.");
    }
    const existing = this.database.prepare(`
      SELECT * FROM memory_plasticity_applications
      WHERE agent_id = ? AND run_id = ?
    `).get(normalizedAgentId, normalizedRunId);
    if (existing) {
      if (existing.input_hash !== normalizedInputHash) {
        throw new Error("Plasticity application exists with a different input hash.");
      }
      if (existing.status === "rolled_back") {
        throw new Error("A rolled-back plasticity run cannot be silently reapplied.");
      }
      return {
        ...this.getPlasticityApplication(normalizedAgentId, existing.id),
        wasApplied: false,
      };
    }
    const timestamp = clean(appliedAt) || nowIso();
    if (!validTimestamp(timestamp)) throw new Error("Plasticity appliedAt is invalid.");
    const normalizedAppliedAt = new Date(timestamp).toISOString();
    if (normalizedAppliedAt < run.window_end) {
      throw new Error("Plasticity cannot be applied before its observation window closes.");
    }
    const applicable = run.changes.filter((change) => (
      !change.blocked
      && ((change.target_type === "memory" && change.learning_target === "accessibility")
        || (change.target_type === "edge" && change.learning_target === "relation-utility"))
    ));
    if (!applicable.length) {
      throw new Error("Plasticity shadow run has no unblocked state changes to apply.");
    }
    const applicationId = stableId(
      "plasticity-application",
      normalizedAgentId,
      normalizedRunId,
      normalizedInputHash,
    );
    return this.transaction(() => {
      const snapshots = applicable.map((change, index) => {
        if (!change.targetPolicyVersion) {
          throw new Error(`Plasticity change ${index} has no target policy version.`);
        }
        const state = change.target_type === "memory"
          ? this.getMemoryAccessibilityState(normalizedAgentId, change.target_id)
          : this.getEdgeRelationUtilityState(
            normalizedAgentId,
            change.target_id,
            change.intent_view,
          );
        const expected = change.baseState || { exists: false, value: null };
        if (Boolean(state) !== Boolean(expected.exists)) {
          throw new Error(`Plasticity target ${change.target_id} changed after shadow evaluation.`);
        }
        if (state) {
          const actualAppliedAt = state.last_applied_at || null;
          if (!sameNumericValue(state.value, expected.value)
            || state.policy_version !== expected.policyVersion
            || state.last_observation_window_id !== expected.observationWindowId
            || actualAppliedAt !== expected.appliedAt) {
            throw new Error(`Plasticity target ${change.target_id} changed after shadow evaluation.`);
          }
        }
        const target = change.target_type === "memory"
          ? this.database.prepare(`
            SELECT status FROM memory_nodes WHERE agent_id = ? AND id = ?
          `).get(normalizedAgentId, change.target_id)
          : this.database.prepare(`
            SELECT 1 AS exists_flag FROM memory_edges WHERE agent_id = ? AND id = ?
          `).get(normalizedAgentId, change.target_id);
        if (!target || (change.target_type === "memory" && target.status !== "active")) {
          throw new Error(`Plasticity target ${change.target_id} is no longer active.`);
        }
        return { change, state };
      });
      this.database.prepare(`
        INSERT INTO memory_plasticity_applications (
          id, run_id, agent_id, input_hash, status, applied_count, skipped_count,
          applied_by, application_reason, applied_at
        ) VALUES (?, ?, ?, ?, 'applied', ?, ?, ?, ?, ?)
      `).run(
        applicationId,
        normalizedRunId,
        normalizedAgentId,
        normalizedInputHash,
        snapshots.length,
        run.changes.length - snapshots.length,
        normalizedActor,
        clean(reason),
        normalizedAppliedAt,
      );
      const insertAudit = this.database.prepare(`
        INSERT INTO memory_plasticity_application_changes (
          id, application_id, shadow_change_id, agent_id, target_type, target_id,
          intent_view, target_policy_version, previous_exists, previous_value,
          previous_policy_version, previous_observation_window_id, previous_applied_at,
          applied_value, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const { change, state } of snapshots) {
        insertAudit.run(
          stableId("plasticity-applied-change", applicationId, change.id),
          applicationId,
          change.id,
          normalizedAgentId,
          change.target_type,
          change.target_id,
          change.intent_view,
          change.targetPolicyVersion,
          state ? 1 : 0,
          state?.value ?? null,
          state?.policy_version || "",
          state?.last_observation_window_id || "",
          state?.last_applied_at || null,
          change.proposedValue,
          normalizedAppliedAt,
        );
        if (change.target_type === "memory") {
          this.database.prepare(`
            INSERT INTO memory_accessibility_state (
              memory_id, agent_id, value, policy_version,
              last_observation_window_id, last_applied_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(memory_id) DO UPDATE SET
              value = excluded.value,
              policy_version = excluded.policy_version,
              last_observation_window_id = excluded.last_observation_window_id,
              last_applied_at = excluded.last_applied_at,
              updated_at = excluded.updated_at
          `).run(
            change.target_id,
            normalizedAgentId,
            change.proposedValue,
            change.targetPolicyVersion,
            run.observation_window_id,
            normalizedAppliedAt,
            normalizedAppliedAt,
            normalizedAppliedAt,
          );
        } else {
          this.database.prepare(`
            INSERT INTO memory_edge_relation_utility_state (
              edge_id, agent_id, intent_view, value, policy_version,
              last_observation_window_id, last_applied_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(edge_id, intent_view) DO UPDATE SET
              value = excluded.value,
              policy_version = excluded.policy_version,
              last_observation_window_id = excluded.last_observation_window_id,
              last_applied_at = excluded.last_applied_at,
              updated_at = excluded.updated_at
          `).run(
            change.target_id,
            normalizedAgentId,
            change.intent_view,
            change.proposedValue,
            change.targetPolicyVersion,
            run.observation_window_id,
            normalizedAppliedAt,
            normalizedAppliedAt,
            normalizedAppliedAt,
          );
        }
      }
      return {
        ...this.getPlasticityApplication(normalizedAgentId, applicationId),
        wasApplied: true,
      };
    });
  },

  rollbackPlasticityApplication({
    agentId,
    applicationId,
    actor,
    reason,
    rolledBackAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedApplicationId = clean(applicationId);
    const normalizedActor = clean(actor);
    const normalizedReason = clean(reason);
    if (!normalizedAgentId || !normalizedApplicationId || !normalizedActor || !normalizedReason) {
      throw new Error("Rolling back plasticity requires agentId, applicationId, actor, and reason.");
    }
    const application = this.getPlasticityApplication(
      normalizedAgentId,
      normalizedApplicationId,
    );
    if (!application) throw new Error("Plasticity application does not exist for this Agent.");
    if (application.status === "rolled_back") {
      return { ...application, wasRolledBack: false };
    }
    const timestamp = clean(rolledBackAt) || nowIso();
    if (!validTimestamp(timestamp)) throw new Error("Plasticity rolledBackAt is invalid.");
    const normalizedRolledBackAt = new Date(timestamp).toISOString();
    if (normalizedRolledBackAt < application.applied_at) {
      throw new Error("Plasticity rollback cannot predate its application.");
    }
    const run = this.getPlasticityShadowRun(normalizedAgentId, application.run_id);
    if (!run) throw new Error("Plasticity shadow run is missing for this application.");
    return this.transaction(() => {
      for (const change of application.changes) {
        const state = change.target_type === "memory"
          ? this.getMemoryAccessibilityState(normalizedAgentId, change.target_id)
          : this.getEdgeRelationUtilityState(
            normalizedAgentId,
            change.target_id,
            change.intent_view,
          );
        if (!state
          || !sameNumericValue(state.value, change.appliedValue)
          || state.policy_version !== change.target_policy_version
          || state.last_observation_window_id !== run.observation_window_id
          || state.last_applied_at !== application.applied_at) {
          throw new Error(`Plasticity target ${change.target_id} has a later state and cannot be rolled back.`);
        }
      }
      for (const change of application.changes) {
        if (!change.previousExists) {
          if (change.target_type === "memory") {
            this.database.prepare(`
              DELETE FROM memory_accessibility_state
              WHERE agent_id = ? AND memory_id = ?
            `).run(normalizedAgentId, change.target_id);
          } else {
            this.database.prepare(`
              DELETE FROM memory_edge_relation_utility_state
              WHERE agent_id = ? AND edge_id = ? AND intent_view = ?
            `).run(normalizedAgentId, change.target_id, change.intent_view);
          }
          continue;
        }
        if (change.target_type === "memory") {
          this.database.prepare(`
            UPDATE memory_accessibility_state
            SET value = ?, policy_version = ?, last_observation_window_id = ?,
                last_applied_at = ?, updated_at = ?
            WHERE agent_id = ? AND memory_id = ?
          `).run(
            change.previousValue,
            change.previous_policy_version,
            change.previous_observation_window_id,
            change.previous_applied_at,
            normalizedRolledBackAt,
            normalizedAgentId,
            change.target_id,
          );
        } else {
          this.database.prepare(`
            UPDATE memory_edge_relation_utility_state
            SET value = ?, policy_version = ?, last_observation_window_id = ?,
                last_applied_at = ?, updated_at = ?
            WHERE agent_id = ? AND edge_id = ? AND intent_view = ?
          `).run(
            change.previousValue,
            change.previous_policy_version,
            change.previous_observation_window_id,
            change.previous_applied_at,
            normalizedRolledBackAt,
            normalizedAgentId,
            change.target_id,
            change.intent_view,
          );
        }
      }
      this.database.prepare(`
        UPDATE memory_plasticity_applications
        SET status = 'rolled_back', rolled_back_by = ?, rollback_reason = ?, rolled_back_at = ?
        WHERE agent_id = ? AND id = ? AND status = 'applied'
      `).run(
        normalizedActor,
        normalizedReason,
        normalizedRolledBackAt,
        normalizedAgentId,
        normalizedApplicationId,
      );
      return {
        ...this.getPlasticityApplication(normalizedAgentId, normalizedApplicationId),
        wasRolledBack: true,
      };
    });
  },
};
