import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { createTestDirectory } from '../../../test/support/suite-resources.mjs';
import { modelOutputContract } from '../../../test/support/model-output-fields.mjs';
import {
  MemoryRepository, openMemoryDatabase, readReportedStateDraft, resolveReportedStateProposal, resolvePreferenceStateProposal,
  measureModelInputTokens, MEMORY_STATE_FAMILIES, MODEL_TOKEN_BUDGETS,
} from '@suzu-memory/core';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { withUsageRecorder } from '@suzu-memory/usage-ledger';
import { runSemanticMemoryMaintenance } from '@suzu-memory/maintenance';
import { assertMemoryTaskRequest, validateMemoryTaskOutput } from '@suzu-memory/service';
import { retrieveMemories } from '@suzu-memory/retriever';
import { STATE_JUDGMENT_SCHEMAS, stateJudgmentSchema, inspectStateJudgmentResults, processStateAnalysisRequest, processPendingStateAnalysisRequests } from '../src/index.mjs';
import { createStateJudgmentBatch } from '../src/state-judgment-batch.mjs';
import { proposeReportedStateFromReview } from '../src/reported-state-persistence.mjs';
import { applyPreferenceJudgment } from '../src/state-judgment-engine.mjs';
import { stateJudgmentFixture, taskEvidence } from './state-judgment-fixture.mjs';
import { rankEventContinuityCandidates } from '../src/event-continuity.mjs';
import { prepareStateMemoryCandidates } from '../src/state-memory-candidates.mjs';

function setupRequest({
  evidenceMode = "explicit",
  representationLayer = "reported",
  database: existingDatabase = null,
  repository: existingRepository = null,
  suffix = "1",
  targetLabel = "解谜游戏",
  createdAt = "2026-07-11T02:01:00.000Z",
  sourceAt = "2026-07-10T12:00:00.000Z",
  occurredAt = sourceAt,
  stateFamily = "preference",
  targetSpec = {},
  eventFields = {},
  sourceMetadata = {},
  requestMetadata = {},
  hasSpeakerRole = true,
  content = `我一直很喜欢${targetLabel}，这个可以记住。`,
  personSpans = [],
  sharedEvidence = null,
  additionalEvidence = [],
  batchId,
  subjectRole = 'user',
  subjectKey = 'user',
} = {}) {
  const database = existingDatabase || openMemoryDatabase(":memory:");
  const repository = existingRepository || new MemoryRepository(database);
  const source = sharedEvidence?.source || repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "transcript-message",
    externalId: `message-preference-${suffix}`,
    occurredAt,
    knownAt: sourceAt,
    recordedAt: "2026-07-11T02:00:00.000Z",
    speaker: "用户",
    content,
    metadata: sourceMetadata,
  });
  const memory = sharedEvidence?.memory || repository.upsertMemory({
    id: `utterance-preference-${suffix}`,
    agentId: "agent-test",
    kind: "utterance",
    layer: "evidence",
    content: personSpans.length ? { text: content, personSpans } : content,
    subjectRole,
    subjectKey,
    reality: "real",
    evidenceMode: "imported",
    temporalState: "historical",
    eventStart: sourceAt,
    knownAt: sourceAt,
    recordedAt: "2026-07-11T02:00:00.000Z",
    actorRoles: hasSpeakerRole ? [{
      role: "speaker",
      actorRole: subjectRole,
      actorKey: subjectKey,
      isPrimary: true,
      confidence: 1,
    }] : [],
  });
  repository.linkSource(memory.id, source.id, "verbatim", {
    authority: "verbatim_record",
    sourceTrust: 1,
    evidenceStrength: 1,
  });
  const request = repository.recordStateAnalysisRequest({
    agentId: "agent-test",
    batchId: batchId || `compaction-boundary-${suffix}`,
    candidateIndex: Number(suffix) || 0,
    stateFamily,
    subjectRole,
    subjectKey,
    canonicalKey: `user:preference:target-${suffix}`,
    targetLabel,
    targetSpec,
    representationLayer,
    evidenceMode,
    memoryIds: [memory.id, ...additionalEvidence.map(item => item.memory.id)],
    sourceIds: [source.id, ...additionalEvidence.map(item => item.source.id)],
    metadata: { subjectName: "用户", ...requestMetadata },
    createdAt,
  });
  const kindByFamily = {
    identity: "fact",
    belief: "belief_state",
    preference: "preference",
    habit: "belief_state",
    disposition: "belief_state",
    value: "belief_state",
    goal: "plan",
    capability: "fact",
    relationship: "relationship",
    affective_association: "belief_state",
    self_concept: "belief_state",
    condition: "fact",
  };
  repository.recordIngestionDecision({
    agentId: "agent-test",
    batchId: request.batch_id,
    candidateIndex: request.candidate_index,
    decision: "store",
    resultStatus: "analysis_pending",
    candidate: {
      kind: kindByFamily[stateFamily],
      title: targetLabel,
      content: source.content,
      subjectRole,
      ...(subjectKey !== 'user' && { subjectKey }),
      subjectName: "用户",
      canonicalKey: request.canonical_key,
      reality: "real",
      evidenceMode,
      stateFamily,
      temporalState: "current",
      ...eventFields,
      confidence: 0.9,
      importance: 0.5,
      actorRoles: [],
      sourceRefs: [`message-preference-${suffix}`],
    },
    sourceRefs: [`message-preference-${suffix}`],
    sourceIds: [source.id],
    knownAt: source.known_at,
  });
  return { database, repository, source, memory, request };
}



const agentId = 'agent-test';

test('event continuity ranks compatible legacy vectors without matching the template digest', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const model = 'legacy-event-vector';
  for (const [id, content, vector] of [
    ['prior-appointment', '上个月签了租约。', [1, 0]],
    ['wrong-dimension', '烤蛋糕的烤箱送到了。', [1, 0, 0]],
    ['current-event', '今早已经拿到钥匙。', [1, 0]],
    ['later-stored-event', '房东约我周五搬家。', [1, 0]],
  ]) {
    const node = repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content, worldFrame: 'physical' });
    const source = repository.upsertSource({ agentId, sourceKind: 'transcript-message', externalId: id, content });
    repository.linkSource(node.id, source.id);
    repository.upsertEmbedding({ memoryId: node.id, model, vector, contentHash: 'legacy-template-hash' });
  }
  const rank = (earlierMemoryIds = []) => rankEventContinuityCandidates({ repository, agentId,
    memoryIds: ['current-event'], earlierMemoryIds, embeddingModel: model, embeddingDimensions: 2 });
  const { origins: [origin] } = rank();
  assert.equal(origin.leadingCandidateId, 'prior-appointment');
  assert.deepEqual(origin.strongCandidateIds, ['prior-appointment']);
  assert.ok(!origin.candidateIds.includes('later-stored-event'));
  assert.ok(rank(['later-stored-event']).origins[0].strongCandidateIds.includes('later-stored-event'));
  assert.deepEqual(rank().origins, [origin]);
  repository.upsertEmbedding({ memoryId: 'prior-appointment', model, vector: [0, 1], contentHash: 'legacy-template-hash' });
  assert.deepEqual(rank().origins[0].strongCandidateIds, []);
});

test('state comparison finds older candidates and excludes unrelated or unreviewed drafts', async t => {
  const { database, repository, request } = setupRequest({ stateFamily: 'identity', targetLabel: '常住地',
    content: '目前在海边生活。', targetSpec: { identityField: 'residence', fieldCardinality: 'single' } });
  t.after(() => database.close());
  const common = { agentId, kind: 'fact', stateFamily: 'identity', representationLayer: 'reported',
    subjectRole: 'user', subjectKey: 'user', metadata: { stateTarget: request.targetSpec } };
  repository.transaction(() => {
    for (let index = 0; index < 201; index++) {
      const id = `newer-${index}`;
      repository.upsertMemory({ ...common, id, canonicalKey: id, layer: 'semantic',
        content: '城市里的北门公寓。', recordedAt: '2026-06-20T00:00:00Z' });
    }
    for (const [id, subjectKey, review] of [['earlier-pending', 'user', true], ['unreviewed', 'user', false], ['unrelated', 'other-user', true]]) {
      repository.upsertMemory({ ...common, id, subjectKey, canonicalKey: id, layer: 'provisional',
        status: 'archived', content: '目前在海边生活。', recordedAt: '2026-01-01T00:00:00Z' });
      if (review) repository.recordIngestionDecision({ agentId, batchId: id, candidateIndex: 0,
        decision: 'review', resultStatus: 'review_pending', provisionalMemoryId: id });
    }
  });
  const embeddingProvider = Object.assign(async () => assert.fail('The eligible history has no embeddings to compare.'),
    { model: 'fixture', dimensions: 2 });
  const result = await prepareStateMemoryCandidates({ repository, request, embeddingProvider });
  const ids = result.candidates.map(candidate => candidate.anchor.id);
  assert.equal(ids[0], 'earlier-pending');
  assert.ok(!ids.includes('unreviewed') && !ids.includes('unrelated'));
});

test('state comparison finds old goals through English word forms without embeddings', async t => {
  for (const [content, earlier] of [['I am running again.', 'Run.'], ['I still hope to travel.', 'Hoping to go abroad.']]) {
    const root = setupRequest({ stateFamily: 'goal', targetLabel: 'Earlier plan', content });
    t.after(() => root.database.close());
    seedComparisonStates(root, 8);
    root.repository.upsertMemory({ id: 'old-goal', agentId, kind: 'plan', layer: 'semantic', content: earlier,
      canonicalKey: 'old-goal', subjectRole: 'user', subjectKey: 'user', stateFamily: 'goal', representationLayer: 'reported',
      recordedAt: '2025-01-01T00:00:00.000Z' });
    const result = await prepareStateMemoryCandidates({ repository: root.repository, request: root.request });
    assert.ok(result.candidates.some(candidate => candidate.anchor.id === 'old-goal'), content);
  }
});

test('state candidate ranking keeps legacy vectors and refreshes a rewritten draft', async t => {
  const fixture = setupRequest({ stateFamily: 'identity', targetLabel: '常住地', content: '目前在海边生活。',
    targetSpec: { identityField: 'residence', fieldCardinality: 'single' } });
  const { repository, database } = fixture;
  t.after(() => database.close());
  const model = 'legacy-state-vector';
  const draft = repository.materializeStateAnalysisMemory(agentId, fixture.request.id);
  repository.upsertEmbedding({ memoryId: draft.id, model, vector: [1, 0], contentHash: 'legacy-template-hash' });
  for (let index = 0; index < 10; index++) {
    const id = `earlier-address-${index}`;
    repository.upsertMemory({ id, agentId, kind: 'fact', layer: 'semantic', content: '北门公寓', canonicalKey: id,
      subjectRole: 'user', subjectKey: 'user', stateFamily: 'identity', representationLayer: 'reported',
      metadata: { stateTarget: fixture.request.targetSpec }, recordedAt: `2026-06-${10 + index}T00:00:00Z` });
    if (index === 0) repository.upsertEmbedding({ memoryId: id, model, vector: [1, 0], contentHash: 'legacy-template-hash' });
  }
  const texts = [];
  const embeddingProvider = Object.assign(async text => { texts.push(text); return { vector: [1, 0], model }; }, { model, dimensions: 2 });
  const select = () => prepareStateMemoryCandidates({ repository, request: fixture.request, embeddingProvider });
  const original = await select();
  assert.equal(original.candidates[0].anchor.id, 'earlier-address-0');
  assert.equal(texts.length, 0);
  repository.editMemoryManually({ agentId, memoryId: draft.id, patch: { content: '现在搬到湖边居住。' } });
  assert.deepEqual(repository.listEmbeddings(agentId, model, { memoryIds: [draft.id], includeArchived: true }), []);
  const updated = await select();
  assert.equal(updated.candidates[0].anchor.id, 'earlier-address-0');
  assert.equal(texts.length, 1);
  assert.match(texts[0], /搬到湖边居住/u);
});

const roleTargets = {
  identity: { identityField: 'name', fieldCardinality: 'single' },
  belief: { objectRole: 'world', objectKey: '', objectLabel: '自然' },
  relationship: { counterpartRole: 'other', counterpartKey: 'actor-b', counterpartLabel: '小乙', direction: 'holder_to_counterpart', relationshipDimension: 'trust' },
  affective_association: { triggerRole: 'world', triggerKey: '', triggerLabel: '公园' },
};

function analyze(fixture, generator, options = {}) {
  return processStateAnalysisRequest({ agentId, repository: fixture.repository, requestId: fixture.request.id, generator, ...options });
}

function add(fixture, options) {
  return setupRequest({ database: fixture.database, repository: fixture.repository, ...options });
}

function seedComparisonStates({ repository, request }, count, embeddingModel) {
  const family = request.state_family;
  const kind = { goal: 'plan', habit: 'belief_state', preference: 'preference' }[family] || 'fact';
  for (let index = 0; index < count; index++) {
    const id = `${family}-${request.subject_key}-history-${index}`;
    repository.upsertMemory({ id, agentId, kind,
      layer: 'semantic', title: id, content: 'Earlier state', canonicalKey: id,
      subjectRole: request.subject_role, subjectKey: request.subject_key,
      stateFamily: family, representationLayer: 'reported' });
    if (index === 0 && embeddingModel) repository.upsertEmbedding({ memoryId: id, model: embeddingModel, vector: [1, 0] });
  }
}

const wire = createOpenAiCompatibleStructuredGenerator({
  connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
  fetchImpl: () => assert.fail('Schema replay never calls the network.'),
});
test('each state family can judge singleton and batched requests with the same schema', async () => {
  assert.deepEqual(new Set(Object.keys(STATE_JUDGMENT_SCHEMAS)), new Set(MEMORY_STATE_FAMILIES));
  for (const family of MEMORY_STATE_FAMILIES) {
    const root = setupRequest({ stateFamily: family, targetSpec: roleTargets[family], targetLabel: '第一个状态' });
    const seen = [];
    const generator = async call => {
      assertMemoryTaskRequest(call);
      const input = JSON.parse(call.input);
      seen.push({ schema: call.modelSchema ?? call.schema, length: input.tasks.length, candidates: input.candidates.length });
      assert.ok(input.tasks.every(task => (task.family ?? call.stateFamily) === family));
      return stateJudgmentFixture(call);
    };
    try {
      const first = await analyze(root, generator);
      assert.equal(first.proposal?.review_state, 'pending', first.reason);
      assert.equal(root.repository.getMemory(first.proposal.resultMemoryId).status, 'active');
      for (let n = 2; n <= 3; n++) add(root, { suffix: String(n), stateFamily: family, batchId: 'second',
        targetSpec: roleTargets[family], targetLabel: '其他状态 '+n });
      await processPendingStateAnalysisRequests({ agentId, repository: root.repository, generator });
      assert.deepEqual(seen.map(x=>x.length), [1,2]);
      assert.equal(seen[0].candidates,0);
      assert.ok(seen[1].candidates > 0);
      assert.deepEqual(seen[0].schema, seen[1].schema);
    } finally { root.database.close(); }
  }
});

test('default semantic maintenance consumes the entire initial extraction batch and explicit limits still apply', async t => {
  const root = setupRequest({ stateFamily: 'condition', batchId: 'large' });
  t.after(()=>root.database.close());
  for (let n=2;n<=24;n++) add(root,{suffix:String(n),stateFamily:'condition',batchId:'large',targetLabel:'条件 '+n});
  const physical = [];
  const generator = async call => {
    physical.push({ jobs: call.stateAnalysisTasks.length, tokens: measureModelInputTokens(call, wire) });
    return stateJudgmentFixture(call,()=>({ observations: [] }));
  };
  const options = { repository:root.repository, agentId, generator, structureGenerator:null };
  const first = await runSemanticMemoryMaintenance({ ...options, maximumStateRequests: 3 });
  assert.equal(first.stateAnalysis.selected,3);
  const rest = await runSemanticMemoryMaintenance(options);
  assert.equal(rest.stateAnalysis.selected,21);
  assert.equal(physical.reduce((n,row)=>n+row.jobs,0),24);
  assert.ok(physical.some(row=>row.jobs>10));
  const { maximumReservedOutputTokens, templateTokens, maximumRequestTokens } = MODEL_TOKEN_BUDGETS.request;
  assert.ok(physical.every(row => row.tokens + templateTokens + maximumReservedOutputTokens <= maximumRequestTokens));
});

test('ordinary families share evidence in one request and each commits its own judgment', async t => {
  const batchId = 'ordinary-families';
  const root = setupRequest({ stateFamily: 'goal', batchId, targetLabel: '跑完十公里',
    content: '我计划跑完十公里。我习惯在周末跑步。膝盖疼影响训练。我相信循序渐进有帮助。' });
  t.after(() => root.database.close());
  const { repository } = root;
  repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '小林' });
  const families = ['habit', 'condition', 'belief'];
  for (const [index, stateFamily] of families.entries()) {
    add(root, { stateFamily, suffix: String(index + 2), batchId, targetSpec: roleTargets[stateFamily],
      sharedEvidence: root, targetLabel: ['周末跑步', '膝盖疼', '循序渐进有帮助'][index] });
  }
  const calls = [];
  const { results } = await processPendingStateAnalysisRequests({ repository, agentId, generator: async call => {
    calls.push(call.stateFamily);
    const { tasks, sourceRecords, memories, people } = JSON.parse(call.input);
    assert.deepEqual(new Set(tasks.map(task => task.family)), new Set(['goal', ...families]));
    assert.equal(sourceRecords.length, 1);
    assert.equal(memories.length, 1);
    const [holder] = Object.keys(people);
    assert.equal(Object.keys(people).length, 1);
    for (const task of tasks) {
      assert.deepEqual(task.sourceIds, [sourceRecords[0].id]);
      assert.deepEqual(task.memoryIds, [memories[0].id]);
      assert.deepEqual(task.earlierTaskIds, []);
      assert.equal(task.target.holder, holder);
      assert.deepEqual(task.personIds, [holder]);
    }
    const { output } = stateJudgmentFixture(call);
    return { output: validateMemoryTaskOutput(call, output), requestId: 'ordinary-shared-request' };
  } });
  assert.deepEqual(calls, ['general']);
  const expectedFields = { goal: { intent: 'plan', phase: 'active', responsibility: 'subject' },
    habit: { pattern: 'habitual', regularity: 'weekly' }, condition: { conditionKind: 'work', effect: 'constrains' }, belief: {} };
  assert.equal(results.length, 4);
  for (const item of results) {
    const family = item.request.state_family;
    assert.equal(item.request.status, 'completed');
    assert.equal(item.proposal.state_family, family);
    const run = repository.getStateAnalysisRun(agentId, item.evaluation.runs.judgment.id);
    assert.equal(run.analyzer_role, 'state-judgment');
    assert.equal(run.request_id, 'ordinary-shared-request');
    assert.equal(run.metadata.stateAnalysisRequestId, item.request.id);
    const [observation] = item.evaluation.judgment.observations;
    for (const [key, value] of Object.entries(expectedFields[family])) assert.equal(observation[key], value);
  }
});

test('a batch sends one general request and one specialist request per specialist family', async t => {
  const batchId = 'specialists-and-goal';
  const root = setupRequest({ stateFamily: 'goal', batchId });
  t.after(() => root.database.close());
  const specialists = ['identity', 'preference', 'relationship'];
  for (const [index, stateFamily] of specialists.entries()) {
    add(root, { stateFamily, suffix: String(index + 2), batchId, targetSpec: roleTargets[stateFamily] });
  }
  const calls = [];
  const { results } = await processPendingStateAnalysisRequests({ repository: root.repository, agentId, generator: async call => {
    assertMemoryTaskRequest(call);
    const { tasks: [task, ...others] } = JSON.parse(call.input);
    assert.equal(others.length, 0);
    calls.push([call.stateFamily, task.family ?? call.stateFamily]);
    return stateJudgmentFixture(call);
  } });
  assert.deepEqual(calls.sort(), [['general', 'goal'], ...specialists.map(family => [family, family])]);
  assert.equal(results.length, 4);
  assert.ok(results.every(item => item.request.status === 'completed'));
});

test('the rendered general system message is byte-identical across task subsets in Chinese and English', async t => {
  const prompts = new Map();
  for (const [language, content] of [['zh', '我计划跑步，通常在周六训练。'], ['en', 'I plan to run and usually train on Saturdays.']]) {
    const root = setupRequest({ batchId: 'first-subset', stateFamily: 'goal', content });
    t.after(() => root.database.close());
    add(root, { batchId: 'first-subset', stateFamily: 'habit', suffix: '2', content });
    const messages = [];
    let pendingOutput;
    const provider = createOpenAiCompatibleStructuredGenerator({
      connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
      fetchImpl: async (_url, { body }) => {
        messages.push(JSON.parse(body).messages.find(message => message.role === 'system').content);
        return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop',
          message: { content: JSON.stringify(pendingOutput) } }] }), { status: 200 });
      },
    });
    const run = () => processPendingStateAnalysisRequests({ repository: root.repository, agentId, firstStageBatchOptions: { concurrency: 1 },
      generator: call => {
        assert.equal(call.promptLanguage, language);
        pendingOutput = stateJudgmentFixture(call, () => ({ observations: [] })).output;
        return provider(call);
      },
    });
    await run();
    add(root, { batchId: 'second-subset', stateFamily: 'condition', suffix: '3', content });
    await run();
    assert.equal(messages.length, 2);
    assert.equal(messages[0], messages[1]);
    prompts.set(language, messages[0]);
  }
  assert.notEqual(prompts.get('zh'), prompts.get('en'));
});

test('subjects share the state-family request and evidence while predecessor writes stay in their own lane', async t => {
  const root = setupRequest({ stateFamily: 'goal', batchId: 'shared-goal-batch', targetLabel: '交初稿',
    content: '我接下了初稿。小周也接了一个任务。' });
  t.after(() => root.database.close());
  const { repository } = root;
  repository.upsertMemoryRole({ agentId, memoryId: root.memory.id, role: 'participant', actorRole: 'other', actorKey: 'zhou' });
  const other = add(root, { stateFamily: 'goal', batchId: root.request.batch_id, suffix: '2',
    subjectRole: 'other', subjectKey: 'zhou', targetLabel: '小周的任务', sharedEvidence: root });
  const later = add(root, { stateFamily: 'goal', batchId: root.request.batch_id, suffix: '3', targetLabel: '取消初稿',
    content: '初稿不用交了，我取消了这项安排。', sourceAt: '2026-07-10T13:00:00Z' });
  seedComparisonStates(root, 1);
  seedComparisonStates(other, 1);
  let calls = 0;
  const result = await processPendingStateAnalysisRequests({ repository, agentId, generator: async call => {
    calls++;
    const input = JSON.parse(call.input);
    const byRequest = new Map(call.stateAnalysisTasks.map(({ taskId, stateAnalysisRequestId }) =>
      [stateAnalysisRequestId, input.tasks.find(task => task.taskId === taskId)]));
    const first = byRequest.get(root.request.id), separate = byRequest.get(other.request.id), last = byRequest.get(later.request.id);
    assert.equal(input.sourceRecords.length, 2);
    assert.deepEqual(first.sourceIds, separate.sourceIds);
    assert.deepEqual(first.candidateIds, last.candidateIds);
    assert.equal(first.candidateIds.length, 1);
    assert.equal(separate.candidateIds.length, 1);
    assert.notEqual(first.candidateIds[0], separate.candidateIds[0]);
    for (const task of [first, separate, last]) {
      const candidate = input.candidates.find(candidate => candidate.id === task.candidateIds[0]);
      assert.equal(candidate.anchor.subjectKey, task.target.subjectKey);
      assert.ok(!Object.hasOwn(candidate, 'current'), 'Identical current versions are represented by the anchor.');
    }
    assert.deepEqual(first.earlierTaskIds, []);
    assert.deepEqual(separate.earlierTaskIds, []);
    assert.deepEqual(last.earlierTaskIds, [first.taskId]);
    return stateJudgmentFixture(call, task => {
      if (task.taskId === separate.taskId) return { row: { verdict: 'evidence', basis: 'report' } };
      if (task.taskId === first.taskId) return { row: { intent: 'commitment' } };
      return { matchRef: first.taskId, row: { stance: 'deny', phase: 'cancelled', change: 'cancel', intent: 'commitment' },
        links: [{ from: task.memoryIds[0], to: first.taskId, relation: 'replaces', overlap: 'exact' }] };
    });
  } });
  assert.equal(calls, 1);
  const byRequest = new Map(result.results.map(item => [item.request.id, item]));
  const created = byRequest.get(root.request.id).proposal;
  assert.equal(created.action, 'create');
  assert.equal(byRequest.get(later.request.id).proposal.action, 'cancel');
  assert.equal(repository.getMemory(created.resultMemoryId).state_phase, 'cancelled');
  assert.equal(byRequest.get(other.request.id).proposal, null);
  assert.equal(repository.getMemory('goal-zhou-history-0').status, 'active');
});

