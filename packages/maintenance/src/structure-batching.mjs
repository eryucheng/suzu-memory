import { createHash } from "node:crypto";
import { DIRECT_INGESTION_MEMORY_KINDS, REAL_WORLD_COMPATIBLE_FRAMES, assertEventSourceExecutionCurrent, executionEventSourceView, readOrganizationWorkInput,
  memoryMaintenanceTaskPayload } from "@suzu-memory/core";
import { planNewMemoryGroups } from '@suzu-memory/structurer';

const unique = values => [...new Set(values.filter(Boolean))];
const versionKey = memory => JSON.stringify([memory.id, memory.fingerprint || memory.updatedAt || memory.updated_at]);
const progressPlans = new WeakMap();

function useTransferredStructureWork({ repository, agentId, completed, eligible, reserved, sourceView }) {
  const batchIds = unique(completed.filter(({ payload }) => payload.memoryIds?.some(id => eligible.has(id)))
    .map(({ result }) => result.consolidationRunId && result.structureBatch?.id));
  if (!batchIds.length) return;
  // The original run and its replacements keep the same queue batch ID. A
  // newer edit waits for an active owner to settle; an already covered version
  // needs no second plan from the edit task.
  const runs = repository.database.prepare(`
    SELECT status, trigger_ids_json, metadata_json -> '$.organizationInput.memories' AS inputs_json,
      COALESCE(metadata_json -> '$.organizationProgress.organizationInput.memories', candidate_ids_json) AS dependencies_json
    FROM memory_consolidation_runs
    WHERE agent_id = ? AND status <> 'cancelled' AND json_type(metadata_json, '$.newMemoryPlan') = 'object'
      AND json_extract(metadata_json, '$.accumulatedStructureBatchId') IN (SELECT value FROM json_each(?))
  `).all(agentId, JSON.stringify(batchIds));
  for (const run of runs) {
    const triggers = JSON.parse(run.trigger_ids_json);
    if (sourceView) {
      const dependencies = JSON.parse(run.dependencies_json).map(item => item.id ?? item);
      if ([...triggers, ...dependencies].some(id => !sourceView.maintenanceMemoryIds.has(id))) continue;
    }
    const versions = new Map(JSON.parse(run.inputs_json).map(memory => [memory.id, memory.fingerprint]));
    const active = run.status === 'planned' || run.status === 'running';
    for (const id of triggers) {
      const memory = eligible.get(id);
      if (!memory) continue;
      if (versions.get(id) === memory.fingerprint) eligible.delete(id);
      else if (active) reserved.add(versionKey(memory));
    }
  }
}

