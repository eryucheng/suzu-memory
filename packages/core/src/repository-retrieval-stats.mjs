import { RETRIEVAL_FEEDBACK_SIGNALS } from "./ontology.mjs";
import {
  clean,
  cleanStringList,
  normalizeTimeWindow,
} from './repository-shared.mjs';

function paginateRetrievalStats(values, {
  limit,
  defaultLimit,
  offset = 0,
  requireComplete = false,
  label,
}) {
  const skip = Math.max(0, Math.trunc(Number(offset) || 0));
  const maximum = limit === Infinity ? Infinity : Math.max(1, Math.trunc(Number(limit) || defaultLimit));
  if (requireComplete && skip > 0 && values.length > 0) {
    throw new Error(`${label} cannot be complete when offset (${skip}) skips results.`);
  }
  if (requireComplete && Number.isFinite(maximum) && values.length > maximum) {
    throw new Error(`${label} exceed the complete-result limit of ${maximum}.`);
  }
  return Number.isFinite(maximum) ? values.slice(skip, skip + maximum) : values.slice(skip);
}

export const retrievalStatsMethods = {
  listMemoryRetrievalStats(agentId, {
    memoryIds = [],
    limit = 200,
    offset = 0,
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
    const values = [...stats.values()]
      .sort((left, right) => (
        String(right.lastSelectedAt || "").localeCompare(String(left.lastSelectedAt || ""))
        || right.selectedCount - left.selectedCount
        || left.memoryId.localeCompare(right.memoryId)
      ));
    return paginateRetrievalStats(values, {
      limit,
      defaultLimit: 200,
      offset,
      requireComplete,
      label: "Memory retrieval stats",
    });
  },

  listEdgeRetrievalStats(agentId, {
    edgeIds = [],
    limit = 200,
    offset = 0,
    requireComplete = false,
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
    const values = [...stats.values()]
      .sort((left, right) => (
        String(right.lastTraversedAt || "").localeCompare(String(left.lastTraversedAt || ""))
        || right.traversedCount - left.traversedCount
        || left.edgeId.localeCompare(right.edgeId)
      ));
    return paginateRetrievalStats(values, {
      limit,
      defaultLimit: 200,
      offset,
      requireComplete,
      label: "Edge retrieval stats",
    });
  },

  listEdgeRetrievalStatsByView(agentId, {
    edgeIds = [],
    intentViews = [],
    limit = 500,
    offset = 0,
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
    const values = [...stats.values()]
      .sort((left, right) => (
        String(right.lastTraversedAt || "").localeCompare(String(left.lastTraversedAt || ""))
        || right.traversedCount - left.traversedCount
        || left.edgeId.localeCompare(right.edgeId)
        || left.intentView.localeCompare(right.intentView)
      ));
    return paginateRetrievalStats(values, {
      limit,
      defaultLimit: 500,
      offset,
      requireComplete,
      label: "Edge retrieval stats",
    });
  },
};
