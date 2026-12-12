import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveEventContinuityReview, withEventSourceExecution } from '@suzu-memory/core';
import { applyEventContinuity } from '@suzu-memory/analysis';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { runImmediateMemoryMaintenance } from '../src/index.mjs';
import { fixture, matched } from './fixtures/event-continuity-helpers.mjs';

for (const outcome of ['corrected', 'invalid', 'new', 'ambiguous']) test(`event repair isolates one invalid decision and keeps four valid decisions: ${outcome}`, async t => {
  const f = fixture(t);
  f.seed('event-1', { queue: false }); await f.run();
  for (let i = 2; i <= 6; i++) f.seed(`event-${i}`, { queue: false });
  runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds: [1, 2, 3, 4, 5, 6].map(i => `event-${i}`) });
  f.setDecision(({ memory, candidates, input }) => {
    const match = matched(memory, candidates.find(candidate => candidate.id === 'event-1'));
    if (memory.id !== 'event-4') return match;
    if (input.validationErrors) {
      const original = JSON.parse(f.calls[0].input).events.find(event => event.memoryId === 'event-4');
      assert.deepEqual(input.events, [original]);
      assert.deepEqual(new Set(original.candidateIds), new Set(['event-1', 'event-2', 'event-3', 'event-5', 'event-6']));
      assert.equal(input.validationErrors[0].previousDecision.candidateId, 'event-1');
      assert.deepEqual(input.validationErrors[0].problems, ['invalid-relation']);
      if (outcome === 'new' || outcome === 'ambiguous') return { ...match, resolution: outcome, candidateId: '', relation: '',
        rationale: '无法确认这两端属于同一件事。' };
      if (outcome === 'corrected') return match;
    }
    return { ...match, relation: '' };
  });
  const part = await f.run();
  assert.equal(f.calls.length, 2);
  assert.equal(f.embeddings.length, 6, 'Repair does not repeat embedding or candidate preparation.');
  assert.deepEqual(part.repair, { requested: 1, repaired: outcome === 'invalid' ? 0 : 1,
    sentToReview: outcome === 'invalid' ? 1 : 0 });
  for (const id of ['event-2', 'event-3', 'event-5', 'event-6']) {
    const decision = f.repository.getMemory(id).metadata.eventContinuity;
    assert.equal(decision.resolution, 'matched');
    assert.equal(decision.targetMemoryId, 'event-1');
  }
  const decision = f.repository.getMemory('event-4').metadata.eventContinuity;
  assert.equal(decision.resolution, outcome === 'corrected' ? 'matched' : outcome === 'new' ? 'new' : 'ambiguous');
  const reviews = f.repository.listMaintenanceTasks('owner').filter(task => task.task_type === 'event-continuity-review');
  assert.equal(reviews.length, ['corrected', 'new'].includes(outcome) ? 0 : 1);
  if (reviews.length) {
    assert.equal(reviews[0].review_state, 'pending');
    assert.deepEqual(new Set(reviews[0].payload.candidateIds), new Set(['event-1', 'event-2', 'event-3', 'event-5', 'event-6']));
    if (outcome !== 'ambiguous') assert.equal(reviews[0].result.diagnostics.origin, 'validation');
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE from_memory_id='event-4' OR to_memory_id='event-4'").get().n, 0);
    runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds: ['event-4'], batchId: 'review-pending' });
    await f.run();
    assert.equal(f.calls.length, 2, 'A pending review must not start automatic analysis again.');
    resolveEventContinuityReview(f.repository, { agentId: 'owner', taskId: reviews[0].id,
      action: 'accept', candidateMemoryId: 'event-1' });
    assert.equal(f.repository.getMemory('event-4').metadata.eventContinuity.resolution, 'matched');
  }
  runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds: ['event-4'], batchId: 'repeat' });
  await f.run();
  assert.equal(f.calls.length, 2, 'Completed or reviewed decisions never cause another whole-batch generation.');
});

test('an unavailable candidate can only be repaired using the original allowed candidates', async t => {
  const f = fixture(t);
  f.seed('event-1'); await f.run(); f.seed('event-2');
  f.setDecision(({ memory, candidates, input }) => {
    if (input.validationErrors) {
      assert.deepEqual(input.events[0].candidateIds, ['event-1']);
      return matched(memory, candidates[0]);
    }
    return { ...matched(memory, candidates[0]), candidateId: 'unavailable' };
  });
  await f.run();
  assert.equal(f.calls.length, 2);
  assert.equal(f.repository.getMemory('event-2').metadata.eventContinuity.targetMemoryId, 'event-1');
});

