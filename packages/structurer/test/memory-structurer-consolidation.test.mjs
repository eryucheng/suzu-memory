import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertMemoryTaskRequest } from '@suzu-memory/service';
import { readUsageEvents } from "@suzu-memory/usage-ledger";
import { MemoryRepository, openMemoryDatabase } from "@suzu-memory/core";
import {
  planMemoryConsolidation,
  processPlannedConsolidationRuns,
  proposeStructuresForBatch,
  runMemoryConsolidation,
} from "../src/index.mjs";
import { fixture } from "./fixtures/memory-structurer-fixtures.mjs";

function consolidationFixture() {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const sharedSource = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: "storm-cancel-retrospective-source",
    occurredAt: "2026-07-12T08:30:00.000Z",
    speaker: "User",
    content: "昨晚预报今天有暴雨，早上果然下了大雨，所以我取消了今天的航天展行程。",
  });
  for (const memory of [
    {
      id: "new-cancel",
      content: "用户今天因为暴雨取消了航天展行程。",
      eventStart: "2026-07-12T08:30:00.000Z",
    },
    {
      id: "old-heavy-rain",
      content: "当天早上出现了暴雨。",
      eventStart: "2026-07-12T07:30:00.000Z",
    },
    {
      id: "old-forecast",
      content: "前一晚的天气预报提示次日有暴雨。",
      eventStart: "2026-07-11T20:00:00.000Z",
    },
  ]) {
    repository.upsertMemory({
      ...memory,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      subjectRole: memory.id === "new-cancel" ? "user" : "world",
      subjectKey: memory.id === "new-cancel" ? "user" : "",
    });
    repository.linkSource(memory.id, sharedSource.id, "evidence");
  }
  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "new-cancel",
    toMemoryId: "old-heavy-rain",
    relation: "associated_with",
    direction: "undirected",
    weight: 0.94,
  });
  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "old-heavy-rain",
    toMemoryId: "old-forecast",
    relation: "same_thread",
    direction: "undirected",
    weight: 0.88,
  });
  const plan = planMemoryConsolidation({
    repository,
    agentId: "agent-test",
    triggerMemoryIds: ["new-cancel"],
    maximumCandidates: 4,
  });
  return { database, repository, plan, sharedSource };
}

function retrospectiveStructureOutput() {
  const base = {
    operation: "create",
    targetMemoryId: "",
    kind: "episode",
    title: "暴雨取消航天展",
    content: "暴雨导致当天的航天展行程被取消。",
    subjectRole: "user",
    subjectKey: "user",
    eventDate: null,
    eventStart: null,
    eventEnd: null,
    actorRoles: [],
    confidence: 0.9,
    rationale: "两条有时间的记忆描述同一次连续事件。",
  };
  return {
    proposals: [
      { ...base, memberIds: ["old-heavy-rain", "new-cancel"] },
      {
        ...base,
        title: "只整理旧记忆",
        content: "这条候选没有包含新记忆。",
        memberIds: ["old-forecast", "old-heavy-rain"],
      },
    ],
  };
}

