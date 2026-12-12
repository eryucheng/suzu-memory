import { memoryWorldScope } from './ontology.mjs';
import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES } from './maintenance-tasks.mjs';
import { assertEventSourceExecutionCurrent, executionEventSourceView } from "./event-source-execution.mjs";
import { updateAssociationGraph } from './association-graph.mjs';
import { reconcileReportedStateEvidence, suspendUnsupportedReportedState } from './reported-state-evidence.mjs';
import { reportedStateEvidenceAvailable } from './evidence-source-helpers.mjs';
import { readOrganizationInput } from './organization-input.mjs';
import { finishOrganizationInputMutation, invalidateChangedOrganizationInput } from './organization-invalidation.mjs';
import { readStateObservationExtractionFields } from './state-extraction-fields.mjs';
import { isCurrentStateVersion } from './memory-dispute-predicates.mjs';
import { recordStateClosure } from './state-closure.mjs';
import {
  bounded, clean, currentState, EVIDENCE_FIELDS, hasPendingTransition, isRepeatedReportedStateClosure,
  isRepeatedReportedStateTransition, isReportedPreferenceReinforcement, isVersionedReportedGoalProgress,
  PENDING_TRANSITION_ACTIONS, preferenceApplication, provisionalStateId, readReportedStateDraft,
  readReportedStateTransition, readStateAnalysisSemanticMemory, reapplyReportedStateTransition,
  recoverAutomaticallyReviewedStates, relationshipComparisonVersion,
  REPORTED_STATE_REINFORCEMENT_PROVENANCE, REPORTED_STATE_TERMINAL_PHASES, ReportedStateInputChangedError,
  reportedProposalWorld, reportedStateEvidenceMemoryFingerprint, reportedStateMaterializedMemory,
  reportedStateSourceFingerprint, reportedStateSpeakerMatches, reportedStateVersion,
  restorePreviousReportedState, reviewedEvidence, ROOT_STATE_SCOPE_KEY,
  stateAnalysisSemanticMemoryMatches, TERMINAL_ACTIONS, usesPreferenceApplication,
} from './reported-state-evidence-review.mjs';
import {
  actorRoles, appliedReportedPreferenceMemory, applyReportedState, attachSelectedEvidence, finish,
  hasOriginalRelationshipSupport, linkReportedPreferenceScopes, publishedStateDraft,
  reconcilePromotionAgainstReport, rejectUnsafeRootTransition, removeProvisionalState,
  reportedStateCalendar, reportedStateContent, reportedStateTarget, statePersonText,
  suspendedReportedPreferenceMemory, withdrawnReportedPreferenceSources,
} from './reported-state-materialization.mjs';

export {
  appliedReportedPreferenceMemory,
  isRepeatedReportedStateClosure,
  isRepeatedReportedStateTransition,
  isReportedPreferenceReinforcement,
  isVersionedReportedGoalProgress,
  readReportedStateDraft,
  readReportedStateTransition,
  readStateAnalysisSemanticMemory,
  reapplyReportedStateTransition,
  recordStateClosure,
  recoverAutomaticallyReviewedStates,
  relationshipComparisonVersion,
  REPORTED_STATE_REINFORCEMENT_PROVENANCE,
  REPORTED_STATE_TERMINAL_PHASES,
  reportedStateEvidenceMemoryFingerprint,
  reportedStateMaterializedMemory,
  reportedStateSourceFingerprint,
  reportedStateSpeakerMatches,
  reportedStateVersion,
  restorePreviousReportedState,
  stateAnalysisSemanticMemoryMatches,
  suspendedReportedPreferenceMemory,
  withdrawnReportedPreferenceSources,
};