test('independent state families overlap while languages in one state lane commit in evidence order', { timeout: 5000 }, async t => {
  const root = setupRequest({ stateFamily: 'condition', batchId: 'lanes', sourceAt: '2026-07-10T10:00:00Z' });
  t.after(() => root.database.close());
  const later = add(root, { stateFamily: 'condition', suffix: '2', batchId: 'lanes', sourceAt: '2026-07-10T11:00:00Z',
    content: 'I have consistently needed a walking aid due to a long-term knee problem.' });
  const independent = add(root, { stateFamily: 'preference', suffix: '3', batchId: 'lanes', sourceAt: '2026-07-10T10:30:00Z' });
  const started = [], independentStarted = Promise.withResolvers();
  const result = await processPendingStateAnalysisRequests({ repository: root.repository, agentId,
    firstStageBatchOptions: { concurrency: 2 }, generator: async call => {
      assert.equal(call.stateAnalysisTasks.length, 1);
      const id = call.stateAnalysisTasks[0].stateAnalysisRequestId;
      started.push(id);
      if (id === root.request.id) await independentStarted.promise;
      if (id === independent.request.id && started.filter(item => item === id).length === 1) {
        independentStarted.resolve();
        throw new Error('One physical call failed.');
      }
      if (id === later.request.id) assert.equal(root.repository.getStateAnalysisRequest(agentId, root.request.id).status, 'completed');
      return stateJudgmentFixture(call);
    },
  });
  assert.deepEqual(started, [root.request.id, independent.request.id, later.request.id, independent.request.id]);
  assert.deepEqual(result.results.map(row => row.automaticRetries).sort(), [0, 0, 1]);
  assert.ok(result.results.every(row => row.request.status === 'completed'));
});

test('a state lane preparation failure rejects its jobs without losing the paid checkpoint in another lane', { timeout: 2000 }, async () => {
  let calls = 0;
  const batch = createStateJudgmentBatch({ agentId: 'agent', requestIds: ['first', 'second', 'other'], generator: async () => {
    calls++;
    assert.fail('No job requires generation.');
  } });
  const snapshot = { world: { reality: 'real', worldFrame: 'physical' }, memories: [], sourceRecords: [] };
  const submit = (id, family, checkpoint) => batch.submit({
    request: { id, batch_id: 'archive', state_family: family, subject_role: 'user', subject_key: 'owner',
      created_at: '2026-04-02T10:00:00Z' }, snapshot, checkpoint,
    execution: { finishAnalysis() {} }, finished: Promise.resolve(),
  });
  const failure = { code: 'CHECKPOINT_READ_FAILED', message: 'Could not read the lane checkpoint.' };
  const unavailable = { get generation() { throw Object.assign(new Error(failure.message), { code: failure.code }); } };
  const generation = { requestId: 'already-paid', output: { results: [] } };
  const [first, second, other] = await Promise.allSettled([
    submit('first', 'goal', unavailable), submit('second', 'goal', { generation }),
    submit('other', 'identity', { generation }),
  ]);
  for (const outcome of [first, second]) {
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.reason.code, failure.code);
    assert.equal(outcome.reason.message, failure.message);
  }
  assert.equal(other.status, 'fulfilled');
  assert.equal(other.value.generation.requestId, 'already-paid');
  assert.deepEqual(other.value.generation.output, { results: [] });
  assert.equal(calls, 0);
});

test('a truncated batch refreshes the successor after its predecessor settles and replays the returned checkpoint', async t => {
  const { database, repository } = setupRequest({ stateFamily: 'goal' });
  t.after(() => database.close());
  const calls = [];
  const ids = ['first', 'second'];
  const batch = createStateJudgmentBatch({ agentId, requestIds: ids, generator: async call => {
    const tasks = call.stateAnalysisTasks;
    calls.push(tasks.map(task => task.stateAnalysisRequestId));
    if (calls.length === 1) {
      throw Object.assign(new Error('Output truncated'), { code: 'MAX_TOKENS', outputTruncated: true, partialOutput: { results: [] }, metadata: { outputTruncated: true } });
    }
    const results = tasks.map(({ taskId, family }) => ({ taskId, family, matchRef: '', observations: [], links: [] }));
    return { output: { results } };
  } });
  const paid = { requestId: 'already-paid', output: { observations: [] } };
  let predecessorSettled = false;
  const responses = await Promise.all(ids.map(id => {
    const finish = Promise.withResolvers();
    const request = { id, agent_id: agentId, batch_id: 'batch', state_family: id === 'sibling' ? 'habit' : 'goal',
      subject_role: 'user', subject_key: 'user', created_at: '2026-07-10T12:00:00Z', metadata: {} };
    return batch.submit({ request, repository, context: { candidates: [] }, language: 'zh',
      snapshot: { world: { reality: 'real', worldFrame: 'physical' }, target: {}, memories: [], sourceRecords: [] },
      checkpoint: { generation: null }, execution: { assertCurrent() {}, finishAnalysis() {} },
      finished: finish.promise, refresh: () => ({ checkpoint: { generation: id === 'second' && predecessorSettled ? paid : null } }),
    }).then(response => {
      if (id === 'first') predecessorSettled = true;
      return response;
    }).finally(finish.resolve);
  }));
  assert.deepEqual(calls, [ids, ['first']]);
  assert.equal(responses[1].generation.requestId, 'already-paid');
});

test('state drafts share an embedding request and retry only the invalid vector', async t => {
  const root = setupRequest({ stateFamily: 'condition', batchId: 'drafts' });
  t.after(() => root.database.close());
  const invalid = add(root, { stateFamily: 'condition', batchId: 'drafts', suffix: '2',
    content: '我持续需要助听设备，记录这次听力变化。' });
  const goal = add(root, { stateFamily: 'goal', batchId: 'drafts', suffix: '3' });
  const provider = Object.assign(async () => assert.fail('Use the batch-capable provider.'), { model: 'draft-test', dimensions: 2 });
  seedComparisonStates(root, 7, provider.model);
  seedComparisonStates(goal, 7, provider.model);
  const batches = [];
  provider.embedMany = async texts => {
    batches.push(texts);
    return { model: provider.model, vectors: texts.map(text => texts.length > 1 && text.includes('助听设备') ? [0, 0] : [1, 0]) };
  };
  const result = await processPendingStateAnalysisRequests({ repository: root.repository, agentId, embeddingProvider: provider,
    generator: async call => stateJudgmentFixture(call),
  });
  assert.deepEqual(batches.map(texts => texts.length), [2, 1]);
  assert.ok(batches[1][0].includes('助听设备'));
  assert.equal(result.results.find(row => row.request.id === invalid.request.id).automaticRetries, 1);
  assert.ok(result.results.every(row => row.request.status === 'completed'));
  const draftIds = root.database.prepare(`SELECT id FROM memory_nodes WHERE json_extract(metadata_json,'$.stateAnalysisDraft') = 1`).all();
  assert.equal(draftIds.length, 3);
  assert.equal(root.repository.listEmbeddings(agentId, provider.model, {
    includeArchived: true, memoryIds: draftIds.map(row => row.id),
  }).length, 3);
  for (const { id } of draftIds) assert.equal(root.database.prepare('SELECT 1 FROM memory_fts_rows WHERE memory_id = ?').get(id), undefined);
});

for (const batch of [false, true]) test(`six state candidates skip draft embeddings and all remain available (batch=${batch})`, async t => {
  const root = setupRequest({ stateFamily: 'condition', batchId: 'six-candidates' });
  t.after(() => root.database.close());
  seedComparisonStates(root, 6);
  const neverEmbed = async () => assert.fail('A complete candidate set needs no vector ranking.');
  const embeddingProvider = Object.assign(neverEmbed, { model: 'fixture', dimensions: 2, embedMany: neverEmbed });
  const generator = async call => {
    const { tasks: [task], candidates } = JSON.parse(call.input);
    const selected = candidates.filter(candidate => task.candidateIds.includes(candidate.id));
    assert.deepEqual(selected.map(candidate => candidate.anchor.title).sort(),
      Array.from({ length: 6 }, (_, index) => `condition-user-history-${index}`));
    return stateJudgmentFixture(call);
  };
  const result = batch
    ? (await processPendingStateAnalysisRequests({ repository: root.repository, agentId, embeddingProvider, generator })).results[0]
    : await analyze(root, generator, { embeddingProvider });
  assert.equal(result.request.status, 'completed', result.reason);
  assert.ok(result.proposal, result.reason);
});

test('six saved preferences retain their comparison slots when stronger lexical observations are present', async t => {
  for (const batch of [false, true]) {
    const content = '周末参观陶瓷展先走北门。';
    const root = setupRequest({ stateFamily: 'preference', targetLabel: '陶瓷展', content });
    const { repository } = root;
    t.after(() => root.database.close());
    const subject = { subjectRole: 'user', subjectKey: 'user' };
    const savedAt = '2026-07-01T10:00:00Z', observedAt = '2026-07-08T10:00:00Z';
    const titles = [];
    for (let index = 0; index < 6; index++) {
      const title = `手工兴趣 ${index}`;
      titles.push(title);
      repository.upsertMemory({ agentId, ...subject, kind: 'preference', layer: 'semantic', title,
        content: '我一直喜欢竹编和读诗。', canonicalKey: `saved-interest-${index}`,
        stateFamily: 'preference', representationLayer: 'reported', knownAt: savedAt, recordedAt: savedAt });
      const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: `choice-${index}`,
        content, occurredAt: observedAt });
      const memory = repository.upsertMemory({ agentId, ...subject, kind: 'event', layer: 'episodic', content,
        knownAt: observedAt, recordedAt: observedAt });
      repository.linkSource(memory.id, source.id, 'evidence', { authority: 'subject_firsthand', sourceTrust: 1 });
      repository.recordStateEvidenceObservation({ agentId, ...subject, stateFamily: 'preference',
        canonicalKey: `unpromoted-choice-${index}`, memoryId: memory.id, evidenceGroupId: source.id,
        signal: 'active_choice', claimedDirection: 'support', effectiveDirection: 'support', qualification: 'qualified',
        origin: 'deterministic', scope: { currentRepresentationLayer: 'inferred' }, payloadSchemaVersion: 'test-behavior-v1',
        payload: { preferenceTarget: { label: content } }, sourceIds: [source.id] });
    }
    const neverEmbed = async () => assert.fail('Six stored preferences need no vector ranking.');
    const embeddingProvider = Object.assign(neverEmbed, { model: 'fixture', dimensions: 2, embedMany: neverEmbed });
    const requests = [];
    const generator = async call => {
      requests.push(JSON.parse(call.input));
      return stateJudgmentFixture(call);
    };
    const result = batch
      ? (await processPendingStateAnalysisRequests({ repository, agentId, embeddingProvider, generator })).results[0]
      : await analyze(root, generator, { embeddingProvider });
    assert.equal(result.request.status, 'completed', result.reason);
    assert.equal(requests.length, 1);
    const { tasks: [task], candidates } = requests[0];
    const selected = task.candidateIds.map(id => candidates.find(candidate => candidate.id === id).anchor);
    assert.deepEqual(selected.slice(0, 6).map(candidate => candidate.title).sort(), titles);
    assert.ok(selected.slice(6).some(candidate => candidate.evidenceOnly));
  }
});

for (const reverse of [false, true]) test(`validated host output preserves the four task buckets (reverse=${reverse})`, async t => {
  const root=setupRequest({stateFamily:'belief',targetSpec: roleTargets.belief,batchId:'fault'});
  t.after(()=>root.database.close());
  const goal = add(root,{stateFamily:'goal',suffix:'2',batchId:'fault'});
  const habit = add(root,{stateFamily:'habit',suffix:'3',batchId:'fault'});
  const condition = add(root,{stateFamily:'condition',suffix:'4',batchId:'fault'});
  const calls=[], charges=[];
  const result=await withUsageRecorder(event=>charges.push(event),()=>
    processPendingStateAnalysisRequests({agentId,repository:root.repository,usageLedgerPath:'test-usage.jsonl',generator:async call=>{
      calls.push(call.stateAnalysisTasks.map(task=>task.stateAnalysisRequestId));
      const good = stateJudgmentFixture(call);
      assertMemoryTaskRequest(call);
      if (calls.length === 1) {
        const bad = good.output.results.find(result => result.family === 'goal');
        delete bad.observations[0].phase;
        const duplicate = good.output.results.find(result => result.family === 'condition');
        good.output.results = good.output.results.filter(result => result.family !== 'habit').flatMap(result =>
          result === duplicate ? [{ ...duplicate, observations: [{ ...duplicate.observations[0], intent: 'plan' }] }, duplicate] : [result]);
        good.output.results.push({ ...duplicate, taskId: 't99' }, null);
        if (reverse) good.output.results.reverse();
      } else {
        assert.equal(root.repository.getStateAnalysisRequest(agentId, root.request.id).status, 'completed');
      }
      const validated = validateMemoryTaskOutput(call, { ...good.output, unused: true });
      assert.deepEqual(validated, good.output);
      return { ...good, output: JSON.parse(JSON.stringify(validated)), requestId: 'call-'+calls.length,
        usage: { prompt_tokens: 32 } };
    }}));
  assert.equal(calls[0].length, 4);
  assert.ok(calls.slice(1).every(items => items.length === 1));
  assert.deepEqual(new Set(calls.slice(1).flat()), new Set([goal.request.id, habit.request.id, condition.request.id]));
  assert.equal(charges.length,4);
  const batch = charges[0].metadata.stateJudgmentBatch;
  const taskId = family => batch.tasks.find(task => task.family === family).taskId;
  assert.equal(batch.lane, 'general');
  assert.equal(batch.taskCount, 4);
  assert.ok(batch.estimatedInputTokens > 0);
  assert.deepEqual(batch.validTaskIds, [taskId('belief')]);
  assert.deepEqual(batch.invalidTaskIds, [taskId('goal')]);
  assert.deepEqual(batch.missingTaskIds, [taskId('habit')]);
  assert.deepEqual(batch.duplicateTaskIds, [taskId('condition')]);
  assert.deepEqual(charges.slice(1).map(charge => charge.metadata.stateJudgmentBatch.tasks[0].previousFailure).sort(),
    ['duplicate-task-id', 'invalid-task-result', 'missing-task-id']);
  assert.deepEqual(result.results.map(item=>item.automaticRetries),[0,1,1,1]);
  assert.ok(result.results.every(item=>item.proposal?.resultMemoryId));
});

for (const throughHost of [false, true]) test(`a malformed container splits once with its own charge and cause (host=${throughHost})`, async t => {
  const root = setupRequest({ stateFamily: 'goal', batchId: 'bad-container' });
  t.after(() => root.database.close());
  const sibling = add(root, { stateFamily: 'habit', batchId: root.request.batch_id, suffix: '2' });
  const calls = [], charges = [];
  const run = await withUsageRecorder(event => charges.push(event), () => processPendingStateAnalysisRequests({
    repository: root.repository, agentId, usageLedgerPath: 'test-usage.jsonl',
    generator: async call => {
      const ids = call.stateAnalysisTasks.map(task => task.stateAnalysisRequestId);
      calls.push(ids);
      const { output, ...info } = stateJudgmentFixture(call);
      const receipt = { ...info, requestId: 'physical-'+calls.length, usage: { prompt_tokens: 20 },
        metadata: { providerDiagnostics: { marker: 'fixture' } } };
      const raw = ids.length > 1 || ids[0] === sibling.request.id ? { results: 'bad' } : output;
      if (!throughHost) return { ...receipt, output: raw };
      try { return { ...receipt, output: validateMemoryTaskOutput(call, raw) }; }
      catch (error) { throw Object.assign(error, receipt); }
    },
  }));
  assert.deepEqual(calls, [[root.request.id, sibling.request.id], [root.request.id],
    [sibling.request.id], [sibling.request.id], [sibling.request.id]]);
  assert.deepEqual(charges.map(event => event.requestId), calls.map((_, i) => 'physical-'+(i+1)));
  assert.ok(run.results[0].proposal);
  assert.equal(run.results[0].automaticRetries, 0);
  const failed = run.results[1];
  assert.equal(failed.attemptCount, 3);
  assert.equal(failed.failure.details.retryReason, 'malformed-results-container');
  assert.equal(failed.failure.details.errorCode, 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT');
  assert.equal(failed.failure.details.modelRequestId, 'physical-5');
  assert.deepEqual(failed.failure.details.providerDiagnostics, { marker: 'fixture' });
  const [first, left, right] = charges.map(event => event.metadata.stateJudgmentBatch);
  assert.equal(first.failureReason, 'malformed-results-container');
  assert.deepEqual(first.tasks.map(task => task.stateAnalysisRequestId), calls[0]);
  for (const bucket of ['validTaskIds', 'invalidTaskIds', 'missingTaskIds', 'duplicateTaskIds']) assert.deepEqual(first[bucket], []);
  assert.deepEqual([left, right].map(batch => [batch.dispatchReason, batch.retryDepth]),
    [['malformed-results-container', 1], ['malformed-results-container', 1]]);
});

test('an explicitly truncated malformed singleton consumes only the truncation attempt', async t => {
  const root = setupRequest({ stateFamily: 'goal' });
  t.after(() => root.database.close());
  let calls = 0;
  const run = await processPendingStateAnalysisRequests({ repository: root.repository, agentId, generator: async () => {
    calls++;
    return { output: {}, metadata: { outputTruncated: true } };
  } });
  assert.equal(calls, 1);
  assert.equal(run.results[0].failure.details.errorCode, 'MAX_TOKENS');
  assert.equal(run.results[0].failure.details.retryReason, 'output-truncated');
});

test('state judgment rejects wrong family fields and keeps short references scoped to a task', async t => {
  const first = setupRequest({ stateFamily: 'goal', batchId: 'reference-scope' });
  t.after(() => first.database.close());
  const habit = add(first, { stateFamily: 'habit', batchId: first.request.batch_id, suffix: '2' });
  const condition = add(first, { stateFamily: 'condition', batchId: first.request.batch_id, suffix: '3' });
  const otherGoal = add(first, { stateFamily: 'goal', subjectRole: 'other', subjectKey: 'friend',
    batchId: first.request.batch_id, suffix: '4' });
  const scope = [];
  const result = await processPendingStateAnalysisRequests({ repository: first.repository, agentId, generator: async call => {
    const ids = call.stateAnalysisTasks.map(task => task.stateAnalysisRequestId);
    const good = stateJudgmentFixture(call, (task, _data, index) => {
      if (ids.length > 1 && ids[index] === otherGoal.request.id) {
        scope.push(...task.earlierTaskIds);
        return { matchRef: 't1', row: { change: 'cancel', phase: 'cancelled' } };
      }
      return {};
    });
    if (ids.length > 1) {
      good.output.results.find(item => item.family === 'condition').observations[0].intent = 'plan';
      good.output.results.find(item => item.family === 'habit').family = 'condition';
    }
    return { ...good, output: validateMemoryTaskOutput(call, good.output) };
  } });
  assert.deepEqual(scope, []);
  const byId = new Map(result.results.map(item => [item.request.id, item]));
  for (const fixture of [habit, condition]) {
    const recovered = byId.get(fixture.request.id);
    assert.equal(recovered.attempts[0].failure.details.retryReason, 'invalid-task-result');
    assert.equal(recovered.automaticRetries, 1);
    assert.ok(recovered.proposal);
  }
  const rejected = byId.get(otherGoal.request.id);
  assert.equal(rejected.proposal, null);
  assert.equal(rejected.reason, 'model-target-reference-unbound');
  assert.equal(first.repository.getMemory(byId.get(first.request.id).proposal.resultMemoryId).state_phase, 'active');
});

test('malformed reply JSON is charged and retried within the existing task limit', async t => {
  const root=setupRequest({stateFamily:'goal'});
  t.after(()=>root.database.close());
  let calls=0, call;
  const native=createOpenAiCompatibleStructuredGenerator({
    connection:{baseUrl:'https://provider.test',apiKey:'fixture',model:'fixture'},
    fetchImpl:async ()=>{
      calls++;
      return new Response(JSON.stringify({id:'wire-'+calls,model:'fixture',
        usage:{prompt_tokens:120,completion_tokens:12},choices:[{finish_reason:'stop',message:{
          content: calls===1?'{wrong':JSON.stringify(stateJudgmentFixture(call).output),
        }}]}),{status:200});
    },
  });
  const charges=[];
  const result=await withUsageRecorder(event=>charges.push(event),()=>processPendingStateAnalysisRequests({
    agentId,repository:root.repository,usageLedgerPath:'test-usage.jsonl',generator:async input=>{call=input;return native(input);},
  }));
  assert.equal(calls,2);
  assert.equal(charges.length,2);
  assert.equal(result.automaticRetries,1);
  assert.equal(result.results[0].proposal?.review_state,'pending');
});

test('state analysis splits a multi-task request at the default token target and keeps a large single task intact', async t => {
  for (const lengths of [[9_000], [5_000, 5_000]]) {
    const labels = ['值夜班', '仓库检修'];
    const fields = index => ({ stateFamily: 'condition', batchId: 'analysis-token-target', targetLabel: labels[index],
      content: '我这周一直在' + labels[index] + '。' + (index === 0 ? '甲' : '乙').repeat(lengths[index]) + '原话结尾。' });
    const root = setupRequest(fields(0));
    t.after(() => root.database.close());
    if (lengths.length > 1) add(root, { ...fields(1), suffix: '2', sourceAt: '2026-07-11T14:00:00Z' });
    const requests = [], combinedEstimates = [];
    const { maximumReservedOutputTokens, templateTokens } = MODEL_TOKEN_BUDGETS.request;
    const reserve = maximumReservedOutputTokens + templateTokens;
    const generator = Object.assign(async request => {
      requests.push(request);
      return stateJudgmentFixture(request);
    }, { measureInputTokens(request) {
      const inputTokens = measureModelInputTokens(request);
      if (JSON.parse(request.input).tasks.length > 1) combinedEstimates.push(inputTokens + reserve);
      return inputTokens;
    } });
    const result = await processPendingStateAnalysisRequests({ repository: root.repository, agentId, generator });
    assert.equal(requests.length, lengths.length);
    assert.equal(result.results.filter(item => item.proposal?.review_state === 'pending').length, lengths.length);
    for (const request of requests) {
      assert.equal(JSON.parse(request.input).tasks.length, 1);
      assert.equal(request.maxOutputTokens, undefined);
      const total = measureModelInputTokens(request) + reserve;
      if (total > 24_000) {
        assert.deepEqual(request.budgetDiagnostics, { estimatedRequestTokens: total, targetRequestTokens: 24_000 });
      } else {
        assert.equal(request.budgetDiagnostics, undefined);
      }
    }
    if (lengths.length === 1) assert.ok(requests[0].budgetDiagnostics?.estimatedRequestTokens > 24_000);
    else {
      assert.ok(combinedEstimates.some(total => total > 24_000));
      assert.equal(requests[0].budgetDiagnostics, undefined);
    }
  }
});

test('chronological dependency sees the committed goal and preserves date at a local day boundary', async t => {
  const root=setupRequest({stateFamily:'goal',targetLabel:'交初稿',content:'我接下初稿了，最晚到下周三交。',
    sourceAt:'2026-07-05T16:20:00Z',batchId:'goal',eventFields:{eventDate:'2026-07-15'}});
  t.after(()=>root.database.close());
  add(root,{stateFamily:'goal',suffix:'2',targetLabel:'取消初稿',content:'初稿现在不用交了，我把这项安排取消了。',
    sourceAt:'2026-07-06T18:30:00Z',batchId:'goal'});
  let calls=0;
  const result=await processPendingStateAnalysisRequests({agentId,repository:root.repository,generator:async call=>{
    calls++;
    return stateJudgmentFixture(call,(task,data,index)=>{
      if(index===0){
        assert.match(taskEvidence(task,data)[0].occurredAt,/2026-07-06T00:20:00.000\+08:00/u);
        return {row:{intent:'commitment'}};
      }
      assert.deepEqual(task.earlierTaskIds,['t1']);
      return {matchRef:'t1',row:{stance:'deny',phase:'cancelled',change:'cancel',intent:'commitment'},
        links:[{from:task.memoryIds[0],to:'t1',relation:'replaces',overlap:'exact'}]};
    });
  }});
  assert.equal(calls,1);
  const [create,cancel]=result.results.map(item=>item.proposal);
  const actual=root.repository.getMemory(create.resultMemoryId);
  assert.equal(actual.event_date,'2026-07-15');
  assert.equal(actual.state_phase,'cancelled');
  assert.equal(cancel.review_state,'pending');
  resolveReportedStateProposal(root.repository,{agentId,proposalId:cancel.id,action:'dismiss'});
  assert.equal(root.repository.getMemory(actual.id).state_phase,'active');
});

test('a truncated response retries the missing predecessor before its same-subject successor can write', async t => {
  const root = setupRequest({ stateFamily: 'goal', batchId: 'truncated-order', targetLabel: '交初稿',
    content: '我答应交初稿。' });
  t.after(() => root.database.close());
  const { repository } = root;
  const later = add(root, { stateFamily: 'goal', batchId: root.request.batch_id, suffix: '2', targetLabel: '取消初稿',
    content: '我明确取消了交初稿这项安排。', sourceAt: '2026-07-10T13:00:00Z' });
  const sibling = add(root, { stateFamily: 'habit', batchId: root.request.batch_id, suffix: '3', targetLabel: '周末写日记' });
  const calls = [], charges = [];
  const result = await withUsageRecorder(event => charges.push(event), () =>
    processPendingStateAnalysisRequests({ repository, agentId, usageLedgerPath: 'test-usage.jsonl', generator: async call => {
    const ids = call.stateAnalysisTasks.map(task => task.stateAnalysisRequestId);
    calls.push(ids);
    if (calls.length === 1) {
      const partial = stateJudgmentFixture(call, task => task.target.stateLabel === '交初稿' ? null
        : { matchRef: task.earlierTaskIds[0] ?? '' });
      throw Object.assign(new Error('Output truncated'), partial, {
        code: 'MAX_TOKENS', outputTruncated: true, partialOutput: partial.output,
        metadata: { outputTruncated: true }, usage: { prompt_tokens: 32 },
      });
    }
    assert.equal(repository.getStateAnalysisRequest(agentId, sibling.request.id).status, 'completed');
    assert.equal(repository.getStateAnalysisRequest(agentId, later.request.id).status, 'pending');
    return {
      ...stateJudgmentFixture(call, task => task.target.stateLabel === '交初稿'
        ? { row: { intent: 'commitment' } }
        : { matchRef: task.earlierTaskIds[0], row: { stance: 'deny', phase: 'cancelled', change: 'cancel', intent: 'commitment' },
          links: [{ from: task.memoryIds[0], to: task.earlierTaskIds[0], relation: 'replaces', overlap: 'exact' }] }),
      usage: { prompt_tokens: 32 },
    };
  } }));
  assert.deepEqual(new Set(calls[0]), new Set([root.request.id, later.request.id, sibling.request.id]));
  assert.deepEqual(calls.slice(1), [[root.request.id, later.request.id]]);
  const first = charges[0].metadata.stateJudgmentBatch;
  const taskId = id => first.tasks.find(task => task.stateAnalysisRequestId === id).taskId;
  assert.deepEqual(first.retryReasons, {
    [taskId(root.request.id)]: 'missing-task-id', [taskId(later.request.id)]: 'truncated-predecessor',
  });
  assert.equal(charges[1].metadata.stateJudgmentBatch.dispatchReason, 'output-truncated');
  const proposals = new Map(result.results.map(item => [item.request.id, item.proposal]));
  assert.equal(proposals.get(later.request.id).action, 'cancel');
  assert.equal(repository.getMemory(proposals.get(root.request.id).resultMemoryId).state_phase, 'cancelled');
});

for (const fault of ['missing', 'invalid', 'save', 'apply', 'prepare', 'refresh', 'truncated-invalid']) {
  test(`an unresolved predecessor cannot publish later same-lane work (${fault})`, { timeout: 5000 }, async t => {
    const batchId = 'recover-order';
    // SQLite enumerates the cancel before the create, opposite to evidence order.
    const next = setupRequest({ stateFamily: 'goal', suffix: '1', batchId, targetLabel: 'Cancel the draft',
      content: 'I canceled my plan to submit the draft.', sourceAt: '2026-07-10T14:00:00Z' });
    t.after(() => next.database.close());
    const { repository } = next;
    const first = add(next, { stateFamily: 'goal', batchId, suffix: '2', targetLabel: 'Submit the draft',
      content: 'I commit to submitting the draft.', sourceAt: '2026-07-10T12:00:00Z' });
    const sibling = add(next, { stateFamily: 'habit', batchId, suffix: '3', targetLabel: 'Weekend journal',
      content: 'I write a journal every weekend.' });
    const third = add(next, { stateFamily: 'goal', batchId, suffix: '4', targetLabel: 'Start illustrations',
      content: 'I commit to starting the illustrations.', sourceAt: '2026-07-10T16:00:00Z' });
    const current = fixture => repository.getStateAnalysisRequest(agentId, fixture.request.id);
    const runs = fixture => repository.listStateAnalysisRuns(agentId, { analysisRequestId: fixture.request.id });
    const calls = [], charges = [], notifications = [];
    let faults = 0, competitors = 0, beforeRetry;
    function verifyWaiting() {
      beforeRetry = [current(next).status, current(next).metadata.attemptCount || 0, runs(next).length,
        current(next).metadata.firstStage, current(third).status, runs(third).length, current(sibling).status];
    }
    let embeddingProvider;
    if (fault === 'prepare') {
      seedComparisonStates(first, 7, 'order-draft-embedding');
      embeddingProvider = Object.assign(async () => assert.fail('Use batched embeddings.'), {
        model: 'order-draft-embedding', dimensions: 2,
        embedMany: async texts => ({ model: 'order-draft-embedding', vectors: texts.map(text =>
          text.includes(first.source.content) && faults++ === 0 ? [0, 0] : [1, 0]) }),
      });
    }
    if (fault === 'save') {
      const save = repository.saveStateAnalysisFirstStage.bind(repository);
      repository.saveStateAnalysisFirstStage = input => {
        if (input.requestId === first.request.id && faults++ === 0) throw new Error('Fixture cannot save checkpoint');
        return save(input);
      };
    }
    if (fault === 'refresh') {
      const materialize = repository.materializeStateAnalysisMemory.bind(repository);
      repository.materializeStateAnalysisMemory = (agent, id) => {
        if (id === first.request.id && calls.length === 1 && faults++ === 0) throw new Error('Fixture cannot refresh draft');
        return materialize(agent, id);
      };
    }
    const saveProposal = repository.recordReportedStateProposal.bind(repository);
    repository.recordReportedStateProposal = input => {
      if (fault === 'apply' && input.metadata.stateAnalysisRequestId === first.request.id && faults++ === 0) {
        throw new Error('Fixture cannot apply judgment');
      }
      if (input.metadata.stateAnalysisRequestId === first.request.id && current(first).metadata.attemptCount && !beforeRetry) verifyWaiting();
      return saveProposal(input);
    };
    const generator = async call => {
      const ids = call.stateAnalysisTasks.map(task => task.stateAnalysisRequestId);
      calls.push(ids);
      if (ids.length === 1 && ids[0] === first.request.id && current(first).metadata.attemptCount) {
        verifyWaiting();
        const contender = await processStateAnalysisRequest({ repository, agentId, requestId: next.request.id,
          generator: () => { competitors++; } });
        assert.equal(contender.status, 'deferred');
      }
      const result = stateJudgmentFixture(call, (task, data, index) => {
        if (ids[index] === first.request.id) {
          if (calls.length === 1 && ['missing', 'refresh', 'truncated-invalid'].includes(fault)) return null;
          if ((calls.length === 1 && fault === 'invalid') || (calls.length === 2 && fault === 'truncated-invalid')) {
            return { row: { phase: 'bad' } };
          }
          return { row: { intent: 'commitment' } };
        }
        if (ids[index] === next.request.id) {
          const row = { stance: 'deny', change: 'cancel', phase: 'cancelled', intent: 'commitment', value: '' };
          if (ids.includes(first.request.id) || calls.length === 1) {
            const [prior] = task.earlierTaskIds;
            return { row, matchRef: prior || '', links: prior ? [{ from: task.memoryIds[0], to: prior,
              relation: 'replaces', overlap: 'exact' }] : [] };
          }
          assert.equal(current(first).status, 'completed');
          assert.deepEqual(task.earlierTaskIds, []);
          const candidate = data.candidates.find(item => task.candidateIds.includes(item.id) && item.current?.title === 'Submit the draft');
          assert.ok(candidate, 'the create is now a versioned candidate');
          return { row, matchRef: candidate.id, links: [{ from: task.memoryIds[0], to: candidate.id,
            relation: 'replaces', overlap: 'exact' }] };
        }
        if (ids[index] === third.request.id && !ids.includes(next.request.id)) assert.equal(current(next).status, 'completed');
        return {};
      });
      return { ...result, requestId: 'ordered-'+calls.length, usage: { prompt_tokens: 20 },
        ...(calls.length === 1 && ['refresh', 'truncated-invalid'].includes(fault) && { metadata: { outputTruncated: true } }) };
    };
    const run = await withUsageRecorder(event => charges.push(event), () => processPendingStateAnalysisRequests({
      agentId, repository, embeddingProvider, generator, usageLedgerPath: 'test-usage.jsonl',
      onProposal: proposal => notifications.push(proposal.metadata.stateAnalysisRequestId),
    }));
    assert.deepEqual(beforeRetry, ['pending', 0, 0, undefined, 'pending', 0, 'completed']);
    assert.equal(competitors, 0);
    assert.deepEqual(notifications.filter(id => id !== sibling.request.id), [first.request.id, next.request.id, third.request.id]);
    const byId = new Map(run.results.map(result => [result.request.id, result]));
    const created = byId.get(first.request.id), cancel = byId.get(next.request.id);
    assert.equal(created.proposal?.action, 'create', created.reason);
    assert.equal(cancel.proposal?.action, 'cancel', cancel.reason);
    assert.equal(repository.getMemory(created.proposal.resultMemoryId).state_phase, 'cancelled');
    assert.equal(created.automaticRetries, 1);
    assert.equal(cancel.automaticRetries, 0);
    assert.equal(runs(first).length, 1);
    assert.ok(run.results.every(result => result.request.status === 'completed'));
    assert.ok([first, next, third, sibling].every(fixture => !current(fixture).lease_owner));
    assert.deepEqual(charges.filter(event => event.feature === 'memory-state-first-stage').map(event => event.requestId),
      calls.map((_, index) => 'ordered-'+(index+1)));
    if (fault === 'apply') {
      assert.equal(calls.filter(ids => ids.includes(first.request.id)).length, 1);
      assert.equal(runs(first)[0].metadata.firstStageReplayed, true);
    }
  });
}

test('archived relationships compare at the same ordered application point after rollback', { timeout: 5000 }, async t => {
  const config = { batchId: 'archived-order', stateFamily: 'relationship', targetLabel: 'Trusted colleague',
    targetSpec: roleTargets.relationship, content: 'I trust this colleague.',
    requestMetadata: { relationshipJudgment: { link: 'none', change: 'start', verdict: 'assertion', confidence: 0.98,
      basis: 'self_report', stance: 'affirm', direction: 'holder_to_counterpart', duration: 'ongoing',
      value: 'Trusted colleague', scope: '', namingType: 'none', temporalState: 'current' },
    extractionReceipt: { model: 'archive', requestId: 'shared-archive' } },
  };
  const later = setupRequest({ ...config, sourceAt: '2026-07-10T14:00:00Z' });
  t.after(() => later.database.close());
  const first = add(later, { ...config, suffix: '2', sourceAt: '2026-07-10T12:00:00Z' });
  const { repository } = first;
  const previous = () => repository.getStateAnalysisRequest(agentId, first.request.id);
  const next = () => repository.getStateAnalysisRequest(agentId, later.request.id);
  const runs = id => repository.listStateAnalysisRuns(agentId, { analysisRequestId: id });
  const original = repository.recordReportedStateProposal.bind(repository);
  const attempts = [], charges = [];
  let called = 0;
  repository.recordReportedStateProposal = input => {
    const id = input.metadata.stateAnalysisRequestId;
    attempts.push([id, previous().status, next().status, next().metadata.attemptCount || 0, runs(later.request.id).length]);
    if (attempts.length === 1) throw new Error('First archive application rolls back');
    if (attempts.length === 2) {
      assert.equal(previous().metadata.attemptCount, 1);
      assert.equal(runs(first.request.id).length, 1, 'only the current transactional write is visible');
      assert.equal(repository.listReportedStateProposals(agentId).length, 0);
    }
    return original(input);
  };
  const result = await withUsageRecorder(event => charges.push(event), () => processPendingStateAnalysisRequests({
    agentId, repository, usageLedgerPath: 'test-usage.jsonl', generator: async () => { called++; },
  }));
  assert.equal(called, 0);
  assert.deepEqual(charges, []);
  assert.deepEqual(attempts, [[first.request.id, 'pending', 'pending', 0, 0],
    [first.request.id, 'pending', 'pending', 0, 0], [later.request.id, 'completed', 'pending', 0, 1]]);
  const [held, created] = result.results;
  assert.equal(created.proposal?.action, 'create', created.reason);
  assert.equal(held.proposal?.resultMemoryId, created.proposal.resultMemoryId, held.reason);
  assert.ok(created.proposal.resultMemoryId);
  for (const request of [previous(), next()]) {
    assert.equal(request.status, 'completed');
    assert.equal(request.metadata.firstStage, undefined);
    const audit = runs(request.id);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].request_id, 'shared-archive');
    assert.equal(audit[0].metadata.judgmentSource, 'archive');
  }
});

