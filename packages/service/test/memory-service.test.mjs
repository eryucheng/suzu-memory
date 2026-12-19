import { extractionModelFixture } from '../../../test/support/extraction-fixtures.mjs';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from 'node:sqlite';
import { runImmediateMemoryMaintenance } from '@suzu-memory/maintenance';

import {
  MemoryRepository,
  inputEventContentHash,
  memoryRetrievalContextSourceHash,
  measureModelInputTokens,
  openMemoryDatabase,
  proposeMemoryStructure,
  proposeMemoryRelation,
  readOrganizationInput, SCHEMA_VERSION,
  sqliteFilePath,
  validateStructureMembership,
} from "@suzu-memory/core";

import {
  createMemoryService,
  resolveMemoryServicePaths,
} from "../src/index.mjs";

function temporaryDirectory() {
  return createTestDirectory(path.join(os.tmpdir(), "suzu-memory-service-"));
}

test('structure confirmation only records review and the confirmed contribution remains withdrawable', async () => {
  const options = { dataRoot: temporaryDirectory(), agentId: 'structure-withdrawal-owner' };
  const service = closeAfterTests(createMemoryService(options));
  const agentId = service.agentId;
  const candidate = { agentId, kind: 'topic', title: 'Studio visits', content: 'Two visits to the pottery studio.', memberIds: ['a', 'b'] };
  const { original, savedDuplicate } = service.withRepository(repository => {
    for (const [id, content] of [['a', 'The first visit to the pottery studio.'], ['b', 'A return visit to the pottery studio.'],
      ['manual-member', 'A piece was accepted for the museum display.']]) {
      repository.upsertMemory({ agentId, id, kind: 'event', layer: 'episodic', content });
    }
    const original = proposeMemoryStructure(repository, candidate);
    const savedDuplicate = repository.recordStructureProposal({ ...candidate, id: 'saved-duplicate', proposalHash: 'earlier-plan',
      content: 'Another summary from the same members.', metadata: { organizationInput: original.metadata.organizationInput } });
    return { original, savedDuplicate };
  });
  const topicId = original.result_memory_id;
  const topicMembers = () => service.withRepository(repository =>
    repository.listTopicMembers({ agentId, topicId }).map(memory => memory.id).sort());
  assert.deepEqual(topicMembers(), ['a', 'b']);
  const embeddingTasks = () => service.withRepository(repository => repository.listMaintenanceTasks(agentId, { taskTypes: ['memory-embedding'] })
    .filter(task => task.payload.memoryIds.includes(topicId)).map(task => task.id));
  const queued = embeddingTasks();
  const confirmed = service.resolveHighLevelProposal('structure', original.id, { action: 'accept', actor: 'confirmed-by' });
  assert.equal(confirmed.resolution.memory.id, topicId);
  assert.equal(confirmed.resolution.memory.content, candidate.content);
  assert.deepEqual(topicMembers(), ['a', 'b']);
  assert.deepEqual(embeddingTasks(), queued, 'Confirmation must not schedule the already-applied result again.');
  assert.equal(service.getReviewConsoleProposal('structure', original.id).permissions.canRevoke, true);

  const manualContent = 'The studio and the museum arranged a display.';
  service.editMemory(topicId, { content: manualContent });
  service.withRepository(repository => repository.linkMemoryToTopic({ agentId, topicId, memoryId: 'manual-member', provenance: 'human' }));
  const withdrawn = service.resolveHighLevelProposal('structure', original.id, { action: 'dismiss', actor: 'withdrawn-by' });
  assert.equal(withdrawn.resolution.proposal.review_state, 'dismissed');
  assert.equal(withdrawn.resolution.proposal.metadata.structureConfirmation.resolvedBy, 'confirmed-by');
  const reopened = closeAfterTests(createMemoryService(options));
  assert.equal(reopened.initialize().status, 'ready');
  assert.equal(reopened.getMemory(topicId).memory.content, manualContent);
  const recalled = await reopened.search('studio museum display', { anchors: [topicId], persistTrace: false });
  assert.ok(recalled.graph.selectedMemoryIds.includes(topicId));
  reopened.withRepository(repository => {
    const recovered = repository.getStructureProposal(agentId, savedDuplicate.id);
    assert.equal(recovered.review_state, 'dismissed');
    assert.equal(recovered.result_memory_id, null);
    assert.deepEqual(repository.listTopicMembers({ agentId, topicId }).map(memory => memory.id), ['manual-member']);
    const repeated = { ...candidate, memberIds: ['b', 'a'], title: 'Pottery studio visits', content: 'A pair of studio visits.' };
    assert.equal(proposeMemoryStructure(repository, repeated).id, original.id);
    assert.throws(() => validateStructureMembership(repository, repeated), { code: 'MEMORY_STRUCTURE_WITHDRAWN' });
    repository.editMemoryManually({ agentId, memoryId: 'a', patch: { content: 'The first visit included a new ceramics exhibition.' } });
    assert.notEqual(proposeMemoryStructure(repository, repeated).id, original.id, 'A new version of the underlying evidence can be evaluated.');
  });
});

test('organization service reruns both phases for changed evidence, including restore, and reuses unchanged results', async () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: 'organization-owner' }));
  const agentId = service.agentId;
  const originals = { closed: 'The museum was closed.', cancelled: 'Lin cancelled the visit.' };
  const source = { agentId, sourceKind: 'conversation', externalId: 'visit', recordedAt: '2026-10-01T00:00:00Z',
    content: 'Because the museum was closed, Lin cancelled the visit.' };
  service.withRepository(repository => {
    const evidence = repository.upsertSource(source);
    for (const [id, content] of Object.entries(originals)) {
      repository.upsertMemory({ agentId, id, kind: 'event', layer: 'episodic', content, subjectRole: 'user', subjectKey: 'Lin' });
      repository.linkSource(id, evidence.id);
    }
    runImmediateMemoryMaintenance({ repository, agentId, batchId: 'first-pass', memoryIds: Object.keys(originals),
      followUpTaskTypes: ['structure-proposal'], planConsolidation: false });
  });
  const calls = [];
  const generator = async request => { calls.push(request); return { output: { proposals: [] } }; };
  const run = () => service.runSemanticMaintenance({ processInputEvents: false, generator: null, structureGenerator: generator,
    retrievalContextGenerator: null, flushStructure: true, maximumTasks: 20 });
  const bothPhases = async () => {
    const start = calls.length;
    await run();
    assert.deepEqual(calls.slice(start).map(request => request.schemaName).sort(),
      ['memory-relation-proposals-v2', 'memory-structure-proposals-v2']);
  };
  await bothPhases();
  await run();
  assert.equal(calls.length, 2);
  for (const id of Object.keys(originals)) service.editMemory(id, { importance: 0.9 });
  await run();
  assert.equal(calls.length, 2, 'Score-only edits must not regenerate organization.');
  for (const id of Object.keys(originals)) service.editMemory(id, { content: `Correction: ${id} happened for another reason.` });
  await bothPhases();
  for (const [id, content] of Object.entries(originals)) service.editMemory(id, { content });
  await bothPhases();
  for (const id of Object.keys(originals)) service.deleteMemory(id);
  for (const id of Object.keys(originals)) service.restoreMemory(id);
  await bothPhases();
  service.withRepository(repository => repository.upsertSource({ ...source, content: 'Correction: the visit was cancelled because of rain.' }));
  await bothPhases();
  assert.match(calls.at(-1).input, /because of rain/);
  service.withRepository(repository => repository.upsertSource(source));
  await bothPhases();
  const count = calls.length;
  service.withRepository(repository => repository.upsertSource(source));
  await run();
  assert.equal(calls.length, count, 'An identical source write must not trigger another generation.');
  const plans = service.withRepository(repository => repository.listConsolidationRuns(agentId));
  assert.equal(plans.filter(plan => plan.status === 'no_proposals').length, 6);
});

test('service applies causal maintenance without review and recovers an unapplied result before normal recall', async () => {
  const options = { dataRoot: temporaryDirectory(), agentId: 'causal-owner' };
  const service = closeAfterTests(createMemoryService(options));
  const agentId = service.agentId;
  const source = service.withRepository(repository => {
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'closure',
      content: 'Because the access gate failed, the museum visit was cancelled.' });
    for (const [id, content] of [['cause', 'The access gate failed.'], ['effect', 'The museum visit was cancelled.']]) {
      repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content });
      repository.linkSource(id, source.id);
    }
    runImmediateMemoryMaintenance({ repository, agentId, batchId: 'causal', memoryIds: ['cause', 'effect'],
      followUpTaskTypes: ['structure-proposal'], planConsolidation: false });
    return source;
  });
  const generator = async request => ({ output: { proposals: request.schemaName === 'memory-relation-proposals-v2'
    ? [{ relation: 'causes', fromMemoryId: 'cause', toMemoryId: 'effect', evidenceSourceIds: [source.id],
      confidence: 1, rationale: source.content }] : [] } });
  await service.runSemanticMaintenance({ processInputEvents: false, generator: null, structureGenerator: generator,
    retrievalContextGenerator: null, flushStructure: true, maximumTasks: 20 });
  const proposal = service.withRepository(repository => repository.listRelationProposals(agentId)[0]);
  assert.equal(proposal.review_state, 'pending');
  assert.ok(proposal.result_edge_id);
  const recalled = await service.search('museum visit cancelled', { persistTrace: false, reactivate: false });
  assert.ok(recalled.graph.selectedMemoryIds.includes('cause'));
  const detail = service.getReviewConsoleProposal('relation', proposal.id);
  assert.equal(detail.applied, true);
  service.withRepository((_repository, database) => database.prepare('DELETE FROM memory_edges WHERE id = ?').run(proposal.result_edge_id));
  const reader = closeAfterTests(createMemoryService({ ...options, readOnly: true }));
  assert.equal(reader.initialize().pendingRelationMaterialization, null);
  assert.equal(reader.getHighLevelProposal('relation', proposal.id).proposal.result_edge_id, null);
  const restarted = closeAfterTests(createMemoryService(options));
  assert.equal(restarted.initialize().pendingRelationMaterialization.materialized, 1);
  assert.equal(restarted.getHighLevelProposal('relation', proposal.id).proposal.review_state, 'pending');
  restarted.resolveHighLevelProposal('relation', proposal.id, { action: 'dismiss' });
  assert.equal(restarted.getReviewConsoleProposal('relation', proposal.id).applied, false);
  const duplicate = restarted.withRepository(repository => proposeMemoryRelation(repository, { agentId, relation: 'causes',
    fromMemoryId: 'cause', toMemoryId: 'effect', evidenceSourceIds: [source.id], rationale: 'Repeated result.' }));
  assert.equal(duplicate.review_state, 'dismissed');
  const after = await restarted.search('museum visit cancelled', { persistTrace: false, reactivate: false });
  assert.ok(!after.graph.selectedMemoryIds.includes('cause'));
});

function seedMemory(service) {
  const database = closeAfterTests(openMemoryDatabase(service.paths.databasePath));
  try {
    const repository = new MemoryRepository(database);
    repository.upsertMemory({
      id: "event-museum",
      agentId: service.agentId,
      kind: "event",
      layer: "long_term",
      title: "科技馆之行",
      content: "用户上周六去了科技馆，并参观了机器人展。",
      subjectRole: "user",
      subjectKey: "user:test",
      reality: "real",
      evidenceMode: "explicit",
      eventDate: "2026-07-25",
      recordedAt: "2026-07-25T12:00:00.000Z",
      status: "active",
    });
  } finally {
    database.close();
  }
}

function inputEvent(eventId = "service-event-1") {
  return {
    protocolVersion: 1,
    eventId,
    eventType: "conversation.turn",
    occurredAt: "2026-08-04T03:00:00.000Z",
    actor: { role: "user", id: "user", name: "User" },
    content: { text: "这条消息先进入事件日志，再异步整理成记忆。" },
  };
}

function generatedEventCandidate() {
  return {
    kind: "event",
    title: "建立维护流水线",
    content: "用户明确记录了三类长期记忆维护任务。",
    subjectRole: "user",
    subjectName: "User",
    actorRoles: [
      { role: "experiencer", actorRole: "user", actorName: "User", confidence: 1 },
    ],
    canonicalKey: "",
    stateFamily: "not_applicable",
    stateLabel: "",
    reality: "real",
    evidenceMode: "explicit",
    temporalState: "historical",
    revisionAction: "add",
    eventDate: "2026-08-04",
    eventStart: "2026-08-04T03:00:00.000Z",
    eventEnd: "",
    confidence: 0.95,
    importance: 0.75,
    sourceRefs: ["M0001"],
  };
}

