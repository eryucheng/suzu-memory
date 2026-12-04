import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  databaseInfo,
  ensureCompanionRelationshipStructure,
  extractedMemoryWorld,
  MemoryRepository,
  modelRequestTokenBudget,
  prepareModelRequest,
  fitModelRequestContext,
  memoryRetrievalContextSourceHash,
  isStateAnalysisTargetComplete,
  normalizeStateAnalysisTargetSpec,
  openMemoryDatabase,
  prepareMemoryEmbeddingDocument,
  proposeMemoryRelation,
  materializePendingMemoryRelationProposals,
  materializePendingMemoryStructureProposals,
  readOrganizationWorkInput,
  proposeMemoryStructure,
  rebuildAssociationGraph,
  recordEventContinuityReview,
  resolveEventContinuityReview,
  resolveMemoryRelationProposal,
  resolveMemoryStructureProposal,
  revokeMemoryRelationProposal,
  SCHEMA_VERSION,
  updateAssociationGraph,
} from "../src/index.mjs";
import { MIGRATIONS } from "../src/schema.mjs";
import { createHash } from "node:crypto";
import { updateStructureAssociations } from '../src/association-graph.mjs';

function temporaryDirectory(prefix) {
  return createTestDirectory(path.join(os.tmpdir(), prefix));
}

test('validates each declared generator context limit before choosing the smallest one', () => {
  assert.throws(() => modelRequestTokenBudget({ contextTokenLimit: 10_000, maximumContextTokens: 20_000.5 }),
    /maximumContextTokens must be a positive safe integer/u);
  assert.throws(() => modelRequestTokenBudget({ contextTokenLimit: '20000', maximumContextTokens: 10_000 }),
    /contextTokenLimit must be a positive safe integer/u);
  assert.equal(modelRequestTokenBudget({ contextTokenLimit: 20_000, maximumContextTokens: 10_000 }).hardRequestTokens, 10_000);
});

test('a request reserves space locally and sends an output limit only for a declared cap or hard context', () => {
  const generator = { measureInputTokens: () => 10_000, outputTokenLimit: 32_768 };
  const request = { input: 'summarize a group' };
  const budget = modelRequestTokenBudget(generator);
  const prepared = prepareModelRequest(request, budget, 384);
  assert.equal(prepared.totalTokens, 10_896);
  assert.equal(prepared.request.maxOutputTokens, undefined);
  assert.equal(prepareModelRequest({ ...request, maxOutputTokens: 17 }, budget, 384).request.maxOutputTokens, 17);
  const hardBudget = modelRequestTokenBudget({ ...generator, contextTokenLimit: 14_000 });
  const hard = prepareModelRequest(request, hardBudget, 384);
  assert.equal(hard.totalTokens, 10_896);
  assert.equal(hard.request.maxOutputTokens, 3_488);
  assert.equal(hard.budgetFailure, '');
  assert.match(prepareModelRequest(request, hardBudget, 4_000).budgetFailure, /hard limit/u);
});

test('optional context skips a standalone oversized candidate and stops at a full relevance prefix', () => {
  const costs = new Map([['large', 12], ['first', 6], ['next', 6], ['remaining', 4]]);
  const probes = [];
  const result = fitModelRequestContext([], [...costs.keys()], (_, selected) => {
    probes.push(selected);
    return { budgetOverflow: selected.reduce((total, id) => total + costs.get(id), 0) > 10 };
  });
  assert.deepEqual(result.selected, ['first']);
  assert.ok(probes.some(selected => selected.join() === 'next'), 'The next candidate fits alone.');
  assert.ok(probes.every(selected => !selected.includes('remaining')), 'A full packet keeps its relevance order.');
});

test('v59 refreshes only mismatched vectors and removes ambiguous identity terms from old indexes', () => {
  const filename = path.join(temporaryDirectory('suzu-embedding-v59-'), 'memory.db');
  const agentId = 'old-library';
  const old = closeAfterTests(openMemoryDatabase(filename));
  const prior = new MemoryRepository(old);
  const event = prior.upsertMemory({ id: 'stable', agentId, kind: 'event', layer: 'episodic',
    title: '参观美术馆', content: '下班后去看了美术馆的新展。' });
  const age = prior.upsertMemory({ id: 'changed', agentId, kind: 'fact', layer: 'semantic',
    title: '二十八岁', content: '林说自己二十八岁。', stateFamily: 'identity',
    metadata: { stateTarget: { identityField: 'age' } } });
  const utterance = prior.upsertMemory({ id: 'legacy-utterance', agentId, kind: 'utterance', layer: 'evidence',
    content: '我们在雨停后从北门出发。', subjectRole: 'user', subjectKey: 'lin' });
  const legacyUtteranceHash = createHash('sha256')
    .update(`内容：${utterance.content}\n检索上下文：User：${utterance.content}`).digest('hex');
  prior.upsertEmbedding({ memoryId: utterance.id, model: 'v4', vector: [1, 0], contentHash: legacyUtteranceHash });
  const concept = prior.upsertEntity({ agentId, kind: 'concept', canonicalName: '现代艺术', aliases: ['画展'] });
  const stableHash = prepareMemoryEmbeddingDocument(prior, event).contentHash;
  prior.linkMemoryEntity({ memoryId: event.id, entityId: concept.id });
  assert.ok(prior.searchShortLexical(agentId, ['画展']).some(hit => hit.id === event.id));
  assert.equal(prepareMemoryEmbeddingDocument(prior, event).contentHash, stableHash);
  prior.upsertEntity({ id: concept.id, agentId, kind: 'concept', canonicalName: '展览', aliases: ['当代艺术'] });
  assert.equal(prepareMemoryEmbeddingDocument(prior, event).contentHash, stableHash);
  assert.ok(prior.search(agentId, '当代艺术').some(hit => hit.id === event.id));
  prior.unlinkMemoryEntity({ memoryId: event.id, entityId: concept.id });
  assert.equal(prepareMemoryEmbeddingDocument(prior, event).contentHash, stableHash);
  assert.deepEqual(prior.searchShortLexical(agentId, ['画展']), []);
  prior.upsertEmbedding({ memoryId: event.id, model: 'v4', vector: [1, 0], contentHash: stableHash });
  prior.upsertEmbedding({ memoryId: age.id, model: 'v4', vector: [0, 1],
    contentHash: createHash('sha256').update('标题：二十八岁\n内容：林说自己二十八岁。\n检索标签：年龄 多大').digest('hex') });
  old.prepare("UPDATE memory_fts_rows SET lexical_text=lexical_text || '多大' WHERE memory_id=?").run(age.id);
  assert.ok(prior.searchShortLexical(agentId, ['多大']).some(hit => hit.id === age.id));
  old.prepare('DELETE FROM schema_migrations WHERE version=59').run();
  old.close();

  const database = closeAfterTests(openMemoryDatabase(filename));
  const repository = new MemoryRepository(database);
  assert.equal(databaseInfo(database).schemaVersion, SCHEMA_VERSION);
  assert.equal(database.prepare('SELECT version FROM schema_migrations WHERE version=59').get().version, 59);
  assert.deepEqual(repository.searchShortLexical(agentId, ['多大']), []);
  assert.ok(repository.searchShortLexical(agentId, ['年龄']).some(hit => hit.id === age.id));
  const tasks = repository.listMaintenanceTasks(agentId, { taskTypes: ['memory-embedding'] });
  assert.deepEqual(tasks.map(task => task.payload.memoryIds), [[age.id]]);
  assert.equal(tasks[0].status, 'pending');
  assert.equal(repository.listEmbeddings(agentId, 'v4').find(vector => vector.memory_id === event.id)?.content_hash, stableHash);
  assert.equal(repository.listEmbeddings(agentId, 'v4', { memoryIds: [utterance.id] })[0]?.content_hash, legacyUtteranceHash);
  assert.notEqual(prepareMemoryEmbeddingDocument(repository, utterance).contentHash, legacyUtteranceHash);
});

test('v52 relation migration preserves applied records and recovers scoped reasons and conditions', () => {
  const databasePath = path.join(temporaryDirectory('suzu-relations-v52-'), 'memory.db');
  const legacy = closeAfterTests(new DatabaseSync(databasePath));
  legacy.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT;');
  for (const migration of MIGRATIONS.filter(item => item.version <= 52)) {
    if (migration.apply) migration.apply(legacy); else legacy.exec(migration.sql);
    legacy.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(migration.version, migration.name, '2026-11-01T00:00:00Z');
  }
  legacy.exec(`PRAGMA foreign_keys=ON;
    CREATE VIRTUAL TABLE memory_fts USING fts5(memory_id UNINDEXED, agent_id UNINDEXED, title, content, tokenize='unicode61');
    INSERT INTO memory_meta VALUES ('search_tokenizer', 'unicode61');`);
  const prior = new MemoryRepository(legacy), agentId = 'shift-owner';
  const source = prior.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'schedule',
    content: 'Lin says night shifts disrupted practice, so she paused driving lessons for the two-month night-shift period.' });
  for (const [id, content] of [['shift', 'Lin works night shifts for two months.'], ['pause', 'Lin paused driving lessons.']]) {
    prior.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content });
    prior.linkSource(id, source.id);
  }
  const original = proposeMemoryRelation(prior, { agentId, relation: 'causes', fromMemoryId: 'shift', toMemoryId: 'pause',
    evidenceSourceIds: [source.id], rationale: 'Lin attributes the interruption to the shift schedule.' });
  const originalEdge = prior.getEdge(agentId, original.result_edge_id);
  legacy.close();
  const database = closeAfterTests(openMemoryDatabase(databasePath)), repository = new MemoryRepository(database);
  const { wasInserted, materialization, metadata: originalMetadata, metadata_json: _originalJson, ...storedOriginal } = original;
  const { metadata: upgradedMetadata, metadata_json: _upgradedJson, ...upgraded } = repository.getRelationProposal(agentId, original.id);
  assert.deepEqual(upgraded, storedOriginal);
  assert.deepEqual(upgradedMetadata, { ...originalMetadata,
    organizationInput: { ...originalMetadata.organizationInput, version: 2 },
    relationInput: { ...originalMetadata.relationInput, version: 2 },
    organizationInputV1: originalMetadata.organizationInput, relationInputV1: originalMetadata.relationInput });
  assert.deepEqual(repository.getEdge(agentId, original.result_edge_id), originalEdge);
  for (const relation of ['reason_for', 'condition_for']) {
    const input = { agentId, relation, fromMemoryId: 'shift', toMemoryId: 'pause', evidenceSourceIds: [source.id],
      rationale: 'Lin pauses lessons while night shifts require daytime sleep.', scope: 'The two-month night-shift period.' };
    const proposal = proposeMemoryRelation(repository, input);
    assert.equal(proposal.review_state, 'pending');
    assert.equal(repository.getEdge(agentId, proposal.result_edge_id).metadata.scope, input.scope);
    database.prepare('DELETE FROM memory_edges WHERE id=?').run(proposal.result_edge_id);
    const recovered = materializePendingMemoryRelationProposals(repository, { agentId });
    assert.deepEqual(recovered.materialized, [proposal.id]);
    assert.deepEqual(recovered.failed, []);
    const restored = repository.getRelationProposal(agentId, proposal.id);
    assert.equal(repository.getEdge(agentId, restored.result_edge_id).metadata.scope, input.scope);
    resolveMemoryRelationProposal(repository, { agentId, proposalId: proposal.id, action: 'dismiss' });
    assert.equal(proposeMemoryRelation(repository, { ...input, scope: 'Reworded period.' }).review_state, 'dismissed');
    assert.equal(repository.findEdge(input), null);
  }
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
});

test('restores saved event continuity edges with current evidence during upgrade', () => {
  const databasePath = path.join(temporaryDirectory('suzu-continuity-upgrade-'), 'memory.db');
  const old = closeAfterTests(openMemoryDatabase(databasePath));
  const repository = new MemoryRepository(old), agentId = 'shift-owner';
  const rationale = '两条原话描述的是同一件事。';
  const cases = [];
  for (const mode of ['overwritten', 'reviewed', 'lost-source']) {
    const fromMemoryId = `${mode}-reminder`, toMemoryId = `${mode}-found`;
    const pair = { agentId, fromMemoryId, toMemoryId, relation: 'same_thread' };
    const evidenceSourceIds = [];
    for (const [id, content] of [[toMemoryId, '在冰桶旁找到了钥匙。'], [fromMemoryId, '那串钥匙前一晚就落在冰桶旁。']]) {
      repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content });
      const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content });
      repository.linkSource(id, source.id);
      evidenceSourceIds.push(source.id);
    }
    const decision = { agentId, memoryId: fromMemoryId, contentHash: mode, candidateIds: [toMemoryId], rationale };
    if (mode === 'reviewed') {
      repository.bindEventContinuity({ ...decision, resolution: 'ambiguous' });
      const review = recordEventContinuityReview(repository, decision);
      resolveEventContinuityReview(repository, { agentId, taskId: review.id, action: 'accept', candidateMemoryId: toMemoryId });
    } else {
      repository.bindEventContinuity({ ...decision, resolution: 'matched', candidateId: toMemoryId,
        relation: 'same_thread', evidenceSourceIds });
    }
    const confirmed = repository.findEdge(pair);
    if (mode === 'reviewed') {
      old.prepare('DELETE FROM memory_edges WHERE id = ?').run(confirmed.id);
    } else {
      repository.upsertEdge({ ...pair, provenance: 'association-builder-v1',
        metadata: { canonicalKey: repository.getMemory(fromMemoryId).canonical_key } });
    }
    if (mode === 'lost-source') {
      old.prepare('DELETE FROM memory_sources WHERE memory_id = ? AND source_id = ?').run(toMemoryId, evidenceSourceIds[0]);
    }
    cases.push({ pair, expected: mode === 'lost-source' ? repository.findEdge(pair) : confirmed,
      origin: repository.getMemory(fromMemoryId) });
  }
  old.prepare('DELETE FROM schema_migrations WHERE name = ?').run('restore-event-continuity-evidence-edges');
  old.close();

  const upgraded = closeAfterTests(openMemoryDatabase(databasePath)), current = new MemoryRepository(upgraded);
  assert.equal(databaseInfo(upgraded).schemaVersion, SCHEMA_VERSION);
  for (const { pair, expected, origin } of cases) {
    const edge = current.findEdge(pair);
    assert.equal(edge.id, expected.id);
    assert.equal(edge.provenance, expected.provenance);
    assert.deepEqual(edge.metadata, expected.metadata);
    assert.deepEqual(current.getMemory(origin.id), origin);
  }
  assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
});

test('upgrade transfers unfinished event continuation once and preserves settled decisions', () => {
  const databasePath = path.join(temporaryDirectory('suzu-continuity-queue-'), 'memory.db');
  const old = closeAfterTests(openMemoryDatabase(databasePath)), agentId = 'owner';
  const repository = new MemoryRepository(old);
  for (const id of ['started', 'finished']) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id });
    repository.linkSource(id, repository.upsertSource({ agentId, externalId: id, sourceKind: 'conversation', content: id }).id);
  }
  repository.bindEventContinuity({ agentId, memoryId: 'started', resolution: 'new', rationale: '事项开始。' });
  const before = readOrganizationWorkInput(repository, agentId, ['finished']).hash;
  const legacy = repository.enqueueMaintenanceTask({ agentId, lane: 'semantic', taskType: 'event-continuity',
    payload: { memoryIds: ['started', 'finished'] } });
  repository.claimMaintenanceTasks({ agentId, lane: 'semantic', taskTypes: ['event-continuity'], maximumTasks: 1, workerId: 'legacy' });
  old.prepare('DELETE FROM schema_migrations WHERE version = 56').run();
  old.close();

  for (let open = 0; open < 2; open++) {
    const database = closeAfterTests(openMemoryDatabase(databasePath)), current = new MemoryRepository(database);
    const task = current.getMaintenanceTask(agentId, legacy.id);
    assert.equal(task.status, 'completed');
    assert.equal(task.result.transferredTo, 'structure-proposal');
    assert.deepEqual(current.listMaintenanceTasks(agentId, { taskTypes: ['structure-proposal'] }).map(row => row.payload.memoryIds), [['finished']]);
    assert.equal(current.getMemory('started').metadata.eventContinuity.resolution, 'new');
    assert.equal(current.getMemory('finished').metadata.eventContinuityRevision, 1);
    assert.notEqual(readOrganizationWorkInput(current, agentId, ['finished']).hash, before);
    database.close();
  }
});

test("creates a versioned SQLite memory database with Chinese search", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const info = databaseInfo(database);
  assert.equal(info.schemaVersion, SCHEMA_VERSION);
  assert.match(info.searchTokenizer, /^(trigram|unicode61)$/u);

  repository.upsertMemory({
    id: "museum",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    title: "科技馆",
    content: "周六一起去了上海科技馆，看了机器人展览。",
  });
  repository.upsertMemory({
    id: "breakfast",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    title: "早餐",
    content: "早上吃了面包。",
  });

  assert.equal(repository.search("agent-test", "科技馆")[0].id, "museum");
  assert.equal(
    repository.search("agent-test", "科技馆", { layers: ["episodic"] })[0].id,
    "museum",
  );
  assert.equal(repository.search("agent-test", "面")[0].id, "breakfast");
  database.close();
});

test("upgrades schema v32 by adding an empty maintenance queue without rewriting data", () => {
  const directory = temporaryDirectory("suzu-memory-v32-");
  const databasePath = path.join(directory, "memory.db");
  const legacy = closeAfterTests(new DatabaseSync(databasePath));
  legacy.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  for (const migration of MIGRATIONS.filter((item) => item.version <= 32)) {
    legacy.exec(migration.sql);
    legacy.prepare(`
      INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)
    `).run(migration.version, migration.name, "2026-08-04T00:00:00.000Z");
  }
  legacy.prepare(`
    INSERT INTO memory_meta (key, value) VALUES ('migration-sentinel', 'preserved')
  `).run();
  legacy.close();

  const migrated = closeAfterTests(openMemoryDatabase(databasePath));
  assert.equal(databaseInfo(migrated).schemaVersion, SCHEMA_VERSION);
  assert.equal(
    migrated.prepare("SELECT value FROM memory_meta WHERE key = 'migration-sentinel'").get().value,
    "preserved",
  );
  assert.equal(
    Number(migrated.prepare("SELECT COUNT(*) AS count FROM memory_maintenance_tasks").get().count),
    0,
  );
  migrated.close();
});

test("upgrades schema v33 and makes an interrupted legacy input batch recoverable", () => {
  const directory = temporaryDirectory("suzu-memory-v33-");
  const databasePath = path.join(directory, "memory.db");
  const legacy = closeAfterTests(new DatabaseSync(databasePath));
  legacy.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  for (const migration of MIGRATIONS.filter((item) => item.version <= 33)) {
    legacy.exec(migration.sql);
    legacy.prepare(`
      INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)
    `).run(migration.version, migration.name, "2026-08-04T00:00:00.000Z");
  }
  const legacyRepository = new MemoryRepository(legacy);
  const inserted = legacyRepository.appendInputEvent({
    agentId: "agent-test",
    externalId: "legacy-interrupted-event",
    protocolVersion: 1,
    eventType: "conversation.turn",
    actorRole: "user",
    actorKey: "user",
    worldId: "relationship",
    worldFrame: "relational",
    occurredAt: "2026-08-04T01:00:00.000Z",
    knownAt: "2026-08-04T01:00:00.000Z",
    recordedAt: "2026-08-04T01:00:00.000Z",
    content: { text: "旧版本在领取后被关闭。" },
  });
  legacy.prepare(`
    INSERT INTO memory_input_batches (
      id, agent_id, status, input_hash, event_count, event_ids_json,
      output_json, error_message, created_at, completed_at
    ) VALUES (?, ?, 'processing', ?, 1, ?, '{}', '', ?, NULL)
  `).run(
    "legacy-batch",
    "agent-test",
    "0".repeat(64),
    JSON.stringify([inserted.event.id]),
    "2026-08-04T01:00:00.000Z",
  );
  legacy.prepare(`
    UPDATE memory_input_events
    SET status = 'processing', batch_id = 'legacy-batch'
    WHERE id = ?
  `).run(inserted.event.id);
  legacy.close();

  const migrated = closeAfterTests(openMemoryDatabase(databasePath));
  const repository = new MemoryRepository(migrated);
  const claimed = repository.claimPendingInputEvents("agent-test", {
    workerId: "new-worker",
    createdAt: "2026-08-04T01:01:00.000Z",
  });
  assert.equal(databaseInfo(migrated).schemaVersion, SCHEMA_VERSION);
  assert.equal(repository.getInputBatch("agent-test", "legacy-batch").status, "failed");
  assert.equal(claimed.events.length, 1);
  assert.equal(claimed.batch.lease_owner, "new-worker");
  migrated.close();
});

