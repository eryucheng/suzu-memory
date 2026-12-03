import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { closeRetrievalWorkers, DEFAULT_RETRIEVAL_OPTIONS, lexicalScore, prepareLexicalQuery, retrieveMemories } from '../src/index.mjs';
import { prefilterCandidateIds } from '../src/candidate-prefilter.mjs';
import { collectBm25SeedScores } from '../src/bm25-route.mjs';
import { buildOrdinarySeedCandidates, createSeedLexicalScorer } from '../src/seed-routes.mjs';
import { selectConvergedSeeds } from '../src/memory-chain.mjs';

function fixture(t, count = 60) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-memory-retrieval-test-'));
  const databasePath = path.join(root, 'memory.db');
  t.after(async () => { await closeRetrievalWorkers(); fs.rmSync(root, { recursive: true, force: true }); });
  const database = openMemoryDatabase(databasePath);
  const repository = new MemoryRepository(database);
  repository.transaction(() => {
    for (let index = 0; index < count; index++) {
      const id = `memory-${index}`;
      repository.upsertMemory({ id, agentId: 'perf-agent', kind: index % 4 === 0 ? 'utterance' : 'event',
        layer: index % 4 === 0 ? 'raw' : 'episodic', subjectRole: 'user', subjectKey: 'user',
        title: index % 7 ? '日常记录' : '灯塔博物馆',
        content: index % 7 ? `用户整理了编号 ${index} 的工作材料。` : '用户去灯塔博物馆看过机器人展。',
        eventDate: '2026-10-20', eventStart: '2026-10-20T07:30:00+08:00', recordedAt: '2026-10-20T07:30:00+08:00' });
      repository.upsertEmbedding({ memoryId: id, model: 'fixture', vector: index % 7 ? [0, 1] : [1, 0], sourceMemoryIds: [id] });
    }
  });
  database.close();
  return { databasePath, recall: (query, options, extra = {}) => retrieveMemories({ databasePath, agentId: 'perf-agent', query,
    now: new Date('2026-10-23T12:00:00+08:00'), options, ...extra }) };
}

test('prepared lexical queries preserve every score and term', () => {
  for (const query of ['我们聊过猫吗', 'Who visited the museum?', 'ＡＢＣ 研究', '灯塔博物馆', '10月20号']) {
    const prepared = prepareLexicalQuery(query);
    for (const content of ['我们聊过猫。', 'User visited the museum.', 'ABC研究', '灯塔 博物馆', '2026-10-20']) {
      assert.deepEqual(lexicalScore(prepared, content), lexicalScore(query, content));
    }
  }
});

test('entity search follows renamed, added, removed and unlinked entities', async t => {
  const { databasePath, recall } = fixture(t, 1);
  const agentId = 'perf-agent';
  function write(callback) {
    const database = openMemoryDatabase(databasePath);
    try { return callback(new MemoryRepository(database), database); }
    finally { database.close(); }
  }
  const entity = write(repository => {
    const item = repository.upsertEntity({ agentId, kind: 'place', canonicalName: 'Arcadian Pier', aliases: ['Tideway'] });
    repository.linkMemoryEntity({ memoryId: 'memory-0', entityId: item.id });
    return item;
  });
  const search = async (query, extra) => (await recall(query, { execution: 'inline' }, extra)).matchedEntities.map(item =>
    [item.canonicalName, item.matchedLabel, item.memoryIds]);
  const original = [['Arcadian Pier', 'Tideway', ['memory-0']]];
  assert.deepEqual(await search('Tideway'), original);
  assert.deepEqual(await search('Tideway'), original);
  assert.deepEqual(await search('Tideway', { databasePath: path.relative(process.cwd(), databasePath) }), original);

  const added = write(repository => {
    const item = repository.upsertEntity({ agentId, kind: 'place', canonicalName: 'Solstice Wharf' });
    repository.linkMemoryEntity({ memoryId: 'memory-0', entityId: item.id });
    return item;
  });
  assert.deepEqual(await search('Solstice Wharf'), [['Solstice Wharf', 'Solstice Wharf', ['memory-0']]]);
  write((_repository, database) => database.prepare('UPDATE entities SET canonical_name=?, aliases_json=? WHERE id=?')
    .run('Cedar Point', '[]', entity.id));
  assert.deepEqual(await search('Tideway'), []);
  assert.deepEqual(await search('Cedar Point'), [['Cedar Point', 'Cedar Point', ['memory-0']]]);
  write((_repository, database) => database.prepare('DELETE FROM entities WHERE id=?').run(added.id));
  assert.deepEqual(await search('Solstice Wharf'), []);
  write(repository => repository.unlinkMemoryEntity({ memoryId: 'memory-0', entityId: entity.id }));
  assert.deepEqual(await search('Cedar Point'), []);
});

