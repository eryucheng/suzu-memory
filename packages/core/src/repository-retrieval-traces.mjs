import { createHash, randomUUID } from "node:crypto";
import { shiftedPowerLawRetention } from "./access-dynamics.mjs";
import { RETRIEVAL_FEEDBACK_SIGNALS } from "./ontology.mjs";
import {
  clean,
  nowIso,
  json,
  parseJson,
  unitInterval,
  cleanStringList,
  validTimestamp,
  normalizeRecallReactivationState,
} from './repository-shared.mjs';

export function normalizeRetrievalTrace(row) {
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

export const retrievalTraceMethods = {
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
};