test('independent lane recovery overlaps within the configured generation limit', { timeout: 5000 }, async t => {
  const first = setupRequest({ stateFamily: 'goal', batchId: 'recovery-concurrency' });
  t.after(() => first.database.close());
  add(first, { stateFamily: 'habit', batchId: first.request.batch_id, suffix: '2' });
  add(first, { stateFamily: 'condition', batchId: first.request.batch_id, suffix: '3' });
  let active = 0, peak = 0, calls = 0;
  const run = await processPendingStateAnalysisRequests({ repository: first.repository, agentId,
    firstStageBatchOptions: { concurrency: 2 }, generator: async call => {
      calls++;
      if (call.stateAnalysisTasks.length > 1) return { output: { results: [] } };
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return stateJudgmentFixture(call);
    },
  });
  assert.equal(peak, 2);
  assert.equal(calls, 4);
  assert.ok(run.results.every(result => result.automaticRetries === 1 && result.proposal));
});

for (const change of ['source', 'lease']) test(`an obsolete predecessor does not release its successor (${change})`,
  { timeout: 5000 }, async t => {
    const first = setupRequest({ stateFamily: 'goal', batchId: 'obsolete-order' });
    t.after(() => first.database.close());
    const later = add(first, { stateFamily: 'goal', batchId: first.request.batch_id, suffix: '2', sourceAt: '2026-07-10T14:00:00Z' });
    const { repository } = first;
    const ids = [first.request.id, later.request.id];
    const source = first.source;
    const revise = knownAt => repository.upsertSource({ id: source.id, agentId, externalId: source.external_id,
      sourceKind: source.source_kind, content: source.content, occurredAt: source.occurred_at, knownAt,
      recordedAt: source.recorded_at, speaker: source.speaker, metadata: source.metadata });
    const run = await processPendingStateAnalysisRequests({ repository, agentId, generator: async call => {
      if (change === 'source') revise('2026-07-10T12:30:00.000Z');
      else {
        repository.recoverStateAnalysisRequests(agentId, { force: true });
        assert.ok(repository.claimStateAnalysisRequests({ agentId, requestIds: ids, workerId: 'next-owner' }));
      }
      return stateJudgmentFixture(call, task => ({ matchRef: task.earlierTaskIds[0] || '' }));
    } });
    assert.equal(run.status, 'deferred');
    assert.equal(run.results[0].reason, change === 'source' ? 'STATE_ANALYSIS_INPUT_CHANGED' : 'STATE_ANALYSIS_LEASE_LOST');
    assert.equal(run.results[1].reason, 'state-analysis-predecessor-pending');
    for (const id of ids) {
      const request = repository.getStateAnalysisRequest(agentId, id);
      assert.equal(request.status, 'pending');
      assert.equal(request.lease_owner, change === 'lease' ? 'next-owner' : '');
      assert.equal(request.metadata.firstStage, undefined);
      assert.equal(request.metadata.attemptCount || 0, 0);
      assert.deepEqual(repository.listStateAnalysisRuns(agentId, { analysisRequestId: id }), []);
      if (change === 'lease') repository.releaseStateAnalysisRequest({ agentId, requestId: id, workerId: 'next-owner' });
    }
    let calls = 0;
    const repaired = await processPendingStateAnalysisRequests({ repository, agentId, generator: async call => {
      calls++;
      return stateJudgmentFixture(call);
    } });
    assert.equal(calls, 1);
    assert.ok(repaired.results.every(result => result.request.status === 'completed'));
  });

async function judgeOne(fixture, decision = () => ({})) {
  return processStateAnalysisRequest({ repository: fixture.repository, agentId, requestId: fixture.request.id,
    generator: async call => stateJudgmentFixture(call, decision) });
}

for (const [scenario, modelTarget, count, rejected, expectedReason] of [
  ['ambiguous', 'ambiguous', 0, {}, 'model-target-ambiguous'],
  ['empty', 'new', 0, {}, 'model-returned-no-observations'],
  ['citation', 'new', 1, { invalidCitation: 1 }, 'all-observations-dropped-invalid-citation'],
  ['unbound', 'new', 1, { unboundMemory: 1 }, 'all-observations-dropped-unbound-memory'],
  ['explained-ambiguity', 'ambiguous', 1, {}, 'model-target-ambiguous'],
]) test(`preserves the state judgment audit for ${scenario}`, async t => {
  const fixture = setupRequest({ stateFamily: 'condition', targetLabel: '值夜班', content: '我这几天在值夜班。' });
  const { database, repository, source, request } = fixture;
  t.after(() => database.close());
  let calls = 0;
  const rationale = '原话里的夜班可能是另一处排班。';
  const result = await analyze(fixture, async call => {
    calls++;
    const response = stateJudgmentFixture(call, () => ({ matchRef: modelTarget === 'ambiguous' ? 'ambiguous' : '',
      ...(count === 0 && { observations: [] }), row: { reason: rationale } }));
    const rows = response.output.results[0].observations;
    if (scenario === 'citation') rows[0].sourceIds = ['s99'];
    if (scenario === 'unbound') rows[0].memoryId = 'm99';
    return response;
  });
  assert.equal(calls, 1);
  assert.equal(result.status, 'provisional-review');
  assert.equal(result.request.error_message, expectedReason);
  assert.equal(result.proposal, null);
  assert.equal(repository.getMemory(result.provisional.id).layer, 'provisional');
  assert.deepEqual(repository.listMemorySources(result.provisional.id).map(row => row.id), [source.id]);
  const [run] = repository.listStateAnalysisRuns(agentId, { analysisRequestId: request.id, analyzerRole: 'state-judgment' });
  assert.deepEqual(run.sourceIds, [source.id]);
  const kept = scenario === 'explained-ambiguity';
  assert.equal(run.output.observations.length, kept ? 1 : 0);
  assert.deepEqual(run.metadata.judgmentDiagnostics, { modelTarget, returnedObservations: count,
    rejected: { unboundMemory: 0, duplicateMemory: 0, invalidCitation: 0, ...rejected },
    resolution: scenario === 'empty' ? 'new' : 'ambiguous', reason: expectedReason, ...(kept && { rationale }) });
});

test('duplicate observations keep the best cited judgment for a memory and redact protected evidence', async t => {
  for (const protectedEvidence of [false, true]) {
    const f = setupRequest({ stateFamily: 'identity', targetLabel: '职业',
      targetSpec: { identityField: 'occupation', fieldCardinality: 'single' }, content: '我在图书馆当馆员。' });
    t.after(() => f.database.close());
    const result = await analyze(f, async call => {
      const response = stateJudgmentFixture(call);
      const rows = response.output.results[0].observations;
      rows.unshift({ ...rows[0], verdict: 'evidence', basis: 'inference', confidence: 1 },
        { ...rows[0], sourceIds: ['s99'] });
      if (protectedEvidence) rows.push({ ...rows[0], verdict: 'protected', sensitivity: 'credential' });
      return response;
    });
    const [run] = f.repository.listStateAnalysisRuns(agentId, { analysisRequestId: f.request.id });
    assert.equal(run.output.observations.length, 1);
    assert.equal(run.output.observations[0].verdict, protectedEvidence ? 'protected' : 'assertion');
    assert.equal(run.output.observations[0].value, protectedEvidence ? undefined : '职业');
    assert.equal(Boolean(result.proposal?.resultMemoryId), !protectedEvidence);
  }
});

test('state judgment binds empty citations only for a memory with exactly one source', async t => {
  for (const [primary, secondary, expectedLanguage, omitSingle] of [
    ['I am working night shifts this week.', 'My schedule confirms the night shifts.', 'en', true],
    ['我这几天在值夜班。', '排班表也确认了这几天的夜班。', 'zh', false],
  ]) {
    const other = setupRequest({ suffix: '2', stateFamily: 'condition', content: secondary });
    t.after(() => other.database.close());
    const f = add(other, { stateFamily: 'condition', content: primary, additionalEvidence: [other] });
    f.repository.linkSource(f.memory.id, other.source.id, 'verbatim');
    const result = await analyze(f, async call => {
      assert.equal(call.promptLanguage, expectedLanguage);
      assert.equal(/\p{Script=Han}/u.test(call.systemPrompt), expectedLanguage !== 'en');
      assert.equal(call.modelSchema.properties.results.items.properties.observations.items.required.includes('sourceIds'), false);
      const response = stateJudgmentFixture(call);
      const observations = response.output.results[0].observations;
      if (omitSingle) delete observations.find(row => row.sourceIds.length === 0)?.sourceIds;
      const multiple = observations.find(row => row.sourceIds?.length === 2);
      const citation = JSON.parse(call.input).sourceRecords.find(source => source.content === primary).id;
      observations.push({ ...multiple, sourceIds: [] });
      multiple.sourceIds = [citation];
      return response;
    });
    const [run] = f.repository.listStateAnalysisRuns(agentId, { analysisRequestId: f.request.id });
    assert.ok(run, result.request.error_message);
    assert.equal(run.metadata.judgmentDiagnostics.rejected.invalidCitation, 1);
    assert.equal(run.output.observations.length, 2);
    assert.ok(run.output.observations.some(row => row.memoryId === f.memory.id && row.sourceIds[0] === f.source.id));
    assert.ok(run.output.observations.some(row => row.memoryId === other.memory.id && row.sourceIds[0] === other.source.id));
  }
});

test('conflicting current assertions from one memory cannot publish one side', async t => {
  for (const [family, first, second, stance] of [['preference', '喜欢香菜', '讨厌香菜', 'deny'],
    ['identity', '馆员', '编辑', 'affirm']]) {
    const f = setupRequest({ stateFamily: family, targetLabel: family === 'identity' ? '职业' : '香菜',
      ...(family === 'identity' && { targetSpec: { identityField: 'occupation', fieldCardinality: 'single' } }) });
    t.after(() => f.database.close());
    const result = await analyze(f, async call => {
      const response = stateJudgmentFixture(call, () => ({ row: { value: first } }));
      const rows = response.output.results[0].observations;
      rows.push({ ...rows[0], value: second, stance, time: 'timeless' });
      return response;
    });
    assert.equal(result.status, 'provisional-review');
    assert.equal(result.proposal, null);
    assert.equal(result.request.error_message, 'conflicting-duplicate-memory-observations');
    const [run] = f.repository.listStateAnalysisRuns(agentId, { analysisRequestId: f.request.id });
    assert.equal(run.metadata.judgmentDiagnostics.resolution, 'ambiguous');
    assert.deepEqual(run.output.observations, []);
  }
});

test('a former and a current job in one memory publish the current job in either model order', async t => {
  for (const pastFirst of [true, false]) {
    const f = setupRequest({ stateFamily: 'identity', targetLabel: '职业', content: '以前做结构工程，现在是工作室合伙人。',
      targetSpec: { identityField: 'occupation', fieldCardinality: 'single' } });
    t.after(() => f.database.close());
    const result = await analyze(f, async call => {
      const response = stateJudgmentFixture(call, () => ({ row: { value: '工作室合伙人', change: 'update' } }));
      const rows = response.output.results[0].observations;
      const former = { ...rows[0], time: 'past', value: '结构工程', change: 'end' };
      if (pastFirst) rows.unshift(former); else rows.push(former);
      return response;
    });
    const memory = f.repository.getMemory(result.proposal.resultMemoryId);
    assert.equal(memory.status, 'active');
    assert.match(memory.content, /工作室合伙人/u);
    const [run] = f.repository.listStateAnalysisRuns(agentId, { analysisRequestId: f.request.id });
    assert.deepEqual(run.output.observations.map(row => [row.time, row.value]), [['current', '工作室合伙人']]);
  }
});

test('single-valued identity conflicts keep both current statements and scope and change retain their own actions', async t => {
  for (const [change, targetMatch, action] of [['none', 'exact', 'dispute'], ['unknown', 'exact', 'dispute'],
    ['update', 'exact', 'supersede'], ['none', 'narrower', undefined]]) {
    const config = { stateFamily: 'identity', targetLabel: '居住地', targetSpec: { identityField: 'residence', fieldCardinality: 'single' } };
    const first = setupRequest({ ...config, content: '我住在东区。' });
    t.after(() => first.database.close());
    const before = await judgeOne(first, () => ({ row: { value: '东区' } }));
    const second = add(first, { ...config, suffix: '2', content: '我住在西区。', sourceAt: '2026-07-12T02:01:00.000Z' });
    const after = await judgeOne(second, task => matchCurrent(task, { change, targetMatch, value: '西区' }, 'partial', 'conflicts'));
    assert.equal(after.proposal?.action, action, after.reason);
    const edges = first.repository.expand(agentId, [before.proposal.resultMemoryId], { relations: ['contradicts'], maxDepth: 1 }).edges;
    assert.equal(edges.length, action === 'dispute' ? 1 : 0);
  }
});

function matchCurrent(task, row, overlap = 'exact', relation = 'replaces') {
  assert.equal(task.candidateIds.length, 1);
  return { matchRef: task.candidateIds[0], row,
    links: [{ from: task.memoryIds[0], to: task.candidateIds[0], relation, overlap }] };
}

