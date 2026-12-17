import { createExtractionEntityBinder } from './entity-bindings.mjs';
import {
  actorEntityId,
  applyMemoryCandidate,
  boundActorEntity,
  createPersonFactView,
  executionEventSourceView,
  extractedMemoryWorld,
  isEventSourceSenderTemporary,
  isStatefulMemoryKind,
  isCurrentEvidenceSource,
  MEMORY_STATE_FAMILIES,
  memoryWorldScope,
  sourceCalendarTimeKnown,
  sourceCalendarTimePrecision,
  sourceHash,
} from "@suzu-memory/core";
import { buildArchivedUtteranceIdentity } from "./utterance-evidence.mjs";
import {
  collectCandidateSourceParticipantScope,
  collectExtractionActors,
  isTemporaryActorEntityId,
  resolveExtractionActor,
} from './participant-identity.mjs';
import { checkExtractionSourceRefs, normalizeExtractionLanguage } from './prompt.mjs';
import { sourcedExtractionTime } from './temporal-evidence.mjs';
import {
  actorIdentityKeys,
  clean,
  collectSourceEntityMentions,
  decisionForResult,
  evidenceAlignmentProblems,
  extractionSourceEvidence,
  fallbackStateAnalysisToProvisionalReview,
  firstEvidenceKnownAt,
  isoTimestamp,
  preserveCalendarTime,
  referencedSourceLanguage,
  resolveExtractedCandidateIdentity,
  resolveExtractedCandidateStateTarget,
  sourceLanguage,
  sourceTimeMetadata,
  stableId,
  storeProvisionalEvidence,
  structuredActorRoles,
  subjectKeyFor,
} from './archive-helpers.mjs';

export {
  fallbackStateAnalysisToProvisionalReview,
  resolveExtractedCandidateIdentity,
  resolveExtractedCandidateStateTarget,
};

const MAXIMUM_ADJACENT_TURN_GAP_MS = 2 * 60 * 60 * 1_000;

function archiveConversationKey(source) {
  const metadata = source.metadata || {};
  const event = metadata.eventMetadata || {};
  const window = clean(metadata.archiveContinuityId) || clean(metadata.archiveWindowId) || clean(event.memoryWindow?.id);
  const host = event.host;
  const product = metadata.eventSource || event.eventSource;
  if (window && (window !== 'conversation' || event.memoryWindow?.id)) {
    return JSON.stringify(['window', window, product?.owner, product?.spaceId, host?.id, host?.sessionId]);
  }
  if (product?.owner && product.spaceId) return JSON.stringify(['space', product.owner, product.spaceId]);
  return host?.id && host.sessionId ? JSON.stringify(['host', host.id, host.sessionId]) : '';
}

function continuousUtteranceSources(previous, current, { crossBatch = false } = {}) {
  if (previous.lifecycle !== 'active' || current.lifecycle !== 'active') return false;
  if (previous.world_id !== current.world_id || previous.world_frame !== current.world_frame) return false;
  const beforeKey = archiveConversationKey(previous), afterKey = archiveConversationKey(current);
  if (beforeKey !== afterKey || (crossBatch && !afterKey)) return false;
  if (sourceCalendarTimePrecision(previous) !== 'timestamp' || sourceCalendarTimePrecision(current) !== 'timestamp') {
    return !crossBatch;
  }
  const gap = Date.parse(current.occurred_at) - Date.parse(previous.occurred_at);
  return Number.isFinite(gap) ? gap >= (crossBatch ? 1 : 0) && gap <= MAXIMUM_ADJACENT_TURN_GAP_MS : !crossBatch;
}

function linkArchivedUtteranceSequence(repository, agentId, evidence, archivedEvidence) {
  let predecessors, view;
  for (const [index, current] of evidence.entries()) {
    if (current.source.lifecycle !== 'active') continue;
    const previous = evidence[index - 1];
    let from;
    if (previous && continuousUtteranceSources(previous.source, current.source)) {
      if (archivedEvidence?.has(previous.message.id) && archivedEvidence.has(current.message.id)) continue;
      from = previous.memoryId;
    } else if ((!previous || previous.message.archiveWindowId !== current.message.archiveWindowId)
      && sourceCalendarTimePrecision(current.source) === 'timestamp' && archiveConversationKey(current.source)) {
      const instant = Date.parse(current.source.occurred_at);
      if (!Number.isFinite(instant)) continue;
      predecessors ??= repository.database.prepare(`SELECT node.id AS memoryId, source.* FROM source_records source
        JOIN memory_sources link ON link.source_id = source.id AND link.relation = 'verbatim'
        JOIN memory_nodes node ON node.id = link.memory_id AND node.agent_id = source.agent_id
        WHERE source.agent_id = ? AND source.world_id = ? AND source.world_frame = ? AND source.lifecycle = 'active'
          AND source.occurred_at >= ? AND source.occurred_at < ?
          AND node.kind = 'utterance' AND node.status = 'active' AND node.reality = 'real'
          AND node.world_id = source.world_id AND node.world_frame = source.world_frame
          AND node.event_start = source.occurred_at AND node.content = source.content
        ORDER BY source.occurred_at DESC, node.rowid DESC`);
      const rows = predecessors.all(agentId, current.source.world_id, current.source.world_frame,
        new Date(instant - MAXIMUM_ADJACENT_TURN_GAP_MS).toISOString(), current.source.occurred_at);
      if (view === undefined && rows.length) view = executionEventSourceView(repository, agentId);
      from = rows.find(row => (!view || (view.memoryIds.has(row.memoryId) && view.sourceIds.has(row.id)))
        && continuousUtteranceSources({ ...row, metadata: JSON.parse(row.metadata_json) }, current.source, { crossBatch: true }))?.memoryId;
      if (from && repository.findEdge({ agentId, fromMemoryId: from, toMemoryId: current.memoryId, relation: 'followed_by' })) continue;
    }
    if (!from) continue;
    repository.upsertEdge({
      agentId, fromMemoryId: from, toMemoryId: current.memoryId,
      relation: "followed_by", direction: "directed", weight: 1, confidence: 1,
      provenance: "suzu-memory-extraction-v1",
    });
  }
}