function invalidatePreferenceSupport(repository, { agentId, memoryIds, sourceId }) {
  const edges = repository.database.prepare(`
    DELETE FROM memory_edges WHERE agent_id=? AND provenance=? AND relation='supported_by'
      AND to_memory_id IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR ? IN (SELECT value FROM json_each(metadata_json, '$.evidenceSourceIds')))
    RETURNING from_memory_id AS memoryId, json_extract(metadata_json, '$.reportedStateProposalId') AS proposalId`
  ).all(agentId, REPORTED_STATE_REINFORCEMENT_PROVENANCE, JSON.stringify(memoryIds), sourceId, sourceId);
  if (!edges.length) return;
  const clear = repository.database.prepare(`UPDATE memory_reported_state_proposals
    SET result_memory_id=NULL, updated_at=? WHERE agent_id=? AND id=? AND result_memory_id=?
      AND NOT EXISTS (SELECT 1 FROM memory_edges WHERE agent_id=? AND from_memory_id=?
        AND relation='supported_by' AND provenance=? AND json_extract(metadata_json, '$.reportedStateProposalId')=?)`);
  const now = new Date().toISOString();
  for (const { memoryId, proposalId } of edges) {
    clear.run(now, agentId, proposalId, memoryId, agentId, memoryId, REPORTED_STATE_REINFORCEMENT_PROVENANCE, proposalId);
  }
}

export function invalidateReportedPreferenceEvidence(repository, {
  agentId, memoryIds, sourceId = null, erasing = null, evidenceOnly = false, reversible = false,
}) {
  if (!memoryIds.length) return;
  if (!reversible) invalidatePreferenceSupport(repository, { agentId, memoryIds, sourceId });
  const ids = JSON.stringify(memoryIds);
  if (!erasing && !reversible) {
    const observations = repository.database.prepare(`
      SELECT observation.id FROM memory_state_evidence_observations observation
      WHERE observation.agent_id=? AND observation.memory_id IN (SELECT value FROM json_each(?))
        AND observation.state_family='preference' AND observation.lifecycle='current'
        AND json_extract(observation.scope_json, '$.currentRepresentationLayer')='reported'
        AND (? IS NULL OR EXISTS (SELECT 1 FROM memory_state_observation_sources source
          WHERE source.agent_id=observation.agent_id AND source.observation_id=observation.id AND source.source_id=?))
    `).all(agentId, ids, sourceId, sourceId);
    for (const { id } of observations) repository.withdrawStateEvidenceObservation({ agentId, observationId: id });
  }
  const affected = repository.database.prepare(`
    WITH changed AS (SELECT value AS id FROM json_each(?)), proposals AS (
      SELECT link.proposal_id AS id
      FROM memory_state_evidence_observations observation
      JOIN memory_reported_state_proposal_observations link
        ON link.agent_id=observation.agent_id AND link.observation_id=observation.id
      WHERE observation.agent_id=? AND observation.memory_id IN changed
      UNION SELECT json_extract(memory.metadata_json, '$.reportedStateProposalId')
      FROM memory_nodes memory WHERE memory.id IN changed AND memory.agent_id=? AND ?=0
    )
    SELECT proposal.id FROM memory_reported_state_proposals proposal
    WHERE proposal.agent_id=? AND proposal.id IN proposals AND proposal.state_family='preference'
      AND proposal.action NOT IN ('reinforce', 'dispute')
      AND (proposal.result_memory_id IS NOT NULL
        OR json_type(proposal.metadata_json, '$.reportedPreferenceApplication.suspendedMemoryId')='text')
      AND proposal.review_state IN ('pending','accepted')
    ORDER BY proposal.created_at DESC, proposal.id DESC
  `).all(ids, agentId, agentId, Number(evidenceOnly), agentId);
  const changed = new Set(memoryIds);
  const affectedRoots = [];
  for (const { id } of affected) {
    const proposal = repository.getReportedStateProposal(agentId, id);
    const application = preferenceApplication(proposal);
    const lostResult = !sourceId && !evidenceOnly && changed.has(proposal.resultMemoryId);
    const lostEvidence = application?.evidenceMemoryIds?.some(memoryId => changed.has(memoryId))
      && (!sourceId || application.sourceIds.includes(sourceId));
    if (!lostResult && !lostEvidence) continue;
    const memory = appliedReportedPreferenceMemory(repository, proposal, { includeDeleted: true });
    let metadata = proposal.metadata;
    if (application) {
      const { suspendedMemoryId, ...record } = application;
      if (reversible && lostEvidence && !lostResult) {
        const eligible = isCurrentStateVersion(memory) && Boolean(application.version);
        if (eligible || suspendedMemoryId) record.suspendedMemoryId = eligible ? memory.id : suspendedMemoryId;
      }
      metadata = { ...metadata, reportedPreferenceApplication: record };
    }
    repository.database.prepare(`UPDATE memory_reported_state_proposals
      SET result_memory_id=NULL, metadata_json=?, updated_at=? WHERE agent_id=? AND id=?`)
      .run(JSON.stringify(metadata), new Date().toISOString(), agentId, id);
    undoReportedPreference(repository, proposal, memory, 'system', 'Reported preference evidence changed.', erasing);
    if (!erasing && memory?.state_scope_key === ROOT_STATE_SCOPE_KEY) affectedRoots.push(memory);
  }
  for (const memory of affectedRoots) reconcilePromotionAgainstReport(repository, memory, { allowCreate: true });
}

