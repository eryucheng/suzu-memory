import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildLongTermExtractionInput,
  decodeLongTermExtractionOutput,
  detectExtractionPersonReviewClues,
  normalizeGeneratedLongTermExtraction,
  parseGeneratedLongTermExtraction,
} from '../src/index.mjs';

const evidenceEvent = {
  title: '事件记录',
  category: 'event',
  subject: { ref: 'P2' },
  actors: [],
  reality: 'real',
  evidenceMode: 'explicit',
  temporalState: 'completed',
  revisionAction: 'add',
  time: null,
  confidence: 0.9,
  importance: 0.6,
  evidence: ['M0001'],
};

test('target contract accepts targetless belief, normalizes single_item, and guards relationship_status upfront', () => {
  const identity = { companionId: 'suzu', companionName: 'Suzu', primaryUserId: 'lin', primaryUserName: 'Lin' };
  const built = buildLongTermExtractionInput({
    identity,
    messages: [{ id: 'm1', role: 'user', speaker: 'Lin', timestamp: '2026-09-10T10:00:00Z', text: '我觉得早起确实能让人清醒很多。' }],
  });
  const base = {
    title: '早起能让人清醒', content: '⟦P2⟧认为早起确实能让人清醒很多。',
    subject: { ref: 'P2' }, actors: [], reality: 'real', evidenceMode: 'explicit',
    temporalState: 'current', time: null, confidence: 0.9, importance: 0.6, evidence: ['M0001'],
  };
  const omitted = normalizeGeneratedLongTermExtraction({ memories: [{ ...base, category: 'belief' }] }, built).memories[0];
  assert.equal(omitted.stateFamily, 'belief');
  assert.equal(omitted.stateTarget, undefined);

  const nulled = normalizeGeneratedLongTermExtraction({ memories: [{ ...base, category: 'belief', target: null }] }, built).memories[0];
  assert.equal(nulled.stateFamily, 'belief');
  assert.equal(nulled.stateTarget, undefined);

  const targeted = normalizeGeneratedLongTermExtraction({ memories: [{ ...base, category: 'belief', target: { world: '早起' } }] }, built).memories[0];
  assert.equal(targeted.stateTarget.objectRole, 'world');
  assert.equal(targeted.stateTarget.objectName, '早起');

  assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ ...base, category: 'belief', target: { trigger: { world: '早起' } } }] }, built), /target/u);

  for (const identityField of ['relationship_status', 'occupation']) {
    const raw = { memories: [{ ...base, category: 'identity', target: { identityField, fieldCardinality: 'single_item' } }] };
    const decoded = decodeLongTermExtractionOutput(raw, built);
    assert.equal(decoded.memories[0].target.fieldCardinality, 'single');
    const parsed = parseGeneratedLongTermExtraction(raw, built).memories[0];
    assert.equal(parsed.target.fieldCardinality, 'single');
  }
  for (const cardinality of ['multi_item', 'sequence']) {
    const raw = { memories: [{ ...base, category: 'identity', target: { identityField: 'relationship_status', fieldCardinality: cardinality } }] };
    assert.equal(decodeLongTermExtractionOutput(raw, built).memories[0].target.fieldCardinality, 'single');
    assert.equal(parseGeneratedLongTermExtraction(raw, built).memories[0].target.fieldCardinality, 'single');
  }
  assert.throws(() => parseGeneratedLongTermExtraction({
    memories: [{ ...base, category: 'identity', target: { identityField: 'relationship_status', fieldCardinality: 'bogus' } }],
  }, built), /fieldCardinality/u);
  assert.throws(() => parseGeneratedLongTermExtraction({
    memories: [{ ...base, category: 'identity', target: { ref: 'P2' } }],
  }, built), /target/u);
  assert.throws(() => parseGeneratedLongTermExtraction({
    memories: [{ ...base, category: 'relationship', target: { counterpart: { ref: 'P2' }, dimension: 'trust' } }],
  }, built), /target\.counterpart/u);
});

