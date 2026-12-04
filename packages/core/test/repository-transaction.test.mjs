import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Worker } from 'node:worker_threads';

import { beginEventSourceCleanup, getEventSourceCleanup, openMemoryDatabase, MemoryRepository, SCHEMA_VERSION,
  STRUCTURE_ASSOCIATION_PROVENANCE, listPersonFacts, prepareMemoryEmbeddingDocument,
  searchPersonLexical, withRepositoryWriteGuard } from '../src/index.mjs';
import { sqliteFilePath } from '../src/database.mjs';
import { withEventSourceExecution } from '../src/event-source-execution.mjs';
import { advanceEventSourceEpoch } from '../src/event-source-state.mjs';
import { linkPersonObservation } from './person-evidence-fixture.mjs';

const agentId = 'transaction-agent';
const batchId = 'transaction-batch';
const writeMemory = (repo, id, content = id) => repo.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content });
const writeDecision = (repo, candidateIndex) => repo.recordIngestionDecision({
  agentId, batchId, candidateIndex, decision: 'reject', resultStatus: 'rejected',
});
const decisions = db => db.prepare('SELECT candidate_index FROM memory_ingestion_decisions WHERE batch_id=? ORDER BY candidate_index')
  .all(batchId).map(row => row.candidate_index);

function openInMemory(t) {
  const db = openMemoryDatabase();
  t.after(() => db.close());
  return db;
}

const withoutGetter = db => ({ exec: db.exec.bind(db), prepare: db.prepare.bind(db) });

function failDecision(db, action) {
  db.exec(`CREATE TRIGGER fail_decision BEFORE INSERT ON memory_ingestion_decisions
    WHEN NEW.batch_id='${batchId}' AND NEW.candidate_index=1 BEGIN
      SELECT RAISE(${action}, 'f05-local-${action.toLowerCase()}');
    END;`);
}

for (const legacy of [false, true]) {
  const connection = legacy ? 'exec/prepare adapter without isTransaction' : 'native connection';
  for (const action of ['ROLLBACK', 'ABORT']) test(`inner callback catches RAISE(${action}) on a ${connection}`, t => {
    const db = openInMemory(t);
    const repo = new MemoryRepository(legacy ? withoutGetter(db) : db);
    failDecision(db, action);
    const rolledBack = action === 'ROLLBACK';
    let root, second, childError, outerError, activeAfterFailure;
    try {
      repo.transaction(() => {
        writeDecision(repo, 0);
        assert.deepEqual(decisions(db), [0]);
        try {
          repo.transaction(() => {
            try { writeDecision(repo, 1); } catch (error) { root = error; }
            activeAfterFailure = db.isTransaction;
            try { writeDecision(repo, 2); } catch (error) { second = error; }
          });
        } catch (error) { childError = error; }
      });
    } catch (error) { outerError = error; }
    assert.equal(root?.code, 'ERR_SQLITE_ERROR');
    assert.equal(root.message, `f05-local-${action.toLowerCase()}`);
    if (typeof db.isTransaction === 'boolean') assert.equal(activeAfterFailure, !rolledBack);
    for (const error of [second, childError, outerError]) assert.equal(error, rolledBack ? root : undefined);
    const beforeRetry = rolledBack ? [] : [0, 2];
    assert.deepEqual(decisions(db), beforeRetry);
    writeDecision(repo, 3);
    assert.deepEqual(decisions(db), [...beforeRetry, 3]);
    t.diagnostic(`root=${root.code}/${root.errcode} ${root.message}; write 2=${second ? 'rejected at write' : 'accepted'}; rows before/after retry=${JSON.stringify([beforeRetry, decisions(db)])}`);
  });

  test(`native BEGIN and BEGIN IMMEDIATE retain ownership with a ${connection}`, t => {
    const db = openInMemory(t);
    const newRepository = () => new MemoryRepository(legacy ? withoutGetter(db) : db);
    for (const [begin, finish] of [['BEGIN', 'ROLLBACK'], ['BEGIN IMMEDIATE', 'COMMIT']]) {
      db.exec(begin);
      const repo = newRepository();
      repo.transaction(() => writeMemory(repo, finish, `${finish} calendar marker`));
      assert.equal(repo.getMemory(finish).content, `${finish} calendar marker`);
      db.exec(finish);
      const ids = repo.search(agentId, finish, { indexedOnly: true, idsOnly: true });
      assert.deepEqual(ids, finish === 'COMMIT' ? [finish] : []);
      assert.equal(Boolean(repo.getMemory(finish)), finish === 'COMMIT');
    }
    const repo = newRepository();
    writeMemory(repo, 'independent');
    db.exec('BEGIN; ROLLBACK');
    assert.equal(repo.getMemory('independent').id, 'independent');
  });

  for (const nested of [true, false]) test(`repositories share connection auto-rollback after a ${nested ? 'nested transaction' : 'direct write'} on ${connection}`, t => {
    const db = openInMemory(t);
    const adapter = legacy ? withoutGetter(db) : db;
    const outer = new MemoryRepository(adapter);
    const other = new MemoryRepository(adapter);
    failDecision(db, 'ROLLBACK');
    let root, second, outerError;
    try {
      outer.transaction(() => {
        writeDecision(outer, 0);
        assert.deepEqual(decisions(db), [0]);
        try {
          if (nested) other.transaction(() => writeDecision(other, 1));
          else writeDecision(other, 1);
        } catch (error) { root = error; }
        try { writeDecision(outer, 2); } catch (error) { second = error; }
      });
    } catch (error) { outerError = error; }
    assert.equal(root?.code, 'ERR_SQLITE_ERROR');
    assert.equal(root.message, 'f05-local-rollback');
    assert.deepEqual(decisions(db), []);
    assert.equal(second, root);
    assert.equal(outerError, root);
    writeDecision(outer, 3);
    assert.deepEqual(decisions(db), [3]);
    t.diagnostic(`root=${root.code}/${root.errcode}; write 2 rejected at write; rows before/after retry=[]/[3]`);
  });
}