export function materializeReportedStateProposal(repository, { agentId, proposalId } = {}) {
  const proposal = repository.getReportedStateProposal(clean(agentId), proposalId);
  if (!proposal) throw new Error("Reported state proposal does not exist for this Agent.");
  if (proposal.review_state !== "pending") return { status: "skipped", proposal, memory: null };
  if (proposal.action === 'dispute') return applyReportedStateProposal(repository, { agentId, proposalId });
  if (proposal.state_family === 'preference') return repository.transaction(() =>
    applyReportedPreference(repository, repository.getReportedStateProposal(proposal.agent_id, proposal.id)));
  if (proposal.metadata?.reportedStateApplication) return { status: 'existing', proposal,
    memory: appliedReportedStateMemory(repository, proposal) };
  const existing = repository.getMemory(provisionalStateId(proposal));
  if (existing && (existing.status === 'deleted' || !hasPendingTransition(proposal) || existing.metadata?.reportedStateTransition || existing.metadata?.reportedStateConfirmation)) {
    return { status: "existing", proposal, memory: existing };
  }
  return repository.transaction(() => {
    const previous = proposal.previousMemoryId ? repository.getMemory(proposal.previousMemoryId) : null;
    const evidence = reviewedEvidence(repository, proposal);
    const terminal = TERMINAL_ACTIONS[proposal.action];
    let transition = null;
    let confirmation = null;
    if (hasPendingTransition(proposal)) {
      const current = currentState(repository, proposal);
      if (!current) throw new Error("Reported state transition lost its reviewed current state.");
      if (isRepeatedReportedStateTransition(repository, proposal)) {
        confirmation = { memoryId: current.id, statePhase: current.state_phase, validTo: current.valid_to };
      } else {
        rejectUnsafeRootTransition(repository, proposal, current);
        transition = recordStateClosure(repository, proposal, current, () => terminal
          ? repository.closeReportedMemoryState({ agentId: proposal.agent_id,
          memoryId: current.id, stateFamily: proposal.state_family,
          statePhase: terminal.statePhase, temporalState: terminal.temporalState,
          validTo: evidence.observation.observed_at, allowPending: true })
          : current.status === 'superseded' ? current : repository.closeCurrentMemoryState({ agentId: proposal.agent_id,
            memoryId: current.id, validTo: proposal.draft.validFrom, allowPending: true }));
      }
    }
    const semantic = readStateAnalysisSemanticMemory(repository, proposal);
    const extracted = readStateObservationExtractionFields(repository, evidence.observation);
    const { metadata: calendarMetadata, ...calendar } = reportedStateCalendar(proposal, semantic, previous, evidence);
    const title = statePersonText(repository, proposal, semantic || previous, 'title',
      semantic?.title ?? (clean(proposal.metadata?.target?.stateLabel) || previous?.title || ""));
    const memory = repository.upsertMemory({
      id: provisionalStateId(proposal), agentId: proposal.agent_id,
      kind: proposal.proposed_kind || previous?.kind,
      layer: "provisional", status: "archived",
      title,
      content: statePersonText(repository, proposal, semantic, 'content', reportedStateContent(repository, proposal, evidence, semantic, title)),
      subjectRole: proposal.subject_role, subjectKey: proposal.subject_key,
      canonicalKey: proposal.canonical_key, evidenceMode: "explicit",
      ...reportedProposalWorld(repository, proposal),
      representationLayer: "reported", stateFamily: proposal.state_family,
      stateScopeKey: proposal.proposed_scope_key,
      statePhase: terminal?.statePhase || proposal.state_phase || previous?.state_phase,
      temporalState: terminal?.temporalState || proposal.temporal_state || previous?.temporal_state,
      ...calendar,
      knownAt: semantic?.known_at || evidence.detail.memory.known_at || evidence.observation.observed_at,
      validFrom: proposal.draft?.validFrom || evidence.observation.observed_at,
      confidence: bounded(evidence.observation.confidence, 0.75), importance: extracted.importance ?? 0.6,
      actorRoles: actorRoles({ ...proposal, proposed_kind: proposal.proposed_kind || previous?.kind }, { provisional: true }),
      metadata: {
        provisional: true, reviewState: "pending", epistemicStatus: "reported_state",
        ...calendarMetadata,
        reportedStateProposalId: proposal.id, reportedStateAction: proposal.action,
        reportedStatePreviousMemoryId: proposal.previousMemoryId,
        reportedStateDraft: publishedStateDraft(proposal),
        ...reportedStateTarget(proposal, semantic),
        ...(transition ? { reportedStateTransition: transition } : {}),
        ...(confirmation ? { reportedStateConfirmation: confirmation } : {}),
      },
    });
    attachSelectedEvidence(repository, proposal, memory, evidence, { provisional: true });
    if (transition && !terminal) repository.upsertEdge({
      agentId: proposal.agent_id, fromMemoryId: memory.id, toMemoryId: previous.id,
      relation: 'supersedes', direction: 'directed', weight: 1,
      confidence: bounded(evidence.observation.confidence, 0.75),
      provenance: 'pending-reported-state-proposal-v1',
      metadata: { reportedStateProposalId: proposal.id, transition: proposal.action },
    });
    enqueueMemoryMaintenanceTasks({ repository, agentId: proposal.agent_id,
      batchId: 'pending-reported-state:' + memory.id, memoryIds: [memory.id],
      taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding] });
    return { status: "created", proposal, memory };
  });
}

