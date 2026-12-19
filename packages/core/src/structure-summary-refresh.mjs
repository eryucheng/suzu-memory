import { readOrganizationInput } from './organization-input.mjs';
import { retireStructureAssociations } from './association-graph.mjs';
import { MAINTENANCE_TASK_TYPES } from './maintenance-tasks.mjs';
import { expectedStructureSummary, selectBoundedSummaryMemberIds } from './structure-provenance.mjs';

export function enqueueStructureSummaryRefresh(repository, agentId, memory) {
  if (!memory || memory.kind === 'episode') return;
  const memberIds = selectBoundedSummaryMemberIds(repository, agentId, memory, { limit: Infinity });
  const input = readOrganizationInput(repository, agentId, memberIds);
  retireStructureAssociations(repository, agentId, memory.id);
  repository.enqueueMaintenanceTask({ agentId, lane: 'semantic', taskType: MAINTENANCE_TASK_TYPES.structureSummary,
    payload: { batchId: `organization-members:${input.hash}`, memoryIds: [memory.id],
      expectedSummary: expectedStructureSummary(memory) } });
}
