import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { stateJudgmentFixture } from '../../analysis/test/state-judgment-fixture.mjs';
import { createMemorySearchSession, createMemoryService } from '../src/index.mjs';

const agentId = 'suzu';
const owner = 'chat-host';
const speaker = { kind: 'local-user', id: 'lin', name: 'Lin' };
const label = 'Black sesame latte';
const dates = ['21T04:00', '21T11:00', '22T04:00', '23T04:00', '24T04:00', '25T04:00'];
const scope = (eventUpperBound, clears = []) => ({ owner, agentId, eventUpperBound, clears });
const queryPerspective = { speakerRole: 'agent', speakerKey: agentId, speakerNames: ['Suzu'],
  addresseeRole: 'user', addresseeKey: speaker.id, addresseeNames: [speaker.name] };

function fixture(dataRoot = createTestDirectory(path.join(os.tmpdir(), 'suzu-preference-promotion-'))) {
  return closeAfterTests(createMemoryService({ dataRoot, agentId,
    defaults: { primaryUserId: speaker.id, userName: speaker.name, memoryOwner: 'Suzu' } }));
}

async function observe(memory, index, {
  reality = 'real', occurrence = index, spaceId = 'coffee-counter', evidenceMode = 'inferred',
  text = `I ordered the black sesame latte on visit ${index}.`,
  signal = 'active_choice', row = null, relation, inspect,
} = {}) {
  const occurredAt = `2026-09-${dates[occurrence - 1]}:00.000Z`;
  const sourceScope = scope(index);
  const world = { id: 'coffee-counter', frame: 'relational' };
  memory.appendEventSources({ scope: sourceScope, events: [{
    occurredAt, world, content: { text }, source: { version: 1, owner,
      recipientAgentId: agentId, eventId: `visit-${index}`, commitSequence: index, spaceId,
      eventType: 'user/message', sender: speaker, topology: { kind: 'direct-user-agent-dm',
        participants: [speaker, { kind: 'agent', id: agentId }] } },
  }] });
  const extraction = await memory.processPendingEvents({ sourceScope, generator: async () => ({ output: { memories: [{
    title: label, content: text, reality, subject: { name: speaker.name }, actors: [],
    classification: { category: 'preference', key: `latte-${index}`, label }, evidenceMode,
    temporalState: 'current', revisionAction: 'add', time: null, confidence: 0.98, importance: 0.8, evidence: ['M0001'],
  }] } }) });
  assert.equal(extraction.messagesArchived, 1);
  const analysis = await memory.analyzePendingState({ sourceScope, generator: async call => stateJudgmentFixture(call, (task, input) => {
    const candidates = input.candidates.filter(item => task.candidateIds.includes(item.id));
    const candidate = candidates.find(item => item.current) || candidates[0];
    inspect?.(candidate, candidates, { call, input });
    return { matchRef: candidate?.id || '', row: row || { verdict: 'evidence', basis: 'choice', signal,
      stance: signal === 'counter_behavior' ? 'deny' : 'affirm' },
      ...(relation && { links: [{ from: task.memoryIds[0], to: candidate.id, relation, overlap: 'exact' }] }),
      ...(row || signal === 'counter_behavior' ? {} : { formation: [{
        level: occurrence < 3 ? 'selection_tendency' : 'stable_preference',
        supportIds: [...task.comparisonMemoryIds, ...task.memoryIds], oppositionIds: [], reason: 'Separate choices at the counter.',
      }] }),
    };
  }) });
  assert.equal(analysis.results.length, 1, JSON.stringify(analysis.failures));
  assert.notEqual(analysis.results[0].status, 'retrying', JSON.stringify(analysis.results[0]));
  return analysis.results[0];
}

function promotions(memory, reviewStates = ['pending']) {
  return memory.listHighLevelProposals({ types: ['state-promotion'], reviewStates }).items.map(item => item.proposal);
}