export function materializePendingReportedStateProposals(repository, { agentId, action = "", stateFamily = "" } = {}) {
  const ids = repository.database.prepare(`
    SELECT proposal.id FROM memory_reported_state_proposals proposal
    WHERE proposal.agent_id = ? AND proposal.review_state = 'pending' AND (? = '' OR proposal.action = ?)
      AND (? = '' OR proposal.state_family = ?)
      AND ((proposal.state_family = 'preference' AND proposal.action <> 'dispute'
          AND proposal.result_memory_id IS NULL
          AND json_type(proposal.metadata_json, '$.reportedPreferenceApplication') IS NULL
          AND json_type(proposal.metadata_json, '$.reportedStateReinforcement') IS NULL)
        OR ((proposal.state_family <> 'preference' OR proposal.action = 'dispute') AND proposal.result_memory_id IS NULL
          AND json_type(proposal.metadata_json, '$.reportedStateApplication') IS NULL
          AND NOT EXISTS (SELECT 1 FROM memory_nodes memory WHERE memory.agent_id = proposal.agent_id
        AND memory.layer = 'provisional'
        AND json_extract(memory.metadata_json, '$.reportedStateProposalId') = proposal.id
        AND ((proposal.action NOT IN (${[...PENDING_TRANSITION_ACTIONS].map(() => '?').join(',')})
          AND NOT (proposal.action='progress_update' AND proposal.state_phase='in_progress'))
          OR memory.status = 'deleted'
            OR json_extract(memory.metadata_json, '$.reportedStateTransition') IS NOT NULL
          OR json_extract(memory.metadata_json, '$.reportedStateConfirmation') IS NOT NULL))))
    ORDER BY proposal.created_at, proposal.id
  `).all(clean(agentId), action, action, stateFamily, stateFamily, ...PENDING_TRANSITION_ACTIONS);
  const materialized = [];
  const failed = [];
  for (const { id } of ids) {
    try {
      const result = materializeReportedStateProposal(repository, { agentId, proposalId: id });
      if (result.status !== 'skipped') materialized.push(result);
    }
    catch (error) { assertEventSourceExecutionCurrent(); failed.push({ proposalId: id, error: error.message }); }
  }
  return { materialized, failed };
}

