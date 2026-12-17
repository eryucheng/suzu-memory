import { createHash } from "node:crypto";
import {
  enqueueMemoryMaintenanceTasks,
  entityLabelKey,
  entityLabelOccurs,
  extractedMemoryWorld,
  isEventSourceSenderTemporary,
  isStatefulMemoryKind,
  isCurrentEvidenceSource,
  isValidCalendarDate,
  MAINTENANCE_TASK_TYPES,
  normalizeStateAnalysisTargetSpec,
  sourceCalendarTimeKnown,
  storedPersonText,
  UNKNOWN_CALENDAR_TIME,
} from "@suzu-memory/core";
import { resolveExtractionActor } from './participant-identity.mjs';
import { normalizeExtractionLanguage } from './prompt.mjs';

export function clean(value) {
  return String(value ?? "").trim();
}

export function isoTimestamp(value, fallback = null) {
  if (value === null || value === undefined || value === '' || value === UNKNOWN_CALENDAR_TIME) return fallback;
  const timestamp = new Date(value);
  return Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : fallback;
}

export function preserveCalendarTime(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const text = clean(value);
  if (!text || text === UNKNOWN_CALENDAR_TIME) return fallback;
  if (isValidCalendarDate(text)) return text;
  const timestamp = new Date(text);
  return Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : fallback;
}

export function sourceTimeMetadata(generated, referenced) {
  const ref = generated.eventTimeSourceRef, sourceId = generated.metadata?.eventTimeSourceId;
  const anchor = (ref || sourceId) && referenced.find(({ message, source }) =>
    (ref && message.memoryRef === ref) || source.id === sourceId);
  const range = anchor && generated.eventTimeRange;
  const expectedRange = anchor && generated.expectedTimeRange;
  const expectedDate = clean(generated.expectedDate);
  const expectedStart = isoTimestamp(generated.expectedStart, '');
  const expectedEnd = isoTimestamp(generated.expectedEnd, '');
  const hasExtractedEventTime = Boolean(generated.eventDate || generated.eventStart || generated.eventEnd || range
    || expectedDate || expectedStart || expectedEnd || expectedRange);
  const itemKnown = item => sourceCalendarTimeKnown({
    ...item.source,
    metadata: item.message?.sourceMetadata || item.source?.metadata,
  });
  const allSourcesTimeless = referenced.length > 0 && referenced.every(item => !itemKnown(item));
  const anySynthetic = referenced.some(item =>
    item.message?.sourceMetadata?.timelineOrder === 'synthetic-only'
    || item.message?.sourceMetadata?.eventMetadata?.timelineOrder === 'synthetic-only'
    || item.source?.metadata?.timelineOrder === 'synthetic-only'
    || item.source?.metadata?.eventMetadata?.timelineOrder === 'synthetic-only');
  return {
    ...(anchor ? { eventTimeSourceId: anchor.source.id } : {}),
    ...(range ? { eventTimeRange: range } : {}),
    ...(expectedDate ? { expectedDate } : {}),
    ...(expectedStart ? { expectedStart } : {}),
    ...(expectedEnd ? { expectedEnd } : {}),
    ...(expectedRange ? { expectedTimeRange: expectedRange } : {}),
    ...(allSourcesTimeless ? {
      sourceTimeKnown: false,
      sourceTimePrecision: 'none',
      ...(hasExtractedEventTime && !anySynthetic ? { explicitEventTime: true } : {}),
    } : {}),
  };
}

export function sourceLanguage(value) {
  return normalizeExtractionLanguage(value) || 'unknown';
}

export function referencedSourceLanguage(referenced = []) {
  const languages = new Set(referenced
    .map((item) => sourceLanguage(item?.message?.sourceLanguage))
    .filter((value) => value !== "unknown"));
  if (languages.size === 1) return [...languages][0];
  return languages.size > 1 ? "mixed" : "unknown";
}

