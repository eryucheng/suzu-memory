import { stateJudgmentFixture } from '../../analysis/test/state-judgment-fixture.mjs';
import { maintenanceWorkStatus } from '../src/index.mjs';
import assert from "node:assert/strict";
import test from "node:test";

import { MemoryRepository, openMemoryDatabase } from "@suzu-memory/core";
import { processPlannedConsolidationRuns } from '@suzu-memory/structurer';

import {
  inspectMaintenance,
  MAINTENANCE_TASK_TYPES,
  runEmbeddingMaintenance,
  runImmediateMemoryMaintenance,
  runSemanticMemoryMaintenance,
  runSemanticTaskMaintenance,
} from "../src/index.mjs";

const AGENT_ID = "maintenance-test";

function fixture() {
  const database = openMemoryDatabase(":memory:");
  return { database, repository: new MemoryRepository(database) };
}

test("maintenance counts describe all pending work even when diagnostic pages contain one item", () => {
  const { database, repository } = fixture();
  try {
    const source = repository.upsertSource({ agentId: AGENT_ID, sourceKind: "test", externalId: "source",
      occurredAt: "2026-10-23T00:00:00Z", speaker: "User", content: "喜欢阅读。" });
    const memory = repository.upsertMemory({ id: "evidence", agentId: AGENT_ID, kind: "utterance", layer: "evidence",
      content: "喜欢阅读。", subjectRole: "user", subjectKey: "user" });
    repository.linkSource(memory.id, source.id, "verbatim");
    for (let index = 0; index < 3; index++) {
      repository.recordStateAnalysisRequest({ agentId: AGENT_ID, batchId: "batch", candidateIndex: index,
        stateFamily: "preference", subjectRole: "user", subjectKey: "user", canonicalKey: `preference:${index}`,
        targetLabel: `阅读${index}`, representationLayer: "reported", evidenceMode: "explicit",
        memoryIds: [memory.id], sourceIds: [source.id] });
      repository.enqueueMaintenanceTask({ agentId: AGENT_ID, lane: "semantic", taskType: "retrieval-context", payload: { index } });
    }
    const status = inspectMaintenance({ repository, agentId: AGENT_ID, limit: 1 });
    assert.equal(status.tasks.length, 1);
    assert.equal(status.taskCounts["semantic:retrieval-context:pending"], 3);
    assert.equal(status.stateAnalysisRequests.items.length, 1);
    assert.equal(status.pendingStateAnalysisRequests, 3);
    const claimed = repository.claimMaintenanceTasks({ agentId: AGENT_ID, lane: 'semantic', workerId: 'test-progress', maximumTasks: 1 });
    repository.finishMaintenanceTask({ agentId: AGENT_ID, taskId: claimed.tasks[0].id, workerId: claimed.workerId });
    const after = inspectMaintenance({ repository, agentId: AGENT_ID, limit: 1 });
    assert.equal(after.taskCounts['semantic:retrieval-context:completed'], 1);
    assert.equal(after.taskCounts['semantic:retrieval-context:pending'], 2);
  } finally { database.close(); }
});

function seedMemory(repository, id, content = "这件事") {
  return repository.upsertMemory({
    id,
    agentId: AGENT_ID,
    kind: "event",
    layer: "direct",
    title: "测试事件",
    content,
    subjectRole: "user",
    subjectKey: "user",
    reality: "real",
    worldId: "relationship",
    worldFrame: "relational",
    evidenceMode: "explicit",
    representationLayer: "unspecified",
    stateFamily: "not_applicable",
    statePhase: "not_applicable",
    temporalState: "historical",
    revisionAction: "add",
    eventDate: "2026-08-04",
    eventStart: "2026-08-04T02:00:00.000Z",
  });
}

