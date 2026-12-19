import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemorySearchSession } from '../src/index.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryRepository, openMemoryDatabase, proposeMemoryRelation } from '@suzu-memory/core';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { retrieveMemories, closeRetrievalWorker, DEFAULT_RETRIEVAL_OPTIONS } from '@suzu-memory/retriever';

const record = (id, text = id) => ({ memoryId: id, text: `记忆编号：${id}\n${text}` });
const reply = records => ({ status: records.length ? 'ready' : 'no-match', records });

test('model search exposes a compact flat contract and accepts legacy and loose time arguments', async t => {
  const requests = [];
  const session = createMemorySearchSession({ language: 'en', maximumSearches: Infinity,
    persistTrace: true, searchOptions: { now: '2026-09-22T10:00:00Z' }, memory: { search(query, options) {
      requests.push({ query, ...options });
      return reply([]);
    } } });
  t.after(() => session.close());
  const { parameters } = session.tool;
  assert.deepEqual(parameters.required, ['query']);
  assert.deepEqual(Object.keys(parameters.properties).sort(), ['anchors', 'date', 'limit', 'offset', 'order', 'personRefs', 'query', 'topic']);
  assert.ok(JSON.stringify([{ type: 'function', function: session.tool }]).length < 1300);
  const query = 'Museum visits';
  await assert.rejects(session.execute({ query, date: '2023', offset: '-1month' }),
    { code: 'INVALID_MEMORY_QUERY', message: /date.*offset/u });
  await session.execute({ query, date: ' 2023-05 .. 2023-07 ', topic: '', order: 'recent', limit: '4', extra: true });
  await session.execute({ query, time: { offset: '1week', weekday: '3', through: { offset: '1week', weekday: 5 } } });
  await session.execute({ query, order: 'latest', topic: 'museum' });
  await session.execute({ query, time: { topic: 'museum' } });
  await session.execute({ query });
  assert.deepEqual(requests.map(request => request.time), [
    { date: '2023-05-01', through: { date: '2023-07-31' }, topic: '' },
    { date: '2026-09-30', through: { date: '2026-10-02' }, topic: undefined },
    { order: 'latest', topic: 'museum' },
    undefined,
  ]);
  assert.equal(requests[0].options.maximumContextMemories, 4);
  assert.deepEqual(requests[2].personEntityIds, []);
  assert.deepEqual(requests.map(request => request.options.strictCalendar), [true, true, true, false]);
  assert.ok(requests.every(request => request.persistTrace && !request.reactivate));
  await assert.rejects(session.execute({ query, date: '2023-02-31' }), { code: 'INVALID_MEMORY_QUERY' });
  await assert.rejects(session.execute({ query: '  ' }), { code: 'INVALID_MEMORY_QUERY' });
});

test('person restrictions reject unknown or mixed references before searching and allow correction', async t => {
  const requests = [];
  const session = createMemorySearchSession({
    answerProjection: { resolvePerson: ref => ref === 'P1' ? 'entity-1' : undefined,
      project: () => ({ text: '', records: [] }), close() {} },
    memory: { search(query, options) { requests.push(options.personEntityIds); return reply([]); } },
  });
  t.after(() => session.close());
  for (const personRefs of [['P99'], ['P1', 'P99'], ['P1', ''], ['P1', 1], 'm1', null]) {
    await assert.rejects(session.execute({ query: '北极星', personRefs }), { code: 'INVALID_MEMORY_QUERY' });
  }
  await session.execute({ query: '北极星', personRefs: [' P1 ', 'P1'] });
  assert.deepEqual(requests, [['entity-1']]);
});

test('anchors reject more than 3 unique references or malformed items, deduplicate within limit, and accept a single reference', async t => {
  const captured = [];
  const session = createMemorySearchSession({ memory: { search(query, { anchors }) {
    captured.push(anchors);
    return reply(query === 'first' ? ['first', 'second', 'third', 'fourth'].map(id => record(id)) : []);
  } } });
  t.after(() => session.close());
  await session.execute({ query: 'first' });
  for (const anchors of [
    ['m1', ' m1 ', 'm2', 'm3', 'm4'],
    ['m1', 'm2', 'm3', 'm4'],
    ['m1', ''],
    ['m1', 123],
    null,
    '',
    123,
  ]) {
    await assert.rejects(session.execute({ query: 'linked', anchors }), { code: 'INVALID_MEMORY_QUERY' });
  }
  await session.execute({ query: 'linked', anchors: ['m1', ' m1 ', 'm2', 'm3'] });
  await session.execute({ query: 'one link', anchors: 'm4' });
  assert.deepEqual(captured, [[], ['first', 'second', 'third'], ['fourth']]);
});

