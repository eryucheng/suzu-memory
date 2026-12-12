import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase, readReportedStateDraft } from '@suzu-memory/core';
import { processPendingStateAnalysisRequests } from '../src/index.mjs';
import { stateJudgmentFixture } from './state-judgment-fixture.mjs';

const agentId = 'agent-test';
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
  targetLabel = '状态',
  createdAt = '2026-07-11T02:01:00.000Z',
  sourceAt = '2026-07-10T12:00:00.000Z',
  stateFamily = 'condition',
  targetSpec = {},
  eventFields = {},
  sourceMetadata = {},
  requestMetadata = {},
  content = '',
  batchId,
  subjectRole = 'user',
  subjectKey = 'user',
} = {}) {
  const database = existingDatabase || openMemoryDatabase(':memory:');
  const repository = existingRepository || new MemoryRepository(database);
  const source = repository.upsertSource({
    agentId,
    sourceKind: 'transcript-message',
    externalId: `message-thirdparty-${suffix}`,
    occurredAt: sourceAt,
    knownAt: sourceAt,
    recordedAt: '2026-07-11T02:00:00.000Z',
    speaker: '用户',
    content,
    metadata: sourceMetadata,
  });
  const memory = repository.upsertMemory({
    id: `utterance-thirdparty-${suffix}`,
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
    actorRoles: [{
      role: 'speaker',
      actorRole: subjectRole,
      actorKey: subjectKey,
      isPrimary: true,
      confidence: 1,
    }],
  });
  repository.linkSource(memory.id, source.id, 'verbatim', {
    authority: 'verbatim_record',
    sourceTrust: 1,
    evidenceStrength: 1,
  });
  const request = repository.recordStateAnalysisRequest({
    agentId,
    batchId: batchId || `thirdparty-batch-${suffix}`,
    candidateIndex: Number(suffix) || 0,
    stateFamily,
    subjectRole,
    subjectKey,
    canonicalKey: `thirdparty:target-${suffix}`,
    targetLabel,
    targetSpec,
    representationLayer: 'reported',
    evidenceMode: 'explicit',
    memoryIds: [memory.id],
    sourceIds: [source.id],
    metadata: { subjectName: '用户', ...requestMetadata },
    createdAt,
  });
  repository.recordIngestionDecision({
    agentId,
    batchId: request.batch_id,
    candidateIndex: request.candidate_index,
    decision: 'store',
    resultStatus: 'analysis_pending',
    candidate: {
      kind: kindByFamily[stateFamily],
      title: targetLabel,
      content: source.content,
      subjectRole,
      ...(subjectKey !== 'user' && { subjectKey }),
      subjectName: requestMetadata.subjectName || '用户',
      canonicalKey: request.canonical_key,
      reality: 'real',
      evidenceMode: 'explicit',
      stateFamily,
      temporalState: 'current',
      ...eventFields,
      confidence: 0.9,
      importance: 0.5,
      actorRoles: [],
      sourceRefs: [`message-thirdparty-${suffix}`],
    },
    sourceRefs: [`message-thirdparty-${suffix}`],
    sourceIds: [source.id],
    knownAt: source.known_at,
  });
  return { database, repository, source, memory, request };
}

const add = (fixture, options) => setupRequest({ database: fixture.database, repository: fixture.repository, ...options });