test("retrospective consolidation materializes reviewable groups and leaves causal links pending", async () => {
  const { database, repository, plan, sharedSource } = consolidationFixture();
  const beforeNodes = Number(database.prepare("SELECT COUNT(*) AS count FROM memory_nodes").get().count);
  const beforeEdges = Number(database.prepare("SELECT COUNT(*) AS count FROM memory_edges").get().count);
  const received = [];
  const result = await runMemoryConsolidation({
    repository,
    agentId: "agent-test",
    runId: plan.id,
    structureGenerator: async (request) => {
      received.push(request.input);
      return { output: retrospectiveStructureOutput() };
    },
    relationGenerator: async (request) => {
      received.push(request.input);
      return {
        output: {
          proposals: [
            {
              relation: "causes",
              fromMemoryId: "old-heavy-rain",
              toMemoryId: "new-cancel",
              evidenceSourceIds: [sharedSource.id],
              confidence: 0.92,
              rationale: "原话明确使用所以说明暴雨导致行程取消。",
            },
            {
              relation: "causes",
              fromMemoryId: "old-forecast",
              toMemoryId: "old-heavy-rain",
              evidenceSourceIds: [sharedSource.id],
              confidence: 0.4,
              rationale: "这条候选只连接旧记忆，应被回顾策略拒绝。",
            },
          ],
        },
      };
    },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.run.status, "completed");
  assert.equal(result.structure.proposed.length, 1);
  assert.equal(result.structure.rejected.length, 1);
  assert.equal(result.relations.proposed.length, 1);
  assert.equal(result.relations.rejected.length, 1);
  assert.equal(result.run.structureProposalIds.length, 1);
  assert.equal(result.run.relationProposalIds.length, 1);
  assert.ok(received.every((input) => input.includes('"retrospectiveContext"')));
  assert.ok(received.every((input) => input.includes('"triggerMemoryIds"')));
  assert.ok(received.every((input) => input.includes('"historicalMemoryIds"')));
  assert.equal(repository.listStructureProposals("agent-test")[0].review_state, "pending");
  assert.equal(repository.listRelationProposals("agent-test")[0].review_state, "pending");
  assert.equal(Number(database.prepare("SELECT COUNT(*) AS count FROM memory_nodes").get().count), beforeNodes + 1);
  assert.equal(Number(database.prepare("SELECT COUNT(*) AS count FROM memory_edges").get().count), beforeEdges + 3);
  assert.equal(repository.listMemories("agent-test", { kinds: ["episode"] }).total, 1);
  assert.equal(repository.findEdge({
    agentId: "agent-test",
    fromMemoryId: "old-heavy-rain",
    toMemoryId: "new-cancel",
    relation: "causes",
  }).id, result.relations.proposed[0].result_edge_id);

  let rerunCalls = 0;
  const rerun = await runMemoryConsolidation({
    repository,
    agentId: "agent-test",
    runId: plan.id,
    structureGenerator: async () => {
      rerunCalls += 1;
      return { output: { proposals: [] } };
    },
  });
  assert.equal(rerun.status, "already-finished");
  assert.equal(rerunCalls, 0);
  database.close();
});

test("combines retrospective structure and relation generation into one provider call", async () => {
  const { database, repository, plan, sharedSource } = consolidationFixture();
  const calls = [];
  const generator = async (request) => {
    calls.push(request);
    assert.equal(request.schemaName, "memory-consolidation-combined-v2");
    assert.deepEqual(request.combinedOutputs, ["structure", "relations"]);
    assert.equal(request.schema.properties.structure.properties.proposals.maxItems, 31);
    assert.equal(request.schema.properties.relations.properties.proposals.maxItems, 43);
    assertMemoryTaskRequest(request);
    return {
      output: {
        structure: retrospectiveStructureOutput(),
        relations: {
          proposals: [{
            relation: "causes",
            fromMemoryId: "old-heavy-rain",
            toMemoryId: "new-cancel",
            evidenceSourceIds: [sharedSource.id],
            confidence: 0.92,
            rationale: "原话明确说明暴雨导致行程取消。",
          }],
        },
      },
      model: "fake-combined-consolidation",
      usage: { input_tokens: 240, output_tokens: 80 },
      metadata: { provider: "test-provider" },
    };
  };
  generator.supportsCombinedConsolidation = true;
  const result = await runMemoryConsolidation({
    repository,
    agentId: "agent-test",
    runId: plan.id,
    structureGenerator: generator,
    relationGenerator: generator,
    structureOptions: { maximumProposals: 31 },
    relationOptions: { maximumProposals: 43 },
  });
  assert.equal(result.status, "completed");
  assert.equal(calls.length, 1);
  assert.equal(result.structure.proposed.length, 1);
  assert.equal(result.relations.proposed.length, 1);
  database.close();
});

test("retries retrospective consolidation three times, preserves partial proposals, and queues terminal review", async () => {
  const { database, repository, plan } = consolidationFixture();
  const beforeEdges = Number(database.prepare("SELECT COUNT(*) AS count FROM memory_edges").get().count);
  const attempts = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    attempts.push(await runMemoryConsolidation({
      repository,
      agentId: "agent-test",
      runId: plan.id,
      structureGenerator: async () => ({ output: retrospectiveStructureOutput() }),
      relationGenerator: async () => {
        throw new Error(`simulated relation provider failure ${attempt}`);
      },
    }));
  }
  assert.deepEqual(attempts.map((result) => result.status), [
    "retry-pending",
    "retry-pending",
    "failed",
  ]);
  const failed = attempts.at(-1).run;
  assert.match(attempts.at(-1).error, /simulated relation provider failure 3/u);
  assert.equal(failed.status, "failed");
  assert.equal(failed.attempt_count, 3);
  assert.equal(failed.review_state, "pending");
  assert.equal(failed.failureHistory.length, 3);
  assert.equal(failed.structureProposalIds.length, 1);
  assert.deepEqual(failed.relationProposalIds, []);
  assert.equal(repository.listStructureProposals("agent-test").length, 1);
  assert.equal(repository.listRelationProposals("agent-test").length, 0);
  assert.equal(Number(database.prepare("SELECT COUNT(*) AS count FROM memory_edges").get().count), beforeEdges + 2);
  const reviewed = repository.reviewConsolidationFailure({
    agentId: "agent-test",
    runId: plan.id,
    action: "accept",
    reviewedBy: "human:test",
    note: "保留已经生成的结构候选，关系候选以后再判断。",
  });
  assert.equal(reviewed.status, "completed");
  assert.equal(reviewed.review_state, "accepted");
  assert.equal(repository.listStructureProposals("agent-test")[0].review_state, "pending");
  database.close();
});

