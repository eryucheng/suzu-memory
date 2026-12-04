import { normalizePersonText } from './person-text.mjs';
import { readReportedStateDraft } from "./reported-state-policy.mjs";
import { createHash, randomUUID } from "node:crypto";
import {
  normalizedSearchDocument,
  removeSearchRows,
  buildMemorySearchDocument,
  withSearchTransaction,
} from './search-index.mjs';
import { cachedEmbeddingRows, decodeEmbeddingVector } from './embedding-cache.mjs';
import { withEmbeddingInputMutation } from './embedding-invalidation.mjs';
import { STRUCTURE_ASSOCIATION_PROVENANCE } from './association-graph.mjs';
import { MEMORY_DISPUTE_PROVENANCE } from './memory-disputes.mjs';
import { personEntity, projectIndexedParticipantText } from './person-storage.mjs';
import { shiftedPowerLawRetention } from "./access-dynamics.mjs";
import { RETRIEVAL_FEEDBACK_SIGNALS, memoryWorldScope } from "./ontology.mjs";
import { memoryRetrievalContextSourceHash } from "./retrieval-context.mjs";
import {
  clean,
  nowIso,
  json,
  canonicalJson,
  canonicalHash,
  parseJson,
  bounded,
  unitInterval,
  cleanStringList,
  stableId,
  normalizeNode,
  validTimestamp,
  normalizeEdge,
} from './repository-shared.mjs';

function normalizeTimeWindow(windowStart = "", windowEnd = "") {
  const rawStart = clean(windowStart);
  const rawEnd = clean(windowEnd);
  if (rawStart && !validTimestamp(rawStart)) throw new Error("windowStart is not a valid timestamp.");
  if (rawEnd && !validTimestamp(rawEnd)) throw new Error("windowEnd is not a valid timestamp.");
  const start = rawStart ? new Date(rawStart).toISOString() : "";
  const end = rawEnd ? new Date(rawEnd).toISOString() : "";
  if (start && end && start >= end) throw new Error("windowStart must be before windowEnd.");
  return { start, end };
}

function normalizeRetrievalContext(row) {
  if (!row) return null;
  return {
    ...row,
    queryTerms: parseJson(row.query_terms_json, []),
    usage: parseJson(row.usage_json, {}),
    metadata: parseJson(row.metadata_json, {}),
  };
}

function normalizeRetrievalTrace(row) {
  if (!row) return null;
  return {
    ...row,
    seedIds: parseJson(row.seed_ids_json, []),
    selectedIds: parseJson(row.selected_ids_json, []),
    paths: parseJson(row.paths_json, []),
    matchedEntityIds: parseJson(row.matched_entity_ids_json, []),
    context_chars: Number(row.context_chars),
    candidate_count: Number(row.candidate_count),
    metadata: parseJson(row.metadata_json, {}),
  };
}

function normalizeRetrievalFeedback(row) {
  if (!row) return null;
  return {
    ...row,
    targetMemoryIds: parseJson(row.target_memory_ids_json, []),
    metadata: parseJson(row.metadata_json, {}),
  };
}

function normalizeRetrievalUsageRequest(row) {
  if (!row) return null;
  return {
    ...row,
    result: parseJson(row.result_json, {}),
    metadata: parseJson(row.metadata_json, {}),
  };
}

function normalizeRetrievalUsageAnalysisRun(row) {
  if (!row) return null;
  return {
    ...row,
    output: parseJson(row.output_json, {}),
    usage: parseJson(row.usage_json, {}),
    metadata: parseJson(row.metadata_json, {}),
  };
}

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

function normalizeAffectiveActivationDecision(row) {
  if (!row) return null;
  return {
    ...row,
    memoryId: clean(row.memory_id),
    policyVersion: clean(row.policy_version),
    enabled: Boolean(row.enabled),
  };
}

function normalizeAccessibilityState(row) {
  if (!row) return null;
  return {
    ...row,
    value: Number(row.value),
  };
}

function normalizeRecallReactivationState(row) {
  if (!row) return null;
  return {
    ...row,
    value: Number(row.value),
    activation_count: Number(row.activation_count),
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

function sameNumericValue(left, right) {
  return Math.abs(Number(left) - Number(right)) <= 1e-12;
}

function normalizeRewardStatePolicySection(section, label, { allowNegative }) {
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    throw new Error(`Reward application policy requires ${label}.`);
  }
  const floor = unitInterval(section.floor, `${label}.floor`);
  const ceiling = unitInterval(section.ceiling, `${label}.ceiling`);
  const initialValue = unitInterval(section.initialValue, `${label}.initialValue`);
  const maximumPositiveStep = unitInterval(
    section.maximumPositiveStep,
    `${label}.maximumPositiveStep`,
  );
  const maximumNegativeStep = allowNegative
    ? unitInterval(section.maximumNegativeStep, `${label}.maximumNegativeStep`)
    : 0;
  if (floor >= ceiling || initialValue < floor || initialValue > ceiling) {
    throw new Error(`Reward application policy ${label} bounds are invalid.`);
  }
  return {
    floor,
    ceiling,
    initialValue,
    maximumPositiveStep,
    maximumNegativeStep,
  };
}

function normalizeRewardApplicationPolicy(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error("Reward application requires an explicit versioned policy.");
  }
  const version = clean(policy.version);
  if (!version) throw new Error("Reward application policy requires version.");
  const allowedCreditPolicyVersions = cleanStringList(policy.allowedCreditPolicyVersions);
  const allowedPathPolicyVersions = cleanStringList(policy.allowedPathPolicyVersions);
  if (!allowedCreditPolicyVersions.length || !allowedPathPolicyVersions.length) {
    throw new Error("Reward application policy must explicitly allow credit and path policy versions.");
  }
  return {
    version,
    allowedCreditPolicyVersions,
    allowedPathPolicyVersions,
    consolidation: normalizeRewardStatePolicySection(
      policy.consolidation,
      "consolidation",
      { allowNegative: false },
    ),
    contextUtility: normalizeRewardStatePolicySection(
      policy.contextUtility,
      "contextUtility",
      { allowNegative: true },
    ),
    relationUtility: normalizeRewardStatePolicySection(
      policy.relationUtility,
      "relationUtility",
      { allowNegative: true },
    ),
  };
}

function boundedRewardStateChange(currentValue, delta, policy) {
  const signed = Number(delta) || 0;
  const boundedDelta = signed >= 0
    ? Math.min(signed, policy.maximumPositiveStep)
    : Math.max(signed, -policy.maximumNegativeStep);
  return Math.min(policy.ceiling, Math.max(policy.floor, currentValue + boundedDelta));
}

