import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { MemoryRepository } from "./repository.mjs";
import { BASELINE_NAME, BASELINE_VERSION, HISTORICAL_NAMES, migrationsFor, MIN_SUPPORTED_SCHEMA_VERSION, SCHEMA_VERSION } from "./schema.mjs";
import { ensureMemorySearchTables, searchTablesReady } from './search-database.mjs';
import { CREATE_REPORTED_COUNTERPART_INDEX, PERSON_FACT_AFFIRMATION_KEY, REPORTED_COUNTERPART_INDEX } from './person-storage.mjs';
import {
  CREATE_INPUT_EVENTS_SOURCE_ORDER_V1_INDEX,
  CREATE_INPUT_EVENTS_SOURCE_ORDER_V2_INDEX,
  INPUT_EVENTS_SOURCE_ORDER_V1_INDEX,
  INPUT_EVENTS_SOURCE_ORDER_V2_INDEX,
} from './event-source-contract.mjs';
import { attachRollbackError, rollbackSqliteBoundary } from './sqlite-transaction.mjs';

const baseline = new URL('./schema-baseline-v51.sql', import.meta.url);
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

function historicalEntitiesMatch(database, version) {
  const { sql } = database.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='entities'").get();
  // SQLite quotes the table name after RENAME. Preserve token boundaries and defaults.
  const definition = sql.toLowerCase().replace('"entities"', 'entities')
    .replace(/\s+/gu, ' ').replace(/ *([(),]) */gu, '$1').trim();
  // Both parent keys use the default BINARY collation. The single id key is
  // referenced independently of the unique (id, agent_id) index.
  const parentKeys = 'create table entities(id text primary key,agent_id text not null,';
  if (version === 48) {
    // DROP TABLE would also discard constraints not exposed by index_list.
    const original = parentKeys + 'kind text not null,canonical_name text not null,'
      + "aliases_json text not null default '[]',metadata_json text not null default '{}',"
      + 'created_at text not null,updated_at text not null,unique(agent_id,kind,canonical_name))strict';
    return definition === original && !database.prepare(`SELECT 1 FROM sqlite_schema WHERE tbl_name='entities' COLLATE NOCASE
      AND (type='trigger' OR (type='index' AND sql IS NOT NULL AND name<>'entities_id_agent'))`).get();
  }
  const columns = database.prepare("SELECT name FROM pragma_table_xinfo('entities') ORDER BY cid").all();
  const names = ['id', 'agent_id', 'kind', 'canonical_name', 'aliases_json', 'metadata_json', 'created_at', 'updated_at'];
  return definition.startsWith(parentKeys) && columns.length === names.length
    && columns.every(({ name }, i) => name === names[i])
    && !database.prepare("SELECT 1 FROM pragma_index_list('entities') WHERE origin='u'").get();
}

function schemaVersion(database) {
  return inspectSchema(database).version;
}

