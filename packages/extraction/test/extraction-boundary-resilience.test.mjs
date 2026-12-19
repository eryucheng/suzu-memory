import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, modelRequestTokenBudget, openMemoryDatabase, prepareModelRequest, withEventSourceExecution } from '@suzu-memory/core';
import { validateMemoryTaskOutput } from '@suzu-memory/service';
import {
  archiveLongTermEvidence,
  buildLongTermExtractionInput,
  buildLongTermExtractionRequest,
  decodeExtractionRepairOutput,
  decodeLongTermExtractionOutput,
  inspectDecodedLongTermExtraction,
  LONG_TERM_EXTRACTION_SCHEMA,
  normalizeGeneratedLongTermExtraction,
  parseGeneratedLongTermExtraction,
  runNameAddressBatchReview,
} from '../src/index.mjs';

test('runNameAddressBatchReview preserves valid items, tolerates nullable fields, and isolates persistent bad items into errorsByItemId', async () => {
  const items = [
    { itemId: 'r1', ref: 'E1', name: '方宁', aliases: [], evidence: { sourceRef: 'M0001', quote: '这丫头' }, relatedSourceRefs: ['M0001'], contextSummary: 's1', clues: ['anchor_not_literal_name'] },
    { itemId: 'r2', ref: 'E2', name: '唐老板', aliases: [], evidence: { sourceRef: 'M0002', quote: '茶馆老板姓唐' }, relatedSourceRefs: ['M0002'], contextSummary: 's2', clues: ['anchor_not_literal_name'] },
  ];
  const sourceMessages = [
    { ref: 'M0001', content: '这丫头把合同改完了。' },
    { ref: 'M0002', content: '茶馆老板姓唐。' },
  ];
  let calls = 0;
  const result = await runNameAddressBatchReview({
    stage: 'extraction_person',
    language: 'zh',
    items,
    sourceMessages,
    generator: async request => {
      calls++;
      const payload = JSON.parse(request.input);
      if (calls === 1) {
        assert.deepEqual(payload.items.map(i => i.itemId), ['r1', 'r2']);
        return {
          requestId: 'rev-1',
          output: { items: [{ itemId: 'r1', decision: 'confirm', name: null, aliases: ['', null], sourceRef: null, quote: null }] },
        };
      }
      assert.deepEqual(payload.items.map(i => i.itemId), ['r2']);
      return {
        requestId: 'rev-2',
        output: { items: [{ itemId: 'r2', decision: 'bogus_decision' }] },
      };
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.byItemId.get('r1')?.decision, 'confirm');
  assert.deepEqual(result.byItemId.get('r1')?.aliases, []);
  assert.equal(result.byItemId.has('r2'), false);
  assert.equal(result.errorsByItemId.get('r2')?.code, 'NAME_ADDRESS_REVIEW_INVALID');
  assert.deepEqual(result.items.map(i => i.itemId), ['r1']);
});

test('stateful memories require non-empty title or label instead of slicing 80 chars from content, keeping full title and distinct draft keys', () => {
  const identity = { companionId: 'lingyin', companionName: '铃音', primaryUserId: 'chengyan', primaryUserName: '程砚' };
  const { built, request } = buildLongTermExtractionRequest({
    identity,
    messages: [{ id: 'm1', role: 'user', speaker: '程砚', timestamp: '2026-09-10T10:00:00Z', text: '我在青港下雨天喜欢泡热乌龙茶看书，也喜欢听黑胶唱片整理北极星项目笔记。' }],
  });
  const sharedPrefix = '程砚在青港的阴雨周末里，总是会在书房窗边整理北极星项目的阶段笔记，并且习惯提前把桌面收拾干净、拉上百叶窗后再开始放松活动，这已经成为非常稳定的个人偏好了——具体来说，';
  assert.ok([...sharedPrefix].length > 80, `Expected shared prefix > 80 code points, got ${[...sharedPrefix].length}`);

  // 1) Two stateful candidates without label and with empty title sharing >80-char content prefix do NOT fabricate 80-char sliced labels,
  // keep distinct draft keys, and fail validation explicitly so repair can fill proper titles.
  const emptyTitleWire = {
    memories: [
      {
        category: 'preference',
        title: '',
        content: `${sharedPrefix}⟦P2⟧最喜欢泡一壶热乌龙茶慢慢看书。`,
        subject: { ref: 'P2' },
        temporalState: 'current',
        confidence: 0.9,
        importance: 0.6,
        evidence: ['M0001'],
      },
      {
        category: 'preference',
        title: '',
        content: `${sharedPrefix}⟦P2⟧最喜欢放一张黑胶唱片伴随核桃打盹。`,
        subject: { ref: 'P2' },
        temporalState: 'current',
        confidence: 0.9,
        importance: 0.6,
        evidence: ['M0001'],
      },
    ],
  };
  const decodedEmpty = validateMemoryTaskOutput(request, emptyTitleWire);
  assert.equal(decodedEmpty.memories[0].label, '');
  assert.equal(decodedEmpty.memories[1].label, '');
  assert.ok(decodedEmpty.memories[0].key.startsWith('state-draft-'));
  assert.ok(decodedEmpty.memories[1].key.startsWith('state-draft-'));
  assert.notEqual(decodedEmpty.memories[0].key, decodedEmpty.memories[1].key);

  const inspectedEmpty = inspectDecodedLongTermExtraction(decodedEmpty, built);
  assert.equal(inspectedEmpty.output.memories.length, 0);
  assert.equal(inspectedEmpty.failures.length, 2);
  for (const failure of inspectedEmpty.failures) {
    assert.match(failure.error.message, /label/u);
    assert.match(failure.error.message, /title/u);
  }
  assert.throws(() => normalizeGeneratedLongTermExtraction(emptyTitleWire, built), /label/u);

  // 2) Two stateful candidates with non-empty >80-char titles (including wire placeholders) preserve full labels without slicing and archive cleanly.
  const longTitleA = `${sharedPrefix}⟦P2⟧雨天偏爱热乌龙茶`;
  const longTitleB = `${sharedPrefix}⟦P2⟧雨天偏爱黑胶唱片`;
  const titledWire = {
    memories: [
      { ...emptyTitleWire.memories[0], title: longTitleA },
      { ...emptyTitleWire.memories[1], title: longTitleB },
    ],
  };
  const decodedTitled = validateMemoryTaskOutput(request, titledWire);
  assert.equal(decodedTitled.memories[0].label, longTitleA);
  assert.equal(decodedTitled.memories[1].label, longTitleB);
  assert.notEqual(decodedTitled.memories[0].key, decodedTitled.memories[1].key);

  const normalized = normalizeGeneratedLongTermExtraction(titledWire, built).memories;
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].stateLabel.includes('⟦'), false);
  assert.equal(normalized[1].stateLabel.includes('⟦'), false);
  assert.ok(normalized[0].stateLabel.startsWith(sharedPrefix) && normalized[0].stateLabel.endsWith('雨天偏爱热乌龙茶'));
  assert.ok(normalized[1].stateLabel.startsWith(sharedPrefix) && normalized[1].stateLabel.endsWith('雨天偏爱黑胶唱片'));
  assert.notEqual(normalized[0].canonicalKey, normalized[1].canonicalKey);

  const db = openMemoryDatabase(':memory:');
  const repository = new MemoryRepository(db);
  try {
    const archived = archiveLongTermEvidence({
      repository,
      agentId: 'lingyin',
      identity,
      batchId: 'full-title-state-labels',
      messages: built.messages,
      generatedMemories: normalized,
    });
    assert.equal(archived.stateAnalysisRequestsQueued, 2);
    const queued = repository.listStateAnalysisRequests('lingyin', { statuses: ['pending'] });
    assert.equal(queued.length, 2);
    assert.deepEqual(
      queued.map(item => item.target_label).sort(),
      [normalized[0].stateLabel, normalized[1].stateLabel].sort(),
    );
  } finally {
    db.close();
  }
});

