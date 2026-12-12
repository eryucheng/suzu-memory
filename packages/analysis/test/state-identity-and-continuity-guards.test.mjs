import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MemoryRepository,
  openMemoryDatabase,
  listPersonFacts,
  readReportedStateDraft,
} from '@suzu-memory/core';
import {
  NAME_ADDRESS_REVIEW_SCHEMA_NAME,
  inspectStateJudgmentResults,
  processStateAnalysisRequest,
  processPendingStateAnalysisRequests,
  buildPreferenceEvidenceSnapshot,
  rankEventContinuityCandidates,
  prepareEventContinuity,
  applyEventContinuity,
  eventContinuityModelSchema,
} from '../src/index.mjs';
import { STATE_FAMILY_POLICY } from '../src/state-family-policy.mjs';
import { stateJudgmentFixture } from './state-judgment-fixture.mjs';

const agentId = 'analysis-guards-agent';

const kindByFamily = {
  identity: 'fact',
  belief: 'belief_state',
  preference: 'preference',
  habit: 'belief_state',
  disposition: 'belief_state',
  value: 'belief_state',
  goal: 'plan',
  capability: 'fact',
  relationship: 'relationship',
  affective_association: 'belief_state',
  self_concept: 'belief_state',
  condition: 'fact',
};

function setupRequest({
  database: existingDatabase = null,
  repository: existingRepository = null,
  suffix = '1',
  stateFamily = 'identity',
  targetLabel = '称呼',
  targetSpec = {},
  representationLayer = 'reported',
  evidenceMode = 'explicit',
  content = '我的名字是苏洛。',
  subjectRole = 'user',
  subjectKey = 'user',
  subjectName = '用户',
  sourceAt = '2026-07-10T12:00:00.000Z',
  createdAt = '2026-07-11T02:01:00.000Z',
  batchId,
  requestMetadata = {},
  sourceMetadata = { speakerIdentity: { actorRole: 'user', actorKey: 'user' } },
  canonicalKey,
} = {}) {
  const database = existingDatabase || openMemoryDatabase(':memory:');
  const repository = existingRepository || new MemoryRepository(database);
  const source = repository.upsertSource({
    agentId,
    sourceKind: 'transcript-message',
    externalId: `msg-${stateFamily}-${suffix}`,
    occurredAt: sourceAt,
    knownAt: sourceAt,
    recordedAt: '2026-07-11T02:00:00.000Z',
    speaker: '用户',
    content,
    metadata: sourceMetadata,
  });
  const memory = repository.upsertMemory({
    id: `utt-${stateFamily}-${suffix}`,
    agentId,
    kind: 'utterance',
    layer: 'evidence',
    content,
    subjectRole,
    subjectKey,
    reality: 'real',
    evidenceMode: 'imported',
    temporalState: 'historical',
    eventStart: sourceAt,
    knownAt: sourceAt,
    recordedAt: '2026-07-11T02:00:00.000Z',
    actorRoles: [{ role: 'speaker', actorRole: subjectRole, actorKey: subjectKey, isPrimary: true, confidence: 1 }],
  });
  repository.linkSource(memory.id, source.id, 'verbatim', {
    authority: 'verbatim_record',
    sourceTrust: 1,
    evidenceStrength: 1,
  });
  const key = canonicalKey || `${subjectKey}:${stateFamily}:target-${suffix}`;
  const request = repository.recordStateAnalysisRequest({
    agentId,
    batchId: batchId || `batch-${stateFamily}-${suffix}`,
    candidateIndex: Number(suffix) || 0,
    stateFamily,
    subjectRole,
    subjectKey,
    canonicalKey: key,
    targetLabel,
    targetSpec,
    representationLayer,
    evidenceMode,
    memoryIds: [memory.id],
    sourceIds: [source.id],
    metadata: { subjectName, ...requestMetadata },
    createdAt,
  });
  repository.recordIngestionDecision({
    agentId,
    batchId: request.batch_id,
    candidateIndex: request.candidate_index,
    decision: 'store',
    resultStatus: 'analysis_pending',
    candidate: {
      kind: kindByFamily[stateFamily] || 'fact',
      title: targetLabel,
      content,
      subjectRole,
      subjectName,
      canonicalKey: key,
      reality: 'real',
      evidenceMode,
      stateFamily,
      temporalState: 'current',
      confidence: 0.9,
      importance: 0.5,
      actorRoles: [],
      sourceRefs: [source.external_id],
    },
    sourceRefs: [source.external_id],
    sourceIds: [source.id],
    knownAt: source.known_at,
  });
  return { database, repository, source, memory, request };
}

function bindUser(repository, entityId = 'user-entity', displayName = '用户') {
  repository.upsertEntity({ id: entityId, agentId, kind: 'person', canonicalName: displayName });
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'user', entityId, displayName });
  return entityId;
}