for (const method of ['exec', 'run', 'get', 'all', 'iterate.next', 'iterate.toArray']) test(`write via ${method} invalidates the transaction at execution`, t => {
  const db = openInMemory(t);
  if (method.startsWith('iterate.')) {
    const statement = db.prepare('SELECT 1');
    if (typeof statement.iterate !== 'function') return t.skip('SQLite statement iteration unavailable');
    if (method === 'iterate.toArray' && typeof statement.iterate().toArray !== 'function') {
      return t.skip('Iterator.toArray unavailable');
    }
  }
  const repo = new MemoryRepository(db);
  db.exec("CREATE TEMP TABLE write_probe (value TEXT UNIQUE ON CONFLICT ROLLBACK); INSERT INTO write_probe VALUES ('seed');");
  const sql = "INSERT INTO write_probe VALUES ('seed') RETURNING value";
  let original, nextError;
  assert.throws(() => repo.transaction(() => writeDecision(repo, 0), { rollbackWhen: () => {
    try {
      if (method === 'exec') repo.database.exec(sql);
      else {
        const statement = repo.database.prepare(sql);
        if (method.startsWith('iterate.')) statement.iterate()[method.split('.')[1]]();
        else statement[method]();
      }
    } catch (error) { original = error; }
    try { writeDecision(repo, 2); } catch (error) { nextError = error; }
    return true;
  } }), error => error === original && error.code === 'ERR_SQLITE_ERROR' && error.errcode === 2067);
  assert.equal(nextError, original);
  assert.deepEqual(decisions(db), []);
  writeDecision(repo, 3);
  assert.deepEqual(decisions(db), [3]);
});

function personMemory(repo, name) {
  const person = repo.ensureActorEntity({ agentId, actorRole: 'user', actorKey: name, displayName: name }).entity;
  return writeMemory(repo, name, { text: 'Person purchased film', personSpans: [
    { entity_id: person.id, start_utf16: 0, end_utf16: 6 },
  ] });
}
const personMatches = (repo, name) => searchPersonLexical(repo, agentId, name).map(row => row.memoryId);

