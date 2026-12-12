import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MemoryRepository, openMemoryDatabase, readReportedStateDraft, createPersonFactView, listPersonFacts,
} from '@suzu-memory/core';
import { withUsageRecorder } from '@suzu-memory/usage-ledger';
import { assertMemoryTaskRequest, validateMemoryTaskOutput } from '@suzu-memory/service';
import {
  NAME_ADDRESS_REVIEW_SCHEMA_NAME, detectIdentityValueReviewClues,
  processStateAnalysisRequest, processPendingStateAnalysisRequests,
} from '../src/index.mjs';
import { stateJudgmentFixture } from './state-judgment-fixture.mjs';

const agentId = 'agent-test';

function setupIdentityRequest({
  database: existingDatabase = null, repository: existingRepository = null, suffix = '1',
  targetLabel = '姓名', targetSpec = { identityField: 'name', fieldCardinality: 'single' },
  createdAt = '2026-07-11T02:01:00.000Z', sourceAt = '2026-07-10T12:00:00.000Z',
  sourceMetadata = {}, content, extraSources = [], batchId,
  subjectRole = 'user', subjectKey = 'user', subjectName = '用户',
} = {}) {
  const database = existingDatabase || openMemoryDatabase(':memory:');
  const repository = existingRepository || new MemoryRepository(database);
  const sources = [];
  if (content !== undefined) {
    sources.push(repository.upsertSource({
      agentId, sourceKind: 'transcript-message', externalId: `message-identity-${suffix}`,
      occurredAt: sourceAt, knownAt: sourceAt, recordedAt: '2026-07-11T02:00:00.000Z',
      speaker: '用户', content, metadata: sourceMetadata,
    }));
  }
  for (const extra of extraSources) sources.push(extra);
  const primarySource = sources[0];
  const memory = repository.upsertMemory({
    id: `utterance-identity-${suffix}`, agentId, kind: 'utterance', layer: 'evidence', content: primarySource.content,
    subjectRole, subjectKey, reality: 'real', evidenceMode: 'imported', temporalState: 'historical',
    eventStart: sourceAt, knownAt: sourceAt, recordedAt: '2026-07-11T02:00:00.000Z',
    actorRoles: [{ role: 'speaker', actorRole: 'user', actorKey: 'user', isPrimary: true, confidence: 1 }],
  });
  for (const source of sources) {
    repository.linkSource(memory.id, source.id, 'verbatim', { authority: 'verbatim_record', sourceTrust: 1, evidenceStrength: 1 });
  }
  const sourceIds = sources.map(source => source.id);
  const request = repository.recordStateAnalysisRequest({
    agentId, batchId: batchId || `compaction-boundary-${suffix}`, candidateIndex: Number(suffix) || 0,
    stateFamily: 'identity', subjectRole, subjectKey, canonicalKey: `${subjectKey}:identity:target-${suffix}`,
    targetLabel, targetSpec, representationLayer: 'reported', evidenceMode: 'explicit',
    memoryIds: [memory.id], sourceIds, metadata: { subjectName }, createdAt,
  });
  repository.recordIngestionDecision({
    agentId, batchId: request.batch_id, candidateIndex: request.candidate_index,
    decision: 'store', resultStatus: 'analysis_pending',
    candidate: {
      kind: 'fact', title: targetLabel, content: primarySource.content, subjectRole, subjectName,
      canonicalKey: request.canonical_key, reality: 'real', evidenceMode: 'explicit', stateFamily: 'identity',
      temporalState: 'current', confidence: 0.9, importance: 0.5, actorRoles: [],
      sourceRefs: sources.map(source => source.external_id),
    },
    sourceRefs: sources.map(source => source.external_id), sourceIds, knownAt: primarySource.known_at,
  });
  return { database, repository, source: primarySource, sources, memory, request };
}

const addRequest = (fixture, options) => setupIdentityRequest({ database: fixture.database, repository: fixture.repository, ...options });
const reviewReply = (items, extra = {}) => ({ model: 'review-model', ...extra, output: { items } });

function bindUserPerson(repository, entityId = 'u1', displayName = '') {
  repository.upsertEntity({ id: entityId, agentId, kind: 'person', canonicalName: displayName || entityId });
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'user', entityId, displayName });
  return entityId;
}

test('state judgment batch merges multiple suspicious identity tasks into 1 review call with deduplicated sourceMessages and full multi-source context', async t => {
  const database = openMemoryDatabase(':memory:');
  const repository = new MemoryRepository(database);
  t.after(() => database.close());
  const userId = bindUserPerson(repository, 'u-review-batch');
  const sourceMetadata = { speakerIdentity: { actorRole: 'user', actorKey: 'user' } };

  const srcA = repository.upsertSource({
    agentId, sourceKind: 'transcript-message', externalId: 'src-a',
    occurredAt: '2026-07-10T10:00:00Z', knownAt: '2026-07-10T10:00:00Z', recordedAt: '2026-07-10T10:01:00Z',
    speaker: '用户', content: '工作室正式图纸落款署陈思远，外媒也称我国际结构工程协会终身荣誉首席设计师。', metadata: sourceMetadata,
  });
  const srcB = repository.upsertSource({
    agentId, sourceKind: 'transcript-message', externalId: 'src-b',
    occurredAt: '2026-07-10T10:05:00Z', knownAt: '2026-07-10T10:05:00Z', recordedAt: '2026-07-10T10:06:00Z',
    speaker: '用户', content: '这个落款沿用了十年。', metadata: sourceMetadata,
  });
  const srcC = repository.upsertSource({
    agentId, sourceKind: 'transcript-message', externalId: 'src-c',
    occurredAt: '2026-07-10T10:10:00Z', knownAt: '2026-07-10T10:10:00Z', recordedAt: '2026-07-10T10:11:00Z',
    speaker: '用户', content: '正式论坛介绍页也是这个称号。', metadata: sourceMetadata,
  });

  // t1: name with [srcA, srcB], suspicious value
  setupIdentityRequest({
    database, repository, suffix: '1', batchId: 'identity-review-batch',
    targetLabel: '姓名', targetSpec: { identityField: 'name', fieldCardinality: 'single' },
    sourceAt: '2026-07-10T10:05:00Z', extraSources: [srcA, srcB],
  });
  // t2: alias sharing srcA + srcC, legitimate long epithet
  setupIdentityRequest({
    database, repository, suffix: '2', batchId: 'identity-review-batch',
    targetLabel: '称号', targetSpec: { identityField: 'alias', fieldCardinality: 'single' },
    sourceAt: '2026-07-10T10:10:00Z', extraSources: [srcA, srcC],
  });
  // t3: alias clean "阿远"
  setupIdentityRequest({
    database, repository, suffix: '3', batchId: 'identity-review-batch',
    targetLabel: '昵称', targetSpec: { identityField: 'alias', fieldCardinality: 'single' },
    sourceAt: '2026-07-10T10:15:00Z', sourceMetadata, content: '朋友平时都叫我阿远。',
  });

  const calls = [];
  const charges = [];
  const batch = await withUsageRecorder(event => charges.push(event), () => processPendingStateAnalysisRequests({
    agentId, repository, usageLedgerPath: 'test-usage.jsonl',
    generator: async call => {
      assertMemoryTaskRequest(call);
      calls.push({ schemaName: call.schemaName, reviewStage: call.reviewStage, input: JSON.parse(call.input) });
      if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        const output = {
          items: [
            { itemId: 'r1', decision: 'fix', value: '陈思远', scope: '工作室的正式图纸落款' },
            { itemId: 'r2', decision: 'confirm', value: '国际结构工程协会终身荣誉首席设计师' },
          ],
        };
        validateMemoryTaskOutput(call, output);
        return { model: 'review-model', requestId: 'rev-batch', usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 }, output };
      }
      return stateJudgmentFixture(call, (_task, _data, index) => (
        index === 0 ? { row: { value: '工作室的正式图纸仍署陈思远', scope: '' } }
          : index === 1 ? { row: { value: '国际结构工程协会终身荣誉首席设计师', scope: '' } }
            : { row: { value: '阿远', scope: '朋友' } }
      ));
    },
  }));

  assert.equal(batch.status, 'completed');
  assert.deepEqual(calls.map(c => c.schemaName), ['memory-state-judgment-v1', NAME_ADDRESS_REVIEW_SCHEMA_NAME]);
  assert.equal(calls[1].reviewStage, 'state_identity');

  // Review items only contain t1 & t2 (excludes clean t3)
  const reviewInput = calls[1].input;
  assert.equal(reviewInput.stage, 'state_identity');
  assert.equal(reviewInput.items.length, 2);
  assert.deepEqual(reviewInput.items.map(i => i.value), ['工作室的正式图纸仍署陈思远', '国际结构工程协会终身荣誉首席设计师']);

  // Shared srcA appears strictly ONCE in sourceMessages
  const srcAEntries = reviewInput.sourceMessages.filter(m => m.content === srcA.content);
  assert.equal(srcAEntries.length, 1);
  assert.equal(reviewInput.sourceMessages.length, 3); // srcA, srcB, srcC — no t3 message
  const refA = srcAEntries[0].ref;
  const refB = reviewInput.sourceMessages.find(m => m.content === srcB.content).ref;
  const refC = reviewInput.sourceMessages.find(m => m.content === srcC.content).ref;
  assert.deepEqual(reviewInput.items[0].relatedSourceRefs, [refA, refB]);
  assert.deepEqual(reviewInput.items[1].relatedSourceRefs, [refA, refC]);

  // Billing ledger records unified feature with both reviewed request IDs
  const reviewCharges = charges.filter(e => e.feature === 'memory-name-address-review');
  assert.equal(reviewCharges.length, 1);
  assert.equal(reviewCharges[0].requestId, 'rev-batch');
  assert.equal(reviewCharges[0].metadata.stateAnalysisRequestIds.length, 2);

  // Persisted claims and clean person_fact_index
  const t1Claim = readReportedStateDraft(repository.getMemory(batch.results[0].proposal.resultMemoryId)).identityClaim;
  assert.equal(t1Claim.valueText, '陈思远');
  assert.equal(t1Claim.scope.valueScope, '工作室的正式图纸落款');
  const t2Claim = readReportedStateDraft(repository.getMemory(batch.results[1].proposal.resultMemoryId)).identityClaim;
  assert.equal(t2Claim.valueText, '国际结构工程协会终身荣誉首席设计师');
  const t3Claim = readReportedStateDraft(repository.getMemory(batch.results[2].proposal.resultMemoryId)).identityClaim;
  assert.equal(t3Claim.valueText, '阿远');

  assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: userId, dimension: 'name' }).map(f => f.name_text), ['陈思远']);
  assert.deepEqual(
    listPersonFacts(repository, agentId, { holderEntityId: userId, dimension: 'alias' }).map(f => f.name_text).sort(),
    ['国际结构工程协会终身荣誉首席设计师', '阿远'].sort(),
  );
});