function current(memory, canonicalKey, representationLayer, reality = 'real') {
  return memory.withRepository(repository => repository.getCurrentCanonicalMemory({ agentId, subjectRole: 'user', subjectKey: speaker.id,
    canonicalKey, stateFamily: 'preference', representationLayer, reality: reality === 'dream' ? 'fictional' : reality,
    worldId: 'coffee-counter', worldFrame: reality === 'real' ? 'relational' : reality === 'dream' ? 'dream' : 'fictional' }));
}

async function establish(memory, { thirdOptions, ...options } = {}) {
  await observe(memory, 1);
  await observe(memory, 2, { signal: 'voluntary_acceptance' });
  const third = await observe(memory, 3, thirdOptions);
  assert.equal(third.preferenceProposal?.proposed_level, 'stable_preference');
  assert.equal(promotions(memory).length, 0);
  const fourth = await observe(memory, 4, { signal: 'voluntary_acceptance', ...options });
  const [promotion] = promotions(memory);
  assert.ok(promotion, JSON.stringify({ preview: fourth.inferredPreference?.preview, status: fourth.status }));
  return { third, fourth, promotion, key: fourth.request.canonical_key };
}

function recall(memory, index, anchors = []) {
  return memory.search(label, { sourceScope: scope(index), queryPerspective, anchors, persistTrace: false,
    now: '2026-09-28T00:00:00.000Z' });
}

test('an English preference observation receives English instructions alongside older Chinese evidence', async () => {
  const memory = fixture();
  const old = '今天路过咖啡馆，店里饮品挺多，最后我自己点了黑芝麻拿铁。';
  await observe(memory, 1, { text: old });
  const fresh = 'I chose a black sesame latte again at the cafe.';
  await observe(memory, 2, { text: fresh, inspect: (_candidate, _candidates, { call, input }) => {
    assert.equal(call.promptLanguage, 'en');
    assert.ok(call.systemPrompt.trim().length > 0);
    assert.doesNotMatch(call.systemPrompt, /\p{Script=Han}/u);
    assert.doesNotMatch(JSON.stringify(call.modelSchema), /\p{Script=Han}/u);
    assert.ok(input.sourceRecords.some(source => source.content === fresh));
    assert.ok(input.sourceRecords.some(source => source.content === old));
  } });
});

test('qualified behavior establishes a preference before review and keeps source-scoped history', async t => {
  const memory = fixture();
  const { third, promotion, key } = await establish(memory);
  const { resultMemoryId: result, sourceMemoryId: lower } = promotion;
  assert.equal(lower, third.preferenceProposal.resultMemoryId);
  assert.equal(promotion.review_state, 'pending');
  assert.equal(current(memory, key, 'inferred'), null);
  const detail = memory.getMemory(result);
  assert.equal(detail.memory.kind, 'preference');
  assert.deepEqual(detail.sources.map(source => source.relation), Array(4).fill('established_evidence'));
  const review = memory.getReviewConsoleProposal('state-promotion', promotion.id);
  assert.equal(review.applied, true);
  assert.equal(review.permissions.canAccept, true);
  assert.deepEqual([review.metrics.independentSupport, review.metrics.distinctSupportDays,
    review.metrics.distinctSupportContexts, review.metrics.choiceEvidenceCount], [4, 3, 4, 2]);
  const currentRecall = await recall(memory, 4, [lower]);
  assert.ok(currentRecall.records.some(record => record.memoryId === result), currentRecall.context);
  const prior = await recall(memory, 3, [lower]);
  assert.ok(prior.records.some(record => record.memoryId === lower), prior.context);
  assert.ok(prior.records.every(record => record.memoryId !== result), prior.context);
  assert.doesNotMatch(prior.context, /visit 4/u);
  const session = createMemorySearchSession({ memory, searchOptions: { sourceScope: scope(4), queryPerspective, persistTrace: false },
    maximumSearches: Infinity });
  t.after(() => session.close());
  const found = await session.execute({ query: label, limit: 5 });
  assert.ok(found.memoryIds.includes(result), found.text);
  await session.close();
  for (let n = 0; n < 2; n++) {
    const accepted = memory.resolveHighLevelProposal('state-promotion', promotion.id, { action: 'accept' });
    assert.equal(accepted.resolution.memory.id, result);
  }
  assert.equal(memory.getMemory(result).sources.length, 4);
  await memory.close();
  const reopened = fixture(memory.paths.dataRoot);
  assert.equal(reopened.initialize().status, 'ready');
  assert.equal(current(reopened, key, 'established').id, result);
  assert.equal(current(reopened, key, 'inferred'), null);
});