test('archived hasExtractedRelationship path runs reviewStateIdentityBatch for suspicious counterpart_name and blocks dirty writes', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  bindUser(repository, 'u-arch');
  const peerA = repository.upsertEntity({ id: 'peer-a', agentId, kind: 'person', canonicalName: 'peer-a' });
  const peerB = repository.upsertEntity({ id: 'peer-b', agentId, kind: 'person', canonicalName: 'peer-b' });
  const peerC = repository.upsertEntity({ id: 'peer-c', agentId, kind: 'person', canonicalName: 'peer-c' });
  const peerD = repository.upsertEntity({ id: 'peer-d', agentId, kind: 'person', canonicalName: 'peer-d' });

  const makeArchivedRel = (suffix, peer, value, content) => setupRequest({
    database,
    repository,
    suffix,
    stateFamily: 'relationship',
    targetLabel: '对端称呼',
    targetSpec: {
      relationshipDimension: 'naming',
      direction: 'holder_to_counterpart',
      counterpartRole: 'other',
      counterpartKey: `entity:${peer.id}`,
      counterpartEntityId: peer.id,
      counterpartKind: 'person',
      counterpartLabel: peer.canonical_name,
    },
    content,
    sourceAt: `2026-07-10T1${suffix}:00:00.000Z`,
    requestMetadata: {
      relationshipJudgment: {
        link: 'none',
        change: 'start',
        verdict: 'assertion',
        confidence: 0.96,
        basis: 'self_report',
        stance: 'affirm',
        direction: 'holder_to_counterpart',
        duration: 'ongoing',
        value,
        scope: '',
        namingType: 'counterpart_name',
        temporalState: 'current',
      },
      extractionReceipt: { model: 'archive', requestId: `archive-${suffix}` },
    },
  });

  // 1) Suspicious counterpart_name -> review fixes it into bare name + scope
  const fixReq = makeArchivedRel('1', peerA, '画室正式图纸落款署陈思远', '她画室正式图纸落款署陈思远。');
  const reviewCalls1 = [];
  const res1 = await processStateAnalysisRequest({
    agentId,
    repository,
    requestId: fixReq.request.id,
    generator: async call => {
      reviewCalls1.push(call.schemaName);
      assert.equal(call.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      return { model: 'review-model', output: { items: [{ itemId: 'r1', decision: 'fix', value: '陈思远', scope: '画室正式图纸落款' }] } };
    },
  });
  assert.deepEqual(reviewCalls1, [NAME_ADDRESS_REVIEW_SCHEMA_NAME]);
  assert.equal(res1.status, 'proposal-pending');
  assert.deepEqual(
    listPersonFacts(repository, agentId, { holderEntityId: peerA.id, dimension: 'counterpart_name' }).map(f => f.name_text),
    ['陈思远'],
  );

  // 2) Suspicious counterpart_name judged not_a_name -> blocked from person_fact_index
  const rejectReq = makeArchivedRel('2', peerB, '楼下老铺子旁边卖早餐的那位', '我跟楼下老铺子旁边卖早餐的那位聊过天。');
  const res2 = await processStateAnalysisRequest({
    agentId,
    repository,
    requestId: rejectReq.request.id,
    generator: async call => {
      assert.equal(call.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      return { model: 'review-model', output: { items: [{ itemId: 'r1', decision: 'not_a_name' }] } };
    },
  });
  assert.equal(res2.proposal, null);
  assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: peerB.id, dimension: 'counterpart_name' }), []);

  // 3) Clean counterpart_name -> 0 model calls
  const cleanReq = makeArchivedRel('3', peerC, '林岚', '她叫林岚。');
  let cleanCalls = 0;
  const res3 = await processStateAnalysisRequest({
    agentId,
    repository,
    requestId: cleanReq.request.id,
    generator: async () => { cleanCalls++; },
  });
  assert.equal(cleanCalls, 0);
  assert.equal(res3.status, 'proposal-pending');
  assert.deepEqual(
    listPersonFacts(repository, agentId, { holderEntityId: peerC.id, dimension: 'counterpart_name' }).map(f => f.name_text),
    ['林岚'],
  );

  // 4) Suspicious counterpart_name without generator -> cannot bypass review into person_fact_index
  const noGenReq = makeArchivedRel('4', peerD, '画室正式图纸落款署沈清河', '他画室正式图纸落款署沈清河。');
  const res4 = await processStateAnalysisRequest({
    agentId,
    repository,
    requestId: noGenReq.request.id,
  });
  assert.equal(res4.status, 'retry-pending');
  assert.equal(res4.proposal, null);
  assert.deepEqual(listPersonFacts(repository, agentId, { holderEntityId: peerD.id, dimension: 'counterpart_name' }), []);
});

