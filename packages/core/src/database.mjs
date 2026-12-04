import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { MemoryRepository } from "./repository.mjs";
import { MIGRATIONS, MIN_SUPPORTED_SCHEMA_VERSION, SCHEMA_VERSION } from "./schema.mjs";
import { ensureMemorySearchTables, searchTablesReady } from './search-database.mjs';
import { CREATE_REPORTED_COUNTERPART_INDEX, PERSON_FACT_AFFIRMATION_KEY, REPORTED_COUNTERPART_INDEX } from './person-storage.mjs';
import { attachRollbackError, rollbackSqliteBoundary } from './sqlite-transaction.mjs';

const baseline = new URL('./schema-baseline-v51.sql', import.meta.url);
const baselineName = 'schema-baseline-v51';
const retryWait = new Int32Array(new SharedArrayBuffer(4));

function waitForDatabase(deadline) {
  const remaining = deadline - performance.now();
  if (!(remaining > 0)) return false;
  Atomics.wait(retryWait, 0, 0, Math.min(remaining, 10));
  return true;
}

function enableWal(database, timeout) {
  const deadline = performance.now() + timeout;
  for (;;) {
    try {
      database.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (error) {
      // Simultaneous first opens can contend during the rollback-to-WAL
      // transition before SQLite's busy handler gets a chance to wait.
      if ((error.errcode & 255) !== 5 || !waitForDatabase(deadline)) throw error;
    }
  }
}

function schemaError(code, message, found) {
  return Object.assign(new Error(message), {
    code, found, minSupported: MIN_SUPPORTED_SCHEMA_VERSION, expected: SCHEMA_VERSION,
  });
}

function unrecognized(found = null) {
  return schemaError('MEMORY_SCHEMA_UNRECOGNIZED',
    'Unrecognized or incomplete Memory schema. Keep the database directory and restore a verified backup.', found);
}

function schemaVersion(database) {
  const objects = new Map(database.prepare("SELECT name, type FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'")
    .all().map(row => [row.name, row.type]));
  if (!objects.size) return 0;
  const has = (type, ...names) => names.every(name => objects.get(name) === type);
  const columnsMatch = (expected, table, ...names) => {
    const existing = new Set(database.prepare('SELECT name FROM pragma_table_xinfo(?)').all(table).map(row => row.name));
    return names.every(name => existing.has(name) === expected);
  };
  if (!has('table', 'schema_migrations')
    || !database.prepare("SELECT strict FROM pragma_table_list WHERE schema='main' AND name='schema_migrations'").get()?.strict
    || database.prepare("SELECT name, type, pk, [notnull], hidden FROM pragma_table_xinfo('schema_migrations') ORDER BY cid")
      .all().map(row => [row.name, row.type, row.pk, row.notnull, row.hidden].join(':')).join(',')
      !== 'version:INTEGER:1:0:0,name:TEXT:0:1:0,applied_at:TEXT:0:1:0') throw unrecognized();
  const rows = database.prepare('SELECT CAST(version AS TEXT) AS version, name, applied_at FROM schema_migrations ORDER BY schema_migrations.version').all();
  if (!rows.length && objects.size === 1) return 0;
  const first = Number(rows[0]?.version);
  const found = rows.length ? Number(rows.at(-1).version) : null;
  if ((first !== 1 && first !== MIN_SUPPORTED_SCHEMA_VERSION)
    || rows.some((row, index) => Number(row.version) !== first + index || !row.name.trim() || !row.applied_at.trim())
    || !has('table', 'memory_meta', 'memory_nodes', 'source_records')) throw unrecognized(found);
  if (found > SCHEMA_VERSION) throw schemaError('MEMORY_SCHEMA_TOO_NEW',
    `Memory schema v${found} is newer than v${SCHEMA_VERSION}. Open it with a compatible newer Memory engine.`, found);
  const conceptRevision = has('trigger', 'retrieval_revision_concept_names');
  if (found < MIN_SUPPORTED_SCHEMA_VERSION) {
    if (conceptRevision) throw unrecognized(found);
    throw schemaError('MEMORY_SCHEMA_TOO_OLD',
      `Memory schema v${found} is below v${MIN_SUPPORTED_SCHEMA_VERSION}. Close programs using the database and back up the entire directory (including any -wal/-shm files). Use an official historical Memory engine that supports v${found} to upgrade a copy to v${MIN_SUPPORTED_SCHEMA_VERSION}, then open that copy with the current version.`, found);
  }

  const landmarks = [
    [52, 'index', 'memory_state_analysis_request_leases'],
    [66, 'table', 'association_graph_changes'],
    [67, 'table', 'memory_person_spans', 'person_fact_index'],
    [68, 'index', 'source_records_active_input_event'],
    [73, 'index', 'memory_nodes_utterance_time', 'memory_nodes_episode_end',
      'memory_nodes_calendar_range_end', 'memory_nodes_legacy_goal_date'],
  ];
  if ((first === MIN_SUPPORTED_SCHEMA_VERSION && rows[0].name !== baselineName)
    || MIGRATIONS.some(migration => migration.version <= found && rows[migration.version - first].name !== migration.name)
    || !conceptRevision
    || !has('table', 'entities', 'entity_names', 'memory_fts_rows', 'memory_embeddings', 'memory_edges', 'memory_sources',
      'memory_maintenance_tasks', 'memory_state_analysis_requests', 'memory_relation_proposals', 'memory_reported_state_proposals')
    || landmarks.some(([version, type, ...names]) => names.some(name => objects.get(name) !== (found >= version ? type : undefined)))
    || ['import_runs', 'memory_subject_attribution_proposals', 'memory_subject_attribution_proposal_evidence']
      .some(name => has('table', name) !== (found < 62))
    || !columnsMatch(found >= 52, 'memory_state_analysis_requests', 'lease_owner', 'lease_expires_at')
    || !columnsMatch(found >= 66, 'memory_embeddings', 'cache_revision')) throw unrecognized(found);
  return found;
}

function migrationTransaction(database, apply, foreignKeysOff = false) {
  if (foreignKeysOff) database.exec('PRAGMA foreign_keys = OFF');
  try {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = apply();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        rollbackSqliteBoundary(database);
      } catch (rollbackError) {
        attachRollbackError(error, rollbackError);
      }
      throw error;
    }
  } finally {
    if (foreignKeysOff) database.exec('PRAGMA foreign_keys = ON');
  }
}