test("immediate lane performs deterministic work and only queues expensive follow-ups", () => {
  const { database, repository } = fixture();
  seedMemory(repository, "event-1");
  const first = runImmediateMemoryMaintenance({
    repository,
    agentId: AGENT_ID,
    batchId: "batch-1",
    memoryIds: ["event-1"],
  });
  const replay = runImmediateMemoryMaintenance({
    repository,
    agentId: AGENT_ID,
    batchId: "batch-1",
    memoryIds: ["event-1"],
  });
  assert.equal(first.status, "completed");
  assert.equal(first.queued.length, 2);
  assert.equal(first.queued.every((task) => task.wasInserted), true);
  assert.equal(replay.queued.every((task) => !task.wasInserted), true);
  const status = inspectMaintenance({ repository, agentId: AGENT_ID });
  assert.equal(status.tasks.length, 2);
  assert.equal(status.runnableTaskCount, 2);
  assert.equal(status.taskCounts["embedding:memory-embedding:pending"], 1);
  assert.equal(status.taskCounts["semantic:retrieval-context:pending"], undefined);
  assert.equal(status.taskCounts["semantic:structure-proposal:pending"], 1);
  database.close();
});

test("maintenance inspection reports runnable work beyond its visible review list", () => {
  const { database, repository } = fixture();
  for (let index = 0; index < 501; index += 1) {
    repository.enqueueMaintenanceTask({
      agentId: AGENT_ID,
      lane: "embedding",
      taskType: "memory-embedding",
      payload: { memoryIds: [`memory-${index}`] },
    });
  }
  const status = inspectMaintenance({ repository, agentId: AGENT_ID, limit: 500 });
  assert.equal(status.tasks.length, 500);
  assert.equal(status.runnableTaskCount, 501);
  database.close();
});

test("immediate lane can index evidence without sending it through semantic maintenance", () => {
  const { database, repository } = fixture();
  seedMemory(repository, "event-1");
  repository.upsertMemory({
    id: "utterance-1",
    agentId: AGENT_ID,
    kind: "utterance",
    layer: "evidence",
    content: "我们今天去了科技馆。",
    subjectRole: "user",
    subjectKey: "user",
    reality: "real",
    worldId: "relationship",
    worldFrame: "relational",
    evidenceMode: "imported",
    temporalState: "historical",
    eventStart: "2026-08-04T02:00:00.000Z",
  });

  runImmediateMemoryMaintenance({
    repository,
    agentId: AGENT_ID,
    batchId: "batch-evidence",
    memoryIds: ["event-1"],
    embeddingMemoryIds: ["event-1", "utterance-1"],
  });

  const tasks = repository.listMaintenanceTasks(AGENT_ID, { statuses: ["pending"] });
  const embedding = tasks.find((task) => task.task_type === "memory-embedding");
  const semantic = tasks.filter((task) => task.lane === "semantic");
  assert.deepEqual(embedding.payload.memoryIds, ["event-1", "utterance-1"]);
  assert.equal(semantic.length, 1);
  assert.equal(semantic.every((task) => (
    JSON.stringify(task.payload.memoryIds) === JSON.stringify(["event-1"])
  )), true);
  database.close();
});

for (const [status, content] of [['superseded', 'I used to enjoy swimming.'], ['disputed', '这条旧记录的归属仍有争议。']])
test(`embedding tasks retain searchable historical evidence after status changes: ${status}`, async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  seedMemory(repository, 'historical', content);
  runImmediateMemoryMaintenance({ repository, agentId: AGENT_ID, batchId: 'history', memoryIds: ['historical'],
    followUpTaskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding], planConsolidation: false });
  database.prepare('UPDATE memory_nodes SET status=? WHERE id=?').run(status, 'historical');
  const embeddingProvider = Object.assign(async () => ({ model: 'history-test', vector: [1, 0] }), { model: 'history-test', dimensions: 2 });
  const result = await runEmbeddingMaintenance({ repository, agentId: AGENT_ID, embeddingProvider });
  assert.equal(result.status, 'completed');
  assert.equal(result.report.added, 1, 'a completed task must have indexed the still-searchable historical record');
  assert.ok(repository.listEmbeddings(AGENT_ID, 'history-test', { includeArchived: true })
    .some(row => row.memory_id === 'historical'));
});