for (const [family, change, phase, label] of [
  ['goal', 'complete', 'completed', '已完成'],
  ['goal', 'cancel', 'cancelled', '已取消'],
  ['condition', 'end', 'ended', '已结束'],
  ['identity', 'end', 'retired', '不再适用'],
]) test('recall shows an automatically applied closure before review: ' + phase, async t => {
  const databasePath = path.join(createTestDirectory(path.join(os.tmpdir(), 'state-auto-closure-')), 'memory.db');
  const database = openMemoryDatabase(databasePath);
  t.after(() => database.close());
  const config = { stateFamily: family, targetLabel: { goal: '参赛照片', condition: '夜班', identity: '职业' }[family],
    ...(family === 'identity' && { targetSpec: { identityField: 'occupation', fieldCardinality: 'single' } }) };
  const root = setupRequest({ ...config, database,
    content: { goal: '我承诺提交参赛照片。', condition: '我现在正在值夜班。', identity: '我现在做夜班客服。' }[family] });
  const row = family === 'goal' ? { intent: 'commitment' } : {};
  const initial = await judgeOne(root, () => ({ row }));
  const memoryId = initial.proposal.resultMemoryId;
  const closedAt = '2026-07-11T14:00:00.000Z';
  const closure = add(root, { ...config, suffix: '2', sourceAt: closedAt,
    content: { complete: '我交完了参赛照片。', cancel: '我取消了提交照片的计划。', end: '我已经结束夜班工作了。' }[change] });
  const result = await judgeOne(closure, task => matchCurrent(task, { ...row, change, time: 'past' }));
  assert.equal(result.proposal?.review_state, 'pending');
  assert.equal(result.proposal.resultMemoryId, memoryId);
  assert.equal(root.repository.getMemory(memoryId).state_phase, phase);
  assert.equal(root.repository.getMemory(memoryId).valid_to, closedAt);
  assert.ok(!root.repository.listPendingProvisionalMemories(agentId).some(node => node.metadata.reportedStateProposalId === result.proposal.id));
  const recall = () => retrieveMemories({ databasePath, agentId, query: config.targetLabel, anchorMemoryIds: [memoryId],
    options: { execution: 'inline', maximumContextMemories: 1 } });
  const captured = await recall();
  assert.deepEqual(captured.records.map(record => record.memoryId), [memoryId]);
  assert.match(captured.context, new RegExp('状态：' + label + '；结束时间：2026-07-11', 'u'));
  resolveReportedStateProposal(root.repository, { agentId, proposalId: result.proposal.id, action: 'dismiss' });
  assert.equal(root.repository.getMemory(memoryId).status, 'active');
  assert.equal(root.repository.getMemory(memoryId).valid_to, null);
  assert.doesNotMatch((await recall()).context, /结束时间：/u);
});

test('pause and resume normalize the modeled goal phase before storing each version', async t => {
  const config = { stateFamily: 'goal', targetLabel: '完成作品集' };
  const root = setupRequest({ ...config, content: '我在做作品集，准备这月完成。' });
  t.after(() => root.database.close());
  const initial = await judgeOne(root, () => ({ row: { phase: 'in_progress' } }));
  const pause = add(root, { ...config, suffix: '2', sourceAt: '2026-07-11T14:00:00Z', content: '资料没到，我先暂停做作品集。' });
  const resume = add(root, { ...config, suffix: '3', sourceAt: '2026-07-12T14:00:00Z', content: '资料到了，我继续做作品集。' });
  const apply = async (request, action, modelPhase, storedPhase) => {
    let calls = 0;
    const result = await analyze(request, async call => {
      calls++;
      return stateJudgmentFixture(call, (task, data) => {
        const current = task.candidateIds.find(id => data.candidates.some(candidate => candidate.id === id && candidate.current));
        assert.ok(current);
        return { matchRef: current, row: { phase: modelPhase, change: action },
          links: [{ from: task.memoryIds[0], to: current, relation: 'complements', overlap: 'exact' }] };
      });
    });
    assert.equal(calls, 1);
    assert.equal(result.proposal?.action, action, result.reason);
    assert.equal(result.proposal.review_state, 'pending');
    assert.equal(result.evaluation.judgment.observations[0].phase, modelPhase);
    assert.equal(root.repository.getMemory(result.proposal.resultMemoryId).state_phase, storedPhase);
    return result.proposal;
  };
  const paused = await apply(pause, 'pause', 'blocked', 'paused');
  const resumed = await apply(resume, 'resume', 'in_progress', 'active');
  assert.equal(root.repository.getMemory(paused.resultMemoryId).status, 'superseded');
  resolveReportedStateProposal(root.repository, { agentId, proposalId: resumed.id, action: 'dismiss' });
  assert.equal(root.repository.getMemory(paused.resultMemoryId).status, 'active');
  assert.equal(root.repository.getMemory(paused.resultMemoryId).state_phase, 'paused');
  resolveReportedStateProposal(root.repository, { agentId, proposalId: paused.id, action: 'dismiss' });
  assert.equal(root.repository.getMemory(initial.proposal.resultMemoryId).status, 'active');
  assert.equal(root.repository.getMemory(initial.proposal.resultMemoryId).state_phase, 'in_progress');
});

for (const firstKind of ['accumulating', 'report', 'report-with-current', 'failed']) test('same-batch target references follow a valid earlier ' + firstKind + ' result', { timeout: 5000 }, async t => {
  const accumulates = firstKind === 'accumulating';
  const config = accumulates
    ? { batchId: 'same-batch-selection', stateFamily: 'preference', targetLabel: '爵士乐', representationLayer: 'inferred', evidenceMode: 'observed' }
    : { batchId: 'same-batch-selection', stateFamily: 'condition', targetLabel: '值夜班' };
  const root = setupRequest({ ...config, content: accumulates ? '播放列表里，我点了爵士乐。' : '同事说，林这周在值夜班。',
    ...(!accumulates && { sourceMetadata: { speakerIdentity: { actorRole: 'other', actorKey: 'colleague' } } }) });
  t.after(() => root.database.close());
  let existing;
  if (firstKind === 'report-with-current') {
    const earlier = add(root, { ...config, batchId: 'earlier-condition', suffix: '0', sourceAt: '2026-07-09T02:00:00Z',
      content: '我最近在值夜班。' });
    existing = (await judgeOne(earlier)).proposal.resultMemoryId;
  }
  const next = add(root, { ...config, suffix: '2', sourceAt: '2026-07-11T14:00:00Z',
    content: accumulates ? '我又选了一张爵士唱片。' : '我这周的确在值夜班。' });
  let calls = 0;
  const waiting = [];
  const result = await processPendingStateAnalysisRequests({ repository: root.repository, agentId,
    generator: async call => {
      calls++;
      if (firstKind === 'failed' && calls > 1) {
        const request = root.repository.getStateAnalysisRequest(agentId, next.request.id);
        waiting.push([request.status, request.metadata.attemptCount || 0, request.metadata.firstStage]);
      }
      return stateJudgmentFixture(call, (task, _data, index) => {
        if (firstKind === 'failed' && index === 0) return null;
        const row = accumulates ? { verdict: 'evidence', basis: 'choice', signal: 'active_choice' }
          : index === 0 ? { verdict: 'evidence', basis: 'report' } : {};
        if (index === 0) return { row, ...(existing && { matchRef: task.candidateIds[0] }) };
        assert.deepEqual(task.earlierTaskIds, ['t1']);
        return { matchRef: 't1', row, ...(existing && {
          links: [{ from: task.memoryIds[0], to: 't1', relation: 'supports', overlap: 'exact' }],
        }) };
      });
    } });
  const previous = root.repository.getStateAnalysisRequest(agentId, root.request.id);
  const later = root.repository.getStateAnalysisRequest(agentId, next.request.id);
  const stored = result.results.find(item => item.request.id === next.request.id);
  if (firstKind === 'failed') {
    assert.equal(calls, 3);
    assert.deepEqual(waiting, [['pending', 0, undefined], ['pending', 0, undefined]]);
    assert.equal(previous.metadata.outcome, 'provisional-review');
    assert.equal(previous.metadata.stateJudgmentResult?.canonicalKey, undefined);
    assert.equal(stored.reason, 'earlier-state-unavailable');
    assert.equal(stored.proposal, null);
    return;
  }
  assert.equal(calls, 1);
  assert.equal(previous.metadata.stateJudgmentResult.stateId, '');
  assert.equal(previous.metadata.stateJudgmentResult.canonicalKey, previous.canonical_key);
  assert.equal(later.metadata.stateIdentityResolution.resolution, 'matched');
  assert.equal(later.canonical_key, previous.canonical_key);
  const observations = root.repository.listStateEvidenceObservations(agentId, { canonicalKey: later.canonical_key,
    stateFamily: config.stateFamily, qualifications: ['qualified'] });
  assert.ok([root.memory.id, next.memory.id].every(id => observations.some(item => item.memory_id === id)));
  assert.equal(observations.length, existing ? 3 : 2);
  if (accumulates) assert.equal(later.metadata.outcome, 'accumulating');
  else {
    const state = root.repository.getMemory(stored.proposal.resultMemoryId);
    assert.equal(state.canonical_key, previous.canonical_key);
    assert.equal(stored.proposal.review_state, 'pending');
    const sources = root.repository.listMemorySources(state.id).map(source => source.id);
    assert.ok(sources.includes(next.source.id));
    assert.ok(!sources.includes(root.source.id));
    if (existing) assert.equal(state.id, existing);
  }
});

for (const [family, operation, phase, cue] of [
  ['goal', 'complete', 'completed', { intent: 'commitment', phase: 'completed', change: 'complete' }],
  ['goal', 'cancel', 'cancelled', { intent: 'commitment', phase: 'cancelled' }],
  ['condition', 'end', 'ended', { change: 'end' }],
]) test(`a past self-report can ${operation} an existing ${family} without creating a past-only state`, async t => {
  const config = { stateFamily: family, targetLabel: family === 'goal' ? '交参赛照片' : '夜班安排' };
  const root = setupRequest({ ...config, content: family === 'goal' ? '我答应交参赛照片。' : '我现在得上夜班。' });
  t.after(() => root.database.close());
  const initial = await judgeOne(root, () => ({ row: family === 'goal' ? { intent: 'commitment' } : {} }));
  const next = add(root, { ...config, suffix: '2', sourceAt: '2026-07-11T14:00:00Z',
    content: { complete: '我昨天把参赛照片交完了。', cancel: '我昨天把交照片的安排取消了。', end: '我昨天结束了夜班。' }[operation] });
  const closed = await judgeOne(next, task => matchCurrent(task, { ...cue, time: 'past', value: '' }));
  assert.equal(closed.proposal?.action, operation);
  assert.equal(closed.proposal.review_state, 'pending');
  const current = root.repository.getMemory(initial.proposal.resultMemoryId);
  assert.equal(current.state_phase, phase);
  assert.equal(current.status, 'superseded');
  const historical = add(root, { ...config, suffix: '3', sourceAt: '2026-07-12T14:00:00Z', content: '我几年前有过另一个安排。' });
  const skipped = await judgeOne(historical, () => ({ row: { time: 'past', change: 'update' } }));
  assert.equal(skipped.proposal, null);
  assert.equal(skipped.review.reason, 'no-qualified-direct-state-evidence');
});

for (const [family, change, phase, incompatible] of [
  ['identity', 'end', 'retired', ''], ['goal', 'complete', 'completed', 'cancel'], ['goal', 'cancel', 'cancelled', 'complete'],
]) test(`past judgments preserve closed ${phase} states and reinforce only the same closure`, async t => {
  const identity = family === 'identity';
  const config = identity
    ? { stateFamily: family, targetLabel: '职业', targetSpec: { identityField: 'occupation', fieldCardinality: 'single' } }
    : { stateFamily: family, targetLabel: '交参赛照片' };
  const root = setupRequest({ ...config, content: identity ? '我现在做夜班客服。' : '我答应交参赛照片。' });
  t.after(() => root.database.close());
  const goal = identity ? {} : { intent: 'commitment' };
  const initial = await judgeOne(root, () => ({ row: { ...goal, value: identity ? '夜班客服' : '交参赛照片' } }));
  const memoryId = initial.proposal.resultMemoryId;
  const endText = identity ? '我昨天已经辞去了夜班客服工作。'
    : change === 'complete' ? '我昨天已经交完了照片。' : '我昨天取消了交照片的计划。';
  const close = add(root, { ...config, suffix: '2', sourceAt: '2026-07-11T14:00:00Z', content: endText });
  await judgeOne(close, task => matchCurrent(task, { ...goal, time: 'past', change }));
  const before = root.repository.getMemory(memoryId);
  assert.equal(before.state_phase, phase);
  assert.equal(before.status, 'superseded');

  const repeat = add(root, { ...config, suffix: '3', sourceAt: '2026-07-12T14:00:00Z', content: endText });
  const reinforced = await judgeOne(repeat, task => matchCurrent(task, { ...goal, time: 'past', change }));
  assert.equal(reinforced.automaticApplication?.resolution?.status, 'reinforced');
  assert.equal(reinforced.proposal?.resultMemoryId, memoryId);
  assert.ok(root.repository.listMemorySources(memoryId).some(source => source.id === repeat.source.id));

  const matchClosed = (task, data, row, overlap = 'exact') => {
    const ref = task.candidateIds.find(id => data.candidates.some(candidate => candidate.id === id && candidate.current?.statePhase === phase));
    assert.ok(ref);
    return { matchRef: ref, row, links: [{ from: task.memoryIds[0], to: ref, relation: 'replaces', overlap }] };
  };
  if (incompatible) {
    const contradictory = add(root, { ...config, suffix: '4', sourceAt: '2026-07-13T14:00:00Z',
      content: incompatible === 'complete' ? '刚想起来，我前天其实交过照片。' : '我前天其实取消过交照片的安排。' });
    const ignored = await judgeOne(contradictory, (task, data) => matchClosed(task, data, { ...goal, time: 'past', change: incompatible }));
    assert.equal(ignored.request.status, 'completed', ignored.reason);
    assert.equal(ignored.proposal, null);
  }

  const history = add(root, { ...config, suffix: '5', sourceAt: '2026-07-14T14:00:00Z',
    content: identity ? '以前我做过夜班客服，那时候挺累。' : '之前准备参赛照片时，我改过交稿时间。' });
  const ignored = await judgeOne(history, (task, data) => matchClosed(task, data, { ...goal, time: 'past', change: 'update' }, 'partial'));
  assert.equal(ignored.request.status, 'completed', ignored.reason);
  assert.equal(ignored.proposal, null);
  assert.equal(root.repository.getCurrentCanonicalMemory({ agentId, subjectRole: 'user', subjectKey: 'user',
    canonicalKey: before.canonical_key, stateFamily: family, representationLayer: 'reported' }), null);
  const after = root.repository.getMemory(memoryId);
  assert.deepEqual([after.status, after.state_phase, after.valid_to], [before.status, before.state_phase, before.valid_to]);
});

test('a qualified earlier observation replaces an existing identity and keeps the model audit', async t => {
  const config = { stateFamily: 'identity', targetLabel: '职业', targetSpec: { identityField: 'occupation', fieldCardinality: 'single' } };
  const root = setupRequest({ ...config, content: '我现在做夜班客服。' });
  t.after(() => root.database.close());
  const initial = await judgeOne(root, () => ({ row: { value: '夜班客服' } }));
  const peer = add(root, { ...config, suffix: '8', sourceAt: '2026-07-13T14:00:00Z', content: '离职后我稍微休息一下。' });
  const next = add(root, { ...config, suffix: '2', sourceAt: '2026-07-12T14:00:00Z', content: '我昨晚已经辞掉夜班客服了。',
    additionalEvidence: [peer] });
  const result = await processStateAnalysisRequest({ repository: root.repository, agentId, requestId: next.request.id,
    generator: async call => {
      const generated = stateJudgmentFixture(call, task => matchCurrent(task, { value: '已辞去夜班客服', time: 'past', change: 'update' }, 'partial'));
      Object.assign(generated.output.results[0].observations[1], { time: 'current', change: 'none', value: '暂时休息' });
      return generated;
    } });
  assert.equal(result.proposal?.action, 'supersede');
  assert.equal(root.repository.getMemory(initial.proposal.resultMemoryId).status, 'superseded');
  assert.equal(readReportedStateDraft(root.repository.getMemory(result.proposal.resultMemoryId)).identityClaim.valueText, '已辞去夜班客服');
  const output = root.repository.getStateAnalysisRun(agentId, result.evaluation.runs.judgment.id).output;
  assert.deepEqual(output.match, { resolution: 'matched', candidateId: initial.proposal.resultMemoryId });
  assert.deepEqual(output.links, [{ from: next.memory.id, to: { candidateId: initial.proposal.resultMemoryId }, relation: 'replaces', overlap: 'partial' }]);
  assert.deepEqual(output.observations.map(row => [row.modelBasis, row.modelVerdict]), [['self_report', 'assertion'], ['self_report', 'assertion']]);
});

for (const family of ['identity', 'relationship']) test(`${family} applies an ongoing setting effective today and retains deferred plans as evidence`, async t => {
  const targetSpec = family === 'identity' ? { identityField: 'alias', fieldCardinality: 'single' }
    : { counterpartRole: 'agent', counterpartKey: agentId, counterpartLabel: '小满', direction: 'holder_to_counterpart', relationshipDimension: 'naming' };
  const config = { stateFamily: family, targetSpec, targetLabel: '称呼' };
  const root = setupRequest({ ...config, content: '从今天起叫我小舟。' });
  t.after(() => root.database.close());
  const row = { duration: 'ongoing', time: 'future', value: '小舟', ...(family === 'relationship' && { relationType: 'naming' }) };
  const rule = await judgeOne(root, () => ({ row: { ...row, change: 'start' } }));
  assert.equal(rule.proposal?.review_state, 'pending');
  assert.equal(root.repository.getMemory(rule.proposal.resultMemoryId).temporal_state, 'current');
  const later = add(root, { ...config, suffix: '2', sourceAt: '2026-07-12T14:00:00Z', content: '等搬家以后或许我会换个称呼。' });
  const proposed = await judgeOne(later, () => ({ row: { ...row, change: 'none', value: '另换称呼' } }));
  assert.equal(proposed.proposal, null);
  assert.equal(proposed.review.reason, 'no-qualified-direct-state-evidence');
});

for (const [person, relation, roleCode, dimension] of [
  ['熊丽珍', '母亲', 'mother', 'role'], ['谈国华', '父亲', 'father', 'other'], ['熊丽珍', '母亲', 'mother', 'boundary'],
]) test(`direct kinship corrects the initial relationship dimension ${dimension}`, async t => {
  const root = setupRequest({ stateFamily: 'relationship', targetLabel: relation,
    targetSpec: { counterpartRole: 'other', counterpartKey: person, counterpartLabel: person,
      direction: 'holder_to_counterpart', relationshipDimension: dimension },
    content: `我${relation === '母亲' ? '妈' : '爸'}${person}。` });
  t.after(() => root.database.close());
  const result = await judgeOne(root, () => ({ row: { value: relation, roleCode, relationType: 'role', direction: 'holder_to_counterpart' } }));
  assert.equal(result.proposal?.review_state, 'pending');
  const memory = root.repository.getMemory(result.proposal.resultMemoryId);
  assert.equal(memory.status, 'active');
  assert.equal(memory.metadata.stateTarget.relationshipDimension, 'role');
  assert.equal(memory.metadata.stateTarget.roleCode, roleCode);
  assert.equal(readReportedStateDraft(memory).relationshipView.relationType, 'role');
  assert.equal(readReportedStateDraft(memory).counterpart.label, person);
});

const xiaolinRelationship = {
  stateFamily: 'relationship', targetLabel: '小林的关系',
  targetSpec: { counterpartRole: 'other', counterpartKey: 'xiaolin', counterpartLabel: '小林',
    direction: 'holder_to_counterpart', relationshipDimension: 'other' },
};

test('publishing a kinship role requires the model to supply the role code', async t => {
  const root = setupRequest({ ...xiaolinRelationship, content: '小林是我妈。' });
  t.after(() => root.database.close());
  const result = await judgeOne(root, () => ({ row: { value: '母亲', relationType: 'role' } }));
  assert.equal(result.proposal, null);
  assert.equal(result.review.reason, 'no-qualified-direct-state-evidence');
});

test('a final kinship judgment matches the same role and a coworker judgment leaves it alone', async t => {
  const root = setupRequest({ ...xiaolinRelationship, content: '我妈小林。',
    targetSpec: { ...xiaolinRelationship.targetSpec, relationshipDimension: 'role' } });
  t.after(() => root.database.close());
  const existing = await judgeOne(root, () => ({ row: { value: '母亲', relationType: 'role', roleCode: 'mother' } }));
  assert.ok(existing.proposal?.resultMemoryId);

  const relative = add(root, { ...xiaolinRelationship, suffix: '2', content: '小林是我的母亲。',
    sourceAt: '2026-07-10T13:00:00.000Z' });
  const compatible = await judgeOne(relative, task => matchCurrent(task,
    { value: '母亲', relationType: 'role', roleCode: 'mother' }, 'exact', 'supports'));
  assert.ok(compatible.evaluation, compatible.reason);
  assert.equal(compatible.request.metadata.stateIdentityResolution.resolution, 'matched');
  assert.equal(compatible.request.canonical_key, root.repository.getMemory(existing.proposal.resultMemoryId).canonical_key);

  const coworker = add(root, { ...xiaolinRelationship, suffix: '3', content: '小林是我妈妈的同事。',
    targetSpec: { ...xiaolinRelationship.targetSpec, relationshipDimension: 'role', roleCode: 'mother' },
    sourceAt: '2026-07-10T14:00:00.000Z' });
  const incompatible = await judgeOne(coworker, task => matchCurrent(task,
    { value: '同事', relationType: 'other' }, 'exact', 'supports'));
  assert.equal(incompatible.proposal, null);
  assert.equal(incompatible.review.reason, 'relationship-state-dimension-mismatch');
  assert.equal(root.repository.getMemory(existing.proposal.resultMemoryId).status, 'active');
});

for (const [dimension, content, value, expected] of [
  ['role', '用户是我的母亲。', '母亲', true],
  ['other', '用户是我的普通朋友。', '朋友', false],
  ['other', '用户是我的同事。', '同事', false],
  ['boundary', '用户是我的母亲。', '母亲', true],
]) test(`a counterpart can open a reverse role from ${dimension} only with eligible kinship: ${content}`, async t => {
  const root = setupRequest({ ...xiaolinRelationship, content,
    targetSpec: { ...xiaolinRelationship.targetSpec, relationshipDimension: dimension },
    sourceMetadata: { speakerIdentity: { actorRole: 'other', actorKey: 'xiaolin' } } });
  t.after(() => root.database.close());
  const user = root.repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '用户' }).entity;
  root.repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'xiaolin', displayName: '小林' });
  const result = await judgeOne(root, () => ({ row: { value, relationType: 'role',
    ...(value === '母亲' && { roleCode: 'mother' }), direction: 'counterpart_to_holder' } }));
  assert.equal(result.proposal, null);
  const reverse = result.evaluation.counterpartRequests;
  assert.equal(reverse.length, Number(expected));
  if (expected) {
    assert.equal(reverse[0].subject_key, 'xiaolin');
    assert.equal(reverse[0].targetSpec.counterpartKey, 'user');
    assert.equal(reverse[0].targetSpec.relationshipDimension, 'role');
    assert.equal(reverse[0].targetSpec.roleCode, 'mother');
    assert.equal(reverse[0].targetSpec.counterpartEntityId, user.id);
    assert.deepEqual(reverse[0].sourceIds, [root.source.id]);
  }
});

test('a related goal retains its own active plan and source', async t => {
  const root = setupRequest({ stateFamily: 'goal', targetLabel: '在社区做志愿服务',
    content: '我答应继续在社区做志愿服务。' });
  t.after(() => root.database.close());
  const initial = await judgeOne(root, () => ({ row: { intent: 'commitment' } }));
  const next = add(root, { stateFamily: 'goal', targetLabel: '为社区志愿服务筹办义卖', suffix: '2',
    content: '我打算为社区志愿服务筹办一场旧书义卖。' });
  const result = await judgeOne(next, task => matchCurrent(task,
    { value: '筹办一场旧书义卖', intent: 'plan' }, 'partial', 'complements'));
  const volunteer = root.repository.getMemory(initial.proposal.resultMemoryId);
  const sale = root.repository.getMemory(result.proposal.resultMemoryId);
  assert.equal(volunteer.status, 'active');
  assert.equal(sale.status, 'active');
  assert.notEqual(sale.id, volunteer.id);
  assert.match(sale.content, /旧书义卖/u);
  assert.ok(root.repository.listMemorySources(sale.id).some(source => source.id === next.source.id));
});

for (const [change, report, expectedStatus] of [
  ['none', '我最近每周跑三次，每次五公里。', 'active'],
  ['narrow', '现在我每周只跑步，已经不练琴了。', 'superseded'],
]) test('a narrower habit replaces the previous habit only when the speaker changes its scope (' + change + ')', async t => {
  const root = setupRequest({ stateFamily: 'habit', targetLabel: '每周练琴和跑步', content: '我每周都会练琴和跑步。' });
  t.after(() => root.database.close());
  const initial = await judgeOne(root, () => ({ row: { value: '每周练琴和跑步' } }));
  const next = add(root, { stateFamily: 'habit', targetLabel: '每周跑步', suffix: '2',
    sourceAt: '2026-07-11T14:00:00Z', content: report });
  const result = await judgeOne(next, task => matchCurrent(task, { value: report, targetMatch: 'narrower', change }, 'partial', 'narrows'));
  const earlier = root.repository.getMemory(initial.proposal.resultMemoryId);
  const later = root.repository.getMemory(result.proposal.resultMemoryId);
  assert.equal(earlier.status, expectedStatus);
  assert.match(earlier.content, /练琴/u);
  assert.equal(later.status, 'active');
  assert.equal(later.content, report);
});

