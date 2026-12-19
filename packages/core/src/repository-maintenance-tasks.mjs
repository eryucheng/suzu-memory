import { randomUUID } from "node:crypto";
import { executionEventSourceView, assertEventSourceExecutionCurrent } from './event-source-execution.mjs';
import { clean, nowIso, json, canonicalJson, canonicalHash, parseJson,
  cleanStringList, stableId } from './repository-shared.mjs';

export function normalizeMaintenanceTask(row) {
  if (!row) return null;
  return {
    ...row,
    priority: Number(row.priority),
    attempt_count: Number(row.attempt_count),
    max_attempts: Number(row.max_attempts),
    payload: parseJson(row.payload_json, {}),
    result: parseJson(row.result_json, {}),
    failureHistory: parseJson(row.failure_history_json, []),
  };
}

export function normalizeConsolidationRun(row) {
  if (!row) return null;
  return {
    ...row,
    triggerIds: parseJson(row.trigger_ids_json, []),
    candidateIds: parseJson(row.candidate_ids_json, []),
    candidateReasons: parseJson(row.candidate_reasons_json, {}),
    graphEdgeIds: parseJson(row.graph_edge_ids_json, []),
    structureProposalIds: parseJson(row.structure_proposal_ids_json, []),
    relationProposalIds: parseJson(row.relation_proposal_ids_json, []),
    failureHistory: parseJson(row.failure_history_json, []),
    metadata: parseJson(row.metadata_json, {}),
    attempt_count: Number(row.attempt_count || 0),
    max_attempts: Number(row.max_attempts || 3),
  };
}

