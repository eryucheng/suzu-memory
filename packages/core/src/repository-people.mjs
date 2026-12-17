import { normalizedEntityName, entityNameKey, entityNameKeys } from './entity-identity.mjs';
import { loadMemoryTemporaryActorChecker } from './event-source-contract.mjs';
import { randomUUID } from "node:crypto";
import { memoryConceptLabels, withSearchTransaction } from './search-index.mjs';
import { withParticipantIndexUpdate } from './embedding-invalidation.mjs';
import { hasPersonStorage, isPersonEntity, personWorldCompatible, readMemoryPersonSpans, isNamedParticipantRole, unresolvedPersonEntityId, worldActorIdentity } from './person-storage.mjs';
import { createPersonFactView, isReusablePersonName } from './person-view.mjs';
import { queueNonHostPersonEntitiesForMemories } from './person-projection.mjs';
import { actorBindingMethods } from './repository-actor-bindings.mjs';
import { relationshipMethods } from './repository-relationships.mjs';
import { clean, nowIso, json, parseJson, cleanStringList, normalizeNode } from './repository-shared.mjs';

export function normalizeEntity(row) {
  if (!row) return null;
  return {
    ...row,
    aliases: parseJson(row.aliases_json, []),
    metadata: parseJson(row.metadata_json, {}),
  };
}