test('goal progress versions the latest wording and restores the original on withdrawal after confirmation', async t => {
  const config = { stateFamily: 'goal', targetLabel: '讲完三件夜班见闻' };
  const root = setupRequest({ ...config, content: '我答应 7 月 12 日前讲完三件夜班见闻，还没开始。',
    eventFields: { eventDate: '2026-07-12' } });
  t.after(() => root.database.close());
  const initial = await judgeOne(root, () => ({ row: { intent: 'commitment' } }));
  const next = add(root, { ...config, suffix: '2', sourceAt: '2026-07-11T14:00:00Z', content: '我先讲完了第一件，还剩两件。' });
  const result = await judgeOne(next, task => matchCurrent(task, { value: '已讲完第一件，还剩两件。', change: 'progress', intent: 'commitment' }, 'exact', 'supports'));
  assert.equal(result.proposal.action, 'progress_update');
  const original = initial.proposal.resultMemoryId;
  const progress = root.repository.getMemory(result.proposal.resultMemoryId);
  assert.notEqual(progress.id, original);
  assert.equal(progress.state_phase, 'in_progress');
  assert.equal(progress.temporal_state, 'in_progress');
  assert.equal(progress.content, '已讲完第一件，还剩两件。');
  assert.equal(progress.event_date, '2026-07-12');
  assert.equal(root.repository.getMemory(original).status, 'superseded');
  assert.ok(root.repository.findEdge({ agentId, fromMemoryId: progress.id, toMemoryId: original, relation: 'supersedes' }));
  resolveReportedStateProposal(root.repository, { agentId, proposalId: result.proposal.id, action: 'accept' });
  assert.equal(root.repository.getMemory(progress.id).status, 'active');
  resolveReportedStateProposal(root.repository, { agentId, proposalId: result.proposal.id, action: 'dismiss' });
  assert.equal(root.repository.getMemory(progress.id).status, 'deleted');
  assert.equal(root.repository.getMemory(original).status, 'active');
  assert.match(root.repository.getMemory(original).content, /还没开始/u);
});

test('goal progress versions a change of person and restores the prior person on withdrawal', async t => {
  const config = { stateFamily: 'goal', targetLabel: '交付样稿' };
  const root = setupRequest({ ...config, content: '我答应交付样稿，先交给同事审核。' });
  t.after(() => root.database.close());
  const { repository } = root;
  await judgeOne(root, () => ({ row: { intent: 'commitment' } }));

  const versions = [];
  for (const [index, name] of ['小林', '小陈'].entries()) {
    const { entity } = repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: name, displayName: name });
    const content = `我已经把样稿交给${name}审核。`;
    const start = content.indexOf(name);
    const next = add(root, { ...config, suffix: String(index + 2), sourceAt: `2026-07-1${index + 1}T14:00:00Z`,
      content, personSpans: [{ start_utf16: start, end_utf16: start + name.length, entity_id: entity.id }] });
    const result = await judgeOne(next, (task, input) => {
      const evidence = input.memories.find(item => task.memoryIds.includes(item.id));
      const ref = evidence.content.match(/⟦P\d+⟧/u)?.[0];
      assert.ok(ref);
      const matchRef = input.candidates.find(item => task.candidateIds.includes(item.id)
        && item.current?.title === config.targetLabel && item.current?.representationLayer === 'reported')?.id;
      assert.ok(matchRef);
      return { matchRef, row: { value: `${ref}正在审核样稿。`, change: 'progress', intent: 'commitment' },
        links: [{ from: evidence.id, to: matchRef, relation: 'supports', overlap: 'exact' }] };
    });
    assert.equal(result.proposal?.action, 'progress_update', result.reason);
    const id = result.proposal.resultMemoryId;
    assert.deepEqual(repository.listMemoryPersonSpans(id).content.map(span => span.entity_id), [entity.id]);
    versions.push({ id, person: entity.id, proposalId: result.proposal.id });
  }
  const [first, second] = versions;
  assert.equal(repository.getMemory(first.id).content, repository.getMemory(second.id).content);
  assert.equal(repository.getMemory(first.id).status, 'superseded');
  resolveReportedStateProposal(repository, { agentId, proposalId: second.proposalId, action: 'dismiss' });
  assert.equal(repository.getMemory(second.id).status, 'deleted');
  assert.equal(repository.getMemory(first.id).status, 'active');
  assert.deepEqual(repository.listMemoryPersonSpans(first.id).content.map(span => span.entity_id), [first.person]);
});

test('identity values keep distinct person IDs from both bare and delimited model references', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const content = '我的紧急联系人有小林和小陈。联系人资料见表 P10。';
  const people = ['小林', '小陈'].map(name => ({ name, entity: repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: name, displayName: name,
  }).entity }));
  const personSpans = people.map(({ name, entity }) => {
    const start = content.indexOf(name);
    return { start_utf16: start, end_utf16: start + name.length, entity_id: entity.id };
  });
  const root = setupRequest({
    database, repository, content, personSpans, stateFamily: 'identity', targetLabel: '紧急联系人',
    targetSpec: { identityField: 'other', fieldCardinality: 'multi_item' },
  });
  const result = await judgeOne(root, (task, input) => {
    const evidence = input.memories.find(item => task.memoryIds.includes(item.id));
    const values = [...evidence.content.matchAll(/⟦(P\d+)⟧/gu)].map(([marked, bare], index) => ({
      value: index === 0 ? bare : marked, scope: '', stance: 'affirm', sourceIds: [], change: 'add', priorValueRef: '',
    }));
    return { row: { value: '', values } };
  });
  assert.ok(result.proposal?.resultMemoryId, result.review?.reason);
  const stored = repository.getMemory(result.proposal.resultMemoryId);
  assert.equal(readReportedStateDraft(stored).identityClaim.values.length, 2);
  assert.deepEqual(repository.listMemoryPersonSpans(stored.id).content.map(span => span.entity_id), people.map(({ entity }) => entity.id));
});

test('a single identity scope keeps the person ID alongside the stored text', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const person = repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'casey', displayName: 'Casey' }).entity;
  const content = 'I live with Casey in Northfield.';
  const start = content.indexOf('Casey');
  const root = setupRequest({ database, repository, content, stateFamily: 'identity', targetLabel: 'Current residence',
    targetSpec: { identityField: 'residence', fieldCardinality: 'single' },
    personSpans: [{ start_utf16: start, end_utf16: start + 'Casey'.length, entity_id: person.id }] });
  const result = await judgeOne(root, (task, input) => {
    const evidence = input.memories.find(item => task.memoryIds.includes(item.id));
    const [reference] = evidence.content.match(/⟦P\d+⟧/u);
    return { row: { value: 'Northfield', scope: `while living with ${reference}` } };
  });
  assert.ok(result.proposal?.resultMemoryId, result.review?.reason);
  const { identityClaim: { scope } } = readReportedStateDraft(repository.getMemory(result.proposal.resultMemoryId));
  assert.equal(scope.valueScopePersonSpans?.[0].entity_id, person.id);
});

async function setupEventGoal(t, { relation = 'completes', content, crossSpace = false } = {}) {
  const speakerIdentity = { actorRole: 'user', actorKey: 'user' };
  const root = setupRequest({ stateFamily: 'goal', targetLabel: '送上三张样稿', content: '我答应分次送上三张样稿。',
    sourceMetadata: { speakerIdentity } });
  t.after(() => root.database.close());
  const { repository } = root;
  const initial = await judgeOne(root, () => ({ row: { intent: 'commitment' } }));
  const goal = repository.getMemory(initial.proposal.resultMemoryId);
  const event = (id, title, source, world = {}) => {
    const memory = repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title, content: source.content,
      subjectRole: 'user', subjectKey: 'user', knownAt: source.known_at, ...world });
    repository.linkSource(id, source.id, 'evidence');
    return memory;
  };
  const promise = event('initial-event', '答应送上样稿', root.source, crossSpace ? { worldId: 'studio', worldFrame: 'physical' } : {});
  const at = '2026-07-12T14:00:00Z';
  const completionSource = repository.upsertSource({ agentId, sourceKind: 'transcript-message', externalId: 'outcome',
    content: content ?? (relation === 'completes' ? '我昨天交齐了三张样稿。' : '我昨天取消了送样稿这件事。'),
    occurredAt: at, knownAt: at, recordedAt: at, metadata: { speakerIdentity } });
  const outcome = event('outcome-event', '样稿结果', completionSource, crossSpace ? { worldId: 'group-room', worldFrame: 'relational' } : {});
  const bind = () => repository.bindEventContinuity({ agentId, memoryId: outcome.id, candidateId: promise.id,
    resolution: 'matched', relation, evidenceSourceIds: [root.source.id, completionSource.id], contentHash: 'event-test', rationale: '后续兑现或取消同一承诺。' });
  const followUps = () => repository.listStateAnalysisRequests(agentId, { stateFamily: 'goal' }).filter(request => request.metadata.eventGoalEvidence);
  return { ...root, goal, promise, outcome, at, completionSource, speakerIdentity, bind, followUps };
}

for (const [relation, action, phase, crossSpace] of [
  ['completes', 'complete', 'completed', false], ['cancels', 'cancel', 'cancelled', false], ['completes', 'complete', 'completed', true],
]) {
  test(`event continuity ${relation} queues one goal judgment and source withdrawal reopens the goal${crossSpace ? ' across real spaces' : ''}`, async t => {
    const { repository, goal, promise, outcome, at, completionSource, speakerIdentity, bind, followUps } = await setupEventGoal(t, { relation, crossSpace });
    if (crossSpace) {
      assert.notEqual(promise.world_id, outcome.world_id);
      assert.notEqual(promise.world_frame, outcome.world_frame);
    }
    const other = repository.upsertMemory({ id: 'unrelated-goal', agentId, kind: 'commitment', layer: 'prospective',
      title: goal.title, content: '同名事项，来源独立。', subjectRole: 'user', subjectKey: 'user', canonicalKey: 'other-goal',
      evidenceMode: 'explicit', representationLayer: 'reported', stateFamily: 'goal', statePhase: 'active' });
    bind();
    bind();
    assert.equal(followUps().length, 1);
    const [request] = followUps();
    assert.deepEqual(request.memoryIds, [outcome.id]);
    assert.deepEqual(request.sourceIds, [completionSource.id]);
    assert.equal(request.canonical_key, goal.canonical_key);
    assert.equal(repository.getMemory(goal.id).status, 'active');
    const closed = await judgeOne({ request, repository }, task => {
      assert.equal(task.eventRelation, relation);
      return matchCurrent(task, { intent: 'commitment', phase, change: action, time: 'past' });
    });
    assert.equal(closed.proposal.action, action);
    assert.equal(closed.proposal.review_state, 'pending');
    assert.equal(repository.getMemory(goal.id).state_phase, phase);
    assert.equal(repository.getMemory(other.id).status, 'active');
    bind();
    assert.equal(followUps().length, 1);
    if (action === 'cancel') {
      resolveReportedStateProposal(repository, { agentId, proposalId: closed.proposal.id, action: 'dismiss' });
      assert.equal(repository.getMemory(goal.id).state_phase, 'active');
    }
    repository.setMemoryDeleted({ agentId, memoryId: promise.id, reason: '撤回旧事件' });
    assert.equal(repository.getMemory(goal.id).state_phase, 'active');
    assert.equal(repository.getMemory(goal.id).status, 'active');
    assert.equal(repository.getMemory(outcome.id).status, 'active');
    assert.equal(repository.getStateAnalysisRequest(agentId, request.id).status, 'completed');
    repository.setMemoryDeleted({ agentId, memoryId: promise.id, deleted: false });
    bind();
    if (action === 'cancel') {
      assert.equal(followUps().length, 1, 'The same source after restoration must respect a manual dismissal.');
      return;
    }
    const pending = followUps().find(item => item.status === 'pending');
    assert.ok(pending, 'Restored event evidence can be assessed again.');
    repository.upsertSource({ agentId, sourceKind: 'transcript-message', externalId: 'outcome',
      content: '刚才讲错了，我还没有交样稿。', occurredAt: at, knownAt: at, recordedAt: at, metadata: { speakerIdentity } });
    assert.equal(repository.getStateAnalysisRequest(agentId, pending.id).status, 'cancelled');
    assert.equal(repository.getMemory(goal.id).status, 'active');
  });
}

test('an event-goal judgment without a closure persists its audit and leaves the queue', async t => {
  const { repository, goal, outcome, bind, followUps } = await setupEventGoal(t, { content: '我昨天只交了两张样稿，还剩一张。' });
  bind();
  const [request] = followUps();
  const result = await processPendingStateAnalysisRequests({ repository, agentId, generator: async call =>
    stateJudgmentFixture(call, task => matchCurrent(task, { intent: 'commitment', phase: 'in_progress', change: 'progress' }, 'exact', 'supports')) });
  assert.equal(result.status, 'completed');
  const [judgment] = result.results;
  assert.equal(judgment.reason, 'state-transition-evidence-incomplete');
  assert.equal(judgment.proposal, null);
  assert.equal(judgment.attempts.length, 1);
  const stored = repository.getStateAnalysisRequest(agentId, request.id);
  assert.equal(stored.status, 'completed');
  assert.equal(stored.metadata.outcome, 'no-proposal');
  const run = repository.getStateAnalysisRun(agentId, judgment.evaluation.runs.judgment.id);
  assert.equal(run.batch_id, stored.analysis_batch_id);
  assert.equal(run.output.observations[0].change, 'progress');
  assert.equal(repository.listStateEvidenceObservations(agentId, { memoryId: outcome.id }).length, 1);
  assert.equal(repository.getMemory(goal.id).status, 'active');
  assert.equal(repository.getMemory(outcome.id).status, 'active');
  assert.equal(repository.listPendingProvisionalMemories(agentId).length, 0);
  await assertNoPendingGoalWork(repository);
});

async function assertNoPendingGoalWork(repository) {
  const next = await processPendingStateAnalysisRequests({ repository, agentId,
    generator: async () => assert.fail('Settled event-goal work must not reach the model again.') });
  assert.equal(next.selected, 0);
}

for (const reason of ['event-goal-no-longer-open', 'event-continuity-evidence-changed']) {
  test(`an event-goal request cancels on ${reason} before contacting the model`, async t => {
    const fixture = await setupEventGoal(t);
    const { repository, goal, promise, bind, followUps } = fixture;
    bind();
    const [request] = followUps();
    if (reason === 'event-goal-no-longer-open') {
      const ordinary = add(fixture, { stateFamily: 'goal', targetLabel: goal.title, suffix: '2',
        sourceAt: '2026-07-12T15:00:00Z', content: '我已经交完样稿了。' });
      const result = await judgeOne(ordinary, task => matchCurrent(task, { time: 'past', intent: 'commitment', change: 'complete' }));
      assert.equal(result.proposal?.action, 'complete');
    } else {
      const additional = repository.upsertSource({ agentId, sourceKind: 'transcript-message', externalId: 'earlier-confirmation',
        content: '我当时说的是三张样稿。', occurredAt: '2026-07-10T12:10:00Z' });
      repository.linkSource(promise.id, additional.id, 'evidence');
    }
    assert.equal(repository.getStateAnalysisRequest(agentId, request.id).status, 'pending');
    let calls = 0;
    const result = await processPendingStateAnalysisRequests({ repository, agentId,
      generator: async () => { calls++; throw new Error('Preflight must cancel before contacting the model.'); } });
    assert.equal(result.status, 'completed');
    assert.equal(result.results[0].reason, reason);
    assert.equal(result.results[0].attempts.length, 1);
    assert.equal(repository.getStateAnalysisRequest(agentId, request.id).status, 'cancelled');
    assert.equal(calls, 0);
    assert.equal(repository.listPendingProvisionalMemories(agentId).length, 0);
    await assertNoPendingGoalWork(repository);
  });
}

for (const budget of [false, true]) test(`an event-goal request settles when ${budget ? 'its evidence exceeds the budget' : 'model retries are exhausted'}`, async t => {
  const { repository, goal, bind, followUps } = await setupEventGoal(t);
  bind();
  const [request] = followUps();
  let calls = 0;
  const result = await processPendingStateAnalysisRequests({ repository, agentId,
    ...(budget && { snapshotOptions: { maxMemoryContentChars: 8 } }),
    generator: async () => { calls++; throw new Error('fixture provider failed'); } });
  const [failure] = result.results;
  const stored = repository.getStateAnalysisRequest(agentId, request.id);
  assert.equal(stored.status, 'failed');
  assert.equal(result.status, 'partial-failure');
  assert.equal(calls, budget ? 0 : 3);
  assert.equal(failure.attempts.length, budget ? 1 : 3);
  assert.equal(failure.proposal, null);
  assert.ok(stored.error_message);
  assert.equal(repository.getMemory(goal.id).status, 'active');
  assert.equal(repository.listPendingProvisionalMemories(agentId).length, 0);
  await assertNoPendingGoalWork(repository);
});

test('an identity alias replacement addresses one committed value and keeps the other one', async t=>{
  const config={stateFamily:'identity',targetSpec:{identityField:'alias',fieldCardinality:'multi_item'},batchId:'alias'};
  const root=setupRequest({...config,content:'家里叫我甲，画室里都叫我乙。'});
  t.after(()=>root.database.close());
  add(root,{...config,suffix:'2',sourceAt:'2026-07-11T03:20:00Z',content:'画室现在叫我丙，乙已经不用了。'});
  const value=(value,scope,change='add',priorValueRef='')=>({value,scope,stance:'affirm',sourceIds:[],change,priorValueRef});
  const result=await processPendingStateAnalysisRequests({agentId,repository:root.repository,generator:async call=>
    stateJudgmentFixture(call,(task,_data,index)=>index===0
      ? {row:{value:'',values:[value('甲','家里'),value('乙','画室')]}}
      : {matchRef:'t1',row:{value:'',change:'update',values:[value('丙','画室','replace','t1.v2')]},
        links:[{from:task.memoryIds[0],to:'t1',relation:'replaces',overlap:'partial'}]})});
  assert.deepEqual(result.results.map(row=>row.review.action),['create','supersede']);
  const updated=root.repository.getMemory(result.results[1].proposal.resultMemoryId);
  assert.deepEqual(readReportedStateDraft(updated).identityClaim.values.map(item=>item.valueText),['甲','丙']);
  resolveReportedStateProposal(root.repository,{agentId,proposalId:result.results[1].proposal.id,action:'dismiss'});
  const original=root.repository.getMemory(result.results[0].proposal.resultMemoryId);
  assert.equal(original.status,'active');
  assert.deepEqual(readReportedStateDraft(original).identityClaim.values.map(item=>item.valueText),['甲','乙']);
});

test('a single affirmed identity value can create and extend a multi-item state before explicit removal', async t => {
  const config = { stateFamily: 'identity', targetSpec: { identityField: 'alias', fieldCardinality: 'multi_item' },
    batchId: 'single-alias', targetLabel: '称呼' };
  const root = setupRequest({ ...config, content: '家里一直叫我小舟。' });
  t.after(() => root.database.close());
  add(root, { ...config, suffix: '2', sourceAt: '2026-07-11T03:00:00Z', content: '船队里也可以叫我船长。' });
  add(root, { ...config, suffix: '3', sourceAt: '2026-07-11T04:00:00Z', content: '船队不再用船长这个称呼。' });
  const result = await processPendingStateAnalysisRequests({ agentId, repository: root.repository, generator: async call =>
    stateJudgmentFixture(call, (task, _data, index) => {
      if (!index) return { row: { value: '小舟', scope: '家里', values: [] } };
      const matchRef = 't'+index;
      return { matchRef, row: index === 1
        ? { value: '船长', scope: '船队', values: [] }
        : { value: '', change: 'update', values: [{ value: '', scope: '', stance: 'deny',
          sourceIds: [], change: 'remove', priorValueRef: 't2.v1' }] },
      links: [{ from: task.memoryIds[0], to: matchRef, relation: index === 1 ? 'adds_value' : 'replaces', overlap: 'partial' }] };
    }) });
  assert.deepEqual(result.results.map(row => row.review?.action), ['create', 'supersede', 'supersede']);
  const values = result.results.map(row => {
    const proposal = root.repository.getReportedStateProposal(agentId, row.proposal.id);
    assert.equal(proposal.review_state, 'pending');
    return readReportedStateDraft(root.repository.getMemory(row.proposal.resultMemoryId)).identityClaim.values;
  });
  const home = { valueText: '小舟', valueScope: '家里' };
  assert.deepEqual(values, [[home], [home, { valueText: '船长', valueScope: '船队' }], [home]]);
  assert.equal(root.repository.getMemory(result.results[2].proposal.resultMemoryId).status, 'active');
});

test('an explicit identity list with invalid evidence cannot fall back to the scalar value', async t => {
  const f = setupRequest({ stateFamily: 'identity', targetSpec: { identityField: 'alias', fieldCardinality: 'multi_item' },
    targetLabel: '称呼', content: '家里一直叫我小舟。' });
  t.after(() => f.database.close());
  const result = await analyze(f, async call => stateJudgmentFixture(call, () => ({
    row: { value: '小舟', values: [{ value: '小舟', scope: '家里', stance: 'affirm',
      sourceIds: ['s999'], change: 'add', priorValueRef: '' }] },
  })));
  assert.equal(result.review.reason, 'identity-value-reference-unresolved');
  assert.equal(result.proposal, null);
});

test('budget-split tasks see the version committed by their preceding physical call', async t=>{
  const root=setupRequest({stateFamily:'goal',batchId:'forced',targetLabel:'交初稿'});
  t.after(()=>root.database.close());
  add(root,{stateFamily:'goal',batchId:'forced',targetLabel:'取消初稿',suffix:'2',sourceAt:'2026-07-11T02:05:00Z'});
  const sizes=[];
  const generator=Object.assign(async call=>{
    sizes.push(call.stateAnalysisTasks.length);
    return stateJudgmentFixture(call,task=>{
      if(sizes.length===1)return {};
      assert.ok(task.candidateIds[0]);
      const matchRef=task.candidateIds[0];
      return {matchRef,row:{change:'cancel',phase:'cancelled',stance:'deny'},
        links:[{from:task.memoryIds[0],to:matchRef,relation:'replaces',overlap:'exact'}]};
    });
  },{measureInputTokens:call=>call.stateAnalysisTasks.length===1?3000:20_000});
  const result=await processPendingStateAnalysisRequests({agentId,repository:root.repository,generator});
  assert.deepEqual(sizes,[1,1]);
  assert.deepEqual(result.results.map(item=>item.review?.action),['create','cancel']);
});

test('lease recovery reuses the persisted paid judgment and resends only the sibling without a valid result', async t=>{
  const f=setupRequest({stateFamily:'goal', batchId: 'checkpoint'});
  t.after(()=>f.database.close());
  const sibling = add(f, { stateFamily: 'habit', batchId: f.request.batch_id, suffix: '2' });
  const record=f.repository.recordReportedStateProposal.bind(f.repository);
  let fail=true;
  f.repository.recordReportedStateProposal=details=>{
    if(fail){fail=false;throw new Error('proposal commit failed');}
    return record(details);
  };
  let calls=0;
  const generator=async call=>{calls++;return stateJudgmentFixture(call);};
  const first=await analyze(f,generator);
  assert.equal(first.status,'retry-pending');
  assert.equal(first.failure.details.retryReason, 'apply-state-judgment');
  assert.ok(f.repository.claimStateAnalysisRequests({ agentId, requestIds: [f.request.id, sibling.request.id],
    workerId: 'expired-worker', now: '2026-01-01T00:00:00Z', leaseSeconds: 1 }));
  const charges = [], sent = [];
  let invalid = true;
  const repaired = await withUsageRecorder(event => charges.push(event), () => processPendingStateAnalysisRequests({
    repository: f.repository, agentId, usageLedgerPath: 'test-usage.jsonl', generator: async call => {
      sent.push(...call.stateAnalysisTasks.map(task => task.stateAnalysisRequestId));
      const result = stateJudgmentFixture(call);
      if (invalid) result.output.results.length = 0;
      invalid = false;
      return { ...result, usage: { prompt_tokens: 32 } };
    },
  }));
  assert.deepEqual(sent, [sibling.request.id, sibling.request.id]);
  assert.equal(charges.length, 2);
  assert.equal(calls, 1);
  const replay = repaired.results.find(row => row.request.id === f.request.id);
  assert.equal(replay.evaluation.runs.judgment.metadata.firstStageReplayed, true);
  assert.ok(repaired.results.every(row => row.proposal?.review_state === 'pending'));
});

test('an explicitly dated goal survives archival time uncertainty', async t=>{
  const f=setupRequest({stateFamily:'goal',content:'最晚 2026 年 7 月 15 日交初稿。',eventFields:{eventDate:'2026-07-15'}});
  t.after(()=>f.database.close());
  f.database.prepare('UPDATE source_records SET metadata_json=? WHERE id=?').run(JSON.stringify({sourceTimeKnown:false}),f.source.id);
  const result=await analyze(f,async call=>stateJudgmentFixture(call,(task,data)=>{
    assert.equal(taskEvidence(task,data)[0].occurredAt,null);
    return {};
  }));
  const stored=f.repository.getMemory(result.proposal.resultMemoryId);
  assert.equal(stored.event_date,'2026-07-15');
});

test('a narrowing link with identical scope retains evidence and leaves the preceding version active', async t=>{
  const f=setupRequest({stateFamily:'condition',targetLabel:'腰酸'});
  t.after(()=>f.database.close());
  const original=await analyze(f,async call=>stateJudgmentFixture(call));
  const next=add(f,{suffix:'2',stateFamily:'condition',content:'今天腰没怎么酸。',targetLabel:'腰酸',
    sourceAt:'2026-07-11T00:00:00Z'});
  const result=await analyze(next,async call=>stateJudgmentFixture(call,task=>{
    const matchRef=task.candidateIds[0];
    return {matchRef,row:{time:'temporary',change:'progress'},
      links:[{from:task.memoryIds[0],to:matchRef,relation:'narrows',overlap:'exact'}]};
  }));
  assert.equal(result.proposal,null);
  assert.equal(result.merged.observations[0].qualification,'qualified');
  assert.equal(f.repository.getMemory(original.proposal.resultMemoryId).status,'active');
});