test('dismissal and revocation restore inferred preference and bar replay of the same proof', async t => {
  for (const action of ['dismiss', 'revoke']) await t.test(action, async () => {
    const memory = fixture();
    const { key, promotion } = await establish(memory);
    if (action === 'revoke') memory.resolveHighLevelProposal('state-promotion', promotion.id, { action: 'accept' });
    const review = memory.resolveHighLevelProposal('state-promotion', promotion.id, { action, reason: 'Keep this conclusion inferred.' });
    assert.equal(review.resolution.proposal.review_state, action === 'dismiss' ? 'dismissed' : 'revoked');
    assert.equal(memory.getMemory(promotion.resultMemoryId).memory.status, 'deleted');
    assert.equal(current(memory, key, 'inferred').id, promotion.sourceMemoryId);
    assert.equal(current(memory, key, 'inferred').valid_to, null);
    await memory.close();
    const reopened = fixture(memory.paths.dataRoot);
    reopened.initialize();
    assert.equal(current(reopened, key, 'established'), null);
    assert.equal(promotions(reopened).length, 0);
    await observe(reopened, 5);
    assert.ok(current(reopened, key, 'established'));
  });
});

test('new support updates an established preference and a new counterexample retires it', async () => {
  const memory = fixture();
  const { promotion, key } = await establish(memory);
  await observe(memory, 5, { inspect(candidate) { assert.equal(candidate?.current?.representationLayer, 'established'); } });
  const next = current(memory, key, 'established');
  assert.equal(promotions(memory)[0].id, promotion.id);
  assert.equal(memory.getMemory(next.id).sources.length, 5);
  assert.equal(current(memory, key, 'inferred'), null);
  for (const anchors of [[], [promotion.sourceMemoryId], [promotion.resultMemoryId]]) {
    const prior = await recall(memory, 4, anchors);
    assert.ok(prior.records.some(record => record.memoryId === promotion.resultMemoryId), prior.context);
    assert.ok(!prior.records.some(record => record.memoryId === next.id), prior.context);
    assert.doesNotMatch(prior.context, /visit 5/u);
    if (anchors[0] === promotion.sourceMemoryId) {
      assert.ok(!prior.records.some(record => record.memoryId === promotion.sourceMemoryId), prior.context);
    }
  }
  const prePromotion = await recall(memory, 3, [promotion.sourceMemoryId]);
  assert.ok(prePromotion.records.some(record => record.memoryId === promotion.sourceMemoryId), prePromotion.context);
  assert.ok(prePromotion.records.every(record => ![promotion.resultMemoryId, next.id].includes(record.memoryId)), prePromotion.context);
  assert.doesNotMatch(prePromotion.context, /visit 4|visit 5/u);
  memory.resolveHighLevelProposal('state-promotion', promotion.id, { action: 'accept' });
  const counter = await observe(memory, 6, { signal: 'counter_behavior', text: 'I passed on the black sesame latte and chose another drink.',
    inspect(candidate) { assert.equal(candidate?.current?.representationLayer, 'established'); } });
  assert.equal(current(memory, key, 'established'), null);
  assert.equal(current(memory, key, 'inferred').id, promotion.sourceMemoryId);
  const afterCounter = await recall(memory, 6);
  assert.ok(afterCounter.records.every(record => record.memoryId !== next.id), afterCounter.context);
  const review = memory.getReviewConsoleProposal('state-promotion', promotion.id);
  assert.equal(review.permissions.canRevoke, false);
  assert.throws(() => memory.resolveHighLevelProposal('state-promotion', promotion.id, {
    action: 'revoke', reason: 'Withdraw the old promotion.',
  }), /already retired/u);
  assert.equal(memory.getHighLevelProposal('state-promotion', promotion.id).reviewState, 'accepted');
  memory.deleteMemory(counter.request.memoryIds[0]);
  assert.ok(current(memory, key, 'established'));
});