function applyReportedPreference(repository, proposal, suspended = null) {
  if (!suspended && proposal.review_state !== 'pending') return { status: 'skipped', proposal, memory: null };
  if (!suspended && preferenceApplication(proposal)) {
    return { status: 'existing', proposal, memory: appliedReportedPreferenceMemory(repository, proposal) };
  }
  const pending = suspended ? null : repository.getMemory(provisionalStateId(proposal));
  if (pending?.status === 'deleted') return { status: 'skipped', proposal, memory: null };
  const evidence = reviewedEvidence(repository, proposal, pending);
  const effect = applyReportedState(repository, proposal, evidence, pending, suspended);
  const { memory, previous, transition, status } = effect;
  const createsVersion = memory.id !== previous?.id;
  const contributions = evidence.contributions || [evidence];
  const application = {
    status,
    sourceIds: effect.sourceIds ?? [...new Set(contributions.flatMap(item => item.observation.sourceIds))],
    evidenceMemoryIds: [...new Set(contributions.map(item => item.detail.memory.id))],
    ...(createsVersion ? { version: reportedStateVersion(memory) } : {}),
    ...(transition ? { transition } : {}),
  };
  const resultMemoryId = application.sourceIds.length ? memory.id : null;
  const updated = repository.database.prepare(`UPDATE memory_reported_state_proposals
    SET result_memory_id=?, metadata_json=json_set(metadata_json, '$.reportedPreferenceApplication', json(?)), updated_at=?
    WHERE agent_id=? AND id=? AND review_state=? AND result_memory_id IS NULL`)
    .run(resultMemoryId, JSON.stringify(application), new Date().toISOString(), proposal.agent_id, proposal.id, proposal.review_state);
  if (updated.changes !== 1) throw new Error('Reported preference changed while it was being applied.');
  removeProvisionalState(repository, proposal, 'system', 'Reported preference applied.', memory.id);
  if (createsVersion && isCurrentStateVersion(memory)) {
    linkReportedPreferenceScopes(repository, memory, { proposalId: proposal.id });
    const maintenance = { repository, agentId: proposal.agent_id, memoryIds: [memory.id] };
    updateAssociationGraph(maintenance);
    enqueueMemoryMaintenanceTasks({ ...maintenance, batchId: `reported-preference:${proposal.id}`,
      taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding, MAINTENANCE_TASK_TYPES.structureProposal] });
  }
  if (resultMemoryId) reconcilePromotionAgainstReport(repository, memory);
  return { status: 'created', proposal: repository.getReportedStateProposal(proposal.agent_id, proposal.id), memory: resultMemoryId ? memory : null };
}

export function restoreReportedPreferenceEvidence(repository, { agentId, memoryId }) {
  const rows = repository.database.prepare(`SELECT id FROM memory_reported_state_proposals
    WHERE agent_id=? AND state_family='preference' AND review_state IN ('pending','accepted')
      AND result_memory_id IS NULL AND json_type(metadata_json, '$.reportedPreferenceApplication.suspendedMemoryId')='text'
      AND ? IN (SELECT value FROM json_each(metadata_json, '$.reportedPreferenceApplication.evidenceMemoryIds'))
    ORDER BY created_at,id`).all(agentId, memoryId);
  for (const { id } of rows) {
    try {
      repository.transaction(() => {
        const proposal = repository.getReportedStateProposal(agentId, id);
        const suspended = suspendedReportedPreferenceMemory(repository, proposal);
        if (!suspended) return;
        if (proposal.previousMemoryId && repository.getMemory(proposal.previousMemoryId)?.metadata?.manuallyEdited) return;
        applyReportedPreference(repository, proposal, suspended);
      });
    } catch (error) {
      assertEventSourceExecutionCurrent();
      if (!(error instanceof ReportedStateInputChangedError)) throw error;
    }
  }
}

function restoreWithdrawnReportedState(repository, proposal, transition, actor, reason) {
  const restored = restorePreviousReportedState(repository, proposal, transition, { actor, reason });
  if (!restored) return null;
  const { memory, suspendedMemoryIds } = restored;
  const prior = repository.getMemory(proposal.previousMemoryId);
  if (prior?.metadata.reportedStateSuspendedStatus && !suspendedMemoryIds.includes(prior.id)) suspendedMemoryIds.push(prior.id);
  if (!suspendedMemoryIds.length) return memory;
  reconcileReportedStateEvidence(repository, { agentId: proposal.agent_id, resultMemoryIds: suspendedMemoryIds });
  return repository.getCurrentCanonicalMemory({ ...memoryWorldScope(memory), agentId: proposal.agent_id,
    subjectRole: memory.subject_role, subjectKey: memory.subject_key, canonicalKey: memory.canonical_key,
    representationLayer: memory.representation_layer, stateFamily: memory.state_family, stateScopeKey: memory.state_scope_key,
    includePending: true });
}