test("refuses to execute a consolidation run already claimed by another worker", async () => {
  const { database, repository, plan } = consolidationFixture();
  repository.claimConsolidationRun({
    agentId: "agent-test",
    runId: plan.id,
    workerId: "worker-one",
  });
  await assert.rejects(runMemoryConsolidation({
    repository,
    agentId: "agent-test",
    runId: plan.id,
    structureGenerator: async () => ({ output: { proposals: [] } }),
  }), /not claimable from running/u);
  assert.equal(repository.getConsolidationRun("agent-test", plan.id).status, "running");
  assert.equal(repository.listStructureProposals("agent-test").length, 0);
  database.close();
});

test("reclaims an expired consolidation lease and rejects the stale worker", async () => {
  const { database, repository, plan } = consolidationFixture();
  const startedAt = new Date(new Date(plan.created_at).getTime() + 1000);
  const expiredAt = new Date(startedAt.getTime() + 2000);
  const finishedAt = new Date(expiredAt.getTime() + 1000);
  const claimed = repository.claimConsolidationRun({
    agentId: "agent-test",
    runId: plan.id,
    workerId: "stale-worker",
    leaseSeconds: 1,
    now: startedAt.toISOString(),
  });
  assert.equal(claimed.attempt_count, 1);
  assert.equal(repository.listClaimableConsolidationRuns("agent-test", {
    now: expiredAt.toISOString(),
  }).length, 1);
  const reclaimed = repository.claimConsolidationRun({
    agentId: "agent-test",
    runId: plan.id,
    workerId: "recovery-worker",
    leaseSeconds: 60,
    now: expiredAt.toISOString(),
  });
  assert.equal(reclaimed.attempt_count, 2);
  assert.equal(reclaimed.lease_owner, "recovery-worker");
  assert.throws(() => repository.finishConsolidationRun({
    agentId: "agent-test",
    runId: plan.id,
    status: "no_proposals",
    workerId: "stale-worker",
    now: finishedAt.toISOString(),
  }), /no longer owned/u);
  const finished = repository.finishConsolidationRun({
    agentId: "agent-test",
    runId: plan.id,
    status: "no_proposals",
    workerId: "recovery-worker",
    now: finishedAt.toISOString(),
  });
  assert.equal(finished.status, "no_proposals");
  assert.equal(finished.lease_owner, "");
  database.close();
});

test("a local restart immediately requeues an interrupted consolidation lease", () => {
  const { database, repository, plan } = consolidationFixture();
  const claimed = repository.claimConsolidationRun({
    agentId: "agent-test",
    runId: plan.id,
    workerId: "old-desktop-process",
    leaseSeconds: 3600,
    now: new Date(new Date(plan.created_at).getTime() + 1000).toISOString(),
  });
  const recovery = repository.recoverRunningConsolidationRuns("agent-test", {
    force: true,
    recoveredAt: new Date(new Date(claimed.created_at).getTime() + 2000).toISOString(),
  });
  assert.equal(recovery.requeued, 1);
  assert.equal(recovery.failed, 0);
  const requeued = repository.getConsolidationRun("agent-test", plan.id);
  assert.equal(requeued.status, "planned");
  assert.equal(requeued.lease_owner, "");
  assert.equal(requeued.failureHistory.at(-1).details.reason, "desktop-restart");
  const reclaimed = repository.claimConsolidationRun({
    agentId: "agent-test",
    runId: plan.id,
    workerId: "new-desktop-process",
    leaseSeconds: 60,
    now: new Date(new Date(claimed.created_at).getTime() + 2000).toISOString(),
  });
  assert.equal(reclaimed.attempt_count, 2);
  database.close();
});