function archiveSourceMessages({ repository, agentId, sourceLocator, sourceKind, messages, batchId, recordedAt, conversationTopology, identity,
  archivedEvidence }) {
  const evidence = [];
  let messagesArchived = 0;
  for (const message of messages) {
    const stored = archivedEvidence?.get(message.id);
    if (stored) {
      evidence.push({ ...stored, message });
      continue;
    }
    const outputLanguage = normalizeExtractionLanguage(message.outputLanguage);
    const utteranceIdentity = buildArchivedUtteranceIdentity({
      messageRole: message.role,
      agentId,
      primaryUserId: identity.primaryUserId,
      companionId: identity.companionId,
      conversationTopology: message.conversationTopology ?? conversationTopology,
      actualSpeaker: message.speakerIdentity || null,
      actualParticipants: message.eventSource ? message.participants : [],
      eventSource: message.eventSource || null,
      provenance: "suzu-memory-extraction-v1-utterance",
    });
    const messageRecord = { ...message, metadata: message.sourceMetadata || message.metadata };
    const messageTimeKnown = sourceCalendarTimeKnown(messageRecord);
    const messageTimePrecision = sourceCalendarTimePrecision(messageRecord);
    const sourceOccurredAt = messageTimeKnown
      ? preserveCalendarTime(message.occurredAt || message.timestamp)
      : null;
    const sourceKnownAt = messageTimeKnown
      ? preserveCalendarTime(message.knownAt || message.occurredAt || message.timestamp)
      : null;
    const utteranceEventDate = messageTimeKnown && messageTimePrecision === 'date' ? sourceOccurredAt : null;
    const utteranceEventStart = messageTimeKnown && messageTimePrecision === 'timestamp' ? sourceOccurredAt : null;
    const precisionMetadata = !messageTimeKnown
      ? { sourceTimeKnown: false, sourceTimePrecision: 'none' }
      : messageTimePrecision === 'date'
        ? { sourceTimeKnown: true, sourceTimePrecision: 'date' }
        : {};
    const source = repository.upsertSource({
      agentId,
      sourceKind: clean(message.sourceRecordKind) || sourceKind,
      sourceLocator: clean(message.sourceLocator) || clean(sourceLocator),
      externalId: clean(message.externalId) || message.id,
      occurredAt: sourceOccurredAt,
      knownAt: sourceKnownAt,
      recordedAt,
      speaker: message.speaker,
      worldId: clean(message.worldId) || "primary",
      worldFrame: clean(message.worldFrame) || "unknown",
      content: message.text,
      metadata: {
        role: message.role,
        sourceUuid: message.sourceUuid,
        sourceIndex: message.sourceIndex,
        sourceKind: message.sourceKind,
        extractionBatchId: batchId,
        memoryRef: message.memoryRef,
        archiveWindowId: clean(message.archiveWindowId),
        archiveContinuityId: clean(message.archiveContinuityId),
        participants: Array.isArray(message.participants) ? message.participants : [],
        inputEventId: clean(message.inputEventId),
        inputEventIds: Array.isArray(message.inputEventIds)
          ? message.inputEventIds.map(clean).filter(Boolean)
          : [clean(message.inputEventId)].filter(Boolean),
        ...(message.sourceMetadata && typeof message.sourceMetadata === "object"
          ? message.sourceMetadata
          : {}),
        ...precisionMetadata,
        speakerIdentity: utteranceIdentity.subjectKey ? {
          actorRole: utteranceIdentity.subjectRole,
          actorKey: utteranceIdentity.subjectKey,
        } : null,
        sourceLanguage: sourceLanguage(message.sourceLanguage),
        ...(outputLanguage ? { outputLanguage } : {}),
        causalExcerpt: message.causalExcerpt,
      },
    });
    const memoryId = stableId("mem", agentId, "utterance", message.id);
    repository.upsertMemory({
      id: memoryId,
      agentId,
      kind: "utterance",
      layer: "evidence",
      content: message.text,
      subjectRole: utteranceIdentity.subjectRole,
      subjectKey: utteranceIdentity.subjectKey,
      reality: "real",
      evidenceMode: "imported",
      temporalState: "historical",
      eventDate: utteranceEventDate,
      eventStart: utteranceEventStart,
      knownAt: sourceKnownAt,
      recordedAt,
      perspective: message.role,
      worldId: clean(message.worldId) || "primary",
      worldFrame: clean(message.worldFrame) || "unknown",
      importance: 0.25,
      actorRoles: utteranceIdentity.actorRoles,
      metadata: {
        sourceKind: message.sourceKind,
        ...precisionMetadata,
        speaker: message.speaker,
        extractionBatchId: batchId,
        archiveWindowId: clean(message.archiveWindowId),
        archiveContinuityId: clean(message.archiveContinuityId),
        sourceLanguage: sourceLanguage(message.sourceLanguage),
        ...(outputLanguage ? { outputLanguage } : {}),
        inputEventIds: Array.isArray(message.inputEventIds)
          ? message.inputEventIds.map(clean).filter(Boolean)
          : [clean(message.inputEventId)].filter(Boolean),
        ...(message.logicalEvent ? { logicalEvent: message.logicalEvent } : {}),
        ...(message.eventSource ? { eventSource: message.eventSource, conversationTopology: message.conversationTopology } : {}),
      },
    });
    repository.linkSource(memoryId, source.id, "verbatim", {
      authority: "verbatim_record",
      sourceTrust: 1,
      evidenceStrength: 1,
      provenance: "suzu-memory-extraction-v1",
    });
    evidence.push({ source, message, memoryId });
    messagesArchived++;
  }
  linkArchivedUtteranceSequence(repository, agentId, evidence, archivedEvidence);
  return { evidence, messagesArchived };
}

