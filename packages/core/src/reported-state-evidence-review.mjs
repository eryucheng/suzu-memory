import { memoryWorldScope, memoryWorldsCompatible } from './ontology.mjs';
import { canonicalHash } from "./canonical-hash.mjs";
import { ROOT_STATE_SCOPE_KEY } from './state-scope.mjs';
import { evidenceSourceSpaceKind, evidenceSourceSpeakerIdentity, evidenceSpeakerAuthorizesReportedState } from './evidence-source-helpers.mjs';
import { eventGoalEvidenceIsCurrent } from './event-continuity-evidence.mjs';

export function readReportedStateDraft(memory) {
  const metadata = memory?.metadata || {};
  if (Object.hasOwn(metadata, "reportedStateDraft")) return { ...(metadata.reportedStateDraft || {}) };
  const draft = {};
  for (const [field, legacy] of [
    ["preferenceClaim", "reportedPreference"],
    ["identityClaim", "reportedIdentity"],
    ["affectiveClaim", "reportedAffectiveAssociation"],
    ["conditionClaim", "reportedCondition"],
    ["habitClaim", "reportedHabit"],
    ["dispositionClaim", "reportedDisposition"],
  ]) {
    if (!draft[field] && (metadata[field] || metadata[legacy])) {
      draft[field] = metadata[field] || metadata[legacy];
    }
  }
  return draft;
}

export function relationshipComparisonVersion(memory) {
  const { holderEntityId, counterpart, relationshipView, samePerson } = readReportedStateDraft(memory);
  return canonicalHash([
    memory.status, memory.temporal_state, memory.state_phase, memory.valid_from, memory.valid_to,
    holderEntityId, counterpart?.entityId, relationshipView, samePerson?.entityId,
  ]);
}

export function clean(value) {
  return String(value ?? "").trim();
}

export function reportedStateSourceFingerprint(source) {
  return canonicalHash({
    id: source.id, agentId: source.agent_id, sourceKind: source.source_kind, externalId: source.external_id,
    occurredAt: source.occurred_at, knownAt: source.known_at, speaker: source.speaker, content: source.content,
  });
}

export function reportedStateEvidenceMemoryFingerprint({ memory, roles }) {
  return canonicalHash({
    id: memory.id, title: memory.title, content: memory.content,
    subjectRole: memory.subject_role, subjectKey: memory.subject_key, knownAt: memory.known_at,
    eventStart: memory.event_start,
    ...(memory.metadata?.personTextRevision && { personTextRevision: memory.metadata.personTextRevision }),
    roles: roles.map(role => ({ role: role.role, actorRole: role.actor_role,
      actorKey: role.actor_key, isPrimary: role.is_primary })),
  });
}

export function bounded(value, fallback = 0.5) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, number));
}

export function iso(value, label) {
  const parsed = new Date(clean(value));
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error(`Reported state ${label} is not a valid timestamp.`);
  }
  return parsed.toISOString();
}

export const NEW_STATE_ACTIONS = new Set([
  "create", "narrow_scope", "supersede", "pause", "resume",
]);

export function isVersionedReportedGoalProgress(proposal) {
  return proposal.action === 'progress_update' && proposal.state_family === 'goal' && proposal.draft?.statePhase === 'in_progress';
}

export const writesStateVersion = proposal => NEW_STATE_ACTIONS.has(proposal.action) || isVersionedReportedGoalProgress(proposal);
export const usesPreferenceApplication = proposal => proposal.state_family === 'preference' && proposal.action !== 'dispute';

export const REPORTED_STATE_REINFORCEMENT_PROVENANCE = "reported-state-reinforcement-v1";
export const SAME_STATE_ACTIONS = new Set(["reinforce", "progress_update"]);
export const EVIDENCE_FIELDS = ['evidenceObservationIds', 'evidenceMemoryIds', 'evidenceSourceIds'];

export function isReportedPreferenceReinforcement(proposal) {
  return proposal?.action === 'reinforce' && proposal.state_family === 'preference';
}