test('event-continuity ignores concurrent display-name updates and separates stale person-graph changes from invalid person references', async t => {
  const makeFixture = () => {
    const database = openMemoryDatabase(':memory:');
    t.after(() => database.close());
    const repository = new MemoryRepository(database);
    const owner = repository.upsertEntity({ id: 'owner', agentId, kind: 'person', canonicalName: '用户' });
    repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'user', entityId: owner.id, displayName: '用户' });
    const peer = repository.upsertEntity({ id: 'peer', agentId, kind: 'person', canonicalName: 'peer' });
    const seedEvent = (id, title, content, day) => {
      const memory = repository.upsertMemory({
        id, agentId, kind: 'event', layer: 'episodic', title,
        content: { text: content, personSpans: [{ entity_id: peer.id, start_utf16: 0, end_utf16: 2 }] },
        subjectRole: 'user', subjectKey: 'user', reality: 'real', worldId: 'room', worldFrame: 'physical',
        knownAt: `2026-09-0${day}T08:00:00.000Z`,
      });
      const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content });
      repository.linkSource(memory.id, source.id);
      return memory;
    };
    seedEvent('hist-1', '讨论方案', '人物提出整理旅行清单。', 1);
    repository.bindEventContinuity({
      agentId, memoryId: 'hist-1', resolution: 'new', rationale: '初始事件', contentHash: 'h1',
    });
    seedEvent('ev-1', '确认方案', '人物继续完善旅行清单。', 2);
    const selection = rankEventContinuityCandidates({ repository, agentId, memoryIds: ['ev-1'] });
    const prepared = prepareEventContinuity({ repository, agentId, selection, historyMemoryIds: ['hist-1'] });
    return { repository, owner, peer, prepared };
  };

  // Scenario 1: concurrent display-name/alias addition does NOT trigger repair
  {
    const { repository, owner, prepared } = makeFixture();
    let repairCalled = 0;
    const report = await applyEventContinuity({
      repository,
      agentId,
      prepared,
      generator: async () => {
        // Concurrent identity alias write for owner during model call
        const aliasSource = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'alias-now', content: '我叫苏洛。' });
        const aliasMem = repository.upsertMemory({
          id: 'alias-now', agentId, kind: 'fact', layer: 'semantic', stateFamily: 'identity',
          statePhase: 'active', representationLayer: 'reported', temporalState: 'current',
          subjectRole: 'user', subjectKey: 'user', canonicalKey: 'user:name', content: '我叫苏洛。',
          metadata: { reportedStateDraft: { holderEntityId: owner.id, identityClaim: { identityField: 'name', valueText: '苏洛' } } },
        });
        repository.linkSource(aliasMem.id, aliasSource.id);
        return {
          output: { matches: [{ memoryId: 'ev-1', resolution: 'matched', candidateId: 'hist-1', relation: 'same_thread' }] },
        };
      },
      repairGenerator: async () => { repairCalled++; throw new Error('repair should not be called'); },
    });
    assert.equal(repairCalled, 0);
    assert.equal(report.status, 'completed');
    assert.equal(report.repair.requested, 0);
    assert.equal(repository.getMemory('ev-1').metadata.eventContinuity.resolution, 'matched');
  }

  // Scenario 2a: concurrent substantive relationship change with settlePartial=false throws stale error without repair
  {
    const { repository, owner, peer, prepared } = makeFixture();
    let repairCalled = 0;
    const mutatePersonGraph = () => {
      const relSource = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'rel-now', content: '她是我姐姐。' });
      const relMem = repository.upsertMemory({
        id: 'rel-now', agentId, kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
        statePhase: 'active', representationLayer: 'reported', temporalState: 'current',
        subjectRole: 'user', subjectKey: 'user', canonicalKey: 'user:sister', content: '她是我姐姐。',
        metadata: {
          reportedStateDraft: {
            holderEntityId: owner.id,
            counterpart: { role: 'other', key: `entity:${peer.id}`, entityId: peer.id, label: '姐姐' },
            relationshipView: { relationType: 'role', roleCode: 'older_sister', polarity: 'affirmed', expressedDirection: 'holder_to_counterpart' },
          },
        },
      });
      repository.linkSource(relMem.id, relSource.id);
    };
    await assert.rejects(
      () => applyEventContinuity({
        repository,
        agentId,
        prepared,
        settlePartial: false,
        generator: async () => {
          mutatePersonGraph();
          return {
            output: { matches: [{ memoryId: 'ev-1', resolution: 'matched', candidateId: 'hist-1', relation: 'same_thread' }] },
          };
        },
        repairGenerator: async () => { repairCalled++; return { output: { matches: [] } }; },
      }),
      error => error.code === 'EVENT_CONTINUITY_INPUT_CHANGED',
    );
    assert.equal(repairCalled, 0);
  }

  // Scenario 2b: concurrent substantive relationship change with settlePartial=true marks expiredMemoryIds without repair or review
  {
    const { repository, owner, peer, prepared } = makeFixture();
    let repairCalled = 0;
    const report = await applyEventContinuity({
      repository,
      agentId,
      prepared,
      settlePartial: true,
      generator: async () => {
        const relSource = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'rel-partial', content: '她是我姐姐。' });
        const relMem = repository.upsertMemory({
          id: 'rel-partial', agentId, kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
          statePhase: 'active', representationLayer: 'reported', temporalState: 'current',
          subjectRole: 'user', subjectKey: 'user', canonicalKey: 'user:sister-partial', content: '她是我姐姐。',
          metadata: {
            reportedStateDraft: {
              holderEntityId: owner.id,
              counterpart: { role: 'other', key: `entity:${peer.id}`, entityId: peer.id, label: '姐姐' },
              relationshipView: { relationType: 'role', roleCode: 'older_sister', polarity: 'affirmed', expressedDirection: 'holder_to_counterpart' },
            },
          },
        });
        repository.linkSource(relMem.id, relSource.id);
        return {
          output: { matches: [{ memoryId: 'ev-1', resolution: 'matched', candidateId: 'hist-1', relation: 'same_thread' }] },
        };
      },
      repairGenerator: async () => { repairCalled++; return { output: { matches: [] } }; },
    });
    assert.equal(repairCalled, 0);
    assert.equal(report.status, 'partial-failure');
    assert.deepEqual(report.expiredMemoryIds, ['ev-1']);
    assert.equal(report.repair.requested, 0);
    assert.equal(report.reviews.length, 0);
  }

  // Scenario 3: genuine invalid person reference ⟦P99⟧ still triggers event-person-reference-invalid repair
  {
    const { repository, prepared } = makeFixture();
    const repairReasons = [];
    const report = await applyEventContinuity({
      repository,
      agentId,
      prepared,
      generator: async () => ({
        output: {
          matches: [{
            memoryId: 'ev-1', resolution: 'matched', candidateId: 'hist-1', relation: 'same_thread',
            rationale: '⟦P99⟧推进了同一件事。',
          }],
        },
      }),
      repairGenerator: async call => {
        const body = JSON.parse(call.input);
        repairReasons.push(...body.validationErrors.flatMap(entry => entry.problems));
        return {
          output: { matches: [{ memoryId: 'ev-1', resolution: 'matched', candidateId: 'hist-1', relation: 'same_thread' }] },
        };
      },
    });
    assert.deepEqual(repairReasons, ['event-person-reference-invalid']);
    assert.equal(report.status, 'completed');
    assert.equal(report.repair.repaired, 1);
  }
});