test('a source-authorized speaker uses the same evidence contract in judgment and application', async t => {
  for (const family of ['preference', 'belief']) {
    const f = setupRequest({ stateFamily: family, targetSpec: roleTargets[family], hasSpeakerRole: false,
      sourceMetadata: { speakerIdentity: { actorRole: 'user', actorKey: 'user' } } });
    t.after(() => f.database.close());
    const result = await analyze(f, async call => stateJudgmentFixture(call));
    assert.equal(result.proposal?.review_state, 'pending');
    assert.equal(f.repository.getMemory(result.proposal.resultMemoryId)?.status, 'active');
  }
});

test('an observed or inferred intake can update a directly reported occupation', async t => {
  const config = { stateFamily: 'identity', targetLabel: '职业', targetSpec: { identityField: 'occupation', fieldCardinality: 'single' } };
  const first = setupRequest({ ...config, content: '我现在做制图员。' });
  t.after(() => first.database.close());
  const initial = await judgeOne(first, () => ({ row: { value: '制图员' } }));
  let previous = initial.proposal.resultMemoryId;
  for (const [index, evidenceMode, occupation] of [[2, 'observed', '测绘工程师'], [3, 'inferred', '技术负责人']]) {
    const item = add(first, { ...config, suffix: String(index), representationLayer: 'inferred', evidenceMode,
      sourceAt: `2026-07-1${index}T14:00:00Z`, content: `我已经换岗，现在是${occupation}。` });
    const result = await judgeOne(item, (task, data) => {
      assert.equal(task.evidenceMode, evidenceMode);
      const candidate = data.candidates.find(row => task.candidateIds.includes(row.id) && row.current?.content.includes(index === 2 ? '制图员' : '测绘工程师'));
      assert.ok(candidate, 'The committed state is available for comparison.');
      return { matchRef: candidate.id, row: { value: occupation, change: 'update' },
        links: [{ from: task.memoryIds[0], to: candidate.id, relation: 'replaces', overlap: 'exact' }] };
    });
    assert.equal(result.proposal?.action, 'supersede', result.reason);
    assert.equal(result.proposal.review_state, 'pending');
    assert.equal(first.repository.getMemory(previous).status, 'superseded');
    const active = first.repository.getMemory(result.proposal.resultMemoryId);
    assert.deepEqual([active.status, active.representation_layer], ['active', 'reported']);
    assert.equal(readReportedStateDraft(active).identityClaim.valueText, occupation);
    previous = active.id;
  }

  const uncertain = add(first, { ...config, suffix: '4', representationLayer: 'inferred', evidenceMode: 'observed',
    sourceAt: '2026-07-14T14:00:00Z', content: '我这几天替同事主持早会。' });
  const result = await judgeOne(uncertain, () => ({ row: { verdict: 'evidence', basis: 'observation', value: '主持早会' } }));
  assert.equal(result.status, 'provisional-review');
  assert.equal(result.proposal, null);
  assert.equal(first.repository.getMemory(previous).status, 'active');
});

test('a behavioral signal retains a preference observation without promoting it as an explicit preference', async t => {
  const f = setupRequest({ targetLabel: '老式鸡蛋糕', content: '刚刷到老式鸡蛋糕，忽然想吃，明天有空试做。' });
  t.after(() => f.database.close());
  const result = await analyze(f, async call => stateJudgmentFixture(call, task => ({
    row: { verdict: 'evidence', basis: 'observation', signal: 'active_sharing' },
    formation: [{ level: 'selection_tendency', supportIds: task.memoryIds, oppositionIds: [], reason: '想试一次' }],
  })));
  assert.equal(result.proposal, null);
  assert.equal(result.preferenceProposal, undefined);
  assert.equal(result.merged.observations[0].signal, 'active_sharing');
  assert.equal(result.merged.observations[0].qualification, 'qualified');
  assert.equal(result.merged.observations[0].scope.currentRepresentationLayer, 'inferred');
});

test('a directly stated preference is reported from either intake and keeps the formation receipt', async t => {
  for (const layer of ['reported', 'inferred']) {
    const f = setupRequest({ representationLayer: layer, evidenceMode: layer === 'reported' ? 'explicit' : 'observed',
      targetLabel: '清茶', content: '我煮茶总选清茶，最喜欢这个味道。' });
    t.after(() => f.database.close());
    const result = await analyze(f, async call => stateJudgmentFixture(call, task => ({
      row: { signal: 'repeated_behavior' },
      formation: [{ level: 'no_conclusion', supportIds: task.memoryIds, oppositionIds: [], reason: '一次自述' }],
    })));
    assert.equal(result.proposal?.action, 'create', result.reason);
    assert.equal(f.repository.getMemory(result.proposal.resultMemoryId).representation_layer, 'reported');
    const [run] = f.repository.listStateAnalysisRuns(agentId, { analysisRequestId: f.request.id });
    assert.deepEqual(run.output.formation.supportIds, [f.memory.id]);
    assert.equal(result.merged.observations[0].signal, 'explicit_preference');
  }
});

test('dismissing inferred preference evidence blocks replay only inside its world', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const request = { agent_id: 'agent-test', subject_role: 'user', subject_key: 'user',
    canonical_key: 'user:preference:tea', target_label: 'tea' };
  const { agent_id: agentId, subject_role: subjectRole, subject_key: subjectKey, canonical_key: canonicalKey } = request;
  const worlds = [
    { reality: 'fictional', worldId: 'chat', worldFrame: 'dream' },
    { reality: 'real', worldId: 'chat', worldFrame: 'relational' },
  ];
  const choices = ['At the market I chose tea, and I dreamed I chose tea there too.',
    'I picked tea in a café today, then ordered tea in my dream.'];
  const sources = choices.map((content, i) => repository.upsertSource({ agentId, sourceKind: 'conversation',
    externalId: `choice-${i}`, occurredAt: `2026-07-1${i}T12:00:00.000Z`, speaker: 'User', content }));
  const supported = worlds.map(world => sources.map((source, i) => {
    const memory = repository.upsertMemory({ agentId, kind: 'event', layer: 'episodic', subjectRole, subjectKey, ...world,
      content: world.worldFrame === 'dream' ? 'The speaker chose tea in a dream.' : 'The speaker chose tea in waking life.',
      knownAt: source.occurred_at, evidenceMode: 'observed' });
    repository.linkSource(memory.id, source.id, 'evidence', { authority: 'subject_firsthand', sourceTrust: 1, evidenceStrength: 1 });
    repository.recordStateEvidenceObservation({ agentId, stateFamily: 'preference', subjectRole, subjectKey, canonicalKey,
      memoryId: memory.id, evidenceGroupId: source.id, contextId: `choice-context-${i}`, signal: 'active_choice',
      claimedDirection: 'support', effectiveDirection: 'support', qualification: 'qualified', confidence: 0.9,
      origin: 'deterministic', scope: { currentRepresentationLayer: 'inferred' }, payloadSchemaVersion: 'test-behavior-v1',
      sourceIds: [source.id] });
    return memory.id;
  }));
  const form = i => applyPreferenceJudgment(repository, request, { formation: {
    level: 'selection_tendency', supportIds: supported[i], oppositionIds: [], reason: 'Two separate choices.',
  } }, worlds[i]);
  const dream = form(0).proposal;
  assert.equal(repository.getMemory(dream.resultMemoryId).world_frame, 'dream');
  resolvePreferenceStateProposal(repository, { agentId, proposalId: dream.id, action: 'dismiss', resolvedBy: 'human:test' });
  assert.equal(repository.getMemory(dream.resultMemoryId).status, 'deleted');
  assert.equal(form(0).proposal, null);
  const real = form(1).proposal;
  assert.ok(real);
  assert.deepEqual(real.evidence.flatMap(row => row.sourceIds).sort(), dream.evidence.flatMap(row => row.sourceIds).sort());
  const result = repository.getMemory(real.resultMemoryId);
  assert.deepEqual([result.reality, result.status], ['real', 'active']);
});

test('an explicit broader belief replaces its matching version and preserves the former scope in history', async t => {
  const f = setupRequest({ stateFamily: 'belief', targetSpec: roleTargets.belief, targetLabel: '出门留备份',
    content: '我觉得出远门时应该留备份。' });
  t.after(() => f.database.close());
  const original = await analyze(f, async call => stateJudgmentFixture(call, () => ({ row: { scope: '出远门' } })));
  const next = add(f, { suffix: '2', stateFamily: 'belief', targetSpec: roleTargets.belief, targetLabel: '出门留备份',
    content: '我改主意了，以后短途出门也要留备份。', sourceAt: '2026-07-11T00:00:00Z' });
  const result = await analyze(next, async call => stateJudgmentFixture(call, task => {
    const matchRef = task.candidateIds[0];
    return { matchRef, row: { change: 'widen', scope: '短途及远行' },
      links: [{ from: task.memoryIds[0], to: matchRef, relation: 'broadens', overlap: 'partial' }] };
  }));
  assert.equal(result.proposal?.action, 'supersede');
  assert.equal(result.proposal.review_state, 'pending');
  assert.equal(f.repository.getMemory(result.proposal.resultMemoryId).status, 'active');
  assert.equal(f.repository.getMemory(original.proposal.resultMemoryId).status, 'superseded');
});

test('an opposite preference in a narrower context leaves the preference root active after withdrawal', async t => {
  const f = setupRequest({ targetLabel: '咖啡', content: '我喜欢喝咖啡。' });
  t.after(() => f.database.close());
  const original = await analyze(f, async call => stateJudgmentFixture(call));
  const person = f.repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'lin', displayName: '小林' }).entity;
  const content = '只有陪小林的时候我不爱喝咖啡。';
  const start = content.indexOf('小林');
  const next = add(f, { suffix: '2', targetLabel: '咖啡', content,
    personSpans: [{ start_utf16: start, end_utf16: start + 2, entity_id: person.id }],
    sourceAt: '2026-07-11T00:00:00Z' });
  const result = await analyze(next, async call => stateJudgmentFixture(call, (task, input) => {
    const matchRef = task.candidateIds[0];
    const evidence = input.memories.find(item => task.memoryIds.includes(item.id));
    const [, reference] = evidence.content.match(/⟦(P\d+)⟧/u);
    return { matchRef, row: { stance: 'deny', change: 'narrow', scope: `陪${reference}的时候`, scopeKind: 'context_only' },
      links: [{ from: task.memoryIds[0], to: matchRef, relation: 'narrows', overlap: 'partial' }] };
  }));
  assert.equal(result.proposal?.action, 'add_scoped_exception');
  const exception = f.repository.getMemory(result.proposal.resultMemoryId);
  assert.equal(exception.status, 'active');
  assert.equal(readReportedStateDraft(exception).preferenceClaim.scope.contextPersonSpans?.[0].entity_id, person.id);
  const followup = add(f, { suffix: '3', targetLabel: '咖啡', content: '我今天又聊到咖啡了。', sourceAt: '2026-07-12T00:00:00Z' });
  let modelInput;
  await analyze(followup, async call => stateJudgmentFixture(call, (_task, input) => {
    modelInput = input;
    return { observations: [] };
  }));
  const scope = modelInput?.candidates.find(item => item.anchor.preferenceClaim?.scope.kind === 'context_only')?.anchor.preferenceClaim.scope;
  assert.match(scope?.context, /陪⟦P\d+⟧的时候/u);
  assert.ok(!JSON.stringify(modelInput).includes(person.id));
  resolveReportedStateProposal(f.repository, { agentId, proposalId: result.proposal.id, action: 'dismiss' });
  assert.equal(f.repository.getMemory(exception.id).status, 'deleted');
  assert.equal(f.repository.getMemory(original.proposal.resultMemoryId).status, 'active');
});

test('a narrower disposition exception preserves the broad disposition', async t => {
  const targetLabel = '主动招呼新同事';
  const f = setupRequest({ stateFamily: 'disposition', targetLabel, content: '不论在哪个团队，我都会主动招呼新同事。' });
  t.after(() => f.database.close());
  const original = await judgeOne(f, () => ({ row: {} }));
  const root = original.proposal.resultMemoryId;
  const next = add(f, { stateFamily: 'disposition', suffix: '2', targetLabel,
    content: '只有在值夜班的时候，我一般不会主动招呼新同事。', sourceAt: '2026-07-11T00:00:00Z' });
  const result = await judgeOne(next, task => matchCurrent(task, {
    stance: 'deny', change: 'narrow', scope: '值夜班', pattern: 'repeated_single_context',
  }, 'partial', 'narrows'));
  assert.equal(result.proposal?.action, 'add_scoped_exception', result.reason);
  const exception = f.repository.getMemory(result.proposal.resultMemoryId);
  assert.equal(result.proposal.review_state, 'pending');
  assert.equal(exception.status, 'active');
  assert.equal(f.repository.getMemory(root).status, 'active');
  resolveReportedStateProposal(f.repository, { agentId, proposalId: result.proposal.id, action: 'dismiss' });
  assert.equal(f.repository.getMemory(exception.id).status, 'deleted');
  assert.equal(f.repository.getMemory(root).status, 'active');
});

test('two preference subcategory exceptions keep independent keys under the same root', async t => {
  const content = '我喜欢喝咖啡。';
  const f = setupRequest({ targetLabel: '咖啡', content });
  t.after(() => f.database.close());
  const original = await judgeOne(f, () => ({ row: {} }));
  const root = f.repository.getMemory(original.proposal.resultMemoryId);
  const exceptions = [];
  for (const [index, scope] of ['冰美式', '冷萃'].entries()) {
    const next = add(f, { suffix: String(index + 2), targetLabel: '咖啡',
      content: '咖啡里我不喜欢喝' + scope + '。', sourceAt: '2026-07-1' + (index + 1) + 'T00:00:00Z' });
    const result = await analyze(next, async call => stateJudgmentFixture(call, (task, data) => {
      const matchRef = data.candidates.find(item => item.current?.content === root.content)?.id;
      assert.ok(task.candidateIds.includes(matchRef));
      return { matchRef, row: { stance: 'deny', change: 'narrow', scope, scopeKind: 'subcategory' },
        links: [{ from: task.memoryIds[0], to: matchRef, relation: 'narrows', overlap: 'partial' }] };
    }));
    assert.equal(result.proposal?.action, 'add_scoped_exception');
    const exception = f.repository.getMemory(result.proposal.resultMemoryId);
    assert.equal(readReportedStateDraft(exception).preferenceClaim.scope.label, scope);
    exceptions.push({ exception, proposal: result.proposal });
  }
  assert.notEqual(exceptions[0].exception.state_scope_key, exceptions[1].exception.state_scope_key);
  assert.ok(exceptions.every(({ exception }) => f.repository.getMemory(exception.id).status === 'active'));
  resolveReportedStateProposal(f.repository, { agentId, proposalId: exceptions[0].proposal.id, action: 'dismiss' });
  assert.equal(f.repository.getMemory(exceptions[0].exception.id).status, 'deleted');
  assert.equal(f.repository.getMemory(exceptions[1].exception.id).status, 'active');
  assert.equal(f.repository.getMemory(root.id).status, 'active');
});

test('conflict-free requests across batch_ids merge by lane, deduplicate shared pools, and batch draft embeddings', async t => {
  const userSpeaker = { speakerIdentity: { actorRole: 'user', actorKey: 'user' } };
  const zhouSpeaker = { speakerIdentity: { actorRole: 'other', actorKey: 'zhou' } };
  const b1Goal = setupRequest({ batchId: 'B1', suffix: '1', stateFamily: 'goal', targetLabel: '完成春季画展',
    content: '我计划完成春季画展，也习惯周末去画室。', sourceAt: '2026-07-10T10:00:00Z', sourceMetadata: userSpeaker });
  t.after(() => b1Goal.database.close());
  const { repository } = b1Goal;
  repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '小林' });
  repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'zhou', displayName: '小周' });
  repository.upsertMemoryRole({ agentId, memoryId: b1Goal.memory.id, role: 'participant', actorRole: 'other', actorKey: 'zhou' });
  const b2Habit = add(b1Goal, { batchId: 'B2', suffix: '2', stateFamily: 'habit', targetLabel: '周末去画室',
    sharedEvidence: b1Goal });
  const b3Condition = add(b1Goal, { batchId: 'B3', suffix: '3', stateFamily: 'condition',
    subjectRole: 'other', subjectKey: 'zhou', targetLabel: '手腕酸痛', content: '我最近手腕酸痛，画画要歇着来。',
    sourceAt: '2026-07-10T11:00:00Z', sourceMetadata: zhouSpeaker, requestMetadata: { subjectName: '小周' },
    additionalEvidence: [{ memory: b1Goal.memory, source: b1Goal.source }] });
  const b1Pref = add(b1Goal, { batchId: 'B1', suffix: '4', stateFamily: 'preference', targetLabel: '冷萃咖啡',
    content: '我一直很喜欢冷萃咖啡。', sourceAt: '2026-07-10T10:05:00Z', sourceMetadata: userSpeaker });
  const b2Pref = add(b1Goal, { batchId: 'B2', suffix: '5', stateFamily: 'preference',
    subjectRole: 'other', subjectKey: 'zhou', targetLabel: '乌龙茶', content: '我平时最喜欢喝乌龙茶。',
    sourceAt: '2026-07-10T10:10:00Z', sourceMetadata: zhouSpeaker, requestMetadata: { subjectName: '小周' } });
  const embedBatches = [];
  const embeddingProvider = Object.assign(async () => assert.fail('Use embedMany for cross-batch drafts.'), {
    model: 'cross-batch-embed', dimensions: 2,
    async embedMany(texts) {
      embedBatches.push(texts);
      return { model: 'cross-batch-embed', vectors: texts.map(() => [1, 0]) };
    },
  });
  for (const fixture of [b1Goal, b2Habit, b3Condition, b1Pref, b2Pref]) seedComparisonStates(fixture, 7, embeddingProvider.model);
  const calls = [];
  const result = await processPendingStateAnalysisRequests({ repository, agentId, embeddingProvider, generator: async call => {
    const input = JSON.parse(call.input);
    calls.push({ lane: call.stateFamily, taskCount: input.tasks.length, input, tasks: call.stateAnalysisTasks });
    return stateJudgmentFixture(call, task => {
      if (task.family === 'condition') {
        const own = task.memoryIds.find(id => {
          const memory = input.memories.find(m => m.id === id);
          const text = memory?.content || input.sourceRecords.find(s => s.id === memory?.contentSourceId)?.content || '';
          return text.includes('手腕酸痛');
        });
        return { observations: [{ memoryId: own, sourceIds: [], verdict: 'assertion', targetMatch: 'exact', subjectMatch: 'same',
          basis: 'self_report', stance: 'affirm', time: 'current', change: 'none', value: '手腕酸痛', scope: '',
          confidence: 0.96, reason: '小周本人陈述。', conditionKind: 'health', effect: 'constrains' }] };
      }
      return {};
    });
  } });
  assert.equal(calls.length, 2);
  const general = calls.find(item => item.lane === 'general');
  const pref = calls.find(item => item.lane === 'preference');
  assert.equal(general.taskCount, 3);
  assert.equal(pref.taskCount, 2);
  assert.equal(general.input.sourceRecords.length, 2);
  assert.equal(general.input.memories.length, 3);
  const byGeneralReq = new Map(general.tasks.map(({ taskId, stateAnalysisRequestId }) =>
    [stateAnalysisRequestId, general.input.tasks.find(item => item.taskId === taskId)]));
  assert.deepEqual(byGeneralReq.get(b1Goal.request.id).memoryIds, byGeneralReq.get(b2Habit.request.id).memoryIds);
  assert.deepEqual(byGeneralReq.get(b1Goal.request.id).sourceIds, byGeneralReq.get(b2Habit.request.id).sourceIds);
  assert.ok(byGeneralReq.get(b3Condition.request.id).sourceIds.includes(byGeneralReq.get(b1Goal.request.id).sourceIds[0]));
  assert.equal(Object.keys(general.input.people).length, 2);
  assert.deepEqual(embedBatches.map(batch => batch.length), [5]);
  assert.equal(result.results.length, 5);
  for (const item of result.results) {
    assert.equal(item.request.status, 'completed');
    assert.ok(item.proposal, item.reason);
    assert.equal(repository.listStateAnalysisRuns(agentId, { analysisRequestId: item.request.id }).length, 1);
  }
});

test('same-subject cross-batch goal and multi-item identity evolutions merge in chronological order', async t => {
  const b1Goal = setupRequest({ batchId: 'B1', suffix: '1', stateFamily: 'goal', targetLabel: '交初稿',
    content: '我接下了初稿，周五前交。', sourceAt: '2026-07-10T10:00:00Z' });
  t.after(() => b1Goal.database.close());
  const { repository } = b1Goal;
  seedComparisonStates(b1Goal, 1);
  const b2Goal = add(b1Goal, { batchId: 'B2', suffix: '2', stateFamily: 'goal', targetLabel: '取消初稿',
    content: '初稿不用交了，我取消了。', sourceAt: '2026-07-10T12:00:00Z' });
  const aliasSpec = { identityField: 'alias', fieldCardinality: 'multi_item' };
  const b1Alias = add(b1Goal, { batchId: 'B1', suffix: '3', stateFamily: 'identity', targetSpec: aliasSpec,
    targetLabel: '称呼', content: '家里叫我甲，画室叫我乙。', sourceAt: '2026-07-10T10:00:00Z' });
  const b2Alias = add(b1Goal, { batchId: 'B2', suffix: '4', stateFamily: 'identity', targetSpec: aliasSpec,
    targetLabel: '称呼', content: '画室现在改叫我丙，不再用乙了。', sourceAt: '2026-07-10T12:00:00Z' });
  const value = (val, scope, change = 'add', priorValueRef = '') => ({ value: val, scope, stance: 'affirm', sourceIds: [], change, priorValueRef });
  const calls = [];
  const result = await processPendingStateAnalysisRequests({ repository, agentId, generator: async call => {
    const input = JSON.parse(call.input);
    calls.push({ lane: call.stateFamily, taskCount: input.tasks.length });
    if (call.stateFamily === 'general') {
      assert.equal(input.tasks.length, 2);
      assert.deepEqual(input.tasks[0].candidateIds, input.tasks[1].candidateIds);
      assert.equal(input.candidates.length, 1);
      assert.deepEqual(input.tasks[0].earlierTaskIds, []);
      assert.deepEqual(input.tasks[1].earlierTaskIds, ['t1']);
      return stateJudgmentFixture(call, (task, _data, index) => index === 0
        ? { row: { intent: 'commitment' } }
        : { matchRef: 't1', row: { stance: 'deny', phase: 'cancelled', change: 'cancel', intent: 'commitment' },
          links: [{ from: task.memoryIds[0], to: 't1', relation: 'replaces', overlap: 'exact' }] });
    }
    assert.equal(call.stateFamily, 'identity');
    assert.equal(input.tasks.length, 2);
    assert.deepEqual(input.tasks[1].earlierTaskIds, ['t1']);
    return stateJudgmentFixture(call, (task, _data, index) => index === 0
      ? { row: { value: '', values: [value('甲', '家里'), value('乙', '画室')] } }
      : { matchRef: 't1', row: { value: '', change: 'update', values: [value('丙', '画室', 'replace', 't1.v2')] },
        links: [{ from: task.memoryIds[0], to: 't1', relation: 'replaces', overlap: 'partial' }] });
  } });
  assert.deepEqual(calls.map(c => [c.lane, c.taskCount]).sort(), [['general', 2], ['identity', 2]]);
  const byId = new Map(result.results.map(item => [item.request.id, item]));
  assert.equal(byId.get(b1Goal.request.id).proposal.action, 'create');
  assert.equal(byId.get(b2Goal.request.id).proposal.action, 'cancel');
  assert.equal(repository.getMemory(byId.get(b1Goal.request.id).proposal.resultMemoryId).state_phase, 'cancelled');
  const updatedAlias = repository.getMemory(byId.get(b2Alias.request.id).proposal.resultMemoryId);
  assert.deepEqual(readReportedStateDraft(updatedAlias).identityClaim.values.map(item => item.valueText), ['甲', '丙']);
  resolveReportedStateProposal(repository, { agentId, proposalId: byId.get(b2Alias.request.id).proposal.id, action: 'dismiss' });
  const originalAlias = repository.getMemory(byId.get(b1Alias.request.id).proposal.resultMemoryId);
  assert.equal(originalAlias.status, 'active');
  assert.deepEqual(readReportedStateDraft(originalAlias).identityClaim.values.map(item => item.valueText), ['甲', '乙']);
});

