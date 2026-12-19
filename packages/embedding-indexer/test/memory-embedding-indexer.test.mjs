import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MemoryRepository, memoryRetrievalContextSourceHash, openMemoryDatabase, withEventSourceExecution } from "@suzu-memory/core";
import { withUsageRecorder } from '@suzu-memory/usage-ledger';

import {
  assessMemoryRetrievalContextNeed,
  assessMemoryRetrievalContextCriticNeed,
  buildMemoryEmbeddingDocument,
  generateMemoryRetrievalContexts,
  memoryEmbeddingContentHash,
  parseMemoryRetrievalContextCritique,
  parseMemoryRetrievalContextProposal,
  prepareMemoryEmbeddingDocument,
  syncMemoryEmbeddings,
} from "../src/index.mjs";

test('English retrieval context recognizes discourse references and negation without substring triggers', () => {
  for (const content of ['That exhibition was far more crowded than Caroline had expected.',
    'She decided to return to the same museum with Melanie.']) {
    const selection = assessMemoryRetrievalContextNeed({ content });
    assert.ok(selection.reasons.includes('leading-reference'));
    assert.ok(assessMemoryRetrievalContextCriticNeed({ content, subject_role: 'user' }, selection).needed);
  }
  for (const content of ["Caroline didn't attend the concert.", 'Caroline never visited that museum.']) {
    const assessment = assessMemoryRetrievalContextCriticNeed({ content, subject_role: 'user' });
    assert.ok(assessment.reasons.includes('negation-boundary'));
  }
  assert.equal(assessMemoryRetrievalContextNeed({ content: 'Itinerary planning occupied Caroline for the entire afternoon.' }).needed, false);
  assert.ok(!assessMemoryRetrievalContextCriticNeed({ content: 'Caroline wrote a notebook entry.', subject_role: 'user' })
    .reasons.includes('negation-boundary'));
});

function fixture() {
  const root = createTestDirectory(path.join(os.tmpdir(), "suzu-memory-indexer-"));
  const database = closeAfterTests(openMemoryDatabase(path.join(root, "memory.db")));
  const repository = new MemoryRepository(database);
  repository.upsertMemory({
    id: "relationship-state",
    agentId: "agent-test",
    kind: "relationship",
    layer: "relational",
    title: "双方是恋人关系",
    content: "用户明确把 Agent 当成恋人。",
    subjectRole: "user",
    subjectKey: "user",
    stateFamily: "relationship",
    statePhase: "active",
    temporalState: "current",
    reality: "real",
  });
  repository.upsertMemory({
    id: "museum-event",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    title: "科技馆之行",
    content: "用户周六去了科技馆。",
    subjectRole: "user",
    subjectKey: "user",
    eventDate: "2026-07-11",
    reality: "real",
  });
  repository.upsertMemory({
    id: "raw-utterance",
    agentId: "agent-test",
    kind: "utterance",
    layer: "evidence",
    content: "这是需要进入独立情景证据索引的原话。",
    subjectRole: "user",
    subjectKey: "user",
  });
  return { root, database, repository };
}

function fakeProvider({ dimensions = 3, fail = false } = {}) {
  const calls = [];
  const provider = async (text) => {
    const response = await provider.embedMany([text]);
    return { ...response, vector: response.vectors[0] };
  };
  provider.model = "text-embedding-v4";
  provider.dimensions = dimensions;
  provider.embedMany = async (texts) => {
    calls.push([...texts]);
    if (fail) throw new Error("provider failed");
    return {
      model: provider.model,
      vectors: texts.map((text, index) => Float32Array.from(
        Array.from({ length: dimensions }, (_, dimension) => text.length + index + dimension + 1),
      )),
      usage: { prompt_tokens: texts.length * 10, total_tokens: texts.length * 10 },
      requestId: `request-${calls.length}`,
      metadata: { provider: "fake" },
    };
  };
  provider.calls = calls;
  return provider;
}

function fakeContextGenerators({
  approved = true,
  context = "这条记忆回答用户的大学教育背景和就读学校。",
  queryTerms = ["大学", "教育背景", "读的哪里", "就读学校"],
} = {}) {
  const calls = [];
  const generator = async (request) => {
    calls.push(request);
    if (request.schemaName === "memory_retrieval_context_proposal_v1") {
      return {
        output: {
          context,
          queryTerms,
        },
        model: "fake-context-model",
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        requestId: "proposal-request",
        durationMs: 12,
        metadata: { provider: "fake" },
      };
    }
    if (request.schemaName === "memory_retrieval_context_critic_v1") {
      return {
        output: approved
          ? { approved: true, issues: [] }
          : { approved: false, issues: ["提案引入了源记忆没有的事实。"] },
        model: "fake-critic-model",
        usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
        requestId: "critic-request",
        durationMs: 8,
        metadata: { provider: "fake" },
      };
    }
    throw new Error(`unexpected schema ${request.schemaName}`);
  };
  generator.calls = calls;
  return generator;
}

test("selects only memories whose own text is too short or starts with an unresolved reference", () => {
  assert.deepEqual(
    assessMemoryRetrievalContextNeed({
      title: "矿大教育经历",
      content: "其实我上的是矿大",
    }).reasons,
    ["short-content"],
  );
  assert.deepEqual(
    assessMemoryRetrievalContextNeed({
      title: "后续处理",
      content: "这件事后来经过几轮讨论才确定了最终处理方式，并保留了完整证据和当时双方确认过的时间记录。",
    }).reasons,
    ["leading-reference"],
  );
  assert.equal(
    assessMemoryRetrievalContextNeed({
      title: "科技馆机器人展",
      content: "用户在 2026 年 7 月 11 日去了上海科技馆，并依次参观了机器人展、航天展和自然历史展区。",
    }).needed,
    false,
  );
});

test("uses an independent critic only for subject, world, state, time, negation, or reference risks", () => {
  assert.equal(assessMemoryRetrievalContextCriticNeed({
    content: "用户明确说自己上的是矿大。",
    subjectRole: "user",
    reality: "real",
  }, { reasons: ["short-content"] }).needed, false);
  assert.deepEqual(assessMemoryRetrievalContextCriticNeed({
    content: "这件事后来没有继续。",
    subjectRole: "user",
    reality: "real",
    eventDate: "2026-07-11",
  }, { reasons: ["leading-reference"] }).reasons, [
    "unresolved-reference",
    "time-boundary",
    "negation-boundary",
  ]);
});

test("builds deterministic text from semantic fields without metadata noise", () => {
  const memory = {
    id: "memory-1",
    kind: "relationship",
    title: "周六整理书单的约定",
    content: "我答应 Mio 周六九点整理小说书单。",
    subject_role: "user",
    subject_key: "person-internal-id",
    canonical_key: "generated-booklist-key",
    state_family: "goal",
    state_phase: "active",
    representation_layer: "reported",
    temporal_state: "current",
    event_date: "2026-09-26",
    event_start: "2026-09-26T01:00:00.000Z",
    valid_from: "2026-09-22T01:00:00.000Z",
    valid_to: "2026-09-27T01:00:00.000Z",
    reality: "real",
    metadata: { privateNoise: "不应进入向量" },
  };
  const text = buildMemoryEmbeddingDocument(memory);
  assert.equal(text, "标题：周六整理书单的约定\n内容：我答应 Mio 周六九点整理小说书单。");
  assert.equal(memoryEmbeddingContentHash(memory), memoryEmbeddingContentHash({
    title: memory.title, content: memory.content,
  }));
});