export function collectSourceEntityMentions(byRef, candidate, referenced) {
  const add = (ref, id) => {
    if (!byRef.has(ref)) byRef.set(ref, new Set());
    byRef.get(ref).add(id);
  };
  const literal = [];
  for (const mention of candidate.entityMentionEvidence || []) {
    if (mention.sourceRef) add(mention.sourceRef, mention.entityId);
    else literal.push(mention);
  }
  if (!literal.length) return;
  for (const { message } of referenced) {
    const text = entityLabelKey(message.text);
    for (const { entityId, labels } of literal) {
      if (labels?.some(label => entityLabelOccurs(text, entityLabelKey(label)))) add(message.memoryRef, entityId);
    }
  }
}

export function stableId(prefix, ...parts) {
  const digest = createHash("sha256")
    .update(parts.map(clean).join("\u001f"))
    .digest("hex")
    .slice(0, 24);
  return `${prefix}-${digest}`;
}

function actorKeyFor(actorRole, actorName, agentId, identity = {}, actorKey, status) {
  return resolveExtractionActor({ role: actorRole, name: actorName, key: actorKey, status }, { ...identity, agentId }).key;
}

export function actorIdentityKeys(agentId, identity = {}) {
  return {
    primaryUserId: clean(identity?.primaryUserId ?? "user"),
    companionId: clean(identity?.companionId) || clean(agentId),
    participants: (identity.participants || []).map(({ actorRole, actorKey, name, aliases, temporary }) => ({
      actorRole, actorKey, name, aliases, ...(temporary ? { temporary: true } : {}),
    })),
    unresolvedActorScope: clean(identity.unresolvedActorScope),
    ...(identity.eventSourceIdentity ? { eventSourceIdentity: true } : {}),
  };
}

export function subjectKeyFor(candidate, agentId, identity) {
  if (candidate.subjectRole === 'shared' && identity?.eventSourceIdentity) {
    const actors = [...new Set(candidate.actorRoles.filter(actor => ['experiencer', 'participant'].includes(actor.role))
      .map(actor => ({ role: actor.actorRole, key: actorKeyFor(actor.actorRole, actor.actorName, agentId, identity, actor.actorKey, actor.identityStatus) }))
      .filter(actor => actor.key)
      .map(actor => `${actor.role}:${encodeURIComponent(actor.key)}`))].sort();
    return actors.length >= 2 ? `shared:${actors.join('|')}` : '';
  }
  return actorKeyFor(candidate.subjectRole, candidate.subjectName, agentId, identity, candidate.subjectKey, candidate.subjectIdentityStatus);
}

export function resolveExtractedCandidateStateTarget(candidate, agentId, identity) {
  const target = candidate.stateTarget || {};
  if (candidate.stateFamily === "identity") {
    return normalizeStateAnalysisTargetSpec("identity", {
      identityField: target.identityField,
      fieldCardinality: target.fieldCardinality,
    }, { allowEmpty: false });
  }
  if (candidate.stateFamily === "belief") {
    if (!Object.keys(target).length) return {};
    return normalizeStateAnalysisTargetSpec("belief", {
      objectRole: target.objectRole,
      objectKey: actorKeyFor(target.objectRole, target.objectName, agentId, identity, target.objectKey, target.objectIdentityStatus),
      objectLabel: target.objectName,
      ...(target.objectEntityId ? { objectEntityId: target.objectEntityId, objectKind: target.objectKind } : {}),
    }, { allowEmpty: false });
  }
  if (candidate.stateFamily === "relationship") {
    return normalizeStateAnalysisTargetSpec("relationship", {
      counterpartRole: target.counterpartRole,
      counterpartKey: actorKeyFor(
        target.counterpartRole,
        target.counterpartName,
        agentId,
        identity, target.counterpartKey, target.counterpartIdentityStatus,
      ),
      counterpartLabel: target.counterpartName,
      direction: "holder_to_counterpart",
      ...(target.counterpartEntityId ? { counterpartEntityId: target.counterpartEntityId, counterpartKind: target.counterpartKind } : {}),
      ...(target.relationshipDimension ? { relationshipDimension: target.relationshipDimension } : {}),
      ...(target.roleCode ? { roleCode: target.roleCode } : {}),
    }, { allowEmpty: false });
  }
  if (candidate.stateFamily === "affective_association") {
    return normalizeStateAnalysisTargetSpec("affective_association", {
      triggerRole: target.triggerRole,
      triggerKey: actorKeyFor(target.triggerRole, target.triggerName, agentId, identity, target.triggerKey, target.triggerIdentityStatus),
      triggerLabel: target.triggerName,
      ...(target.triggerEntityId ? { triggerEntityId: target.triggerEntityId, triggerKind: target.triggerKind } : {}),
    }, { allowEmpty: false });
  }
  return {};
}

