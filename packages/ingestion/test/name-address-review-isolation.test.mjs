import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { NAME_ADDRESS_REVIEW_SCHEMA_NAME, buildLongTermExtractionInput, mapExtractionDraft } from '@suzu-memory/extraction';
import { assertMemoryTaskRequest, validateMemoryExtractionOutput } from '@suzu-memory/service';
import { appendCompanionEvents, processPendingCompanionEvents } from '../src/index.mjs';
import { repairExtractionCandidates } from '../src/extraction-repair.mjs';

const AGENT_ID = 'companion-name-review-iso';
const IDENTITY = Object.freeze({ spaceId: AGENT_ID, companionId: AGENT_ID, companionName: '小铃', primaryUserId: 'user-1', primaryUserName: '林致' });

function makeEvent(id, text, occurredAt) {
  return {
    eventId: id, eventType: 'conversation.turn', occurredAt, knownAt: occurredAt, recordedAt: occurredAt,
    actor: { id: IDENTITY.primaryUserId, role: 'user', name: IDENTITY.primaryUserName },
    content: { text }, source: { kind: 'chat', locator: `chat://${id}` },
  };
}

function eventMemory({ title, content, subject = { ref: 'P2' }, actors = [], entityRefs = [], evidence }) {
  return {
    category: 'event', title, content, subject, actors, entityRefs,
    reality: 'real', evidenceMode: 'explicit', temporalState: 'completed',
    time: null, confidence: 0.9, importance: 0.6, evidence,
  };
}

test('initial extraction review tolerates null optional fields, empty aliases, and Cxxxx sourceRef without repair or re-extraction', async t => {
  const database = openMemoryDatabase(':memory:');
  const repository = new MemoryRepository(database);
  t.after(() => database.close());

  const prevEvent = makeEvent('ctx-prev', '昨晚跟方宁聊了合同，还提到了茶馆老板姓唐。', '2026-09-10T09:50:00.000Z');
  const coreEvents = [
    makeEvent('turn-1', '这丫头直接把合同改完了。', '2026-09-10T10:00:00.000Z'),
    makeEvent('turn-2', '楼下茶馆老板今天早早就开门了。', '2026-09-10T10:01:00.000Z'),
  ];
  appendCompanionEvents({ repository, agentId: AGENT_ID, identity: IDENTITY, events: coreEvents });

  const calls = [];
  const res = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    previousContextEvents: [prevEvent],
    generator: async request => {
      assertMemoryTaskRequest(request);
      calls.push(request.schemaName);
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          requestId: 'ext-1',
          output: {
            entities: [
              { ref: 'E1', kind: 'person', name: '方宁', aliases: [], evidence: { sourceRef: 'M0001', quote: '这丫头' } },
              { ref: 'E2', kind: 'person', name: '茶馆唐老板', aliases: ['老唐'], evidence: { sourceRef: 'M0002', quote: '茶馆老板' } },
            ],
            memories: [
              eventMemory({ title: '方宁改合同', content: '方宁直接把合同改完了。', subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M0001'] }),
              eventMemory({ title: '唐老板开门', content: '茶馆唐老板今天早早就开门了。', subject: { ref: 'E2' }, entityRefs: ['E2'], evidence: ['M0002'] }),
            ],
          },
        };
      }
      assert.equal(request.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      const output = {
        items: [
          { itemId: 'r1', decision: 'confirm', name: null, aliases: null, sourceRef: null, quote: null },
          { itemId: 'r2', decision: 'fix', name: '唐老板', aliases: [''], sourceRef: 'C0001', quote: '茶馆老板姓唐' },
        ],
      };
      validateMemoryExtractionOutput(request, output);
      return { model: 'review-model', requestId: 'rev-1', output };
    },
  });

  assert.equal(res.status, 'processed');
  assert.deepEqual(calls, ['long-term-memory-extraction-v4', NAME_ADDRESS_REVIEW_SCHEMA_NAME]);
  assert.equal(res.generationDiagnostics.repairAttempts, 0);
  assert.equal(res.memoriesStored, 2);
  const people = repository.listEntities(AGENT_ID, { kind: 'person' });
  assert.ok(people.some(e => e.canonical_name === '方宁'));
  const boss = people.find(e => e.canonical_name === '唐老板');
  assert.ok(boss);
  assert.deepEqual(boss.aliases, []);
});