test("upgrades schema v35 with recoverable consolidation leases and active event lifecycles", () => {
  const directory = temporaryDirectory("suzu-memory-v35-");
  const databasePath = path.join(directory, "memory.db");
  const legacy = closeAfterTests(new DatabaseSync(databasePath));
  legacy.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  for (const migration of MIGRATIONS.filter((item) => item.version <= 35)) {
    legacy.exec(migration.sql);
    legacy.prepare(`
      INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)
    `).run(migration.version, migration.name, "2026-08-04T00:00:00.000Z");
  }
  const legacyRepository = new MemoryRepository(legacy);
  legacy.prepare(`
    INSERT INTO memory_consolidation_runs (
      id, agent_id, policy_version, trigger_ids_json, candidate_ids_json,
      candidate_reasons_json, graph_edge_ids_json, input_hash, status,
      metadata_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, '[]', '{}', '[]', ?, 'running', '{}', ?, ?)
  `).run(
    "legacy-running-consolidation",
    "agent-test",
    "legacy-policy",
    JSON.stringify(["legacy-trigger"]),
    "1".repeat(64),
    "2026-08-04T01:00:00.000Z",
    "2026-08-04T01:00:00.000Z",
  );
  const legacyEvent = legacyRepository.appendInputEvent({
    agentId: "agent-test",
    externalId: "legacy-active-event",
    eventType: "conversation.turn",
    actorRole: "user",
    actorKey: "user",
    occurredAt: "2026-08-04T01:00:00.000Z",
    content: { text: "迁移前事件。" },
  });
  legacy.close();

  const migrated = closeAfterTests(openMemoryDatabase(databasePath));
  const repository = new MemoryRepository(migrated);
  assert.equal(databaseInfo(migrated).schemaVersion, SCHEMA_VERSION);
  const recovered = repository.listClaimableConsolidationRuns("agent-test", {
    now: "2026-08-04T01:01:00.000Z",
  });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].id, "legacy-running-consolidation");
  assert.equal(
    repository.getInputEvent("agent-test", legacyEvent.event.id).lifecycle,
    "active",
  );
  migrated.close();
});

test("keeps generated retrieval context versioned, searchable, and separate from memory truth", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const memory = repository.upsertMemory({
    id: "education-memory",
    agentId: "agent-test",
    kind: "fact",
    layer: "semantic",
    title: "矿大教育经历",
    content: "其实我上的是矿大",
    subjectRole: "user",
    subjectKey: "user",
    reality: "real",
  });
  assert.equal(repository.search("agent-test", "大学教育").length, 0);

  const sourceHash = memoryRetrievalContextSourceHash(memory);
  const stored = repository.upsertMemoryRetrievalContext({
    agentId: "agent-test",
    memoryId: memory.id,
    policyVersion: "retrieval-context-v1",
    sourceHash,
    contextText: "这条记忆回答用户的大学教育背景和就读学校。",
    queryTerms: ["大学教育", "大学读哪里", "就读学校"],
    provider: "fake",
    model: "fake-context-model",
    promptVersion: "retrieval-context-prompt-v1",
    proposalRequestId: "proposal-1",
    criticRequestId: "critic-1",
  });
  assert.equal(stored.wasInserted, true);
  assert.equal(repository.getMemory(memory.id).content, "其实我上的是矿大");
  assert.equal(repository.search("agent-test", "大学教育")[0].id, memory.id);
  assert.equal(repository.search("agent-test", "大学")[0].id, memory.id);
  assert.deepEqual(
    repository.getCurrentMemoryRetrievalContext(memory.id).queryTerms,
    ["大学教育", "大学读哪里", "就读学校"],
  );

  const replay = repository.upsertMemoryRetrievalContext({
    agentId: "agent-test",
    memoryId: memory.id,
    policyVersion: "retrieval-context-v1",
    sourceHash,
    contextText: "这条记忆回答用户的大学教育背景和就读学校。",
    queryTerms: ["大学教育", "大学读哪里", "就读学校"],
    promptVersion: "retrieval-context-prompt-v1",
  });
  assert.equal(replay.wasInserted, false);
  assert.throws(() => repository.upsertMemoryRetrievalContext({
    agentId: "agent-test",
    memoryId: memory.id,
    policyVersion: "retrieval-context-v1",
    sourceHash,
    contextText: "同一版本偷偷换成另一份检索上下文。",
    queryTerms: ["另一份"],
    promptVersion: "retrieval-context-prompt-v1",
  }), /policy version change/u);

  repository.editMemoryManually({
    agentId: "agent-test",
    memoryId: memory.id,
    patch: { content: "我明确报告自己曾就读于矿大。" },
    reason: "source changed",
  });
  assert.equal(repository.getCurrentMemoryRetrievalContext(memory.id), null);
  assert.equal(repository.search("agent-test", "大学教育").length, 0);
  assert.equal(repository.listMemoryRetrievalContexts({
    agentId: "agent-test",
    memoryId: memory.id,
  }).length, 1);
  database.close();
});

test("keeps event, known, and recorded time separate from actor and evidence roles", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const source = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: "message-1",
    occurredAt: "2026-07-01T02:00:00.000Z",
    knownAt: "2026-07-03T03:00:00.000Z",
    recordedAt: "2026-07-04T04:00:00.000Z",
    speaker: "User",
    content: "我七月一日去了科技馆。",
  });
  const memory = repository.upsertMemory({
    id: "tri-time-event",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "用户七月一日去了科技馆。",
    subjectRole: "user",
    subjectKey: "user",
    eventStart: "2026-07-01T02:00:00.000Z",
    knownAt: "2026-07-03T03:00:00.000Z",
    recordedAt: "2026-07-04T04:00:00.000Z",
    confidence: 0.72,
    actorRoles: [
      {
        role: "experiencer",
        actorRole: "user",
        actorKey: "user",
        confidence: 1,
        provenance: "test",
      },
      {
        role: "observer",
        actorRole: "agent",
        actorKey: "agent-test",
        confidence: 1,
        provenance: "test",
      },
    ],
  });
  repository.linkSource(memory.id, source.id, "evidence", {
    authority: "subject_firsthand",
    sourceTrust: 0.9,
    evidenceStrength: 0.85,
    provenance: "test",
  });

  const detail = repository.getMemoryDetail("agent-test", memory.id);
  assert.equal(detail.memory.event_start, "2026-07-01T02:00:00.000Z");
  assert.equal(detail.memory.known_at, "2026-07-03T03:00:00.000Z");
  assert.equal(detail.memory.recorded_at, "2026-07-04T04:00:00.000Z");
  assert.equal(detail.memory.confidence, 0.72);
  assert.equal(detail.sources[0].known_at, "2026-07-03T03:00:00.000Z");
  assert.equal(detail.sources[0].authority, "subject_firsthand");
  assert.equal(detail.sources[0].source_trust, 0.9);
  assert.equal(detail.sources[0].evidence_strength, 0.85);
  assert.deepEqual(
    detail.roles.map((role) => `${role.role}:${role.actor_role}:${role.actor_key}`).sort(),
    [
      "experiencer:user:user",
      "observer:agent:agent-test",
      "subject:user:user",
    ],
  );
  database.close();
});

test("keeps state discovery as an idempotent analysis request instead of a personality node", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const source = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: "preference-message-1",
    occurredAt: "2026-07-01T02:00:00.000Z",
    knownAt: "2026-07-01T02:00:00.000Z",
    recordedAt: "2026-07-01T02:01:00.000Z",
    speaker: "User",
    content: "我很喜欢解谜游戏。",
  });
  repository.upsertMemory({
    id: "preference-utterance-1",
    agentId: "agent-test",
    kind: "utterance",
    layer: "evidence",
    content: "我很喜欢解谜游戏。",
    subjectRole: "user",
    subjectKey: "user",
  });
  repository.linkSource("preference-utterance-1", source.id, "verbatim", {
    authority: "verbatim_record",
    sourceTrust: 1,
    evidenceStrength: 1,
  });
  const input = {
    agentId: "agent-test",
    batchId: "batch-1",
    candidateIndex: 0,
    stateFamily: "preference",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "preference.game.puzzle",
    targetLabel: "解谜游戏",
    representationLayer: "reported",
    evidenceMode: "explicit",
    memoryIds: ["preference-utterance-1"],
    sourceIds: [source.id],
    createdAt: "2026-07-01T02:02:00.000Z",
  };
  const first = repository.recordStateAnalysisRequest(input);
  const repeated = repository.recordStateAnalysisRequest({
    ...input,
    batchId: "batch-2",
    candidateIndex: 3,
  });
  assert.equal(first.wasInserted, true);
  assert.equal(repeated.wasInserted, false);
  assert.equal(repeated.id, first.id);
  database.prepare(`
    UPDATE memory_state_analysis_requests
    SET input_hash = '0000000000000000000000000000000000000000000000000000000000000000'
    WHERE id = ?
  `).run(first.id);
  const replayAfterMigration = repository.recordStateAnalysisRequest(input);
  assert.equal(replayAfterMigration.wasInserted, false);
  assert.equal(replayAfterMigration.id, first.id);
  assert.equal(first.status, "pending");
  assert.equal(first.representation_layer, "reported");
  assert.deepEqual(first.memoryIds, ["preference-utterance-1"]);
  assert.deepEqual(first.sourceIds, [source.id]);
  assert.equal(repository.listMemories("agent-test", { kinds: ["preference"] }).total, 0);
  assert.equal(repository.listStateAnalysisRequests("agent-test", {
    statuses: ["pending"],
  }).length, 1);
  assert.equal(repository.listStateAnalysisRequests("agent-test", {
    statuses: ["pending"],
    stateFamily: "preference",
    representationLayer: "reported",
    evidenceMode: "explicit",
  }).length, 1);
  assert.equal(repository.listStateAnalysisRequests("agent-test", {
    statuses: ["pending"],
    stateFamilies: ["preference", "goal"],
    representationLayer: "reported",
    evidenceMode: "explicit",
  }).length, 1);
  assert.equal(repository.listStateAnalysisRequests("agent-test", {
    statuses: ["pending"],
    representationLayer: "inferred",
  }).length, 0);
  const completed = repository.resolveStateAnalysisRequest({
    agentId: "agent-test",
    requestId: first.id,
    status: "completed",
    analysisBatchId: "analysis-batch-1",
    resolvedAt: "2026-07-01T02:03:00.000Z",
  });
  assert.equal(completed.status, "completed");
  assert.equal(completed.analysis_batch_id, "analysis-batch-1");
  assert.equal(repository.listStateAnalysisRequests("agent-test", {
    statuses: ["pending"],
  }).length, 0);
  database.close();
});

test("validates structured analysis targets and keeps them immutable", () => {
  const identityTarget = {
    identityField: "occupation",
    fieldCardinality: "multi_item",
  };
  assert.deepEqual(
    normalizeStateAnalysisTargetSpec("identity", identityTarget, { allowEmpty: false }),
    identityTarget,
  );
  assert.equal(isStateAnalysisTargetComplete("identity", identityTarget), true);
  assert.equal(isStateAnalysisTargetComplete("identity", {}), false);
  assert.equal(isStateAnalysisTargetComplete("preference", {}), true);
  assert.throws(
    () => normalizeStateAnalysisTargetSpec("identity", "occupation"),
    /targetSpec is invalid/u,
  );
  assert.throws(
    () => normalizeStateAnalysisTargetSpec("relationship", {
      counterpartRole: "agent",
      counterpartKey: "agent-test",
      counterpartLabel: "Agent",
      direction: "counterpart_to_holder",
    }),
    /targetSpec is invalid/u,
  );

  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const source = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: "identity-message-1",
    occurredAt: "2026-07-01T02:00:00.000Z",
    knownAt: "2026-07-01T02:00:00.000Z",
    recordedAt: "2026-07-01T02:01:00.000Z",
    speaker: "User",
    content: "我的职业是产品经理。",
  });
  repository.upsertMemory({
    id: "identity-utterance-1",
    agentId: "agent-test",
    kind: "utterance",
    layer: "evidence",
    content: "我的职业是产品经理。",
    subjectRole: "user",
    subjectKey: "user",
  });
  repository.linkSource("identity-utterance-1", source.id, "verbatim", {
    authority: "verbatim_record",
    sourceTrust: 1,
    evidenceStrength: 1,
  });
  const requestInput = {
    agentId: "agent-test",
    batchId: "identity-batch-1",
    candidateIndex: 0,
    stateFamily: "identity",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "identity.occupation.product-manager",
    targetLabel: "产品经理",
    targetSpec: identityTarget,
    representationLayer: "reported",
    evidenceMode: "explicit",
    memoryIds: ["identity-utterance-1"],
    sourceIds: [source.id],
    createdAt: "2026-07-01T02:02:00.000Z",
  };
  const request = repository.recordStateAnalysisRequest(requestInput);
  assert.deepEqual(request.targetSpec, identityTarget);
  assert.throws(
    () => repository.recordStateAnalysisRequest({
      ...requestInput,
      targetSpec: {
        identityField: "employer",
        fieldCardinality: "multi_item",
      },
    }),
    /candidate already exists with different contents/u,
  );
  database.close();
});

test("keeps reported and established current states in separate representation layers", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const common = {
    agentId: "agent-test",
    kind: "fact",
    layer: "semantic",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "capability:node-scripts",
    temporalState: "current",
    status: "active",
    stateFamily: "capability",
    statePhase: "active",
  };
  repository.upsertMemory({
    ...common,
    id: "reported-node-capability",
    content: "用户说自己会写 Node.js 脚本。",
    evidenceMode: "explicit",
    representationLayer: "reported",
    validFrom: "2026-07-01T08:00:00.000Z",
  });
  repository.upsertMemory({
    ...common,
    id: "established-node-capability",
    content: "多次直接表现支持用户能够编写 Node.js 脚本。",
    evidenceMode: "observed",
    representationLayer: "established",
    validFrom: "2026-07-02T08:00:00.000Z",
  });

  assert.equal(repository.getCurrentCanonicalMemory({
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "capability:node-scripts",
    representationLayer: "reported",
  }).id, "reported-node-capability");
  assert.equal(repository.getCurrentCanonicalMemory({
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "capability:node-scripts",
    representationLayer: "established",
  }).id, "established-node-capability");
  assert.deepEqual(repository.listCanonicalStateHistory({
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "capability:node-scripts",
    representationLayer: "reported",
  }).map((memory) => memory.id), ["reported-node-capability"]);
  assert.equal(repository.getMemory("reported-node-capability").representation_layer, "reported");
  assert.equal(repository.getMemory("reported-node-capability").state_family, "capability");
  assert.equal(repository.getMemory("reported-node-capability").state_phase, "active");
  assert.throws(() => repository.getCurrentCanonicalMemory({
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "capability:node-scripts",
    representationLayer: "guessed",
  }), /representationLayer is invalid/u);
  database.close();
});

test("stores state family and domain phase without guessing legacy or non-state meanings", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const event = repository.upsertMemory({
    id: "ordinary-event",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "用户今天去了科技馆。",
  });
  const legacyLikeFact = repository.upsertMemory({
    id: "legacy-like-fact",
    agentId: "agent-test",
    kind: "fact",
    layer: "semantic",
    content: "旧调用方没有提供状态家族。",
  });
  assert.equal(event.state_family, "not_applicable");
  assert.equal(event.state_phase, "not_applicable");
  assert.equal(legacyLikeFact.state_family, "unspecified");
  assert.equal(legacyLikeFact.state_phase, "unspecified");

  const common = {
    agentId: "agent-test",
    kind: "fact",
    layer: "semantic",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "shared-key",
    representationLayer: "established",
    temporalState: "current",
    status: "active",
  };
  repository.upsertMemory({
    ...common,
    id: "identity-state",
    content: "这是身份状态。",
    stateFamily: "identity",
    statePhase: "active",
  });
  repository.upsertMemory({
    ...common,
    id: "capability-state",
    content: "这是能力状态。",
    stateFamily: "capability",
    statePhase: "paused",
  });

  assert.equal(repository.getCurrentCanonicalMemory({
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "shared-key",
    representationLayer: "established",
    stateFamily: "identity",
  }).id, "identity-state");
  assert.equal(repository.getCurrentCanonicalMemory({
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "shared-key",
    representationLayer: "established",
    stateFamily: "capability",
  }).id, "capability-state");
  assert.deepEqual(repository.findCanonicalMemories({
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "shared-key",
    representationLayer: "established",
    stateFamily: "capability",
  }).map((memory) => memory.id), ["capability-state"]);
  assert.deepEqual(repository.listCanonicalStateHistory({
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "shared-key",
    representationLayer: "established",
    stateFamily: "identity",
  }).map((memory) => memory.id), ["identity-state"]);

  const edited = repository.editMemoryManually({
    agentId: "agent-test",
    memoryId: "capability-state",
    patch: { content: "人工修正了能力状态正文。" },
    actor: "human:test",
    reason: "验证状态契约保持不变",
  });
  assert.equal(edited.representation_layer, "established");
  assert.equal(edited.state_family, "capability");
  assert.equal(edited.state_phase, "paused");

  assert.throws(() => repository.upsertMemory({
    id: "invalid-event-state",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "普通事件不能伪装成人物状态。",
    stateFamily: "identity",
  }), /Non-state memory cannot carry stateFamily or statePhase/u);
  assert.throws(() => repository.upsertMemory({
    id: "invalid-fact-state",
    agentId: "agent-test",
    kind: "fact",
    layer: "semantic",
    content: "状态节点不能标记为不适用。",
    stateFamily: "not_applicable",
  }), /Stateful memory cannot use a not_applicable stateFamily/u);
  assert.throws(() => repository.upsertMemory({
    id: "invalid-family-kind-pair",
    agentId: "agent-test",
    kind: "belief_state",
    layer: "semantic",
    content: "能力家族不能伪装成观念状态节点。",
    stateFamily: "capability",
    statePhase: "active",
  }), /Memory kind belief_state is not allowed for stateFamily capability/u);
  assert.throws(() => repository.getCurrentCanonicalMemory({
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "shared-key",
    stateFamily: "guessed",
  }), /stateFamily is invalid/u);
  database.close();
});

test("automatically applies evidence-backed causal relations before optional confirmation and revocation", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const causeSource = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: "cause-source",
    speaker: "User",
    content: "因为下起大雨，我决定取消出门。",
  });
  const effectSource = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: "effect-source",
    speaker: "User",
    content: "我把今天的出门计划取消了。",
  });
  const unrelatedSource = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: "unrelated-source",
    speaker: "User",
    content: "晚饭吃了面。",
  });
  repository.upsertMemory({
    id: "heavy-rain",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "当天突然下起大雨。",
    subjectRole: "world",
  });
  repository.upsertMemory({
    id: "cancel-outing",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "用户取消了当天的出门计划。",
    subjectRole: "user",
    subjectKey: "user",
  });
  repository.linkSource("heavy-rain", causeSource.id, "evidence");
  repository.linkSource("cancel-outing", effectSource.id, "evidence");

  assert.throws(() => proposeMemoryRelation(repository, {
    agentId: "agent-test",
    relation: "associated_with",
    fromMemoryId: "heavy-rain",
    toMemoryId: "cancel-outing",
    evidenceSourceIds: [causeSource.id, effectSource.id],
    rationale: "模型只看出相关性。",
  }), /explanatory relation/u);
  assert.throws(() => proposeMemoryRelation(repository, {
    agentId: "agent-test",
    relation: "causes",
    fromMemoryId: "heavy-rain",
    toMemoryId: "cancel-outing",
    evidenceSourceIds: [unrelatedSource.id],
    rationale: "无关原文不能充当因果证据。",
  }), /support at least one proposed endpoint/u);

  const proposal = proposeMemoryRelation(repository, {
    agentId: "agent-test",
    batchId: "relation-batch-1",
    relation: "causes",
    fromMemoryId: "heavy-rain",
    toMemoryId: "cancel-outing",
    evidenceSourceIds: [causeSource.id, effectSource.id],
    confidence: 0.83,
    rationale: "原话明确说明大雨是取消出门的原因。",
  });
  assert.equal(proposal.review_state, "pending");
  const appliedEdge = repository.findEdge({
    agentId: "agent-test",
    fromMemoryId: "heavy-rain",
    toMemoryId: "cancel-outing",
    relation: "causes",
  });
  assert.ok(appliedEdge, 'A validated causal proposal must apply without human review.');
  assert.equal(appliedEdge.id, proposal.result_edge_id);
  assert.equal(proposal.resolved_by, '');
  assert.equal(proposal.resolved_at, null);
  assert.deepEqual(
    proposal.evidence.map((source) => source.endpointCoverage).sort(),
    ["from", "to"],
  );
  const duplicate = proposeMemoryRelation(repository, {
    agentId: "agent-test",
    batchId: "relation-batch-2",
    relation: "causes",
    fromMemoryId: "heavy-rain",
    toMemoryId: "cancel-outing",
    evidenceSourceIds: [effectSource.id, causeSource.id],
    confidence: 0.9,
    rationale: "相同端点与证据只是重复候选。",
  });
  assert.equal(duplicate.id, proposal.id);
  assert.equal(duplicate.wasInserted, false);

  const accepted = resolveMemoryRelationProposal(repository, {
    agentId: "agent-test",
    proposalId: proposal.id,
    action: "accept",
    resolvedBy: "human:test",
    note: "原文足以证明。",
  });
  assert.equal(accepted.proposal.review_state, "accepted");
  assert.equal(accepted.edge.relation, "causes");
  assert.deepEqual(accepted.edge, appliedEdge, 'Confirmation must not rewrite an already live edge.');
  assert.deepEqual(
    accepted.edge.metadata.evidenceSourceIds.sort(),
    [causeSource.id, effectSource.id].sort(),
  );
  const revoked = revokeMemoryRelationProposal(repository, {
    agentId: "agent-test",
    proposalId: proposal.id,
    revokedBy: "human:test",
    note: "撤销误接受。",
  });
  assert.equal(revoked.review_state, "revoked");
  assert.equal(repository.getEdge("agent-test", accepted.edge.id), null);
  database.close();
});

