import { createHash } from "node:crypto";
import { memoryWorldScope, memoryWorldsCompatible } from './ontology.mjs';
import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES } from './maintenance-tasks.mjs';
import { executionEventSourceView } from "./event-source-execution.mjs";
import { eventCalendarRange, hasExplicitEventTime, isValidCalendarDate, legacyGoalCalendarDate, modelCalendarFields, sourceCalendarTimeKnown } from './calendar-time.mjs';
import { reportedStateEvidenceAvailable } from './evidence-source-helpers.mjs';
import { readOrganizationInput } from './organization-input.mjs';
import { finishOrganizationInputMutation } from './organization-invalidation.mjs';
import { readStateObservationExtractionFields } from './state-extraction-fields.mjs';
import { isCurrentStateVersion } from './memory-dispute-predicates.mjs';
import { recordMemoryDispute, refreshMemoryDisputes } from './memory-disputes.mjs';
import { recordStateClosure } from './state-closure.mjs';
import { reconcilePreferenceEstablishedPromotion } from './state-promotion-policy.mjs';
import { storedPersonText } from './person-storage.mjs';
import { joinPersonText } from './person-text.mjs';
import {
  bounded, clean, currentState, EVIDENCE_FIELDS, isRepeatedReportedStateTransition,
  isReportedPreferenceReinforcement, isVersionedReportedGoalProgress, iso, preferenceApplication,
  provisionalStateId, readReportedStateDraft, readStateAnalysisSemanticMemory,
  REPORTED_STATE_REINFORCEMENT_PROVENANCE, ReportedStateInputChangedError, reportedProposalWorld,
  reportedStateMaterializedMemory, reportedStateVersion, ROOT_STATE_SCOPE_KEY, SAME_STATE_ACTIONS,
  stateEvidenceProvenance, TERMINAL_ACTIONS, usesPreferenceApplication, writesStateVersion,
} from './reported-state-evidence-review.mjs';

function memoryLayer(stateFamily) {
  if (stateFamily === "goal") return "prospective";
  if (stateFamily === "relationship") return "relational";
  return "semantic";
}

export function actorRoles(proposal, { provisional = false } = {}) {
  const roles = [{
    role: "subject",
    actorRole: proposal.subject_role,
    actorKey: proposal.subject_key,
    isPrimary: true,
    confidence: 1,
    provenance: provisional ? "pending-reported-state-proposal-v1" : "accepted-reported-state-proposal-v1",
    metadata: { reportedStateProposalId: proposal.id },
  }];
  if (proposal.proposed_kind === "belief_state") {
    roles.push({ ...roles[0], role: "belief_holder" });
  } else if (proposal.proposed_kind === "preference") {
    roles.push({ ...roles[0], role: "preference_holder" });
  }
  const counterpart = proposal.draft?.counterpart;
  if (proposal.state_family === "relationship" && clean(counterpart?.role) && clean(counterpart?.key)) {
    roles.push({
      role: "participant",
      actorRole: clean(counterpart.role),
      actorKey: clean(counterpart.key),
      isPrimary: false,
      confidence: 1,
      provenance: provisional ? "pending-reported-state-proposal-v1" : "accepted-reported-state-proposal-v1",
      metadata: { reportedStateProposalId: proposal.id, label: clean(counterpart.label) },
    });
  }
  return roles;
}

export function reportedStateContent(repository, proposal, evidence, semantic, title) {
  if (isVersionedReportedGoalProgress(proposal)) {
    const text = clean(proposal.draft.goalClaim.text);
    const judgment = evidence.observation.payload?.stateJudgment;
    return storedPersonText(text, judgment?.value === text ? judgment.valuePersonSpans : []);
  }
  const values = proposal.state_family === "identity" ? proposal.draft?.identityClaim?.values : null;
  if (values?.length > 1 || values?.some(item => item.valuePersonSpans?.length || item.scopePersonSpans?.length)) {
    const items = values.flatMap(item => {
      const value = storedPersonText(clean(item.valueText), item.valuePersonSpans);
      const scope = clean(item.valueScope);
      if (scope) return [joinPersonText([value, ' (', storedPersonText(scope, item.scopePersonSpans), ')'])];
      return clean(item.valueText) ? [value] : [];
    });
    return joinPersonText([title, ':\n', joinPersonText(items, '; ')]);
  }
  if (semantic) return semantic.content;
  const statements = new Map();
  for (const { detail: { memory, personSpans } } of evidence.contributions || []) {
    const text = clean(memory.content);
    if (!text) continue;
    const value = stateMemoryText(repository, memory, 'content', text, personSpans?.content);
    statements.set(JSON.stringify(value), value);
  }
  return statements.size > 1 ? joinPersonText([...statements.values()], '\n')
    : stateMemoryText(repository, evidence.detail.memory, 'content', evidence.contentSnapshot, evidence.detail.personSpans?.content);
}