export const TERMINAL_ACTIONS = Object.freeze({
  complete: Object.freeze({ statePhase: "completed", temporalState: "completed" }),
  cancel: Object.freeze({ statePhase: "cancelled", temporalState: "cancelled" }),
  end: Object.freeze({ statePhase: "ended", temporalState: "historical" }),
  retire: Object.freeze({ statePhase: "retired", temporalState: "historical" }),
  interrupt: Object.freeze({ statePhase: "interrupted", temporalState: "historical" }),
  stop: Object.freeze({ statePhase: "ended", temporalState: "historical" }),
  revoke: Object.freeze({ statePhase: "ended", temporalState: "historical" }),
});

export const REPORTED_STATE_TERMINAL_PHASES = Object.freeze([
  ...new Set(Object.values(TERMINAL_ACTIONS).map(value => value.statePhase)),
]);

export const PENDING_TRANSITION_ACTIONS = new Set([
  ...Object.keys(TERMINAL_ACTIONS), ...[...NEW_STATE_ACTIONS].filter(action => action !== 'create'),
]);
export const hasPendingTransition = proposal => PENDING_TRANSITION_ACTIONS.has(proposal.action) || isVersionedReportedGoalProgress(proposal);

export class ReportedStateInputChangedError extends Error {}

export function isRepeatedReportedStateClosure(previous, action) {
  const terminal = TERMINAL_ACTIONS[action];
  return Boolean(terminal && previous?.status === 'superseded'
    && previous.state_phase === terminal.statePhase && previous.temporal_state === terminal.temporalState);
}

export function isRepeatedReportedStateTransition(repository, proposal) {
  const previous = proposal.previousMemoryId && repository.getMemory(proposal.previousMemoryId);
  return previous?.agent_id === proposal.agent_id && isRepeatedReportedStateClosure(previous, proposal.action);
}

export function stateEvidenceProvenance(proposal, provisional = false) {
  if (provisional) return 'pending-reported-state-proposal-v1';
  return proposal.state_family === 'preference' ? 'reported-preference-proposal-v1' : 'accepted-reported-state-proposal-v1';
}

export function provisionalStateId(proposal) {
  return `pending-reported-state-${canonicalHash([proposal.agent_id, proposal.id]).slice(0, 24)}`;
}

export function preferenceApplication(proposal) {
  if (!usesPreferenceApplication(proposal)) return null;
  const legacy = proposal.metadata?.reportedStateReinforcement;
  return proposal.metadata?.reportedPreferenceApplication || (legacy && { ...legacy, status: 'reinforced' });
}

export function readReportedStateTransition(repository, proposal) {
  return preferenceApplication(proposal)?.transition || proposal.metadata?.reportedStateApplication?.transition
    || repository.getMemory(provisionalStateId(proposal))?.metadata?.reportedStateTransition || null;
}

export function reportedStateMaterializedMemory(repository, proposal) {
  return repository.getMemory(proposal.resultMemoryId || provisionalStateId(proposal));
}

export function reportedStateVersion(memory) {
  return canonicalHash([memory.subject_role, memory.subject_key, memory.canonical_key, memory.state_scope_key,
    memory.representation_layer, memory.state_family, memory.kind, memory.layer, memoryWorldScope(memory),
    memory.title, memory.content, memory.event_date, memory.event_start, memory.event_end, memory.valid_from,
    readReportedStateDraft(memory).preferenceClaim, ...(memory.metadata?.personTextRevision ? [memory.metadata.personTextRevision] : [])]);
}

export function stateAnalysisSemanticMemoryMatches(memory, { agentId, requestId, snapshot = null, includeDeleted = false }) {
  return Boolean(memory && memory.agent_id === agentId && (includeDeleted || memory.status !== 'deleted')
    && memory.metadata?.stateAnalysisDraft === true && memory.metadata.stateAnalysisRequestId === requestId
    && (!snapshot || (memory.title === snapshot.title && memory.content === snapshot.content)));
}

export function readStateAnalysisSemanticMemory(repository, proposal, { includeDeleted = false } = {}) {
  const id = proposal.metadata?.semanticMemoryId;
  if (!id) return null;
  const memory = repository.getMemory(id);
  if (!stateAnalysisSemanticMemoryMatches(memory, { agentId: proposal.agent_id,
    requestId: proposal.metadata.stateAnalysisRequestId, snapshot: proposal.metadata.semanticMemorySnapshot || {}, includeDeleted })) {
    throw new ReportedStateInputChangedError('State analysis semantic memory is no longer available.');
  }
  return memory;
}