test("rejects cross-Agent evidence and rolls back failed application or confirmation atomically", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const source = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: "shared-causal-statement",
    content: "因为闹钟没响，所以用户迟到了。",
  });
  const foreignSource = repository.upsertSource({
    agentId: "agent-foreign",
    sourceKind: "conversation",
    externalId: "foreign-causal-statement",
    content: "另一个 Agent 的原始信息。",
  });
  for (const [id, content] of [
    ["alarm-failed", "闹钟没有响。"],
    ["arrived-late", "用户迟到了。"],
  ]) {
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content,
      subjectRole: id === "alarm-failed" ? "world" : "user",
      subjectKey: id === "alarm-failed" ? "" : "user",
    });
    repository.linkSource(id, source.id, "evidence");
  }
  repository.upsertMemory({
    id: "foreign-effect",
    agentId: "agent-foreign",
    kind: "event",
    layer: "episodic",
    content: "另一个 Agent 的事件。",
  });
  repository.linkSource("foreign-effect", foreignSource.id, "evidence");
  assert.throws(() => proposeMemoryRelation(repository, {
    agentId: "agent-test",
    relation: "causes",
    fromMemoryId: "alarm-failed",
    toMemoryId: "foreign-effect",
    evidenceSourceIds: [source.id, foreignSource.id],
    rationale: "不能跨 Agent 连图。",
  }), /same Agent/u);

  const candidate = {
    agentId: "agent-test",
    relation: "causes",
    fromMemoryId: "alarm-failed",
    toMemoryId: "arrived-late",
    evidenceSourceIds: [source.id],
    rationale: "同一条原话直接表达了原因与结果。",
  };
  const originalApply = repository.setPendingRelationProposalResult.bind(repository);
  repository.setPendingRelationProposalResult = () => { throw new Error('simulated application failure'); };
  assert.throws(() => proposeMemoryRelation(repository, candidate), /simulated application failure/);
  assert.equal(repository.listRelationProposals('agent-test').length, 0);
  assert.equal(repository.findEdge(candidate), null);
  repository.setPendingRelationProposalResult = originalApply;
  const proposal = proposeMemoryRelation(repository, candidate);
  const appliedEdge = repository.getEdge('agent-test', proposal.result_edge_id);
  const originalResolve = repository.resolveRelationProposal.bind(repository);
  repository.resolveRelationProposal = () => {
    throw new Error("simulated relation resolution failure");
  };
  assert.throws(() => resolveMemoryRelationProposal(repository, {
    agentId: "agent-test",
    proposalId: proposal.id,
    action: "accept",
  }), /simulated relation resolution failure/u);
  repository.resolveRelationProposal = originalResolve;
  assert.equal(repository.getRelationProposal("agent-test", proposal.id).review_state, "pending");
  assert.deepEqual(repository.findEdge({
    agentId: "agent-test",
    fromMemoryId: "alarm-failed",
    toMemoryId: "arrived-late",
    relation: "causes",
  }), appliedEdge, 'Failed confirmation must preserve the automatically applied result.');
  database.close();
});

test("refuses to accept a causal relation after its reviewed source becomes inactive", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const source = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: "causal-source-later-retracted",
    content: "因为停电，所以计划取消了。",
  });
  for (const [id, content] of [
    ["power-outage", "发生了停电。"],
    ["plan-cancelled", "计划被取消。"],
  ]) {
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content,
      subjectRole: "world",
    });
    repository.linkSource(id, source.id, "evidence");
  }
  const proposal = proposeMemoryRelation(repository, {
    agentId: "agent-test",
    relation: "causes",
    fromMemoryId: "power-outage",
    toMemoryId: "plan-cancelled",
    evidenceSourceIds: [source.id],
    rationale: "原话明确给出原因与结果。",
  });
  database.prepare(`
    UPDATE source_records SET lifecycle = 'retracted', invalidated_at = ? WHERE id = ?
  `).run("2026-08-05T10:00:00.000Z", source.id);
  assert.throws(() => resolveMemoryRelationProposal(repository, {
    agentId: "agent-test",
    proposalId: proposal.id,
    action: "accept",
  }), { code: 'MEMORY_ORGANIZATION_INPUT_CHANGED' });
  assert.equal(repository.getRelationProposal("agent-test", proposal.id).review_state, "pending");
  database.close();
});

test('organization invalidation rolls back atomically, retires dependent proposals and preserves human-owned results', t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'cause', content: 'Because A, B and C. Because D, E.' });
  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id });
    repository.linkSource(id, source.id);
  }
  const propose = (fromMemoryId, toMemoryId) => proposeMemoryRelation(repository, { agentId, relation: 'causes',
    fromMemoryId, toMemoryId, evidenceSourceIds: [source.id], rationale: source.content });
  const owned = propose('a', 'b'), human = propose('a', 'c'), unrelated = propose('d', 'e'), pending = propose('a', 'e');
  const accept = proposal => resolveMemoryRelationProposal(repository, { agentId, proposalId: proposal.id, action: 'accept' });
  const ownedEdge = accept(owned).edge, humanEdge = accept(human).edge, unrelatedEdge = accept(unrelated).edge;
  repository.upsertEdge({ agentId, fromMemoryId: 'a', toMemoryId: 'c', relation: 'causes', provenance: 'human', weight: 0.8 });
  const humanVersion = repository.getEdge(agentId, humanEdge.id);
  const structure = proposeMemoryStructure(repository, { agentId, operation: 'create', kind: 'topic',
    memberIds: ['a', 'b'], content: 'A and B are related.' });
  const original = repository.getMemory('a');
  const revoke = repository.revokeRelationProposal.bind(repository);
  repository.revokeRelationProposal = () => { throw new Error('Simulated storage failure.'); };
  assert.throws(() => repository.editMemoryManually({ agentId, memoryId: 'a', patch: { content: 'Corrected A.' } }), /Simulated storage failure/);
  assert.deepEqual(repository.getMemory('a'), original);
  assert.equal(repository.getStructureProposal(agentId, structure.id).review_state, 'pending');
  assert.equal(repository.getMemory(structure.result_memory_id).status, 'active');
  repository.revokeRelationProposal = revoke;
  repository.editMemoryManually({ agentId, memoryId: 'a', patch: { content: 'Corrected A.' } });
  assert.equal(repository.getRelationProposal(agentId, pending.id).review_state, 'dismissed');
  assert.equal(repository.getRelationProposal(agentId, owned.id).review_state, 'revoked');
  assert.equal(repository.getEdge(agentId, ownedEdge.id), null);
  assert.deepEqual(repository.getEdge(agentId, humanEdge.id), humanVersion);
  assert.deepEqual(repository.getEdge(agentId, unrelatedEdge.id), unrelatedEdge);
  assert.equal(repository.getStructureProposal(agentId, structure.id).review_state, 'dismissed');
  assert.equal(repository.getMemory(structure.result_memory_id).status, 'deleted');
  repository.editMemoryManually({ agentId, memoryId: 'a', patch: { content: 'a' } });
  const restored = propose('a', 'e');
  assert.notEqual(restored.id, pending.id, 'Returning to old text must not resurrect a dismissed proposal.');
  assert.equal(accept(restored).status, 'accepted');
});

for (const manuallyEdited of [false, true]) test(`withdrawing a structure creation preserves independent work, manual edit ${manuallyEdited}`, t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  for (const [id, content] of [['old-a', 'First pottery class.'], ['old-b', 'An order of clay.'], ['new-c', 'The museum accepted the sculpture.']]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: content, content });
  }
  const proposal = proposeMemoryStructure(repository, { agentId, kind: 'topic', title: 'Pottery', content: 'Pottery classes and supplies.',
    memberIds: ['old-a', 'old-b'], confidence: 0.9 });
  const topicId = proposal.result_memory_id;
  const manual = 'An independently rewritten note on the museum display.';
  if (manuallyEdited) repository.editMemoryManually({ agentId, memoryId: topicId, patch: { content: manual } });
  const independent = repository.linkMemoryToTopic({ agentId, topicId, memoryId: 'new-c', provenance: 'human' });
  repository.editMemoryManually({ agentId, memoryId: 'old-a', patch: { content: 'Corrected class time.' } });

  const topic = repository.getMemory(topicId);
  assert.equal(topic.status, 'active');
  assert.equal(topic.content, manuallyEdited ? manual : repository.getMemory('new-c').content);
  assert.equal(repository.getStructureProposal(agentId, proposal.id).review_state, 'dismissed');
  const [member] = repository.listTopicMembers({ agentId, topicId });
  assert.equal(member.id, 'new-c');
  assert.deepEqual(member.membership, independent);
  assert.equal(repository.listTopicMembers({ agentId, topicId }).length, 1);
});

test('startup recovers unapplied structures past already-applied pending rows', t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  for (const id of ['a', 'b', 'c', 'd']) repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id });
  const saved = proposeMemoryStructure(repository, { agentId, kind: 'topic', title: 'Kiln', content: 'Kiln lessons.',
    memberIds: ['c', 'd'], createdAt: '2026-10-01T09:00:00.000Z' });
  // Preserve the valid proposal and its input, as an older library did before
  // automatic application. Use the ordinary startup recovery on the saved row.
  repository.removeStructureProposalMemberships({ agentId, proposalId: saved.id });
  database.prepare('UPDATE memory_structure_proposals SET result_memory_id=NULL WHERE id=?').run(saved.id);
  repository.setMemoryDeleted({ agentId, memoryId: saved.result_memory_id });
  const proposal = proposeMemoryStructure(repository, { agentId, kind: 'topic', title: 'Pottery', content: 'A series of pottery classes.',
    memberIds: ['a', 'b'], confidence: 0.9, createdAt: '2026-10-02T09:00:00.000Z' });
  database.prepare("UPDATE memory_structure_proposals SET metadata_json=json_remove(metadata_json, '$.organizationInput') WHERE id=?")
    .run(proposal.id);
  const before = repository.getMemory(proposal.result_memory_id);
  const recovery = materializePendingMemoryStructureProposals(repository, { agentId, limit: 1 });
  assert.deepEqual(recovery.failed, []);
  assert.deepEqual(recovery.materialized.map(item => item.proposal.id), [saved.id]);
  assert.equal(recovery.materialized[0].proposal.review_state, 'pending');
  assert.deepEqual(materializePendingMemoryStructureProposals(repository, { agentId, limit: 1 }).materialized, []);
  const result = resolveMemoryStructureProposal(repository, { agentId, proposalId: proposal.id, action: 'accept' });
  assert.equal(result.status, 'accepted');
  assert.equal(result.memory.id, before.id);
  assert.equal(result.memory.content, before.content);
  assert.equal(result.memory.status, 'active');
  assert.deepEqual(result.members.map(member => member.id).sort(), ['a', 'b']);
});

test('organization source edits retire old reviews and legacy proposals require regeneration', t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const sourceInput = { agentId, sourceKind: 'conversation', externalId: 'cause', content: 'Because A, B.', recordedAt: '2026-10-01T00:00:00Z' };
  const source = repository.upsertSource(sourceInput);
  for (const id of ['a', 'b']) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id });
    repository.linkSource(id, source.id);
  }
  const propose = () => proposeMemoryRelation(repository, { agentId, relation: 'causes', fromMemoryId: 'a', toMemoryId: 'b',
    evidenceSourceIds: [source.id], rationale: source.content });
  const first = propose();
  repository.upsertSource({ ...sourceInput, content: 'A did not cause B.' });
  assert.equal(repository.getRelationProposal(agentId, first.id).review_state, 'dismissed');
  repository.upsertSource(sourceInput);
  const restored = propose();
  assert.notEqual(restored.id, first.id);
  database.prepare('DELETE FROM memory_edges WHERE id = ?').run(restored.result_edge_id);
  database.prepare("UPDATE memory_relation_proposals SET metadata_json = json_remove(metadata_json, '$.organizationInput', '$.relationInput') WHERE id = ?").run(restored.id);
  assert.throws(() => resolveMemoryRelationProposal(repository, { agentId, proposalId: restored.id, action: 'accept' }),
    { code: 'MEMORY_ORGANIZATION_INPUT_CHANGED' });
  assert.equal(repository.findEdge({ agentId, fromMemoryId: 'a', toMemoryId: 'b', relation: 'causes' }), null);
});

test('an owned legacy relation survives unrelated added evidence and releases a genuinely stale edge', t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'visit-cause',
    content: 'The museum closure made Lin cancel the visit.' });
  for (const id of ['cause', 'effect']) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id });
    repository.linkSource(id, source.id);
  }
  const candidate = { agentId, relation: 'causes', fromMemoryId: 'cause', toMemoryId: 'effect',
    evidenceSourceIds: [source.id], rationale: source.content };
  const first = proposeMemoryRelation(repository, candidate);
  database.prepare("UPDATE memory_relation_proposals SET metadata_json=json_remove(metadata_json,'$.relationInput') WHERE id=?").run(first.id);
  const extra = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'visit-reinforce', content: 'Lin confirmed the outing was cancelled.' });
  repository.linkSource('effect', extra.id, 'reported_state_reinforce');
  database.prepare("UPDATE memory_sources SET created_at='2099-01-01T00:00:00Z' WHERE memory_id='effect' AND source_id=?").run(extra.id);
  const retained = proposeMemoryRelation(repository, candidate);
  assert.equal(retained.id, first.id);
  assert.ok(retained.metadata.relationInput);
  assert.equal(repository.getEdge(agentId, first.result_edge_id).metadata.relationProposalId, first.id);

  // Reproduce a stored stale edge from writers that predate invalidation.
  database.prepare("UPDATE memory_nodes SET content='The spring visit, not the December visit' WHERE id='effect'").run();
  const refreshed = proposeMemoryRelation(repository, { ...candidate, rationale: 'The closure caused the spring cancellation.' });
  assert.notEqual(refreshed.id, first.id);
  assert.equal(repository.getRelationProposal(agentId, first.id).review_state, 'dismissed');
  assert.equal(repository.getEdge(agentId, refreshed.result_edge_id).metadata.relationProposalId, refreshed.id);
});

test('pending causal withdrawal is atomic, protects subsequent edits and survives duplicate analysis', t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'cause', content: 'Because A, B and C.' });
  const alternate = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'alternate', content: 'A caused B and C.' });
  for (const id of ['a', 'b', 'c']) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id });
    repository.linkSource(id, source.id);
    repository.linkSource(id, alternate.id);
  }
  const candidate = { agentId, relation: 'causes', fromMemoryId: 'a', toMemoryId: 'b',
    evidenceSourceIds: [source.id], rationale: source.content };
  const proposal = proposeMemoryRelation(repository, candidate);
  const edge = repository.getEdge(agentId, proposal.result_edge_id);
  database.exec(`CREATE TRIGGER fail_withdraw BEFORE UPDATE OF review_state ON memory_relation_proposals
    WHEN NEW.review_state = 'dismissed' BEGIN SELECT RAISE(ABORT, 'simulated withdrawal failure'); END;`);
  assert.throws(() => resolveMemoryRelationProposal(repository, { agentId, proposalId: proposal.id, action: 'dismiss' }),
    /simulated withdrawal failure/);
  assert.deepEqual(repository.getEdge(agentId, edge.id), edge);
  assert.equal(repository.getRelationProposal(agentId, proposal.id).review_state, 'pending');
  database.exec('DROP TRIGGER fail_withdraw');
  resolveMemoryRelationProposal(repository, { agentId, proposalId: proposal.id, action: 'dismiss' });
  assert.equal(repository.getEdge(agentId, edge.id), null);
  assert.equal(proposeMemoryRelation(repository, { ...candidate, rationale: 'Different wording, same evidence.' }).review_state, 'dismissed');
  assert.equal(proposeMemoryRelation(repository, { ...candidate, evidenceSourceIds: [alternate.id] }).review_state, 'dismissed');
  database.prepare("UPDATE memory_relation_proposals SET metadata_json = '{}' WHERE id = ?").run(proposal.id);
  assert.equal(proposeMemoryRelation(repository, candidate).review_state, 'dismissed', 'Legacy withdrawals cannot be silently resurrected.');
  const other = proposeMemoryRelation(repository, { ...candidate, toMemoryId: 'c' });
  repository.upsertEdge({ ...candidate, toMemoryId: 'c', provenance: 'human', weight: 0.99 });
  const human = repository.getEdge(agentId, other.result_edge_id);
  assert.throws(() => revokeMemoryRelationProposal(repository, { agentId, proposalId: other.id }), /has changed/);
  resolveMemoryRelationProposal(repository, { agentId, proposalId: other.id, action: 'dismiss' });
  assert.deepEqual(repository.getEdge(agentId, human.id), human);
  const third = proposeMemoryRelation(repository, { ...candidate, fromMemoryId: 'b', toMemoryId: 'c' });
  const owned = repository.getEdge(agentId, third.result_edge_id);
  const edgeInput = { agentId, fromMemoryId: 'b', toMemoryId: 'c', relation: 'causes',
    provenance: owned.provenance, metadata: owned.metadata, confidence: owned.confidence };
  repository.upsertEdge({ ...edgeInput, weight: 0.95 });
  repository.upsertEdge({ ...edgeInput, weight: owned.weight });
  assert.notEqual(repository.getEdge(agentId, owned.id).updated_at, owned.updated_at,
    'An edit/restore cycle must keep a distinct edge version even within one millisecond.');
  assert.throws(() => revokeMemoryRelationProposal(repository, { agentId, proposalId: third.id }), /has changed/);
});

test('relation recovery passes failed pages, reuses unchanged legacy evidence and queues changed or unverifiable input', t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  function seed(id, { legacy = false, checkpoint = true, changed = false } = {}) {
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content: 'Because A, B.' });
    const memoryIds = [`${id}-a`, `${id}-b`];
    for (const memoryId of memoryIds) {
      repository.upsertMemory({ id: memoryId, agentId, kind: 'event', layer: 'episodic', content: memoryId });
      repository.linkSource(memoryId, source.id);
    }
    const proposal = proposeMemoryRelation(repository, { id, agentId, relation: 'causes', fromMemoryId: memoryIds[0],
      toMemoryId: memoryIds[1], evidenceSourceIds: [source.id], rationale: source.content });
    database.prepare('DELETE FROM memory_edges WHERE id = ?').run(proposal.result_edge_id);
    if (legacy) database.prepare("UPDATE memory_relation_proposals SET metadata_json = '{}' WHERE id = ?").run(id);
    if (legacy && checkpoint) {
      const run = repository.recordConsolidationRun({ id: `run-${id}`, agentId, policyVersion: 'legacy',
        triggerIds: memoryIds, inputHash: id, metadata: { organizationProgress: { parts: [{ relations: { proposed: [proposal] } }] } } });
      database.prepare("UPDATE memory_consolidation_runs SET relation_proposal_ids_json = ?, status = 'completed' WHERE id = ?")
        .run(JSON.stringify([id]), run.id);
    }
    if (changed) database.prepare('UPDATE source_records SET content = ? WHERE id = ?').run('Correction: A did not cause B.', source.id);
    return proposal;
  }
  const first = seed('a'), legacy = seed('b', { legacy: true });
  seed('c', { legacy: true, changed: true });
  seed('d', { legacy: true, checkpoint: false });
  const apply = repository.setPendingRelationProposalResult.bind(repository);
  repository.setPendingRelationProposalResult = input => {
    if (input.proposalId === first.id) throw new Error('simulated first-record failure');
    return apply(input);
  };
  const recovered = materializePendingMemoryRelationProposals(repository, { agentId, batchSize: 1 });
  assert.deepEqual(recovered.materialized, [legacy.id]);
  assert.deepEqual(recovered.requeued, ['c', 'd']);
  assert.deepEqual(recovered.failed.map(item => item.proposalId), [first.id]);
  assert.equal(repository.getRelationProposal(agentId, legacy.id).review_state, 'pending');
  assert.equal(repository.getRelationProposal(agentId, legacy.id).resolved_by, '');
  assert.ok(repository.getRelationProposal(agentId, legacy.id).result_edge_id);
  assert.equal(repository.findEdge({ agentId, fromMemoryId: 'c-a', toMemoryId: 'c-b', relation: 'causes' }), null);
  const tasks = database.prepare("SELECT * FROM memory_maintenance_tasks WHERE agent_id = ? AND task_type = 'structure-proposal'").all(agentId);
  assert.equal(tasks.length, 2);
  assert.ok(tasks.every(task => task.status === 'pending' && task.review_state !== 'pending'));
  repository.setPendingRelationProposalResult = apply;
  assert.deepEqual(materializePendingMemoryRelationProposals(repository, { agentId }).materialized, [first.id]);
  assert.deepEqual(materializePendingMemoryRelationProposals(repository, { agentId }).materialized, []);
  assert.equal(database.prepare("SELECT COUNT(*) n FROM memory_maintenance_tasks WHERE task_type = 'structure-proposal'").get().n, 2);
});

test('source retraction removes applied causality even when both endpoints retain other active evidence', t => {
  const database = openMemoryDatabase(':memory:'); t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const { event } = repository.appendInputEvent({ agentId, externalId: 'turn', eventType: 'conversation.turn', actorRole: 'user',
    actorKey: 'user', occurredAt: '2026-11-01T00:00:00Z', content: { text: 'Because A, B.' } });
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'turn', content: 'Because A, B.',
    metadata: { inputEventIds: [event.id] } });
  const independent = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'other', content: 'A and B happened independently.' });
  for (const id of ['a', 'b']) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id });
    for (const evidence of [source, independent]) repository.linkSource(id, evidence.id);
  }
  const proposal = proposeMemoryRelation(repository, { agentId, relation: 'causes', fromMemoryId: 'a', toMemoryId: 'b',
    evidenceSourceIds: [source.id], rationale: source.content });
  repository.reviseInputEvent({ agentId, targetExternalId: 'turn', action: 'retract' });
  assert.equal(repository.getMemory('a').status, 'active');
  assert.equal(repository.getMemory('b').status, 'active');
  assert.equal(repository.getEdge(agentId, proposal.result_edge_id), null);
  assert.equal(repository.getRelationProposal(agentId, proposal.id).review_state, 'dismissed');
});