test('identity name review splits rewritten and verbatim scoped sentences into bare name and scope without polluting person_fact_index', async t => {
  const config = {
    targetLabel: '姓名', targetSpec: { identityField: 'name', fieldCardinality: 'single' },
    sourceMetadata: { speakerIdentity: { actorRole: 'user', actorKey: 'user' } },
  };
  const root = setupIdentityRequest({ ...config, suffix: '1', sourceAt: '2026-07-10T10:00:00Z', content: '我叫陈思远。' });
  t.after(() => root.database.close());
  const userId = bindUserPerson(root.repository, 'u1');

  const seed = await processStateAnalysisRequest({
    agentId, repository: root.repository, requestId: root.request.id,
    generator: async call => stateJudgmentFixture(call, () => ({ row: { value: '陈思远' } })),
  });
  assert.equal(seed.proposal?.review_state, 'pending');

  // Rewritten sentence into value -> fix splits cleanly
  const scoped = addRequest(root, { ...config, suffix: '2', sourceAt: '2026-07-11T10:00:00Z', content: '正式图纸落款署陈思远' });
  const calls = [];
  const charges = [];
  const result = await withUsageRecorder(event => charges.push(event), () => processStateAnalysisRequest({
    agentId, repository: root.repository, requestId: scoped.request.id, usageLedgerPath: 'test-usage.jsonl',
    generator: async call => {
      assertMemoryTaskRequest(call);
      calls.push({ schemaName: call.schemaName, input: JSON.parse(call.input) });
      if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        const output = { items: [{ itemId: 'r1', decision: 'fix', value: '陈思远', scope: '工作室的正式图纸落款' }] };
        validateMemoryTaskOutput(call, output);
        return { model: 'review-model', requestId: 'rev-split', usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 }, output };
      }
      return stateJudgmentFixture(call, () => ({ row: { value: '工作室的正式图纸仍署陈思远', scope: '' } }));
    },
  }));

  assert.deepEqual(calls.map(item => item.schemaName), ['memory-state-judgment-v1', NAME_ADDRESS_REVIEW_SCHEMA_NAME]);
  assert.deepEqual(charges.filter(e => e.feature === 'memory-name-address-review').map(e => e.requestId), ['rev-split']);
  assert.equal(calls[1].input.items[0].identityField, 'name');
  assert.equal(calls[1].input.items[0].value, '工作室的正式图纸仍署陈思远');
  assert.equal(calls[1].input.sourceMessages[0].speaker, 'P1');
  assert.ok(calls[1].input.people.P1.includes('陈思远'));

  const claim = readReportedStateDraft(root.repository.getMemory(result.proposal.resultMemoryId)).identityClaim;
  assert.equal(claim.valueText, '陈思远');
  assert.equal(claim.scope.valueScope, '工作室的正式图纸落款');
  const [run] = root.repository.listStateAnalysisRuns(agentId, { analysisRequestId: scoped.request.id });
  assert.deepEqual(run.metadata.judgmentDiagnostics.nameAddressReview, {
    reviewedCount: 1, decisions: { confirm: 0, fix: 1, not_a_name: 0 }, requestId: 'rev-split',
  });

  // Inferred form of address via fix ("楼下面馆老板姓何" -> "何老板") is allowed without dead literal-substring blocking!
  const bossRoot = setupIdentityRequest({
    targetLabel: '称呼', targetSpec: { identityField: 'alias', fieldCardinality: 'single' },
    content: '楼下面馆老板姓何。',
  });
  t.after(() => bossRoot.database.close());
  const bossUserId = bindUserPerson(bossRoot.repository, 'u-boss');
  const bossRes = await processStateAnalysisRequest({
    agentId, repository: bossRoot.repository, requestId: bossRoot.request.id,
    generator: async call => {
      assertMemoryTaskRequest(call);
      if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        return reviewReply([{ itemId: 'r1', decision: 'fix', value: '何老板', scope: '楼下面馆' }], { requestId: 'rev-boss' });
      }
      return stateJudgmentFixture(call, () => ({ row: { value: '楼下面馆老板姓何', scope: '' } }));
    },
  });
  assert.equal(bossRes.proposal?.review_state, 'pending');
  const bossClaim = readReportedStateDraft(bossRoot.repository.getMemory(bossRes.proposal.resultMemoryId)).identityClaim;
  assert.equal(bossClaim.valueText, '何老板');
  assert.equal(bossClaim.scope.valueScope, '楼下面馆');
  assert.deepEqual(listPersonFacts(bossRoot.repository, agentId, { holderEntityId: bossUserId, dimension: 'alias' }).map(f => f.name_text), ['何老板']);
});