test('deleting a supporting utterance and erasing its input each fall back below established', async t => {
  for (const action of ['delete', 'erase']) await t.test(action, async () => {
    const memory = fixture();
    const { fourth, key, promotion } = await establish(memory, { spaceId: 'evening-counter' });
    if (action === 'delete') memory.deleteMemory(fourth.request.memoryIds[0]);
    else assert.equal(memory.eraseEventSources({ id: 'erase-counter', scope: scope(4, [{ spaceId: 'evening-counter', throughSequence: 4 }]) }).complete, true);
    assert.equal(current(memory, key, 'established'), null);
    assert.equal(current(memory, key, 'inferred')?.metadata.preferenceStateLevel, 'stable_preference');
    assert.equal(memory.getMemory(promotion.resultMemoryId)?.memory?.status, 'deleted');
    const cutoff = action === 'erase' ? scope(4, [{ spaceId: 'evening-counter', throughSequence: 4 }]) : scope(4);
    const found = await memory.search(label, { sourceScope: cutoff, persistTrace: false, queryPerspective });
    assert.ok(found.records.every(record => record.memoryId !== promotion.resultMemoryId), found.context);
    if (action === 'delete') {
      memory.restoreMemory(fourth.request.memoryIds[0]);
      assert.ok(current(memory, key, 'established'));
    }
  });
});

test('a suspended pending promotion remains recoverable when the counterexample goes away', async () => {
  const memory = fixture();
  const { key, promotion } = await establish(memory);
  const counter = await observe(memory, 5, { signal: 'counter_behavior', text: 'I avoided the black sesame latte.' });
  assert.equal(current(memory, key, 'established'), null);
  assert.equal(memory.getReviewConsoleProposal('state-promotion', promotion.id).permissions.canDismiss, false);
  assert.throws(() => memory.resolveHighLevelProposal('state-promotion', promotion.id, { action: 'dismiss' }), /already retired/u);
  memory.deleteMemory(counter.request.memoryIds[0]);
  assert.ok(current(memory, key, 'established'));
});

test('directly reported preferences take precedence following automatic establishment', async t => {
  for (const stance of ['affirm', 'deny']) await t.test(stance, async () => {
    const memory = fixture();
    const { key, promotion } = await establish(memory);
    const text = stance === 'affirm' ? 'I really do like black sesame lattes.' : 'I no longer drink black sesame lattes.';
    const reported = await observe(memory, 5, { evidenceMode: 'explicit', text,
      row: { stance, change: stance === 'deny' ? 'end' : 'none' },
      inspect(candidate) {
        assert.equal(candidate?.anchor?.representationLayer, 'established');
        assert.equal(candidate.current, null);
      } });
    assert.equal(reported.request.canonical_key, key);
    assert.equal(reported.proposal?.action, 'create', reported.reason);
    const found = await recall(memory, 5, [reported.proposal.resultMemoryId]);
    assert.ok(found.records.some(record => record.memoryId === reported.proposal.resultMemoryId), found.context);
    assert.ok(found.records.every(record => record.memoryId !== promotion.resultMemoryId), found.context);
    assert.equal(Boolean(current(memory, key, 'established')), stance === 'affirm');
  });
});

test('falling through the lower thresholds uses the remaining evidence from the same preference', async () => {
  const memory = fixture();
  const first = await observe(memory, 1);
  const second = await observe(memory, 2);
  const third = await observe(memory, 3, { spaceId: 'midweek-counter' });
  await observe(memory, 4);
  const key = third.request.canonical_key;
  assert.ok(current(memory, key, 'established'));
  assert.equal(memory.eraseEventSources({ id: 'erase-midweek', scope: scope(4, [
    { spaceId: 'midweek-counter', throughSequence: 3 },
  ]) }).complete, true);
  assert.equal(current(memory, key, 'established'), null);
  assert.equal(current(memory, key, 'inferred')?.metadata.preferenceStateLevel, 'stable_preference');
  memory.deleteMemory(second.request.memoryIds[0]);
  assert.equal(current(memory, key, 'inferred')?.metadata.preferenceStateLevel, 'selection_tendency');
  memory.deleteMemory(first.request.memoryIds[0]);
  assert.equal(current(memory, key, 'inferred'), null);
});

