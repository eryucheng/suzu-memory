import { normalizedEntityName, entityNameKey, entityNameKeys } from './entity-identity.mjs';
import { loadMemoryTemporaryActorChecker } from './event-source-contract.mjs';
import { withParticipantIndexUpdate } from './embedding-invalidation.mjs';
import { actorEntityId, isPersonEntity, personWorldCompatible, REPORTED_COUNTERPART_INDEX, isNamedParticipantRole } from './person-storage.mjs';
import { isDisplayLabel } from './person-view.mjs';
import { MEMORY_ACTOR_ROLES, SUBJECT_ROLES } from "./ontology.mjs";
import { clean, nowIso, json, canonicalJson, parseJson, bounded, normalizeNode } from './repository-shared.mjs';

function normalizeMemoryRole(row) {
  if (!row) return null;
  return {
    ...row,
    is_primary: Boolean(row.is_primary),
    confidence: Number(row.confidence),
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
    entity: {
      id: row.entity_id,
      agent_id: row.entity_agent_id,
      kind: row.entity_kind,
      canonical_name: row.canonical_name,
      aliases_json: row.aliases_json,
      metadata_json: row.entity_metadata_json,
      created_at: row.entity_created_at,
      updated_at: row.entity_updated_at,
      aliases: parseJson(row.aliases_json, []),
      metadata: parseJson(row.entity_metadata_json, {}),
    },
  };
}

export const actorBindingMethods = {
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
    world = {},
    excludeEntityIds = [],
    sourceView = null,
    sessionEntityIds = [],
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
    const targetWorld = world && Object.keys(world).length ? world : (metadata?.world || {});
    const nonRealWorld = Boolean(Object.keys(targetWorld).length && !personWorldCompatible(targetWorld, {}));
    return this.transaction(() => {
      if (normalizedActorRole === 'other' && normalizedActorKey.startsWith('unresolved-person-')) {
        const reusable = this.findReusablePersonEntity({
          agentId: normalizedAgentId,
          kind: 'person',
          name: normalizedDisplayName,
          aliases,
          world: targetWorld,
          excludeEntityIds,
          sourceView,
          sessionEntityIds,
        });
        if (reusable.status === 'unique' && reusable.entity) {
          let targetEntity = reusable.entity;
          const candidateAliases = [normalizedDisplayName, ...(Array.isArray(aliases) ? aliases : [])];
          const existingKeys = new Set(entityNameKeys(targetEntity));
          const targetIdKey = entityNameKey(targetEntity.id);
          const newAliases = [];
          for (const alias of candidateAliases) {
            const key = entityNameKey(alias);
            if (!key || key === targetIdKey || !isDisplayLabel(key) || existingKeys.has(key)) continue;
            existingKeys.add(key);
            newAliases.push(alias);
          }
          if (newAliases.length) {
            targetEntity = this.upsertEntity({
              id: targetEntity.id,
              agentId: normalizedAgentId,
              kind: targetEntity.kind,
              canonicalName: targetEntity.canonical_name,
              aliases: newAliases,
              metadata: targetEntity.metadata,
            });
          }
          const binding = this.bindActorEntity({
            agentId: normalizedAgentId,
            actorRole: normalizedActorRole,
            actorKey: normalizedActorKey,
            entityId: targetEntity.id,
            displayName: normalizedDisplayName,
            provenance,
            metadata,
          });
          return { entity: targetEntity, binding, wasCreated: false };
        }
        if (reusable.status === 'ambiguous') {
          const { entity: targetEntity, wasCreated } = this.ensureUnresolvedPersonEntity({
            agentId: normalizedAgentId,
            kind: 'person',
            name: reusable.matchedName || normalizedDisplayName,
            world: targetWorld,
            existingPlaceholder: reusable.unresolvedEntity,
          });
          const binding = this.bindActorEntity({
            agentId: normalizedAgentId,
            actorRole: normalizedActorRole,
            actorKey: normalizedActorKey,
            entityId: targetEntity.id,
            displayName: normalizedDisplayName,
            provenance,
            metadata,
          });
          return { entity: targetEntity, binding, wasCreated };
        }
      }
      const entity = this.upsertEntity({
        id: actorEntityId(normalizedAgentId, normalizedActorRole, normalizedActorKey),
        agentId: normalizedAgentId, kind: normalizedActorRole === 'agent' ? 'agent' : 'person',
        canonicalName: normalizedDisplayName, aliases,
        metadata: {
          actorRole: normalizedActorRole,
          actorKey: normalizedActorKey,
          ...metadata,
          ...(nonRealWorld ? { world: targetWorld } : {}),
        },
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
    }, { savepoint: true });
  },

  listMemoryActorEntities(memoryId) {
    const id = clean(memoryId);
    const rows = this.database.prepare(`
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
    `).all(id);
    if (!rows.length) return [];
    const isTemporary = loadMemoryTemporaryActorChecker(this.database, rows[0].entity_agent_id, [id]);
    return rows.filter(row => !isTemporary(id, row.actor_role, row.actor_key)).map(normalizeMemoryActorEntity);
  },

  listActorEntityMemories({ agentId, entityId, statuses = ["active"] }) {
    const normalizedStatuses = [...new Set(statuses.map(clean).filter(Boolean))];
    if (!normalizedStatuses.length) return [];
    const normalizedAgentId = clean(agentId);
    const rows = this.database.prepare(`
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
      normalizedAgentId,
      clean(entityId),
      ...normalizedStatuses,
    );
    const isTemporary = rows.length
      ? loadMemoryTemporaryActorChecker(this.database, normalizedAgentId, rows.map(row => row.id))
      : null;
    return rows
      .filter(row => !isTemporary?.(row.id, row.actor_identity_role, row.actor_identity_key))
      .map((row) => ({
        ...normalizeNode(row),
        actorMemoryRole: row.actor_memory_role,
        actorIdentityRole: row.actor_identity_role,
        actorIdentityKey: row.actor_identity_key,
        actorIsPrimary: Boolean(row.actor_is_primary),
        actorConfidence: Number(row.actor_confidence),
      }));
  },
};