test('a changed item retries without discarding a completed peer embedding', async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  for (const id of ['edited', 'stable']) {
    seedMemory(repository, id, id + ' 原来的记忆内容。');
    runImmediateMemoryMaintenance({ repository, agentId: AGENT_ID, batchId: id, memoryIds: [id],
      followUpTaskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding], planConsolidation: false });
  }
  const calls = [];
  const provider = Object.assign(async () => { throw new Error('Use batched embeddings'); }, { model: 'edit-test', dimensions: 2 });
  provider.embedMany = async texts => {
    calls.push(texts);
    if (calls.length === 1) repository.editMemoryManually({ agentId: AGENT_ID, memoryId: 'edited',
      patch: { content: 'edited 修正后的记忆内容。' }, reason: 'A concurrent correction' });
    return { model: provider.model, vectors: texts.map(() => [1, 0]) };
  };
  const first = await runEmbeddingMaintenance({ repository, agentId: AGENT_ID, embeddingProvider: provider });
  assert.equal(first.tasksCompleted, 1);
  assert.equal(first.tasksRetried, 1);
  assert.equal(first.report.added, 1);
  assert.equal(first.report.failed, 1);
  assert.deepEqual(repository.listEmbeddings(AGENT_ID, provider.model).map(row => row.memory_id), ['stable']);
  const recovered = await runEmbeddingMaintenance({ repository, agentId: AGENT_ID, embeddingProvider: provider });
  assert.equal(recovered.tasksCompleted, 1);
  assert.equal(recovered.tasksRetried, 0);
  assert.equal(calls[1].length, 1, 'the successful peer must not be embedded again');
  assert.match(calls[1][0], /修正后/);
  assert.equal(repository.listEmbeddings(AGENT_ID, provider.model).length, 2);
});

test('embedding maintenance claims more than one full request and keeps two in flight', async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  for (let index = 0; index < 23; index++) {
    const id = `batch-event-${index}`;
    seedMemory(repository, id, `Observed outing ${index}.`);
    runImmediateMemoryMaintenance({ repository, agentId: AGENT_ID, batchId: id, memoryIds: [id] });
  }
  const batches = [];
  let inFlight = 0, peak = 0;
  const provider = Object.assign(async () => assert.fail('Use the batched provider.'), { model: 'fixture', dimensions: 2 });
  provider.embedMany = async texts => {
    batches.push(texts.length);
    peak = Math.max(peak, ++inFlight);
    await new Promise(resolve => setImmediate(resolve));
    inFlight--;
    return { model: provider.model, vectors: texts.map(() => [1, 0]) };
  };
  const result = await runEmbeddingMaintenance({ repository, agentId: AGENT_ID, embeddingProvider: provider });
  assert.deepEqual(batches, [10, 10, 3]);
  assert.equal(peak, 2);
  assert.equal(result.tasksCompleted, 23);
  assert.equal(result.report.added, 23);
});

test("embedding lane combines queued memory ids and reuses completed vectors", async () => {
  const { database, repository } = fixture();
  seedMemory(repository, "event-1", "第一件测试事件");
  seedMemory(repository, "event-2", "第二件测试事件");
  runImmediateMemoryMaintenance({
    repository,
    agentId: AGENT_ID,
    batchId: "batch-1",
    memoryIds: ["event-1"],
  });
  runImmediateMemoryMaintenance({
    repository,
    agentId: AGENT_ID,
    batchId: "batch-2",
    memoryIds: ["event-2"],
  });
  const associationCount = () => Number(database.prepare(`
    SELECT COUNT(*) AS count
    FROM memory_edges
    WHERE provenance = 'association-builder-v1' AND relation = 'associated_with'
  `).get().count);
  assert.equal(associationCount(), 0);
  const calls = [];
  const provider = async () => {
    throw new Error("single embedding path should not be used");
  };
  provider.model = "test-embedding";
  provider.dimensions = 3;
  provider.embedMany = async (texts) => {
    calls.push(texts);
    return {
      vectors: texts.map((_, index) => Float32Array.from([1, index + 1, 1])),
      model: "test-embedding",
      usage: {},
    };
  };
  const result = await runEmbeddingMaintenance({
    repository,
    agentId: AGENT_ID,
    embeddingProvider: provider,
    maximumTasks: 10,
  });
  assert.equal(result.status, "completed");
  assert.equal(result.selected, 2);
  assert.equal(result.report.added, 2);
  assert.equal(result.associations.status, "completed");
  assert.equal(result.associations.associationEdges, 1);
  assert.equal(associationCount(), 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 2);
  assert.equal(repository.listMaintenanceTasks(AGENT_ID, {
    lanes: ["embedding"],
    statuses: ["completed"],
  }).length, 2);
  assert.equal((await runEmbeddingMaintenance({
    repository,
    agentId: AGENT_ID,
    embeddingProvider: provider,
  })).status, "empty");
  database.close();
});

