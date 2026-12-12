import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertMemoryTaskRequest, validateMemoryTaskOutput } from '@suzu-memory/service';
import { readUsageEvents } from "@suzu-memory/usage-ledger";
import { MemoryRepository, openMemoryDatabase } from "@suzu-memory/core";
import {
  buildRelationSnapshot,
  buildRelationGenerationInput,
  planMemoryConsolidation,
  proposeRelationsForBatch,
  proposeStructuresForBatch,
  runMemoryConsolidation,
  prepareStructureGeneration,
  runBudgetedMemoryParts,
} from "../src/index.mjs";
import { fixture } from "./fixtures/memory-structurer-fixtures.mjs";

function relationFixture() {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const directSource = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: "rain-cancel-source",
    occurredAt: "2026-07-11T08:00:00.000Z",
    speaker: "User",
    content: "因为突然下大雨，所以我把晚上的出门计划取消了。",
    metadata: { forbiddenPath: "C:/private/transcript.jsonl" },
  });
  const unrelatedSource = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: "unrelated-source",
    speaker: "User",
    content: "今天吃了面。",
  });
  for (const [id, content, source] of [
    ["relation-rain", "当天突然下起大雨。", directSource],
    ["relation-cancel", "用户取消了晚上的出门计划。", directSource],
    ["relation-dinner", "用户当天吃了面。", unrelatedSource],
  ]) {
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content,
      subjectRole: id === "relation-rain" ? "world" : "user",
      subjectKey: id === "relation-rain" ? "" : "user",
      metadata: { forbiddenPath: "D:/private/memory.jsonl" },
    });
    repository.linkSource(id, source.id, "evidence");
  }
  return { database, repository, directSource, unrelatedSource };
}