export function readArchivedExtractionEvidence(repository, agentId, message) {
  const memoryId = stableId('mem', agentId, 'utterance', message.id);
  const memory = repository.getMemory(memoryId);
  if (!memory || memory.agent_id !== agentId || memory.kind !== 'utterance' || memory.content !== clean(message.text)) return null;
  const messageRecord = { ...message, metadata: message.sourceMetadata || message.metadata };
  const messageTimeKnown = sourceCalendarTimeKnown(messageRecord);
  const messageTimePrecision = sourceCalendarTimePrecision(messageRecord);
  const occurredAt = messageTimeKnown ? preserveCalendarTime(message.occurredAt || message.timestamp) : null;
  const knownAt = messageTimeKnown ? preserveCalendarTime(message.knownAt || message.occurredAt || message.timestamp) : null;
  const expectedEventDate = messageTimeKnown && messageTimePrecision === 'date' ? occurredAt : null;
  const expectedEventStart = messageTimeKnown && messageTimePrecision === 'timestamp' ? occurredAt : null;
  const temporarySpeaker = isEventSourceSenderTemporary(message.eventSource);
  const speaker = message.speakerIdentity;
  const speakerMismatch = temporarySpeaker
    ? (memory.subject_role !== 'unknown' || memory.subject_key !== '')
    : Boolean(speaker?.actorKey && (memory.subject_role !== speaker.actorRole || memory.subject_key !== speaker.actorKey));
  if (memory.event_date !== expectedEventDate || memory.event_start !== expectedEventStart
    || (knownAt ? memory.known_at !== knownAt : (!messageTimeKnown && memory.known_at !== null))
    || speakerMismatch) return null;
  if (message.eventSource && memory.metadata?.eventSource
    && sourceHash(memory.metadata.eventSource) !== sourceHash(message.eventSource)) return null;
  const source = repository.listMemorySources(memoryId).find(item => isCurrentEvidenceSource(memory, item)
    && item.relation === 'verbatim' && item.content === memory.content
    && item.occurred_at === occurredAt
    && (knownAt ? item.known_at === knownAt : (!messageTimeKnown ? item.known_at === null : true))
    && item.speaker === clean(message.speaker) && item.world_id === (clean(message.worldId) || 'primary')
    && item.world_frame === (clean(message.worldFrame) || 'unknown'));
  return source ? { source, message, memoryId } : null;
}

const GENERIC_PERSON_SPAN_PLACEHOLDERS = new Set(['人物', 'Person', '助手', 'Agent', '用户', 'User']);

function stripTemporaryPersonSpans(text, spans, isTemporarySpan, labelForEntityId) {
  if (typeof text !== 'string' || !Array.isArray(spans) || !spans.length) {
    return { text, spans: Array.isArray(spans) ? spans : spans };
  }
  const ordered = [...spans].sort((a, b) => a.start_utf16 - b.start_utf16 || a.end_utf16 - b.end_utf16);
  let out = '';
  let cursor = 0;
  let delta = 0;
  const kept = [];
  for (const span of ordered) {
    const start = Number(span?.start_utf16);
    const end = Number(span?.end_utf16);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < cursor || end > text.length || end < start) {
      if (!isTemporarySpan(span)) kept.push(span);
      continue;
    }
    if (!isTemporarySpan(span)) {
      kept.push({ ...span, start_utf16: start + delta, end_utf16: end + delta });
      continue;
    }
    const slice = text.slice(start, end);
    const replacement = GENERIC_PERSON_SPAN_PLACEHOLDERS.has(slice) ? clean(labelForEntityId(span.entity_id)) : '';
    if (replacement) {
      out += text.slice(cursor, start) + replacement;
      cursor = end;
      delta += replacement.length - (end - start);
    }
  }
  if (cursor > 0) out += text.slice(cursor);
  return { text: cursor > 0 ? out : text, spans: kept };
}

