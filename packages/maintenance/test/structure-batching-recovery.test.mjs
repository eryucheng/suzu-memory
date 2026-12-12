import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { MemoryRepository, openMemoryDatabase } from "@suzu-memory/core";
import { runImmediateMemoryMaintenance, runSemanticTaskMaintenance } from "../src/index.mjs";
import { claimAccumulatedStructureTasks, inspectAccumulatedStructureTasks } from "../src/structure-batching.mjs";
import { fixture } from "./fixtures/structure-batching-fixture.mjs";

test("duplicates, deleted memories and other Agents do not inflate a batch", async t => {
  const f = fixture(t);
  const first = f.seed(0);
  for (let i = 0; i < 125; i += 1) {
    runImmediateMemoryMaintenance({ repository: f.repository, agentId: "owner", batchId: `duplicate-${i}`, memoryIds: [first.id] });
    f.seed(i, { owner: "another-agent" });
  }
  for (let i = 1; i < 19; i += 1) f.seed(i);
  const deleted = f.seed(20);
  f.repository.setMemoryDeleted({ agentId: "owner", memoryId: deleted.id, actor: "test", reason: "removed" });
  await f.run(); // Remove ineligible queue entries without generation.
  assert.equal((await f.run()).semanticTasks.pendingMemoryCount, 19);
  assert.equal(f.calls.length, 0);
  f.seed(21);
  await f.run({ flushStructure: true });
  assert.equal(f.calls.length, 1);
  assert.equal(JSON.parse(f.calls[0].input).memories.length, 20);
  // A duplicate arriving after successful processing is also discarded by code.
  runImmediateMemoryMaintenance({ repository: f.repository, agentId: "owner", batchId: "late-duplicate", memoryIds: [first.id] });
  await f.run();
  await f.run();
  assert.equal(f.calls.length, 1);
});

test("partial batches survive closing and reopening the database", async t => {
  const root = createTestDirectory(path.join(os.tmpdir(), "structure-accumulation-"));
  const databasePath = path.join(root, "memory.db");
  const first = closeAfterTests(openMemoryDatabase(databasePath));
  const repository = new MemoryRepository(first);
  for (let i = 0; i < 19; i += 1) {
    const memory = repository.upsertMemory({ id: `owner-primary-${i}`, agentId: "owner", kind: "event",
      layer: "episodic", worldId: "primary", worldFrame: "physical", content: `经历 ${i}`, eventStart: "2026-09-20T08:00:00Z" });
    runImmediateMemoryMaintenance({ repository, agentId: "owner", memoryIds: [memory.id] });
  }
  first.close();
  const f = fixture(t, databasePath);
  await f.run();
  assert.equal(f.calls.length, 0);
  f.seed(19);
  await f.run({ flushStructure: true });
  assert.equal(f.calls.length, 1);
});

test("an accumulated batch uses at most one local call plus one combined old-network call", async t => {
  const f = fixture(t);
  const old = f.repository.upsertMemory({ agentId: "owner", id: "old", kind: "event", layer: "episodic",
    content: "过去一起完成的经历。", worldId: "primary", worldFrame: "physical", eventStart: "2026-09-01T08:00:00Z" });
  const source = f.repository.upsertSource({ agentId: "owner", sourceKind: "conversation", externalId: "causal-source", content: "因为过去那件事，现在我们又一起完成了一次。" });
  f.repository.linkSource(old.id, source.id);
  for (let i = 0; i < 20; i += 1) {
    const memory = f.seed(i);
    f.repository.linkSource(memory.id, source.id);
    if (i === 0) f.repository.upsertEdge({ agentId: "owner", fromMemoryId: memory.id, toMemoryId: old.id,
      relation: "associated_with", weight: 0.9, confidence: 0.9 });
  }
  await f.run({ flushStructure: true });
  assert.deepEqual(f.calls.map(call => call.schemaName), ["memory-structure-proposals-v2", "memory-consolidation-combined-v2"]);
  await f.run();
  assert.equal(f.calls.length, 2);
});

test('an older generator organizes incompatible worlds of a flushed group separately', async t => {
  const f = fixture(t);
  const firstWorld = { world: 'room-a', reality: 'fictional', worldFrame: 'fictional' };
  const secondWorld = { ...firstWorld, world: 'room-b' };
  for (let i = 0; i < 10; i += 1) f.seed(i, firstWorld);
  for (let i = 0; i < 9; i += 1) f.seed(i, secondWorld);
  await f.run();
  assert.equal(f.calls.length, 0);
  f.seed(9, secondWorld);
  await f.run({ flushStructure: true });
  assert.equal(f.calls.length, 2);
  const snapshots = f.calls.map(call => JSON.parse(call.input));
  assert.deepEqual(snapshots.map(snapshot => snapshot.memories.length), [10, 10]);
  assert.deepEqual(snapshots.map(snapshot => [...new Set(snapshot.memories.map(memory => memory.worldId))]), [['room-a'], ['room-b']]);
  await f.run();
  assert.equal(f.calls.length, 2);
});