test('topic and limit reject invalid types, oversized topic, and out-of-range or non-integer limits without silent fallback', async t => {
  const requests = [];
  const session = createMemorySearchSession({
    maximumSearches: Infinity,
    maximumContextMemories: 5,
    searchOptions: { now: '2026-09-22T10:00:00Z' },
    memory: { search(query, options) { requests.push({ query, ...options }); return reply([]); } },
  });
  t.after(() => session.close());

  const oversizedTopic = '北'.repeat(2001);
  for (const args of [
    { query: '青港', topic: oversizedTopic },
    { query: '青港', date: '2026-09', topic: oversizedTopic },
    { query: '青港', order: 'latest', topic: oversizedTopic },
    { query: '青港', time: { date: '2026-09', topic: oversizedTopic } },
    { query: '青港', time: { topic: oversizedTopic } },
    { query: '青港', topic: 123 },
    { query: '青港', topic: null },
    { query: '青港', date: '2026-09', topic: 456 },
    { query: '青港', date: '2026-09', topic: null },
    { query: '青港', date: '2026-09', topic: ['北极星'] },
    { query: '青港', time: { date: '2026-09', topic: true } },
  ]) {
    await assert.rejects(session.execute(args), { code: 'INVALID_MEMORY_QUERY' });
  }

  for (const limit of [0, -1, '0', '-2', 11, '11', 100, 1.5, '1.5', NaN, Infinity, -Infinity, '', '  ', 'abc', null, true, false, {}, []]) {
    await assert.rejects(session.execute({ query: '青港', limit }), { code: 'INVALID_MEMORY_QUERY' });
  }
  assert.equal(requests.length, 0);

  const boundaryTopic = '北'.repeat(2000);
  await session.execute({ query: '青港', date: '2026-09', topic: boundaryTopic, limit: 1 });
  await session.execute({ query: '青港', date: '2026-09', topic: '', limit: '10' });
  assert.deepEqual(requests.map(req => req.time.topic), [boundaryTopic, '']);
  assert.deepEqual(requests.map(req => req.options.maximumContextMemories), [1, 5]);
});

test('calendar arguments distinguish concurrent searches for the same topic', async t => {
  const memory = { search(_query, { time }) { return reply([record(time.date)]); } };
  const session = createMemorySearchSession({ memory, searchOptions: { now: '2026-09-22T10:00:00Z' } });
  t.after(() => session.close());
  const query = '施工合同';
  const results = await Promise.all([
    session.execute({ query, time: { offset: '1month', day: 15, topic: query } }),
    session.execute({ query, time: { offset: '1month', day: 16, topic: query } }),
    session.execute({ query, time: { topic: query, day: 15, offset: '1month' } }),
  ]);
  assert.deepEqual(results.flatMap(result => result.memoryIds).sort(), ['2026-10-15', '2026-10-16']);
  assert.equal(session.stats.searches, 2);
  assert.equal(session.stats.duplicateQueries, 1);
});