const hasEventTime = memory => memory && (memory.event_date || memory.event_start || memory.event_end || eventCalendarRange(memory));

export function reportedStateCalendar(proposal, semantic, previous, evidence) {
  const priorTime = isVersionedReportedGoalProgress(proposal) ? previous : null;
  const calendar = hasEventTime(semantic) ? semantic : hasEventTime(priorTime) ? priorTime : semantic;
  const eventDate = calendar?.event_date || (!hasEventTime(calendar) && legacyGoalCalendarDate(priorTime)) || null;
  const eventTimeRange = eventCalendarRange(calendar);
  const eventTimeSourceId = calendar?.metadata?.eventTimeSourceId;
  const sourceTimeMeta = modelCalendarFields(evidence.detail.memory, [], evidence.detail.sources);
  const explicitEventTime = hasExplicitEventTime(calendar);
  return {
    eventDate, eventStart: calendar?.event_start || null, eventEnd: calendar?.event_end || null,
    metadata: {
      ...sourceTimeMeta,
      ...(eventDate || hasEventTime(calendar) ? {
        ...(eventTimeSourceId && { eventTimeSourceId }),
        ...(eventTimeRange && { eventTimeRange }),
        ...(explicitEventTime && { explicitEventTime: true }),
      } : {}),
    },
  };
}

export function statePersonText(repository, proposal, memory, field, text) {
  const drafted = proposal.draft?.[field];
  if (drafted && typeof drafted === 'object') return drafted;
  return stateMemoryText(repository, memory, field, text);
}

function stateMemoryText(repository, memory, field, text, personSpans) {
  const original = memory?.[field];
  if (typeof text !== 'string' || typeof original !== 'string' || (original !== text && original.trim() !== text)) return text;
  const spans = personSpans ?? repository.listMemoryPersonSpans(memory.id)[field];
  if (original === text || !spans.length) return storedPersonText(text, spans);
  const start = original.length - original.trimStart().length;
  return storedPersonText(text, spans.filter(span => span.start_utf16 >= start && span.end_utf16 <= start + text.length)
    .map(span => ({ ...span, start_utf16: span.start_utf16 - start, end_utf16: span.end_utf16 - start })));
}

export function reportedStateTarget(proposal, semantic) {
  const target = semantic?.metadata?.stateTarget;
  if (!target) return {};
  const view = proposal.draft?.relationshipView;
  if (!view?.relationType) return { stateTarget: target };
  const entityId = proposal.draft.counterpart?.entityId;
  return { stateTarget: { ...target, relationshipDimension: view.relationType, roleCode: view.roleCode,
    direction: view.expressedDirection || target.direction,
    ...(entityId && { counterpartEntityId: entityId }) } };
}

export function publishedStateDraft(proposal) {
  if (proposal.state_family !== 'relationship') return proposal.draft;
  const { evidenceObservationIds, evidenceMemoryIds, evidenceSourceIds, ...state } = proposal.draft;
  return state;
}

function evidenceHasKnownCalendarTime(evidence) {
  return sourceCalendarTimeKnown(evidence?.detail?.memory)
    && (evidence?.detail?.sources || []).every(sourceCalendarTimeKnown);
}

function closureValidTo(proposal, evidence) {
  if (!evidenceHasKnownCalendarTime(evidence)) return null;
  const raw = clean(proposal?.draft?.validFrom) || clean(evidence?.observation?.observed_at);
  if (!raw) return null;
  return isValidCalendarDate(raw) ? raw : iso(raw, "validity end");
}