test("a failed accumulated batch retries its whole material and does not consume single tasks as empty work", async t => {
  const f = fixture(t);
  for (let i = 0; i < 20; i += 1) f.seed(i);
  let attempts = 0;
  const generator = async ({ input }) => {
    const snapshot = JSON.parse(input);
    assert.equal(snapshot.memories.length, 20);
    if (++attempts === 1) throw new Error("temporary provider failure");
    return { output: { proposals: [] } };
  };
  const run = options => f.run({ structureGenerator: generator, ...options });
  assert.equal((await run({ flushStructure: true })).semanticTasks.tasksRetried, 20);
  f.seed(20);
  assert.equal((await run()).semanticTasks.tasksCompleted, 20);
  assert.equal(attempts, 2);
  const pending = f.repository.listMaintenanceTasks("owner", { taskTypes: ["structure-proposal"], statuses: ["pending"] });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].attempt_count, 0);
});

test("interrupted batches retain membership before the first provider call", async t => {
  const f = fixture(t);
  for (let i = 0; i < 20; i += 1) f.seed(i);
  const claimed = claimAccumulatedStructureTasks({ repository: f.repository, agentId: "owner",
    workerId: "interrupted-worker", flushStructure: true });
  assert.equal(claimed.tasks.length, 20);
  f.repository.recoverRunningMaintenanceTasks("owner", { force: true });
  f.seed(20);
  await f.run();
  const snapshot = JSON.parse(f.calls[0].input);
  assert.equal(snapshot.memories.length, 20);
  assert.equal(snapshot.memories.some(memory => memory.id === "owner-primary-20"), false);
});

test('organization refreshes frozen batch coverage after a member changes or is deleted', async t => {
  const f = fixture(t), calls = [];
  for (const world of ['a', 'b']) for (let i = 0; i < 10; i++) {
    f.seed(i, { world, reality: 'fictional', worldFrame: 'fictional' });
  }
  const generator = async request => {
    calls.push(JSON.parse(request.input));
    if (calls.length === 2) throw new Error('Temporary failure after the first world completed.');
    return { output: { proposals: [] } };
  };
  const run = options => runSemanticTaskMaintenance({ repository: f.repository, agentId: 'owner', structureGenerator: generator, ...options });
  assert.equal((await run({ flushStructure: true })).status, 'partial-failure');
  assert.equal(calls.length, 2);
  f.repository.editMemoryManually({ agentId: 'owner', memoryId: 'owner-a-0', patch: { content: 'Corrected first world.' } });
  f.repository.setMemoryDeleted({ agentId: 'owner', memoryId: 'owner-a-1' });
  const deletedTask = f.repository.listMaintenanceTasks('owner', { taskTypes: ['structure-proposal'] })
    .find(task => task.payload.memoryIds.includes('owner-a-1'));
  assert.equal(deletedTask.status, 'pending', 'A shared batch owns the task until the batch settles.');
  // Also recover persisted state left by the former per-memory retirement path.
  f.database.prepare("UPDATE memory_maintenance_tasks SET status = 'completed', result_json = ? WHERE id = ?")
    .run(JSON.stringify({ status: 'skipped', reason: 'memory-deleted', memoryId: 'owner-a-1' }), deletedTask.id);
  const resumed = await run();
  assert.equal(resumed.status, 'completed');
  assert.equal(calls.length, 4, 'Changed input must rebuild the frozen coverage rather than treating old success as current.');
  const current = calls.slice(2).flatMap(input => input.memories);
  assert.equal(current.find(memory => memory.id === 'owner-a-0').content, 'Corrected first world.');
  assert.equal(current.some(memory => memory.id === 'owner-a-1'), false);
  assert.equal(new Set(current.map(memory => memory.id)).size, 19);
  await run();
  assert.equal(calls.length, 4, 'Settled current input should not be generated again.');
});