test('identity multi_item never silently supersedes with unchanged prior values across all 3 failure modes', async t => {
  const seedAlias = async () => {
    const root = setupRequest({
      stateFamily: 'identity',
      targetLabel: '常用称呼',
      targetSpec: { identityField: 'alias', fieldCardinality: 'multi_item' },
      content: '朋友都叫我阿远。',
      suffix: '1',
    });
    t.after(() => root.database.close());
    bindUser(root.repository, 'u-multi');
    const created = await processStateAnalysisRequest({
      agentId,
      repository: root.repository,
      requestId: root.request.id,
      generator: async call => stateJudgmentFixture(call, () => ({
        row: { value: '', values: [{ value: '阿远', scope: '朋友', stance: 'affirm', sourceIds: [], change: 'add', priorValueRef: '' }] },
      })),
    });
    assert.equal(created.proposal?.action, 'create');
    return { ...root, currentMemoryId: created.proposal.resultMemoryId };
  };

  // Mode 1: replace/remove with missing or invalid priorValueRef -> identity-value-reference-unresolved
  {
    const root = await seedAlias();
    const next = setupRequest({
      database: root.database,
      repository: root.repository,
      suffix: '2',
      stateFamily: 'identity',
      targetLabel: '常用称呼',
      targetSpec: { identityField: 'alias', fieldCardinality: 'multi_item' },
      content: '现在改叫思远了。',
      sourceAt: '2026-07-11T05:00:00.000Z',
    });
    const res = await processStateAnalysisRequest({
      agentId,
      repository: root.repository,
      requestId: next.request.id,
      generator: async call => stateJudgmentFixture(call, task => ({
        matchRef: task.candidateIds[0],
        row: {
          value: '',
          change: 'update',
          values: [{ value: '思远', scope: '朋友', stance: 'affirm', sourceIds: [], change: 'replace', priorValueRef: 'v99' }],
        },
        links: [{ from: task.memoryIds[0], to: task.candidateIds[0], relation: 'replaces', overlap: 'exact' }],
      })),
    });
    assert.equal(res.proposal, null);
    assert.equal(res.review.reason, 'identity-value-reference-unresolved');
    assert.equal(root.repository.getMemory(root.currentMemoryId).status, 'active');
  }

  // Mode 2: new value mistakenly put in scalar `value` with empty `values` (non-adds_value replace) -> identity-value-reference-unresolved
  {
    const root = await seedAlias();
    const next = setupRequest({
      database: root.database,
      repository: root.repository,
      suffix: '2',
      stateFamily: 'identity',
      targetLabel: '常用称呼',
      targetSpec: { identityField: 'alias', fieldCardinality: 'multi_item' },
      content: '现在改叫思远了。',
      sourceAt: '2026-07-11T05:00:00.000Z',
    });
    const res = await processStateAnalysisRequest({
      agentId,
      repository: root.repository,
      requestId: next.request.id,
      generator: async call => stateJudgmentFixture(call, task => ({
        matchRef: task.candidateIds[0],
        row: { value: '思远', change: 'update', values: [] },
        links: [{ from: task.memoryIds[0], to: task.candidateIds[0], relation: 'replaces', overlap: 'exact' }],
      })),
    });
    assert.equal(res.proposal, null);
    assert.equal(res.review.reason, 'identity-value-reference-unresolved');
    assert.equal(root.repository.getMemory(root.currentMemoryId).status, 'active');
  }

  // Mode 3: name-address review rejects all newly added multi_item entries as not_a_name -> no-qualified-direct-state-evidence
  {
    const root = await seedAlias();
    const next = setupRequest({
      database: root.database,
      repository: root.repository,
      suffix: '2',
      stateFamily: 'identity',
      targetLabel: '常用称呼',
      targetSpec: { identityField: 'alias', fieldCardinality: 'multi_item' },
      content: '画室正式图纸落款说明不是我的称呼。',
      sourceAt: '2026-07-11T05:00:00.000Z',
    });
    const res = await processStateAnalysisRequest({
      agentId,
      repository: root.repository,
      requestId: next.request.id,
      generator: async call => {
        if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
          return { model: 'review-model', output: { items: [{ itemId: 'r1', decision: 'not_a_name' }] } };
        }
        return stateJudgmentFixture(call, task => ({
          matchRef: task.candidateIds[0],
          row: {
            value: '',
            change: 'none',
            values: [{ value: '画室正式图纸落款说明', scope: '', stance: 'affirm', sourceIds: [], change: 'add', priorValueRef: '' }],
          },
          links: [{ from: task.memoryIds[0], to: task.candidateIds[0], relation: 'adds_value', overlap: 'partial' }],
        }));
      },
    });
    assert.equal(res.proposal, null);
    assert.equal(res.review.reason, 'no-qualified-direct-state-evidence');
    assert.equal(root.repository.getMemory(root.currentMemoryId).status, 'active');
  }
});