test('search continuation delivers an explanation and its scope with a stable memory reference', async t => {
  const root = createTestDirectory(path.join(os.tmpdir(), 'memory-explanation-pages-'));
  const databasePath = path.join(root, 'memory.db');
  const database = closeAfterTests(openMemoryDatabase(databasePath)), repository = new MemoryRepository(database), agentId = 'test';
  const scope = '两个月的夜班安排期间', rationale = '林说夜班后需要白天补觉，因此暂时无法安排练车。';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'schedule',
    content: '林因两个月的夜班安排暂停学车，白天需要补觉，之后再考虑恢复。' });
  for (const [id, content] of [['shift', '林连续两个月排夜班。'], ['pause', '林暂停驾驶课程。' + '林谈到课程和练习安排。'.repeat(55)]]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content }); repository.linkSource(id, source.id);
  }
  proposeMemoryRelation(repository, { agentId, relation: 'reason_for', fromMemoryId: 'shift', toMemoryId: 'pause',
    evidenceSourceIds: [source.id], scope, rationale, weight: 1, confidence: 1 });
  database.close();
  const memory = { search(query, options) { return retrieveMemories({ databasePath, agentId, query,
    anchorMemoryIds: options.anchors, options: { ...options.options, execution: 'inline' } }); } };
  const session = createMemorySearchSession({ memory, maximumContextChars: 200 }); t.after(() => session.close());
  const pages = [], versions = new Set(), explanationIds = new Set();
  for (let page = 0; page < 10; page++) {
    const result = await session.execute({ query: '驾驶课程', limit: 1, ...(page ? { anchors: ['m1'] } : {}) });
    assert.deepEqual(result.memoryIds, ['pause']); assert.ok(result.text.length <= 200);
    const sources = result.records[0].evidenceSources;
    if (!page) assert.deepEqual(sources, [{ kind: 'primary', memoryId: 'pause' }]);
    for (const item of sources.filter(item => item.kind === 'explanation')) {
      assert.deepEqual(item.sourceIds, [source.id]);
      explanationIds.add(item.memoryId);
    }
    versions.add(result.records[0].textVersion);
    pages.push(result.text.replace(/^记忆编号：m1\n/u, '').replace(/…$/u, ''));
    if (result.records[0].nextOffset === null) break;
  }
  assert.deepEqual([...explanationIds], ['shift']);
  assert.ok(pages.length > 1); assert.equal(versions.size, 1);
  assert.ok(pages.join('').includes(`决策理由（${scope}）：${rationale}`));
});

test('a witness and its source share one verbatim body across searches without losing either anchor', async t => {
  const databasePath = path.join(createTestDirectory(path.join(os.tmpdir(), 'memory-quote-')), 'memory.db');
  const database = closeAfterTests(openMemoryDatabase(databasePath)), repository = new MemoryRepository(database);
  const agentId = 'test', quote = '北极星的约定。\n\n周五在青港见面，记得带书。' + '书单'.repeat(60);
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'plan', content: quote });
  repository.upsertMemory({ agentId, id: 'turn', kind: 'utterance', layer: 'evidence', content: quote,
    metadata: { speaker: '程砚' } });
  repository.upsertMemory({ agentId, id: 'witness', kind: 'fact', layer: 'evidence', content: '程砚：' + quote,
    metadata: { preferenceEvidence: { kind: 'report', memoryId: 'turn' } } });
  repository.linkSource('turn', source.id, 'verbatim');
  repository.linkSource('witness', source.id, 'evidence');
  database.close();
  const memory = { search(query, { options }) {
    return retrieveMemories({ databasePath, agentId, query, options: { ...options, execution: 'inline' } });
  } };
  const session = createMemorySearchSession({ memory });
  t.after(() => session.close());
  const args = { query: '北极星', limit: 1 };
  const first = await session.execute(args), second = await session.execute(args);
  assert.deepEqual([...first.memoryIds, ...second.memoryIds].sort(), ['turn', 'witness']);
  assert.ok(first.text.includes(quote));
  assert.ok(!second.text.includes(quote));
  assert.match(second.text, /m2[\s\S]*程砚：.*m1/u);

  const extra = '青港图书馆：' + '借阅须知'.repeat(22) + '周五闭馆。';
  const maximumContextChars = 230;
  const tight = createMemorySearchSession({ maximumContextChars, maximumSearches: Infinity, memory: {
    async search(query, request) {
      const result = await memory.search(query, request);
      return { ...result, guidance: '', records: request.options.excludedMemoryIds.length
        ? [...result.records, record('extra', extra)] : result.records };
    },
  } });
  t.after(() => tight.close());
  assert.ok((await tight.execute(args)).text.includes(quote));
  const page = await tight.execute({ query: args.query, limit: 2 });
  assert.ok(page.text.length <= maximumContextChars);
  assert.match(page.text, /↪ m1/u);
  assert.doesNotMatch(page.text, /北极星|书单/u);
  assert.ok(page.text.includes(extra));
  assert.deepEqual(page.records.map(item => item.nextOffset), [null, null]);
});

