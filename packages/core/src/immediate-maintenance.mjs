import { updateAssociationGraph } from './association-graph.mjs';
import { assertEventSourceExecutionCurrent } from './event-source-execution.mjs';
import { MAINTENANCE_TASK_TYPES, enqueueMemoryMaintenanceTasks, memoryMaintenanceTaskPayload as taskPayload } from './maintenance-tasks.mjs';
import { DIRECT_INGESTION_MEMORY_KINDS } from './ontology.mjs';

const clean = value => String(value ?? '').trim();
const uniqueStrings = values => [...new Set((Array.isArray(values) ? values : []).map(clean).filter(Boolean))];

/**
 * Runs deterministic bookkeeping for newly stored memories and records the
 * pending relation and model work in the persistent maintenance queue.
 */
export function runImmediateMemoryMaintenance({
  repository,
  agentId,
  batchId = "",
  memoryIds = [],
  embeddingMemoryIds = memoryIds,
  followUpTaskTypes = [MAINTENANCE_TASK_TYPES.memoryEmbedding, MAINTENANCE_TASK_TYPES.structureProposal],
  planConsolidation = true,
  requiredFollowUpEnqueue = false,
} = {}) {
  if (!repository) throw new Error("Immediate memory maintenance requires a repository.");
  const normalizedAgentId = clean(agentId);
  const normalizedMemoryIds = uniqueStrings(memoryIds).sort();
  const normalizedEmbeddingMemoryIds = uniqueStrings(embeddingMemoryIds).sort();
  const normalizedFollowUpTaskTypes = uniqueStrings(followUpTaskTypes);
  if (!normalizedAgentId) throw new Error("Immediate memory maintenance requires agentId.");
  if (normalizedFollowUpTaskTypes.some((taskType) => (
    !Object.values(MAINTENANCE_TASK_TYPES).includes(taskType)
  ))) {
    throw new Error("Immediate memory maintenance received an unknown follow-up task type.");
  }
  if (!normalizedMemoryIds.length && !normalizedEmbeddingMemoryIds.length) {
    return {
      status: "skipped",
      reason: "no-new-memories",
      associations: { status: "skipped", memories: 0 },
      consolidationPlan: null,
      queued: [],
      warnings: [],
    };
  }

  const warnings = [];
  const provisionalMemoryIdSet = new Set(normalizedMemoryIds.filter((memoryId) => (
    repository.getMemory(memoryId)?.layer === "provisional"
  )));
  const formalMemoryIds = normalizedMemoryIds.filter((memoryId) => (
    !provisionalMemoryIdSet.has(memoryId)
  ));
  let associations = { status: "skipped", memories: 0 };
  let consolidationPlan = null;
  const queued = [];
  try {
    associations = formalMemoryIds.length ? updateAssociationGraph({
      repository,
      agentId: normalizedAgentId,
      memoryIds: formalMemoryIds,
      ...(planConsolidation && { candidateMemoryIds: [] }),
    }) : associations;
  } catch (error) {
    assertEventSourceExecutionCurrent();
    warnings.push(`Association update failed: ${error.message}`);
  }
  if (planConsolidation && formalMemoryIds.length) {
    const eligibleIds = formalMemoryIds.filter(id => DIRECT_INGESTION_MEMORY_KINDS.includes(repository.getMemory(id)?.kind));
    consolidationPlan = { status: "accumulating", memoryIds: eligibleIds };
    if (eligibleIds.length && !normalizedFollowUpTaskTypes.includes(MAINTENANCE_TASK_TYPES.structureProposal)) {
      normalizedFollowUpTaskTypes.push(MAINTENANCE_TASK_TYPES.structureProposal);
    }
  }
  try {
    if (normalizedFollowUpTaskTypes.includes(MAINTENANCE_TASK_TYPES.memoryEmbedding)) {
      if (normalizedEmbeddingMemoryIds.length) {
        queued.push(...enqueueMemoryMaintenanceTasks({
          repository,
          agentId: normalizedAgentId,
          payload: taskPayload({
            repository,
            agentId: normalizedAgentId,
            batchId,
            memoryIds: normalizedEmbeddingMemoryIds,
          }),
          taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding],
        }));
      }
    }
    const semanticTaskTypes = normalizedFollowUpTaskTypes.filter(taskType => taskType !== MAINTENANCE_TASK_TYPES.memoryEmbedding);
    const activeMemoryIds = formalMemoryIds.filter(id => repository.getMemory(id)?.status === 'active');
    if (activeMemoryIds.length && semanticTaskTypes.length) {
      queued.push(...enqueueMemoryMaintenanceTasks({
        repository,
        agentId: normalizedAgentId,
        payload: taskPayload({
          repository,
          agentId: normalizedAgentId,
          batchId,
          memoryIds: activeMemoryIds,
        }),
        taskTypes: semanticTaskTypes,
      }));
    }
  } catch (error) {
    assertEventSourceExecutionCurrent();
    if (requiredFollowUpEnqueue) throw error;
    warnings.push(`Follow-up maintenance enqueue failed: ${error.message}`);
  }
  return {
    status: warnings.length ? "completed-with-warnings" : "completed",
    associations,
    consolidationPlan,
    queued: queued.map((task) => ({
      id: task.id,
      lane: task.lane,
      taskType: task.task_type,
      status: task.status,
      wasInserted: task.wasInserted,
    })),
    warnings,
  };
}