test('withdrawing a promotion retains the manual current version and its single recall result', async t => {
  for (const action of ['dismiss', 'revoke']) await t.test(action, async () => {
    const memory = fixture();
    const { key, promotion } = await establish(memory);
    if (action === 'revoke') memory.resolveHighLevelProposal('state-promotion', promotion.id, { action: 'accept' });
    const edit = 'Lin only drinks iced black sesame lattes on weekends.';
    memory.editMemory(promotion.resultMemoryId, { content: edit });
    memory.resolveHighLevelProposal('state-promotion', promotion.id, { action, reason: 'Keep the manual statement.' });
    assert.equal(memory.getMemory(promotion.resultMemoryId).memory.content, edit);
    assert.equal(current(memory, key, 'established')?.id, promotion.resultMemoryId);
    assert.equal(current(memory, key, 'inferred'), null);
    const found = await recall(memory, 4, [promotion.sourceMemoryId]);
    assert.ok(found.records.some(record => record.memoryId === promotion.resultMemoryId), found.context);
    assert.doesNotMatch(found.context, /推断：.*稳定偏好/u);
  });
});

test('earlier self-reported preferences provide target identity for later behavior without occupying the inferred layer', async t => {
  for (const disputed of [false, true]) await t.test(disputed ? 'disputed report' : 'negative report', async () => {
    const memory = fixture();
    const denial = 'I hate black sesame lattes.';
    const first = await observe(memory, 1, { evidenceMode: 'explicit', row: { stance: disputed ? 'affirm' : 'deny' },
      text: disputed ? 'I love black sesame lattes.' : denial });
    const key = first.request.canonical_key;
    const report = first.proposal.resultMemoryId;
    const side = disputed ? await observe(memory, 2, {
      evidenceMode: 'explicit', row: { stance: 'deny' }, text: denial, relation: 'conflicts',
    }) : null;
    const offset = disputed ? 2 : 1;
    for (let choice = 1; choice <= 4; choice++) {
      const result = await observe(memory, offset + choice, { signal: choice % 2 ? 'active_choice' : 'voluntary_acceptance',
        inspect(candidate) {
          if (choice !== 1) return;
          assert.equal(candidate?.anchor.representationLayer, 'reported');
          assert.equal(candidate.current, null);
        },
      });
      assert.equal(result.request.canonical_key, key);
    }
    const inferred = current(memory, key, 'inferred');
    assert.equal(inferred?.metadata.preferenceStateLevel, 'stable_preference');
    assert.equal(promotions(memory).length, 0);
    const found = await recall(memory, offset + 4, [report]);
    assert.ok(found.records.some(record => record.memoryId === report), found.context);
    if (side) {
      assert.ok(found.records.some(record => record.memoryId === side.proposal.resultMemoryId), found.context);
    }
    assert.ok(found.records.every(record => record.memoryId !== inferred.id), found.context);
  });
});

test('removing behavioral evidence after an audit withdrawal uses all surviving observations', async t => {
  for (const action of ['dismiss', 'revoke']) for (const removal of ['delete', 'erase']) {
    await t.test(`${action} and ${removal}`, async () => {
      const memory = fixture();
      const { key, third, promotion } = await establish(memory, { thirdOptions: { spaceId: 'midweek-counter' } });
      await observe(memory, 5);
      if (action === 'revoke') memory.resolveHighLevelProposal('state-promotion', promotion.id, { action: 'accept' });
      memory.resolveHighLevelProposal('state-promotion', promotion.id, { action, reason: 'Keep the conclusion inferred.' });
      if (removal === 'delete') memory.deleteMemory(third.request.memoryIds[0]);
      else assert.equal(memory.eraseEventSources({ id: 'erase-midweek', scope: scope(5, [
        { spaceId: 'midweek-counter', throughSequence: 3 },
      ]) }).complete, true);
      const lower = current(memory, key, 'inferred');
      assert.equal(lower?.metadata.preferenceStateLevel, 'stable_preference');
      assert.deepEqual(memory.getMemory(lower.id).sources.map(source => source.content).sort(),
        [1, 2, 4, 5].map(index => `I ordered the black sesame latte on visit ${index}.`));
      assert.equal(current(memory, key, 'established'), null);
    });
  }
});

