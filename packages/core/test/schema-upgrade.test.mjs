import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { databaseInfo, MemoryRepository, memoryRetrievalContextSourceHash, openMemoryDatabase, SCHEMA_VERSION, sqliteFilePath } from '../src/index.mjs';
import { MIGRATIONS } from '../src/schema.mjs';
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

test('fresh bootstrap, including an interrupted legacy empty ledger, registers only v51 through the current version', t => {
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

test('two first opens register each step once and both see usable databases', async t => {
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

test('read-only v51 preview leaves the ledger unchanged; writable current schema repairs only a missing projection', t => {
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

for (const version of [48, 49, 50]) test(`v${version} preview and upgrade retain the original ledger and searchable links`, t => {
  const file = databasePath(t);
  const old = createDatabaseAt(file, version);
  const original = ledger(old);
  new MemoryRepository(old).upsertMemory({ id: 'event', agentId: 'test', kind: 'event',
    layer: 'episodic', content: 'The project started today.' });
  old.exec(`INSERT INTO entities VALUES ('project','test','concept','北极星','["Northstar"]','{}','now','now');
    INSERT INTO memory_entities VALUES ('event','project','about','now');`);
  old.close();
  const before = files(file);
  const preview = openMemoryDatabase(file, { readOnly: true });
  try { assert.deepEqual(ledger(preview), original); } finally { preview.close(); }
  assert.deepEqual(files(file), before);

  const upgraded = openMemoryDatabase(file);
  let complete;
  try {
    complete = ledger(upgraded);
    assert.deepEqual(complete.slice(0, version), original);
    assert.equal(complete.length, SCHEMA_VERSION);
    assert.equal(complete[50].name, 'concept-label-search-text');
    assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(upgraded.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    if (version === 48) assert.equal(upgraded.prepare("SELECT entity_id FROM entity_names WHERE name_key='northstar'").get().entity_id, 'project');
    assert.deepEqual(new MemoryRepository(upgraded).search('test', 'Northstar').map(row => row.id), ['event']);
  } finally { upgraded.close(); }
  const reopened = openMemoryDatabase(file);
  try { assert.deepEqual(ledger(reopened), complete); } finally { reopened.close(); }
});

for (const origin of [48, 51, SCHEMA_VERSION]) test(`a database originating at v${origin} retains an optional entity display column after reaching the baseline`, t => {
  const file = databasePath(t);
  if (origin === 48) createDatabaseAt(file, origin).close();
  const db = origin === 51 ? createDatabaseAt(file, origin) : openMemoryDatabase(file);
  const version = databaseInfo(db).schemaVersion;
  db.exec(`ALTER TABLE entities ADD COLUMN local_display_hint TEXT NOT NULL DEFAULT '';
    INSERT INTO entities (id,agent_id,kind,canonical_name,created_at,updated_at,local_display_hint)
      VALUES ('project','test','concept','Northstar','now','now','display');`);
  const original = ledger(db);
  db.close();
  for (const readOnly of [true, false]) {
    const opened = openMemoryDatabase(file, { readOnly });
    try {
      assert.equal(databaseInfo(opened).schemaVersion, readOnly ? version : SCHEMA_VERSION);
      assert.deepEqual(ledger(opened).slice(0, original.length), original);
      assert.equal(opened.prepare("SELECT local_display_hint FROM entities WHERE id='project'").get().local_display_hint, 'display');
    } finally { opened.close(); }
  }
});

function assertRejectedWithoutChanges(file, db) {
  const original = ledger(db);
  db.close();
  const before = files(file);
  for (const readOnly of [true, false]) {
    assert.throws(() => openMemoryDatabase(file, { readOnly }), { code: 'MEMORY_SCHEMA_UNRECOGNIZED' });
    assert.deepEqual(files(file), before);
  }
  const unchanged = raw(file);
  try { assert.deepEqual(ledger(unchanged), original); } finally { unchanged.close(); }
}

test('v48 preserves a delete guard declared on ENTITIES when rejecting the rebuild', t => {
  const file = databasePath(t);
  const db = createDatabaseAt(file, 48);
  db.exec(`INSERT INTO entities VALUES ('project','test','concept','北极星','[]','{}','now','now');
    CREATE TRIGGER local_guard BEFORE DELETE ON ENTITIES
    BEGIN SELECT RAISE(ABORT, 'protected'); END;`);
  assertRejectedWithoutChanges(file, db);
  const unchanged = raw(file);
  try {
    assert.throws(() => unchanged.exec("DELETE FROM entities WHERE id='project'"), /protected/u);
  } finally { unchanged.close(); }
});

function commitBeforeWriteLock(t, writer) {
  // Commit the other connection at the write-lock boundary, without timing sleeps.
  const exec = DatabaseSync.prototype.exec;
  let committed = false;
  t.mock.method(DatabaseSync.prototype, 'exec', function (statement) {
    if (!committed && /^BEGIN IMMEDIATE/iu.test(statement)) {
      exec.call(writer, 'COMMIT');
      committed = true;
    }
    return exec.call(this, statement);
  });
  return () => assert.ok(committed);
}

for (const version of [49, 50]) {
  for (const change of ['ledger only', 'completed', 'missing prerequisite', 'regressed']) {
    test(`v${version + 1} checks a competing WAL commit: ${change}`, t => {
      const file = databasePath(t);
      const writer = createDatabaseAt(file, version);
      try {
        writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE');
        const step = MIGRATIONS.find(m => m.version === version + 1);
        if (change === 'regressed') {
          writer.prepare('DELETE FROM schema_migrations WHERE version=?').run(version);
        } else {
          if (change !== 'ledger only') step.apply(writer);
          if (change === 'missing prerequisite') {
            writer.exec(version === 49 ? 'DROP INDEX entity_names_lookup' : 'DROP INDEX memory_embeddings_content_reuse');
          }
          writer.prepare("INSERT INTO schema_migrations VALUES (?, ?, 'concurrent')").run(step.version, step.name);
        }
        const expected = ledger(writer);
        const assertCommitted = commitBeforeWriteLock(t, writer);
        if (change === 'completed') {
          openMemoryDatabase(file).close();
          const upgraded = ledger(writer);
          assert.deepEqual(upgraded.slice(0, expected.length), expected);
          assert.equal(upgraded.at(-1).version, SCHEMA_VERSION);
          openMemoryDatabase(file).close();
          assert.deepEqual(ledger(writer), upgraded);
        } else {
          assert.throws(() => openMemoryDatabase(file).close(), { code: 'MEMORY_SCHEMA_UNRECOGNIZED' });
          assert.deepEqual(ledger(writer), expected);
        }
        assertCommitted();
      } finally { writer.close(); }
    });
  }
}

for (const [change, sql] of [
  ['delete guard', `CREATE TRIGGER local_guard BEFORE DELETE ON ENTITIES
    BEGIN SELECT RAISE(ABORT, 'protected'); END`],
  ['invalid ledger', "UPDATE schema_migrations SET name='unexpected' WHERE version=48"],
  ['ledger regression', 'DELETE FROM schema_migrations WHERE version=48'],
  ['false completion', "INSERT INTO schema_migrations VALUES (49,'entity-identities-and-name-candidates','now')"],
]) test(`v49 rejects a conflicting WAL commit after schema inspection: ${change}`, t => {
  const file = databasePath(t);
  const writer = createDatabaseAt(file, 48);
  try {
    writer.exec(`PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      INSERT INTO entities VALUES ('project','test','concept','北极星','[]','{}','now','now');
      BEGIN IMMEDIATE;
      ${sql};`);
    const expected = ledger(writer);
    const assertCommitted = commitBeforeWriteLock(t, writer);
    assert.throws(() => openMemoryDatabase(file).close(), { code: 'MEMORY_SCHEMA_UNRECOGNIZED' });
    assertCommitted();
    assert.deepEqual(ledger(writer), expected);
    assert.equal(writer.prepare("SELECT 1 FROM sqlite_schema WHERE name='entity_names'").get(), undefined);
    if (change === 'delete guard') {
      assert.throws(() => writer.exec("DELETE FROM entities WHERE id='project'"), /protected/u);
    }
  } finally { writer.close(); }
});

for (const [version, sql] of [
  [48, "ALTER TABLE entities ADD COLUMN local_display_hint TEXT NOT NULL DEFAULT ''"],
  [48, 'CREATE INDEX local_display ON entities(canonical_name)'],
  [48, 'CREATE TRIGGER entities_id_agent AFTER UPDATE ON entities BEGIN SELECT 1; END'],
  [48, 'DROP INDEX entities_id_agent; CREATE UNIQUE INDEX entities_id_agent ON entities(id COLLATE NOCASE, agent_id)'],
  [48, "UPDATE schema_migrations SET name='schema-baseline-v48' WHERE version=48"],
  [48, 'DELETE FROM schema_migrations WHERE version<48'],
  [48, "INSERT INTO schema_migrations VALUES (49,'entity-identities-and-name-candidates','now')"],
  [49, 'DELETE FROM schema_migrations WHERE version=49'],
  [49, 'DROP INDEX entities_id_agent; CREATE UNIQUE INDEX entities_id_agent ON entities(id COLLATE NOCASE, agent_id)'],
  [50, 'DROP INDEX entities_id_agent; CREATE UNIQUE INDEX entities_id_agent ON entities(id, agent_id COLLATE NOCASE)'],
  [50, 'DROP INDEX memory_embeddings_content_reuse'],
  [50, 'CREATE TRIGGER retrieval_revision_memory_entities_update AFTER UPDATE ON memory_entities BEGIN SELECT 1; END'],
  [51, "UPDATE schema_migrations SET name='concept-label-search-text'"],
  [51, 'DROP TRIGGER retrieval_revision_concept_names'],
]) test(`reject contradictory v${version}: ${sql}`, t => {
  const file = databasePath(t);
  const db = createDatabaseAt(file, version);
  db.exec(sql);
  assertRejectedWithoutChanges(file, db);
});

const historicalNameKey = 'UNIQUE (agent_id, kind, canonical_name)';
for (const [version, defect, change, index = 'id, agent_id'] of [
  [48, 'additional CHECK', sql => sql.replace(') STRICT', ', CHECK(length(canonical_name)>0)) STRICT')],
  [49, 'parent collation mismatch', sql => sql.replace('agent_id TEXT', 'agent_id TEXT COLLATE NOCASE'),
    'id, agent_id COLLATE BINARY'],
  [48, 'missing primary key', sql => sql.replace('id TEXT PRIMARY KEY', 'id TEXT NOT NULL')],
  [49, 'missing primary key', sql => sql.replace('id TEXT PRIMARY KEY', 'id TEXT NOT NULL')],
  [50, 'composite primary key', sql => sql.replace('id TEXT PRIMARY KEY', 'id TEXT NOT NULL')
    .replace(') STRICT', ', PRIMARY KEY (id, agent_id)) STRICT')],
  [48, 'additional unique key', sql => sql.replace(') STRICT', ', UNIQUE (agent_id, canonical_name)) STRICT')],
  [48, 'wrong unique key', sql => sql.replace(historicalNameKey, 'UNIQUE (agent_id, canonical_name)')],
  [48, 'reordered unique key', sql => sql.replace(historicalNameKey, 'UNIQUE (kind, agent_id, canonical_name)')],
]) test(`v${version} rejects incompatible entity declaration: ${defect}`, t => {
  const file = databasePath(t);
  const db = createDatabaseAt(file, version);
  const original = db.prepare("SELECT sql FROM sqlite_schema WHERE name='entities'").get().sql;
  const modified = change(original);
  assert.notEqual(modified, original);
  db.exec(`PRAGMA foreign_keys=OFF;
    BEGIN;
    DROP TABLE entities;
    ${modified};
    CREATE UNIQUE INDEX entities_id_agent ON entities(${index});
    INSERT INTO entities VALUES ('project','test','concept','北极星','["Northstar"]','{}','now','now');
    COMMIT;`);
  assertRejectedWithoutChanges(file, db);
});

for (const [version, defect, primaryKey, foreignKey] of [
  [49, 'missing foreign key', 'entity_id, name_key', ''],
  [50, 'missing cascade', 'entity_id, name_key', 'REFERENCES entities(id, agent_id)'],
  [49, 'reversed target', 'entity_id, name_key', 'REFERENCES entities(agent_id, id) ON DELETE CASCADE'],
  [50, 'wrong primary key', 'agent_id, name_key', 'REFERENCES entities(id, agent_id) ON DELETE CASCADE'],
]) test(`v${version} rejects an indexed alias table with ${defect} before writing`, t => {
  const file = databasePath(t);
  const db = createDatabaseAt(file, version);
  db.exec(`BEGIN;
    DROP TABLE entity_names;
    CREATE TABLE entity_names (
      entity_id TEXT NOT NULL, agent_id TEXT NOT NULL, kind TEXT NOT NULL, name_key TEXT NOT NULL,
      PRIMARY KEY (${primaryKey})
      ${foreignKey ? ', FOREIGN KEY (entity_id, agent_id) ' + foreignKey : ''}
    ) STRICT;
    CREATE INDEX entity_names_lookup ON entity_names(agent_id, name_key, kind, entity_id);
    COMMIT;`);
  assertRejectedWithoutChanges(file, db);
});

for (const [version, fault, failure] of [
  [49, 'aborted', "SELECT RAISE(ABORT, 'registration failed')"],
  [49, 'ignored', 'SELECT RAISE(IGNORE)'],
  [50, 'ignored', 'SELECT RAISE(IGNORE)'],
  [51, 'ignored', 'SELECT RAISE(IGNORE)'],
  [51, 'renamed', "UPDATE schema_migrations SET name='other' WHERE version=NEW.version"],
  [49, 'missing predecessor', 'DELETE FROM schema_migrations WHERE version=48'],
  [50, 'changed predecessor', "UPDATE schema_migrations SET applied_at='changed' WHERE version=49"],
  [51, 'changed timestamp', "UPDATE schema_migrations SET applied_at='changed' WHERE version=NEW.version"],
  [50, 'false next step', "INSERT INTO schema_migrations VALUES (51,'concept-label-search-text','now')"],
]) test(`v${version} registration (${fault}) rolls back schema, search data and ledger in WAL`, t => {
  const file = databasePath(t);
  const writer = createDatabaseAt(file, version - 1);
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    new MemoryRepository(writer).upsertMemory({ id: 'event', agentId: 'test', kind: 'event',
      layer: 'episodic', content: 'The project started today.' });
    const timing = fault === 'ignored' || fault === 'aborted' ? 'BEFORE' : 'AFTER';
    writer.exec(`INSERT INTO entities VALUES ('project','test','concept','北极星','["Northstar"]','{}','now','now');
      INSERT INTO memory_entities VALUES ('event','project','about','now');
      CREATE TRIGGER fail_registration ${timing} INSERT ON schema_migrations WHEN NEW.version=${version}
        BEGIN ${failure}; END;`);
    const snapshot = () => ({
      ledger: ledger(writer),
      catalog: writer.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all(),
      entities: writer.prepare('SELECT * FROM entities').all(),
      fts: writer.prepare('SELECT rowid, * FROM memory_fts').all(),
      lexical: writer.prepare('SELECT * FROM memory_fts_rows').all(),
    });
    const before = snapshot();
    assert.ok(fs.statSync(file + '-wal').size > 32);
    assert.throws(() => openMemoryDatabase(file).close(),
      fault === 'aborted' ? /registration failed/u : { code: 'MEMORY_SCHEMA_UNRECOGNIZED' });
    assert.deepEqual(snapshot(), before);
    writer.exec('DROP TRIGGER fail_registration');
  } finally { writer.close(); }
  const retry = openMemoryDatabase(file);
  let complete;
  try {
    complete = ledger(retry);
    assert.equal(complete.length, SCHEMA_VERSION);
    if (version === 49) assert.equal(retry.prepare("SELECT entity_id FROM entity_names WHERE name_key='northstar'").get().entity_id, 'project');
    assert.deepEqual(new MemoryRepository(retry).search('test', 'Northstar').map(row => row.id), ['event']);
  } finally { retry.close(); }
  const reopened = openMemoryDatabase(file);
  try { assert.deepEqual(ledger(reopened), complete); } finally { reopened.close(); }
});

test('a recognized v47 is rejected before either open mode writes to the database', t => {
  const file = databasePath(t);
  const old = createDatabaseAt(file, 47);
  old.close();
  const before = files(file);
  for (const readOnly of [false, true]) {
    assert.throws(() => openMemoryDatabase(file, { readOnly }), {
      code: 'MEMORY_SCHEMA_TOO_OLD', found: 47, minSupported: 48, expected: SCHEMA_VERSION,
      message: /Close programs.*back up the entire directory.*official historical.*copy to v48/u,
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

test('writable open recovers valid v51 and current databases with a hot rollback journal', t => {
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

test('v47 and future databases with a hot rollback journal are rejected without altering source files', t => {
  const spill = 'x'.repeat(20_000);
  const source47 = databasePath(t);
  const old = createDatabaseAt(source47, 47);
  old.close();
  const crashed47 = databasePath(t);
  createHotJournalSnapshot(source47, crashed47, writer => {
    writer.prepare("INSERT INTO memory_meta (key, value) VALUES ('uncommitted-spill', ?)").run(spill);
    writer.exec("INSERT INTO schema_migrations VALUES (48, 'uncommitted-upgrade', '2026-12-09T00:00:00Z')");
  });
  // Read-only source attributes must not break isolated temp-copy rollback or cleanup.
  for (const suffix of ['', '-journal']) fs.chmodSync(crashed47 + suffix, 0o444);
  try {
    const before47 = files(crashed47);
    for (const readOnly of [false, true]) {
      assert.throws(() => openMemoryDatabase(crashed47, { readOnly }), {
        code: 'MEMORY_SCHEMA_TOO_OLD', found: 47, minSupported: 48, expected: SCHEMA_VERSION,
      });
      assert.deepEqual(files(crashed47), before47);
    }
  } finally {
    for (const suffix of ['', '-journal']) fs.chmodSync(crashed47 + suffix, 0o600);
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
      code: 'MEMORY_SCHEMA_TOO_NEW', found: SCHEMA_VERSION + 1, minSupported: 48, expected: SCHEMA_VERSION,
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