export function reportedProposalWorld(repository, proposal, options) {
  const semantic = readStateAnalysisSemanticMemory(repository, proposal, options);
  if (semantic) return memoryWorldScope(semantic);
  const selected = repository.getStateEvidenceObservation(proposal.agent_id, proposal.selectedObservationId);
  if (!selected) throw new ReportedStateInputChangedError('Reported state lost its selected world evidence.');
  return selected.world;
}

export function currentState(repository, proposal, previousMemoryId = proposal.previousMemoryId) {
  const current = repository.getCurrentCanonicalMemory({
    ...reportedProposalWorld(repository, proposal),
    agentId: proposal.agent_id,
    subjectRole: proposal.subject_role,
    subjectKey: proposal.subject_key,
    canonicalKey: proposal.canonical_key,
    representationLayer: "reported",
    stateFamily: proposal.state_family,
    stateScopeKey: proposal.target_scope_key,
    includePending: true,
    includeHistorical: proposal.action !== "create",
    includeDisputed: true,
    excludeMemoryId: provisionalStateId(proposal),
  });
  if ((current?.id || "") !== previousMemoryId) {
    throw new ReportedStateInputChangedError("Reported state changed after the proposal was reviewed.");
  }
  return current;
}

function carriedPreferenceObservation(repository, proposal, preview, observation) {
  if (proposal.state_family !== 'preference' || preview?.layer !== 'provisional'
    || observation?.lifecycle !== 'superseded' || observation.qualification !== 'qualified') return false;
  const rows = repository.database.prepare(`SELECT id FROM memory_state_evidence_observations
    WHERE agent_id=? AND memory_id=? AND state_family='preference' AND canonical_key=?
      AND lifecycle='current' AND qualification='qualified' AND signal=? AND observed_at=?`)
    .all(proposal.agent_id, observation.memory_id, proposal.canonical_key, observation.signal, observation.observed_at);
  return rows.some(({ id }) => {
    const newer = repository.getStateEvidenceObservation(proposal.agent_id, id);
    const earlierScope = observation.payload?.timeScope;
    const laterScope = newer.payload?.timeScope;
    if (!earlierScope || !laterScope || newer.scope?.currentRepresentationLayer !== 'reported'
      || newer.subject_key !== observation.subject_key || newer.subject_role !== observation.subject_role
      || canonicalHash([...newer.sourceIds].sort()) !== canonicalHash([...observation.sourceIds].sort())
      || newer.payload?.explicitExpression?.directness !== 'explicit_self_statement'
      || newer.payload?.objectGrounding?.targetMatch !== observation.payload?.objectGrounding?.targetMatch
      || ['stateTime', 'scopeKind', 'contextLabel', 'revisionCue'].some(key => laterScope[key] !== earlierScope[key])) return false;
    const request = clean(newer.payload?.analysisRequest?.id);
    const match = request && repository.getStateAnalysisRequest(proposal.agent_id, request)?.metadata?.stateIdentityResolution;
    return match?.resolution === 'matched' && match.candidateId === preview.id;
  });
}

export function reportedStateSpeakerMatches(detail, sourceIds, proposal, { allowUserReportAboutOther = false } = {}) {
  if (!detail) return false;
  const { memory, roles, sources } = detail;
  const evidence = { kind: memory.kind, subjectRole: memory.subject_role, subjectKey: memory.subject_key,
    actorRoles: roles.map(role => ({ role: role.role, actorRole: role.actor_role, actorKey: role.actor_key })) };
  const target = { subjectRole: proposal.subject_role, subjectKey: proposal.subject_key };
  return sourceIds.length > 0 && sourceIds.every(id => {
    const source = sources.find(item => item.id === id);
    return source?.lifecycle === 'active' && evidenceSpeakerAuthorizesReportedState(
      evidenceSourceSpeakerIdentity(source), evidence, target, {
        spaceKind: evidenceSourceSpaceKind(source),
        allowUserReportAboutOther,
      },
    );
  });
}

