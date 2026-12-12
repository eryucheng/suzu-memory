import { createHash, randomUUID } from "node:crypto";
import { normalizeRetrievalTrace } from './repository-retrieval-traces.mjs';
import {
  clean,
  nowIso,
  canonicalJson,
  parseJson,
  cleanStringList,
  stableId,
} from './repository-shared.mjs';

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

export const retrievalUsageMethods = {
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
};