test('identity name review handles multi_item mixed aliases and preserves positional references for subsequent tasks', async t => {
  const config = { targetLabel: '常用称呼', targetSpec: { identityField: 'alias', fieldCardinality: 'multi_item' }, batchId: 'multi-alias-review' };
  const aliasRow = () => ({
    row: {
      value: '',
      values: [
        { value: '阿远', scope: '朋友', stance: 'affirm', sourceIds: [], change: 'add', priorValueRef: '' },
        { value: '画室正式落款署陈思远', scope: '', stance: 'affirm', sourceIds: [], change: 'add', priorValueRef: '' },
      ],
    },
  });

  const root = setupIdentityRequest({ ...config, suffix: '1', sourceAt: '2026-07-10T10:00:00Z', content: '朋友叫我阿远，画室正式落款署陈思远。' });
  t.after(() => root.database.close());
  const userId = bindUserPerson(root.repository, 'u1');
  addRequest(root, { ...config, suffix: '2', sourceAt: '2026-07-11T10:00:00Z', content: '画室正式落款改署思远。' });

  const reviewInputs = [];
  const batch = await processPendingStateAnalysisRequests({
    agentId, repository: root.repository,
    generator: async call => {
      assertMemoryTaskRequest(call);
      if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        reviewInputs.push(JSON.parse(call.input));
        return reviewReply([{ itemId: 'r1', decision: 'fix', value: '陈思远', scope: '画室正式落款' }]);
      }
      return stateJudgmentFixture(call, (task, _data, index) => (index === 0 ? aliasRow() : {
        matchRef: 't1',
        row: { value: '', change: 'update', values: [{ value: '思远', scope: '画室正式落款', stance: 'affirm', sourceIds: [], change: 'replace', priorValueRef: 't1.v2' }] },
        links: [{ from: task.memoryIds[0], to: 't1', relation: 'replaces', overlap: 'partial' }],
      }));
    },
  });

  assert.equal(batch.status, 'completed');
  assert.equal(reviewInputs.length, 1);
  assert.deepEqual(reviewInputs[0].items.map(item => item.value), ['画室正式落款署陈思远']);
  assert.deepEqual(readReportedStateDraft(root.repository.getMemory(batch.results[0].proposal.resultMemoryId)).identityClaim.values,
    [{ valueText: '阿远', valueScope: '朋友' }, { valueText: '陈思远', valueScope: '画室正式落款' }]);
  assert.deepEqual(readReportedStateDraft(root.repository.getMemory(batch.results[1].proposal.resultMemoryId)).identityClaim.values,
    [{ valueText: '阿远', valueScope: '朋友' }, { valueText: '思远', valueScope: '画室正式落款' }]);
  assert.deepEqual(listPersonFacts(root.repository, agentId, { holderEntityId: userId, dimension: 'alias' }).map(f => f.name_text), ['思远']);
});

test('identity batch review preserves legitimate long foreign names, punctuated titles, and long epithets verbatim via confirm', async t => {
  const cases = [
    { content: 'My full name is Pablo Diego José Francisco de Paula Juan Nepomuceno.', value: 'Pablo Diego José Francisco de Paula Juan Nepomuceno' },
    { content: 'I am known as Alexander, King of Macedon.', value: 'Alexander, King of Macedon' },
    { content: '大家正式场合都称我为国际结构工程协会终身荣誉首席设计师。', value: '国际结构工程协会终身荣誉首席设计师' },
  ];
  for (const [index, entry] of cases.entries()) {
    const root = setupIdentityRequest({ suffix: String(index + 1), content: entry.content });
    t.after(() => root.database.close());
    const userId = bindUserPerson(root.repository, `u-long-${index}`);
    const seen = [];
    const result = await processStateAnalysisRequest({
      agentId, repository: root.repository, requestId: root.request.id,
      generator: async call => {
        assertMemoryTaskRequest(call);
        seen.push(call.schemaName);
        if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) return reviewReply([{ itemId: 'r1', decision: 'confirm' }]);
        return stateJudgmentFixture(call, () => ({ row: { value: entry.value, scope: '' } }));
      },
    });
    assert.deepEqual(seen, ['memory-state-judgment-v1', NAME_ADDRESS_REVIEW_SCHEMA_NAME]);
    assert.equal(readReportedStateDraft(root.repository.getMemory(result.proposal.resultMemoryId)).identityClaim.valueText, entry.value);
    assert.deepEqual(listPersonFacts(root.repository, agentId, { holderEntityId: userId, dimension: 'name' }).map(f => f.name_text), [entry.value]);
    const view = createPersonFactView(root.repository, agentId, [userId]);
    assert.equal(view.people.get(userId).name, entry.value);
    assert.equal(view.people.get(userId).ambiguous, false);
  }
});