test('partial review omission or request failure isolates only affected entities while archiving unaffected memories without re-running extraction', async t => {
  const db1 = openMemoryDatabase(':memory:');
  const repo1 = new MemoryRepository(db1);
  t.after(() => db1.close());
  appendCompanionEvents({
    repository: repo1,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      makeEvent('part-1', '王阿姨送了饺子。', '2026-09-10T10:00:00.000Z'),
      makeEvent('part-2', '这丫头直接把合同改完了。', '2026-09-10T10:01:00.000Z'),
      makeEvent('part-3', '楼下茶馆老板姓唐。', '2026-09-10T10:02:00.000Z'),
    ],
  });

  const calls1 = [];
  let reviewCallCount1 = 0;
  let repairInput1 = null;
  const res1 = await processPendingCompanionEvents({
    repository: repo1,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => {
      calls1.push(request.schemaName);
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          output: {
            entities: [
              { ref: 'E1', kind: 'person', name: '王阿姨', aliases: [], evidence: { sourceRef: 'M0001', quote: '王阿姨' } },
              { ref: 'E2', kind: 'person', name: '方宁', aliases: [], evidence: { sourceRef: 'M0002', quote: '这丫头' } },
              { ref: 'E3', kind: 'person', name: '唐老板', aliases: [], evidence: { sourceRef: 'M0003', quote: '茶馆老板姓唐' } },
            ],
            memories: [
              eventMemory({ title: '王阿姨送饺子', content: '王阿姨送了饺子。', subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M0001'] }),
              eventMemory({ title: '方宁改合同', content: '方宁把合同改完了。', subject: { ref: 'E2' }, entityRefs: ['E2'], evidence: ['M0002'] }),
              eventMemory({ title: '茶馆老板姓唐', content: '楼下茶馆老板是唐老板。', subject: { ref: 'E3' }, entityRefs: ['E3'], evidence: ['M0003'] }),
            ],
          },
        };
      }
      if (request.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        reviewCallCount1++;
        if (reviewCallCount1 === 1) {
          return { model: 'review-model', output: { items: [{ itemId: 'r1', decision: 'confirm' }] } };
        }
        return { model: 'review-model', output: { items: [{ itemId: 'r2', decision: 'invalid_decision' }] } };
      }
      assert.equal(request.schemaName, 'long-term-memory-extraction-repair-v5');
      repairInput1 = JSON.parse(request.input);
      return {
        model: 'repair-model',
        output: { results: [{ candidateIndex: 2, status: 'pending', reason: 'Awaiting manual confirmation.' }] },
      };
    },
  });

  assert.equal(calls1.filter(s => s === 'long-term-memory-extraction-v4').length, 1);
  assert.equal(reviewCallCount1, 2);
  assert.equal(repairInput1.candidates.length, 1);
  assert.equal(repairInput1.candidates[0].candidateIndex, 2);
  assert.equal(res1.memoriesStored, 2);
  const storedNames1 = repo1.listEntities(AGENT_ID, { kind: 'person' }).map(e => e.canonical_name);
  assert.ok(storedNames1.includes('王阿姨'));
  assert.ok(storedNames1.includes('方宁'));
  assert.equal(storedNames1.includes('唐老板'), false);

  const db2 = openMemoryDatabase(':memory:');
  const repo2 = new MemoryRepository(db2);
  t.after(() => db2.close());
  appendCompanionEvents({
    repository: repo2,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      makeEvent('err-1', '王阿姨送了饺子。', '2026-09-10T10:00:00.000Z'),
      makeEvent('err-2', '这丫头直接把合同改完了。', '2026-09-10T10:01:00.000Z'),
    ],
  });
  let extractCalls2 = 0;
  let repairInput2 = null;
  const res2 = await processPendingCompanionEvents({
    repository: repo2,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        extractCalls2++;
        return {
          model: 'extract-model',
          output: {
            entities: [
              { ref: 'E1', kind: 'person', name: '王阿姨', aliases: [], evidence: { sourceRef: 'M0001', quote: '王阿姨' } },
              { ref: 'E2', kind: 'person', name: '方宁', aliases: [], evidence: { sourceRef: 'M0002', quote: '这丫头' } },
            ],
            memories: [
              eventMemory({ title: '王阿姨送饺子', content: '王阿姨送了饺子。', subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M0001'] }),
              eventMemory({ title: '方宁改合同', content: '方宁把合同改完了。', subject: { ref: 'E2' }, entityRefs: ['E2'], evidence: ['M0002'] }),
            ],
          },
        };
      }
      if (request.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        throw new Error('Review provider temporarily unavailable');
      }
      repairInput2 = JSON.parse(request.input);
      return {
        model: 'repair-model',
        output: { results: [{ candidateIndex: 1, status: 'pending', reason: 'Review failed.' }] },
      };
    },
  });
  assert.equal(extractCalls2, 1);
  assert.equal(res2.memoriesStored, 1);
  assert.equal(repairInput2.candidates.length, 1);
  assert.equal(repairInput2.candidates[0].candidateIndex, 1);
  const storedNames2 = repo2.listEntities(AGENT_ID, { kind: 'person' }).map(e => e.canonical_name);
  assert.ok(storedNames2.includes('王阿姨'));
  assert.equal(storedNames2.includes('方宁'), false);
});