function undoReportedPreference(repository, proposal, memory, actor, reason, erasing) {
  const application = preferenceApplication(proposal);
  if (!memory) return null;
  repository.database.prepare(`DELETE FROM memory_edges WHERE agent_id=? AND (from_memory_id=? OR to_memory_id=?)
    AND provenance IN (?, 'reported-preference-proposal-v1', 'accepted-reported-state-proposal-v1')
    AND json_extract(metadata_json, '$.reportedStateProposalId')=?`)
    .run(proposal.agent_id, memory.id, memory.id, REPORTED_STATE_REINFORCEMENT_PROVENANCE, proposal.id);
  const createsVersion = !['reinforce', 'correct_attribution'].includes(proposal.action);
  if (createsVersion && erasing?.has(memory.id)) {
    repository.updateMemoryStatus(memory.id, 'deleted');
  } else if (createsVersion) {
    repository.setMemoryDeleted({ agentId: proposal.agent_id, memoryId: memory.id, actor, reason });
  }
  const restored = restorePreviousReportedState(repository, proposal, application?.transition, { actor, reason, erasing })?.memory || null;
  if (isCurrentStateVersion(restored)) linkReportedPreferenceScopes(repository, restored, { erasing });
  return restored;
}

export function appliedReportedStateMemory(repository, proposal, { includeSuspended = false } = {}) {
  if (usesPreferenceApplication(proposal)) return appliedReportedPreferenceMemory(repository, proposal);
  const application = proposal.metadata?.reportedStateApplication;
  if (!application || !proposal.resultMemoryId || proposal.review_state === 'dismissed'
    || (!includeSuspended && proposal.metadata.reportedStateTransitionSuspended)) return null;
  const memory = repository.getMemory(proposal.resultMemoryId);
  if (!memory || memory.agent_id !== proposal.agent_id
    || (memory.status === 'deleted' && !(includeSuspended && memory.metadata.reportedStateSuspendedStatus))) return null;
  if (application.version && (memory.metadata?.reportedStateProposalId !== proposal.id
    || memory.metadata?.manuallyEdited || reportedStateVersion(memory) !== application.version)) return null;
  return memory;
}

export function withdrawableReportedStateMemory(repository, proposal) {
  return appliedReportedStateMemory(repository, proposal, { includeSuspended: true })
    || (usesPreferenceApplication(proposal) ? suspendedReportedPreferenceMemory(repository, proposal) : null);
}

export function applyReportedStateProposal(repository, { agentId, proposalId } = {}) {
  return repository.transaction(() => {
    const proposal = repository.getReportedStateProposal(agentId, proposalId);
    if (!proposal || proposal.review_state !== 'pending') throw new Error('Reported state is not awaiting application.');
    if (usesPreferenceApplication(proposal)) return applyReportedPreference(repository, proposal);
    if (proposal.metadata?.reportedStateApplication) return { status: 'existing', proposal,
      memory: appliedReportedStateMemory(repository, proposal) };
    const evidence = reviewedEvidence(repository, proposal);
    const effect = applyReportedState(repository, proposal, evidence);
    const memory = repository.getMemory(effect.memory.id);
    const additive = memory.id === effect.previous?.id;
    const before = readReportedStateDraft(effect.previous);
    const after = readReportedStateDraft(memory);
    const added = additive && proposal.state_family !== 'relationship' ? Object.fromEntries(EVIDENCE_FIELDS
      .map(field => [field, (after[field] || []).filter(id => !before[field]?.includes(id))])) : undefined;
    const application = { status: effect.status,
      ...(!additive ? { version: reportedStateVersion(memory) } : { added }),
      ...(effect.transition ? { transition: effect.transition } : {}) };
    const result = repository.database.prepare(`UPDATE memory_reported_state_proposals
      SET result_memory_id = ?, metadata_json = json_set(metadata_json, '$.reportedStateApplication', json(?)), updated_at = ?
      WHERE agent_id = ? AND id = ? AND review_state = 'pending' AND result_memory_id IS NULL`)
      .run(memory.id, JSON.stringify(application), new Date().toISOString(), proposal.agent_id, proposal.id);
    if (result.changes !== 1) throw new Error('Reported state changed while it was being applied.');
    removeProvisionalState(repository, proposal, 'system', 'Reported state applied.', memory.id);
    return { ...effect, memory, proposal: repository.getReportedStateProposal(proposal.agent_id, proposal.id) };
  });
}

