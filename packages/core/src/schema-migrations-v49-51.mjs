import { entityNameKeys } from './entity-identity.mjs';
import { conceptSearchText, memoryConceptLabels, normalizedSearchDocument } from './search-index.mjs';

function backfillConceptSearchRows(database) {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_fts'").get()) return;
  const memories = database.prepare(`SELECT DISTINCT node.id, node.agent_id FROM memory_entities link
    JOIN entities entity ON entity.id = link.entity_id AND entity.kind = 'concept'
    JOIN memory_nodes node ON node.id = link.memory_id`).all();
  const read = database.prepare(`SELECT search.memory_id, fts.rowid, fts.title, fts.content, node.content AS original_content
    FROM memory_fts_rows search JOIN memory_fts fts ON fts.rowid=search.fts_rowid
    JOIN memory_nodes node ON node.id=search.memory_id WHERE search.memory_id IN (SELECT value FROM json_each(?))`);
  const update = database.prepare('UPDATE memory_fts SET content=? WHERE rowid=?');
  const lexical = database.prepare('UPDATE memory_fts_rows SET lexical_text=? WHERE fts_rowid=?');
  const byAgent = new Map();
  for (const memory of memories) {
    const ids = byAgent.get(memory.agent_id) || [];
    ids.push(memory.id); byAgent.set(memory.agent_id, ids);
  }
  for (const [agentId, ids] of byAgent) for (let offset = 0; offset < ids.length; offset += 256) {
    const batch = ids.slice(offset, offset + 256), labelsById = memoryConceptLabels(database, agentId, batch);
    for (const row of read.all(JSON.stringify(batch))) {
      const labels = labelsById.get(row.memory_id);
      const extra = conceptSearchText(`${row.title}\n${row.content}`, labels);
      if (extra) update.run(`${row.content}\n${extra}`, row.rowid);
      const original = `${row.title}\n${row.original_content}`;
      lexical.run(normalizedSearchDocument(`${original}\n${conceptSearchText(original, labels)}`), row.rowid);
    }
  }
}

export const MIGRATIONS = Object.freeze([
  {
    version: 49, name: 'entity-identities-and-name-candidates', foreignKeysOff: true,
    apply(database) {
      database.exec(`
        CREATE TABLE entities_by_id (
          id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, kind TEXT NOT NULL,
          canonical_name TEXT NOT NULL, aliases_json TEXT NOT NULL DEFAULT '[]',
          metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO entities_by_id SELECT * FROM entities;
        DROP TABLE entities;
        ALTER TABLE entities_by_id RENAME TO entities;
        CREATE UNIQUE INDEX entities_id_agent ON entities(id, agent_id);
        CREATE TABLE entity_names (
          entity_id TEXT NOT NULL, agent_id TEXT NOT NULL, kind TEXT NOT NULL, name_key TEXT NOT NULL,
          PRIMARY KEY(entity_id, name_key),
          FOREIGN KEY(entity_id, agent_id) REFERENCES entities(id, agent_id) ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX entity_names_lookup ON entity_names(agent_id, name_key, kind, entity_id);
      `);
      const insert = database.prepare('INSERT INTO entity_names(entity_id, agent_id, kind, name_key) VALUES (?, ?, ?, ?)');
      for (const row of database.prepare('SELECT id, agent_id, kind, canonical_name, aliases_json FROM entities').all()) {
        for (const key of entityNameKeys({ ...row, aliases: JSON.parse(row.aliases_json) })) insert.run(row.id, row.agent_id, row.kind, key);
      }
    },
  },

  {
    version: 50, name: 'embedding-content-reuse-lookup',
    apply(database) {
      database.exec('CREATE INDEX memory_embeddings_content_reuse ON memory_embeddings(model, content_hash, memory_id)');
    },
  },
  {
    version: 51, name: 'concept-label-search-text',
    apply(database) {
      backfillConceptSearchRows(database);
      for (const operation of ['INSERT', 'UPDATE', 'DELETE']) database.exec(`
        CREATE TRIGGER retrieval_revision_memory_entities_${operation.toLowerCase()} AFTER ${operation} ON memory_entities
        BEGIN UPDATE memory_meta SET value=lower(hex(randomblob(16))) WHERE key='retrieval-revision'; END;
      `);
      database.exec(`CREATE TRIGGER retrieval_revision_concept_names AFTER UPDATE OF canonical_name,aliases_json ON entities
        WHEN NEW.kind='concept' AND (OLD.canonical_name<>NEW.canonical_name OR OLD.aliases_json<>NEW.aliases_json)
        BEGIN UPDATE memory_meta SET value=lower(hex(randomblob(16))) WHERE key='retrieval-revision'; END;`);
    },
  },
]);