test('repair-v5 review isolates invalid fix to its owning candidate while committing confirmed sibling candidates', async () => {
  const built = buildLongTermExtractionInput({
    identity: { ...IDENTITY, agentId: AGENT_ID },
    messages: [
      { id: 'rep-1', role: 'user', speaker: IDENTITY.primaryUserName, text: '楼下茶馆老板姓唐，泡的茶特别好喝。', timestamp: '2026-09-10T10:00:00Z' },
      { id: 'rep-2', role: 'user', speaker: IDENTITY.primaryUserName, text: '这丫头直接把合同改完了。', timestamp: '2026-09-10T10:01:00Z' },
    ],
  });
  const baseDraft = (title, content, ref) => ({
    category: 'event', title, content, subject: { ref }, actors: [], entityRefs: [ref],
    reality: 'real', evidenceMode: 'explicit', temporalState: 'completed', revisionAction: 'add',
    time: null, confidence: 0.9, importance: 0.6, sourceRefs: ['M9999'],
  });
  let repairCalls = 0;
  const result = await repairExtractionCandidates({
    state: {
      agentId: AGENT_ID,
      messages: built.messages,
      participants: built.participants,
      candidates: [
        { index: 0, evidenceSourceRefs: ['M0001'], draft: mapExtractionDraft({ memories: [baseDraft('唐老板泡茶', '唐老板泡的茶很好喝。', 'E1')] }, built.personModel), reason: 'sourceRefs invalid' },
        { index: 1, evidenceSourceRefs: ['M0002'], draft: mapExtractionDraft({ memories: [baseDraft('方宁改合同', '方宁把合同改完了。', 'E2')] }, built.personModel), reason: 'sourceRefs invalid' },
      ],
    },
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-repair-v5') {
        repairCalls++;
        const payload = JSON.parse(request.input);
        if (repairCalls === 1) {
          return {
            model: 'repair-model',
            output: {
              entities: [
                { ref: 'E1', kind: 'person', name: '唐老板', aliases: [], evidence: { sourceRef: 'M0001', quote: '茶馆老板姓唐' } },
                { ref: 'E2', kind: 'person', name: '方宁', aliases: [], evidence: { sourceRef: 'M0002', quote: '这丫头' } },
              ],
              results: [
                { candidateIndex: 0, status: 'repaired', memories: [{ ...baseDraft('唐老板泡茶', '唐老板泡的茶很好喝。', 'E1'), sourceRefs: ['M0001'] }] },
                { candidateIndex: 1, status: 'repaired', memories: [{ ...baseDraft('方宁改合同', '方宁把合同改完了。', 'E2'), sourceRefs: ['M0002'] }] },
              ],
            },
          };
        }
        assert.deepEqual(payload.candidates.map(c => c.candidateIndex), [1]);
        return {
          model: 'repair-model',
          output: { results: [{ candidateIndex: 1, status: 'pending', reason: 'Still unresolved.' }] },
        };
      }
      assert.equal(request.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      return {
        model: 'review-model',
        output: {
          items: [
            { itemId: 'r1', decision: 'confirm' },
            { itemId: 'r2', decision: 'fix', name: '' },
          ],
        },
      };
    },
  });

  assert.equal(result.recoveredCount, 1);
  assert.equal(result.memories.length, 1);
  assert.equal(result.memories[0].entityMentions[0].name, '唐老板');
  assert.equal(result.state?.candidates.length, 1);
  assert.equal(result.state?.candidates[0].index, 1);
});

