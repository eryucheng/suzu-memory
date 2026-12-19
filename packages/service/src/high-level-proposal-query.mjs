import {
  normalizeConsolidationRun,
  normalizeIngestionDecision,
  normalizeMaintenanceTask,
  normalizePreferenceStateProposal,
  normalizeRelationProposal,
  normalizeReportedStateProposal,
  normalizeStatePromotionProposal,
  normalizeStructureProposal,
} from "@suzu-memory/core";
import { consolidationFailureReviewEnvelope } from "./review-console.mjs";

const SIMPLE_SOURCE_HYDRATORS = Object.freeze({
  ingestion: Object.freeze({
    table: "memory_ingestion_decisions",
    normalize: normalizeIngestionDecision,
  }),
  structure: Object.freeze({
    table: "memory_structure_proposals",
    normalize: normalizeStructureProposal,
  }),
  "state-promotion": Object.freeze({
    table: "memory_state_promotion_proposals",
    normalize: normalizeStatePromotionProposal,
  }),
  "maintenance-task": Object.freeze({
    table: "memory_maintenance_tasks",
    normalize: normalizeMaintenanceTask,
  }),
  "consolidation-run": Object.freeze({
    table: "memory_consolidation_runs",
    normalize: (row) => consolidationFailureReviewEnvelope(normalizeConsolidationRun(row)),
  }),
});

function buildHighLevelProposalBranches(agentId, selectedTypes, states) {
  const branches = [];
  const addBranch = ({ type, source, table, index, whereClauses, parameters }) => {
    branches.push({
      type,
      source,
      table,
      index,
      where: whereClauses.join(" AND "),
      parameters,
    });
  };
  for (const type of selectedTypes) {
    const supportedStates = ["relation", "state-promotion"].includes(type)
      ? states
      : states.filter((state) => state !== "revoked");
    if (!supportedStates.length) continue;
    const statePlaceholders = supportedStates.map(() => "?").join(", ");
    const baseClauses = ["agent_id = ?", `review_state IN (${statePlaceholders})`];
    const baseParameters = [agentId, ...supportedStates];
    if (type === "event-continuity") {
      addBranch({
        type,
        source: "maintenance-task",
        table: "memory_maintenance_tasks",
        index: "memory_maintenance_tasks_review",
        whereClauses: [...baseClauses, "task_type = 'event-continuity-review'"],
        parameters: baseParameters,
      });
    } else if (type === "ingestion") {
      addBranch({
        type,
        source: "ingestion",
        table: "memory_ingestion_decisions",
        index: "memory_ingestion_decisions_review",
        whereClauses: baseClauses,
        parameters: baseParameters,
      });
    } else if (type === "reported-state") {
      addBranch({
        type,
        source: "reported-state",
        table: "memory_reported_state_proposals",
        index: "memory_reported_state_proposals_review",
        whereClauses: baseClauses,
        parameters: baseParameters,
      });
    } else if (type === "structure") {
      addBranch({
        type,
        source: "structure",
        table: "memory_structure_proposals",
        index: "memory_structure_proposals_review",
        whereClauses: [
          ...baseClauses,
          "(review_state <> 'pending' OR COALESCE(json_extract(metadata_json, '$.evidenceSuspended'), 0) = 0)",
        ],
        parameters: baseParameters,
      });
    } else if (type === "preference-state") {
      addBranch({
        type,
        source: "preference-state",
        table: "memory_preference_state_proposals",
        index: "memory_preference_state_proposals_review",
        whereClauses: baseClauses,
        parameters: baseParameters,
      });
    } else if (type === "state-promotion") {
      addBranch({
        type,
        source: "state-promotion",
        table: "memory_state_promotion_proposals",
        index: "memory_state_promotion_proposals_review",
        whereClauses: baseClauses,
        parameters: baseParameters,
      });
    } else if (type === "relation") {
      addBranch({
        type,
        source: "relation",
        table: "memory_relation_proposals",
        index: "memory_relation_proposals_review",
        whereClauses: baseClauses,
        parameters: baseParameters,
      });
    } else {
      addBranch({
        type: "maintenance-failure",
        source: "maintenance-task",
        table: "memory_maintenance_tasks",
        index: "memory_maintenance_tasks_review",
        whereClauses: [...baseClauses, "task_type <> 'event-continuity-review'"],
        parameters: baseParameters,
      });
      addBranch({
        type: "maintenance-failure",
        source: "consolidation-run",
        table: "memory_consolidation_runs",
        index: "memory_consolidation_runs_review",
        whereClauses: [...baseClauses, "status IN ('failed', 'completed', 'cancelled')"],
        parameters: baseParameters,
      });
    }
  }
  return branches;
}

function groupByProposalId(childRows, mapRow = (row) => row) {
  const grouped = new Map();
  for (const row of childRows) {
    let items = grouped.get(row.proposal_id);
    if (!items) {
      items = [];
      grouped.set(row.proposal_id, items);
    }
    items.push(mapRow(row));
  }
  return grouped;
}