function withdrawRelationshipConfirmation(repository, proposal, memory) {
  const observations = proposal.metadata.reportedStateEvidenceSnapshot.observations;
  const sourceIds = observations.flatMap(item => item.sourceFingerprints.map(source => source.id));
  const evidenceIds = observations.map(item => item.memoryId);
  const sources = repository.database.prepare(`DELETE FROM memory_sources WHERE memory_id = ?
    AND source_id IN (SELECT value FROM json_each(?)) AND relation = 'reported_state_reinforce'
    AND json_extract(metadata_json, '$.reportedStateProposalId') = ?
    RETURNING source_id AS id, ${reportedStateEvidenceAvailable('memory_sources')} AS available`)
    .all(memory.id, JSON.stringify(sourceIds), proposal.id);
  repository.database.prepare(`DELETE FROM memory_edges WHERE agent_id = ? AND from_memory_id = ?
    AND to_memory_id IN (SELECT value FROM json_each(?)) AND relation = 'supported_by'
    AND json_extract(metadata_json, '$.reportedStateProposalId') = ?`)
    .run(proposal.agent_id, memory.id, JSON.stringify(evidenceIds), proposal.id);
  if (!sources.length) return;
  const view = executionEventSourceView(repository, proposal.agent_id);
  if (hasOriginalRelationshipSupport(repository, memory, view) || suspendUnsupportedReportedState(repository, memory)) return;
  if ((!view || view.memoryIds.has(memory.id))
    && sources.some(source => source.available && (!view || view.sourceIds.has(source.id)))) {
    invalidateChangedOrganizationInput(repository, proposal.agent_id, [memory.id]);
  }
}

function undoReportedState(repository, proposal, memory, actor, reason) {
  const application = proposal.metadata?.reportedStateApplication;
  if (!memory || !application) return null;
  if (application.version) {
    repository.setMemoryDeleted({ agentId: proposal.agent_id, memoryId: memory.id, actor, reason });
    if (memory.status !== 'active' && memory.metadata.reportedStateSuspendedStatus !== 'active') return null;
  } else {
    if (proposal.state_family === 'relationship' && proposal.action === 'reinforce' && !application.transition) {
      withdrawRelationshipConfirmation(repository, proposal, memory);
      return null;
    }
    const before = readOrganizationInput(repository, proposal.agent_id, [memory.id]);
    const owner = `json_extract(metadata_json, '$.reportedStateProposalId') = ?`;
    const observation = `json_extract(metadata_json, '$.observationId') AS observationId`;
    const sources = repository.database.prepare(`DELETE FROM memory_sources WHERE memory_id = ? AND ${owner}
      RETURNING source_id AS sourceId, ${observation}`).all(memory.id, proposal.id);
    const edges = repository.database.prepare(`DELETE FROM memory_edges WHERE agent_id = ? AND from_memory_id = ? AND ${owner}
      RETURNING relation, to_memory_id AS memoryId, ${observation}`).all(proposal.agent_id, memory.id, proposal.id);
    const additions = proposal.state_family !== 'relationship' && (application.added || {
      evidenceObservationIds: [...sources, ...edges].map(row => row.observationId).filter(Boolean),
      evidenceMemoryIds: edges.filter(row => row.relation === 'supported_by').map(row => row.memoryId),
      evidenceSourceIds: sources.map(row => row.sourceId),
    });
    if (additions && Object.values(additions).some(ids => ids.length)) {
      const surviving = repository.database.prepare(`SELECT source_id AS sourceId, NULL AS memoryId, ${observation}
        FROM memory_sources WHERE memory_id = ?
        UNION ALL SELECT NULL, to_memory_id, ${observation} FROM memory_edges
        WHERE agent_id = ? AND from_memory_id = ? AND relation = 'supported_by'`).all(memory.id, proposal.agent_id, memory.id);
      const liveIds = {
        evidenceObservationIds: new Set(surviving.map(row => row.observationId).filter(Boolean)),
        evidenceMemoryIds: new Set(surviving.map(row => row.memoryId).filter(Boolean)),
        evidenceSourceIds: new Set(surviving.map(row => row.sourceId).filter(Boolean)),
      };
      const draft = readReportedStateDraft(memory);
      for (const field of EVIDENCE_FIELDS) {
        draft[field] = (draft[field] || []).filter(id => !additions[field]?.includes(id) || liveIds[field].has(id));
      }
      repository.updateMemoryMetadata({ agentId: proposal.agent_id, memoryId: memory.id,
        metadata: { ...memory.metadata, reportedStateDraft: draft }, actor, reason });
    }
    reconcileReportedStateEvidence(repository, { agentId: proposal.agent_id, resultMemoryIds: [memory.id] });
    finishOrganizationInputMutation(repository, { agentId: proposal.agent_id, before });
  }
  return restoreWithdrawnReportedState(repository, proposal, application.transition, actor, reason);
}