test('a dated event can be followed to its quotation from a different day', async t => {
  const root = createTestDirectory(path.join(os.tmpdir(), 'memory-dated-event-'));
  const databasePath = path.join(root, 'memory.db');
  const agentId = 'test', database = closeAfterTests(openMemoryDatabase(databasePath));
  const repository = new MemoryRepository(database);
  const statement = 'My mom and I cooked dinner last night. We made dumplings.';
  const reportedAt = '2023-05-04T07:18:00.015Z';
  const worldId = 'story', worldFrame = 'fictional';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'dinner',
    content: statement, occurredAt: reportedAt, worldId, worldFrame });
  repository.upsertMemory({ id: 'dinner', agentId, kind: 'event', layer: 'episodic', worldId, worldFrame, reality: 'fictional',
    content: 'Maria and her mom cooked dinner together last night.', eventDate: '2023-05-03',
    knownAt: '2023-05-01T08:00:00Z', metadata: { eventTimeSourceId: source.id } });
  repository.upsertMemory({ id: 'quotation', agentId, kind: 'utterance', layer: 'evidence', worldId, worldFrame, reality: 'real',
    content: statement, eventStart: reportedAt, metadata: { speaker: 'Maria' } });
  repository.upsertMemory({ id: 'other', agentId, kind: 'utterance', layer: 'evidence', worldId, worldFrame,
    content: 'My brother and I cooked dinner tonight.', eventStart: reportedAt });
  repository.linkSource('dinner', source.id);
  repository.linkSource('quotation', source.id, 'verbatim');
  repository.upsertEdge({ agentId, fromMemoryId: 'dinner', toMemoryId: 'quotation', relation: 'supported_by', weight: 1 });
  database.close();
  const memory = { search(query, { anchors, time, options }) {
    return retrieveMemories({ databasePath, agentId, query, time, anchorMemoryIds: anchors,
      world: { id: worldId, frame: worldFrame },
      options: { ...options, execution: 'inline' } });
  } };
  const session = createMemorySearchSession({ memory, language: 'en' });
  t.after(() => session.close());
  const args = { query: 'cooked dinner', time: { date: '2023-05-03' } };
  const first = await session.execute(args);
  assert.deepEqual(first.memoryIds, ['dinner']);
  assert.match(first.text, /\[Event date: 2023-05-03\]/u);
  assert.match(first.text, /Source message date: 2023-05-04\n.*last night/u);
  assert.doesNotMatch(first.text, /2023-05-01|Reported at/u);
  const second = await session.execute({ ...args, anchors: ['m1'] });
  assert.deepEqual(second.memoryIds, ['quotation']);
  assert.ok(second.text.includes(statement));
  assert.match(second.text, /2023-05-04[^\n]*Maria/u);
});