test('withdrawing, deleting or erasing a direct denial restores an eligible preference', async t => {
  for (const removal of ['dismiss', 'delete', 'erase']) await t.test(removal, async () => {
    const memory = fixture();
    const { key } = await establish(memory);
    const report = await observe(memory, 5, { evidenceMode: 'explicit', spaceId: 'denial-counter',
      row: { stance: 'deny' }, text: 'I hate black sesame lattes.' });
    assert.equal(report.request.canonical_key, key);
    assert.equal(current(memory, key, 'established'), null);
    const clears = removal === 'erase' ? [{ spaceId: 'denial-counter', throughSequence: 5 }] : [];
    if (removal === 'dismiss') memory.resolveHighLevelProposal('reported-state', report.proposal.id, { action: 'dismiss' });
    else if (removal === 'delete') memory.deleteMemory(report.request.memoryIds[0]);
    else assert.equal(memory.eraseEventSources({ id: 'erase-denial', scope: scope(5, clears) }).complete, true);
    const revived = current(memory, key, 'established');
    assert.ok(revived);
    const found = await memory.search(label, { sourceScope: scope(5, clears), queryPerspective, persistTrace: false });
    assert.ok(found.records.some(record => record.memoryId === revived.id), found.context);
  });
});

test('erasing one of five supporting sources preserves the withdrawal for the remaining proof', async () => {
  const memory = fixture();
  const { key, promotion } = await establish(memory, { spaceId: 'evening-counter' });
  await observe(memory, 5);
  assert.equal(memory.getMemory(current(memory, key, 'established').id).sources.length, 5);
  memory.resolveHighLevelProposal('state-promotion', promotion.id, { action: 'dismiss', reason: 'Keep the conclusion inferred.' });
  assert.equal(memory.eraseEventSources({ id: 'erase-withdrawn-proof', scope: scope(5, [
    { spaceId: 'evening-counter', throughSequence: 4 },
  ]) }).complete, true);
  await memory.close();
  const reopened = fixture(memory.paths.dataRoot);
  reopened.initialize();
  assert.equal(current(reopened, key, 'established'), null);
  assert.equal(current(reopened, key, 'inferred')?.metadata.preferenceStateLevel, 'stable_preference');
  assert.equal(promotions(reopened, ['dismissed']).length, 1);
});

test('real, fictional, dream and roleplay preferences establish and withdraw independently', async () => {
  const memory = fixture();
  const worlds = ['real', 'fictional', 'dream', 'roleplay'];
  const keys = new Map();
  let index = 0;
  for (const reality of worlds) {
    for (const occurrence of [1, 2, 3, 4]) {
      const result = await observe(memory, ++index, { reality, occurrence, spaceId: `${reality}-counter`,
        inspect(candidate) { if (occurrence === 1) assert.equal(candidate, undefined); },
      });
      if (occurrence === 1) keys.set(reality, result.request.canonical_key);
      assert.equal(result.request.canonical_key, keys.get(reality));
    }
  }
  assert.equal(new Set(keys.values()).size, 4);
  const active = new Map(worlds.map(reality => [reality, current(memory, keys.get(reality), 'established', reality)]));
  assert.ok([...active.values()].every(Boolean));
  const withdrawn = promotions(memory).find(item => item.resultMemoryId === active.get('dream').id);
  memory.resolveHighLevelProposal('state-promotion', withdrawn.id, { action: 'dismiss' });
  assert.equal(current(memory, keys.get('dream'), 'established', 'dream'), null);
  for (const reality of ['real', 'fictional', 'roleplay']) {
    assert.equal(current(memory, keys.get(reality), 'established', reality)?.id, active.get(reality).id);
  }
});
