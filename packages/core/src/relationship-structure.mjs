export const PRIMARY_USER_AGENT_RELATIONSHIP_SCOPE = "primary-user-agent";

function clean(value) {
  return String(value ?? "").trim();
}

function encodedKey(value) {
  return encodeURIComponent(clean(value).toLocaleLowerCase("en-US"));
}

export function primaryRelationshipKey({ primaryUserId, companionId }) {
  const user = encodedKey(primaryUserId);
  const companion = encodedKey(companionId);
  if (!user || !companion) throw new Error("Primary relationship key requires both actors.");
  return `primary:user:${user}|agent:${companion}`;
}

export function ensureCompanionRelationshipStructure({
  repository,
  agentId,
  primaryUserId = "user",
  primaryUserName = "User",
  companionId = agentId,
  companionName = "Companion",
  relationshipLabel = "关系",
  worldId = "relationship",
  worldFrame = "relational",
  provenance = "suzu-memory-service-identity",
  createPrimaryRelationship = true,
} = {}) {
  const normalizedAgentId = clean(agentId);
  if (!repository || !normalizedAgentId) {
    throw new Error("Companion relationship structure requires repository and agentId.");
  }
  return repository.transaction(() => {
    if (!createPrimaryRelationship) {
      const actor = repository.ensureActorEntity({ agentId: normalizedAgentId, actorRole: 'agent',
        actorKey: clean(companionId) || normalizedAgentId, displayName: clean(companionName) || 'Companion',
        provenance, metadata: { primary: true } });
      return { user: null, companion: repository.getEntity(normalizedAgentId, actor.entity.id), relationship: null };
    }
    const user = repository.ensureActorEntity({
      agentId: normalizedAgentId,
      actorRole: "user",
      actorKey: clean(primaryUserId) || "user",
      displayName: clean(primaryUserName) || "User",
      provenance,
      metadata: { primary: true },
    });
    const companion = repository.ensureActorEntity({
      agentId: normalizedAgentId,
      actorRole: "agent",
      actorKey: clean(companionId) || normalizedAgentId,
      displayName: clean(companionName) || "Companion",
      provenance,
      metadata: { primary: true },
    });
    const relationship = repository.upsertRelationship({
      agentId: normalizedAgentId,
      relationshipKey: primaryRelationshipKey({
        primaryUserId: clean(primaryUserId) || "user",
        companionId: clean(companionId) || normalizedAgentId,
      }),
      kind: "dyad",
      label: clean(relationshipLabel) || "关系",
      worldId: clean(worldId) || "relationship",
      worldFrame: clean(worldFrame) || "relational",
      metadata: {
        primary: true,
        scope: PRIMARY_USER_AGENT_RELATIONSHIP_SCOPE,
        primaryUserActorKey: clean(primaryUserId) || "user",
        companionActorKey: clean(companionId) || normalizedAgentId,
      },
    });
    repository.addRelationshipMember({
      agentId: normalizedAgentId,
      relationshipId: relationship.id,
      entityId: user.entity.id,
      memberRole: "user",
      provenance,
    });
    repository.addRelationshipMember({
      agentId: normalizedAgentId,
      relationshipId: relationship.id,
      entityId: companion.entity.id,
      memberRole: "agent",
      provenance,
    });
    return {
      user: repository.getEntity(normalizedAgentId, user.entity.id),
      companion: repository.getEntity(normalizedAgentId, companion.entity.id),
      relationship: repository.getRelationship(normalizedAgentId, relationship.id),
    };
  });
}