function hydrateHighLevelProposalRows(db, agentId, rows, envelopeFor) {
  if (!rows.length) return [];
  const idsBySource = new Map();
  for (const row of rows) {
    let ids = idsBySource.get(row.source);
    if (!ids) {
      ids = new Set();
      idsBySource.set(row.source, ids);
    }
    ids.add(row.id);
  }
  const loadMainRows = (table, idsJson) => db.prepare(`
    SELECT * FROM ${table}
    WHERE agent_id = ? AND id IN (SELECT value FROM json_each(?))
  `).all(agentId, idsJson);
  const proposalsBySource = new Map();
  for (const [source, idSet] of idsBySource) {
    const idsJson = JSON.stringify([...idSet]);
    const map = new Map();
    const simple = SIMPLE_SOURCE_HYDRATORS[source];
    if (simple) {
      for (const row of loadMainRows(simple.table, idsJson)) {
        map.set(row.id, simple.normalize(row));
      }
    } else if (source === "reported-state") {
      const mainRows = loadMainRows("memory_reported_state_proposals", idsJson);
      const observations = groupByProposalId(db.prepare(`
        SELECT proposal_id, observation_id, evidence_role, ordinal
        FROM memory_reported_state_proposal_observations
        WHERE agent_id = ? AND proposal_id IN (SELECT value FROM json_each(?))
        ORDER BY proposal_id ASC, ordinal ASC, observation_id ASC
      `).all(agentId, idsJson));
      for (const row of mainRows) {
        map.set(row.id, normalizeReportedStateProposal(row, observations.get(row.id) || []));
      }
    } else if (source === "preference-state") {
      const mainRows = loadMainRows("memory_preference_state_proposals", idsJson);
      const evidence = groupByProposalId(db.prepare(`
        SELECT * FROM memory_preference_proposal_evidence
        WHERE agent_id = ? AND proposal_id IN (SELECT value FROM json_each(?))
        ORDER BY proposal_id ASC, direction ASC, evidence_group_id ASC, memory_id ASC
      `).all(agentId, idsJson));
      for (const row of mainRows) {
        map.set(row.id, normalizePreferenceStateProposal(row, evidence.get(row.id) || []));
      }
    } else if (source === "relation") {
      const mainRows = loadMainRows("memory_relation_proposals", idsJson);
      const evidence = groupByProposalId(db.prepare(`
        SELECT evidence.proposal_id, source.*, evidence.endpoint_coverage
        FROM memory_relation_proposal_evidence AS evidence
        JOIN source_records AS source ON source.id = evidence.source_id
        WHERE evidence.agent_id = ? AND evidence.proposal_id IN (SELECT value FROM json_each(?))
        ORDER BY evidence.proposal_id ASC, source.occurred_at ASC, source.recorded_at ASC, source.id ASC
      `).all(agentId, idsJson), ({ proposal_id: _proposalId, ...item }) => item);
      for (const row of mainRows) {
        map.set(row.id, normalizeRelationProposal(row, evidence.get(row.id) || []));
      }
    }
    proposalsBySource.set(source, map);
  }
  return rows
    .map((row) => envelopeFor(row.type, proposalsBySource.get(row.source)?.get(row.id) || null))
    .filter(Boolean);
}

export function queryHighLevelProposals(repository, database, agentId, {
  selectedTypes,
  states,
  limit = 100,
  offset = 0,
  envelopeFor,
}) {
  const unlimited = limit === Infinity;
  const maximum = unlimited ? Infinity : Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
  const sqlLimit = unlimited ? -1 : maximum;
  const skip = Math.max(0, Math.trunc(Number(offset) || 0));
  const branches = buildHighLevelProposalBranches(agentId, selectedTypes, states);
  if (!branches.length) {
    return {
      total: 0,
      ...(unlimited ? {} : { limit: maximum }),
      offset: skip,
      hasMore: false,
      truncated: false,
      items: [],
    };
  }
  const db = database || repository.database;
  const countSql = branches
    .map((branch, index) => (
      `SELECT ${index} AS branch_index, COUNT(*) AS count FROM ${branch.table} INDEXED BY ${branch.index} WHERE ${branch.where}`
    ))
    .join(" UNION ALL ");
  const countParameters = branches.flatMap((branch) => branch.parameters);
  const countRows = db.prepare(countSql).all(...countParameters);
  const branchCounts = new Map(countRows.map((row) => [Number(row.branch_index), Number(row.count || 0)]));
  let total = 0;
  const activeBranches = [];
  for (let index = 0; index < branches.length; index += 1) {
    const count = branchCounts.get(index) || 0;
    total += count;
    if (count > 0) activeBranches.push(branches[index]);
  }
  if (!total || skip >= total || !activeBranches.length) {
    return {
      total,
      ...(unlimited ? {} : { limit: maximum }),
      offset: skip,
      hasMore: false,
      truncated: false,
      items: [],
    };
  }
  const selectSql = `
    SELECT type, source, id, created_at
    FROM (${
      activeBranches.map((branch) => (
        `SELECT '${branch.type}' AS type, '${branch.source}' AS source, id, created_at FROM ${branch.table} INDEXED BY ${branch.index} WHERE ${branch.where}`
      )).join(" UNION ALL ")
    })
    ORDER BY created_at DESC, id DESC, type ASC
    LIMIT ? OFFSET ?
  `;
  const selectParameters = activeBranches.flatMap((branch) => branch.parameters);
  const rows = db.prepare(selectSql).all(...selectParameters, sqlLimit, skip);
  const items = hydrateHighLevelProposalRows(db, agentId, rows, envelopeFor);
  const hasMore = skip + items.length < total;
  return {
    total,
    ...(unlimited ? {} : { limit: maximum }),
    offset: skip,
    hasMore,
    truncated: hasMore,
    items,
  };
}