export function structuredActorRoles(candidate, agentId, identity) {
  const roles = (Array.isArray(candidate.actorRoles) ? candidate.actorRoles : []).map((actor) => ({
    ...actor,
    role: actor.role,
    actorRole: actor.actorRole,
    actorKey: actorKeyFor(actor.actorRole, actor.actorName || actor.metadata?.actorName, agentId, identity, actor.actorKey, actor.identityStatus),
    isPrimary: false,
    confidence: actor.confidence,
    provenance: "suzu-memory-extraction-v1",
    metadata: { actorName: clean(actor.actorName),
      ...(actor.identityStatus === 'unresolved'
        ? { identityStatus: 'unresolved', evidenceScope: clean(identity.unresolvedActorScope) } : {}) },
  }));
  const holderRole = candidate.kind === "belief_state"
    ? "belief_holder"
    : candidate.kind === "preference" ? "preference_holder" : "";
  if (holderRole && candidate.subjectRole !== "unknown") {
    const subjectKey = subjectKeyFor(candidate, agentId, identity);
    if (!roles.some((actor) => (
      actor.role === holderRole
      && actor.actorRole === candidate.subjectRole
      && actor.actorKey === subjectKey
    ))) {
      roles.push({
        role: holderRole,
        ...(candidate.subjectEntityRef ? { entityRef: candidate.subjectEntityRef, identityStatus: candidate.subjectIdentityStatus } : {}),
        actorRole: candidate.subjectRole,
        actorKey: subjectKey,
        isPrimary: true,
        confidence: candidate.confidence,
        provenance: "suzu-memory-extraction-v1-kind-subject",
        metadata: { actorName: clean(candidate.subjectName) },
      });
    }
  }
  return roles;
}

/** Resolve candidate identities against the captured host participants. */
export function resolveExtractedCandidateIdentity(candidate, agentId, identity) {
  return { subjectKey: subjectKeyFor(candidate, agentId, identity),
    actorRoles: structuredActorRoles(candidate, agentId, identity) };
}

export function extractionSourceEvidence(candidate, message, agentId, identity) {
  const speaker = isEventSourceSenderTemporary(message.eventSource)
    ? null
    : message.speakerIdentity || (message.role === "user"
      ? { actorRole: "user", actorKey: clean(identity.primaryUserId ?? "user") }
      : message.role === "assistant"
        ? { actorRole: "agent", actorKey: clean(identity.companionId) || clean(agentId) } : null);
  const sameSubject = speaker && candidate.subjectRole === speaker.actorRole
    && subjectKeyFor(candidate, agentId, identity) === speaker.actorKey;
  const participant = speaker && structuredActorRoles(candidate, agentId, identity).some(actor =>
    ["participant", "experiencer"].includes(actor.role)
    && actor.actorRole === speaker.actorRole && actor.actorKey === speaker.actorKey);
  const authority = candidate.evidenceMode === "inferred" ? "model_inference"
    : candidate.evidenceMode === "observed" ? "direct_observation"
      : sameSubject ? "subject_firsthand"
        : participant ? "participant_firsthand" : speaker ? "hearsay" : "unknown";
  return { authority, sourceTrust: authority === "subject_firsthand" ? 0.9
    : authority === "direct_observation" ? 0.8 : 0.5, evidenceStrength: 1 };
}

