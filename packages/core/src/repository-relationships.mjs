import { currentDisputeAnchorSql } from './memory-disputes.mjs';
import { executionEventSourceView } from './event-source-execution.mjs';
import { REPORTED_COUNTERPART_INDEX } from './person-storage.mjs';
import { WORLD_FRAMES } from "./ontology.mjs";
import { clean, nowIso, json, canonicalJson, parseJson, unitInterval, stableId, normalizeNode } from './repository-shared.mjs';

function normalizeEntityRow(row) {
  if (!row) return null;
  return {
    ...row,
    aliases: parseJson(row.aliases_json, []),
    metadata: parseJson(row.metadata_json, {}),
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
    entity: row.entity_id ? normalizeEntityRow({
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

export const relationshipMethods = {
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