export function reviewedEvidence(repository, proposal, legacyPreview = null) {
  if (proposal.metadata.eventGoalEvidence && !eventGoalEvidenceIsCurrent(repository, proposal.agent_id, proposal.metadata.eventGoalEvidence)) {
    throw new ReportedStateInputChangedError('The event supporting this goal transition has changed.');
  }
  const evidenceSnapshot = proposal.metadata?.reportedStateEvidenceSnapshot;
  if (evidenceSnapshot?.version !== "reported-state-evidence-snapshot-v1"
    || !clean(evidenceSnapshot.selectedContent)
    || !Array.isArray(evidenceSnapshot.observations)) {
    throw new ReportedStateInputChangedError("Reported state proposal does not contain an immutable evidence snapshot.");
  }
  const snapshotByObservationId = new Map(
    evidenceSnapshot.observations.map((item) => [clean(item.observationId), item]),
  );
  let selected = null;
  const contributions = [];
  for (const observationId of proposal.consideredObservationIds) {
    const observation = repository.getStateEvidenceObservation(proposal.agent_id, observationId);
    if (!observation || (observation.lifecycle !== "current" && !carriedPreferenceObservation(repository, proposal, legacyPreview, observation))
      || observation.state_family !== proposal.state_family
      || observation.subject_role !== proposal.subject_role
      || observation.subject_key !== proposal.subject_key
      || observation.canonical_key !== proposal.canonical_key
      || clean(observation.scope?.currentRepresentationLayer) !== "reported") {
      throw new ReportedStateInputChangedError("Reported state proposal evidence changed or crossed its reviewed target.");
    }
    const memoryId = clean(observation.memory_id || observation.memoryId);
    const detail = repository.getMemoryDetail(proposal.agent_id, memoryId);
    if (!detail || detail.memory.status === "deleted") {
      throw new ReportedStateInputChangedError("Reported state proposal evidence memory is no longer available.");
    }
    const linkedSourceIds = new Set(detail.sources.map((source) => source.id));
    if (!observation.sourceIds.length
      || observation.sourceIds.some((sourceId) => !linkedSourceIds.has(sourceId))) {
      throw new ReportedStateInputChangedError("Reported state proposal evidence sources changed after review.");
    }
    const recordedSnapshot = snapshotByObservationId.get(observation.id);
    if (!recordedSnapshot
      || clean(recordedSnapshot.observationHash) !== clean(observation.observation_hash)
      || clean(recordedSnapshot.memoryId) !== memoryId
      || clean(recordedSnapshot.memoryFingerprint) !== reportedStateEvidenceMemoryFingerprint(detail)) {
      throw new ReportedStateInputChangedError("Reported state proposal evidence memory changed after review.");
    }
    const recordedSourceFingerprints = new Map(
      (recordedSnapshot.sourceFingerprints || []).map((item) => [clean(item.id), clean(item.fingerprint)]),
    );
    for (const sourceId of [...observation.sourceIds].sort()) {
      const source = detail.sources.find((item) => item.id === sourceId);
      if (source.lifecycle !== "active") {
        throw new ReportedStateInputChangedError("Reported state proposal evidence source is no longer active.");
      }
      const fingerprint = reportedStateSourceFingerprint(source);
      if (recordedSourceFingerprints.get(sourceId) !== fingerprint) {
        throw new ReportedStateInputChangedError("Reported state proposal evidence source changed after review.");
      }
    }
    if (proposal.draft?.evidenceObservationIds?.includes(observation.id)) {
      if (observation.qualification !== "qualified") throw new ReportedStateInputChangedError("Aggregated state evidence is no longer qualified.");
      contributions.push({ observation, detail });
    }
    if (observation.id === proposal.selectedObservationId) {
      if (observation.qualification !== "qualified") {
        throw new ReportedStateInputChangedError("Reported state proposal selected evidence is no longer qualified.");
      }
      selected = { observation, detail, contentSnapshot: evidenceSnapshot.selectedContent };
    }
  }
  if (!selected) throw new ReportedStateInputChangedError("Reported state proposal lost its selected evidence.");
  if (selected.observation.payload?.stateJudgment) {
    if (!reportedStateSpeakerMatches(selected.detail, selected.observation.sourceIds, proposal, {
      allowUserReportAboutOther: Boolean(selected.observation.payload.stateJudgment.userReportedOther),
    })) {
      throw new ReportedStateInputChangedError('Reported state evidence speaker changed after judgment.');
    }
  } else if (proposal.state_family === 'preference' && selected.observation.payload?.analysisRequest
    && !selected.detail.roles.some(role => role.role === 'speaker' && role.is_primary
      && role.actor_role === proposal.subject_role && role.actor_key === proposal.subject_key)) {
    throw new ReportedStateInputChangedError('A reported preference requires the subject’s own statement.');
  }
  const world = reportedProposalWorld(repository, proposal);
  if (!readStateAnalysisSemanticMemory(repository, proposal) && ![selected, ...contributions].every(item => memoryWorldsCompatible(world, item.observation.world, { allowRealSpaces: true }))) {
    throw new ReportedStateInputChangedError('Reported state contributing evidence crosses incompatible worlds.');
  }
  const draft = proposal.draft || {};
  if (writesStateVersion(proposal) || ["reinforce", "add_scoped_exception", "dispute"].includes(proposal.action)) {
    const selectedMemoryId = clean(selected.observation.memory_id || selected.observation.memoryId);
    if (!Array.isArray(draft.evidenceObservationIds)
      || !draft.evidenceObservationIds.includes(selected.observation.id)
      || !Array.isArray(draft.evidenceMemoryIds)
      || !draft.evidenceMemoryIds.includes(selectedMemoryId)
      || !Array.isArray(draft.evidenceSourceIds)
      || selected.observation.sourceIds.some((sourceId) => !draft.evidenceSourceIds.includes(sourceId))) {
      throw new ReportedStateInputChangedError("Reported state draft does not preserve its selected evidence chain.");
    }
  }
  if (contributions.length) {
    const ids = new Set(contributions.map(item => item.observation.id));
    const memories = new Set(contributions.map(item => item.detail.memory.id));
    const sources = new Set(contributions.flatMap(item => item.observation.sourceIds));
    if (draft.evidenceObservationIds.some(id => !ids.has(id))
      || draft.evidenceMemoryIds.some(id => !memories.has(id)) || draft.evidenceSourceIds.some(id => !sources.has(id))) {
      throw new ReportedStateInputChangedError("Aggregated state evidence escapes the reviewed snapshot.");
    }
    selected.contributions = contributions;
  }
  return selected;
}