test('English identity and goal anchors follow the document language and deduplicate terms', () => {
  const identity = { state_family: 'identity', content: 'Avery turned thirty and is a manager.',
    metadata: { stateTarget: { identityField: 'age' } } };
  assert.match(buildMemoryEmbeddingDocument(identity), /^Identity field: age$/mu);
  assert.doesNotMatch(buildMemoryEmbeddingDocument({ ...identity, title: 'AGE', content: 'Avery turned thirty.' }), /Identity field/u);
  const occupation = { ...identity, content: 'Avery repaired theatre lights.',
    metadata: { stateTarget: { identityField: 'occupation' } } };
  assert.match(buildMemoryEmbeddingDocument(occupation), /^Identity field: occupation$/mu);
  assert.doesNotMatch(buildMemoryEmbeddingDocument(occupation), /\p{Script=Han}/u);
  const goal = { state_family: 'goal', content: 'Submit the application next week.',
    metadata: { goalClaim: { deadlineDate: '2026-07-24' } } };
  assert.match(buildMemoryEmbeddingDocument(goal), /^Deadline: 2026-07-24$/mu);
  assert.doesNotMatch(buildMemoryEmbeddingDocument(goal), /\p{Script=Han}/u);
  assert.doesNotMatch(buildMemoryEmbeddingDocument({ ...goal, content: 'Submit by 2026-07-24.' }), /Deadline/u);
});

test("reuses vectors after structured state and relationship changes", async (t) => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  const provider = fakeProvider();
  const sync = () => syncMemoryEmbeddings({
    repository, agentId: "agent-test", embeddingProvider: provider,
    memoryIds: ["museum-event"],
  });
  await sync();
  const original = repository.listEmbeddings("agent-test", provider.model)[0];
  const memory = repository.getMemory("museum-event");
  repository.upsertMemory({
    id: memory.id, agentId: "agent-test", kind: memory.kind, layer: memory.layer,
    title: memory.title, content: memory.content,
    subjectRole: "user", subjectKey: "person-internal-id",
    canonicalKey: "resolved-museum-key", temporalState: "historical",
    eventDate: "2026-07-12", validTo: "2026-07-13T00:00:00.000Z",
    metadata: { reviewState: "accepted" },
  });
  repository.upsertEdge({
    agentId: "agent-test", fromMemoryId: memory.id,
    toMemoryId: "relationship-state", relation: "associated_with",
    direction: "directed", weight: 1, confidence: 1,
  });
  const report = await sync();
  assert.equal(report.reused, 1);
  assert.equal(report.added, 0);
  assert.equal(provider.calls.length, 1);
  assert.equal(repository.getMemory(memory.id).canonical_key, "resolved-museum-key");
  assert.equal(repository.getMemory(memory.id).event_date, "2026-07-12");
  assert.equal(repository.listEmbeddings("agent-test", provider.model)[0].content_hash, original.content_hash);
});

test("ordinary synchronization retains legacy vectors and force rebuilds them", async (t) => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  const provider = fakeProvider();
  const legacyText = [
    "记忆类型：event", "标题：科技馆之行", "内容：用户周六去了科技馆。",
    "主体角色：user", "主体标识：user", "发生日期：2026-07-11", "现实属性：real",
  ].join("\n");
  const legacyHash = createHash("sha256").update(legacyText).digest("hex");
  repository.upsertEmbedding({
    memoryId: "museum-event", model: provider.model, vector: new Float32Array([1, 0, 0]),
    contentHash: legacyHash,
  });
  const options = { repository, agentId: "agent-test", embeddingProvider: provider, memoryIds: ["museum-event"] };
  const plan = await syncMemoryEmbeddings({ ...options, dryRun: true });
  assert.equal(plan.pending, 0);
  assert.equal(plan.reused, 1);
  assert.equal(provider.calls.length, 0);
  const result = await syncMemoryEmbeddings(options);
  assert.equal(result.reused, 1);
  assert.equal(result.added, 0);
  assert.equal(provider.calls.length, 0);
  assert.equal(repository.listEmbeddings("agent-test", provider.model)[0].content_hash, legacyHash);
  const forced = await syncMemoryEmbeddings({ ...options, force: true });
  assert.equal(forced.added, 1);
  assert.equal(provider.calls[0][0], "标题：科技馆之行\n内容：用户周六去了科技馆。");
  assert.equal(repository.listEmbeddings("agent-test", provider.model)[0].content_hash,
    memoryEmbeddingContentHash(repository.getMemory("museum-event")));
  const repeated = await syncMemoryEmbeddings(options);
  assert.equal(repeated.reused, 1);
  assert.equal(provider.calls.length, 1);
});

test('a late embedding response cannot overwrite the vector for edited content', async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  let finishOld, started;
  const requestStarted = new Promise(resolve => { started = resolve; });
  const old = Object.assign(async () => assert.fail('Use the batch embedding entry point.'), {
    model: 'race-test', dimensions: 3,
    embedMany: async () => {
      started();
      return new Promise(resolve => { finishOld = () => resolve({ model: old.model, vectors: [[1, 0, 0]] }); });
    },
  });
  const first = syncMemoryEmbeddings({ repository, agentId: 'agent-test', embeddingProvider: old, memoryIds: ['museum-event'] });
  await requestStarted;
  repository.editMemoryManually({ agentId: 'agent-test', memoryId: 'museum-event',
    patch: { content: 'The museum trip was cancelled; I went to the library instead.' }, reason: 'Corrected destination' });
  const fresh = Object.assign(async () => ({ model: old.model, vector: [0, 1, 0] }), { model: old.model, dimensions: 3 });
  await syncMemoryEmbeddings({ repository, agentId: 'agent-test', embeddingProvider: fresh, memoryIds: ['museum-event'] });
  const expected = repository.listEmbeddings('agent-test', old.model)[0];
  finishOld();
  const late = await first;
  const actual = repository.listEmbeddings('agent-test', old.model)[0];
  assert.equal(actual.content_hash, expected.content_hash);
  assert.deepEqual(actual.vector, expected.vector);
  assert.equal(late.failed, 1);
  assert.deepEqual(late.failures[0].memoryIds, ['museum-event']);
  assert.equal(late.failures[0].errorCode, 'MEMORY_EMBEDDING_SOURCE_CHANGED');
});

test('deleting a memory while its embedding is pending does not restore a vector', async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  const provider = Object.assign(async () => {
    repository.setMemoryDeleted({ agentId: 'agent-test', memoryId: 'museum-event' });
    return { model: 'deletion-test', vector: [1, 0] };
  }, { model: 'deletion-test', dimensions: 2 });
  const result = await syncMemoryEmbeddings({ repository, agentId: 'agent-test', embeddingProvider: provider, memoryIds: ['museum-event'] });
  assert.equal(result.added, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.skipped, 1);
  assert.equal(database.prepare('SELECT count(*) n FROM memory_embeddings WHERE memory_id=?').get('museum-event').n, 0);
});

test("indexes structured memories and raw evidence, reuses hashes, and reindexes a changed node", async () => {
  const { database, repository } = fixture();
  const provider = fakeProvider();
  const first = await syncMemoryEmbeddings({
    repository,
    agentId: "agent-test",
    embeddingProvider: provider,
  });
  assert.equal(first.added, 3);
  assert.equal(first.excludedByKind, 0);
  assert.equal(provider.calls.length, 1);
  assert.match(provider.calls.flat().join("\n"), /独立情景证据索引/u);

  const second = await syncMemoryEmbeddings({
    repository,
    agentId: "agent-test",
    embeddingProvider: provider,
  });
  assert.equal(second.added, 0);
  assert.equal(second.reused, 3);
  assert.equal(provider.calls.length, 1);

  repository.editMemoryManually({
    agentId: "agent-test",
    memoryId: "museum-event",
    patch: { content: "用户周六去了科技馆并参观机器人展。" },
    reason: "test",
  });
  assert.equal(repository.listEmbeddings("agent-test", provider.model, { memoryIds: ["museum-event"] }).length, 0);
  assert.deepEqual(repository.listMaintenanceTasks("agent-test", { taskTypes: ["memory-embedding"], statuses: ["pending"] })
    .flatMap(task => task.payload.memoryIds), ["museum-event"]);
  const third = await syncMemoryEmbeddings({
    repository,
    agentId: "agent-test",
    embeddingProvider: provider,
  });
  assert.equal(third.added, 1);
  assert.equal(third.reused, 2);
  assert.equal(provider.calls.length, 2);
  assert.match(provider.calls.at(-1)[0], /机器人展/u);
  database.close();
});