test('1-on-1 user-reported objective states about third parties and pets promote to reported states while keeping strict negative boundaries', async t => {
  const fangKey = 'entity:person-fangning';
  const catKey = 'entity:pet-xiaoju';
  const directMeta = {
    speakerIdentity: { actorRole: 'user', actorKey: 'user' },
    eventSource: { topology: { spaceKind: 'direct' } },
  };
  const goalReq = setupRequest({
    suffix: '301', batchId: 'thirdparty-direct', stateFamily: 'goal', subjectRole: 'other', subjectKey: fangKey,
    targetLabel: '方宁还一百二', content: '方宁刚才答应9月30号把那一百二还我。',
    sourceAt: '2026-09-05T10:00:00Z', eventFields: { eventDate: '2026-09-30' },
    sourceMetadata: directMeta, requestMetadata: { subjectName: '方宁' },
  });
  t.after(() => goalReq.database.close());
  const { repository } = goalReq;

  const weight1 = add(goalReq, {
    suffix: '302', batchId: 'thirdparty-direct', stateFamily: 'identity', subjectRole: 'other', subjectKey: catKey,
    targetLabel: '体重', targetSpec: { identityField: 'other', fieldCardinality: 'single' },
    content: '小橘上次称体重是七斤半。', sourceAt: '2026-09-05T10:05:00Z',
    sourceMetadata: { speakerIdentity: { actorRole: 'user', actorKey: 'user' } }, requestMetadata: { subjectName: '小橘' },
  });
  const weight2 = add(goalReq, {
    suffix: '303', batchId: 'thirdparty-direct', stateFamily: 'identity', subjectRole: 'other', subjectKey: catKey,
    targetLabel: '体重', targetSpec: { identityField: 'other', fieldCardinality: 'single' },
    content: '今天刚称了，小橘现在体重是八斤三，不是七斤半。', sourceAt: '2026-09-06T10:05:00Z',
    sourceMetadata: directMeta, requestMetadata: { subjectName: '小橘' },
  });
  const condReq = add(goalReq, {
    suffix: '304', batchId: 'thirdparty-direct', stateFamily: 'condition', subjectRole: 'other', subjectKey: catKey,
    targetLabel: '控制零食', content: '苏禾叮嘱这段时间要严格控制小橘的零食。', sourceAt: '2026-09-06T11:00:00Z',
    sourceMetadata: directMeta, requestMetadata: { subjectName: '小橘' },
  });

  const seenModelSources = [];
  const directResult = await processPendingStateAnalysisRequests({
    repository, agentId,
    generator: async call => {
      const payload = JSON.parse(call.input);
      seenModelSources.push(...payload.sourceRecords);
      return stateJudgmentFixture(call, task => {
        const family = task.family || call.stateFamily;
        if (family === 'goal') {
          return { row: { verdict: 'assertion', basis: 'report', intent: 'commitment', value: '方宁承诺 2026-09-30 还一百二' } };
        }
        if (family === 'identity') {
          if (task.earlierTaskIds.length) {
            return {
              matchRef: task.earlierTaskIds[0],
              row: { verdict: 'assertion', basis: 'report', change: 'update', value: '八斤三' },
              links: [{ from: task.memoryIds[0], to: task.earlierTaskIds[0], relation: 'replaces', overlap: 'exact' }],
            };
          }
          return { row: { verdict: 'assertion', basis: 'report', value: '七斤半' } };
        }
        return { row: { verdict: 'assertion', basis: 'self_report', value: '需要控制小橘零食' } };
      });
    },
  });
  assert.ok(seenModelSources.length > 0 && seenModelSources.every(src => !Object.hasOwn(src, 'spaceKind')));
  const directById = new Map(directResult.results.map(item => [item.request.id, item]));

  const goalOutcome = directById.get(goalReq.request.id);
  assert.equal(goalOutcome.review.status, 'ready');
  const goalMemory = repository.getMemory(goalOutcome.proposal.resultMemoryId);
  assert.equal(goalMemory.status, 'active');
  assert.equal(goalMemory.representation_layer, 'reported');
  assert.equal(goalMemory.event_date, '2026-09-30');
  assert.equal(readReportedStateDraft(goalMemory).goalClaim.holderStatementStatus, 'user-reported');
  const goalObs = repository.getStateEvidenceObservation(agentId, goalOutcome.proposal.selectedObservationId);
  assert.equal(goalObs.payload.stateJudgment.direct, true);
  assert.equal(goalObs.payload.stateJudgment.userReportedOther, true);
  assert.equal(goalObs.payload.stateJudgment.basis, 'report');
  assert.equal(goalObs.payload.stateJudgment.verdict, 'assertion');
  assert.ok(repository.listMemorySources(goalMemory.id).some(src => src.id === goalReq.source.id));

  const weight1Outcome = directById.get(weight1.request.id);
  const weight2Outcome = directById.get(weight2.request.id);
  assert.equal(weight1Outcome.review.action, 'create');
  assert.equal(weight2Outcome.review.action, 'supersede');
  const weightMemory = repository.getMemory(weight2Outcome.proposal.resultMemoryId);
  assert.equal(weightMemory.status, 'active');
  assert.equal(weightMemory.representation_layer, 'reported');
  assert.equal(readReportedStateDraft(weightMemory).identityClaim.valueText, '八斤三');
  assert.equal(readReportedStateDraft(weightMemory).identityClaim.holderStatementStatus, 'user-reported');

  const condOutcome = directById.get(condReq.request.id);
  assert.equal(condOutcome.review.status, 'ready');
  const condMemory = repository.getMemory(condOutcome.proposal.resultMemoryId);
  assert.equal(condMemory.status, 'active');
  assert.equal(condMemory.representation_layer, 'reported');
  const condObs = repository.getStateEvidenceObservation(agentId, condOutcome.proposal.selectedObservationId);
  assert.equal(condObs.payload.stateJudgment.basis, 'report');
  assert.equal(condObs.payload.stateJudgment.userReportedOther, true);

  // Negative security boundaries: group chat, agent speculation, other->user, explicit verdict='evidence'
  const groupReq = add(goalReq, {
    suffix: '401', batchId: 'thirdparty-negative', stateFamily: 'condition', subjectRole: 'other', subjectKey: 'entity:group-member',
    targetLabel: '群里传闻感冒', content: '群里有人说他感冒了。', sourceAt: '2026-09-07T10:00:00Z',
    sourceMetadata: { speakerIdentity: { actorRole: 'user', actorKey: 'user' }, eventSource: { topology: { spaceKind: 'group' } } },
    requestMetadata: { subjectName: '群友' },
  });
  const agentGuessReq = add(goalReq, {
    suffix: '402', batchId: 'thirdparty-negative', stateFamily: 'habit', subjectRole: 'other', subjectKey: 'entity:agent-guess',
    targetLabel: '熬夜', content: '我猜他应该经常熬夜。', sourceAt: '2026-09-07T10:05:00Z',
    sourceMetadata: { speakerIdentity: { actorRole: 'agent', actorKey: agentId }, eventSource: { topology: { spaceKind: 'direct' } } },
    requestMetadata: { subjectName: '邻居' },
  });
  const otherAboutUserReq = add(goalReq, {
    suffix: '403', batchId: 'thirdparty-negative', stateFamily: 'condition', subjectRole: 'user', subjectKey: 'user',
    targetLabel: '加班劳累', content: '同事说用户最近加班很累。', sourceAt: '2026-09-07T10:10:00Z',
    sourceMetadata: { speakerIdentity: { actorRole: 'other', actorKey: 'colleague' }, eventSource: { topology: { spaceKind: 'direct' } } },
    requestMetadata: { subjectName: '用户' },
  });
  const hearsayReq = add(goalReq, {
    suffix: '404', batchId: 'thirdparty-negative', stateFamily: 'habit', subjectRole: 'other', subjectKey: 'entity:hearsay-friend',
    targetLabel: '晨跑', content: '听朋友提过他好像在晨跑，不确定。', sourceAt: '2026-09-07T10:15:00Z',
    sourceMetadata: directMeta, requestMetadata: { subjectName: '朋友' },
  });

  const negativeResult = await processPendingStateAnalysisRequests({
    repository, agentId,
    generator: async call => stateJudgmentFixture(call, task => {
      if (task.target.stateLabel === '晨跑') {
        return { row: { verdict: 'evidence', basis: 'report', value: '好像在晨跑' } };
      }
      return { row: { verdict: 'assertion', basis: 'report', value: task.target.stateLabel } };
    }),
  });
  const negativeById = new Map(negativeResult.results.map(item => [item.request.id, item]));
  for (const req of [groupReq, agentGuessReq, otherAboutUserReq, hearsayReq]) {
    const outcome = negativeById.get(req.request.id);
    assert.equal(outcome.proposal, null, req.request.target_label);
    assert.equal(outcome.evaluation.judgment.observations.length, 1, req.request.target_label);
    assert.equal(outcome.evaluation.judgment.observations[0].direct, false, req.request.target_label);
    assert.equal(repository.findCanonicalMemories({
      agentId, subjectRole: req.request.subject_role, subjectKey: req.request.subject_key,
      canonicalKey: req.request.canonical_key, representationLayer: 'reported',
    }).length, 0, req.request.target_label);
  }
});