test('incidental namesake topic words do not break person anchoring or mark distinctNamesake while real adjacent namesake cues still do', () => {
  const identity = { companionId: 'suzu', companionName: 'Suzu', primaryUserId: 'lin', primaryUserName: 'Lin' };
  const incidentalText = '张明今天来修电脑，聊到新上映那部同名小说改编剧，张明说原著更好看。';
  const built = buildLongTermExtractionInput({
    identity,
    messages: [{ id: 'm1', role: 'user', speaker: 'Lin', timestamp: '2026-09-10T10:00:00Z', text: incidentalText }],
  });
  const [mem] = normalizeGeneratedLongTermExtraction({
    entities: [{ ref: 'E1', kind: 'person', name: '张明', aliases: [], evidence: { sourceRef: 'M0001', quote: '张明' } }],
    memories: [{
      category: 'event',
      title: '张明来修电脑',
      content: '张明今天来修电脑，聊到同名小说改编剧。',
      subject: { ref: 'E1' },
      temporalState: 'completed',
      confidence: 0.9,
      importance: 0.6,
      evidence: ['M0001'],
      entityRefs: ['E1'],
    }],
  }, built).memories;
  assert.equal(mem.entityMentions[0].name, '张明');
  assert.equal(mem.entityMentions[0].distinctNamesake, undefined);

  const realNamesakeBuilt = buildLongTermExtractionInput({
    identity,
    messages: [{ id: 'm2', role: 'user', speaker: 'Lin', timestamp: '2026-09-10T10:01:00Z', text: '两个同名的李荔都来了。社区的李荔先走了。' }],
  });
  assert.throws(() => normalizeGeneratedLongTermExtraction({
    entities: [{ ref: 'E1', kind: 'person', name: '李荔', aliases: [], evidence: { sourceRef: 'M0001', quote: '李荔' } }],
    memories: [{
      category: 'event',
      title: '李荔先走了',
      content: '李荔先走了。',
      subject: { ref: 'E1' },
      temporalState: 'completed',
      confidence: 0.9,
      importance: 0.6,
      evidence: ['M0001'],
      entityRefs: ['E1'],
    }],
  }, realNamesakeBuilt), /缺少可定位/u);
});