test('summary and retrieval context changes invalidate only the document they change', async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  const agentId = 'agent-test';
  const summary = repository.upsertMemory({ agentId, kind: 'topic', layer: 'semantic', title: '逛展',
    content: '几次周末看展的经历。' });
  const provider = fakeProvider();
  const sync = () => syncMemoryEmbeddings({ repository, agentId, embeddingProvider: provider });
  const rows = id => repository.listEmbeddings(agentId, provider.model, { memoryIds: [id] });
  assert.equal((await sync()).added, 4);
  const untouched = rows('relationship-state');
  const previousSummary = rows(summary.id);
  const writeSummary = () => repository.updateStructureSummary({
    agentId, memoryId: summary.id, title: '参观机器人的经历', content: '在科技馆体验机器人的路线和安排。',
  });
  repository.transaction(() => {
    writeSummary();
    assert.deepEqual(rows(summary.id), []);
    return 'undo';
  }, { rollbackWhen: () => true });
  assert.deepEqual(rows(summary.id), previousSummary);
  assert.equal(repository.getMemory(summary.id).content, summary.content);
  writeSummary();
  assert.deepEqual(rows(summary.id), []);
  assert.equal((await sync()).added, 1);
  assert.equal(provider.calls.at(-1).length, 1);
  assert.match(provider.calls.at(-1)[0], /体验机器人的路线/u);
  const context = { agentId, memoryId: 'museum-event', policyVersion: 'new-context',
    sourceHash: memoryRetrievalContextSourceHash(repository.getMemory('museum-event')),
    contextText: '科技馆之行是楼上机器人实验区的参观记录。', queryTerms: ['机器人实验区'], promptVersion: 'test' };
  repository.upsertMemoryRetrievalContext(context);
  assert.deepEqual(rows('museum-event'), []);
  assert.equal((await sync()).added, 1);
  assert.equal(provider.calls.at(-1).length, 1);
  assert.match(provider.calls.at(-1)[0], /机器人实验区/u);
  const stored = rows('museum-event');
  repository.upsertMemoryRetrievalContext({ ...context, policyVersion: 'same-text-new-policy' });
  assert.deepEqual(rows('museum-event'), stored);
  assert.deepEqual(rows('relationship-state'), untouched);
});

test('new state vectors carry exact dates and identity field labels, and metadata writes reindex changed facts', async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  const agentId = 'agent-test';
  const goal = repository.upsertMemory({ agentId, kind: 'plan', layer: 'prospective', stateFamily: 'goal',
    content: '下周前把申请材料寄出。', metadata: { reportedStateDraft: { goalClaim: { deadlineDate: '2026-07-24' } } } });
  const identity = repository.upsertMemory({ agentId, kind: 'fact', layer: 'semantic', stateFamily: 'identity',
    content: '以前在剧院当灯光师。', metadata: { stateTarget: { identityField: 'occupation' } } });
  const provider = fakeProvider();
  const sync = () => syncMemoryEmbeddings({ repository, agentId, embeddingProvider: provider, memoryIds: [goal.id, identity.id] });
  assert.equal((await sync()).added, 2);
  const text = provider.calls[0].join('\n');
  assert.match(text, /截止日期：2026-07-24/u);
  assert.match(text, /身份类别：职业/u);
  assert.doesNotMatch(text, /多大|工作/u);
  repository.updateMemoryMetadata({ agentId, memoryId: goal.id,
    metadata: { reportedStateDraft: { goalClaim: { deadlineDate: '2026-07-28' } } } });
  assert.equal(repository.listEmbeddings(agentId, provider.model, { memoryIds: [goal.id] }).length, 0);
  assert.equal((await sync()).added, 1);
  assert.equal(provider.calls.at(-1).length, 1);
  assert.match(provider.calls.at(-1)[0], /截止日期：2026-07-28/u);
  assert.doesNotMatch(provider.calls.at(-1)[0], /2026-07-24/u);
  assert.doesNotMatch(buildMemoryEmbeddingDocument({ ...goal, content: '须在 2026-07-24 前寄出。' }), /截止日期/u);
});


for (const [beforeDimensions, afterDimensions] of [[2, 3], [3, 2]]) {
  test("rebuilds same-text vectors when selected dimensions change from " + beforeDimensions + " to " + afterDimensions, async t => {
    const { database, repository } = fixture();
    t.after(() => database.close());
    const first = fakeProvider({ dimensions: beforeDimensions });
    await syncMemoryEmbeddings({ repository, agentId: "agent-test", embeddingProvider: first });
    const before = repository.listEmbeddings("agent-test", first.model);
    const changed = fakeProvider({ dimensions: afterDimensions });
    const options = { repository, agentId: "agent-test", embeddingProvider: changed };
    const planned = await syncMemoryEmbeddings({ ...options, dryRun: true });
    assert.equal(planned.pending, 3);
    assert.equal(planned.reused, 0);
    assert.equal(changed.calls.length, 0);
    assert.deepEqual(repository.listEmbeddings("agent-test", first.model), before);
    const rebuilt = await syncMemoryEmbeddings(options);
    assert.equal(rebuilt.added, 3);
    assert.equal(rebuilt.reused, 0);
    assert.equal(changed.calls.length, 1);
    const after = repository.listEmbeddings("agent-test", first.model);
    assert.ok(after.every(row => row.dimensions === afterDimensions));
    assert.deepEqual(after.map(row => row.content_hash), before.map(row => row.content_hash));
    const repeated = await syncMemoryEmbeddings(options);
    assert.equal(repeated.reused, 3);
    assert.equal(repeated.added, 0);
    assert.equal(changed.calls.length, 1);
    const defaults = await syncMemoryEmbeddings({ ...options, dimensions: 0 });
    assert.equal(defaults.reused, 3);
    assert.equal(changed.calls.length, 1);
  });
}

test('selected maintenance reads only selected bodies and reusable vectors from a large library', async t => {
  const { repository, database } = fixture();
  t.after(() => database.close());
  repository.transaction(() => {
    for (let index = 0; index < 401; index++) {
      const memory = repository.upsertMemory({ id: `unrelated-${index}`, agentId: 'agent-test', kind: 'fact',
        layer: 'semantic', content: `An independently recorded observation number ${index}.` });
      repository.upsertEmbedding({ memoryId: memory.id, model: 'scoped', vector: [1, 0],
        contentHash: memoryEmbeddingContentHash(memory) });
    }
  });
  const original = repository.getMemory('unrelated-0');
  repository.upsertMemory({ id: 'selected-copy', agentId: 'agent-test', kind: 'fact', layer: 'semantic', content: original.content });
  const bodyReads = [], vectorReads = [];
  const list = repository.listMemories.bind(repository), vectors = repository.readEmbeddingRows.bind(repository);
  repository.listMemories = (...args) => { const page = list(...args); bodyReads.push(...page.items.map(row => row.id)); return page; };
  repository.readEmbeddingRows = (...args) => { const rows = vectors(...args); vectorReads.push(...rows.map(row => row.memory_id)); return rows; };
  const indexed = await syncMemoryEmbeddings({ repository, agentId: 'agent-test', memoryIds: ['selected-copy'],
    embeddingProvider: Object.assign(async () => { throw new Error('Same content must reuse its stored vector.'); }, { model: 'scoped', dimensions: 2 }) });
  assert.equal(indexed.copied, 1);
  assert.deepEqual(bodyReads, ['selected-copy']);
  assert.deepEqual(vectorReads, ['unrelated-0']);
  assert.equal(repository.listEmbeddings('agent-test', 'scoped', { memoryIds: [] }).length, 0);
  assert.equal(repository.listMemories('agent-test', { memoryIds: [] }).total, 0);
  bodyReads.length = 0;
  const skipped = await generateMemoryRetrievalContexts({ repository, agentId: 'agent-test', memoryIds: ['selected-copy'],
    proposer: async () => { throw new Error('Self-contained text needs no context model.'); }, critic: async () => { throw new Error('No critic needed.'); } });
  assert.equal(skipped.skipped, 1);
  assert.deepEqual(bodyReads, ['selected-copy']);
});