test('archived third-party mentions resolve existing people in recall and model replies', async () => {
  const options = { dataRoot: temporaryDirectory(), agentId: 'ordinary-person-recall' };
  const service = closeAfterTests(createMemoryService(options));
  const name = '小林';
  const search = (memory, query, request = {}) => memory.search(query, {
    now: '2026-08-06T03:00:00.000Z', persistTrace: false, ...request,
  });
  const archive = async (id, occurredAt, text, generator) => {
    service.appendEvent({ ...inputEvent(id), occurredAt, content: { text } });
    const result = await service.processPendingEvents({ now: occurredAt, generator });
    assert.equal(result.memoriesStored, 1);
    return result.candidateResults[0].memoryId;
  };
  const eventDraft = (ref, title, content) => ({
    classification: { category: 'event' }, subject: { ref }, actors: [], title, content, reality: 'real',
    evidenceMode: 'explicit', temporalState: 'historical', time: null, confidence: .95, importance: .8,
    evidence: ['M0001'],
  });

  const firstText = '小林今天修好了一台胶卷相机。';
  const first = await archive('person-introduction', '2026-08-04T03:00:00Z', firstText, async () => ({
    output: {
      entities: [{ ref: 'E1', kind: 'person', name, aliases: [], evidence: { sourceRef: 'M0001', quote: name } }],
      memories: [eventDraft('E1', '小林修好胶卷相机', firstText)],
    },
  }));
  const personId = service.withRepository(repository => repository.listMemoryEntities(first)
    .find(entity => entity.kind === 'person' && entity.canonical_name === name)?.id, { readOnly: true });
  assert.ok(personId);

  const second = await archive('person-follow-up', '2026-08-05T03:00:00Z', '小林今天给相机换了皮套。', async request => {
    const table = /【人物表】\r?\n([^\r\n]+)/u.exec(request.modelInput);
    assert.ok(table);
    const ref = Object.entries(JSON.parse(table[1]).people).find(([, labels]) => labels.includes(name))?.[0];
    assert.ok(ref);
    return { output: { memories: [eventDraft(ref, `⟦${ref}⟧给相机换皮套`, `⟦${ref}⟧今天给相机换了皮套。`)] } };
  });
  const third = service.withRepository(repo => {
    const src = repo.upsertSource({ agentId: options.agentId, sourceKind: 'conversation_turn', externalId: 'person-pronoun', content: '她把相机收进了防潮箱。', occurredAt: '2026-08-05T04:00:00Z', knownAt: '2026-08-05T04:00:00Z' });
    const mem = repo.upsertMemory({ agentId: options.agentId, kind: 'event', layer: 'episodic', title: '收纳相机', content: { text: '人物把相机收进了防潮箱。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: personId }] }, knownAt: '2026-08-05T04:00:00Z', recordedAt: '2026-08-05T04:00:00Z' });
    repo.linkSource(mem.id, src.id);
    return mem.id;
  });
  service.close();
  const reopened = closeAfterTests(createMemoryService(options));
  const recall = await search(reopened, name);
  assert.deepEqual(recall.trace.matchedEntityIds, [personId]);
  assert.match(recall.records.find(record => record.memoryId === first)?.text, /小林今天修好了一台胶卷相机/u);
  assert.match(recall.records.find(record => record.memoryId === second)?.text, /小林今天给相机换了皮套/u);
  const reply = reopened.prepareModelReply(recall);
  try {
    const ref = /(⟦P[1-9]\d*⟧)今天给相机换了皮套/u.exec(reply.context)?.[1];
    assert.ok(ref);
    assert.equal(reply.decode(ref + '换了皮套。'), '小林换了皮套。');
  } finally { reply.close(); }
  const historical = await search(reopened, name, { now: '2026-08-03T03:00:00.000Z', time: { order: 'latest', topic: name } });
  assert.deepEqual(historical.trace.matchedEntityIds, []);
  reopened.reviseEvent('person-introduction', { action: 'retract', now: '2026-08-06T02:00:00.000Z' });
  assert.deepEqual((await search(reopened, name)).trace.matchedEntityIds, [personId]);
  reopened.reviseEvent('person-follow-up', { action: 'retract', now: '2026-08-06T02:30:00.000Z' });
  assert.deepEqual((await search(reopened, name)).trace.matchedEntityIds, []);
  const byId = await search(reopened, '防潮箱', { personEntityIds: [personId] });
  assert.doesNotMatch(byId.records.find(record => record.memoryId === third)?.text, /小林/u);
});

test("service resolves one portable Agent scope and initializes the existing schema", () => {
  const dataRoot = temporaryDirectory();
  const paths = resolveMemoryServicePaths({ dataRoot, agentId: "agent-test" });
  assert.equal(paths.databasePath, path.join(dataRoot, "agents", "agent-test", "memory", "memory.db"));

  const service = closeAfterTests(createMemoryService({ dataRoot, agentId: "agent-test" }));
  const status = service.initialize();
  assert.equal(status.status, "ready");
  assert.equal(status.agentId, "agent-test");
  assert.equal(status.memoryCount, 0);
  assert.equal(status.identityStructure.relationshipLabel, "关系");
  assert.ok(status.identityStructure.userEntityId);
  assert.ok(status.identityStructure.companionEntityId);
  assert.ok(status.identityStructure.relationshipId);
  assert.equal(status.database.schemaVersion, status.database.expectedSchemaVersion);
  const identity = service.withRepository((repository) => ({
    actors: repository.listActorEntityBindings(service.agentId),
    relationships: repository.listRelationships(service.agentId),
  }), { readOnly: true });
  assert.equal(identity.actors.length, 2);
  assert.equal(identity.relationships.length, 1);
  assert.equal(identity.relationships[0].members.length, 2);
});

test('ordinary service reads preserve initialized identities and leave the database unchanged', () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: 'agent-test' }));
  const initialized = service.initialize();
  const observer = closeAfterTests(new DatabaseSync(service.paths.databasePath, { readOnly: true }));
  const revision = () => observer.prepare('PRAGMA data_version').get().data_version;
  const before = revision();
  assert.equal(service.listMemories().total, 0);
  assert.equal(service.listInputEvents().total, 0);
  assert.deepEqual(service.info().identityStructure, initialized.identityStructure);
  assert.equal(revision(), before);
});

test('read-only service opens existing data without identity writes and rejects writes through repository callbacks', async t => {
  const options = { dataRoot: temporaryDirectory(), agentId: 'read-only-test' };
  const writer = closeAfterTests(createMemoryService({ ...options, defaults: { relationshipLabel: 'original' } }));
  writer.initialize();
  seedMemory(writer);
  const reader = closeAfterTests(createMemoryService({ ...options, readOnly: true, defaults: { relationshipLabel: 'query-label' } }));
  t.after(async () => { await reader.close(); await writer.close(); fs.rmSync(options.dataRoot, { recursive: true, force: true }); });
  assert.equal(reader.initialize().identityStructure, null);
  assert.throws(() => reader.backupDatabase(), /Read-only memory service/);
  assert.throws(() => reader.restoreDatabaseBackup('missing', { confirmAgentId: reader.agentId }), /Read-only memory service/);
  assert.throws(() => reader.importDatabaseAsAgent('missing', { confirmAgentId: reader.agentId }), /Read-only memory service/);
  assert.throws(() => reader.withRepository((_repository, db) => db.exec("UPDATE memory_nodes SET content='overwritten'")), /readonly|read.only/i);
  await assert.rejects(reader.search('科技馆'), /Read-only memory service/);
  const result = await reader.search('科技馆', { persistTrace: false, reactivate: false });
  assert.equal(result.status, 'ready');
  assert.equal(reader.listRetrievalTraces().length, 0);
  assert.equal(reader.withRepository(repository => repository.listRelationships(reader.agentId)[0].label), 'original');
  assert.equal(reader.getMemory('event-museum').memory.content, '用户上周六去了科技馆，并参观了机器人展。');
});

test('read-only initialization does not create a missing database', () => {
  const dataRoot = temporaryDirectory();
  try {
    const reader = closeAfterTests(createMemoryService({ dataRoot, agentId: 'missing', readOnly: true }));
    assert.throws(() => reader.initialize(), /unable to open|cannot open/i);
    assert.equal(fs.existsSync(reader.paths.databasePath), false);
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }); }
});

test("service reuses repository editing, deletion, restoration and provenance detail", () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  service.initialize();
  seedMemory(service);

  assert.equal(service.listMemories().total, 1);
  assert.equal(service.getMemory("event-museum").memory.title, "科技馆之行");
  const edited = service.editMemory("event-museum", { title: "上周六的科技馆" }, {
    reason: "测试人工纠正",
  });
  assert.equal(edited.title, "上周六的科技馆");
  assert.equal(service.getMemory("event-museum").mutations[0].action, "edit");

  assert.equal(service.deleteMemory("event-museum").status, "deleted");
  assert.equal(service.listMemories().total, 0);
  assert.equal(service.restoreMemory("event-museum").status, "active");
  assert.equal(service.listMemories().total, 1);
});

test("service persists the real retriever trace without changing retrieval behavior", async () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  service.initialize();
  seedMemory(service);

  const result = await service.search("记得我上周六去科技馆吗", {
    now: "2026-07-30T12:00:00.000Z",
    reactivate: true,
  });
  assert.equal(result.status, "ready");
  assert.equal(result.fragments[0].memoryId, "event-museum");
  assert.equal(result.trace.persisted, true);
  assert.ok(result.trace.id);
  assert.equal(result.trace.metadata.naturalDecay.enabled, true);
  assert.equal(
    result.trace.metadata.naturalDecay.configurationVersion,
    "companion-natural-decay-v3",
  );
  assert.equal(result.trace.metadata.naturalDecay.model, "shifted-power-law");
  assert.equal(result.trace.metadata.naturalDecay.floor, 0.88);
  assert.equal(result.trace.metadata.naturalDecay.maximumScoreReduction, 0.04);
  assert.equal(result.trace.metadata.naturalDecay.equivalentHalfLifeDays, 90);
  assert.equal(result.trace.metadata.plasticity.enabled, false);
  assert.equal(result.trace.metadata.recallReactivation.enabled, true);
  assert.equal(
    result.trace.metadata.recallReactivation.configurationVersion,
    "companion-recall-reactivation-v2",
  );
  assert.equal(result.trace.metadata.recallReactivation.model, "shifted-power-law");
  assert.equal(result.trace.metadata.recallReactivation.equivalentHalfLifeDays, 30);
  assert.equal(result.trace.reactivation.status, "applied");
  assert.equal(result.trace.reactivation.applied, 1);
  const stateAfterFirstRecall = service.withRepository(
    (repository) => repository.getMemoryRecallReactivationState(
      service.agentId,
      "event-museum",
    ),
    { readOnly: true },
  );
  assert.equal(stateAfterFirstRecall.activation_count, 1);

  const recalledAgain = await service.search("记得我上周六去科技馆吗", {
    now: "2026-07-30T13:00:00.000Z",
    reactivate: true,
  });
  assert.ok(recalledAgain.candidates[0].recallReactivation.scoreAdjustment > 0);
  const stateAfterSecondRecall = service.withRepository(
    (repository) => repository.getMemoryRecallReactivationState(
      service.agentId,
      "event-museum",
    ),
    { readOnly: true },
  );
  assert.equal(stateAfterSecondRecall.activation_count, 2);
  assert.equal(service.listRetrievalTraces().length, 2);
});

test("trace persistence and activation can be selected independently", async () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  service.initialize();
  seedMemory(service);
  const options = { now: "2026-07-30T12:00:00.000Z" };
  await service.search("科技馆", { ...options, persistTrace: false, reactivate: false });
  assert.equal(service.listRetrievalTraces().length, 0);
  const logged = await service.search("科技馆", { ...options, persistTrace: true });
  assert.equal(logged.trace.reactivation.status, "disabled");
  assert.equal(service.listRetrievalTraces().length, 1);
  assert.equal(service.withRepository(repository => repository.getMemoryRecallReactivationState(service.agentId, "event-museum")), null);
  const activated = await service.search("科技馆", { ...options, persistTrace: false, reactivate: true, activationId: "message-a" });
  assert.equal(activated.trace.persisted, false);
  assert.equal(activated.trace.reactivation.applied, 1);
  assert.equal(service.listRetrievalTraces().length, 1);
  const replay = await service.search("科技馆", { ...options, persistTrace: false, reactivate: true, activationId: "message-a" });
  assert.equal(replay.trace.reactivation.applied, 0);
  assert.equal(service.withRepository(repository => repository.getMemoryRecallReactivationState(service.agentId, "event-museum")).activation_count, 1);
  service.reactivateRecall({ activationId: "message-b", memoryIds: ["event-museum"], now: options.now });
  const state = service.withRepository(repository => repository.getMemoryRecallReactivationState(service.agentId, "event-museum"));
  const reopened = closeAfterTests(createMemoryService({ dataRoot: service.paths.dataRoot, agentId: service.agentId }));
  assert.equal(reopened.reactivateRecall({ activationId: "message-a", memoryIds: ["event-museum"], now: options.now }).applied, 0);
  assert.deepEqual(reopened.withRepository(repository => repository.getMemoryRecallReactivationState(service.agentId, "event-museum")), state);
  assert.equal(reopened.withRepository(repository => repository.getMemoryRecallReactivationState(service.agentId, "event-museum")).activation_count, 2);
  assert.equal(reopened.reactivateRecall({ activationId: "policy-off", memoryIds: ["event-museum"],
    options: { recallReactivation: { enabled: false } } }).status, "disabled");
  assert.equal(reopened.withRepository(repository => repository.getMemoryRecallReactivationState(service.agentId, "event-museum")).activation_count, 2);
  await assert.rejects(service.search("科技馆", { ...options, persistTrace: false, reactivate: true }), /stable activationId/);
});