test('cross-batch evidence-only predecessors bind third-party reports and form inferred preferences in one batch', async t => {
  const b1Report = setupRequest({ batchId: 'B1', suffix: '1', stateFamily: 'condition', targetLabel: '偏头痛',
    content: '小周说用户最近经常偏头痛。', sourceAt: '2026-07-10T10:00:00Z', hasSpeakerRole: false,
    sourceMetadata: { speakerIdentity: { actorRole: 'other', actorKey: 'zhou' } } });
  t.after(() => b1Report.database.close());
  const { repository } = b1Report;
  const b2Self = add(b1Report, { batchId: 'B2', suffix: '2', stateFamily: 'condition', targetLabel: '偏头痛',
    content: '我自己确实一直偏头痛，影响工作。', sourceAt: '2026-07-10T12:00:00Z',
    sourceMetadata: { speakerIdentity: { actorRole: 'user', actorKey: 'user' } } });
  const b1Choice = add(b1Report, { batchId: 'B1', suffix: '3', stateFamily: 'preference', representationLayer: 'inferred',
    evidenceMode: 'observed', targetLabel: '手冲耶加雪菲', content: '午饭后我特意选了手冲耶加雪菲。',
    sourceAt: '2026-07-10T10:30:00Z', sourceMetadata: { eventMetadata: { host: { sessionId: 'lunch-ctx' } } } });
  const b2Choice = add(b1Report, { batchId: 'B2', suffix: '4', stateFamily: 'preference', representationLayer: 'inferred',
    evidenceMode: 'observed', targetLabel: '手冲耶加雪菲', content: '晚饭后我又主动挑了手冲耶加雪菲。',
    sourceAt: '2026-07-10T18:30:00Z', sourceMetadata: { eventMetadata: { host: { sessionId: 'dinner-ctx' } } } });
  const calls = [];
  const result = await processPendingStateAnalysisRequests({ repository, agentId, generator: async call => {
    const input = JSON.parse(call.input);
    calls.push([call.stateFamily, input.tasks.length]);
    if (call.stateFamily === 'general') {
      assert.deepEqual(input.tasks[1].earlierTaskIds, ['t1']);
      return stateJudgmentFixture(call, (_task, _data, index) => index === 0
        ? { row: { verdict: 'evidence', basis: 'report' } }
        : { matchRef: 't1', row: { verdict: 'assertion', basis: 'self_report' } });
    }
    assert.equal(call.stateFamily, 'preference');
    assert.deepEqual(input.tasks[1].earlierTaskIds, ['t1']);
    const firstMemoryId = input.tasks[0].memoryIds[0];
    return stateJudgmentFixture(call, (task, _data, index) => index === 0
      ? { row: { verdict: 'evidence', basis: 'observation', signal: 'active_choice' } }
      : { matchRef: 't1', row: { verdict: 'evidence', basis: 'observation', signal: 'active_choice' },
        formation: [{ level: 'selection_tendency', supportIds: [firstMemoryId, task.memoryIds[0]],
          oppositionIds: [], reason: '午晚餐两个独立情境均主动选择。' }] });
  } });
  assert.deepEqual(calls.sort(), [['general', 2], ['preference', 2]]);
  const byId = new Map(result.results.map(item => [item.request.id, item]));
  const reportResult = byId.get(b1Report.request.id);
  const selfResult = byId.get(b2Self.request.id);
  assert.equal(reportResult.request.status, 'completed');
  assert.equal(reportResult.proposal, null);
  assert.equal(selfResult.proposal?.action, 'create', selfResult.reason);
  assert.equal(selfResult.request.canonical_key, reportResult.request.canonical_key);
  const prefFirst = byId.get(b1Choice.request.id);
  const prefSecond = byId.get(b2Choice.request.id);
  assert.equal(prefFirst.request.status, 'completed');
  assert.equal(prefSecond.request.status, 'completed');
  assert.equal(prefSecond.request.canonical_key, prefFirst.request.canonical_key);
  assert.equal(prefSecond.preferenceProposal?.proposed_level, 'selection_tendency');
  assert.equal(prefSecond.preferenceProposal?.metrics.distinctSupportContexts, 2);
});

test('cross-batch preference layer switches refresh candidates and fixed-target requests stay isolated', async t => {
  // Part A: preference reported -> inferred cross-layer boundary with sibling reported across batch_id.
  const b1Reported = setupRequest({ batchId: 'B1', suffix: '1', stateFamily: 'preference', representationLayer: 'reported',
    evidenceMode: 'explicit', targetLabel: '黑芝麻拿铁', content: '我特别喜欢黑芝麻拿铁。', sourceAt: '2026-07-10T10:00:00Z' });
  t.after(() => b1Reported.database.close());
  const b2OtherReported = add(b1Reported, { batchId: 'B2', suffix: '2', stateFamily: 'preference', representationLayer: 'reported',
    evidenceMode: 'explicit', subjectRole: 'other', subjectKey: 'zhou', targetLabel: '抹茶拿铁',
    content: '我平时很喜欢抹茶拿铁。', sourceAt: '2026-07-10T11:00:00Z',
    sourceMetadata: { speakerIdentity: { actorRole: 'other', actorKey: 'zhou' } }, requestMetadata: { subjectName: '小周' } });
  const b2Inferred = add(b1Reported, { batchId: 'B2', suffix: '3', stateFamily: 'preference', representationLayer: 'inferred',
    evidenceMode: 'observed', targetLabel: '黑芝麻拿铁', content: '今天下午我又点了黑芝麻拿铁。', sourceAt: '2026-07-10T12:00:00Z' });
  const prefCalls = [];
  const layerRun = await processPendingStateAnalysisRequests({ repository: b1Reported.repository, agentId,
    firstStageBatchOptions: { concurrency: 1 },
    generator: async call => {
      const input = JSON.parse(call.input);
      prefCalls.push(input.tasks.map(task => ({ id: call.stateAnalysisTasks.find(t => t.taskId === task.taskId).stateAnalysisRequestId,
        layer: task.representationLayer, candidateCount: task.candidateIds.length, earlierTaskIds: task.earlierTaskIds })));
      return stateJudgmentFixture(call, task => task.representationLayer === 'inferred'
        ? { matchRef: task.candidateIds[0], row: { verdict: 'evidence', basis: 'observation', signal: 'active_choice' } }
        : {});
    } });
  assert.equal(prefCalls.length, 2);
  assert.deepEqual(new Set(prefCalls[0].map(t => t.id)), new Set([b1Reported.request.id, b2OtherReported.request.id]));
  assert.equal(prefCalls[1].length, 1);
  assert.equal(prefCalls[1][0].id, b2Inferred.request.id);
  assert.equal(prefCalls[1][0].candidateCount, 1);
  assert.deepEqual(prefCalls[1][0].earlierTaskIds, []);
  const layerById = new Map(layerRun.results.map(item => [item.request.id, item]));
  assert.equal(layerById.get(b2Inferred.request.id).request.canonical_key, layerById.get(b1Reported.request.id).request.canonical_key);

  // Part B1: stateJudgmentRecovery shares preference/inferred batch without receiving earlierTaskIds.
  const b1OrdinaryPref = setupRequest({ batchId: 'B1', suffix: '1', stateFamily: 'preference', representationLayer: 'inferred',
    evidenceMode: 'observed', targetLabel: '冰美式', content: '上午我选了冰美式。', sourceAt: '2026-07-10T10:00:00Z' });
  t.after(() => b1OrdinaryPref.database.close());
  const recoveryPref = add(b1OrdinaryPref, { batchId: 'preference-recheck-B2', suffix: '2', stateFamily: 'preference',
    representationLayer: 'inferred', evidenceMode: 'inferred', targetLabel: '手冲咖啡', content: '下午我又喝了手冲咖啡。',
    sourceAt: '2026-07-10T12:00:00Z',
    requestMetadata: { stateJudgmentRecovery: { world: { reality: 'real', worldId: 'primary', worldFrame: 'unknown' } } } });
  let recoveryCalls = 0;
  const recoveryRun = await processPendingStateAnalysisRequests({ repository: b1OrdinaryPref.repository, agentId, generator: async call => {
    recoveryCalls++;
    const input = JSON.parse(call.input);
    assert.equal(input.tasks.length, 2);
    assert.deepEqual(input.tasks[1].earlierTaskIds, []);
    return stateJudgmentFixture(call, (_task, _data, index) => index === 0
      ? { row: { verdict: 'evidence', basis: 'observation', signal: 'active_choice' } }
      : { matchRef: 't1', row: { verdict: 'evidence', basis: 'observation', signal: 'active_choice' } });
  } });
  assert.equal(recoveryCalls, 1);
  const recoveryById = new Map(recoveryRun.results.map(item => [item.request.id, item]));
  assert.equal(recoveryById.get(recoveryPref.request.id).request.canonical_key, recoveryPref.request.canonical_key);
  assert.notEqual(recoveryById.get(recoveryPref.request.id).request.canonical_key, recoveryById.get(b1OrdinaryPref.request.id).request.canonical_key);

  // Part B2: eventGoalEvidence never binds an earlier unrelated goal via t1.
  const unrelatedFixture = await setupEventGoal(t);
  unrelatedFixture.bind();
  const [followUpUnrelated] = unrelatedFixture.followUps();
  const unrelatedGoal = add(unrelatedFixture, { batchId: 'B1-unrelated', suffix: '2', stateFamily: 'goal',
    targetLabel: '买新画框', content: '我打算周末买新画框。', sourceAt: '2026-07-12T10:00:00Z',
    sourceMetadata: { speakerIdentity: unrelatedFixture.speakerIdentity } });
  let unrelatedCalls = 0;
  const unrelatedRun = await processPendingStateAnalysisRequests({ repository: unrelatedFixture.repository, agentId, generator: async call => {
    unrelatedCalls++;
    const input = JSON.parse(call.input);
    const byReq = new Map(call.stateAnalysisTasks.map(({ taskId, stateAnalysisRequestId }) =>
      [stateAnalysisRequestId, input.tasks.find(item => item.taskId === taskId)]));
    const followUpTask = byReq.get(followUpUnrelated.id);
    assert.deepEqual(followUpTask.earlierTaskIds, []);
    assert.equal(followUpTask.candidateIds.length, 1);
    return stateJudgmentFixture(call, task => task.taskId === followUpTask.taskId
      ? { matchRef: 't1', row: { intent: 'commitment', phase: 'completed', change: 'complete', time: 'past' },
        links: [{ from: task.memoryIds[0], to: 't1', relation: 'replaces', overlap: 'exact' }] }
      : { row: { intent: 'plan' } });
  } });
  assert.equal(unrelatedCalls, 1);
  const unrelatedById = new Map(unrelatedRun.results.map(item => [item.request.id, item]));
  const createdUnrelated = unrelatedFixture.repository.getMemory(unrelatedById.get(unrelatedGoal.request.id).proposal.resultMemoryId);
  assert.equal(createdUnrelated.status, 'active');
  assert.equal(createdUnrelated.state_phase, 'active');
  assert.equal(unrelatedFixture.repository.getMemory(unrelatedFixture.goal.id).state_phase, 'active');
  assert.equal(unrelatedById.get(followUpUnrelated.id).proposal, null);
  assert.equal(unrelatedById.get(followUpUnrelated.id).reason, 'model-target-reference-unbound');

  // Part B3: if an earlier ordinary goal closes G0 in the same batch, eventGoalEvidence defers via STATE_ANALYSIS_INPUT_CHANGED and cancels on refresh.
  const closingFixture = await setupEventGoal(t);
  closingFixture.bind();
  const [followUpClosing] = closingFixture.followUps();
  const closer = add(closingFixture, { batchId: 'B1-closes-g0', suffix: '2', stateFamily: 'goal',
    targetLabel: closingFixture.goal.title, content: '我上午已经把三张样稿交齐了。', sourceAt: '2026-07-12T10:00:00Z',
    sourceMetadata: { speakerIdentity: closingFixture.speakerIdentity } });
  const closingRun = await processPendingStateAnalysisRequests({ repository: closingFixture.repository, agentId, generator: async call => {
    const input = JSON.parse(call.input);
    const byReq = new Map(call.stateAnalysisTasks.map(({ taskId, stateAnalysisRequestId }) =>
      [stateAnalysisRequestId, input.tasks.find(item => item.taskId === taskId)]));
    assert.deepEqual(byReq.get(followUpClosing.id).earlierTaskIds, []);
    return stateJudgmentFixture(call, task => matchCurrent(task, { intent: 'commitment', phase: 'completed', change: 'complete', time: 'past' }));
  } });
  const closingById = new Map(closingRun.results.map(item => [item.request.id, item]));
  assert.equal(closingById.get(closer.request.id).proposal?.action, 'complete');
  assert.equal(closingFixture.repository.getMemory(closingFixture.goal.id).state_phase, 'completed');
  assert.equal(closingById.get(followUpClosing.id).status, 'deferred');
  assert.equal(closingById.get(followUpClosing.id).reason, 'STATE_ANALYSIS_INPUT_CHANGED');
  assert.equal(closingFixture.repository.getStateAnalysisRequest(agentId, followUpClosing.id).status, 'pending');
  const refreshed = await processPendingStateAnalysisRequests({ repository: closingFixture.repository, agentId,
    generator: async () => assert.fail('Cancelled event-goal must not contact the model after refresh.') });
  assert.equal(refreshed.results[0].reason, 'event-goal-no-longer-open');
  assert.equal(closingFixture.repository.getStateAnalysisRequest(agentId, followUpClosing.id).status, 'cancelled');
});

test('cross-batch stale candidate reference defers instead of overwriting an earlier task state version', async t => {
  const initial = setupRequest({ batchId: 'B0', suffix: '1', stateFamily: 'goal', targetLabel: '完成设计稿',
    content: '我计划本周完成设计稿。', sourceAt: '2026-07-10T08:00:00Z' });
  t.after(() => initial.database.close());
  const { repository } = initial;
  const created = await judgeOne(initial, () => ({ row: { intent: 'plan' } }));
  const g0Id = created.proposal.resultMemoryId;
  const b1Update = add(initial, { batchId: 'B1', suffix: '2', stateFamily: 'goal', targetLabel: '完成设计稿并配图',
    content: '我把计划改成完成设计稿并补齐配图。', sourceAt: '2026-07-10T10:00:00Z' });
  const b2Later = add(initial, { batchId: 'B2', suffix: '3', stateFamily: 'goal', targetLabel: '取消设计稿',
    content: '项目暂停，我先取消设计稿计划。', sourceAt: '2026-07-10T12:00:00Z' });
  let firstCallCount = 0;
  const firstRun = await processPendingStateAnalysisRequests({ repository, agentId, generator: async call => {
    firstCallCount++;
    const input = JSON.parse(call.input);
    assert.equal(input.tasks.length, 2);
    const staleRef = input.tasks[1].candidateIds[0];
    assert.equal(staleRef, input.tasks[0].candidateIds[0]);
    return stateJudgmentFixture(call, (task, _data, index) => index === 0
      ? { matchRef: staleRef, row: { intent: 'plan', change: 'update', value: '完成设计稿并补齐配图' },
        links: [{ from: task.memoryIds[0], to: staleRef, relation: 'replaces', overlap: 'exact' }] }
      : { matchRef: staleRef, row: { intent: 'plan', stance: 'deny', phase: 'cancelled', change: 'cancel' },
        links: [{ from: task.memoryIds[0], to: staleRef, relation: 'replaces', overlap: 'exact' }] });
  } });
  assert.equal(firstCallCount, 1);
  const byId = new Map(firstRun.results.map(item => [item.request.id, item]));
  assert.equal(byId.get(b1Update.request.id).proposal?.action, 'supersede');
  const g1Id = byId.get(b1Update.request.id).proposal.resultMemoryId;
  assert.notEqual(g1Id, g0Id);
  assert.equal(repository.getMemory(g1Id).status, 'active');
  assert.equal(repository.getMemory(g1Id).state_phase, 'active');
  assert.equal(byId.get(b2Later.request.id).status, 'deferred');
  assert.equal(byId.get(b2Later.request.id).reason, 'STATE_ANALYSIS_INPUT_CHANGED');
  assert.equal(repository.getStateAnalysisRequest(agentId, b2Later.request.id).status, 'pending');
  const secondRun = await processPendingStateAnalysisRequests({ repository, agentId, generator: async call => {
    const input = JSON.parse(call.input);
    assert.equal(input.tasks.length, 1);
    assert.ok(input.candidates.some(c => c.anchor.content.includes('补齐配图') || c.current?.content?.includes('补齐配图')));
    return stateJudgmentFixture(call, task => ({
      matchRef: task.candidateIds[0],
      row: { intent: 'plan', stance: 'deny', phase: 'cancelled', change: 'cancel' },
      links: [{ from: task.memoryIds[0], to: task.candidateIds[0], relation: 'replaces', overlap: 'exact' }],
    }));
  } });
  assert.equal(secondRun.results[0].proposal?.action, 'cancel');
  assert.equal(repository.getMemory(g1Id).state_phase, 'cancelled');
});

test('cross-batch budget splits preserve global chronological order and isolate single-task failures by lane', async t => {
  // Part A: budget split across 3 batch_ids keeps global time order and refreshes successors.
  const b1Goal = setupRequest({ batchId: 'B1', suffix: '1', stateFamily: 'goal', targetLabel: '提交方案',
    content: '我计划明天提交方案。', sourceAt: '2026-07-10T10:00:00Z' });
  t.after(() => b1Goal.database.close());
  const b1Habit = add(b1Goal, { batchId: 'B1', suffix: '2', stateFamily: 'habit', targetLabel: '晨跑',
    content: '我每天早上都去晨跑。', sourceAt: '2026-07-10T10:05:00Z' });
  const b2Condition = add(b1Goal, { batchId: 'B2', suffix: '3', stateFamily: 'condition', targetLabel: '加班赶工',
    content: '这周一直在加班赶工。', sourceAt: '2026-07-10T11:00:00Z' });
  const b3GoalCancel = add(b1Goal, { batchId: 'B3', suffix: '4', stateFamily: 'goal', targetLabel: '取消提交方案',
    content: '方案延期，我先取消提交安排。', sourceAt: '2026-07-10T12:00:00Z' });
  const b3OtherHabit = add(b1Goal, { batchId: 'B3', suffix: '5', stateFamily: 'habit', subjectRole: 'other', subjectKey: 'zhou',
    targetLabel: '晚间散步', content: '我晚上习惯出去散步。', sourceAt: '2026-07-10T12:05:00Z',
    sourceMetadata: { speakerIdentity: { actorRole: 'other', actorKey: 'zhou' } }, requestMetadata: { subjectName: '小周' } });
  const physicalGroups = [];
  const budgetGenerator = Object.assign(async call => {
    const ids = call.stateAnalysisTasks.map(item => item.stateAnalysisRequestId);
    physicalGroups.push(ids);
    return stateJudgmentFixture(call, (task, _data, index) => {
      if (ids[index] === b3GoalCancel.request.id) {
        assert.ok(task.candidateIds[0], 'Refreshed successor must see B1 committed goal as a candidate.');
        return { matchRef: task.candidateIds[0], row: { stance: 'deny', phase: 'cancelled', change: 'cancel' },
          links: [{ from: task.memoryIds[0], to: task.candidateIds[0], relation: 'replaces', overlap: 'exact' }] };
      }
      return {};
    });
  }, { measureInputTokens: call => call.stateAnalysisTasks.length <= 2 ? 4000 : 20_000 });
  const splitRun = await processPendingStateAnalysisRequests({ repository: b1Goal.repository, agentId, generator: budgetGenerator });
  assert.deepEqual(physicalGroups, [
    [b1Goal.request.id, b1Habit.request.id],
    [b2Condition.request.id, b3GoalCancel.request.id],
    [b3OtherHabit.request.id],
  ]);
  assert.equal(splitRun.status, 'completed');
  const splitById = new Map(splitRun.results.map(item => [item.request.id, item]));
  assert.equal(splitById.get(b3GoalCancel.request.id).proposal?.action, 'cancel');
  assert.equal(b1Goal.repository.getMemory(splitById.get(b1Goal.request.id).proposal.resultMemoryId).state_phase, 'cancelled');

  // Part B: failure on B1/L1 blocks only B2/L1 (waiting-for-predecessor without attempt cost) while B2/L2 completes immediately.
  const b1Lane1 = setupRequest({ batchId: 'B1', suffix: '1', stateFamily: 'goal', targetLabel: '交初稿',
    content: '我接下了初稿任务。', sourceAt: '2026-07-10T10:00:00Z' });
  t.after(() => b1Lane1.database.close());
  const b2Lane1 = add(b1Lane1, { batchId: 'B2', suffix: '2', stateFamily: 'goal', targetLabel: '取消初稿',
    content: '初稿取消，不用交了。', sourceAt: '2026-07-10T12:00:00Z' });
  const b2Lane2 = add(b1Lane1, { batchId: 'B2', suffix: '3', stateFamily: 'habit', targetLabel: '睡前读书',
    content: '我习惯睡前读半小时书。', sourceAt: '2026-07-10T12:05:00Z' });
  const callLog = [];
  let failedOnce = false;
  const faultRun = await processPendingStateAnalysisRequests({ repository: b1Lane1.repository, agentId, generator: async call => {
    const ids = call.stateAnalysisTasks.map(item => item.stateAnalysisRequestId);
    callLog.push(ids);
    return stateJudgmentFixture(call, (task, _data, index) => {
      const id = ids[index];
      if (id === b1Lane1.request.id && !failedOnce) {
        failedOnce = true;
        return null;
      }
      if (id === b2Lane1.request.id) {
        const matchRef = task.earlierTaskIds[0] || task.candidateIds[0];
        return { matchRef, row: { stance: 'deny', phase: 'cancelled', change: 'cancel' },
          links: [{ from: task.memoryIds[0], to: matchRef, relation: 'replaces', overlap: 'exact' }] };
      }
      return {};
    });
  } });
  assert.equal(faultRun.status, 'completed');
  assert.deepEqual(callLog, [
    [b1Lane1.request.id, b2Lane1.request.id, b2Lane2.request.id],
    [b1Lane1.request.id],
    [b2Lane1.request.id],
  ]);
  const faultById = new Map(faultRun.results.map(item => [item.request.id, item]));
  assert.equal(faultById.get(b2Lane2.request.id).automaticRetries, 0);
  assert.equal(faultById.get(b2Lane2.request.id).proposal?.action, 'create');
  assert.equal(faultById.get(b1Lane1.request.id).automaticRetries, 1);
  assert.equal(faultById.get(b1Lane1.request.id).proposal?.action, 'create');
  assert.equal(faultById.get(b2Lane1.request.id).automaticRetries, 0);
  assert.equal(faultById.get(b2Lane1.request.id).proposal?.action, 'cancel');
  assert.equal(b1Lane1.repository.getMemory(faultById.get(b1Lane1.request.id).proposal.resultMemoryId).state_phase, 'cancelled');
  const activeLeases = b1Lane1.database.prepare(
    `SELECT COUNT(*) AS count FROM memory_state_analysis_requests WHERE agent_id = ? AND (lease_owner != '' OR lease_expires_at IS NOT NULL)`
  ).get(agentId).count;
  assert.equal(activeLeases, 0);
});