test('preserves case/apostrophe and cross-sentence aliases with 0 redundant reviews and propagates reviewedEntityRefs into repair-v5', async t => {
  const db1 = openMemoryDatabase(':memory:');
  const repo1 = new MemoryRepository(db1);
  t.after(() => db1.close());
  appendCompanionEvents({
    repository: repo1,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      makeEvent('alias-1', 'Everyone calls Michael big mike, and O’Connor brought tea.', '2026-09-10T10:00:00.000Z'),
      makeEvent('alias-2', '老陈就是陈明。', '2026-09-10T10:01:00.000Z'),
      makeEvent('alias-3', '陈明今天修好了投影仪。', '2026-09-10T10:02:00.000Z'),
    ],
  });
  const calls1 = [];
  const res1 = await processPendingCompanionEvents({
    repository: repo1,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => {
      calls1.push(request.schemaName);
      assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
      return {
        model: 'extract-model',
        output: {
          entities: [
            { ref: 'E1', kind: 'person', name: 'Michael', aliases: ['Big Mike'], evidence: { sourceRef: 'M0001', quote: 'Michael' } },
            { ref: 'E2', kind: 'person', name: 'O’Connor', aliases: ["O'Connor"], evidence: { sourceRef: 'M0001', quote: 'O’Connor' } },
            { ref: 'E3', kind: 'person', name: '陈明', aliases: ['老陈'], evidence: { sourceRef: 'M0002', quote: '陈明' } },
          ],
          memories: [
            eventMemory({ title: 'Tea', content: 'Michael and O’Connor met for tea.', entityRefs: ['E1', 'E2'], evidence: ['M0001'] }),
            eventMemory({ title: '老陈即陈明', content: '老陈就是陈明。', subject: { ref: 'E3' }, entityRefs: ['E3'], evidence: ['M0002'] }),
            eventMemory({ title: '陈明修投影仪', content: '陈明修好了投影仪。', subject: { ref: 'E3' }, entityRefs: ['E3'], evidence: ['M0003'] }),
          ],
        },
      };
    },
  });
  assert.equal(res1.status, 'processed');
  assert.deepEqual(calls1, ['long-term-memory-extraction-v4']);
  const people1 = repo1.listEntities(AGENT_ID, { kind: 'person' });
  assert.ok(people1.find(e => e.canonical_name === 'Michael')?.aliases.includes('Big Mike'));
  assert.ok(people1.find(e => e.canonical_name === '陈明')?.aliases.includes('老陈'));

  const db2 = openMemoryDatabase(':memory:');
  const repo2 = new MemoryRepository(db2);
  t.after(() => db2.close());
  const prevEvent = makeEvent('alias-prev', '大家私下都叫王阿姨王姐。', '2026-09-10T09:50:00.000Z');
  appendCompanionEvents({
    repository: repo2,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [makeEvent('alias-core-1', '王阿姨送了饺子，还帮我们收了快递。', '2026-09-10T10:00:00.000Z')],
  });
  const calls2 = [];
  const res2 = await processPendingCompanionEvents({
    repository: repo2,
    agentId: AGENT_ID,
    identity: IDENTITY,
    previousContextEvents: [prevEvent],
    generator: async request => {
      calls2.push(request.schemaName);
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          output: {
            entities: [
              { ref: 'E1', kind: 'person', name: '王阿姨', aliases: ['王姐'], evidence: { sourceRef: 'M0001', quote: '王阿姨' } },
            ],
            memories: [
              eventMemory({ title: '王阿姨送饺子', content: '王阿姨送了饺子。', subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M0001'] }),
              eventMemory({ title: '王阿姨收快递', content: '王阿姨帮我们收了快递。', subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M9999'] }),
            ],
          },
        };
      }
      if (request.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        return { model: 'review-model', output: { items: [{ itemId: 'r1', decision: 'confirm' }] } };
      }
      assert.equal(request.schemaName, 'long-term-memory-extraction-repair-v5');
      return {
        model: 'repair-model',
        output: { results: [{ candidateIndex: 1, status: 'repaired', sourceRefs: ['M0001'] }] },
      };
    },
  });
  assert.equal(res2.status, 'processed');
  assert.deepEqual(calls2, ['long-term-memory-extraction-v4', NAME_ADDRESS_REVIEW_SCHEMA_NAME, 'long-term-memory-extraction-repair-v5']);
  assert.equal(res2.memoriesStored, 2);
  const wang2 = repo2.listEntities(AGENT_ID, { kind: 'person' }).find(e => e.canonical_name === '王阿姨');
  assert.ok(wang2?.aliases.includes('王姐'));
});

test('boundary-safe name replacement prevents substring pollution and not_a_name strips rejected E from repair draft with explicit diagnostics', async t => {
  const db1 = openMemoryDatabase(':memory:');
  const repo1 = new MemoryRepository(db1);
  t.after(() => db1.close());
  appendCompanionEvents({
    repository: repo1,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      makeEvent('bound-1', 'Alex met Alice at the hall.', '2026-09-10T10:00:00.000Z'),
      makeEvent('bound-2', '王老师今天带大家去逛街，那位老师在霸王茶姬买了奶茶。', '2026-09-10T10:01:00.000Z'),
      makeEvent('bound-3', '林哥和我哥们一起吃饭。', '2026-09-10T10:02:00.000Z'),
    ],
  });
  const res1 = await processPendingCompanionEvents({
    repository: repo1,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          output: {
            entities: [
              { ref: 'E1', kind: 'person', name: 'Al', aliases: [], evidence: { sourceRef: 'M0001', quote: 'Alex' } },
              { ref: 'E2', kind: 'person', name: '王', aliases: [], evidence: { sourceRef: 'M0002', quote: '那位老师' } },
              { ref: 'E3', kind: 'person', name: '我哥', aliases: [], evidence: { sourceRef: 'M0003', quote: '林哥' } },
            ],
            memories: [
              eventMemory({ title: 'Al met Alice', content: 'Al met Alice at the hall.', subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M0001'] }),
              eventMemory({ title: '王买奶茶', content: '王在霸王茶姬买了奶茶。', subject: { ref: 'E2' }, entityRefs: ['E2'], evidence: ['M0002'] }),
              eventMemory({ title: '我哥吃饭', content: '我哥和我哥们一起吃饭。', subject: { ref: 'E3' }, entityRefs: ['E3'], evidence: ['M0003'] }),
            ],
          },
        };
      }
      assert.equal(request.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      const reviewInput = JSON.parse(request.input);
      assert.deepEqual(reviewInput.items.map(i => i.ref), ['E1', 'E2', 'E3']);
      return {
        model: 'review-model',
        output: {
          items: reviewInput.items.map(item => (
            item.ref === 'E1' ? { itemId: item.itemId, decision: 'fix', name: 'Alex', quote: 'Alex' }
              : item.ref === 'E2' ? { itemId: item.itemId, decision: 'fix', name: '王老师', quote: '王老师' }
                : { itemId: item.itemId, decision: 'fix', name: '林哥', quote: '林哥' }
          )),
        },
      };
    },
  });
  assert.equal(res1.status, 'processed');
  const contents = res1.candidateResults.map(r => repo1.getMemory(r.memoryId)?.content).sort();
  assert.deepEqual(contents, [
    'Alex met Alice at the hall.',
    '林哥和我哥们一起吃饭。',
    '王老师在霸王茶姬买了奶茶。',
  ]);

  const db2 = openMemoryDatabase(':memory:');
  const repo2 = new MemoryRepository(db2);
  t.after(() => db2.close());
  appendCompanionEvents({
    repository: repo2,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [makeEvent('bound-4', '他说下午不下雨。', '2026-09-10T10:03:00.000Z')],
  });
  let capturedRepairInput = null;
  const res2 = await processPendingCompanionEvents({
    repository: repo2,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          output: {
            entities: [{ ref: 'E2', kind: 'person', name: '张三', aliases: [], evidence: { sourceRef: 'M0001', quote: '他' } }],
            memories: [eventMemory({ title: '下午不下雨', content: '张三说下午不下雨。', subject: { ref: 'E2' }, entityRefs: ['E2'], evidence: ['M0001'] })],
          },
        };
      }
      if (request.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        return { model: 'review-model', output: { items: [{ itemId: 'r1', decision: 'not_a_name' }] } };
      }
      capturedRepairInput = JSON.parse(request.input);
      return {
        model: 'repair-model',
        output: { results: [{ candidateIndex: 0, status: 'rejected', reason: 'Unidentified person.' }] },
      };
    },
  });
  assert.equal(res2.status, 'processed');
  assert.equal(capturedRepairInput.candidates[0].draft.entities, undefined);
  assert.match(capturedRepairInput.candidates[0].validationError, /E2 \(张三\)/u);
  assert.match(capturedRepairInput.candidates[0].validationError, /rejected by name\/address review/u);
  assert.match(capturedRepairInput.candidates[0].validationError, /\{"scope":"unknown","name":""\}/u);
});