test("service scopes explicit worlds end-to-end without breaking unscoped callers", async () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  service.initialize();
  const database = closeAfterTests(openMemoryDatabase(service.paths.databasePath));
  try {
    const repository = new MemoryRepository(database);
    for (const value of [
      {
        id: "physical-museum",
        worldId: "daily-life",
        worldFrame: "physical",
        content: "用户在现实中去了科技馆看机器人展。",
      },
      {
        id: "fictional-museum",
        worldId: "novel-city",
        worldFrame: "fictional",
        content: "小说里的角色去了科技馆看机器人展。",
      },
    ]) {
      repository.upsertMemory({
        id: value.id,
        agentId: service.agentId,
        kind: "event",
        layer: "long_term",
        title: "科技馆",
        content: value.content,
        subjectRole: "user",
        subjectKey: "user:test",
        reality: value.worldFrame === "physical" ? "real" : "fictional",
        worldId: value.worldId,
        worldFrame: value.worldFrame,
        evidenceMode: "explicit",
        eventDate: "2026-07-25",
        recordedAt: "2026-07-25T12:00:00.000Z",
        status: "active",
      });
    }
  } finally {
    database.close();
  }

  const ids = (result) => new Set(result.candidates.map((candidate) => candidate.memoryId));
  const scoped = await service.search("科技馆里的机器人展", {
    world: { id: "daily-life", frame: "physical" },
    persistTrace: false,
    options: { maximumCandidates: 10, maximumReturnedCandidates: 10 },
  });
  assert.equal(scoped.status, "ready");
  assert.deepEqual([...ids(scoped)], ["physical-museum"]);

  const crossWorld = await service.search("科技馆里的机器人展", {
    world: { id: "daily-life", frame: "physical" },
    allowCrossWorld: true,
    persistTrace: false,
    options: { maximumCandidates: 10, maximumReturnedCandidates: 10 },
  });
  assert.deepEqual(ids(crossWorld), new Set(["physical-museum", "fictional-museum"]));

  const unscoped = await service.search("科技馆里的机器人展", {
    persistTrace: false,
    options: { maximumCandidates: 10, maximumReturnedCandidates: 10 },
  });
  assert.deepEqual(ids(unscoped), new Set(["physical-museum", "fictional-museum"]));
});

test("service allows an explicit retrieval configuration to disable product natural decay", async () => {
  const service = closeAfterTests(createMemoryService({
    dataRoot: temporaryDirectory(),
    agentId: "agent-test",
    defaults: { retrieval: { naturalDecay: { enabled: false } } },
  }));
  service.initialize();
  seedMemory(service);

  const result = await service.search("记得我上周六去科技馆吗", {
    now: "2026-07-30T12:00:00.000Z",
  });
  assert.equal(result.status, "ready");
  assert.deepEqual(result.trace.metadata.naturalDecay, { enabled: false });
  assert.equal(result.candidates[0].naturalDecay, null);
  assert.equal(result.trace.metadata.seedRouting.candidates[0].naturalDecay, null);
});

test("service exposes the existing structured brain snapshot", () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  service.initialize();
  seedMemory(service);
  const snapshot = service.brainSnapshot({ cachePath: "" });
  assert.equal(snapshot.status, "ready");
  assert.equal(snapshot.nodes.some((node) => node.id === "event-museum"), true);
  assert.deepEqual(
    snapshot.nodes
      .filter((node) => node.graphNodeType)
      .map((node) => node.id)
      .sort(),
    ["topology:actor:user:user%3Atest", "topology:agent"],
  );
});

test("service exposes a durable full association-graph rebuild", () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  service.initialize();
  service.withRepository((repository) => {
    for (const [id, eventDate] of [
      ["rebuild-first", "2026-08-01"],
      ["rebuild-second", "2026-08-02"],
    ]) {
      repository.upsertMemory({
        id,
        agentId: service.agentId,
        kind: "event",
        layer: "episodic",
        content: "两条记忆都和科技馆有关。",
        eventDate,
      });
      repository.upsertEmbedding({
        memoryId: id,
        model: "test-embedding",
        vector: [1, 0],
      });
    }
  });
  const rebuilt = service.rebuildAssociationGraph();
  assert.equal(rebuilt.status, "completed");
  assert.equal(rebuilt.associationEdges, 1);
  assert.equal(service.brainSnapshot({ cachePath: "" }).edges.some((edge) => (
    edge.relation === "associated_with"
  )), true);
});

test("service recalls a materialized pending episode before opening review and confirmation preserves it", async () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  service.initialize();
  const proposal = service.withRepository((repository) => {
    for (const [id, content] of [
      ["event-museum", "用户去了科技馆。"],
      ["event-dinner", "用户参观后吃了晚饭。"],
    ]) {
      repository.upsertMemory({
        id,
        agentId: service.agentId,
        kind: "event",
        layer: "episodic",
        content,
        subjectRole: "user",
        subjectKey: "user",
      });
    }
    const source = repository.upsertSource({
      agentId: service.agentId,
      sourceKind: "conversation",
      externalId: "source-museum",
      occurredAt: "2026-07-25T09:00:00.000Z",
      speaker: "User",
      content: "我今天去了科技馆，回来以后还去吃了晚饭。",
    });
    repository.linkSource("event-museum", source.id, "verbatim", {
      authority: "subject_firsthand",
      sourceTrust: 0.95,
      evidenceStrength: 1,
      provenance: "service-review-console-test",
    });
    return proposeMemoryStructure(repository, {
      agentId: service.agentId,
      batchId: "service-structure-review",
      kind: "episode",
      title: "科技馆之行",
      content: "科技馆参观和之后的晚饭属于同一次出行。",
      subjectRole: "user",
      subjectKey: "user",
      eventDate: "2026-07-25",
      memberIds: ["event-museum", "event-dinner"],
      confidence: 0.9,
    });
  });

  const episodeId = proposal.result_memory_id;
  const recall = () => service.search("还记得科技馆和之后的晚饭吗", { persistTrace: false });
  assert.ok((await recall()).graph.selectedMemoryIds.includes(episodeId));
  const provisional = service.getMemory(episodeId).memory;
  assert.equal(provisional.metadata.structureReviewState, "pending");

  const pending = service.listHighLevelProposals();
  assert.equal(pending.total, 1);
  assert.equal(pending.items[0].type, "structure");
  assert.equal(service.getHighLevelProposal("structure", proposal.id).id, proposal.id);
  const consoleOverview = service.reviewConsoleOverview({ now: "2026-08-05T10:00:00.000Z" });
  assert.equal(consoleOverview.status, "ready");
  assert.equal(consoleOverview.counts.reviews, 1);
  assert.equal(consoleOverview.storage.activeDatabase.status, "valid");
  assert.equal(consoleOverview.storage.backups.status, "missing");
  const consoleDetail = service.getReviewConsoleProposal("structure", proposal.id);
  assert.equal(consoleDetail.writePreview.title, "科技馆之行");
  assert.deepEqual(
    consoleDetail.members.map((item) => item.memory.id),
    ["event-museum", "event-dinner"],
  );
  assert.equal(consoleDetail.evidence[0].content, "我今天去了科技馆，回来以后还去吃了晚饭。");
  assert.equal(consoleDetail.evidence[0].speaker, "User");
  assert.equal(consoleDetail.permissions.canAccept, true);
  assert.equal(consoleDetail.proposal.result_memory_id, episodeId);
  const accepted = service.resolveHighLevelProposal("structure", proposal.id, {
    action: "accept",
    actor: "human:test",
    reason: "同一次出行。",
  });
  assert.equal(accepted.resolution.status, "accepted");
  const confirmed = service.getMemory(episodeId).memory;
  assert.equal(accepted.resolution.memory.id, episodeId);
  assert.equal(confirmed.metadata.structureReviewState, "accepted");
  assert.equal(confirmed.title, provisional.title);
  assert.equal(confirmed.content, provisional.content);
  assert.deepEqual(accepted.maintenance.queued, []);
  assert.ok((await recall()).graph.selectedMemoryIds.includes(episodeId));
  assert.equal(service.listHighLevelProposals().total, 0);
  assert.equal(service.listHighLevelProposals({ reviewStates: ["accepted"] }).total, 1);
});

test("service exposes terminal maintenance failures in the human review queue", () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  service.initialize();
  const task = service.withRepository((repository) => {
    repository.upsertMemory({
      id: "event-maintenance-review",
      agentId: service.agentId,
      kind: "event",
      layer: "direct",
      content: "需要保留的原始事件。",
      subjectRole: "user",
      subjectKey: "user",
      reality: "real",
      evidenceMode: "explicit",
      temporalState: "historical",
    });
    const queued = repository.enqueueMaintenanceTask({
      agentId: service.agentId,
      lane: "semantic",
      taskType: "retrieval-context",
      payload: { memoryIds: ["event-maintenance-review"] },
      maxAttempts: 3,
    });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const claimed = repository.claimMaintenanceTasks({
        agentId: service.agentId,
        lane: "semantic",
        workerId: `worker-${attempt}`,
      }).tasks[0];
      repository.failMaintenanceTask({
        agentId: service.agentId,
        taskId: claimed.id,
        workerId: `worker-${attempt}`,
        errorMessage: `critic failure ${attempt}`,
        errorDetails: { stage: "critic", memoryIds: ["event-maintenance-review"] },
        result: {
          policyVersion: "retrieval-context-v1",
          failures: [{
            memoryIds: ["event-maintenance-review"],
            stage: "critic",
            error: `critic failure ${attempt}`,
            sourceHash: memoryRetrievalContextSourceHash(
              repository.getMemory("event-maintenance-review"),
            ),
            candidate: {
              context: "这条记忆用于回答用户要求保留的原始事件。",
              queryTerms: ["保留的原始事件"],
              provider: "fake",
              model: "fake-context-model",
              requestId: `proposal-${attempt}`,
            },
          }],
        },
      });
    }
    return repository.getMaintenanceTask(service.agentId, queued.id);
  });
  assert.equal(task.review_state, "pending");
  const pending = service.listHighLevelProposals({ types: ["maintenance-failure"] });
  assert.equal(pending.total, 1);
  assert.equal(pending.items[0].proposal.failureHistory.length, 3);
  const detail = service.getReviewConsoleProposal("maintenance-failure", task.id);
  assert.equal(detail.writePreview.content, "这条记忆用于回答用户要求保留的原始事件。");
  assert.equal(detail.maintenanceFailure.lastError, "critic failure 3");
  assert.equal(detail.maintenanceFailure.history.length, 3);
  assert.deepEqual(detail.members.map((item) => item.memory.id), ["event-maintenance-review"]);
  assert.equal(detail.permissions.canAccept, true);
  const resolution = service.resolveHighLevelProposal("maintenance-failure", task.id, {
    action: "accept",
    actor: "human:test",
    reason: "Provider 已恢复。",
  });
  assert.equal(resolution.maintenance.status, "completed-by-human");
  assert.equal(resolution.resolution.task.status, "completed");
  assert.equal(resolution.resolution.task.attempt_count, 3);
  assert.equal(resolution.resolution.applied.length, 1);
  assert.equal(service.withRepository((repository) => (
    repository.getCurrentMemoryRetrievalContext("event-maintenance-review").context_text
  ), { readOnly: true }), "这条记忆用于回答用户要求保留的原始事件。");
});

test("service exposes quarantined input with its original text for human review", async () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  service.appendEvent({
    protocolVersion: 1,
    eventId: "quarantined-input-event",
    eventType: "conversation.turn",
    occurredAt: "2026-08-06T02:00:00.000Z",
    actor: { role: "user", id: "user" },
    content: { text: "x".repeat(200) },
  });
  const result = await service.processPendingEvents({ maximumContentCharacters: 10 });
  assert.equal(result.status, "quarantined");
  const pending = service.listHighLevelProposals({ types: ["maintenance-failure"] });
  assert.equal(pending.total, 1);
  const task = pending.items[0].proposal;
  assert.equal(task.task_type, "input-event-quarantine");
  const detail = service.getReviewConsoleProposal("maintenance-failure", task.id);
  assert.equal(detail.writePreview.kind, "input-event-quarantine");
  assert.equal(detail.evidence.length, 1);
  assert.equal(detail.evidence[0].content, "x".repeat(200));
  assert.equal(detail.permissions.canAccept, true);
  const resolution = service.resolveHighLevelProposal("maintenance-failure", task.id, {
    action: "accept",
    actor: "human:test",
    reason: "确认此原始输入需要人工处理。",
  });
  assert.equal(resolution.resolution.task.review_state, "accepted");
  const archived = service.listInputEvents({ statuses: ["archived"] });
  assert.equal(archived.items[0].processing_disposition, "quarantined");
});

test("service exposes exhausted retrospective consolidation without discarding base memories", () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  service.initialize();
  const run = service.withRepository((repository) => {
    for (const id of ["consolidation-trigger", "consolidation-history", "consolidation-local-history"]) {
      repository.upsertMemory({
        id,
        agentId: service.agentId,
        kind: "event",
        layer: "episodic",
        content: `${id} 的原始事件仍应保留。`,
      });
    }
    const created = repository.recordConsolidationRun({
      id: "consolidation-review-run",
      agentId: service.agentId,
      policyVersion: "test-v1",
      triggerIds: ["consolidation-trigger"],
      candidateIds: ["consolidation-history"],
      inputHash: "consolidation-review-input",
      maxAttempts: 1,
    });
    const claimed = repository.claimConsolidationRun({
      agentId: service.agentId,
      runId: created.id,
      workerId: "failed-consolidation-worker",
    });
    repository.checkpointConsolidationRun({ agentId: service.agentId, runId: claimed.id, workerId: "failed-consolidation-worker",
      progress: { organizationInput: readOrganizationInput(repository, service.agentId,
        ["consolidation-trigger", "consolidation-local-history"]) } });
    return repository.failConsolidationRun({
      agentId: service.agentId,
      runId: claimed.id,
      workerId: "failed-consolidation-worker",
      errorMessage: "retrospective provider failed",
      errorDetails: { stage: "retrospective-consolidation" },
    });
  });
  assert.equal(run.status, "failed");
  assert.equal(run.review_state, "pending");
  const pending = service.listHighLevelProposals({ types: ["maintenance-failure"] });
  assert.equal(pending.total, 1);
  assert.equal(pending.items[0].id, run.id);
  const detail = service.getReviewConsoleProposal("maintenance-failure", run.id);
  assert.equal(detail.maintenanceFailure.lastError, "retrospective provider failed");
  assert.equal(detail.maintenanceFailure.history.length, 1);
  assert.deepEqual(
    detail.members.map((item) => item.memory.id).sort(),
    ["consolidation-local-history", "consolidation-trigger"],
  );
  assert.equal(detail.permissions.canAccept, false);
  assert.equal(detail.permissions.canDismiss, true);
  const resolution = service.resolveHighLevelProposal("maintenance-failure", run.id, {
    action: "dismiss",
    actor: "human:test",
    reason: "基础记忆已保留，本次不继续生成高层关系。",
  });
  assert.equal(resolution.resolution.run.status, "cancelled");
  assert.equal(resolution.resolution.run.review_state, "dismissed");
  assert.ok(service.withRepository((repository) => (
    repository.getMemory("consolidation-trigger")
  ), { readOnly: true }));
});