function registerMigration(database, version, name) {
  database.prepare('INSERT INTO schema_migrations (version,name,applied_at) VALUES (?,?,?)')
    .run(version, name, new Date().toISOString());
}

function applyMigrations(database, previousVersion) {
  const version = previousVersion || migrationTransaction(database, () => {
    const concurrentVersion = schemaVersion(database);
    if (concurrentVersion) return concurrentVersion;
    database.exec(fs.readFileSync(baseline, 'utf8'));
    registerMigration(database, MIN_SUPPORTED_SCHEMA_VERSION, baselineName);
    return MIN_SUPPORTED_SCHEMA_VERSION;
  });
  for (const migration of MIGRATIONS) {
    if (migration.version <= version) continue;
    migrationTransaction(database, () => {
      if (database.prepare('SELECT 1 FROM schema_migrations WHERE version=?').get(migration.version)) return;
      if (migration.apply) migration.apply(database, { preserveExistingEmbeddings: previousVersion > 0 && previousVersion < 59 });
      else database.exec(migration.sql);
      if (migration.foreignKeysOff && database.prepare('PRAGMA foreign_key_check').all().length) {
        throw new Error(`Memory migration ${migration.version} would break foreign keys.`);
      }
      registerMigration(database, migration.version, migration.name);
    }, migration.foreignKeysOff);
  }
}

