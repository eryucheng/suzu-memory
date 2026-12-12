import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase, listPersonFacts } from '@suzu-memory/core';
import { processStateAnalysisRequest, processPendingStateAnalysisRequests } from '../src/index.mjs';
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
  targetLabel = '目标状态',
  createdAt = '2026-07-11T02:01:00.000Z',
  sourceAt = '2026-07-10T12:00:00.000Z',
  stateFamily = 'belief',
  targetSpec = {},
  sourceMetadata = {},
  content = `关于${targetLabel}的原话。`,
  personSpans = [],
  batchId,
  subjectRole = 'user',
  subjectKey = 'user',
} = {}) {
  const database = existingDatabase || openMemoryDatabase(':memory:');
  const repository = existingRepository || new MemoryRepository(database);
  const source = repository.upsertSource({
    agentId,
    sourceKind: 'transcript-message',
    externalId: `message-${stateFamily}-${suffix}`,
    occurredAt: sourceAt,
    knownAt: sourceAt,
    recordedAt: '2026-07-11T02:00:00.000Z',
    speaker: '用户',
    content,
    metadata: sourceMetadata,
  });
  const memory = repository.upsertMemory({
    id: `utterance-${stateFamily}-${suffix}`,
    agentId,
    kind: 'utterance',
    layer: 'evidence',
    content: personSpans.length ? { text: content, personSpans } : content,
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
  const request = repository.recordStateAnalysisRequest({
    agentId,
    batchId: batchId || `compaction-boundary-${suffix}`,
    candidateIndex: Number(suffix) || 0,
    stateFamily,
    subjectRole,
    subjectKey,
    canonicalKey: `${subjectKey}:${stateFamily}:target-${suffix}`,
    targetLabel,
    targetSpec,
    representationLayer: 'reported',
    evidenceMode: 'explicit',
    memoryIds: [memory.id],
    sourceIds: [source.id],
    metadata: { subjectName: '用户' },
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
      subjectName: '用户',
      canonicalKey: request.canonical_key,
      reality: 'real',
      evidenceMode: 'explicit',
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

const add = (fixture, options) => setupRequest({ database: fixture.database, repository: fixture.repository, ...options });

const judgeOne = (fixture, decision = () => ({})) => processStateAnalysisRequest({
  agentId,
  repository: fixture.repository,
  requestId: fixture.request.id,
  generator: async call => stateJudgmentFixture(call, decision),
});

async function setupEventGoal(t, { relation = 'completes', content } = {}) {
  const speakerIdentity = { actorRole: 'user', actorKey: 'user' };
  const root = setupRequest({
    stateFamily: 'goal',
    targetLabel: '送上三张样稿',
    content: '我答应分次送上三张样稿。',
    sourceMetadata: { speakerIdentity },
  });
  t.after(() => root.database.close());
  const { repository } = root;
  const initial = await judgeOne(root, () => ({ row: { intent: 'commitment' } }));
  const goal = repository.getMemory(initial.proposal.resultMemoryId);
  const event = (id, title, source) => {
    const memory = repository.upsertMemory({
      id, agentId, kind: 'event', layer: 'episodic', title, content: source.content,
      subjectRole: 'user', subjectKey: 'user', knownAt: source.known_at,
    });
    repository.linkSource(id, source.id, 'evidence');
    return memory;
  };
  const promise = event('initial-event', '答应送上样稿', root.source);
  const at = '2026-07-12T14:00:00Z';
  const completionSource = repository.upsertSource({
    agentId, sourceKind: 'transcript-message', externalId: 'outcome',
    content: content ?? (relation === 'completes' ? '我昨天交齐了三张样稿。' : '我昨天取消了送样稿这件事。'),
    occurredAt: at, knownAt: at, recordedAt: at, metadata: { speakerIdentity },
  });
  const outcome = event('outcome-event', '样稿结果', completionSource);
  const bind = () => repository.bindEventContinuity({
    agentId, memoryId: outcome.id, candidateId: promise.id,
    resolution: 'matched', relation, evidenceSourceIds: [root.source.id, completionSource.id],
    contentHash: 'event-test', rationale: '后续兑现或取消同一承诺。',
  });
  const followUps = () => repository.listStateAnalysisRequests(agentId, { stateFamily: 'goal' })
    .filter(request => request.metadata.eventGoalEvidence);
  return { ...root, goal, promise, outcome, bind, followUps };
}

test('general lane batches all 9 families with sibling placeholders in 1 call and persists excluded protected/irrelevant rows without extensions', async t => {
  const familyInputs = [
    { family: 'goal', targetLabel: '学钢琴', content: '我打算今年学钢琴。', siblings: { dependency: null, regularity: '' } },
    { family: 'condition', targetLabel: '值夜班', content: '我这周在值夜班。', siblings: { intent: null, pattern: '' } },
    { family: 'belief', targetLabel: '早起有效率', content: '我觉得早起做事更有效率。', siblings: { pattern: null, intent: '' } },
    { family: 'habit', targetLabel: '晨跑', content: '我每天早上都会去跑步。', siblings: { intent: null, effect: '' } },
    { family: 'disposition', targetLabel: '突发先列清单', content: '遇到突发变化我总是先列清单。', siblings: { regularity: '', proficiency: null } },
    { family: 'affective_association', targetLabel: '图书馆安心', targetSpec: { triggerRole: 'world', triggerKey: '', triggerLabel: '图书馆' }, content: '一到图书馆我就觉得很安心。', siblings: { intent: null, conditionKind: '' } },
    { family: 'capability', targetLabel: '修自行车', content: '我会自己修自行车。', siblings: { phase: null, regularity: '' } },
    { family: 'self_concept', targetLabel: '慢热', content: '我觉得自己是个慢热的人。', siblings: { intent: '', constraint: null } },
    { family: 'value', targetLabel: '守信', content: '对我来说守信比速度更重要。', siblings: { triggerType: '', proficiency: null } },
  ];
  const root = setupRequest({
    stateFamily: familyInputs[0].family, targetLabel: familyInputs[0].targetLabel,
    content: familyInputs[0].content, suffix: '1', batchId: 'general-9-batch',
  });
  t.after(() => root.database.close());
  for (let i = 1; i < familyInputs.length; i++) {
    add(root, {
      stateFamily: familyInputs[i].family, targetLabel: familyInputs[i].targetLabel,
      ...(familyInputs[i].targetSpec && { targetSpec: familyInputs[i].targetSpec }),
      content: familyInputs[i].content, suffix: String(i + 1), batchId: 'general-9-batch',
      sourceAt: `2026-07-10T12:0${i}:00.000Z`,
    });
  }

  let calls = 0;
  const batch = await processPendingStateAnalysisRequests({
    agentId, repository: root.repository,
    generator: async call => {
      calls++;
      return stateJudgmentFixture(call, (_task, _data, index) => ({
        row: familyInputs[index].siblings,
      }));
    },
  });
  assert.equal(calls, 1);
  assert.equal(batch.status, 'completed');
  assert.equal(batch.automaticRetries, 0);
  assert.equal(batch.results.filter(r => r.status === 'proposal-pending').length, 9);

  // Protected and irrelevant rows omitting family extension fields persist as excluded with 0 retries
  const exclRoot = setupRequest({
    stateFamily: 'affective_association', targetLabel: '账号密钥',
    targetSpec: { triggerRole: 'world', triggerKey: '', triggerLabel: '账号密钥' }, content: '我的银行卡密码是九五二七。',
    suffix: '1', batchId: 'excluded-rows-batch',
  });
  t.after(() => exclRoot.database.close());
  add(exclRoot, {
    stateFamily: 'goal', targetLabel: '买菜', content: '今天天气真不错。',
    suffix: '2', batchId: 'excluded-rows-batch', sourceAt: '2026-07-10T12:05:00.000Z',
  });
  add(exclRoot, {
    stateFamily: 'identity', targetLabel: '常用称呼', targetSpec: { identityField: 'alias', fieldCardinality: 'multi_item' },
    content: '这句和称呼无关。', suffix: '3', batchId: 'excluded-rows-batch', sourceAt: '2026-07-10T12:10:00.000Z',
  });

  const exclCalls = [];
  const exclBatch = await processPendingStateAnalysisRequests({
    agentId, repository: exclRoot.repository,
    generator: async call => {
      exclCalls.push(call.stateFamily);
      const data = JSON.parse(call.input);
      return {
        model: 'state-judgment-test',
        output: {
          results: data.tasks.map(task => {
            const fam = task.family || call.stateFamily;
            const verdict = fam === 'affective_association' ? 'protected' : 'irrelevant';
            return {
              taskId: task.taskId,
              ...(task.family && { family: fam }),
              observations: [{
                verdict,
                targetMatch: 'none',
                subjectMatch: 'same',
                basis: 'self_report',
                stance: 'neutral',
                time: 'current',
                change: 'none',
                ...(verdict === 'irrelevant' && fam !== 'identity' && { value: '' }),
                confidence: 0.95,
              }],
            };
          }),
        },
      };
    },
  });
  assert.equal(exclBatch.status, 'completed');
  assert.equal(exclBatch.automaticRetries, 0);
  assert.equal(exclCalls.length, 2);
  for (const res of exclBatch.results) {
    assert.equal(res.proposal, null);
    assert.equal(res.merged.observations[0].qualification, 'excluded');
  }
});

test('concurrent display-name update on shared speaker during Stage-1 does not stale finalizeBatchJudgments while substantive change still defers', async t => {
  const sourceMetadata = { speakerIdentity: { actorRole: 'user', actorKey: 'user' } };

  // Positive: concurrent alias commit on shared speaker user (identity lane) while general lane belief Stage-1 is running
  {
    const root = setupRequest({
      stateFamily: 'belief', targetLabel: '早起效率高', content: '我觉得早起做事更有效率。',
      sourceMetadata, suffix: '1', batchId: 'stage1-conc-pos',
    });
    t.after(() => root.database.close());
    const user = root.repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '原名' }).entity;
    add(root, {
      stateFamily: 'identity', targetLabel: '昵称', targetSpec: { identityField: 'alias', fieldCardinality: 'single' },
      content: '平时大家叫我阿远。', sourceMetadata, suffix: '2', batchId: 'stage1-conc-pos', sourceAt: '2026-07-10T12:05:00Z',
    });

    const beliefStarted = Promise.withResolvers();
    const batch = await processPendingStateAnalysisRequests({
      agentId, repository: root.repository,
      generator: async call => {
        if (call.stateFamily === 'general') {
          beliefStarted.resolve();
          await new Promise(resolve => {
            const check = () => (listPersonFacts(root.repository, agentId, { holderEntityId: user.id, dimension: 'alias' }).length
              ? resolve() : setTimeout(check, 5));
            check();
          });
          return stateJudgmentFixture(call);
        }
        await beliefStarted.promise;
        return stateJudgmentFixture(call, () => ({ row: { value: '阿远', scope: '' } }));
      },
    });
    const beliefRes = batch.results.find(r => r.request?.id === root.request.id);
    assert.equal(beliefRes.status, 'proposal-pending');
    assert.deepEqual(listPersonFacts(root.repository, agentId, { holderEntityId: user.id, dimension: 'alias' }).map(f => f.name_text), ['阿远']);
  }

  // Negative guardrail: substantive relationship change during Stage-1 still defers with STATE_ANALYSIS_INPUT_CHANGED
  {
    const database = openMemoryDatabase(':memory:');
    const repository = new MemoryRepository(database);
    t.after(() => database.close());
    const user = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '用户' }).entity;
    const other = repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'linyuan', displayName: '林远' }).entity;
    const beliefReq = setupRequest({
      database, repository, stateFamily: 'belief', targetLabel: '林远靠谱',
      content: '我觉得林远非常靠谱。', sourceMetadata, suffix: '1', batchId: 'stage1-conc-neg',
      personSpans: [{ start_utf16: 3, end_utf16: 5, entity_id: other.id }],
    });
    add(beliefReq, {
      stateFamily: 'relationship', targetLabel: '亲属关系',
      targetSpec: {
        counterpartRole: 'other', counterpartKey: 'linyuan', counterpartLabel: '林远',
        direction: 'holder_to_counterpart', counterpartEntityId: other.id, counterpartKind: 'person',
        relationshipDimension: 'role', roleCode: 'older_brother',
      },
      content: '林远是我亲哥哥。', sourceMetadata, suffix: '2', batchId: 'stage1-conc-neg', sourceAt: '2026-07-10T12:05:00Z',
    });

    const beliefStarted = Promise.withResolvers();
    const batch = await processPendingStateAnalysisRequests({
      agentId, repository,
      generator: async call => {
        if (call.stateFamily === 'general') {
          beliefStarted.resolve();
          await new Promise(resolve => {
            const check = () => (listPersonFacts(repository, agentId, { holderEntityId: user.id, factKind: 'relationship' }).length
              ? resolve() : setTimeout(check, 5));
            check();
          });
          return stateJudgmentFixture(call);
        }
        await beliefStarted.promise;
        return stateJudgmentFixture(call, () => ({
          row: { relationType: 'role', roleCode: 'older_brother', direction: 'holder_to_counterpart', duration: 'ongoing', value: '哥哥' },
        }));
      },
    });
    const beliefRes = batch.results.find(r => r.request?.id === beliefReq.request.id);
    assert.equal(beliefRes.status, 'deferred');
    assert.equal(beliefRes.reason, 'STATE_ANALYSIS_INPUT_CHANGED');
  }
});