test("service keeps base evidence, retries enrichment three times, and lets a human decide the existing candidate", async () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  service.initialize();
  const seeded = service.withRepository((repository) => {
    const source = repository.upsertSource({
      agentId: service.agentId,
      sourceKind: "transcript-message",
      externalId: "state-review-source",
      occurredAt: "2026-08-05T08:00:00.000Z",
      knownAt: "2026-08-05T08:00:00.000Z",
      recordedAt: "2026-08-05T08:01:00.000Z",
      speaker: "User",
      content: "我一直很喜欢解谜游戏，这个可以记住。",
    });
    const evidence = repository.upsertMemory({
      id: "state-review-evidence",
      agentId: service.agentId,
      kind: "utterance",
      layer: "evidence",
      content: source.content,
      subjectRole: "user",
      subjectKey: "user",
      reality: "real",
      evidenceMode: "imported",
      temporalState: "historical",
      knownAt: source.known_at,
      recordedAt: source.recorded_at,
      actorRoles: [{
        role: "speaker",
        actorRole: "user",
        actorKey: "user",
        isPrimary: true,
        confidence: 1,
      }],
    });
    repository.linkSource(evidence.id, source.id, "verbatim", {
      authority: "verbatim_record",
      sourceTrust: 1,
      evidenceStrength: 1,
    });
    const request = repository.recordStateAnalysisRequest({
      agentId: service.agentId,
      batchId: "state-review-batch",
      candidateIndex: 0,
      stateFamily: "preference",
      subjectRole: "user",
      subjectKey: "user",
      canonicalKey: "user:preference:puzzle-games",
      targetLabel: "解谜游戏",
      representationLayer: "reported",
      evidenceMode: "explicit",
      memoryIds: [evidence.id],
      sourceIds: [source.id],
      metadata: { subjectName: "User" },
    });
    const candidate = {
      kind: "preference",
      title: "对解谜游戏的喜好",
      content: "User 明确表示一直很喜欢解谜游戏。",
      subjectRole: "user",
      subjectName: "User",
      actorRoles: [{
        role: "preference_holder",
        actorRole: "user",
        actorName: "User",
        confidence: 1,
      }],
      canonicalKey: request.canonical_key,
      stateFamily: "preference",
      stateLabel: "喜欢解谜游戏",
      reality: "real",
      evidenceMode: "explicit",
      temporalState: "current",
      confidence: 0.95,
      importance: 0.7,
      sourceRefs: [source.external_id],
    };
    repository.recordIngestionDecision({
      agentId: service.agentId,
      batchId: request.batch_id,
      candidateIndex: request.candidate_index,
      decision: "store",
      resultStatus: "analysis_pending",
      candidate,
      sourceRefs: [source.external_id],
      sourceIds: [source.id],
      knownAt: source.known_at,
    });
    repository.bindStateAnalysisTarget({ agentId: service.agentId, requestId: request.id,
      canonicalKey: "state-resolved-puzzle-games" });
    return { evidenceId: evidence.id, requestId: request.id };
  });

  let modelCalls = 0;
  const processing = await service.analyzePendingState({
    maxRequests: 10,
    generator: async () => {
      modelCalls += 1;
      throw new Error("provider unavailable");
    },
  });
  assert.equal(processing.status, "completed");
  assert.equal(processing.automaticRetries, 2);
  assert.equal(processing.sentToReview, 1);
  assert.ok(modelCalls >= 3);
  assert.ok(service.getMemory(seeded.evidenceId));

  const pending = service.listHighLevelProposals({ types: ["ingestion"] });
  assert.equal(pending.total, 1);
  assert.equal(pending.items[0].reviewState, "pending");
  const detail = service.getReviewConsoleProposal("ingestion", pending.items[0].id);
  assert.equal(detail.writePreview.content, "User 明确表示一直很喜欢解谜游戏。");
  assert.equal(detail.members[0].memory.layer, "provisional");
  assert.equal(detail.maintenanceFailure.history.length, 3);
  assert.equal(detail.stateAnalysisRequest.id, seeded.requestId);
  assert.equal(detail.writePreview.canonicalKey, "state-resolved-puzzle-games");
  assert.equal(detail.proposal.candidate.canonicalKey, "user:preference:puzzle-games",
    "the original extraction remains available for auditing");

  const callsBeforeHumanDecision = modelCalls;
  const accepted = service.resolveHighLevelProposal("ingestion", pending.items[0].id, {
    action: "accept",
    actor: "human:test",
    reason: "原话足以确认。",
  });
  assert.equal(accepted.resolution.status, "accepted");
  assert.equal(accepted.resolution.memory.layer, "semantic");
  assert.equal(accepted.resolution.memory.canonical_key, detail.writePreview.canonicalKey);
  assert.equal(accepted.resolution.decision.resolvedCandidate.canonicalKey, detail.writePreview.canonicalKey);
  assert.equal(modelCalls, callsBeforeHumanDecision);
  assert.equal(service.listHighLevelProposals({ types: ["ingestion"] }).total, 0);
  assert.equal(service.listHighLevelProposals({
    types: ["ingestion"],
    reviewStates: ["accepted"],
  }).total, 1);
});

test("dismissing an enrichment candidate keeps its original evidence", () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  service.initialize();
  const decision = service.withRepository((repository) => {
    const source = repository.upsertSource({
      agentId: service.agentId,
      sourceKind: "transcript-message",
      externalId: "dismiss-review-source",
      occurredAt: "2026-08-05T09:00:00.000Z",
      speaker: "User",
      content: "这是需要保留的原始证据。",
    });
    const evidence = repository.upsertMemory({
      id: "dismiss-review-evidence",
      agentId: service.agentId,
      kind: "utterance",
      layer: "evidence",
      content: source.content,
      subjectRole: "user",
      subjectKey: "user",
      reality: "real",
      evidenceMode: "imported",
      temporalState: "historical",
    });
    repository.linkSource(evidence.id, source.id, "verbatim", {
      authority: "verbatim_record",
      sourceTrust: 1,
      evidenceStrength: 1,
    });
    const provisional = repository.upsertMemory({
      id: "dismiss-review-provisional",
      agentId: service.agentId,
      kind: "fact",
      layer: "provisional",
      content: "待人工判断的进一步结论。",
      subjectRole: "user",
      subjectKey: "user",
      reality: "real",
      evidenceMode: "inferred",
      representationLayer: "inferred",
      status: "archived",
      metadata: { provisional: true },
    });
    return repository.recordIngestionDecision({
      agentId: service.agentId,
      batchId: "dismiss-review-batch",
      candidateIndex: 0,
      decision: "review",
      resultStatus: "review",
      reasonCodes: ["state-analysis-specialist-fallback"],
      candidate: {
        kind: "fact",
        content: provisional.content,
        subjectRole: "user",
      },
      sourceIds: [source.id],
      provisionalMemoryId: provisional.id,
    });
  });

  const result = service.resolveHighLevelProposal("ingestion", decision.id, {
    action: "dismiss",
    actor: "human:test",
  });
  assert.equal(result.resolution.status, "dismissed");
  assert.ok(service.getMemory("dismiss-review-evidence"));
  assert.equal(service.getMemory("dismiss-review-provisional").memory.status, "archived");
  assert.equal(service.listHighLevelProposals({ types: ["ingestion"] }).total, 0);
});

test("service keeps the repository open until asynchronous existing services finish", async () => {
  const embeddingProvider = async () => ({
    vector: Float32Array.from([1, 0, 0]),
    model: "test-embedding",
    usage: {},
  });
  embeddingProvider.model = "test-embedding";
  embeddingProvider.dimensions = 3;
  const service = closeAfterTests(createMemoryService({
    dataRoot: temporaryDirectory(),
    agentId: "agent-test",
    providers: { embedding: embeddingProvider },
  }));
  service.initialize();
  seedMemory(service);

  const report = await service.syncEmbeddings();
  assert.equal(report.status, "ready");
  assert.equal(report.added, 1);
  assert.equal(service.getMemory("event-museum").memory.id, "event-museum");
});

test("service appends companion events without analysis and processes them later", async () => {
  const service = closeAfterTests(createMemoryService({
    dataRoot: temporaryDirectory(),
    agentId: "companion-test",
    defaults: { memoryOwner: "Companion", userName: "User" },
  }));
  const appended = service.appendEvent(inputEvent());
  assert.equal(appended.inserted, 1);
  assert.equal(service.listInputEvents().total, 1);
  assert.equal(service.listMemories({ statuses: [] }).total, 0);
  const processed = await service.processPendingEvents({
    now: "2026-08-04T03:05:00.000Z",
    memoriesOverride: extractionModelFixture([]),
  });
  assert.equal(processed.status, "processed");
  assert.equal(service.listInputEvents({ statuses: ["archived"] }).total, 1);
  assert.equal(service.listInputBatches()[0].status, "completed");
  assert.equal(service.listMemories({ statuses: [], kinds: ["utterance"] }).total, 1);
});

test("service retries a degraded long-term extraction from retained raw events after human review", async () => {
  const service = closeAfterTests(createMemoryService({
    dataRoot: temporaryDirectory(),
    agentId: "retry-long-term-extraction",
    defaults: { memoryOwner: "Companion", userName: "User" },
  }));
  service.appendEvent(inputEvent("retry-long-term-event"));
  let failedAttempts = 0;
  const failingGenerator = async () => {
    failedAttempts += 1;
    const error = new Error("temporary extraction provider failure");
    error.code = "MEMORY_GENERATION_INVALID_OUTPUT";
    throw error;
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await service.processPendingEvents({
        generator: failingGenerator,
        now: `2026-08-04T03:0${attempt}:00.000Z`,
      });
    } catch (error) {
      assert.match(error.message, /temporary extraction provider failure/u);
    }
  }
  assert.equal(failedAttempts, 3);
  const review = service.listHighLevelProposals({ types: ["maintenance-failure"] }).items[0];
  assert.equal(review.proposal.task_type, "long-term-extraction");
  const detail = service.getReviewConsoleProposal("maintenance-failure", review.id);
  assert.equal(detail.permissions.canRetryLongTermExtraction, true);
  const retried = await service.retryLongTermExtractionFailure(review.id, {
    actor: "human:test",
    reason: "provider recovered",
    now: "2026-08-04T03:10:00.000Z",
    generator: async () => ({ output: extractionModelFixture({ memories: [generatedEventCandidate()] }), usage: {} }),
  });
  assert.equal(retried.status, "retried");
  assert.equal(retried.reviewTask.review_state, "accepted");
  assert.equal(service.listInputEvents({ statuses: ["archived"] }).total, 1);
  assert.equal(service.listMemories({ statuses: [], kinds: ["utterance"] }).total, 1);
  assert.equal(service.listMemories({ statuses: [], kinds: ["event"] }).total, 1);
});

for (const withdrawLast of [false, true]) test(`whole-batch extraction retry settles its split inputs across restart, withdraw=${withdrawLast}`, async t => {
  const options = { dataRoot: temporaryDirectory(), agentId: 'split-whole-extraction' };
  t.after(() => fs.rmSync(options.dataRoot, { recursive: true, force: true }));
  const service = closeAfterTests(createMemoryService(options));
  const messages = ['这周去取书。', '明早给小周打电话。', '等收到通知再约时间。', '收到书单了。', '今天先把资料收好。']
    .slice(0, withdrawLast ? 2 : 5);
  const maximum = withdrawLast ? 1 : 2;
  service.appendEvents(messages.map((text, index) => ({ ...inputEvent(`split-retry-${index}`), content: { text } })));
  const original = await service.processPendingEvents({ generator: async () => {
    throw Object.assign(new Error('provider temporarily unavailable'), {
      code: 'MEMORY_PROVIDER_TRANSPORT_EXHAUSTED', transportAttempts: 3,
    });
  } });
  const retryId = original.generationDiagnostics.failureReviewTaskId;
  const successful = [];
  const generator = async ({ input }) => {
    const lines = input.split('\n').filter(line => /^\[M\d{4}\]/u.test(line));
    if (lines.length > maximum) throw Object.assign(new Error('truncated extraction'), { code: 'MAX_TOKENS' });
    for (const line of lines) successful.push(messages.find(message => line.includes(message)));
    return { output: extractionModelFixture({ memories: [] }), usage: {} };
  };
  const part = await service.retryLongTermExtractionFailure(retryId, { generator, actor: 'human:test' });
  assert.equal(part.status, 'retry-partial');
  assert.equal(part.reviewTask.review_state, 'pending');
  assert.equal(part.progress.completed, maximum);
  assert.equal(part.progress.remainingEventIds.length, messages.length - maximum);
  if (withdrawLast) {
    const [remaining] = service.listInputEvents({ statuses: ['pending'] }).items;
    service.reviseEvent(remaining.external_id, { action: 'retract' });
    assert.equal(service.getReviewConsoleProposal('maintenance-failure', retryId).proposal.review_state, 'accepted');
  }
  await service.close();

  const reopened = closeAfterTests(createMemoryService(options));
  await reopened.runSemanticMaintenance({ generator, structureGenerator: null, maximumInputBatches: 5,
    chunkPolicy: { maximumCoreCharacters: 12_000, flush: false } });
  assert.equal(reopened.listInputEvents({ statuses: ['pending'] }).total, 0);
  assert.deepEqual(successful, withdrawLast ? messages.slice(0, maximum) : messages,
    'Each remaining input is extracted successfully once, including across the reopen.');
  const review = reopened.getReviewConsoleProposal('maintenance-failure', retryId).proposal;
  assert.equal(review.review_state, 'accepted');
  assert.equal(review.reviewed_by, 'human:test');
});