function resolveTemporaryBoundEntityIds(repository, agentId, temporaryActors, persistentActorKeys, worlds) {
  const ids = new Set();
  const names = new Map();
  const boundIds = [];
  for (const participant of temporaryActors) {
    const key = `${participant.actorRole}\u001f${participant.actorKey}`;
    if (persistentActorKeys.has(key)) continue;
    const label = clean(participant.name);
    const defaultId = actorEntityId(agentId, participant.actorRole, participant.actorKey);
    ids.add(defaultId);
    if (label && !names.has(defaultId)) names.set(defaultId, label);
    for (const world of worlds) {
      const scopedId = actorEntityId(agentId, participant.actorRole, participant.actorKey, world);
      ids.add(scopedId);
      if (label && !names.has(scopedId)) names.set(scopedId, label);
      const bound = boundActorEntity(repository, agentId, participant.actorRole, participant.actorKey, world);
      if (bound?.id) {
        ids.add(bound.id);
        boundIds.push({ id: bound.id, world, label: label || clean(bound.canonical_name) });
        if (!names.has(bound.id)) names.set(bound.id, label || clean(bound.canonical_name));
      }
    }
  }
  if (boundIds.length && repository.personStorageEnabled?.()) {
    for (const [worldKey, entries] of Map.groupBy(boundIds, entry => JSON.stringify(entry.world || {}))) {
      void worldKey;
      const seedIds = [...new Set(entries.map(entry => entry.id))];
      const view = createPersonFactView(repository, agentId, seedIds, { world: entries[0].world });
      for (const [entityId] of view.people) {
        ids.add(entityId);
        if (!names.has(entityId)) {
          const fallback = entries.find(entry => entry.label)?.label || clean(repository.getEntity(agentId, entityId)?.canonical_name);
          if (fallback) names.set(entityId, fallback);
        }
      }
    }
  }
  return { ids, names };
}

function readArchivedSourceMessages({ repository, agentId, messages }) {
  const evidence = messages.map(message => {
    const item = readArchivedExtractionEvidence(repository, agentId, message);
    if (!item) throw new Error('Extraction repair requires the unchanged archived original message: ' + message.id);
    return item;
  });
  return { evidence, messagesArchived: 0 };
}

export function archiveLongTermEvidence(input) {
  return writeLongTermEvidence(input, archiveSourceMessages, true);
}

// Ingestion passes memories validated against this batch's source messages.
export function archiveValidatedLongTermEvidence(input) {
  return writeLongTermEvidence(input, archiveSourceMessages, false);
}

export function archiveRepairedLongTermEvidence(input) {
  return writeLongTermEvidence(input, readArchivedSourceMessages, false);
}

