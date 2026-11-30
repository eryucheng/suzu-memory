import { runMemoryConsolidation } from "./consolidation-service.mjs";
import { assertEventSourceExecutionCurrent, executionEventSourceView } from '@suzu-memory/core';
import { ORGANIZATION_PLAN_VERSION } from './organization-token-budget.mjs';

function clean(value) {
  return String(value ?? "").trim();
}

function boundedMaximum(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error("Memory consolidation batch maximumRuns must be an integer from 1 to 100.");
  }
  return parsed;
}

function resumeLegacyOrganization(repository, agentId, now) {
  const view = executionEventSourceView(repository, agentId);
  repository.transaction(() => {
    const rows = repository.database.prepare(`SELECT id, trigger_ids_json FROM memory_consolidation_runs
      WHERE agent_id = ? AND status = 'failed' AND review_state = 'pending'
        AND json_type(metadata_json, '$.organizationProgress.tokenBudget.newMemoryTokens') = 'integer'
        AND json_type(metadata_json, '$.organizationProgress.upgradeRequested') IS NULL`).all(agentId);
    const resume = repository.database.prepare(`UPDATE memory_consolidation_runs
      SET status='planned', attempt_count=0, available_at=?, completed_at=NULL, updated_at=?,
        metadata_json=json_set(metadata_json,'$.organizationProgress.upgradeRequested',?)
      WHERE agent_id=? AND id=?`);
    for (const row of rows) if (!view || JSON.parse(row.trigger_ids_json).every(id => view.maintenanceMemoryIds.has(id))) {
      resume.run(now, now, ORGANIZATION_PLAN_VERSION, agentId, row.id);
    }
  });
}

/**
 * Processes only already-planned runs, oldest first. This function is a
 * bounded single-worker operation; it does not schedule itself or accept any
 * generated proposal.
 */
export async function processPlannedConsolidationRuns({
  repository,
  agentId,
  generator,
  embeddingProvider,
  maximumRuns,
  usageLedgerPath = "",
  leaseSeconds = 900,
  now = new Date().toISOString(),
} = {}) {
  if (!repository) throw new Error("Memory consolidation batch requires a repository.");
  const normalizedAgentId = clean(agentId);
  if (!normalizedAgentId) throw new Error("Memory consolidation batch requires agentId.");
  if (typeof generator !== "function") {
    throw new Error("Memory consolidation batch requires a generator function.");
  }
  const limit = boundedMaximum(maximumRuns);
  if (generator.supportsPlannedOrganization && generator.supportsCombinedConsolidation) resumeLegacyOrganization(repository, normalizedAgentId, now);
  const selected = repository.listClaimableConsolidationRuns(normalizedAgentId, {
    now,
    limit,
  });
  const results = [];
  for (const run of selected) {
    try {
      const result = await runMemoryConsolidation({
        repository,
        agentId: normalizedAgentId,
        runId: run.id,
        structureGenerator: generator,
        relationGenerator: generator,
        embeddingProvider,
        leaseSeconds,
        structureOptions: { usageLedgerPath: clean(usageLedgerPath) },
        relationOptions: { usageLedgerPath: clean(usageLedgerPath) },
      });
      results.push({
        runId: run.id,
        status: result.status,
        structureProposalCount: result.run.structureProposalIds.length,
        relationProposalCount: result.run.relationProposalIds.length,
        ...(result.replacementRun ? { replacementRunId: result.replacementRun.id } : {}),
        error: clean(result.error || result.run.error_message),
      });
    } catch (error) {
      assertEventSourceExecutionCurrent();
      results.push({
        runId: run.id,
        status: "failed-to-run",
        structureProposalCount: 0,
        relationProposalCount: 0,
        error: clean(error?.message || error),
      });
    }
  }
  const counts = results.reduce((summary, result) => {
    summary[result.status] = (summary[result.status] || 0) + 1;
    return summary;
  }, {});
  return {
    status: results.some((result) => ["failed", "failed-to-run", "completed-with-failures"].includes(result.status))
      ? "completed-with-failures"
      : "completed",
    selected: selected.length,
    counts,
    results,
  };
}
