import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { databaseInfo, MemoryRepository, memoryRetrievalContextSourceHash, openMemoryDatabase, SCHEMA_VERSION, sqliteFilePath } from '../src/index.mjs';
import { createDatabaseAt, ledgerDDL } from './schema-fixture.mjs';

function databasePath(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-schema-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'memory.db');
}

const ledger = database => database.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
const supported = Array.from({ length: SCHEMA_VERSION - 50 }, (_, index) => index + 51);
const raw = file => new DatabaseSync(sqliteFilePath(file));
const files = file => ['', '-wal', '-shm', '-journal'].map(suffix => {
  const name = file + suffix;
  return fs.existsSync(name) ? fs.readFileSync(name) : null;
});

test('fresh bootstrap, including an interrupted legacy empty ledger, registers only v51 through v74', t => {
  const file = databasePath(t);
  raw(file).close();
  const empty = raw(file);
  empty.exec(ledgerDDL);
  empty.close();
  const first = openMemoryDatabase(file);
  const second = openMemoryDatabase();
  try {
    assert.deepEqual(ledger(first).map(row => row.version), supported);
    assert.deepEqual(ledger(second).map(row => row.version), supported);
    const id = db => db.prepare("SELECT value FROM memory_meta WHERE key='retrieval-database-id'").get().value;
    assert.notEqual(id(first), id(second));
    assert.deepEqual(first.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(first.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    first.close();
    second.close();
  }
});

test('two first opens register each step once and both see usable v74', async t => {
  const file = databasePath(t);
  const start = new Int32Array(new SharedArrayBuffer(4));
  const workerCode = `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { databaseInfo, openMemoryDatabase } = await import(workerData.engine);
      parentPort.postMessage('ready');
      const start = workerData.start;
      Atomics.wait(start, 0, 0, 5000);
      const database = openMemoryDatabase(workerData.file);
      let info;
      try { info = databaseInfo(database); } finally { database.close(); }
      parentPort.postMessage(info);
    })().catch(error => { throw error; });
  `;
  let ready = 0;
  const opens = Array.from({ length: 2 }, () => new Promise((resolve, reject) => {
    const worker = new Worker(workerCode, { eval: true, workerData: { file, start,
      engine: new URL('../src/index.mjs', import.meta.url).href } });
    t.after(() => worker.terminate());
    worker.on('message', message => {
      if (message !== 'ready') { resolve(message); return; }
      if (++ready === 2) { Atomics.store(start, 0, 1); Atomics.notify(start, 0); }
    });
    worker.on('error', reject);
    worker.on('exit', code => { if (code) reject(new Error(`Worker exited with ${code}`)); });
  }));
  assert.deepEqual((await Promise.all(opens)).map(info => info.schemaVersion), [SCHEMA_VERSION, SCHEMA_VERSION]);
  const reopened = openMemoryDatabase(file, { readOnly: true });
  try { assert.deepEqual(ledger(reopened).map(row => row.version), supported); } finally { reopened.close(); }
});

test('read-only v51 preview leaves the ledger unchanged; writable v74 repairs only a missing projection', t => {
  const file = databasePath(t);
  const old = createDatabaseAt(file, 51);
  new MemoryRepository(old).upsertMemory({ id: 'observatory', agentId: 'reader', kind: 'event',
    layer: 'episodic', content: 'A night at the observatory.' });
  const oldLedger = ledger(old);
  old.close();
  const bytes = files(file);
  const preview = openMemoryDatabase(file, { readOnly: true });
  try {
    assert.equal(databaseInfo(preview).schemaVersion, 51);
    assert.deepEqual(ledger(preview), oldLedger);
  } finally { preview.close(); }
  assert.deepEqual(files(file), bytes);
  const upgraded = openMemoryDatabase(file);
  const currentLedger = ledger(upgraded);
  const revision = () => upgraded.prepare("SELECT value FROM memory_meta WHERE key='retrieval-revision'").get().value;
  const currentRevision = revision();
  upgraded.exec('DROP TABLE memory_fts;');
  upgraded.close();
  const repaired = openMemoryDatabase(file);
  try {
    assert.deepEqual(ledger(repaired), currentLedger);
    const repo = new MemoryRepository(repaired);
    assert.equal(repo.search('reader', 'observatory')[0].id, 'observatory');
    assert.equal(repo.search('other', 'observatory').length, 0);
    assert.equal(repaired.prepare("SELECT value FROM memory_meta WHERE key='retrieval-revision'").get().value, currentRevision);
  } finally { repaired.close(); }
  const current = openMemoryDatabase(file);
  try {
    assert.deepEqual(ledger(current), currentLedger);
    assert.deepEqual(current.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { current.close(); }
});

test('a recognized v50 is rejected before either open mode writes to the database', t => {
  const file = databasePath(t);
  const old = createDatabaseAt(file, 51);
  old.exec(`DELETE FROM schema_migrations;
    INSERT INTO schema_migrations WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<50)
      SELECT n, 'historical-fixture', '2026-11-01T00:00:00Z' FROM seq;
    DROP TRIGGER retrieval_revision_concept_names;
    DROP TRIGGER retrieval_revision_memory_entities_insert;
    DROP TRIGGER retrieval_revision_memory_entities_update;
    DROP TRIGGER retrieval_revision_memory_entities_delete;`);
  old.close();
  const before = files(file);
  for (const readOnly of [false, true]) {
    assert.throws(() => openMemoryDatabase(file, { readOnly }), {
      code: 'MEMORY_SCHEMA_TOO_OLD', found: 50, minSupported: 51, expected: SCHEMA_VERSION,
      message: /Close programs.*back up the entire directory.*official historical.*copy to v51/u,
    });
    assert.deepEqual(files(file), before);
  }
});

for (const scenario of ['foreign', 'empty ledger with objects', 'gap', 'wrong object', 'missing structure']) {
  test(`an unrecognized ${scenario} database is not initialized or repaired`, t => {
    const file = databasePath(t);
    const database = ['gap', 'missing structure'].includes(scenario) ? openMemoryDatabase(file) : raw(file);
    if (scenario === 'foreign') database.exec('CREATE TABLE other_product (id TEXT)');
    if (scenario === 'empty ledger with objects') database.exec(ledgerDDL + 'CREATE TABLE other_product (id TEXT)');
    if (scenario === 'wrong object') database.exec(`CREATE VIEW schema_migrations AS SELECT ${SCHEMA_VERSION} AS version`);
    if (scenario === 'gap') database.exec('DELETE FROM schema_migrations WHERE version=59');
    if (scenario === 'missing structure') database.exec('DROP INDEX memory_nodes_utterance_time');
    database.close();
    const before = files(file);
    for (const readOnly of [false, true]) {
      assert.throws(() => openMemoryDatabase(file, { readOnly }), { code: 'MEMORY_SCHEMA_UNRECOGNIZED' });
      assert.deepEqual(files(file), before);
    }
  });
}

for (const [state, sql, code, found] of [
  ['future ledger', `INSERT INTO schema_migrations VALUES (${SCHEMA_VERSION + 1}, 'future-step', '2026-12-09T00:00:00Z')`,
    'MEMORY_SCHEMA_TOO_NEW', SCHEMA_VERSION + 1],
  ['missing ledger row', 'DELETE FROM schema_migrations WHERE version=72', 'MEMORY_SCHEMA_UNRECOGNIZED', SCHEMA_VERSION],
  ['missing index', 'DROP INDEX memory_nodes_utterance_time', 'MEMORY_SCHEMA_UNRECOGNIZED', SCHEMA_VERSION],
]) test(`an uncheckpointed ${state} is rejected without altering the source WAL or SHM`, t => {
  const file = databasePath(t);
  openMemoryDatabase(file).close();
  const writer = raw(file);
  try {
    writer.exec('PRAGMA wal_autocheckpoint=0');
    writer.exec(sql);
    const before = files(file);
    assert.ok(before[1].length > 32 && before[2].length > 0);
    for (const readOnly of [false, true]) {
      assert.throws(() => openMemoryDatabase(file, { readOnly }), { code, found });
      assert.deepEqual(files(file), before);
    }
  } finally { writer.close(); }
});

test('ordinary live WAL writes stay visible to supported readers without making a database copy', t => {
  const file = databasePath(t);
  openMemoryDatabase(file).close();
  const writer = openMemoryDatabase(file);
  try {
    new MemoryRepository(writer).upsertMemory({ id: 'uncheckpointed', agentId: 'reader', kind: 'event',
      layer: 'episodic', content: 'A live WAL record.' });
    assert.ok(files(file)[1].length > 32);
    t.mock.method(fs, 'mkdtempSync', () => { throw new Error('unexpected database copy'); });
    for (const readOnly of [false, true]) {
      const current = openMemoryDatabase(file, { readOnly });
      try {
        assert.equal(new MemoryRepository(current).getMemory('uncheckpointed').content, 'A live WAL record.');
      } finally { current.close(); }
    }
  } finally { writer.close(); }
});

test('a registration failure rolls back baseline DDL and permits a fresh retry', t => {
  const file = databasePath(t);
  const prepare = DatabaseSync.prototype.prepare;
  const injected = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.startsWith('INSERT INTO schema_migrations')) {
      this.exec(`CREATE TEMP TRIGGER fail_baseline BEFORE INSERT ON main.schema_migrations
        BEGIN SELECT RAISE(ROLLBACK, 'baseline registration failed'); END;`);
    }
    return prepare.call(this, sql);
  });
  assert.throws(() => openMemoryDatabase(file), error => error.code === 'ERR_SQLITE_ERROR'
    && error.message === 'baseline registration failed' && !Object.hasOwn(error, 'rollbackError'));
  injected.mock.restore();
  const retryable = raw(file);
  try { assert.deepEqual(retryable.prepare('SELECT name FROM sqlite_schema').all(), []); } finally { retryable.close(); }
  const opened = openMemoryDatabase(file);
  try { assert.deepEqual(ledger(opened).map(row => row.version), supported); } finally { opened.close(); }
});

function createHotJournalSnapshot(source, target, mutate) {
  const writer = raw(source);
  try {
    writer.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE; PRAGMA cache_size = 1;');
    writer.exec('BEGIN IMMEDIATE');
    mutate(writer);
    assert.ok(fs.statSync(`${source}-journal`).size > 0);
    fs.copyFileSync(source, target);
    fs.copyFileSync(`${source}-journal`, `${target}-journal`);
  } finally {
    try { writer.exec('ROLLBACK'); } catch { /* ignore if not active */ }
    writer.close();
  }
  const probe = new DatabaseSync(sqliteFilePath(target), { readOnly: true });
  try {
    assert.throws(() => probe.prepare('SELECT name FROM sqlite_schema').all(), error => error.errcode === 776);
  } finally { probe.close(); }
}

test('writable open recovers valid v51 and v74 databases with a hot rollback journal', t => {
  const spill = 'x'.repeat(20_000);
  const source51 = databasePath(t);
  const old = createDatabaseAt(source51, 51);
  new MemoryRepository(old).upsertMemory({ id: 'committed-v51', agentId: 'reader', kind: 'event',
    layer: 'episodic', content: 'Committed before crash at v51.' });
  old.close();
  const crashed51 = databasePath(t);
  createHotJournalSnapshot(source51, crashed51, writer => {
    writer.prepare("INSERT INTO memory_meta (key, value) VALUES ('uncommitted-spill', ?)").run(spill);
    new MemoryRepository(writer).upsertMemory({ id: 'uncommitted-v51', agentId: 'reader', kind: 'event',
      layer: 'episodic', content: 'Must roll back.' });
  });
  const upgraded = openMemoryDatabase(crashed51);
  try {
    assert.equal(databaseInfo(upgraded).schemaVersion, SCHEMA_VERSION);
    assert.deepEqual(ledger(upgraded).map(row => row.version), supported);
    const repo = new MemoryRepository(upgraded);
    assert.equal(repo.getMemory('committed-v51')?.content, 'Committed before crash at v51.');
    assert.equal(repo.getMemory('uncommitted-v51'), null);
    assert.equal(upgraded.prepare("SELECT value FROM memory_meta WHERE key='uncommitted-spill'").get(), undefined);
    assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(upgraded.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { upgraded.close(); }

  const source74 = databasePath(t);
  const current = openMemoryDatabase(source74);
  new MemoryRepository(current).upsertMemory({ id: 'committed-v74', agentId: 'reader', kind: 'event',
    layer: 'episodic', content: 'Committed before crash at v74.' });
  current.close();
  const crashed74 = databasePath(t);
  createHotJournalSnapshot(source74, crashed74, writer => {
    writer.prepare("INSERT INTO memory_meta (key, value) VALUES ('uncommitted-spill', ?)").run(spill);
    new MemoryRepository(writer).upsertMemory({ id: 'uncommitted-v74', agentId: 'reader', kind: 'event',
      layer: 'episodic', content: 'Must roll back at v74.' });
  });
  const recovered = openMemoryDatabase(crashed74);
  try {
    assert.equal(databaseInfo(recovered).schemaVersion, SCHEMA_VERSION);
    const repo = new MemoryRepository(recovered);
    assert.equal(repo.getMemory('committed-v74')?.content, 'Committed before crash at v74.');
    assert.equal(repo.getMemory('uncommitted-v74'), null);
    assert.equal(recovered.prepare("SELECT value FROM memory_meta WHERE key='uncommitted-spill'").get(), undefined);
    assert.deepEqual(recovered.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(recovered.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { recovered.close(); }
});

test('v50 and v75 databases with a hot rollback journal are rejected without altering source files', t => {
  const spill = 'x'.repeat(20_000);
  const source50 = databasePath(t);
  const old = createDatabaseAt(source50, 51);
  old.exec(`DELETE FROM schema_migrations;
    INSERT INTO schema_migrations WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<50)
      SELECT n, 'historical-fixture', '2026-11-01T00:00:00Z' FROM seq;
    DROP TRIGGER retrieval_revision_concept_names;
    DROP TRIGGER retrieval_revision_memory_entities_insert;
    DROP TRIGGER retrieval_revision_memory_entities_update;
    DROP TRIGGER retrieval_revision_memory_entities_delete;`);
  old.close();
  const crashed50 = databasePath(t);
  createHotJournalSnapshot(source50, crashed50, writer => {
    writer.prepare("INSERT INTO memory_meta (key, value) VALUES ('uncommitted-spill', ?)").run(spill);
    writer.exec("INSERT INTO schema_migrations VALUES (51, 'uncommitted-upgrade', '2026-12-09T00:00:00Z')");
  });
  // Read-only source attributes must not break isolated temp-copy rollback or cleanup.
  for (const suffix of ['', '-journal']) fs.chmodSync(crashed50 + suffix, 0o444);
  try {
    const before50 = files(crashed50);
    for (const readOnly of [false, true]) {
      assert.throws(() => openMemoryDatabase(crashed50, { readOnly }), {
        code: 'MEMORY_SCHEMA_TOO_OLD', found: 50, minSupported: 51, expected: SCHEMA_VERSION,
      });
      assert.deepEqual(files(crashed50), before50);
    }
  } finally {
    for (const suffix of ['', '-journal']) fs.chmodSync(crashed50 + suffix, 0o600);
  }

  const sourceFuture = databasePath(t);
  const future = openMemoryDatabase(sourceFuture);
  future.exec(`INSERT INTO schema_migrations VALUES (${SCHEMA_VERSION + 1}, 'future-step', '2026-12-09T00:00:00Z')`);
  future.close();
  const crashedFuture = databasePath(t);
  createHotJournalSnapshot(sourceFuture, crashedFuture, writer => {
    writer.prepare("INSERT INTO memory_meta (key, value) VALUES ('uncommitted-spill', ?)").run(spill);
    writer.exec(`DELETE FROM schema_migrations WHERE version=${SCHEMA_VERSION + 1}`);
  });
  const beforeFuture = files(crashedFuture);
  for (const readOnly of [false, true]) {
    assert.throws(() => openMemoryDatabase(crashedFuture, { readOnly }), {
      code: 'MEMORY_SCHEMA_TOO_NEW', found: SCHEMA_VERSION + 1, minSupported: 51, expected: SCHEMA_VERSION,
    });
    assert.deepEqual(files(crashedFuture), beforeFuture);
  }
});

test('an active DELETE-mode writer holding a rollback journal does not trigger MEMORY_SCHEMA_UNRECOGNIZED', t => {
  const file = databasePath(t);
  const initial = openMemoryDatabase(file);
  new MemoryRepository(initial).upsertMemory({ id: 'committed', agentId: 'reader', kind: 'event',
    layer: 'episodic', content: 'Visible while writer holds journal.' });
  initial.close();
  const writer = raw(file);
  try {
    writer.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
    writer.exec('BEGIN IMMEDIATE');
    writer.prepare("INSERT INTO memory_meta (key, value) VALUES ('in-flight', '1')").run();
    assert.ok(fs.existsSync(`${file}-journal`));
    const reader = openMemoryDatabase(file, { readOnly: true, timeout: 200 });
    try {
      assert.equal(new MemoryRepository(reader).getMemory('committed')?.content, 'Visible while writer holds journal.');
    } finally { reader.close(); }
    assert.throws(() => openMemoryDatabase(file, { timeout: 50 }), error => (error.errcode & 255) === 5);
  } finally {
    try { writer.exec('ROLLBACK'); } catch { /* ignore */ }
    writer.close();
  }
});

test('v75 -> v76 relaxes memory_retrieval_contexts length constraint while preserving rows, indexes and triggers', t => {
  const file = databasePath(t);
  const v75 = createDatabaseAt(file, 75);
  const oldRepo = new MemoryRepository(v75);
  const agentId = 'upgrade-agent';
  const existingMem = oldRepo.upsertMemory({
    id: 'v75-existing',
    agentId,
    kind: 'fact',
    layer: 'semantic',
    content: '林晚喜欢在雨天喝热茶。',
  });
  const shortMem = oldRepo.upsertMemory({
    id: 'v75-short',
    agentId,
    kind: 'fact',
    layer: 'semantic',
    content: '林晚喜欢咖啡。',
  });
  const longMem = oldRepo.upsertMemory({
    id: 'v75-long',
    agentId,
    kind: 'fact',
    layer: 'semantic',
    content: 'Long-named collaborator studies violin repertoire.',
  });
  const existingCtx = oldRepo.upsertMemoryRetrievalContext({
    agentId,
    memoryId: existingMem.id,
    policyVersion: 'retrieval-context-v1',
    sourceHash: memoryRetrievalContextSourceHash(existingMem),
    contextText: '这条记忆说明林晚雨天喜欢喝热茶。',
    queryTerms: ['雨天', '热茶'],
    promptVersion: 'retrieval-context-v1',
  });
  assert.equal(existingCtx.wasInserted, true);
  v75.close();

  const upgraded = openMemoryDatabase(file);
  try {
    assert.equal(databaseInfo(upgraded).schemaVersion, SCHEMA_VERSION);

    const schemaSql = upgraded.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='memory_retrieval_contexts'").get().sql;
    assert.match(schemaSql, /BETWEEN 1 AND 2000/iu);
    const objects = upgraded.prepare(
      "SELECT type, name FROM sqlite_schema WHERE tbl_name='memory_retrieval_contexts' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type, name",
    ).all();
    assert.deepEqual(objects.map(row => `${row.type}:${row.name}`), [
      'index:memory_retrieval_contexts_id_agent',
      'index:memory_retrieval_contexts_memory',
      'trigger:memory_retrieval_contexts_erased_insert',
      'trigger:memory_retrieval_contexts_erased_update',
    ]);

    const repo = new MemoryRepository(upgraded);
    assert.equal(repo.getCurrentMemoryRetrievalContext(existingMem.id)?.context_text, '这条记忆说明林晚雨天喜欢喝热茶。');

    const shortSaved = repo.upsertMemoryRetrievalContext({
      agentId,
      memoryId: shortMem.id,
      policyVersion: 'retrieval-context-v1',
      sourceHash: memoryRetrievalContextSourceHash(shortMem),
      contextText: '林晚喜欢咖啡',
      queryTerms: ['林晚咖啡'],
      promptVersion: 'retrieval-context-v1',
    });
    assert.equal(shortSaved.wasInserted, true);
    assert.equal(shortSaved.context_text, '林晚喜欢咖啡');

    const longText = `Detailed context ${'about classical violin studies '.repeat(25)}end.`;
    assert.ok(longText.length > 600 && longText.length <= 1200);
    const longSaved = repo.upsertMemoryRetrievalContext({
      agentId,
      memoryId: longMem.id,
      policyVersion: 'retrieval-context-v1',
      sourceHash: memoryRetrievalContextSourceHash(longMem),
      contextText: longText,
      queryTerms: ['Dr. Maximilian Alexander von Humboldt-Schwarzenberg violin repertoire'],
      promptVersion: 'retrieval-context-v1',
    });
    assert.equal(longSaved.wasInserted, true);
    assert.equal(longSaved.context_text, longText);
  } finally {
    if (upgraded.isOpen) upgraded.close();
  }
});