function writeLongTermEvidence({
  repository,
  agentId,
  sourceLocator = "",
  sourceKind = "conversation-event",
  messages,
  generatedMemories,
  candidateIndexOffset = 0,
  batchId,
  recordedAt,
  conversationTopology,
  identity = {},
  timeZone,
  archivedEvidence,
  extractionReceipt,
}, prepareSources, verifyEvidence) {
  identity = { ...identity, participants: identity.participants || collectExtractionActors(messages, { ...identity, agentId }) };
  if (messages.some(message => message.eventSource)) {
    identity = { ...identity, eventSourceIdentity: true };
  }
  return repository.transaction(() => {
    const { evidence, messagesArchived } = prepareSources({
      repository, agentId, sourceLocator, sourceKind, messages, batchId, recordedAt, conversationTopology, identity, archivedEvidence,
    });
    const sourceByRef = new Map(evidence.map(item => [item.message.memoryRef, item]));
    const bindEntities = createExtractionEntityBinder(repository, agentId, generatedMemories, identity.participants, batchId, sourceByRef);
    const findSourceMessage = ref => sourceByRef.get(ref)?.message;
    const sourceEntityMentions = new Map();
    const results = [];
    const keepResult = (candidateIndex, generated, result, referenced = [], recordIdentity = identity) => {
      const { relationshipJudgment, ...candidate } = generated;
      const recorded = {
        candidateIndex,
        ...result,
        sourceRefs: generated.sourceRefs,
        candidate: { ...candidate, metadata: {
          ...generated.metadata, ...sourceTimeMetadata(generated, referenced), actorIdentity: actorIdentityKeys(agentId, recordIdentity),
        } },
      };
      const provisional = recorded.status === "review"
        ? storeProvisionalEvidence({
            repository,
            agentId,
            batchId,
            candidateIndex,
            generated,
            reasons: recorded.reasons,
            referenced,
            recordedAt,
            identity: recordIdentity,
          })
        : null;
      if (result.memoryId) {
        repository.linkMemoryEntities({ memoryId: result.memoryId, entityIds: generated.entityIds || [] });
      }
      if (result.memoryId || result.stateAnalysisRequestId) {
        collectSourceEntityMentions(sourceEntityMentions, generated, referenced);
      }
      const decision = repository.recordIngestionDecision({
        agentId,
        batchId,
        candidateIndex,
        decision: decisionForResult(recorded),
        resultStatus: recorded.status,
        reasonCodes: recorded.reasons,
        candidate: recorded.candidate,
        sourceRefs: generated.sourceRefs,
        sourceIds: referenced.map((item) => item.source.id),
        knownAt: firstEvidenceKnownAt(referenced, null),
        memoryId: recorded.memoryId || null,
        provisionalMemoryId: provisional?.id || null,
      });
      recorded.ingestionDecisionId = decision.id;
      recorded.provisionalMemoryId = provisional?.id || "";
      results.push(recorded);
    };

    if (!Number.isSafeInteger(candidateIndexOffset) || candidateIndexOffset < 0
      || !Number.isSafeInteger(candidateIndexOffset + generatedMemories.length)) {
      throw new Error('Extraction archive requires a non-negative safe integer offset.');
    }
    for (const [position, rawCandidate] of generatedMemories.entries()) {
      const candidateIndex = candidateIndexOffset + position;
      let generated = rawCandidate.kind === 'event'
        ? { ...rawCandidate, canonicalKey: stableId('event', agentId, batchId, candidateIndex) } : rawCandidate;
      const referenced = generated.sourceRefs
        .map((reference) => sourceByRef.get(reference))
        .filter(Boolean);
      const referencedWorlds = new Set(referenced.map(({ message }) => (
        `${clean(message.worldFrame) || "unknown"}\u001f${clean(message.worldId) || "primary"}`
      )));
      if (referencedWorlds.size === 1) generated = { ...generated, ...extractedMemoryWorld(generated, referenced[0].message) };
      if (verifyEvidence) {
        const sourceIssue = checkExtractionSourceRefs(generated.sourceRefs, findSourceMessage);
        if (sourceIssue) {
          keepResult(candidateIndex, generated, {
            status: "reject",
            reasons: [sourceIssue.reason],
            ...(sourceIssue.missingRefs ? { missingRefs: sourceIssue.missingRefs } : {}),
          }, referenced);
          continue;
        }
        const time = sourcedExtractionTime({
          date: generated.eventDate, start: generated.eventStart, end: generated.eventEnd, range: generated.eventTimeRange,
          expectedDate: generated.expectedDate, expectedStart: generated.expectedStart, expectedEnd: generated.expectedEnd,
          expectedTimeRange: generated.expectedTimeRange,
          sourceRef: generated.eventTimeSourceRef,
        }, timeZone, generated, findSourceMessage);
        generated = { ...generated, eventDate: time?.date || '', eventStart: time?.start || '', eventEnd: time?.end || '',
          ...(generated.eventTimeRange || time?.range ? { eventTimeRange: time?.range || null } : {}),
          ...(generated.expectedDate || time?.expectedDate ? { expectedDate: time?.expectedDate || '' } : {}),
          ...(generated.expectedStart || time?.expectedStart ? { expectedStart: time?.expectedStart ? new Date(time.expectedStart).toISOString() : '' } : {}),
          ...(generated.expectedEnd || time?.expectedEnd ? { expectedEnd: time?.expectedEnd ? new Date(time.expectedEnd).toISOString() : '' } : {}),
          ...(generated.expectedTimeRange || time?.expectedTimeRange ? { expectedTimeRange: time?.expectedTimeRange || null } : {}),
          ...(generated.eventTimeSourceRef || time?.sourceRef ? { eventTimeSourceRef: time?.sourceRef || '' } : {}) };
      }
      const referencedMessages = referenced.map(item => item.message);
      const candidateScope = collectCandidateSourceParticipantScope(referencedMessages, { ...identity, agentId });
      const candidateIdentity = {
        ...identity,
        agentId,
        unresolvedActorScope: stableId('evidence', agentId, ...referenced.map(item => item.source.id).sort()),
        ...(candidateScope.hasEventSource ? { participants: candidateScope.persistentParticipants }
          : { participants: (identity.participants || []).filter(person => !person.temporary) }),
      };
      const actorWorld = { reality: generated.reality, worldId: generated.worldId, worldFrame: generated.worldFrame };
      const lookupWorlds = [actorWorld, ...referencedMessages.map(msg => memoryWorldScope(msg))];
      const temporaryEntityRefs = new Set();
      const { ids: temporaryEntityIds, names: temporaryEntityNames } = resolveTemporaryBoundEntityIds(
        repository,
        agentId,
        candidateScope.temporaryActors,
        candidateScope.persistentActorKeys,
        lookupWorlds,
      );
      for (const mention of generated.entityMentions || []) {
        if (!['person', 'agent'].includes(mention.kind)) continue;
        const evidenceRef = typeof mention.evidence?.sourceRef === 'string' ? mention.evidence.sourceRef.split('.')[0] : '';
        const evidenceMessage = evidenceRef ? findSourceMessage(evidenceRef) : null;
        const mentionScope = evidenceMessage && !referencedMessages.includes(evidenceMessage)
          ? collectCandidateSourceParticipantScope([...referencedMessages, evidenceMessage], { ...identity, agentId })
          : candidateScope;
        const isTempMention = mention.temporary === true
          || isTemporaryActorEntityId(mention.entityId)
          || (mention.entityId && temporaryEntityIds.has(mention.entityId))
          || mentionScope.isTemporaryName(mention.name, mention.aliases);
        if (isTempMention) {
          temporaryEntityRefs.add(mention.ref);
          if (mention.entityId) {
            temporaryEntityIds.add(mention.entityId);
            if (clean(mention.name) && !temporaryEntityNames.has(mention.entityId)) {
              temporaryEntityNames.set(mention.entityId, clean(mention.name));
            }
          }
        }
      }
      const isTemporarySpan = span => isTemporaryActorEntityId(span?.entity_id) || temporaryEntityIds.has(span?.entity_id);
      const subjectTemporary = candidateScope.isTemporaryActor({
        role: generated.subjectRole,
        key: generated.subjectKey,
        name: generated.subjectName,
        status: generated.subjectIdentityStatus,
        entityRef: generated.subjectEntityRef,
        entityId: generated.subjectEntityId,
        temporary: generated.subjectTemporary,
      }, temporaryEntityRefs, temporaryEntityIds);
      let targetTemporary = false;
      for (const prefix of ['object', 'counterpart', 'trigger']) {
        if (!generated.stateTarget || !Object.hasOwn(generated.stateTarget, `${prefix}Role`)) continue;
        if (candidateScope.isTemporaryActor({
          role: generated.stateTarget[`${prefix}Role`],
          key: generated.stateTarget[`${prefix}Key`],
          name: generated.stateTarget[`${prefix}Name`],
          status: generated.stateTarget[`${prefix}IdentityStatus`],
          entityRef: generated.stateTarget[`${prefix}EntityRef`],
          entityId: generated.stateTarget[`${prefix}EntityId`],
          temporary: generated.stateTarget[`${prefix}Temporary`],
        }, temporaryEntityRefs, temporaryEntityIds)) {
          targetTemporary = true;
          break;
        }
      }
      if (!targetTemporary && generated.relationshipJudgment) {
        const samePerson = generated.relationshipJudgment.samePerson;
        if (generated.relationshipJudgment.temporarySamePerson === true) {
          targetTemporary = true;
        } else if (samePerson) {
          const refs = [samePerson.person, ...(Array.isArray(samePerson.anchors) ? samePerson.anchors.map(anchor => anchor?.person) : [])];
          if (refs.some(id => isTemporaryActorEntityId(id) || temporaryEntityIds.has(id))) targetTemporary = true;
        }
      }
      if (subjectTemporary || targetTemporary) {
        keepResult(candidateIndex, generated, {
          status: 'reject',
          reasons: ['temporary-participant-memory'],
        }, referenced, candidateIdentity);
        continue;
      }
      const nonBeliefState = generated.kind === 'belief_state' && MEMORY_STATE_FAMILIES.includes(generated.stateFamily)
        && generated.stateFamily !== 'belief';
      const baseActorRoles = (nonBeliefState ? generated.actorRoles.filter(actor => actor.role !== 'belief_holder') : generated.actorRoles)
        .filter(actor => !candidateScope.isTemporaryActor({
          role: actor.actorRole,
          key: actor.actorKey,
          name: actor.actorName,
          status: actor.identityStatus,
          entityRef: actor.entityRef,
          entityId: actor.entityId,
          temporary: actor.temporary,
        }, temporaryEntityRefs, temporaryEntityIds))
        .map(({ temporary: _temporary, ...actor }) => actor);
      const filteredEntityMentions = Array.isArray(generated.entityMentions)
        ? generated.entityMentions.filter(mention => !mention.temporary && !temporaryEntityRefs.has(mention.ref))
        : generated.entityMentions;
      const filteredSourcePeople = Array.isArray(generated.sourcePeople)
        ? generated.sourcePeople.filter(person => !candidateScope.isTemporaryActor({
          role: person.role,
          key: person.key,
          name: person.name,
          entityId: person.entityId,
          temporary: person.temporary,
        }, temporaryEntityRefs, temporaryEntityIds))
        : generated.sourcePeople;
      const labelForTempEntityId = id => temporaryEntityNames.get(id) || clean(repository.getEntity(agentId, id)?.canonical_name);
      const strippedTitle = generated.personSpans?.title
        ? stripTemporaryPersonSpans(generated.title, generated.personSpans.title, isTemporarySpan, labelForTempEntityId)
        : null;
      const strippedContent = generated.personSpans?.content
        ? stripTemporaryPersonSpans(generated.content, generated.personSpans.content, isTemporarySpan, labelForTempEntityId)
        : null;
      const filteredPersonSpans = generated.personSpans
        ? {
          ...generated.personSpans,
          ...(strippedTitle ? { title: strippedTitle.spans } : {}),
          ...(strippedContent ? { content: strippedContent.spans } : {}),
        }
        : generated.personSpans;
      const strippedJudgmentValue = generated.relationshipJudgment && Array.isArray(generated.relationshipJudgment.valuePersonSpans)
        ? stripTemporaryPersonSpans(generated.relationshipJudgment.value, generated.relationshipJudgment.valuePersonSpans, isTemporarySpan, labelForTempEntityId)
        : null;
      const strippedJudgmentScope = generated.relationshipJudgment && Array.isArray(generated.relationshipJudgment.scopePersonSpans)
        ? stripTemporaryPersonSpans(generated.relationshipJudgment.scope, generated.relationshipJudgment.scopePersonSpans, isTemporarySpan, labelForTempEntityId)
        : null;
      const filteredRelationshipJudgment = generated.relationshipJudgment
        ? {
          ...generated.relationshipJudgment,
          ...(strippedJudgmentValue ? { value: strippedJudgmentValue.text, valuePersonSpans: strippedJudgmentValue.spans } : {}),
          ...(strippedJudgmentScope ? { scope: strippedJudgmentScope.text, scopePersonSpans: strippedJudgmentScope.spans } : {}),
        }
        : generated.relationshipJudgment;
      const { subjectTemporary: _subjectTemporary, ...cleanGenerated } = generated;
      const resolvedActorRoles = baseActorRoles.map(actor => {
        const person = resolveExtractionActor({
          role: actor.actorRole, key: actor.actorKey, name: actor.actorName, status: actor.identityStatus,
        }, candidateIdentity);
        return { ...actor, actorKey: person.key, identityStatus: person.status };
      });
      generated = {
        ...cleanGenerated,
        ...(strippedTitle ? { title: strippedTitle.text } : {}),
        ...(strippedContent ? { content: strippedContent.text } : {}),
        actorRoles: resolvedActorRoles,
        ...(filteredEntityMentions !== undefined ? { entityMentions: filteredEntityMentions } : {}),
        ...(filteredSourcePeople !== undefined ? { sourcePeople: filteredSourcePeople } : {}),
        ...(filteredPersonSpans !== undefined ? { personSpans: filteredPersonSpans } : {}),
        ...(filteredRelationshipJudgment !== undefined ? { relationshipJudgment: filteredRelationshipJudgment } : {}),
        ...(cleanGenerated.stateTarget ? { stateTarget: { ...cleanGenerated.stateTarget } } : {}),
      };
      generated.subjectKey = subjectKeyFor(generated, agentId, candidateIdentity);
      generated.subjectIdentityStatus = resolveExtractionActor({
        role: generated.subjectRole, key: generated.subjectKey, name: generated.subjectName, status: generated.subjectIdentityStatus,
      }, candidateIdentity).status;
      for (const prefix of ['object', 'counterpart', 'trigger']) {
        if (!generated.stateTarget || !Object.hasOwn(generated.stateTarget, `${prefix}Role`)) continue;
        delete generated.stateTarget[`${prefix}Temporary`];
        const person = resolveExtractionActor({
          role: generated.stateTarget[`${prefix}Role`],
          key: generated.stateTarget[`${prefix}Key`],
          name: generated.stateTarget[`${prefix}Name`],
          status: generated.stateTarget[`${prefix}IdentityStatus`],
        }, candidateIdentity);
        generated.stateTarget[`${prefix}Key`] = person.key;
        generated.stateTarget[`${prefix}IdentityStatus`] = person.status;
      }
      if (referencedWorlds.size > 1) {
        keepResult(candidateIndex, generated, {
          status: "review",
          reasons: ["mixed-world-evidence-needs-resolution"],
        }, referenced, candidateIdentity);
        continue;
      }
      if (generated.entityMentions?.some(mention => mention.entityId && mention.evidence?.sourceRef
        && !sourceByRef.has(mention.evidence.sourceRef))) {
        keepResult(candidateIndex, generated, { status: 'reject', reasons: ['unknown-person-source-ref'] }, referenced, candidateIdentity);
        continue;
      }
      generated = bindEntities(generated, { reality: generated.reality,
        world_id: generated.worldId, world_frame: generated.worldFrame });
      const alignmentProblems = evidenceAlignmentProblems(
        generated,
        referencedMessages,
        candidateIdentity,
      );
      if (alignmentProblems.length) {
        keepResult(candidateIndex, generated, {
          status: "review",
          reasons: alignmentProblems,
        }, referenced, candidateIdentity);
        continue;
      }
      if (isStatefulMemoryKind(generated.kind)) {
        const subjectKey = subjectKeyFor(generated, agentId, candidateIdentity);
        if (!["user", "agent", "shared", "other"].includes(generated.subjectRole)
          || !subjectKey) {
          keepResult(candidateIndex, generated, {
            status: "review",
            reasons: ["state-analysis-needs-fixed-personal-subject"],
          }, referenced, candidateIdentity);
          continue;
        }
        if (generated.subjectRole === "shared") {
          keepResult(candidateIndex, generated, {
            status: "review",
            reasons: ["state-analysis-needs-individual-subject"],
          }, referenced, candidateIdentity);
          continue;
        }
        const targetSpec = resolveExtractedCandidateStateTarget(generated, agentId, candidateIdentity);
        const judgment = generated.relationshipJudgment;
        const samePerson = judgment?.samePerson;
        if (generated.stateFamily === "relationship"
          && targetSpec.counterpartRole === generated.subjectRole
          && targetSpec.counterpartKey === subjectKey) {
          keepResult(candidateIndex, generated, {
            status: "review",
            reasons: ["state-analysis-relationship-counterpart-matches-holder"],
          }, referenced, candidateIdentity);
          continue;
        }
        const request = repository.recordStateAnalysisRequest({
          agentId,
          batchId,
          candidateIndex,
          stateFamily: generated.stateFamily,
          subjectRole: generated.subjectRole,
          subjectKey,
          canonicalKey: generated.canonicalKey,
          targetLabel: generated.stateLabel,
          targetSpec,
          representationLayer: generated.evidenceMode === "explicit" ? "reported" : "inferred",
          evidenceMode: generated.evidenceMode,
          memoryIds: referenced.map((item) => item.memoryId),
          sourceIds: referenced.map((item) => item.source.id),
          metadata: {
            candidateKind: generated.kind,
            entityIds: generated.entityIds,
            subjectName: generated.subjectName,
            revisionAction: generated.revisionAction,
            temporalState: generated.temporalState,
            extractionBatchId: batchId,
            archiveWindowId: clean(referenced[0]?.message?.archiveWindowId),
            sourceLanguage: referencedSourceLanguage(referenced),
            generator: "suzu-memory-extraction-v1-state-target",
            actorIdentity: actorIdentityKeys(agentId, candidateIdentity),
            ...(judgment && { relationshipJudgment: { ...judgment,
              temporalState: generated.temporalState, confidence: generated.confidence,
              ...(samePerson && { samePerson: { ...samePerson, sourceId: sourceByRef.get(samePerson.sourceRef).source.id } }),
            }, extractionReceipt }),
          },
          createdAt: recordedAt,
        });
        keepResult(candidateIndex, generated, {
          status: "analysis_pending",
          reasons: [],
          stateAnalysisRequestId: request.id,
          stateAnalysisRequestInserted: request.wasInserted,
        }, referenced, candidateIdentity);
        continue;
      }
      const result = applyMemoryCandidate(repository, {
        agentId,
        kind: generated.kind,
        title: generated.title,
        content: generated.content,
        personSpans: generated.personSpans,
        subjectRole: generated.subjectRole,
        subjectKey: subjectKeyFor(generated, agentId, candidateIdentity),
        canonicalKey: generated.canonicalKey,
        reality: generated.reality,
        worldId: generated.worldId,
        worldFrame: generated.worldFrame,
        evidenceMode: generated.evidenceMode,
        temporalState: generated.temporalState,
        revisionAction: generated.revisionAction,
        eventDate: generated.eventDate || null,
        eventStart: generated.eventStart || null,
        eventEnd: generated.eventEnd || null,
        knownAt: firstEvidenceKnownAt(referenced, recordedAt),
        confidence: generated.confidence,
        importance: generated.importance,
        actorRoles: structuredActorRoles(generated, agentId, candidateIdentity),
        evidenceLinks: referenced.map(item => ({
          sourceId: item.source.id,
          relation: "evidence",
          ...extractionSourceEvidence(generated, item.message, agentId, candidateIdentity),
          provenance: "suzu-memory-extraction-v1",
        })),
        metadata: {
          entityIds: generated.entityIds,
          subjectName: generated.subjectName,
          ...(generated.kind === 'reflection' && generated.stateTarget && { reflectionTarget: generated.stateTarget }),
          ...sourceTimeMetadata(generated, referenced),
          sourceRefs: generated.sourceRefs,
          inputEventTypes: [...new Set(referenced.map((item) => clean(item.message.sourceKind))
            .filter(Boolean))],
          extractionBatchId: batchId,
          archiveWindowId: clean(referenced[0]?.message?.archiveWindowId),
          sourceLanguage: referencedSourceLanguage(referenced),
          generator: "suzu-memory-extraction-v1",
        },
      }, { recordedAt });
      if (result.memory) {
        for (const evidence of referenced) {
          repository.upsertEdge({
            agentId,
            fromMemoryId: result.memory.id,
            toMemoryId: evidence.memoryId,
            relation: "supported_by",
            direction: "directed",
            weight: 1,
            confidence: generated.confidence,
            provenance: "suzu-memory-extraction-v1",
          });
        }
      }
      keepResult(candidateIndex, generated, {
        status: result.status,
        reasons: result.reasons,
        memoryId: result.memory?.id || "",
      }, referenced, candidateIdentity);
    }
    for (const [ref, ids] of sourceEntityMentions) {
      repository.linkMemoryEntities({ memoryId: sourceByRef.get(ref).memoryId, entityIds: [...ids] });
    }
    return {
      messagesArchived,
      utteranceMemoryIds: evidence.map(item => item.memoryId),
      candidateResults: results,
      memoriesStored: results.filter((result) => (
        ["created", "reinforced", "update", "correct", "contradict", "complete", "cancel"]
          .includes(result.status)
      )).length,
      memoriesForReview: results.filter((result) => result.status === "review").length,
      memoriesRejected: results.filter((result) => result.status === "reject").length,
      stateAnalysisRequestsQueued: results.filter((result) => result.stateAnalysisRequestId).length,
    };
  });
}