test('constraint auto-rollback restores epoch and projection buffer before the same instance writes again', t => {
  const db = openInMemory(t);
  const repo = new MemoryRepository(db);
  db.exec('CREATE TEMP TABLE rollback_probe (key TEXT UNIQUE ON CONFLICT ROLLBACK); INSERT INTO rollback_probe VALUES (\'same\');');
  const epoch = () => Number(db.prepare("SELECT value FROM memory_meta WHERE key='event-source-epoch'").get()?.value ?? 0);
  const before = epoch();
  let advanced;
  assert.throws(() => repo.transaction(() => {
    advanceEventSourceEpoch(repo);
    advanced = epoch();
    personMemory(repo, 'Rolanda');
    assert.ok(repo.getMemory('Rolanda'));
    assert.deepEqual(personMatches(repo, 'Rolanda'), []);
    db.prepare("INSERT INTO rollback_probe VALUES ('same')").run();
  }), { code: 'ERR_SQLITE_ERROR', errcode: 2067, message: /UNIQUE constraint failed: rollback_probe.key/ });
  assert.equal(advanced, before + 1);
  assert.equal(epoch(), before);
  assert.equal(repo.getMemory('Rolanda'), null);
  assert.deepEqual(personMatches(repo, 'Rolanda'), []);
  const source = repo.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'after-rollback', content: 'recovered' });
  assert.equal(source.content, 'recovered');
  t.diagnostic(`epoch before/during/after=${before}/${advanced}/${epoch()}; no Rolanda memory or person index; same-instance source=${source.content}`);
});

for (const rollback of ['automatic', 'conditional']) test(`released child cleanups restore their repository epoch after ${rollback} outer rollback`, t => {
  const db = openInMemory(t);
  const outer = new MemoryRepository(db);
  const child = new MemoryRepository(db);
  const epoch = () => Number(db.prepare("SELECT value FROM memory_meta WHERE key='event-source-epoch'").get()?.value ?? 0);
  const scope = { agentId, owner: 'transaction-owner', eventUpperBound: 0, clears: [] };
  const cleanup = (repo, id) => beginEventSourceCleanup(repo, { agentId, id, scope });
  failDecision(db, 'ROLLBACK');
  assert.equal(epoch(), 0);
  const change = () => {
    assert.equal(cleanup(child, 'child-first').phase, 'fenced');
    assert.equal(epoch(), 1);
    if (rollback === 'automatic') writeDecision(child, 1);
    // The later release must not replace the parent's earlier checkpoint.
    assert.equal(cleanup(child, 'child-second').phase, 'fenced');
    assert.equal(epoch(), 2);
    return 'declined';
  };
  if (rollback === 'automatic') {
    assert.throws(() => outer.transaction(change), { code: 'ERR_SQLITE_ERROR', errcode: 1811, message: 'f05-local-rollback' });
  } else {
    assert.equal(outer.transaction(change, { rollbackWhen: result => result === 'declined' }), 'declined');
  }
  assert.equal(epoch(), 0);
  assert.equal(getEventSourceCleanup(child, agentId, 'child-first'), null);
  assert.equal(getEventSourceCleanup(child, agentId, 'child-second'), null);
  assert.deepEqual(decisions(db), []);
  // Retry without re-creating or refreshing the child repository.
  writeDecision(child, 2);
  assert.deepEqual(decisions(db), [2]);
  assert.equal(cleanup(outer, 'committed-later').phase, 'fenced');
  assert.equal(epoch(), 1);
  assert.throws(() => writeDecision(child, 3), { code: 'EVENT_SOURCE_EPOCH_CHANGED' });
  assert.deepEqual(decisions(db), [2]);
  t.diagnostic('outer rollback restored epoch=0; child retry wrote 2; committed epoch=1 fenced write 3');
});