function materializeState(repository, proposal, evidence) {
  const sourceTimeKnown = evidenceHasKnownCalendarTime(evidence);
  const rawValidFrom = clean(proposal.draft.validFrom);
  const validityStart = !sourceTimeKnown
    ? null
    : !rawValidFrom
      ? null
      : isValidCalendarDate(rawValidFrom) ? rawValidFrom : iso(proposal.draft.validFrom, "validity start");
  const pending = repository.getMemory(provisionalStateId(proposal));
  const referenced = pending && pending.status !== 'deleted' && (proposal.state_family === 'preference'
    || pending.metadata?.reportedStateTransition || repository.database.prepare(`SELECT 1 FROM memory_reported_state_proposals
      WHERE agent_id = ? AND previous_memory_id = ? LIMIT 1`).get(proposal.agent_id, pending.id));
  const memoryId = referenced ? pending.id : `reported-state-${createHash("sha256")
    .update(`${proposal.agent_id}\u001f${proposal.id}`)
    .digest("hex")
    .slice(0, 24)}`;
  const stateLabel = clean(proposal.metadata?.target?.stateLabel);
  const semantic = readStateAnalysisSemanticMemory(repository, proposal);
  const extracted = readStateObservationExtractionFields(repository, evidence.observation);
  const previous = isVersionedReportedGoalProgress(proposal) ? repository.getMemory(proposal.previousMemoryId) : null;
  const { metadata: calendarMetadata, ...calendar } = reportedStateCalendar(proposal, semantic, previous, evidence);
  const title = statePersonText(repository, proposal, semantic, 'title', semantic?.title ?? stateLabel);
  return repository.upsertMemory({
    id: memoryId,
    agentId: proposal.agent_id,
    kind: proposal.proposed_kind,
    layer: memoryLayer(proposal.state_family),
    title,
    content: statePersonText(repository, proposal, semantic || pending, 'content', reportedStateContent(repository, proposal, evidence, semantic, title)),
    subjectRole: proposal.subject_role,
    subjectKey: proposal.subject_key,
    canonicalKey: proposal.canonical_key,
    ...reportedProposalWorld(repository, proposal),
    evidenceMode: "explicit",
    representationLayer: "reported",
    stateFamily: proposal.state_family,
    stateScopeKey: proposal.proposed_scope_key,
    statePhase: referenced ? pending.state_phase : proposal.state_phase,
    temporalState: referenced ? pending.temporal_state : proposal.temporal_state,
    revisionAction: proposal.action === 'dispute' ? 'contradict' : ["create", "add_scoped_exception"].includes(proposal.action)
      ? "add"
      : "update",
    ...calendar,
    knownAt: sourceTimeKnown ? (semantic?.known_at || evidence.detail.memory.known_at || evidence.observation.observed_at) : null,
    validFrom: validityStart,
    validTo: referenced ? pending.valid_to : null,
    status: proposal.action === 'dispute' ? 'disputed' : referenced && pending.status === "superseded" ? pending.status : "active",
    confidence: bounded(evidence.observation.confidence, 0.75),
    importance: extracted.importance ?? 0.6,
    actorRoles: actorRoles(proposal),
    metadata: {
      reportedStateProposalId: proposal.id,
      ...(proposal.action === 'dispute' && { memoryDisputeSide: true }),
      ...calendarMetadata,
      reportedStateAction: proposal.action,
      reportedStateReviewVersion: proposal.review_version,
      reportedStateInputHash: proposal.input_hash,
      reportedStateDraft: publishedStateDraft(proposal),
      ...reportedStateTarget(proposal, semantic),
      truthBoundary: proposal.metadata?.truthBoundary || {},
      ...(referenced && pending.metadata?.reportedStateTransitionId
        ? { reportedStateTransitionId: pending.metadata.reportedStateTransitionId } : {}),
    },
  });
}

export function hasOriginalRelationshipSupport(repository, memory, view) {
  const support = repository.database.prepare(`SELECT link.source_id AS id
    FROM memory_reported_state_proposal_observations AS evidence
    CROSS JOIN memory_state_observation_sources AS support ON support.observation_id = evidence.observation_id
    CROSS JOIN memory_sources AS link ON link.memory_id = ? AND link.source_id = support.source_id
    CROSS JOIN source_records AS source ON source.id = link.source_id AND source.lifecycle = 'active'
    WHERE evidence.proposal_id = ? AND ${reportedStateEvidenceAvailable('link')}
      AND json_extract(link.metadata_json, '$.sameStateConfirmation') IS NOT 1`);
  for (const { id } of support.iterate(memory.id, memory.metadata.reportedStateProposalId || '')) {
    if (!view || view.sourceIds.has(id)) return true;
  }
  return false;
}