for (const during of [false, true]) test(`whole-batch retry preserves source deletion and edits, during=${during}`, async t => {
  const options = { dataRoot: temporaryDirectory(), agentId: 'retry-original-evidence' };
  t.after(() => fs.rmSync(options.dataRoot, { recursive: true, force: true }));
  const service = closeAfterTests(createMemoryService(options));
  const texts = ['今天先学了基础规则。', '下午去图书馆取书。', '上午在书店拿到了小说书单。'];
  service.appendEvents(texts.map((text, index) => ({ ...inputEvent(`retry-source-${index}`), content: { text } })));
  const original = await service.processPendingEvents({ generator: async () => {
    throw Object.assign(new Error('provider unavailable'), {
      code: 'MEMORY_PROVIDER_TRANSPORT_EXHAUSTED', transportAttempts: 3,
    });
  } });
  const utterances = service.listMemories({ kinds: ['utterance'] }).items;
  const [deleted, edited, kept] = texts.map(text => utterances.find(item => item.content === text));
  const edit = { content: '更正一下，下午没有去图书馆。' };
  const mutate = () => {
    service.deleteMemory(deleted.id);
    service.editMemory(edited.id, edit);
  };
  if (!during) mutate();
  const requests = [];
  const retried = await service.retryLongTermExtractionFailure(original.generationDiagnostics.failureReviewTaskId, {
    generator: async request => {
      requests.push(request);
      if (during && requests.length === 1) mutate();
      const keptCandidate = { ...generatedEventCandidate(), title: '拿到小说书单', content: texts[2],
        sourceRefs: [during ? 'M0003' : 'M0001'] };
      const staleCandidate = { ...generatedEventCandidate(), title: '学了规则', content: texts[0],
        sourceRefs: ['M0001'], confidence: -1 };
      return { output: extractionModelFixture({ memories: during ? [keptCandidate, staleCandidate] : [keptCandidate] }), usage: {} };
    },
  });
  assert.equal(requests.length, 1, 'Discard stale material before any follow-up generation.');
  if (!during) assert.ok(texts.slice(0, 2).every(text => !requests[0].input.includes(text)));
  assert.equal(retried.status, 'retried');
  assert.equal(retried.result.memoriesStored, 1);
  assert.equal(retried.progress.withdrawn, 2);
  assert.equal(service.getMemory(deleted.id).memory.status, 'deleted');
  assert.equal(service.getMemory(edited.id).memory.content, edit.content);
  assert.deepEqual(service.getMemory(kept.id).memory, kept);
});

test('service persists unresolved repair candidates and retries only the remaining candidates', async t => {
  const options = { dataRoot: temporaryDirectory(), agentId: 'partial-extraction-repair',
    defaults: { memoryOwner: 'Companion', userName: 'User' } };
  t.after(() => fs.rmSync(options.dataRoot, { recursive: true, force: true }));
  const service = closeAfterTests(createMemoryService(options));
  service.appendEvent({ ...inputEvent('repair-persistence'), content: { text:
    'User and Companion completed the design and confirmed the input format. In Paris they agreed on the event boundary and separately confirmed the scope. They also completed the review.' } });
  const first = { ...generatedEventCandidate(), title: 'First repaired event', content: 'User and Companion completed the design.' };
  const second = { ...generatedEventCandidate(), title: 'Second repaired event', content: 'User and Companion agreed on the event boundary in Paris.' };
  const third = { ...generatedEventCandidate(), title: 'Third repaired event', content: 'User and Companion completed the review.' };
  const firstDetail = { ...first, title: 'First independent detail', content: 'User and Companion separately confirmed the input format.' };
  const secondDetail = { ...second, title: 'Second independent detail', content: 'User and Companion separately confirmed the scope.' };
  const invalid = memory => ({ ...memory, confidence: -1 });
  let calls = 0;
  const processed = await service.processPendingEvents({ now: '2026-08-04T03:05:00.000Z',
    generator: async request => {
      calls++;
      if (calls === 1) return { output: extractionModelFixture({ memories: [invalid(first), invalid(second), invalid(third)] }) };
      const candidates = JSON.parse(request.input).candidates;
      if (calls === 2) {
        assert.deepEqual(candidates.map(item => item.candidateIndex), [0, 1, 2]);
        return { output: extractionModelFixture({ results: [{ candidateIndex: 0, status: 'repaired', memories: [first, firstDetail] }] }) };
      }
      if (calls === 3) {
        assert.deepEqual(candidates.map(item => item.candidateIndex), [1, 2]);
        const output = extractionModelFixture({ entities: [{ ref: 'E1', kind: 'place', name: 'Paris', aliases: [] }],
          results: [{ candidateIndex: 1, status: 'repaired', memories: [second, invalid(secondDetail)] }] });
        for (const memory of output.results[0].memories) memory.entityRefs = ['E1'];
        return { output };
      }
      assert.deepEqual(candidates.map(item => item.candidateIndex), [1], 'The unchanged missing candidate is retained without another automatic call.');
      assert.deepEqual(candidates[0].draft.memories.map(memory => memory.title), [secondDetail.title]);
      throw new Error('Transport unavailable after a partially repaired split.');
    } });
  assert.equal(calls, 4);
  assert.equal(processed.generationDiagnostics.degraded, true);
  assert.equal(processed.generationDiagnostics.unresolvedCandidateCount, 2);
  assert.ok(processed.generationDiagnostics.failureReviewTaskId);
  const stored = service.listMemories({ statuses: [], kinds: ['event'] }).items;
  assert.deepEqual(new Set(stored.map(memory => memory.title)), new Set([first.title, firstDetail.title, second.title]));
  const secondId = stored.find(memory => memory.title === second.title).id;
  const review = service.listHighLevelProposals({ types: ['maintenance-failure'] }).items[0];
  assert.deepEqual(review.proposal.payload.extractionRepair.candidates.map(item => item.index), [1, 2]);
  const saved = review.proposal.payload.extractionRepair.candidates[0];
  const original = service.getMemory(review.proposal.payload.memoryIds[0]);
  assert.deepEqual(saved.draft.memories.map(memory => memory.title), [secondDetail.title]);
  assert.equal(saved.draft.entities, undefined);
  assert.deepEqual(review.proposal.payload.extractionRepair.entities.map(entity => entity.ref), ['E1']);
  assert.match(saved.reason, /confidence/);
  assert.match(review.proposal.payload.extractionRepair.requestFailures[0].reason, /Transport unavailable/u);
  const batch = service.listInputBatches()[0];
  assert.equal(batch.output.degraded, true);
  assert.equal(batch.output.unresolvedCandidateCount, 2);
  await service.close();
  const resumed = closeAfterTests(createMemoryService(options));
  let retryCalls = 0;
  const partial = await resumed.retryLongTermExtractionFailure(review.id, { now: '2026-08-04T03:10:00.000Z',
    generator: async request => {
      retryCalls++;
      assert.equal(request.schemaName, 'long-term-memory-extraction-repair-v5');
      const { candidates, entities } = JSON.parse(request.input);
      if (retryCalls > 1) {
        assert.deepEqual(candidates.map(item => item.candidateIndex), [2]);
        return { output: { results: [] } };
      }
      assert.deepEqual(candidates.map(item => item.candidateIndex), [1, 2]);
      assert.deepEqual(candidates[0].draft, saved.draft);
      assert.match(candidates[0].validationError, /confidence/);
      assert.doesNotMatch(request.input, /Transport unavailable/u);
      assert.match(candidates[1].responseFeedback, /omitted this candidateIndex/u);
      const memories = candidates[0].draft.memories;
      assert.deepEqual(memories[0].entityRefs, ['E1']);
      assert.deepEqual(entities.map(entity => entity.ref), ['E1']);
      memories[0].confidence = secondDetail.confidence;
      // The persisted declaration can be reused without repeating it in the model response.
      return { output: { results: [{ candidateIndex: 1, status: 'repaired', memories }] } };
    } });
  assert.equal(retryCalls, 2);
  assert.equal(partial.status, 'retry-degraded');
  assert.equal(partial.result.messagesArchived, 0);
  assert.deepEqual(partial.reviewTask.payload.extractionRepair.candidates.map(item => item.index), [2]);
  assert.deepEqual(partial.reviewTask.payload.extractionRepair.entities.map(entity => entity.ref), ['E1']);
  assert.equal(resumed.listHighLevelProposals({ types: ['maintenance-failure'] }).items.length, 1);
  const retried = await resumed.retryLongTermExtractionFailure(partial.reviewTask.id, { now: '2026-08-04T03:15:00.000Z',
    generator: async request => {
      assert.deepEqual(JSON.parse(request.input).candidates.map(item => item.candidateIndex), [2]);
      return { output: extractionModelFixture({ results: [{ candidateIndex: 2, status: 'repaired', memories: [third] }] }) };
    } });
  assert.equal(retried.status, 'retried');
  assert.equal(retried.result.messagesArchived, 0);
  const reused = resumed.getMemory(original.memory.id);
  assert.equal(reused.memory.recorded_at, original.memory.recorded_at);
  assert.equal(reused.sources[0].recorded_at, original.sources[0].recorded_at);
  assert.equal(resumed.getMemory(retried.result.candidateResults[0].memoryId).sources[0].id, original.sources[0].id);
  assert.equal(retried.reviewTask.review_state, 'accepted');
  assert.equal(service.listInputBatches().length, 1);
  assert.equal(service.listInputEvents({ statuses: ['archived'] }).total, 1);
  assert.equal(service.listMemories({ statuses: [], kinds: ['utterance'] }).total, 1);
  assert.equal(service.listMemories({ statuses: [], kinds: ['event'] }).total, 5);
  assert.deepEqual(new Set(service.listMemories({ statuses: [], kinds: ['event'] }).items.map(item => item.title)),
    new Set([first.title, firstDetail.title, second.title, secondDetail.title, third.title]));
  const decisions = resumed.withRepository(repository => repository.listIngestionDecisions(options.agentId,
    { batchId: batch.id, limit: 10 }), { readOnly: true });
  assert.deepEqual(decisions.map(item => item.candidate_index).sort((a, b) => a - b), [0, 1, 2, 3, 4]);
  const location = resumed.withRepository(repository => {
    const memory = repository.listMemories(options.agentId, { kinds: ['event'], statuses: [], limit: 20 }).items
      .find(memory => memory.title === second.title);
    assert.equal(memory.id, secondId);
    return repository.listMemoryEntities(memory.id).find(entity => entity.kind === 'place');
  }, { readOnly: true });
  assert.equal(location.canonical_name, 'Paris');
});

test('concurrent split repairs append once and preserve earlier valid records', async t => {
  const options = { dataRoot: temporaryDirectory(), agentId: 'concurrent-split-repair',
    defaults: { memoryOwner: 'Companion', userName: 'User' } };
  t.after(() => fs.rmSync(options.dataRoot, { recursive: true, force: true }));
  const service = closeAfterTests(createMemoryService(options));
  service.appendEvent(inputEvent('split-concurrent-source'));
  const valid = { ...generatedEventCandidate(), title: 'Previously valid event', content: 'User confirmed the design.' };
  const split = [
    { ...valid, title: 'First split event', content: 'User confirmed the input boundary.' },
    { ...valid, title: 'Second split event', content: 'User confirmed the output boundary.' },
  ];
  const processed = await service.processPendingEvents({ generator: async request => ({ output:
    extractionModelFixture(request.schemaName === 'long-term-memory-extraction-v4'
      ? { memories: [{ ...split[0], kind: 'invalid-kind' }, valid] } : { results: [] }) }) });
  const originalId = processed.candidateResults[0].memoryId;
  const review = service.listHighLevelProposals({ types: ['maintenance-failure'] }).items[0];
  let release, ready, entered = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const bothStarted = new Promise(resolve => { ready = resolve; });
  const generator = async request => {
    assert.deepEqual(JSON.parse(request.input).candidates.map(item => item.candidateIndex), [0]);
    if (++entered === 2) ready();
    await gate;
    return { output: extractionModelFixture({ results: [{ candidateIndex: 0, status: 'repaired', memories: split }] }) };
  };
  const pending = Promise.allSettled([
    service.retryLongTermExtractionFailure(review.id, { generator }),
    service.retryLongTermExtractionFailure(review.id, { generator }),
  ]);
  await bothStarted;
  release();
  const outcomes = await pending;
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  assert.match(outcomes.find(item => item.status === 'rejected').reason.message, /no longer pending/u);
  assert.equal(service.getMemory(originalId).memory.content, valid.content);
  assert.equal(service.listMemories({ kinds: ['event'], statuses: [] }).total, 3);
  assert.equal(service.listHighLevelProposals({ types: ['maintenance-failure'] }).items.length, 0);
});