test('entity aliases clean blanks/nulls and same-window cross-message E reuse merges aliases while blocking cross-window or namesake rebinds', () => {
  const identity = { companionId: 'suzu', companionName: 'Suzu', primaryUserId: 'lin', primaryUserName: 'Lin' };
  const built = buildLongTermExtractionInput({
    identity,
    archiveWindows: [
      {
        id: 'w1',
        messages: [
          { id: 'm1', role: 'user', speaker: 'Lin', timestamp: '2026-09-10T10:00:00Z', text: '陈明上午带了咖啡。' },
          { id: 'm2', role: 'user', speaker: 'Lin', timestamp: '2026-09-10T10:05:00Z', text: '陈明下午又顺路送了点心，大家都叫他小陈。' },
          { id: 'm3', role: 'user', speaker: 'Lin', timestamp: '2026-09-10T10:10:00Z', text: '另一个同名的陈明晚上也来串门了。' },
        ],
      },
      {
        id: 'w2',
        messages: [
          { id: 'm4', role: 'user', speaker: 'Lin', timestamp: '2026-09-11T10:00:00Z', text: '陈明第二天又打来电话。' },
        ],
      },
    ],
  });

  const decodedAliases = decodeLongTermExtractionOutput({
    entities: [
      { ref: 'E1', kind: 'person', name: '陈明', aliases: ['', null, ' 小陈 '], evidence: { sourceRef: 'M0001', quote: '陈明' } },
      { ref: 'E2', kind: 'object', name: '咖啡', aliases: null },
    ],
    memories: [],
  }, built);
  assert.deepEqual(decodedAliases.entities[0].aliases, ['小陈']);
  assert.deepEqual(decodedAliases.entities[1].aliases, []);

  const bindings = new Map([
    ['E1', { ref: 'E1', kind: 'person', name: '陈明', aliases: [], evidence: { sourceRef: 'M0001', quote: '陈明' } }],
  ]);
  const reused = inspectDecodedLongTermExtraction(decodeLongTermExtractionOutput({
    entities: [{ ref: 'E1', kind: 'person', name: '陈明', aliases: ['小陈'], evidence: { sourceRef: 'M0002', quote: '陈明' } }],
    memories: [{
      category: 'event',
      title: '陈明送点心',
      content: '陈明下午顺路送了点心。',
      subject: { ref: 'E1' },
      temporalState: 'completed',
      confidence: 0.9,
      importance: 0.6,
      sourceRefs: ['M0002'],
      entityRefs: ['E1'],
    }],
  }, built), built, bindings);
  assert.equal(reused.failures.length, 0);
  assert.equal(reused.output.memories.length, 1);
  assert.deepEqual(reused.output.memories[0].entityMentions[0].aliases, ['小陈']);

  for (const badEntity of [
    { ref: 'E1', kind: 'person', name: '陈明', aliases: [], evidence: { sourceRef: 'M0003', quote: '陈明' } },
    { ref: 'E1', kind: 'person', name: '陈明', aliases: [], evidence: { sourceRef: 'M0004', quote: '陈明' } },
    { ref: 'E1', kind: 'person', name: '张明', aliases: [], evidence: { sourceRef: 'M0002', quote: '陈明' } },
  ]) {
    const failed = inspectDecodedLongTermExtraction(decodeLongTermExtractionOutput({
      entities: [badEntity],
      memories: [{
        category: 'event',
        title: '测试冲突',
        content: '陈明来了。',
        subject: { ref: 'E1' },
        temporalState: 'completed',
        confidence: 0.9,
        importance: 0.6,
        sourceRefs: [badEntity.evidence.sourceRef],
        entityRefs: ['E1'],
      }],
    }, built), built, bindings);
    assert.equal(failed.output.memories.length, 0);
    assert.equal(failed.failures.length, 1);
  }
});

