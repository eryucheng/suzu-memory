import assert from "node:assert/strict";
import test from "node:test";
import { closeAfterTests } from "../../../test/support/suite-resources.mjs";
import { MemoryRepository, openMemoryDatabase } from "../src/index.mjs";

test("retrieval stats support limit: Infinity, offset pagination, and requireComplete across memory and edge queries", (t) => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const agentId = "agent-stats-pagination";
  const edgeCount = 505;
  const timestamp = "2026-08-12T08:00:00.000Z";
  const insertMemory = database.prepare(`
    INSERT INTO memory_nodes (
      id, agent_id, kind, layer, content, status, confidence, importance,
      metadata_json, recorded_at, created_at, updated_at
    ) VALUES (?, ?, 'event', 'episodic', ?, 'active', 0.8, 0.5, '{}', ?, ?, ?)
  `);
  const insertEdge = database.prepare(`
    INSERT INTO memory_edges (
      id, agent_id, from_memory_id, to_memory_id, relation, direction,
      weight, confidence, provenance, metadata_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'semantic', 'directed', 0.8, 0.8, 'test', '{}', ?, ?)
  `);
  const paths = [];
  const selectedIds = [];
  database.exec("BEGIN");
  try {
    insertMemory.run("mem-anchor", agentId, "程砚在青港整理北极星项目日志。", timestamp, timestamp, timestamp);
    for (let index = 0; index < edgeCount; index += 1) {
      const padded = String(index).padStart(4, "0");
      const memoryId = `mem-target-${padded}`;
      const edgeId = `edge-stat-${padded}`;
      insertMemory.run(memoryId, agentId, `顾言反馈北极星模块 ${padded}。`, timestamp, timestamp, timestamp);
      insertEdge.run(edgeId, agentId, "mem-anchor", memoryId, timestamp, timestamp);
      selectedIds.push(memoryId);
      paths.push({
        memoryId,
        edges: [{ edgeId, relationView: index % 2 === 0 ? "associative" : "causal" }],
      });
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  repository.recordRetrievalTrace({
    agentId,
    queryText: "北极星项目进展",
    resultStatus: "ready",
    retrievalMode: "hybrid",
    seedIds: ["mem-anchor"],
    selectedIds,
    paths,
    createdAt: timestamp,
  });

  const allEdges = repository.listEdgeRetrievalStats(agentId, { limit: Infinity });
  assert.equal(allEdges.length, edgeCount);
  assert.equal(allEdges[0].edgeId, "edge-stat-0000");
  assert.equal(allEdges.at(-1).edgeId, "edge-stat-0504");

  assert.equal(repository.listEdgeRetrievalStats(agentId, { limit: 505 }).length, edgeCount);

  const edgePage1 = repository.listEdgeRetrievalStats(agentId, { limit: 200, offset: 0 });
  const edgePage2 = repository.listEdgeRetrievalStats(agentId, { limit: 200, offset: 200 });
  const edgePage3 = repository.listEdgeRetrievalStats(agentId, { limit: 200, offset: 400 });
  assert.deepEqual(
    [...edgePage1, ...edgePage2, ...edgePage3].map((item) => item.edgeId),
    allEdges.map((item) => item.edgeId),
  );
  assert.deepEqual(
    repository.listEdgeRetrievalStats(agentId, { limit: Infinity, offset: 502 }).map((item) => item.edgeId),
    ["edge-stat-0502", "edge-stat-0503", "edge-stat-0504"],
  );

  assert.throws(
    () => repository.listEdgeRetrievalStats(agentId, { limit: 500, requireComplete: true }),
    /Edge retrieval stats exceed the complete-result limit of 500/u,
  );
  assert.throws(
    () => repository.listEdgeRetrievalStats(agentId, { limit: Infinity, offset: 1, requireComplete: true }),
    /cannot be complete when offset/u,
  );
  assert.equal(repository.listEdgeRetrievalStats(agentId, { limit: Infinity, requireComplete: true }).length, edgeCount);

  const allMemories = repository.listMemoryRetrievalStats(agentId, { limit: Infinity });
  assert.equal(allMemories.length, edgeCount + 1);
  const memoryPage = repository.listMemoryRetrievalStats(agentId, { limit: 3, offset: 500 });
  assert.deepEqual(
    memoryPage.map((item) => item.memoryId),
    allMemories.slice(500, 503).map((item) => item.memoryId),
  );
  assert.throws(
    () => repository.listMemoryRetrievalStats(agentId, { limit: 500, requireComplete: true }),
    /Memory retrieval stats exceed the complete-result limit of 500/u,
  );
  assert.equal(repository.listMemoryRetrievalStats(agentId, { limit: Infinity, requireComplete: true }).length, edgeCount + 1);

  const allByView = repository.listEdgeRetrievalStatsByView(agentId, { limit: Infinity });
  assert.equal(allByView.length, edgeCount);
  const viewPage = repository.listEdgeRetrievalStatsByView(agentId, { limit: 2, offset: 503 });
  assert.deepEqual(
    viewPage.map((item) => item.edgeId),
    allByView.slice(503, 505).map((item) => item.edgeId),
  );
  assert.throws(
    () => repository.listEdgeRetrievalStatsByView(agentId, { limit: 500, requireComplete: true }),
    /Edge retrieval stats exceed the complete-result limit of 500/u,
  );
  assert.equal(repository.listEdgeRetrievalStatsByView(agentId, { limit: Infinity, requireComplete: true }).length, edgeCount);
});