export const retrievalLearningMethods = {
  recordRetrievalTrace({
    id = "",
    agentId,
    queryText = "",
    recallIntent = "",
    chainMode = "",
    resultStatus,
    retrievalMode = "",
    seedIds = [],
    selectedIds = [],
    paths = [],
    matchedEntityIds = [],
    contextChars = 0,
    candidateCount = 0,
    vectorStatus = "",
    metadata = {},
    createdAt = "",
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedStatus = clean(resultStatus);
    if (!normalizedAgentId || !normalizedStatus) {
      throw new Error("Retrieval trace requires agentId and resultStatus.");
    }
    const normalizedQuery = clean(queryText);
    const traceId = clean(id) || `trace-${randomUUID()}`;
    const timestamp = clean(createdAt) || nowIso();
    this.database.prepare(`
      INSERT INTO memory_retrieval_traces (
        id, agent_id, query_text, query_hash, recall_intent, chain_mode,
        result_status, retrieval_mode, seed_ids_json, selected_ids_json,
        paths_json, matched_entity_ids_json, context_chars, candidate_count,
        vector_status, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      traceId,
      normalizedAgentId,
      normalizedQuery,
      createHash("sha256").update(normalizedQuery).digest("hex"),
      clean(recallIntent),
      clean(chainMode),
      normalizedStatus,
      clean(retrievalMode),
      json(cleanStringList(seedIds), []),
      json(cleanStringList(selectedIds), []),
      json(Array.isArray(paths) ? paths : [], []),
      json(cleanStringList(matchedEntityIds), []),
      Math.max(0, Math.trunc(Number(contextChars) || 0)),
      Math.max(0, Math.trunc(Number(candidateCount) || 0)),
      clean(vectorStatus),
      json(metadata && typeof metadata === "object" ? metadata : {}, {}),
      timestamp,
    );
    return this.getRetrievalTrace(normalizedAgentId, traceId);
  },

  getRetrievalTrace(agentId, traceId) {
    return normalizeRetrievalTrace(this.database.prepare(`
      SELECT * FROM memory_retrieval_traces
      WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(traceId)));
  },

  listRetrievalTraces(agentId, {
    resultStatus = "",
    limit = 100,
    offset = 0,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listRetrievalTraces requires agentId.");
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (clean(resultStatus)) {
      clauses.push("result_status = ?");
      parameters.push(clean(resultStatus));
    }
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    const skip = Math.max(0, Math.trunc(Number(offset) || 0));
    return this.database.prepare(`
      SELECT * FROM memory_retrieval_traces
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?
    `).all(...parameters, maximum, skip).map(normalizeRetrievalTrace);
  },

  applyRecallReactivation({
    agentId,
    traceId = "",
    activationId = "",
    memoryIds: requestedMemoryIds = [],
    activatedAt = "",
    policy = {},
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedTraceId = clean(traceId);
    const normalizedActivationId = clean(activationId) || normalizedTraceId;
    if (!normalizedAgentId || !normalizedActivationId) {
      throw new Error("Recall reactivation requires agentId and a stable activationId or traceId.");
    }
    if (!policy || policy.enabled !== true) {
      return Object.freeze({ status: "disabled", applied: 0, states: [] });
    }
    const policyVersion = clean(policy.configurationVersion);
    if (!policyVersion) {
      throw new Error("Recall reactivation requires configurationVersion.");
    }
    const activationGain = unitInterval(policy.activationGain, "activationGain");
    if (!(activationGain > 0)) throw new Error("activationGain must be greater than 0.");
    const scaleDays = Number(policy.scaleDays);
    if (!Number.isFinite(scaleDays) || scaleDays <= 0) {
      throw new Error("scaleDays must be greater than 0.");
    }
    const decayExponent = Number(policy.decayExponent);
    if (!Number.isFinite(decayExponent) || decayExponent <= 0) {
      throw new Error("decayExponent must be greater than 0.");
    }
    const maximumActivation = unitInterval(
      policy.maximumActivation,
      "maximumActivation",
    );
    if (!(maximumActivation > 0)) {
      throw new Error("maximumActivation must be greater than 0.");
    }
    if (activationGain > maximumActivation) {
      throw new Error("activationGain cannot exceed maximumActivation.");
    }
    const timestamp = clean(activatedAt) || nowIso();
    if (!validTimestamp(timestamp)) {
      throw new Error("activatedAt must be a valid timestamp.");
    }
    const normalizedTimestamp = new Date(timestamp).toISOString();
    const trace = normalizedTraceId ? this.getRetrievalTrace(normalizedAgentId, normalizedTraceId) : null;
    if (normalizedTraceId && !trace) throw new Error("Recall reactivation trace does not exist for this Agent.");
    const recalledMemoryIds = cleanStringList(trace ? [
      ...trace.selectedIds,
      ...(Array.isArray(trace.metadata?.recalledMemoryIds)
        ? trace.metadata.recalledMemoryIds
        : []),
    ] : requestedMemoryIds);
    if ((trace && trace.result_status !== "ready") || !recalledMemoryIds.length) {
      return Object.freeze({ status: "skipped", applied: 0, states: [] });
    }
    const memoryIds = recalledMemoryIds;
    return this.transaction(() => {
      if (this.database.prepare(`
        SELECT 1 FROM memory_recall_reactivation_receipts
        WHERE activation_id = ? AND agent_id = ?
      `).get(normalizedActivationId, normalizedAgentId)) {
        return Object.freeze({ status: "unchanged", applied: 0, activationId: normalizedActivationId, states: [] });
      }
      const selectState = this.database.prepare(`
        SELECT * FROM memory_recall_reactivation_state
        WHERE agent_id = ? AND memory_id = ?
      `);
      const upsertState = this.database.prepare(`
        INSERT INTO memory_recall_reactivation_state (
          memory_id, agent_id, value, activation_count, policy_version,
          last_trace_id, last_activated_at, created_at, updated_at
        ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
        ON CONFLICT(memory_id) DO UPDATE SET
          value = excluded.value,
          activation_count = memory_recall_reactivation_state.activation_count + 1,
          policy_version = excluded.policy_version,
          last_trace_id = excluded.last_trace_id,
          last_activated_at = excluded.last_activated_at,
          updated_at = excluded.updated_at
      `);
      const changed = [];
      const validMemoryIds = [];
      for (const memoryId of memoryIds) {
        const memory = this.getMemory(memoryId);
        if (!memory || memory.agent_id !== normalizedAgentId) continue;
        validMemoryIds.push(memoryId);
        const previous = normalizeRecallReactivationState(
          selectState.get(normalizedAgentId, memoryId),
        );
        if (normalizedTraceId && previous?.last_trace_id === normalizedTraceId) continue;
        const previousTime = Date.parse(previous?.last_activated_at || "");
        const elapsedDays = Number.isFinite(previousTime)
          ? Math.max(0, (Date.parse(normalizedTimestamp) - previousTime) / 86_400_000)
          : 0;
        const compatiblePreviousValue = previous?.policy_version === policyVersion
          ? previous.value
          : 0;
        const decayedValue = compatiblePreviousValue * shiftedPowerLawRetention(
          elapsedDays,
          { scaleDays, decayExponent },
        );
        const remainingCapacityRatio = 1 - decayedValue / maximumActivation;
        const nextValue = Math.min(maximumActivation, Math.max(
          0,
          decayedValue + activationGain * Math.max(0, remainingCapacityRatio),
        ));
        upsertState.run(
          memoryId,
          normalizedAgentId,
          nextValue,
          policyVersion,
          normalizedTraceId || null,
          normalizedTimestamp,
          previous?.created_at || normalizedTimestamp,
          normalizedTimestamp,
        );
        changed.push(this.getMemoryRecallReactivationState(normalizedAgentId, memoryId));
      }
      this.database.prepare(`
        INSERT INTO memory_recall_reactivation_receipts
          (activation_id, agent_id, memory_ids_json, policy_version, trace_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(normalizedActivationId, normalizedAgentId, json(validMemoryIds, []), policyVersion,
        normalizedTraceId || null, normalizedTimestamp);
      return Object.freeze({
        status: changed.length ? "applied" : "unchanged",
        applied: changed.length,
        activationId: normalizedActivationId,
        traceId: normalizedTraceId || null,
        states: changed,
      });
    });
  },

  recordRetrievalFeedback({
    id = "",
    agentId,
    traceId,
    signal,
    targetMemoryIds = [],
    note = "",
    metadata = {},
    createdAt = "",
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedTraceId = clean(traceId);
    const normalizedSignal = clean(signal);
    if (!normalizedAgentId || !normalizedTraceId || !normalizedSignal) {
      throw new Error("Retrieval feedback requires agentId, traceId, and signal.");
    }
    if (!RETRIEVAL_FEEDBACK_SIGNALS.includes(normalizedSignal)) {
      throw new Error(`Unknown retrieval feedback signal: ${normalizedSignal}.`);
    }
    if (!this.getRetrievalTrace(normalizedAgentId, normalizedTraceId)) {
      throw new Error("Retrieval trace does not exist for this Agent.");
    }
    const normalizedTargetIds = cleanStringList(targetMemoryIds);
    if (normalizedTargetIds.some((memoryId) => {
      const memory = this.getMemory(memoryId);
      return !memory || memory.agent_id !== normalizedAgentId;
    })) {
      throw new Error("Retrieval feedback targets must exist for the same Agent.");
    }
    const feedbackId = clean(id) || `feedback-${randomUUID()}`;
    this.database.prepare(`
      INSERT INTO memory_retrieval_feedback (
        id, trace_id, agent_id, signal, target_memory_ids_json,
        note, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      feedbackId,
      normalizedTraceId,
      normalizedAgentId,
      normalizedSignal,
      json(normalizedTargetIds, []),
      clean(note),
      json(metadata && typeof metadata === "object" ? metadata : {}, {}),
      clean(createdAt) || nowIso(),
    );
    return normalizeRetrievalFeedback(this.database.prepare(`
      SELECT * FROM memory_retrieval_feedback WHERE id = ?
    `).get(feedbackId));
  },

  listRetrievalFeedback(agentId, traceId) {
    const normalizedAgentId = clean(agentId);
    const normalizedTraceId = clean(traceId);
    if (!normalizedAgentId || !normalizedTraceId) {
      throw new Error("listRetrievalFeedback requires agentId and traceId.");
    }
    return this.database.prepare(`
      SELECT * FROM memory_retrieval_feedback
      WHERE agent_id = ? AND trace_id = ?
      ORDER BY created_at ASC
    `).all(normalizedAgentId, normalizedTraceId).map(normalizeRetrievalFeedback);
  },

  findLatestUnboundRetrievalTrace(agentId, sessionId) {
    const normalizedAgentId = clean(agentId);
    const normalizedSessionId = clean(sessionId);
    if (!normalizedAgentId || !normalizedSessionId) {
      throw new Error("Finding an unbound retrieval trace requires agentId and sessionId.");
    }
    return normalizeRetrievalTrace(this.database.prepare(`
      SELECT trace.*
      FROM memory_retrieval_traces AS trace
      WHERE trace.agent_id = ?
        AND trace.result_status = 'ready'
        AND json_array_length(trace.selected_ids_json) > 0
        AND COALESCE(
          json_extract(trace.metadata_json, '$.runtimeSessionKey'),
          json_extract(trace.metadata_json, '$.runtimeSessionId')
        ) = ?
        AND NOT EXISTS (
          SELECT 1 FROM memory_retrieval_usage_requests AS request
          WHERE request.agent_id = trace.agent_id AND request.trace_id = trace.id
        )
      ORDER BY trace.created_at DESC, trace.id DESC
      LIMIT 1
    `).get(normalizedAgentId, normalizedSessionId));
  },

  setRetrievalSessionHead({ agentId, sessionId, traceId = "", updatedAt = "" } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedSessionId = clean(sessionId);
    const normalizedTraceId = clean(traceId);
    if (!normalizedAgentId || !normalizedSessionId) {
      throw new Error("Retrieval session head requires agentId and sessionId.");
    }
    if (!normalizedTraceId) {
      this.database.prepare(`
        DELETE FROM memory_retrieval_session_heads WHERE agent_id = ? AND session_id = ?
      `).run(normalizedAgentId, normalizedSessionId);
      return null;
    }
    const trace = this.getRetrievalTrace(normalizedAgentId, normalizedTraceId);
    if (!trace || trace.result_status !== "ready" || !trace.selectedIds.length) {
      throw new Error("Retrieval session head requires a ready trace with selected memories.");
    }
    const traceSessionId = clean(
      trace.metadata?.runtimeSessionKey || trace.metadata?.runtimeSessionId,
    );
    if (traceSessionId && traceSessionId !== normalizedSessionId) {
      throw new Error("Retrieval session head does not match its trace session.");
    }
    this.database.prepare(`
      INSERT INTO memory_retrieval_session_heads (agent_id, session_id, trace_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id, session_id) DO UPDATE SET
        trace_id = excluded.trace_id,
        updated_at = excluded.updated_at
    `).run(
      normalizedAgentId,
      normalizedSessionId,
      normalizedTraceId,
      clean(updatedAt) || nowIso(),
    );
    return this.getRetrievalSessionHead(normalizedAgentId, normalizedSessionId);
  },

  getRetrievalSessionHead(agentId, sessionId) {
    const normalizedAgentId = clean(agentId);
    const normalizedSessionId = clean(sessionId);
    if (!normalizedAgentId || !normalizedSessionId) return null;
    const row = this.database.prepare(`
      SELECT * FROM memory_retrieval_session_heads
      WHERE agent_id = ? AND session_id = ?
    `).get(normalizedAgentId, normalizedSessionId);
    return row ? { ...row } : null;
  },

  bindRetrievalUsageResponse({
    agentId,
    sessionId,
    responseText,
    metadata = {},
    createdAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedSessionId = clean(sessionId);
    if (!normalizedAgentId || !normalizedSessionId) {
      throw new Error("Binding retrieval usage requires agentId and sessionId.");
    }
    return this.transaction(() => {
      const head = this.getRetrievalSessionHead(normalizedAgentId, normalizedSessionId);
      if (!head) return null;
      const request = this.recordRetrievalUsageRequest({
        agentId: normalizedAgentId,
        traceId: head.trace_id,
        sessionId: normalizedSessionId,
        responseText,
        metadata,
        createdAt,
      });
      this.setRewardSessionHead({
        agentId: normalizedAgentId,
        sessionId: normalizedSessionId,
        usageRequestId: request.id,
        updatedAt: createdAt,
      });
      this.setRetrievalSessionHead({
        agentId: normalizedAgentId,
        sessionId: normalizedSessionId,
        traceId: "",
      });
      return request;
    });
  },

  recordRetrievalUsageRequest({
    id = "",
    agentId,
    traceId,
    sessionId,
    responseText,
    metadata = {},
    createdAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedTraceId = clean(traceId);
    const normalizedSessionId = clean(sessionId);
    const normalizedResponse = clean(responseText);
    if (!normalizedAgentId || !normalizedTraceId || !normalizedSessionId || !normalizedResponse) {
      throw new Error("Retrieval usage request requires agentId, traceId, sessionId, and responseText.");
    }
    const trace = this.getRetrievalTrace(normalizedAgentId, normalizedTraceId);
    if (!trace || trace.result_status !== "ready" || !trace.selectedIds.length) {
      throw new Error("Retrieval usage request requires a ready trace with selected memories.");
    }
    const traceSessionId = clean(
      trace.metadata?.runtimeSessionKey || trace.metadata?.runtimeSessionId,
    );
    if (traceSessionId && traceSessionId !== normalizedSessionId) {
      throw new Error("Retrieval usage request session does not match its trace.");
    }
    const responseHash = createHash("sha256").update(normalizedResponse).digest("hex");
    const existing = normalizeRetrievalUsageRequest(this.database.prepare(`
      SELECT * FROM memory_retrieval_usage_requests
      WHERE agent_id = ? AND trace_id = ?
    `).get(normalizedAgentId, normalizedTraceId));
    if (existing) {
      if (existing.session_id !== normalizedSessionId || existing.response_hash !== responseHash) {
        throw new Error("Retrieval trace is already bound to a different response.");
      }
      return { ...existing, wasInserted: false };
    }
    const requestId = clean(id) || stableId(
      "retrieval-usage-request",
      normalizedAgentId,
      normalizedTraceId,
    );
    const timestamp = clean(createdAt) || nowIso();
    this.database.prepare(`
      INSERT INTO memory_retrieval_usage_requests (
        id, trace_id, agent_id, session_id, response_text, response_hash,
        status, result_json, error_message, metadata_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', '{}', '', ?, ?, ?)
    `).run(
      requestId,
      normalizedTraceId,
      normalizedAgentId,
      normalizedSessionId,
      normalizedResponse,
      responseHash,
      canonicalJson(metadata, {}),
      timestamp,
      timestamp,
    );
    return { ...this.getRetrievalUsageRequest(normalizedAgentId, requestId), wasInserted: true };
  },

  getRetrievalUsageRequest(agentId, requestId) {
    return normalizeRetrievalUsageRequest(this.database.prepare(`
      SELECT * FROM memory_retrieval_usage_requests
      WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(requestId)));
  },

  listRetrievalUsageRequests(agentId, {
    statuses = [],
    sessionId = "",
    limit = 100,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listRetrievalUsageRequests requires agentId.");
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    const normalizedStatuses = cleanStringList(statuses);
    if (normalizedStatuses.length) {
      clauses.push(`status IN (${normalizedStatuses.map(() => "?").join(", ")})`);
      parameters.push(...normalizedStatuses);
    }
    if (clean(sessionId)) {
      clauses.push("session_id = ?");
      parameters.push(clean(sessionId));
    }
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    return this.database.prepare(`
      SELECT * FROM memory_retrieval_usage_requests
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at ASC, id ASC
      LIMIT ?
    `).all(...parameters, maximum).map(normalizeRetrievalUsageRequest);
  },

  recordRetrievalUsageAnalysisRun({
    id = "",
    agentId,
    requestId,
    traceId,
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
    const normalizedRequestId = clean(requestId);
    const normalizedTraceId = clean(traceId);
    const normalizedStatus = clean(status);
    const normalizedInputHash = clean(inputHash);
    if (!normalizedAgentId || !normalizedRequestId || !normalizedTraceId
      || !clean(promptVersion) || !clean(schemaVersion)
      || normalizedInputHash.length !== 64
      || !["completed", "rejected", "failed"].includes(normalizedStatus)) {
      throw new Error("Retrieval usage analysis run is incomplete.");
    }
    const request = this.getRetrievalUsageRequest(normalizedAgentId, normalizedRequestId);
    if (!request || request.trace_id !== normalizedTraceId) {
      throw new Error("Retrieval usage analysis run does not match its request.");
    }
    const runId = clean(id) || `retrieval-usage-run-${randomUUID()}`;
    this.database.prepare(`
      INSERT INTO memory_retrieval_usage_analysis_runs (
        id, request_id, trace_id, agent_id, provider, model,
        prompt_version, schema_version, input_hash, status,
        output_json, usage_json, request_external_id, duration_ms,
        error_message, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      runId,
      normalizedRequestId,
      normalizedTraceId,
      normalizedAgentId,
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
    return normalizeRetrievalUsageAnalysisRun(this.database.prepare(`
      SELECT * FROM memory_retrieval_usage_analysis_runs WHERE id = ?
    `).get(runId));
  },

  resolveRetrievalUsageRequest({
    agentId,
    requestId,
    status,
    result = {},
    errorMessage = "",
    resolvedAt = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedRequestId = clean(requestId);
    const normalizedStatus = clean(status);
    if (!normalizedAgentId || !normalizedRequestId
      || !["completed", "blocked", "cancelled"].includes(normalizedStatus)) {
      throw new Error("Resolving retrieval usage request requires a terminal status.");
    }
    const timestamp = clean(resolvedAt) || nowIso();
    const update = this.database.prepare(`
      UPDATE memory_retrieval_usage_requests
      SET status = ?, result_json = ?, error_message = ?, resolved_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'pending'
    `).run(
      normalizedStatus,
      canonicalJson(result, {}),
      clean(errorMessage),
      timestamp,
      timestamp,
      normalizedAgentId,
      normalizedRequestId,
    );
    if (Number(update.changes || 0) !== 1) {
      throw new Error("Retrieval usage request is missing or no longer pending.");
    }
    return this.getRetrievalUsageRequest(normalizedAgentId, normalizedRequestId);
  },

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

  listMemoryRetrievalStats(agentId, {
    memoryIds = [],
    limit = 200,
    requireComplete = false,
    windowStart = "",
    windowEnd = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listMemoryRetrievalStats requires agentId.");
    const requestedIds = cleanStringList(memoryIds);
    const window = normalizeTimeWindow(windowStart, windowEnd);
    const traceClauses = ["trace.agent_id = ?", "trace.result_status = 'ready'"];
    const traceParameters = [normalizedAgentId];
    if (window.start) {
      traceClauses.push("trace.created_at >= ?");
      traceParameters.push(window.start);
    }
    if (window.end) {
      traceClauses.push("trace.created_at < ?");
      traceParameters.push(window.end);
    }
    if (requestedIds.length) {
      traceClauses.push(`node.id IN (${requestedIds.map(() => "?").join(", ")})`);
      traceParameters.push(...requestedIds);
    }
    const feedbackClauses = ["feedback.agent_id = ?"];
    const feedbackParameters = [normalizedAgentId];
    if (window.start) {
      feedbackClauses.push("feedback.created_at >= ?");
      feedbackParameters.push(window.start);
    }
    if (window.end) {
      feedbackClauses.push("feedback.created_at < ?");
      feedbackParameters.push(window.end);
    }
    if (requestedIds.length) {
      feedbackClauses.push(`node.id IN (${requestedIds.map(() => "?").join(", ")})`);
      feedbackParameters.push(...requestedIds);
    }
    const selectedRows = this.database.prepare(`
      SELECT item.value AS memory_id, COUNT(DISTINCT trace.id) AS selected_count,
             MAX(trace.created_at) AS last_selected_at
      FROM memory_retrieval_traces AS trace
      JOIN json_each(trace.selected_ids_json) AS item
      JOIN memory_nodes AS node ON node.id = item.value AND node.agent_id = trace.agent_id
      WHERE ${traceClauses.join(" AND ")}
      GROUP BY item.value
    `).all(...traceParameters);
    const seedRows = this.database.prepare(`
      SELECT item.value AS memory_id, COUNT(DISTINCT trace.id) AS seed_count,
             MAX(trace.created_at) AS last_seeded_at
      FROM memory_retrieval_traces AS trace
      JOIN json_each(trace.seed_ids_json) AS item
      JOIN memory_nodes AS node ON node.id = item.value AND node.agent_id = trace.agent_id
      WHERE ${traceClauses.join(" AND ")}
      GROUP BY item.value
    `).all(...traceParameters);
    const feedbackRows = this.database.prepare(`
      SELECT item.value AS memory_id, feedback.signal,
             COUNT(DISTINCT feedback.id) AS signal_count,
             MAX(feedback.created_at) AS last_feedback_at
      FROM memory_retrieval_feedback AS feedback
      JOIN json_each(feedback.target_memory_ids_json) AS item
      JOIN memory_nodes AS node ON node.id = item.value AND node.agent_id = feedback.agent_id
      WHERE ${feedbackClauses.join(" AND ")}
      GROUP BY item.value, feedback.signal
    `).all(...feedbackParameters);
    const stats = new Map();
    const ensure = (memoryId) => {
      if (!stats.has(memoryId)) {
        stats.set(memoryId, {
          memoryId,
          selectedCount: 0,
          seedCount: 0,
          lastSelectedAt: null,
          lastSeededAt: null,
          lastFeedbackAt: null,
          feedback: Object.fromEntries(RETRIEVAL_FEEDBACK_SIGNALS.map((signal) => [signal, 0])),
        });
      }
      return stats.get(memoryId);
    };
    if (requestedIds.length) {
      const existing = this.database.prepare(`
        SELECT id FROM memory_nodes
        WHERE agent_id = ? AND id IN (${requestedIds.map(() => "?").join(", ")})
      `).all(normalizedAgentId, ...requestedIds);
      for (const row of existing) ensure(row.id);
    }
    for (const row of selectedRows) {
      const item = ensure(row.memory_id);
      item.selectedCount = Number(row.selected_count || 0);
      item.lastSelectedAt = row.last_selected_at || null;
    }
    for (const row of seedRows) {
      const item = ensure(row.memory_id);
      item.seedCount = Number(row.seed_count || 0);
      item.lastSeededAt = row.last_seeded_at || null;
    }
    for (const row of feedbackRows) {
      const item = ensure(row.memory_id);
      item.feedback[row.signal] = Number(row.signal_count || 0);
      if (!item.lastFeedbackAt || row.last_feedback_at > item.lastFeedbackAt) {
        item.lastFeedbackAt = row.last_feedback_at || null;
      }
    }
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 200)));
    const values = [...stats.values()]
      .sort((left, right) => (
        String(right.lastSelectedAt || "").localeCompare(String(left.lastSelectedAt || ""))
        || right.selectedCount - left.selectedCount
        || left.memoryId.localeCompare(right.memoryId)
      ));
    if (requireComplete && values.length > maximum) {
      throw new Error(`Memory retrieval stats exceed the complete-result limit of ${maximum}.`);
    }
    return values.slice(0, maximum);
  },

  listEdgeRetrievalStats(agentId, {
    edgeIds = [],
    limit = 200,
    windowStart = "",
    windowEnd = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listEdgeRetrievalStats requires agentId.");
    const requestedIds = cleanStringList(edgeIds);
    const window = normalizeTimeWindow(windowStart, windowEnd);
    const traceClauses = ["trace.agent_id = ?", "trace.result_status = 'ready'"];
    const traceParameters = [normalizedAgentId];
    if (window.start) {
      traceClauses.push("trace.created_at >= ?");
      traceParameters.push(window.start);
    }
    if (window.end) {
      traceClauses.push("trace.created_at < ?");
      traceParameters.push(window.end);
    }
    if (requestedIds.length) {
      traceClauses.push(`stored_edge.id IN (${requestedIds.map(() => "?").join(", ")})`);
      traceParameters.push(...requestedIds);
    }
    const feedbackClauses = ["feedback.agent_id = ?"];
    const feedbackParameters = [normalizedAgentId];
    if (window.start) {
      feedbackClauses.push("feedback.created_at >= ?");
      feedbackParameters.push(window.start);
    }
    if (window.end) {
      feedbackClauses.push("feedback.created_at < ?");
      feedbackParameters.push(window.end);
    }
    if (requestedIds.length) {
      feedbackClauses.push(`stored_edge.id IN (${requestedIds.map(() => "?").join(", ")})`);
      feedbackParameters.push(...requestedIds);
    }
    const traversalRows = this.database.prepare(`
      SELECT stored_edge.id AS edge_id,
             stored_edge.from_memory_id, stored_edge.to_memory_id, stored_edge.relation,
             COUNT(DISTINCT trace.id) AS traversed_count,
             MAX(trace.created_at) AS last_traversed_at
      FROM memory_retrieval_traces AS trace
      JOIN json_each(trace.paths_json) AS selected_path ON 1 = 1
      JOIN json_each(selected_path.value, '$.edges') AS path_edge ON 1 = 1
      JOIN memory_edges AS stored_edge
        ON stored_edge.id = json_extract(path_edge.value, '$.edgeId')
       AND stored_edge.agent_id = trace.agent_id
      WHERE ${traceClauses.join(" AND ")}
      GROUP BY stored_edge.id
    `).all(...traceParameters);
    const feedbackRows = this.database.prepare(`
      SELECT stored_edge.id AS edge_id, feedback.signal,
             COUNT(DISTINCT feedback.id) AS signal_count,
             MAX(feedback.created_at) AS last_feedback_at
      FROM memory_retrieval_feedback AS feedback
      JOIN memory_retrieval_traces AS trace
        ON trace.id = feedback.trace_id AND trace.agent_id = feedback.agent_id
      JOIN json_each(feedback.target_memory_ids_json) AS target_memory ON 1 = 1
      JOIN json_each(trace.paths_json) AS selected_path
        ON json_extract(selected_path.value, '$.memoryId') = target_memory.value
      JOIN json_each(selected_path.value, '$.edges') AS path_edge ON 1 = 1
      JOIN memory_edges AS stored_edge
        ON stored_edge.id = json_extract(path_edge.value, '$.edgeId')
       AND stored_edge.agent_id = feedback.agent_id
      WHERE ${feedbackClauses.join(" AND ")}
      GROUP BY stored_edge.id, feedback.signal
    `).all(...feedbackParameters);
    const stats = new Map();
    const ensure = ({
      edge_id: edgeId,
      from_memory_id: fromMemoryId = "",
      to_memory_id: toMemoryId = "",
      relation = "",
    }) => {
      if (!stats.has(edgeId)) {
        stats.set(edgeId, {
          edgeId,
          fromMemoryId,
          toMemoryId,
          relation,
          traversedCount: 0,
          lastTraversedAt: null,
          lastFeedbackAt: null,
          feedback: Object.fromEntries(RETRIEVAL_FEEDBACK_SIGNALS.map((signal) => [signal, 0])),
        });
      }
      return stats.get(edgeId);
    };
    if (requestedIds.length) {
      const existing = this.database.prepare(`
        SELECT id AS edge_id, from_memory_id, to_memory_id, relation
        FROM memory_edges
        WHERE agent_id = ? AND id IN (${requestedIds.map(() => "?").join(", ")})
      `).all(normalizedAgentId, ...requestedIds);
      for (const row of existing) ensure(row);
    }
    for (const row of traversalRows) {
      const item = ensure(row);
      item.traversedCount = Number(row.traversed_count || 0);
      item.lastTraversedAt = row.last_traversed_at || null;
    }
    for (const row of feedbackRows) {
      const item = ensure(row);
      item.feedback[row.signal] = Number(row.signal_count || 0);
      if (!item.lastFeedbackAt || row.last_feedback_at > item.lastFeedbackAt) {
        item.lastFeedbackAt = row.last_feedback_at || null;
      }
    }
    return [...stats.values()]
      .sort((left, right) => (
        String(right.lastTraversedAt || "").localeCompare(String(left.lastTraversedAt || ""))
        || right.traversedCount - left.traversedCount
        || left.edgeId.localeCompare(right.edgeId)
      ))
      .slice(0, Math.min(500, Math.max(1, Math.trunc(Number(limit) || 200))));
  },

  listEdgeRetrievalStatsByView(agentId, {
    edgeIds = [],
    intentViews = [],
    limit = 500,
    requireComplete = false,
    windowStart = "",
    windowEnd = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listEdgeRetrievalStatsByView requires agentId.");
    const requestedIds = cleanStringList(edgeIds);
    const requestedViews = cleanStringList(intentViews);
    const window = normalizeTimeWindow(windowStart, windowEnd);
    const viewExpression = "COALESCE(NULLIF(json_extract(path_edge.value, '$.relationView'), ''), 'unknown')";
    const buildConditions = (timeAlias) => {
      const clauses = [`${timeAlias}.agent_id = ?`];
      const parameters = [normalizedAgentId];
      if (timeAlias === "trace") clauses.push("trace.result_status = 'ready'");
      if (window.start) {
        clauses.push(`${timeAlias}.created_at >= ?`);
        parameters.push(window.start);
      }
      if (window.end) {
        clauses.push(`${timeAlias}.created_at < ?`);
        parameters.push(window.end);
      }
      if (requestedIds.length) {
        clauses.push(`stored_edge.id IN (${requestedIds.map(() => "?").join(", ")})`);
        parameters.push(...requestedIds);
      }
      if (requestedViews.length) {
        clauses.push(`${viewExpression} IN (${requestedViews.map(() => "?").join(", ")})`);
        parameters.push(...requestedViews);
      }
      return { clauses, parameters };
    };
    const traversalFilter = buildConditions("trace");
    const feedbackFilter = buildConditions("feedback");
    const traversalRows = this.database.prepare(`
      SELECT stored_edge.id AS edge_id,
             stored_edge.from_memory_id, stored_edge.to_memory_id, stored_edge.relation,
             ${viewExpression} AS intent_view,
             COUNT(DISTINCT trace.id) AS traversed_count,
             MAX(trace.created_at) AS last_traversed_at
      FROM memory_retrieval_traces AS trace
      JOIN json_each(trace.paths_json) AS selected_path ON 1 = 1
      JOIN json_each(selected_path.value, '$.edges') AS path_edge ON 1 = 1
      JOIN memory_edges AS stored_edge
        ON stored_edge.id = json_extract(path_edge.value, '$.edgeId')
       AND stored_edge.agent_id = trace.agent_id
      WHERE ${traversalFilter.clauses.join(" AND ")}
      GROUP BY stored_edge.id, intent_view
    `).all(...traversalFilter.parameters);
    const feedbackRows = this.database.prepare(`
      SELECT stored_edge.id AS edge_id,
             stored_edge.from_memory_id, stored_edge.to_memory_id, stored_edge.relation,
             ${viewExpression} AS intent_view, feedback.signal,
             COUNT(DISTINCT feedback.id) AS signal_count,
             MAX(feedback.created_at) AS last_feedback_at
      FROM memory_retrieval_feedback AS feedback
      JOIN memory_retrieval_traces AS trace
        ON trace.id = feedback.trace_id AND trace.agent_id = feedback.agent_id
      JOIN json_each(feedback.target_memory_ids_json) AS target_memory ON 1 = 1
      JOIN json_each(trace.paths_json) AS selected_path
        ON json_extract(selected_path.value, '$.memoryId') = target_memory.value
      JOIN json_each(selected_path.value, '$.edges') AS path_edge ON 1 = 1
      JOIN memory_edges AS stored_edge
        ON stored_edge.id = json_extract(path_edge.value, '$.edgeId')
       AND stored_edge.agent_id = feedback.agent_id
      WHERE ${feedbackFilter.clauses.join(" AND ")}
      GROUP BY stored_edge.id, intent_view, feedback.signal
    `).all(...feedbackFilter.parameters);
    const stats = new Map();
    const ensure = (row) => {
      const key = `${row.edge_id}\u001f${row.intent_view}`;
      if (!stats.has(key)) {
        stats.set(key, {
          edgeId: row.edge_id,
          fromMemoryId: row.from_memory_id || "",
          toMemoryId: row.to_memory_id || "",
          relation: row.relation || "",
          intentView: row.intent_view,
          traversedCount: 0,
          lastTraversedAt: null,
          lastFeedbackAt: null,
          feedback: Object.fromEntries(RETRIEVAL_FEEDBACK_SIGNALS.map((signal) => [signal, 0])),
        });
      }
      return stats.get(key);
    };
    if (requestedIds.length && requestedViews.length) {
      const existing = this.database.prepare(`
        SELECT id AS edge_id, from_memory_id, to_memory_id, relation
        FROM memory_edges
        WHERE agent_id = ? AND id IN (${requestedIds.map(() => "?").join(", ")})
      `).all(normalizedAgentId, ...requestedIds);
      for (const row of existing) {
        for (const intentView of requestedViews) ensure({ ...row, intent_view: intentView });
      }
    }
    for (const row of traversalRows) {
      const item = ensure(row);
      item.traversedCount = Number(row.traversed_count || 0);
      item.lastTraversedAt = row.last_traversed_at || null;
    }
    for (const row of feedbackRows) {
      const item = ensure(row);
      item.feedback[row.signal] = Number(row.signal_count || 0);
      if (!item.lastFeedbackAt || row.last_feedback_at > item.lastFeedbackAt) {
        item.lastFeedbackAt = row.last_feedback_at || null;
      }
    }
    const maximum = Math.min(2000, Math.max(1, Math.trunc(Number(limit) || 500)));
    const values = [...stats.values()]
      .sort((left, right) => (
        String(right.lastTraversedAt || "").localeCompare(String(left.lastTraversedAt || ""))
        || right.traversedCount - left.traversedCount
        || left.edgeId.localeCompare(right.edgeId)
        || left.intentView.localeCompare(right.intentView)
      ));
    if (requireComplete && values.length > maximum) {
      throw new Error(`Edge retrieval stats exceed the complete-result limit of ${maximum}.`);
    }
    return values.slice(0, maximum);
  },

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

  previewRewardCreditApplication({ agentId, observationId, policy } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedObservationId = clean(observationId);
    if (!normalizedAgentId || !normalizedObservationId) {
      throw new Error("Reward application preview requires agentId and observationId.");
    }
    const normalizedPolicy = normalizeRewardApplicationPolicy(policy);
    const observation = this.getRewardObservation(normalizedAgentId, normalizedObservationId);
    if (!observation || observation.status !== "analyzed") {
      throw new Error("Reward application preview requires an analyzed observation.");
    }
    const memoryProposals = this.listRewardCreditProposals(normalizedAgentId, {
      observationId: normalizedObservationId,
      statuses: ["eligible"],
      limit: 500,
    });
    const pathProposals = this.listRewardPathCreditProposals(normalizedAgentId, {
      observationId: normalizedObservationId,
      statuses: ["eligible"],
      limit: 5000,
    });
    if (!memoryProposals.length) {
      throw new Error("Reward application preview has no eligible memory credit proposals.");
    }
    if (memoryProposals.some((proposal) => (
      !normalizedPolicy.allowedCreditPolicyVersions.includes(proposal.policy_version)
    ))) {
      throw new Error("Reward application encountered a memory credit policy version that was not approved.");
    }
    if (pathProposals.some((proposal) => (
      !normalizedPolicy.allowedPathPolicyVersions.includes(proposal.policy_version)
    ))) {
      throw new Error("Reward application encountered a path policy version that was not approved.");
    }
    const targets = new Map();
    const addTarget = ({ targetType, targetId, contextKey = "", delta, sourceProposalType, sourceProposalId }) => {
      const key = `${targetType}\u001f${targetId}\u001f${contextKey}`;
      if (!targets.has(key)) {
        targets.set(key, {
          targetType,
          targetId,
          contextKey,
          delta: 0,
          sourceProposalType,
          sourceProposalIds: [],
        });
      }
      const target = targets.get(key);
      if (target.sourceProposalType !== sourceProposalType) {
        throw new Error("Reward application target mixed incompatible proposal types.");
      }
      target.delta += Number(delta) || 0;
      target.sourceProposalIds.push(sourceProposalId);
    };
    for (const proposal of memoryProposals) {
      const memory = this.getMemory(proposal.memory_id);
      if (!memory || memory.agent_id !== normalizedAgentId || memory.status !== "active") {
        throw new Error(`Reward target memory ${proposal.memory_id} is no longer active.`);
      }
      if (proposal.proposed_consolidation_delta > 0) {
        addTarget({
          targetType: "consolidation",
          targetId: proposal.memory_id,
          delta: proposal.proposed_consolidation_delta,
          sourceProposalType: "memory",
          sourceProposalId: proposal.id,
        });
      }
      if (proposal.proposed_utility_delta !== 0) {
        if (!clean(proposal.context_key)) {
          throw new Error("Reward context utility requires an explicit context key.");
        }
        addTarget({
          targetType: "context-utility",
          targetId: proposal.memory_id,
          contextKey: proposal.context_key,
          delta: proposal.proposed_utility_delta,
          sourceProposalType: "memory",
          sourceProposalId: proposal.id,
        });
      }
    }
    for (const proposal of pathProposals) {
      const edge = this.database.prepare(`
        SELECT 1 AS exists_flag FROM memory_edges WHERE agent_id = ? AND id = ?
      `).get(normalizedAgentId, proposal.edge_id);
      if (!edge) throw new Error(`Reward path edge ${proposal.edge_id} is no longer available.`);
      if (proposal.proposed_utility_delta === 0) continue;
      addTarget({
        targetType: "relation-utility",
        targetId: proposal.edge_id,
        contextKey: proposal.context_key,
        delta: proposal.proposed_utility_delta,
        sourceProposalType: "path",
        sourceProposalId: proposal.id,
      });
    }
    const changes = [...targets.values()].map((target) => {
      const section = target.targetType === "consolidation"
        ? normalizedPolicy.consolidation
        : target.targetType === "context-utility"
          ? normalizedPolicy.contextUtility
          : normalizedPolicy.relationUtility;
      const state = target.targetType === "consolidation"
        ? this.getMemoryConsolidationState(normalizedAgentId, target.targetId)
        : target.targetType === "context-utility"
          ? this.getMemoryContextUtilityState(
            normalizedAgentId,
            target.targetId,
            target.contextKey,
          )
          : this.getEdgeRelationUtilityState(
            normalizedAgentId,
            target.targetId,
            target.contextKey,
          );
      const currentValue = state?.value ?? section.initialValue;
      const appliedValue = boundedRewardStateChange(currentValue, target.delta, section);
      return {
        ...target,
        sourceProposalIds: [...new Set(target.sourceProposalIds)].sort(),
        currentValue,
        appliedValue,
        previousState: {
          exists: Boolean(state),
          value: state?.value ?? null,
          policyVersion: state?.policy_version || "",
          applicationId: state?.last_application_id || "",
          observationWindowId: state?.last_observation_window_id || "",
          appliedAt: state?.last_applied_at || null,
        },
      };
    }).filter((change) => !sameNumericValue(change.currentValue, change.appliedValue));
    if (!changes.length) {
      throw new Error("Reward application preview has no bounded state changes to apply.");
    }
    const input = {
      agentId: normalizedAgentId,
      observationId: normalizedObservationId,
      policy: normalizedPolicy,
      memoryProposals: memoryProposals.map((proposal) => ({
        id: proposal.id,
        memoryId: proposal.memory_id,
        contextKey: proposal.context_key,
        policyVersion: proposal.policy_version,
        rewardValue: proposal.reward_value,
        proposedConsolidationDelta: proposal.proposed_consolidation_delta,
        proposedUtilityDelta: proposal.proposed_utility_delta,
      })),
      pathProposals: pathProposals.map((proposal) => ({
        id: proposal.id,
        memoryCreditProposalId: proposal.memory_credit_proposal_id,
        memoryId: proposal.memory_id,
        edgeId: proposal.edge_id,
        contextKey: proposal.context_key,
        policyVersion: proposal.policy_version,
        eligibilityWeight: proposal.eligibility_weight,
        distanceFromTarget: proposal.distance_from_target,
        proposedUtilityDelta: proposal.proposed_utility_delta,
      })),
      changes,
    };
    return {
      agentId: normalizedAgentId,
      observationId: normalizedObservationId,
      policyVersion: normalizedPolicy.version,
      inputHash: canonicalHash(input),
      changes,
      eligibleMemoryProposalIds: memoryProposals.map((proposal) => proposal.id),
      eligiblePathProposalIds: pathProposals.map((proposal) => proposal.id),
      skippedCount: memoryProposals.length + pathProposals.length
        - new Set(changes.flatMap((change) => change.sourceProposalIds)).size,
      automaticStateMutationAllowed: false,
    };
  },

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

export const retrievalContextAndEmbeddingMethods = {
  getCurrentMemoryRetrievalContext(memoryId, { policyVersion = "" } = {}) {
    const memory = this.getMemory(clean(memoryId));
    if (!memory) return null;
    const sourceHash = memoryRetrievalContextSourceHash(memory);
    const normalizedPolicyVersion = clean(policyVersion);
    const row = normalizedPolicyVersion
      ? this.database.prepare(`
        SELECT * FROM memory_retrieval_contexts
        WHERE agent_id = ? AND memory_id = ? AND policy_version = ? AND source_hash = ?
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `).get(memory.agent_id, memory.id, normalizedPolicyVersion, sourceHash)
      : this.database.prepare(`
        SELECT * FROM memory_retrieval_contexts
        WHERE agent_id = ? AND memory_id = ? AND source_hash = ?
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `).get(memory.agent_id, memory.id, sourceHash);
    return normalizeRetrievalContext(row);
  },

  listMemoryRetrievalContexts({ agentId, memoryId = "", limit = 100 } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedMemoryId = clean(memoryId);
    if (!normalizedAgentId) throw new Error("Listing retrieval contexts requires agentId.");
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    const rows = normalizedMemoryId
      ? this.database.prepare(`
        SELECT * FROM memory_retrieval_contexts
        WHERE agent_id = ? AND memory_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `).all(normalizedAgentId, normalizedMemoryId, maximum)
      : this.database.prepare(`
        SELECT * FROM memory_retrieval_contexts
        WHERE agent_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `).all(normalizedAgentId, maximum);
    return rows.map(normalizeRetrievalContext);
  },

  upsertMemoryRetrievalContext({
    agentId,
    memoryId,
    policyVersion,
    sourceHash,
    contextText,
    queryTerms = [],
    personSpans,
    provider = "",
    model = "",
    promptVersion,
    proposalRequestId = "",
    criticRequestId = "",
    usage = {},
    metadata = {},
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedMemoryId = clean(memoryId);
    const normalizedPolicyVersion = clean(policyVersion);
    const normalizedSourceHash = clean(sourceHash);
    const normalizedContextText = String(contextText ?? "").trim().replace(/\s+/gu, " ");
    const terms = new Map();
    for (const [index, term] of queryTerms.entries()) {
      const text = clean(term);
      if (text && !terms.has(text)) terms.set(text, normalizePersonText({ text, personSpans: personSpans?.queryTerms?.[index] }));
    }
    const normalizedQueryTerms = [...terms.keys()].slice(0, 12);
    const coordinates = { context: normalizePersonText({ text: normalizedContextText, personSpans: personSpans?.context }).personSpans,
      queryTerms: normalizedQueryTerms.map(term => terms.get(term).personSpans) };
    const hasCoordinates = coordinates.context.length || coordinates.queryTerms.some(spans => spans.length);
    const normalizedPromptVersion = clean(promptVersion);
    const memory = this.getMemory(normalizedMemoryId);
    if (!memory || memory.agent_id !== normalizedAgentId) {
      throw new Error("Retrieval context requires a memory from the same Agent.");
    }
    if ([...coordinates.context, ...coordinates.queryTerms.flat()].some(span =>
      !personEntity(this, normalizedAgentId, span.entity_id, memory))) {
      throw new RangeError('Retrieval context requires people in the source world.');
    }
    if (!normalizedPolicyVersion) throw new Error("Retrieval context requires policyVersion.");
    if (!/^[a-f0-9]{64}$/u.test(normalizedSourceHash)) {
      throw new Error("Retrieval context requires a SHA-256 sourceHash.");
    }
    if (normalizedSourceHash !== memoryRetrievalContextSourceHash(memory)) {
      throw new Error("Retrieval context source changed before it could be stored.");
    }
    if (normalizedContextText.length < 8 || normalizedContextText.length > 600) {
      throw new Error("Retrieval context must contain between 8 and 600 characters.");
    }
    if (normalizedQueryTerms.some((term) => term.length > 40)) {
      throw new Error("Retrieval context query terms must not exceed 40 characters each.");
    }
    if (!normalizedPromptVersion) throw new Error("Retrieval context requires promptVersion.");
    const contextHash = createHash("sha256")
      .update(canonicalJson({
        contextText: normalizedContextText,
        queryTerms: normalizedQueryTerms,
        ...(hasCoordinates && { personSpans: coordinates }),
      }, {}))
      .digest("hex");
    const id = stableId(
      "retrieval-context",
      normalizedAgentId,
      normalizedMemoryId,
      normalizedPolicyVersion,
      normalizedSourceHash,
    );
    const existing = normalizeRetrievalContext(this.database.prepare(`
      SELECT * FROM memory_retrieval_contexts
      WHERE agent_id = ? AND memory_id = ? AND policy_version = ? AND source_hash = ?
    `).get(
      normalizedAgentId,
      normalizedMemoryId,
      normalizedPolicyVersion,
      normalizedSourceHash,
    ));
    if (existing) {
      if (existing.context_hash !== contextHash) {
        throw new Error("Retrieval context output changed without a policy version change.");
      }
      return { ...existing, wasInserted: false, sourceCurrent: true };
    }
    withEmbeddingInputMutation(this, [normalizedMemoryId], () => {
      const current = this.getMemory(normalizedMemoryId);
      if (!current || normalizedSourceHash !== memoryRetrievalContextSourceHash(current)) {
        throw new Error("Retrieval context source changed before it could be stored.");
      }
      this.database.prepare(`
        INSERT INTO memory_retrieval_contexts (
          id, memory_id, agent_id, policy_version, source_hash, context_hash,
          context_text, query_terms_json, provider, model, prompt_version,
          proposal_request_id, critic_request_id, usage_json, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        normalizedMemoryId,
        normalizedAgentId,
        normalizedPolicyVersion,
        normalizedSourceHash,
        contextHash,
        normalizedContextText,
        json(normalizedQueryTerms, []),
        clean(provider),
        clean(model),
        normalizedPromptVersion,
        clean(proposalRequestId),
        clean(criticRequestId),
        json(usage, {}),
        json({ ...metadata, ...(hasCoordinates && { personSpans: coordinates }) }, {}),
        nowIso(),
      );
      this.syncSearch(normalizedMemoryId);
    });
    return {
      ...this.getCurrentMemoryRetrievalContext(normalizedMemoryId, {
        policyVersion: normalizedPolicyVersion,
      }),
      wasInserted: true,
      sourceCurrent: true,
    };
  },

  upsertEmbedding({
    memoryId,
    model,
    vector,
    contentHash = "",
    sourceMemoryIds = [],
  }) {
    const normalizedMemoryId = clean(memoryId);
    const normalizedModel = clean(model);
    const values = vector instanceof Float32Array
      ? vector
      : Float32Array.from(Array.isArray(vector) ? vector : []);
    if (!normalizedMemoryId || !this.getMemory(normalizedMemoryId)) {
      throw new Error("Embedding requires an existing memoryId.");
    }
    if (!normalizedModel) throw new Error("Embedding requires model.");
    if (!values.length) throw new Error("Embedding vector cannot be empty.");
    const blob = Buffer.from(
      values.buffer.slice(values.byteOffset, values.byteOffset + values.byteLength),
    );
    this.database.prepare(`
      INSERT INTO memory_embeddings (
        memory_id, model, dimensions, content_hash, vector, created_at, source_memory_ids_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(memory_id, model) DO UPDATE SET
        dimensions = excluded.dimensions,
        content_hash = excluded.content_hash,
        vector = excluded.vector,
        source_memory_ids_json = excluded.source_memory_ids_json,
        created_at = excluded.created_at
    `).run(
      normalizedMemoryId,
      normalizedModel,
      values.length,
      clean(contentHash),
      blob,
      nowIso(),
      JSON.stringify(cleanStringList(sourceMemoryIds)),
    );
    return {
      memoryId: normalizedMemoryId,
      model: normalizedModel,
      dimensions: values.length,
      contentHash: clean(contentHash),
    };
  },

  /** Cached rows returned with copy: false own shared, read-only vectors. */
  listEmbeddings(agentId, model, {
    includeArchived = false,
    excludeStateAnalysisDrafts = false,
    memoryIds = null,
    contentHashes = [],
    dimensions = 0,
    sourceView = null,
    cache = false,
    copy = true,
    cacheMaxBytes,
  } = {}) {
    const selected = memoryIds == null ? null : [...new Set(memoryIds.map(clean).filter(Boolean))].sort();
    const hashes = [...new Set(contentHashes.map(clean).filter(Boolean))].sort();
    const read = () => this.readEmbeddingRows(agentId, model, { includeArchived, excludeStateAnalysisDrafts, memoryIds: selected, contentHashes: hashes });
    const rows = cache ? cachedEmbeddingRows(this.database, JSON.stringify([agentId, model, includeArchived, excludeStateAnalysisDrafts, selected, hashes]), read,
      { maximumBytes: cacheMaxBytes, copy }) : read();
    if (!dimensions && !sourceView) return rows;
    return rows.filter(row => {
      if (dimensions && row.dimensions !== dimensions) return false;
      if (!sourceView) return true;
      const ids = parseJson(row.source_memory_ids_json, []);
      return Array.isArray(ids) && ids.includes(row.memory_id) && ids.every(id => sourceView.memoryIds.has(id));
    });
  },

  readEmbeddingRows(agentId, model, { includeArchived, excludeStateAnalysisDrafts, memoryIds = null, contentHashes = [] }) {
    const statusClause = includeArchived
      ? "node.status <> 'deleted'"
      : "node.status = 'active'";
    const selection = memoryIds == null ? '' : ` AND embedding.memory_id IN (
      SELECT value FROM json_each(?)
      UNION SELECT memory_id FROM memory_embeddings WHERE model = ? AND content_hash IN (SELECT value FROM json_each(?))
    )`;
    return this.database.prepare(`
      SELECT embedding.memory_id, embedding.model, embedding.dimensions,
             embedding.content_hash, embedding.vector, embedding.source_memory_ids_json, node.kind,
             node.layer, node.importance, node.recorded_at
      FROM memory_embeddings AS embedding
      JOIN memory_nodes AS node ON node.id = embedding.memory_id
      WHERE node.agent_id = ? AND embedding.model = ? AND ${statusClause}${selection}
        ${excludeStateAnalysisDrafts ? "AND json_extract(node.metadata_json, '$.stateAnalysisDraft') IS NOT 1" : ''}
    `).all(agentId, model, ...(memoryIds == null ? [] : [JSON.stringify(memoryIds), model, JSON.stringify(contentHashes)])).map((row) => ({
      ...row,
      vector: decodeEmbeddingVector(row.vector),
      importance: Number(row.importance),
    })).filter(row => row.vector.length === row.dimensions);
  },
};

export const searchIndexMethods = {
  syncSearch(memoryId) {
    // SAVEPOINT also nests inside a transaction opened directly by a host.
    return withSearchTransaction(this.database, () => {
      this.syncSearchEntry(memoryId);
      this.queuePersonProjection({ searchId: memoryId });
    });
  },

  syncSearchEntry(memoryId) {
    const memory = this.getMemory(memoryId);
    if (!memory) return;
    if (memory.status === 'deleted' || memory.metadata?.stateAnalysisDraft === true) {
      removeSearchRows(this.database, memoryId);
      return;
    }
    const retrievalContext = this.getCurrentMemoryRetrievalContext(memoryId);
    const conceptLabels = this.listMemoryConceptLabels({ agentId: memory.agent_id, memoryIds: [memory.id] }).get(memory.id);
    const participantText = projectIndexedParticipantText(this, memory);
    const document = buildMemorySearchDocument(participantText ? { ...memory, ...participantText } : memory, { conceptLabels });
    const indexedContent = [
      document.content,
      retrievalContext?.context_text,
      ...(retrievalContext?.queryTerms || []),
    ].map(clean).filter(Boolean).join("\n");
    const lexicalText = normalizedSearchDocument(`${document.title}\n${document.content}`);
    const indexedRows = Boolean(this.database.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_fts_rows'").get());
    if (indexedRows) {
      const current = this.database.prepare(`SELECT fts.rowid, fts.memory_id, fts.agent_id, fts.title, fts.content, search.lexical_text
        FROM memory_fts_rows search LEFT JOIN memory_fts fts ON fts.rowid=search.fts_rowid
        WHERE search.memory_id=? LIMIT 2`).all(memory.id);
      if (current.length === 1 && current[0].memory_id === memory.id && current[0].agent_id === memory.agent_id
        && current[0].title === document.title && current[0].content === indexedContent) {
        if (current[0].lexical_text !== lexicalText) this.database.prepare('UPDATE memory_fts_rows SET lexical_text=? WHERE fts_rowid=?')
          .run(lexicalText, current[0].rowid);
        return;
      }
    }
    removeSearchRows(this.database, memoryId);
    const inserted = this.database.prepare(`
      INSERT INTO memory_fts (memory_id, agent_id, title, content)
      VALUES (?, ?, ?, ?)
    `).run(memory.id, memory.agent_id, document.title, indexedContent);
    if (indexedRows) {
      this.database.prepare(`INSERT INTO memory_fts_rows(fts_rowid,memory_id,agent_id,lexical_text) VALUES(?,?,?,?)`)
        .run(inserted.lastInsertRowid, memory.id, memory.agent_id, lexicalText);
    }
  },

  searchShortLexical(agentId, terms, { eligibleMemoryIds = null, eligibleSelection = null,
    limit = 20, worldId = '', worldFrame = '', idsOnly = false } = {}) {
    const texts = [...new Set(terms.map(normalizedSearchDocument).filter(Boolean))];
    if (!texts.length || !this.database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts_rows'").get()) return [];
    const scope = eligibleSelection ? `AND (${eligibleSelection.where})`
      : eligibleMemoryIds === null ? "AND node.status IN ('active','superseded','disputed')"
        : 'AND node.id IN (SELECT value FROM json_each(?))';
    const frequency = idsOnly ? '' : 'COUNT(*) OVER (PARTITION BY hits.term) AS documentFrequency,';
    const bodyRank = idsOnly ? '' : '(instr(memory_search_text(node.content), hits.term) > 0) DESC,';
    const rows = this.database.prepare(`WITH documents AS ${idsOnly ? '' : 'MATERIALIZED'} (
        SELECT node.id, search.lexical_text
        FROM memory_fts_rows search JOIN memory_nodes node ON node.id = search.memory_id
        WHERE search.agent_id = ? ${scope}
          ${worldId ? 'AND node.world_id = ?' : ''} ${worldFrame ? 'AND node.world_frame = ?' : ''}
      ), hits AS MATERIALIZED (
        SELECT docs.id, term.value AS term FROM documents docs CROSS JOIN json_each(?) term
        WHERE instr(docs.lexical_text, term.value) > 0
      ), ranked AS (
        SELECT hits.id, hits.term, ${frequency}
          ROW_NUMBER() OVER (PARTITION BY hits.term ORDER BY (instr(memory_search_text(node.title), hits.term) > 0) DESC,
            ${bodyRank} node.importance DESC, node.recorded_at DESC, node.id) AS rank
        FROM hits JOIN memory_nodes node ON node.id = hits.id
      ) SELECT ${idsOnly ? 'id' : '*, (SELECT COUNT(*) FROM documents) AS documentCount'}
      FROM ranked WHERE rank <= ? ORDER BY term, rank`)
      .all(clean(agentId), ...(eligibleSelection?.parameters ?? (eligibleMemoryIds === null ? [] : [JSON.stringify([...eligibleMemoryIds])])),
        ...(worldId ? [worldId] : []), ...(worldFrame ? [worldFrame] : []), JSON.stringify(texts),
        Math.max(1, Math.min(100, Math.trunc(Number(limit) || 20))));
    return idsOnly ? rows.map(row => row.id) : rows;
  },

  search(agentId, query, {
    limit = 10,
    includeArchived = false,
    kinds = [],
    layers = [],
    worldId = "",
    worldFrame = "",
    eligibleMemoryIds = null,
    eligibleSelection = null,
    acceptMatch = null,
    indexedOnly = false,
    idsOnly = false,
    rankOnly = false,
  } = {}) {
    const text = clean(query);
    if (!text) return [];
    const maximum = Math.min(100, Math.max(1, Math.trunc(limit)));
    const statusClause = includeArchived
      ? "node.status <> 'deleted'"
      : "node.status = 'active'";
    const normalizedKinds = [...new Set(kinds.map(clean).filter(Boolean))];
    const normalizedLayers = [...new Set(layers.map(clean).filter(Boolean))];
    const normalizedWorldId = clean(worldId);
    const normalizedWorldFrame = clean(worldFrame);
    const eligibleClause = eligibleSelection ? `AND (${eligibleSelection.where})` : eligibleMemoryIds === null
      ? "" : "AND node.id IN (SELECT value FROM json_each(?))";
    const kindClause = normalizedKinds.length
      ? `AND node.kind IN (${normalizedKinds.map(() => "?").join(", ")})`
      : "";
    const layerClause = normalizedLayers.length
      ? `AND node.layer IN (${normalizedLayers.map(() => "?").join(", ")})`
      : "";
    const worldIdClause = normalizedWorldId ? "AND node.world_id = ?" : "";
    const worldFrameClause = normalizedWorldFrame ? "AND node.world_frame = ?" : "";
    const filters = [
      ...(eligibleSelection?.parameters ?? (eligibleMemoryIds === null ? [] : [JSON.stringify([...eligibleMemoryIds])])),
      ...(normalizedWorldId ? [normalizedWorldId] : []),
      ...(normalizedWorldFrame ? [normalizedWorldFrame] : []),
      ...normalizedKinds,
      ...normalizedLayers,
    ];
    // The limit counts accepted matches. Iterate the indexed result prefix
    // so rejected word fragments cannot spend another memory's result slot.
    const readMatches = (statement, parameters) => {
      const matches = [];
      let readAny = false;
      function* rows(database) {
        if (typeof statement.iterate === 'function') return yield* statement.iterate(...parameters);
        if (!acceptMatch) return yield* statement.all(...parameters);
        // Node 22.5–22.12 has no statement iterator; keep its reads paged.
        const page = database.prepare(`${statement.sourceSQL} LIMIT ? OFFSET ?`);
        database.exec('SAVEPOINT memory_search_read');
        try {
          for (let offset = 0;; offset += maximum) {
            const batch = page.all(...parameters, maximum, offset);
            yield* batch;
            if (batch.length < maximum) break;
          }
        } finally { database.exec('RELEASE memory_search_read'); }
      }
      for (const raw of rows(this.database)) {
        readAny = true;
        const { search_document: document, ...row } = raw;
        const memory = rankOnly ? row : !idsOnly || acceptMatch ? normalizeNode(row) : null;
        if (acceptMatch && !acceptMatch(memory, document)) continue;
        matches.push(idsOnly ? row.id : memory);
        if (matches.length >= maximum) break;
      }
      return { matches, readAny };
    };
    const limitClause = acceptMatch ? "" : "LIMIT ?";
    const limitParameters = acceptMatch ? [] : [maximum];
    const fts = Boolean(this.database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts'").get());
    const columns = document => rankOnly ? `node.id, node.status, ${document}.title || char(10) || ${document}.content AS search_document` : !idsOnly || acceptMatch
      ? `node.*, ${document}.title || char(10) || ${document}.content AS search_document` : 'node.id';
    if (fts) try {
      const { matches, readAny } = readMatches(this.database.prepare(`
        SELECT ${columns('memory_fts')}, bm25(memory_fts) AS search_rank
        FROM memory_fts
        JOIN memory_nodes AS node ON node.id = memory_fts.memory_id
        WHERE memory_fts MATCH ?
          AND memory_fts.agent_id = ?
          AND ${statusClause}
          ${eligibleClause}
          ${worldIdClause}
          ${worldFrameClause}
          ${kindClause}
          ${layerClause}
        ORDER BY search_rank ASC, node.importance DESC
        ${limitClause}
      `), [`"${text.replaceAll('"', '""')}"`, agentId, ...filters, ...limitParameters]);
      if (readAny) return matches;
    } catch (error) {
      if (error.code !== 'ERR_SQLITE_ERROR') throw error;
      // Short queries and builds without the preferred tokenizer use LIKE below.
    }
    if (indexedOnly) return [];
    const pattern = `%${text.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
    const document = fts ? 'fts_row' : 'node';
    return readMatches(this.database.prepare(`
      SELECT ${columns(document)}, 0 AS search_rank
      FROM memory_nodes AS node
      ${fts ? 'JOIN memory_fts AS fts_row ON fts_row.memory_id = node.id' : ''}
        WHERE node.agent_id = ?
          AND ${statusClause}
          ${eligibleClause}
          ${worldIdClause}
          ${worldFrameClause}
          ${kindClause}
        ${layerClause}
        AND (${document}.title LIKE ? ESCAPE '\\' OR ${document}.content LIKE ? ESCAPE '\\')
      ORDER BY node.importance DESC, node.recorded_at DESC
      ${limitClause}
    `), [agentId, ...filters, pattern, pattern, ...limitParameters]).matches;
  },

  expand(agentId, seedIds, {
    maxDepth = 2,
    maxNodes = 30,
    minimumWeight = 0,
    relations = [],
    excludeProvenance = '',
    traversal = "both",
    includeDeleted = false,
    worldId = "",
    worldFrame = "",
    allowedMemoryIds = null,
  } = {}) {
    const requestedSeeds = [...new Set(seedIds.map(clean).filter(Boolean))];
    const normalizedWorldId = clean(worldId);
    const normalizedWorldFrame = clean(worldFrame);
    const nodeStatus = this.database.prepare(`
      SELECT status, world_id, world_frame FROM memory_nodes WHERE agent_id = ? AND id = ?
    `);
    const nodeAllowed = (id) => {
      if (allowedMemoryIds && !allowedMemoryIds.has(id)) return false;
      const row = nodeStatus.get(agentId, id);
      return Boolean(
        row
        && (includeDeleted || row.status !== "deleted")
        && (!normalizedWorldId || row.world_id === normalizedWorldId)
        && (!normalizedWorldFrame || row.world_frame === normalizedWorldFrame),
      );
    };
    const seeds = requestedSeeds.filter(nodeAllowed);
    const depthLimit = Math.min(8, Math.max(0, Math.trunc(maxDepth)));
    const nodeLimit = maxNodes === Infinity ? Infinity : Math.min(500, Math.max(seeds.length, Math.trunc(maxNodes)));
    const relationSet = new Set(relations.map(clean).filter(Boolean));
    const visited = new Map(seeds.map((id) => [id, 0]));
    const queue = [...seeds];
    const traversedEdges = [];

    const outgoing = this.database.prepare(`
      SELECT * FROM memory_edges
      WHERE agent_id = ? AND from_memory_id = ? AND weight >= ?
      ORDER BY weight DESC, updated_at DESC
    `);
    const incoming = this.database.prepare(`
      SELECT * FROM memory_edges
      WHERE agent_id = ? AND to_memory_id = ? AND weight >= ?
      ORDER BY weight DESC, updated_at DESC
    `);

    for (let index = 0; index < queue.length && visited.size < nodeLimit; index += 1) {
      const current = queue[index];
      const depth = visited.get(current);
      if (depth >= depthLimit) continue;

      const candidates = [];
      if (traversal !== "incoming") {
        candidates.push(...outgoing.all(agentId, current, bounded(minimumWeight, 0)));
      }
      if (traversal !== "outgoing") {
        candidates.push(...incoming.all(agentId, current, bounded(minimumWeight, 0)));
      }
      for (const row of candidates) {
        const edge = normalizeEdge(row);
        if (relationSet.size && !relationSet.has(edge.relation)) continue;
        if (excludeProvenance && edge.provenance === excludeProvenance) continue;
        if ([STRUCTURE_ASSOCIATION_PROVENANCE, MEMORY_DISPUTE_PROVENANCE].includes(edge.provenance) && edge.weight <= 0) continue;
        const neighbor = edge.from_memory_id === current
          ? edge.to_memory_id
          : edge.from_memory_id;
        if (!nodeAllowed(neighbor)) continue;
        traversedEdges.push(edge);
        if (visited.has(neighbor)) continue;
        visited.set(neighbor, depth + 1);
        queue.push(neighbor);
        if (visited.size >= nodeLimit) break;
      }
    }

    const nodes = [...visited.entries()]
      .map(([id, depth]) => ({ ...this.getMemory(id), depth }))
      .filter((node) => node.id);
    return {
      nodes,
      edges: [...new Map(traversedEdges.map((edge) => [edge.id, edge])).values()],
    };
  },
};