test('confirm with empty aliases preserves original aliases while fix with empty aliases clears them', async t => {
  const db = openMemoryDatabase(':memory:');
  const repo = new MemoryRepository(db);
  t.after(() => db.close());

  const prevEvent = makeEvent('confirm-prev', '大家私下都叫王阿姨王姐，叫李叔老李。', '2026-09-10T09:50:00.000Z');
  appendCompanionEvents({
    repository: repo,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      makeEvent('confirm-1', '王阿姨今天送了饺子。', '2026-09-10T10:00:00.000Z'),
      makeEvent('confirm-2', '李叔今天修好了门锁。', '2026-09-10T10:01:00.000Z'),
      makeEvent('confirm-3', '张大爷在楼下下棋。', '2026-09-10T10:02:00.000Z'),
    ],
  });

  const res = await processPendingCompanionEvents({
    repository: repo,
    agentId: AGENT_ID,
    identity: IDENTITY,
    previousContextEvents: [prevEvent],
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          output: {
            entities: [
              { ref: 'E1', kind: 'person', name: '王阿姨', aliases: ['王姐'], evidence: { sourceRef: 'M0001', quote: '王阿姨' } },
              { ref: 'E2', kind: 'person', name: '李叔', aliases: ['老李'], evidence: { sourceRef: 'M0002', quote: '李叔' } },
              { ref: 'E3', kind: 'person', name: '张大爷', aliases: ['编造别名'], evidence: { sourceRef: 'M0003', quote: '张大爷' } },
            ],
            memories: [
              eventMemory({ title: '王阿姨送饺子', content: '王阿姨今天送了饺子。', subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M0001'] }),
              eventMemory({ title: '李叔修门锁', content: '李叔今天修好了门锁。', subject: { ref: 'E2' }, entityRefs: ['E2'], evidence: ['M0002'] }),
              eventMemory({ title: '张大爷下棋', content: '张大爷在楼下下棋。', subject: { ref: 'E3' }, entityRefs: ['E3'], evidence: ['M0003'] }),
            ],
          },
        };
      }
      assert.equal(request.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      return {
        model: 'review-model',
        output: {
          items: [
            { itemId: 'r1', decision: 'confirm', aliases: [] },
            { itemId: 'r2', decision: 'confirm', aliases: [''] },
            { itemId: 'r3', decision: 'fix', name: '张大爷', aliases: [] },
          ],
        },
      };
    },
  });

  assert.equal(res.status, 'processed');
  assert.equal(res.generationDiagnostics.repairAttempts, 0);
  const people = repo.listEntities(AGENT_ID, { kind: 'person' });
  assert.deepEqual(people.find(e => e.canonical_name === '王阿姨')?.aliases, ['王姐']);
  assert.deepEqual(people.find(e => e.canonical_name === '李叔')?.aliases, ['老李']);
  assert.deepEqual(people.find(e => e.canonical_name === '张大爷')?.aliases, []);
});