function recordReportedStateSuspension(repository, proposal, transition, versions) {
  const { alternatives = [], ...original } = transition;
  const available = versions.flatMap(({ memory, before }) => {
    const previousVersion = reportedStateVersion(memory);
    if (memory.id === transition.memoryId) return [{ transition: original, previousVersion }];
    if (!writesStateVersion(proposal)) return [];
    const applied = { ...transition.applied, layer: before.layer, state_phase: before.state_phase };
    return [{ transition: { memoryId: memory.id, before, applied }, previousVersion }];
  });
  const options = [...new Map([...alternatives, ...available].map(option => [option.transition.memoryId, option])).values()];
  repository.database.prepare(`UPDATE memory_reported_state_proposals
    SET metadata_json=json_set(metadata_json, '$.reportedStateTransitionSuspended', json(?)), updated_at=?
    WHERE agent_id=? AND id=?`).run(JSON.stringify({ options }), new Date().toISOString(), proposal.agent_id, proposal.id);
}

export function restorePreviousReportedState(repository, proposal, transition, { actor, reason, erasing, suspend = false } = {}) {
  let owner = proposal;
  let change = transition;
  const visited = new Set();
  const skipped = [];
  while (change && !visited.has(owner.id)) {
    visited.add(owner.id);
    const previous = repository.getMemory(change.memoryId);
    if (!previous || previous.agent_id !== proposal.agent_id || previous.metadata?.reportedStateTransitionId !== owner.id) return null;
    if (previous.status !== 'deleted' && !erasing?.has(previous.id)) {
      const memory = repository.restoreReportedStateTransition({
        agentId: proposal.agent_id, proposalId: owner.id, ...change, actor, reason,
      });
      if (!memory) return null;
      const versions = [{ memory, before: change.before }];
      const suspendedMemoryIds = [];
      for (const item of skipped.reverse()) {
        const earlier = repository.getReportedStateProposal(proposal.agent_id, item.memory.metadata.reportedStateProposalId);
        if (!earlier || earlier.review_state === 'dismissed') continue;
        const earlierChange = readReportedStateTransition(repository, earlier);
        if (!earlierChange) continue;
        const version = repository.restoreReportedStateTransition({ agentId: proposal.agent_id, proposalId: item.ownerId,
          ...item.change, actor, reason, preserveSuspension: true });
        if (!version) continue;
        recordReportedStateSuspension(repository, earlier, earlierChange, versions);
        versions.unshift({ memory: version, before: item.change.before });
        suspendedMemoryIds.push(version.id);
      }
      if (suspend) recordReportedStateSuspension(repository, proposal, transition, versions);
      return { memory, suspendedMemoryIds };
    }
    if (!erasing?.has(previous.id) && previous.metadata.reportedStateSuspendedStatus) {
      skipped.push({ memory: previous, ownerId: owner.id, change });
    }
    owner = repository.getReportedStateProposal(proposal.agent_id, previous.metadata?.reportedStateProposalId);
    change = owner && readReportedStateTransition(repository, owner);
  }
  return null;
}