export function firstEvidenceKnownAt(referenced, fallback) {
  if (referenced.length > 0 && referenced.every(item => !sourceCalendarTimeKnown({
    ...item.source,
    metadata: item.message?.sourceMetadata || item.source?.metadata,
  }))) {
    return null;
  }
  const dated = referenced
    .filter(item => sourceCalendarTimeKnown({ ...item.source, metadata: item.message?.sourceMetadata || item.source?.metadata }))
    .map(item => preserveCalendarTime(item.source.known_at))
    .filter(Boolean)
    .map(value => ({ value, sortKey: isValidCalendarDate(value) ? `${value}T00:00:00.000Z` : value }))
    .sort((left, right) => left.sortKey.localeCompare(right.sortKey));
  return dated[0]?.value || fallback;
}

export function decisionForResult(result) {
  if (result.status === "review") return "review";
  if (result.status === "reject") return "reject";
  if (result.stateAnalysisRequestId) return "store";
  return result.memoryId ? "store" : "reject";
}

function sameActor(candidate, actor) {
  return actor.actorRole === candidate.subjectRole && actor.actorKey === candidate.subjectKey;
}

export function evidenceAlignmentProblems(candidate, referencedMessages, identity = {}) {
  const problems = new Set();
  const hasUserEvidence = referencedMessages.some((message) => message.role === "user");
  const hasAgentEvidence = referencedMessages.some((message) => message.role === "assistant");
  if (candidate.subjectRole === "other" && !clean(candidate.subjectName)) {
    problems.add("other-memory-without-subject-name");
  }
  if (
    !identity.eventSourceIdentity && candidate.kind === "commitment"
    && candidate.subjectRole === "shared"
    && (!hasUserEvidence || !hasAgentEvidence)
  ) {
    problems.add("shared-commitment-without-bilateral-source");
  }

  const holderRole = candidate.kind === "belief_state"
    ? "belief_holder"
    : candidate.kind === "preference" ? "preference_holder" : "";
  for (const actor of Array.isArray(candidate.actorRoles) ? candidate.actorRoles : []) {
    if (holderRole && actor.role === holderRole && !sameActor(candidate, actor)) {
      problems.add("holder-conflicts-with-subject");
    }
  }
  if (identity.eventSourceIdentity) {
    const people = [[candidate.subjectKey, candidate.subjectRole, candidate.subjectIdentityStatus], ...candidate.actorRoles.map(actor => [actor.actorKey, actor.actorRole, actor.identityStatus]),
      ...['object', 'counterpart', 'trigger'].map(prefix => [candidate.stateTarget?.[`${prefix}Key`], candidate.stateTarget?.[`${prefix}Role`], candidate.stateTarget?.[`${prefix}IdentityStatus`]])];
    for (const [key, role, status] of people) {
      if (!role || role === 'world' || role === 'shared') continue;
      if (status === 'ambiguous') problems.add('ambiguous-participant-identity');
      if (status === 'conflict' || ['user', 'agent'].includes(role) && !identity.participants.some(person => person.actorRole === role && person.actorKey === key)) problems.add('participant-identity-mismatch');
    }
    if (candidate.subjectRole === 'shared' && !subjectKeyFor(candidate, '', identity)) problems.add('shared-memory-needs-explicit-participants');
  }
  return [...problems];
}

const PROVISIONAL_EVIDENCE_REASONS = new Set([
  "state-analysis-specialist-fallback",
]);

function provisionalReviewAllowed(reasons) {
  const normalized = Array.isArray(reasons) ? reasons.map(clean).filter(Boolean) : [];
  return normalized.length > 0
    && normalized.every((reason) => PROVISIONAL_EVIDENCE_REASONS.has(reason));
}