export function attachSelectedEvidence(repository, proposal, targetMemory, evidence, {
  challenged = false,
  provisional = false,
  confirmation = false,
  edgeOnly = false,
} = {}) {
  const relationshipConfirmation = confirmation && proposal.state_family === 'relationship';
  const before = !provisional && !edgeOnly && !(relationshipConfirmation && hasOriginalRelationshipSupport(repository,
    targetMemory, executionEventSourceView(repository, proposal.agent_id)))
    && readOrganizationInput(repository, proposal.agent_id, [targetMemory.id]);
  if (!edgeOnly && !confirmation) {
    const related = [readStateAnalysisSemanticMemory(repository, proposal)?.id,
      ...(evidence.contributions || [evidence]).map(item => item.detail.memory.id)].filter(Boolean);
    const entityIds = [...new Set(related.flatMap(id => repository.listMemoryEntities(id).map(entity => entity.id)))];
    repository.linkMemoryEntities({ memoryId: targetMemory.id, entityIds });
  }
  const existingDraft = confirmation && !relationshipConfirmation ? readReportedStateDraft(targetMemory) : {};
  const existingObservations = new Set(existingDraft.evidenceObservationIds || []);
  const existingSources = new Set(confirmation && !relationshipConfirmation
    ? repository.listMemorySources(targetMemory.id).map(source => source.id) : []);
  const linkedSource = relationshipConfirmation && repository.database.prepare(`SELECT 1 FROM memory_sources AS link
    WHERE memory_id = ? AND source_id = ? AND ${reportedStateEvidenceAvailable('link')} LIMIT 1`);
  const dateSource = targetMemory.metadata?.eventTimeSourceId;
  if (isVersionedReportedGoalProgress(proposal) && dateSource && !proposal.draft.evidenceSourceIds?.includes(dateSource)) {
    repository.linkSource(targetMemory.id, dateSource, 'calendar', { provenance: stateEvidenceProvenance(proposal, provisional) });
  }
  for (const contribution of evidence.contributions || [evidence]) {
    if (existingObservations.has(contribution.observation.id)) continue;
    const sourceById = new Map(contribution.detail.sources.map((source) => [source.id, source]));
    let linked = false;
    for (const sourceId of edgeOnly ? [] : contribution.observation.sourceIds) {
      if (linkedSource ? linkedSource.get(targetMemory.id, sourceId) : existingSources.has(sourceId)) continue;
      const source = sourceById.get(sourceId);
      repository.linkSource(targetMemory.id, sourceId, `reported_state_${proposal.action}`, {
        authority: clean(source?.authority) || (contribution.observation.payload?.stateJudgment?.userReportedOther
          ? 'participant_firsthand' : 'subject_firsthand'),
        sourceTrust: bounded(source?.source_trust, 0.8),
        evidenceStrength: bounded(contribution.observation.confidence, 0.75),
        provenance: stateEvidenceProvenance(proposal, provisional),
        metadata: {
          reportedStateProposalId: proposal.id,
          stateFamily: proposal.state_family,
          action: proposal.action,
          observationId: contribution.observation.id,
          ...(confirmation ? { sameStateConfirmation: true } : {}),
        },
      });
      linked = true;
    }
    if (relationshipConfirmation && !linked) continue;
    if (targetMemory.id !== contribution.detail.memory.id) {
      const key = {
        agentId: proposal.agent_id,
        fromMemoryId: targetMemory.id,
        toMemoryId: contribution.detail.memory.id,
        relation: challenged ? "challenged_by" : "supported_by",
      };
      if ((edgeOnly || confirmation) && repository.findEdge(key)) continue;
      repository.upsertEdge({
        ...key,
        direction: "directed",
        weight: challenged ? 0.8 : 0.9,
        confidence: bounded(contribution.observation.confidence, 0.75),
        provenance: stateEvidenceProvenance(proposal, provisional),
        metadata: {
          reportedStateProposalId: proposal.id,
          stateFamily: proposal.state_family,
          action: proposal.action,
          observationId: contribution.observation.id,
        },
      });
    }
  }
  if (before) finishOrganizationInputMutation(repository, { agentId: proposal.agent_id, before });
}