test('all four state judgment lanes persist slim outputs without reason, family, or derivable defaults', async t => {
  // 1) general lane: goal, habit, capability (omit dependency), disposition (omit pattern), belief — omitting family, matchRef, links, memoryId, sourceIds, scope, reason.
  const goal = setupRequest({ batchId: 'S1', suffix: '1', stateFamily: 'goal', targetLabel: '跑完十公里', content: '我计划这个月跑完十公里。' });
  t.after(() => goal.database.close());
  const habit = add(goal, { batchId: 'S1', suffix: '2', stateFamily: 'habit', targetLabel: '晨跑', content: '我每天早上都会去跑步。' });
  const capability = add(goal, { batchId: 'S1', suffix: '3', stateFamily: 'capability', targetLabel: '独立修车', content: '我自己就能修好自行车。' });
  const disposition = add(goal, { batchId: 'S1', suffix: '4', stateFamily: 'disposition', targetLabel: '先列清单', content: '遇到复杂任务我总是先列清单。' });
  const belief = add(goal, { batchId: 'S1', suffix: '5', stateFamily: 'belief', targetLabel: '早睡有益', content: '我相信早睡对恢复精力最有效。',
    targetSpec: { objectRole: 'world', objectKey: '', objectLabel: '健康' } });

  const generalRun = await processPendingStateAnalysisRequests({
    repository: goal.repository, agentId,
    generator: async call => {
      assertMemoryTaskRequest(call);
      assert.equal(call.stateFamily, 'general');
      assert.ok(call.modelSchema);
      const tasks = JSON.parse(call.input).tasks;
      return {
        model: 'fixture-slim',
        output: {
          results: tasks.map(task => {
            const base = {
              verdict: 'assertion', targetMatch: 'exact', subjectMatch: 'same', basis: 'self_report',
              stance: 'affirm', time: 'current', change: 'none', confidence: 0.95,
            };
            if (task.family === 'goal') return { taskId: task.taskId, observations: [{ ...base, value: '跑完十公里', intent: 'plan', phase: 'active', responsibility: 'subject' }] };
            if (task.family === 'habit') return { taskId: task.taskId, observations: [{ ...base, value: '每天晨跑', pattern: 'habitual', regularity: 'daily', constraint: 'none' }] };
            if (task.family === 'capability') return { taskId: task.taskId, observations: [{ ...base, value: '独立修自行车', proficiency: 'competent', independence: 'independent', pattern: 'stable_claim' }] };
            if (task.family === 'disposition') return { taskId: task.taskId, observations: [{ ...base, value: '先列清单', constraint: 'none' }] };
            return { taskId: task.taskId, observations: [{ ...base, value: '早睡对恢复精力最有效' }] };
          }),
        },
      };
    },
  });
  assert.equal(generalRun.status, 'completed');
  const byId = new Map(generalRun.results.map(item => [item.request.id, item]));
  for (const item of [goal, habit, capability, disposition, belief]) {
    const res = byId.get(item.request.id);
    assert.equal(res.status, 'proposal-pending', `${item.request.state_family}: ${res.reason}`);
    assert.ok(res.proposal?.resultMemoryId);
  }
  const capDraft = readReportedStateDraft(goal.repository.getMemory(byId.get(capability.request.id).proposal.resultMemoryId));
  assert.equal(capDraft.capabilityClaim.dependencyLabel, '');

  // 2) identity lane: single-value (omit values) and multi_item (omit main value & child scope/sourceIds/priorValueRef).
  const idSingle = setupRequest({ stateFamily: 'identity', targetLabel: '职业', content: '我是一名馆员。',
    targetSpec: { identityField: 'occupation', fieldCardinality: 'single' } });
  t.after(() => idSingle.database.close());
  const idSingleRes = await analyze(idSingle, async call => {
    assertMemoryTaskRequest(call);
    assert.ok(call.modelSchema);
    return { model: 'fixture-slim', output: { results: [{ taskId: 't1', observations: [{
      verdict: 'assertion', targetMatch: 'exact', subjectMatch: 'same', basis: 'self_report',
      stance: 'affirm', time: 'current', change: 'none', value: '馆员', confidence: 0.95, sensitivity: 'ordinary',
    }] }] } };
  });
  assert.equal(idSingleRes.status, 'proposal-pending', idSingleRes.reason);
  assert.equal(readReportedStateDraft(idSingle.repository.getMemory(idSingleRes.proposal.resultMemoryId)).identityClaim.valueText, '馆员');

  const idMulti = setupRequest({ stateFamily: 'identity', targetLabel: '语言', content: '我会说中文和日语。',
    targetSpec: { identityField: 'other', fieldCardinality: 'multi_item' } });
  t.after(() => idMulti.database.close());
  const idMultiRes = await analyze(idMulti, async call => {
    assertMemoryTaskRequest(call);
    return { model: 'fixture-slim', output: { results: [{ taskId: 't1', observations: [{
      verdict: 'assertion', targetMatch: 'exact', subjectMatch: 'same', basis: 'self_report',
      stance: 'affirm', time: 'current', change: 'none', confidence: 0.95, sensitivity: 'ordinary',
      values: [
        { value: '中文', stance: 'affirm', change: 'add' },
        { value: '日语', stance: 'affirm', change: 'add' },
      ],
    }] }] } };
  });
  assert.equal(idMultiRes.status, 'proposal-pending', idMultiRes.reason);
  assert.deepEqual(
    readReportedStateDraft(idMulti.repository.getMemory(idMultiRes.proposal.resultMemoryId)).identityClaim.values.map(v => v.valueText),
    ['中文', '日语'],
  );

  // 3) preference lane: explicit assertion omitting signal & formation; behavioral formation omitting oppositionIds & reason.
  const prefExplicit = setupRequest({ stateFamily: 'preference', targetLabel: '抹茶', content: '我很喜欢抹茶。' });
  t.after(() => prefExplicit.database.close());
  const prefExplicitRes = await analyze(prefExplicit, async call => {
    assertMemoryTaskRequest(call);
    return { model: 'fixture-slim', output: { results: [{ taskId: 't1', observations: [{
      verdict: 'assertion', targetMatch: 'exact', subjectMatch: 'same', basis: 'self_report',
      stance: 'affirm', time: 'current', change: 'none', value: '喜欢抹茶', confidence: 0.95, scopeKind: 'exact_object',
    }] }] } };
  });
  assert.equal(prefExplicitRes.status, 'proposal-pending', prefExplicitRes.reason);

  const prefBeh1 = setupRequest({ batchId: 'P1', suffix: '1', stateFamily: 'preference', targetLabel: '手冲咖啡',
    evidenceMode: 'observed', representationLayer: 'inferred', content: '今天在店里主动点了手冲咖啡。',
    sourceAt: '2026-07-01T09:00:00Z' });
  t.after(() => prefBeh1.database.close());
  const prefBeh2 = add(prefBeh1, { batchId: 'P2', suffix: '2', stateFamily: 'preference', targetLabel: '手冲咖啡',
    evidenceMode: 'observed', representationLayer: 'inferred', content: '隔天又主动选了手冲咖啡。',
    sourceAt: '2026-07-03T15:00:00Z' });
  const prefBehRun = await processPendingStateAnalysisRequests({
    repository: prefBeh1.repository, agentId,
    generator: async call => {
      assertMemoryTaskRequest(call);
      const tasks = JSON.parse(call.input).tasks;
      return {
        model: 'fixture-slim',
        output: {
          results: tasks.map((task, idx) => ({
            taskId: task.taskId,
            ...(idx === 1 && task.earlierTaskIds[0] ? { matchRef: task.earlierTaskIds[0] } : {}),
            observations: [{
              verdict: 'evidence', targetMatch: 'exact', subjectMatch: 'same', basis: 'choice',
              stance: 'affirm', time: 'current', change: 'none', value: '主动选手冲咖啡', confidence: 0.9,
              scopeKind: 'exact_object', signal: 'active_choice',
            }],
            ...(idx === 1 ? { formation: [{ level: 'selection_tendency', supportIds: [tasks[0].memoryIds[0], task.memoryIds[0]] }] } : {}),
          })),
        },
      };
    },
  });
  assert.equal(prefBehRun.status, 'completed');
  const formed = prefBehRun.results.find(item => item.request.id === prefBeh2.request.id);
  assert.ok(formed.preferenceProposal?.id);

  // 4) relationship lane: slim output omitting memoryId, sourceIds, scope, reason, matchRef, links.
  const rel = setupRequest({ stateFamily: 'relationship', targetLabel: '信任关系', content: '我很信任小周。',
    targetSpec: { counterpartRole: 'other', counterpartKey: 'zhou', counterpartLabel: '小周', direction: 'holder_to_counterpart' } });
  t.after(() => rel.database.close());
  const relRes = await analyze(rel, async call => {
    assertMemoryTaskRequest(call);
    return { model: 'fixture-slim', output: { results: [{ taskId: 't1', observations: [{
      verdict: 'assertion', targetMatch: 'exact', subjectMatch: 'same', basis: 'self_report',
      stance: 'affirm', time: 'current', change: 'none', value: '信任小周', confidence: 0.95,
      relationType: 'trust', direction: 'holder_to_counterpart', duration: 'ongoing',
    }] }] } };
  });
  assert.equal(relRes.status, 'proposal-pending', relRes.reason);
});

test('state judgment rejects omitted memoryId on multi-memory tasks and omitted sourceIds on multi-source memories', async t => {
  // Multi-memory task omitting observation.memoryId -> rejected.unboundMemory
  const first = setupRequest({ suffix: '1', stateFamily: 'condition', content: '我这周在值夜班。' });
  t.after(() => first.database.close());
  const multiMem = add(first, { suffix: '2', stateFamily: 'condition', content: '排班表确认我这周值夜班。', additionalEvidence: [first] });
  await analyze(multiMem, async () => ({
    model: 'fixture-slim',
    output: { results: [{ taskId: 't1', observations: [{
      verdict: 'assertion', targetMatch: 'exact', subjectMatch: 'same', basis: 'self_report',
      stance: 'affirm', time: 'current', change: 'none', value: '值夜班', confidence: 0.9,
      conditionKind: 'work', effect: 'constrains',
    }] }] },
  }));
  const [memRun] = multiMem.repository.listStateAnalysisRuns(agentId, { analysisRequestId: multiMem.request.id });
  assert.equal(memRun.metadata.judgmentDiagnostics.rejected.unboundMemory, 1);
  assert.equal(memRun.output.observations.length, 0);

  // Multi-source memory omitting observation.sourceIds -> rejected.invalidCitation
  const extra = setupRequest({ suffix: '3', stateFamily: 'condition', content: '第二条夜班确认。' });
  t.after(() => extra.database.close());
  const multiSrc = add(extra, { suffix: '4', stateFamily: 'condition', content: '我这周在值夜班。', additionalEvidence: [extra] });
  multiSrc.repository.linkSource(multiSrc.memory.id, extra.source.id, 'verbatim');
  await analyze(multiSrc, async call => {
    const material = JSON.parse(call.input);
    const twoSourceMem = material.memories.find(memory => memory.sourceIds.length === 2);
    return {
      model: 'fixture-slim',
      output: { results: [{ taskId: 't1', observations: [{
        memoryId: twoSourceMem.id,
        verdict: 'assertion', targetMatch: 'exact', subjectMatch: 'same', basis: 'self_report',
        stance: 'affirm', time: 'current', change: 'none', value: '值夜班', confidence: 0.9,
        conditionKind: 'work', effect: 'constrains',
      }] }] },
    };
  });
  const [srcRun] = multiSrc.repository.listStateAnalysisRuns(agentId, { analysisRequestId: multiSrc.request.id });
  assert.equal(srcRun.metadata.judgmentDiagnostics.rejected.invalidCitation, 1);
  assert.equal(srcRun.output.observations.length, 0);
});

test('all four state judgment lanes send slim modelSchema across zh, mixed, and en with required general family and no reason', async t => {
  const samples = [
    ['zh', '我计划这周整理书架。'],
    ['mixed', '我计划这周整理 bookshelf 和 notes。'],
    ['en', 'I plan to organize my bookshelf this week.'],
  ];
  const lanes = [
    ['general', 'goal', {}],
    ['identity', 'identity', { identityField: 'occupation', fieldCardinality: 'single' }],
    ['preference', 'preference', {}],
    ['relationship', 'relationship', { counterpartRole: 'other', counterpartKey: 'alex', counterpartLabel: 'Alex', direction: 'holder_to_counterpart' }],
  ];
  for (const [expectedLang, content] of samples) {
    for (const [lane, family, targetSpec] of lanes) {
      const f = setupRequest({ stateFamily: family, targetLabel: 'Target', content, targetSpec });
      t.after(() => f.database.close());
      let payload;
      const generator = createOpenAiCompatibleStructuredGenerator({
        connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
        fetchImpl: async (_url, { body }) => {
          payload = JSON.parse(body);
          return Response.json({ choices: [{ message: { content: JSON.stringify({ results: [{ taskId: 't1', ...(lane === 'general' && { family }), observations: [] }] }) } }] });
        },
      });
      await processStateAnalysisRequest({ repository: f.repository, agentId, requestId: f.request.id, generator });
      const contract = modelOutputContract(payload);
      const systemPrompt = payload.messages[0].content;
      assert.doesNotMatch(contract, /\breason\??:/u, `${lane}/${expectedLang} must omit reason`);
      if (lane === 'general') {
        const resultItem = stateJudgmentSchema('general', expectedLang).properties.results.items;
        assert.deepEqual(resultItem.required, ['taskId', 'family', 'observations']);
        assert.deepEqual(Object.keys(resultItem.properties).slice(0, 2), ['taskId', 'family']);
        assert.match(contract, /\btaskId:\s*string\b/u, `general/${expectedLang} must require taskId`);
        assert.match(contract, /\bfamily:\s*"/u, `general/${expectedLang} must require family`);
        assert.doesNotMatch(contract, /\bfamily\?:/u, `general/${expectedLang} family must not be optional`);
        assert.equal(/\p{Script=Han}/u.test(systemPrompt), expectedLang !== 'en');
      } else {
        assert.doesNotMatch(contract, /\bfamily\??:/u, `${lane}/${expectedLang} must omit family`);
      }
      for (const field of ['matchRef', 'links', 'memoryId', 'sourceIds', 'scope']) assert.match(contract, new RegExp(`\\b${field}\\?:`, 'u'));
    }
  }

  // Compatibility validation accepts matching family and omitted-family historical fixtures,
  // while rejecting mismatched family declarations.
  const tasks = [{ taskId: 't1', family: 'goal' }];
  const observation = {
    verdict: 'assertion', targetMatch: 'exact', subjectMatch: 'same', basis: 'self_report',
    stance: 'affirm', time: 'current', change: 'none', value: '整理书架', confidence: 0.9,
    intent: 'plan', phase: 'active', responsibility: 'subject',
  };
  assert.deepEqual(
    inspectStateJudgmentResults('general', { results: [{ taskId: 't1', family: 'goal', observations: [observation] }] }, tasks).validTaskIds,
    ['t1'],
  );
  assert.deepEqual(
    inspectStateJudgmentResults('general', { results: [{ taskId: 't1', observations: [observation] }] }, tasks).validTaskIds,
    ['t1'],
  );
  assert.deepEqual(
    inspectStateJudgmentResults('general', { results: [{ taskId: 't1', family: 'condition', observations: [observation] }] }, tasks).invalidTaskIds,
    ['t1'],
  );
  assert.deepEqual(stateJudgmentSchema('general').properties.results.items.required, ['taskId', 'observations']);
});

test('general lane normalizes habit/disposition enum collisions without retry exhaustion while rejecting bogus values', async t => {
  const dispSocial = setupRequest({
    batchId: 'D1', suffix: '1', stateFamily: 'disposition', targetLabel: '怕麻烦别人',
    content: '我脸皮薄，平时最怕麻烦别人，遇事宁可自己扛着。',
  });
  t.after(() => dispSocial.database.close());
  const dispHabitLeak = add(dispSocial, {
    batchId: 'D1', suffix: '2', stateFamily: 'disposition', targetLabel: '说话往轻里说',
    content: '我说话习惯往轻里说，怕给别人太大压力。',
  });
  const habitSocial = add(dispSocial, {
    batchId: 'D1', suffix: '3', stateFamily: 'habit', targetLabel: '聚餐后散步',
    content: '每次和朋友吃完饭我都习惯走一段消食。',
  });
  const habitExternal = add(dispSocial, {
    batchId: 'D1', suffix: '4', stateFamily: 'habit', targetLabel: '加班晚睡',
    content: '最近赶项目经常熬夜到一点才睡。',
  });

  let callCount = 0;
  let capturedContract = '';
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      callCount++;
      const payload = JSON.parse(body);
      capturedContract = modelOutputContract(payload);
      const input = JSON.parse(payload.messages[1].content);
      const base = {
        verdict: 'assertion', targetMatch: 'exact', subjectMatch: 'same', basis: 'self_report',
        stance: 'affirm', time: 'current', change: 'none', confidence: 0.92,
      };
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              results: input.tasks.map(task => {
                if (task.target.stateLabel === '怕麻烦别人') {
                  return { taskId: task.taskId, observations: [{ ...base, value: '怕麻烦别人', constraint: 'social' }] };
                }
                if (task.target.stateLabel === '说话往轻里说') {
                  return {
                    taskId: task.taskId,
                    observations: [{ ...base, value: '说话往轻里说', pattern: 'habitual', regularity: 'context_triggered', constraint: 'social' }],
                  };
                }
                if (task.target.stateLabel === '聚餐后散步') {
                  return {
                    taskId: task.taskId,
                    observations: [{ ...base, value: '聚餐后散步', pattern: 'habitual', regularity: 'context_triggered', constraint: 'social' }],
                  };
                }
                return {
                  taskId: task.taskId,
                  observations: [{ ...base, value: '赶项目熬夜', pattern: 'repeated', regularity: 'occasional', constraint: 'external' }],
                };
              }),
            }),
          },
        }],
      });
    },
  });

  const run = await processPendingStateAnalysisRequests({ repository: dispSocial.repository, agentId, generator });
  assert.equal(run.status, 'completed');
  assert.equal(callCount, 1);
  assert.match(capturedContract, /disposition 只用 none\/external\/unknown/u);
  assert.match(capturedContract, /仅 habit 填写/u);

  const byId = new Map(run.results.map(item => [item.request.id, item]));
  for (const item of [dispSocial, dispHabitLeak, habitSocial, habitExternal]) {
    const res = byId.get(item.request.id);
    assert.equal(res.status, 'proposal-pending', `${item.request.state_family}: ${res.reason}`);
    assert.ok(res.proposal?.resultMemoryId);
  }
  assert.equal(
    readReportedStateDraft(dispSocial.repository.getMemory(byId.get(dispSocial.request.id).proposal.resultMemoryId)).dispositionClaim.externalConstraintStatus,
    'external',
  );
  assert.equal(
    readReportedStateDraft(dispSocial.repository.getMemory(byId.get(dispHabitLeak.request.id).proposal.resultMemoryId)).dispositionClaim.externalConstraintStatus,
    'external',
  );
  assert.equal(
    readReportedStateDraft(dispSocial.repository.getMemory(byId.get(habitSocial.request.id).proposal.resultMemoryId)).habitClaim.constraint,
    'social',
  );
  assert.equal(
    readReportedStateDraft(dispSocial.repository.getMemory(byId.get(habitExternal.request.id).proposal.resultMemoryId)).habitClaim.constraint,
    'other',
  );

  // Truly invalid disposition enum values must still be rejected.
  const bogus = setupRequest({ stateFamily: 'disposition', targetLabel: '测试', content: '我遇事容易紧张。' });
  t.after(() => bogus.database.close());
  const bad = await analyze(bogus, async () => ({
    model: 'fixture-bad',
    output: {
      results: [{
        taskId: 't1',
        observations: [{
          verdict: 'assertion', targetMatch: 'exact', subjectMatch: 'same', basis: 'self_report',
          stance: 'affirm', time: 'current', change: 'none', value: '遇事容易紧张', confidence: 0.9,
          constraint: 'bogus_constraint',
        }],
      }],
    },
  }));
  assert.equal(bad.status, 'retry-pending');
  assert.match(bad.reason, /one valid result for t1/u);
});

test('multi-item identity priorValueRef follows same-batch supersede chains for existing candidates and earlier tasks', async t => {
  const config = { stateFamily: 'identity', targetSpec: { identityField: 'alias', fieldCardinality: 'multi_item' },
    batchId: 'chain-alias', targetLabel: '常用称呼' };
  const value = (val, scope, change = 'add', priorValueRef = '', stance = 'affirm') => ({
    value: val, scope, stance, sourceIds: [], change, priorValueRef,
  });

  // Path A: existing committed candidate M0 -> t1 supersedes M0 to M1 -> t2 matches t1 and removes/replaces M0's v1/v2.
  const rootA = setupRequest({ ...config, content: '家里叫我甲，公司叫我乙。' });
  t.after(() => rootA.database.close());
  const seedA = await processPendingStateAnalysisRequests({ agentId, repository: rootA.repository, generator: async call =>
    stateJudgmentFixture(call, () => ({ row: { value: '', values: [value('甲', '家里'), value('乙', '公司')] } })) });
  assert.equal(seedA.results[0].review.action, 'create');

  add(rootA, { ...config, suffix: '2', sourceAt: '2026-07-11T03:00:00Z', content: '社团里也叫我丙。' });
  add(rootA, { ...config, suffix: '3', sourceAt: '2026-07-11T04:00:00Z', content: '家里不再叫甲了，公司改成叫丁。' });
  const runA = await processPendingStateAnalysisRequests({ agentId, repository: rootA.repository, generator: async call =>
    stateJudgmentFixture(call, (task, data, index) => {
      const candidateId = task.candidateIds[0];
      const candidate = data.candidates.find(item => item.id === candidateId);
      const values = (candidate.current || candidate.anchor).values;
      if (index === 0) {
        return {
          matchRef: candidateId,
          row: { value: '', change: 'update', values: [value('丙', '社团')] },
          links: [{ from: task.memoryIds[0], to: candidateId, relation: 'adds_value', overlap: 'partial' }],
        };
      }
      return {
        matchRef: 't1',
        row: { value: '', change: 'update', values: [
          value('', '', 'remove', values[0].id, 'deny'),
          value('丁', '公司', 'replace', values[1].id, 'affirm'),
        ] },
        links: [{ from: task.memoryIds[0], to: 't1', relation: 'replaces', overlap: 'partial' }],
      };
    }) });
  assert.deepEqual(runA.results.map(row => row.review?.action), ['supersede', 'supersede']);
  const finalA = readReportedStateDraft(rootA.repository.getMemory(runA.results[1].proposal.resultMemoryId)).identityClaim.values;
  assert.deepEqual(finalA, [
    { valueText: '丁', valueScope: '公司' },
    { valueText: '丙', valueScope: '社团' },
  ]);

  // Path B: same-batch 4-step chain with index shift after removal, stale ref guard, keep forwarding, and replace/remove.
  const rootB = setupRequest({ ...config, batchId: 'chain-alias-b', content: '平时有两个昵称：阿宁和阿青。' });
  t.after(() => rootB.database.close());
  add(rootB, { ...config, batchId: 'chain-alias-b', suffix: '2', sourceAt: '2026-07-11T03:00:00Z', content: '不再用阿宁了，新增昵称知秋。' });
  add(rootB, { ...config, batchId: 'chain-alias-b', suffix: '3', sourceAt: '2026-07-11T04:00:00Z', content: '阿青继续保留，同时加个新昵称冬至。' });
  add(rootB, { ...config, batchId: 'chain-alias-b', suffix: '4', sourceAt: '2026-07-11T05:00:00Z', content: '阿青改成青禾，阿宁早就不用了。' });
  const runB = await processPendingStateAnalysisRequests({ agentId, repository: rootB.repository, generator: async call =>
    stateJudgmentFixture(call, (task, _data, index) => {
      if (index === 0) return { row: { value: '', values: [value('阿宁', ''), value('阿青', '')] } };
      if (index === 1) {
        return {
          matchRef: 't1',
          row: { value: '', change: 'update', values: [
            value('', '', 'remove', 't1.v1', 'deny'),
            value('知秋', '', 'add'),
          ] },
          links: [{ from: task.memoryIds[0], to: 't1', relation: 'replaces', overlap: 'partial' }],
        };
      }
      if (index === 2) {
        return {
          matchRef: 't2',
          row: { value: '', change: 'update', values: [
            value('阿青', '', 'keep', 't1.v2', 'affirm'),
            value('冬至', '', 'add'),
          ] },
          links: [{ from: task.memoryIds[0], to: 't2', relation: 'adds_value', overlap: 'partial' }],
        };
      }
      return {
        matchRef: 't3',
        row: { value: '', change: 'update', values: [
          value('青禾', '', 'replace', 't3.v1', 'affirm'),
          value('', '', 'remove', 't1.v1', 'deny'),
        ] },
        links: [{ from: task.memoryIds[0], to: 't3', relation: 'replaces', overlap: 'partial' }],
      };
    }) });
  assert.deepEqual(runB.results.map(row => row.review?.action), ['create', 'supersede', 'supersede', 'supersede']);
  const finalB = readReportedStateDraft(rootB.repository.getMemory(runB.results[3].proposal.resultMemoryId)).identityClaim.values;
  assert.deepEqual(finalB, [
    { valueText: '青禾', valueScope: '' },
    { valueText: '知秋', valueScope: '' },
    { valueText: '冬至', valueScope: '' },
  ]);
});

for (const mode of ['unresolved', 'replaces', 'chronological', 'equivalent']) test('same-time single occupation: ' + mode, async t => {
  const outcomes = [];
  for (const reverse of [false, true]) {
    const config = { stateFamily: 'identity', targetLabel: '职业',
      targetSpec: { identityField: 'occupation', fieldCardinality: 'single' } };
    const peer = setupRequest({ ...config, suffix: '2', content: '我的职业是编辑。' });
    t.after(() => peer.database.close());
    const first = mode === 'equivalent' ? '编辑' : '馆员';
    const f = add(peer, { ...config, ...(mode === 'chronological' && { occurredAt: '2026-07-09T12:00:00.000Z' }),
      content: '我的职业是' + first + '。', additionalEvidence: [peer] });
    const result = await analyze(f, async call => {
      const response = stateJudgmentFixture(call);
      const { observations: rows, links } = response.output.results[0];
      rows[0].value = first;
      rows[1].value = '编辑';
      if (['replaces', 'equivalent'].includes(mode)) links.push({ from: rows[1].memoryId, to: rows[0].memoryId, relation: mode, overlap: 'exact' });
      if (reverse) rows.reverse();
      return response;
    });
    const current = result.proposal && f.repository.getMemory(result.proposal.resultMemoryId);
    outcomes.push(current ? [readReportedStateDraft(current).identityClaim.valueText,
      result.review.snapshot.observations.map(row => row.memory_id).sort()] : result.review?.reason);
  }
  assert.deepEqual(outcomes[0], outcomes[1]);
  if (mode === 'unresolved') assert.equal(outcomes[0], 'conflicting-state-evidence');
  else {
    assert.equal(outcomes[0][0], '编辑');
    if (mode !== 'equivalent') assert.deepEqual(outcomes[0][1], ['utterance-preference-2']);
  }
});

test('legacy proposal-only review replay does not duplicate or revive an applied goal', async t => {
  const f = setupRequest({ stateFamily: 'goal', targetLabel: '参观青港博物馆', content: '我计划参观青港博物馆。' });
  t.after(() => f.database.close());
  const result = await judgeOne(f);
  const { repository } = f;
  const { id, resultMemoryId, review_version: reviewVersion } = result.proposal;
  assert.equal(repository.getMemory(resultMemoryId).status, 'active');
  const { stage, ...review } = result.review;
  const replay = allowed => proposeReportedStateFromReview({ repository, reviewVersion, batchId: result.evaluation.batchId,
    reviewResult: { ...review, automaticStateWriteAllowed: allowed } });
  assert.throws(() => replay(true), /proposal-only/u);
  assert.throws(() => replay(false), /state changed after review/u);
  resolveReportedStateProposal(repository, { agentId, proposalId: id, action: 'dismiss' });
  assert.equal(replay(false).proposal.id, id);
  assert.equal(repository.getMemory(resultMemoryId).status, 'deleted');
});