function inspectSchema(database, minimumVersion = 0) {
  const objects = new Map(database.prepare("SELECT name, type FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'")
    .all().map(row => [row.name, row.type]));
  if (!objects.size && !minimumVersion) return { version: 0, rows: [] };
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
  if (!rows.length && objects.size === 1 && !minimumVersion) return { version: 0, rows };
  const first = Number(rows[0]?.version);
  const found = rows.length ? Number(rows.at(-1).version) : null;
  if ((first !== 1 && (minimumVersion || first !== BASELINE_VERSION)) || found < minimumVersion
    || rows.some((row, index) => Number(row.version) !== first + index || !row.name.trim() || !row.applied_at.trim())
    || !has('table', 'memory_meta', 'memory_nodes', 'source_records')) throw unrecognized(found);
  if (found > SCHEMA_VERSION) throw schemaError('MEMORY_SCHEMA_TOO_NEW',
    `Memory schema v${found} is newer than v${SCHEMA_VERSION}. Open it with a compatible newer Memory engine.`, found);
  const landmarks = [
    [49, 'table', 'entity_names'],
    [51, 'trigger', 'retrieval_revision_concept_names'],
    [52, 'index', 'memory_state_analysis_request_leases'],
    [66, 'table', 'association_graph_changes'],
    [67, 'table', 'memory_person_spans', 'person_fact_index'],
    [68, 'index', 'source_records_active_input_event'],
    [73, 'index', 'memory_nodes_utterance_time', 'memory_nodes_episode_end',
      'memory_nodes_calendar_range_end', 'memory_nodes_legacy_goal_date'],
  ];
  if (landmarks.some(([version, type, ...names]) =>
    names.some(name => objects.get(name) !== (found >= version ? type : undefined)))) throw unrecognized(found);
  if (found < MIN_SUPPORTED_SCHEMA_VERSION) {
    throw schemaError('MEMORY_SCHEMA_TOO_OLD',
      `Memory schema v${found} is below v${MIN_SUPPORTED_SCHEMA_VERSION}. Close programs using the database and back up the entire directory (including any -wal/-shm files). Use an official historical Memory engine that supports v${found} to upgrade a copy to v${MIN_SUPPORTED_SCHEMA_VERSION}, then open that copy with the current version.`, found);
  }

  if ((first === BASELINE_VERSION && rows[0].name !== BASELINE_NAME)
    || migrationsFor(minimumVersion || found).some(({ version, name }) => version <= found && rows[version - first].name !== name)
    || !has('table', 'entities', 'memory_fts_rows', 'memory_embeddings', 'memory_edges', 'memory_sources',
      'memory_maintenance_tasks', 'memory_state_analysis_requests', 'memory_relation_proposals', 'memory_reported_state_proposals')
    || ['import_runs', 'memory_subject_attribution_proposals', 'memory_subject_attribution_proposal_evidence']
      .some(name => has('table', name) !== (found < 62))
    || !columnsMatch(found >= 52, 'memory_state_analysis_requests', 'lease_owner', 'lease_expires_at')
    || !columnsMatch(found >= 66, 'memory_embeddings', 'cache_revision')) throw unrecognized(found);
  // A competing upgrader may already have crossed the baseline. Only a
  // historical caller needs proof of the intervening steps in that case.
  if (found >= BASELINE_VERSION && !minimumVersion) return { version: found, rows };

  if (HISTORICAL_NAMES.some((name, index) => rows[index].name !== name)
    || !has('table', 'memory_entities')
    || (found < 49 && objects.has('entity_names_lookup'))
    || (found < 50 && objects.has('memory_embeddings_content_reuse'))
    || ['insert', 'update', 'delete'].some(op =>
      objects.get(`retrieval_revision_memory_entities_${op}`) !== (found >= 51 ? 'trigger' : undefined))) {
    throw unrecognized(found);
  }
  if (found >= 49) {
    // Entity merges rely on SQLite to remove the deleted entity's aliases.
    const primaryKey = database.prepare("SELECT name FROM pragma_table_info('entity_names') WHERE pk > 0 ORDER BY pk").all();
    const links = database.prepare(`SELECT id, [table], [from], [to], on_delete
      FROM pragma_foreign_key_list('entity_names') ORDER BY id, seq`).all();
    if (primaryKey.length !== 2 || primaryKey[0].name !== 'entity_id' || primaryKey[1].name !== 'name_key'
      || links.length !== 2 || links[0].id !== links[1].id
      || links[0].table !== 'entities' || links[0].on_delete !== 'CASCADE'
      || links[0].from !== 'entity_id' || links[0].to !== 'id'
      || links[1].from !== 'agent_id' || links[1].to !== 'agent_id') throw unrecognized(found);
  }
  const indexMatches = (table, name, keys, unique = 0) => {
    const index = database.prepare('SELECT [unique] AS is_unique FROM pragma_index_list(?) WHERE name=? AND partial=0')
      .get(table, name);
    if (index?.is_unique !== unique) return false;
    const columns = database.prepare('SELECT name, coll FROM pragma_index_xinfo(?) WHERE [key]=1 ORDER BY seqno').all(name);
    return columns.length === keys.length && columns.every((column, i) =>
      column.name === keys[i] && (!unique || column.coll.toUpperCase() === 'BINARY'));
  };
  if (!historicalEntitiesMatch(database, found)
    || !indexMatches('entities', 'entities_id_agent', ['id', 'agent_id'], 1)
    || (found >= 49 && !indexMatches('entity_names', 'entity_names_lookup', ['agent_id', 'name_key', 'kind', 'entity_id']))
    || (found >= 50 && !indexMatches('memory_embeddings', 'memory_embeddings_content_reuse', ['model', 'content_hash', 'memory_id']))
    || !columnsMatch(true, 'memory_entities', 'memory_id', 'entity_id', 'role')
    || !columnsMatch(true, 'memory_fts_rows', 'fts_rowid', 'memory_id', 'lexical_text')
    || !columnsMatch(true, 'memory_embeddings', 'model', 'content_hash', 'memory_id')) throw unrecognized(found);
  return { version: found, rows };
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
  const appliedAt = new Date().toISOString();
  database.prepare('INSERT INTO schema_migrations (version,name,applied_at) VALUES (?,?,?)')
    .run(version, name, appliedAt);
  return appliedAt;
}

