import { createHash } from 'node:crypto';
import { executionEventSourceView } from './event-source-execution.mjs';
import { modelCalendarFields } from './calendar-time.mjs';
import { isCurrentDisputeAnchor } from './memory-disputes.mjs';
import { isPersonEntity } from './person-storage.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sorted = rows => rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
const memoryFields = ['id', 'kind', 'layer', 'status', 'title', 'content', 'subject_role', 'subject_key',
  'reality', 'world_id', 'world_frame', 'temporal_state', 'representation_layer', 'state_family', 'state_phase'];

export function isCurrentEvidenceSource(memory, source) {
  return memory?.status === 'active' && source?.lifecycle === 'active';
}

export function evidenceSourceSpeakerIdentity(source) {
  const metadata = source?.metadata;
  const event = metadata?.eventSource || metadata?.eventMetadata?.eventSource;
  return metadata?.speakerIdentity || (event?.sender?.id ? { actorKey: event.sender.id } : null);
}

export function evidenceSpeakerMatchesSubject(identity, evidence, target) {
  if (identity?.actorKey) return identity.actorKey === target.subjectKey
    && (!identity.actorRole || identity.actorRole === target.subjectRole);
  const speakers = evidence.actorRoles.filter(role => role.role === 'speaker');
  if (speakers.length) return speakers.length === 1 && speakers[0].actorKey === target.subjectKey
    && speakers[0].actorRole === target.subjectRole;
  return evidence.kind !== 'utterance' && evidence.subjectKey === target.subjectKey
    && evidence.subjectRole === target.subjectRole;
}

export const reportedStateEvidenceAvailable = alias =>
  `COALESCE(json_extract(${alias}.metadata_json, '$.reportedStateEvidenceUnavailable'), 0) = 0`;

/** Semantic evidence versions, independent of indexing and access statistics.
 * Mutation revisions distinguish edit/restore cycles even when text returns to A. */
export function readMemoryInput(repository, agentId, memoryIds, {
  fields = [], includeEventContinuityRevision = false, includeSpeakerIdentity = false,
  relationSourceIds, includeStateConfirmations = true, version = repository.personStorageEnabled?.() ? 2 : 1,
} = {}) {
  const view = executionEventSourceView(repository, agentId);
  const ids = [...new Set(memoryIds.map(id => String(id || '').trim()).filter(Boolean))].sort();
  const memories = ids.map(id => {
    const memory = repository.getMemory(id);
    // Summary owners validate the full member set before reading a container.
    if (!memory || memory.agent_id !== agentId
      || (view && !view.memoryIds.has(id) && !['topic', 'episode'].includes(memory.kind))) return { id, fingerprint: '' };
    let sources = repository.listMemorySources(id).filter(source => (!view || view.sourceIds.has(source.id))
      && (!relationSourceIds || relationSourceIds.has(source.id)));
    if (!includeStateConfirmations) {
      const original = sources.filter(source => !source.evidenceMetadata?.sameStateConfirmation);
      // Confirmations can become the surviving basis after the original is
      // withdrawn. In that case their versions matter to newly organized work.
      if (original.some(source => source.lifecycle === 'active')) sources = original;
    }
    const evidence = relationSourceIds ? [...new Map(sources.map(source => [source.id, source])).values()] : sources;
    // Event continuity owns its dispute output. Published structures also
    // depend on dispute revisions across an active/disputed/active cycle.
    const eventWork = includeEventContinuityRevision && memory.kind === 'event';
    const workDispute = eventWork && memory.status === 'disputed'
      && (isCurrentDisputeAnchor(memory) || memory.metadata?.memoryDisputeSide);
    const personSpans = version === 2 ? repository.listMemoryPersonSpans(id) : null;
    return { id, fingerprint: hash({
      ...(relationSourceIds ? {} : { revision: Number(memory.metadata?.organizationRevision || 0) }),
      ...(!relationSourceIds && !eventWork && memory.metadata?.memoryDisputeRevision
        ? { disputeRevision: memory.metadata.memoryDisputeRevision } : {}),
      ...(includeEventContinuityRevision && memory.metadata?.eventContinuityRevision
        ? { eventContinuityRevision: memory.metadata.eventContinuityRevision } : {}),
      memory: [...memoryFields, ...fields].map(key => key === 'status' && workDispute ? 'active' : memory[key]),
      calendar: modelCalendarFields(memory, ['eventDate', 'eventStart', 'eventEnd', 'eventTimeRange', 'knownAt'], evidence),
      roles: sorted(repository.listMemoryRoles(id).map(role => [role.role, role.actor_role, role.actor_key, Boolean(role.is_primary)])),
      ...(relationSourceIds ? {} : { entities: sorted(repository.listMemoryEntities(id)
        .map(entity => [entity.id, entity.kind, ...(version === 2 && isPersonEntity(entity) ? [] : [entity.canonical_name]), entity.link_role])) }),
      ...(personSpans && (personSpans.title.length || personSpans.content.length) ? { personSpans } : {}),
      sources: sorted(evidence.map(source => [source.id, source.source_kind, source.content, source.speaker, source.lifecycle,
        modelCalendarFields(source, ['occurredAt', 'knownAt', 'recordedAt']),
        ...(relationSourceIds ? [source.revision_id, source.world_id, source.world_frame] : []),
        ...(includeSpeakerIdentity ? [evidenceSourceSpeakerIdentity(source)] : [])])),
    }) };
  });
  return { version, memories, hash: hash(memories) };
}