test("copies only dimension-compatible same-content vectors instead of reusing an incompatible node vector", async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  const target = repository.getMemory("museum-event");
  for (const id of ["museum-copy-a", "museum-copy-b"]) repository.upsertMemory({
    id, agentId: "agent-test", kind: target.kind, layer: target.layer,
    title: target.title, content: target.content, subjectRole: "user", subjectKey: "user",
  });
  const model = "text-embedding-v4", contentHash = memoryEmbeddingContentHash(target);
  repository.upsertEmbedding({ memoryId: target.id, model, vector: [1, 0], contentHash });
  repository.upsertEmbedding({ memoryId: "museum-copy-a", model, vector: [0, 1, 0], contentHash });
  repository.upsertEmbedding({ memoryId: "museum-copy-b", model, vector: [1, 0], contentHash });
  const provider = fakeProvider({ dimensions: 3 });
  const result = await syncMemoryEmbeddings({ repository, agentId: "agent-test", embeddingProvider: provider,
    memoryIds: [target.id] });
  assert.equal(result.copied, 1);
  assert.equal(result.reused, 1);
  assert.equal(result.added, 0);
  assert.equal(provider.calls.length, 0);
  const stored = repository.listEmbeddings("agent-test", model).find(row => row.memory_id === target.id);
  assert.equal(stored.dimensions, 3);
  assert.deepEqual(Array.from(stored.vector), [0, 1, 0]);
});

test("keeps old vectors on a failed dimension rebuild and retries them during later maintenance", async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  const original = fakeProvider({ dimensions: 2 });
  await syncMemoryEmbeddings({ repository, agentId: "agent-test", embeddingProvider: original });
  const before = repository.listEmbeddings("agent-test", original.model);
  const failed = await syncMemoryEmbeddings({ repository, agentId: "agent-test",
    embeddingProvider: fakeProvider({ dimensions: 3, fail: true }), maxRetries: 0 });
  assert.equal(failed.status, "error");
  assert.equal(failed.failed, 3);
  assert.equal(failed.reused, 0);
  assert.deepEqual(repository.listEmbeddings("agent-test", original.model), before);
  const recovered = await syncMemoryEmbeddings({ repository, agentId: "agent-test", embeddingProvider: fakeProvider({ dimensions: 3 }) });
  assert.equal(recovered.added, 3);
  assert.ok(repository.listEmbeddings("agent-test", original.model).every(row => row.dimensions === 3));
});

test("adds the adjacent exchange to an utterance embedding without changing the stored utterance", async () => {
  const { database, repository } = fixture();
  const provider = fakeProvider();
  const index = () => syncMemoryEmbeddings({ repository, agentId: "agent-test", embeddingProvider: provider,
    memoryIds: ["raw-utterance"] });
  const origin = repository.getMemory('raw-utterance');
  const legacy = buildMemoryEmbeddingDocument(origin, { retrievalContext: { contextText: `User：${origin.content}` } });
  const legacyHash = createHash('sha256').update(legacy).digest('hex');
  repository.upsertEmbedding({ memoryId: origin.id, model: provider.model, vector: [1, 0, 0],
    contentHash: legacyHash, sourceMemoryIds: [origin.id] });
  const reuse = await index();
  assert.equal(reuse.reused, 1);
  assert.equal(reuse.added, 0);
  assert.equal(provider.calls.length, 0);
  repository.upsertMemory({
    id: "raw-utterance-reply",
    agentId: "agent-test",
    kind: "utterance",
    layer: "evidence",
    content: "Agent 回应了这段独立情景证据。",
    subjectRole: "agent",
    subjectKey: "agent-test",
    eventStart: "2026-08-06T04:01:00.000Z",
    metadata: { speaker: "Agent" },
  });
  repository.upsertEdge({
    agentId: "agent-test",
    fromMemoryId: "raw-utterance",
    toMemoryId: "raw-utterance-reply",
    relation: "followed_by",
    direction: "directed",
    weight: 1,
    confidence: 1,
  });
  const vectors = () => repository.listEmbeddings("agent-test", provider.model, { memoryIds: ["raw-utterance"] });
  assert.deepEqual(vectors(), []);
  const result = await index();
  assert.equal(result.added, 1);
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls.at(-1)[0].split(origin.content).length - 1, 1);
  assert.match(provider.calls.at(-1)[0], /Agent 回应了这段独立情景证据/u);
  assert.deepEqual(new Set(JSON.parse(vectors()[0].source_memory_ids_json)), new Set([origin.id, 'raw-utterance-reply']));
  assert.equal(repository.getMemory("raw-utterance").content, "这是需要进入独立情景证据索引的原话。");
  repository.editMemoryManually({ agentId: "agent-test", memoryId: "raw-utterance-reply",
    patch: { content: "Agent 补充了讨论的日期。" } });
  assert.deepEqual(vectors(), []);
  assert.equal((await index()).added, 1);
  assert.match(provider.calls.at(-1)[0], /补充了讨论的日期/u);
  database.close();
});

test("indexes only still-pending provisional impressions when explicitly queued", async () => {
  const { database, repository } = fixture();
  repository.upsertMemory({
    id: "provisional-memory",
    agentId: "agent-test",
    kind: "fact",
    layer: "provisional",
    content: "Agent 猜测用户喜欢参观科技馆。",
    subjectRole: "user",
    subjectKey: "user",
    evidenceMode: "inferred",
    status: "archived",
    metadata: { provisional: true, epistemicStatus: "agent_impression" },
  });
  const decision = repository.recordIngestionDecision({
    agentId: "agent-test",
    batchId: "batch-provisional-index",
    candidateIndex: 0,
    decision: "review",
    resultStatus: "review",
    reasonCodes: ["user-memory-without-user-source"],
    candidate: { kind: "fact", content: "用户喜欢参观科技馆。" },
    provisionalMemoryId: "provisional-memory",
  });
  const provider = fakeProvider();
  const indexed = await syncMemoryEmbeddings({
    repository,
    agentId: "agent-test",
    embeddingProvider: provider,
    memoryIds: ["provisional-memory"],
  });
  assert.equal(indexed.totalProvisional, 1);
  assert.equal(indexed.added, 1);
  assert.deepEqual(
    repository.listEmbeddings("agent-test", provider.model, { includeArchived: true })
      .map((item) => item.memory_id),
    ["provisional-memory"],
  );
  repository.resolveIngestionDecision({
    agentId: "agent-test",
    decisionId: decision.id,
    resolution: "dismissed",
  });
  const afterDismissal = await syncMemoryEmbeddings({
    repository,
    agentId: "agent-test",
    embeddingProvider: provider,
    memoryIds: ["provisional-memory"],
  });
  assert.equal(afterDismissal.totalProvisional, 0);
  assert.equal(afterDismissal.totalEligible, 0);
  database.close();
});