export function withdrawnReportedPreferenceSources(repository, {
  agentId, subjectRole, subjectKey, canonicalKey, stateLabel, world,
}) {
  const rows = repository.database.prepare(`
    WITH withdrawn AS (
      SELECT id, metadata_json FROM memory_reported_state_proposals
      WHERE agent_id=? AND state_family='preference' AND review_state='dismissed'
        AND subject_role=? AND subject_key=?
        AND (canonical_key=? OR lower(trim(json_extract(metadata_json, '$.target.stateLabel')))=?)
    )
    SELECT withdrawn.id AS proposalId, source.value AS id FROM withdrawn
    JOIN json_each(COALESCE(json_extract(metadata_json, '$.reportedPreferenceApplication.sourceIds'),
      json_extract(metadata_json, '$.reportedStateReinforcement.sourceIds'))) source
    UNION
    SELECT withdrawn.id AS proposalId, source.source_id AS id FROM withdrawn
    JOIN memory_reported_state_proposal_observations link ON link.proposal_id=withdrawn.id AND link.evidence_role='selected'
    JOIN memory_state_observation_sources source ON source.agent_id=link.agent_id AND source.observation_id=link.observation_id
  `).all(agentId, subjectRole, subjectKey, canonicalKey, clean(stateLabel).toLowerCase());
  const matching = new Set();
  for (const proposalId of new Set(rows.map(row => row.proposalId))) {
    const proposal = repository.getReportedStateProposal(agentId, proposalId);
    let proposalWorld;
    try {
      proposalWorld = reportedProposalWorld(repository, proposal, { includeDeleted: true });
    } catch (error) {
      if (!(error instanceof ReportedStateInputChangedError)) throw error;
      const memory = reportedStateMaterializedMemory(repository, proposal);
      if (memory?.agent_id === agentId && memory.metadata?.reportedStateProposalId === proposal.id) proposalWorld = memoryWorldScope(memory);
    }
    if (proposalWorld && memoryWorldsCompatible(world, proposalWorld, { allowRealSpaces: true })) matching.add(proposalId);
  }
  return new Set(rows.filter(row => matching.has(row.proposalId)).map(row => row.id));
}

function attachPreferenceSupport(repository, proposal, memory, evidence) {
  const usedSources = new Set(repository.listMemorySources(memory.id).map(source => source.id));
  const withdrawnSources = withdrawnReportedPreferenceSources(repository, {
    agentId: proposal.agent_id,
    subjectRole: proposal.subject_role,
    subjectKey: proposal.subject_key,
    canonicalKey: proposal.canonical_key,
    stateLabel: proposal.metadata?.target?.stateLabel,
    world: memoryWorldScope(memory),
  });
  const addedSources = [];
  for (const contribution of evidence.contributions || [evidence]) {
    const toMemoryId = contribution.detail.memory.id;
    const sourceIds = contribution.observation.sourceIds;
    if (sourceIds.some(id => withdrawnSources.has(id)) || toMemoryId === memory.id) continue;
    const edgeKey = { agentId: proposal.agent_id, fromMemoryId: memory.id, toMemoryId, relation: 'supported_by' };
    const evidenceSourceIds = sourceIds.filter(id => !usedSources.has(id));
    if (!evidenceSourceIds.length || repository.findEdge(edgeKey)) continue;
    repository.upsertEdge({
      ...edgeKey, direction: 'directed', weight: 0.9,
      confidence: bounded(contribution.observation.confidence, 0.75),
      provenance: REPORTED_STATE_REINFORCEMENT_PROVENANCE,
      metadata: { reportedStateProposalId: proposal.id, evidenceSourceIds, sameStateConfirmation: true },
    });
    for (const id of evidenceSourceIds) {
      usedSources.add(id);
      addedSources.push(id);
    }
  }
  return { status: 'reinforced', memory, previous: memory, sourceIds: addedSources };
}

export function appliedReportedPreferenceMemory(repository, proposal, { includeDeleted = false } = {}) {
  if (!usesPreferenceApplication(proposal) || !proposal.resultMemoryId || proposal.review_state === 'dismissed') return null;
  const memory = repository.getMemory(proposal.resultMemoryId);
  if (!memory || (!includeDeleted && memory.status === 'deleted') || memory.agent_id !== proposal.agent_id) return null;
  const application = preferenceApplication(proposal);
  if (proposal.action === 'reinforce') {
    return application?.sourceIds?.length && (includeDeleted || repository.listMemorySources(memory.id).some(source =>
      source.evidence_provenance === REPORTED_STATE_REINFORCEMENT_PROVENANCE
      && source.evidenceMetadata.reportedStateProposalId === proposal.id)) ? memory : null;
  }
  if (proposal.action === 'correct_attribution') {
    return application?.transition && memory.metadata?.reportedStateTransitionId === proposal.id
      && memory.status === 'disputed' ? memory : null;
  }
  const legacyOwnedNode = ['create', 'add_scoped_exception'].includes(proposal.action);
  return memory.metadata?.reportedStateProposalId === proposal.id && !memory.metadata?.manuallyEdited
    && (application ? application.version === reportedStateVersion(memory) : legacyOwnedNode) ? memory : null;
}

