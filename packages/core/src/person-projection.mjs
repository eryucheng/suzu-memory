import { loadMemoryTemporaryActorChecker } from './event-source-contract.mjs';
import { expandPersonFacts, syncPersonFactIndex } from './person-facts.mjs';
import { syncPersonSearchEntries } from './person-search.mjs';
import { isNamedParticipantRole, worldActorIdentity } from './person-storage.mjs';
import { cleanStringList } from './repository-shared.mjs';

export function listNonHostPersonEntityIdsForMemories(repository, agentId, memoryIds) {
  if (!repository.personStorageEnabled()) return [];
  const ids = cleanStringList(memoryIds);
  if (!ids.length) return [];
  const rows = repository.database.prepare(`
    WITH targets AS (SELECT value AS id FROM json_each(?))
    SELECT entity.id, ref.memory_id, ref.actor_role, ref.actor_key
    FROM (
      SELECT span.memory_id, span.entity_id, '' AS actor_role, '' AS actor_key
      FROM targets CROSS JOIN memory_person_spans span ON span.memory_id = targets.id AND span.agent_id = ?
      UNION
      SELECT link.memory_id, link.entity_id, '' AS actor_role, '' AS actor_key
      FROM targets CROSS JOIN memory_entities link ON link.memory_id = targets.id
      UNION
      SELECT role.memory_id, binding.entity_id, role.actor_role, role.actor_key
      FROM targets CROSS JOIN memory_actor_roles role ON role.memory_id = targets.id AND role.agent_id = ?
        CROSS JOIN actor_entity_bindings binding ON binding.agent_id = role.agent_id
          AND binding.actor_role = role.actor_role AND binding.actor_key = role.actor_key
    ) ref
    JOIN entities entity ON entity.id = ref.entity_id AND entity.agent_id = ?
    WHERE entity.kind IN ('person', 'agent')
      AND NOT EXISTS (
        SELECT 1 FROM actor_entity_bindings host
        WHERE host.agent_id = entity.agent_id AND host.entity_id = entity.id AND host.actor_role IN ('user', 'agent')
      )
  `).all(JSON.stringify(ids), agentId, agentId, agentId);
  const actorRows = rows.filter(row => row.actor_key);
  const isTemporary = actorRows.length
    ? loadMemoryTemporaryActorChecker(repository.database, agentId, actorRows.map(row => row.memory_id))
    : null;
  const candidateIds = new Set();
  for (const row of rows) {
    if (row.actor_key && isTemporary?.(row.memory_id, row.actor_role, row.actor_key)) continue;
    candidateIds.add(row.id);
  }
  const result = [];
  for (const id of candidateIds) {
    const entity = repository.getEntity(agentId, id);
    const worldActor = entity && worldActorIdentity(entity);
    if (worldActor && isNamedParticipantRole(worldActor.role)) continue;
    result.push(id);
  }
  return result;
}

export function queueNonHostPersonEntitiesForMemories(repository, agentId, memoryIds) {
  for (const entityId of listNonHostPersonEntityIdsForMemories(repository, agentId, memoryIds)) {
    repository.queuePersonProjection({ agentId, entityId });
  }
}

export function queueNonHostPersonEntitiesForMemoryChange(repository, agentId, memoryId, kind) {
  if (!repository.personStorageEnabled()) return;
  const affected = kind === 'utterance'
    ? [memoryId, ...repository.database.prepare(`SELECT DISTINCT other.memory_id AS id
        FROM memory_sources v JOIN memory_sources other ON other.source_id = v.source_id
        WHERE v.memory_id = ? AND v.relation = 'verbatim'`).all(memoryId).map(row => row.id)]
    : [memoryId];
  queueNonHostPersonEntitiesForMemories(repository, agentId, affected);
}

/** Fact, lexical, and cache changes share the caller's write transaction. */
export function syncPersonProjection(repository, { searchMemoryIds = [], ...changes } = {}) {
  const affected = syncPersonFactIndex(repository, changes);
  const search = new Set(searchMemoryIds);
  for (const [agentId, worlds] of affected) for (const [worldScope, ids] of worlds) {
    const scope = { worldScope, sourceView: null };
    // A holder's new name also changes qualified terms on the other endpoints.
    const related = new Set(ids);
    for (const row of expandPersonFacts(repository, agentId, ids, scope).facts) {
      related.add(row.holder_entity_id);
      if (row.counterpart_entity_id) related.add(row.counterpart_entity_id);
    }
    const connected = expandPersonFacts(repository, agentId, related, scope).entityIds;
    for (const item of repository.listEntityMemoryReferences({ agentId, entityIds: [...connected], statuses: ['active', 'superseded', 'archived', 'disputed'] })) {
      search.add(item.memoryId);
    }
  }
  const changed = syncPersonSearchEntries(repository, search);
  if (affected.size || changed) repository.database.exec(`UPDATE memory_meta SET value=lower(hex(randomblob(16)))
    WHERE key='retrieval-entity-revision'`);
}