test('recall returns the same memory with and without the optional authority column', async t => {
  const { databasePath, recall } = fixture(t, 1);
  const search = async extra => (await recall('灯塔博物馆', { execution: 'inline', includeCandidateContext: true }, extra))
    .records.map(record => record.memoryId);
  function rename(from, to) {
    const database = openMemoryDatabase(databasePath);
    try { database.exec(`ALTER TABLE memory_sources RENAME COLUMN ${from} TO ${to}`); }
    finally { database.close(); }
  }
  assert.deepEqual(await search(), ['memory-0']);
  assert.deepEqual(await search({ databasePath: path.relative(process.cwd(), databasePath) }), ['memory-0']);
  rename('authority', 'old_authority');
  assert.deepEqual(await search(), ['memory-0']);
  assert.deepEqual(await search(), ['memory-0']);
  rename('old_authority', 'authority');
  assert.deepEqual(await search(), ['memory-0']);
});

test('SQL English prefilter is a superset across word forms and apostrophe typography', t => {
  const { databasePath } = fixture(t, 1);
  const words = [...new Set([
    ['paint','paints','painted','painting'], ['walk','walks','walked','walking'],
    ['run','runs','running'], ['hop','hops','hopped','hopping'], ['hope','hopes','hoped','hoping'],
    ['call','calls','called','calling'], ['fill','fills','filled','filling'], ['pass','passes','passed','passing'],
    ['add','adds','added','adding'], ['cancel','cancels','cancelled','cancelling'],
    ['travel','travels','traveled','travelled','traveling','travelling'], ['study','studies','studied','studying'],
    ['try','tries','tried','trying'], ['lie','lies','lying'], ['die','dies','dying'], ['tie','ties','tying'],
    ['use','uses','used','using'], ['prefer','prefers','preferred','preferring'],
    ['stop','stops','stopped','stopping'], ['class','classes'], ['quiz','quizzes'], ['bus','buses'],
    ['box','boxes'], ['city','cities'], ["O'Neill",'O’Neill'], ["D'Arcy",'D’Arcy'],
    ["rock'n'roll",'rock’n’roll'], ["can't",'can’t'], ["I've",'I’ve'], ['well-being'], ['résumé'],
  ].flat())];
  const database = openMemoryDatabase(databasePath);
  try {
    const repository = new MemoryRepository(database);
    repository.transaction(() => {
      for (const [index, content] of words.entries()) repository.upsertMemory({ id: `word-${index}`,
        agentId: 'perf-agent', kind: 'event', layer: 'episodic', content });
    });
    for (const query of words) {
      const prepared = prepareLexicalQuery(query);
      const ids = prefilterCandidateIds(database, 'perf-agent', prepared, {}, { sqlPrefilterThreshold: 0 }, words.length + 1);
      for (const [index, document] of words.entries()) {
        if (lexicalScore(prepared, document).overlap) {
          assert.ok(ids.has(`word-${index}`), `Prefilter excluded a lexical match: ${query} / ${document}`);
        }
      }
    }
  } finally { database.close(); }
});

test('BM25 distinguishes complete words from pieces of other words', t => {
  const { databasePath } = fixture(t);
  const database = openMemoryDatabase(databasePath);
  try {
    const repository = new MemoryRepository(database);
    for (const [id, content] of [['cat', 'Caroline visited a museum with her cat.'],
      ['education', 'Caroline discussed education.'], ['why-title', 'Caroline read Why.'], ['why-name', 'Caroline met Whyatt.']]) {
      repository.upsertMemory({ id, agentId: 'perf-agent', kind: 'event', layer: 'episodic', content });
    }
    const search = query => collectBm25SeedScores({ repository, agentId: 'perf-agent', query }).scores;
    const result = search('cat museum');
    assert.ok(result.has('cat'));
    assert.ok(!result.has('education'));
    const literal = search('What did I say about "Why"?');
    assert.ok(literal.has('why-title'));
    assert.ok(!literal.has('why-name'));
  } finally { database.close(); }
});

