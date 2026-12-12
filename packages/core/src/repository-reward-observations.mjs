import { createHash, randomUUID } from "node:crypto";
import {
  clean,
  nowIso,
  canonicalJson,
  parseJson,
  bounded,
  unitInterval,
  cleanStringList,
  stableId,
} from './repository-shared.mjs';

function normalizeRewardObservation(row) {
  if (!row) return null;
  return {
    ...row,
    result: parseJson(row.result_json, {}),
    metadata: parseJson(row.metadata_json, {}),
  };
}

function normalizeRewardAnalysisRun(row) {
  if (!row) return null;
  return {
    ...row,
    output: parseJson(row.output_json, {}),
    usage: parseJson(row.usage_json, {}),
    metadata: parseJson(row.metadata_json, {}),
  };
}

function normalizeRewardCreditProposal(row) {
  if (!row) return null;
  return {
    ...row,
    contribution_share: Number(row.contribution_share),
    reward_value: Number(row.reward_value),
    proposed_consolidation_delta: Number(row.proposed_consolidation_delta),
    proposed_utility_delta: Number(row.proposed_utility_delta),
    evidence: parseJson(row.evidence_json, {}),
  };
}

function normalizeRewardPathCreditProposal(row) {
  if (!row) return null;
  return {
    ...row,
    path_position: Number(row.path_position),
    distance_from_target: Number(row.distance_from_target),
    eligibility_weight: Number(row.eligibility_weight),
    reward_value: Number(row.reward_value),
    proposed_utility_delta: Number(row.proposed_utility_delta),
    evidence: parseJson(row.evidence_json, {}),
  };
}

