import { entityLabelKey } from './entity-identity.mjs';
import { loadMemoryTemporaryActorChecker } from './event-source-contract.mjs';
import { personRoleLabels, expandPersonFacts } from './person-facts.mjs';
import { createPersonFactView, listObservedPersonNames } from './person-view.mjs';
import { personEntity, personWorldKey } from './person-storage.mjs';
import { executionEventSourceView } from './event-source-execution.mjs';
import { memoryWorldScope } from './ontology.mjs';
import { normalizedSearchDocument } from './search-index.mjs';

export function hasPersonSearchTable(database) {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts_people'").get());
}

export function hasPersonTermTable(database) {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts_people_terms'").get());
}

export function createPersonSearchTable(database, tokenizer) {
  if (!['trigram', 'unicode61'].includes(tokenizer)) throw new RangeError('Unsupported search tokenizer.');
  database.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts_people USING fts5(
    memory_id UNINDEXED, agent_id UNINDEXED, terms, tokenize = '${tokenizer}'
  );
  CREATE TABLE IF NOT EXISTS memory_fts_people_terms (
    agent_id TEXT NOT NULL, term TEXT NOT NULL, world_scope TEXT NOT NULL, memory_id TEXT NOT NULL,
    PRIMARY KEY(agent_id, term, world_scope, memory_id),
    FOREIGN KEY(memory_id, agent_id) REFERENCES memory_nodes(id, agent_id) ON DELETE CASCADE
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX IF NOT EXISTS memory_fts_people_terms_memory ON memory_fts_people_terms(memory_id)`);
}

export function personSearchMemoryIds(database) {
  return database.prepare(`SELECT memory_id AS id FROM memory_person_spans
    UNION SELECT link.memory_id FROM memory_entities link JOIN entities entity ON entity.id=link.entity_id
      WHERE entity.kind IN ('person','agent')
    UNION SELECT role.memory_id FROM memory_actor_roles role JOIN actor_entity_bindings binding
      ON binding.agent_id=role.agent_id AND binding.actor_role=role.actor_role AND binding.actor_key=role.actor_key`).all().map(row => row.id);
}

export function searchPersonLexical(repository, agentId, query, { world, limit = 20,
  sourceView = executionEventSourceView(repository, agentId), at } = {}) {
  const text = String(query ?? '').trim();
  const database = repository.database;
  if (!text || sourceView || at || !hasPersonSearchTable(database)) return [];
  const tokenizer = database.prepare("SELECT value FROM memory_meta WHERE key='search_tokenizer'").get()?.value;
  const maximum = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
  const normalized = normalizedSearchDocument(text);
  const letters = [...normalized];
  if (!letters.length) return [];
  if (letters.length >= 3 || tokenizer === 'unicode61') {
    const phrase = `"${text.replaceAll('"', '""')}"`;
    const scope = world && memoryWorldScope(world);
    const matches = database.prepare(`SELECT node.id AS memoryId, bm25(memory_fts_people) AS rank
      FROM memory_fts_people CROSS JOIN memory_nodes node ON node.id=memory_fts_people.memory_id
      WHERE memory_fts_people MATCH ? AND memory_fts_people.agent_id=? AND node.status='active'
      ${scope ? 'AND memory_worlds_compatible(node.reality,node.world_id,node.world_frame,?,?,?)' : ''}
      ORDER BY rank, node.id LIMIT ?`).all(phrase, agentId, ...(scope ? [scope.reality, scope.worldId, scope.worldFrame] : []), maximum);
    if (matches.length) return matches;
  }
  if (!hasPersonTermTable(database)) return [];
  const verify = letters.length > 3;
  return database.prepare(`SELECT node.id AS memoryId, 0 AS rank
    FROM memory_fts_people_terms AS term CROSS JOIN memory_nodes node ON node.id=term.memory_id
    ${verify ? `CROSS JOIN memory_fts_rows map ON map.memory_id=term.memory_id
      CROSS JOIN memory_fts_people ON memory_fts_people.rowid=map.fts_rowid` : ''}
    WHERE term.agent_id=? AND term.term=? ${world ? 'AND term.world_scope=?' : ''} AND node.status='active'
    ${verify ? 'AND instr(memory_search_text(replace(memory_fts_people.terms,char(10),char(31))),?)>0' : ''}
    ORDER BY node.importance DESC, node.id LIMIT ?`).all(agentId, letters.slice(0, 3).join(''),
    ...(world ? [personWorldKey(world)] : []), ...(verify ? [normalized] : []), maximum);
}

function* termGrams(labels) {
  for (const label of labels) {
    const letters = [...normalizedSearchDocument(label)];
    for (let start = 0; start < letters.length; start++) {
      for (let size = 1; size <= 3 && start + size <= letters.length; size++) yield letters.slice(start, start + size).join('');
    }
  }
}

