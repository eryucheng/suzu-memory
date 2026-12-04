import { normalizedEntityName, entityNameKey, entityNameKeys } from './entity-identity.mjs';
import { randomUUID } from "node:crypto";
import { memoryConceptLabels, withSearchTransaction } from './search-index.mjs';
import { withParticipantIndexUpdate } from './embedding-invalidation.mjs';
import { currentDisputeAnchorSql } from './memory-disputes.mjs';
import { executionEventSourceView } from './event-source-execution.mjs';
import { actorEntityId, hasPersonStorage, isPersonEntity, readMemoryPersonSpans,
  REPORTED_COUNTERPART_INDEX, isNamedParticipantRole, worldActorIdentity } from './person-storage.mjs';
import { MEMORY_ACTOR_ROLES, SUBJECT_ROLES, WORLD_FRAMES } from "./ontology.mjs";
import { clean, nowIso, json, canonicalJson, parseJson, bounded,
  unitInterval, cleanStringList, stableId, normalizeNode } from './repository-shared.mjs';

function normalizeMemoryRole(row) {
  if (!row) return null;
  return {
    ...row,
    is_primary: Boolean(row.is_primary),
    confidence: Number(row.confidence),
    metadata: parseJson(row.metadata_json, {}),
  };
}

export function normalizeEntity(row) {
  if (!row) return null;
  return {
    ...row,
    aliases: parseJson(row.aliases_json, []),
    metadata: parseJson(row.metadata_json, {}),
  };
}

function normalizeActorEntityBinding(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseJson(row.metadata_json, {}),
  };
}

function normalizeMemoryActorEntity(row) {
  if (!row) return null;
  return {
    role: row.memory_role,
    actorRole: row.actor_role,
    actorKey: row.actor_key,
    displayName: row.actor_display_name || row.canonical_name,
    isPrimary: Boolean(row.is_primary),
    confidence: Number(row.confidence),
    entity: normalizeEntity({
      id: row.entity_id,
      agent_id: row.entity_agent_id,
      kind: row.entity_kind,
      canonical_name: row.canonical_name,
      aliases_json: row.aliases_json,
      metadata_json: row.entity_metadata_json,
      created_at: row.entity_created_at,
      updated_at: row.entity_updated_at,
    }),
  };
}

function normalizeRelationship(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseJson(row.metadata_json, {}),
  };
}

function normalizeRelationshipMember(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseJson(row.membership_metadata_json ?? row.metadata_json, {}),
    entity: row.entity_id ? normalizeEntity({
      id: row.entity_id,
      agent_id: row.entity_agent_id ?? row.agent_id,
      kind: row.entity_kind,
      canonical_name: row.canonical_name,
      aliases_json: row.aliases_json,
      metadata_json: row.entity_metadata_json,
      created_at: row.entity_created_at,
      updated_at: row.entity_updated_at,
    }) : null,
  };
}

function normalizeMemoryRelationshipMembership(row) {
  if (!row) return null;
  return {
    ...row,
    confidence: Number(row.confidence),
    metadata: parseJson(row.membership_metadata_json ?? row.metadata_json, {}),
  };
}