for (const timing of ['before', 'during']) test('candidate repair cannot restore a withdrawn source: ' + timing, async () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: 'withdrawn-repair-' + timing,
    defaults: { memoryOwner: 'Companion', userName: 'User' } }));
  service.appendEvent(inputEvent('withdrawn-source'));
  await service.processPendingEvents({ generator: async request => ({ output: extractionModelFixture(request.schemaName === 'long-term-memory-extraction-v4'
    ? { memories: [{ ...generatedEventCandidate(), confidence: -1 }] } : { results: [] }) }) });
  const review = service.listHighLevelProposals({ types: ['maintenance-failure'] }).items[0];
  const retract = () => service.reviseEvent('withdrawn-source', { action: 'retract', reason: 'Source withdrawn.' });
  if (timing === 'before') retract();
  let calls = 0;
  const retried = await service.retryLongTermExtractionFailure(review.id, { generator: async () => {
    calls++;
    if (timing === 'during') retract();
    return { output: extractionModelFixture({ results: [{ candidateIndex: 0, status: 'repaired', memories: [generatedEventCandidate()] }] }) };
  } });
  assert.equal(retried.status, 'source-invalidated');
  assert.equal(retried.reviewTask.review_state, 'dismissed');
  assert.equal(calls, timing === 'before' ? 0 : 1);
  assert.equal(service.listMemories({ statuses: [], kinds: ['event'] }).total, 0);
});

test('candidate retry archives remaining evidence after other sources in the window change', async t => {
  const dataRoot = temporaryDirectory();
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  const service = closeAfterTests(createMemoryService({ dataRoot, agentId: 'independent-repair-sources',
    defaults: { memoryOwner: 'Companion', userName: 'User' } }));
  const texts = ['I completed the kiln inspection.', 'I paid for a pottery class.', 'This is unrelated background.'];
  texts.forEach((text, index) => service.appendEvent({ ...inputEvent(`repair-${index}`),
    occurredAt: `2026-08-04T03:0${index}:00.000Z`, content: { text } }));
  const rows = texts.slice(0, 2).map((content, index) => ({ ...generatedEventCandidate(), title: content, content,
    eventDate: '', eventStart: '', sourceRefs: [`M000${index + 1}`] }));
  const first = await service.processPendingEvents({ generator: async request => ({ output: extractionModelFixture(
    request.schemaName === 'long-term-memory-extraction-v4' ? { memories: rows.map(row => ({ ...row, confidence: -1 })) }
      : { results: [] }) }) });
  const reviewId = first.generationDiagnostics.failureReviewTaskId;
  assert.ok(reviewId);
  service.reviseEvent('repair-2', { action: 'retract' });
  const withdrawn = service.listMemories({ kinds: ['utterance'] }).items.find(memory => memory.content === texts[1]);
  service.deleteMemory(withdrawn.id);
  const retried = await service.retryLongTermExtractionFailure(reviewId, { generator: async request => {
    const input = JSON.parse(request.input);
    assert.deepEqual(input.candidates.map(item => item.candidateIndex), [0]);
    assert.deepEqual(input.sourceMessages.map(item => item.text), [texts[0]]);
    return { output: extractionModelFixture({ results: [{ candidateIndex: 0, status: 'repaired', memories: [rows[0]] }] }) };
  } });
  assert.equal(retried.status, 'retried');
  assert.deepEqual(service.listMemories({ kinds: ['event'] }).items.map(memory => memory.content), [texts[0]]);
});

test("service carries configured identities from input through archive into entity-seeded recall", async () => {
  const service = closeAfterTests(createMemoryService({
    dataRoot: temporaryDirectory(),
    agentId: "identity-e2e",
    defaults: {
      memoryOwner: "Melanie",
      userName: "Caroline",
      primaryUserId: "caroline",
      companionId: "melanie",
    },
  }));
  service.appendEvent({
    protocolVersion: 1,
    eventId: "identity-e2e-event",
    eventType: "conversation.turn",
    occurredAt: "2026-08-04T03:00:00.000Z",
    actor: { role: "user", id: "caroline", name: "Caroline" },
    participants: [
      { role: "user", id: "caroline", name: "Caroline" },
      { role: "companion", id: "melanie", name: "Melanie" },
    ],
    world: { id: "relationship", frame: "relational" },
    content: { text: "I attended an important committee meeting after breakfast." },
  });
  await service.processPendingEvents({
    now: "2026-08-04T03:05:00.000Z",
    memoriesOverride: extractionModelFixture([{
      ...generatedEventCandidate(),
      title: "早餐后的委员会会议",
      content: "She attended an important committee meeting after breakfast.",
      subjectName: "Caroline",
      actorRoles: [
        { role: "experiencer", actorRole: "user", actorName: "Caroline", confidence: 1 },
      ],
    }]),
  });

  const identities = service.withRepository((repository) => {
    const user = repository.listActorEntityBindings(service.agentId)
      .find((binding) => binding.actor_role === "user" && binding.actor_key === "caroline");
    assert.ok(user);
    const actorMemoryIds = repository.listActorEntityMemories({
      agentId: service.agentId,
      entityId: user.entity_id,
    }).map((memory) => memory.id);
    return { user, actorMemoryIds };
  }, { readOnly: true });

  const result = await service.search("What did Caroline do after breakfast?", {
    now: "2026-08-05T03:00:00.000Z",
    persistTrace: false,
  });
  assert.equal(result.status, "ready");
  assert.ok(result.fragments.some((fragment) => identities.actorMemoryIds.includes(fragment.memoryId)));
  const entity = result.matchedEntities.find((item) => item.entityId === identities.user.entity_id);
  assert.ok(entity);
  assert.ok(entity.actorMemoryIds.some((memoryId) => identities.actorMemoryIds.includes(memoryId)));
  assert.ok(result.candidates.some((candidate) => (
    identities.actorMemoryIds.includes(candidate.memoryId) && candidate.entityScore > 0
  )));
});