test('clean identity names and unapplied future statements incur zero extra review calls', async t => {
  const cleanNames = [
    { content: '我叫陈思远。', value: '陈思远' },
    { content: '我叫上官婉儿。', value: '上官婉儿' },
    { content: '我叫迪丽热巴·迪力木拉提。', value: '迪丽热巴·迪力木拉提' },
    { content: 'I am Dr. Jean-Luc Picard.', value: 'Dr. Jean-Luc Picard' },
  ];
  for (const [index, entry] of cleanNames.entries()) {
    assert.deepEqual(detectIdentityValueReviewClues(entry.value, [{ content: entry.content }]), []);
    const root = setupIdentityRequest({ suffix: String(index + 1), content: entry.content });
    t.after(() => root.database.close());
    const userId = bindUserPerson(root.repository, `u-clean-${index}`);
    let calls = 0;
    const result = await processStateAnalysisRequest({
      agentId, repository: root.repository, requestId: root.request.id,
      generator: async call => {
        calls++;
        assert.equal(call.schemaName, 'memory-state-judgment-v1');
        return stateJudgmentFixture(call, () => ({ row: { value: entry.value, scope: '' } }));
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.proposal?.review_state, 'pending');
    assert.deepEqual(listPersonFacts(root.repository, agentId, { holderEntityId: userId, dimension: 'name' }).map(f => f.name_text), [entry.value]);
  }

  const futureRoot = setupIdentityRequest({
    targetLabel: '称呼', targetSpec: { identityField: 'alias', fieldCardinality: 'single' },
    content: '等搬家以后或许我会换个称呼。',
  });
  t.after(() => futureRoot.database.close());
  let futureCalls = 0;
  const futureResult = await processStateAnalysisRequest({
    agentId, repository: futureRoot.repository, requestId: futureRoot.request.id,
    generator: async call => {
      futureCalls++;
      assert.equal(call.schemaName, 'memory-state-judgment-v1');
      return stateJudgmentFixture(call, () => ({ row: { duration: 'ongoing', time: 'future', change: 'none', value: '另换称呼' } }));
    },
  });
  assert.equal(futureCalls, 1);
  assert.equal(futureResult.proposal, null);
  assert.equal(futureResult.review.reason, 'no-qualified-direct-state-evidence');
});

test('identity name review drops non-name statements via not_a_name without polluting person_fact_index', async t => {
  const singleRoot = setupIdentityRequest({ content: '我从来不在图纸上署名。' });
  t.after(() => singleRoot.database.close());
  const singleUser = bindUserPerson(singleRoot.repository, 'u-not-name-1');
  const singleResult = await processStateAnalysisRequest({
    agentId, repository: singleRoot.repository, requestId: singleRoot.request.id,
    generator: async call => (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME
      ? reviewReply([{ itemId: 'r1', decision: 'not_a_name' }])
      : stateJudgmentFixture(call, () => ({ row: { value: '不在图纸上署名', scope: '' } }))),
  });
  assert.equal(singleResult.proposal, null);
  assert.deepEqual(listPersonFacts(singleRoot.repository, agentId, { holderEntityId: singleUser }), []);

  // multi_item alias with one valid alias and one not_a_name preserves t1.v1 position
  const multiConfig = { targetLabel: '常用称呼', targetSpec: { identityField: 'alias', fieldCardinality: 'multi_item' }, batchId: 'not-a-name-multi' };
  const multiRoot = setupIdentityRequest({ ...multiConfig, suffix: '1', sourceAt: '2026-07-10T10:00:00Z', content: '朋友叫我阿远，但我从不对外署名。' });
  t.after(() => multiRoot.database.close());
  const multiUser = bindUserPerson(multiRoot.repository, 'u-not-name-2');
  addRequest(multiRoot, { ...multiConfig, suffix: '2', sourceAt: '2026-07-11T10:00:00Z', content: '阿远改成小远了。' });

  const multiBatch = await processPendingStateAnalysisRequests({
    agentId, repository: multiRoot.repository,
    generator: async call => {
      if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) return reviewReply([{ itemId: 'r1', decision: 'not_a_name' }]);
      return stateJudgmentFixture(call, (task, _data, index) => (index === 0 ? {
        row: {
          value: '',
          values: [
            { value: '阿远', scope: '朋友', stance: 'affirm', sourceIds: [], change: 'add', priorValueRef: '' },
            { value: '从不对外署名', scope: '', stance: 'affirm', sourceIds: [], change: 'add', priorValueRef: '' },
          ],
        },
      } : {
        matchRef: 't1',
        row: { value: '', change: 'update', values: [{ value: '小远', scope: '朋友', stance: 'affirm', sourceIds: [], change: 'replace', priorValueRef: 't1.v1' }] },
        links: [{ from: task.memoryIds[0], to: 't1', relation: 'replaces', overlap: 'partial' }],
      }));
    },
  });
  assert.equal(multiBatch.status, 'completed');
  assert.deepEqual(readReportedStateDraft(multiRoot.repository.getMemory(multiBatch.results[0].proposal.resultMemoryId)).identityClaim.values,
    [{ valueText: '阿远', valueScope: '朋友' }]);
  assert.deepEqual(readReportedStateDraft(multiRoot.repository.getMemory(multiBatch.results[1].proposal.resultMemoryId)).identityClaim.values,
    [{ valueText: '小远', valueScope: '朋友' }]);
  assert.deepEqual(listPersonFacts(multiRoot.repository, agentId, { holderEntityId: multiUser, dimension: 'alias' }).map(f => f.name_text), ['小远']);
});

test('person-view treats short and long active names with strictly equal weight regardless of write order', async t => {
  const shortName = { content: '我叫顾明。', value: '顾明' };
  const longName = { content: 'My full name is Pablo Diego José Francisco de Paula Juan Nepomuceno.', value: 'Pablo Diego José Francisco de Paula Juan Nepomuceno' };
  for (const [orderIndex, pair] of [[shortName, longName], [longName, shortName]].entries()) {
    const root = setupIdentityRequest({ suffix: '1', sourceAt: '2026-07-10T10:00:00Z', content: pair[0].content });
    t.after(() => root.database.close());
    const userId = bindUserPerson(root.repository, `u-equal-${orderIndex}`);
    const second = addRequest(root, { suffix: '2', sourceAt: '2026-07-11T10:00:00Z', content: pair[1].content });
    for (const [reqIndex, fixture] of [root, second].entries()) {
      const target = pair[reqIndex];
      const res = await processStateAnalysisRequest({
        agentId, repository: root.repository, requestId: fixture.request.id,
        generator: async call => (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME
          ? reviewReply([{ itemId: 'r1', decision: 'confirm' }])
          : stateJudgmentFixture(call, () => ({ row: { value: target.value, scope: '' } }))),
      });
      assert.equal(res.proposal?.review_state, 'pending');
    }
    const view = createPersonFactView(root.repository, agentId, [userId]);
    assert.equal(view.people.get(userId).name, '');
    assert.equal(view.people.get(userId).ambiguous, true);
  }
});

test('identity batch review rejects contract violations (empty fix, person tokens, missing itemId) and skips review on checkpoint replay', async t => {
  // Empty fix value fails validation, retries, and falls back without polluting person_fact_index
  const emptyRoot = setupIdentityRequest({ content: '正式图纸落款署陈思远。' });
  t.after(() => emptyRoot.database.close());
  const emptyUser = bindUserPerson(emptyRoot.repository, 'u-empty-fix');
  const emptyFixGenerator = async call => (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME
    ? reviewReply([{ itemId: 'r1', decision: 'fix', value: '', scope: '正式图纸落款' }], { requestId: 'rev-empty' })
    : stateJudgmentFixture(call, () => ({ row: { value: '工作室的正式图纸仍署陈思远', scope: '' } })));

  assert.equal((await processStateAnalysisRequest({ agentId, repository: emptyRoot.repository, requestId: emptyRoot.request.id, generator: emptyFixGenerator })).status, 'retry-pending');
  assert.equal((await processStateAnalysisRequest({ agentId, repository: emptyRoot.repository, requestId: emptyRoot.request.id, generator: emptyFixGenerator })).status, 'retry-pending');
  assert.equal((await processStateAnalysisRequest({ agentId, repository: emptyRoot.repository, requestId: emptyRoot.request.id, generator: emptyFixGenerator })).status, 'provisional-review');
  assert.deepEqual(listPersonFacts(emptyRoot.repository, agentId, { holderEntityId: emptyUser }), []);

  // Review value containing person reference token is rejected
  const refRoot = setupIdentityRequest({ content: '正式图纸落款署陈思远。', sourceMetadata: { speakerIdentity: { actorRole: 'user', actorKey: 'user' } } });
  t.after(() => refRoot.database.close());
  bindUserPerson(refRoot.repository, 'u-ref-token');
  const refAttempt = await processStateAnalysisRequest({
    agentId, repository: refRoot.repository, requestId: refRoot.request.id,
    generator: async call => (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME
      ? reviewReply([{ itemId: 'r1', decision: 'fix', value: '⟦P1⟧', scope: '正式图纸落款' }])
      : stateJudgmentFixture(call, () => ({ row: { value: '工作室的正式图纸仍署陈思远', scope: '' } }))),
  });
  assert.equal(refAttempt.status, 'retry-pending');

  // Missing itemId is rejected
  const missingRoot = setupIdentityRequest({ content: '正式图纸落款署陈思远。' });
  t.after(() => missingRoot.database.close());
  bindUserPerson(missingRoot.repository, 'u-missing-id');
  const missingAttempt = await processStateAnalysisRequest({
    agentId, repository: missingRoot.repository, requestId: missingRoot.request.id,
    generator: async call => (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME
      ? reviewReply([])
      : stateJudgmentFixture(call, () => ({ row: { value: '工作室的正式图纸仍署陈思远', scope: '' } }))),
  });
  assert.equal(missingAttempt.status, 'retry-pending');

  // Checkpoint saved after successful review replays with zero model calls
  const replayRoot = setupIdentityRequest({ content: '正式图纸落款署陈思远。' });
  t.after(() => replayRoot.database.close());
  const replayUser = bindUserPerson(replayRoot.repository, 'u-replay');
  const originalSave = replayRoot.repository.saveStateAnalysisFirstStage.bind(replayRoot.repository);
  let failAfterCheckpoint = true;
  replayRoot.repository.saveStateAnalysisFirstStage = (...args) => {
    const saved = originalSave(...args);
    if (failAfterCheckpoint && !args[0]?.checkpoint?.generation?.metadata?.nameAddressReviewPending) {
      failAfterCheckpoint = false;
      throw Object.assign(new Error('Simulated transient failure after checkpoint save.'), { code: 'TRANSIENT_AFTER_CHECKPOINT' });
    }
    return saved;
  };

  const firstRunCalls = [];
  const firstAttempt = await processStateAnalysisRequest({
    agentId, repository: replayRoot.repository, requestId: replayRoot.request.id,
    generator: async call => {
      firstRunCalls.push(call.schemaName);
      if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        return reviewReply([{ itemId: 'r1', decision: 'fix', value: '陈思远', scope: '正式图纸落款' }], { requestId: 'rev-checkpoint' });
      }
      return stateJudgmentFixture(call, () => ({ row: { value: '工作室的正式图纸仍署陈思远', scope: '' } }));
    },
  });
  assert.equal(firstAttempt.status, 'retry-pending');
  assert.deepEqual(firstRunCalls, ['memory-state-judgment-v1', NAME_ADDRESS_REVIEW_SCHEMA_NAME]);

  let replayModelCalls = 0;
  const replayed = await processStateAnalysisRequest({
    agentId, repository: replayRoot.repository, requestId: replayRoot.request.id,
    generator: async () => { replayModelCalls++; throw new Error('Checkpoint replay must not call any model.'); },
  });
  assert.equal(replayModelCalls, 0);
  assert.equal(replayed.proposal?.review_state, 'pending');
  const replayClaim = readReportedStateDraft(replayRoot.repository.getMemory(replayed.proposal.resultMemoryId)).identityClaim;
  assert.equal(replayClaim.valueText, '陈思远');
  assert.equal(replayClaim.scope.valueScope, '正式图纸落款');
  assert.deepEqual(listPersonFacts(replayRoot.repository, agentId, { holderEntityId: replayUser, dimension: 'name' }).map(f => f.name_text), ['陈思远']);
  const [replayRun] = replayRoot.repository.listStateAnalysisRuns(agentId, { analysisRequestId: replayRoot.request.id });
  assert.equal(replayRun.metadata.firstStageReplayed, true);
  assert.deepEqual(replayRun.metadata.judgmentDiagnostics.nameAddressReview, {
    reviewedCount: 1, decisions: { confirm: 0, fix: 1, not_a_name: 0 }, requestId: 'rev-checkpoint',
  });
});