export function storeProvisionalEvidence({
  repository,
  agentId,
  batchId,
  candidateIndex,
  generated,
  reasons,
  referenced,
  recordedAt,
  identity = {},
}) {
  if (!provisionalReviewAllowed(reasons)) return null;
  const decisionId = stableId("ingest", agentId, batchId, candidateIndex);
  const memoryId = stableId("provisional", agentId, batchId, candidateIndex);
  const actorKeys = actorIdentityKeys(agentId, identity);
  const actorRoles = structuredActorRoles(generated, agentId, actorKeys);
  const memory = repository.upsertMemory({
    id: memoryId,
    agentId,
    kind: generated.kind,
    layer: "provisional",
    title: storedPersonText(generated.title, generated.personSpans?.title),
    content: storedPersonText(generated.content, generated.personSpans?.content),
    subjectRole: generated.subjectRole,
    subjectKey: subjectKeyFor(generated, agentId, actorKeys),
    canonicalKey: generated.canonicalKey,
    ...extractedMemoryWorld(generated, referenced[0]?.message),
    evidenceMode: generated.evidenceMode,
    representationLayer: generated.evidenceMode === "inferred" && isStatefulMemoryKind(generated.kind)
      ? "inferred" : "unspecified",
    stateFamily: isStatefulMemoryKind(generated.kind)
      ? generated.stateFamily
      : "not_applicable",
    temporalState: generated.temporalState,
    revisionAction: "add",
    eventDate: generated.eventDate || null,
    eventStart: generated.eventStart || null,
    eventEnd: generated.eventEnd || null,
    knownAt: firstEvidenceKnownAt(referenced, recordedAt),
    recordedAt,
    status: "archived",
    confidence: generated.confidence,
    importance: generated.importance,
    perspective: "agent",
    actorRoles,
    metadata: {
      provisional: true,
      ...sourceTimeMetadata(generated, referenced),
      reviewState: "pending",
      epistemicStatus: generated.evidenceMode === "inferred" ? "agent_impression" : "source_record",
      epistemicHolderRole: "agent",
      epistemicHolderKey: actorKeys.companionId,
      describedSubjectRole: generated.subjectRole,
      describedSubjectKey: subjectKeyFor(generated, agentId, actorKeys),
      actorIdentity: actorKeys,
      ingestionDecisionId: decisionId,
      reviewReasonCodes: reasons,
      subjectName: generated.subjectName,
      ...(generated.stateFamily === 'identity' && generated.stateTarget && { stateTarget: generated.stateTarget }),
      sourceEvidenceMode: generated.evidenceMode,
      sourceRefs: generated.sourceRefs,
      extractionBatchId: batchId,
      archiveWindowId: clean(referenced[0]?.message?.archiveWindowId),
      sourceLanguage: referencedSourceLanguage(referenced),
      generator: "suzu-memory-provisional-evidence-v2",
    },
  });
  repository.linkMemoryEntities({ memoryId: memory.id, entityIds: generated.entityIds || [] });
  for (const item of referenced) {
    repository.linkSource(memory.id, item.source.id, "evidence", {
      ...extractionSourceEvidence(generated, item.message, agentId, identity),
      provenance: "suzu-memory-provisional-evidence-v2",
      metadata: {
        provisional: true,
        ingestionDecisionId: decisionId,
      },
    });
  }
  return memory;
}