export const personMethods = {
  ...actorBindingMethods,
  ...relationshipMethods,

  personStorageEnabled() {
    return this.personStorageReady ??= hasPersonStorage(this.database);
  },

  queuePersonProjection({ factId, searchId, agentId, entityId }) {
    if (!(factId || searchId || entityId) || !this.personStorageEnabled()) return;
    if (!this.transactionDepth) return this.transaction(() => this.queuePersonProjection({ factId, searchId, agentId, entityId }), { savepoint: true });
    const changes = this.personProjectionChanges ??= { facts: new Set(), search: new Set(), entities: new Map() };
    if (factId) changes.facts.add(factId);
    if (searchId) changes.search.add(searchId);
    if (entityId) {
      if (!changes.entities.has(agentId)) changes.entities.set(agentId, new Set());
      changes.entities.get(agentId).add(entityId);
    }
  },

  listMemoryPersonSpans(memoryId) {
    return this.personStorageEnabled() ? readMemoryPersonSpans(this.database, memoryId) : { title: [], content: [] };
  },

  readMemoryPersonText(memoryId, field) {
    if (!['title', 'content'].includes(field)) throw new RangeError('Unknown memory text field: ' + field);
    const memory = this.getMemory(memoryId);
    return memory && { text: memory[field], personSpans: this.listMemoryPersonSpans(memoryId)[field] };
  },

  listEntities(agentId, { kind = "", kinds } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedKind = clean(kind).toLocaleLowerCase("en-US");
    const kindKeys = normalizedKind ? [normalizedKind]
      : kinds?.map(value => clean(value).toLocaleLowerCase("en-US")).filter(Boolean);
    const rows = kindKeys
      ? this.database.prepare(`
        SELECT * FROM entities
        WHERE agent_id = ? AND kind IN (SELECT value FROM json_each(?))
        ORDER BY kind ASC, canonical_name ASC, id ASC
      `).all(normalizedAgentId, JSON.stringify(kindKeys))
      : this.database.prepare(`
        SELECT * FROM entities
        WHERE agent_id = ?
        ORDER BY kind ASC, canonical_name ASC, id ASC
      `).all(normalizedAgentId);
    return rows.map(normalizeEntity);
  },

  getEntity(agentId, entityId) {
    return normalizeEntity(this.database.prepare(`
      SELECT * FROM entities WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(entityId)));
  },

  findEntitiesByNames({ agentId, names, kind = '' }) {
    const keys = [...new Set(names.map(entityNameKey).filter(Boolean))];
    if (!keys.length) return [];
    return this.database.prepare(`SELECT DISTINCT entity.* FROM entity_names name
      JOIN entities entity ON entity.id = name.entity_id AND entity.agent_id = name.agent_id
      WHERE name.agent_id = ? AND name.name_key IN (SELECT value FROM json_each(?))
        ${kind ? 'AND name.kind = ?' : ''} ORDER BY entity.id`)
      .all(clean(agentId), JSON.stringify(keys), ...(kind ? [clean(kind)] : [])).map(normalizeEntity);
  },

  findEntitiesByName({ agentId, kind = '', name }) {
    return this.findEntitiesByNames({ agentId, kind, names: [name] });
  },

  findEntityByName(options) {
    const matches = this.findEntitiesByName(options);
    if (matches.length > 1) throw new Error(`Entity name is ambiguous for this Agent: ${normalizedEntityName(options.name)}`);
    return matches[0] || null;
  },

  findReusablePersonEntity({
    agentId,
    kind = 'person',
    name,
    aliases = [],
    world = {},
    excludeEntityIds = [],
    sourceView = null,
    sessionEntityIds = [],
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedKind = clean(kind).toLocaleLowerCase('en-US');
    if (!normalizedAgentId || !isPersonEntity({ kind: normalizedKind })) {
      return { status: 'ineligible', entity: null };
    }
    const rawCandidates = [name, ...(Array.isArray(aliases) ? aliases : [])];
    const lookupNames = [];
    const seenKeys = new Set();
    for (const raw of rawCandidates) {
      const key = entityNameKey(raw);
      if (!key || seenKeys.has(key) || !isReusablePersonName(key)) continue;
      seenKeys.add(key);
      lookupNames.push(raw);
    }
    if (!lookupNames.length) {
      return { status: 'ineligible', entity: null };
    }
    const excluded = new Set(cleanStringList(excludeEntityIds));
    const matches = this.findEntitiesByNames({ agentId: normalizedAgentId, kind: normalizedKind, names: lookupNames })
      .filter(entity => {
        if (excluded.has(entity.id)) return false;
        if (!personWorldCompatible(world, entity.metadata?.world || {})) return false;
        const worldActor = worldActorIdentity(entity);
        if (worldActor && (isNamedParticipantRole(worldActor.role)
          || !/^(?:entity:|unresolved-person-)/u.test(String(worldActor.key || '')))) return false;
        return true;
      });
    if (!matches.length) return { status: 'none', entity: null };

    const bindings = this.database.prepare(`
      WITH requested AS (SELECT value AS id FROM json_each(?))
      SELECT binding.entity_id, binding.actor_role, binding.actor_key
      FROM requested
      CROSS JOIN actor_entity_bindings binding
        ON binding.agent_id = ? AND binding.entity_id = requested.id
    `).all(JSON.stringify(matches.map(entity => entity.id)), normalizedAgentId);
    const disqualified = new Set();
    for (const binding of bindings) {
      if (isNamedParticipantRole(binding.actor_role)
        || !/^(?:entity:|unresolved-person-)/u.test(String(binding.actor_key || ''))) {
        disqualified.add(binding.entity_id);
      }
    }
    let candidates = matches.filter(entity => !disqualified.has(entity.id));
    if (!candidates.length) return { status: 'none', entity: null };

    if (sourceView) {
      const inSession = new Set(cleanStringList(sessionEntityIds));
      const checkIds = candidates.map(entity => entity.id).filter(id => !inSession.has(id));
      const visibleIds = new Set(inSession);
      if (checkIds.length) {
        const refs = this.listEntityMemoryReferences({
          agentId: normalizedAgentId,
          entityIds: checkIds,
          statuses: ['active', 'superseded', 'disputed', 'archived'],
        });
        for (const ref of refs) {
          if (sourceView.memoryIds.has(ref.memoryId)) visibleIds.add(ref.entityId);
        }
      }
      candidates = candidates.filter(entity => visibleIds.has(entity.id));
    }

    const isUnresolved = entity => entity.metadata?.resolution === 'unresolved';
    const placeholders = candidates.filter(isUnresolved);
    const confirmed = candidates.filter(entity => !isUnresolved(entity));
    if (!confirmed.length) return { status: 'none', entity: null };
    if (confirmed.length === 1) return { status: 'unique', entity: confirmed[0] };

    const { people } = createPersonFactView(this, normalizedAgentId, confirmed.map(entity => entity.id), { world, sourceView });
    const representatives = new Set(confirmed.map(entity => people.get(entity.id)?.representative || entity.id));
    if (representatives.size === 1) {
      const [repId] = representatives;
      const representative = confirmed.find(entity => entity.id === repId) || this.getEntity(normalizedAgentId, repId);
      if (representative && !excluded.has(representative.id) && !disqualified.has(representative.id) && !isUnresolved(representative)) {
        return { status: 'unique', entity: representative };
      }
    }

    if (seenKeys.size > 1) {
      const matchedByEntity = confirmed.map(entity => ({
        entity,
        matched: new Set(entityNameKeys(entity).filter(key => seenKeys.has(key))),
      }));
      const dominant = matchedByEntity.filter(({ entity, matched }) =>
        matchedByEntity.every(other => other.entity.id === entity.id
          || (matched.size > other.matched.size && [...other.matched].every(key => matched.has(key)))),
      );
      if (dominant.length === 1) {
        return { status: 'unique', entity: dominant[0].entity };
      }
    }

    const matchedName = lookupNames[0];
    const matchedKey = entityNameKey(matchedName);
    const unresolvedEntity = placeholders.find(entity => entityNameKey(entity.canonical_name) === matchedKey) || null;
    return { status: 'ambiguous', entities: confirmed, entity: null, matchedName, unresolvedEntity };
  },

  ensureUnresolvedPersonEntity({
    agentId,
    kind = 'person',
    name,
    world = {},
    existingPlaceholder = null,
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedKind = clean(kind).toLocaleLowerCase('en-US') || 'person';
    const normalizedName = normalizedEntityName(name);
    if (!normalizedAgentId || !isPersonEntity({ kind: normalizedKind }) || !normalizedName) {
      throw new Error('Unresolved person entity requires agentId, person kind, and name.');
    }
    if (existingPlaceholder && existingPlaceholder.kind === normalizedKind && existingPlaceholder.metadata?.resolution === 'unresolved') {
      return { entity: existingPlaceholder, wasCreated: false };
    }
    const targetWorld = world && Object.keys(world).length ? world : { reality: 'real' };
    const placeholderId = unresolvedPersonEntityId(normalizedAgentId, normalizedKind, normalizedName, targetWorld);
    const existing = this.getEntity(normalizedAgentId, placeholderId);
    if (existing && existing.kind === normalizedKind && existing.metadata?.resolution === 'unresolved') {
      return { entity: existing, wasCreated: false };
    }
    const entity = this.upsertEntity({
      id: placeholderId,
      agentId: normalizedAgentId,
      kind: normalizedKind,
      canonicalName: normalizedName,
      aliases: [],
      metadata: { world: targetWorld, resolution: 'unresolved' },
    });
    return { entity, wasCreated: true };
  },

  upsertEntity({
    id = "",
    agentId,
    kind,
    canonicalName,
    aliases = [],
    metadata = {},
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedKind = clean(kind).toLocaleLowerCase("en-US");
    const normalizedCanonicalName = normalizedEntityName(canonicalName);
    if (!normalizedAgentId || !normalizedKind || !normalizedCanonicalName) {
      throw new Error("Entity requires agentId, kind, and canonicalName.");
    }
    return this.transaction(() => {
      const entityId = clean(id) || `entity-${randomUUID()}`;
      const existing = this.getEntity(normalizedAgentId, entityId);
      if (!existing && this.database.prepare('SELECT 1 FROM entities WHERE id = ?').get(entityId)) {
        throw new Error('Entity id belongs to another Agent.');
      }
      if (existing && existing.kind !== normalizedKind) throw new Error('An existing entity cannot change its kind.');
      const storedCanonicalName = normalizedCanonicalName;
      const canonicalKey = entityNameKey(storedCanonicalName);
      const mergedAliases = [...(existing?.aliases || []),
        ...(existing && entityNameKey(existing.canonical_name) !== canonicalKey ? [existing.canonical_name] : []),
        ...(Array.isArray(aliases) ? aliases : [])].map(normalizedEntityName).filter((alias, index, values) =>
          alias && entityNameKey(alias) !== canonicalKey && values.findIndex(value => entityNameKey(value) === entityNameKey(alias)) === index);
      const write = () => {
        const timestamp = nowIso();
        this.database.prepare(`
          INSERT INTO entities (
            id, agent_id, kind, canonical_name, aliases_json,
            metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            kind = excluded.kind,
            canonical_name = excluded.canonical_name,
            aliases_json = excluded.aliases_json,
            metadata_json = excluded.metadata_json,
            updated_at = excluded.updated_at
        `).run(
          entityId,
          normalizedAgentId,
          normalizedKind,
          storedCanonicalName,
          json(mergedAliases, []),
          json({ ...(existing?.metadata || {}), ...metadata }, {}),
          existing?.created_at || timestamp,
          timestamp,
        );
        this.database.prepare('DELETE FROM entity_names WHERE entity_id = ?').run(entityId);
        const indexName = this.database.prepare('INSERT INTO entity_names(entity_id, agent_id, kind, name_key) VALUES (?, ?, ?, ?)');
        for (const key of entityNameKeys({ canonicalName: storedCanonicalName, aliases: mergedAliases })) indexName.run(entityId, normalizedAgentId, normalizedKind, key);
        const nameChanged = existing && (existing.canonical_name !== storedCanonicalName
          || JSON.stringify(existing.aliases) !== JSON.stringify(mergedAliases));
        if (nameChanged && existing.kind === 'concept') {
          const linked = this.database.prepare('SELECT DISTINCT memory_id FROM memory_entities WHERE entity_id=?').all(entityId);
          for (const row of linked) this.syncSearch(row.memory_id);
        }
        if (nameChanged && isPersonEntity(existing)) {
          this.queuePersonProjection({ agentId: normalizedAgentId, entityId });
        }
        return this.getEntity(normalizedAgentId, entityId);
      };
      return existing && existing.canonical_name !== storedCanonicalName
        && isNamedParticipantRole(worldActorIdentity(existing)?.role)
        ? withParticipantIndexUpdate(this, normalizedAgentId, entityId, write) : write();
    });
  },

  linkMemoryEntities({ memoryId, entityIds, role = "about" }) {
    const ids = cleanStringList(entityIds);
    if (!ids.length) return [];
    return this.transaction(() => {
      const memory = this.getMemory(memoryId);
      if (!memory) throw new Error("Memory entity link requires an existing memory.");
      const entities = this.database.prepare(`SELECT id, kind FROM entities WHERE agent_id = ?
        AND id IN (SELECT value FROM json_each(?))`).all(memory.agent_id, JSON.stringify(ids));
      if (entities.length !== ids.length) throw new Error("Memory entity link requires entities from the same Agent.");
      const insert = this.database.prepare(`INSERT INTO memory_entities (memory_id, entity_id, role, created_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(memory_id, entity_id, role) DO NOTHING`);
      const timestamp = nowIso(), normalizedRole = clean(role) || 'about';
      let conceptChanged = false;
      let personChanged = false;
      for (const entity of entities) {
        const changed = insert.run(memory.id, entity.id, normalizedRole, timestamp);
        if (changed.changes && entity.kind === 'concept') conceptChanged = true;
        if (changed.changes && isPersonEntity(entity)) {
          personChanged = true;
          this.queuePersonProjection({ searchId: memory.id });
        }
      }
      if (personChanged) queueNonHostPersonEntitiesForMemories(this, memory.agent_id, [memory.id]);
      if (conceptChanged) this.syncSearch(memory.id);
      return this.listMemoryEntities(memory.id).filter(entity => ids.includes(entity.id) && entity.link_role === normalizedRole);
    });
  },

  linkMemoryEntity({ memoryId, entityId, role = "about" }) {
    return this.linkMemoryEntities({ memoryId, entityIds: [entityId], role })[0];
  },

  unlinkMemoryEntity({ memoryId, entityId, role = "about" }) {
    return withSearchTransaction(this.database, () => {
      const entity = this.database.prepare('SELECT kind FROM entities WHERE id=?').get(clean(entityId));
      const changed = Number(this.database.prepare(`DELETE FROM memory_entities
        WHERE memory_id = ? AND entity_id = ? AND role = ?`)
        .run(clean(memoryId), clean(entityId), clean(role) || 'about').changes || 0);
      if (changed && entity?.kind === 'concept') this.syncSearch(clean(memoryId));
      if (changed && isPersonEntity(entity)) {
        this.queuePersonProjection({ searchId: clean(memoryId) });
        const memory = this.getMemory(clean(memoryId));
        if (memory) {
          const full = this.getEntity(memory.agent_id, clean(entityId));
          const worldActor = full && worldActorIdentity(full);
          const isHost = (worldActor && isNamedParticipantRole(worldActor.role))
            || this.listActorEntityBindings(memory.agent_id, { entityId: clean(entityId) })
              .some(binding => isNamedParticipantRole(binding.actor_role));
          if (!isHost) this.queuePersonProjection({ agentId: memory.agent_id, entityId: clean(entityId) });
        }
      }
      return changed;
    });
  },

  listMemoryConceptLabels({ agentId, memoryIds }) {
    return memoryConceptLabels(this.database, clean(agentId), cleanStringList(memoryIds));
  },

  listMemoryEntities(memoryId) {
    return this.database.prepare(`
      SELECT entity.*, link.role AS link_role, link.created_at AS linked_at
      FROM memory_entities AS link
      JOIN entities AS entity ON entity.id = link.entity_id
      WHERE link.memory_id = ?
      ORDER BY link.role ASC, entity.canonical_name ASC, entity.id ASC
    `).all(clean(memoryId)).map(normalizeEntity);
  },

  listEntityMemories({ agentId, entityId, statuses = ["active"], kinds = [] }) {
    const normalizedStatuses = [...new Set(statuses.map(clean).filter(Boolean))];
    if (!normalizedStatuses.length) return [];
    const kindFilter = kinds.length ? `AND memory.kind IN (${kinds.map(() => '?').join(', ')})` : '';
    return this.database.prepare(`
      SELECT memory.*, link.role AS entity_role
      FROM memory_entities AS link
      JOIN memory_nodes AS memory ON memory.id = link.memory_id
      WHERE memory.agent_id = ? AND link.entity_id = ?
        AND memory.status IN (${normalizedStatuses.map(() => "?").join(", ")})
        ${kindFilter}
      ORDER BY COALESCE(memory.event_start, memory.known_at, memory.recorded_at) DESC,
        memory.updated_at DESC
    `).all(
      clean(agentId),
      clean(entityId),
      ...normalizedStatuses,
      ...kinds,
    ).map(normalizeNode);
  },

  listEntityMemoryReferences({ agentId, entityIds, statuses = ['active'], eligibleMemoryIds = null }) {
    const ids = cleanStringList(entityIds);
    const eligible = eligibleMemoryIds === null ? null : cleanStringList([...eligibleMemoryIds]);
    const states = statuses === null && eligible !== null ? null : cleanStringList(statuses);
    if (!ids.length || (states && !states.length) || (eligible && !eligible.length)) return [];
    const stateClause = states ? 'AND memory.status IN (SELECT value FROM json_each(?))' : '';
    const scope = eligible === null ? '' : 'AND memory.id IN (SELECT value FROM json_each(?))';
    const parameters = [clean(agentId), ...(states ? [JSON.stringify(states)] : []), ...(eligible === null ? [] : [JSON.stringify(eligible)])];
    const includeSpans = this.personStorageEnabled();
    const rows = this.database.prepare(`WITH requested AS (SELECT value AS id FROM json_each(?)), refs AS (
      SELECT link.entity_id AS entityId, link.memory_id AS memoryId, 'direct' AS source, '' AS actorRole, '' AS actorKey
      FROM requested CROSS JOIN memory_entities link ON link.entity_id=requested.id
      CROSS JOIN entities entity ON entity.id=link.entity_id AND entity.agent_id=?
      ${includeSpans ? `UNION
      SELECT span.entity_id AS entityId, span.memory_id AS memoryId, 'direct' AS source, '' AS actorRole, '' AS actorKey
      FROM requested CROSS JOIN memory_person_spans span ON span.entity_id=requested.id AND span.agent_id=?` : ''}
      UNION
      SELECT binding.entity_id AS entityId, role.memory_id AS memoryId, 'actor' AS source,
        role.actor_role AS actorRole, role.actor_key AS actorKey
      FROM requested CROSS JOIN actor_entity_bindings binding ON binding.entity_id=requested.id AND binding.agent_id=?
      CROSS JOIN memory_actor_roles role ON role.agent_id=binding.agent_id
        AND role.actor_role=binding.actor_role AND role.actor_key=binding.actor_key
      UNION
      SELECT entity.id AS entityId, role.memory_id AS memoryId, 'actor' AS source,
        role.actor_role AS actorRole, role.actor_key AS actorKey
      FROM requested CROSS JOIN entities entity ON entity.id=requested.id AND entity.agent_id=?
      CROSS JOIN memory_actor_roles role ON role.agent_id=entity.agent_id
        AND role.actor_role=json_extract(entity.metadata_json,'$.actorRole')
        AND role.actor_key=json_extract(entity.metadata_json,'$.actorKey') AND role.role='speaker'
      CROSS JOIN memory_nodes utterance ON utterance.id=role.memory_id AND utterance.kind='utterance'
        AND utterance.world_id=json_extract(entity.metadata_json,'$.world.worldId')
        AND utterance.world_frame=json_extract(entity.metadata_json,'$.world.worldFrame')
      WHERE entity.kind IN ('person','agent'))
      SELECT refs.* FROM refs CROSS JOIN memory_nodes memory ON memory.id=refs.memoryId
      WHERE memory.agent_id=? ${stateClause} ${scope}
      ORDER BY entityId, memoryId, source`).all(JSON.stringify(ids),
      ...Array(includeSpans ? 4 : 3).fill(clean(agentId)), ...parameters);
    const actorRows = rows.filter(row => row.source === 'actor');
    const isTemporary = actorRows.length
      ? loadMemoryTemporaryActorChecker(this.database, clean(agentId), actorRows.map(row => row.memoryId))
      : null;
    const deduplicated = new Map();
    for (const row of rows) {
      if (row.source === 'actor' && isTemporary?.(row.memoryId, row.actorRole, row.actorKey)) continue;
      const key = `${row.entityId}\u001f${row.memoryId}\u001f${row.source}`;
      if (!deduplicated.has(key)) deduplicated.set(key, { entityId: row.entityId, memoryId: row.memoryId, source: row.source });
    }
    return [...deduplicated.values()];
  },
};
