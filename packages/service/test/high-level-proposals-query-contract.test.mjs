import assert from "node:assert/strict";
import test from "node:test";

import { MemoryRepository, openMemoryDatabase } from "@suzu-memory/core";
import { closeAfterTests } from "../../../test/support/suite-resources.mjs";
import { MemoryService } from "../src/index.mjs";

const AGENT_ID = "agent-query-contract";

function createHarness(t) {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const queries = [];
  const tracedDatabase = new Proxy(database, {
    get(target, property, receiver) {
      if (property === "prepare") {
        return (sql) => {
          const statement = target.prepare(sql);
          return new Proxy(statement, {
            get(stmtTarget, stmtProp, stmtReceiver) {
              if (stmtProp === "all" || stmtProp === "get") {
                return (...params) => {
                  queries.push({ sql: String(sql), params });
                  return stmtTarget[stmtProp](...params);
                };
              }
              const value = Reflect.get(stmtTarget, stmtProp, stmtReceiver);
              return typeof value === "function" ? value.bind(stmtTarget) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const service = Object.assign(Object.create(MemoryService.prototype), {
    paths: { agentId: AGENT_ID },
    withRepository: (callback) => callback(repository, tracedDatabase),
  });
  const captureQueries = (fn) => {
    queries.length = 0;
    const result = fn();
    return { result, queries: [...queries] };
  };
  return { database, repository, service, captureQueries };
}

function hexHash(seed) {
  return String(seed).padStart(64, "a");
}

test("listHighLevelProposals hydrates all 8 proposal types in O(1) SQL queries with bit-for-bit getter parity", (t) => {
  const { database, repository, service, captureQueries } = createHarness(t);
  const baseTs = "2026-08-15T08:00:00.000Z";

  const sourceA = repository.upsertSource({
    agentId: AGENT_ID,
    sourceKind: "conversation",
    externalId: "chengyan-source-a",
    occurredAt: "2026-08-14T10:00:00.000Z",
    speaker: "程砚",
    content: "程砚和顾言在青港推进北极星一期。",
  });
  const sourceB = repository.upsertSource({
    agentId: AGENT_ID,
    sourceKind: "conversation",
    externalId: "chengyan-source-b",
    occurredAt: "2026-08-14T11:00:00.000Z",
    speaker: "铃音",
    content: "铃音确认北极星一期在青港按期上线。",
  });
  const memFrom = repository.upsertMemory({
    id: "mem-from",
    agentId: AGENT_ID,
    kind: "event",
    layer: "episodic",
    content: "程砚在青港完成北极星设计评审。",
    subjectRole: "user",
    subjectKey: "user",
    reality: "real",
    evidenceMode: "explicit",
    temporalState: "historical",
    knownAt: baseTs,
  });
  const memTo = repository.upsertMemory({
    id: "mem-to",
    agentId: AGENT_ID,
    kind: "event",
    layer: "episodic",
    content: "顾言按评审结论启动北极星联调。",
    subjectRole: "other",
    subjectKey: "guyan",
    reality: "real",
    evidenceMode: "explicit",
    temporalState: "historical",
    knownAt: baseTs,
  });
  const memInferred = repository.upsertMemory({
    id: "mem-inferred-pref",
    agentId: AGENT_ID,
    kind: "preference",
    layer: "semantic",
    content: "程砚偏好在青港海边散步时复盘项目。",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:qinggang-walk",
    stateFamily: "preference",
    representationLayer: "inferred",
    reality: "real",
    evidenceMode: "observed",
    temporalState: "current",
    knownAt: baseTs,
  });

  // Seed 4 records of every single proposal source (9 branches, 36 total rows) with child rows for 3 types.
  const perBranch = 4;
  database.exec("BEGIN");
  try {
    for (let i = 0; i < perBranch; i += 1) {
      const ts = (offsetSec) => `2026-08-15T09:${String(Math.floor(offsetSec / 60)).padStart(2, "0")}:${String(offsetSec % 60).padStart(2, "0")}.000Z`;
      const step = i * 10;

      // 1. ingestion
      database.prepare(`
        INSERT INTO memory_ingestion_decisions (
          id, agent_id, batch_id, candidate_index, decision, result_status, review_state,
          reason_codes_json, candidate_json, source_refs_json, source_ids_json, created_at, updated_at
        ) VALUES (?, ?, 'batch-ing', ?, 'review', 'review', 'pending', '["check"]', ?, '[]', ?, ?, ?)
      `).run(
        `ingest-${i}`, AGENT_ID, i,
        JSON.stringify({ kind: "fact", title: `沈柚备忘 ${i}`, content: `沈柚记录青港事项 ${i}` }),
        JSON.stringify([sourceA.id]), ts(step + 1), ts(step + 1),
      );

      // 2. structure
      database.prepare(`
        INSERT INTO memory_structure_proposals (
          id, agent_id, batch_id, kind, title, content, subject_role, subject_key,
          member_ids_json, actor_roles_json, confidence, rationale, provenance,
          proposal_hash, review_state, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'batch-str', 'episode', ?, ?, 'user', 'user', ?, '[]', 0.85, '同次会议', 'test',
          ?, 'pending', '{}', ?, ?)
      `).run(
        `struct-${i}`, AGENT_ID, `北极星节点 ${i}`, `程砚整理北极星节点 ${i}`,
        JSON.stringify([memFrom.id, memTo.id]), hexHash(`struct${i}`), ts(step + 2), ts(step + 2),
      );

      // 3. reported-state + child observations
      const obsA = `obs-rep-a-${i}`;
      const obsB = `obs-rep-b-${i}`;
      for (const [obsId, suffix, obsMemoryId] of [[obsA, "a", memFrom.id], [obsB, "b", memTo.id]]) {
        database.prepare(`
          INSERT INTO memory_state_evidence_observations (
            id, agent_id, batch_id, state_family, subject_role, subject_key, canonical_key,
            memory_id, evidence_group_id, signal, claimed_direction, effective_direction,
            qualification, confidence, origin, scope_json, payload_schema_version, payload_json,
            observation_hash, lifecycle, observed_at, created_at, updated_at
          ) VALUES (?, ?, 'batch-obs', 'habit', 'user', 'user', ?, ?, ?, 'self_report',
            'support', 'support', 'qualified', 0.9, 'llm', '{}', 'v1', '{}', ?, 'current', ?, ?, ?)
        `).run(
          obsId, AGENT_ID, `user:habit:walk-${i}`, obsMemoryId, `grp-${i}-${suffix}`,
          hexHash(`obs${i}${suffix}`), ts(step + 3), ts(step + 3), ts(step + 3),
        );
      }
      database.prepare(`
        INSERT INTO memory_reported_state_proposals (
          id, agent_id, batch_id, state_family, subject_role, subject_key, canonical_key,
          representation_layer, action, proposed_kind, state_phase, temporal_state,
          draft_json, review_version, input_hash, proposal_hash, review_state,
          metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'batch-rep', 'habit', 'user', 'user', ?, 'reported', 'create', 'habit',
          'active', 'current', ?, 'v1', ?, ?, 'pending', '{}', ?, ?)
      `).run(
        `rep-${i}`, AGENT_ID, `user:habit:walk-${i}`,
        JSON.stringify({ title: `晨跑习惯 ${i}`, content: `程砚每天在青港晨跑 ${i}` }),
        hexHash(`repin${i}`), hexHash(`rephash${i}`), ts(step + 3), ts(step + 3),
      );
      database.prepare(`
        INSERT INTO memory_reported_state_proposal_observations (
          proposal_id, agent_id, observation_id, evidence_role, ordinal, created_at
        ) VALUES (?, ?, ?, 'selected', 0, ?), (?, ?, ?, 'considered', 1, ?)
      `).run(`rep-${i}`, AGENT_ID, obsA, ts(step + 3), `rep-${i}`, AGENT_ID, obsB, ts(step + 3));

      // 4. preference-state + child evidence
      database.prepare(`
        INSERT INTO memory_preference_state_proposals (
          id, agent_id, batch_id, subject_role, subject_key, canonical_key,
          subject_label, object_label, proposed_level, transition, proposed_kind,
          title, content, known_at, valid_from, policy_version, preview_status,
          proposal_hash, review_state, created_at, updated_at
        ) VALUES (?, ?, 'batch-pref', 'user', 'user', ?, '程砚', ?, 'stable_preference', 'create',
          'preference', ?, ?, ?, ?, 'pref-v1', 'ready', ?, 'pending', ?, ?)
      `).run(
        `pref-${i}`, AGENT_ID, `user:preference:tea-${i}`, `乌龙茶${i}`,
        `偏好乌龙茶 ${i}`, `程砚偏好青港乌龙茶 ${i}`,
        ts(step + 4), ts(step + 4), hexHash(`pref${i}`), ts(step + 4), ts(step + 4),
      );
      database.prepare(`
        INSERT INTO memory_preference_proposal_evidence (
          proposal_id, agent_id, memory_id, evidence_group_id, context_id,
          signal, direction, confidence, source_ids_json, evidence_snapshot_hash,
          label_json, created_at
        ) VALUES (?, ?, ?, 'grp-1', 'ctx-1', 'active_choice', 'support', 0.9, ?, ?, ?, ?),
                 (?, ?, ?, 'grp-2', 'ctx-2', 'voluntary_acceptance', 'opposition', 0.6, ?, ?, ?, ?)
      `).run(
        `pref-${i}`, AGENT_ID, memFrom.id, JSON.stringify([sourceA.id]), hexHash(`peva${i}`), JSON.stringify({ object: `乌龙茶${i}` }), ts(step + 4),
        `pref-${i}`, AGENT_ID, memTo.id, JSON.stringify([sourceB.id]), hexHash(`pevb${i}`), JSON.stringify({ object: `乌龙茶${i}` }), ts(step + 4),
      );

      // 5. state-promotion
      database.prepare(`
        INSERT INTO memory_state_promotion_proposals (
          id, agent_id, state_family, subject_role, subject_key, canonical_key,
          source_memory_id, proposed_kind, title, content, confidence,
          known_at, valid_from, policy_version, source_snapshot_hash, proposal_hash,
          review_state, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'preference', 'user', 'user', ?, ?, 'preference', ?, ?, 0.92,
          ?, ?, 'promo-v1', ?, ?, 'pending', '{}', ?, ?)
      `).run(
        `promo-${i}`, AGENT_ID, `user:preference:walk-${i}`, memInferred.id,
        `晋升海边散步偏好 ${i}`, `程砚长期在青港海边散步复盘 ${i}`,
        ts(step + 5), ts(step + 5), hexHash(`psrc${i}`), hexHash(`phash${i}`), ts(step + 5), ts(step + 5),
      );

      // 6. relation + child evidence joined with source_records
      database.prepare(`
        INSERT INTO memory_relation_proposals (
          id, agent_id, batch_id, relation, from_memory_id, to_memory_id,
          weight, confidence, rationale, provenance, proposal_hash,
          review_state, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'batch-rel', 'causes', ?, ?, 0.8, 0.88, ?, 'test', ?, 'pending', '{}', ?, ?)
      `).run(
        `rel-${i}`, AGENT_ID, memFrom.id, memTo.id,
        `评审结论推动北极星联调 ${i}`, hexHash(`rel${i}`), ts(step + 6), ts(step + 6),
      );
      database.prepare(`
        INSERT INTO memory_relation_proposal_evidence (
          proposal_id, agent_id, source_id, endpoint_coverage, created_at
        ) VALUES (?, ?, ?, 'from', ?), (?, ?, ?, 'to', ?)
      `).run(
        `rel-${i}`, AGENT_ID, sourceA.id, ts(step + 6),
        `rel-${i}`, AGENT_ID, sourceB.id, ts(step + 6),
      );

      // 7. event-continuity (maintenance task)
      database.prepare(`
        INSERT INTO memory_maintenance_tasks (
          id, agent_id, lane, task_type, status, priority, input_hash,
          payload_json, result_json, attempt_count, max_attempts, available_at,
          error_message, review_state, failure_history_json, created_at, updated_at
        ) VALUES (?, ?, 'semantic', 'event-continuity-review', 'failed', 0, ?,
          ?, ?, 1, 1, ?, 'needs review', 'pending', '[]', ?, ?)
      `).run(
        `ec-${i}`, AGENT_ID, hexHash(`ec${i}`),
        JSON.stringify({ memoryId: memTo.id, candidateIds: [memFrom.id] }),
        JSON.stringify({ rationale: `核对事件延续 ${i}` }),
        ts(step + 7), ts(step + 7), ts(step + 7),
      );

      // 8a. maintenance-failure (maintenance task)
      database.prepare(`
        INSERT INTO memory_maintenance_tasks (
          id, agent_id, lane, task_type, status, priority, input_hash,
          payload_json, result_json, attempt_count, max_attempts, available_at,
          error_message, review_state, failure_history_json, created_at, updated_at
        ) VALUES (?, ?, 'semantic', 'long-term-extraction', 'failed', 0, ?,
          '{}', '{}', 3, 3, ?, '上游超时', 'pending', '[]', ?, ?)
      `).run(
        `mf-task-${i}`, AGENT_ID, hexHash(`mftask${i}`),
        ts(step + 8), ts(step + 8), ts(step + 8),
      );

      // 8b. maintenance-failure (consolidation run)
      database.prepare(`
        INSERT INTO memory_consolidation_runs (
          id, agent_id, policy_version, trigger_ids_json, candidate_ids_json,
          input_hash, status, error_message, review_state, failure_history_json,
          created_at, updated_at
        ) VALUES (?, ?, 'consolidation-v1', ?, ?, ?, 'failed', '整理失败', 'pending', '[]', ?, ?)
      `).run(
        `mf-run-${i}`, AGENT_ID, JSON.stringify([memFrom.id]), JSON.stringify([memTo.id]),
        hexHash(`mfrun${i}`), ts(step + 9), ts(step + 9),
      );
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  // Full-page read across all 9 branches (36 items) must stay O(1) in SQL statement count (13 queries max).
  const full = captureQueries(() => service.listHighLevelProposals({ limit: Infinity }));
  assert.equal(full.result.total, perBranch * 9);
  assert.equal(full.result.items.length, perBranch * 9);
  // 1 countSql + 1 selectSql + 8 main batch queries + 3 child batch queries = 13 queries total (constant wrt N).
  assert.equal(full.queries.length, 13);

  // Half-page read containing all 8 sources must issue the exact same number of SQL queries (O(1)).
  const half = captureQueries(() => service.listHighLevelProposals({ limit: 18 }));
  assert.equal(half.result.items.length, 18);
  assert.equal(half.queries.length, 13);

  // Single-type read issues exactly 3 queries regardless of page size (1 count + 1 select + 1 main batch).
  const strSmall = captureQueries(() => service.listHighLevelProposals({ types: ["structure"], limit: 1 }));
  const strAll = captureQueries(() => service.listHighLevelProposals({ types: ["structure"], limit: 100 }));
  assert.equal(strSmall.queries.length, 3);
  assert.equal(strAll.queries.length, 3);

  // Every hydrated envelope must match single-item getter output bit for bit.
  for (const item of full.result.items) {
    const single = service.getHighLevelProposal(item.type, item.id);
    assert.deepEqual(item, single, `Batch hydration mismatch for ${item.type}:${item.id}`);
  }
});

test("listHighLevelProposals prunes empty branches and uses (agent_id, review_state) indexes under 5000 historical rows", (t) => {
  const { database, service, captureQueries } = createHarness(t);

  database.exec("BEGIN");
  try {
    const insRun = database.prepare(`
      INSERT INTO memory_consolidation_runs (
        id, agent_id, policy_version, input_hash, status, review_state, created_at, updated_at
      ) VALUES (?, ?, 'consolidation-v1', ?, ?, ?, ?, ?)
    `);
    const insTask = database.prepare(`
      INSERT INTO memory_maintenance_tasks (
        id, agent_id, lane, task_type, status, input_hash, available_at, review_state, created_at, updated_at
      ) VALUES (?, ?, 'semantic', ?, ?, ?, ?, ?, ?, ?)
    `);
    for (let i = 0; i < 5_000; i += 1) {
      const ts = `2026-07-01T${String(Math.floor(i / 3600)).padStart(2, "0")}:${String(Math.floor((i % 3600) / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
      const isPending = i === 0;
      insRun.run(
        `hist-run-${i}`, AGENT_ID, hexHash(`hr${i}`),
        isPending ? "failed" : "completed",
        isPending ? "pending" : "not-required",
        ts, ts,
      );
      insTask.run(
        `hist-ec-${i}`, AGENT_ID, "event-continuity-review",
        isPending ? "failed" : "completed",
        hexHash(`he${i}`), ts,
        isPending ? "pending" : "accepted",
        ts, ts,
      );
    }
    database.prepare(`
      INSERT INTO memory_structure_proposals (
        id, agent_id, batch_id, kind, title, content, subject_role, subject_key,
        member_ids_json, actor_roles_json, confidence, rationale, provenance,
        proposal_hash, review_state, metadata_json, created_at, updated_at
      ) VALUES ('struct-only', ?, 'batch-only', 'episode', '青港周报', '秦川与程砚核对周报。',
        'user', 'user', '[]', '[]', 0.9, '同周记录', 'test', ?, 'pending', '{}',
        '2026-08-15T10:00:00.000Z', '2026-08-15T10:00:00.000Z')
    `).run(AGENT_ID, hexHash("structonly"));
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  database.exec("ANALYZE");

  const assertAllReviewIndexed = (query, label) => {
    const plan = database.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params)
      .map((row) => row.detail);
    assert.ok(plan.length > 0, `Expected non-empty EXPLAIN QUERY PLAN for ${label}`);
    for (const line of plan) {
      assert.doesNotMatch(
        line,
        /memory_consolidation_runs_agent|idx_maintenance_agent_type_status_available|\bSCAN\s+memory_/u,
        `${label} fell back to full-history scan/index:\n${plan.join("\n")}`,
      );
      if (/SEARCH\s+memory_/u.test(line)) {
        assert.match(
          line,
          /_review\s+\(agent_id=\?\s+AND\s+review_state=\?\)/u,
          `${label} SEARCH must use *_review (agent_id=? AND review_state=?):\n${plan.join("\n")}`,
        );
      }
    }
  };

  // Scenario 1: 3 non-empty branches (structure, event-continuity, consolidation-run) + 6 empty branches pruned.
  const activeRun = captureQueries(() => service.listHighLevelProposals({ reviewStates: ["pending"], limit: 100 }));
  assert.equal(activeRun.result.total, 3);
  const [countQuery, selectQuery] = activeRun.queries;
  assert.doesNotMatch(selectQuery.sql, /memory_ingestion_decisions|memory_reported_state_proposals|memory_preference_state_proposals|memory_state_promotion_proposals|memory_relation_proposals/u);
  assert.doesNotMatch(selectQuery.sql, /task_type <> 'event-continuity-review'/u);
  assert.match(selectQuery.sql, /memory_structure_proposals/u);
  assert.match(selectQuery.sql, /memory_maintenance_tasks/u);
  assert.match(selectQuery.sql, /memory_consolidation_runs/u);
  assertAllReviewIndexed(countQuery, "countSql (pending)");
  assertAllReviewIndexed(selectQuery, "selectSql (pending)");

  // Scenario 2: Multi-state IN ('pending', 'accepted') still uses *_review indexes.
  const multiStateRun = captureQueries(() => service.listHighLevelProposals({
    reviewStates: ["pending", "accepted"],
    limit: 20,
  }));
  assert.equal(multiStateRun.result.total, 5_002);
  assertAllReviewIndexed(multiStateRun.queries[0], "countSql (multi-state)");
  assertAllReviewIndexed(multiStateRun.queries[1], "selectSql (multi-state)");

  // Scenario 3: Resolve the only pending run and continuity task; only structure remains non-empty.
  database.prepare("UPDATE memory_consolidation_runs SET review_state = 'dismissed' WHERE id = 'hist-run-0'").run();
  database.prepare("UPDATE memory_maintenance_tasks SET review_state = 'dismissed' WHERE id = 'hist-ec-0'").run();
  const structureOnly = captureQueries(() => service.listHighLevelProposals({ reviewStates: ["pending"], limit: 100 }));
  assert.equal(structureOnly.result.total, 1);
  assert.equal(structureOnly.result.items[0].id, "struct-only");
  // selectSql completely skips memory_consolidation_runs and memory_maintenance_tasks when their counts are 0.
  assert.doesNotMatch(structureOnly.queries[1].sql, /memory_consolidation_runs|memory_maintenance_tasks/u);
  assert.equal(structureOnly.queries.length, 3);
  assertAllReviewIndexed(structureOnly.queries[0], "countSql (structure-only)");
  assertAllReviewIndexed(structureOnly.queries[1], "selectSql (structure-only)");
});