test("routes a consolidation lease crash on the final attempt to human review", () => {
  const { database, repository, plan } = consolidationFixture();
  const base = new Date(plan.created_at).getTime() + 1000;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    repository.claimConsolidationRun({
      agentId: "agent-test",
      runId: plan.id,
      workerId: `crashed-worker-${attempt}`,
      leaseSeconds: 1,
      now: new Date(base + (attempt - 1) * 2000).toISOString(),
    });
  }
  const recovery = repository.recoverExpiredConsolidationRuns("agent-test", {
    now: new Date(base + 6000).toISOString(),
  });
  assert.equal(recovery.failed, 1);
  const failed = repository.getConsolidationRun("agent-test", plan.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.attempt_count, 3);
  assert.equal(failed.review_state, "pending");
  assert.equal(failed.failureHistory.length, 1);
  assert.equal(
    failed.failureHistory[0].details.reason,
    "lease-expired-after-maximum-attempts",
  );
  database.close();
});

test("processes a bounded planned batch, retries failures, and keeps later runs moving", async () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const id of ["fail-trigger", "fail-history", "ok-trigger", "ok-history"]) {
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content: `${id} 的直接事件记忆。`,
      eventStart: id.startsWith("fail")
        ? "2026-07-10T08:00:00.000Z"
        : "2026-07-11T08:00:00.000Z",
    });
  }
  for (const prefix of ["fail", "ok"]) {
    repository.upsertEdge({
      agentId: "agent-test",
      fromMemoryId: `${prefix}-trigger`,
      toMemoryId: `${prefix}-history`,
      relation: "associated_with",
      direction: "undirected",
      weight: 1,
    });
  }
  const failedPlan = planMemoryConsolidation({
    repository,
    agentId: "agent-test",
    triggerMemoryIds: ["fail-trigger"],
  });
  const okPlan = planMemoryConsolidation({
    repository,
    agentId: "agent-test",
    triggerMemoryIds: ["ok-trigger"],
  });
  const generator = async ({ input }) => {
    if (input.includes('"fail-trigger"')) throw new Error("simulated provider failure");
    return { output: { proposals: [] } };
  };
  const first = await processPlannedConsolidationRuns({
    repository,
    agentId: "agent-test",
    maximumRuns: 2,
    generator,
  });
  assert.equal(first.status, "completed");
  assert.equal(first.selected, 2);
  assert.equal(first.counts["retry-pending"], 1);
  assert.equal(first.counts["no-proposals"], 1);
  assert.equal(repository.getConsolidationRun("agent-test", failedPlan.id).status, "planned");
  assert.equal(repository.getConsolidationRun("agent-test", okPlan.id).status, "no_proposals");
  const second = await processPlannedConsolidationRuns({
    repository,
    agentId: "agent-test",
    maximumRuns: 2,
    generator,
  });
  assert.equal(second.counts["retry-pending"], 1);
  const third = await processPlannedConsolidationRuns({
    repository,
    agentId: "agent-test",
    maximumRuns: 2,
    generator,
  });
  assert.equal(third.status, "completed-with-failures");
  assert.equal(third.counts.failed, 1);
  const terminal = repository.getConsolidationRun("agent-test", failedPlan.id);
  assert.equal(terminal.status, "failed");
  assert.equal(terminal.review_state, "pending");
  assert.equal(terminal.failureHistory.length, 3);
  await assert.rejects(processPlannedConsolidationRuns({
    repository,
    agentId: "agent-test",
    maximumRuns: 0,
    generator: async () => ({ output: { proposals: [] } }),
  }), /1 to 100/u);
  database.close();
});