export function resolveReportedStateProposal(repository, {
  agentId, proposalId, action, resolvedBy = 'human', note = '',
} = {}) {
  if (!repository) throw new Error('Resolving a reported state proposal requires a repository.');
  const normalizedAgentId = clean(agentId);
  const normalizedAction = clean(action);
  if (!['accept', 'dismiss'].includes(normalizedAction)) {
    throw new Error(`Unknown reported state proposal action: ${normalizedAction || '(empty)'}.`);
  }
  return repository.transaction(() => {
    const proposal = repository.getReportedStateProposal(normalizedAgentId, proposalId);
    if (!proposal) throw new Error('Reported state proposal does not exist for this Agent.');
    const applied = appliedReportedStateMemory(repository, proposal);
    const owned = normalizedAction === 'dismiss' ? withdrawableReportedStateMemory(repository, proposal) : null;
    if (proposal.review_state !== 'pending' && !(proposal.review_state === 'accepted' && owned)) {
      throw new Error(`Reported state proposal is already ${proposal.review_state}.`);
    }
    if (normalizedAction === 'dismiss') {
      const reason = note || 'Reported state proposal dismissed.';
      const transition = readReportedStateTransition(repository, proposal);
      const resolved = repository.resolveReportedStateProposalRecord({
        agentId: normalizedAgentId, proposalId: proposal.id, resolution: 'dismissed', resolvedBy, note,
      });
      removeProvisionalState(repository, proposal, resolvedBy, reason);
      const reversible = owned && (applied || !usesPreferenceApplication(proposal) || proposal.action === 'reinforce');
      const restored = reversible ? (usesPreferenceApplication(proposal)
        ? undoReportedPreference(repository, proposal, owned, resolvedBy, reason)
        : undoReportedState(repository, proposal, owned, resolvedBy, reason))
        : restoreWithdrawnReportedState(repository, proposal, transition, resolvedBy, reason);
      reconcilePromotionAgainstReport(repository, owned, { allowCreate: true });
      return { status: 'dismissed', proposal: resolved, memory: null, restored,
        previous: proposal.previousMemoryId ? repository.getMemory(proposal.previousMemoryId) : null };
    }
    if (usesPreferenceApplication(proposal)) {
      const result = applied ? { proposal, memory: applied } : applyReportedPreference(repository, proposal);
      if (!result.memory) throw new Error('Reported preference has no active result to confirm.');
      return finish(repository, result.proposal, {
        status: preferenceApplication(result.proposal).status,
        memory: result.memory,
        previous: proposal.previousMemoryId ? repository.getMemory(proposal.previousMemoryId) : null,
      }, resolvedBy, note);
    }
    const result = applied ? { memory: applied, proposal, status: proposal.metadata.reportedStateApplication.status,
      previous: proposal.previousMemoryId ? repository.getMemory(proposal.previousMemoryId) : null }
      : applyReportedStateProposal(repository, { agentId: normalizedAgentId, proposalId: proposal.id });
    if (!result.memory) throw new Error('Reported state has no active result to confirm.');
    return finish(repository, result.proposal, result, resolvedBy, note);
  });
}