function selectAccumulatedStructureTasks({ repository, agentId, now, flushStructure = false, generator, embeddingModel,
  inspect = false, structurePlanObserver }) {
  assertEventSourceExecutionCurrent(agentId);
  if (!repository.database.prepare(`SELECT 1 FROM memory_maintenance_tasks
    WHERE agent_id = ? AND task_type = 'structure-proposal' AND attempt_count < max_attempts
      AND available_at <= ? AND (status = 'pending'
        OR (status = 'running' AND lease_expires_at <= ?)) LIMIT 1`).get(agentId, now, now)) {
    return { taskIds: [], emptyTaskIds: [], eligible: new Map(), pendingMemoryCount: 0, accumulatingTaskCount: 0 };
  }
  const sourceView = executionEventSourceView(repository, agentId);
  const queued = [];
  for (let offset = 0; ; offset += 500) {
    const page = repository.listMaintenanceTasks(agentId, {
      taskTypes: ["structure-proposal"], statuses: ["pending", "running"], limit: 500, offset,
    });
    queued.push(...page);
    if (page.length < 500) break;
  }
  const tasks = queued.filter(task => task.attempt_count < task.max_attempts && task.available_at <= now
    && (task.status === "pending" || task.lease_expires_at <= now)
    && (!sourceView || (task.payload.memoryIds?.length
      && task.payload.memoryIds.every(id => sourceView.maintenanceMemoryIds.has(id)))));
  const requestedIds = unique(tasks.flatMap(task => task.payload.memoryIds || []));
  const completed = repository.database.prepare(`
    SELECT payload_json, result_json FROM memory_maintenance_tasks
    WHERE agent_id = ? AND task_type = 'structure-proposal' AND status = 'completed'
      AND EXISTS (SELECT 1 FROM json_each(payload_json, '$.memoryIds') member
        WHERE member.value IN (SELECT value FROM json_each(?)))
  `).all(agentId, JSON.stringify(requestedIds)).map(row => ({ payload: JSON.parse(row.payload_json), result: JSON.parse(row.result_json) }));
  const processed = new Set(completed.flatMap(({ result, payload }) =>
    (result.processedMemoryVersions || payload.memoryVersions || []).map(versionKey)));
  const input = readOrganizationWorkInput(repository, agentId, requestedIds);
  const fingerprints = new Map(input.memories.map(memory => [memory.id, memory.fingerprint]));
  const eligible = new Map(requestedIds.map(id => repository.getMemory(id))
    .filter(memory => memory?.agent_id === agentId && memory.status === "active"
      && memory.layer !== "provisional" && DIRECT_INGESTION_MEMORY_KINDS.includes(memory.kind)
      && !processed.has(versionKey({ id: memory.id, fingerprint: fingerprints.get(memory.id) }))
      && !processed.has(versionKey(memory)))
    .map(memory => [memory.id, { ...memory, fingerprint: fingerprints.get(memory.id) }]));
  const availableTaskIds = new Set(tasks.map(task => task.id));
  const frozen = tasks.find(task => task.result?.structureBatch
    && task.result.structureBatch.taskIds.every(id => {
      if (availableTaskIds.has(id)) return true;
      const settled = repository.getMaintenanceTask(agentId, id);
      return settled?.status === 'completed' && (settled.result?.reason === 'memory-deleted'
        || settled.result?.structureBatch?.id === task.result.structureBatch.id);
    }));
  if (frozen) {
    // Earlier releases could retire a deleted member's task independently. The
    // surviving owners must still be able to settle their shared checkpoint.
    const batch = { ...frozen.result.structureBatch,
      taskIds: frozen.result.structureBatch.taskIds.filter(id => availableTaskIds.has(id)) };
    return { taskIds: batch.taskIds, emptyTaskIds: [], batch, pendingMemoryCount: 0, accumulatingTaskCount: 0 };
  }
  // A waiting/in-flight batch owns these memory versions until it is settled.
  const reserved = new Set(queued.flatMap(task => task.result?.structureBatch?.memoryVersions || []).map(versionKey));
  useTransferredStructureWork({ repository, agentId, completed, eligible, reserved, sourceView });
  const groups = new Map();
  const empty = [];
  for (const task of tasks) {
    if (task.result?.structureBatch) continue;
    if ((task.payload.memoryIds || []).some(id => eligible.has(id) && reserved.has(versionKey(eligible.get(id))))) continue;
    const ids = (task.payload.memoryIds || []).filter(id => eligible.has(id));
    if (!ids.length) { empty.push(task); continue; }
    const priorMembers = task.failureHistory?.findLast(item => item.details?.memoryIds)?.details.memoryIds;
    const key = task.attempt_count > 0
      ? `retry:${JSON.stringify(priorMembers?.slice().sort() || [task.id])}` : "new-memories";
    const group = groups.get(key) || [];
    group.push(task);
    groups.set(key, group);
  }
  let selected = [];
  let newMemoryPlan;
  let pendingMemoryCount = 0;
  let accumulatingTaskCount = 0;
  for (const group of groups.values()) {
    const memoryIds = unique(group.flatMap(task => task.payload.memoryIds || []).filter(id => eligible.has(id)));
    pendingMemoryCount += memoryIds.length;
    if (group[0].attempt_count > 0) {
      // Older retries without a checkpoint still own their original tasks.
      if (!selected.length) selected = group;
      continue;
    }
    const planOptions = { repository, agentId, memoryIds, generator, embeddingModel, flush: flushStructure };
    const cacheable = inspect && !sourceView && !repository.transactionDepth;
    const observer = cacheable ? structurePlanObserver?.() : null;
    const owner = cacheable ? observer || repository.database : null;
    // data_version is meaningful across reads of the same observer, even as
    // each status request opens a new read-only repository.
    const revision = observer ? () => observer.prepare('PRAGMA data_version').get().data_version
      : () => repository.mutationVersion;
    const version = owner && revision();
    const key = owner && JSON.stringify([version, agentId, repository.timeZone, embeddingModel, flushStructure,
      generator?.contextTokenLimit, generator?.maximumContextTokens, generator?.outputTokenLimit,
      memoryIds.map(id => [id, fingerprints.get(id)])]);
    const previous = owner && progressPlans.get(owner);
    const cached = previous && previous.key === key && previous.generator === generator
      && previous.measureInputTokens === generator?.measureInputTokens;
    const plan = cached ? previous.plan : planNewMemoryGroups(planOptions);
    if (owner && !cached && revision() === version) {
      progressPlans.set(owner, { key, generator, measureInputTokens: generator?.measureInputTokens, plan });
    }
    const readyIds = new Set(plan.groups.flatMap(part => part.memoryIds));
    const readyTasks = group.filter(task => task.payload.memoryIds.some(id => readyIds.has(id)));
    accumulatingTaskCount += group.length - readyTasks.length;
    if (!selected.length && readyTasks.length) {
      selected = readyTasks;
      newMemoryPlan = plan;
    }
  }
  return { taskIds: selected.map(task => task.id), emptyTaskIds: empty.map(task => task.id),
    eligible, newMemoryPlan, pendingMemoryCount, accumulatingTaskCount };
}