test("oversized batches split complete memories and retry only unfinished parts", async t => {
  const f = fixture(t);
  for (let i = 0; i < 20; i += 1) f.seed(i, { content: `${i}:` + "完整经历".repeat(400) + `尾部-${i}` });
  const calls = [];
  const generator = async request => {
    calls.push(request);
    if (calls.length === 2) throw new Error("temporary second-part failure");
    return { output: { proposals: [] } };
  };
  const run = options => f.run({ structureGenerator: generator, ...options });
  assert.equal((await run({ flushStructure: true })).semanticTasks.tasksRetried, 20);
  f.seed(20);
  assert.equal((await run()).semanticTasks.tasksCompleted, 20);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].input, calls[2].input);
  const successful = [calls[0], calls[2]].flatMap(request => JSON.parse(request.input).memories);
  assert.equal(new Set(successful.map(memory => memory.id)).size, 20);
  assert.ok(successful.every(memory => memory.content.endsWith(`尾部-${memory.id.split("-").at(-1)}`)));
});

test("a memory above the explicit context limit enters review once while other parts complete", async t => {
  const f = fixture(t);
  f.generator.contextTokenLimit = 24_000;
  const incoming = f.seed(0, { content: "超长原文".repeat(9000) + "保留尾部" });
  const previous = f.repository.upsertMemory({ id: 'previous-event', agentId: 'owner', kind: 'event',
    layer: 'episodic', content: '同一事项先前发生的经历。', worldId: 'primary', worldFrame: 'physical' });
  const topic = f.repository.upsertTopic({ agentId: 'owner', title: '相关事项', content: '此前相关经历的主题。',
    worldId: 'primary', worldFrame: 'physical' });
  f.repository.linkMemoryToTopic({ agentId: 'owner', memoryId: previous.id, topicId: topic.id });
  f.repository.upsertEdge({ agentId: 'owner', fromMemoryId: incoming.id, toMemoryId: previous.id,
    relation: 'associated_with', weight: 1, confidence: 1 });
  for (let i = 1; i < 20; i += 1) f.seed(i);
  const result = await f.run({ flushStructure: true });
  assert.equal(result.semanticTasks.tasksSentToReview, 1);
  assert.equal(result.semanticTasks.tasksCompleted, 19);
  const tasks = f.repository.listMaintenanceTasks("owner", { taskTypes: ["structure-proposal"], statuses: ["failed"] });
  const parts = tasks[0].result.structureBatch.parts;
  assert.equal(parts.filter(part => part.status === "blocked").length, 1);
  assert.equal(parts.filter(part => part.status === "completed").flatMap(part => part.memoryIds).length, 19);
  assert.ok(f.repository.getMemory("owner-primary-0").content.endsWith("保留尾部"));
  const calls = f.calls.length;
  await f.run();
  assert.equal(f.calls.length, calls);
});

test("empty structure-proposal tasks settle in the same transaction without blocking ready memories", async t => {
  const f = fixture(t);
  f.generator.supportsPlannedOrganization = true;
  const coveredA = f.seed(0);
  const coveredB = f.seed(1);
  await f.run({ flushStructure: true });
  assert.equal(f.calls.length, 1);

  // Queue both a deleted-memory empty task and a duplicate task for an already-covered memory fingerprint.
  const deleted = f.seed(2);
  f.repository.updateMemoryStatus(deleted.id, "deleted");
  const duplicateTask = runImmediateMemoryMaintenance({
    repository: f.repository,
    agentId: "owner",
    batchId: "covered-duplicate",
    memoryIds: [coveredA.id, coveredB.id],
  }).queued.find(task => task.taskType === "structure-proposal");
  const deletedTask = f.repository.listMaintenanceTasks("owner", { taskTypes: ["structure-proposal"], statuses: ["pending"] })
    .find(task => task.payload.memoryIds.includes(deleted.id));
  assert.ok(duplicateTask && deletedTask);

  // Seed ready real memories alongside the empty tasks.
  const ready = [f.seed(3), f.seed(4)];
  const report = await f.run({ flushStructure: true });
  assert.equal(report.status, "completed");
  assert.equal(f.calls.length, 2, "Real active memories must organize in the very same maintenance pass.");

  for (const emptyId of [duplicateTask.id, deletedTask.id]) {
    const settled = f.repository.getMaintenanceTask("owner", emptyId);
    assert.equal(settled.status, "completed");
    assert.equal(settled.result.reason, "no-eligible-memories");
    assert.deepEqual(settled.result.processedMemoryVersions, []);
    assert.equal(settled.result.consolidationRunId, "");
  }
  const runs = f.repository.listConsolidationRuns("owner");
  assert.equal(runs.length, 2);
  const newestRun = runs.find(run => run.triggerIds.includes(ready[0].id));
  assert.ok(newestRun);
  assert.deepEqual([...newestRun.triggerIds].sort(), ready.map(memory => memory.id).sort());
  const request = JSON.parse(f.calls[1].input);
  assert.deepEqual([...request.relationContext.anchorMemoryIds].sort(), ready.map(memory => memory.id).sort());
  assert.deepEqual(f.repository.listMaintenanceTasks("owner", { taskTypes: ["structure-proposal"], statuses: ["pending"] }), []);
});