test('normalizeFamilyResult strips empty string from optional family enums while rejecting invalid non-empty enums', () => {
  const base = {
    verdict: 'assertion',
    targetMatch: 'exact',
    subjectMatch: 'same',
    basis: 'self_report',
    stance: 'affirm',
    time: 'current',
    change: 'none',
    value: '有效陈述',
    confidence: 0.9,
  };

  const cases = [
    ['preference', 'preference', { scopeKind: 'exact_object', signal: '' }, 'signal'],
    ['relationship', 'relationship', { relationType: 'trust', direction: 'holder_to_counterpart', duration: 'ongoing', roleCode: '', namingType: '' }, 'namingType'],
    ['identity', 'identity', { sensitivity: 'ordinary', duration: '' }, 'duration'],
    ['general', 'disposition', { constraint: 'none', pattern: '' }, 'pattern'],
  ];
  for (const [lane, family, extras, strippedKey] of cases) {
    const declarations = lane === 'general' ? [{ taskId: 't1', family }] : ['t1'];
    const inspected = inspectStateJudgmentResults(lane, {
      results: [{ taskId: 't1', ...(lane === 'general' && { family }), observations: [{ ...base, ...extras }] }],
    }, declarations);
    assert.deepEqual(inspected.validTaskIds, ['t1'], `${family} should accept empty optional enum ${strippedKey}`);
    assert.equal(Object.hasOwn(inspected.results.get('t1').observations[0], strippedKey), false);
  }

  const invalid = inspectStateJudgmentResults('preference', {
    results: [{ taskId: 't1', observations: [{ ...base, scopeKind: 'exact_object', signal: 'bogus_signal' }] }],
  }, ['t1']);
  assert.deepEqual(invalid.invalidTaskIds, ['t1']);
});