export function suspendedReportedPreferenceMemory(repository, proposal) {
  if (proposal?.action === 'reinforce') {
    const memory = appliedReportedPreferenceMemory(repository, proposal, { includeDeleted: true });
    if (!memory) return null;
    const support = repository.database.prepare(`SELECT 1 FROM memory_edges
      WHERE agent_id=? AND from_memory_id=? AND relation='supported_by' AND provenance=?
        AND json_extract(metadata_json, '$.reportedStateProposalId')=? LIMIT 1`)
      .get(proposal.agent_id, memory.id, REPORTED_STATE_REINFORCEMENT_PROVENANCE, proposal.id);
    return support ? memory : null;
  }
  const resultMemoryId = preferenceApplication(proposal || {})?.suspendedMemoryId;
  if (!resultMemoryId || proposal.resultMemoryId) return null;
  const memory = appliedReportedPreferenceMemory(repository, { ...proposal, resultMemoryId }, { includeDeleted: true });
  return memory?.status === 'deleted' ? memory : null;
}

export { recordStateClosure };

export function removeProvisionalState(repository, proposal, actor, reason, retainedMemoryId = "") {
  const memory = repository.getMemory(provisionalStateId(proposal));
  if (memory && memory.id !== retainedMemoryId && memory.status !== "deleted") repository.setMemoryDeleted({
    agentId: proposal.agent_id, memoryId: memory.id, actor, reason,
  });
}

export function finish(repository, proposal, { memory, status, previous }, resolvedBy, note) {
  removeProvisionalState(repository, proposal, resolvedBy, "Reported state proposal accepted.", memory.id);
  return {
    status,
    proposal: repository.resolveReportedStateProposalRecord({
      agentId: proposal.agent_id, proposalId: proposal.id, resolution: "accepted",
      resultMemoryId: memory.id, resolvedBy, note,
    }),
    memory: repository.getMemory(memory.id),
    previous: previous ? repository.getMemory(previous.id) : null,
  };
}

export function rejectUnsafeRootTransition(repository, proposal, current) {
  if (!current || current.state_scope_key !== ROOT_STATE_SCOPE_KEY) return;
  const changesRootLifecycle = writesStateVersion(proposal)
    || Boolean(TERMINAL_ACTIONS[proposal.action])
    || proposal.action === "correct_attribution";
  if (!changesRootLifecycle) return;
  const exceptions = repository.listCurrentScopedExceptions({ agentId: proposal.agent_id, rootMemoryId: current.id });
  const polarity = proposal.draft?.preferenceClaim?.polarity;
  const compatiblePreferenceReplacement = proposal.state_family === 'preference'
    && proposal.action === 'supersede' && ['positive', 'negative'].includes(polarity)
    && exceptions.every(memory => readReportedStateDraft(memory).preferenceClaim?.polarity === polarity);
  if (exceptions.length && !compatiblePreferenceReplacement) {
    throw new ReportedStateInputChangedError(
      "Reported root state has active scoped exceptions and requires explicit scope reconciliation before transition.",
    );
  }
}

function linkScopedState(repository, scoped, root, { proposalId, confidence, provenance }) {
  const key = { agentId: root.agent_id, fromMemoryId: scoped.id, toMemoryId: root.id, relation: 'scoped_exception_to' };
  if (repository.findEdge(key)) return;
  repository.upsertEdge({
    ...key, direction: 'directed', weight: 1, confidence: bounded(confidence, 0.75), provenance,
    metadata: {
      reportedStateProposalId: proposalId, stateFamily: root.state_family,
      targetScopeKey: root.state_scope_key, proposedScopeKey: scoped.state_scope_key,
    },
  });
}