test("semantic lane keeps retrieval context and structure prompts separate", async () => {
  const { database, repository } = fixture();
  seedMemory(repository, "event-1", "后来呢");
  seedMemory(repository, "event-2", "后来我们一起完成了这件事。");
  runImmediateMemoryMaintenance({
    repository,
    agentId: AGENT_ID,
    batchId: "batch-1",
    memoryIds: ["event-1", "event-2"],
    followUpTaskTypes: Object.values(MAINTENANCE_TASK_TYPES),
  });
  const schemaNames = [];
  const generator = async ({ schemaName }) => {
    schemaNames.push(schemaName);
    if (schemaName === "memory_retrieval_context_proposal_v1") {
      return {
        output: {
          context: "用户在关系世界中追问前一件测试事件后来发生了什么。",
          queryTerms: ["后来发生了什么", "测试事件后续"],
        },
        usage: {},
      };
    }
    if (schemaName === "memory_retrieval_context_critic_v1") {
      return { output: { approved: true, issues: [] }, usage: {} };
    }
    if (schemaName === "memory-structure-proposals-v2") {
      return { output: { proposals: [] }, usage: {} };
    }
    throw new Error(`unexpected schema ${schemaName}`);
  };
  const result = await runSemanticTaskMaintenance({
    repository,
    agentId: AGENT_ID,
    retrievalContextGenerator: generator,
    structureGenerator: generator,
    maximumTasks: 10,
    flushStructure: true,
  });
  assert.equal(result.status, "completed");
  assert.equal(result.selected, 2);
  assert.deepEqual(schemaNames, [
    "memory_retrieval_context_proposal_v1",
    "memory_retrieval_context_critic_v1",
    "memory_retrieval_context_proposal_v1",
    "memory_retrieval_context_critic_v1",
    "memory-structure-proposals-v2",
  ]);
  assert.ok(repository.getCurrentMemoryRetrievalContext("event-1"));
  assert.equal(repository.listMaintenanceTasks(AGENT_ID, {
    lanes: ["semantic"],
    statuses: ["completed"],
  }).length, 2);
  const embeddingTasks = repository.listMaintenanceTasks(AGENT_ID, {
    lanes: ["embedding"],
    statuses: ["pending"],
  });
  assert.equal(embeddingTasks.length, 2);
  assert.equal(
    embeddingTasks.some((task) => task.payload.retrievalContextVersions
      .some((version) => Boolean(version.contextId))),
    true,
  );
  database.close();
});

test('automatic maintenance plans and completes same-batch causal work after initial grouping', async t => {
  const { database, repository } = fixture(); t.after(() => database.close());
  const source = repository.upsertSource({ agentId: AGENT_ID, sourceKind: 'conversation', externalId: 'first-outing',
    content: 'Because the museum was closed, we cancelled our visit.' });
  for (const [id, content] of [['closed', 'The museum was closed.'], ['cancelled', 'We cancelled the visit.']]) {
    seedMemory(repository, id, content); repository.linkSource(id, source.id);
  }
  runImmediateMemoryMaintenance({ repository, agentId: AGENT_ID, batchId: 'first-outing', memoryIds: ['closed', 'cancelled'],
    followUpTaskTypes: [MAINTENANCE_TASK_TYPES.structureProposal], planConsolidation: false });
  const calls = [];
  const generator = async request => {
    calls.push(request.schemaName);
    return { output: { proposals: request.schemaName === 'memory-relation-proposals-v2' ? [{ relation: 'causes',
      fromMemoryId: 'closed', toMemoryId: 'cancelled', evidenceSourceIds: [source.id], confidence: 0.9,
      rationale: 'The closure explicitly caused the cancellation.' }] : [] } };
  };
  const grouped = await runSemanticTaskMaintenance({ repository, agentId: AGENT_ID, structureGenerator: generator,
    retrievalContextGenerator: null, flushStructure: true });
  assert.equal(grouped.status, 'completed');
  const args = { repository, agentId: AGENT_ID, generator, maximumRuns: 10 };
  const organized = await processPlannedConsolidationRuns(args);
  assert.equal(organized.selected, 1); assert.equal(organized.results[0].relationProposalCount, 1);
  assert.deepEqual(calls, ['memory-structure-proposals-v2', 'memory-relation-proposals-v2']);
  assert.equal(repository.listRelationProposals(AGENT_ID)[0].review_state, 'pending');
  assert.ok(repository.getEdge(AGENT_ID, repository.listRelationProposals(AGENT_ID)[0].result_edge_id));
  assert.equal((await processPlannedConsolidationRuns(args)).selected, 0);
});