function ensureProjections(database) {
  const counterpartIndex = database.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?");
  const initialized = database.prepare('SELECT 1 FROM memory_meta WHERE key=?');
  if (searchTablesReady(database) && counterpartIndex.get(REPORTED_COUNTERPART_INDEX)
    && initialized.get(PERSON_FACT_AFFIRMATION_KEY)) return;
  const repository = new MemoryRepository(database);
  repository.transaction(() => {
    if (!searchTablesReady(database)) ensureMemorySearchTables(repository);
    const indexed = counterpartIndex.get(REPORTED_COUNTERPART_INDEX);
    if (!indexed) database.exec(CREATE_REPORTED_COUNTERPART_INDEX);
    if (indexed && initialized.get(PERSON_FACT_AFFIRMATION_KEY)) return;
    // Revalidate earlier v67 naming and equivalence rows against their observations.
    for (const { source_memory_id } of database.prepare(`SELECT DISTINCT source_memory_id FROM person_fact_index
      WHERE fact_kind='same_person' OR dimension='counterpart_name'`).all()) repository.queuePersonProjection({ factId: source_memory_id });
    database.prepare("INSERT OR IGNORE INTO memory_meta (key,value) VALUES (?, '1')").run(PERSON_FACT_AFFIRMATION_KEY);
  });
}

// Node's filesystem API accepts long Windows paths, but SQLite also needs the
// native namespace for both its main connection and VACUUM destinations.
export function sqliteFilePath(filePath) {
  return filePath !== ':memory:' && process.platform === 'win32'
    ? path.toNamespacedPath(path.resolve(filePath)) : filePath;
}

function immutableFileURI(file) {
  // pathToFileURL strips the Windows namespace that long SQLite paths need.
  const uri = process.platform === 'win32'
    ? 'file://' + sqliteFilePath(file).split('\\').map(encodeURIComponent).join('/')
    : pathToFileURL(file).href;
  return `${uri}?immutable=1`;
}

// This is only an exclusion test, not WAL recovery. A frame that might change
// SQLite's catalog or the ledger sends the whole snapshot to SQLite. Ordinary
// writes (including retrieval revisions) do not require copying the database.
function walKeepsSchema(file, checkpoint) {
  const fd = fs.openSync(file + '-wal', 'r');
  let main;
  try {
    const { size } = fs.fstatSync(fd);
    if (!size) return true;
    const pages = new Set(checkpoint.prepare("SELECT pageno FROM dbstat WHERE name IN ('sqlite_schema','schema_migrations')")
      .all().map(row => row.pageno));
    const pageSize = checkpoint.prepare('PRAGMA page_size').get().page_size;
    const schemaEnd = Math.max(...pages);
    const header = Buffer.alloc(32);
    if (fs.readSync(fd, header, 0, 32, 0) !== 32 || ![0x377f0682, 0x377f0683].includes(header.readUInt32BE(0))
      || header.readUInt32BE(8) !== pageSize || !pages.has(1)) return false;
    const frame = Buffer.alloc(24);
    const page = Buffer.alloc(pageSize);
    const checkpointPages = new Map();
    for (let offset = 32; offset + 24 + pageSize <= size; offset += 24 + pageSize) {
      if (fs.readSync(fd, frame, 0, 24, offset) !== 24) return false;
      if (!frame.subarray(8, 16).equals(header.subarray(16, 24))) break;
      const number = frame.readUInt32BE(0);
      const commitSize = frame.readUInt32BE(4);
      if (commitSize && commitSize < schemaEnd) return false;
      if (!pages.has(number)) continue;
      if (!checkpointPages.has(number)) {
        const original = Buffer.alloc(pageSize);
        main ??= fs.openSync(file, 'r');
        if (fs.readSync(main, original, 0, pageSize, (number - 1) * pageSize) !== pageSize) return false;
        checkpointPages.set(number, original);
      }
      const original = checkpointPages.get(number);
      if (fs.readSync(fd, page, 0, pageSize, offset + 24) !== pageSize) return false;
      // Page 1 also carries transaction counters, size, freelist and writer version.
      if (number === 1
        ? !page.subarray(0, 24).equals(original.subarray(0, 24))
          || !page.subarray(40, 92).equals(original.subarray(40, 92))
          || !page.subarray(100).equals(original.subarray(100))
        : !page.equals(original)) return false;
    }
    return true;
  } finally {
    if (main !== undefined) fs.closeSync(main);
    fs.closeSync(fd);
  }
}