test('seed routes preserve admission and scores when lexical results are reused', () => {
  const nodes = [
    ['strong', 'utterance', 'coffee museum visit'],
    ['weak', 'utterance', 'coffee'],
    ['bm25', 'event', 'daily notes'],
    ['vector', 'event', 'daily notes'],
    ['entity', 'event', 'daily notes'],
    ['none', 'utterance', 'unrelated'],
  ].map(([id, kind, content]) => ({
    id, kind, title: '', status: 'active', importance: 0.5, event_date: '2026-10-20', recorded_at: '2026-10-20T00:00:00Z',
    content,
  }));
  const input = { nodes, query: 'coffee museum', preparedQuery: prepareLexicalQuery('coffee museum'), intent: 'auto',
    options: DEFAULT_RETRIEVAL_OPTIONS,
    bm25Scores: new Map([['bm25', { normalizedScore: 0.8, bestSearchRank: -3 }]]),
    vectorScores: new Map([['vector', 0.8]]), entityScores: new Map([['entity', 0.75]]) };
  const adjusted = { ...input,
    accessibilityAdjustments: new Map([['strong', { scoreAdjustment: -0.04 }]]),
    recallReactivationAdjustments: new Map([['strong', { scoreAdjustment: 0.02 }]]),
    naturalDecayPolicy: { enabled: true, floor: 0.88, scaleDays: 30, decayExponent: 0.5,
      maximumScoreReduction: 0.04 },
    now: new Date('2027-01-01T00:00:00Z'),
    affectiveAdjustments: new Map([['strong', { scoreAdjustment: 0.06 }]]) };
  const collect = (shared = {}) => ({
    direct: buildOrdinarySeedCandidates({ ...adjusted, ...shared }),
    convergence: buildOrdinarySeedCandidates({ ...adjusted, ...shared, includeWeakLexical: true }),
    episodic: buildOrdinarySeedCandidates({ ...input, ...shared, nodes: nodes.filter(node => node.kind === 'utterance') }),
  });
  const reference = collect();
  const reused = collect({ scoreLexical: createSeedLexicalScorer(input.preparedQuery) });
  assert.deepEqual(reused, reference);
  assert.deepEqual(new Set(reused.direct.map(value => value.node.id)), new Set(['strong', 'bm25', 'vector', 'entity']));
  assert.ok(reused.convergence.some(value => value.node.id === 'weak' && value.admission === 'convergence-only'));
  assert.deepEqual(reused.episodic.map(value => value.node.id), ['strong']);
  assert.notEqual(reused.direct.find(value => value.node.id === 'strong').score, reused.episodic[0].score);
  for (const route of ['lexical', 'bm25', 'vector', 'entity']) {
    assert.ok(reused.direct.some(value => value.routeMatches.some(match => match.route === route)));
  }
});

test('SQL superset and worker execution preserve complete public retrieval results', async t => {
  const { recall } = fixture(t);
  const embeddingProvider = async () => ({ model: 'fixture', vector: new Float32Array([1, 0]) });
  for (const query of ['灯塔博物馆', '机器人展', '我昨天去过灯塔博物馆吗', '前几天灯塔博物馆', '上次灯塔博物馆']) {
    const reference = await recall(query, { execution: 'inline', sqlPrefilter: false, embeddingCache: false }, { embeddingProvider });
    for (const execution of ['inline', 'worker']) {
      const optimized = await recall(query, { execution, sqlPrefilterThreshold: 1 }, { embeddingProvider });
      assert.deepEqual(JSON.parse(JSON.stringify(optimized)), JSON.parse(JSON.stringify(reference)), `${execution}: ${query}`);
    }
  }
});

test('vector cache cannot retain old vectors, statuses, or caller mutations', t => {
  const { databasePath } = fixture(t);
  const database = openMemoryDatabase(databasePath);
  const repository = new MemoryRepository(database);
  const read = () => repository.listEmbeddings('perf-agent', 'fixture', { cache: true });
  try {
    const before = read();
    before[0].vector[0] = 99;
    assert.notEqual(read()[0].vector[0], 99);
    repository.upsertEmbedding({ memoryId: 'memory-0', model: 'fixture', vector: [0.25, 0.75], sourceMemoryIds: ['memory-0'] });
    assert.equal(read().find(row => row.memory_id === 'memory-0').vector[0], 0.25);
    database.prepare("UPDATE memory_nodes SET status='deleted' WHERE id='memory-0'").run();
    assert.ok(!read().some(row => row.memory_id === 'memory-0'));
  } finally { database.close(); }
});