test('reportedAction accepts omitted links for exact unambiguous transitions while keeping explicit-link and ambiguity guardrails', async t => {
  // (1) eventGoalEvidence completes / cancels with omitted links -> closes goal
  for (const [relation, action, phase] of [
    ['completes', 'complete', 'completed'],
    ['cancels', 'cancel', 'cancelled'],
  ]) {
    const { repository, goal, bind, followUps } = await setupEventGoal(t, { relation });
    bind();
    const [request] = followUps();
    const closed = await judgeOne({ request, repository }, task => ({
      matchRef: task.candidateIds[0],
      row: { intent: 'commitment', phase, change: action, time: 'past' },
      links: [],
    }));
    assert.equal(closed.proposal?.action, action, `eventGoalEvidence ${action} should succeed with omitted links`);
    assert.equal(repository.getMemory(goal.id).state_phase, phase);
  }

  // (2) eventGoalEvidence progress with omitted links still returns state-transition-evidence-incomplete
  {
    const { repository, goal, bind, followUps } = await setupEventGoal(t, { content: '我昨天只交了两张样稿，还剩一张。' });
    bind();
    const [request] = followUps();
    const progress = await judgeOne({ request, repository }, task => ({
      matchRef: task.candidateIds[0],
      row: { intent: 'commitment', phase: 'in_progress', change: 'progress', time: 'current' },
      links: [],
    }));
    assert.equal(progress.proposal, null);
    assert.equal(progress.review.reason, 'state-transition-evidence-incomplete');
    assert.equal(repository.getMemory(goal.id).state_phase, 'active');
  }

  // (3) Ordinary goal pause, resume, progress, and explicit replace with omitted links
  {
    const root = setupRequest({ stateFamily: 'goal', targetLabel: '备考雅思', content: '我计划今年备考雅思。' });
    t.after(() => root.database.close());
    const created = await judgeOne(root, () => ({ row: { intent: 'plan', phase: 'active', value: '今年备考雅思' } }));
    assert.equal(created.proposal?.action, 'create');

    const paused = await judgeOne(
      add(root, { stateFamily: 'goal', targetLabel: '备考雅思', suffix: '2', sourceAt: '2026-07-11T02:00:00Z', content: '先暂停备考雅思一个月。' }),
      task => ({ matchRef: task.candidateIds[0], row: { intent: 'plan', phase: 'paused', change: 'pause', value: '暂停备考雅思' }, links: [] }),
    );
    assert.equal(paused.proposal?.action, 'pause');

    const resumed = await judgeOne(
      add(root, { stateFamily: 'goal', targetLabel: '备考雅思', suffix: '3', sourceAt: '2026-07-12T02:00:00Z', content: '我恢复备考雅思了。' }),
      task => ({ matchRef: task.candidateIds[0], row: { intent: 'plan', phase: 'active', change: 'resume', value: '恢复备考雅思' }, links: [] }),
    );
    assert.equal(resumed.proposal?.action, 'resume');

    const progressed = await judgeOne(
      add(root, { stateFamily: 'goal', targetLabel: '备考雅思', suffix: '4', sourceAt: '2026-07-13T02:00:00Z', content: '雅思听力已经刷完，还剩写作。' }),
      task => ({ matchRef: task.candidateIds[0], row: { intent: 'plan', phase: 'in_progress', change: 'progress', value: '已完成听力，剩余写作' }, links: [] }),
    );
    assert.equal(progressed.proposal?.action, 'progress_update');

    const replaced = await judgeOne(
      add(root, { stateFamily: 'goal', targetLabel: '备考雅思', suffix: '5', sourceAt: '2026-07-14T02:00:00Z', content: '改成明年春天考雅思。' }),
      task => ({ matchRef: task.candidateIds[0], row: { intent: 'plan', phase: 'active', change: 'replace', value: '明年春天考雅思' }, links: [] }),
    );
    assert.equal(replaced.proposal?.action, 'supersede');
  }

  // (4) Negative guardrails: explicit partial/unrelated links, narrower targetMatch, and ambiguous change='none'
  for (const [label, decide] of [
    ['explicit partial overlap on terminal', task => ({
      matchRef: task.candidateIds[0],
      row: { intent: 'plan', phase: 'completed', change: 'complete', time: 'past' },
      links: [{ from: task.memoryIds[0], to: task.candidateIds[0], relation: 'replaces', overlap: 'partial' }],
    })],
    ['explicit unrelated link on terminal', task => ({
      matchRef: task.candidateIds[0],
      row: { intent: 'plan', phase: 'completed', change: 'complete', time: 'past' },
      links: [{ from: task.memoryIds[0], to: task.candidateIds[0], relation: 'unrelated', overlap: 'exact' }],
    })],
    ['narrower targetMatch with omitted links', task => ({
      matchRef: task.candidateIds[0],
      row: { targetMatch: 'narrower', intent: 'plan', phase: 'completed', change: 'complete', time: 'past' },
      links: [],
    })],
    ['change none with omitted links', task => ({
      matchRef: task.candidateIds[0],
      row: { intent: 'plan', phase: 'active', change: 'none', value: '今年备考雅思' },
      links: [],
    })],
  ]) {
    const root = setupRequest({ stateFamily: 'goal', targetLabel: '备考雅思', content: '我计划今年备考雅思。' });
    t.after(() => root.database.close());
    await judgeOne(root, () => ({ row: { intent: 'plan', phase: 'active', value: '今年备考雅思' } }));
    const next = add(root, { stateFamily: 'goal', targetLabel: '备考雅思', suffix: '2', sourceAt: '2026-07-11T02:00:00Z', content: '关于备考雅思的后续。' });
    const result = await judgeOne(next, decide);
    assert.equal(result.proposal, null, `${label} must not emit a proposal`);
    assert.equal(result.review.reason, 'state-transition-evidence-incomplete', `${label} should report incomplete transition`);
  }
});