export const maintenanceTaskMethods = {
  enqueueMaintenanceTask({
    agentId,
    lane,
    taskType,
    payload = {},
    priority = 0,
    maxAttempts = 3,
    availableAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedLane = clean(lane);
    const normalizedTaskType = clean(taskType);
    const normalizedPayload = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload
      : null;
    const timestamp = new Date(clean(availableAt));
    const normalizedPriority = Math.trunc(Number(priority) || 0);
    const normalizedMaxAttempts = Math.trunc(Number(maxAttempts) || 0);
    if (!normalizedAgentId || !["embedding", "semantic"].includes(normalizedLane)
      || !normalizedTaskType || !normalizedPayload) {
      throw new Error("Enqueuing a maintenance task requires agentId, lane, taskType, and payload.");
    }
    if (!Number.isFinite(timestamp.getTime())) {
      throw new Error("Maintenance task availableAt is invalid.");
    }
    if (normalizedMaxAttempts < 1 || normalizedMaxAttempts > 20) {
      throw new Error("Maintenance task maxAttempts must be between 1 and 20.");
    }
    const inputHash = canonicalHash({
      lane: normalizedLane,
      taskType: normalizedTaskType,
      payload: normalizedPayload,
    });
    const id = stableId(
      "maintenance-task",
      normalizedAgentId,
      normalizedLane,
      normalizedTaskType,
      inputHash,
    );
    const createdAt = nowIso();
    const insertion = this.database.prepare(`
      INSERT OR IGNORE INTO memory_maintenance_tasks (
        id, agent_id, lane, task_type, status, priority, input_hash,
        payload_json, result_json, attempt_count, max_attempts, available_at,
        lease_owner, lease_expires_at, error_message, created_at, updated_at,
        completed_at
      ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, '{}', 0, ?, ?, '', NULL, '', ?, ?, NULL)
    `).run(
      id,
      normalizedAgentId,
      normalizedLane,
      normalizedTaskType,
      normalizedPriority,
      inputHash,
      canonicalJson(normalizedPayload, {}),
      normalizedMaxAttempts,
      timestamp.toISOString(),
      createdAt,
      createdAt,
    );
    return {
      ...this.getMaintenanceTask(normalizedAgentId, id),
      wasInserted: Number(insertion.changes || 0) === 1,
    };
  },

  recordExhaustedMaintenanceFailure({
    agentId,
    lane,
    taskType,
    payload = {},
    result = {},
    errorMessage,
    errorDetails = {},
    attempts = 3,
    failedAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedLane = clean(lane);
    const normalizedTaskType = clean(taskType);
    const normalizedPayload = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload
      : null;
    const normalizedResult = result && typeof result === "object" && !Array.isArray(result)
      ? result
      : {};
    const normalizedDetails = errorDetails && typeof errorDetails === "object"
      && !Array.isArray(errorDetails)
      ? errorDetails
      : {};
    const normalizedAttempts = Math.trunc(Number(attempts) || 0);
    const timestamp = new Date(clean(failedAt));
    if (!normalizedAgentId || !["embedding", "semantic"].includes(normalizedLane)
      || !normalizedTaskType || !normalizedPayload || !clean(errorMessage)) {
      throw new Error("Recording an exhausted maintenance failure requires Agent, lane, task type, payload, and error.");
    }
    if (normalizedAttempts < 1 || normalizedAttempts > 20) {
      throw new Error("Exhausted maintenance failure attempts must be between 1 and 20.");
    }
    if (!Number.isFinite(timestamp.getTime())) {
      throw new Error("Exhausted maintenance failure time is invalid.");
    }
    const failedIso = timestamp.toISOString();
    const inputHash = canonicalHash({
      lane: normalizedLane,
      taskType: normalizedTaskType,
      payload: normalizedPayload,
    });
    const id = stableId(
      "maintenance-task",
      normalizedAgentId,
      normalizedLane,
      normalizedTaskType,
      inputHash,
    );
    const failureHistory = [{
      attempt: normalizedAttempts,
      failedAt: failedIso,
      error: clean(errorMessage),
      details: normalizedDetails,
    }];
    const insertion = this.database.prepare(`
      INSERT OR IGNORE INTO memory_maintenance_tasks (
        id, agent_id, lane, task_type, status, priority, input_hash,
        payload_json, result_json, attempt_count, max_attempts, available_at,
        lease_owner, lease_expires_at, error_message, created_at, updated_at,
        completed_at, review_state, failure_history_json, reviewed_by,
        review_note, reviewed_at
      ) VALUES (
        ?, ?, ?, ?, 'failed', 0, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?, ?, ?,
        'pending', ?, '', '', NULL
      )
    `).run(
      id,
      normalizedAgentId,
      normalizedLane,
      normalizedTaskType,
      inputHash,
      canonicalJson(normalizedPayload, {}),
      canonicalJson(normalizedResult, {}),
      normalizedAttempts,
      normalizedAttempts,
      failedIso,
      clean(errorMessage),
      failedIso,
      failedIso,
      failedIso,
      canonicalJson(failureHistory, []),
    );
    return {
      ...this.getMaintenanceTask(normalizedAgentId, id),
      wasInserted: Number(insertion.changes || 0) === 1,
    };
  },

  getMaintenanceTask(agentId, taskId) {
    return normalizeMaintenanceTask(this.database.prepare(`
      SELECT * FROM memory_maintenance_tasks WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(taskId)));
  },

  listMaintenanceTasks(agentId, {
    lanes = [],
    taskTypes = [],
    statuses = [],
    reviewStates = [],
    limit = 100,
    offset = 0,
    order = "asc",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listMaintenanceTasks requires agentId.");
    const normalizedLanes = cleanStringList(Array.isArray(lanes) ? lanes : [lanes]);
    const normalizedTaskTypes = cleanStringList(Array.isArray(taskTypes) ? taskTypes : [taskTypes]);
    const normalizedStatuses = cleanStringList(Array.isArray(statuses) ? statuses : [statuses]);
    const normalizedReviewStates = cleanStringList(
      Array.isArray(reviewStates) ? reviewStates : [reviewStates],
    );
    const normalizedOrder = clean(order).toLowerCase();
    if (normalizedLanes.some((item) => !["embedding", "semantic"].includes(item))) {
      throw new Error("Unknown maintenance task lane.");
    }
    if (normalizedStatuses.some((item) => (
      !["pending", "running", "completed", "failed", "cancelled"].includes(item)
    ))) throw new Error("Unknown maintenance task status.");
    if (normalizedReviewStates.some((item) => (
      !["not-required", "pending", "accepted", "dismissed"].includes(item)
    ))) throw new Error("Unknown maintenance task review state.");
    if (!["asc", "desc"].includes(normalizedOrder)) {
      throw new Error("Maintenance task order must be asc or desc.");
    }
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    for (const [column, values] of [
      ["lane", normalizedLanes],
      ["task_type", normalizedTaskTypes],
      ["status", normalizedStatuses],
      ["review_state", normalizedReviewStates],
    ]) {
      if (!values.length) continue;
      clauses.push(`${column} IN (${values.map(() => "?").join(", ")})`);
      parameters.push(...values);
    }
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    const skip = Math.max(0, Math.trunc(Number(offset) || 0));
    return this.database.prepare(`
      SELECT * FROM memory_maintenance_tasks
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at ${normalizedOrder.toUpperCase()}, id ${normalizedOrder.toUpperCase()}
      LIMIT ? OFFSET ?
    `).all(...parameters, maximum, skip).map(normalizeMaintenanceTask);
  },

  claimMaintenanceTasks({
    agentId,
    lane,
    taskTypes = [],
    taskIds = null,
    maximumTasks = 10,
    workerId = randomUUID(),
    leaseSeconds = 300,
    claimedAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedLane = clean(lane);
    const normalizedTaskTypes = cleanStringList(
      Array.isArray(taskTypes) ? taskTypes : [taskTypes],
    );
    const normalizedWorkerId = clean(workerId);
    const maximum = Math.min(100, Math.max(1, Math.trunc(Number(maximumTasks) || 10)));
    const leaseDuration = Math.min(3600, Math.max(30, Math.trunc(Number(leaseSeconds) || 300)));
    const timestamp = new Date(clean(claimedAt));
    if (!normalizedAgentId || !["embedding", "semantic"].includes(normalizedLane)
      || !normalizedWorkerId || !Number.isFinite(timestamp.getTime())) {
      throw new Error("Claiming maintenance tasks requires agentId, lane, workerId, and valid time.");
    }
    const claimedIso = timestamp.toISOString();
    const leaseExpiresAt = new Date(timestamp.getTime() + leaseDuration * 1000).toISOString();
    return this.transaction(() => {
      const clauses = [
        "agent_id = ?",
        "lane = ?",
        "attempt_count < max_attempts",
        "available_at <= ?",
        "(status = 'pending' OR (status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?))",
      ];
      const parameters = [normalizedAgentId, normalizedLane, claimedIso, claimedIso];
      if (normalizedTaskTypes.length) {
        clauses.push(`task_type IN (${normalizedTaskTypes.map(() => "?").join(", ")})`);
        parameters.push(...normalizedTaskTypes);
      }
      if (Array.isArray(taskIds)) {
        clauses.push("id IN (SELECT value FROM json_each(?))");
        parameters.push(JSON.stringify(cleanStringList(taskIds)));
      }
      assertEventSourceExecutionCurrent(normalizedAgentId);
      if (!this.database.prepare(`SELECT 1 FROM memory_maintenance_tasks
        WHERE ${clauses.join(" AND ")} LIMIT 1`).get(...parameters)) {
        return { workerId: normalizedWorkerId, leaseExpiresAt, tasks: [] };
      }
      const sourceView = executionEventSourceView(this, normalizedAgentId);
      if (sourceView) {
        clauses.push(`json_array_length(payload_json, '$.memoryIds') > 0 AND NOT EXISTS (
          SELECT 1 FROM json_each(payload_json, '$.memoryIds') AS member
          WHERE member.value NOT IN (SELECT value FROM json_each(
            CASE WHEN task_type = 'structure-summary' THEN ? ELSE ? END)))`);
        parameters.push(JSON.stringify([...sourceView.summaryMemoryIds]), JSON.stringify([...sourceView.maintenanceMemoryIds]));
      }
      const candidates = this.database.prepare(`
        SELECT id FROM memory_maintenance_tasks
        WHERE ${clauses.join(" AND ")}
        ORDER BY priority DESC, available_at ASC, created_at ASC, id ASC
        LIMIT ?
      `).all(...parameters, maximum);
      const claimed = [];
      for (const candidate of candidates) {
        const update = this.database.prepare(`
          UPDATE memory_maintenance_tasks
          SET status = 'running', attempt_count = attempt_count + 1,
              lease_owner = ?, lease_expires_at = ?, error_message = '', updated_at = ?
          WHERE agent_id = ? AND id = ? AND attempt_count < max_attempts
            AND available_at <= ?
            AND (status = 'pending'
              OR (status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?))
        `).run(
          normalizedWorkerId,
          leaseExpiresAt,
          claimedIso,
          normalizedAgentId,
          candidate.id,
          claimedIso,
          claimedIso,
        );
        if (Number(update.changes || 0) === 1) {
          claimed.push(this.getMaintenanceTask(normalizedAgentId, candidate.id));
        }
      }
      return { workerId: normalizedWorkerId, leaseExpiresAt, tasks: claimed };
    });
  },

  recoverRunningMaintenanceTasks(agentId, {
    force = false,
    recoveredAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const timestamp = new Date(clean(recoveredAt));
    if (!normalizedAgentId || !Number.isFinite(timestamp.getTime())) {
      throw new Error("Recovering maintenance tasks requires Agent and valid time.");
    }
    const recoveredIso = timestamp.toISOString();
    return this.transaction(() => {
      const candidates = this.database.prepare(`
        SELECT *
        FROM memory_maintenance_tasks
        WHERE agent_id = ? AND status = 'running'
          AND (? = 1 OR lease_expires_at IS NULL OR lease_expires_at <= ?)
        ORDER BY created_at ASC, id ASC
      `).all(normalizedAgentId, force ? 1 : 0, recoveredIso).map(normalizeMaintenanceTask);
      const requeued = [];
      const failed = [];
      for (const task of candidates) {
        const requiresHumanReview = task.task_type !== "memory-embedding";
        const history = [
          ...(Array.isArray(task.failureHistory) ? task.failureHistory : []),
          {
            attempt: task.attempt_count,
            failedAt: recoveredIso,
            error: force
              ? "Maintenance task was interrupted by a local application restart."
              : "Maintenance task lease expired before completion.",
            details: {
              stage: "maintenance-recovery",
              reason: force ? "desktop-restart" : "lease-expired",
              leaseOwner: clean(task.lease_owner),
              leaseExpiredAt: clean(task.lease_expires_at),
            },
          },
        ];
        if (task.attempt_count < task.max_attempts) {
          const update = this.database.prepare(`
            UPDATE memory_maintenance_tasks
            SET status = 'pending', available_at = ?, lease_owner = '', lease_expires_at = NULL,
                error_message = '', failure_history_json = ?, review_state = 'not-required',
                reviewed_by = '', review_note = '', reviewed_at = NULL,
                completed_at = NULL, updated_at = ?
            WHERE agent_id = ? AND id = ? AND status = 'running'
          `).run(
            recoveredIso,
            canonicalJson(history, []),
            recoveredIso,
            normalizedAgentId,
            task.id,
          );
          if (Number(update.changes || 0) === 1) {
            requeued.push(this.getMaintenanceTask(normalizedAgentId, task.id));
          }
          continue;
        }
        const update = this.database.prepare(`
          UPDATE memory_maintenance_tasks
          SET status = 'failed', lease_owner = '', lease_expires_at = NULL,
              error_message = ?, failure_history_json = ?, review_state = ?,
              reviewed_by = '', review_note = '', reviewed_at = NULL,
              completed_at = ?, updated_at = ?
          WHERE agent_id = ? AND id = ? AND status = 'running'
        `).run(
          force
            ? "Maintenance task was interrupted by a local application restart after its final attempt."
            : "Maintenance task lease expired after maximum attempts.",
          canonicalJson(history, []),
          requiresHumanReview ? "pending" : "not-required",
          recoveredIso,
          recoveredIso,
          normalizedAgentId,
          task.id,
        );
        if (Number(update.changes || 0) === 1) {
          failed.push(this.getMaintenanceTask(normalizedAgentId, task.id));
        }
      }
      return { requeued: requeued.length, failed: failed.length, tasks: [...requeued, ...failed] };
    });
  },

  checkpointMaintenanceTask({ agentId, taskId, workerId, result }) {
    const update = this.database.prepare(`
      UPDATE memory_maintenance_tasks SET result_json = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'running' AND lease_owner = ?
        AND lease_expires_at > ?
    `).run(canonicalJson(result, {}), nowIso(), clean(agentId), clean(taskId), clean(workerId), nowIso());
    if (Number(update.changes || 0) !== 1) throw new Error("Maintenance checkpoint requires the current lease owner.");
    return this.getMaintenanceTask(agentId, taskId);
  },

  finishMaintenanceTask({
    agentId,
    taskId,
    workerId,
    result = {},
    completedAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedTaskId = clean(taskId);
    const normalizedWorkerId = clean(workerId);
    const timestamp = new Date(clean(completedAt));
    if (!normalizedAgentId || !normalizedTaskId || !normalizedWorkerId
      || !Number.isFinite(timestamp.getTime())) {
      throw new Error("Finishing a maintenance task requires task, worker, Agent, and valid time.");
    }
    const completedIso = timestamp.toISOString();
    const update = this.database.prepare(`
      UPDATE memory_maintenance_tasks
      SET status = 'completed', result_json = ?, lease_owner = '', lease_expires_at = NULL,
          error_message = '', completed_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'running' AND lease_owner = ?
    `).run(
      canonicalJson(result && typeof result === "object" && !Array.isArray(result) ? result : {}, {}),
      completedIso,
      completedIso,
      normalizedAgentId,
      normalizedTaskId,
      normalizedWorkerId,
    );
    if (Number(update.changes || 0) !== 1) {
      throw new Error("Maintenance task changed or its lease is owned by another worker.");
    }
    return this.getMaintenanceTask(normalizedAgentId, normalizedTaskId);
  },

  failMaintenanceTask({
    agentId,
    taskId,
    workerId,
    errorMessage,
    errorDetails = {},
    result = null,
    retry = true,
    retryDelaySeconds = 0,
    failedAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedTaskId = clean(taskId);
    const normalizedWorkerId = clean(workerId);
    const timestamp = new Date(clean(failedAt));
    if (!normalizedAgentId || !normalizedTaskId || !normalizedWorkerId
      || !Number.isFinite(timestamp.getTime())) {
      throw new Error("Failing a maintenance task requires task, worker, Agent, and valid time.");
    }
    const current = this.getMaintenanceTask(normalizedAgentId, normalizedTaskId);
    if (!current || current.status !== "running" || current.lease_owner !== normalizedWorkerId) {
      throw new Error("Maintenance task changed or its lease is owned by another worker.");
    }
    const shouldRetry = Boolean(retry) && current.attempt_count < current.max_attempts;
    const requiresHumanReview = !shouldRetry && current.task_type !== "memory-embedding";
    const failedIso = timestamp.toISOString();
    const availableAt = new Date(
      timestamp.getTime() + Math.max(0, Math.trunc(Number(retryDelaySeconds) || 0)) * 1000,
    ).toISOString();
    const normalizedDetails = errorDetails && typeof errorDetails === "object"
      && !Array.isArray(errorDetails)
      ? errorDetails
      : {};
    const history = [
      ...(Array.isArray(current.failureHistory) ? current.failureHistory : []),
      {
        attempt: current.attempt_count,
        failedAt: failedIso,
        error: clean(errorMessage),
        details: normalizedDetails,
      },
    ];
    const partialResult = result && typeof result === "object" && !Array.isArray(result)
      ? result
      : current.result;
    this.database.prepare(`
      UPDATE memory_maintenance_tasks
      SET status = ?, available_at = ?, lease_owner = '', lease_expires_at = NULL,
          error_message = ?, result_json = ?, failure_history_json = ?,
          review_state = CASE WHEN ? = 1 THEN 'pending' ELSE 'not-required' END,
          reviewed_by = '', review_note = '', reviewed_at = NULL,
          completed_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'running' AND lease_owner = ?
    `).run(
      shouldRetry ? "pending" : "failed",
      shouldRetry ? availableAt : current.available_at,
      clean(errorMessage),
      canonicalJson(partialResult, {}),
      canonicalJson(history, []),
      requiresHumanReview ? 1 : 0,
      shouldRetry ? null : failedIso,
      failedIso,
      normalizedAgentId,
      normalizedTaskId,
      normalizedWorkerId,
    );
    return this.getMaintenanceTask(normalizedAgentId, normalizedTaskId);
  },

  reviewMaintenanceTaskFailure({
    agentId,
    taskId,
    action,
    reviewedBy = "human",
    note = "",
    reviewedAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedTaskId = clean(taskId);
    const normalizedAction = clean(action).toLowerCase();
    const timestamp = new Date(clean(reviewedAt));
    if (!normalizedAgentId || !normalizedTaskId || !["accept", "dismiss"].includes(normalizedAction)
      || !Number.isFinite(timestamp.getTime())) {
      throw new Error("Reviewing a maintenance failure requires Agent, task, action, and valid time.");
    }
    const current = this.getMaintenanceTask(normalizedAgentId, normalizedTaskId);
    if (!current || current.status !== "failed" || current.review_state !== "pending") {
      throw new Error("Maintenance failure is not awaiting human review.");
    }
    const reviewedIso = timestamp.toISOString();
    const accepted = normalizedAction === "accept";
    const update = this.database.prepare(`
      UPDATE memory_maintenance_tasks
      SET status = ?, available_at = ?,
          lease_owner = '', lease_expires_at = NULL,
          review_state = ?, reviewed_by = ?, review_note = ?, reviewed_at = ?,
          completed_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'failed' AND review_state = 'pending'
    `).run(
      accepted ? "completed" : "cancelled",
      current.available_at,
      accepted ? "accepted" : "dismissed",
      clean(reviewedBy) || "human",
      clean(note),
      reviewedIso,
      reviewedIso,
      reviewedIso,
      normalizedAgentId,
      normalizedTaskId,
    );
    if (Number(update.changes || 0) !== 1) {
      throw new Error("Maintenance failure changed before the review decision was stored.");
    }
    return this.getMaintenanceTask(normalizedAgentId, normalizedTaskId);
  },

  recordConsolidationRun({
    id,
    agentId,
    policyVersion,
    triggerIds = [],
    candidateIds = [],
    candidateReasons = {},
    graphEdgeIds = [],
    inputHash,
    metadata = {},
    maxAttempts = 3,
    createdAt = nowIso(),
  }) {
    const runId = clean(id);
    const normalizedAgentId = clean(agentId);
    const normalizedPolicyVersion = clean(policyVersion);
    const normalizedInputHash = clean(inputHash);
    const normalizedTriggers = cleanStringList(triggerIds).sort();
    const normalizedCandidates = cleanStringList(candidateIds).sort();
    const normalizedEdges = cleanStringList(graphEdgeIds).sort();
    if (!runId || !normalizedAgentId || !normalizedPolicyVersion
      || !normalizedInputHash || !normalizedTriggers.length) {
      throw new Error("Consolidation run record is incomplete.");
    }
    const triggerSet = new Set(normalizedTriggers);
    const candidateSet = new Set(normalizedCandidates);
    if (normalizedCandidates.some((id) => triggerSet.has(id))) {
      throw new Error("Consolidation candidates cannot repeat trigger memories.");
    }
    const memoryIds = [...normalizedTriggers, ...normalizedCandidates];
    if (memoryIds.length) {
      const rows = this.database.prepare(`
        SELECT id FROM memory_nodes
        WHERE agent_id = ? AND status <> 'deleted'
          AND id IN (SELECT value FROM json_each(?))
      `).all(normalizedAgentId, JSON.stringify(memoryIds));
      if (rows.length !== memoryIds.length) {
        throw new Error("Every consolidation memory must exist for the same Agent.");
      }
    }
    if (normalizedEdges.length) {
      const rows = this.database.prepare(`
        SELECT id FROM memory_edges
        WHERE agent_id = ? AND id IN (SELECT value FROM json_each(?))
      `).all(normalizedAgentId, JSON.stringify(normalizedEdges));
      if (rows.length !== normalizedEdges.length) {
        throw new Error("Every consolidation graph edge must belong to the same Agent.");
      }
    }
    const normalizedReasons = candidateReasons && typeof candidateReasons === "object"
      && !Array.isArray(candidateReasons) ? candidateReasons : {};
    if (Object.keys(normalizedReasons).some((id) => !candidateSet.has(id))) {
      throw new Error("Consolidation reasons can reference only selected candidates.");
    }
    const owner = this.database.prepare(`
      SELECT agent_id FROM memory_consolidation_runs WHERE id = ?
    `).get(runId);
    if (owner && owner.agent_id !== normalizedAgentId) {
      throw new Error("Consolidation run id already belongs to another Agent.");
    }
    const timestamp = clean(createdAt) || nowIso();
    const normalizedMaxAttempts = Math.trunc(Number(maxAttempts));
    if (!Number.isInteger(normalizedMaxAttempts)
      || normalizedMaxAttempts < 1 || normalizedMaxAttempts > 20) {
      throw new Error("Consolidation maxAttempts must be an integer from 1 to 20.");
    }
    const insertion = this.database.prepare(`
      INSERT INTO memory_consolidation_runs (
        id, agent_id, policy_version, trigger_ids_json, candidate_ids_json,
        candidate_reasons_json, graph_edge_ids_json, input_hash, status,
        metadata_json, max_attempts, available_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, policy_version, input_hash) DO NOTHING
    `).run(
      runId,
      normalizedAgentId,
      normalizedPolicyVersion,
      json(normalizedTriggers, []),
      json(normalizedCandidates, []),
      json(normalizedReasons, {}),
      json(normalizedEdges, []),
      normalizedInputHash,
      json(metadata, {}),
      normalizedMaxAttempts,
      timestamp,
      timestamp,
      timestamp,
    );
    const stored = this.database.prepare(`
      SELECT id FROM memory_consolidation_runs
      WHERE agent_id = ? AND policy_version = ? AND input_hash = ?
    `).get(normalizedAgentId, normalizedPolicyVersion, normalizedInputHash);
    return {
      ...this.getConsolidationRun(normalizedAgentId, stored.id),
      wasInserted: Number(insertion.changes || 0) === 1,
    };
  },

  getConsolidationRun(agentId, runId) {
    return normalizeConsolidationRun(this.database.prepare(`
      SELECT * FROM memory_consolidation_runs WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(runId)));
  },

  listConsolidationRuns(agentId, { statuses = [], limit = 100, order = "desc" } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listConsolidationRuns requires agentId.");
    const normalizedOrder = clean(order).toLowerCase();
    if (!["asc", "desc"].includes(normalizedOrder)) {
      throw new Error("Consolidation run order must be asc or desc.");
    }
    const normalizedStatuses = cleanStringList(Array.isArray(statuses) ? statuses : [statuses]);
    const allowed = new Set(["planned", "running", "completed", "no_proposals", "failed", "cancelled"]);
    if (normalizedStatuses.some((status) => !allowed.has(status))) {
      throw new Error("Unknown consolidation run status.");
    }
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (normalizedStatuses.length) {
      clauses.push(`status IN (${normalizedStatuses.map(() => "?").join(", ")})`);
      parameters.push(...normalizedStatuses);
    }
    return this.database.prepare(`
      SELECT * FROM memory_consolidation_runs
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at ${normalizedOrder.toUpperCase()}, id ${normalizedOrder.toUpperCase()}
      LIMIT ?
    `).all(
      ...parameters,
      Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100))),
    ).map(normalizeConsolidationRun);
  },

  recoverExpiredConsolidationRuns(agentId, { now = nowIso() } = {}) {
    const normalizedAgentId = clean(agentId);
    const inspectedAt = new Date(clean(now));
    if (!normalizedAgentId || !Number.isFinite(inspectedAt.getTime())) {
      throw new Error("recoverExpiredConsolidationRuns requires agentId and a valid time.");
    }
    const timestamp = inspectedAt.toISOString();
    const exhausted = this.database.prepare(`
      SELECT * FROM memory_consolidation_runs
      WHERE agent_id = ? AND status = 'running'
        AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
        AND attempt_count >= max_attempts
      ORDER BY created_at ASC, id ASC
    `).all(normalizedAgentId, timestamp).map(normalizeConsolidationRun);
    const update = this.database.prepare(`
      UPDATE memory_consolidation_runs
      SET status = 'failed', lease_owner = '', lease_expires_at = NULL,
          error_message = ?, failure_history_json = ?, review_state = 'pending',
          reviewed_by = '', review_note = '', reviewed_at = NULL,
          completed_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'running'
        AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
        AND attempt_count >= max_attempts
    `);
    let failed = 0;
    this.transaction(() => {
      for (const run of exhausted) {
        const errorMessage = clean(run.error_message)
          || "Consolidation lease expired after maximum attempts.";
        const failureHistory = [
          ...(Array.isArray(run.failureHistory) ? run.failureHistory : []),
          {
            attempt: run.attempt_count,
            failedAt: timestamp,
            error: errorMessage,
            details: {
              stage: "retrospective-consolidation",
              reason: "lease-expired-after-maximum-attempts",
              leaseOwner: clean(run.lease_owner),
              leaseExpiredAt: clean(run.lease_expires_at),
            },
            structureProposalIds: run.structureProposalIds,
            relationProposalIds: run.relationProposalIds,
          },
        ];
        const result = update.run(
          errorMessage,
          canonicalJson(failureHistory, []),
          timestamp,
          timestamp,
          normalizedAgentId,
          run.id,
          timestamp,
        );
        failed += Number(result.changes || 0);
      }
    });
    return { failed };
  },

  recoverRunningConsolidationRuns(agentId, {
    force = false,
    recoveredAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const timestamp = new Date(clean(recoveredAt));
    if (!normalizedAgentId || !Number.isFinite(timestamp.getTime())) {
      throw new Error("Recovering consolidation runs requires Agent and valid time.");
    }
    const recoveredIso = timestamp.toISOString();
    return this.transaction(() => {
      const candidates = this.database.prepare(`
        SELECT *
        FROM memory_consolidation_runs
        WHERE agent_id = ? AND status = 'running'
          AND (? = 1 OR lease_expires_at IS NULL OR lease_expires_at <= ?)
        ORDER BY created_at ASC, id ASC
      `).all(normalizedAgentId, force ? 1 : 0, recoveredIso).map(normalizeConsolidationRun);
      const requeued = [];
      const failed = [];
      for (const run of candidates) {
        const history = [
          ...(Array.isArray(run.failureHistory) ? run.failureHistory : []),
          {
            attempt: run.attempt_count,
            failedAt: recoveredIso,
            error: force
              ? "Consolidation run was interrupted by a local application restart."
              : "Consolidation lease expired before completion.",
            details: {
              stage: "retrospective-consolidation-recovery",
              reason: force ? "desktop-restart" : "lease-expired",
              leaseOwner: clean(run.lease_owner),
              leaseExpiredAt: clean(run.lease_expires_at),
            },
            structureProposalIds: run.structureProposalIds,
            relationProposalIds: run.relationProposalIds,
          },
        ];
        if (run.attempt_count < run.max_attempts) {
          const update = this.database.prepare(`
            UPDATE memory_consolidation_runs
            SET status = 'planned', available_at = ?, lease_owner = '', lease_expires_at = NULL,
                error_message = '', failure_history_json = ?, review_state = 'not-required',
                reviewed_by = '', review_note = '', reviewed_at = NULL,
                completed_at = NULL, updated_at = ?
            WHERE agent_id = ? AND id = ? AND status = 'running'
          `).run(
            recoveredIso,
            canonicalJson(history, []),
            recoveredIso,
            normalizedAgentId,
            run.id,
          );
          if (Number(update.changes || 0) === 1) {
            requeued.push(this.getConsolidationRun(normalizedAgentId, run.id));
          }
          continue;
        }
        const update = this.database.prepare(`
          UPDATE memory_consolidation_runs
          SET status = 'failed', lease_owner = '', lease_expires_at = NULL,
              error_message = ?, failure_history_json = ?, review_state = 'pending',
              reviewed_by = '', review_note = '', reviewed_at = NULL,
              completed_at = ?, updated_at = ?
          WHERE agent_id = ? AND id = ? AND status = 'running'
        `).run(
          force
            ? "Consolidation run was interrupted by a local application restart after its final attempt."
            : "Consolidation lease expired after maximum attempts.",
          canonicalJson(history, []),
          recoveredIso,
          recoveredIso,
          normalizedAgentId,
          run.id,
        );
        if (Number(update.changes || 0) === 1) {
          failed.push(this.getConsolidationRun(normalizedAgentId, run.id));
        }
      }
      return { requeued: requeued.length, failed: failed.length, runs: [...requeued, ...failed] };
    });
  },

  listClaimableConsolidationRuns(agentId, { now = nowIso(), limit = 100 } = {}) {
    const normalizedAgentId = clean(agentId);
    const inspectedAt = new Date(clean(now));
    if (!normalizedAgentId || !Number.isFinite(inspectedAt.getTime())) {
      throw new Error("listClaimableConsolidationRuns requires agentId and a valid time.");
    }
    const timestamp = inspectedAt.toISOString();
    this.recoverExpiredConsolidationRuns(normalizedAgentId, { now: timestamp });
    assertEventSourceExecutionCurrent(normalizedAgentId);
    const claimable = `agent_id = ? AND attempt_count < max_attempts AND (
      (status = 'planned' AND available_at <= ?)
      OR (status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?))`;
    const parameters = [normalizedAgentId, timestamp, timestamp];
    if (!this.database.prepare(`SELECT 1 FROM memory_consolidation_runs
      WHERE ${claimable} LIMIT 1`).get(...parameters)) return [];
    const sourceView = executionEventSourceView(this, normalizedAgentId);
    const sourceFilter = sourceView ? `AND NOT EXISTS (
      SELECT 1 FROM json_each(trigger_ids_json) AS member
      WHERE member.value NOT IN (SELECT value FROM json_each(?)))
      AND NOT EXISTS (
      SELECT 1 FROM json_each(COALESCE(metadata_json -> '$.organizationProgress.organizationInput.memories', candidate_ids_json)) AS member
      WHERE (CASE member.type WHEN 'object' THEN member.value ->> '$.id' ELSE member.value END)
        NOT IN (SELECT value FROM json_each(?)))` : '';
    const scopedIds = sourceView && JSON.stringify([...sourceView.maintenanceMemoryIds]);
    return this.database.prepare(`
      SELECT * FROM memory_consolidation_runs
      WHERE ${claimable}
      ${sourceFilter}
      ORDER BY created_at ASC, id ASC
      LIMIT ?
    `).all(
      ...parameters,
      ...(sourceView ? [scopedIds, scopedIds] : []),
      Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100))),
    ).map(normalizeConsolidationRun);
  },

  claimConsolidationRun({
    agentId,
    runId,
    workerId,
    leaseSeconds = 900,
    now = nowIso(),
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedWorkerId = clean(workerId);
    const leaseDuration = Math.trunc(Number(leaseSeconds));
    const claimedAt = new Date(clean(now));
    if (!normalizedWorkerId) throw new Error("Consolidation claim requires workerId.");
    if (!Number.isInteger(leaseDuration) || leaseDuration < 1 || leaseDuration > 86400) {
      throw new Error("Consolidation leaseSeconds must be an integer from 1 to 86400.");
    }
    if (!Number.isFinite(claimedAt.getTime())) {
      throw new Error("Consolidation claim requires a valid time.");
    }
    const run = this.getConsolidationRun(normalizedAgentId, runId);
    if (!run) throw new Error("Consolidation run does not exist for this Agent.");
    const sourceView = executionEventSourceView(this, normalizedAgentId);
    const dependencies = run.metadata.organizationProgress?.organizationInput?.memories?.map(memory => memory.id) ?? run.candidateIds;
    if (sourceView && [...run.triggerIds, ...dependencies].some(id => !sourceView.maintenanceMemoryIds.has(id))) {
      throw Object.assign(new Error('Consolidation sources are outside this fixed scope.'), { code: 'EVENT_SOURCE_TASK_DEFERRED' });
    }
    const timestamp = claimedAt.toISOString();
    const leaseExpiresAt = new Date(claimedAt.getTime() + leaseDuration * 1000).toISOString();
    const result = this.database.prepare(`
      UPDATE memory_consolidation_runs
      SET status = 'running', attempt_count = attempt_count + 1,
          lease_owner = ?, lease_expires_at = ?, error_message = '', updated_at = ?
      WHERE agent_id = ? AND id = ? AND attempt_count < max_attempts AND (
        (status = 'planned' AND available_at <= ?)
        OR (status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
      )
    `).run(
      normalizedWorkerId,
      leaseExpiresAt,
      timestamp,
      normalizedAgentId,
      run.id,
      timestamp,
      timestamp,
    );
    if (Number(result.changes || 0) !== 1) {
      throw new Error(`Consolidation run is not claimable from ${run.status}.`);
    }
    return this.getConsolidationRun(normalizedAgentId, run.id);
  },

  checkpointConsolidationRun({ agentId, runId, workerId, progress, structureProposalIds = [], relationProposalIds = [] }) {
    const run = this.getConsolidationRun(agentId, runId);
    const update = this.database.prepare(`
      UPDATE memory_consolidation_runs SET metadata_json = ?, structure_proposal_ids_json = ?,
        relation_proposal_ids_json = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'running' AND lease_owner = ? AND lease_expires_at > ?
    `).run(canonicalJson({ ...run?.metadata, organizationProgress: progress }, {}),
      json(cleanStringList(structureProposalIds), []), json(cleanStringList(relationProposalIds), []), nowIso(),
      clean(agentId), clean(runId), clean(workerId), nowIso());
    if (Number(update.changes || 0) !== 1) throw new Error("Consolidation checkpoint requires the current lease owner.");
    return this.getConsolidationRun(agentId, runId);
  },

  failConsolidationRun({
    agentId,
    runId,
    workerId,
    errorMessage,
    errorDetails = {},
    structureProposalIds = [],
    relationProposalIds = [],
    retry = true,
    retryDelaySeconds = 0,
    now = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedWorkerId = clean(workerId);
    const failedAt = new Date(clean(now));
    if (!normalizedAgentId || !clean(runId) || !normalizedWorkerId
      || !Number.isFinite(failedAt.getTime())) {
      throw new Error("Failing a consolidation run requires run, worker, Agent, and valid time.");
    }
    const run = this.getConsolidationRun(normalizedAgentId, runId);
    if (!run || run.status !== "running" || run.lease_owner !== normalizedWorkerId) {
      throw new Error("Consolidation run changed or its lease is owned by another worker.");
    }
    const failedIso = failedAt.toISOString();
    if (!clean(run.lease_expires_at) || run.lease_expires_at <= failedIso) {
      throw new Error("Consolidation run lease is no longer owned by this worker.");
    }
    const structureIds = cleanStringList([
      ...run.structureProposalIds,
      ...structureProposalIds,
    ]);
    const relationIds = cleanStringList([
      ...run.relationProposalIds,
      ...relationProposalIds,
    ]);
    const shouldRetry = Boolean(retry) && run.attempt_count < run.max_attempts;
    const availableAt = new Date(
      failedAt.getTime() + Math.max(0, Math.trunc(Number(retryDelaySeconds) || 0)) * 1000,
    ).toISOString();
    const normalizedDetails = errorDetails && typeof errorDetails === "object"
      && !Array.isArray(errorDetails)
      ? errorDetails
      : {};
    const history = [
      ...(Array.isArray(run.failureHistory) ? run.failureHistory : []),
      {
        attempt: run.attempt_count,
        failedAt: failedIso,
        error: clean(errorMessage),
        details: normalizedDetails,
        structureProposalIds: structureIds,
        relationProposalIds: relationIds,
      },
    ];
    const update = this.database.prepare(`
      UPDATE memory_consolidation_runs
      SET status = ?, structure_proposal_ids_json = ?, relation_proposal_ids_json = ?,
          error_message = ?, failure_history_json = ?, available_at = ?,
          lease_owner = '', lease_expires_at = NULL,
          review_state = CASE WHEN ? = 1 THEN 'pending' ELSE 'not-required' END,
          reviewed_by = '', review_note = '', reviewed_at = NULL,
          completed_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'running'
        AND lease_owner = ? AND lease_expires_at > ?
    `).run(
      shouldRetry ? "planned" : "failed",
      json(structureIds, []),
      json(relationIds, []),
      clean(errorMessage),
      canonicalJson(history, []),
      shouldRetry ? availableAt : run.available_at,
      shouldRetry ? 0 : 1,
      shouldRetry ? null : failedIso,
      failedIso,
      normalizedAgentId,
      run.id,
      normalizedWorkerId,
      failedIso,
    );
    if (Number(update.changes || 0) !== 1) {
      throw new Error("Consolidation run changed while its failure was being recorded.");
    }
    return this.getConsolidationRun(normalizedAgentId, run.id);
  },

  finishConsolidationRun({
    agentId,
    runId,
    status,
    structureProposalIds = [],
    relationProposalIds = [],
    errorMessage = "",
    workerId,
    now = nowIso(),
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedStatus = clean(status);
    if (!["completed", "no_proposals", "cancelled"].includes(normalizedStatus)) {
      throw new Error("A consolidation run failure must use failConsolidationRun so retries and review are preserved.");
    }
    const run = this.getConsolidationRun(normalizedAgentId, runId);
    if (!run) throw new Error("Consolidation run does not exist for this Agent.");
    if (run.status !== "running") {
      throw new Error(`Consolidation run is already ${run.status}.`);
    }
    const normalizedWorkerId = clean(workerId);
    const finishedAt = new Date(clean(now));
    if (!normalizedWorkerId || !Number.isFinite(finishedAt.getTime())) {
      throw new Error("Finishing a consolidation run requires workerId and a valid time.");
    }
    const timestamp = finishedAt.toISOString();
    if (run.lease_owner !== normalizedWorkerId
      || !clean(run.lease_expires_at) || run.lease_expires_at <= timestamp) {
      throw new Error("Consolidation run lease is no longer owned by this worker.");
    }
    const structureIds = cleanStringList([...run.structureProposalIds, ...structureProposalIds]);
    const relationIds = cleanStringList([...run.relationProposalIds, ...relationProposalIds]);
    if (normalizedStatus === "completed" && !structureIds.length && !relationIds.length) {
      throw new Error("Completed consolidation run requires at least one proposal.");
    }
    if (normalizedStatus === "no_proposals"
      && (structureIds.length || relationIds.length)) {
      throw new Error(`${normalizedStatus} consolidation run cannot reference proposals.`);
    }
    if (structureIds.length) {
      const rows = this.database.prepare(`
        SELECT id FROM memory_structure_proposals
        WHERE agent_id = ? AND id IN (${structureIds.map(() => "?").join(", ")})
      `).all(normalizedAgentId, ...structureIds);
      if (rows.length !== structureIds.length) {
        throw new Error("Consolidation structure proposals must belong to the same Agent.");
      }
    }
    if (relationIds.length) {
      const rows = this.database.prepare(`
        SELECT id FROM memory_relation_proposals
        WHERE agent_id = ? AND id IN (${relationIds.map(() => "?").join(", ")})
      `).all(normalizedAgentId, ...relationIds);
      if (rows.length !== relationIds.length) {
        throw new Error("Consolidation relation proposals must belong to the same Agent.");
      }
    }
    const result = this.database.prepare(`
      UPDATE memory_consolidation_runs
      SET status = ?, structure_proposal_ids_json = ?, relation_proposal_ids_json = ?,
          error_message = ?, completed_at = ?, lease_owner = '', lease_expires_at = NULL,
          updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'running'
        AND lease_owner = ? AND lease_expires_at > ?
    `).run(
      normalizedStatus,
      json(structureIds, []),
      json(relationIds, []),
      clean(errorMessage),
      timestamp,
      timestamp,
      normalizedAgentId,
      run.id,
      normalizedWorkerId,
      timestamp,
    );
    if (Number(result.changes || 0) !== 1) {
      throw new Error("Consolidation run changed while it was being finished.");
    }
    return this.getConsolidationRun(normalizedAgentId, run.id);
  },

  reviewConsolidationFailure({
    agentId,
    runId,
    action,
    reviewedBy = "human",
    note = "",
    reviewedAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedAction = clean(action).toLowerCase();
    const timestamp = new Date(clean(reviewedAt));
    if (!normalizedAgentId || !clean(runId) || !["accept", "dismiss"].includes(normalizedAction)
      || !Number.isFinite(timestamp.getTime())) {
      throw new Error("Reviewing a consolidation failure requires Agent, run, action, and valid time.");
    }
    const run = this.getConsolidationRun(normalizedAgentId, runId);
    if (!run || run.status !== "failed" || run.review_state !== "pending") {
      throw new Error("Consolidation failure is not awaiting human review.");
    }
    const hasPartialProposals = run.structureProposalIds.length > 0
      || run.relationProposalIds.length > 0;
    if (normalizedAction === "accept" && !hasPartialProposals) {
      throw new Error("Consolidation failure has no completed proposal to accept.");
    }
    const reviewedIso = timestamp.toISOString();
    const update = this.database.prepare(`
      UPDATE memory_consolidation_runs
      SET status = ?, review_state = ?, reviewed_by = ?, review_note = ?, reviewed_at = ?,
          completed_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'failed' AND review_state = 'pending'
    `).run(
      normalizedAction === "accept" ? "completed" : "cancelled",
      normalizedAction === "accept" ? "accepted" : "dismissed",
      clean(reviewedBy) || "human",
      clean(note),
      reviewedIso,
      reviewedIso,
      reviewedIso,
      normalizedAgentId,
      run.id,
    );
    if (Number(update.changes || 0) !== 1) {
      throw new Error("Consolidation failure changed before the review decision was stored.");
    }
    return this.getConsolidationRun(normalizedAgentId, run.id);
  },
};