export function inspectAccumulatedStructureTasks(options) {
  const { accumulatingTaskCount, pendingMemoryCount } = selectAccumulatedStructureTasks({
    ...options, inspect: true, now: new Date().toISOString(),
  });
  return { accumulatingTaskCount, pendingMemoryCount };
}

function currentStructureBatch(repository, agentId, batch, generator, embeddingModel) {
  const view = executionEventSourceView(repository, agentId);
  const memories = batch.memoryIds.map(id => repository.getMemory(id)).filter(memory => memory?.agent_id === agentId
    && memory.status === 'active' && memory.layer !== 'provisional' && DIRECT_INGESTION_MEMORY_KINDS.includes(memory.kind)
    && (!view || view.memoryIds.has(memory.id)));
  const memoryIds = memories.map(memory => memory.id);
  const organizationInput = readOrganizationWorkInput(repository, agentId, memoryIds);
  if (batch.organizationInput?.hash === organizationInput.hash && (!batch.newMemoryPlan || batch.newMemoryPlan.version === 2)) return batch;
  // A checkpoint only proves coverage for its recorded input. Rebuild this
  // affected batch after a semantic change, keeping other batches untouched.
  const fingerprints = new Map(organizationInput.memories.map(memory => [memory.id, memory.fingerprint]));
  const memoryVersions = memories.map(memory => ({ id: memory.id, updatedAt: memory.updated_at, fingerprint: fingerprints.get(memory.id) }));
  const newMemoryPlan = batch.newMemoryPlan && batch.organizationInput
    ? { ...planNewMemoryGroups({ repository, agentId, memoryIds, generator, embeddingModel }),
      waitingMemoryIds: batch.newMemoryPlan.waitingMemoryIds }
    : batch.newMemoryPlan;
  return { id: batch.id, taskIds: batch.taskIds, memoryIds, memoryVersions, organizationInput,
    ...(newMemoryPlan ? { newMemoryPlan } : {}) };
}

export function planStructureProposalParts(repository, batch) {
  const groups = Map.groupBy(batch.memoryIds, id => {
    const memory = repository.getMemory(id);
    return memory.reality === 'real' && REAL_WORLD_COMPATIBLE_FRAMES.includes(memory.world_frame)
      ? 'real' : JSON.stringify([memory.reality, memory.world_id, memory.world_frame]);
  });
  return [...groups.values()].map((memoryIds, index) => ({ id: `${batch.id}:world-${index}`, memoryIds, status: 'pending' }));
}