test('native searches continue unread text with stable references and exclude only completed records', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-search-continuation-'));
  const databasePath = path.join(root, 'memory.db');
  t.after(async () => { await closeRetrievalWorker(databasePath); fs.rmSync(root, { recursive: true, force: true }); });
  const database = openMemoryDatabase(databasePath), repository = new MemoryRepository(database);
  try {
    for (let i = 0; i < 5; i++) repository.upsertMemory({ id: `record-${i}`, agentId: 'test', kind: 'utterance',
      layer: 'evidence', content: `博物馆 museum ${i}。` + '展馆 museum 的路线和展品介绍。'.repeat(30)
        + (i === 0 ? '猫的名字是Miso。The cat is named Miso.' : 'End of this conversation.'),
      subjectRole: 'user', subjectKey: 'lin', metadata: { speaker: 'Lin' } });
  } finally { database.close(); }
  const memory = { async search(query, options) {
    return retrieveMemories({ databasePath, agentId: 'test', query, anchorMemoryIds: options.anchors,
      options: { ...options.options, execution: 'inline' }, signal: options.signal });
  } };
  const maximumContextChars = 1200;
  const session = createMemorySearchSession({ memory, maximumContextChars });
  t.after(() => session.close());
  const first = await session.execute({ query: '博物馆 museum' });
  assert.equal(first.memoryIds.length, 5);
  assert.ok(!first.text.includes('Miso'));
  const reference = `m${first.memoryIds.indexOf('record-0') + 1}`;
  const second = await session.execute({ query: 'cat name 猫的名字', anchors: [reference] });
  assert.ok(second.text.includes('The cat is named Miso.'));
  assert.match(second.text, new RegExp('记忆编号：' + reference + '\\n'));
  const third = await session.execute({ query: 'cat name 猫的名字', anchors: [reference] });
  assert.ok(!third.text.includes('Miso'));
  assert.ok([first, second, third].every(result => result.text.length <= maximumContextChars));
  assert.ok(first.text.length + second.text.length > maximumContextChars);

  const changing = createMemorySearchSession({ memory, maximumContextChars });
  t.after(() => changing.close());
  const earlier = await changing.execute({ query: '博物馆 museum' });
  const ref = `m${earlier.memoryIds.indexOf('record-0') + 1}`;
  const editing = openMemoryDatabase(databasePath);
  const revised = '博物馆 museum：更新后的事实，猫名改为Nova。The cat is now named Nova.';
  try { new MemoryRepository(editing).editMemoryManually({ agentId: 'test', memoryId: 'record-0', patch: { content: revised } }); }
  finally { editing.close(); }
  const updated = await changing.execute({ query: 'cat name 猫的名字', anchors: [ref] });
  assert.ok(updated.text.includes(revised), 'A changed source restarts its delivery instead of using the obsolete offset.');
});

