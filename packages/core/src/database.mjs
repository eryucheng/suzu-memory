import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { MemoryRepository } from "./repository.mjs";
import { MIGRATIONS, SCHEMA_VERSION } from "./schema.mjs";
import { ensureMemorySearchTables, searchTablesReady } from './search-database.mjs';
import { CREATE_REPORTED_COUNTERPART_INDEX, PERSON_FACT_AFFIRMATION_KEY, REPORTED_COUNTERPART_INDEX } from './person-storage.mjs';
import { attachRollbackError, rollbackSqliteBoundary } from './sqlite-transaction.mjs';

function isoNow() {
  return new Date().toISOString();
}

function applyMigrations(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);

  const applied = new Set(
    database.prepare("SELECT version FROM schema_migrations").all()
      .map((row) => Number(row.version)),
  );
  const previousVersion = Math.max(0, ...applied);

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    if (migration.foreignKeysOff) database.exec('PRAGMA foreign_keys = OFF');
    database.exec("BEGIN IMMEDIATE");
    try {
      if (!database.prepare('SELECT 1 FROM schema_migrations WHERE version=?').get(migration.version)) {
        if (migration.apply) migration.apply(database, { preserveExistingEmbeddings: previousVersion > 0 && previousVersion < 59 });
        else database.exec(migration.sql);
        if (migration.foreignKeysOff && database.prepare('PRAGMA foreign_key_check').all().length) {
          throw new Error(`Memory migration ${migration.version} would break foreign keys.`);
        }
        database.prepare(`INSERT INTO schema_migrations (version,name,applied_at) VALUES (?,?,?)`)
          .run(migration.version, migration.name, isoNow());
      }
      database.exec("COMMIT");
    } catch (error) {
      try {
        rollbackSqliteBoundary(database);
      } catch (rollbackError) {
        attachRollbackError(error, rollbackError);
      }
      throw error;
    } finally {
      if (migration.foreignKeysOff) database.exec('PRAGMA foreign_keys = ON');
    }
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

export function openMemoryDatabase(databasePath = ":memory:", {
  readOnly = false,
  timeout = 5000,
} = {}) {
  const fileBacked = databasePath !== ":memory:";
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
      if (fileBacked) database.exec("PRAGMA journal_mode = WAL");
      database.exec("PRAGMA synchronous = NORMAL");
      applyMigrations(database);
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