test('person anchor matching, quote normalization, sibling fallback, repeated kinship/alias, and target entityRefs', () => {
  const identity = { companionId: 'suzu', companionName: 'Suzu', primaryUserId: 'lin', primaryUserName: 'Lin' };

  // 1) Qualified names with short literal forms of address (plus negative redlines).
  const qualifiedText = '今天去街角书店取书，老板说这套书刚到。我同事小周也夸了句，隔壁王阿姨送了饺子，赵总说下周定，我表妹也来帮忙。';
  const qualifiedBuilt = buildLongTermExtractionInput({
    identity,
    messages: [{ id: 'q1', role: 'user', speaker: 'Lin', text: qualifiedText }],
  });
  const qualifiedEntities = [
    { ref: 'E1', kind: 'person', name: '书店老板', aliases: [], evidence: { sourceRef: 'M0001', quote: '老板' } },
    { ref: 'E2', kind: 'person', name: '同事小周', aliases: [], evidence: { sourceRef: 'M0001', quote: '小周' } },
    { ref: 'E3', kind: 'person', name: '隔壁王阿姨', aliases: [], evidence: { sourceRef: 'M0001', quote: '王阿姨' } },
    { ref: 'E4', kind: 'person', name: '赵总（领导）', aliases: [], evidence: { sourceRef: 'M0001', quote: '赵总' } },
    { ref: 'E5', kind: 'person', name: '小夏表妹', aliases: [], evidence: { sourceRef: 'M0001', quote: '我表妹' } },
  ];
  const qualifiedDraft = {
    ...evidenceEvent,
    title: '书店和邻里消息',
    content: '书店老板、同事小周、隔壁王阿姨、赵总（领导）和小夏表妹都提到了近况。',
    entityRefs: ['E1', 'E2', 'E3', 'E4', 'E5'],
  };
  const [qualifiedMem] = normalizeGeneratedLongTermExtraction({ entities: qualifiedEntities, memories: [qualifiedDraft] }, qualifiedBuilt).memories;
  assert.equal(qualifiedMem.entityMentions.length, 5);
  assert.equal(qualifiedMem.entityMentions[0].evidence.quote, '老板');
  assert.equal(qualifiedMem.entityMentions[3].evidence.quote, '赵总');
  assert.equal(qualifiedMem.entityMentions[4].evidence.quote, '我表妹');

  const clueBuilt = buildLongTermExtractionInput({
    identity,
    messages: [{ id: 'neg', role: 'user', speaker: 'Lin', text: '我继爸和my dad都来了，他说是同事和friend，还提了Mina。楼下茶馆老板姓唐，三楼的老太太和邻座一位大哥也在。' }],
  });
  for (const [name, quote] of [
    ['小夏的父亲', '我继爸'],
    ["Jolene's mom", 'my dad'],
    ["Lin's friend", 'Mina'],
    ['Mina', 'friend'],
    ['张三', '他'],
    ['同事小周', '同事'],
    ['唐老板', '茶馆老板姓唐'],
    ['三楼老太太', '三楼的老太太'],
    ['邻座大哥', '邻座一位大哥'],
  ]) {
    const decl = { ref: 'E1', kind: 'person', name, aliases: [], evidence: { sourceRef: 'M0001', quote } };
    const normalized = normalizeGeneratedLongTermExtraction({
      entities: [decl],
      memories: [{ ...evidenceEvent, content: `${name}提到了这件事。`, entityRefs: ['E1'] }],
    }, clueBuilt).memories;
    assert.equal(normalized.length, 1, `${name} vs ${quote} passes structural anchoring`);
    assert.ok(detectExtractionPersonReviewClues(decl, clueBuilt.messages).includes('anchor_not_literal_name'),
      `${name} vs ${quote} triggers review clue`);
  }

  // Clean fast-path declarations incur zero review clues.
  for (const [decl, text] of [
    [{ ref: 'E1', kind: 'person', name: '王阿姨', aliases: [], evidence: { sourceRef: 'M0001', quote: '王阿姨' } }, '王阿姨送了饺子。'],
    [{ ref: 'E1', kind: 'person', name: '雾港守灯人', aliases: ['守灯人'], evidence: { sourceRef: 'M0001', quote: '守灯人' } }, '大家管雾港守灯人叫守灯人。'],
    [{ ref: 'E1', kind: 'person', name: '赵总', aliases: ['老赵'], evidence: { sourceRef: 'M0001', quote: '老赵' } }, '赵总也就是老赵说下周定。'],
    [{ ref: 'E1', kind: 'person', name: '沈青', aliases: ['青灯客'], evidence: { sourceRef: 'M0001', quote: '青灯客' } }, '沈青笔名青灯客。'],
    [{ ref: 'E1', kind: 'person', name: "User's dad", aliases: [], evidence: { sourceRef: 'M0001', quote: 'My dad' } }, 'My dad called today.'],
    [{ ref: 'E1', kind: 'person', name: '林澈', aliases: [], evidence: { sourceRef: 'M0001', quote: '另一个叫林澈的人' } }, '另一个叫林澈的人来了。'],
  ]) {
    assert.deepEqual(detectExtractionPersonReviewClues(decl, [{ text }]), [], `${decl.name} should skip review`);
  }

  // 2) Formatting tolerance, cross-fragment quotes, sibling fallback, omitted evidence fallback, and non-person isolation.
  const quoteBuilt = buildLongTermExtractionInput({
    identity,
    messages: [
      { id: 'c1', role: 'user', speaker: 'Lin', text: '见到老韩了，老韩说下周来。赵总今天没来。Lin’s Cafe also opened.' },
      { id: 'c2', role: 'user', speaker: 'Lin', text: '他说方案明天发。' },
    ],
  });
  const quoteEntities = [
    { ref: 'E1', kind: 'person', name: '老韩', aliases: [], evidence: { sourceRef: 'M0001', quote: '〔1〕老韩' } },
    { ref: 'E2', kind: 'person', name: '老韩', aliases: [], evidence: { sourceRef: 'M0001.1', quote: '见到老韩了，老韩说' } },
    { ref: 'E3', kind: 'person', name: '赵总', aliases: [], evidence: { sourceRef: 'M0002', quote: '赵总' } },
    { ref: 'E4', kind: 'person', name: '赵总', aliases: [] },
    { ref: 'E5', kind: 'place', name: '清溪茶馆', aliases: [], evidence: { sourceRef: 'M0002', quote: '不存在的引文' } },
    { ref: 'E6', kind: 'place', name: "Lin's Cafe", aliases: [], evidence: { sourceRef: 'M0001', quote: "lin's cafe" } },
    { ref: 'E7', kind: 'animal', name: 'Shadow', aliases: [], evidence: { sourceRef: 'M0004.2', quote: 'Her name is Luna!' } },
  ];
  const [m1] = normalizeGeneratedLongTermExtraction({
    entities: [quoteEntities[0]],
    memories: [{ ...evidenceEvent, content: '老韩说下周来。', entityRefs: ['E1'] }],
  }, quoteBuilt).memories;
  assert.equal(m1.entityMentions[0].evidence.quote, '老韩');

  const [m2] = normalizeGeneratedLongTermExtraction({
    entities: [quoteEntities[1]],
    memories: [{ ...evidenceEvent, content: '老韩说下周来。', entityRefs: ['E2'] }],
  }, quoteBuilt).memories;
  assert.equal(m2.entityMentions[0].evidence.quote, '见到老韩了，老韩说');

  const [m3] = normalizeGeneratedLongTermExtraction({
    entities: [quoteEntities[2]],
    memories: [{ ...evidenceEvent, content: '赵总说方案明天发。', evidence: ['M0002'], entityRefs: ['E3'] }],
  }, quoteBuilt).memories;
  assert.equal(m3.entityMentions[0].evidence.sourceRef, 'M0001');
  assert.equal(m3.entityMentions[0].evidence.quote, '赵总');

  const [m4] = normalizeGeneratedLongTermExtraction({
    entities: [quoteEntities[3]],
    memories: [{ ...evidenceEvent, content: '赵总说方案明天发。', evidence: ['M0002'], entityRefs: ['E4'] }],
  }, quoteBuilt).memories;
  assert.equal(m4.entityMentions[0].evidence.sourceRef, 'M0001');
  assert.equal(m4.entityMentions[0].evidence.quote, '赵总');

  const [m5] = normalizeGeneratedLongTermExtraction({
    entities: [quoteEntities[4], quoteEntities[5], quoteEntities[6]],
    memories: [{ ...evidenceEvent, content: '提到了清溪茶馆、Lin’s Cafe和Shadow。', evidence: ['M0002'], entityRefs: ['E5', 'E6', 'E7'] }],
  }, quoteBuilt).memories;
  assert.equal(m5.entityMentions.find(item => item.ref === 'E5').evidence, undefined);
  assert.equal(m5.entityMentions.find(item => item.ref === 'E6').evidence.quote, 'Lin’s Cafe');
  assert.equal(m5.entityMentions.find(item => item.ref === 'E7').evidence, undefined);

  // 3) Same-message repeated kinship/alias without namesake cue succeeds while competing spans still fail.
  const repeatBuilt = buildLongTermExtractionInput({
    identity,
    messages: [{ id: 'r1', role: 'user', speaker: 'Lin', text: '我妈今天去了医院，我妈说结果挺好。苏店长还送了茶叶，苏店长人真好。教练来了。' }],
  });
  const [repeatMem] = normalizeGeneratedLongTermExtraction({
    entities: [
      { ref: 'E1', kind: 'person', name: '我妈', aliases: [], evidence: { sourceRef: 'M0001', quote: '我妈' } },
      { ref: 'E2', kind: 'person', name: '苏禾', aliases: ['苏店长'], evidence: { sourceRef: 'M0001', quote: '苏店长' } },
    ],
    memories: [{ ...evidenceEvent, content: '我妈去了医院，苏禾送了茶叶。', entityRefs: ['E1', 'E2'] }],
  }, repeatBuilt).memories;
  assert.equal(repeatMem.entityMentions.length, 2);
  assert.throws(() => normalizeGeneratedLongTermExtraction({
    entities: [
      { ref: 'E1', kind: 'person', name: '张三', aliases: ['教练'], evidence: { sourceRef: 'M0001', quote: '教练' } },
      { ref: 'E2', kind: 'person', name: '李四', aliases: ['教练'], evidence: { sourceRef: 'M0001', quote: '教练' } },
    ],
    memories: [{ ...evidenceEvent, content: '两位教练来了。', entityRefs: ['E1', 'E2'] }],
  }, repeatBuilt), /缺少可定位/u);

  // 4) entityRefs containing a P ref already present in belief/affective_association target strips cleanly.
  const targetRefBuilt = buildLongTermExtractionInput({
    identity,
    messages: [{ id: 't1', role: 'user', speaker: 'Lin', text: 'I trust Suzu with the ticket.' }],
  });
  const ticketEntities = [{ ref: 'E1', kind: 'object', name: 'ticket', aliases: [] }];
  for (const category of ['belief', 'affective_association']) {
    const parsed = parseGeneratedLongTermExtraction({
      entities: ticketEntities,
      memories: [{
        title: 'Ticket trust', content: 'Lin feels reassured about the ticket.',
        category, target: { ref: 'P1' }, subject: { ref: 'P2' }, actors: [],
        entityRefs: ['P1', 'E1'], reality: 'real', evidenceMode: 'explicit',
        temporalState: 'current', time: null, confidence: 0.9, importance: 0.6, sourceRefs: ['M0001'],
      }],
    }, targetRefBuilt).memories[0];
    assert.deepEqual(parsed.entityRefs, ['E1']);
  }
});
