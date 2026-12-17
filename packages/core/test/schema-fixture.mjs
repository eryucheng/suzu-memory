import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { sqliteFilePath } from '../src/index.mjs';
import { BASELINE_NAME, BASELINE_VERSION, HISTORICAL_NAMES, MIGRATIONS } from '../src/schema.mjs';

export const ledgerDDL = `CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL
) STRICT;`;

// Exercise real predecessor DDL. Runtime projection repair is deliberately left
// to the public open, except where a test seeds an existing lexical index.
export function createDatabaseAt(file, version, { fts = true } = {}) {
  const database = new DatabaseSync(sqliteFilePath(file));
  try {
    const baseline = fs.readFileSync(new URL('../src/schema-baseline-v51.sql', import.meta.url), 'utf8');
    // v48 was data-only. Share unchanged DDL with v51, but build the original
    // name-constrained entity table before applying any identity migrations.
    const historical = version < BASELINE_VERSION;
    database.exec('BEGIN IMMEDIATE');
    database.exec(historical ? baseline
      .replace(/CREATE TABLE "entities"[\s\S]*?CREATE INDEX source_records_agent_time/u, `
        CREATE TABLE entities (
          id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, kind TEXT NOT NULL,
          canonical_name TEXT NOT NULL, aliases_json TEXT NOT NULL DEFAULT '[]',
          metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          UNIQUE (agent_id, kind, canonical_name)
        ) STRICT;
        CREATE INDEX source_records_agent_time`)
      .replace(/CREATE INDEX (entity_names_lookup|memory_embeddings_content_reuse) [^;]+;/gu, '')
      .replace(/CREATE TRIGGER retrieval_revision_memory_entities_insert[\s\S]*?INSERT INTO memory_meta/u, 'INSERT INTO memory_meta')
      : baseline);
    const register = database.prepare("INSERT INTO schema_migrations VALUES (?, ?, '2026-11-01T00:00:00Z')");
    if (historical) HISTORICAL_NAMES.slice(0, version).forEach((name, i) => register.run(i + 1, name));
    else register.run(BASELINE_VERSION, BASELINE_NAME);
    if (fts) database.exec(`
      CREATE VIRTUAL TABLE memory_fts USING fts5(memory_id UNINDEXED, agent_id UNINDEXED, title, content,
        tokenize='unicode61');
      INSERT INTO memory_meta VALUES ('search_tokenizer', 'unicode61');
    `);
    database.exec('COMMIT');
    for (const migration of MIGRATIONS) {
      if (!historical && migration.version <= BASELINE_VERSION) continue;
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