test('only committed savepoints contribute deferred person projections', t => {
  const db = openInMemory(t);
  const repo = new MemoryRepository(db);
  personMemory(repo, 'Innerlyn');
  assert.deepEqual(personMatches(repo, 'Innerlyn'), ['Innerlyn']);
  db.exec("DELETE FROM memory_fts_people WHERE memory_id='Innerlyn'; DELETE FROM memory_fts_people_terms WHERE memory_id='Innerlyn';");
  assert.deepEqual(personMatches(repo, 'Innerlyn'), []);
  const original = new Error('decline inner write');
  repo.transaction(() => {
    personMemory(repo, 'Outerlee');
    const value = 'Outerevidence';
    const content = `My name is ${value}.`;
    const source = repo.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'name-evidence', content });
    const report = repo.upsertMemory({ id: 'outer-name', agentId, kind: 'fact', layer: 'semantic', stateFamily: 'identity',
      statePhase: 'active', representationLayer: 'reported', temporalState: 'current', subjectRole: 'user', subjectKey: 'Outerlee',
      canonicalKey: 'outer-name', content, metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: value } } },
    });
    linkPersonObservation(repo, report, source, { value });
    assert.throws(() => repo.transaction(() => {
      writeDecision(repo, 0);
      repo.queuePersonProjection({ searchId: 'Innerlyn' });
      throw original;
    }), error => error === original);
    assert.equal(repo.transaction(() => {
      writeDecision(repo, 1);
      repo.queuePersonProjection({ searchId: 'Innerlyn' });
      return 'needs-correction';
    }, { rollbackWhen: result => result === 'needs-correction' }), 'needs-correction');
    writeDecision(repo, 2);
    assert.deepEqual(personMatches(repo, 'Outerevidence'), []);
    assert.deepEqual(listPersonFacts(repo, agentId, { name: 'Outerevidence' }), []);
  });
  assert.deepEqual(decisions(db), [2]);
  assert.ok(personMatches(repo, 'Outerevidence').includes('Outerlee'));
  assert.equal(listPersonFacts(repo, agentId, { name: 'Outerevidence' })[0]?.source_memory_id, 'outer-name');
  assert.deepEqual(personMatches(repo, 'Innerlyn'), []);
  assert.throws(() => repo.transaction(() => {
    repo.transaction(() => personMemory(repo, 'Undoable'));
    throw original;
  }), error => error === original);
  assert.equal(repo.getMemory('Undoable'), null);
  assert.deepEqual(personMatches(repo, 'Undoable'), []);
  t.diagnostic('only the committed outer person projection became searchable; the withdrawn child did not rebuild its existing target');
});

for (const handling of ['propagate', 'catch and return', 'catch and try again']) test(`auto-rollback with outer handling: ${handling}`, t => {
  const db = openInMemory(t);
  const repo = new MemoryRepository(db);
  failDecision(db, 'ROLLBACK');
  let original, transactionRetry, decisionRetry;
  assert.throws(() => repo.transaction(() => {
    personMemory(repo, 'Pendingperson');
    try {
      repo.transaction(() => writeDecision(repo, 1));
    } catch (error) {
      original = error;
      if (handling === 'propagate') throw error;
      if (handling === 'catch and try again') {
        try { writeMemory(repo, 'too-late'); } catch (error) { transactionRetry = error; }
        try { writeDecision(repo, 2); } catch (error) { decisionRetry = error; }
      }
    }
  }), error => error === original && error.message === 'f05-local-rollback');
  if (handling === 'catch and try again') {
    assert.equal(transactionRetry, original);
    assert.equal(decisionRetry, original);
  }
  assert.deepEqual(decisions(db), []);
  assert.equal(repo.getMemory('Pendingperson'), null);
  assert.equal(repo.getMemory('too-late'), null);
  assert.deepEqual(personMatches(repo, 'Pendingperson'), []);
  assert.equal(writeMemory(repo, 'recovered').id, 'recovered');
});

test('a failed local cleanup blocks the parent without replacing its root error', t => {
  const db = openInMemory(t);
  const adapter = withoutGetter(db);
  const cleanupError = new Error('injected savepoint cleanup failure');
  adapter.exec = sql => {
    if (sql.startsWith('ROLLBACK TO')) throw cleanupError;
    db.exec(sql);
  };
  const repo = new MemoryRepository(adapter);
  const root = new Error('child error');
  assert.throws(() => repo.transaction(() => {
    assert.throws(() => repo.transaction(() => {
      writeDecision(repo, 0);
      throw root;
    }), error => error === root);
    assert.throws(() => writeDecision(repo, 2), error => error === root);
  }), error => error === root && error.rollbackError === cleanupError);
  assert.ok(!Object.keys(root).includes('rollbackError'));
  assert.deepEqual(decisions(db), []);
  writeDecision(repo, 3);
  assert.deepEqual(decisions(db), [3]);
});