test('end-to-end action table alignment for goal/relationship correct_attribution and self_concept retire', async t => {
  assert.equal(STATE_FAMILY_POLICY.self_concept.end, 'retire');

  // 1) goal correct_attribution
  {
    const root = setupRequest({ stateFamily: 'goal', targetLabel: '参加马拉松', content: '我打算今年参加马拉松。', suffix: '1' });
    t.after(() => root.database.close());
    const created = await processStateAnalysisRequest({
      agentId, repository: root.repository, requestId: root.request.id,
      generator: async call => stateJudgmentFixture(call, () => ({ row: { intent: 'plan' } })),
    });
    assert.equal(created.proposal?.action, 'create');
    const fix = setupRequest({
      database: root.database, repository: root.repository, stateFamily: 'goal',
      targetLabel: '参加马拉松', content: '那是别人要跑马拉松，我从来没说过我要跑。', suffix: '2', sourceAt: '2026-07-11T05:00:00.000Z',
    });
    const corrected = await processStateAnalysisRequest({
      agentId, repository: root.repository, requestId: fix.request.id,
      generator: async call => stateJudgmentFixture(call, task => ({
        matchRef: task.candidateIds[0],
        row: { stance: 'deny', change: 'correct_attribution', intent: 'none' },
        links: [{ from: task.memoryIds[0], to: task.candidateIds[0], relation: 'replaces', overlap: 'exact' }],
      })),
    });
    assert.equal(corrected.proposal?.action, 'correct_attribution');
    assert.equal(root.repository.getMemory(created.proposal.resultMemoryId).status, 'disputed');
  }

  // 2) relationship correct_attribution
  {
    const root = setupRequest({
      stateFamily: 'relationship', targetLabel: '信任', content: '我非常信任林知夏。', suffix: '1',
      targetSpec: { relationshipDimension: 'trust', direction: 'holder_to_counterpart', counterpartRole: 'other', counterpartKey: 'entity:lin', counterpartLabel: '林知夏' },
    });
    t.after(() => root.database.close());
    bindUser(root.repository, 'u-rel-ca');
    root.repository.upsertEntity({ id: 'lin', agentId, kind: 'person', canonicalName: '林知夏' });
    const created = await processStateAnalysisRequest({
      agentId, repository: root.repository, requestId: root.request.id,
      generator: async call => stateJudgmentFixture(call, () => ({ row: { relationType: 'trust', direction: 'holder_to_counterpart' } })),
    });
    assert.equal(created.proposal?.action, 'create');
    const fix = setupRequest({
      database: root.database, repository: root.repository, stateFamily: 'relationship',
      targetLabel: '信任', content: '我没说过很信任林知夏，那是你记错了。', suffix: '2', sourceAt: '2026-07-11T05:00:00.000Z',
      targetSpec: { relationshipDimension: 'trust', direction: 'holder_to_counterpart', counterpartRole: 'other', counterpartKey: 'entity:lin', counterpartLabel: '林知夏' },
    });
    const corrected = await processStateAnalysisRequest({
      agentId, repository: root.repository, requestId: fix.request.id,
      generator: async call => stateJudgmentFixture(call, task => ({
        matchRef: task.candidateIds[0],
        row: { relationType: 'trust', direction: 'holder_to_counterpart', stance: 'deny', change: 'correct_attribution' },
        links: [{ from: task.memoryIds[0], to: task.candidateIds[0], relation: 'replaces', overlap: 'exact' }],
      })),
    });
    assert.equal(corrected.proposal?.action, 'correct_attribution');
    assert.equal(root.repository.getMemory(created.proposal.resultMemoryId).status, 'disputed');
  }

  // 3) self_concept end -> retire
  {
    const root = setupRequest({ stateFamily: 'self_concept', targetLabel: '慢热', content: '我觉得自己是个慢热的人。', suffix: '1' });
    t.after(() => root.database.close());
    const created = await processStateAnalysisRequest({
      agentId, repository: root.repository, requestId: root.request.id,
      generator: async call => stateJudgmentFixture(call, () => ({})),
    });
    assert.equal(created.proposal?.action, 'create');
    const endReq = setupRequest({
      database: root.database, repository: root.repository, stateFamily: 'self_concept',
      targetLabel: '慢热', content: '我现在不再觉得自己慢热了。', suffix: '2', sourceAt: '2026-07-11T05:00:00.000Z',
    });
    const retired = await processStateAnalysisRequest({
      agentId, repository: root.repository, requestId: endReq.request.id,
      generator: async call => stateJudgmentFixture(call, task => ({
        matchRef: task.candidateIds[0],
        row: { stance: 'deny', change: 'end' },
        links: [{ from: task.memoryIds[0], to: task.candidateIds[0], relation: 'replaces', overlap: 'exact' }],
      })),
    });
    assert.equal(retired.proposal?.action, 'retire');
    const stored = root.repository.getMemory(created.proposal.resultMemoryId);
    assert.equal(stored.status, 'superseded');
    assert.equal(stored.state_phase, 'retired');
  }
});