test('a repair batch keeps its corrected decision when a sibling repair is missing', async t => {
  const f = fixture(t);
  f.seed('event-1', { queue: false }); await f.run();
  for (let i = 2; i <= 4; i++) f.seed(`event-${i}`, { queue: false });
  runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds: ['event-1', 'event-2', 'event-3', 'event-4'] });
  f.setDecision(({ memory, candidates, input }) => {
    const match = matched(memory, candidates.find(candidate => candidate.id === 'event-1'));
    if (input.validationErrors) {
      assert.deepEqual(input.events.map(event => event.memoryId), ['event-2', 'event-3']);
      assert.deepEqual(input.memories.map(memory => memory.id).sort(), ['event-1', 'event-2', 'event-3', 'event-4']);
    }
    return memory.id === 'event-3' || (memory.id === 'event-2' && !input.validationErrors)
      ? { ...match, relation: '' } : match;
  });
  const generator = async request => {
    const response = await f.generator(request);
    if (JSON.parse(request.input).validationErrors) response.output.matches.pop();
    return response;
  };
  await f.run({ generator });
  assert.equal(f.calls.length, 2);
  for (const id of ['event-2', 'event-4']) assert.equal(f.repository.getMemory(id).metadata.eventContinuity.resolution, 'matched');
  assert.equal(f.repository.getMemory('event-3').metadata.eventContinuity.resolution, 'ambiguous');
  assert.equal(f.repository.listMaintenanceTasks('owner').filter(task => task.task_type === 'event-continuity-review').length, 1);
});

for (const phase of ['initial', 'repair']) test(`source changes during ${phase} abort all writes and never use stale repair evidence`, async t => {
  const f = fixture(t);
  f.seed('event-1'); await f.run();
  for (const id of ['event-2', 'event-3']) f.seed(id, { queue: false });
  runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds: ['event-2', 'event-3'] });
  f.setDecision(({ memory, candidates, input }) => {
    if ((phase === 'repair') === Boolean(input.validationErrors)) {
      f.database.prepare('UPDATE source_records SET content=? WHERE id=?').run('已修改的原话', memory.sources[0].id);
    }
    const match = matched(memory, candidates[0]);
    return memory.id === 'event-2' && !input.validationErrors ? { ...match, relation: '' } : match;
  });
  await assert.rejects(f.run(), /evidence changed/);
  assert.equal(f.calls.length, phase === 'initial' ? 1 : 2);
  for (const id of ['event-2', 'event-3']) assert.equal(f.repository.getMemory(id).metadata.eventContinuity, undefined);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE provenance='event-continuity-v1'").get().n, 0);
});

for (const failure of ['budget', 'transport', 'schema', 'coverage', 'self-link']) test(`bounded repair retains valid decisions and leaves one review after ${failure}`, async t => {
  const f = fixture(t);
  f.seed('event-1', { queue: false }); await f.run();
  for (let i = 2; i <= 3; i++) f.seed(`event-${i}`, { queue: false });
  runImmediateMemoryMaintenance({ repository: f.repository, agentId: 'owner', memoryIds: ['event-1', 'event-2', 'event-3'] });
  f.setDecision(({ memory, candidates, input }) => {
    const match = matched(memory, candidates.find(candidate => candidate.id === 'event-1'));
    return memory.id === 'event-2' && !input.validationErrors ? { ...match, relation: '' } : match;
  });
  const generator = Object.assign(async request => {
    const input = JSON.parse(request.input);
    if (input.validationErrors) {
      if (failure === 'transport') throw new Error('temporary connection failure');
      if (failure === 'schema') throw Object.assign(new Error('invalid schema'), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
      if (failure === 'coverage') return { output: { matches: [] } };
      if (failure === 'self-link') {
        const byId = new Map(input.memories.map(memory => [memory.id, memory]));
        const match = matched(byId.get('event-2'), byId.get('event-1'));
        return { output: { matches: [{ ...match, candidateId: match.memoryId }] } };
      }
    }
    return f.generator(request);
  }, { assertRequestBudget: request => {
    if (failure === 'budget' && JSON.parse(request.input).validationErrors) throw Object.assign(new Error('repair exceeds provider budget'), { code: 'MEMORY_STATE_ANALYSIS_INPUT_TOO_LARGE' });
  } });
  let providerCalls = 0;
  const counted = Object.assign(request => { providerCalls++; return generator(request); }, { assertRequestBudget: generator.assertRequestBudget });
  await f.run({ generator: counted });
  assert.equal(providerCalls, failure === 'budget' ? 1 : 2);
  assert.equal(f.repository.getMemory('event-3').metadata.eventContinuity.resolution, 'matched');
  assert.equal(f.repository.getMemory('event-2').metadata.eventContinuity.resolution, 'ambiguous');
  const review = f.repository.listMaintenanceTasks('owner').find(task => task.task_type === 'event-continuity-review');
  assert.equal(review.review_state, 'pending');
  assert.equal(review.result.diagnostics.origin, 'validation');
  await f.run({ generator: counted });
  assert.equal(providerCalls, failure === 'budget' ? 1 : 2);
});

for (const measured of [false, true]) test(`the configured character budget also bounds repair before another model call (measured=${measured})`, async t => {
  const f = fixture(t);
  f.seed('event-1'); await f.run();
  f.seed('event-2', { content: '书单记录含有 "引号" 和 \\ 路径。'.repeat(30) });
  if (measured) f.generator.measureRequest = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'test-key', model: 'fixture' },
    fetchImpl: () => { throw new Error('Only request serialization is used here.'); },
  }).measureRequest;
  f.setDecision(({ memory, candidates }) => ({ ...matched(memory, candidates[0]), relation: '' }));
  const prepared = await f.prepare({ memoryIds: ['event-2'] });
  prepared.maximumRequestCharacters = measured ? f.generator.measureRequest(prepared.request)
    : prepared.request.input.length + prepared.request.systemPrompt.length + JSON.stringify(prepared.request.schema).length;
  const result = await applyEventContinuity({ repository: f.repository, agentId: 'owner', prepared, generator: f.generator });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(result.repair, { requested: 1, repaired: 0, sentToReview: 1 });
  const review = f.repository.getMaintenanceTask('owner', result.reviews[0].taskId);
  assert.match(review.result.diagnostics.repairError, /exceeds maximumRequestCharacters/);
});

