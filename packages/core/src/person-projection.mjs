import { expandPersonFacts, syncPersonFactIndex } from './person-facts.mjs';
import { syncPersonSearchEntries } from './person-search.mjs';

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