test('the ordinary embedding read omits state drafts while the existing full read still sees them', t => {
  const { databasePath } = fixture(t);
  const database = openMemoryDatabase(databasePath);
  try {
    const repository = new MemoryRepository(database);
    database.prepare("UPDATE memory_nodes SET metadata_json = json_set(metadata_json,'$.stateAnalysisDraft',json('true')) WHERE id='memory-0'").run();
    for (let read = 0; read < 2; read++) {
      assert.ok(repository.listEmbeddings('perf-agent', 'fixture', { cache: true }).some(row => row.memory_id === 'memory-0'));
      assert.ok(!repository.listEmbeddings('perf-agent', 'fixture', { cache: true, excludeStateAnalysisDrafts: true })
        .some(row => row.memory_id === 'memory-0'));
    }
  } finally {
    database.close();
  }
});

test('a large convergence seed pool returns the independently supported candidates', () => {
  const database = openMemoryDatabase(':memory:');
  try {
    const candidates = Array.from({ length: 17_000 }, (_, index) => ({
      node: { id: 'node-'+index }, admission: index ? 'convergence-only' : 'independent',
    }));
    const selected = selectConvergedSeeds({ database, agentId: 'large-library',
      candidates, options: DEFAULT_RETRIEVAL_OPTIONS });
    assert.deepEqual(selected.candidates, candidates.slice(0, 1));
  } finally {
    database.close();
  }
});

test('SQL prefilter retains direct SQL edits and missing index rows', async t => {
  const { databasePath, recall } = fixture(t);
  const database = openMemoryDatabase(databasePath);
  database.prepare("UPDATE memory_nodes SET content='用户去了紫藤艺术馆。' WHERE id='memory-1'").run();
  database.prepare("DELETE FROM memory_fts_rows WHERE memory_id='memory-2'").run();
  database.close();
  const reference = await recall('紫藤艺术馆', { execution: 'inline', sqlPrefilter: false });
  const optimized = await recall('紫藤艺术馆', { execution: 'inline', sqlPrefilterThreshold: 1 });
  assert.deepEqual(optimized, reference);
  assert.equal(optimized.candidates[0].memoryId, 'memory-1');
});

test('large-library retrieval honors world scope with either candidate filtering mode', async t => {
  const { databasePath, recall } = fixture(t, 1100);
  const database = openMemoryDatabase(databasePath);
  try {
    database.prepare("UPDATE memory_nodes SET reality='hypothetical' WHERE id='memory-7'").run();
  } finally { database.close(); }
  for (const reality of ['real', 'hypothetical']) {
    const world = { id: 'primary', frame: 'unknown', reality };
    const search = options => recall('灯塔博物馆', { execution: 'inline', ...options }, { world });
    const optimized = await search({ sqlPrefilterThreshold: 1 });
    const reference = await search({ sqlPrefilter: false });
    const ids = result => result.records.map(record => record.memoryId);
    assert.deepEqual(ids(optimized), ids(reference));
    assert.equal(optimized.context, reference.context);
    assert.ok(ids(optimized).length);
    assert.equal(ids(optimized).includes('memory-7'), reality === 'hypothetical');
  }
});

for (const execution of ['inline', 'worker']) test(`deferred bodies retain the eligibility snapshot across concurrent writes (${execution})`, async t => {
  const { databasePath, recall } = fixture(t, 3);
  function update(marker) {
    const database = openMemoryDatabase(databasePath);
    try {
      database.prepare('UPDATE memory_nodes SET content=? WHERE id=?').run(`${marker} 雪山博物馆的展览。`, 'memory-1');
      new MemoryRepository(database).syncSearch('memory-1');
    } finally { database.close(); }
  }
  update('SNAPSHOT_OLD');
  let start, release;
  const started = new Promise(resolve => { start = resolve; });
  const waiting = new Promise(resolve => { release = resolve; });
  const options = { execution, sqlPrefilterThreshold: 1 };
  const pending = recall('雪山博物馆', options, { embeddingProvider: async () => {
    start(); await waiting; return { model: 'missing-model', vector: [1, 0] };
  } });
  await started;
  update('SNAPSHOT_NEW');
  release();
  const result = await pending;
  assert.match(result.context, /SNAPSHOT_OLD/);
  assert.ok(!JSON.stringify(result).includes('SNAPSHOT_NEW'));
  assert.match((await recall('雪山博物馆', options)).context, /SNAPSHOT_NEW/);
});