export function syncPersonSearchEntries(repository, ids) {
  const database = repository.database;
  if (!ids.size || !hasPersonSearchTable(database) || !hasPersonTermTable(database)) return false;
  const rows = database.prepare(`WITH requested AS (SELECT value AS id FROM json_each(?)),
    direct_links AS (
      SELECT span.memory_id, span.entity_id FROM requested CROSS JOIN memory_person_spans span ON span.memory_id=requested.id
      UNION SELECT link.memory_id, link.entity_id FROM requested CROSS JOIN memory_entities link ON link.memory_id=requested.id
        CROSS JOIN entities entity ON entity.id=link.entity_id AND entity.kind IN ('person','agent')
    ),
    actor_links AS (
      SELECT role.memory_id, binding.entity_id, role.actor_role, role.actor_key
      FROM requested CROSS JOIN memory_actor_roles role ON role.memory_id=requested.id
        CROSS JOIN actor_entity_bindings binding ON binding.agent_id=role.agent_id AND binding.actor_role=role.actor_role AND binding.actor_key=role.actor_key
    ) SELECT node.id, node.agent_id, node.reality, node.world_id, node.world_frame, search.fts_rowid, people.terms,
      (SELECT world_scope FROM memory_fts_people_terms WHERE memory_id=node.id LIMIT 1) AS term_world,
      (SELECT json_group_array(entity_id) FROM direct_links WHERE memory_id=node.id) AS direct_entity_ids,
      (SELECT json_group_array(json_array(entity_id, actor_role, actor_key)) FROM actor_links WHERE memory_id=node.id) AS actor_entity_refs
    FROM requested CROSS JOIN memory_nodes node ON node.id=requested.id CROSS JOIN memory_fts_rows search ON search.memory_id=node.id
    LEFT JOIN memory_fts_people people ON people.rowid=search.fts_rowid WHERE node.status<>'deleted'`).all(JSON.stringify([...ids]));
  const insert = database.prepare('INSERT INTO memory_fts_people (rowid,memory_id,agent_id,terms) VALUES (?,?,?,?)');
  const remove = database.prepare('DELETE FROM memory_fts_people WHERE rowid=?');
  const insertTerm = database.prepare('INSERT INTO memory_fts_people_terms(agent_id,term,world_scope,memory_id) VALUES (?,?,?,?)');
  const removeTerms = database.prepare('DELETE FROM memory_fts_people_terms WHERE memory_id=?');
  let changed = false;
  const byAgent = Map.groupBy(rows, row => row.agent_id);
  for (const [agentId, memories] of byAgent) {
    const actorMemoryIds = memories.filter(row => JSON.parse(row.actor_entity_refs).length > 0).map(row => row.id);
    const isTemporary = actorMemoryIds.length
      ? loadMemoryTemporaryActorChecker(database, agentId, actorMemoryIds)
      : null;
    for (const [worldScope, group] of Map.groupBy(memories, personWorldKey)) {
      const linked = new Map(group.map(row => {
        const directIds = JSON.parse(row.direct_entity_ids);
        const actorIds = JSON.parse(row.actor_entity_refs)
          .filter(([, actorRole, actorKey]) => !isTemporary?.(row.id, actorRole, actorKey))
          .map(([entityId]) => entityId);
        return [row.id, [...new Set([...directIds, ...actorIds])]];
      }));
      const entities = new Set([...linked.values()].flat());
      const options = { world: group[0], worldScope, sourceView: null };
      const { facts } = expandPersonFacts(repository, agentId, entities, options);
      const roles = facts.filter(fact => fact.fact_kind === 'relationship' && fact.dimension === 'role'
        && fact.direction === 'holder_to_counterpart' && fact.polarity === 'affirmed');
      for (const fact of roles) entities.add(fact.holder_entity_id);
      const { people } = createPersonFactView(repository, agentId, entities, options);
      const clusterEntityIds = new Set(entities);
      for (const person of people.values()) for (const memberId of person.memberIds) clusterEntityIds.add(memberId);
      const candidateEntities = [...clusterEntityIds]
        .filter(id => !people.get(id) || people.get(id).role === '人物')
        .map(id => personEntity(repository, agentId, id, group[0])).filter(Boolean);
      const witnessedByEntity = new Map();
      for (const { entityId, label } of listObservedPersonNames(repository, agentId, candidateEntities, { world: group[0], sourceView: null, includeRoles: true })) {
        const list = witnessedByEntity.get(entityId) || [];
        list.push(label);
        witnessedByEntity.set(entityId, list);
      }
      const byPerson = Map.groupBy(roles, fact => people.get(fact.counterpart_entity_id)?.representative);
      for (const row of group) {
        const terms = new Map();
        const add = label => { if (label) terms.set(entityLabelKey(label), label); };
        for (const id of linked.get(row.id)) {
          const person = people.get(id);
          if (person) {
            add(person.name);
            for (const alias of person.aliases) add(alias);
            for (const fact of byPerson.get(person.representative) || []) {
              const holder = people.get(fact.holder_entity_id);
              for (const label of personRoleLabels(fact.role_code)) {
                add(label);
                if (holder?.name) add(`${holder.name}的${label}`);
              }
            }
          }
          for (const memberId of person?.memberIds || [id]) {
            for (const label of witnessedByEntity.get(memberId) || []) add(label);
          }
        }
        const text = [...terms.values()].sort().join('\n');
        if (text === (row.terms || '') && (text ? row.term_world === worldScope : !row.term_world)) continue;
        if (row.terms !== null) remove.run(row.fts_rowid);
        removeTerms.run(row.id);
        if (text) {
          insert.run(row.fts_rowid, row.id, agentId, text);
          for (const gram of new Set(termGrams(terms.values()))) insertTerm.run(agentId, gram, worldScope, row.id);
        }
        changed = true;
      }
    }
  }
  return changed;
}