test("records API usage and leaves existing vectors intact when a rebuild fails", async () => {
  const { root, database, repository } = fixture();
  const ledgerPath = path.join(root, "usage-events.jsonl");
  const provider = fakeProvider();
  await syncMemoryEmbeddings({
    repository,
    agentId: "agent-test",
    embeddingProvider: provider,
    ledgerPath,
  });
  const events = fs.readFileSync(ledgerPath, "utf8").trim().split(/\r?\n/u).map(JSON.parse);
  assert.equal(events.length, 1);
  assert.equal(events[0].feature, "memory-index-embedding");

  const before = repository.listEmbeddings("agent-test", provider.model);
  const failed = await syncMemoryEmbeddings({
    repository,
    agentId: "agent-test",
    embeddingProvider: fakeProvider({ fail: true }),
    force: true,
    maxRetries: 0,
  });
  assert.equal(failed.status, "error");
  assert.equal(failed.failed, 3);
  const after = repository.listEmbeddings("agent-test", provider.model);
  assert.deepEqual(
    after.map((item) => [item.memory_id, item.content_hash]).sort(),
    before.map((item) => [item.memory_id, item.content_hash]).sort(),
  );
  database.close();
});

test("does not write an inconsistent batch but records its API usage", async () => {
  const { root, database, repository } = fixture();
  const ledgerPath = path.join(root, 'failed-vector-usage.jsonl');
  const provider = fakeProvider({ dimensions: 4 });
  const result = await syncMemoryEmbeddings({
    repository,
    agentId: "agent-test",
    embeddingProvider: provider,
    dimensions: 3,
    ledgerPath,
  });
  assert.equal(result.status, "error");
  assert.equal(repository.listEmbeddings("agent-test", provider.model).length, 0);
  assert.ok(fs.existsSync(ledgerPath), 'A charged response must leave a usage receipt even when its vectors cannot be stored.');
  const events = fs.readFileSync(ledgerPath, 'utf8').trim().split(/\r?\n/u).map(JSON.parse);
  assert.equal(events.length, 1);
  assert.equal(events[0].usage.prompt_tokens, 30);
  database.close();
});

test('charges each embedding response once across retry, rejection, and recovery', async () => {
  const { root, database, repository } = fixture();
  const ledgerPath = path.join(root, 'retried-vector-usage.jsonl');
  let calls = 0;
  const provider = Object.assign(async () => { throw new Error('Expected a batch request'); }, {
    model: 'embedding-test', dimensions: 2,
    embedMany: async texts => {
      const receipt = { model: 'embedding-test', usage: { prompt_tokens: 11, total_tokens: 11 },
        requestId: `charged-${++calls}` };
      if (calls <= 2) throw Object.assign(new Error(calls === 1 ? 'HTTP 503: retry' : 'Invalid vector response'), receipt);
      return { ...receipt, vectors: texts.map(() => [1, 0]) };
    },
  });
  const options = { repository, agentId: 'agent-test', embeddingProvider: provider, ledgerPath, retryDelayMs: 1 };
  const failed = await syncMemoryEmbeddings(options);
  assert.equal(failed.status, 'error');
  assert.equal(repository.listEmbeddings('agent-test', provider.model).length, 0);
  const recovered = await syncMemoryEmbeddings(options);
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.added, 3);
  const events = fs.readFileSync(ledgerPath, 'utf8').trim().split(/\r?\n/u).map(JSON.parse);
  assert.deepEqual(events.map(event => event.requestId), ['charged-1', 'charged-2', 'charged-3']);
  assert.equal(events.reduce((sum, event) => sum + event.usage.prompt_tokens, 0), 33);
  database.close();
});

test('cancelling embedding maintenance interrupts retry backoff and preserves its pending work', async () => {
  const { database, repository } = fixture();
  const controller = new AbortController();
  let calls = 0, started;
  const firstRequest = new Promise(resolve => { started = resolve; });
  const provider = Object.assign(async () => {
    calls++;
    started();
    throw new Error('HTTP 503: temporary failure');
  }, { model: 'embedding-test', dimensions: 2 });
  const work = withEventSourceExecution(repository, () => syncMemoryEmbeddings({
    repository, agentId: 'agent-test', embeddingProvider: provider, retryDelayMs: 4000,
  }), { signal: controller.signal });
  const rejected = assert.rejects(work, { name: 'AbortError' });
  await firstRequest;
  await new Promise(resolve => setTimeout(resolve, 40));
  const cancelledAt = performance.now();
  controller.abort();
  await rejected;
  assert.ok(performance.now() - cancelledAt < 1000, 'Cancellation must not wait for the four-second retry delay.');
  assert.equal(calls, 1);
  assert.equal(repository.listEmbeddings('agent-test', provider.model).length, 0);
  const retry = await syncMemoryEmbeddings({ repository, agentId: 'agent-test', embeddingProvider: fakeProvider() });
  assert.equal(retry.added, 3);
  database.close();
});

for (const [phase, assertion] of [['preparing', 1], ['storing', 2]]) {
  test(`embedding maintenance propagates host cancellation while ${phase}`, async () => {
    const { repository } = fixture();
    const provider = fakeProvider();
    const controller = new AbortController();
    const reason = new Error('Host cancelled the embedding job.');
    let checks = 0;
    await assert.rejects(withEventSourceExecution(repository, () => syncMemoryEmbeddings({
      repository, agentId: 'agent-test', memoryIds: ['museum-event'], embeddingProvider: provider,
      assertMemoryCurrent() {
        if (++checks === assertion) controller.abort(reason);
        controller.signal.throwIfAborted();
      },
    }), { signal: controller.signal }), error => error === reason);
    assert.equal(provider.calls.length, assertion - 1);
    assert.equal(repository.listEmbeddings('agent-test', provider.model).length, 0);
  });
}

test("stores critic-approved retrieval context separately and sends it to FTS and embeddings", async () => {
  const { root, database, repository } = fixture();
  repository.upsertMemory({
    id: "education-fact",
    agentId: "agent-test",
    kind: "fact",
    layer: "semantic",
    title: "矿大教育经历",
    content: "用户明确说自己上的是矿大。",
    subjectRole: "user",
    subjectKey: "user",
    reality: "real",
  });
  assert.equal(repository.search("agent-test", "大学教育").length, 0);

  const generator = fakeContextGenerators();
  const ledgerPath = path.join(root, "context-usage.jsonl");
  const generated = await generateMemoryRetrievalContexts({
    repository,
    agentId: "agent-test",
    proposer: generator,
    critic: generator,
    memoryIds: ["education-fact"],
    ledgerPath,
  });
  assert.equal(generated.added, 1);
  assert.equal(generated.rejected, 0);
  assert.equal(generator.calls.length, 1);
  assert.equal(generated.criticCalls, 0);
  assert.equal(generated.locallyApproved, 1);
  assert.equal(repository.getMemory("education-fact").content, "用户明确说自己上的是矿大。");
  assert.equal(repository.search("agent-test", "大学教育")[0].id, "education-fact");
  assert.equal(repository.search("agent-test", "大学")[0].id, "education-fact");

  const provider = fakeProvider();
  const indexed = await syncMemoryEmbeddings({
    repository,
    agentId: "agent-test",
    embeddingProvider: provider,
    memoryIds: ["education-fact"],
  });
  assert.equal(indexed.added, 1);
  const embeddedText = provider.calls.flat().join("\n");
  assert.match(embeddedText, /检索上下文：这条记忆回答用户的大学教育背景和就读学校/u);
  assert.match(embeddedText, /常见查询表达：大学；教育背景；读的哪里；就读学校/u);

  const usage = fs.readFileSync(ledgerPath, "utf8").trim().split(/\r?\n/u).map(JSON.parse);
  assert.deepEqual(usage.map((item) => item.feature), [
    "memory-retrieval-context-proposal",
  ]);

  const replay = await generateMemoryRetrievalContexts({
    repository,
    agentId: "agent-test",
    proposer: generator,
    critic: generator,
    memoryIds: ["education-fact"],
  });
  assert.equal(replay.reused, 1);
  assert.equal(replay.pending, 0);
  assert.equal(generator.calls.length, 1);
  database.close();
});