export function linkReportedPreferenceScopes(repository, memory, { proposalId, erasing } = {}) {
  const target = {
    ...memoryWorldScope(memory), agentId: memory.agent_id,
    subjectRole: memory.subject_role, subjectKey: memory.subject_key,
    canonicalKey: memory.canonical_key, representationLayer: 'reported',
  };
  const isRoot = memory.state_scope_key === ROOT_STATE_SCOPE_KEY;
  const root = isRoot ? memory : repository.getCurrentCanonicalMemory({ ...target, stateFamily: 'preference', includeDisputed: true });
  if (!isCurrentStateVersion(root) || erasing?.has(root.id)) return;
  const scopes = isRoot ? repository.findCanonicalMemories({ ...target, statuses: ['active', 'disputed'] })
    .filter(state => state.state_family === 'preference' && state.state_scope_key.startsWith('scope:')) : [memory];
  for (const scoped of scopes) {
    if (!isCurrentStateVersion(scoped) || scoped.metadata?.memoryDisputeSide || erasing?.has(scoped.id)) continue;
    linkScopedState(repository, scoped, root, {
      proposalId: proposalId || scoped.metadata?.reportedStateProposalId,
      confidence: scoped.confidence, provenance: 'reported-preference-proposal-v1',
    });
  }
}

export function reconcilePromotionAgainstReport(repository, memory, { allowCreate = false } = {}) {
  if (memory?.state_family !== 'preference' || memory.state_scope_key !== ROOT_STATE_SCOPE_KEY) return;
  reconcilePreferenceEstablishedPromotion(repository, { ...memoryWorldScope(memory), agentId: memory.agent_id,
    subjectRole: memory.subject_role, subjectKey: memory.subject_key, canonicalKey: memory.canonical_key }, { allowCreate });
}