function applyMigrations(database, previousVersion) {
  const version = previousVersion || migrationTransaction(database, () => {
    const concurrentVersion = schemaVersion(database);
    if (concurrentVersion) return concurrentVersion;
    database.exec(fs.readFileSync(baseline, 'utf8'));
    registerMigration(database, BASELINE_VERSION, BASELINE_NAME);
    return BASELINE_VERSION;
  });
  for (const migration of migrationsFor(version)) {
    if (migration.version <= version) continue;
    migrationTransaction(database, () => {
      // Each historical step must extend the locked ledger by exactly one row.
      // Use the same historical catalog checks on both sides of the transition.
      const predecessor = migration.version - 1;
      const before = migration.version <= BASELINE_VERSION ? inspectSchema(database, predecessor) : null;
      if (before ? before.version >= migration.version
        : database.prepare('SELECT 1 FROM schema_migrations WHERE version=?').get(migration.version)) return;
      if (migration.apply) migration.apply(database, { preserveExistingEmbeddings: previousVersion > 0 && previousVersion < 59 });
      else database.exec(migration.sql);
      if (migration.foreignKeysOff && database.prepare('PRAGMA foreign_key_check').all().length) {
        throw new Error(`Memory migration ${migration.version} would break foreign keys.`);
      }
      const appliedAt = registerMigration(database, migration.version, migration.name);
      if (before) {
        const after = inspectSchema(database, predecessor);
        // Inspection already checks every version and name against the chain.
        if (after.version !== migration.version || after.rows.at(-1).applied_at !== appliedAt
          || before.rows.some((row, i) => row.applied_at !== after.rows[i].applied_at)) throw unrecognized(after.version);
      }
    }, migration.foreignKeysOff);
  }
}

function ensureProjections(database) {
  const counterpartIndex = database.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?");
  const initialized = database.prepare('SELECT 1 FROM memory_meta WHERE key=?');
  if (searchTablesReady(database) && counterpartIndex.get(REPORTED_COUNTERPART_INDEX)
    && counterpartIndex.get(INPUT_EVENTS_SOURCE_ORDER_V2_INDEX)
    && counterpartIndex.get(INPUT_EVENTS_SOURCE_ORDER_V1_INDEX)
    && initialized.get(PERSON_FACT_AFFIRMATION_KEY)) return;
  const repository = new MemoryRepository(database);
  repository.transaction(() => {
    if (!searchTablesReady(database)) ensureMemorySearchTables(repository);
    const indexed = counterpartIndex.get(REPORTED_COUNTERPART_INDEX);
    if (!indexed) database.exec(CREATE_REPORTED_COUNTERPART_INDEX);
    if (!counterpartIndex.get(INPUT_EVENTS_SOURCE_ORDER_V2_INDEX)) database.exec(CREATE_INPUT_EVENTS_SOURCE_ORDER_V2_INDEX);
    if (!counterpartIndex.get(INPUT_EVENTS_SOURCE_ORDER_V1_INDEX)) database.exec(CREATE_INPUT_EVENTS_SOURCE_ORDER_V1_INDEX);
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