test('fix omitting name reuses rawName when updating aliases or quote, and fails when no field updates exist', async t => {
  const db = openMemoryDatabase(':memory:');
  const repo = new MemoryRepository(db);
  t.after(() => db.close());

  appendCompanionEvents({
    repository: repo,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      makeEvent('omit-1', '王阿姨今天送了饺子。', '2026-09-10T10:00:00.000Z'),
      makeEvent('omit-2', '楼下茶馆唐老板开门很早，茶馆老板姓唐。', '2026-09-10T10:01:00.000Z'),
      makeEvent('omit-3', '这丫头直接把合同改完了。', '2026-09-10T10:02:00.000Z'),
    ],
  });

  let repairInput = null;
  const res = await processPendingCompanionEvents({
    repository: repo,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          output: {
            entities: [
              { ref: 'E1', kind: 'person', name: '王阿姨', aliases: ['编造别名'], evidence: { sourceRef: 'M0001', quote: '王阿姨' } },
              { ref: 'E2', kind: 'person', name: '唐老板', aliases: [], evidence: { sourceRef: 'M0002', quote: '茶馆老板姓唐' } },
              { ref: 'E3', kind: 'person', name: '方宁', aliases: [], evidence: { sourceRef: 'M0003', quote: '这丫头' } },
            ],
            memories: [
              eventMemory({ title: '王阿姨送饺子', content: '王阿姨今天送了饺子。', subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M0001'] }),
              eventMemory({ title: '唐老板开门', content: '唐老板开门很早。', subject: { ref: 'E2' }, entityRefs: ['E2'], evidence: ['M0002'] }),
              eventMemory({ title: '方宁改合同', content: '方宁直接把合同改完了。', subject: { ref: 'E3' }, entityRefs: ['E3'], evidence: ['M0003'] }),
            ],
          },
        };
      }
      if (request.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME) {
        return {
          model: 'review-model',
          output: {
            items: [
              { itemId: 'r1', decision: 'fix', name: null, aliases: [] },
              { itemId: 'r2', decision: 'fix', quote: '唐老板' },
              { itemId: 'r3', decision: 'fix', name: null },
            ],
          },
        };
      }
      assert.equal(request.schemaName, 'long-term-memory-extraction-repair-v5');
      repairInput = JSON.parse(request.input);
      return {
        model: 'repair-model',
        output: { results: [{ candidateIndex: 2, status: 'pending', reason: 'Still needs name review.' }] },
      };
    },
  });

  assert.equal(res.memoriesStored, 2);
  assert.deepEqual(repairInput.candidates.map(c => c.candidateIndex), [2]);
  const people = repo.listEntities(AGENT_ID, { kind: 'person' });
  const wang = people.find(e => e.canonical_name === '王阿姨');
  const tang = people.find(e => e.canonical_name === '唐老板');
  assert.ok(wang);
  assert.deepEqual(wang.aliases, []);
  assert.ok(tang);
  assert.equal(people.some(e => e.canonical_name === '方宁'), false);
});