test('relationship same_person selects closest non-overlapping anchors on repeated mentions and rejects missing or overlapping-only quotes', async t => {
  const sourceMetadata = { speakerIdentity: { actorRole: 'user', actorKey: 'user' } };

  // (1) Repeated mention in same sentence ("阿明就是林明，阿明昨晚刚发消息。") -> succeeds and writes same_person fact
  {
    const database = openMemoryDatabase(':memory:');
    const repository = new MemoryRepository(database);
    t.after(() => database.close());
    repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '用户' });
    const aming = repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'aming', displayName: '阿明' }).entity;
    const linming = repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'linming', displayName: '林明' }).entity;

    const root = setupRequest({
      database, repository, stateFamily: 'relationship', targetLabel: '同人关系', sourceMetadata,
      targetSpec: {
        counterpartRole: 'other', counterpartKey: 'aming', counterpartLabel: '阿明',
        direction: 'holder_to_counterpart', counterpartEntityId: aming.id, counterpartKind: 'person',
        relationshipDimension: 'naming',
      },
      content: '阿明就是林明，阿明昨晚刚发消息。',
      personSpans: [
        { start_utf16: 0, end_utf16: 2, entity_id: aming.id },
        { start_utf16: 4, end_utf16: 6, entity_id: linming.id },
        { start_utf16: 7, end_utf16: 9, entity_id: aming.id },
      ],
    });

    const result = await judgeOne(root, task => {
      const amingRef = task.target.counterpart;
      const linmingRef = Object.keys(task.people).find(ref => ref !== task.target.holder && ref !== amingRef);
      return {
        row: {
          relationType: 'naming',
          namingType: 'same_person',
          direction: 'holder_to_counterpart',
          duration: 'ongoing',
          value: '林明',
          samePerson: [{
            person: linmingRef,
            sourceId: task.sourceIds[0],
            anchors: [
              { person: amingRef, quote: '阿明' },
              { person: linmingRef, quote: '林明' },
            ],
          }],
        },
      };
    });
    assert.equal(result.proposal?.review_state, 'pending');
    const facts = listPersonFacts(repository, agentId, { factKind: 'same_person' });
    assert.equal(facts.length, 1);
    assert.deepEqual(new Set([facts[0].holder_entity_id, facts[0].counterpart_entity_id]), new Set([aming.id, linming.id]));
  }

  // (2) Guardrails: missing quote or overlapping-only quotes -> strictly rejected as invalidCitation
  for (const [label, content, firstQuote, secondQuote, spans] of [
    ['missing quote', '阿明昨晚刚发消息。', '阿明', '林明', (a, _b) => [{ start_utf16: 0, end_utf16: 2, entity_id: a.id }]],
    ['overlapping-only quotes', '林明远昨晚来过。', '林明远', '明远', (a, _b) => [{ start_utf16: 0, end_utf16: 3, entity_id: a.id }]],
  ]) {
    const database = openMemoryDatabase(':memory:');
    const repository = new MemoryRepository(database);
    t.after(() => database.close());
    repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '用户' });
    const pA = repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'person_a', displayName: firstQuote }).entity;
    const pB = repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'person_b', displayName: secondQuote }).entity;
    const root = setupRequest({
      database, repository, stateFamily: 'relationship', targetLabel: '同人关系', sourceMetadata,
      targetSpec: {
        counterpartRole: 'other', counterpartKey: 'person_a', counterpartLabel: firstQuote,
        direction: 'holder_to_counterpart', counterpartEntityId: pA.id, counterpartKind: 'person',
        relationshipDimension: 'naming',
      },
      content,
      personSpans: spans(pA, pB),
    });
    repository.upsertMemory({
      id: root.memory.id,
      agentId,
      kind: 'utterance',
      layer: 'evidence',
      content: { text: content, personSpans: spans(pA, pB) },
      subjectRole: 'user',
      subjectKey: 'user',
      reality: 'real',
      evidenceMode: 'imported',
      temporalState: 'historical',
      eventStart: root.source.known_at,
      knownAt: root.source.known_at,
      recordedAt: root.source.recorded_at,
      actorRoles: [
        { role: 'speaker', actorRole: 'user', actorKey: 'user', isPrimary: true, confidence: 1 },
        { role: 'participant', actorRole: 'other', actorKey: 'person_b', isPrimary: false, confidence: 1 },
      ],
    });

    const result = await judgeOne(root, task => {
      const refA = task.target.counterpart;
      const refB = Object.keys(task.people).find(ref => ref !== task.target.holder && ref !== refA);
      return {
        row: {
          relationType: 'naming',
          namingType: 'same_person',
          direction: 'holder_to_counterpart',
          duration: 'ongoing',
          value: secondQuote,
          samePerson: [{
            person: refB,
            sourceId: task.sourceIds[0],
            anchors: [
              { person: refA, quote: firstQuote },
              { person: refB, quote: secondQuote },
            ],
          }],
        },
      };
    });
    assert.equal(result.proposal, null, `${label} must not produce a proposal`);
    assert.equal(result.reason, 'all-observations-dropped-invalid-citation', `${label} should fail with invalidCitation`);
    assert.deepEqual(listPersonFacts(repository, agentId, { factKind: 'same_person' }), []);
  }
});
