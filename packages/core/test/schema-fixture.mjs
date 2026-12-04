import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { sqliteFilePath } from '../src/index.mjs';
import { MIGRATIONS, MIN_SUPPORTED_SCHEMA_VERSION } from '../src/schema.mjs';

export const ledgerDDL = `CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL
) STRICT;`;

// Exercise real predecessor DDL. Runtime projection repair is deliberately left
// to the public open, except where a test seeds an existing lexical index.
export function createDatabaseAt(file, version, { fts = true } = {}) {
  const database = new DatabaseSync(sqliteFilePath(file));
  try {
    database.exec(fs.readFileSync(new URL('../src/schema-baseline-v51.sql', import.meta.url), 'utf8'));
    const register = database.prepare("INSERT INTO schema_migrations VALUES (?, ?, '2026-11-01T00:00:00Z')");
    register.run(MIN_SUPPORTED_SCHEMA_VERSION, 'schema-baseline-v51');
    if (fts) database.exec(`
      CREATE VIRTUAL TABLE memory_fts USING fts5(memory_id UNINDEXED, agent_id UNINDEXED, title, content,
        tokenize='unicode61');
      INSERT INTO memory_meta VALUES ('search_tokenizer', 'unicode61');
    `);
    for (const migration of MIGRATIONS) {
      if (migration.version > version) break;
      if (migration.foreignKeysOff) database.exec('PRAGMA foreign_keys=OFF');
      database.exec('BEGIN IMMEDIATE');
      if (migration.apply) migration.apply(database, { preserveExistingEmbeddings: true });
      else database.exec(migration.sql);
      register.run(migration.version, migration.name);
      database.exec('COMMIT');
      if (migration.foreignKeysOff) database.exec('PRAGMA foreign_keys=ON');
    }
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

// The v62 preference records can be seeded with today's writer. Its notification
// queue did not exist in v62, so keep that transient bookkeeping off the fixture.
export function seedLegacyPreferences(database) {
  database.exec(`CREATE TEMP TABLE association_graph_changes (
    agent_id TEXT NOT NULL, scope TEXT NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY (agent_id, scope, value)
  ) STRICT;`);
}