test("stores retrieval traces and append-only feedback outside personality memories", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  repository.upsertMemory({
    id: "trace-memory",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "用户去了科技馆。",
  });
  const trace = repository.recordRetrievalTrace({
    id: "trace-test",
    agentId: "agent-test",
    queryText: "还记得科技馆吗",
    recallIntent: "event",
    chainMode: "none",
    resultStatus: "ready",
    retrievalMode: "lexical",
    seedIds: ["trace-memory"],
    selectedIds: ["trace-memory"],
    paths: [{ memoryId: "trace-memory", score: 1 }],
    matchedEntityIds: ["place-museum"],
    contextChars: 120,
    candidateCount: 1,
    vectorStatus: "not-run",
    metadata: { disclosureLevel: "event" },
    createdAt: "2026-08-01T01:00:00.000Z",
  });
  assert.equal(trace.query_text, "还记得科技馆吗");
  assert.equal(trace.query_hash.length, 64);
  assert.notEqual(trace.query_hash, trace.query_text);
  assert.deepEqual(trace.seedIds, ["trace-memory"]);
  assert.deepEqual(trace.selectedIds, ["trace-memory"]);
  assert.deepEqual(trace.matchedEntityIds, ["place-museum"]);
  assert.equal(trace.context_chars, 120);
  assert.equal(trace.metadata.disclosureLevel, "event");

  repository.recordRetrievalFeedback({
    id: "feedback-used",
    agentId: "agent-test",
    traceId: trace.id,
    signal: "used",
    targetMemoryIds: ["trace-memory"],
    createdAt: "2026-08-01T01:01:00.000Z",
  });
  repository.recordRetrievalFeedback({
    id: "feedback-corrected",
    agentId: "agent-test",
    traceId: trace.id,
    signal: "corrected",
    note: "用户指出事件主体不对。",
    createdAt: "2026-08-01T01:02:00.000Z",
  });
  assert.deepEqual(
    repository.listRetrievalFeedback("agent-test", trace.id)
      .map((value) => value.signal),
    ["used", "corrected"],
  );
  const memoryBeforeStats = repository.getMemoryDetail("agent-test", "trace-memory").memory;
  assert.deepEqual(repository.listMemoryRetrievalStats("agent-test", {
    memoryIds: ["trace-memory"],
  }), [{
    memoryId: "trace-memory",
    selectedCount: 1,
    seedCount: 1,
    lastSelectedAt: "2026-08-01T01:00:00.000Z",
    lastSeededAt: "2026-08-01T01:00:00.000Z",
    lastFeedbackAt: "2026-08-01T01:01:00.000Z",
    feedback: {
      used: 1,
      helpful: 0,
      irrelevant: 0,
      incorrect: 0,
      missed: 0,
      corrected: 0,
    },
  }]);
  assert.deepEqual(
    repository.getMemoryDetail("agent-test", "trace-memory").memory,
    memoryBeforeStats,
  );
  assert.deepEqual(repository.listMemoryRetrievalStats("other-agent", {
    memoryIds: ["trace-memory"],
  }), []);
  assert.deepEqual(repository.listMemoryRetrievalStats("agent-test", {
    memoryIds: ["trace-memory"],
    windowStart: "2026-08-01T01:00:00.000Z",
    windowEnd: "2026-08-01T01:00:30.000Z",
  })[0], {
    memoryId: "trace-memory",
    selectedCount: 1,
    seedCount: 1,
    lastSelectedAt: "2026-08-01T01:00:00.000Z",
    lastSeededAt: "2026-08-01T01:00:00.000Z",
    lastFeedbackAt: null,
    feedback: {
      used: 0,
      helpful: 0,
      irrelevant: 0,
      incorrect: 0,
      missed: 0,
      corrected: 0,
    },
  });
  assert.equal(repository.listMemoryRetrievalStats("agent-test", {
    memoryIds: ["trace-memory"],
    windowStart: "2026-08-02T00:00:00.000Z",
    windowEnd: "2026-08-03T00:00:00.000Z",
  })[0].selectedCount, 0);
  assert.throws(() => repository.listMemoryRetrievalStats("agent-test", {
    windowStart: "2026-08-03T00:00:00.000Z",
    windowEnd: "2026-08-02T00:00:00.000Z",
  }), /windowStart must be before windowEnd/u);
  assert.equal(repository.listRetrievalTraces("agent-test").length, 1);
  assert.equal(repository.listRetrievalTraces("other-agent").length, 0);
  assert.throws(() => repository.recordRetrievalFeedback({
    agentId: "other-agent",
    traceId: trace.id,
    signal: "used",
  }), /does not exist for this Agent/u);
  assert.throws(() => repository.recordRetrievalFeedback({
    agentId: "agent-test",
    traceId: trace.id,
    signal: "model-seemed-happy",
  }), /Unknown retrieval feedback signal/u);
  repository.upsertMemory({
    id: "foreign-feedback-memory",
    agentId: "other-agent",
    kind: "event",
    layer: "episodic",
    content: "其他 Agent 的事件。",
  });
  assert.throws(() => repository.recordRetrievalFeedback({
    agentId: "agent-test",
    traceId: trace.id,
    signal: "incorrect",
    targetMemoryIds: ["foreign-feedback-memory"],
  }), /same Agent/u);
  assert.equal(repository.listMemories("agent-test").total, 1);
  database.close();
});

test("binds one final response to one retrieval trace without pretending it was used", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  repository.upsertMemory({
    id: "usage-memory",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "用户去了科技馆。",
  });
  const trace = repository.recordRetrievalTrace({
    id: "usage-trace",
    agentId: "agent-test",
    queryText: "还记得科技馆吗",
    recallIntent: "event",
    resultStatus: "ready",
    seedIds: ["usage-memory"],
    selectedIds: ["usage-memory"],
    metadata: { runtimeSessionId: "session-test" },
    createdAt: "2026-08-01T01:00:00.000Z",
  });
  assert.equal(
    repository.findLatestUnboundRetrievalTrace("agent-test", "session-test").id,
    trace.id,
  );
  repository.setRetrievalSessionHead({
    agentId: "agent-test",
    sessionId: "session-test",
    traceId: trace.id,
  });
  assert.equal(repository.getRetrievalSessionHead("agent-test", "session-test").trace_id, trace.id);
  const request = repository.bindRetrievalUsageResponse({
    agentId: "agent-test",
    sessionId: "session-test",
    responseText: "记得，你去了科技馆。",
    metadata: { source: "agent-stop-hook" },
    createdAt: "2026-08-01T01:01:00.000Z",
  });
  assert.equal(request.wasInserted, true);
  assert.equal(request.status, "pending");
  assert.equal(request.response_hash.length, 64);
  assert.equal(repository.getRetrievalSessionHead("agent-test", "session-test"), null);
  assert.equal(repository.findLatestUnboundRetrievalTrace("agent-test", "session-test"), null);
  const replay = repository.recordRetrievalUsageRequest({
    agentId: "agent-test",
    traceId: trace.id,
    sessionId: "session-test",
    responseText: "记得，你去了科技馆。",
  });
  assert.equal(replay.wasInserted, false);
  assert.throws(() => repository.recordRetrievalUsageRequest({
    agentId: "agent-test",
    traceId: trace.id,
    sessionId: "session-test",
    responseText: "这是另一条回复。",
  }), /different response/u);
  const run = repository.recordRetrievalUsageAnalysisRun({
    agentId: "agent-test",
    requestId: request.id,
    traceId: trace.id,
    provider: "test",
    model: "test-model",
    promptVersion: "retrieval-usage-v1",
    schemaVersion: "retrieval-usage-v1",
    inputHash: request.response_hash,
    status: "completed",
    output: { analyses: [{ memoryId: "usage-memory", usage: "used" }] },
    usage: { input_tokens: 10, output_tokens: 4 },
  });
  assert.equal(run.status, "completed");
  const resolved = repository.resolveRetrievalUsageRequest({
    agentId: "agent-test",
    requestId: request.id,
    status: "completed",
    result: { usedMemoryIds: ["usage-memory"] },
    resolvedAt: "2026-08-01T01:02:00.000Z",
  });
  assert.equal(resolved.status, "completed");
  assert.deepEqual(resolved.result.usedMemoryIds, ["usage-memory"]);
  assert.equal(repository.listRetrievalFeedback("agent-test", trace.id).length, 0);
  database.close();
});

test("queues the next real user message as reward evidence without changing memory state", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  repository.upsertMemory({
    id: "reward-memory",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "用户高考前做过一道相似题。",
  });
  const trace = repository.recordRetrievalTrace({
    id: "reward-trace",
    agentId: "agent-test",
    queryText: "这道题怎么做",
    recallIntent: "problem-solving",
    resultStatus: "ready",
    selectedIds: ["reward-memory"],
    metadata: { runtimeSessionKey: "reward-session" },
  });
  repository.setRetrievalSessionHead({
    agentId: "agent-test",
    sessionId: "reward-session",
    traceId: trace.id,
  });
  const request = repository.bindRetrievalUsageResponse({
    agentId: "agent-test",
    sessionId: "reward-session",
    responseText: "你以前做过相似题，可以沿用那个方法。",
  });
  assert.equal(repository.getRewardSessionHead("agent-test", "reward-session").usage_request_id, request.id);
  const observation = repository.bindRewardObservation({
    agentId: "agent-test",
    sessionId: "reward-session",
    feedbackText: "真的做出来了，就是因为想起以前那道题。",
    observedAt: "2026-08-03T12:00:00.000Z",
  });
  assert.equal(observation.status, "pending");
  assert.equal(observation.trace_id, trace.id);
  assert.equal(observation.wasInserted, true);
  assert.equal(repository.getRewardSessionHead("agent-test", "reward-session"), null);
  const replay = repository.recordRewardObservation({
    agentId: "agent-test",
    usageRequestId: request.id,
    feedbackText: "真的做出来了，就是因为想起以前那道题。",
  });
  assert.equal(replay.wasInserted, false);
  assert.equal(repository.listRewardObservations("agent-test", { statuses: ["pending"] }).length, 1);
  assert.equal(repository.getMemory("reward-memory").importance, 0.5);
  database.close();
});

test("aggregates edge retrieval use without rewriting edges or crossing Agents", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const [id, content] of [
    ["edge-source", "用户去了科技馆。"],
    ["edge-target", "用户后来参观了航天展。"],
    ["edge-unused-target", "用户还看过一次天文展。"],
  ]) {
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content,
    });
  }
  repository.upsertEdge({
    id: "edge-used",
    agentId: "agent-test",
    fromMemoryId: "edge-source",
    toMemoryId: "edge-target",
    relation: "semantic",
    weight: 0.7,
    confidence: 0.8,
  });
  repository.upsertEdge({
    id: "edge-unused",
    agentId: "agent-test",
    fromMemoryId: "edge-source",
    toMemoryId: "edge-unused-target",
    relation: "semantic",
    weight: 0.4,
    confidence: 0.6,
  });
  const trace = repository.recordRetrievalTrace({
    id: "edge-trace",
    agentId: "agent-test",
    queryText: "还记得科技馆和航天展吗",
    resultStatus: "ready",
    seedIds: ["edge-source"],
    selectedIds: ["edge-source", "edge-target"],
    paths: [{
      memoryId: "edge-target",
      score: 0.8,
      edges: [{
        edgeId: "edge-used",
        relation: "semantic",
        fromMemoryId: "edge-source",
        toMemoryId: "edge-target",
        relationView: "associative",
      }],
    }],
    createdAt: "2026-08-01T02:00:00.000Z",
  });
  repository.recordRetrievalFeedback({
    id: "edge-feedback-helpful",
    agentId: "agent-test",
    traceId: trace.id,
    signal: "helpful",
    targetMemoryIds: ["edge-target"],
    createdAt: "2026-08-01T02:01:00.000Z",
  });
  repository.recordRetrievalFeedback({
    id: "edge-feedback-seed",
    agentId: "agent-test",
    traceId: trace.id,
    signal: "irrelevant",
    targetMemoryIds: ["edge-source"],
    createdAt: "2026-08-01T02:02:00.000Z",
  });
  const edgeBeforeStats = database.prepare(`
    SELECT * FROM memory_edges WHERE id = ?
  `).get("edge-used");
  assert.deepEqual(repository.listEdgeRetrievalStats("agent-test", {
    edgeIds: ["edge-used", "edge-unused"],
  }), [{
    edgeId: "edge-used",
    fromMemoryId: "edge-source",
    toMemoryId: "edge-target",
    relation: "semantic",
    traversedCount: 1,
    lastTraversedAt: "2026-08-01T02:00:00.000Z",
    lastFeedbackAt: "2026-08-01T02:01:00.000Z",
    feedback: {
      used: 0,
      helpful: 1,
      irrelevant: 0,
      incorrect: 0,
      missed: 0,
      corrected: 0,
    },
  }, {
    edgeId: "edge-unused",
    fromMemoryId: "edge-source",
    toMemoryId: "edge-unused-target",
    relation: "semantic",
    traversedCount: 0,
    lastTraversedAt: null,
    lastFeedbackAt: null,
    feedback: {
      used: 0,
      helpful: 0,
      irrelevant: 0,
      incorrect: 0,
      missed: 0,
      corrected: 0,
    },
  }]);
  assert.deepEqual(
    database.prepare(`SELECT * FROM memory_edges WHERE id = ?`).get("edge-used"),
    edgeBeforeStats,
  );
  assert.deepEqual(repository.listEdgeRetrievalStats("other-agent", {
    edgeIds: ["edge-used"],
  }), []);
  assert.deepEqual(repository.listEdgeRetrievalStatsByView("agent-test", {
    edgeIds: ["edge-used"],
    intentViews: ["associative"],
    windowStart: "2026-08-01T02:00:00.000Z",
    windowEnd: "2026-08-01T02:02:00.000Z",
  }), [{
    edgeId: "edge-used",
    fromMemoryId: "edge-source",
    toMemoryId: "edge-target",
    relation: "semantic",
    intentView: "associative",
    traversedCount: 1,
    lastTraversedAt: "2026-08-01T02:00:00.000Z",
    lastFeedbackAt: "2026-08-01T02:01:00.000Z",
    feedback: {
      used: 0,
      helpful: 1,
      irrelevant: 0,
      incorrect: 0,
      missed: 0,
      corrected: 0,
    },
  }]);
  const emptyViewWindow = repository.listEdgeRetrievalStatsByView("agent-test", {
    edgeIds: ["edge-used"],
    intentViews: ["associative"],
    windowStart: "2026-08-02T00:00:00.000Z",
    windowEnd: "2026-08-03T00:00:00.000Z",
  })[0];
  assert.equal(emptyViewWindow.traversedCount, 0);
  assert.equal(emptyViewWindow.feedback.helpful, 0);
  database.close();
});

test("records idempotent plasticity shadow runs without changing learned state", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  repository.upsertMemory({
    id: "shadow-source",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "用户去了科技馆。",
  });
  repository.upsertMemory({
    id: "shadow-target",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "用户后来参观航天展。",
  });
  repository.upsertEdge({
    id: "shadow-edge",
    agentId: "agent-test",
    fromMemoryId: "shadow-source",
    toMemoryId: "shadow-target",
    relation: "semantic",
  });
  const inputHash = createHash("sha256").update("shadow-input").digest("hex");
  const payload = {
    agentId: "agent-test",
    policyVersion: "shadow-policy-v1",
    observationWindowId: "2026-08-01-day",
    windowStart: "2026-08-01T00:00:00.000Z",
    windowEnd: "2026-08-02T00:00:00.000Z",
    inputHash,
    createdAt: "2026-08-02T00:05:00.000Z",
    changes: [{
      targetType: "memory",
      targetId: "shadow-target",
      learningTarget: "accessibility",
      evidenceClass: "confirmed-helpful",
      evidenceTier: "verified",
      candidateDirection: "increase",
      targetPolicyVersion: "memory-shadow-policy-v1",
      baseState: { exists: false, value: null },
      currentValue: 0.5,
      decayedValue: 0.49,
      positiveStep: 0.08,
      negativeStep: 0,
      proposedValue: 0.57,
      blocked: false,
      evidence: { feedback: { helpful: 1 } },
    }, {
      targetType: "edge",
      targetId: "shadow-edge",
      learningTarget: "relation-utility",
      intentView: "associative",
      evidenceClass: "use-confirmed",
      evidenceTier: "weak",
      candidateDirection: "increase",
      targetPolicyVersion: "edge-shadow-policy-v1",
      baseState: { exists: false, value: null },
      currentValue: 0.5,
      decayedValue: 0.49,
      positiveStep: 0.02,
      negativeStep: 0,
      proposedValue: 0.51,
      blocked: false,
      evidence: { feedback: { used: 1 } },
    }],
  };
  const first = repository.recordPlasticityShadowRun(payload);
  assert.equal(first.wasInserted, true);
  assert.equal(first.candidateCount, 2);
  assert.equal(first.changes.length, 2);
  assert.equal(first.changes[0].blocked, false);
  assert.equal(repository.getMemoryAccessibilityState("agent-test", "shadow-target"), null);
  assert.equal(repository.getEdgeRelationUtilityState(
    "agent-test",
    "shadow-edge",
    "associative",
  ), null);
  assert.equal(Number(database.prepare(`
    SELECT COUNT(*) AS count FROM memory_accessibility_state
  `).get().count), 0);
  assert.equal(Number(database.prepare(`
    SELECT COUNT(*) AS count FROM memory_edge_relation_utility_state
  `).get().count), 0);

  const replay = repository.recordPlasticityShadowRun(payload);
  assert.equal(replay.wasInserted, false);
  assert.equal(replay.id, first.id);
  assert.equal(repository.listPlasticityShadowRuns("agent-test").length, 1);
  assert.equal(repository.listPlasticityShadowRuns("other-agent").length, 0);
  assert.equal(repository.getPlasticityShadowRun("other-agent", first.id), null);
  assert.throws(() => repository.recordPlasticityShadowRun({
    ...payload,
    inputHash: createHash("sha256").update("different-input").digest("hex"),
  }), /already recorded with different input/u);
  assert.throws(() => repository.recordPlasticityShadowRun({
    ...payload,
    policyVersion: "shadow-policy-v2",
    observationWindowId: "foreign-target",
    changes: [{
      ...payload.changes[0],
      targetId: "missing-memory",
    }],
  }), /not owned by this Agent/u);
  assert.equal(repository.listPlasticityShadowRuns("agent-test").length, 1);
  database.close();
});

test("applies and rolls back an explicitly approved plasticity run atomically", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const [id, content] of [
    ["apply-source", "用户去了科技馆。"],
    ["apply-target", "用户后来参观航天展。"],
  ]) {
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content,
    });
  }
  repository.upsertEdge({
    id: "apply-edge",
    agentId: "agent-test",
    fromMemoryId: "apply-source",
    toMemoryId: "apply-target",
    relation: "semantic",
    weight: 0.73,
  });
  const inputHash = createHash("sha256").update("apply-input").digest("hex");
  const run = repository.recordPlasticityShadowRun({
    agentId: "agent-test",
    policyVersion: "memory:m1;edge:e1",
    observationWindowId: "apply-window",
    windowStart: "2026-08-01T00:00:00.000Z",
    windowEnd: "2026-08-02T00:00:00.000Z",
    inputHash,
    createdAt: "2026-08-02T00:05:00.000Z",
    changes: [{
      targetType: "memory",
      targetId: "apply-target",
      learningTarget: "accessibility",
      evidenceClass: "confirmed-helpful",
      evidenceTier: "verified",
      candidateDirection: "increase",
      targetPolicyVersion: "m1",
      baseState: { exists: false, value: null },
      currentValue: 0.5,
      decayedValue: 0.49,
      positiveStep: 0.08,
      negativeStep: 0,
      proposedValue: 0.57,
      blocked: false,
      evidence: { feedback: { helpful: 1 } },
    }, {
      targetType: "edge",
      targetId: "apply-edge",
      learningTarget: "relation-utility",
      intentView: "associative",
      evidenceClass: "use-confirmed",
      evidenceTier: "weak",
      candidateDirection: "increase",
      targetPolicyVersion: "e1",
      baseState: { exists: false, value: null },
      currentValue: 0.4,
      decayedValue: 0.39,
      positiveStep: 0.02,
      negativeStep: 0,
      proposedValue: 0.41,
      blocked: false,
      evidence: { feedback: { used: 1 } },
    }, {
      targetType: "memory",
      targetId: "apply-source",
      learningTarget: "manual-review",
      evidenceClass: "content-review-required",
      evidenceTier: "blocked",
      candidateDirection: "hold",
      targetPolicyVersion: "m1",
      baseState: { exists: false, value: null },
      currentValue: 0.5,
      decayedValue: 0.5,
      positiveStep: 0,
      negativeStep: 0,
      proposedValue: 0.5,
      blocked: true,
      blockReason: "content-review-required",
      evidence: { feedback: { corrected: 1 } },
    }],
  });
  assert.throws(() => repository.applyPlasticityShadowRun({
    agentId: "agent-test",
    runId: run.id,
    expectedInputHash: createHash("sha256").update("wrong").digest("hex"),
    actor: "human:test",
  }), /does not match/u);
  assert.throws(() => repository.applyPlasticityShadowRun({
    agentId: "agent-other",
    runId: run.id,
    expectedInputHash: inputHash,
    actor: "human:test",
  }), /does not exist for this Agent/u);

  const applied = repository.applyPlasticityShadowRun({
    agentId: "agent-test",
    runId: run.id,
    expectedInputHash: inputHash,
    actor: "human:test",
    reason: "固定评测通过后人工批准。",
    appliedAt: "2026-08-02T00:10:00.000Z",
  });
  assert.equal(applied.wasApplied, true);
  assert.equal(applied.status, "applied");
  assert.equal(applied.appliedCount, 2);
  assert.equal(applied.skippedCount, 1);
  assert.equal(applied.changes.length, 2);
  assert.equal(repository.getMemoryAccessibilityState(
    "agent-test",
    "apply-target",
  ).value, 0.57);
  assert.deepEqual(
    repository.listMemoryAccessibilityStates("agent-test", { policyVersions: ["m1"] })
      .map((state) => [state.memory_id, state.value]),
    [["apply-target", 0.57]],
  );
  assert.deepEqual(
    repository.listMemoryAccessibilityStates("agent-test", { policyVersions: ["other"] }),
    [],
  );
  assert.equal(repository.getEdgeRelationUtilityState(
    "agent-test",
    "apply-edge",
    "associative",
  ).value, 0.41);
  assert.equal(repository.getMemoryAccessibilityState(
    "agent-test",
    "apply-source",
  ), null);
  assert.equal(Number(database.prepare(`
    SELECT weight FROM memory_edges WHERE id = 'apply-edge'
  `).get().weight), 0.73);
  assert.equal(repository.getMemory("apply-target").content, "用户后来参观航天展。");
  const replay = repository.applyPlasticityShadowRun({
    agentId: "agent-test",
    runId: run.id,
    expectedInputHash: inputHash,
    actor: "human:test",
  });
  assert.equal(replay.wasApplied, false);
  assert.equal(replay.id, applied.id);

  assert.throws(() => repository.rollbackPlasticityApplication({
    agentId: "agent-test",
    applicationId: applied.id,
    actor: "human:test",
  }), /actor, and reason/u);
  const rolledBack = repository.rollbackPlasticityApplication({
    agentId: "agent-test",
    applicationId: applied.id,
    actor: "human:test",
    reason: "回滚验证。",
    rolledBackAt: "2026-08-02T00:20:00.000Z",
  });
  assert.equal(rolledBack.wasRolledBack, true);
  assert.equal(rolledBack.status, "rolled_back");
  assert.equal(repository.getMemoryAccessibilityState(
    "agent-test",
    "apply-target",
  ), null);
  assert.equal(repository.getEdgeRelationUtilityState(
    "agent-test",
    "apply-edge",
    "associative",
  ), null);
  assert.equal(repository.rollbackPlasticityApplication({
    agentId: "agent-test",
    applicationId: applied.id,
    actor: "human:test",
    reason: "重复回滚检查。",
  }).wasRolledBack, false);
  assert.throws(() => repository.applyPlasticityShadowRun({
    agentId: "agent-test",
    runId: run.id,
    expectedInputHash: inputHash,
    actor: "human:test",
  }), /cannot be silently reapplied/u);
  database.close();
});