for (const [relation, action, phase, outcomeText] of [
  ['completes', 'complete', 'completed', '方宁刚把那一百二还清了。'],
  ['cancels', 'cancel', 'cancelled', '方宁刚说取消那笔一百二的约定。'],
]) {
  test(`1-on-1 user-reported third-party open_loop closes via ${relation} event continuity and reopens on withdrawal`, async t => {
    const fangKey = 'entity:person-fangning';
    const directMeta = {
      speakerIdentity: { actorRole: 'user', actorKey: 'user' },
      eventSource: { topology: { spaceKind: 'direct' } },
    };
    const root = setupRequest({
      suffix: `501-${relation}`, batchId: `thirdparty-event-goal-${relation}`,
      stateFamily: 'goal', subjectRole: 'other', subjectKey: fangKey,
      targetLabel: '方宁还一百二', content: '方宁刚才答应9月30号把那一百二还我。',
      sourceAt: '2026-09-05T10:00:00Z', eventFields: { eventDate: '2026-09-30' },
      sourceMetadata: directMeta, requestMetadata: { subjectName: '方宁' },
    });
    t.after(() => root.database.close());
    const { repository } = root;

    const initial = await processPendingStateAnalysisRequests({
      repository, agentId,
      generator: async call => stateJudgmentFixture(call, () => ({
        row: { verdict: 'assertion', basis: 'report', intent: 'open_loop', value: '方宁承诺 2026-09-30 还一百二' },
      })),
    });
    const goalMemory = repository.getMemory(initial.results[0].proposal.resultMemoryId);
    assert.equal(goalMemory.status, 'active');
    assert.equal(goalMemory.kind, 'open_loop');

    const createEvent = (id, title, source) => {
      const event = repository.upsertMemory({
        id, agentId, kind: 'event', layer: 'episodic', title, content: source.content,
        subjectRole: 'other', subjectKey: fangKey, knownAt: source.known_at,
      });
      repository.linkSource(id, source.id, 'evidence');
      return event;
    };
    const promise = createEvent(`promise-${relation}`, '方宁答应还钱', root.source);

    const followUps = () => repository.listStateAnalysisRequests(agentId, { stateFamily: 'goal' })
      .filter(request => request.metadata.eventGoalEvidence);

    // Negative controls: group chat user, agent speaker, and missing speakerIdentity must NOT enqueue.
    const negativeCases = [
      {
        label: 'group-user',
        metadata: { speakerIdentity: { actorRole: 'user', actorKey: 'user' }, eventSource: { topology: { spaceKind: 'group' } } },
      },
      {
        label: 'agent-speaker',
        metadata: { speakerIdentity: { actorRole: 'agent', actorKey: agentId }, eventSource: { topology: { spaceKind: 'direct' } } },
      },
      {
        label: 'missing-speaker',
        metadata: { eventSource: { topology: { spaceKind: 'direct' } } },
      },
    ];
    for (const item of negativeCases) {
      const negSource = repository.upsertSource({
        agentId, sourceKind: 'transcript-message', externalId: `neg-${relation}-${item.label}`,
        content: outcomeText, occurredAt: '2026-09-08T10:00:00Z', knownAt: '2026-09-08T10:00:00Z',
        recordedAt: '2026-09-08T10:00:00Z', metadata: item.metadata,
      });
      const negEvent = createEvent(`neg-event-${relation}-${item.label}`, `负向事件-${item.label}`, negSource);
      repository.bindEventContinuity({
        agentId, memoryId: negEvent.id, candidateId: promise.id,
        resolution: 'matched', relation, evidenceSourceIds: [root.source.id, negSource.id],
        contentHash: `neg-hash-${item.label}`, rationale: '负向对照。',
      });
      assert.equal(followUps().length, 0, `${item.label} should not enqueue eventGoalEvidence`);
    }

    // Positive: 1-on-1 user reports third-party completion/cancellation.
    const completionAt = '2026-09-09T10:00:00Z';
    const completionSource = repository.upsertSource({
      agentId, sourceKind: 'transcript-message', externalId: `direct-outcome-${relation}`,
      content: outcomeText, occurredAt: completionAt, knownAt: completionAt, recordedAt: completionAt,
      speaker: '用户', metadata: directMeta,
    });
    const outcome = createEvent(`outcome-${relation}`, '方宁还钱结果', completionSource);
    repository.bindEventContinuity({
      agentId, memoryId: outcome.id, candidateId: promise.id,
      resolution: 'matched', relation, evidenceSourceIds: [root.source.id, completionSource.id],
      contentHash: `direct-hash-${relation}`, rationale: '用户一对一回报第三方待办结案。',
    });
    assert.equal(followUps().length, 1);

    const closed = await processPendingStateAnalysisRequests({
      repository, agentId,
      generator: async call => stateJudgmentFixture(call, task => {
        assert.equal(task.eventRelation, relation);
        assert.equal(task.candidateIds.length, 1);
        const targetRef = task.candidateIds[0];
        return {
          matchRef: targetRef,
          row: {
            verdict: 'assertion', basis: 'report', intent: 'open_loop',
            phase, change: action, time: 'past',
          },
          links: [{ from: task.memoryIds[0], to: targetRef, relation: 'replaces', overlap: 'exact' }],
        };
      }),
    });
    assert.equal(closed.results.length, 1);
    assert.equal(closed.results[0].proposal.action, action);
    const closedGoal = repository.getMemory(goalMemory.id);
    assert.equal(closedGoal.state_phase, phase);
    assert.equal(closedGoal.status, 'superseded');

    // Withdrawing the initial promise event automatically reopens the goal.
    repository.setMemoryDeleted({ agentId, memoryId: promise.id, reason: '撤回初始事件' });
    const reopened = repository.getMemory(goalMemory.id);
    assert.equal(reopened.status, 'active');
    assert.equal(reopened.state_phase, 'active');
  });
}