export const personMethods = {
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

  upsertMemoryRole({
    memoryId,
    agentId,
    role,
    actorRole,
    actorKey = "",
    isPrimary = false,
    confidence = 1,
    provenance = "",
    metadata = {},
  }) {
    const normalizedMemoryId = clean(memoryId);
    const normalizedAgentId = clean(agentId);
    const normalizedRole = clean(role);
    const normalizedActorRole = clean(actorRole);
    const normalizedActorKey = clean(actorKey);
    const memory = this.getMemory(normalizedMemoryId);
    if (!memory || memory.agent_id !== normalizedAgentId) {
      throw new Error("Memory role requires an existing memory for the same Agent.");
    }
    if (!MEMORY_ACTOR_ROLES.includes(normalizedRole)) {
      throw new Error(`Unknown memory actor role: ${normalizedRole || "(empty)"}.`);
    }
    if (!SUBJECT_ROLES.includes(normalizedActorRole)) {
      throw new Error(`Unknown actor identity role: ${normalizedActorRole || "(empty)"}.`);
    }
    if (!["world", "unknown"].includes(normalizedActorRole) && !normalizedActorKey) {
      throw new Error("Memory actor role requires actorKey.");
    }
    const updatesPeople = !this.transactionDepth && this.personStorageEnabled()
      && Boolean(this.getActorEntityBinding({ agentId: normalizedAgentId, actorRole: normalizedActorRole, actorKey: normalizedActorKey }));
    const write = () => {
      const timestamp = nowIso();
      this.database.prepare(`
        INSERT INTO memory_actor_roles (
          memory_id, agent_id, role, actor_role, actor_key,
          is_primary, confidence, provenance, metadata_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(memory_id, role, actor_role, actor_key) DO UPDATE SET
          is_primary = excluded.is_primary,
          confidence = excluded.confidence,
          provenance = excluded.provenance,
          metadata_json = excluded.metadata_json,
          updated_at = excluded.updated_at
      `).run(
        normalizedMemoryId,
        normalizedAgentId,
        normalizedRole,
        normalizedActorRole,
        normalizedActorKey,
        isPrimary ? 1 : 0,
        bounded(confidence, 1),
        clean(provenance),
        json(metadata, {}),
        timestamp,
        timestamp,
      );
      if (this.transactionDepth) this.queuePersonProjection({ searchId: normalizedMemoryId });
      return normalizeMemoryRole(this.database.prepare(`
        SELECT * FROM memory_actor_roles
        WHERE memory_id = ? AND role = ? AND actor_role = ? AND actor_key = ?
      `).get(normalizedMemoryId, normalizedRole, normalizedActorRole, normalizedActorKey));
    };
    return updatesPeople ? this.transaction(write, { savepoint: true }) : write();
  },

  syncPrimarySubjectRole({ memoryId, agentId, actorRole, actorKey = "" }) {
    this.database.prepare(`
      DELETE FROM memory_actor_roles
      WHERE memory_id = ? AND role = 'subject' AND is_primary = 1
    `).run(memoryId);
    if (!SUBJECT_ROLES.includes(actorRole) || actorRole === "unknown") return null;
    return this.upsertMemoryRole({
      memoryId,
      agentId,
      role: "subject",
      actorRole,
      actorKey,
      isPrimary: true,
      confidence: 1,
      provenance: "memory-node-subject",
    });
  },

  listMemoryRoles(memoryId) {
    return this.database.prepare(`
      SELECT * FROM memory_actor_roles
      WHERE memory_id = ?
      ORDER BY is_primary DESC, role ASC, actor_role ASC, actor_key ASC
    `).all(memoryId).map(normalizeMemoryRole);
  },

  deleteMemoryRoles({
    agentId,
    memoryId,
    role = "",
    actorRole = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedMemoryId = clean(memoryId);
    if (!normalizedAgentId || !normalizedMemoryId) {
      throw new Error("Deleting memory roles requires agentId and memoryId.");
    }
    const memory = this.getMemory(normalizedMemoryId);
    if (!memory || memory.agent_id !== normalizedAgentId) {
      throw new Error("Memory roles can only be deleted from the same Agent.");
    }
    const clauses = ["agent_id = ?", "memory_id = ?"];
    const parameters = [normalizedAgentId, normalizedMemoryId];
    if (clean(role)) {
      clauses.push("role = ?");
      parameters.push(clean(role));
    }
    if (clean(actorRole)) {
      clauses.push("actor_role = ?");
      parameters.push(clean(actorRole));
    }
    return this.transaction(() => {
      const changes = this.database.prepare(`DELETE FROM memory_actor_roles WHERE ${clauses.join(" AND ")}`)
        .run(...parameters).changes;
      if (changes) this.queuePersonProjection({ searchId: normalizedMemoryId });
      return Number(changes);
    }, { savepoint: true });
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
        if (existing?.kind === 'concept' && (existing.canonical_name !== storedCanonicalName
          || JSON.stringify(existing.aliases) !== JSON.stringify(mergedAliases))) {
          const linked = this.database.prepare('SELECT DISTINCT memory_id FROM memory_entities WHERE entity_id=?').all(entityId);
          for (const row of linked) this.syncSearch(row.memory_id);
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
      for (const entity of entities) {
        const changed = insert.run(memory.id, entity.id, normalizedRole, timestamp);
        if (changed.changes && entity.kind === 'concept') conceptChanged = true;
        if (changed.changes && isPersonEntity(entity)) this.queuePersonProjection({ searchId: memory.id });
      }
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
      if (changed && isPersonEntity(entity)) this.queuePersonProjection({ searchId: clean(memoryId) });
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
    // Keep actor lookup anchored at the requested binding, so the role index
    // uses actor_role/actor_key instead of visiting every role of the Agent.
    return this.database.prepare(`WITH requested AS (SELECT value AS id FROM json_each(?)), refs AS (
      SELECT link.entity_id AS entityId, link.memory_id AS memoryId, 'direct' AS source
      FROM requested CROSS JOIN memory_entities link ON link.entity_id=requested.id
      CROSS JOIN entities entity ON entity.id=link.entity_id AND entity.agent_id=?
      ${includeSpans ? `UNION
      SELECT span.entity_id AS entityId, span.memory_id AS memoryId, 'direct' AS source
      FROM requested CROSS JOIN memory_person_spans span ON span.entity_id=requested.id AND span.agent_id=?` : ''}
      UNION
      SELECT binding.entity_id AS entityId, role.memory_id AS memoryId, 'actor' AS source
      FROM requested CROSS JOIN actor_entity_bindings binding ON binding.entity_id=requested.id AND binding.agent_id=?
      CROSS JOIN memory_actor_roles role ON role.agent_id=binding.agent_id
        AND role.actor_role=binding.actor_role AND role.actor_key=binding.actor_key
      UNION
      SELECT entity.id AS entityId, role.memory_id AS memoryId, 'actor' AS source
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
  },

  getActorEntityBinding({ agentId, actorRole, actorKey }) {
    return normalizeActorEntityBinding(this.database.prepare(`
      SELECT * FROM actor_entity_bindings
      WHERE agent_id = ? AND actor_role = ? AND actor_key = ?
    `).get(clean(agentId), clean(actorRole), clean(actorKey)));
  },

  listActorEntityBindings(agentId, { actorRole = "", entityId = "" } = {}) {
    const clauses = ["binding.agent_id = ?"];
    const parameters = [clean(agentId)];
    if (clean(actorRole)) {
      clauses.push("binding.actor_role = ?");
      parameters.push(clean(actorRole));
    }
    if (clean(entityId)) {
      clauses.push("binding.entity_id = ?");
      parameters.push(clean(entityId));
    }
    return this.database.prepare(`
      SELECT binding.*
      FROM actor_entity_bindings AS binding
      WHERE ${clauses.join(" AND ")}
      ORDER BY binding.actor_role ASC, binding.actor_key ASC
    `).all(...parameters).map(normalizeActorEntityBinding);
  },

  bindActorEntity({
    agentId,
    actorRole,
    actorKey,
    entityId,
    displayName = "",
    provenance = "",
    metadata = {},
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedActorRole = clean(actorRole);
    const normalizedActorKey = clean(actorKey);
    const normalizedEntityId = clean(entityId);
    if (!normalizedAgentId || !["user", "agent", "other"].includes(normalizedActorRole)
      || !normalizedActorKey || !normalizedEntityId) {
      throw new Error("Actor entity binding requires a personal actor and entity.");
    }
    const entity = this.getEntity(normalizedAgentId, normalizedEntityId);
    if (!entity) throw new Error("Actor entity binding requires an entity from the same Agent.");
    const normalizedDisplayName = normalizedEntityName(displayName) || entity.canonical_name;
    const existing = this.getActorEntityBinding({
      agentId: normalizedAgentId,
      actorRole: normalizedActorRole,
      actorKey: normalizedActorKey,
    });
    if (existing && existing.entity_id !== normalizedEntityId) {
      throw new Error("Actor identity is already bound to another entity.");
    }
    const normalizedProvenance = clean(provenance);
    const normalizedMetadata = metadata ?? {};
    if (existing
      && existing.display_name === normalizedDisplayName
      && existing.provenance === normalizedProvenance
      && canonicalJson(existing.metadata, {}) === canonicalJson(normalizedMetadata, {})) {
      return existing;
    }
    const write = () => this.transaction(() => {
      const timestamp = nowIso();
      this.database.prepare(`
        INSERT INTO actor_entity_bindings (
          agent_id, actor_role, actor_key, entity_id, display_name,
          provenance, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id, actor_role, actor_key) DO UPDATE SET
          display_name = excluded.display_name,
          provenance = excluded.provenance,
          metadata_json = excluded.metadata_json,
          updated_at = excluded.updated_at
      `).run(
        normalizedAgentId,
        normalizedActorRole,
        normalizedActorKey,
        normalizedEntityId,
        normalizedDisplayName,
        normalizedProvenance,
        json(normalizedMetadata, {}),
        existing?.created_at || timestamp,
        timestamp,
      );
      if (isPersonEntity(entity) && this.personStorageEnabled()) {
        this.queuePersonProjection({ agentId: normalizedAgentId, entityId: normalizedEntityId });
        if (!existing) {
          const actor = [normalizedAgentId, normalizedActorRole, normalizedActorKey];
          const affected = this.database.prepare(`SELECT id FROM memory_nodes INDEXED BY idx_nodes_agent_state_identity_recorded
            WHERE agent_id=? AND subject_role=? AND subject_key=?
              AND state_family IN ('identity','relationship') AND representation_layer='reported'
            UNION ALL
            SELECT id FROM memory_nodes INDEXED BY ${REPORTED_COUNTERPART_INDEX}
            WHERE agent_id=? AND json_extract(metadata_json,'$.reportedStateDraft.counterpart.role')=?
              AND json_extract(metadata_json,'$.reportedStateDraft.counterpart.key')=?
              AND state_family='relationship' AND representation_layer='reported'`).all(...actor, ...actor);
          for (const { id } of affected) this.queuePersonProjection({ factId: id });
        }
      }
      return this.getActorEntityBinding({
        agentId: normalizedAgentId,
        actorRole: normalizedActorRole,
        actorKey: normalizedActorKey,
      });
    }, { savepoint: true });
    return isNamedParticipantRole(normalizedActorRole) && existing?.display_name !== normalizedDisplayName
      ? withParticipantIndexUpdate(this, normalizedAgentId, normalizedEntityId, write) : write();
  },

  ensureActorEntity({
    agentId,
    actorRole,
    actorKey,
    displayName,
    aliases = [],
    provenance = "",
    metadata = {},
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedActorRole = clean(actorRole);
    const normalizedActorKey = clean(actorKey);
    const normalizedDisplayName = normalizedEntityName(displayName);
    if (!normalizedAgentId || !["user", "agent", "other"].includes(normalizedActorRole)
      || !normalizedActorKey || !normalizedDisplayName) {
      throw new Error("Actor entity requires agentId, personal actor identity, and displayName.");
    }
    const bound = this.getActorEntityBinding({
      agentId: normalizedAgentId,
      actorRole: normalizedActorRole,
      actorKey: normalizedActorKey,
    });
    if (bound) {
      const entity = this.getEntity(normalizedAgentId, bound.entity_id);
      if (!entity) throw new Error("Actor entity binding points to a missing entity.");
      const canonicalKey = entityNameKey(normalizedDisplayName);
      const desiredAliases = [...entity.aliases,
        ...(entityNameKey(entity.canonical_name) !== canonicalKey ? [entity.canonical_name] : []),
        ...(Array.isArray(aliases) ? aliases : [])].map(normalizedEntityName).filter((alias, index, values) =>
          alias && entityNameKey(alias) !== canonicalKey && values.findIndex(value => entityNameKey(value) === entityNameKey(alias)) === index);
      const desiredEntityMetadata = { ...entity.metadata, ...metadata };
      const updated = entity.canonical_name === normalizedDisplayName && canonicalJson(entity.aliases, []) === canonicalJson(desiredAliases, [])
        && canonicalJson(entity.metadata, {}) === canonicalJson(desiredEntityMetadata, {})
        ? entity
        : this.upsertEntity({
          id: entity.id,
          agentId: normalizedAgentId,
          kind: entity.kind,
          canonicalName: normalizedDisplayName,
          aliases: desiredAliases,
          metadata: desiredEntityMetadata,
        });
      const binding = this.bindActorEntity({
        agentId: normalizedAgentId,
        actorRole: normalizedActorRole,
        actorKey: normalizedActorKey,
        entityId: updated.id,
        displayName: normalizedDisplayName,
        provenance: clean(provenance) || bound.provenance,
        metadata: { ...bound.metadata, ...metadata },
      });
      return { entity: updated, binding, wasCreated: false };
    }
    const referenced = normalizedActorRole === 'other' && normalizedActorKey.startsWith('entity:')
      && this.getEntity(normalizedAgentId, normalizedActorKey.slice(7));
    if (isPersonEntity(referenced)) {
      const binding = this.bindActorEntity({ agentId: normalizedAgentId, actorRole: normalizedActorRole,
        actorKey: normalizedActorKey, entityId: referenced.id, displayName: normalizedDisplayName, provenance, metadata });
      return { entity: referenced, binding, wasCreated: false };
    }
    const entity = this.upsertEntity({
      id: actorEntityId(normalizedAgentId, normalizedActorRole, normalizedActorKey),
      agentId: normalizedAgentId, kind: normalizedActorRole === 'agent' ? 'agent' : 'person',
      canonicalName: normalizedDisplayName, aliases,
      metadata: { actorRole: normalizedActorRole, actorKey: normalizedActorKey, ...metadata },
    });
    const binding = this.bindActorEntity({
      agentId: normalizedAgentId,
      actorRole: normalizedActorRole,
      actorKey: normalizedActorKey,
      entityId: entity.id,
      displayName: normalizedDisplayName,
      provenance,
      metadata,
    });
    return { entity, binding, wasCreated: true };
  },

  listMemoryActorEntities(memoryId) {
    return this.database.prepare(`
      SELECT role.role AS memory_role, role.actor_role, role.actor_key,
             role.is_primary, role.confidence,
             binding.display_name AS actor_display_name,
             entity.id AS entity_id, entity.agent_id AS entity_agent_id,
             entity.kind AS entity_kind, entity.canonical_name,
             entity.aliases_json, entity.metadata_json AS entity_metadata_json,
             entity.created_at AS entity_created_at,
             entity.updated_at AS entity_updated_at
      FROM memory_actor_roles AS role
      JOIN actor_entity_bindings AS binding
        ON binding.agent_id = role.agent_id
       AND binding.actor_role = role.actor_role
       AND binding.actor_key = role.actor_key
      JOIN entities AS entity
        ON entity.id = binding.entity_id AND entity.agent_id = binding.agent_id
      WHERE role.memory_id = ?
      ORDER BY role.is_primary DESC, role.role ASC,
               entity.canonical_name ASC, entity.id ASC
    `).all(clean(memoryId)).map(normalizeMemoryActorEntity);
  },

  listActorEntityMemories({ agentId, entityId, statuses = ["active"] }) {
    const normalizedStatuses = [...new Set(statuses.map(clean).filter(Boolean))];
    if (!normalizedStatuses.length) return [];
    return this.database.prepare(`
      SELECT memory.*, role.role AS actor_memory_role,
             role.actor_role AS actor_identity_role,
             role.actor_key AS actor_identity_key,
             role.is_primary AS actor_is_primary,
             role.confidence AS actor_confidence
      FROM actor_entity_bindings AS binding
      JOIN memory_actor_roles AS role
        ON role.agent_id = binding.agent_id
       AND role.actor_role = binding.actor_role
       AND role.actor_key = binding.actor_key
      JOIN memory_nodes AS memory
        ON memory.id = role.memory_id AND memory.agent_id = role.agent_id
      WHERE binding.agent_id = ? AND binding.entity_id = ?
        AND memory.status IN (${normalizedStatuses.map(() => "?").join(", ")})
      ORDER BY COALESCE(memory.event_start, memory.known_at, memory.recorded_at) DESC,
               memory.updated_at DESC, role.role ASC
    `).all(
      clean(agentId),
      clean(entityId),
      ...normalizedStatuses,
    ).map((row) => ({
      ...normalizeNode(row),
      actorMemoryRole: row.actor_memory_role,
      actorIdentityRole: row.actor_identity_role,
      actorIdentityKey: row.actor_identity_key,
      actorIsPrimary: Boolean(row.actor_is_primary),
      actorConfidence: Number(row.actor_confidence),
    }));
  },

  getRelationship(agentId, relationshipId) {
    const relationship = normalizeRelationship(this.database.prepare(`
      SELECT * FROM relationships WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(relationshipId)));
    if (!relationship) return null;
    return {
      ...relationship,
      members: this.listRelationshipMembers(relationship.id),
    };
  },

  findRelationshipByKey(agentId, relationshipKey) {
    const row = this.database.prepare(`
      SELECT id FROM relationships WHERE agent_id = ? AND relationship_key = ?
    `).get(clean(agentId), clean(relationshipKey));
    return row ? this.getRelationship(agentId, row.id) : null;
  },

  listRelationships(agentId, { statuses = ["active"] } = {}) {
    const normalizedStatuses = [...new Set(statuses.map(clean).filter(Boolean))];
    if (!normalizedStatuses.length) return [];
    return this.database.prepare(`
      SELECT * FROM relationships
      WHERE agent_id = ? AND status IN (${normalizedStatuses.map(() => "?").join(", ")})
      ORDER BY updated_at DESC, relationship_key ASC
    `).all(clean(agentId), ...normalizedStatuses).map((row) => ({
      ...normalizeRelationship(row),
      members: this.listRelationshipMembers(row.id),
    }));
  },

  upsertRelationship({
    id = "",
    agentId,
    relationshipKey,
    kind = "dyad",
    label = "关系",
    worldId = "relationship",
    worldFrame = "relational",
    status = "active",
    metadata = {},
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedKey = clean(relationshipKey).toLocaleLowerCase("en-US");
    const normalizedKind = clean(kind) || "dyad";
    const normalizedLabel = clean(label) || "关系";
    const normalizedWorldId = clean(worldId) || "relationship";
    const normalizedWorldFrame = clean(worldFrame) || "relational";
    const normalizedStatus = clean(status) || "active";
    if (!normalizedAgentId || !normalizedKey
      || !["dyad", "group"].includes(normalizedKind)
      || !WORLD_FRAMES.includes(normalizedWorldFrame)
      || !["active", "archived", "deleted"].includes(normalizedStatus)) {
      throw new Error("Relationship requires a valid Agent, key, kind, world, and status.");
    }
    const existing = this.findRelationshipByKey(normalizedAgentId, normalizedKey);
    const requestedId = clean(id);
    if (existing && requestedId && existing.id !== requestedId) {
      throw new Error("Relationship key already belongs to another relationship id.");
    }
    const relationshipId = existing?.id || requestedId || stableId(
      "relationship",
      normalizedAgentId,
      normalizedKey,
    );
    const owner = this.database.prepare(`SELECT agent_id FROM relationships WHERE id = ?`)
      .get(relationshipId);
    if (owner && owner.agent_id !== normalizedAgentId) {
      throw new Error("Relationship id already belongs to another Agent.");
    }
    const mergedMetadata = { ...(existing?.metadata || {}), ...metadata };
    if (existing
      && existing.kind === normalizedKind
      && existing.label === normalizedLabel
      && existing.world_id === normalizedWorldId
      && existing.world_frame === normalizedWorldFrame
      && existing.status === normalizedStatus
      && canonicalJson(existing.metadata, {}) === canonicalJson(mergedMetadata, {})) {
      return existing;
    }
    const timestamp = nowIso();
    this.database.prepare(`
      INSERT INTO relationships (
        id, agent_id, relationship_key, kind, label,
        world_id, world_frame, status, metadata_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        relationship_key = excluded.relationship_key,
        kind = excluded.kind,
        label = excluded.label,
        world_id = excluded.world_id,
        world_frame = excluded.world_frame,
        status = excluded.status,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at
    `).run(
      relationshipId,
      normalizedAgentId,
      normalizedKey,
      normalizedKind,
      normalizedLabel,
      normalizedWorldId,
      normalizedWorldFrame,
      normalizedStatus,
      json(mergedMetadata, {}),
      existing?.created_at || timestamp,
      timestamp,
    );
    return this.getRelationship(normalizedAgentId, relationshipId);
  },

  addRelationshipMember({
    agentId,
    relationshipId,
    entityId,
    memberRole = "member",
    provenance = "",
    metadata = {},
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedRelationshipId = clean(relationshipId);
    const normalizedEntityId = clean(entityId);
    const normalizedMemberRole = clean(memberRole) || "member";
    const relationship = this.getRelationship(normalizedAgentId, normalizedRelationshipId);
    const entity = this.getEntity(normalizedAgentId, normalizedEntityId);
    if (!relationship || !entity || !normalizedMemberRole) {
      throw new Error("Relationship member requires a relationship and entity from the same Agent.");
    }
    const existing = relationship.members.find((member) => member.entity_id === normalizedEntityId);
    const normalizedProvenance = clean(provenance);
    const normalizedMetadata = metadata ?? {};
    if (existing
      && existing.member_role === normalizedMemberRole
      && existing.provenance === normalizedProvenance
      && canonicalJson(existing.metadata, {}) === canonicalJson(normalizedMetadata, {})) {
      return existing;
    }
    const timestamp = nowIso();
    this.database.prepare(`
      INSERT INTO relationship_members (
        relationship_id, agent_id, entity_id, member_role,
        provenance, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(relationship_id, entity_id) DO UPDATE SET
        member_role = excluded.member_role,
        provenance = excluded.provenance,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at
    `).run(
      normalizedRelationshipId,
      normalizedAgentId,
      normalizedEntityId,
      normalizedMemberRole,
      normalizedProvenance,
      json(normalizedMetadata, {}),
      existing?.created_at || timestamp,
      timestamp,
    );
    return this.listRelationshipMembers(normalizedRelationshipId)
      .find((member) => member.entity_id === normalizedEntityId);
  },

  listRelationshipMembers(relationshipId) {
    return this.database.prepare(`
      SELECT member.relationship_id, member.agent_id, member.entity_id,
             member.member_role, member.provenance,
             member.metadata_json AS membership_metadata_json,
             member.created_at, member.updated_at,
             entity.agent_id AS entity_agent_id, entity.kind AS entity_kind,
             entity.canonical_name, entity.aliases_json,
             entity.metadata_json AS entity_metadata_json,
             entity.created_at AS entity_created_at,
             entity.updated_at AS entity_updated_at
      FROM relationship_members AS member
      JOIN entities AS entity
        ON entity.id = member.entity_id AND entity.agent_id = member.agent_id
      WHERE member.relationship_id = ?
      ORDER BY member.member_role ASC, entity.canonical_name ASC, entity.id ASC
    `).all(clean(relationshipId)).map(normalizeRelationshipMember);
  },

  linkMemoryToRelationship({
    agentId,
    memoryId,
    relationshipId,
    membershipType = "about",
    confidence = 1,
    provenance = "",
    metadata = {},
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedMemoryId = clean(memoryId);
    const normalizedRelationshipId = clean(relationshipId);
    const normalizedType = clean(membershipType) || "about";
    const allowedTypes = [
      "about", "shared_experience", "relationship_state",
      "affective_association", "commitment", "milestone",
    ];
    const memory = this.getMemory(normalizedMemoryId);
    const relationship = this.getRelationship(normalizedAgentId, normalizedRelationshipId);
    if (!memory || memory.agent_id !== normalizedAgentId || !relationship
      || !allowedTypes.includes(normalizedType)) {
      throw new Error("Memory relationship membership is invalid or crosses Agent boundaries.");
    }
    const timestamp = nowIso();
    this.database.prepare(`
      INSERT INTO memory_relationship_memberships (
        memory_id, relationship_id, agent_id, membership_type,
        confidence, provenance, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(memory_id, relationship_id, membership_type) DO NOTHING
    `).run(
      normalizedMemoryId,
      normalizedRelationshipId,
      normalizedAgentId,
      normalizedType,
      unitInterval(confidence, "Relationship membership confidence"),
      clean(provenance),
      json(metadata, {}),
      timestamp,
      timestamp,
    );
    return this.listMemoryRelationships(normalizedMemoryId).find((item) => (
      item.relationship_id === normalizedRelationshipId
      && item.membership_type === normalizedType
    ));
  },

  unlinkMemoryFromRelationship({
    agentId,
    memoryId,
    relationshipId,
    membershipType = "",
    provenance = "",
  }) {
    const clauses = ["agent_id = ?", "memory_id = ?", "relationship_id = ?"];
    const parameters = [clean(agentId), clean(memoryId), clean(relationshipId)];
    if (clean(membershipType)) {
      clauses.push("membership_type = ?");
      parameters.push(clean(membershipType));
    }
    if (clean(provenance)) {
      clauses.push("provenance = ?");
      parameters.push(clean(provenance));
    }
    return Number(this.database.prepare(`
      DELETE FROM memory_relationship_memberships WHERE ${clauses.join(" AND ")}
    `).run(...parameters).changes || 0);
  },

  listMemoryRelationships(memoryId) {
    return this.database.prepare(`
      SELECT membership.memory_id, membership.relationship_id,
             membership.agent_id, membership.membership_type,
             membership.confidence, membership.provenance,
             membership.metadata_json AS membership_metadata_json,
             membership.created_at, membership.updated_at,
             relationship.relationship_key, relationship.kind AS relationship_kind,
             relationship.label AS relationship_label,
             relationship.world_id, relationship.world_frame,
             relationship.status AS relationship_status
      FROM memory_relationship_memberships AS membership
      JOIN relationships AS relationship
        ON relationship.id = membership.relationship_id
       AND relationship.agent_id = membership.agent_id
      WHERE membership.memory_id = ?
      ORDER BY membership.membership_type ASC,
               relationship.relationship_key ASC
    `).all(clean(memoryId)).map(normalizeMemoryRelationshipMembership);
  },

  listRelationshipMemories({
    agentId,
    relationshipId,
    statuses = ["active"],
    membershipTypes = [],
  }) {
    const normalizedStatuses = [...new Set(statuses.map(clean).filter(Boolean))];
    const normalizedTypes = [...new Set(membershipTypes.map(clean).filter(Boolean))];
    if (!normalizedStatuses.length) return [];
    const typeClause = normalizedTypes.length
      ? `AND membership.membership_type IN (${normalizedTypes.map(() => "?").join(", ")})`
      : "";
    const rows = this.database.prepare(`
      SELECT memory.*, membership.membership_type,
             membership.confidence AS relationship_confidence,
             membership.provenance AS relationship_provenance,
             membership.metadata_json AS relationship_metadata_json
      FROM memory_relationship_memberships AS membership
      JOIN memory_nodes AS memory
        ON memory.id = membership.memory_id AND memory.agent_id = membership.agent_id
      WHERE membership.agent_id = ? AND membership.relationship_id = ?
        AND memory.status IN (${normalizedStatuses.map(() => "?").join(", ")})
        ${typeClause}
      ORDER BY COALESCE(memory.event_start, memory.known_at, memory.recorded_at) DESC,
               memory.updated_at DESC
    `).all(
      clean(agentId),
      clean(relationshipId),
      ...normalizedStatuses,
      ...normalizedTypes,
    );
    const memories = new Map();
    for (const row of rows) {
      const membership = {
        type: row.membership_type,
        confidence: Number(row.relationship_confidence),
        provenance: row.relationship_provenance,
        metadata: parseJson(row.relationship_metadata_json, {}),
      };
      const existing = memories.get(row.id);
      if (existing) {
        existing.relationshipMemberships.push(membership);
        continue;
      }
      memories.set(row.id, {
        ...normalizeNode(row),
        relationshipMemberships: [membership],
      });
    }
    return [...memories.values()];
  },

  listDisputedRelationshipAnchors(agentId, counterparts) {
    if (!counterparts.length || !this.personStorageEnabled()) return [];
    const sourceView = executionEventSourceView(this, agentId);
    return this.database.prepare(`
      SELECT DISTINCT node.* FROM json_each(?) AS actor
      CROSS JOIN memory_nodes AS node INDEXED BY ${REPORTED_COUNTERPART_INDEX}
        ON node.agent_id = ? AND json_extract(node.metadata_json, '$.reportedStateDraft.counterpart.role') = json_extract(actor.value, '$[0]')
        AND json_extract(node.metadata_json, '$.reportedStateDraft.counterpart.key') = json_extract(actor.value, '$[1]')
      WHERE node.state_family = 'relationship' AND node.representation_layer = 'reported'
        AND ${currentDisputeAnchorSql('node')}
    `).all(JSON.stringify(counterparts), agentId).map(normalizeNode)
      .filter(memory => !sourceView || sourceView.allows(memory));
  },
};