test('subject scope objects deterministically fill missing or null name across extraction and repair', () => {
  const baseMemory = {
    category: 'event',
    title: '下午不下雨',
    content: '有人提到下午不下雨。',
    actors: [],
    reality: 'real',
    evidenceMode: 'explicit',
    temporalState: 'completed',
    revisionAction: 'add',
    time: null,
    confidence: 0.9,
    importance: 0.5,
    sourceRefs: ['M0001'],
  };
  for (const scope of ['shared', 'world', 'unknown']) {
    for (const subject of [{ scope }, { scope, name: null }]) {
      const parsed = parseGeneratedLongTermExtraction({ memories: [{ ...baseMemory, subject }] });
      assert.deepEqual(parsed.memories[0].subject, { scope, name: '' });
      const repaired = decodeExtractionRepairOutput({
        results: [{ candidateIndex: 0, status: 'repaired', memories: [{ ...baseMemory, subject }] }],
      });
      assert.deepEqual(repaired.results[0].memories[0].subject, { scope, name: '' });
    }
  }
  const explicitName = parseGeneratedLongTermExtraction({
    memories: [{ ...baseMemory, subject: { scope: 'world', name: '天气' } }],
  });
  assert.deepEqual(explicitName.memories[0].subject, { scope: 'world', name: '天气' });
  assert.throws(() => parseGeneratedLongTermExtraction({
    memories: [{ ...baseMemory, subject: { scope: 'invalid' } }],
  }));
  assert.throws(() => parseGeneratedLongTermExtraction({
    memories: [{ ...baseMemory, subject: { scope: 'unknown' }, actors: [{ role: 'participant', person: { scope: 'unknown' }, confidence: 0.8 }] }],
  }));
  const { request } = buildLongTermExtractionRequest({
    messages: [{ id: 'm1', role: 'user', speaker: 'Lin', timestamp: '2026-09-10T10:00:00Z', text: '他说下午不下雨。' }],
  });
  assert.match(LONG_TERM_EXTRACTION_SCHEMA.properties.memories.items.properties.subject.description, /\{"scope":"shared"\|"world"\|"unknown","name":""\}/u);
  assert.match(request.modelSchema.properties.memories.items.properties.subject.description, /\{"scope":"shared"\|"world"\|"unknown","name":""\}/u);
});

