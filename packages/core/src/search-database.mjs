import { createPersonSearchTable, hasPersonTermTable, personSearchMemoryIds, syncPersonSearchEntries } from './person-search.mjs';

function searchTables(database) {
  return new Map(database.prepare("SELECT name, sql FROM sqlite_schema WHERE name IN ('memory_fts','memory_fts_people')")
    .all().map(row => [row.name, row.sql.includes('trigram') ? 'trigram' : 'unicode61']));
}

export function searchTablesReady(database) {
  const tables = searchTables(database);
  const tokenizer = database.prepare("SELECT value FROM memory_meta WHERE key='search_tokenizer'").get()?.value;
  return Boolean(tokenizer && tables.get('memory_fts') === tokenizer && tables.get('memory_fts_people') === tokenizer
    && hasPersonTermTable(database));
}

function createBaseSearchTable(database) {
  const create = tokenizer => database.exec(`CREATE VIRTUAL TABLE memory_fts USING fts5(
    memory_id UNINDEXED, agent_id UNINDEXED, title, content, tokenize = '${tokenizer}'
  )`);
  try {
    create('trigram');
    return 'trigram';
  } catch {
    create('unicode61');
    return 'unicode61';
  }
}

/** Repair either projection inside the caller's transaction. The people rowid follows the base FTS rowid. */
export function ensureMemorySearchTables(repository) {
  const database = repository.database;
  const tables = searchTables(database);
  const existing = tables.get('memory_fts');
  const tokenizer = existing || createBaseSearchTable(database);
  const peopleReady = existing && tables.get('memory_fts_people') === tokenizer && hasPersonTermTable(database);
  database.prepare(`INSERT INTO memory_meta (key, value) VALUES ('search_tokenizer', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value<>excluded.value`).run(tokenizer);
  if (peopleReady) return;
  database.exec('DROP TABLE IF EXISTS memory_fts_people; DROP TABLE IF EXISTS memory_fts_people_terms');
  if (!existing) {
    database.exec('DELETE FROM memory_fts_rows');
    for (const { id } of database.prepare("SELECT id FROM memory_nodes WHERE status<>'deleted'").all()) repository.syncSearchEntry(id);
  }
  createPersonSearchTable(database, tokenizer);
  syncPersonSearchEntries(repository, new Set(personSearchMemoryIds(database)));
}