test('one cancelled caller does not cancel its peer; cancelling all callers releases and allows retry', async () => {
  let reads = 0, aborted = 0, finish;
  const started = [];
  const session = createMemorySearchSession({ memory: { search(_query, { signal }) {
    reads++;
    return new Promise((resolve, reject) => {
      const abort = () => { aborted++; reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
      finish = () => { signal.removeEventListener('abort', abort); resolve(reply([record('one')])); };
      started.splice(0).forEach(resolve => resolve());
    });
  } } });
  const a = new AbortController(), b = new AbortController();
  const first = session.execute({ query: 'same' }, { signal: a.signal });
  const second = session.execute({ query: 'same' }, { signal: b.signal });
  await new Promise(resolve => started.push(resolve));
  a.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(aborted, 0);
  finish();
  assert.deepEqual((await second).memoryIds, ['one']);
  assert.equal(reads, 1);

  const c = new AbortController();
  const cancelled = session.execute({ query: 'different' }, { signal: c.signal });
  await new Promise(resolve => started.push(resolve));
  c.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(aborted, 1);
  const retry = session.execute({ query: 'different' });
  await new Promise(resolve => started.push(resolve));
  session.close();
  await assert.rejects(retry, { name: 'AbortError' });
  assert.equal(aborted, 2);
  assert.equal(reads, 3);
  await assert.rejects(session.execute({ query: 'closed' }), { name: 'AbortError' });
});

test('each search uses its configured or requested limit and fills slots with new evidence', async () => {
  for (const configured of [undefined, 3]) {
    const expected = configured ?? 10;
    const all = Array.from({ length: 25 }, (_, index) => record(`event-${index}`));
    const requests = [];
    const session = createMemorySearchSession({ maximumContextChars: 4000,
      searchOptions: { options: configured === undefined ? {} : { maximumContextMemories: configured } },
      memory: { defaults: { retrieval: { maximumContextMemories: 10 } }, async search(_query, options) {
        requests.push(options);
        return reply(all.filter(record => !options.options.excludedMemoryIds.includes(record.memoryId))
          .slice(0, options.options.maximumContextMemories));
      } } });
    const first = await session.execute({ query: 'Avery activities' });
    const next = await session.execute({ query: 'Avery activities', limit: 2 });
    const followUp = await session.execute({ query: 'Avery outdoor activities' });
    assert.deepEqual([first.memoryIds.length, next.memoryIds.length, followUp.memoryIds.length], [expected, 2, expected]);
    const returned = [first, next, followUp].flatMap(result => result.memoryIds);
    assert.equal(new Set(returned).size, returned.length);
    assert.deepEqual(returned, all.slice(0, returned.length).map(record => record.memoryId));
    assert.deepEqual(requests.map(request => request.options.maximumContextMemories), [expected, 2, expected]);
  }
});

test('memory tools share in-flight searches and disclose each record once', async () => {
  let reads = 0;
  const session = createMemorySearchSession({ maximumContextChars: 2000, maximumContextMemories: 5,
    memory: { async search(_query, options) {
      reads++; assert.equal(options.persistTrace, false); assert.equal(options.reactivate, false);
      await new Promise(resolve => setTimeout(resolve, 5)); return reply([record('one')]);
    } } });
  const results = await Promise.all([session.execute({ query: 'Avery activities' }), session.execute({ query: 'Avery activities' })]);
  assert.equal(reads, 1);
  assert.equal(results.flatMap(result => result.memoryIds).length, 1);
  assert.equal(results.filter(result => result.status === 'already-seen').length, 1);
  assert.equal(session.stats.duplicateQueries, 1);
  assert.match(results.find(result => result.memoryIds.length).text, /记忆编号：m1\n/u);
});

test('model references map to internal IDs across searches without changing evidence or audit records', async () => {
  const ids = ['mem-12345678-abcd-4321-abcd-123456789abc', 'reported-state-abcdef0123456789',
    'utterance-0123456789abcdef'];
  const evidence = ['[2023-08-23] Caroline applied to adoption agencies this week.',
    '[2023-08-23] 小明说上周去游泳了。', '[2023-08-24] Further evidence.'];
  const originals = ids.map((id, index) => ({ ...record(id, evidence[index]), eventSources: [{ eventId: `source-${index}` }] }));
  const originalSnapshot = structuredClone(originals);
  const requests = [];
  const memory = { async search(query, options) {
    requests.push(options);
    return reply(query === 'first' ? originals.slice(0, 2) : [originals[0], originals[2]]);
  } };
  const session = createMemorySearchSession({ memory, maximumContextChars: 2000 });
  const first = await session.execute({ query: 'first' });
  assert.deepEqual(first.memoryIds, ids.slice(0, 2));
  assert.deepEqual(first.records.map(r => r.text), evidence.slice(0, 2).map((text, i) => record('m' + (i + 1), text).text));
  assert.deepEqual(originals, originalSnapshot);
  assert.match(first.text, /记忆编号：m1\n/u);
  assert.match(first.text, /记忆编号：m2\n/u);
  assert.ok(!first.text.includes('记忆 ID：'));
  for (let index = 0; index < 2; index++) {
    assert.ok(first.text.includes(evidence[index]));
    assert.ok(!first.text.includes(ids[index]));
    assert.equal(originals[index].text, `记忆编号：${ids[index]}\n${evidence[index]}`);
  }
  const second = await session.execute({ query: 'follow-up', anchors: [' m2 ', 'm1', 'm1'] });
  assert.deepEqual(requests[1].anchors, ids.slice(0, 2).sort());
  assert.deepEqual(requests[1].options.excludedMemoryIds, ids.slice(0, 2).sort());
  assert.deepEqual(second.memoryIds, [ids[2]]);
  assert.match(second.text, /记忆编号：m3\n/u);
  assert.ok(second.text.includes(evidence[2]));
  assert.ok(!second.text.includes(ids[2]));
  for (const anchors of [['m4'], [ids[0]]]) {
    await assert.rejects(session.execute({ query: 'invalid reference', anchors }), { code: 'INVALID_MEMORY_QUERY' });
  }
  const independent = createMemorySearchSession({ memory });
  await assert.rejects(independent.execute({ query: 'another answer', anchors: ['m1'] }), { code: 'INVALID_MEMORY_QUERY' });
  assert.equal(requests.length, 2);
  assert.equal(session.stats.calls, 2);
  assert.equal(independent.stats.calls, 0);
  assert.deepEqual(originals, originalSnapshot);
});






test('search output honors explicit budgets and otherwise inherits host or retrieval defaults', async () => {
  for (const [hostBudget, explicitBudget] of [[800, undefined], [800, 240], [undefined, undefined]]) {
    const maximum = explicitBudget ?? hostBudget ?? DEFAULT_RETRIEVAL_OPTIONS.maximumContextChars;
    const session = createMemorySearchSession({ searchOptions: { options: explicitBudget ? { maximumContextChars: explicitBudget } : {} },
      memory: { defaults: { retrieval: hostBudget ? { maximumContextChars: hostBudget } : {} },
        async search(_query, options) {
          assert.equal(options.options.maximumContextChars, maximum);
          return reply([record('evidence', 'The shared activity was swimming. '.repeat(40))]);
        } } });
    const result = await session.execute({ query: 'shared activity' });
    assert.ok(result.text.length <= maximum);
    assert.deepEqual(result.memoryIds, ['evidence']);
    assert.ok(result.text.includes('The shared activity was swimming.'));
  }
});

test('a budget too small for the response envelope does not mark evidence as seen', async () => {
  const session=createMemorySearchSession({maximumContextChars:1,memory:{async search(){return reply([record('one')]);}}});
  const result=await session.execute({query:'first'});
  assert.equal(result.status, 'page-budget-insufficient');
  assert.equal(result.result.status, 'ready');
  assert.equal((await session.execute({ query: 'first' })).status, 'page-budget-insufficient');
  assert.equal(session.stats.emittedRecords, 0);
  assert.deepEqual(result.memoryIds,[]);
  assert.ok(result.text.length<=1);
  await assert.rejects(session.execute({query:'follow-up',anchors:['m1']}),{code:'INVALID_MEMORY_QUERY'});
});

test('failed searches can retry and cancellation emits no records', async () => {
  let reads = 0;
  const session = createMemorySearchSession({ maximumContextChars: 2000,
    memory: { async search() { if (++reads === 1) throw new Error('temporary'); return reply([record('one')]); } } });
  await assert.rejects(session.execute({ query: 'first' }), /temporary/);
  assert.deepEqual((await session.execute({ query: 'first' })).memoryIds, ['one']);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(session.execute({ query: 'cancelled' }, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(reads, 2);
});

test('the total tool-call budget also bounds repeated and empty queries', async () => {
  let reads = 0;
  const session = createMemorySearchSession({ maximumSearches: 2,
    memory: { async search() { reads++; return reply([]); } } });
  await session.execute({ query: 'no results' }); await session.execute({ query: 'no results' });
  assert.equal((await session.execute({ query: 'another query' })).status, 'budget-exhausted');
  assert.equal(reads, 1);
});

test('partial pages deliver contiguous text and distinguish read, empty and call limit', async () => {
  const body = '北极星'.repeat(25);
  const session = createMemorySearchSession({ maximumContextChars: 65, maximumSearches: 6,
    memory: { search: (query, { options }) => reply(query === '空' || options.excludedMemoryIds.includes('one') ? [] : [record('one', body)]) } });
  const query = '北极星';
  let text = '';
  for (;;) {
    const page = await session.execute({ query });
    if (page.status === 'already-seen') break;
    assert.equal(page.status, 'ready');
    assert.ok(page.text.length <= 65);
    text += page.records[0].text.split('\n')[1].replace(/…$/u, '');
  }
  assert.equal(text, body);
  assert.equal((await session.execute({ query: '空' })).status, 'no-match');
  while (session.remaining().searches) await session.execute({ query });
  assert.equal((await session.execute({ query })).status, 'budget-exhausted');
});

test('a person table that cannot fit reserves neither person nor memory references', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'test';
  const actor = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '程砚' }).entity;
  const document = { text: '用户', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: actor.id }] };
  const session = createMemorySearchSession({ maximumSearches: Infinity, maximumContextChars: 14,
    memory: { agentId, withRepository: read => read(repository), search(query) {
      return reply(query === '人物' ? [{ ...record('person', document.text), document }] : [record('plain', '青港')]);
    } } });
  t.after(() => session.close());
  const page = await session.execute({ query: '人物' });
  assert.equal(page.status, 'page-budget-insufficient');
  await assert.rejects(session.execute({ query: '人物', personRefs: ['P1'] }), { code: 'INVALID_MEMORY_QUERY' });
  assert.match((await session.execute({ query: '地点' })).text, /m1\n青港/u);
});