export function applyReportedState(repository, proposal, evidence, pending = repository.getMemory(provisionalStateId(proposal)), suspended = null) {
  const confirmation = pending?.metadata?.reportedStateConfirmation;
  if (confirmation) {
    const memory = repository.getMemory(confirmation.memoryId);
    if (!isRepeatedReportedStateTransition(repository, proposal) || memory.valid_to !== confirmation.validTo) {
      throw new Error('Reported state confirmation changed after review.');
    }
    attachSelectedEvidence(repository, proposal, memory, evidence, { confirmation: true });
    return { status: 'reinforced', memory, previous: memory };
  }
  let transition = pending?.metadata?.reportedStateTransition;
  if (transition && TERMINAL_ACTIONS[proposal.action]) {
    const memory = repository.getMemory(transition.memoryId);
    if (!memory || memory.agent_id !== proposal.agent_id || memory.status === 'deleted') {
      throw new Error('Reported state transition target is no longer available.');
    }
    attachSelectedEvidence(repository, proposal, memory, evidence);
    return { status: proposal.action, memory, previous: memory, transition };
  }
  const replacedPending = pending?.status === 'superseded' && pending.metadata?.reportedStateTransitionId;
  const current = replacedPending && (proposal.action === 'create' || transition)
    ? (transition ? repository.getMemory(transition.memoryId) : null) : currentState(repository, proposal, transition?.memoryId);
  const materialize = () => suspended ? repository.updateMemoryStatus(suspended.id, 'active')
    : materializeState(repository, proposal, evidence);
  if (proposal.action === 'create') {
    const memory = materialize();
    attachSelectedEvidence(repository, proposal, memory, evidence);
    return { status: 'created', memory };
  }
  if (!current) throw new Error('Reported state transition lost its reviewed current state.');
  if (proposal.action === 'dispute') {
    if (!isCurrentStateVersion(current)) throw new ReportedStateInputChangedError('Dispute requires an open reported state.');
    const memory = materialize();
    attachSelectedEvidence(repository, proposal, memory, evidence);
    recordMemoryDispute(repository, { anchor: current, side: memory, proposalId: proposal.id, confidence: memory.confidence });
    refreshMemoryDisputes(repository, proposal.agent_id, [memory.id]);
    reconcilePromotionAgainstReport(repository, current);
    enqueueMemoryMaintenanceTasks({ repository, agentId: proposal.agent_id, memoryIds: [memory.id],
      batchId: `reported-dispute:${proposal.id}`, taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding] });
    return { status: 'disputed', memory: repository.getMemory(memory.id), previous: repository.getMemory(current.id) };
  }
  if (proposal.action === 'add_scoped_exception') {
    const existingException = repository.getCurrentCanonicalMemory({
      ...reportedProposalWorld(repository, proposal),
      agentId: proposal.agent_id, subjectRole: proposal.subject_role, subjectKey: proposal.subject_key,
      canonicalKey: proposal.canonical_key, representationLayer: 'reported',
      stateFamily: proposal.state_family, stateScopeKey: proposal.proposed_scope_key, includeDisputed: true,
    });
    if (existingException) {
      throw new ReportedStateInputChangedError('This reported-state scope already has a current exception; rebuild against that scope.');
    }
    const memory = materialize();
    attachSelectedEvidence(repository, proposal, memory, evidence);
    if (proposal.state_family !== 'preference') linkScopedState(repository, memory, current, {
      proposalId: proposal.id, confidence: evidence.observation.confidence, provenance: stateEvidenceProvenance(proposal),
    });
    return { status: 'scoped-exception-added', memory, previous: current };
  }
  rejectUnsafeRootTransition(repository, proposal, current);
  if (isReportedPreferenceReinforcement(proposal)) return attachPreferenceSupport(repository, proposal, current, evidence);
  if (SAME_STATE_ACTIONS.has(proposal.action) && !isVersionedReportedGoalProgress(proposal)) {
    attachSelectedEvidence(repository, proposal, current, evidence, { confirmation: true });
    if (proposal.state_family === 'relationship') return { status: 'reinforced', memory: current, previous: current };
    const latest = repository.getMemory(current.id);
    const draft = readReportedStateDraft(latest);
    if (EVIDENCE_FIELDS.some(field => (proposal.draft[field] || []).some(id => !draft[field]?.includes(id)))) {
      repository.updateMemoryMetadata({ agentId: proposal.agent_id, memoryId: current.id,
        metadata: { ...latest.metadata, reportedStateDraft: { ...draft,
          ...Object.fromEntries(EVIDENCE_FIELDS.map(field => [field,
            [...new Set([...(draft[field] || []), ...(proposal.draft[field] || [])])]])),
        } }, reason: 'Retain accepted state confirmation evidence.' });
    }
    return { status: proposal.action === 'reinforce' ? 'reinforced' : 'progress-recorded', memory: current, previous: current };
  }
  if (writesStateVersion(proposal)) {
    const memory = materialize();
    attachSelectedEvidence(repository, proposal, memory, evidence);
    if (current.status !== 'superseded') {
      const close = () => repository.closeCurrentMemoryState({
        agentId: proposal.agent_id, memoryId: current.id, validTo: closureValidTo(proposal, evidence), allowPending: true,
      });
      transition = recordStateClosure(repository, proposal, current, close);
    }
    repository.upsertEdge({
      agentId: proposal.agent_id, fromMemoryId: memory.id, toMemoryId: current.id, relation: 'supersedes',
      direction: 'directed', weight: 1, confidence: bounded(evidence.observation.confidence, 0.75),
      provenance: stateEvidenceProvenance(proposal),
      metadata: { reportedStateProposalId: proposal.id, transition: proposal.action },
    });
    return { status: proposal.action, memory, previous: current, transition };
  }
  const terminal = TERMINAL_ACTIONS[proposal.action];
  if (terminal) {
    const repeated = isRepeatedReportedStateTransition(repository, proposal);
    attachSelectedEvidence(repository, proposal, current, evidence, { confirmation: repeated });
    if (repeated) return { status: 'reinforced', memory: current, previous: current };
    transition = recordStateClosure(repository, proposal, current, () => repository.closeReportedMemoryState({
      agentId: proposal.agent_id, memoryId: current.id, stateFamily: proposal.state_family,
      statePhase: terminal.statePhase, temporalState: terminal.temporalState,
      status: 'superseded', validTo: closureValidTo(proposal, evidence),
    }));
    return { status: proposal.action, memory: repository.getMemory(current.id), previous: current, transition };
  }
  if (proposal.action === 'correct_attribution') {
    const preference = proposal.state_family === 'preference';
    attachSelectedEvidence(repository, proposal, current, evidence, { challenged: true, edgeOnly: preference });
    const close = () => repository.closeReportedMemoryState({
      agentId: proposal.agent_id, memoryId: current.id, stateFamily: proposal.state_family,
      statePhase: 'retired', temporalState: 'historical', status: 'disputed',
      validTo: closureValidTo(proposal, evidence),
    });
    transition = recordStateClosure(repository, proposal, current, close);
    return { status: 'attribution-corrected', memory: repository.getMemory(current.id), previous: current, transition };
  }
  throw new Error(`Reported state proposal cannot apply action: ${proposal.action}.`);
}