test('same-batch same-lane identity sequence commits t1 name, reviews t2 with live person baseline, and continues to t3 without deferring', async t => {
  const sourceMetadata = { speakerIdentity: { actorRole: 'user', actorKey: 'user' } };
  const root = setupIdentityRequest({ batchId: 'same-lane-review', suffix: '1', sourceAt: '2026-07-10T10:00:00Z', content: '我叫陈思远。', sourceMetadata });
  t.after(() => root.database.close());
  const userId = bindUserPerson(root.repository, 'u1');

  addRequest(root, { batchId: 'same-lane-review', suffix: '2', sourceAt: '2026-07-11T10:00:00Z', content: '正式图纸落款署陈思远。', sourceMetadata });
  addRequest(root, {
    targetLabel: '称呼', targetSpec: { identityField: 'alias', fieldCardinality: 'single' },
    batchId: 'same-lane-review', suffix: '3', sourceAt: '2026-07-12T10:00:00Z', content: '朋友叫我阿远。', sourceMetadata,
  });

  const reviewInputs = [];
  const batch = await processPendingStateAnalysisRequests({
    agentId, repository: root.repository,
    generator: async call => {
      assertMemoryTaskRequest(call);
      if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        reviewInputs.push(JSON.parse(call.input));
        return reviewReply([{ itemId: 'r1', decision: 'fix', value: '陈思远', scope: '工作室的正式图纸落款' }], { requestId: 'rev-same-lane' });
      }
      return stateJudgmentFixture(call, (_task, _data, index) => (
        index === 0 ? { row: { value: '陈思远', scope: '' } }
          : index === 1 ? { row: { value: '工作室的正式图纸仍署陈思远', scope: '' } }
            : { row: { value: '阿远', scope: '朋友' } }
      ));
    },
  });

  assert.equal(batch.status, 'completed');
  assert.equal(batch.counts.deferred, 0);
  assert.equal(batch.results.length, 3);
  assert.ok(batch.results.every(item => item.status === 'proposal-pending'));
  assert.equal(reviewInputs.length, 1);
  assert.ok(reviewInputs[0].people.P1.includes('陈思远'));
  assert.ok(listPersonFacts(root.repository, agentId, { holderEntityId: userId, dimension: 'name' }).every(f => f.name_text === '陈思远'));
  assert.deepEqual(listPersonFacts(root.repository, agentId, { holderEntityId: userId, dimension: 'alias' }).map(f => f.name_text), ['阿远']);
  const view = createPersonFactView(root.repository, agentId, [userId]);
  assert.equal(view.people.get(userId).name, '陈思远');
  assert.deepEqual(view.people.get(userId).aliases, ['阿远']);
  assert.equal(view.people.get(userId).ambiguous, false);
});

function setupRelationshipRequest({
  database: existingDatabase = null, repository: existingRepository = null, suffix = '1',
  targetLabel = '对端姓名', counterpartKey = 'sister', counterpartEntityId, counterpartLabel = '妹妹',
  createdAt = '2026-07-11T02:01:00.000Z', sourceAt = '2026-07-10T12:00:00.000Z',
  sourceMetadata = { speakerIdentity: { actorRole: 'user', actorKey: 'user' } },
  content, extraSources = [], batchId,
  subjectRole = 'user', subjectKey = 'user', subjectName = '用户',
} = {}) {
  const database = existingDatabase || openMemoryDatabase(':memory:');
  const repository = existingRepository || new MemoryRepository(database);
  const sources = [];
  if (content !== undefined) {
    sources.push(repository.upsertSource({
      agentId, sourceKind: 'transcript-message', externalId: `message-rel-${suffix}`,
      occurredAt: sourceAt, knownAt: sourceAt, recordedAt: '2026-07-11T02:00:00.000Z',
      speaker: '用户', content, metadata: sourceMetadata,
    }));
  }
  for (const extra of extraSources) sources.push(extra);
  const primarySource = sources[0];
  const memory = repository.upsertMemory({
    id: `utterance-rel-${suffix}`, agentId, kind: 'utterance', layer: 'evidence', content: primarySource.content,
    subjectRole, subjectKey, reality: 'real', evidenceMode: 'imported', temporalState: 'historical',
    eventStart: sourceAt, knownAt: sourceAt, recordedAt: '2026-07-11T02:00:00.000Z',
    actorRoles: [{ role: 'speaker', actorRole: 'user', actorKey: 'user', isPrimary: true, confidence: 1 }],
  });
  for (const source of sources) {
    repository.linkSource(memory.id, source.id, 'verbatim', { authority: 'verbatim_record', sourceTrust: 1, evidenceStrength: 1 });
  }
  const sourceIds = sources.map(source => source.id);
  const targetSpec = {
    counterpartRole: 'other',
    counterpartKey,
    counterpartLabel,
    direction: 'holder_to_counterpart',
    ...(counterpartEntityId && { counterpartEntityId, counterpartKind: 'person' }),
    relationshipDimension: 'naming',
  };
  const request = repository.recordStateAnalysisRequest({
    agentId, batchId: batchId || `rel-batch-${suffix}`, candidateIndex: Number(suffix) || 0,
    stateFamily: 'relationship', subjectRole, subjectKey, canonicalKey: `${subjectKey}:relationship:${counterpartKey}:naming-${suffix}`,
    targetLabel, targetSpec, representationLayer: 'reported', evidenceMode: 'explicit',
    memoryIds: [memory.id], sourceIds, metadata: { subjectName }, createdAt,
  });
  repository.recordIngestionDecision({
    agentId, batchId: request.batch_id, candidateIndex: request.candidate_index,
    decision: 'store', resultStatus: 'analysis_pending',
    candidate: {
      kind: 'relationship', title: targetLabel, content: primarySource.content, subjectRole, subjectName,
      canonicalKey: request.canonical_key, reality: 'real', evidenceMode: 'explicit', stateFamily: 'relationship',
      temporalState: 'current', confidence: 0.9, importance: 0.5, actorRoles: [],
      sourceRefs: sources.map(source => source.external_id),
    },
    sourceRefs: sources.map(source => source.external_id), sourceIds, knownAt: primarySource.known_at,
  });
  return { database, repository, source: primarySource, sources, memory, request };
}

function bindOtherPerson(repository, actorKey, entityId, displayName = '') {
  repository.upsertEntity({ id: entityId, agentId, kind: 'person', canonicalName: displayName || entityId });
  repository.bindActorEntity({ agentId, actorRole: 'other', actorKey, entityId, displayName });
  return entityId;
}