for (const failedRepair of [false, true]) test(`usage includes both the original call and the ${failedRepair ? 'failed' : 'successful'} repair`, async t => {
  const f = fixture(t), root = mkdtempSync(join(tmpdir(), 'event-continuity-usage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  f.seed('event-1'); await f.run(); f.seed('event-2');
  f.setDecision(({ memory, candidates, input }) => ({ ...matched(memory, candidates[0]),
    ...(!input.validationErrors ? { relation: '' } : {}) }));
  const generator = async request => {
    const repair = Boolean(JSON.parse(request.input).validationErrors);
    if (repair && failedRepair) throw Object.assign(new Error('repair failed'), { usage: { inputTokens: 70, outputTokens: 10, totalTokens: 80 }, model: 'test' });
    return { ...await f.generator(request), usage: { inputTokens: repair ? 70 : 100, outputTokens: 10, totalTokens: repair ? 80 : 110 } };
  };
  const ledger = join(root, 'usage.jsonl');
  await f.run({ generator, usageLedgerPath: ledger });
  const events = readFileSync(ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(event => event.source === 'memory-analysis');
  assert.deepEqual(events.map(event => event.feature), ['event-continuity', 'event-continuity-repair']);
  assert.deepEqual(events.map(event => event.usage.totalTokens), [110, 80]);
});

test('cancellation during repair exits without applying decisions or creating a review', async t => {
  const f = fixture(t), controller = new AbortController();
  f.seed('event-1'); await f.run(); f.seed('event-2');
  f.setDecision(({ memory, candidates, input }) => {
    if (input.validationErrors) controller.abort(new Error('cancelled by host'));
    return { ...matched(memory, candidates[0]), relation: '' };
  });
  await assert.rejects(withEventSourceExecution(f.repository, () => f.run(), { signal: controller.signal }), /cancelled by host/);
  assert.equal(f.calls.length, 2);
  assert.equal(f.repository.getMemory('event-2').metadata.eventContinuity, undefined);
  assert.equal(f.repository.listMaintenanceTasks('owner').some(task => task.task_type === 'event-continuity-review'), false);
});

test('event continuity settles omitted events as new on clean initial replies, but protects truncated/parse-error replies and repair omissions', async t => {
  // Clean initial reply omitting independent events and rationale -> 0 repair calls.
  const clean = fixture(t);
  clean.seed('event-1'); await clean.run();
  clean.seed('event-2', { queue: false });
  clean.seed('event-3', { queue: false });
  runImmediateMemoryMaintenance({ repository: clean.repository, agentId: 'owner', memoryIds: ['event-2', 'event-3'] });
  let cleanCalls = 0;
  const cleanResult = await clean.run({ generator: async request => {
    cleanCalls++;
    assert.ok(!request.modelSchema.properties.matches.items.properties.resolution.enum.includes('new'));
    assert.ok(!Object.hasOwn(request.modelSchema.properties.matches.items.properties, 'rationale'));
    return { output: { matches: [{ memoryId: 'event-2', resolution: 'matched', candidateId: 'event-1', relation: 'completes' }] } };
  } });
  assert.equal(cleanCalls, 1);
  assert.equal(cleanResult.repair.requested, 0);
  assert.equal(clean.repository.getMemory('event-2').metadata.eventContinuity.resolution, 'matched');
  assert.equal(clean.repository.getMemory('event-2').metadata.eventContinuity.rationale, '');
  assert.equal(clean.repository.getMemory('event-3').metadata.eventContinuity.resolution, 'new');
  assert.equal(clean.repository.getMemory('event-3').metadata.eventContinuity.rationale, '');

  // Truncated initial reply with empty matches must NOT settle as implicit new; repair schema allows 'new' and missing repair item goes to review.
  const truncated = fixture(t);
  truncated.seed('event-1'); await truncated.run();
  truncated.seed('event-2', { queue: false });
  truncated.seed('event-3', { queue: false });
  runImmediateMemoryMaintenance({ repository: truncated.repository, agentId: 'owner', memoryIds: ['event-2', 'event-3'] });
  let truncCalls = 0;
  let repairAllowedNew = false;
  const truncResult = await truncated.run({ generator: async request => {
    truncCalls++;
    const input = JSON.parse(request.input);
    if (!input.validationErrors) {
      return { output: { matches: [] }, metadata: { outputTruncated: true } };
    }
    repairAllowedNew = request.modelSchema.properties.matches.items.properties.resolution.enum.includes('new');
    // Repair returns only event-2 as explicit 'new', omitting event-3 -> event-3 must go to review with missing-decision.
    return { output: { matches: [{ memoryId: 'event-2', resolution: 'new' }] } };
  } });
  assert.equal(truncCalls, 2);
  assert.equal(repairAllowedNew, true);
  assert.equal(truncResult.repair.requested, 2);
  assert.equal(truncResult.repair.repaired, 1);
  assert.equal(truncResult.repair.sentToReview, 1);
  assert.equal(truncated.repository.getMemory('event-2').metadata.eventContinuity.resolution, 'new');
  assert.equal(truncated.repository.getMemory('event-3').metadata.eventContinuity.resolution, 'ambiguous');
  const [review] = truncated.repository.listMaintenanceTasks('owner', { taskTypes: ['event-continuity-review'], reviewStates: ['pending'] });
  assert.equal(review.payload.memoryId, 'event-3');
  assert.deepEqual(review.result.diagnostics.repairProblems, ['missing-decision']);
});

test('event continuity repair systemPrompt replaces omission rule without contradiction and drops stale prose person instruction in zh and en', async t => {
  for (const variant of [
    {
      lang: 'zh',
      first: '博物馆周三上午闭馆维护。',
      second: '林因此取消了周三的参观计划。',
      forbidOmit: /独立新事件直接省略/u,
      requireRepairRule: /不得省略 validationErrors 中的任何 memoryId/u,
      forbidProsePerson: /正文中的已知人物用 people 中的编号写成 ⟦P1⟧/u,
      requireVerbatimQuotes: /newQuote 与 oldQuote 保留对应原话/u,
    },
    {
      lang: 'en',
      first: 'The museum closed on Wednesday morning for maintenance.',
      second: 'Lin cancelled the Wednesday museum visit.',
      forbidOmit: /omit independent new events/iu,
      requireRepairRule: /do not omit any memoryId from validationErrors/iu,
      forbidProsePerson: /as ⟦P1⟧ in prose/iu,
      requireVerbatimQuotes: /Keep newQuote and oldQuote verbatim/u,
    },
  ]) {
    await t.test(variant.lang, async t => {
      const f = fixture(t);
      f.seed('event-1', { title: 'event-1', content: variant.first });
      await f.run();
      f.seed('event-2', { title: 'event-2', content: variant.second });
      const prompts = [];
      await f.run({
        generator: async request => {
          prompts.push(request.systemPrompt);
          const input = JSON.parse(request.input);
          if (!input.validationErrors) {
            return { output: { matches: [{ memoryId: 'event-2', resolution: 'matched', candidateId: 'event-1', relation: '' }] } };
          }
          return { output: { matches: [{ memoryId: 'event-2', resolution: 'new' }] } };
        },
      });
      assert.equal(prompts.length, 2);
      const [initialPrompt, repairPrompt] = prompts;
      assert.match(initialPrompt, variant.forbidOmit);
      assert.doesNotMatch(initialPrompt, variant.forbidProsePerson);
      assert.match(initialPrompt, variant.requireVerbatimQuotes);
      assert.doesNotMatch(repairPrompt, variant.forbidOmit);
      assert.match(repairPrompt, variant.requireRepairRule);
      assert.doesNotMatch(repairPrompt, variant.forbidProsePerson);
      assert.match(repairPrompt, variant.requireVerbatimQuotes);
    });
  }
});