test('bounded retry on single-item/containerError, MAX_TOKENS usage accounting, and onReceipt before execution currency check', async t => {
  const item1 = { itemId: 'r1', ref: 'E1', name: '方宁', aliases: [], evidence: { sourceRef: 'M0001', quote: '这丫头' }, relatedSourceRefs: ['M0001'], contextSummary: 's1', clues: ['anchor_not_literal_name'] };
  const item2 = { itemId: 'r2', ref: 'E2', name: '唐老板', aliases: [], evidence: { sourceRef: 'M0002', quote: '茶馆老板姓唐' }, relatedSourceRefs: ['M0002'], contextSummary: 's2', clues: ['anchor_not_literal_name'] };
  const sourceMessages = [
    { ref: 'M0001', content: '这丫头把合同改完了。' },
    { ref: 'M0002', content: '茶馆老板姓唐。' },
  ];

  // 1) Whole-batch containerError (chunkValid.size === 0) retries once and recovers
  let containerCalls = 0;
  const recovered = await runNameAddressBatchReview({
    stage: 'extraction_person',
    language: 'zh',
    items: [item1, item2],
    sourceMessages,
    generator: async () => {
      containerCalls++;
      if (containerCalls === 1) return { requestId: 'bad-container', usage: { totalTokens: 20 }, durationMs: 10, output: { wrong: true } };
      return {
        requestId: 'good-container',
        usage: { totalTokens: 30 },
        durationMs: 15,
        output: { items: [{ itemId: 'r1', decision: 'confirm' }, { itemId: 'r2', decision: 'confirm' }] },
      };
    },
  });
  assert.equal(containerCalls, 2);
  assert.equal(recovered.byItemId.size, 2);
  assert.equal(recovered.errorsByItemId.size, 0);
  assert.equal(recovered.usage.totalTokens, 50);
  assert.equal(recovered.durationMs, 25);

  // 2) Single-item persistent failure is bounded to 1 retry (2 total calls)
  let singleCalls = 0;
  const singleFailed = await runNameAddressBatchReview({
    stage: 'extraction_person',
    language: 'zh',
    items: [item1],
    sourceMessages,
    generator: async () => {
      singleCalls++;
      return { requestId: `single-${singleCalls}`, output: { items: [{ itemId: 'r1', decision: 'bogus' }] } };
    },
  });
  assert.equal(singleCalls, 2);
  assert.equal(singleFailed.byItemId.size, 0);
  assert.equal(singleFailed.errorsByItemId.get('r1')?.code, 'NAME_ADDRESS_REVIEW_INVALID');

  // 3) Direct MAX_TOKENS error on split includes failed chunk usage and durationMs in stats
  let splitCalls = 0;
  const splitReceipts = [];
  const splitRes = await runNameAddressBatchReview({
    stage: 'extraction_person',
    language: 'zh',
    items: [item1, item2],
    sourceMessages,
    onReceipt: receipt => splitReceipts.push(receipt),
    generator: async request => {
      splitCalls++;
      const payload = JSON.parse(request.input);
      if (payload.items.length === 2) {
        throw Object.assign(new Error('Output truncated at max tokens.'), {
          code: 'MAX_TOKENS',
          model: 'review-model',
          requestId: 'rev-trunc',
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          durationMs: 40,
        });
      }
      return {
        model: 'review-model',
        requestId: `rev-${payload.items[0].itemId}`,
        usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
        durationMs: 25,
        output: { items: [{ itemId: payload.items[0].itemId, decision: 'confirm' }] },
      };
    },
  });
  assert.equal(splitCalls, 3);
  assert.equal(splitRes.byItemId.size, 2);
  assert.equal(splitRes.receipts.length, 3);
  assert.equal(splitReceipts.length, 3);
  assert.equal(splitRes.usage.totalTokens, 270);
  assert.equal(splitRes.durationMs, 90);

  // 4) onReceipt runs before assertEventSourceExecutionCurrent() throws without swallowing the abort error
  const db = openMemoryDatabase(':memory:');
  const repository = new MemoryRepository(db);
  t.after(() => db.close());
  const controller = new AbortController();
  const recorded = [];
  await assert.rejects(
    () => withEventSourceExecution(repository, () => runNameAddressBatchReview({
      stage: 'extraction_person',
      language: 'zh',
      items: [item1],
      sourceMessages,
      onReceipt: receipt => recorded.push(receipt),
      generator: async () => {
        controller.abort(new DOMException('Source scope changed mid-flight.', 'AbortError'));
        throw Object.assign(new Error('Provider error after spend'), {
          model: 'review-model',
          requestId: 'rev-midflight',
          usage: { inputTokens: 55, outputTokens: 15, totalTokens: 70 },
          durationMs: 18,
        });
      },
    }), { signal: controller.signal }),
    error => error?.name === 'AbortError',
  );
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].usage.totalTokens, 70);
});