export function claimAccumulatedStructureTasks({ repository, agentId, workerId, flushStructure = false, generator, embeddingModel }) {
  return repository.transaction(() => {
    const now = new Date().toISOString();
    const { taskIds, emptyTaskIds = [], batch: frozenBatch, eligible, newMemoryPlan, pendingMemoryCount } = selectAccumulatedStructureTasks({
      repository, agentId, now, flushStructure, generator, embeddingModel,
    });
    let effectiveWorkerId = workerId;
    for (let index = 0; index < emptyTaskIds.length; index += 100) {
      const page = repository.claimMaintenanceTasks({
        agentId, lane: "semantic", taskTypes: ["structure-proposal"],
        taskIds: emptyTaskIds.slice(index, index + 100), maximumTasks: 100, workerId: effectiveWorkerId, claimedAt: now,
      });
      effectiveWorkerId = page.workerId;
      for (const task of page.tasks) repository.finishMaintenanceTask({
        agentId, taskId: task.id, workerId: page.workerId, completedAt: now,
        result: { status: "completed", reason: "no-eligible-memories", processedMemoryVersions: [], consolidationRunId: "" },
      });
    }
    if (!taskIds.length) return { workerId: effectiveWorkerId, tasks: [], memoryIds: [], pendingMemoryCount };
    let claimed;
    for (let index = 0; index < taskIds.length; index += 100) {
      const page = repository.claimMaintenanceTasks({
        agentId, lane: "semantic", taskTypes: ["structure-proposal"],
        taskIds: taskIds.slice(index, index + 100), maximumTasks: 100, workerId: claimed?.workerId ?? effectiveWorkerId, claimedAt: now,
      });
      if (claimed) claimed.tasks.push(...page.tasks);
      else claimed = page;
    }
    if (frozenBatch) {
      if (claimed.tasks.length !== frozenBatch.taskIds.length) throw new Error("Structure batch could not be claimed atomically.");
      const batch = currentStructureBatch(repository, agentId, frozenBatch, generator, embeddingModel);
      for (const task of claimed.tasks) repository.checkpointMaintenanceTask({ agentId, taskId: task.id, workerId: claimed.workerId,
        result: { structureBatch: batch } });
      return { ...claimed, batch, memoryIds: batch.memoryIds, memoryVersions: batch.memoryVersions, pendingMemoryCount };
    }
    const memoryIds = newMemoryPlan ? newMemoryPlan.groups.flatMap(group => group.memoryIds)
      : unique(claimed.tasks.flatMap(task => task.payload.memoryIds || []).filter(id => eligible.has(id)));
    const id = `accumulated-structure:${createHash("sha256").update(claimed.tasks.map(task => task.id).sort().join(":" )).digest("hex").slice(0, 24)}`;
    const batch = currentStructureBatch(repository, agentId, { id, taskIds: claimed.tasks.map(task => task.id), memoryIds, newMemoryPlan },
      generator, embeddingModel);
    // Archive tasks can straddle the token boundary. Queue only their unclaimed
    // memories in the same transaction as the ready groups' checkpoint.
    const waiting = new Set(newMemoryPlan?.waitingMemoryIds);
    for (const task of claimed.tasks) {
      const remaining = task.payload.memoryIds?.filter(id => waiting.has(id));
      if (!remaining?.length) continue;
      repository.enqueueMaintenanceTask({ agentId, lane: task.lane, taskType: task.task_type, priority: task.priority,
        maxAttempts: task.max_attempts, payload: memoryMaintenanceTaskPayload({ repository, agentId,
          batchId: `remaining:${task.id}`, memoryIds: remaining }) });
    }
    for (const task of claimed.tasks) repository.checkpointMaintenanceTask({ agentId, taskId: task.id, workerId: claimed.workerId,
      result: { structureBatch: batch } });
    return { ...claimed, batch, memoryIds, pendingMemoryCount, memoryVersions: batch.memoryVersions };
  });
}
