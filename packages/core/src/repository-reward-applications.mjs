import {
  clean,
  nowIso,
  canonicalJson,
  parseJson,
  stableId,
  validTimestamp,
  sameNumericValue,
} from './repository-shared.mjs';
import { rewardPreviewMethods } from './repository-reward-preview.mjs';

function normalizeRewardApplicationChange(row) {
  if (!row) return null;
  return {
    ...row,
    sourceProposalIds: parseJson(row.source_proposal_ids_json, []),
    previousExists: Boolean(row.previous_exists),
    previousValue: row.previous_value === null ? null : Number(row.previous_value),
    appliedValue: Number(row.applied_value),
  };
}

function normalizeRewardApplication(row, changes = []) {
  if (!row) return null;
  return {
    ...row,
    appliedCount: Number(row.applied_count),
    skippedCount: Number(row.skipped_count),
    changes,
  };
}

export const rewardApplicationMethods = {
  ...rewardPreviewMethods,

  getRewardApplication(agentId, applicationId) {
    const normalizedAgentId = clean(agentId);
    const normalizedApplicationId = clean(applicationId);
    if (!normalizedAgentId || !normalizedApplicationId) return null;
    const row = this.database.prepare(`
      SELECT * FROM memory_reward_applications WHERE agent_id = ? AND id = ?
    `).get(normalizedAgentId, normalizedApplicationId);
    if (!row) return null;
    const changes = this.database.prepare(`
      SELECT * FROM memory_reward_application_changes
      WHERE agent_id = ? AND application_id = ?
      ORDER BY target_type ASC, target_id ASC, context_key ASC
    `).all(normalizedAgentId, normalizedApplicationId).map(normalizeRewardApplicationChange);
    return normalizeRewardApplication(row, changes);
  },

  listRewardApplications(agentId, { limit = 50, offset = 0 } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listRewardApplications requires agentId.");
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 50)));
    const skip = Math.max(0, Math.trunc(Number(offset) || 0));
    return this.database.prepare(`
      SELECT * FROM memory_reward_applications
      WHERE agent_id = ?
      ORDER BY applied_at DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(normalizedAgentId, maximum, skip).map((row) => normalizeRewardApplication(row));
  },

  applyRewardCreditApplication({
    agentId,
    observationId,
    policy,
    expectedInputHash,
    actor,
    reason = "",
    appliedAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedObservationId = clean(observationId);
    const normalizedActor = clean(actor);
    const normalizedInputHash = clean(expectedInputHash).toLowerCase();
    if (!normalizedAgentId || !normalizedObservationId || !normalizedActor) {
      throw new Error("Applying reward credit requires agentId, observationId, and actor.");
    }
    if (!/^[a-f0-9]{64}$/u.test(normalizedInputHash)) {
      throw new Error("Applying reward credit requires the explicitly approved SHA-256 input hash.");
    }
    const existing = this.database.prepare(`
      SELECT * FROM memory_reward_applications
      WHERE agent_id = ? AND observation_id = ?
    `).get(normalizedAgentId, normalizedObservationId);
    if (existing) {
      if (existing.input_hash !== normalizedInputHash) {
        throw new Error("Reward observation was already applied with a different input hash.");
      }
      if (existing.status === "rolled_back") {
        throw new Error("A rolled-back reward observation cannot be silently reapplied.");
      }
      return { ...this.getRewardApplication(normalizedAgentId, existing.id), wasApplied: false };
    }
    const preview = this.previewRewardCreditApplication({
      agentId: normalizedAgentId,
      observationId: normalizedObservationId,
      policy,
    });
    if (preview.inputHash !== normalizedInputHash) {
      throw new Error("Reward application input hash does not match the explicit approval.");
    }
    const timestamp = clean(appliedAt) || nowIso();
    if (!validTimestamp(timestamp)) throw new Error("Reward appliedAt is invalid.");
    const normalizedAppliedAt = new Date(timestamp).toISOString();
    const applicationId = stableId(
      "reward-application",
      normalizedAgentId,
      normalizedObservationId,
      normalizedInputHash,
    );
    return this.transaction(() => {
      const fresh = this.previewRewardCreditApplication({
        agentId: normalizedAgentId,
        observationId: normalizedObservationId,
        policy,
      });
      if (fresh.inputHash !== normalizedInputHash) {
        throw new Error("Reward state changed after preview and before application.");
      }
      this.database.prepare(`
        INSERT INTO memory_reward_applications (
          id, observation_id, agent_id, input_hash, policy_version, status,
          applied_count, skipped_count, applied_by, application_reason, applied_at
        ) VALUES (?, ?, ?, ?, ?, 'applied', ?, ?, ?, ?, ?)
      `).run(
        applicationId,
        normalizedObservationId,
        normalizedAgentId,
        normalizedInputHash,
        fresh.policyVersion,
        fresh.changes.length,
        fresh.skippedCount,
        normalizedActor,
        clean(reason),
        normalizedAppliedAt,
      );
      const insertAudit = this.database.prepare(`
        INSERT INTO memory_reward_application_changes (
          id, application_id, agent_id, source_proposal_type, source_proposal_ids_json,
          target_type, target_id, context_key, target_policy_version,
          previous_exists, previous_value, previous_policy_version,
          previous_application_id, previous_observation_window_id, previous_applied_at,
          applied_value, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const change of fresh.changes) {
        insertAudit.run(
          stableId(
            "reward-applied-change",
            applicationId,
            change.targetType,
            change.targetId,
            change.contextKey,
          ),
          applicationId,
          normalizedAgentId,
          change.sourceProposalType,
          canonicalJson(change.sourceProposalIds, []),
          change.targetType,
          change.targetId,
          change.contextKey,
          fresh.policyVersion,
          change.previousState.exists ? 1 : 0,
          change.previousState.value,
          change.previousState.policyVersion,
          change.previousState.applicationId,
          change.previousState.observationWindowId,
          change.previousState.appliedAt,
          change.appliedValue,
          normalizedAppliedAt,
        );
        if (change.targetType === "consolidation") {
          this.database.prepare(`
            INSERT INTO memory_consolidation_state (
              memory_id, agent_id, value, policy_version, last_application_id,
              last_applied_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(memory_id) DO UPDATE SET
              value = excluded.value,
              policy_version = excluded.policy_version,
              last_application_id = excluded.last_application_id,
              last_applied_at = excluded.last_applied_at,
              updated_at = excluded.updated_at
          `).run(
            change.targetId,
            normalizedAgentId,
            change.appliedValue,
            fresh.policyVersion,
            applicationId,
            normalizedAppliedAt,
            normalizedAppliedAt,
            normalizedAppliedAt,
          );
        } else if (change.targetType === "context-utility") {
          this.database.prepare(`
            INSERT INTO memory_context_utility_state (
              memory_id, agent_id, context_key, value, policy_version,
              last_application_id, last_applied_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(memory_id, context_key) DO UPDATE SET
              value = excluded.value,
              policy_version = excluded.policy_version,
              last_application_id = excluded.last_application_id,
              last_applied_at = excluded.last_applied_at,
              updated_at = excluded.updated_at
          `).run(
            change.targetId,
            normalizedAgentId,
            change.contextKey,
            change.appliedValue,
            fresh.policyVersion,
            applicationId,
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
            change.targetId,
            normalizedAgentId,
            change.contextKey,
            change.appliedValue,
            fresh.policyVersion,
            `reward:${normalizedObservationId}`,
            normalizedAppliedAt,
            normalizedAppliedAt,
            normalizedAppliedAt,
          );
        }
      }
      return { ...this.getRewardApplication(normalizedAgentId, applicationId), wasApplied: true };
    });
  },

  rollbackRewardCreditApplication({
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
      throw new Error("Rolling back reward credit requires agentId, applicationId, actor, and reason.");
    }
    const application = this.getRewardApplication(normalizedAgentId, normalizedApplicationId);
    if (!application) throw new Error("Reward application does not exist for this Agent.");
    if (application.status === "rolled_back") return { ...application, wasRolledBack: false };
    const timestamp = clean(rolledBackAt) || nowIso();
    if (!validTimestamp(timestamp)) throw new Error("Reward rolledBackAt is invalid.");
    const normalizedRolledBackAt = new Date(timestamp).toISOString();
    if (normalizedRolledBackAt < application.applied_at) {
      throw new Error("Reward rollback cannot predate its application.");
    }
    return this.transaction(() => {
      for (const change of application.changes) {
        const state = change.target_type === "consolidation"
          ? this.getMemoryConsolidationState(normalizedAgentId, change.target_id)
          : change.target_type === "context-utility"
            ? this.getMemoryContextUtilityState(
              normalizedAgentId,
              change.target_id,
              change.context_key,
            )
            : this.getEdgeRelationUtilityState(
              normalizedAgentId,
              change.target_id,
              change.context_key,
            );
        const applicationMatches = change.target_type === "relation-utility"
          ? state?.last_observation_window_id === `reward:${application.observation_id}`
          : state?.last_application_id === application.id;
        if (!state || !applicationMatches
          || !sameNumericValue(state.value, change.appliedValue)
          || state.policy_version !== change.target_policy_version
          || state.last_applied_at !== application.applied_at) {
          throw new Error(`Reward target ${change.target_id} has a later state and cannot be rolled back.`);
        }
      }
      for (const change of application.changes) {
        if (!change.previousExists) {
          if (change.target_type === "consolidation") {
            this.database.prepare(`
              DELETE FROM memory_consolidation_state WHERE agent_id = ? AND memory_id = ?
            `).run(normalizedAgentId, change.target_id);
          } else if (change.target_type === "context-utility") {
            this.database.prepare(`
              DELETE FROM memory_context_utility_state
              WHERE agent_id = ? AND memory_id = ? AND context_key = ?
            `).run(normalizedAgentId, change.target_id, change.context_key);
          } else {
            this.database.prepare(`
              DELETE FROM memory_edge_relation_utility_state
              WHERE agent_id = ? AND edge_id = ? AND intent_view = ?
            `).run(normalizedAgentId, change.target_id, change.context_key);
          }
          continue;
        }
        if (change.target_type === "consolidation") {
          this.database.prepare(`
            UPDATE memory_consolidation_state
            SET value = ?, policy_version = ?, last_application_id = ?,
                last_applied_at = ?, updated_at = ?
            WHERE agent_id = ? AND memory_id = ?
          `).run(
            change.previousValue,
            change.previous_policy_version,
            change.previous_application_id,
            change.previous_applied_at,
            normalizedRolledBackAt,
            normalizedAgentId,
            change.target_id,
          );
        } else if (change.target_type === "context-utility") {
          this.database.prepare(`
            UPDATE memory_context_utility_state
            SET value = ?, policy_version = ?, last_application_id = ?,
                last_applied_at = ?, updated_at = ?
            WHERE agent_id = ? AND memory_id = ? AND context_key = ?
          `).run(
            change.previousValue,
            change.previous_policy_version,
            change.previous_application_id,
            change.previous_applied_at,
            normalizedRolledBackAt,
            normalizedAgentId,
            change.target_id,
            change.context_key,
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
            change.context_key,
          );
        }
      }
      this.database.prepare(`
        UPDATE memory_reward_applications
        SET status = 'rolled_back', rolled_back_by = ?, rollback_reason = ?, rolled_back_at = ?
        WHERE agent_id = ? AND id = ? AND status = 'applied'
      `).run(
        normalizedActor,
        normalizedReason,
        normalizedRolledBackAt,
        normalizedAgentId,
        normalizedApplicationId,
      );
      return { ...this.getRewardApplication(normalizedAgentId, normalizedApplicationId), wasRolledBack: true };
    });
  },
};