test("pending topic and episode candidates immediately queue normal maintenance", async () => {
  const { database, repository } = fixture();
  seedMemory(repository, "event-1", "我们一起整理了新的记忆结构。");
  seedMemory(repository, "event-2", "后来又确认了这个结构应当进入长期记忆。");
  runImmediateMemoryMaintenance({
    repository,
    agentId: AGENT_ID,
    batchId: "structure-candidate-source",
    memoryIds: ["event-1", "event-2"],
    followUpTaskTypes: [MAINTENANCE_TASK_TYPES.structureProposal],
    planConsolidation: false,
  });

  const result = await runSemanticTaskMaintenance({
    repository,
    agentId: AGENT_ID,
    retrievalContextGenerator: null,
    flushStructure: true,
    structureGenerator: async ({ schemaName }) => {
      assert.equal(schemaName, "memory-structure-proposals-v2");
      return {
        output: {
          proposals: [{
            operation: "create",
            targetMemoryId: "",
            kind: "episode",
            title: "一起整理记忆结构",
            content: "围绕同一件记忆整理工作形成的事件簇。",
            subjectRole: "user",
            subjectKey: "user",
            eventDate: "",
            eventStart: "",
            eventEnd: "",
            memberIds: ["event-1", "event-2"],
            actorRoles: [],
            confidence: 0.9,
            rationale: "两条时间相邻的记忆描述了同一项整理工作。",
          }],
        },
        usage: {},
      };
    },
  });

  assert.equal(result.status, "completed");
  const [proposal] = repository.listStructureProposals(AGENT_ID, { reviewStates: ["pending"] });
  const pendingEpisode = repository.getMemory(proposal.result_memory_id);
  assert.equal(pendingEpisode.status, "active");
  assert.equal(pendingEpisode.metadata.structureReviewState, "pending");
  const pendingTasks = repository.listMaintenanceTasks(AGENT_ID, { statuses: ["pending"] });
  assert.deepEqual(
    pendingTasks.map((task) => task.task_type).sort(),
    [MAINTENANCE_TASK_TYPES.memoryEmbedding],
  );
  assert.equal(pendingTasks.every((task) => task.payload.memoryIds.includes(pendingEpisode.id)), true);
  database.close();
});

test("semantic failures retry three times, preserve partial success, and enter human review", async () => {
  const { database, repository } = fixture();
  seedMemory(repository, "event-good", "第一件需要检索上下文的短事件");
  seedMemory(repository, "event-failing", "第二件会在审查阶段失败的短事件");
  runImmediateMemoryMaintenance({
    repository,
    agentId: AGENT_ID,
    batchId: "batch-partial-failure",
    memoryIds: ["event-good", "event-failing"],
    followUpTaskTypes: [MAINTENANCE_TASK_TYPES.retrievalContext],
  });
  const generator = async ({ input, schemaName }) => {
    const parsed = JSON.parse(input);
    if (schemaName === "memory_retrieval_context_proposal_v1") {
      return {
        output: {
          context: `检索说明：${parsed.source.content}`,
          queryTerms: [parsed.source.content],
        },
        usage: {},
      };
    }
    if (schemaName === "memory_retrieval_context_critic_v1") {
      if (String(parsed.source.content).includes("第二件")) {
        const error = new Error("critic provider timed out");
        error.code = "UPSTREAM_TIMEOUT";
        throw error;
      }
      return { output: { approved: true, issues: [] }, usage: {} };
    }
    throw new Error(`unexpected schema ${schemaName}`);
  };

  const reports = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    reports.push(await runSemanticTaskMaintenance({
      repository,
      agentId: AGENT_ID,
      retrievalContextGenerator: generator,
      structureGenerator: null,
      maximumTasks: 10,
    }));
  }
  assert.ok(repository.getCurrentMemoryRetrievalContext("event-good"));
  assert.equal(repository.getCurrentMemoryRetrievalContext("event-failing"), null);
  assert.equal(repository.getMemory("event-good").status, "active");
  assert.equal(repository.getMemory("event-failing").status, "active");
  const failedTask = repository.listMaintenanceTasks(AGENT_ID, {
    taskTypes: ["retrieval-context"],
    statuses: ["failed"],
  })[0];
  assert.equal(failedTask.review_state, "pending");
  assert.equal(failedTask.attempt_count, 3);
  assert.equal(failedTask.failureHistory.length, 3);
  assert.equal(failedTask.failureHistory.every((item) => (
    item.error === "critic provider timed out"
    && item.details.failedItems[0].stage === "critic"
    && item.details.failedItems[0].errorCode === "UPSTREAM_TIMEOUT"
  )), true);
  assert.deepEqual(failedTask.result.failures[0].memoryIds, ["event-failing"]);
  assert.equal(reports[0].tasksRetried, 1);
  assert.equal(reports[1].tasksRetried, 1);
  assert.equal(reports[2].tasksSentToReview, 1);
  database.close();
});