test("rejects stale shadow state before applying any plasticity target", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  repository.upsertMemory({
    id: "stale-memory",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "用于验证影子快照冲突。",
  });
  const inputHash = createHash("sha256").update("stale-input").digest("hex");
  const run = repository.recordPlasticityShadowRun({
    agentId: "agent-test",
    policyVersion: "memory:m1;edge:e1",
    observationWindowId: "stale-window",
    windowStart: "2026-08-01T00:00:00.000Z",
    windowEnd: "2026-08-02T00:00:00.000Z",
    inputHash,
    createdAt: "2026-08-02T00:05:00.000Z",
    changes: [{
      targetType: "memory",
      targetId: "stale-memory",
      learningTarget: "accessibility",
      evidenceClass: "exposure-only",
      evidenceTier: "weak",
      candidateDirection: "increase",
      targetPolicyVersion: "m1",
      baseState: { exists: false, value: null },
      currentValue: 0.5,
      decayedValue: 0.49,
      positiveStep: 0.01,
      negativeStep: 0,
      proposedValue: 0.5,
      blocked: false,
      evidence: { exposureCount: 1 },
    }],
  });
  database.prepare(`
    INSERT INTO memory_accessibility_state (
      memory_id, agent_id, value, policy_version,
      last_observation_window_id, last_applied_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "stale-memory",
    "agent-test",
    0.8,
    "external-policy",
    "external-window",
    "2026-08-02T00:06:00.000Z",
    "2026-08-02T00:06:00.000Z",
    "2026-08-02T00:06:00.000Z",
  );
  assert.throws(() => repository.applyPlasticityShadowRun({
    agentId: "agent-test",
    runId: run.id,
    expectedInputHash: inputHash,
    actor: "human:test",
    appliedAt: "2026-08-02T00:10:00.000Z",
  }), /changed after shadow evaluation/u);
  assert.equal(repository.listPlasticityApplications("agent-test").length, 0);
  assert.equal(repository.getMemoryAccessibilityState(
    "agent-test",
    "stale-memory",
  ).value, 0.8);
  database.close();
});

test("rolls back plasticity only from the latest applied target state", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  repository.upsertMemory({
    id: "ordered-memory",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "用于验证按顺序回滚。",
  });
  const recordRun = ({
    windowId,
    policyVersion,
    inputText,
    windowStart,
    windowEnd,
    createdAt,
    baseState,
    currentValue,
    proposedValue,
  }) => {
    const inputHash = createHash("sha256").update(inputText).digest("hex");
    const run = repository.recordPlasticityShadowRun({
      agentId: "agent-test",
      policyVersion: `memory:${policyVersion};edge:e1`,
      observationWindowId: windowId,
      windowStart,
      windowEnd,
      inputHash,
      createdAt,
      changes: [{
        targetType: "memory",
        targetId: "ordered-memory",
        learningTarget: "accessibility",
        evidenceClass: "confirmed-helpful",
        evidenceTier: "verified",
        candidateDirection: "increase",
        targetPolicyVersion: policyVersion,
        baseState,
        currentValue,
        decayedValue: currentValue,
        positiveStep: Math.max(0, proposedValue - currentValue),
        negativeStep: 0,
        proposedValue,
        blocked: false,
        evidence: { feedback: { helpful: 1 } },
      }],
    });
    return { run, inputHash };
  };
  const first = recordRun({
    windowId: "ordered-window-1",
    policyVersion: "m1",
    inputText: "ordered-input-1",
    windowStart: "2026-08-01T00:00:00.000Z",
    windowEnd: "2026-08-02T00:00:00.000Z",
    createdAt: "2026-08-02T00:05:00.000Z",
    baseState: { exists: false, value: null },
    currentValue: 0.5,
    proposedValue: 0.6,
  });
  const firstApplication = repository.applyPlasticityShadowRun({
    agentId: "agent-test",
    runId: first.run.id,
    expectedInputHash: first.inputHash,
    actor: "human:test",
    appliedAt: "2026-08-02T00:10:00.000Z",
  });
  const firstState = repository.getMemoryAccessibilityState(
    "agent-test",
    "ordered-memory",
  );
  const second = recordRun({
    windowId: "ordered-window-2",
    policyVersion: "m2",
    inputText: "ordered-input-2",
    windowStart: "2026-08-02T00:00:00.000Z",
    windowEnd: "2026-08-03T00:00:00.000Z",
    createdAt: "2026-08-03T00:05:00.000Z",
    baseState: {
      exists: true,
      value: firstState.value,
      policyVersion: firstState.policy_version,
      observationWindowId: firstState.last_observation_window_id,
      appliedAt: firstState.last_applied_at,
    },
    currentValue: 0.6,
    proposedValue: 0.7,
  });
  const secondApplication = repository.applyPlasticityShadowRun({
    agentId: "agent-test",
    runId: second.run.id,
    expectedInputHash: second.inputHash,
    actor: "human:test",
    appliedAt: "2026-08-03T00:10:00.000Z",
  });
  assert.equal(repository.getMemoryAccessibilityState(
    "agent-test",
    "ordered-memory",
  ).value, 0.7);
  assert.throws(() => repository.rollbackPlasticityApplication({
    agentId: "agent-test",
    applicationId: firstApplication.id,
    actor: "human:test",
    reason: "不允许越过后续应用。",
    rolledBackAt: "2026-08-03T00:20:00.000Z",
  }), /later state/u);
  assert.equal(repository.rollbackPlasticityApplication({
    agentId: "agent-test",
    applicationId: secondApplication.id,
    actor: "human:test",
    reason: "先撤销最新窗口。",
    rolledBackAt: "2026-08-03T00:20:00.000Z",
  }).wasRolledBack, true);
  const restored = repository.getMemoryAccessibilityState("agent-test", "ordered-memory");
  assert.equal(restored.value, 0.6);
  assert.equal(restored.policy_version, "m1");
  assert.equal(restored.last_observation_window_id, "ordered-window-1");
  assert.equal(repository.rollbackPlasticityApplication({
    agentId: "agent-test",
    applicationId: firstApplication.id,
    actor: "human:test",
    reason: "再撤销上一窗口。",
    rolledBackAt: "2026-08-03T00:30:00.000Z",
  }).wasRolledBack, true);
  assert.equal(repository.getMemoryAccessibilityState(
    "agent-test",
    "ordered-memory",
  ), null);
  database.close();
});

test("keeps affective activation as a separate append-only human decision", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const memory = repository.upsertMemory({
    id: "reported-museum-happiness",
    agentId: "agent-test",
    kind: "belief_state",
    layer: "semantic",
    content: "用户报告想到科技馆会开心。",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:affective:science-museum:happy",
    evidenceMode: "explicit",
    representationLayer: "reported",
    stateFamily: "affective_association",
    statePhase: "active",
    temporalState: "current",
    validFrom: "2026-08-03T08:00:00.000Z",
    metadata: {
      reportedStateDraft: {
        affectiveClaim: {
          trigger: { role: "other", key: "place:science-museum", label: "科技馆" },
          emotion: { label: "开心", valence: "positive", intensity: "high" },
        },
      },
    },
  });
  const enabled = repository.recordAffectiveActivationDecision({
    agentId: "agent-test",
    memoryId: memory.id,
    enabled: true,
    policyVersion: "human-affective-v1",
    actor: "human:test",
    reason: "用户明确允许这条联结只影响联想顺序。",
    createdAt: "2026-08-03T09:00:00.000Z",
  });
  assert.equal(enabled.enabled, true);
  assert.equal(repository.listEnabledAffectiveActivations("agent-test", {
    policyVersions: ["human-affective-v1"],
    representationLayers: ["reported"],
    subjectRole: "user",
    subjectKey: "user",
  })[0].memory.id, memory.id);
  assert.deepEqual(repository.listEnabledAffectiveActivations("agent-test", {
    policyVersions: ["another-policy"],
    representationLayers: ["reported"],
  }), []);

  const disabled = repository.recordAffectiveActivationDecision({
    agentId: "agent-test",
    memoryId: memory.id,
    enabled: false,
    policyVersion: "human-affective-v1",
    actor: "human:test",
    reason: "用户撤销这条联结的激活权限。",
    createdAt: "2026-08-03T10:00:00.000Z",
  });
  assert.equal(disabled.enabled, false);
  assert.equal(repository.listAffectiveActivationDecisions("agent-test", {
    memoryId: memory.id,
  }).length, 2);
  assert.deepEqual(repository.listEnabledAffectiveActivations("agent-test", {
    policyVersions: ["human-affective-v1"],
    representationLayers: ["reported"],
  }), []);
  assert.throws(() => repository.recordAffectiveActivationDecision({
    agentId: "agent-test",
    memoryId: memory.id,
    enabled: true,
    policyVersion: "human-affective-v1",
    actor: "human:test",
    reason: "",
  }), /requires memory, enabled, policy, actor, and reason/u);
  database.close();
});

test("resolves entity aliases without merging ambiguous names", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const memory = repository.upsertMemory({
    id: "museum-visit",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "用户去了上海科技馆。",
  });
  const museum = repository.upsertEntity({
    agentId: "agent-test",
    kind: "place",
    canonicalName: "上海科技馆",
    aliases: ["科技馆", " Shanghai Science Museum "],
    metadata: { city: "上海" },
  });
  assert.equal(repository.findEntitiesByName({ agentId: 'agent-test', kind: 'place', name: '科技馆' })[0].id, museum.id);
  const resolved = repository.upsertEntity({ id: museum.id, agentId: 'agent-test', kind: 'place', canonicalName: '上海科技馆新馆' });
  assert.equal(resolved.id, museum.id);
  assert.ok(resolved.aliases.includes('上海科技馆'));
  const homonym = repository.upsertEntity({ agentId: 'agent-test', kind: 'place', canonicalName: '科技馆' });
  assert.notEqual(homonym.id, museum.id);
  assert.deepEqual(new Set(repository.findEntitiesByName({ agentId: 'agent-test', kind: 'place', name: '科技馆' }).map(entity => entity.id)), new Set([museum.id, homonym.id]));
  assert.throws(() => repository.findEntityByName({ agentId: 'agent-test', kind: 'place', name: '科技馆' }), /ambiguous/);
  assert.throws(() => repository.upsertEntity({ id: museum.id, agentId: 'agent-test', kind: 'person', canonicalName: '科技馆' }), /kind/);

  repository.linkMemoryEntity({
    memoryId: memory.id,
    entityId: museum.id,
    role: "location",
  });
  assert.equal(repository.getMemoryDetail("agent-test", memory.id).entities[0].id, museum.id);
  assert.equal(repository.getMemoryDetail("agent-test", memory.id).entities[0].link_role, "location");
  assert.equal(repository.listEntityMemories({
    agentId: "agent-test",
    entityId: museum.id,
  })[0].id, memory.id);

  const otherAgentEntity = repository.upsertEntity({
    agentId: "other-agent",
    kind: "place",
    canonicalName: "上海科技馆",
  });
  assert.notEqual(otherAgentEntity.id, museum.id);
  assert.throws(() => repository.linkMemoryEntity({
    memoryId: memory.id,
    entityId: otherAgentEntity.id,
  }), /same Agent/u);
  database.close();
});

test("migrates a schema v3 database without guessing missing identity", () => {
  const root = temporaryDirectory("suzu-memory-schema-v3-");
  const databasePath = path.join(root, "memory.db");
  const legacy = closeAfterTests(new DatabaseSync(databasePath));
  legacy.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  for (const migration of MIGRATIONS.filter((item) => item.version <= 3)) {
    legacy.exec(migration.sql);
    legacy.prepare(`
      INSERT INTO schema_migrations (version, name, applied_at)
      VALUES (?, ?, ?)
    `).run(migration.version, migration.name, "2026-07-31T00:00:00.000Z");
  }
  legacy.prepare(`
    INSERT INTO memory_nodes (
      id, agent_id, kind, layer, title, content,
      recorded_at, status, confidence, importance, perspective,
      metadata_json, created_at, updated_at,
      subject_role, subject_key, canonical_key, reality,
      evidence_mode, temporal_state, revision_action
    ) VALUES (?, ?, ?, ?, '', ?, ?, 'active', 1, 0.5, '', '{}', ?, ?, ?, ?, '', 'real', 'imported', 'historical', 'add')
  `).run(
    "legacy-user-fact",
    "agent-test",
    "event",
    "episodic",
    "用户去过科技馆。",
    "2026-07-04T04:00:00.000Z",
    "2026-07-04T04:00:00.000Z",
    "2026-07-04T04:00:00.000Z",
    "user",
    "user",
  );
  legacy.prepare(`
    INSERT INTO memory_nodes (
      id, agent_id, kind, layer, title, content,
      recorded_at, status, confidence, importance, perspective,
      metadata_json, created_at, updated_at,
      subject_role, subject_key, canonical_key, reality,
      evidence_mode, temporal_state, revision_action
    ) VALUES (?, ?, ?, ?, '', ?, ?, 'active', 1, 0.5, '', '{}', ?, ?, 'unknown', '', '', 'real', 'imported', 'historical', 'add')
  `).run(
    "legacy-unknown-event",
    "agent-test",
    "event",
    "episodic",
    "主体无法确定的旧事件。",
    "2026-07-05T04:00:00.000Z",
    "2026-07-05T04:00:00.000Z",
    "2026-07-05T04:00:00.000Z",
  );
  legacy.prepare(`
    INSERT INTO source_records (
      id, agent_id, source_kind, source_locator, external_id,
      occurred_at, recorded_at, speaker, content, content_hash,
      metadata_json, created_at
    ) VALUES (?, ?, 'conversation', '', ?, ?, ?, ?, ?, ?, '{}', ?)
  `).run(
    "legacy-source-user-utterance",
    "agent-test",
    "legacy-message-1",
    "2026-07-06T04:00:00.000Z",
    "2026-07-06T04:05:00.000Z",
    "User",
    "我刚刚去了科技馆。",
    "legacy-content-hash",
    "2026-07-06T04:05:00.000Z",
  );
  legacy.prepare(`
    INSERT INTO memory_nodes (
      id, agent_id, kind, layer, title, content,
      recorded_at, status, confidence, importance, perspective,
      metadata_json, created_at, updated_at,
      subject_role, subject_key, canonical_key, reality,
      evidence_mode, temporal_state, revision_action
    ) VALUES (?, ?, 'utterance', 'episodic', '', ?, ?, 'active', 1, 0.5, '', '{}', ?, ?, 'user', 'user', '', 'real', 'explicit', 'historical', 'add')
  `).run(
    "legacy-user-utterance",
    "agent-test",
    "我刚刚去了科技馆。",
    "2026-07-06T04:05:00.000Z",
    "2026-07-06T04:05:00.000Z",
    "2026-07-06T04:05:00.000Z",
  );
  legacy.prepare(`
    INSERT INTO memory_sources (memory_id, source_id, relation, created_at)
    VALUES (?, ?, 'verbatim', ?)
  `).run(
    "legacy-user-utterance",
    "legacy-source-user-utterance",
    "2026-07-06T04:05:00.000Z",
  );
  legacy.close();

  const migrated = closeAfterTests(openMemoryDatabase(databasePath));
  assert.equal(databaseInfo(migrated).schemaVersion, SCHEMA_VERSION);
  assert.equal(
    migrated.prepare("SELECT known_at FROM memory_nodes WHERE id = 'legacy-user-fact'").get().known_at,
    "2026-07-04T04:00:00.000Z",
  );
  assert.equal(
    Number(migrated.prepare(`
      SELECT COUNT(*) AS count FROM memory_actor_roles
      WHERE memory_id = 'legacy-user-fact' AND role = 'subject'
        AND actor_role = 'user' AND actor_key = 'user'
    `).get().count),
    1,
  );
  assert.equal(
    Number(migrated.prepare(`
      SELECT COUNT(*) AS count FROM memory_actor_roles
      WHERE memory_id = 'legacy-unknown-event'
    `).get().count),
    0,
  );
  assert.equal(
    migrated.prepare(`
      SELECT known_at FROM source_records
      WHERE id = 'legacy-source-user-utterance'
    `).get().known_at,
    "2026-07-06T04:00:00.000Z",
  );
  assert.equal(
    Number(migrated.prepare(`
      SELECT COUNT(*) AS count FROM memory_actor_roles
      WHERE memory_id = 'legacy-user-utterance' AND role = 'speaker'
        AND actor_role = 'user' AND actor_key = 'user'
    `).get().count),
    1,
  );
  const migratedEvidence = migrated.prepare(`
    SELECT authority, source_trust, evidence_strength
    FROM memory_sources
    WHERE memory_id = 'legacy-user-utterance'
      AND source_id = 'legacy-source-user-utterance'
      AND relation = 'verbatim'
  `).get();
  assert.equal(migratedEvidence.authority, "verbatim_record");
  assert.equal(migratedEvidence.source_trust, 1);
  assert.equal(migratedEvidence.evidence_strength, 1);
  migrated.close();
});

test("upgrades an existing schema v5 review queue without losing pending decisions", () => {
  const root = temporaryDirectory("suzu-memory-schema-v5-");
  const databasePath = path.join(root, "memory.db");
  const legacy = closeAfterTests(new DatabaseSync(databasePath));
  legacy.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  for (const migration of MIGRATIONS.filter((item) => item.version <= 5)) {
    legacy.exec(migration.sql);
    legacy.prepare(`
      INSERT INTO schema_migrations (version, name, applied_at)
      VALUES (?, ?, ?)
    `).run(migration.version, migration.name, "2026-08-01T00:00:00.000Z");
  }
  legacy.prepare(`
    INSERT INTO memory_ingestion_decisions (
      id, agent_id, batch_id, candidate_index, decision,
      result_status, review_state, reason_codes_json,
      candidate_json, source_refs_json, memory_id,
      created_at, updated_at
    ) VALUES (?, ?, ?, 0, 'review', 'review', 'pending', ?, ?, ?, NULL, ?, ?)
  `).run(
    "legacy-review",
    "agent-test",
    "legacy-batch",
    '["unknown-subject"]',
    '{"kind":"event"}',
    '["M0001"]',
    "2026-08-01T00:00:00.000Z",
    "2026-08-01T00:00:00.000Z",
  );
  legacy.close();

  const migrated = closeAfterTests(openMemoryDatabase(databasePath));
  assert.equal(databaseInfo(migrated).schemaVersion, SCHEMA_VERSION);
  const decision = new MemoryRepository(migrated)
    .getIngestionDecision("agent-test", "legacy-review");
  assert.equal(decision.review_state, "pending");
  assert.deepEqual(decision.reasonCodes, ["unknown-subject"]);
  assert.deepEqual(decision.sourceIds, []);
  assert.deepEqual(decision.resolvedCandidate, {});
  assert.equal(decision.resolved_at, null);
  migrated.close();
});

test("upgrades schema v10 shadow audits without treating incomplete legacy rows as applicable", () => {
  const root = temporaryDirectory("suzu-memory-schema-v10-");
  const databasePath = path.join(root, "memory.db");
  const legacy = closeAfterTests(new DatabaseSync(databasePath));
  legacy.exec("PRAGMA foreign_keys = ON");
  legacy.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  for (const migration of MIGRATIONS.filter((item) => item.version <= 10)) {
    legacy.exec(migration.sql);
    legacy.prepare(`
      INSERT INTO schema_migrations (version, name, applied_at)
      VALUES (?, ?, ?)
    `).run(migration.version, migration.name, "2026-08-02T00:00:00.000Z");
  }
  legacy.prepare(`
    INSERT INTO memory_nodes (
      id, agent_id, kind, layer, content, recorded_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "legacy-shadow-memory",
    "agent-test",
    "event",
    "episodic",
    "旧版影子候选。",
    "2026-08-01T00:00:00.000Z",
    "2026-08-01T00:00:00.000Z",
    "2026-08-01T00:00:00.000Z",
  );
  const inputHash = createHash("sha256").update("legacy-shadow-input").digest("hex");
  legacy.prepare(`
    INSERT INTO memory_plasticity_shadow_runs (
      id, agent_id, policy_version, observation_window_id,
      window_start, window_end, input_hash, candidate_count,
      metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, '{}', ?)
  `).run(
    "legacy-shadow-run",
    "agent-test",
    "legacy-combined-policy",
    "legacy-window",
    "2026-08-01T00:00:00.000Z",
    "2026-08-02T00:00:00.000Z",
    inputHash,
    "2026-08-02T00:05:00.000Z",
  );
  legacy.prepare(`
    INSERT INTO memory_plasticity_shadow_changes (
      id, run_id, agent_id, target_type, target_id, learning_target,
      intent_view, evidence_class, evidence_tier, candidate_direction,
      current_value, decayed_value, positive_step, negative_step,
      proposed_value, blocked, block_reason, evidence_json, created_at
    ) VALUES (?, ?, ?, 'memory', ?, 'accessibility', '', ?, ?, ?, ?, ?, ?, ?, ?, 0, '', '{}', ?)
  `).run(
    "legacy-shadow-change",
    "legacy-shadow-run",
    "agent-test",
    "legacy-shadow-memory",
    "exposure-only",
    "weak",
    "increase",
    0.5,
    0.49,
    0.01,
    0,
    0.5,
    "2026-08-02T00:05:00.000Z",
  );
  legacy.close();

  const migrated = closeAfterTests(openMemoryDatabase(databasePath));
  assert.equal(databaseInfo(migrated).schemaVersion, SCHEMA_VERSION);
  const repository = new MemoryRepository(migrated);
  const run = repository.getPlasticityShadowRun("agent-test", "legacy-shadow-run");
  assert.equal(run.changes[0].targetPolicyVersion, "");
  assert.equal(run.changes[0].baseState.exists, false);
  assert.throws(() => repository.applyPlasticityShadowRun({
    agentId: "agent-test",
    runId: run.id,
    expectedInputHash: inputHash,
    actor: "human:test",
    appliedAt: "2026-08-02T00:10:00.000Z",
  }), /no target policy version/u);
  assert.equal(repository.listPlasticityApplications("agent-test").length, 0);
  migrated.close();
});