test('relationship counterpart_name routes through unified batch review (clean bypass, confirm, fix, not_a_name, token guard, and dedup batching)', async t => {
  const relRow = (value, scope = '') => ({
    row: { relationType: 'naming', namingType: 'counterpart_name', direction: 'holder_to_counterpart', duration: 'ongoing', value, scope },
  });

  // (1) Clean literal counterpart_name -> 0 review calls, writes person_fact_index directly
  {
    const database = openMemoryDatabase(':memory:');
    const repository = new MemoryRepository(database);
    t.after(() => database.close());
    bindUserPerson(repository, 'u-rel-clean');
    const sisterId = bindOtherPerson(repository, 'sister', 'p-sister-clean', '妹妹');
    const fixture = setupRelationshipRequest({
      database, repository, suffix: '1', counterpartKey: 'sister', counterpartEntityId: sisterId,
      content: '我妹妹叫余真。',
    });
    const calls = [];
    const result = await processStateAnalysisRequest({
      agentId, repository, requestId: fixture.request.id,
      generator: async call => {
        assertMemoryTaskRequest(call);
        calls.push(call.schemaName);
        return stateJudgmentFixture(call, () => relRow('余真'));
      },
    });
    assert.deepEqual(calls, ['memory-state-judgment-v1']);
    assert.equal(result.proposal?.review_state, 'pending');
    assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: sisterId, dimension: 'counterpart_name' }).map(f => f.name_text), ['余真']);
  }

  // (2) Inferred non-literal counterpart_name ("何师傅" / "林远") -> 1 review confirm, succeeds without invalid-citation fallback
  for (const [idx, scenario] of [
    { content: '楼下修车师傅姓何。', value: '何师傅', key: 'mechanic', label: '修车师傅' },
    { content: '他姓林名远。', value: '林远', key: 'friend', label: '朋友' },
  ].entries()) {
    const database = openMemoryDatabase(':memory:');
    const repository = new MemoryRepository(database);
    t.after(() => database.close());
    bindUserPerson(repository, `u-rel-infer-${idx}`);
    const otherId = bindOtherPerson(repository, scenario.key, `p-rel-infer-${idx}`, scenario.label);
    const fixture = setupRelationshipRequest({
      database, repository, suffix: String(idx + 1), counterpartKey: scenario.key, counterpartEntityId: otherId,
      counterpartLabel: scenario.label, content: scenario.content,
    });
    const calls = [];
    const result = await processStateAnalysisRequest({
      agentId, repository, requestId: fixture.request.id,
      generator: async call => {
        assertMemoryTaskRequest(call);
        calls.push({ schemaName: call.schemaName, reviewStage: call.reviewStage, input: JSON.parse(call.input) });
        if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
          return reviewReply([{ itemId: 'r1', decision: 'confirm', value: scenario.value }], { requestId: `rev-rel-${idx}` });
        }
        return stateJudgmentFixture(call, () => relRow(scenario.value));
      },
    });
    assert.deepEqual(calls.map(c => c.schemaName), ['memory-state-judgment-v1', NAME_ADDRESS_REVIEW_SCHEMA_NAME]);
    assert.equal(calls[1].reviewStage, 'state_identity');
    assert.equal(calls[1].input.items[0].identityField, 'counterpart_name');
    assert.equal(result.status, 'proposal-pending');
    assert.equal(result.proposal?.review_state, 'pending');
    assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: otherId, dimension: 'counterpart_name' }).map(f => f.name_text), [scenario.value]);
  }

  // (3) Context-polluted counterpart_name -> fix splits bare name & scope
  {
    const database = openMemoryDatabase(':memory:');
    const repository = new MemoryRepository(database);
    t.after(() => database.close());
    bindUserPerson(repository, 'u-rel-fix');
    const sisterId = bindOtherPerson(repository, 'sister', 'p-sister-fix', '妹妹');
    const fixture = setupRelationshipRequest({
      database, repository, suffix: '1', counterpartKey: 'sister', counterpartEntityId: sisterId,
      content: '我妹妹在设计工作室的正式图纸上署余真。',
    });
    const result = await processStateAnalysisRequest({
      agentId, repository, requestId: fixture.request.id,
      generator: async call => {
        assertMemoryTaskRequest(call);
        if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
          return reviewReply([{ itemId: 'r1', decision: 'fix', value: '余真', scope: '设计工作室的正式图纸' }]);
        }
        return stateJudgmentFixture(call, () => relRow('设计工作室的正式图纸仍署余真'));
      },
    });
    assert.equal(result.proposal?.review_state, 'pending');
    const draft = readReportedStateDraft(repository.getMemory(result.proposal.resultMemoryId));
    assert.equal(draft.relationshipView.valueText, '余真');
    assert.equal(draft.relationshipView.scopeLabel, '设计工作室的正式图纸');
    assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: sisterId, dimension: 'counterpart_name' }).map(f => f.name_text), ['余真']);
  }

  // (4) Non-name statement -> not_a_name drops proposal without polluting person_fact_index
  {
    const database = openMemoryDatabase(':memory:');
    const repository = new MemoryRepository(database);
    t.after(() => database.close());
    bindUserPerson(repository, 'u-rel-not');
    const otherId = bindOtherPerson(repository, 'mechanic', 'p-mech-not', '修车师傅');
    const fixture = setupRelationshipRequest({
      database, repository, suffix: '1', counterpartKey: 'mechanic', counterpartEntityId: otherId,
      counterpartLabel: '修车师傅', content: '楼下修车师傅从来不在账单上署名。',
    });
    const result = await processStateAnalysisRequest({
      agentId, repository, requestId: fixture.request.id,
      generator: async call => (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME
        ? reviewReply([{ itemId: 'r1', decision: 'not_a_name' }])
        : stateJudgmentFixture(call, () => relRow('从来不在账单上署名'))),
    });
    assert.equal(result.proposal, null);
    assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: otherId }), []);
  }

  // (5) Token leakage ⟦P1⟧ in value -> still rejected at binding without invoking review
  {
    const database = openMemoryDatabase(':memory:');
    const repository = new MemoryRepository(database);
    t.after(() => database.close());
    bindUserPerson(repository, 'u-rel-tok');
    const sisterId = bindOtherPerson(repository, 'sister', 'p-sister-tok', '妹妹');
    const fixture = setupRelationshipRequest({
      database, repository, suffix: '1', counterpartKey: 'sister', counterpartEntityId: sisterId,
      content: '我妹妹叫余真。',
    });
    const calls = [];
    const result = await processStateAnalysisRequest({
      agentId, repository, requestId: fixture.request.id,
      generator: async call => {
        calls.push(call.schemaName);
        return stateJudgmentFixture(call, () => relRow('⟦P1⟧'));
      },
    });
    assert.deepEqual(calls, ['memory-state-judgment-v1']);
    assert.equal(result.proposal, null);
    assert.equal(result.reason, 'all-observations-dropped-invalid-citation');
    assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: sisterId }), []);
  }

  // (6) Multiple triggered counterpart_name tasks merge into 1 review call with deduplicated shared source and same-lane predecessor merged onto counterpart
  {
    const database = openMemoryDatabase(':memory:');
    const repository = new MemoryRepository(database);
    t.after(() => database.close());
    const userId = bindUserPerson(repository, 'u-rel-batch', '用户本人');
    const sisterId = bindOtherPerson(repository, 'sister', 'p-sister-batch', '妹妹');
    const mechanicId = bindOtherPerson(repository, 'mechanic', 'p-mech-batch', '修车师傅');
    const sourceMetadata = { speakerIdentity: { actorRole: 'user', actorKey: 'user' } };
    const sharedSrc = repository.upsertSource({
      agentId, sourceKind: 'transcript-message', externalId: 'rel-shared-src',
      occurredAt: '2026-07-10T10:00:00Z', knownAt: '2026-07-10T10:00:00Z', recordedAt: '2026-07-10T10:01:00Z',
      speaker: '用户', content: '楼下修车师傅姓何，我妹妹设计工作室的图纸落款署余真。', metadata: sourceMetadata,
    });
    // t1: clean predecessor for sister in same lane -> should merge "余真" onto sister, NOT onto user
    setupRelationshipRequest({
      database, repository, suffix: '1', batchId: 'rel-batch-merge', counterpartKey: 'sister', counterpartEntityId: sisterId,
      counterpartLabel: '妹妹', sourceAt: '2026-07-10T09:00:00Z', content: '我妹妹叫余真。',
    });
    // t2: triggered counterpart_name for sister sharing sharedSrc
    setupRelationshipRequest({
      database, repository, suffix: '2', batchId: 'rel-batch-merge', counterpartKey: 'sister', counterpartEntityId: sisterId,
      counterpartLabel: '妹妹', sourceAt: '2026-07-10T10:00:00Z', extraSources: [sharedSrc],
    });
    // t3: triggered counterpart_name for mechanic sharing sharedSrc
    setupRelationshipRequest({
      database, repository, suffix: '3', batchId: 'rel-batch-merge', counterpartKey: 'mechanic', counterpartEntityId: mechanicId,
      counterpartLabel: '修车师傅', sourceAt: '2026-07-10T10:05:00Z', extraSources: [sharedSrc],
    });

    const calls = [];
    const batch = await processPendingStateAnalysisRequests({
      agentId, repository,
      generator: async call => {
        assertMemoryTaskRequest(call);
        calls.push({ schemaName: call.schemaName, input: JSON.parse(call.input) });
        if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
          return reviewReply([
            { itemId: 'r1', decision: 'fix', value: '余真', scope: '设计工作室图纸落款' },
            { itemId: 'r2', decision: 'confirm', value: '何师傅' },
          ]);
        }
        return stateJudgmentFixture(call, (_task, _data, index) => (
          index === 0 ? relRow('余真')
            : index === 1 ? relRow('设计工作室的图纸落款仍署余真')
              : relRow('何师傅')
        ));
      },
    });
    assert.equal(batch.status, 'completed');
    assert.deepEqual(calls.map(c => c.schemaName), ['memory-state-judgment-v1', NAME_ADDRESS_REVIEW_SCHEMA_NAME]);
    const reviewInput = calls[1].input;
    assert.equal(reviewInput.items.length, 2);
    assert.deepEqual(reviewInput.items.map(i => i.identityField), ['counterpart_name', 'counterpart_name']);
    // Shared source appears strictly once
    assert.equal(reviewInput.sourceMessages.filter(m => m.content === sharedSrc.content).length, 1);
    // Predecessor clean name "余真" merged onto sister's people entry, NOT onto user's people entry
    const userEntry = Object.values(reviewInput.people).find(labels => labels.includes('用户'));
    const sisterEntry = Object.values(reviewInput.people).find(labels => labels.includes('余真'));
    assert.ok(sisterEntry && sisterEntry !== userEntry);
    assert.equal(userEntry.includes('余真'), false);
    assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: userId }), []);
    const sisterFacts = listPersonFacts(repository, agentId, { holderEntityId: sisterId, dimension: 'counterpart_name' });
    assert.ok(sisterFacts.length >= 1 && sisterFacts.every(f => f.name_text === '余真'));
    assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: mechanicId, dimension: 'counterpart_name' }).map(f => f.name_text), ['何师傅']);
  }
});