export function fallbackStateAnalysisToProvisionalReview({
  repository,
  request,
  reason = "state-analysis-specialist-failed",
  preferenceAccumulationErrorCode,
  recordedAt = new Date().toISOString(),
} = {}) {
  if (!repository || !request) {
    throw new Error("State analysis fallback requires repository and request.");
  }
  const decision = repository.getIngestionDecisionByBatchCandidate(
    request.agent_id,
    request.batch_id,
    request.candidate_index,
  );
  if (!decision) {
    throw new Error("State analysis fallback could not find its ingestion decision.");
  }
  const generated = { ...decision.candidate, canonicalKey: request.canonical_key };
  const fallbackReason = "state-analysis-specialist-fallback";
  // Preserve the extraction decision's identity when an invalid request binding
  // is sent back to review; never reassign the original candidate's subject.
  const actorIdentity = decision.candidate.metadata?.actorIdentity || request.metadata?.actorIdentity || {};
  return repository.transaction(() => {
    const bySource = new Map();
    for (const memoryId of request.memoryIds) {
      const detail = repository.getMemoryDetail(request.agent_id, memoryId);
      const speaker = detail?.roles.find(role => role.role === 'speaker');
      for (const source of detail?.sources || []) {
        if (!isCurrentEvidenceSource(detail.memory, source)) continue;
        const original = detail.memory.kind !== 'utterance' || (source.relation === 'verbatim' && source.content === detail.memory.content);
        bySource.set(source.id, { source, memoryId, original, message: {
          role: source.metadata?.role,
          speakerIdentity: speaker ? { actorRole: speaker.actor_role, actorKey: speaker.actor_key } : null,
          worldId: source.world_id, worldFrame: source.world_frame,
          archiveWindowId: source.metadata?.archiveWindowId, sourceLanguage: source.metadata?.sourceLanguage,
        } });
      }
    }
    const referenced = decision.sourceIds.map(sourceId => bySource.get(sourceId));
    if (!referenced.length || referenced.some(item => !item)) return { provisional: null, decision,
      request: repository.resolveStateAnalysisRequest({ agentId: request.agent_id, requestId: request.id,
        status: 'cancelled', errorMessage: 'State analysis source changed.', metadata: { outcome: 'source-invalidated' },
        resolvedAt: recordedAt }) };
    if (referenced.some(item => !item.original)) return { provisional: null, decision,
      request: repository.resolveStateAnalysisRequest({ agentId: request.agent_id, requestId: request.id,
        status: 'completed', errorMessage: 'Edited evidence cannot publish the original extraction as a fallback.',
        metadata: { outcome: 'stale-extraction-fallback' }, resolvedAt: recordedAt }) };
    const provisional = storeProvisionalEvidence({
      repository,
      agentId: request.agent_id,
      batchId: request.batch_id,
      candidateIndex: request.candidate_index,
      generated,
      reasons: [fallbackReason],
      referenced,
      recordedAt,
      identity: actorIdentity,
    });
    if (!provisional) throw new Error("State analysis fallback did not create a provisional memory.");
    if (request.metadata?.stateIdentityResolution?.resolution === 'matched') {
      repository.upsertEdge({ agentId: request.agent_id, fromMemoryId: provisional.id,
        toMemoryId: request.metadata.stateIdentityResolution.candidateId, relation: 'associated_with',
        direction: 'directed', weight: 1, confidence: generated.confidence,
        provenance: 'state-identity-resolution-v1',
        metadata: { stateAnalysisRequestId: request.id, reviewRequired: true } });
    }
    const updatedDecision = repository.deferIngestionDecisionForReview({
      agentId: request.agent_id,
      decisionId: decision.id,
      reasonCodes: [fallbackReason],
      provisionalMemoryId: provisional.id,
    });
    enqueueMemoryMaintenanceTasks({
      repository,
      agentId: request.agent_id,
      batchId: request.batch_id,
      memoryIds: [provisional.id],
      taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding],
    });
    const resolvedRequest = repository.resolveStateAnalysisRequest({
      agentId: request.agent_id,
      requestId: request.id,
      status: "completed",
      errorMessage: clean(reason),
      metadata: {
        outcome: "provisional-review",
        fallbackReason,
        provisionalMemoryId: provisional.id,
        ingestionDecisionId: decision.id,
        ...(preferenceAccumulationErrorCode && { preferenceAccumulationErrorCode }),
      },
    });
    return {
      provisional,
      decision: updatedDecision,
      request: resolvedRequest,
    };
  });
}