for (const failure of ['proposal', 'critic', 'persistence']) test(`retrieval context retains each receipt across ${failure} failure and recovery`, async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  repository.upsertMemory({ id: 'context-receipt', agentId: 'agent-test', kind: 'fact', layer: 'semantic',
    content: '用户不再接受原来的安排。', subjectRole: 'user', subjectKey: 'user', reality: 'real' });
  const charges = [];
  let calls = 0;
  let failed = false;
  const store = repository.upsertMemoryRetrievalContext.bind(repository);
  if (failure === 'persistence') repository.upsertMemoryRetrievalContext = (...args) => {
    if (!failed) { failed = true; throw new Error('context storage failure'); }
    return store(...args);
  };
  const generator = async request => {
    const stage = request.analyzerRole.endsWith('proposer') ? 'proposal' : 'critic';
    const receipt = { model: 'fixture', requestId: `context-${++calls}`, usage: { prompt_tokens: 7 } };
    if (stage === failure && !failed) { failed = true; throw Object.assign(new Error('context provider failure'), receipt); }
    return { ...receipt, output: stage === 'proposal'
      ? { context: '这条记忆说明用户不再接受先前安排。', queryTerms: ['安排', '不再接受'] }
      : { approved: true, issues: [] } };
  };
  const run = () => withUsageRecorder(charge => charges.push(charge), () => generateMemoryRetrievalContexts({
    repository, agentId: 'agent-test', memoryIds: ['context-receipt'], proposer: generator, critic: generator,
    ledgerPath: 'context-owner-unused.jsonl' }));
  assert.equal((await run()).failed, 1);
  assert.equal(charges.length, failure === 'proposal' ? 1 : 2);
  assert.equal((await run()).added, 1);
  assert.equal(charges.length, calls);
  assert.equal(new Set(charges.map(charge => charge.requestId)).size, charges.length);
  assert.equal(charges.reduce((sum, charge) => sum + charge.usage.prompt_tokens, 0), calls * 7);
});

test('cancelling context generation stops the critic and retains the completed proposal receipt', async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  const controller = new AbortController(), entered = Promise.withResolvers(), release = Promise.withResolvers(), charges = [];
  const original = fakeContextGenerators();
  let criticCalls = 0;
  const pending = withUsageRecorder(charge => charges.push(charge), () => withEventSourceExecution(repository,
    () => generateMemoryRetrievalContexts({ repository, agentId: 'agent-test', memoryIds: ['relationship-state'],
      ledgerPath: path.join(os.tmpdir(), 'unused-context-ledger.jsonl'),
      proposer: async request => { entered.resolve(); await release.promise; return original(request); },
      critic: async request => { criticCalls++; return original(request); } }), { signal: controller.signal }));
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await entered.promise;
  controller.abort(); release.resolve(); await rejected;
  assert.equal(criticCalls, 0);
  assert.equal(charges.length, 1);
  assert.equal(charges[0].requestId, 'proposal-request');
  assert.equal(repository.getCurrentMemoryRetrievalContext('relationship-state'), null);
});

test("skips self-contained memories without calling either context model", async () => {
  const { database, repository } = fixture();
  repository.upsertMemory({
    id: "self-contained-event",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    title: "科技馆机器人展",
    content: "用户在 2026 年 7 月 11 日去了上海科技馆，并依次参观了机器人展、航天展和自然历史展区。",
    subjectRole: "user",
    subjectKey: "user",
    eventDate: "2026-07-11",
    reality: "real",
  });
  const shouldNotRun = async () => {
    throw new Error("自包含记忆不应调用检索上下文模型。");
  };
  const generated = await generateMemoryRetrievalContexts({
    repository,
    agentId: "agent-test",
    proposer: shouldNotRun,
    critic: shouldNotRun,
    memoryIds: ["self-contained-event"],
  });
  assert.equal(generated.status, "ready");
  assert.equal(generated.totalEligible, 1);
  assert.equal(generated.selected, 0);
  assert.equal(generated.skipped, 1);
  assert.equal(generated.pending, 0);
  assert.equal(generated.added, 0);
  assert.deepEqual(generated.selectionReasons, {});
  database.close();
});

test("generates and reviews a retrieval context using the same facts before rejecting it", async () => {
  const { database, repository } = fixture();
  const generator = fakeContextGenerators({ approved: false });
  const generated = await generateMemoryRetrievalContexts({
    repository,
    agentId: "agent-test",
    proposer: generator,
    critic: generator,
    memoryIds: ["museum-event"],
  });
  assert.equal(generated.added, 0);
  assert.equal(generated.rejected, 1);
  assert.equal(generated.criticCalls, 1);
  const [proposal, critique] = generator.calls.map(call => JSON.parse(call.input));
  assert.deepEqual(critique.source, proposal.source);
  assert.equal(proposal.source.title, "科技馆之行");
  assert.equal(proposal.source.content, "用户周六去了科技馆。");
  assert.equal(proposal.source.subjectRole, "user");
  assert.equal(proposal.source.eventDate, "2026-07-11");
  assert.equal(proposal.source.reality, "real");
  for (const field of ["schemaVersion", "memoryId", "subjectKey", "canonicalKey", "stateScopeKey", "layer", "status"]) {
    assert.equal(Object.hasOwn(proposal.source, field), false, field);
  }
  assert.equal(Object.hasOwn(critique, "riskReasons"), false);
  assert.equal(repository.getCurrentMemoryRetrievalContext("museum-event"), null);
  assert.equal(repository.listMemoryRetrievalContexts({
    agentId: "agent-test",
    memoryId: "museum-event",
  }).length, 0);
  database.close();
});

test("rejects generator output that only resembles but does not satisfy the fixed schema", async () => {
  const { database, repository } = fixture();
  const malformed = async ({ schemaName }) => ({
    output: schemaName === "memory_retrieval_context_proposal_v1"
      ? { context: "这段文字长度足够但 queryTerms 不是数组。", queryTerms: "科技馆" }
      : { approved: true, issues: [] },
    model: "fake-malformed-model",
    usage: {},
  });
  const generated = await generateMemoryRetrievalContexts({
    repository,
    agentId: "agent-test",
    proposer: malformed,
    critic: malformed,
    memoryIds: ["museum-event"],
  });
  assert.equal(generated.status, "error");
  assert.equal(generated.failed, 1);
  assert.match(generated.results[0].error, /固定 Schema/u);
  assert.equal(repository.getCurrentMemoryRetrievalContext("museum-event"), null);
  database.close();
});

test("stales retrieval context after source memory changes and then reindexes without it", async () => {
  const { database, repository } = fixture();
  const generator = fakeContextGenerators({
    context: "这条记忆回答用户去科技馆的日期和参观经历。",
    queryTerms: ["科技馆", "哪天去的", "参观经历"],
  });
  await generateMemoryRetrievalContexts({
    repository,
    agentId: "agent-test",
    proposer: generator,
    critic: generator,
    memoryIds: ["museum-event"],
  });
  const provider = fakeProvider();
  await syncMemoryEmbeddings({
    repository,
    agentId: "agent-test",
    embeddingProvider: provider,
    memoryIds: ["museum-event"],
  });
  assert.match(provider.calls.at(-1)[0], /去科技馆的日期/u);

  repository.editMemoryManually({
    agentId: "agent-test",
    memoryId: "museum-event",
    patch: { content: "用户周日去了科技馆。" },
    reason: "correct event day",
  });
  assert.equal(repository.getCurrentMemoryRetrievalContext("museum-event"), null);
  const reindexed = await syncMemoryEmbeddings({
    repository,
    agentId: "agent-test",
    embeddingProvider: provider,
    memoryIds: ["museum-event"],
  });
  assert.equal(reindexed.added, 1);
  assert.doesNotMatch(provider.calls.at(-1)[0], /去科技馆的日期/u);
  assert.match(provider.calls.at(-1)[0], /用户周日去了科技馆/u);
  database.close();
});