test("service embeds new memories while structure maintenance accumulates", async () => {
  const schemas = [];
  let measurements = 0;
  const generator = async ({ schemaName }) => {
    schemas.push(schemaName);
    if (schemaName === "long-term-memory-extraction-v4") {
      return { output: extractionModelFixture({ memories: [generatedEventCandidate()] }), usage: {} };
    }
    if (schemaName === "memory_retrieval_context_proposal_v1") {
      return {
        output: {
          context: "用户明确记录了长期记忆的三类维护任务。",
          queryTerms: ["三类记忆维护任务"],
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
    throw new Error(`Unexpected schema: ${schemaName}`);
  };
  generator.measureInputTokens = request => { measurements++; return measureModelInputTokens(request); };
  const embedding = async () => ({
    vector: Float32Array.from([1, 0, 0]),
    model: "test-embedding",
    usage: {},
  });
  embedding.model = "test-embedding";
  embedding.dimensions = 3;
  const service = closeAfterTests(createMemoryService({
    dataRoot: temporaryDirectory(),
    agentId: "companion-test",
    defaults: { memoryOwner: "Companion", userName: "User" },
    providers: { generator, embedding },
  }));
  service.appendEvent(inputEvent("maintenance-event-1"));
  const result = await service.runMaintenance({ lane: "all" });
  assert.equal(result.semantic.inputBatches[0].status, "processed");
  assert.equal(result.semantic.semanticTasks.selected, 0);
  assert.equal(result.semantic.semanticTasks.status, "accumulating");
  assert.equal(result.semantic.semanticTasks.pendingMemoryCount, 1);
  assert.equal(result.embedding.selected, 1);
  assert.equal(result.embedding.report.added, 2);
  assert.equal(result.embedding.report.reused, 0);
  assert.deepEqual(
    new Set(result.embedding.memoryIds.map((memoryId) => service.getMemory(memoryId).memory.kind)),
    new Set(["event", "utterance"]),
  );
  assert.deepEqual(schemas, [
    "long-term-memory-extraction-v4",
  ]);
  const status = service.maintenanceStatus();
  assert.equal(status.pendingInputEvents, 0);
  const pending = status.tasks.filter((task) => task.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].task_type, "structure-proposal");
  assert.equal(pending[0].attempt_count, 0);
  assert.equal(status.structureQueue.accumulatingTaskCount, 1);
  const before = measurements;
  assert.deepEqual(service.maintenanceStatus().structureQueue, status.structureQueue);
  assert.equal(measurements, before, 'Repeated inspections of the same database reuse the readiness plan.');
  service.withRepository(repository => repository.editMemoryManually({ agentId: service.agentId,
    memoryId: pending[0].payload.memoryIds[0], patch: { title: '三类维护任务已核对' } }));
  service.maintenanceStatus({ includeStructureReadiness: false });
  assert.equal(measurements, before, 'Progress counters do not measure a structure request.');
  assert.equal(service.maintenanceStatus().structureQueue.accumulatingTaskCount, 1);
  assert.ok(measurements > before, 'The committed edit invalidates the plan.');
});

test("a recoverable semantic failure does not prevent the embedding lane from running", async () => {
  const embedding = async () => ({
    vector: Float32Array.from([1, 0, 0]),
    model: "test-embedding",
    usage: {},
  });
  embedding.model = "test-embedding";
  embedding.dimensions = 3;
  const service = closeAfterTests(createMemoryService({
    dataRoot: temporaryDirectory(),
    agentId: "companion-test",
    providers: {
      generator: async () => {
        throw Object.assign(new Error("temporary generator outage"), { code: "GENERATOR_UNAVAILABLE" });
      },
      embedding,
    },
  }));
  service.initialize();
  service.withRepository((repository) => {
    repository.upsertMemory({
      id: "embedding-survives-semantic-failure",
      agentId: service.agentId,
      kind: "event",
      layer: "episodic",
      content: "这个记忆应该仍然进入向量索引。",
    });
    repository.enqueueMaintenanceTask({
      agentId: service.agentId,
      lane: "embedding",
      taskType: "memory-embedding",
      payload: { memoryIds: ["embedding-survives-semantic-failure"] },
    });
  });
  service.appendEvent(inputEvent("semantic-failure-event"));
  const result = await service.runMaintenance({ lane: "all" });
  assert.equal(result.status, "completed-with-failures");
  assert.equal(result.semantic.status, "completed-with-failures");
  assert.equal(result.semantic.inputBatches[0].stage, "input-events");
  assert.equal(result.embedding.selected, 1);
  assert.equal(result.embedding.report.added, 1);
});

for (const depth of ['normal', 'deep']) test(`service creates verified backups and restores them with an automatic safety snapshot: ${depth}`, () => {
  const root = temporaryDirectory();
  const service = closeAfterTests(createMemoryService({
    dataRoot: depth === 'deep' ? path.join(root, 'nested-' + 'x'.repeat(150), 'child-' + 'y'.repeat(80)) : root,
    agentId: "agent-test",
  }));
  service.initialize();
  seedMemory(service);
  const backup = service.backupDatabase({ now: "2026-08-05T04:00:00.000Z" });
  assert.equal(backup.status, "valid");
  assert.equal(backup.agentId, "agent-test");
  assert.ok(fs.existsSync(backup.databasePath));
  assert.ok(fs.existsSync(backup.manifestPath));

  service.editMemory("event-museum", { content: "这是一条恢复前的临时修改。" });
  assert.match(service.getMemory("event-museum").memory.content, /临时修改/u);
  assert.throws(
    () => service.restoreDatabaseBackup(backup.databasePath),
    (error) => error.code === "RESTORE_CONFIRMATION_REQUIRED",
  );
  const restored = service.restoreDatabaseBackup(backup.databasePath, {
    confirmAgentId: "agent-test",
    now: "2026-08-05T04:05:00.000Z",
  });
  assert.equal(restored.status, "restored");
  assert.ok(fs.existsSync(restored.safetyBackup.databasePath));
  assert.equal(
    service.getMemory("event-museum").memory.content,
    "用户上周六去了科技馆，并参观了机器人展。",
  );
});

test('backup preview, creation, restore and import reject a future database without touching source or target', t => {
  const options = agentId => ({ dataRoot: temporaryDirectory(), agentId });
  const source = closeAfterTests(createMemoryService(options('schema-source')));
  const target = closeAfterTests(createMemoryService(options('schema-target')));
  source.initialize();
  target.initialize();
  seedMemory(target);
  const file = source.paths.databasePath;
  const writer = new DatabaseSync(sqliteFilePath(file));
  t.after(() => writer.close());
  writer.exec(`INSERT INTO schema_migrations VALUES (${SCHEMA_VERSION + 1}, 'newer-engine', '2026-12-06T00:00:00Z')`);
  const bytes = file => ['', '-wal', '-shm', '-journal'].map(suffix =>
    fs.existsSync(file + suffix) ? fs.readFileSync(file + suffix) : null);
  const original = bytes(file);
  const targetBefore = bytes(target.paths.databasePath);
  const confirm = { confirmAgentId: target.agentId };
  const destinationPath = path.join(temporaryDirectory(), 'denied-backup.db');
  for (const action of [
    () => target.inspectDatabaseBackup(file),
    () => target.inspectDatabaseImport(file),
    () => target.restoreDatabaseBackup(file, confirm),
    () => target.importDatabaseAsAgent(file, confirm),
    () => source.backupDatabase({ destinationPath }),
  ]) {
    assert.throws(action, { code: 'MEMORY_SCHEMA_TOO_NEW', found: SCHEMA_VERSION + 1 });
    assert.deepEqual(bytes(file), original);
    assert.deepEqual(bytes(target.paths.databasePath), targetBefore);
    assert.equal(fs.existsSync(destinationPath), false);
  }
});

test("service imports another Agent database by rebinding its scoped records to the target Agent", async () => {
  const source = closeAfterTests(createMemoryService({
    dataRoot: temporaryDirectory(),
    agentId: "agent-source",
    defaults: { companionId: "agent-source", memoryOwner: "旧联系人" },
  }));
  source.initialize();
  source.withRepository((repository) => {
    repository.upsertMemory({ id: 'independent-imported-person', agentId: 'agent-source', kind: 'event', layer: 'episodic',
      content: 'A colleague mentioned agent:agent-source in a document.', subjectRole: 'other',
      subjectKey: 'person:agent-source-friend',
      metadata: { quotedText: 'agent:agent-source', displayName: 'agent-source',
        actor: { role: 'agent', key: 'agent-source' } } });
    repository.upsertSource({ id: 'independent-imported-source', agentId: 'agent-source', sourceKind: 'note',
      externalId: 'trip', sourceLocator: 'notes/agent-source/trip', content: 'A colleague visited the museum.' });
    repository.upsertMemory({
      id: "imported-agent-memory",
      agentId: "agent-source",
      kind: "event",
      layer: "long_term",
      title: "复用的旧记忆",
      content: "这是应该导入到新联系人的长期记忆。",
      subjectRole: "agent",
      subjectKey: "agent-source",
      reality: "real",
      evidenceMode: "explicit",
      recordedAt: "2026-08-10T10:00:00.000Z",
      status: "active",
    });
  });

  const importScope = agentId => ({ owner: 'import-test', agentId, eventUpperBound: 1, clears: [] });
  const importedEvent = { occurredAt: '2026-08-10T12:00:00Z', content: { text: 'I visited the lighthouse museum.' },
    source: { version: 1, owner: 'import-test', eventId: 'museum-message', spaceId: 'museum-chat',
      commitSequence: 1, eventType: 'message.created', recipientAgentId: source.agentId,
      recipientAgentIds: [source.agentId], sender: { kind: 'local-user', id: 'user' },
      topology: { kind: 'direct-user-agent-dm', participants: [{ kind: 'local-user', id: 'user' }, { kind: 'agent', id: source.agentId }] } } };
  source.appendEventSources({ scope: importScope(source.agentId), events: [importedEvent] });
  source.withRepository(repository => {
    const { batch } = repository.claimPendingInputEvents(source.agentId, { workerId: 'import-fixture' });
    repository.recordInputBatchProcessingFailure(source.agentId, batch.id,
      { leaseOwner: 'import-fixture', failure: { message: 'temporary transport failure' } });
    repository.completeInputBatch(source.agentId, batch.id, { success: false, leaseOwner: 'import-fixture' });
  });
  assert.equal(source.appendEventSources({ scope: importScope(source.agentId), events: [importedEvent] }).reused, 1);
  await source.processPendingEvents({ sourceScope: importScope(source.agentId), runMaintenance: false,
    generator: async () => ({ output: { memories: [] } }) });

  const target = closeAfterTests(createMemoryService({
    dataRoot: temporaryDirectory(),
    agentId: "agent-target",
    defaults: { companionId: "agent-target", memoryOwner: "新联系人" },
  }));
  target.initialize();
  target.withRepository((repository) => {
    repository.upsertMemory({
      id: "target-memory-to-back-up",
      agentId: "agent-target",
      kind: "event",
      layer: "long_term",
      title: "导入前的记忆",
      content: "这条记忆会被导入前安全备份保留。",
      subjectRole: "user",
      subjectKey: "user",
      reality: "real",
      evidenceMode: "explicit",
      recordedAt: "2026-08-10T11:00:00.000Z",
      status: "active",
    });
  });

  assert.throws(
    () => target.importDatabaseAsAgent(source.paths.databasePath),
    (error) => error.code === "IMPORT_CONFIRMATION_REQUIRED",
  );
  const imported = target.importDatabaseAsAgent(source.paths.databasePath, {
    confirmAgentId: "agent-target",
    now: "2026-08-11T00:00:00.000Z",
  });
  assert.equal(imported.status, "imported");
  assert.deepEqual(imported.source.agentIds, ["agent-source"]);
  assert.deepEqual(imported.imported.agentIds, ["agent-target"]);
  assert.ok(fs.existsSync(imported.safetyBackup.databasePath));

  const rebound = target.withRepository((repository, database) => ({
    memory: repository.getMemory("imported-agent-memory"),
    roles: repository.listMemoryRoles("imported-agent-memory"),
    bindings: repository.listActorEntityBindings("agent-target"),
    relationships: repository.listRelationships("agent-target"),
    indexed: database.prepare("SELECT agent_id FROM memory_fts WHERE memory_id = ?")
      .get("imported-agent-memory"),
    retainedTargetMemory: repository.getMemory("target-memory-to-back-up"),
  }), { readOnly: true });
  assert.equal(rebound.memory.agent_id, "agent-target");
  assert.equal(rebound.memory.subject_key, "agent-target");
  assert.ok(rebound.roles.some((role) => role.actor_key === "agent-target"));
  assert.equal(rebound.roles.some((role) => role.actor_key === "agent-source"), false);
  assert.ok(rebound.bindings.some((binding) => binding.actor_role === "agent" && binding.actor_key === "agent-target"));
  assert.equal(rebound.bindings.some((binding) => binding.actor_key === "agent-source"), false);
  assert.ok(rebound.relationships.some((relationship) => relationship.relationship_key.includes("agent:agent-target")));
  assert.equal(rebound.relationships.some((relationship) => relationship.relationship_key.includes("agent:agent-source")), false);
  assert.equal(rebound.indexed.agent_id, "agent-target");
  assert.equal(rebound.retainedTargetMemory, null);
  const independent = target.getMemory('independent-imported-person').memory;
  assert.equal(independent.subject_key, 'person:agent-source-friend');
  assert.equal(target.withRepository(repository => repository.getSource('independent-imported-source')).source_locator,
    'notes/agent-source/trip');
  assert.equal(independent.metadata.quotedText, 'agent:agent-source');
  assert.equal(independent.metadata.displayName, 'agent-source');
  assert.equal(independent.metadata.actor.key, 'agent-target');
  const importedInput = target.listInputEvents({ statuses: ['archived'] }).items[0];
  assert.equal(inputEventContentHash(importedInput), importedInput.input_hash);
  assert.equal(importedInput.metadata.eventSource.recipientAgentId, target.agentId);
  assert.deepEqual(importedInput.metadata.eventSource.recipientAgentIds, [target.agentId]);
  const recall = await target.search('lighthouse museum', { persistTrace: false, sourceScope: importScope(target.agentId) });
  assert.equal(recall.status, 'ready');
  assert.match(recall.context, /lighthouse museum/);
  const replay = target.appendEventSources({ scope: importScope(target.agentId), events: [{ ...importedEvent,
    source: { ...importedEvent.source, recipientAgentId: target.agentId, recipientAgentIds: [target.agentId],
      topology: { ...importedEvent.source.topology, participants: [{ kind: 'local-user', id: 'user' }, { kind: 'agent', id: target.agentId }] } } }] });
  assert.equal(replay.reused, 1, 'Imported product Events must retain replay identity after ownership migration.');

  assert.deepEqual(source.inspectDatabaseImport(source.paths.databasePath).agentIds, ["agent-source"]);

  const erasedScope = { ...importScope(source.agentId), eventUpperBound: 2,
    clears: [{ spaceId: 'erased-chat', throughSequence: 2 }] };
  source.appendEventSources({ scope: { ...erasedScope, clears: [] }, events: [{ ...importedEvent,
    content: { text: 'This private note must stay erased.' },
    source: { ...importedEvent.source, eventId: 'erased-message', spaceId: 'erased-chat', commitSequence: 2 } }] });
  await source.processPendingEvents({ sourceScope: { ...erasedScope, clears: [] }, runMaintenance: false,
    generator: async () => ({ output: { memories: [] } }) });
  source.eraseEventSources({ id: 'erase-before-import', scope: erasedScope });
  target.importDatabaseAsAgent(source.paths.databasePath, { confirmAgentId: target.agentId });
  const afterErasure = await target.search('lighthouse museum', { persistTrace: false,
    sourceScope: { ...erasedScope, agentId: target.agentId } });
  assert.equal(afterErasure.status, 'ready');
  target.withRepository((repository, database) => {
    const erased = database.prepare("SELECT id FROM memory_input_events WHERE agent_id=? AND json_extract(metadata_json,'$.eventSourceErased')=1").get(target.agentId);
    assert.ok(erased);
    assert.throws(() => database.prepare('UPDATE memory_input_events SET content_json=? WHERE id=?')
      .run(JSON.stringify({ text: 'Restored private note' }), erased.id), /EVENT_SOURCE_ERASED/);
  });

  const encodedSource = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: 'Agent Source/Ä' }));
  const encodedTarget = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: 'Target Agent/B' }));
  encodedSource.initialize();
  encodedTarget.importDatabaseAsAgent(encodedSource.paths.databasePath, { confirmAgentId: encodedTarget.agentId });
  const relationships = encodedTarget.withRepository(repository => repository.listRelationships(encodedTarget.agentId));
  assert.equal(relationships.length, 1, 'Import must migrate the original relationship instead of creating a second primary dyad.');
  assert.ok(relationships[0].relationship_key.endsWith('|agent:target%20agent%2fb'));
});

test("service imports pending association graph changes under the target Agent", () => {
  const source = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "graph-source" }));
  const target = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "graph-target" }));
  const agentId = source.agentId;
  source.withRepository(repository => {
    const memory = { agentId, kind: "event", layer: "episodic", content: "Visited the lighthouse.", worldFrame: "physical" };
    const entity = repository.upsertEntity({ agentId, kind: "place", canonicalName: "Lighthouse" });
    for (const id of ["visit-a", "visit-b"]) {
      repository.upsertMemory({ ...memory, id });
      repository.linkMemoryEntity({ memoryId: id, entityId: entity.id });
    }
    const edge = { agentId, fromMemoryId: "visit-a", toMemoryId: "visit-b",
      provenance: "association-builder-v1", direction: "undirected" };
    repository.upsertEdge({ ...edge, relation: "associated_with", weight: 0.8 });
    repository.upsertEdge({ ...edge, relation: "shares_entity", weight: 0.9, metadata: { entities: [
      { entityId: entity.id, kind: "place", canonicalName: "Lighthouse", fromRole: "about", toRole: "about" },
    ] } });
    repository.upsertMemory({ ...memory, id: "visit-a", worldId: "other-world", status: "archived" });
  });
  const readChanges = service => service.withRepository((_repository, database) =>
    database.prepare("SELECT agent_id, scope, value FROM association_graph_changes ORDER BY agent_id, scope, value")
      .all().map(row => ({ ...row })),
  { readOnly: true });
  const pending = readChanges(source);
  assert.deepEqual(pending.filter(row => row.value === "visit-a").map(row => row.scope), ["budget", "share", "world"]);

  const report = target.importDatabaseAsAgent(source.paths.databasePath, { confirmAgentId: target.agentId });
  assert.equal(report.status, "imported");
  assert.deepEqual(report.imported.agentIds, [target.agentId]);
  assert.deepEqual(readChanges(target), pending.map(row => ({ ...row, agent_id: target.agentId })));
  assert.deepEqual(readChanges(source), pending);
});

test("service rejects an unscoped database instead of reporting a no-op import", () => {
  const sourceDirectory = temporaryDirectory();
  const sourcePath = path.join(sourceDirectory, "unscoped-memory.db");
  const sourceDatabase = closeAfterTests(openMemoryDatabase(sourcePath));
  sourceDatabase.close();

  const target = closeAfterTests(createMemoryService({
    dataRoot: temporaryDirectory(),
    agentId: "agent-target",
  }));
  target.initialize();

  assert.throws(
    () => target.importDatabaseAsAgent(sourcePath, { confirmAgentId: "agent-target" }),
    (error) => error.code === "IMPORT_AGENT_SCOPE_MISSING",
  );
});

test("service rejects a backup whose manifest hash no longer matches", () => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "agent-test" }));
  const backup = service.backupDatabase({ now: "2026-08-05T04:10:00.000Z" });
  fs.appendFileSync(backup.databasePath, "tampered", "utf8");
  assert.throws(
    () => service.inspectDatabaseBackup(backup.databasePath),
    (error) => error.code === "BACKUP_HASH_MISMATCH",
  );
});

test("prepareModelIntervention().decode() decodes person tokens to readable names and preserves plain text", async () => {
  const service = closeAfterTests(createMemoryService({
    dataRoot: temporaryDirectory(),
    agentId: "intervention-decode",
    defaults: {
      memoryOwner: "小铃",
      userName: "林致",
      primaryUserId: "user-lin",
      companionId: "intervention-decode",
    },
  }));
  service.initialize();
  const intervention = service.prepareModelIntervention("他上次答应去哪家书店？", [
    { role: "user", content: "昨天聊起我们上次约好的计划。" },
    { role: "assistant", content: "你是说关于周末去书店的那次吗？" },
  ]);
  const refsByName = Object.fromEntries(
    Object.entries(intervention.material.people).map(([ref, labels]) => [labels[1] || labels[0], ref]),
  );
  assert.ok(refsByName["小铃"]);
  assert.ok(refsByName["林致"]);
  assert.equal(
    intervention.decode(`⟦${refsByName["林致"]}⟧和⟦${refsByName["小铃"]}⟧约好去哪家书店`),
    "林致和小铃约好去哪家书店",
  );
  assert.equal(
    intervention.decode("上次约好去哪家书店"),
    "上次约好去哪家书店",
  );
  assert.throws(() => intervention.decode("⟦P99⟧上次去哪"), RangeError);
});