test('real spaces can share an episode and topic through creation and subsequent attachment', async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  const agentId = 'agent-test';
  const initialIds = ['batch-museum', 'batch-dinner'];
  const insert = (id, worldId, worldFrame, content, eventStart, reality = 'real') => repository.upsertMemory({
    id, agentId, kind: 'event', layer: 'episodic', worldId, worldFrame, reality, content, eventStart,
  });
  insert(initialIds[0], 'studio', 'physical', 'Lin visited the space exhibit.', '2026-07-11T03:00:00Z');
  insert(initialIds[1], 'friends', 'relational', 'Lin discussed the exhibit over dinner.', '2026-07-11T10:00:00Z');
  const later = insert('shared-photos', 'club', 'unknown', 'Lin shared the exhibit photos with the club.', '2026-07-12T10:00:00Z');
  const kinds = ['topic', 'episode'];
  const proposal = { title: 'Visit to the space exhibit', content: 'Lin visited the exhibit and discussed it over dinner.',
    subjectRole: 'unknown', subjectKey: '', actorRoles: [], confidence: 0.9, rationale: 'Two parts of the same outing.' };
  const created = await proposeStructuresForBatch({ repository, agentId, memoryIds: initialIds,
    generator: async () => ({ output: { proposals: kinds.map(kind => ({ ...proposal, kind,
      operation: 'create', targetMemoryId: '', memberIds: initialIds,
    })) } }),
  });
  assert.deepEqual(created.rejected, []);
  assert.equal(created.proposed.length, 2);
  assert.ok(created.proposed.every(item => item.review_state === 'pending'));
  const containers = created.proposed.map(item => repository.getMemory(item.result_memory_id));
  const content = 'Lin visited the exhibit, discussed it over dinner, and shared photos with the club.';
  const attached = await proposeStructuresForBatch({ repository, agentId, memoryIds: [later.id],
    nearbyContainerIds: containers.map(item => item.id), generator: async request => {
      assert.notEqual(request.schemaName, 'memory-structure-summary-v1', 'Fixed-scope episode and topic attachments must be linkOnly.');
      return { output: { proposals: containers.map(item => ({
        ...proposal, content: item.content, kind: item.kind, operation: 'attach', targetMemoryId: item.id, memberIds: [later.id],
      })) } };
    },
  });
  assert.deepEqual(attached.rejected, []);
  assert.equal(attached.proposed.length, 2);
  const episode = containers.find(item => item.kind === 'episode');
  const topic = containers.find(item => item.kind === 'topic');
  const members = [repository.listEpisodeMembers({ agentId, episodeId: episode.id }), repository.listTopicMembers({ agentId, topicId: topic.id })];
  for (const rows of members) assert.deepEqual(rows.map(item => item.id).sort(), [...initialIds, later.id].sort());
  assert.equal(repository.getMemory(episode.id).content, proposal.content);
  assert.equal(repository.getMemory(topic.id).content, proposal.content);
  assert.equal(repository.getMemory(episode.id).event_end, later.event_start);

  const story = insert('story-visit', 'story-a', 'fictional', 'The hero visited the exhibit in the novel.', '2026-07-11T03:00:00Z', 'fictional');
  const otherStory = insert('other-visit', 'story-b', 'fictional', 'A different novel also includes an exhibit.', '2026-07-11T03:00:00Z', 'fictional');
  const storyTopic = repository.upsertTopic({ agentId, title: 'First novel', content: story.content,
    worldId: story.world_id, worldFrame: story.world_frame, reality: story.reality });
  repository.linkMemoryToTopic({ agentId, memoryId: story.id, topicId: storyTopic.id });
  assert.throws(() => repository.linkMemoryToTopic({ agentId, memoryId: otherStory.id, topicId: storyTopic.id }), /world scope/u);
  assert.deepEqual(repository.listTopicMembers({ agentId, topicId: storyTopic.id }).map(item => item.id), [story.id]);
});

test('generated structures retain the nondefault world carried by their snapshot members', async () => {
  const { database, repository } = fixture();
  try {
    database.prepare("UPDATE memory_nodes SET reality='fictional',world_id='story',world_frame='fictional' WHERE id IN (?,?)")
      .run('batch-museum', 'batch-dinner');
    database.prepare('UPDATE memory_nodes SET event_start=? WHERE id=?')
      .run('2026-07-12T10:00:00Z', 'batch-dinner');
    const result = await proposeStructuresForBatch({ repository, agentId: 'agent-test',
      memoryIds: ['batch-museum', 'batch-dinner'],
      generator: async () => ({ model: 'fixture', output: { proposals: ['topic', 'episode'].map(kind => ({
        operation: 'create', targetMemoryId: '', kind, title: 'Museum visit', content: 'A museum visit and dinner.',
        subjectRole: 'shared', subjectKey: 'agent-test:user', eventDate: kind === 'episode' ? '2026-07-11' : null,
        eventStart: null, eventEnd: null, memberIds: ['batch-museum', 'batch-dinner'], actorRoles: [],
        confidence: 0.9, rationale: 'Related experiences in the same world.',
      })) } }),
    });
    assert.equal(result.proposed.length, 2);
    assert.deepEqual(result.rejected, []);
    for (const proposal of result.proposed) {
      const memory = repository.getMemory(proposal.result_memory_id);
      assert.deepEqual([memory.reality, memory.world_id, memory.world_frame], ['fictional', 'story', 'fictional']);
    }
  } finally { database.close(); }
});