test("persists decoded retrieval contexts when person placeholders expand past 600/40 chars or shrink below 8 chars", async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());

  const shortUser = repository.ensureActorEntity({
    agentId: "agent-test",
    actorRole: "user",
    actorKey: "lin",
    displayName: "林晚",
  }).entity;
  const assistant = repository.ensureActorEntity({
    agentId: "agent-test",
    actorRole: "agent",
    actorKey: "assistant",
    displayName: "Suzu",
  }).entity;

  repository.upsertMemory({
    id: "short-person-mem",
    agentId: "agent-test",
    kind: "fact",
    layer: "semantic",
    title: "咖啡",
    content: { text: "用户喜欢咖啡。", personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: shortUser.id }] },
    subjectRole: "user",
    subjectKey: "lin",
    reality: "real",
  });
  repository.upsertMemory({
    id: "long-person-mem",
    agentId: "agent-test",
    kind: "fact",
    layer: "semantic",
    title: "Violin",
    content: {
      text: "assistant discussed violin repertoire.",
      personSpans: [{ start_utf16: 0, end_utf16: "assistant".length, entity_id: assistant.id }],
    },
    subjectRole: "agent",
    subjectKey: "assistant",
    reality: "real",
  });

  // Encoded proposal strictly fits schema (<= 600 / <= 40), while decoding ⟦P1⟧ (4 chars)
  // into its English role label expands context past 600 chars and queryTerm past 40 chars.
  const encodedLongContext = `${"⟦P1⟧ ".repeat(10)}${"notes on classical violin recitals ".repeat(15)}notes on classical bio.`;
  assert.ok(encodedLongContext.length >= 8 && encodedLongContext.length <= 600);
  const encodedLongTerm = "⟦P1⟧ ⟦P1⟧ classical violin notes archive";
  assert.equal(encodedLongTerm.length, 40);

  const proposer = async (request) => {
    const payload = JSON.parse(request.input);
    const isShort = payload.source.title === "咖啡";
    return {
      model: "fake-context-model",
      requestId: isShort ? "req-short" : "req-long",
      usage: {},
      output: isShort
        ? { context: "⟦P1⟧喜欢咖啡", queryTerms: ["⟦P1⟧咖啡"] }
        : { context: encodedLongContext, queryTerms: [encodedLongTerm] },
    };
  };
  const critic = async () => ({
    model: "fake-critic-model",
    requestId: "req-critic",
    usage: {},
    output: { approved: true, issues: [] },
  });

  const report = await generateMemoryRetrievalContexts({
    repository,
    agentId: "agent-test",
    proposer,
    critic,
    memoryIds: ["short-person-mem", "long-person-mem"],
    shortContentThresholdChars: 120,
  });
  assert.equal(report.status, "ready");
  assert.equal(report.failed, 0);
  assert.equal(report.added, 2);

  const shortContext = repository.getCurrentMemoryRetrievalContext("short-person-mem");
  assert.equal(shortContext.context_text, "用户喜欢咖啡");
  assert.ok(shortContext.context_text.length < 8);
  assert.deepEqual(shortContext.metadata.personSpans.context, [
    { start_utf16: 0, end_utf16: 2, entity_id: shortUser.id },
  ]);

  const longContext = repository.getCurrentMemoryRetrievalContext("long-person-mem");
  assert.ok(longContext.context_text.length > 600);
  assert.ok(longContext.queryTerms[0].length > 40);
  assert.equal(longContext.metadata.personSpans.context.length, 10);
  assert.equal(longContext.metadata.personSpans.queryTerms[0].length, 2);
  assert.ok(longContext.metadata.personSpans.context.every((span) => span.entity_id === assistant.id));
  assert.ok(longContext.metadata.personSpans.queryTerms[0].every((span) => span.entity_id === assistant.id));
});

test('cold sync groups selected documents, rechecks each node and bills each response once', async t => {
  const { root, repository, database } = fixture();
  t.after(() => database.close());
  const agentId = 'agent-test', model = 'stable';
  const memoryIds = ['a', 'b', 'c', 'd', 'e'];
  for (const id of memoryIds) repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic',
    content: id < 'd' ? '参观青港博物馆。' : '参加北极星会议。' });
  const calls = [], progress = [];
  const vector = Float32Array.of(3, 4);
  const embeddingProvider = Object.assign(async () => assert.fail(), {
    model, modelAliases: ['channel'], dimensions: 2,
    async embedMany(texts) {
      calls.push(texts);
      if (calls.length === 1) repository.editMemoryManually({ agentId, memoryId: 'a',
        patch: { content: '取消青港行程。' }, reason: '更正' });
      return { model: 'channel', usage: { prompt_tokens: texts.length }, requestId: 'batch-' + calls.length,
        vectors: texts.map((_, i) => calls.length === 1 && i === 1 ? [0, 0] : vector) };
    },
  });
  const ledgerPath = path.join(root, 'cold.jsonl');
  const options = { repository, agentId, embeddingProvider, memoryIds, ledgerPath, onProgress: row => progress.push(row) };
  const first = await syncMemoryEmbeddings({ ...options, limit: 4 });
  assert.deepEqual([first.pending, first.deferred, first.added, first.failed], [4, 1, 2, 2]);
  assert.equal(progress.at(-1).completed, 4);
  assert.deepEqual(repository.listEmbeddings(agentId, model).map(row => row.memory_id).sort(), ['b', 'c']);
  const retry = await syncMemoryEmbeddings(options);
  assert.deepEqual([retry.added, retry.reused, retry.failed], [3, 2, 0]);
  assert.equal(repository.listEmbeddings(agentId, model).length, 5);
  assert.deepEqual(vector, Float32Array.of(3, 4));
  await syncMemoryEmbeddings({ ...options, force: true });
  assert.deepEqual(calls.map(batch => batch.length), [2, 2, 5]);
  const receipts = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(receipts.map(row => row.usage.prompt_tokens), [2, 2, 5]);
  assert.ok(receipts.every(row => row.model === 'channel'));
});

test('unknown model and invalid numeric responses never populate a declared index', async t => {
  const { repository, database } = fixture();
  t.after(() => database.close());
  for (const [model, vector] of [['other', [1, 0]], ['stable', []], ['stable', null], ['stable', [Infinity, 1]], ['stable', [0, 0]]]) {
    const embeddingProvider = Object.assign(async () => ({ model, vector }), { model: 'stable', dimensions: 2 });
    const result = await syncMemoryEmbeddings({ repository, agentId: 'agent-test', embeddingProvider, memoryIds: ['museum-event'] });
    assert.equal(result.failed, 1);
    assert.equal(repository.listEmbeddings('agent-test', 'stable').length, 0);
  }
});

test('one failed scalar request leaves every duplicate retryable', async t => {
  const { repository, database } = fixture();
  t.after(() => database.close());
  const memoryIds = ['copy-1', 'copy-2', 'copy-3'];
  const agentId = 'agent-test';
  for (const id of memoryIds) repository.upsertMemory({ agentId, id, kind: 'event', layer: 'episodic', content: '参观青港博物馆。' });
  let requests = 0;
  const embeddingProvider = Object.assign(async () => {
    if (++requests === 1) throw new Error('unavailable');
    return { vector: [1, 0] };
  }, { model: 'stable', dimensions: 2 });
  const options = { repository, agentId, memoryIds, embeddingProvider };
  const failed = await syncMemoryEmbeddings(options);
  assert.equal(failed.failed, 3);
  assert.deepEqual(failed.failures.flatMap(row => row.memoryIds).sort(), memoryIds);
  assert.equal((await syncMemoryEmbeddings(options)).added, 3);
  assert.equal(requests, 2);
});