function inspectFileSchema(file, timeout) {
  const suffixes = ['', '-wal', '-journal'];
  const stamps = () => suffixes.map(suffix => {
    const stat = fs.statSync(file + suffix, { bigint: true, throwIfNoEntry: false });
    return stat && `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  });
  // Even a conventional SQLite read-only connection can create or update SHM.
  // Use an immutable checkpoint only when the journal cannot affect validation.
  const deadline = performance.now() + timeout;
  do {
    const before = stamps();
    if (!before[0]) return 0;
    const unchanged = () => stamps().every((stamp, index) => stamp === before[index]);
    let directory;
    let probe;
    try {
      if (!before[2]) {
        probe = new DatabaseSync(immutableFileURI(file), { readOnly: true, timeout });
        try {
          const version = schemaVersion(probe);
          if ((!before[1] || walKeepsSchema(file, probe)) && unchanged()) return version;
        } catch (error) {
          if (!before[1] || !(String(error.code).startsWith('MEMORY_SCHEMA_') || invalidSqliteSchema(error))) throw error;
          // A rejected checkpoint is authoritative when WAL has not changed its
          // catalog or ledger. In that case rejection needs no temporary files.
          if (String(error.code).startsWith('MEMORY_SCHEMA_') && walKeepsSchema(file, probe)) throw error;
        } finally {
          probe.close();
          probe = undefined;
        }
      }
      if (before.slice(1).some(Boolean) && unchanged()) {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-schema-'));
        const copy = path.join(directory, 'memory.db');
        for (const [index, suffix] of suffixes.entries()) {
          if (before[index]) {
            fs.copyFileSync(file + suffix, copy + suffix);
            fs.chmodSync(copy + suffix, 0o600);
          }
        }
        if (unchanged()) {
          probe = new DatabaseSync(sqliteFilePath(copy), { timeout });
          const version = schemaVersion(probe);
          if (unchanged()) return version;
        }
      }
    } catch (error) {
      if (unchanged()) {
        if (invalidSqliteSchema(error)) throw unrecognized();
        throw error;
      }
    } finally {
      probe?.close();
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
    }
  } while (waitForDatabase(deadline));
  throw new Error('Memory database changed during schema inspection. Retry when the database is stable.');
}

function invalidSqliteSchema(error) {
  // SQLITE_CORRUPT (including extended codes) and SQLITE_NOTADB.
  return [11, 26].includes(error.errcode & 255);
}

export function openMemoryDatabase(databasePath = ":memory:", {
  readOnly = false,
  timeout = 5000,
} = {}) {
  const fileBacked = databasePath !== ":memory:";
  const previousVersion = fileBacked ? inspectFileSchema(path.resolve(databasePath), timeout) : 0;
  if (readOnly && !previousVersion && (!fileBacked || fs.existsSync(databasePath))) throw unrecognized();
  if (fileBacked && !readOnly) {
    fs.mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }

  const database = new DatabaseSync(sqliteFilePath(databasePath), {
    readOnly,
    timeout,
  });
  try {
    database.exec("PRAGMA foreign_keys = ON");
    database.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(timeout))}`);
    if (!readOnly) {
      if (fileBacked) enableWal(database, timeout);
      database.exec("PRAGMA synchronous = NORMAL");
      applyMigrations(database, previousVersion);
      ensureProjections(database);
    }
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export function databaseInfo(database) {
  const version = database.prepare(
    "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
  ).get();
  const tokenizer = database.prepare(
    "SELECT value FROM memory_meta WHERE key = 'search_tokenizer'",
  ).get();
  return {
    schemaVersion: Number(version?.version || 0),
    expectedSchemaVersion: SCHEMA_VERSION,
    searchTokenizer: tokenizer?.value || "",
  };
}