test('rollback does not refresh away an epoch fence; lease and cancellation still prevent writes', async t => {
  const db = openInMemory(t);
  const stale = new MemoryRepository(db);
  const current = new MemoryRepository(db);
  current.transaction(() => advanceEventSourceEpoch(current));
  for (const candidateIndex of [0, 1]) {
    assert.throws(() => stale.transaction(() => writeDecision(stale, candidateIndex)), { code: 'EVENT_SOURCE_EPOCH_CHANGED' });
  }
  const leaseLost = new Error('lease lost');
  let ownsLease = true;
  await assert.rejects(withRepositoryWriteGuard(current, () => { if (!ownsLease) throw leaseLost; }, () => current.transaction(() => {
    writeDecision(current, 0);
    ownsLease = false;
    writeDecision(current, 1);
  })), error => error === leaseLost);
  const controller = new AbortController();
  const cancelled = new Error('source execution cancelled');
  assert.throws(() => withEventSourceExecution(current, () => current.transaction(() => {
    writeDecision(current, 0);
    controller.abort(cancelled);
    writeDecision(current, 1);
  }), { signal: controller.signal }), error => error === cancelled);
  assert.deepEqual(decisions(db), []);
});

function filePath(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-transaction-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  return path.join(root, 'memory.db');
}