test('buildContextSummary slices astral code points cleanly and legacy reviewedEntityRefs in saved repair state is ignored', async t => {
  const db = openMemoryDatabase(':memory:');
  const repo = new MemoryRepository(db);
  t.after(() => db.close());

  const astralContent = '😀'.repeat(250);
  appendCompanionEvents({
    repository: repo,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [makeEvent('astral-summary', '这丫头发了很多表情。', '2026-09-10T10:00:00.000Z')],
  });

  let capturedSummary = '';
  const res = await processPendingCompanionEvents({
    repository: repo,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          output: {
            entities: [{ ref: 'E1', kind: 'person', name: '方宁', aliases: [], evidence: { sourceRef: 'M0001', quote: '这丫头' } }],
            memories: [eventMemory({ title: '发了很多表情', content: astralContent, subject: { ref: 'E1' }, entityRefs: ['E1'], evidence: ['M0001'] })],
          },
        };
      }
      assert.equal(request.schemaName, NAME_ADDRESS_REVIEW_SCHEMA_NAME);
      capturedSummary = JSON.parse(request.input).items[0].contextSummary;
      return { model: 'review-model', output: { items: [{ itemId: 'r1', decision: 'confirm' }] } };
    },
  });

  assert.equal(res.status, 'processed');
  assert.equal(capturedSummary.isWellFormed(), true);
  assert.equal(Array.from(capturedSummary).length, 240);
  assert.ok(capturedSummary.endsWith('...'));

  const built = buildLongTermExtractionInput({
    identity: { ...IDENTITY, agentId: AGENT_ID },
    messages: [{ id: 'legacy-reviewed-refs', role: 'user', speaker: IDENTITY.primaryUserName, text: '王阿姨送了饺子。', timestamp: '2026-09-10T10:05:00Z' }],
  });
  const pendingDraft = {
    category: 'event', title: '王阿姨送饺子', content: '王阿姨送了饺子。', subject: { ref: 'E1' }, actors: [], entityRefs: ['E1'],
    reality: 'real', evidenceMode: 'explicit', temporalState: 'completed', revisionAction: 'add',
    time: null, confidence: 0.9, importance: 0.6, sourceRefs: ['M9999'],
  };
  const legacyRes = await repairExtractionCandidates({
    state: {
      agentId: AGENT_ID,
      messages: built.messages,
      participants: built.participants,
      reviewedEntityRefs: ['E1'],
      candidates: [{ index: 0, evidenceSourceRefs: ['M0001'], draft: mapExtractionDraft({ memories: [pendingDraft] }, built.personModel), reason: 'sourceRefs invalid' }],
    },
    generator: async () => ({
      model: 'repair-model',
      output: { results: [{ candidateIndex: 0, status: 'pending', reason: 'Still pending.' }] },
    }),
  });
  assert.ok(legacyRes.state);
  assert.equal(Object.hasOwn(legacyRes.state, 'reviewedEntityRefs'), false);
});