export const rewardObservationMethods = {
  setRewardSessionHead({ agentId, sessionId, usageRequestId = "", updatedAt = "" } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedSessionId = clean(sessionId);
    const normalizedRequestId = clean(usageRequestId);
    if (!normalizedAgentId || !normalizedSessionId) {
      throw new Error("Reward session head requires agentId and sessionId.");
    }
    if (!normalizedRequestId) {
      this.database.prepare(`
        DELETE FROM memory_reward_session_heads WHERE agent_id = ? AND session_id = ?
      `).run(normalizedAgentId, normalizedSessionId);
      return null;
    }
    const request = this.getRetrievalUsageRequest(normalizedAgentId, normalizedRequestId);
    if (!request || request.session_id !== normalizedSessionId) {
      throw new Error("Reward session head does not match its retrieval usage request.");
    }
    this.database.prepare(`
      INSERT INTO memory_reward_session_heads (agent_id, session_id, usage_request_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id, session_id) DO UPDATE SET
        usage_request_id = excluded.usage_request_id,
        updated_at = excluded.updated_at
    `).run(
      normalizedAgentId,
      normalizedSessionId,
      normalizedRequestId,
      clean(updatedAt) || nowIso(),
    );
    return this.getRewardSessionHead(normalizedAgentId, normalizedSessionId);
  },

  getRewardSessionHead(agentId, sessionId) {
    const normalizedAgentId = clean(agentId);
    const normalizedSessionId = clean(sessionId);
    if (!normalizedAgentId || !normalizedSessionId) return null;
    const row = this.database.prepare(`
      SELECT * FROM memory_reward_session_heads
      WHERE agent_id = ? AND session_id = ?
    `).get(normalizedAgentId, normalizedSessionId);
    return row ? { ...row } : null;
  },

  bindRewardObservation({
    agentId,
    sessionId,
    feedbackText,
    metadata = {},
    observedAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedSessionId = clean(sessionId);
    const normalizedFeedback = clean(feedbackText);
    if (!normalizedAgentId || !normalizedSessionId || !normalizedFeedback) return null;
    return this.transaction(() => {
      const head = this.getRewardSessionHead(normalizedAgentId, normalizedSessionId);
      if (!head) return null;
      const observation = this.recordRewardObservation({
        agentId: normalizedAgentId,
        usageRequestId: head.usage_request_id,
        sessionId: normalizedSessionId,
        feedbackText: normalizedFeedback,
        metadata,
        observedAt,
      });
      this.setRewardSessionHead({
        agentId: normalizedAgentId,
        sessionId: normalizedSessionId,
        usageRequestId: "",
      });
      return observation;
    });
  },

  recordRewardObservation({
    id = "",
    agentId,
    usageRequestId,
    sessionId = "",
    feedbackText,
    metadata = {},
    observedAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedRequestId = clean(usageRequestId);
    const normalizedFeedback = clean(feedbackText);
    if (!normalizedAgentId || !normalizedRequestId || !normalizedFeedback) {
      throw new Error("Reward observation requires agentId, usageRequestId, and feedbackText.");
    }
    const request = this.getRetrievalUsageRequest(normalizedAgentId, normalizedRequestId);
    if (!request) throw new Error("Reward observation retrieval usage request was not found.");
    const normalizedSessionId = clean(sessionId) || request.session_id;
    if (request.session_id !== normalizedSessionId) {
      throw new Error("Reward observation session does not match its retrieval usage request.");
    }
    const feedbackHash = createHash("sha256").update(normalizedFeedback).digest("hex");
    const existing = normalizeRewardObservation(this.database.prepare(`
      SELECT * FROM memory_reward_observations
      WHERE agent_id = ? AND usage_request_id = ? AND feedback_hash = ?
    `).get(normalizedAgentId, normalizedRequestId, feedbackHash));
    if (existing) return { ...existing, wasInserted: false };
    const observationId = clean(id) || stableId(
      "reward-observation",
      normalizedAgentId,
      normalizedRequestId,
      feedbackHash,
    );
    const timestamp = clean(observedAt) || nowIso();
    this.database.prepare(`
      INSERT INTO memory_reward_observations (
        id, agent_id, usage_request_id, trace_id, session_id,
        feedback_text, feedback_hash, status, result_json,
        error_message, metadata_json, observed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '{}', '', ?, ?, ?, ?)
    `).run(
      observationId,
      normalizedAgentId,
      normalizedRequestId,
      request.trace_id,
      normalizedSessionId,
      normalizedFeedback,
      feedbackHash,
      canonicalJson(metadata, {}),
      timestamp,
      timestamp,
      timestamp,
    );
    return { ...this.getRewardObservation(normalizedAgentId, observationId), wasInserted: true };
  },

  getRewardObservation(agentId, observationId) {
    return normalizeRewardObservation(this.database.prepare(`
      SELECT * FROM memory_reward_observations
      WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(observationId)));
  },

  listRewardObservations(agentId, { statuses = [], limit = 100 } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listRewardObservations requires agentId.");
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    const normalizedStatuses = cleanStringList(statuses);
    if (normalizedStatuses.length) {
      clauses.push(`status IN (${normalizedStatuses.map(() => "?").join(", ")})`);
      parameters.push(...normalizedStatuses);
    }
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    return this.database.prepare(`
      SELECT * FROM memory_reward_observations
      WHERE ${clauses.join(" AND ")}
      ORDER BY observed_at ASC, id ASC
      LIMIT ?
    `).all(...parameters, maximum).map(normalizeRewardObservation);
  },

  recordRewardAnalysisRun({
    id = "",
    observationId,
    agentId,
    analyzerRole,
    provider = "",
    model = "",
    promptVersion,
    schemaVersion,
    inputHash,
    status,
    output = {},
    usage = {},
    requestExternalId = "",
    durationMs = 0,
    errorMessage = "",
    metadata = {},
    createdAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedObservationId = clean(observationId);
    const normalizedRole = clean(analyzerRole);
    const normalizedStatus = clean(status);
    const normalizedInputHash = clean(inputHash);
    if (!normalizedAgentId || !normalizedObservationId
      || !["outcome", "target", "credit"].includes(normalizedRole)
      || !clean(promptVersion) || !clean(schemaVersion)
      || normalizedInputHash.length !== 64
      || !["completed", "rejected", "failed"].includes(normalizedStatus)) {
      throw new Error("Reward analysis run is incomplete.");
    }
    if (!this.getRewardObservation(normalizedAgentId, normalizedObservationId)) {
      throw new Error("Reward analysis run observation was not found.");
    }
    const runId = clean(id) || `reward-analysis-${randomUUID()}`;
    this.database.prepare(`
      INSERT INTO memory_reward_analysis_runs (
        id, observation_id, agent_id, analyzer_role, provider, model,
        prompt_version, schema_version, input_hash, status, output_json,
        usage_json, request_external_id, duration_ms, error_message,
        metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      runId,
      normalizedObservationId,
      normalizedAgentId,
      normalizedRole,
      clean(provider),
      clean(model),
      clean(promptVersion),
      clean(schemaVersion),
      normalizedInputHash,
      normalizedStatus,
      canonicalJson(output, {}),
      canonicalJson(usage, {}),
      clean(requestExternalId),
      Math.max(0, Math.trunc(Number(durationMs) || 0)),
      clean(errorMessage),
      canonicalJson(metadata, {}),
      clean(createdAt) || nowIso(),
    );
    return normalizeRewardAnalysisRun(this.database.prepare(`
      SELECT * FROM memory_reward_analysis_runs WHERE id = ?
    `).get(runId));
  },

  listRewardAnalysisRuns(agentId, observationId) {
    return this.database.prepare(`
      SELECT * FROM memory_reward_analysis_runs
      WHERE agent_id = ? AND observation_id = ?
      ORDER BY created_at ASC, id ASC
    `).all(clean(agentId), clean(observationId)).map(normalizeRewardAnalysisRun);
  },

  recordRewardCreditProposal({
    id = "",
    observationId,
    agentId,
    memoryId,
    contextKey = "",
    outcomeClass,
    feedbackTarget,
    contributionClass,
    contributionShare = 0,
    evidenceTier,
    rewardDirection,
    rewardValue = 0,
    proposedConsolidationDelta = 0,
    proposedUtilityDelta = 0,
    status,
    policyVersion,
    rationale,
    evidence = {},
    createdAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedObservationId = clean(observationId);
    const normalizedMemoryId = clean(memoryId);
    const normalizedContextKey = clean(contextKey);
    if (!normalizedAgentId || !normalizedObservationId || !normalizedMemoryId
      || !["direct", "partial", "none", "uncertain"].includes(clean(contributionClass))
      || !["increase", "decrease", "hold"].includes(clean(rewardDirection))
      || !["eligible", "pending", "blocked"].includes(clean(status))
      || !clean(outcomeClass) || !clean(feedbackTarget) || !clean(evidenceTier)
      || !clean(policyVersion) || !clean(rationale)) {
      throw new Error("Reward credit proposal is incomplete.");
    }
    const observation = this.getRewardObservation(normalizedAgentId, normalizedObservationId);
    const memory = this.getMemory(normalizedMemoryId);
    if (!observation || !memory || memory.agent_id !== normalizedAgentId) {
      throw new Error("Reward credit proposal exceeded its Agent boundary.");
    }
    const share = unitInterval(contributionShare, "Reward contribution share");
    const reward = bounded(rewardValue, 0, -1, 1);
    const consolidationDelta = bounded(proposedConsolidationDelta, 0, -1, 1);
    const utilityDelta = bounded(proposedUtilityDelta, 0, -1, 1);
    const existing = normalizeRewardCreditProposal(this.database.prepare(`
      SELECT * FROM memory_reward_credit_proposals
      WHERE observation_id = ? AND memory_id = ? AND context_key = ?
    `).get(normalizedObservationId, normalizedMemoryId, normalizedContextKey));
    if (existing) return { ...existing, wasInserted: false };
    const proposalId = clean(id) || stableId(
      "reward-credit-proposal",
      normalizedObservationId,
      normalizedMemoryId,
      normalizedContextKey,
    );
    this.database.prepare(`
      INSERT INTO memory_reward_credit_proposals (
        id, observation_id, agent_id, memory_id, context_key,
        outcome_class, feedback_target, contribution_class,
        contribution_share, evidence_tier, reward_direction, reward_value,
        proposed_consolidation_delta, proposed_utility_delta, status,
        policy_version, rationale, evidence_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      proposalId,
      normalizedObservationId,
      normalizedAgentId,
      normalizedMemoryId,
      normalizedContextKey,
      clean(outcomeClass),
      clean(feedbackTarget),
      clean(contributionClass),
      share,
      clean(evidenceTier),
      clean(rewardDirection),
      reward,
      consolidationDelta,
      utilityDelta,
      clean(status),
      clean(policyVersion),
      clean(rationale),
      canonicalJson(evidence, {}),
      clean(createdAt) || nowIso(),
    );
    return { ...this.getRewardCreditProposal(normalizedAgentId, proposalId), wasInserted: true };
  },

  getRewardCreditProposal(agentId, proposalId) {
    return normalizeRewardCreditProposal(this.database.prepare(`
      SELECT * FROM memory_reward_credit_proposals
      WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(proposalId)));
  },

  listRewardCreditProposals(agentId, {
    observationId = "",
    statuses = [],
    limit = 200,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listRewardCreditProposals requires agentId.");
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (clean(observationId)) {
      clauses.push("observation_id = ?");
      parameters.push(clean(observationId));
    }
    const normalizedStatuses = cleanStringList(statuses);
    if (normalizedStatuses.length) {
      clauses.push(`status IN (${normalizedStatuses.map(() => "?").join(", ")})`);
      parameters.push(...normalizedStatuses);
    }
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 200)));
    return this.database.prepare(`
      SELECT * FROM memory_reward_credit_proposals
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at ASC, id ASC
      LIMIT ?
    `).all(...parameters, maximum).map(normalizeRewardCreditProposal);
  },

  recordRewardPathCreditProposal({
    id = "",
    observationId,
    memoryCreditProposalId,
    agentId,
    memoryId,
    edgeId,
    contextKey,
    pathPosition,
    distanceFromTarget,
    eligibilityWeight,
    rewardDirection,
    rewardValue = 0,
    proposedUtilityDelta = 0,
    status,
    policyVersion,
    evidence = {},
    createdAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedObservationId = clean(observationId);
    const normalizedMemoryProposalId = clean(memoryCreditProposalId);
    const normalizedMemoryId = clean(memoryId);
    const normalizedEdgeId = clean(edgeId);
    const normalizedContextKey = clean(contextKey);
    const normalizedDirection = clean(rewardDirection);
    const normalizedStatus = clean(status);
    const normalizedPolicyVersion = clean(policyVersion);
    const position = Math.trunc(Number(pathPosition));
    const distance = Math.trunc(Number(distanceFromTarget));
    const weight = Number(eligibilityWeight);
    if (!normalizedAgentId || !normalizedObservationId || !normalizedMemoryProposalId
      || !normalizedMemoryId || !normalizedEdgeId || !normalizedContextKey
      || !["increase", "decrease", "hold"].includes(normalizedDirection)
      || !["eligible", "pending", "blocked"].includes(normalizedStatus)
      || !normalizedPolicyVersion || !Number.isInteger(position) || position < 0
      || !Number.isInteger(distance) || distance < 0
      || !Number.isFinite(weight) || weight <= 0 || weight > 1) {
      throw new Error("Reward path credit proposal is incomplete.");
    }
    const nodeProposal = this.getRewardCreditProposal(
      normalizedAgentId,
      normalizedMemoryProposalId,
    );
    const edge = this.database.prepare(`
      SELECT * FROM memory_edges WHERE agent_id = ? AND id = ?
    `).get(normalizedAgentId, normalizedEdgeId);
    if (!nodeProposal || nodeProposal.observation_id !== normalizedObservationId
      || nodeProposal.memory_id !== normalizedMemoryId || !edge) {
      throw new Error("Reward path credit proposal exceeded its audited trace boundary.");
    }
    const existing = normalizeRewardPathCreditProposal(this.database.prepare(`
      SELECT * FROM memory_reward_path_credit_proposals
      WHERE memory_credit_proposal_id = ? AND edge_id = ?
    `).get(normalizedMemoryProposalId, normalizedEdgeId));
    if (existing) return { ...existing, wasInserted: false };
    const proposalId = clean(id) || stableId(
      "reward-path-credit",
      normalizedMemoryProposalId,
      normalizedEdgeId,
    );
    this.database.prepare(`
      INSERT INTO memory_reward_path_credit_proposals (
        id, observation_id, memory_credit_proposal_id, agent_id, memory_id,
        edge_id, context_key, path_position, distance_from_target,
        eligibility_weight, reward_direction, reward_value,
        proposed_utility_delta, status, policy_version, evidence_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      proposalId,
      normalizedObservationId,
      normalizedMemoryProposalId,
      normalizedAgentId,
      normalizedMemoryId,
      normalizedEdgeId,
      normalizedContextKey,
      position,
      distance,
      weight,
      normalizedDirection,
      bounded(rewardValue, 0, -1, 1),
      bounded(proposedUtilityDelta, 0, -1, 1),
      normalizedStatus,
      normalizedPolicyVersion,
      canonicalJson(evidence, {}),
      clean(createdAt) || nowIso(),
    );
    return { ...this.getRewardPathCreditProposal(normalizedAgentId, proposalId), wasInserted: true };
  },

  getRewardPathCreditProposal(agentId, proposalId) {
    return normalizeRewardPathCreditProposal(this.database.prepare(`
      SELECT * FROM memory_reward_path_credit_proposals
      WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(proposalId)));
  },

  listRewardPathCreditProposals(agentId, {
    observationId = "",
    memoryCreditProposalId = "",
    statuses = [],
    limit = 1000,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listRewardPathCreditProposals requires agentId.");
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (clean(observationId)) {
      clauses.push("observation_id = ?");
      parameters.push(clean(observationId));
    }
    if (clean(memoryCreditProposalId)) {
      clauses.push("memory_credit_proposal_id = ?");
      parameters.push(clean(memoryCreditProposalId));
    }
    const normalizedStatuses = cleanStringList(statuses);
    if (normalizedStatuses.length) {
      clauses.push(`status IN (${normalizedStatuses.map(() => "?").join(", ")})`);
      parameters.push(...normalizedStatuses);
    }
    const maximum = Math.min(5000, Math.max(1, Math.trunc(Number(limit) || 1000)));
    return this.database.prepare(`
      SELECT * FROM memory_reward_path_credit_proposals
      WHERE ${clauses.join(" AND ")}
      ORDER BY memory_credit_proposal_id ASC, path_position ASC, id ASC
      LIMIT ?
    `).all(...parameters, maximum).map(normalizeRewardPathCreditProposal);
  },

  resolveRewardObservation({
    agentId,
    observationId,
    status,
    result = {},
    errorMessage = "",
    resolvedAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedObservationId = clean(observationId);
    const normalizedStatus = clean(status);
    if (!normalizedAgentId || !normalizedObservationId
      || !["analyzed", "blocked", "cancelled"].includes(normalizedStatus)) {
      throw new Error("Resolving reward observation requires a terminal status.");
    }
    const timestamp = clean(resolvedAt) || nowIso();
    const update = this.database.prepare(`
      UPDATE memory_reward_observations
      SET status = ?, result_json = ?, error_message = ?, resolved_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'pending'
    `).run(
      normalizedStatus,
      canonicalJson(result, {}),
      clean(errorMessage),
      timestamp,
      timestamp,
      normalizedAgentId,
      normalizedObservationId,
    );
    if (Number(update.changes || 0) !== 1) {
      throw new Error("Reward observation is missing or no longer pending.");
    }
    return this.getRewardObservation(normalizedAgentId, normalizedObservationId);
  },
};