test('runNameAddressBatchReview splits overflowing multi-item batches before trimming, and trims oversized single-item summary with explicit original length when needed', async () => {
  const sourceMessages = [];
  for (let i = 1; i <= 12; i++) {
    sourceMessages.push({
      ref: `M${String(i).padStart(4, '0')}`,
      content: `第 ${i} 轮：程砚和同事在青港讨论北极星发布计划与接口细节。`.repeat(3),
    });
  }
  const refsA = sourceMessages.slice(0, 6).map(m => m.ref);
  const refsB = sourceMessages.slice(6, 12).map(m => m.ref);

  // 1) Multi-item batch overflows tight contextTokenLimit, splits into 2 single-item chunks, and each chunk fits completely with 0 omission markers.
  const splitPayloads = [];
  const splitGenerator = async request => {
    const payload = JSON.parse(request.input);
    splitPayloads.push(payload);
    return {
      requestId: `split-${splitPayloads.length}`,
      output: { items: payload.items.map(item => ({ itemId: item.itemId, decision: 'confirm' })) },
    };
  };
  Object.defineProperty(splitGenerator, 'contextTokenLimit', { value: 2300, enumerable: true });

  const splitResult = await runNameAddressBatchReview({
    stage: 'extraction_person',
    language: 'zh',
    items: [
      { itemId: 'r1', ref: 'E1', name: '顾言', aliases: ['老顾'], evidence: { sourceRef: 'M0006', quote: '同事' }, relatedSourceRefs: refsA, contextSummary: '顾言跟进青港接口', clues: ['anchor_not_literal_name'] },
      { itemId: 'r2', ref: 'E2', name: '沈柚', aliases: ['柚子'], evidence: { sourceRef: 'M0012', quote: '朋友' }, relatedSourceRefs: refsB, contextSummary: '沈柚核对北极星文档', clues: ['anchor_not_literal_name'] },
    ],
    sourceMessages,
    generator: splitGenerator,
  });
  assert.equal(splitPayloads.length, 2);
  assert.equal(splitResult.byItemId.size, 2);
  for (const payload of splitPayloads) {
    assert.equal(payload.items.length, 1);
    assert.equal(payload.sourceMessages.length, 6);
    assert.equal(payload.sourceMessages.some(entry => entry.omitted), false);
  }

  // 2) Single item whose contextSummary alone exceeds contextTokenLimit trims contextSummary with explicit original length while keeping anchor evidence.
  const hugeSummary = `${'程砚在青港记录的北极星长段联调背景摘要：'.repeat(120)}末尾关键结论归属顾言。`;
  let trimmedRequest = null;
  const summaryGenerator = async request => {
    trimmedRequest = request;
    return { requestId: 'trim-summary', output: { items: [{ itemId: 'r1', decision: 'confirm' }] } };
  };
  Object.defineProperty(summaryGenerator, 'contextTokenLimit', { value: 2000, enumerable: true });

  const summaryResult = await runNameAddressBatchReview({
    stage: 'extraction_person',
    language: 'zh',
    items: [{
      itemId: 'r1',
      ref: 'E1',
      name: '顾言',
      aliases: [],
      evidence: { sourceRef: 'M0006', quote: '同事' },
      relatedSourceRefs: refsA,
      contextSummary: hugeSummary,
      clues: ['anchor_not_literal_name'],
    }],
    sourceMessages,
    generator: summaryGenerator,
  });
  assert.equal(summaryResult.byItemId.get('r1')?.decision, 'confirm');
  assert.ok(trimmedRequest);
  const measured = prepareModelRequest(trimmedRequest, modelRequestTokenBudget(summaryGenerator), 256);
  assert.equal(measured.budgetFailure, '');
  assert.equal(measured.budgetOverflow, '');
  const trimmedPayload = JSON.parse(trimmedRequest.input);
  assert.match(trimmedPayload.items[0].contextSummary, /原长 \d+ 字/u);
  assert.ok(trimmedPayload.sourceMessages.some(entry => entry.ref === 'M0006'));
  assert.ok(trimmedPayload.sourceMessages.some(entry => entry.omitted && entry.omittedRange === 'M0001..M0005' && entry.omittedCount === 5));
});