test('inline and worker cancellation reaches the embedding request and releases retrieval resources', async t => {
  const { recall } = fixture(t);
  for (const execution of ['inline', 'worker']) {
    const controller = new AbortController();
    let requested, finish, providerSignal;
    const started = new Promise(resolve => { requested = resolve; });
    const work = recall('灯塔博物馆', { execution }, { signal: controller.signal,
      embeddingProvider: (_text, context) => new Promise((resolve, reject) => {
        providerSignal = context?.signal;
        finish = () => resolve({ model: 'fixture', vector: [1, 0] });
        providerSignal?.addEventListener('abort', () => reject(providerSignal.reason), { once: true });
        requested();
      }) });
    const rejected = assert.rejects(work, { name: 'AbortError' });
    await started;
    controller.abort();
    finish();
    await rejected;
    assert.equal(providerSignal?.aborted, true, execution);
  }
  await closeRetrievalWorkers();
  let requested, providerSignal;
  const started = new Promise(resolve => { requested = resolve; });
  const work = recall('灯塔博物馆', { execution: 'worker' }, {
    embeddingProvider: (_text, context) => new Promise((_resolve, reject) => {
      providerSignal = context?.signal;
      providerSignal?.addEventListener('abort', () => reject(providerSignal.reason), { once: true });
      requested();
    }),
  });
  const rejected = assert.rejects(work, /worker exited/);
  await started;
  await closeRetrievalWorkers();
  await rejected;
  assert.equal(providerSignal?.aborted, true, 'Shutting down a worker must also stop its external request.');
  assert.equal((await recall('灯塔博物馆', { execution: 'worker' })).status, 'ready');
});

test('bounded workers handle concurrent databases and cancellation while waiting for capacity', async t => {
  const fixtures = Array.from({ length: 3 }, () => fixture(t, 3));
  const results = await Promise.all(fixtures.map(({ recall }) => recall('灯塔博物馆', { execution: 'worker' })));
  assert.ok(results.every(result => result.status === 'ready'));
  const releases = [], starts = [];
  const waiting = fixtures.slice(0, 2).map(({ recall }) => {
    let start;
    starts.push(new Promise(resolve => { start = resolve; }));
    return recall('灯塔博物馆', { execution: 'worker' }, { embeddingProvider: async () => {
      start(); await new Promise(resolve => releases.push(resolve));
      return { model: 'fixture', vector: [1, 0] };
    } });
  });
  await Promise.all(starts);
  const controller = new AbortController();
  const queued = fixtures[2].recall('灯塔博物馆', { execution: 'worker' }, { signal: controller.signal });
  const rejected = assert.rejects(queued, { name: 'AbortError' });
  controller.abort();
  await rejected;
  for (const release of releases) release();
  assert.ok((await Promise.all(waiting)).every(result => result.status === 'ready'));
});

test('date-qualified queries still return topically relevant memories on other dates', async t => {
  const { databasePath, recall } = fixture(t, 1);
  const database = openMemoryDatabase(databasePath);
  const repository = new MemoryRepository(database);
  repository.upsertMemory({ id: 'hotpot', agentId: 'perf-agent', kind: 'preference', layer: 'semantic',
    subjectRole: 'user', subjectKey: 'user', stateFamily: 'preference', canonicalKey: 'user:preference:hotpot',
    content: '用户喜欢吃火锅。', knownAt: '2026-10-21T07:30:00+08:00', temporalState: 'current' });
  database.close();
  for (const query of ['用户喜欢吃火锅吗', '昨天用户说喜欢吃火锅吗', '10月22号用户说喜欢吃火锅吗']) {
    const result = await recall(query, { execution: 'inline' });
    assert.equal(result.status, 'ready', query);
    assert.ok(result.candidates.some(candidate => candidate.memoryId === 'hotpot'), query);
  }
});