test("more than 100 empty structure-proposal tasks drain in one transaction and immediately claim ready memories", async t => {
  const f = fixture(t);
  const coveredA = f.seed(0);
  const coveredB = f.seed(1);
  await f.run({ flushStructure: true });
  assert.equal(f.calls.length, 1);

  const emptyTaskIds = [];
  for (let i = 0; i < 120; i += 1) {
    const queued = runImmediateMemoryMaintenance({
      repository: f.repository,
      agentId: "owner",
      batchId: `empty-backlog-${i}`,
      memoryIds: [coveredA.id, coveredB.id],
    }).queued.find(task => task.taskType === "structure-proposal");
    emptyTaskIds.push(queued.id);
  }
  const active = [f.seed(2), f.seed(3), f.seed(4)];

  const claimed = claimAccumulatedStructureTasks({
    repository: f.repository,
    agentId: "owner",
    flushStructure: true,
    generator: f.generator,
  });
  assert.deepEqual(claimed.memoryIds.sort(), active.map(memory => memory.id).sort());
  assert.equal(claimed.tasks.length, active.length);
  for (const id of emptyTaskIds) {
    const settled = f.repository.getMaintenanceTask("owner", id);
    assert.equal(settled.status, "completed");
    assert.equal(settled.result.reason, "no-eligible-memories");
    assert.deepEqual(settled.result.processedMemoryVersions, []);
    assert.equal(settled.result.consolidationRunId, "");
  }
  assert.deepEqual(
    f.repository.listMaintenanceTasks("owner", { taskTypes: ["structure-proposal"], statuses: ["pending"] }),
    [],
  );
});

test("continuous empty structure-proposal tasks each round never starve real active memories", async t => {
  const f = fixture(t);
  const reinforcedA = f.seed(0);
  const reinforcedB = f.seed(1);
  await f.run({ flushStructure: true });
  assert.equal(f.calls.length, 1);

  for (let round = 1; round <= 5; round += 1) {
    // Re-enqueue a duplicate task for the already-covered memory before each round.
    runImmediateMemoryMaintenance({
      repository: f.repository,
      agentId: "owner",
      batchId: `reinforced-empty-round-${round}`,
      memoryIds: [reinforcedA.id, reinforcedB.id],
    });
    const freshA = f.seed(round * 10);
    const freshB = f.seed(round * 10 + 1);
    const beforeCalls = f.calls.length;
    const report = await f.run({ flushStructure: true });
    assert.equal(report.status, "completed");
    assert.equal(f.calls.length, beforeCalls + 1, `Round ${round} must process real memories instead of starving.`);
    assert.deepEqual(
      JSON.parse(f.calls.at(-1).input).memories.map(memory => memory.id).sort(),
      [freshA.id, freshB.id].sort(),
    );
  }
  assert.deepEqual(
    f.repository.listMaintenanceTasks("owner", { taskTypes: ["structure-proposal"], statuses: ["pending"] }),
    [],
  );
});

test("inspectAccumulatedStructureTasks reports true pending counts despite empty tasks and non-flush maintenance drains empties cleanly", async t => {
  const f = fixture(t);
  const deleted = f.seed(0);
  f.repository.updateMemoryStatus(deleted.id, "deleted");
  const emptyTask = f.repository.listMaintenanceTasks("owner", { taskTypes: ["structure-proposal"], statuses: ["pending"] })[0];
  assert.ok(emptyTask);
  for (let i = 1; i <= 19; i += 1) f.seed(i);

  const snapshot = () => JSON.stringify(f.database.prepare("SELECT * FROM memory_maintenance_tasks ORDER BY id").all());
  const beforeInspect = snapshot();
  const inspected = inspectAccumulatedStructureTasks({
    repository: f.repository,
    agentId: "owner",
    generator: f.generator,
  });
  assert.equal(inspected.pendingMemoryCount, 19);
  assert.equal(inspected.accumulatingTaskCount, 19);
  assert.equal(snapshot(), beforeInspect, "Read-only inspection must not mutate the database.");

  const report = await f.run();
  assert.equal(f.calls.length, 0);
  assert.equal(report.semanticTasks.status, "accumulating");
  assert.equal(report.semanticTasks.pendingMemoryCount, 19);
  const settledEmpty = f.repository.getMaintenanceTask("owner", emptyTask.id);
  assert.equal(settledEmpty.status, "completed");
  assert.equal(settledEmpty.result.reason, "no-eligible-memories");
  assert.deepEqual(settledEmpty.result.processedMemoryVersions, []);
  assert.equal(settledEmpty.result.consolidationRunId, "");
});