test('Stage-1 checkpoint decouples from Stage-2 review (single-task retry, multi-lane isolation, and nullable optional review fields)', async t => {
  // (1) Single triggered task: round 1 review malformed -> retry-pending; round 2 review succeeds with 0 extra Stage-1 calls
  {
    const root = setupIdentityRequest({ content: '正式图纸落款署陈思远。' });
    t.after(() => root.database.close());
    const userId = bindUserPerson(root.repository, 'u-ckpt-single');
    let stage1Calls = 0;
    let reviewCalls = 0;
    const generator = async call => {
      assertMemoryTaskRequest(call);
      if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        reviewCalls++;
        if (reviewCalls === 1) return reviewReply([{ itemId: 'r1', decision: 'fix', value: '', scope: '正式图纸落款' }]);
        return reviewReply([{ itemId: 'r1', decision: 'fix', value: '陈思远', scope: '正式图纸落款' }], { requestId: 'rev-ckpt-ok' });
      }
      stage1Calls++;
      return stateJudgmentFixture(call, () => ({ row: { value: '工作室的正式图纸仍署陈思远', scope: '' } }));
    };

    const first = await processStateAnalysisRequest({ agentId, repository: root.repository, requestId: root.request.id, generator });
    assert.equal(first.status, 'retry-pending');
    assert.equal(stage1Calls, 1);
    assert.equal(reviewCalls, 1);

    const second = await processStateAnalysisRequest({ agentId, repository: root.repository, requestId: root.request.id, generator });
    assert.equal(second.status, 'proposal-pending');
    assert.equal(stage1Calls, 1);
    assert.equal(reviewCalls, 2);
    const claim = readReportedStateDraft(root.repository.getMemory(second.proposal.resultMemoryId)).identityClaim;
    assert.equal(claim.valueText, '陈思远');
    assert.equal(claim.scope.valueScope, '正式图纸落款');
    assert.deepEqual(listPersonFacts(root.repository, agentId, { holderEntityId: userId, dimension: 'name' }).map(f => f.name_text), ['陈思远']);
    const [run] = root.repository.listStateAnalysisRuns(agentId, { analysisRequestId: root.request.id });
    assert.equal(run.metadata.firstStageReplayed, true);
    assert.equal(run.metadata.judgmentDiagnostics.nameAddressReview.requestId, 'rev-ckpt-ok');
  }

  // (2) 3 concurrent tasks across different lanes (2 triggered + 1 clean): bad item isolated and retried with strictly 1 total Stage-1 call
  {
    const database = openMemoryDatabase(':memory:');
    const repository = new MemoryRepository(database);
    t.after(() => database.close());
    bindUserPerson(repository, 'u-ckpt-multi');
    const otherA = bindOtherPerson(repository, 'friend_a', 'p-ckpt-a', '朋友甲');
    const otherB = bindOtherPerson(repository, 'friend_b', 'p-ckpt-b', '朋友乙');
    const otherC = bindOtherPerson(repository, 'friend_c', 'p-ckpt-c', '朋友丙');
    const sourceMetadata = { speakerIdentity: { actorRole: 'user', actorKey: 'user' } };

    // Lane 1 (clean): friend_c alias
    setupIdentityRequest({
      database, repository, suffix: '1', batchId: 'ckpt-iso', sourceMetadata,
      subjectRole: 'other', subjectKey: 'friend_c', subjectName: '朋友丙',
      targetLabel: '昵称', targetSpec: { identityField: 'alias', fieldCardinality: 'single' },
      sourceAt: '2026-07-10T10:00:00Z', content: '大家平时叫朋友丙阿远。',
    });
    // Lane 2 (healthy triggered): friend_a name
    setupIdentityRequest({
      database, repository, suffix: '2', batchId: 'ckpt-iso', sourceMetadata,
      subjectRole: 'other', subjectKey: 'friend_a', subjectName: '朋友甲',
      targetLabel: '姓名', targetSpec: { identityField: 'name', fieldCardinality: 'single' },
      sourceAt: '2026-07-10T10:01:00Z', content: '朋友甲正式图纸落款署林远。',
    });
    // Lane 3 (malformed round-1 review, succeeds round-2): friend_b name
    setupIdentityRequest({
      database, repository, suffix: '3', batchId: 'ckpt-iso', sourceMetadata,
      subjectRole: 'other', subjectKey: 'friend_b', subjectName: '朋友乙',
      targetLabel: '姓名', targetSpec: { identityField: 'name', fieldCardinality: 'single' },
      sourceAt: '2026-07-10T10:02:00Z', content: '朋友乙画册落款署苏明。',
    });

    let stage1Calls = 0;
    let reviewCalls = 0;
    const batch = await processPendingStateAnalysisRequests({
      agentId, repository,
      generator: async call => {
        assertMemoryTaskRequest(call);
        if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
          reviewCalls++;
          const input = JSON.parse(call.input);
          if (reviewCalls === 1) {
            return reviewReply([
              { itemId: 'r1', decision: 'fix', value: '林远', scope: '正式图纸落款' },
              { itemId: 'r2', decision: 'fix', value: '', scope: '画册落款' },
            ]);
          }
          assert.equal(input.items.length, 1);
          return reviewReply([{ itemId: 'r1', decision: 'fix', value: '苏明', scope: '画册落款' }]);
        }
        stage1Calls++;
        return stateJudgmentFixture(call, (_task, _data, index) => (
          index === 0 ? { row: { value: '阿远', scope: '' } }
            : index === 1 ? { row: { value: '正式图纸落款仍署林远', scope: '' } }
              : { row: { value: '画册落款仍署苏明', scope: '' } }
        ));
      },
    });

    assert.equal(batch.status, 'completed');
    assert.equal(stage1Calls, 1);
    assert.equal(reviewCalls, 2);
    assert.equal(batch.results[0].automaticRetries, 0);
    assert.equal(batch.results[1].automaticRetries, 0);
    assert.equal(batch.results[2].automaticRetries, 1);
    assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: otherC, dimension: 'alias' }).map(f => f.name_text), ['阿远']);
    assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: otherA, dimension: 'name' }).map(f => f.name_text), ['林远']);
    assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: otherB, dimension: 'name' }).map(f => f.name_text), ['苏明']);
  }

  // (3) Nullable optional fields (value: null, scope: null) in review reply pass on first try with 0 retries
  {
    const root = setupIdentityRequest({ content: '大家正式场合都称我为国际结构工程协会终身荣誉首席设计师。' });
    t.after(() => root.database.close());
    bindUserPerson(root.repository, 'u-ckpt-null');
    let reviewCalls = 0;
    const res = await processStateAnalysisRequest({
      agentId, repository: root.repository, requestId: root.request.id,
      generator: async call => {
        assertMemoryTaskRequest(call);
        if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
          reviewCalls++;
          const output = { items: [{ itemId: 'r1', decision: 'confirm', value: null, scope: null }] };
          validateMemoryTaskOutput(call, output);
          return { model: 'review-model', output };
        }
        return stateJudgmentFixture(call, () => ({ row: { value: '国际结构工程协会终身荣誉首席设计师', scope: '' } }));
      },
    });
    assert.equal(res.status, 'proposal-pending');
    assert.equal(reviewCalls, 1);
  }
});