test('utterance retrieval context preserves full >2000-char adjacent exchanges by default and trims only on complete message boundaries under a real budget', async t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  const agentId = 'agent-test';
  const emoji = '🧭';
  const prevFar = `程砚远前文：${'青港北极星记录'.repeat(110)}${emoji}远前尾`;
  const prevNear = `程砚近前文：${'核桃散步路线'.repeat(90)}${emoji}近前尾`;
  const current = '铃音，我们这周继续推进北极星整理吗？';
  const nextNear = `铃音近回应：${'可以先把青港材料归档'.repeat(75)}${emoji}近后尾`;
  const nextFar = `程岚远后文：${'下周再核对北极星清单'.repeat(110)}${emoji}远后尾`;
  const nodes = [
    ['utt-prev-far', 'user', '程砚', prevFar, '2026-08-06T09:00:00.000Z'],
    ['utt-prev-near', 'user', '程砚', prevNear, '2026-08-06T09:05:00.000Z'],
    ['utt-origin', 'user', '程砚', current, '2026-08-06T09:06:00.000Z'],
    ['utt-next-near', 'agent', '铃音', nextNear, '2026-08-06T09:07:00.000Z'],
    ['utt-next-far', 'other', '程岚', nextFar, '2026-08-06T09:15:00.000Z'],
  ];
  for (const [id, subjectRole, speaker, content, eventStart] of nodes) {
    repository.upsertMemory({
      id, agentId, kind: 'utterance', layer: 'evidence', content, subjectRole, subjectKey: speaker,
      eventStart, metadata: { speaker },
    });
  }
  for (const [fromMemoryId, toMemoryId] of [
    ['utt-prev-far', 'utt-origin'],
    ['utt-prev-near', 'utt-origin'],
    ['utt-origin', 'utt-next-near'],
    ['utt-origin', 'utt-next-far'],
  ]) {
    repository.upsertEdge({
      agentId, fromMemoryId, toMemoryId, relation: 'followed_by', direction: 'directed', weight: 1, confidence: 1,
    });
  }

  const origin = repository.getMemory('utt-origin');
  const fullDoc = prepareMemoryEmbeddingDocument(repository, origin);
  assert.ok(fullDoc.retrievalContext.contextText.length > 2_000, 'Default utterance context must exceed 2000 chars without slicing.');
  assert.equal(fullDoc.text.isWellFormed(), true);
  for (const text of [prevFar, prevNear, nextNear, nextFar]) {
    assert.ok(fullDoc.retrievalContext.contextText.includes(text), 'Full utterance context must retain every complete adjacent message.');
  }
  assert.deepEqual(
    new Set(fullDoc.retrievalContext.sourceMemoryIds),
    new Set(['utt-prev-far', 'utt-prev-near', 'utt-origin', 'utt-next-near', 'utt-next-far']),
  );

  const nearBudget = (`程砚：${prevNear}\n铃音：${nextNear}`).length + 10;
  const budgeted = prepareMemoryEmbeddingDocument(repository, origin, { maximumContextChars: nearBudget });
  assert.equal(budgeted.text.isWellFormed(), true);
  assert.equal(budgeted.retrievalContext.contextText, `程砚：${prevNear}\n铃音：${nextNear}`);
  assert.deepEqual(
    new Set(budgeted.retrievalContext.sourceMemoryIds),
    new Set(['utt-prev-near', 'utt-origin', 'utt-next-near']),
  );

  // Provider-declared maxInputChars trims to complete adjacent messages and passes persistence hash recheck.
  const baseLength = buildMemoryEmbeddingDocument(origin).length + '\n检索上下文：'.length;
  const singleNearMaxInputChars = baseLength + (`程砚：${prevNear}`).length + 20;
  const provider = fakeProvider();
  provider.maxInputChars = singleNearMaxInputChars;
  const synced = await syncMemoryEmbeddings({
    repository, agentId, embeddingProvider: provider, memoryIds: ['utt-origin'],
  });
  assert.equal(synced.status, 'ready');
  assert.equal(synced.added, 1);
  assert.equal(synced.failed, 0);
  const embedded = provider.calls[0][0];
  assert.ok(embedded.length <= singleNearMaxInputChars);
  assert.equal(embedded.isWellFormed(), true);
  assert.ok(embedded.includes(prevNear));
  assert.ok(!embedded.includes(nextNear));
  assert.ok(!embedded.includes(prevFar));
  const storedRow = repository.listEmbeddings(agentId, provider.model, { memoryIds: ['utt-origin'] })[0];
  assert.deepEqual(new Set(JSON.parse(storedRow.source_memory_ids_json)), new Set(['utt-prev-near', 'utt-origin']));

  // When every adjacent message individually exceeds the context budget, omit neighbors cleanly instead of splitting UTF-16 pairs.
  const tinyDoc = prepareMemoryEmbeddingDocument(repository, origin, { maximumContextChars: 40 });
  assert.equal(tinyDoc.retrievalContext.contextText, '');
  assert.deepEqual(tinyDoc.retrievalContext.sourceMemoryIds, ['utt-origin']);
});

test('retrieval context proposal and critique reject >12 queryTerms or issues explicitly instead of slicing', async t => {
  const twelveTerms = Array.from({ length: 12 }, (_, index) => `青港检索词${index + 1}`);
  const thirteenTerms = [...twelveTerms, '青港检索词13'];
  assert.equal(parseMemoryRetrievalContextProposal({
    context: '这条记忆记录程砚在青港整理北极星项目的背景。',
    queryTerms: twelveTerms,
  }).queryTerms.length, 12);
  assert.throws(() => parseMemoryRetrievalContextProposal({
    context: '这条记忆记录程砚在青港整理北极星项目的背景。',
    queryTerms: thirteenTerms,
  }), /不能超过 12 条/u);

  const twelveIssues = Array.from({ length: 12 }, (_, index) => `问题${index + 1}：缺少依据`);
  const thirteenIssues = [...twelveIssues, '问题13：主体不一致'];
  assert.equal(parseMemoryRetrievalContextCritique({
    approved: false,
    issues: twelveIssues,
  }).issues.length, 12);
  assert.throws(() => parseMemoryRetrievalContextCritique({
    approved: false,
    issues: thirteenIssues,
  }), /不能超过 12 条/u);

  const { database, repository } = fixture();
  t.after(() => database.close());
  const proposalOverflow = await generateMemoryRetrievalContexts({
    repository,
    agentId: 'agent-test',
    memoryIds: ['museum-event'],
    proposer: async () => ({
      model: 'fake-context-model',
      output: { context: '这条记忆记录程砚参观青港展馆的经过。', queryTerms: thirteenTerms },
    }),
    critic: async () => ({ model: 'fake-critic-model', output: { approved: true, issues: [] } }),
  });
  assert.equal(proposalOverflow.status, 'error');
  assert.equal(proposalOverflow.failed, 1);
  assert.match(proposalOverflow.results[0].error, /不能超过 12 条/u);
  assert.equal(repository.getCurrentMemoryRetrievalContext('museum-event'), null);

  const criticOverflow = await generateMemoryRetrievalContexts({
    repository,
    agentId: 'agent-test',
    memoryIds: ['museum-event'],
    proposer: async () => ({
      model: 'fake-context-model',
      output: { context: '这条记忆记录程砚参观青港展馆的经过。', queryTerms: ['青港展馆'] },
    }),
    critic: async () => ({
      model: 'fake-critic-model',
      output: { approved: false, issues: thirteenIssues },
    }),
  });
  assert.equal(criticOverflow.status, 'error');
  assert.equal(criticOverflow.failed, 1);
  assert.match(criticOverflow.results[0].error, /不能超过 12 条/u);
  assert.equal(repository.getCurrentMemoryRetrievalContext('museum-event'), null);
});
