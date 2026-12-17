import { isEventSourceActorTemporary, isEventSourceSenderTemporary } from '@suzu-memory/core';

export const DIRECT_USER_AGENT_DM_TOPOLOGY = "direct-user-agent-dm";

function clean(value) {
  return String(value ?? "").trim();
}

function speakerIdentity(messageRole, {
  agentId = "",
  primaryUserId = "user",
  companionId = "",
} = {}) {
  const userKey = clean(primaryUserId);
  const companionKey = clean(companionId) || clean(agentId);
  if (messageRole === "user" && userKey) return { actorRole: "user", actorKey: userKey };
  if (messageRole === "assistant" && companionKey) {
    return { actorRole: "agent", actorKey: companionKey };
  }
  return null;
}

export function buildArchivedUtteranceIdentity({
  messageRole,
  agentId,
  primaryUserId = "user",
  companionId = "",
  conversationTopology = "",
  actualSpeaker = null,
  actualParticipants = [],
  eventSource = null,
  provenance = "suzu-memory-extraction-v1-utterance",
} = {}) {
  const userKey = clean(primaryUserId);
  const companionKey = clean(companionId) || clean(agentId);
  const temporarySender = isEventSourceSenderTemporary(eventSource);
  const speaker = actualSpeaker || speakerIdentity(clean(messageRole), {
    agentId,
    primaryUserId: userKey,
    companionId: companionKey,
  });
  const dmCounterpartRoles = [];
  if (
    clean(conversationTopology) === DIRECT_USER_AGENT_DM_TOPOLOGY
    && companionKey
    && speaker
  ) {
    const counterparts = actualSpeaker
      ? actualParticipants
        .filter(participant => participant.id !== speaker.actorKey)
        .map(participant => ({
          actorRole: participant.role === 'companion' ? 'agent' : participant.role === 'system' ? 'unknown' : participant.role,
          actorKey: participant.id,
        }))
        .filter(actor => !isEventSourceActorTemporary(eventSource, actor.actorRole, actor.actorKey))
      : [{
        actorRole: speaker.actorRole === 'user' ? 'agent' : 'user',
        actorKey: speaker.actorRole === 'user' ? companionKey : userKey,
      }];
    for (const counterpart of counterparts.filter(actor => clean(actor.actorKey))) {
      dmCounterpartRoles.push({
        role: "participant",
        ...counterpart,
        isPrimary: false,
        confidence: 1,
        provenance: `${clean(provenance)}-dm-counterpart`,
      });
    }
  }
  if (!speaker || temporarySender) {
    return {
      subjectRole: "unknown",
      subjectKey: "",
      actorRoles: dmCounterpartRoles,
    };
  }

  const actorRoles = [{
    role: "speaker",
    ...speaker,
    isPrimary: true,
    confidence: 1,
    provenance: clean(provenance),
  }, ...dmCounterpartRoles];
  return {
    subjectRole: speaker.actorRole,
    subjectKey: speaker.actorKey,
    actorRoles,
  };
}
