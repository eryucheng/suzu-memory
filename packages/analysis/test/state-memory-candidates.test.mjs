import assert from "node:assert/strict";
import test from "node:test";

import { MemoryRepository, openMemoryDatabase } from "@suzu-memory/core";
import { closeAfterTests } from "../../../test/support/suite-resources.mjs";
import { prepareStateMemoryCandidates } from "../src/state-memory-candidates.mjs";

test("prepareStateMemoryCandidates reads beyond 1000 preference observations without dropping older matches", async (t) => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const agentId = "agent-preference-candidates";
  const totalObservations = 1_005;
  const targetCanonicalKey = "user:preference:qinggang-handpour-geisha";
  const targetLabel = "青港手冲瑰夏咖啡";

  const source = repository.upsertSource({
    agentId,
    sourceKind: "conversation",
    externalId: "chengyan-pref-source-1",
    occurredAt: "2026-08-01T08:00:00.000Z",
    speaker: "程砚",
    worldId: "relationship",
    worldFrame: "relational",
    content: "程砚在青港又点了一杯青港手冲瑰夏咖啡。",
  });
  const requestMemory = repository.upsertMemory({
    id: "mem-pref-request",
    agentId,
    kind: "event",
    layer: "episodic",
    title: "青港手冲瑰夏咖啡",
    content: "程砚每次到青港都会选青港手冲瑰夏咖啡。",
    subjectRole: "user",
    subjectKey: "user",
    reality: "real",
    worldId: "relationship",
    worldFrame: "relational",
    evidenceMode: "observed",
    temporalState: "historical",
    knownAt: "2026-08-20T10:00:00.000Z",
  });
  repository.linkSource(requestMemory.id, source.id, "evidence", {
    authority: "subject_firsthand",
    sourceTrust: 0.95,
    evidenceStrength: 1,
    provenance: "test",
  });

  const insertMemory = database.prepare(`
    INSERT INTO memory_nodes (
      id, agent_id, kind, layer, title, content, subject_role, subject_key,
      reality, world_id, world_frame, status, confidence, importance,
      metadata_json, recorded_at, created_at, updated_at
    ) VALUES (?, ?, 'event', 'episodic', ?, ?, 'user', 'user',
      'real', 'relationship', 'relational', 'active', 0.8, 0.5, '{}', ?, ?, ?)
  `);
  const insertObservation = database.prepare(`
    INSERT INTO memory_state_evidence_observations (
      id, agent_id, batch_id, state_family, subject_role, subject_key, canonical_key,
      memory_id, evidence_group_id, context_id, signal, claimed_direction,
      effective_direction, qualification, confidence, origin, scope_json,
      payload_schema_version, payload_json, excluded_reason, observation_hash,
      lifecycle, observed_at, created_at, updated_at
    ) VALUES (?, ?, 'pref-batch', 'preference', 'user', 'user', ?,
      ?, ?, '', 'active_choice', 'support',
      'support', 'qualified', 0.9, 'llm', '{"currentRepresentationLayer":"inferred"}',
      'preference-observation-v1', ?, '', ?,
      'current', ?, ?, ?)
  `);
  const insertObsSource = database.prepare(`
    INSERT INTO memory_state_observation_sources (observation_id, agent_id, source_id, created_at)
    VALUES (?, ?, ?, ?)
  `);

  database.exec("BEGIN");
  try {
    for (let index = 0; index < totalObservations; index += 1) {
      const padded = String(index).padStart(4, "0");
      // Put the target observation at index 0 (oldest observed_at, strictly beyond top-1000 DESC).
      const isTarget = index === 0;
      const day = 1 + Math.floor(index / 60);
      const minute = index % 60;
      const timestamp = `2026-07-${String(day).padStart(2, "0")}T10:${String(minute).padStart(2, "0")}:00.000Z`;
      const memoryId = `obs-mem-${padded}`;
      const observationId = `obs-pref-${padded}`;
      const canonicalKey = isTarget ? targetCanonicalKey : `user:preference:topic-${padded}`;
      const label = isTarget ? targetLabel : `北极星日常条目${padded}`;
      insertMemory.run(memoryId, agentId, label, `程砚选择了${label}。`, timestamp, timestamp, timestamp);
      insertObservation.run(
        observationId,
        agentId,
        canonicalKey,
        memoryId,
        `group-${padded}`,
        JSON.stringify({ preferenceTarget: { label } }),
        `hash-pref-${padded}`,
        timestamp,
        timestamp,
        timestamp,
      );
      insertObsSource.run(observationId, agentId, source.id, timestamp);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  repository.recordIngestionDecision({
    agentId,
    batchId: "batch-pref-candidates",
    candidateIndex: 0,
    decision: "store",
    resultStatus: "stored",
    candidate: {
      kind: "preference",
      title: targetLabel,
      content: "程砚每次到青港都会选青港手冲瑰夏咖啡。",
      subjectRole: "user",
      subjectKey: "user",
      stateFamily: "preference",
      reality: "real",
      worldId: "relationship",
      worldFrame: "relational",
    },
    sourceIds: [source.id],
    memoryId: requestMemory.id,
  });

  const request = repository.recordStateAnalysisRequest({
    agentId,
    batchId: "batch-pref-candidates",
    candidateIndex: 0,
    stateFamily: "preference",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:new-geisha-check",
    targetLabel,
    representationLayer: "inferred",
    evidenceMode: "observed",
    memoryIds: [requestMemory.id],
    sourceIds: [source.id],
  });

  const prepared = await prepareStateMemoryCandidates({ repository, request });
  assert.ok(prepared);
  assert.ok(
    prepared.candidates.some((item) => item.anchor.canonicalKey === targetCanonicalKey),
    "Expected the oldest preference observation beyond rank 1000 to be surfaced as a candidate",
  );
});
