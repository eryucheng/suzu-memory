import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const EVENT_CONTINUITY_MODEL_PROVENANCE = 'event-continuity-v1';
export const EVENT_CONTINUITY_HUMAN_PROVENANCE = 'event-continuity-human-v1';
export const EVENT_CONTINUITY_PROVENANCES = [EVENT_CONTINUITY_MODEL_PROVENANCE, EVENT_CONTINUITY_HUMAN_PROVENANCE];
export const EVENT_CONTINUITY_TERMINAL_RELATIONS = new Set(['completes', 'cancels']);

export function eventContinuityFingerprint(repository, agentId, memoryId) {
  const detail = repository.getMemoryDetail(agentId, memoryId);
  if (!detail) return '';
  const memory = detail.memory;
  return hash([
    ...['id', 'kind', 'layer', 'status', 'title', 'content', 'subject_role', 'subject_key', 'reality', 'world_id',
      'world_frame', 'event_date', 'event_start', 'event_end', 'known_at', 'temporal_state'].map(key => memory[key]),
    ...(memory.metadata?.eventTimeRange ? [memory.metadata.eventTimeRange] : []),
    detail.roles.map(role => [role.role, role.actor_role, role.actor_key]).sort(),
    detail.sources.map(source => [source.id, source.content, source.occurred_at, source.lifecycle]).sort(),
  ]);
}

export const goalEvidenceHash = (repository, agentId, memoryId, targetMemoryId) => hash([
  eventContinuityFingerprint(repository, agentId, memoryId), eventContinuityFingerprint(repository, agentId, targetMemoryId),
]);

export function eventGoalEvidenceIsCurrent(repository, agentId, evidence, erasedSources) {
  const { memoryId, targetMemoryId, relation, revision, sourceIds, evidenceHash } = evidence;
  if (!EVENT_CONTINUITY_TERMINAL_RELATIONS.has(relation) || sourceIds.some(id => erasedSources?.has(id))) return false;
  const memory = repository.getMemory(memoryId);
  const decision = memory?.metadata.eventContinuity;
  const edge = decision?.targetMemoryId === targetMemoryId && decision.relation === relation
    && repository.findEdge({ agentId, fromMemoryId: memoryId, toMemoryId: targetMemoryId, relation });
  return memory?.agent_id === agentId && memory.status === 'active' && edge && EVENT_CONTINUITY_PROVENANCES.includes(edge.provenance)
    && Number(memory.metadata.eventContinuityRevision || 0) === revision
    && sourceIds.every(id => edge.metadata.evidenceSourceIds?.includes(id))
    && goalEvidenceHash(repository, agentId, memoryId, targetMemoryId) === evidenceHash;
}