test('concurrent display-name update on shared speaker does not stale Stage-2 review while substantive relationship changes still trigger stale', async t => {
  const sourceMetadata = { speakerIdentity: { actorRole: 'user', actorKey: 'user' } };

  // (1) Positive: concurrent alias commit on shared speaker (identity lane) while relationship counterpart_name is in Stage-2 review
  {
    const database = openMemoryDatabase(':memory:');
    const repository = new MemoryRepository(database);
    t.after(() => database.close());
    const userId = bindUserPerson(repository, 'u-conc-ok', '原名');
    const sisterId = bindOtherPerson(repository, 'sister', 'p-conc-sister', '妹妹');

    const relReq = setupRelationshipRequest({
      database, repository, suffix: '1', batchId: 'conc-pos', sourceMetadata,
      counterpartKey: 'sister', counterpartEntityId: sisterId, counterpartLabel: '妹妹',
      sourceAt: '2026-07-10T10:00:00Z', content: '我妹妹在设计工作室的正式图纸上署余真。',
    });
    const userAliasReq = setupIdentityRequest({
      database, repository, suffix: '2', batchId: 'conc-pos', sourceMetadata,
      subjectRole: 'user', subjectKey: 'user', subjectName: '用户',
      targetLabel: '昵称', targetSpec: { identityField: 'alias', fieldCardinality: 'single' },
      sourceAt: '2026-07-10T10:05:00Z', content: '平时大家叫我阿远。',
    });

    const reviewStarted = Promise.withResolvers();
    const aliasCommitted = Promise.withResolvers();
    const batch = await processPendingStateAnalysisRequests({
      agentId, repository,
      onProposal: proposal => {
        if (proposal.metadata?.stateAnalysisRequestId === userAliasReq.request.id) aliasCommitted.resolve();
      },
      generator: async call => {
        assertMemoryTaskRequest(call);
        if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
          reviewStarted.resolve();
          // Wait until the concurrent identity lane commits the alias for shared speaker `user`
          await new Promise(resolve => {
            const check = () => (listPersonFacts(repository, agentId, { holderEntityId: userId, dimension: 'alias' }).length
              ? resolve() : setTimeout(check, 5));
            check();
          });
          return reviewReply([{ itemId: 'r1', decision: 'fix', value: '余真', scope: '设计工作室的正式图纸' }]);
        }
        if (call.stateFamily === 'identity') {
          await reviewStarted.promise;
          return stateJudgmentFixture(call, () => ({ row: { value: '阿远', scope: '' } }));
        }
        return stateJudgmentFixture(call, () => ({
          row: { relationType: 'naming', namingType: 'counterpart_name', direction: 'holder_to_counterpart', duration: 'ongoing', value: '设计工作室的正式图纸仍署余真', scope: '' },
        }));
      },
    });
    const relResult = batch.results.find(r => r.request?.id === relReq.request.id);
    assert.equal(relResult.status, 'proposal-pending');
    assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: userId, dimension: 'alias' }).map(f => f.name_text), ['阿远']);
    assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: sisterId, dimension: 'counterpart_name' }).map(f => f.name_text), ['余真']);
  }

  // (2) Guardrail: substantive relationship graph change during Stage-2 review still strictly defers with STATE_ANALYSIS_INPUT_CHANGED
  {
    const database = openMemoryDatabase(':memory:');
    const repository = new MemoryRepository(database);
    t.after(() => database.close());
    const userId = bindUserPerson(repository, 'u-conc-rel', '用户');
    const friendId = bindOtherPerson(repository, 'friend', 'p-conc-friend-rel', '朋友');

    const friendReq = setupIdentityRequest({
      database, repository, suffix: '1', batchId: 'conc-neg', sourceMetadata,
      subjectRole: 'other', subjectKey: 'friend', subjectName: '朋友',
      targetLabel: '姓名', targetSpec: { identityField: 'name', fieldCardinality: 'single' },
      sourceAt: '2026-07-10T10:00:00Z', content: '朋友正式图纸落款署林远。',
    });
    setupRelationshipRequest({
      database, repository, suffix: '2', batchId: 'conc-neg', sourceMetadata,
      counterpartKey: 'friend', counterpartEntityId: friendId, counterpartLabel: '朋友',
      sourceAt: '2026-07-10T10:05:00Z', content: '林远是我亲妹妹。',
    });

    const reviewStarted = Promise.withResolvers();
    const batch = await processPendingStateAnalysisRequests({
      agentId, repository,
      generator: async call => {
        assertMemoryTaskRequest(call);
        if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
          reviewStarted.resolve();
          await new Promise(resolve => {
            const check = () => (listPersonFacts(repository, agentId, { holderEntityId: userId, factKind: 'relationship' }).length
              ? resolve() : setTimeout(check, 5));
            check();
          });
          return reviewReply([{ itemId: 'r1', decision: 'fix', value: '林远', scope: '正式图纸落款' }]);
        }
        if (call.stateFamily === 'relationship') {
          await reviewStarted.promise;
          return stateJudgmentFixture(call, () => ({
            row: { relationType: 'role', roleCode: 'younger_sister', direction: 'holder_to_counterpart', duration: 'ongoing', value: '妹妹' },
          }));
        }
        return stateJudgmentFixture(call, () => ({ row: { value: '正式图纸落款仍署林远', scope: '' } }));
      },
    });
    const friendResult = batch.results.find(r => r.request?.id === friendReq.request.id);
    assert.equal(friendResult.status, 'deferred');
    assert.equal(friendResult.reason, 'STATE_ANALYSIS_INPUT_CHANGED');
  }
});