test('structure and relation budgets reach the model and validator without fixed twenty or hundred item caps', async t => {
  for (const kind of ['structure', 'relations']) {
    const f = kind === 'structure' ? fixture() : relationFixture();
    t.after(() => f.database.close());
    const operation = kind === 'structure' ? proposeStructuresForBatch : proposeRelationsForBatch;
    const memoryIds = kind === 'structure' ? ['batch-museum', 'batch-dinner'] : ['relation-rain', 'relation-cancel'];
    let calls = 0;
    for (const maximumProposals of [0, 31, 101]) {
      const result = await operation({ repository: f.repository, agentId: 'agent-test', memoryIds, maximumProposals,
        generator: async request => {
          calls += 1;
          assertMemoryTaskRequest(request);
          assert.equal(request.schema.properties.proposals.maxItems, maximumProposals);
          const proposal = kind === 'structure' ? { operation: 'create', kind: 'topic', title: 'Museum visit',
            content: 'A visit to the museum and dinner afterwards.', subjectRole: 'unknown', subjectKey: '',
            memberIds: memoryIds, actorRoles: [], confidence: 0.9, rationale: 'A shared subject.' }
            : { relation: 'causes', fromMemoryId: memoryIds[0], toMemoryId: memoryIds[1], evidenceSourceIds: [f.directSource.id], confidence: 0.9, rationale: 'The speaker explicitly describes the cause.' };
          const proposals = Array.from({ length: maximumProposals }, () => proposal);
          assert.equal(validateMemoryTaskOutput(request, { proposals }).proposals.length, maximumProposals);
          assert.throws(() => validateMemoryTaskOutput(request, { proposals: [...proposals, proposal] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
          return { output: { proposals: [] } };
        } });
      if (maximumProposals === 0) {
        assert.equal(result.status, 'skipped');
        assert.equal(calls, 0);
      }
    }
    assert.equal(calls, 2);
    for (const maximumProposals of [-1, 1.5, Infinity]) await assert.rejects(operation({ repository: f.repository,
      agentId: 'agent-test', memoryIds, maximumProposals, generator: () => { throw new Error('Should not call provider.'); } }), /maximumProposals/);
  }
});

test("builds a bounded causal snapshot with source evidence but no paths or metadata", () => {
  const { database, repository, directSource } = relationFixture();
  const snapshot = buildRelationSnapshot({
    repository,
    agentId: "agent-test",
    batchId: "relation-batch",
    memoryIds: ["relation-rain", "relation-cancel"],
  });
  assert.deepEqual(snapshot.memories.map((memory) => memory.id), [
    "relation-rain",
    "relation-cancel",
  ]);
  assert.deepEqual(snapshot.sourceRecords.map((source) => source.id), [directSource.id]);
  assert.match(snapshot.sourceRecords[0].content, /因为突然下大雨/u);
  assert.doesNotMatch(JSON.stringify(snapshot), /private[\\/]transcript|private[\\/]memory/u);
  database.close();
});

test("turns generated causes into pending proposals without writing graph edges", async () => {
  const { database, repository, directSource, unrelatedSource } = relationFixture();
  const directory = createTestDirectory(path.join(os.tmpdir(), "suzu-relation-structurer-"));
  const ledgerPath = path.join(directory, "usage.jsonl");
  let received;
  const generator = async (request) => {
    received = request;
    const material = JSON.parse(request.modelInput);
    const ids = material.memories.map(memory => memory.id);
    assert.deepEqual(material.selectionScope.relations,
      { currentMemoryIds: ids, historicalMemoryIds: [], includeCurrentPairs: true });
    for (const id of ids) assert.ok(!JSON.stringify(request.modelSchema).includes(JSON.stringify(id)));
    return {
      output: {
        proposals: [
          {
            relation: "causes",
            fromMemoryId: "relation-rain",
            toMemoryId: "relation-cancel",
            evidenceSourceIds: [directSource.id],
            confidence: 0.91,
            rationale: "原话使用因为和所以明确连接了大雨与取消计划。",
          },
          {
            relation: "causes",
            fromMemoryId: "relation-dinner",
            toMemoryId: "relation-cancel",
            evidenceSourceIds: [unrelatedSource.id],
            confidence: 0.2,
            rationale: "把同一天发生的事误当成因果，应由边界策略拒绝。",
          },
          {
            relation: "causes",
            fromMemoryId: "invented-memory",
            toMemoryId: "relation-cancel",
            evidenceSourceIds: [directSource.id],
            confidence: 0.2,
            rationale: "编造端点必须被拒绝。",
          },
        ],
      },
      model: "fake-relation-model",
      usage: { input_tokens: 160, output_tokens: 60 },
      requestId: "fake-relation-request",
      durationMs: 18,
      metadata: { provider: "test-provider" },
    };
  };
  const result = await proposeRelationsForBatch({
    repository,
    agentId: "agent-test",
    batchId: "relation-batch",
    memoryIds: ["relation-rain", "relation-cancel", "relation-dinner"],
    generator,
    usageLedgerPath: ledgerPath,
  });
  assert.equal(result.status, "proposed");
  assert.equal(result.proposed.length, 1);
  assert.equal(result.rejected.length, 2);
  assert.match(result.rejected[0].error, /cover both endpoints/u);
  assert.match(result.rejected[1].error, /outside selectionScope/u);
  assert.equal(repository.listRelationProposals("agent-test", {
    reviewStates: ["pending"],
  }).length, 1);
  assert.equal(repository.findEdge({
    agentId: "agent-test",
    fromMemoryId: "relation-rain",
    toMemoryId: "relation-cancel",
    relation: "causes",
  }).id, result.proposed[0].result_edge_id);
  assert.equal(received.schemaName, "memory-relation-proposals-v2");
  assert.equal(received.schema.type, "object");
  assert.match(received.input, /因为突然下大雨/u);
  const ledger = await readUsageEvents(ledgerPath);
  assert.equal(ledger.events.length, 1);
  assert.equal(ledger.events[0].feature, "memory-relation-proposal");

  const duplicate = await proposeRelationsForBatch({
    repository,
    agentId: "agent-test",
    batchId: "relation-batch-2",
    memoryIds: ["relation-rain", "relation-cancel", "relation-dinner"],
    generator,
  });
  assert.equal(duplicate.proposed.length, 0);
  assert.equal(duplicate.duplicates.length, 1);
  assert.equal(duplicate.rejected.length, 2);
  database.close();
});

test("allows the relation generator to abstain without creating forced memories", async () => {
  const { database, repository } = relationFixture();
  const result = await proposeRelationsForBatch({
    repository,
    agentId: "agent-test",
    memoryIds: ["relation-rain", "relation-cancel"],
    generator: async () => ({ output: { proposals: [] } }),
  });
  assert.equal(result.status, "no-valid-proposals");
  assert.equal(repository.listRelationProposals("agent-test").length, 0);
  database.close();
});

test("plans bounded retrospective consolidation without changing the memory graph", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const [id, content, agentId = "agent-test", kind = "event"] of [
    ["new-trigger", "用户刚明确说自己一直喜欢航天。"],
    ["old-space-museum", "用户以前参观过航天展。"],
    ["old-rocket-search", "用户以前主动搜索过火箭内容。"],
    ["weak-neighbor", "只是很弱的相似内容。"],
    ["raw-old-utterance", "旧对话原话。", "agent-test", "utterance"],
    ["foreign-memory", "另一个 Agent 的记忆。", "agent-foreign"],
  ]) {
    repository.upsertMemory({
      id,
      agentId,
      kind,
      layer: kind === "utterance" ? "evidence" : "episodic",
      content,
    });
  }
  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "new-trigger",
    toMemoryId: "old-space-museum",
    relation: "associated_with",
    direction: "undirected",
    weight: 0.92,
  });
  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "old-space-museum",
    toMemoryId: "old-rocket-search",
    relation: "same_thread",
    direction: "undirected",
    weight: 0.85,
  });
  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "new-trigger",
    toMemoryId: "weak-neighbor",
    relation: "associated_with",
    direction: "undirected",
    weight: 0.4,
  });
  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "new-trigger",
    toMemoryId: "raw-old-utterance",
    relation: "same_thread",
    direction: "undirected",
    weight: 0.9,
  });
  const beforeNodes = Number(database.prepare("SELECT COUNT(*) AS count FROM memory_nodes").get().count);
  const beforeEdges = Number(database.prepare("SELECT COUNT(*) AS count FROM memory_edges").get().count);
  const plan = planMemoryConsolidation({
    repository,
    agentId: "agent-test",
    triggerMemoryIds: ["new-trigger"],
    maximumCandidates: 4,
  });
  assert.equal(plan.status, "planned");
  assert.deepEqual(plan.triggerIds, ["new-trigger"]);
  assert.deepEqual(plan.candidateIds, ["old-rocket-search", "old-space-museum"].sort());
  assert.deepEqual(plan.candidateReasons["old-space-museum"].relations, [
    "associated_with",
    "same_thread",
  ]);
  assert.ok(plan.candidateReasons["old-rocket-search"].depth >= 1);
  assert.equal(Number(database.prepare("SELECT COUNT(*) AS count FROM memory_nodes").get().count), beforeNodes);
  assert.equal(Number(database.prepare("SELECT COUNT(*) AS count FROM memory_edges").get().count), beforeEdges);
  assert.equal(repository.listStructureProposals("agent-test").length, 0);
  assert.equal(repository.listRelationProposals("agent-test").length, 0);

  const duplicate = planMemoryConsolidation({
    repository,
    agentId: "agent-test",
    triggerMemoryIds: ["new-trigger"],
    maximumCandidates: 4,
  });
  assert.equal(duplicate.id, plan.id);
  assert.equal(duplicate.wasInserted, false);
  assert.equal(repository.listConsolidationRuns("agent-test").length, 1);
  assert.throws(() => planMemoryConsolidation({
    repository,
    agentId: "agent-test",
    triggerMemoryIds: ["foreign-memory"],
  }), /same Agent/u);
  database.close();
});