test('preference-snapshot does not double-count utterance content and allows >64K snapshots while honoring explicit maxSnapshotChars', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const longText = '这是一段超长原话用于检验快照预算不重复计重。'.repeat(2400); // ~52,800 chars (would be >105K if double-counted)
  assert.ok(longText.length > 48_000 && longText.length < 60_000);
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'long-utt', content: longText });
  const utt = repository.upsertMemory({
    id: 'utt-long', agentId, kind: 'utterance', layer: 'evidence', content: longText,
    subjectRole: 'user', subjectKey: 'user', reality: 'real', evidenceMode: 'imported', temporalState: 'historical',
  });
  repository.linkSource(utt.id, source.id, 'verbatim');

  // Passes under both default limit and explicit 64_000 (since utterance content is not double-counted)
  const snapshot = buildPreferenceEvidenceSnapshot({
    repository, agentId, subjectRole: 'user', subjectKey: 'user', canonicalKey: 'user:pref:long',
    memoryIds: [utt.id], allowUtteranceEvidence: true, maxSnapshotChars: 64_000,
  });
  assert.equal(snapshot.memories[0].content, longText);
  assert.equal(snapshot.sourceRecords[0].content, longText);

  // Explicit smaller budget still throws
  assert.throws(() => buildPreferenceEvidenceSnapshot({
    repository, agentId, subjectRole: 'user', subjectKey: 'user', canonicalKey: 'user:pref:long',
    memoryIds: [utt.id], allowUtteranceEvidence: true, maxSnapshotChars: 40_000,
  }), /40000-character privacy budget/);
});

test('identity-name-review uses grouped per-entry codec so concurrent person-graph change in lane B does not abort unrelated lane A', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const ownerId = bindUser(repository, 'u-lane');
  const peerA = repository.upsertEntity({ id: 'peer-lane-a', agentId, kind: 'person', canonicalName: 'peer-lane-a' });
  const peerB = repository.upsertEntity({ id: 'peer-lane-b', agentId, kind: 'person', canonicalName: 'peer-lane-b' });
  const otherB = repository.upsertEntity({ id: 'other-lane-b', agentId, kind: 'person', canonicalName: '姐姐' });

  const reqA = setupRequest({
    database, repository, suffix: '1', batchId: 'lane-isolation-batch', stateFamily: 'relationship',
    targetLabel: '对端称呼A', content: 'A 画室正式图纸落款署陈思远。', sourceAt: '2026-07-10T10:00:00.000Z',
    targetSpec: {
      relationshipDimension: 'naming',
      direction: 'holder_to_counterpart',
      counterpartRole: 'other',
      counterpartKey: `entity:${peerA.id}`,
      counterpartEntityId: peerA.id,
      counterpartKind: 'person',
      counterpartLabel: peerA.canonical_name,
    },
  });
  const reqB = setupRequest({
    database, repository, suffix: '2', batchId: 'lane-isolation-batch', stateFamily: 'relationship',
    targetLabel: '对端称呼B', content: 'B 画室正式图纸落款署沈清河。', sourceAt: '2026-07-10T10:05:00.000Z',
    subjectRole: 'other', subjectKey: `entity:${peerB.id}`, subjectName: 'peer-lane-b',
    sourceMetadata: { speakerIdentity: { actorRole: 'user', actorKey: 'user' } },
    targetSpec: {
      relationshipDimension: 'naming',
      direction: 'holder_to_counterpart',
      counterpartRole: 'other',
      counterpartKey: `entity:${otherB.id}`,
      counterpartEntityId: otherB.id,
      counterpartKind: 'person',
      counterpartLabel: otherB.canonical_name,
    },
  });

  let reviewInvocations = 0;
  const batch = await processPendingStateAnalysisRequests({
    agentId,
    repository,
    generator: async call => {
      if (call.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        reviewInvocations++;
        // Mutate relationship graph ONLY for peerB -> otherB (unrelated to ownerId / peerA)
        const relSrc = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'mut-b', content: '她是我姐姐。' });
        const relMem = repository.upsertMemory({
          id: 'mut-b-role', agentId, kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
          statePhase: 'active', representationLayer: 'reported', temporalState: 'current',
          subjectRole: 'other', subjectKey: `entity:${peerB.id}`, canonicalKey: 'peerB:sister', content: '她是我姐姐。',
          metadata: {
            reportedStateDraft: {
              holderEntityId: peerB.id,
              counterpart: { role: 'other', key: `entity:${otherB.id}`, entityId: otherB.id, label: '姐姐' },
              relationshipView: { relationType: 'role', roleCode: 'older_sister', polarity: 'affirmed', expressedDirection: 'holder_to_counterpart' },
            },
          },
        });
        repository.linkSource(relMem.id, relSrc.id);
        return {
          model: 'review-model',
          output: {
            items: [
              { itemId: 'r1', decision: 'fix', value: '陈思远', scope: '画室正式图纸落款' },
              { itemId: 'r2', decision: 'fix', value: '沈清河', scope: '画室正式图纸落款' },
            ],
          },
        };
      }
      return stateJudgmentFixture(call, (_task, _data, index) => (index === 0
        ? { row: { relationType: 'naming', namingType: 'counterpart_name', direction: 'holder_to_counterpart', value: 'A 画室正式图纸落款署陈思远', scope: '' } }
        : { row: { relationType: 'naming', namingType: 'counterpart_name', direction: 'holder_to_counterpart', value: 'B 画室正式图纸落款署沈清河', scope: '' } }));
    },
  });

  assert.equal(reviewInvocations, 1);
  const resA = batch.results.find(item => item.request.id === reqA.request.id);
  const resB = batch.results.find(item => item.request.id === reqB.request.id);
  assert.equal(resA.status, 'proposal-pending');
  assert.equal(resB.status, 'deferred');
  assert.equal(resB.reason, 'STATE_ANALYSIS_INPUT_CHANGED');
  assert.deepEqual(
    listPersonFacts(repository, agentId, { holderEntityId: peerA.id, dimension: 'counterpart_name' }).map(f => f.name_text),
    ['陈思远'],
  );
  assert.equal(ownerId, 'u-lane');
});