test("expired leases can be reclaimed and embedding failures stay non-reviewable", () => {
  const { database, repository } = fixture();
  const task = repository.enqueueMaintenanceTask({
    agentId: AGENT_ID,
    lane: "embedding",
    taskType: "memory-embedding",
    payload: { memoryIds: ["event-1"] },
    maxAttempts: 2,
    availableAt: "2026-08-04T00:00:00.000Z",
  });
  const first = repository.claimMaintenanceTasks({
    agentId: AGENT_ID,
    lane: "embedding",
    workerId: "worker-1",
    leaseSeconds: 30,
    claimedAt: "2026-08-04T01:00:00.000Z",
  });
  assert.equal(first.tasks[0].id, task.id);
  const reclaimed = repository.claimMaintenanceTasks({
    agentId: AGENT_ID,
    lane: "embedding",
    workerId: "worker-2",
    claimedAt: "2026-08-04T01:01:00.000Z",
  });
  assert.equal(reclaimed.tasks[0].attempt_count, 2);
  const failed = repository.failMaintenanceTask({
    agentId: AGENT_ID,
    taskId: task.id,
    workerId: "worker-2",
    errorMessage: "provider failed",
    failedAt: "2026-08-04T01:01:01.000Z",
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.review_state, "not-required");
  assert.equal(failed.failureHistory.length, 1);
  assert.equal(failed.failureHistory[0].attempt, 2);
  assert.equal(failed.failureHistory[0].error, "provider failed");
  assert.equal(repository.claimMaintenanceTasks({
    agentId: AGENT_ID,
    lane: "embedding",
    workerId: "worker-3",
    claimedAt: "2026-08-04T02:00:00.000Z",
  }).tasks.length, 0);
  database.close();
});

test("a local restart immediately requeues interrupted maintenance work", () => {
  const { database, repository } = fixture();
  const task = repository.enqueueMaintenanceTask({
    agentId: AGENT_ID,
    lane: "embedding",
    taskType: "memory-embedding",
    payload: { memoryIds: ["event-1"] },
    maxAttempts: 3,
    availableAt: "2026-08-04T00:00:00.000Z",
  });
  repository.claimMaintenanceTasks({
    agentId: AGENT_ID,
    lane: "embedding",
    workerId: "old-desktop-process",
    leaseSeconds: 3600,
    claimedAt: "2026-08-04T01:00:00.000Z",
  });
  const recovery = repository.recoverRunningMaintenanceTasks(AGENT_ID, {
    force: true,
    recoveredAt: "2026-08-04T01:01:00.000Z",
  });
  assert.equal(recovery.requeued, 1);
  assert.equal(recovery.failed, 0);
  const recovered = repository.getMaintenanceTask(AGENT_ID, task.id);
  assert.equal(recovered.status, "pending");
  assert.equal(recovered.lease_owner, "");
  assert.equal(recovered.failureHistory.at(-1).details.reason, "desktop-restart");
  const reclaimed = repository.claimMaintenanceTasks({
    agentId: AGENT_ID,
    lane: "embedding",
    workerId: "new-desktop-process",
    claimedAt: "2026-08-04T01:01:00.000Z",
  });
  assert.equal(reclaimed.tasks[0].id, task.id);
  assert.equal(reclaimed.tasks[0].attempt_count, 2);
  database.close();
});

for (const [subjectRole, subjectKey] of [["user", "human-a"], ["agent", AGENT_ID], ["other", "agent-b"], ["other", "human-b"]])
test(`semantic maintenance applies a request-bound self report from ${subjectRole}:${subjectKey} before review`, async () => {
  const { database, repository } = fixture();
  const source = repository.upsertSource({
    agentId: AGENT_ID,
    sourceKind: "transcript-message",
    externalId: "explicit-preference-source",
    occurredAt: "2026-08-04T08:00:00.000Z",
    speaker: "User",
    content: "我一直很喜欢解谜游戏。",
  });
  const utterance = repository.upsertMemory({
    id: "explicit-preference-utterance",
    agentId: AGENT_ID,
    kind: "utterance",
    layer: "evidence",
    content: "我一直很喜欢解谜游戏。",
    subjectRole,
    subjectKey,
    evidenceMode: "explicit",
    temporalState: "historical",
    knownAt: "2026-08-04T08:00:00.000Z",
    actorRoles: [{
      role: "speaker",
      actorRole: subjectRole,
      actorKey: subjectKey,
      isPrimary: true,
      confidence: 1,
    }],
  });
  repository.linkSource(utterance.id, source.id, "verbatim", {
    authority: "subject_firsthand",
    sourceTrust: 1,
    evidenceStrength: 1,
  });
  repository.recordStateAnalysisRequest({
    agentId: AGENT_ID,
    batchId: "explicit-state-batch",
    candidateIndex: 0,
    stateFamily: "preference",
    subjectRole,
    subjectKey,
    canonicalKey: "user:preference:puzzle-games",
    targetLabel: "解谜游戏",
    representationLayer: "reported",
    evidenceMode: "explicit",
    memoryIds: [utterance.id],
    sourceIds: [source.id],
  });
  const generator = async call => stateJudgmentFixture(call,()=>({row:{scopeKind:'category'}}));

  const result = await runSemanticMemoryMaintenance({
    repository,
    agentId: AGENT_ID,
    generator,
    structureGenerator: null,
    retrievalContextGenerator: null,
  });
  assert.equal(result.stateAnalysis.results[0].status, "proposal-pending");
  assert.equal(result.automaticStateAcceptance.accepted.length, 0);
  assert.equal(result.automaticStateAcceptance.deferred.length, 0);
  const state = repository.listMemories(AGENT_ID, { kinds: ["preference"] });
  assert.equal(state.total, 1);
  assert.equal(state.items[0].representation_layer, "reported");
  assert.equal(state.items[0].subject_role, subjectRole);
  assert.equal(state.items[0].subject_key, subjectKey);
  const pending = repository.listReportedStateProposals(AGENT_ID, {
    reviewStates: ["pending"],
  });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].resultMemoryId, state.items[0].id);
  assert.equal(pending[0].resolved_by, "");
  assert.deepEqual(
    repository.listMaintenanceTasks(AGENT_ID, { statuses: ["pending"] })
      .map((task) => task.task_type).sort(),
    ["memory-embedding", "structure-proposal"],
  );

  database.close();
});


test('work status consistently accounts for providers, accumulating tasks and completed progress', () => {
  const status = { taskCounts: {
    'semantic:structure-proposal:pending': 3, 'semantic:structure-proposal:failed': 1,
    'semantic:retrieval-context:pending': 4, 'embedding:memory-embedding:pending': 5 },
    structureQueue: { accumulatingTaskCount: 3 } };
  const providers = { generator() {}, structureGenerator() {}, retrievalContextGenerator: null, embedding: null };
  const before = maintenanceWorkStatus(status, providers);
  assert.equal(before.pending.tasks, 4); assert.equal(before.failures, 1); assert.equal(before.deferred.tasks, 8);
  providers.embedding = () => {};
  const after = maintenanceWorkStatus(status, providers);
  assert.equal(after.pending.tasks, 9); assert.equal(after.deferred.tasks, 3);
  assert.equal(maintenanceWorkStatus(status, providers, { lane: 'embedding' }).total, 5);
  status.taskCounts['semantic:retrieval-context:completed'] = 1;
  const progressed = maintenanceWorkStatus(status, providers);
  assert.equal(progressed.total, after.total); assert.equal(progressed.completed.tasks, 1);
});