test("P2: retryLongTermExtractionFailure aborts immediately on AbortError, INPUT_BATCH_LEASE_LOST, and non-retryable 4xx while retrying 429/500", async () => {
  const createFailedReview = async (agentSuffix) => {
    const service = closeAfterTests(createMemoryService({
      dataRoot: temporaryDirectory(),
      agentId: `retry-fail-fast-${agentSuffix}`,
    }));
    service.appendEvent(inputEvent(`event-${agentSuffix}`));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await service.processPendingEvents({
          generator: async () => {
            throw Object.assign(new Error("initial failure"), { code: "MEMORY_GENERATION_INVALID_OUTPUT" });
          },
          now: `2026-08-04T03:0${attempt}:00.000Z`,
        });
      } catch {
        // expected until exhausted
      }
    }
    const review = service.listHighLevelProposals({ types: ["maintenance-failure"] }).items[0];
    assert.ok(review);
    return { service, reviewId: review.id };
  };

  for (const [label, makeError] of [
    ["abort", () => new DOMException("Cancelled by caller", "AbortError")],
    ["lease-lost", () => Object.assign(new Error("Lease lost"), { code: "INPUT_BATCH_LEASE_LOST" })],
    ["http-400", () => Object.assign(new Error("Bad Request"), { status: 400 })],
    ["http-401", () => Object.assign(new Error("Unauthorized"), { status: 401 })],
    ["http-403", () => Object.assign(new Error("Forbidden"), { diagnostics: { status: 403 } })],
  ]) {
    const { service, reviewId } = await createFailedReview(label);
    let attempts = 0;
    await assert.rejects(
      () => service.retryLongTermExtractionFailure(reviewId, {
        now: "2026-08-04T03:10:00.000Z",
        generator: async () => {
          attempts += 1;
          throw makeError();
        },
      }),
    );
    assert.equal(attempts, 1, `Expected ${label} to abort after 1 attempt, got ${attempts}`);
  }

  for (const [label, status] of [["http-408", 408], ["http-429", 429], ["http-500", 500]]) {
    const { service, reviewId } = await createFailedReview(label);
    let attempts = 0;
    const retried = await service.retryLongTermExtractionFailure(reviewId, {
      now: "2026-08-04T03:10:00.000Z",
      generator: async () => {
        attempts += 1;
        if (attempts < 3) throw Object.assign(new Error(`Transient HTTP ${status}`), { status });
        return { output: extractionModelFixture({ memories: [generatedEventCandidate()] }), usage: {} };
      },
    });
    assert.equal(attempts, 3, `Expected ${label} to retry up to recovery on attempt 3, got ${attempts}`);
    assert.equal(retried.status, "retried");
  }
});

test("listHighLevelProposals and reviewConsoleOverview report real SQL totals, offset pagination, and truncation flags", () => {
  const service = closeAfterTests(createMemoryService({
    dataRoot: temporaryDirectory(),
    agentId: "agent-proposal-pagination",
  }));
  service.initialize();

  const expectedReviewTotal = 7;
  const expectedPendingMaintenance = 4;
  const expectedActiveBatches = 4;
  const expectedExpiredBatches = 3;

  service.withRepository((repository, database) => {
    const source = repository.upsertSource({
      agentId: service.agentId,
      sourceKind: "conversation",
      externalId: "chengyan-console-source",
      occurredAt: "2026-08-10T08:00:00.000Z",
      speaker: "程砚",
      content: "程砚和顾言在青港讨论北极星计划，核桃在旁边晒太阳。",
    });
    const memA = repository.upsertMemory({
      id: "mem-console-a",
      agentId: service.agentId,
      kind: "event",
      layer: "episodic",
      content: "程砚和顾言在青港开会。",
      subjectRole: "user",
      subjectKey: "user",
      reality: "real",
      evidenceMode: "explicit",
      temporalState: "historical",
    });
    const memB = repository.upsertMemory({
      id: "mem-console-b",
      agentId: service.agentId,
      kind: "event",
      layer: "episodic",
      content: "程砚给核桃准备晚餐。",
      subjectRole: "user",
      subjectKey: "user",
      reality: "real",
      evidenceMode: "explicit",
      temporalState: "historical",
    });
    repository.linkSource(memA.id, source.id, "evidence", { authority: "subject_firsthand" });
    repository.linkSource(memB.id, source.id, "evidence", { authority: "subject_firsthand" });

    // 2 actionable structure proposals + 1 suspended pending structure proposal (must be excluded from count).
    for (let index = 0; index < 3; index += 1) {
      const timestamp = `2026-08-10T09:0${index}:00.000Z`;
      const proposal = proposeMemoryStructure(repository, {
        agentId: service.agentId,
        kind: "episode",
        title: `北极星整理 ${index}`,
        content: `程砚整理北极星记录第 ${index} 条。`,
        subjectRole: "user",
        subjectKey: "user",
        memberIds: [memA.id, memB.id],
        confidence: 0.9,
      });
      database.prepare("UPDATE memory_structure_proposals SET created_at = ?, updated_at = ? WHERE id = ?")
        .run(timestamp, timestamp, proposal.id);
      if (index === 2) {
        database.prepare("UPDATE memory_structure_proposals SET metadata_json = ? WHERE id = ?")
          .run(JSON.stringify({ evidenceSuspended: true }), proposal.id);
      }
    }

    // 2 pending ingestion decisions.
    for (let index = 0; index < 2; index += 1) {
      const timestamp = `2026-08-10T09:1${index}:00.000Z`;
      const decision = repository.recordIngestionDecision({
        agentId: service.agentId,
        batchId: "batch-console-ingest",
        candidateIndex: index,
        decision: "review",
        resultStatus: "review",
        reasonCodes: ["needs-confirmation"],
        candidate: { kind: "fact", title: `程岚近况 ${index}`, content: `程岚在青港备考第 ${index} 阶段。` },
        sourceIds: [source.id],
      });
      database.prepare("UPDATE memory_ingestion_decisions SET created_at = ?, updated_at = ? WHERE id = ?")
        .run(timestamp, timestamp, decision.id);
    }

    // 1 pending event-continuity-review task (must count under event-continuity, NOT under maintenance-failure).
    const continuity = repository.recordExhaustedMaintenanceFailure({
      agentId: service.agentId,
      lane: "semantic",
      taskType: "event-continuity-review",
      payload: { memoryId: memA.id, candidateIds: [memB.id] },
      result: { rationale: "需确认是否为同一事件。" },
      errorMessage: "event continuity confirmation",
      failedAt: "2026-08-10T09:30:00.000Z",
    });
    assert.ok(continuity.id);

    // 1 pending maintenance-failure task + 1 pending failed consolidation run (older than newer not-required runs).
    repository.recordExhaustedMaintenanceFailure({
      agentId: service.agentId,
      lane: "semantic",
      taskType: "long-term-extraction",
      payload: { batchId: "batch-failed-1", eventIds: ["ev-failed-1"] },
      result: { status: "manual-review-required" },
      errorMessage: "上游模型超时",
      failedAt: "2026-08-10T09:20:00.000Z",
    });

    const failedRun = repository.recordConsolidationRun({
      id: "consolidation-failed-1",
      agentId: service.agentId,
      policyVersion: "consolidation-v1",
      triggerIds: [memA.id],
      candidateIds: [memB.id],
      inputHash: "failed-run-hash-1",
    });
    database.prepare(`
      UPDATE memory_consolidation_runs
      SET status = 'failed', review_state = 'pending', error_message = '整理超时',
          created_at = '2026-08-10T08:50:00.000Z', updated_at = '2026-08-10T08:50:00.000Z'
      WHERE id = ?
    `).run(failedRun.id);

    // Newer completed consolidation runs with review_state='not-required' must NOT hide the older failed run.
    for (let index = 0; index < 3; index += 1) {
      const completedRun = repository.recordConsolidationRun({
        id: `consolidation-completed-${index}`,
        agentId: service.agentId,
        policyVersion: "consolidation-v1",
        triggerIds: [memA.id],
        candidateIds: [],
        inputHash: `completed-run-hash-${index}`,
      });
      const timestamp = `2026-08-10T09:4${index}:00.000Z`;
      database.prepare(`
        UPDATE memory_consolidation_runs
        SET status = 'completed', review_state = 'not-required', created_at = ?, updated_at = ?
        WHERE id = ?
      `).run(timestamp, timestamp, completedRun.id);
    }

    // 4 pending maintenance tasks (exceeds overview limit=2).
    for (let index = 0; index < expectedPendingMaintenance; index += 1) {
      repository.enqueueMaintenanceTask({
        agentId: service.agentId,
        lane: "semantic",
        taskType: "retrieval-context",
        payload: { memoryIds: [memA.id], index },
      });
    }

    // 4 processing input batches (3 expired + 1 active, exceeds overview limit=2).
    for (let index = 0; index < expectedActiveBatches; index += 1) {
      const leaseExpiresAt = index < expectedExpiredBatches
        ? "2026-08-10T09:50:00.000Z"
        : "2026-08-10T11:00:00.000Z";
      const createdAt = `2026-08-10T09:0${index}:00.000Z`;
      database.prepare(`
        INSERT INTO memory_input_batches (
          id, agent_id, status, input_hash, event_count, event_ids_json,
          output_json, error_message, created_at, completed_at,
          lease_owner, lease_expires_at, updated_at, input_character_count
        ) VALUES (?, ?, 'processing', ?, 1, '[]', '{}', '', ?, NULL, 'worker-1', ?, ?, 10)
      `).run(`batch-active-${index}`, service.agentId, String(index).padStart(64, "a"), createdAt, leaseExpiresAt, createdAt);
    }
  });

  // Paginate through all high-level proposals with limit=2.
  const collected = [];
  for (let offset = 0; ; offset += 2) {
    const page = service.listHighLevelProposals({ limit: 2, offset });
    assert.equal(page.total, expectedReviewTotal);
    assert.equal(page.limit, 2);
    assert.equal(page.offset, offset);
    const expectMore = offset + page.items.length < expectedReviewTotal;
    assert.equal(page.hasMore, expectMore);
    assert.equal(page.truncated, expectMore);
    collected.push(...page.items);
    if (!page.hasMore) break;
  }
  assert.equal(collected.length, expectedReviewTotal);
  assert.equal(new Set(collected.map((item) => `${item.type}:${item.id}`)).size, expectedReviewTotal);
  for (let index = 1; index < collected.length; index += 1) {
    const prev = collected[index - 1];
    const curr = collected[index];
    assert.ok(
      prev.createdAt > curr.createdAt || (prev.createdAt === curr.createdAt && prev.id >= curr.id),
      "Paginated high-level proposals must stay globally sorted by createdAt DESC, id DESC",
    );
  }

  // Maintenance-failure filter with limit=1 must count both maintenance task and older failed consolidation run.
  const mfPage1 = service.listHighLevelProposals({ types: ["maintenance-failure"], limit: 1, offset: 0 });
  const mfPage2 = service.listHighLevelProposals({ types: ["maintenance-failure"], limit: 1, offset: 1 });
  assert.equal(mfPage1.total, 2);
  assert.equal(mfPage1.hasMore, true);
  assert.equal(mfPage1.truncated, true);
  assert.equal(mfPage2.total, 2);
  assert.equal(mfPage2.hasMore, false);
  assert.equal(mfPage2.truncated, false);
  assert.equal(mfPage2.items[0].proposal.maintenanceFailureKind, "consolidation");

  // Unsupported state for a proposal type returns empty with zero total.
  const unsupported = service.listHighLevelProposals({ types: ["structure"], reviewStates: ["revoked"] });
  assert.deepEqual(unsupported, { total: 0, limit: 100, offset: 0, hasMore: false, truncated: false, items: [] });

  // reviewConsoleOverview with small limit=2 must report real totals across reviews, maintenance, and pipeline.
  const actualPendingMaintenance = service.withRepository((_, database) => Number(database.prepare(
    "SELECT COUNT(*) AS count FROM memory_maintenance_tasks WHERE agent_id = ? AND status = 'pending'",
  ).get(service.agentId).count), { readOnly: true });
  assert.ok(actualPendingMaintenance >= expectedPendingMaintenance);
  const overview = service.reviewConsoleOverview({
    limit: 2,
    offset: 2,
    now: "2026-08-10T10:00:00.000Z",
  });
  assert.equal(overview.counts.reviews, expectedReviewTotal);
  assert.equal(overview.counts.pendingMaintenance, actualPendingMaintenance);
  assert.equal(overview.counts.failedMaintenance, 3); // 2 failed maintenance tasks + 1 failed consolidation run
  assert.equal(overview.counts.activeBatches, expectedActiveBatches);
  assert.equal(overview.counts.expiredBatches, expectedExpiredBatches);
  assert.equal(overview.reviews.total, expectedReviewTotal);
  assert.equal(overview.reviews.limit, 2);
  assert.equal(overview.reviews.offset, 2);
  assert.equal(overview.reviews.hasMore, true);
  assert.equal(overview.reviews.truncated, true);
  assert.equal(overview.reviews.items.length, 2);
  assert.deepEqual(
    overview.reviews.items.map((item) => item.id),
    collected.slice(2, 4).map((item) => item.id),
  );
  assert.equal(overview.pipeline.activeBatches.length, 2);
  assert.equal(overview.pipeline.activeBatchesTotal, expectedActiveBatches);
  assert.equal(overview.pipeline.activeBatchesTruncated, true);
  assert.equal(overview.maintenance.tasks.length, 2);
  assert.equal(overview.maintenance.tasksTotal, actualPendingMaintenance + 2);
  assert.equal(overview.maintenance.tasksTruncated, true);
});