test('appendPreferenceHistory retains up to 8 support and 4 opposition historical behavior observations', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const key = 'user:preference:oolong-tea';

  // Seed 9 support + 5 opposition completed preference behavior observations across distinct days
  for (let i = 1; i <= 14; i++) {
    const isSupport = i <= 9;
    const day = String(i).padStart(2, '0');
    const req = setupRequest({
      database,
      repository,
      suffix: String(i),
      stateFamily: 'preference',
      targetLabel: '乌龙茶',
      canonicalKey: key,
      representationLayer: 'inferred',
      evidenceMode: 'observed',
      content: isSupport ? `第${i}天主动点了乌龙茶。` : `第${i}天主动避开了乌龙茶。`,
      sourceAt: `2026-07-${day}T10:00:00.000Z`,
    });
    const res = await processStateAnalysisRequest({
      agentId,
      repository,
      requestId: req.request.id,
      generator: async call => stateJudgmentFixture(call, task => ({
        ...(task.candidateIds[0] ? { matchRef: task.candidateIds[0] } : {}),
        row: {
          verdict: 'evidence',
          basis: 'choice',
          stance: isSupport ? 'affirm' : 'deny',
          signal: isSupport ? 'active_choice' : 'counter_behavior',
          scopeKind: 'exact_object',
          value: '乌龙茶',
        },
      })),
    });
    assert.equal(res.request.status, 'completed');
  }

  // Next preference request should receive 8 support + 4 opposition comparison memories (12 total > old 3+1=4 cap)
  const latest = setupRequest({
    database,
    repository,
    suffix: '15',
    stateFamily: 'preference',
    targetLabel: '乌龙茶',
    canonicalKey: key,
    representationLayer: 'inferred',
    evidenceMode: 'observed',
    content: '第15天又选了乌龙茶。',
    sourceAt: '2026-07-15T10:00:00.000Z',
  });
  let observedComparisonCount = 0;
  let observedSupportComparisons = 0;
  let observedOppositionComparisons = 0;
  await processStateAnalysisRequest({
    agentId,
    repository,
    requestId: latest.request.id,
    generator: async call => {
      const data = JSON.parse(call.input);
      const task = data.tasks[0];
      observedComparisonCount = task.comparisonMemoryIds.length;
      const byMemory = new Map(data.memories.map(m => [m.id, m]));
      const bySource = new Map(data.sourceRecords.map(s => [s.id, s]));
      for (const id of task.comparisonMemoryIds) {
        const mem = byMemory.get(id);
        const text = mem.content || bySource.get(mem.contentSourceId)?.content || '';
        if (text.includes('点了乌龙茶')) observedSupportComparisons++;
        if (text.includes('避开了乌龙茶')) observedOppositionComparisons++;
      }
      return stateJudgmentFixture(call, () => ({
        row: { verdict: 'evidence', basis: 'choice', stance: 'affirm', signal: 'active_choice', scopeKind: 'exact_object', value: '乌龙茶' },
      }));
    },
  });

  assert.equal(observedSupportComparisons, 8);
  assert.equal(observedOppositionComparisons, 4);
  assert.equal(observedComparisonCount, 12);
});

test('eventContinuityModelSchema declares nullable candidateId and relation in both languages and repair mode', () => {
  for (const language of ['zh', 'en']) {
    for (const repair of [false, true]) {
      const props = eventContinuityModelSchema(language, { repair }).properties.matches.items.properties;
      assert.deepEqual(props.candidateId.type, ['string', 'null']);
      assert.deepEqual(props.relation.type, ['string', 'null']);
      assert.ok(props.relation.enum.includes(null));
    }
  }
});