test("upgrades schema v16 without guessing state families from legacy content", () => {
  const root = temporaryDirectory("suzu-memory-schema-v16-");
  const databasePath = path.join(root, "memory.db");
  const legacy = closeAfterTests(new DatabaseSync(databasePath));
  legacy.exec("PRAGMA foreign_keys = ON");
  legacy.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  for (const migration of MIGRATIONS.filter((item) => item.version <= 16)) {
    legacy.exec(migration.sql);
    legacy.prepare(`
      INSERT INTO schema_migrations (version, name, applied_at)
      VALUES (?, ?, ?)
    `).run(migration.version, migration.name, "2026-08-02T00:00:00.000Z");
  }
  const insertLegacyNode = legacy.prepare(`
    INSERT INTO memory_nodes (
      id, agent_id, kind, layer, content, recorded_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertLegacyNode.run(
    "legacy-event-with-preference-word",
    "agent-test",
    "event",
    "episodic",
    "用户说过自己喜欢围棋，但这仍然只是一条旧事件。",
    "2026-08-01T00:00:00.000Z",
    "2026-08-01T00:00:00.000Z",
    "2026-08-01T00:00:00.000Z",
  );
  insertLegacyNode.run(
    "legacy-stateful-fact",
    "agent-test",
    "fact",
    "semantic",
    "用户会写 Node.js 脚本。",
    "2026-08-01T00:00:00.000Z",
    "2026-08-01T00:00:00.000Z",
    "2026-08-01T00:00:00.000Z",
  );
  legacy.close();

  const migrated = closeAfterTests(openMemoryDatabase(databasePath));
  assert.equal(databaseInfo(migrated).schemaVersion, SCHEMA_VERSION);
  const repository = new MemoryRepository(migrated);
  const event = repository.getMemory("legacy-event-with-preference-word");
  const stateful = repository.getMemory("legacy-stateful-fact");
  assert.equal(event.state_family, "not_applicable");
  assert.equal(event.state_phase, "not_applicable");
  assert.equal(stateful.state_family, "unspecified");
  assert.equal(stateful.state_phase, "unspecified");
  migrated.close();
});

test("upgrades schema v18 with deterministic root scopes and preserves pending proposals", () => {
  const root = temporaryDirectory("suzu-memory-schema-v18-");
  const databasePath = path.join(root, "memory.db");
  const legacy = closeAfterTests(new DatabaseSync(databasePath));
  legacy.exec("PRAGMA foreign_keys = ON");
  legacy.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  for (const migration of MIGRATIONS.filter((item) => item.version <= 18)) {
    legacy.exec(migration.sql);
    legacy.prepare(`
      INSERT INTO schema_migrations (version, name, applied_at)
      VALUES (?, ?, ?)
    `).run(migration.version, migration.name, "2026-08-02T00:00:00.000Z");
  }
  const insertNode = legacy.prepare(`
    INSERT INTO memory_nodes (
      id, agent_id, kind, layer, content, recorded_at, created_at, updated_at,
      subject_role, subject_key, canonical_key, representation_layer,
      state_family, state_phase, temporal_state
    ) VALUES (?, 'agent-test', ?, ?, ?, '2026-08-02T00:00:00.000Z',
      '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z',
      ?, ?, ?, ?, ?, ?, ?)
  `);
  insertNode.run(
    "v18-event",
    "event",
    "episodic",
    "一条普通事件。",
    "user",
    "user",
    "",
    "unspecified",
    "not_applicable",
    "not_applicable",
    "historical",
  );
  insertNode.run(
    "v18-reported-belief",
    "belief_state",
    "semantic",
    "用户报告自己喜欢安静的雨天。",
    "user",
    "user",
    "user:belief:rain",
    "reported",
    "belief",
    "active",
    "current",
  );
  legacy.prepare(`
    INSERT INTO memory_reported_state_proposals (
      id, agent_id, state_family, subject_role, subject_key, canonical_key,
      action, previous_memory_id, proposed_kind, state_phase, temporal_state,
      draft_json, review_version, input_hash, proposal_hash, metadata_json,
      created_at, updated_at
    ) VALUES (
      'v18-pending', 'agent-test', 'belief', 'user', 'user', 'user:belief:rain',
      'reinforce', 'v18-reported-belief', 'belief_state', 'active', 'current',
      '{}', 'legacy-review-v1', 'legacy-input', 'legacy-proposal', '{}',
      '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z'
    )
  `).run();
  legacy.close();

  const migrated = closeAfterTests(openMemoryDatabase(databasePath));
  assert.equal(databaseInfo(migrated).schemaVersion, SCHEMA_VERSION);
  const repository = new MemoryRepository(migrated);
  assert.equal(repository.getMemory("v18-event").state_scope_key, "not_applicable");
  assert.equal(repository.getMemory("v18-reported-belief").state_scope_key, "root");
  const proposal = repository.getReportedStateProposal("agent-test", "v18-pending");
  assert.equal(proposal.targetScopeKey, "root");
  assert.equal(proposal.proposedScopeKey, "root");
  assert.equal(proposal.review_state, "pending");
  migrated.close();
});

test("expands a typed memory graph without crossing Agent boundaries", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const id of ["plan", "visit", "robots", "other-agent"]) {
    repository.upsertMemory({
      id,
      agentId: id === "other-agent" ? "agent-other" : "agent-test",
      kind: "event",
      layer: "episodic",
      content: `memory ${id}`,
    });
  }
  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "plan",
    toMemoryId: "visit",
    relation: "led_to",
    weight: 0.9,
  });
  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "visit",
    toMemoryId: "robots",
    relation: "about_same_topic",
    direction: "undirected",
    weight: 0.8,
  });

  const result = repository.expand("agent-test", ["plan"], {
    maxDepth: 2,
    maxNodes: 10,
  });
  assert.deepEqual(
    result.nodes.map((node) => node.id).sort(),
    ["plan", "robots", "visit"],
  );
  assert.equal(result.edges.length, 2);
  database.close();
});

test("builds semantic and directional timeline links between event memories", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const value of [
    {
      id: "museum-visit",
      content: "去了科技馆看机器人展。",
      eventDate: "2026-07-01",
      vector: [1, 0],
    },
    {
      id: "museum-followup",
      content: "后来继续聊科技馆里的机器人。",
      eventDate: "2026-07-05",
      vector: [0.98, 0.2],
    },
    {
      id: "unrelated-breakfast",
      content: "早餐吃了面包。",
      eventDate: "2026-07-06",
      vector: [0, 1],
    },
  ]) {
    repository.upsertMemory({
      id: value.id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content: value.content,
      eventDate: value.eventDate,
    });
    repository.upsertEmbedding({
      memoryId: value.id,
      model: "embedding-test",
      vector: value.vector,
    });
  }
  const first = rebuildAssociationGraph({ repository, agentId: "agent-test" });
  const second = rebuildAssociationGraph({ repository, agentId: "agent-test" });
  assert.equal(first.associationEdges, 1);
  assert.equal(first.timelineEdges, 1);
  assert.equal(second.totalEdges, first.totalEdges);
  assert.equal(
    Number(database.prepare(`
      SELECT COUNT(*) AS count FROM memory_edges
      WHERE relation = 'associated_with'
        AND (
          (from_memory_id = 'museum-visit' AND to_memory_id = 'museum-followup')
          OR
          (from_memory_id = 'museum-followup' AND to_memory_id = 'museum-visit')
        )
    `).get().count),
    1,
  );
  assert.equal(
    database.prepare(`
      SELECT to_memory_id FROM memory_edges
      WHERE from_memory_id = 'museum-visit' AND relation = 'timeline_next'
    `).get().to_memory_id,
    "museum-followup",
  );
  database.close();
});

test("connects memories through a shared entity without building a full clique", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const entity = repository.upsertEntity({
    agentId: "agent-test",
    kind: "place",
    canonicalName: "上海科技馆",
    aliases: ["科技馆"],
  });
  for (const [index, id] of ["museum-early", "museum-middle", "museum-late"].entries()) {
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content: `脱敏事件 ${index + 1}。`,
      recordedAt: `2026-07-0${index + 1}T08:00:00.000Z`,
    });
    repository.linkMemoryEntity({ memoryId: id, entityId: entity.id, role: "location" });
    if (index === 1) {
      repository.linkMemoryEntity({ memoryId: id, entityId: entity.id, role: "about" });
    }
  }
  const result = rebuildAssociationGraph({ repository, agentId: "agent-test" });
  assert.equal(result.entityEdges, 2);
  assert.equal(
    Number(database.prepare(`
      SELECT COUNT(*) AS count FROM memory_edges WHERE relation = 'shares_entity'
    `).get().count),
    2,
  );
  const edge = database.prepare(`
    SELECT * FROM memory_edges WHERE relation = 'shares_entity' ORDER BY id LIMIT 1
  `).get();
  const metadata = JSON.parse(edge.metadata_json);
  assert.equal(metadata.entities[0].entityId, entity.id);
  assert.equal(metadata.entities[0].canonicalName, "上海科技馆");
  database.close();
});

test("keeps automatic association edges within one world and prunes legacy crossings", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const sharedEntity = repository.upsertEntity({
    agentId: "agent-test",
    kind: "place",
    canonicalName: "科技馆",
  });
  for (const value of [
    {
      id: "physical-museum-event",
      worldId: "daily-life",
      worldFrame: "physical",
      eventDate: "2026-07-01",
    },
    {
      id: "fictional-museum-event",
      worldId: "novel-city",
      worldFrame: "fictional",
      eventDate: "2026-07-02",
    },
  ]) {
    repository.upsertMemory({
      id: value.id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content: "在科技馆看机器人展。",
      canonicalKey: "trip:science-museum",
      eventDate: value.eventDate,
      worldId: value.worldId,
      worldFrame: value.worldFrame,
    });
    repository.upsertEmbedding({
      memoryId: value.id,
      model: "embedding-test",
      vector: [1, 0],
    });
    repository.linkMemoryEntity({
      memoryId: value.id,
      entityId: sharedEntity.id,
      role: "location",
    });
  }

  const rebuilt = rebuildAssociationGraph({ repository, agentId: "agent-test" });
  assert.equal(rebuilt.totalEdges, 0);
  const crossingCount = () => Number(database.prepare(`
    SELECT COUNT(*) AS count
    FROM memory_edges
    WHERE provenance = 'association-builder-v1'
      AND (
        (from_memory_id = 'physical-museum-event' AND to_memory_id = 'fictional-museum-event')
        OR
        (from_memory_id = 'fictional-museum-event' AND to_memory_id = 'physical-museum-event')
      )
  `).get().count);
  assert.equal(crossingCount(), 0);

  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "physical-museum-event",
    toMemoryId: "fictional-museum-event",
    relation: "associated_with",
    direction: "undirected",
    weight: 0.9,
    confidence: 0.9,
    provenance: "association-builder-v1",
  });
  assert.equal(crossingCount(), 1);

  updateAssociationGraph({
    repository,
    agentId: "agent-test",
    memoryIds: ["physical-museum-event"],
  });
  assert.equal(crossingCount(), 0);
  database.close();
});

test("updates associations incrementally for a newly written event", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  repository.upsertMemory({
    id: "museum-before",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "去了科技馆看机器人展。",
    eventDate: "2026-07-01",
  });
  repository.upsertEmbedding({
    memoryId: "museum-before",
    model: "embedding-test",
    vector: [1, 0],
  });
  repository.upsertMemory({
    id: "museum-after",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "后来又聊起科技馆机器人展。",
    eventDate: "2026-07-03",
  });
  repository.upsertEmbedding({
    memoryId: "museum-after",
    model: "embedding-test",
    vector: [0.99, 0.1],
  });
  const result = updateAssociationGraph({
    repository,
    agentId: "agent-test",
    memoryIds: ["museum-after"],
  });
  assert.equal(result.memoriesConsidered, 1);
  assert.equal(result.associationEdges, 1);
  assert.equal(result.timelineEdges, 1);
  assert.equal(
    database.prepare(`
      SELECT to_memory_id FROM memory_edges
      WHERE from_memory_id = 'museum-before' AND relation = 'timeline_next'
    `).get().to_memory_id,
    "museum-after",
  );
  database.close();
});

test('incremental graph updates share entities with states but create semantic and timeline edges only between events', () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'association-test';
  for (const [id, kind, layer, eventDate] of [
    ['state', 'preference', 'semantic', '2026-10-21'],
    ['walk', 'event', 'episodic', '2026-10-21'],
    ['walk-later', 'event', 'episodic', '2026-10-22'],
  ]) {
    repository.upsertMemory({ id, agentId, kind, layer, content: 'The riverside trail is quiet.',
      eventDate, subjectRole: 'user', subjectKey: 'user' });
    repository.upsertEmbedding({ memoryId: id, model: 'fixture', vector: [1, 0], contentHash: id });
  }
  const entity = repository.upsertEntity({ agentId, kind: 'place', canonicalName: 'Riverside trail' });
  for (const memoryId of ['state', 'walk']) repository.linkMemoryEntity({ memoryId, entityId: entity.id });
  const edges = () => database.prepare(`
    SELECT from_memory_id, to_memory_id, relation FROM memory_edges WHERE agent_id = ?
    ORDER BY from_memory_id, to_memory_id, relation
  `).all(agentId).map(Object.values);
  updateAssociationGraph({ repository, agentId, memoryIds: ['state'] });
  assert.deepEqual(edges(), [['state', 'walk', 'shares_entity']]);
  updateAssociationGraph({ repository, agentId, memoryIds: ['state', 'walk'] });
  assert.deepEqual(edges(), [
    ['state', 'walk', 'shares_entity'],
    ['walk', 'walk-later', 'associated_with'],
    ['walk', 'walk-later', 'timeline_next'],
  ]);
});

test("keeps automatic threads event-only and makes incremental insertion match a rebuild", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const value of [
    { id: "thread-old", eventStart: "2026-07-01T08:00:00.000Z" },
    { id: "thread-new", eventStart: "2026-07-03T08:00:00.000Z" },
  ]) {
    repository.upsertMemory({
      id: value.id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content: `事件线程 ${value.id}`,
      canonicalKey: "trip:science-museum",
      eventStart: value.eventStart,
      recordedAt: value.id === "thread-old"
        ? "2026-07-20T08:00:00.000Z"
        : "2026-07-10T08:00:00.000Z",
    });
  }
  for (const value of [
    { id: "state-reported", representationLayer: "reported", validFrom: "2026-07-01T00:00:00.000Z" },
    { id: "state-inferred", representationLayer: "inferred", validFrom: "2026-07-02T00:00:00.000Z" },
  ]) {
    repository.upsertMemory({
      id: value.id,
      agentId: "agent-test",
      kind: "preference",
      layer: "semantic",
      content: `偏好状态 ${value.id}`,
      subjectRole: "user",
      subjectKey: "user:owner",
      canonicalKey: "preference:fish",
      representationLayer: value.representationLayer,
      stateFamily: "preference",
      statePhase: "active",
      temporalState: "current",
      validFrom: value.validFrom,
      eventStart: value.validFrom,
    });
  }

  rebuildAssociationGraph({ repository, agentId: "agent-test" });
  assert.deepEqual(database.prepare(`
    SELECT from_memory_id, to_memory_id
    FROM memory_edges
    WHERE provenance = 'association-builder-v1' AND relation = 'same_thread'
    ORDER BY from_memory_id, to_memory_id
  `).all().map((row) => [row.from_memory_id, row.to_memory_id]), [
    ["thread-old", "thread-new"],
  ]);

  repository.upsertMemory({
    id: "thread-middle",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "事件线程 thread-middle",
    canonicalKey: "trip:science-museum",
    eventStart: "2026-07-02T08:00:00.000Z",
    recordedAt: "2026-07-21T08:00:00.000Z",
  });
  const incremental = updateAssociationGraph({
    repository,
    agentId: "agent-test",
    memoryIds: ["thread-middle"],
  });
  assert.equal(incremental.threadEdges, 2);
  const incrementalEdges = database.prepare(`
    SELECT from_memory_id, to_memory_id
    FROM memory_edges
    WHERE provenance = 'association-builder-v1' AND relation = 'same_thread'
    ORDER BY from_memory_id, to_memory_id
  `).all().map((row) => [row.from_memory_id, row.to_memory_id]);
  assert.deepEqual(incrementalEdges, [
    ["thread-middle", "thread-new"],
    ["thread-old", "thread-middle"],
  ]);

  rebuildAssociationGraph({ repository, agentId: "agent-test" });
  assert.deepEqual(database.prepare(`
    SELECT from_memory_id, to_memory_id
    FROM memory_edges
    WHERE provenance = 'association-builder-v1' AND relation = 'same_thread'
    ORDER BY from_memory_id, to_memory_id
  `).all().map((row) => [row.from_memory_id, row.to_memory_id]), incrementalEdges);
  database.close();
});

test("orders shared-entity adjacency by state validity instead of import time", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const entity = repository.upsertEntity({
    agentId: "agent-test",
    kind: "person",
    canonicalName: "用户",
  });
  for (const value of [
    { id: "z-old", validFrom: "2026-07-01T00:00:00.000Z", recordedAt: "2026-07-30T00:00:00.000Z" },
    { id: "a-middle", validFrom: "2026-07-10T00:00:00.000Z", recordedAt: "2026-07-01T00:00:00.000Z" },
    { id: "m-new", validFrom: "2026-07-20T00:00:00.000Z", recordedAt: "2026-07-10T00:00:00.000Z" },
  ]) {
    repository.upsertMemory({
      id: value.id,
      agentId: "agent-test",
      kind: "preference",
      layer: "semantic",
      content: `状态 ${value.id}`,
      subjectRole: "user",
      subjectKey: "user:owner",
      canonicalKey: `preference:${value.id}`,
      representationLayer: "inferred",
      stateFamily: "preference",
      statePhase: "active",
      temporalState: "current",
      validFrom: value.validFrom,
      recordedAt: value.recordedAt,
    });
    repository.linkMemoryEntity({ memoryId: value.id, entityId: entity.id, role: "subject" });
  }

  rebuildAssociationGraph({ repository, agentId: "agent-test" });
  assert.deepEqual(database.prepare(`
    SELECT from_memory_id, to_memory_id
    FROM memory_edges
    WHERE provenance = 'association-builder-v1' AND relation = 'shares_entity'
    ORDER BY from_memory_id, to_memory_id
  `).all().map((row) => [row.from_memory_id, row.to_memory_id]), [
    ["a-middle", "m-new"],
    ["a-middle", "z-old"],
  ]);
  database.close();
});

test("only changes affected shared-entity edges when an incremental memory enters the middle", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const entity = repository.upsertEntity({
    agentId: "agent-test",
    kind: "place",
    canonicalName: "科技馆",
  });
  const other = repository.upsertEntity({ agentId: "agent-test", kind: "place", canonicalName: "图书馆" });
  for (const value of [
    { id: "entity-old", eventDate: "2026-07-01", entityId: entity.id },
    { id: "entity-new", eventDate: "2026-07-03", entityId: entity.id },
    { id: "library-old", eventDate: "2026-07-01", entityId: other.id },
    { id: "library-new", eventDate: "2026-07-03", entityId: other.id },
  ]) {
    repository.upsertMemory({
      id: value.id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content: `实体链 ${value.id}`,
      eventDate: value.eventDate,
    });
    repository.linkMemoryEntity({ memoryId: value.id, entityId: value.entityId, role: "location" });
  }
  rebuildAssociationGraph({ repository, agentId: "agent-test" });
  database.exec("CREATE TEMP TABLE shared_edge_writes(action TEXT, from_id TEXT, to_id TEXT)");
  for (const action of ["INSERT", "UPDATE", "DELETE"]) {
    const row = action === "DELETE" ? "OLD" : "NEW";
    database.exec(`
      CREATE TEMP TRIGGER track_shared_edges_${action} AFTER ${action} ON memory_edges
      WHEN ${row}.provenance = 'association-builder-v1' AND ${row}.relation = 'shares_entity'
      BEGIN
        INSERT INTO shared_edge_writes VALUES ('${action}', ${row}.from_memory_id, ${row}.to_memory_id);
      END;
    `);
  }

  repository.upsertMemory({
    id: "entity-middle",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "实体链 entity-middle",
    eventDate: "2026-07-02",
  });
  repository.linkMemoryEntity({
    memoryId: "entity-middle",
    entityId: entity.id,
    role: "location",
  });
  updateAssociationGraph({
    repository,
    agentId: "agent-test",
    memoryIds: ["entity-middle"],
  });

  assert.deepEqual(database.prepare(`
    SELECT from_memory_id, to_memory_id
    FROM memory_edges
    WHERE provenance = 'association-builder-v1' AND relation = 'shares_entity'
    ORDER BY from_memory_id, to_memory_id
  `).all().map((row) => [row.from_memory_id, row.to_memory_id]), [
    ["entity-middle", "entity-new"],
    ["entity-middle", "entity-old"],
    ["library-new", "library-old"],
  ]);
  assert.deepEqual(database.prepare("SELECT action, from_id, to_id FROM shared_edge_writes ORDER BY action, from_id, to_id")
    .all().map(Object.values), [
      ["DELETE", "entity-new", "entity-old"],
      ["INSERT", "entity-middle", "entity-new"],
      ["INSERT", "entity-middle", "entity-old"],
    ]);
  database.close();
});

test("enforces a real degree cap on automatic semantic associations", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (let index = 0; index < 6; index += 1) {
    const id = `dense-event-${index}`;
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content: `共同主题事件 ${index}`,
      eventDate: `2026-07-${String(index + 1).padStart(2, "0")}`,
    });
    repository.upsertEmbedding({
      memoryId: id,
      model: "embedding-test",
      vector: [1, 0],
    });
  }

  const result = rebuildAssociationGraph({
    repository,
    agentId: "agent-test",
    options: { maximumAssociationsPerNode: 2 },
  });
  const maximumDegree = Number(database.prepare(`
    SELECT MAX(degree) AS maximum_degree
    FROM (
      SELECT memory_id, COUNT(*) AS degree
      FROM (
        SELECT from_memory_id AS memory_id
        FROM memory_edges
        WHERE provenance = 'association-builder-v1' AND relation = 'associated_with'
        UNION ALL
        SELECT to_memory_id AS memory_id
        FROM memory_edges
        WHERE provenance = 'association-builder-v1' AND relation = 'associated_with'
      )
      GROUP BY memory_id
    )
  `).get().maximum_degree || 0);
  assert.ok(result.associationEdges > 0);
  assert.ok(maximumDegree <= 2);
  database.close();
});

test("keeps structured states out of automatic semantic and timeline edges", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const id of ["event-about-fish", "state-about-fish"]) {
    const stateful = id.startsWith("state");
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: stateful ? "preference" : "event",
      layer: stateful ? "semantic" : "episodic",
      content: "很喜欢吃鱼。",
      subjectRole: stateful ? "user" : "unknown",
      subjectKey: stateful ? "user:owner" : "",
      canonicalKey: stateful ? "preference:fish" : "event:fish",
      representationLayer: stateful ? "reported" : "unspecified",
      stateFamily: stateful ? "preference" : "not_applicable",
      statePhase: stateful ? "active" : "not_applicable",
      temporalState: stateful ? "current" : "historical",
      validFrom: stateful ? "2026-07-01T00:00:00.000Z" : null,
      eventDate: "2026-07-01",
    });
    repository.upsertEmbedding({
      memoryId: id,
      model: "embedding-test",
      vector: [1, 0],
    });
  }

  rebuildAssociationGraph({ repository, agentId: "agent-test" });
  assert.equal(Number(database.prepare(`
    SELECT COUNT(*) AS count
    FROM memory_edges
    WHERE provenance = 'association-builder-v1'
      AND relation IN ('associated_with', 'timeline_next')
      AND (from_memory_id = 'state-about-fish' OR to_memory_id = 'state-about-fish')
  `).get().count), 0);
  database.close();
});

test("prunes legacy automatic association overflow during an incremental update", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const oldIds = ["legacy-a", "legacy-b", "legacy-c", "legacy-d"];
  for (const id of [...oldIds, "a-new-seed"]) {
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content: `同一主题 ${id}`,
      eventDate: "2026-07-01",
    });
    repository.upsertEmbedding({
      memoryId: id,
      model: "embedding-test",
      vector: [1, 0],
    });
  }
  for (let left = 0; left < oldIds.length; left += 1) {
    for (let right = left + 1; right < oldIds.length; right += 1) {
      repository.upsertEdge({
        agentId: "agent-test",
        fromMemoryId: oldIds[left],
        toMemoryId: oldIds[right],
        relation: "associated_with",
        direction: "undirected",
        weight: 0.7,
        confidence: 0.7,
        provenance: "association-builder-v1",
      });
    }
  }

  const result = updateAssociationGraph({
    repository,
    agentId: "agent-test",
    memoryIds: ["a-new-seed"],
    options: { maximumAssociationsPerNode: 2 },
  });
  const maximumDegree = Number(database.prepare(`
    SELECT MAX(degree) AS maximum_degree
    FROM (
      SELECT memory_id, COUNT(*) AS degree
      FROM (
        SELECT from_memory_id AS memory_id
        FROM memory_edges
        WHERE provenance = 'association-builder-v1' AND relation = 'associated_with'
        UNION ALL
        SELECT to_memory_id AS memory_id
        FROM memory_edges
        WHERE provenance = 'association-builder-v1' AND relation = 'associated_with'
      )
      GROUP BY memory_id
    )
  `).get().maximum_degree || 0);
  assert.ok(result.prunedAssociationEdges > 0);
  assert.ok(maximumDegree <= 2);
  database.close();
});

test("supports audited manual edits, soft deletion, and restoration", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  repository.upsertMemory({
    id: "manual-memory",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    title: "错误地点",
    content: "去了错误的地点。",
    eventDate: "2026-07-01",
  });
  repository.upsertMemory({
    id: "related-memory",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "一条相关记忆。",
  });
  repository.upsertEmbedding({
    memoryId: "manual-memory",
    model: "embedding-test",
    vector: [1, 0],
  });
  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "manual-memory",
    toMemoryId: "related-memory",
    relation: "associated_with",
    direction: "undirected",
    provenance: "association-builder-v1",
  });

  const edited = repository.editMemoryManually({
    agentId: "agent-test",
    memoryId: "manual-memory",
    patch: {
      title: "正确地点",
      content: "那天实际去了水族馆。",
      eventDate: "2026-07-02",
    },
    actor: "human:test",
    reason: "原地点有误",
  });
  assert.equal(edited.title, "正确地点");
  assert.equal(edited.event_date, "2026-07-02");
  assert.equal(edited.evidence_mode, "manual");
  assert.equal(repository.search("agent-test", "水族馆")[0].id, "manual-memory");
  assert.equal(
    Number(database.prepare(`
      SELECT COUNT(*) AS count FROM memory_embeddings
      WHERE memory_id = 'manual-memory'
    `).get().count),
    0,
  );
  assert.equal(
    Number(database.prepare(`
      SELECT COUNT(*) AS count FROM memory_edges
      WHERE provenance = 'association-builder-v1'
        AND (from_memory_id = 'manual-memory' OR to_memory_id = 'manual-memory')
    `).get().count),
    0,
  );
  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "related-memory",
    toMemoryId: "manual-memory",
    relation: "supported_by",
    provenance: "human-test",
  });

  repository.setMemoryDeleted({
    agentId: "agent-test",
    memoryId: "manual-memory",
    deleted: true,
    actor: "human:test",
  });
  assert.equal(repository.search("agent-test", "水族馆").length, 0);
  assert.deepEqual(
    repository.expand("agent-test", ["related-memory"]).nodes.map((node) => node.id),
    ["related-memory"],
  );
  assert.equal(repository.listMemories("agent-test").items.length, 1);
  assert.equal(
    repository.listMemories("agent-test", { statuses: ["deleted"] }).items[0].id,
    "manual-memory",
  );

  repository.setMemoryDeleted({
    agentId: "agent-test",
    memoryId: "manual-memory",
    deleted: false,
    actor: "human:test",
  });
  assert.equal(repository.search("agent-test", "水族馆")[0].id, "manual-memory");
  const detail = repository.getMemoryDetail("agent-test", "manual-memory");
  assert.deepEqual(
    detail.mutations.map((mutation) => mutation.action),
    ["restore", "delete", "edit"],
  );
  assert.equal(detail.mutations[2].before.content, "去了错误的地点。");
  assert.equal(detail.mutations[2].after.content, "那天实际去了水族馆。");
  assert.equal(repository.getMemoryDetail("agent-other", "manual-memory"), null);
  database.close();
});

test("models episodes and topics as overlapping big neurons with Agent isolation", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const museum = repository.upsertMemory({
    id: "member-museum",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "用户参观了科技馆。",
    eventStart: "2026-07-11T03:00:00.000Z",
  });
  const dinner = repository.upsertMemory({
    id: "member-dinner",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "两个人后来一起吃了晚饭。",
    eventStart: "2026-07-11T10:00:00.000Z",
  });
  const weekend = repository.upsertEpisode({
    id: "episode-weekend",
    agentId: "agent-test",
    title: "周末出行",
    content: "同一次周末出行中的连续经历。",
    eventStart: "2026-07-11T03:00:00.000Z",
    eventEnd: "2026-07-11T12:00:00.000Z",
  });
  const summer = repository.upsertEpisode({
    id: "episode-summer",
    agentId: "agent-test",
    title: "夏日活动",
    content: "这个夏天的重要外出活动。",
    eventDate: "2026-07-11",
  });
  const science = repository.upsertTopic({
    id: "topic-science",
    agentId: "agent-test",
    title: "科学展览",
    content: "与科学展览和科技体验有关的长期主题。",
  });
  const sharedTime = repository.upsertTopic({
    id: "topic-shared-time",
    agentId: "agent-test",
    title: "共同外出",
    content: "双方共同外出经历形成的长期主题。",
  });

  repository.linkMemoryToEpisode({
    agentId: "agent-test",
    memoryId: museum.id,
    episodeId: weekend.id,
  });
  repository.linkMemoryToEpisode({
    agentId: "agent-test",
    memoryId: dinner.id,
    episodeId: weekend.id,
  });
  repository.linkMemoryToEpisode({
    agentId: "agent-test",
    memoryId: museum.id,
    episodeId: summer.id,
  });
  repository.linkMemoryToTopic({
    agentId: "agent-test",
    memoryId: museum.id,
    topicId: science.id,
  });
  repository.linkMemoryToTopic({
    agentId: "agent-test",
    memoryId: museum.id,
    topicId: sharedTime.id,
  });
  repository.linkMemoryToTopic({
    agentId: "agent-test",
    memoryId: weekend.id,
    topicId: sharedTime.id,
  });

  assert.equal(weekend.kind, "episode");
  assert.equal(weekend.layer, "episodic");
  assert.equal(science.kind, "topic");
  assert.equal(science.layer, "semantic");
  assert.deepEqual(
    repository.listEpisodeMembers({
      agentId: "agent-test",
      episodeId: weekend.id,
    }).map((memory) => memory.id),
    [museum.id, dinner.id],
  );
  assert.deepEqual(
    repository.listTopicMembers({
      agentId: "agent-test",
      topicId: sharedTime.id,
    }).map((memory) => memory.id).sort(),
    [museum.id, weekend.id].sort(),
  );
  assert.equal(
    repository.listEpisodeMembers({
      agentId: "agent-test",
      episodeId: summer.id,
    })[0].membership.relation,
    "part_of_episode",
  );
  assert.equal(
    repository.listTopicMembers({
      agentId: "agent-test",
      topicId: science.id,
    })[0].membership.relation,
    "supports_topic",
  );
  rebuildAssociationGraph({ repository, agentId: "agent-test" });
  assert.equal(Number(database.prepare(`
    SELECT COUNT(*) AS count
    FROM memory_edges AS edge
    JOIN memory_nodes AS source ON source.id = edge.from_memory_id
    JOIN memory_nodes AS target ON target.id = edge.to_memory_id
    WHERE edge.provenance = 'association-builder-v1'
      AND (
        source.kind IN ('episode', 'topic', 'topic_or_episode')
        OR target.kind IN ('episode', 'topic', 'topic_or_episode')
      )
  `).get().count), 0);

  const otherTopic = repository.upsertTopic({
    id: "other-agent-topic",
    agentId: "agent-other",
    content: "另一个 Agent 的主题。",
  });
  assert.throws(() => repository.linkMemoryToTopic({
    agentId: "agent-test",
    memoryId: museum.id,
    topicId: otherTopic.id,
  }), /for this Agent/u);
  assert.throws(() => repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: museum.id,
    toMemoryId: otherTopic.id,
    relation: "associated_with",
  }), /same Agent/u);
  assert.throws(() => repository.upsertMemory({
    id: museum.id,
    agentId: "agent-other",
    kind: "event",
    layer: "episodic",
    content: "不得覆盖另一个 Agent 的节点。",
  }), /another Agent/u);

  assert.equal(repository.unlinkMemoryFromTopic({
    agentId: "agent-test",
    memoryId: museum.id,
    topicId: science.id,
  }), 1);
  assert.equal(repository.listTopicMembers({
    agentId: "agent-test",
    topicId: science.id,
  }).length, 0);
  database.close();
});

test("allows unknown episode time while rejecting invalid known boundaries and event time on topics", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const undated = repository.upsertEpisode({
    agentId: "agent-test",
    content: "没有时间边界的事件簇。",
  });
  assert.equal(undated.event_date, null);
  assert.equal(undated.event_start, null);
  assert.throws(() => repository.upsertEpisode({
    agentId: "agent-test",
    content: "倒置时间的事件簇。",
    eventStart: "2026-07-12T03:00:00.000Z",
    eventEnd: "2026-07-11T03:00:00.000Z",
  }), /cannot be before/u);
  assert.throws(() => repository.upsertEpisode({
    agentId: "agent-test",
    content: "不存在的日期。",
    eventDate: "2026-02-30",
  }), /valid YYYY-MM-DD/u);
  assert.throws(() => repository.upsertTopic({
    agentId: "agent-test",
    content: "主题不冒充事件。",
    eventDate: "2026-07-11",
  }), /cannot carry event time/u);
  database.close();
});

test("materializes episode members while review is pending and preserves the episode on confirmation", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const [id, content, eventStart] of [
    ["proposal-museum", "用户参观了科技馆。", "2026-07-11T03:00:00.000Z"],
    ["proposal-dinner", "两个人随后一起吃了晚饭。", "2026-07-11T10:00:00.000Z"],
  ]) {
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content,
      eventStart,
    });
  }
  const proposal = proposeMemoryStructure(repository, {
    agentId: "agent-test",
    batchId: "batch-1",
    kind: "episode",
    title: "周末出行",
    content: "同一次周末出行中的连续经历。",
    subjectRole: "shared",
    subjectKey: "agent-test:user",
    eventStart: "2026-07-11T03:00:00.000Z",
    eventEnd: "2026-07-11T12:00:00.000Z",
    memberIds: ["proposal-museum", "proposal-dinner"],
    actorRoles: [{
      role: "participant",
      actorRole: "user",
      actorKey: "user",
      confidence: 1,
    }],
    confidence: 0.86,
    rationale: "两个事件时间连续并且来自同一次外出。",
  });
  const duplicate = proposeMemoryStructure(repository, {
    agentId: "agent-test",
    batchId: "batch-2",
    kind: "episode",
    title: "周末出行",
    content: "同一次周末出行中的连续经历。",
    subjectRole: "shared",
    subjectKey: "agent-test:user",
    eventStart: "2026-07-11T03:00:00.000Z",
    eventEnd: "2026-07-11T12:00:00.000Z",
    memberIds: ["proposal-dinner", "proposal-museum"],
    actorRoles: [{
      role: "participant",
      actorRole: "user",
      actorKey: "user",
      confidence: 1,
    }],
    confidence: 0.86,
    rationale: "重复提议不应新建第二条。",
  });
  assert.equal(duplicate.id, proposal.id);
  assert.equal(proposal.wasInserted, true);
  assert.equal(duplicate.wasInserted, false);
  assert.equal(proposal.review_state, "pending");
  assert.equal(repository.listStructureProposals("agent-test", {
    reviewStates: ["pending"],
  }).length, 1);
  assert.equal(repository.listMemories("agent-test", { kinds: ["episode"] }).total, 1);
  const provisional = repository.getMemory(proposal.result_memory_id);
  assert.equal(provisional.kind, "episode");
  assert.equal(provisional.evidence_mode, "inferred");
  assert.equal(provisional.metadata.structureReviewState, "pending");
  const members = () => repository.listEpisodeMembers({
    agentId: "agent-test",
    episodeId: provisional.id,
  }).map(({ id, membership }) => [id, membership.metadata.structureReviewState]);
  assert.deepEqual(members(), [
    ["proposal-museum", "pending"],
    ["proposal-dinner", "pending"],
  ]);

  const accepted = resolveMemoryStructureProposal(repository, {
    agentId: "agent-test",
    proposalId: proposal.id,
    action: "accept",
    resolvedBy: "human:test",
    note: "确认属于同一次出行。",
  });
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.proposal.result_memory_id, provisional.id);
  const episode = ({ id, kind, status, title, content, evidence_mode, event_start, event_end }) =>
    ({ id, kind, status, title, content, evidence_mode, event_start, event_end });
  assert.deepEqual(episode(accepted.memory), episode(provisional));
  assert.equal(repository.listMemories("agent-test", { kinds: ["episode"] }).total, 1);
  assert.equal(accepted.proposal.resolved_by, "human:test");
  assert.equal(accepted.proposal.resolution_note, "确认属于同一次出行。");
  assert.equal(accepted.memory.metadata.structureReviewState, "accepted");
  assert.deepEqual(members(), [
    ["proposal-museum", "accepted"],
    ["proposal-dinner", "accepted"],
  ]);
  assert.deepEqual(
    repository.listMemoryRoles(accepted.memory.id).map((role) => role.role).sort(),
    ["participant", "subject"],
  );
  assert.throws(() => resolveMemoryStructureProposal(repository, {
    agentId: "agent-test",
    proposalId: proposal.id,
    action: "accept",
  }), /already accepted/u);
  database.close();
});

test("audits dismissed structural proposals and rolls back their provisional nodes", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const [id, agentId] of [
    ["rollback-a", "agent-test"],
    ["rollback-b", "agent-test"],
    ["foreign-member", "agent-other"],
  ]) {
    repository.upsertMemory({
      id,
      agentId,
      kind: "event",
      layer: "episodic",
      content: `候选成员 ${id}。`,
    });
  }
  assert.throws(() => proposeMemoryStructure(repository, {
    agentId: "agent-test",
    kind: "topic",
    content: "跨 Agent 的非法主题。",
    memberIds: ["rollback-a", "foreign-member"],
  }), /same Agent/u);

  const dismissed = proposeMemoryStructure(repository, {
    agentId: "agent-test",
    kind: "topic",
    content: "后来确认不应建立的主题。",
    memberIds: ["rollback-a", "rollback-b"],
  });
  const dismissal = resolveMemoryStructureProposal(repository, {
    agentId: "agent-test",
    proposalId: dismissed.id,
    action: "dismiss",
    resolvedBy: "human:test",
    note: "只是偶然同时提到。",
  });
  assert.equal(dismissal.proposal.review_state, "dismissed");
  assert.equal(repository.listMemories("agent-test", { kinds: ["topic"] }).total, 0);

  const rollback = proposeMemoryStructure(repository, {
    agentId: "agent-test",
    kind: "episode",
    content: "用于验证失败回滚的事件簇。",
    eventDate: "2026-07-11",
    memberIds: ["rollback-a", "rollback-b"],
  });
  const provisional = repository.getMemory(rollback.result_memory_id);
  assert.equal(provisional.status, "active");
  assert.equal(repository.listEpisodeMembers({
    agentId: "agent-test",
    episodeId: provisional.id,
  }).length, 2);
  const rollbackResult = resolveMemoryStructureProposal(repository, {
    agentId: "agent-test",
    proposalId: rollback.id,
    action: "dismiss",
  });
  assert.equal(rollbackResult.proposal.review_state, "dismissed");
  assert.equal(repository.getMemory(provisional.id).status, "deleted");
  assert.equal(repository.listMemories("agent-test", { kinds: ["episode"] }).total, 0);
  assert.equal(repository.findEdge({
    agentId: "agent-test",
    fromMemoryId: "rollback-a",
    toMemoryId: provisional.id,
    relation: "part_of_episode",
  }), null);
  database.close();
});

test("attaches members and updates the supplied summary while preserving the container identity", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const [id, content, eventStart] of [
    ["attach-early", "上午出发去科技馆。", "2026-07-11T02:00:00.000Z"],
    ["attach-middle", "在科技馆参观航天展。", "2026-07-11T05:00:00.000Z"],
    ["attach-late", "晚上聊起航天展。", "2026-07-11T12:00:00.000Z"],
  ]) {
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content,
      eventStart,
    });
  }
  const episode = repository.upsertEpisode({
    id: "existing-episode",
    agentId: "agent-test",
    title: "科技馆之行",
    content: "一次已经存在的科技馆出行。",
    eventStart: "2026-07-11T05:00:00.000Z",
  });
  repository.linkMemoryToEpisode({
    agentId: "agent-test",
    memoryId: "attach-middle",
    episodeId: episode.id,
  });
  const topic = repository.upsertTopic({
    id: "existing-topic",
    agentId: "agent-test",
    title: "航天兴趣",
    content: "与航天有关的长期兴趣线索。",
  });
  repository.linkMemoryToTopic({
    agentId: "agent-test",
    memoryId: "attach-middle",
    topicId: topic.id,
  });

  const episodeProposal = proposeMemoryStructure(repository, {
    agentId: "agent-test",
    operation: "attach",
    targetMemoryId: episode.id,
    kind: "episode",
    content: "参观科技馆航天展，并在晚上继续讨论的完整出行。",
    memberIds: ["attach-middle", "attach-early", "attach-late"],
    confidence: 0.82,
  });
  assert.equal(episodeProposal.operation, "attach");
  assert.equal(episodeProposal.targetMemoryId, episode.id);
  assert.equal(episodeProposal.content, "参观科技馆航天展，并在晚上继续讨论的完整出行。");
  assert.deepEqual(episodeProposal.memberIds.sort(), ["attach-early", "attach-late"]);
  const episodeResult = resolveMemoryStructureProposal(repository, {
    agentId: "agent-test",
    proposalId: episodeProposal.id,
    action: "accept",
  });
  assert.equal(episodeResult.memory.id, episode.id);
  assert.equal(episodeResult.memory.content, episodeProposal.content);
  assert.equal(episodeResult.memory.event_start, "2026-07-11T02:00:00.000Z");
  assert.equal(episodeResult.memory.event_end, "2026-07-11T12:00:00.000Z");
  assert.deepEqual(episodeResult.addedMemberIds.sort(), ["attach-early", "attach-late"]);
  assert.equal(repository.listEpisodeMembers({
    agentId: "agent-test",
    episodeId: episode.id,
  }).length, 3);
  assert.equal(repository.listEpisodeMembers({
    agentId: "agent-test",
    episodeId: episode.id,
  }).filter((member) => ["attach-early", "attach-late"].includes(member.id))
    .every((member) => member.membership.metadata.structureReviewState === "accepted"), true);

  const topicProposal = proposeMemoryStructure(repository, {
    agentId: "agent-test",
    operation: "attach",
    targetMemoryId: topic.id,
    kind: "topic",
    memberIds: ["attach-late"],
  });
  const topicResult = resolveMemoryStructureProposal(repository, {
    agentId: "agent-test",
    proposalId: topicProposal.id,
    action: "accept",
  });
  assert.equal(topicResult.memory.id, topic.id);
  assert.deepEqual(topicResult.addedMemberIds, ["attach-late"]);
  assert.equal(repository.listTopicMembers({
    agentId: "agent-test",
    topicId: topic.id,
  }).length, 2);
  assert.equal(repository.listTopicMembers({
    agentId: "agent-test",
    topicId: topic.id,
  }).find((member) => member.id === "attach-late").membership.metadata.structureReviewState, "accepted");
  assert.throws(() => proposeMemoryStructure(repository, {
    agentId: "agent-test",
    operation: "attach",
    targetMemoryId: topic.id,
    kind: "topic",
    memberIds: ["attach-middle", "attach-late"],
  }), /at least one new member/u);
  assert.throws(() => proposeMemoryStructure(repository, {
    agentId: "agent-test",
    operation: "attach",
    targetMemoryId: episode.id,
    kind: "topic",
    memberIds: ["attach-late"],
  }), /active topic/u);
  database.close();
});

test('entity reference lookup batches direct and actor IDs within the allowed Agent, status and memory scope', () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const person = repository.ensureActorEntity({ agentId: 'agent-test', actorRole: 'user', actorKey: 'primary', displayName: 'Avery' }).entity;
  for (const [id, status] of [['allowed', 'active'], ['outside-scope', 'active'], ['old', 'archived']]) {
    repository.upsertMemory({ id, agentId: 'agent-test', kind: 'event', layer: 'episodic', content: 'A private full record.', status,
      subjectRole: 'user', subjectKey: 'primary', actorRoles: [
        { role: 'subject', actorRole: 'user', actorKey: 'primary', isPrimary: true },
        { role: 'participant', actorRole: 'user', actorKey: 'primary' },
      ] });
    repository.linkMemoryEntity({ memoryId: id, entityId: person.id });
  }
  const foreign = repository.ensureActorEntity({ agentId: 'foreign-agent', actorRole: 'user', actorKey: 'primary', displayName: 'Avery' }).entity;
  repository.upsertMemory({ id: 'foreign', agentId: 'foreign-agent', kind: 'event', layer: 'episodic', content: 'Another private record.',
    subjectRole: 'user', subjectKey: 'primary' });
  const references = repository.listEntityMemoryReferences({ agentId: 'agent-test', entityIds: [person.id, foreign.id],
    eligibleMemoryIds: new Set(['allowed', 'old', 'foreign']) });
  assert.deepEqual(references.map(reference => ({ ...reference })), [
    { entityId: person.id, memoryId: 'allowed', source: 'actor' },
    { entityId: person.id, memoryId: 'allowed', source: 'direct' },
  ], 'roles do not duplicate references and record contents never leave this lookup');
  assert.deepEqual(repository.listEntityMemoryReferences({ agentId: 'agent-test', entityIds: [person.id], eligibleMemoryIds: new Set() }), []);
  const historical = repository.listEntityMemoryReferences({ agentId: 'agent-test', entityIds: [person.id],
    statuses: ['archived'], eligibleMemoryIds: new Set(['old']) });
  assert.equal(historical.length, 2);
  assert.ok(historical.every(reference => reference.memoryId === 'old'));
});

test("promotes the primary user and Agent to stable actor entities above their memories", () => {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  const structure = ensureCompanionRelationshipStructure({
    repository,
    agentId: "agent-test",
    primaryUserId: "user-primary",
    primaryUserName: "用户",
    companionId: "agent-test",
    companionName: "Agent",
  });
  assert.equal(structure.relationship.label, "关系");
  assert.equal(structure.relationship.metadata.scope, "primary-user-agent");
  assert.equal(structure.relationship.members.length, 2);
  assert.deepEqual(
    structure.relationship.members.map((member) => member.member_role).sort(),
    ["agent", "user"],
  );

  repository.upsertMemory({
    id: "user-home",
    agentId: "agent-test",
    kind: "fact",
    layer: "semantic",
    title: "用户的住所",
    content: "用户长期居住在某地。",
    subjectRole: "user",
    subjectKey: "user-primary",
    canonicalKey: "identity:residence",
    stateFamily: "identity",
    representationLayer: "reported",
    temporalState: "current",
  });
  const actorLinks = repository.listMemoryActorEntities("user-home");
  assert.equal(actorLinks.length, 1);
  assert.equal(actorLinks[0].entity.id, structure.user.id);
  assert.equal(actorLinks[0].role, "subject");
  assert.deepEqual(
    repository.listActorEntityMemories({
      agentId: "agent-test",
      entityId: structure.user.id,
    }).map((memory) => memory.id),
    ["user-home"],
  );
  const detail = repository.getMemoryDetail("agent-test", "user-home");
  assert.equal(detail.actorEntities[0].entity.canonical_name, "用户");

  const repeated = ensureCompanionRelationshipStructure({
    repository,
    agentId: "agent-test",
    primaryUserId: "user-primary",
    primaryUserName: "用户新称呼",
    companionId: "agent-test",
    companionName: "Agent",
  });
  assert.equal(repeated.user.id, structure.user.id);
  assert.equal(repeated.user.canonical_name, "用户新称呼");
  assert.ok(repeated.user.aliases.includes("用户"));
  assert.equal(repeated.relationship.members.find((member) => (
    member.member_role === "user"
  )).entity.id, structure.user.id);
  assert.equal(repository.getActorEntityBinding({
    agentId: "agent-test",
    actorRole: "user",
    actorKey: "user-primary",
  }).display_name, "用户新称呼");
  assert.equal(repository.listRelationships("agent-test").length, 1);

  const sentinel = "2000-01-01T00:00:00.000Z";
  database.prepare("UPDATE entities SET updated_at = ? WHERE agent_id = ?")
    .run(sentinel, "agent-test");
  database.prepare("UPDATE actor_entity_bindings SET updated_at = ? WHERE agent_id = ?")
    .run(sentinel, "agent-test");
  database.prepare("UPDATE relationships SET updated_at = ? WHERE agent_id = ?")
    .run(sentinel, "agent-test");
  database.prepare("UPDATE relationship_members SET updated_at = ? WHERE agent_id = ?")
    .run(sentinel, "agent-test");
  ensureCompanionRelationshipStructure({
    repository,
    agentId: "agent-test",
    primaryUserId: "user-primary",
    primaryUserName: "用户新称呼",
    companionId: "agent-test",
    companionName: "Agent",
  });
  assert.ok(repository.listEntities("agent-test").every((entity) => entity.updated_at === sentinel));
  assert.ok(repository.listActorEntityBindings("agent-test")
    .every((binding) => binding.updated_at === sentinel));
  const stableRelationship = repository.listRelationships("agent-test")[0];
  assert.equal(stableRelationship.updated_at, sentinel);
  assert.ok(stableRelationship.members.every((member) => member.updated_at === sentinel));

  const otherDatabase = closeAfterTests(openMemoryDatabase(":memory:"));
  const otherRepository = new MemoryRepository(otherDatabase);
  const otherEntity = otherRepository.upsertEntity({
    agentId: "other-agent",
    kind: "person",
    canonicalName: "另一个用户",
  });
  assert.throws(() => otherRepository.bindActorEntity({
    agentId: "agent-test",
    actorRole: "user",
    actorKey: "user-primary",
    entityId: otherEntity.id,
  }), /same Agent/u);
  otherDatabase.close();
  database.close();
});

test('entity migration preserves actor, relationship and memory IDs while allowing homonyms', () => {
  const databasePath = path.join(temporaryDirectory('entity-migration-'), 'memory.db');
  let database = openMemoryDatabase(databasePath);
  let repository = new MemoryRepository(database);
  const structure = ensureCompanionRelationshipStructure({ repository, agentId: 'migration-agent',
    primaryUserId: 'human', primaryUserName: 'Paris', companionId: 'migration-agent', companionName: 'Suzu' });
  repository.upsertMemory({ id: 'visit', agentId: 'migration-agent', kind: 'event', layer: 'episodic', content: 'Visited Paris.' });
  const city = repository.upsertEntity({ id: 'original-city', agentId: 'migration-agent', kind: 'place', canonicalName: 'Paris', aliases: ['巴黎'] });
  repository.linkMemoryEntity({ memoryId: 'visit', entityId: city.id });
  // Reconstruct the exact v48 entity table around real foreign-key consumers.
  database.exec(`PRAGMA foreign_keys=OFF;
    DROP TABLE entity_names;
    CREATE TABLE legacy_entities(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL,kind TEXT NOT NULL,
      canonical_name TEXT NOT NULL,aliases_json TEXT NOT NULL DEFAULT '[]',metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(agent_id,kind,canonical_name)) STRICT;
    INSERT INTO legacy_entities SELECT * FROM entities;
    DROP TABLE entities; ALTER TABLE legacy_entities RENAME TO entities;
    CREATE UNIQUE INDEX entities_id_agent ON entities(id,agent_id);
    DELETE FROM schema_migrations WHERE version=49; PRAGMA foreign_keys=ON;`);
  database.close();
  database = closeAfterTests(openMemoryDatabase(databasePath));
  repository = new MemoryRepository(database);
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(repository.getActorEntityBinding({ agentId: 'migration-agent', actorRole: 'user', actorKey: 'human' }).entity_id, structure.user.id);
  assert.equal(repository.listRelationships('migration-agent')[0].members.length, 2);
  assert.equal(repository.listMemoryEntities('visit')[0].id, city.id);
  assert.equal(repository.findEntitiesByName({ agentId: 'migration-agent', kind: 'place', name: '巴黎' })[0].id, city.id);
  const homonym = repository.upsertEntity({ id: 'another-city', agentId: 'migration-agent', kind: 'place', canonicalName: 'Paris' });
  assert.notEqual(homonym.id, city.id);
  assert.equal(repository.findEntitiesByName({ agentId: 'migration-agent', name: 'Paris' }).length, 3);
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
});

test('entity lookup deduplicates aliases and rolls back cross-agent links', () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  repository.upsertEntity({ id: 'city', agentId: 'a', kind: 'place', canonicalName: 'Paris', aliases: ['巴黎'] });
  repository.upsertEntity({ id: 'person', agentId: 'a', kind: 'person', canonicalName: 'Paris' });
  repository.upsertEntity({ id: 'foreign', agentId: 'b', kind: 'place', canonicalName: 'Paris' });
  assert.deepEqual(new Set(repository.findEntitiesByNames({ agentId: 'a', names: ['Paris', '巴黎', 'Paris'] }).map(entity => entity.id)), new Set(['city', 'person']));
  repository.upsertMemory({ id: 'event', agentId: 'a', kind: 'event', layer: 'episodic', content: 'Visited Paris.' });
  assert.throws(() => repository.linkMemoryEntities({ memoryId: 'event', entityIds: ['city', 'foreign'] }), /same Agent/);
  assert.deepEqual(repository.listMemoryEntities('event'), []);
});


test('declined transaction results roll back nested entity changes while the outer operation continues', () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  repository.transaction(() => {
    repository.upsertEntity({ id: 'kept', agentId: 'a', kind: 'person', canonicalName: 'Lin' });
    const result = repository.transaction(() => {
      repository.upsertEntity({ id: 'kept', agentId: 'a', kind: 'person', canonicalName: 'Wrong name' });
      repository.upsertEntity({ id: 'declined', agentId: 'a', kind: 'person', canonicalName: 'Mira' });
      repository.bindActorEntity({ agentId: 'a', actorRole: 'other', actorKey: 'guest', entityId: 'declined', displayName: 'Mira' });
      return { status: 'needs-correction' };
    }, { rollbackWhen: result => result.status === 'needs-correction' });
    assert.equal(result.status, 'needs-correction');
    assert.equal(repository.getEntity('a', 'kept').canonical_name, 'Lin');
    assert.equal(repository.getEntity('a', 'declined'), null);
    assert.deepEqual(repository.findEntitiesByName({ agentId: 'a', name: 'Wrong name' }), []);
    assert.equal(repository.getActorEntityBinding({ agentId: 'a', actorRole: 'other', actorKey: 'guest' }), null);
    repository.upsertEntity({ id: 'after', agentId: 'a', kind: 'place', canonicalName: 'Paris' });
  });
  assert.deepEqual(new Set(repository.listEntities('a').map(entity => entity.id)), new Set(['kept', 'after']));
});

test('a failed database commit rolls back and permits the next independent write', () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  assert.throws(() => repository.transaction(() => {
    database.exec('PRAGMA defer_foreign_keys=ON');
    database.prepare('INSERT INTO entity_names(entity_id,agent_id,kind,name_key) VALUES (?,?,?,?)')
      .run('missing-entity', 'a', 'place', 'orphan');
  }), /FOREIGN KEY/);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM entity_names').get().n, 0);
  assert.doesNotThrow(() => repository.upsertEntity({ id: 'valid', agentId: 'a', kind: 'place', canonicalName: 'Paris' }));
  assert.equal(repository.findEntitiesByName({ agentId: 'a', name: 'Paris' })[0].id, 'valid');
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
});


test("automatic graph creation and cleanup isolate reality within the existing exact world scope", () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  for (const [id,reality,worldId,worldFrame] of [['real-a','real','room-a','physical'],['real-b','real','room-a','physical'],['other-room','real','room-b','relational'],['imagined','hypothetical','room-a','physical']]) {
    repository.upsertMemory({ id, agentId: 'agent-test', kind: 'event', layer: 'episodic', content: 'A museum robot visit.',
      canonicalKey: 'museum:visit', reality, worldId, worldFrame, eventDate: '2026-07-01' });
    repository.upsertEmbedding({ memoryId: id, model: 'world-test', vector: [1,0] });
  }
  rebuildAssociationGraph({ repository, agentId: 'agent-test' });
  const edges = database.prepare("SELECT * FROM memory_edges WHERE provenance='association-builder-v1'").all();
  assert.ok(edges.some(edge => [edge.from_memory_id,edge.to_memory_id].includes('real-a') && [edge.from_memory_id,edge.to_memory_id].includes('real-b')));
  assert.ok(edges.every(edge => ![edge.from_memory_id,edge.to_memory_id].some(id => ['imagined','other-room'].includes(id))));
  repository.upsertEdge({ agentId: 'agent-test', fromMemoryId: 'real-a', toMemoryId: 'imagined', relation: 'associated_with', direction: 'undirected',
    weight: 1, confidence: 1, provenance: 'association-builder-v1' });
  updateAssociationGraph({ repository, agentId: 'agent-test', memoryIds: ['real-b'] });
  assert.equal(database.prepare("SELECT count(*) n FROM memory_edges WHERE provenance='association-builder-v1' AND (from_memory_id='imagined' OR to_memory_id='imagined')").get().n, 0);
});

test('a stored dream frame is used when deriving a memory world from real speech', () => {
  const candidate = { reality: 'fictional', world_frame: 'dream' };
  const source = { reality: 'real', world_id: 'chat', world_frame: 'relational' };
  assert.deepEqual(extractedMemoryWorld(candidate, source), { reality: 'fictional', worldId: 'chat', worldFrame: 'dream' });
});

test('real and default drafts inherit an explicit narrative source world', () => {
  const story = { world_id: 'story', world_frame: 'fictional' };
  for (const [source, reality, frame] of [
    [story, 'fictional', 'fictional'],
    [{ ...story, reality: 'roleplay' }, 'roleplay', 'fictional'],
    [{ ...story, world_frame: 'dream' }, 'fictional', 'dream'],
    [{ ...story, world_frame: 'hypothetical' }, 'hypothetical', 'hypothetical'],
  ]) {
    const expected = { reality, worldId: 'story', worldFrame: frame };
    for (const candidate of [{}, { reality: null }, { reality: 'real' }]) {
      assert.deepEqual(extractedMemoryWorld(candidate, source), expected);
    }
  }
  assert.deepEqual(extractedMemoryWorld({ reality: 'roleplay' }, story),
    { reality: 'roleplay', worldId: 'story', worldFrame: 'fictional' });
});

for (const removal of ['delete members', 'unlink members', 'edit world']) test(`retires a manually authored container association when we ${removal}`, () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'archive';
  const save = (id, kind, layer, content) => repository.upsertMemory({ id, agentId, kind, layer, content,
    reality: 'real', worldId: 'harbor', worldFrame: 'physical' });
  const topic = save('radio-topic', 'topic', 'semantic', 'Harbor relay radio coordination.');
  const related = save('handoff-topic', 'topic', 'semantic', 'Harbor relay radio handoffs.');
  const members = [save('night-shift', 'event', 'episodic', 'The night shift received its radio assignment.'),
    save('day-shift', 'event', 'episodic', 'The day shift tested its radio.')];
  for (const member of members) repository.linkMemoryToTopic({ agentId, memoryId: member.id, topicId: topic.id });
  const dispatch = save('dispatch', 'event', 'episodic', 'The harbor dispatch team transferred responsibility.');
  repository.linkMemoryToTopic({ agentId, memoryId: dispatch.id, topicId: related.id });
  repository.editMemoryManually({ agentId, memoryId: topic.id, patch: { title: 'Harbor relay coordination' } });
  for (const item of [topic, related]) repository.upsertEmbedding({ memoryId: item.id, model: 'container-fixture', vector: [1, 0] });
  updateStructureAssociations(repository, agentId);
  const association = () => database.prepare(`SELECT weight FROM memory_edges
    WHERE agent_id = ? AND provenance = 'structure-association-v1' AND relation = 'associated_with'`).get(agentId);
  assert.ok(association()?.weight > 0);
  if (removal === 'edit world') {
    repository.editMemoryManually({ agentId, memoryId: topic.id, patch: { reality: 'fictional', worldFrame: 'fictional' } });
  } else {
    for (const member of members) {
      if (removal === 'delete members') repository.setMemoryDeleted({ agentId, memoryId: member.id });
      else repository.unlinkMemoryFromTopic({ agentId, memoryId: member.id, topicId: topic.id });
      if (member === members[0]) assert.ok(association()?.weight > 0);
    }
  }
  assert.equal(association()?.weight, 0);
  assert.deepEqual(repository.expand(agentId, [related.id], { relations: ['associated_with'], maxDepth: 1 }).edges, []);
  assert.equal(repository.getMemory(topic.id).title, 'Harbor relay coordination');
});