test("records an empty consolidation plan without calling a generator or inventing links", async () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  repository.upsertMemory({
    id: "isolated-trigger",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "一条没有既有联系的新记忆。",
  });
  const plan = planMemoryConsolidation({
    repository,
    agentId: "agent-test",
    triggerMemoryIds: ["isolated-trigger"],
  });
  assert.deepEqual(plan.candidateIds, []);
  assert.deepEqual(plan.graphEdgeIds, []);
  let generatorCalls = 0;
  const result = await runMemoryConsolidation({
    repository,
    agentId: "agent-test",
    runId: plan.id,
    structureGenerator: async () => {
      generatorCalls += 1;
      return { output: { proposals: [] } };
    },
  });
  assert.equal(result.status, "no-proposals");
  assert.equal(result.run.status, "no_proposals");
  assert.equal(generatorCalls, 0);
  assert.equal(repository.listConsolidationRuns("agent-test", {
    statuses: ["planned"],
  }).length, 0);
  database.close();
});

test("honors an explicit zero consolidation candidate limit", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const id of ["zero-trigger", "zero-neighbor"]) {
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content: id,
    });
  }
  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "zero-trigger",
    toMemoryId: "zero-neighbor",
    relation: "associated_with",
    direction: "undirected",
    weight: 1,
  });
  const plan = planMemoryConsolidation({
    repository,
    agentId: "agent-test",
    triggerMemoryIds: ["zero-trigger"],
    maximumCandidates: 0,
  });
  assert.deepEqual(plan.candidateIds, []);
  assert.deepEqual(plan.graphEdgeIds, []);
  assert.equal(plan.metadata.selectionPolicy.maximumCandidates, 0);
  database.close();
});