test('migration reporting retains SQLite auto-rollback diagnostics', t => {
  const file = filePath(t);
  const db = new DatabaseSync(sqliteFilePath(file));
  try {
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT;
      CREATE TRIGGER fail_registration BEFORE INSERT ON schema_migrations
      BEGIN SELECT RAISE(ROLLBACK, 'migration registration failed'); END;`);
  } finally {
    db.close();
  }
  assert.throws(() => openMemoryDatabase(file), { code: 'ERR_SQLITE_ERROR', message: 'migration registration failed' });
  const raw = new DatabaseSync(sqliteFilePath(file));
  try {
    assert.deepEqual(raw.prepare('SELECT version FROM schema_migrations').all(), []);
    assert.equal(raw.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_nodes'").get(), undefined);
    raw.exec('DROP TRIGGER fail_registration');
  } finally {
    raw.close();
  }
  const upgraded = openMemoryDatabase(file);
  try {
    assert.equal(upgraded.prepare('SELECT max(version) AS version FROM schema_migrations').get().version, SCHEMA_VERSION);
    assert.equal(upgraded.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    upgraded.close();
  }
});

async function withWalWriter(file, { marker, hold, transition, reportedIdentity }, callback) {
  const state = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(`
    const assert = require('node:assert/strict');
    const { DatabaseSync } = require('node:sqlite');
    const { workerData: { file, state, marker, hold, transition, reportedIdentity, core, personEvidence } } = require('node:worker_threads');
    (async () => {
      const db = new DatabaseSync(file);
      try {
        db.exec('BEGIN IMMEDIATE');
        db.prepare('UPDATE contender SET marker=?').run(marker);
        if (transition) {
          const { MemoryRepository, prepareMemoryEmbeddingDocument, STRUCTURE_ASSOCIATION_PROVENANCE } = await import(core);
          const { agentId, id, neighbor, model, kind } = transition;
          const repo = new MemoryRepository(db);
          repo.upsertMemory({ id, agentId, kind, layer: kind === 'utterance' ? 'evidence' : 'episodic',
            content: 'Context committed by the lock holder' });
          if (kind === 'utterance') {
            const { contentHash, retrievalContext } = prepareMemoryEmbeddingDocument(repo, repo.getMemory(neighbor));
            assert.ok(retrievalContext.sourceMemoryIds.includes(id));
            repo.upsertEmbedding({ memoryId: neighbor, model, vector: [1, 0], contentHash, sourceMemoryIds: retrievalContext.sourceMemoryIds });
            assert.equal(repo.listEmbeddings(agentId, model)[0].content_hash, contentHash);
            db.prepare('UPDATE contender SET neighbor_hash=?').run(contentHash);
          } else {
            const edge = repo.upsertEdge({ agentId, fromMemoryId: id, toMemoryId: neighbor, relation: 'associated_with',
              weight: 1, provenance: STRUCTURE_ASSOCIATION_PROVENANCE });
            assert.equal(edge.weight, 1);
          }
        }
        if (reportedIdentity) {
          const { MemoryRepository, listPersonFacts } = await import(core);
          const { linkPersonObservation } = await import(personEvidence);
          const { identity, name } = reportedIdentity;
          const repo = new MemoryRepository(db);
          repo.transaction(() => {
            const content = 'My name is ' + name + '.';
            const report = repo.upsertMemory({ ...identity, content, representationLayer: 'reported',
              metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: name } } } });
            const source = repo.upsertSource({ agentId: identity.agentId, sourceKind: 'conversation',
              externalId: identity.id, content });
            linkPersonObservation(repo, report, source, { value: name });
          });
          assert.deepEqual(listPersonFacts(repo, identity.agentId, { name }).map(fact => fact.source_memory_id), [identity.id]);
        }
        Atomics.store(state, 0, 1);
        Atomics.notify(state, 0);
        if (Atomics.wait(state, 1, 0, 5000) === 'timed-out') throw new Error('Writer never received start');
        Atomics.wait(state, 2, 0, hold);
        db.exec('COMMIT');
      } finally {
        db.close();
      }
    })().catch(error => { process.nextTick(() => { throw error; }); });
  `, { eval: true, workerData: { file: sqliteFilePath(file), state, marker, hold, transition,
    reportedIdentity, core: new URL('../src/index.mjs', import.meta.url).href,
    personEvidence: new URL('./person-evidence-fixture.mjs', import.meta.url).href } });
  const exit = once(worker, 'exit');
  try {
    assert.notEqual(Atomics.wait(state, 0, 0, 5000), 'timed-out', 'writer acquired the WAL lock');
    Atomics.store(state, 1, 1);
    Atomics.notify(state, 1);
    callback();
  } finally {
    Atomics.store(state, 1, 1);
    Atomics.notify(state, 1);
    Atomics.store(state, 2, 1);
    Atomics.notify(state, 2);
    assert.deepEqual(await exit, [0]);
  }
}

test('independent writes wait for the WAL writer before reading; timeout never enters the callback', { timeout: 20_000 }, async t => {
  const file = filePath(t);
  const db = openMemoryDatabase(file, { timeout: 2000 });
  try {
    const repo = new MemoryRepository(db);
    db.exec("CREATE TABLE contender (marker TEXT, neighbor_hash TEXT); INSERT INTO contender (marker) VALUES ('initial');");
    const marker = () => db.prepare('SELECT marker FROM contender').get().marker;
    const journal = db.prepare('PRAGMA journal_mode').get().journal_mode;
    const timeout = () => db.prepare('PRAGMA busy_timeout').get().timeout;
    assert.equal(journal, 'wal');
    assert.equal(timeout(), 2000);
    const id = 'waited', neighbor = 'adjacent', model = 'wal-fixture';
    writeMemory(repo, id);
    repo.upsertMemory({ id: neighbor, agentId, kind: 'utterance', layer: 'evidence', content: 'The adjacent utterance' });
    repo.upsertEdge({ agentId, fromMemoryId: id, toMemoryId: neighbor, relation: 'followed_by',
      direction: 'directed', weight: 1, confidence: 1 });
    await withWalWriter(file, { marker: 'first', hold: 150, transition: { id, agentId, neighbor, model, kind: 'utterance' } }, () => {
      assert.equal(repo.getMemory(id).kind, 'event');
      const start = performance.now();
      let outcome;
      try {
        outcome = writeMemory(repo, id).id;
      } catch (error) {
        outcome = `${error.code}/${error.errcode}: ${error.message}`;
        throw error;
      } finally {
        t.diagnostic(`journal=${journal}, busy_timeout=${timeout()}, upsert result=${outcome} in ${Math.round(performance.now() - start)} ms`);
      }
      assert.equal(outcome, id);
    });
    assert.equal(marker(), 'first');
    assert.equal(repo.getMemory(id).kind, 'event');
    const priorHash = db.prepare('SELECT neighbor_hash FROM contender').get().neighbor_hash;
    const currentHash = prepareMemoryEmbeddingDocument(repo, repo.getMemory(neighbor)).contentHash;
    assert.ok(priorHash);
    assert.notEqual(currentHash, priorHash);
    const vectors = repo.listEmbeddings(agentId, model);
    t.diagnostic(`adjacent utterance hash changed=${currentHash !== priorHash}; persisted vector hashes=${JSON.stringify(vectors.map(row => row.content_hash))}`);
    assert.deepEqual(vectors, []);

    const archiveId = 'archive-after-wait', related = 'related-episode';
    writeMemory(repo, archiveId);
    repo.upsertMemory({ id: related, agentId, kind: 'episode', layer: 'episodic', content: 'Related structure' });
    await withWalWriter(file, { marker: 'structure', hold: 150, transition: {
      id: archiveId, agentId, neighbor: related, kind: 'episode',
    } }, () => {
      assert.equal(repo.getMemory(archiveId).kind, 'event');
      assert.equal(repo.updateMemoryStatus(archiveId, 'archived').status, 'archived');
    });
    assert.equal(marker(), 'structure');
    assert.equal(repo.getMemory(archiveId).kind, 'episode');
    assert.equal(repo.getMemory(archiveId).status, 'archived');
    const association = db.prepare(`SELECT weight FROM memory_edges
      WHERE agent_id=? AND from_memory_id=? AND to_memory_id=? AND provenance=?`)
      .get(agentId, archiveId, related, STRUCTURE_ASSOCIATION_PROVENANCE);
    t.diagnostic(`archived episode structure association weight=${association?.weight}`);
    assert.equal(association?.weight, 0);

    const name = 'Trace';
    const identity = { id: 'identity-after-wait', agentId, kind: 'fact', layer: 'semantic', stateFamily: 'identity',
      statePhase: 'active', temporalState: 'current', subjectRole: 'user', subjectKey: 'metadata-owner', canonicalKey: 'name',
    };
    repo.ensureActorEntity({ agentId, actorRole: identity.subjectRole, actorKey: identity.subjectKey, displayName: 'Metadata owner' });
    repo.upsertMemory({ ...identity, representationLayer: 'inferred', content: 'The name is unknown' });
    await withWalWriter(file, { marker: 'identity', hold: 150, reportedIdentity: { identity, name } }, () => {
      assert.equal(repo.getMemory(identity.id).representation_layer, 'inferred');
      const replacement = { note: 'Replace the reported name metadata' };
      const updated = repo.updateMemoryMetadata({ agentId, memoryId: identity.id, metadata: replacement });
      const namedIds = listPersonFacts(repo, agentId, { name }).map(fact => fact.source_memory_id);
      const [mutation] = repo.getMemoryDetail(agentId, identity.id).mutations;
      t.diagnostic(`metadata write: name index hits=${JSON.stringify(namedIds)}; history before=${mutation?.before.representation_layer}`);
      assert.deepEqual(updated.metadata, replacement);
      assert.ok(!namedIds.includes(identity.id));
      assert.equal(mutation?.before.representation_layer, 'reported');
      assert.equal(mutation.before.metadata.reportedStateDraft.identityClaim.valueText, name);
      assert.deepEqual(mutation.after.metadata, replacement);
    });
    assert.equal(marker(), 'identity');

    await withWalWriter(file, { marker: 'second', hold: 150 }, () => {
      const visible = repo.transaction(marker, { savepoint: true });
      assert.equal(visible, 'second');
      t.diagnostic(`first callback read saw committed marker=${visible}`);
    });

    db.exec('PRAGMA busy_timeout = 80');
    let entered = false;
    const busy = { code: 'ERR_SQLITE_ERROR', errcode: 5, message: 'database is locked' };
    await withWalWriter(file, { marker: 'third', hold: 5000 }, () => {
      const start = performance.now();
      assert.throws(() => writeMemory(repo, 'timed-out'), busy);
      assert.throws(() => repo.transaction(() => { entered = true; }, { savepoint: true }), busy);
      assert.equal(entered, false);
      assert.equal(repo.getMemory('timed-out'), null);
      assert.equal(marker(), 'second');
      t.diagnostic(`busy_timeout=${timeout()}, SQLite code=${busy.errcode}, entered=${entered}, two attempts=${Math.round(performance.now() - start)} ms`);
    });
    assert.equal(marker(), 'third');
    assert.equal(writeMemory(repo, 'timed-out').id, 'timed-out');
  } finally {
    db.close();
  }
});