export function reapplyReportedStateTransition(repository, proposal, transition, { actor, reason }) {
  const { reportedStateTransitionSuspended: suspension, ...metadata } = proposal.metadata;
  if (!suspension) return false;
  const options = suspension.options || [{ transition, previousVersion: suspension.previousVersion }];
  for (const option of options) {
    const predecessor = repository.getMemory(option.transition.memoryId);
    if (!predecessor || reportedStateVersion(predecessor) !== option.previousVersion
      || !repository.restoreReportedStateTransition({ agentId: proposal.agent_id, proposalId: proposal.id,
        ...option.transition, reapply: true, actor, reason })) continue;
    if (options.length > 1 || option.transition.memoryId !== transition.memoryId) {
      const alternatives = options.filter(candidate => candidate !== option);
      const change = { ...option.transition, ...(alternatives.length ? { alternatives } : {}) };
      if (metadata.reportedStateApplication) {
        metadata.reportedStateApplication = { ...metadata.reportedStateApplication, transition: change };
      } else {
        const result = reportedStateMaterializedMemory(repository, proposal);
        repository.updateMemoryMetadata({ agentId: proposal.agent_id, memoryId: result.id,
          metadata: { ...result.metadata, reportedStateTransition: change }, actor, reason });
      }
    }
    repository.database.prepare(`UPDATE memory_reported_state_proposals SET metadata_json=?, updated_at=?
      WHERE agent_id=? AND id=?`).run(JSON.stringify(metadata), new Date().toISOString(), proposal.agent_id, proposal.id);
    return true;
  }
  return false;
}

export function recoverAutomaticallyReviewedStates(repository, agentId) {
  return repository.transaction(() => {
    const rows = repository.database.prepare(`SELECT id FROM memory_reported_state_proposals
      WHERE agent_id = ? AND review_state = 'accepted' AND state_family <> 'preference'
        AND resolved_by = 'system:auto-explicit-self-report-v1'`).all(agentId);
    const update = repository.database.prepare(`UPDATE memory_reported_state_proposals
      SET review_state = 'pending', resolved_by = '', resolution_note = '', resolved_at = NULL,
        metadata_json = json_set(metadata_json, '$.reportedStateApplication', json(?), '$.priorAutomaticReview', json(?)),
        updated_at = ? WHERE agent_id = ? AND id = ?`);
    for (const { id } of rows) {
      const proposal = repository.getReportedStateProposal(agentId, id);
      const memory = repository.getMemory(proposal.resultMemoryId);
      const version = memory && memory.id !== proposal.previousMemoryId && memory.metadata?.reportedStateProposalId === proposal.id
        ? reportedStateVersion(memory) : undefined;
      update.run(JSON.stringify({ status: 'existing', ...(version ? { version } : {}) }),
        JSON.stringify({ actor: proposal.resolved_by, note: proposal.resolution_note, at: proposal.resolved_at }),
        new Date().toISOString(), agentId, id);
    }
    return rows.length;
  });
}

export { ROOT_STATE_SCOPE_KEY };