test('waiting open_loop allows responsibility=other for creation and closure while still rejecting other-responsibility plan/commitment', async t => {
  const userMeta = {
    speakerIdentity: { actorRole: 'user', actorKey: 'user' },
    eventSource: { topology: { spaceKind: 'direct' } },
  };
  const openLoopReq = setupRequest({
    suffix: '601', batchId: 'waiting-open-loop-1', stateFamily: 'goal',
    subjectRole: 'user', subjectKey: 'user', targetLabel: '咖啡机包裹送达',
    content: '今天下单了咖啡机，快递后天送到门卫室。', sourceAt: '2026-09-05T10:00:00Z',
    eventFields: { eventDate: '2026-09-07' }, sourceMetadata: userMeta,
  });
  t.after(() => openLoopReq.database.close());
  const { repository } = openLoopReq;

  const created = await processPendingStateAnalysisRequests({
    repository, agentId,
    generator: async call => stateJudgmentFixture(call, () => ({
      row: {
        verdict: 'assertion', basis: 'self_report',
        intent: 'open_loop', responsibility: 'other', phase: 'active', time: 'future',
        value: '咖啡机包裹 2026-09-07 送到门卫室',
      },
    })),
  });
  const createdOutcome = created.results[0];
  assert.equal(createdOutcome.review.status, 'ready');
  const openLoop = repository.getMemory(createdOutcome.proposal.resultMemoryId);
  assert.equal(openLoop.status, 'active');
  assert.equal(openLoop.representation_layer, 'reported');
  assert.equal(openLoop.kind, 'open_loop');
  assert.equal(openLoop.event_date, '2026-09-07');
  assert.equal(readReportedStateDraft(openLoop).goalClaim.responsibility, 'other');

  // Closing the existing open_loop succeeds even if the model outputs intent='none' with responsibility='other'.
  const closeReq = add(openLoopReq, {
    suffix: '602', batchId: 'waiting-open-loop-2', stateFamily: 'goal',
    subjectRole: 'user', subjectKey: 'user', targetLabel: '咖啡机包裹送达',
    content: '咖啡机包裹已经送到门卫室并取回来了。', sourceAt: '2026-09-07T15:00:00Z',
    sourceMetadata: userMeta,
  });
  const closed = await processPendingStateAnalysisRequests({
    repository, agentId,
    generator: async call => stateJudgmentFixture(call, task => {
      assert.equal(task.candidateIds.length, 1);
      const targetRef = task.candidateIds[0];
      return {
        matchRef: targetRef,
        row: {
          verdict: 'assertion', basis: 'self_report',
          intent: 'none', responsibility: 'other', phase: 'completed', change: 'complete', time: 'past',
          value: '咖啡机包裹已送到门卫室并取回',
        },
        links: [{ from: task.memoryIds[0], to: targetRef, relation: 'replaces', overlap: 'exact' }],
      };
    }),
  });
  assert.equal(closed.results.length, 1);
  assert.equal(closed.results[0].request.id, closeReq.request.id);
  assert.equal(closed.results[0].proposal.action, 'complete');
  const closedLoop = repository.getMemory(openLoop.id);
  assert.equal(closedLoop.state_phase, 'completed');
  assert.equal(closedLoop.status, 'superseded');

  // Negative controls: plan and commitment with responsibility='other' are still rejected.
  const negPlan = add(openLoopReq, {
    suffix: '603', batchId: 'waiting-open-loop-neg', stateFamily: 'goal',
    subjectRole: 'user', subjectKey: 'user', targetLabel: '别人计划去旅游',
    content: '他计划下个月去旅游。', sourceAt: '2026-09-08T10:00:00Z',
    sourceMetadata: userMeta,
  });
  const negCommitment = add(openLoopReq, {
    suffix: '604', batchId: 'waiting-open-loop-neg', stateFamily: 'goal',
    subjectRole: 'user', subjectKey: 'user', targetLabel: '别人承诺买菜',
    content: '他承诺明天去买菜。', sourceAt: '2026-09-08T10:05:00Z',
    sourceMetadata: userMeta,
  });
  const negResult = await processPendingStateAnalysisRequests({
    repository, agentId,
    generator: async call => stateJudgmentFixture(call, task => ({
      row: {
        verdict: 'assertion', basis: 'self_report',
        intent: task.target.stateLabel.includes('计划') ? 'plan' : 'commitment',
        responsibility: 'other', phase: 'active', time: 'future',
        value: task.target.stateLabel,
      },
    })),
  });
  const negById = new Map(negResult.results.map(item => [item.request.id, item]));
  for (const req of [negPlan, negCommitment]) {
    const outcome = negById.get(req.request.id);
    assert.equal(outcome.proposal, null, req.request.target_label);
    assert.equal(outcome.review.reason, 'no-qualified-direct-state-evidence', req.request.target_label);
    assert.equal(repository.findCanonicalMemories({
      agentId, subjectRole: 'user', subjectKey: 'user',
      canonicalKey: req.request.canonical_key, representationLayer: 'reported',
    }).length, 0, req.request.target_label);
  }
});
