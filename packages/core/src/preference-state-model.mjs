import { createHash } from "node:crypto";
import { memoryWorldScope } from './ontology.mjs';
import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES } from './maintenance-tasks.mjs';
import { canonicalHash } from "./canonical-hash.mjs";
import { recordStateClosure } from './state-closure.mjs';
import { updateAssociationGraph } from './association-graph.mjs';
import { readStateObservationExtractionFields } from './state-extraction-fields.mjs';
import {
  NON_STATE_SCOPE_KEY,
  ROOT_STATE_SCOPE_KEY,
  isValidStateScopeKey,
} from "./state-scope.mjs";
import {
  LEVELS,
  PREFERENCE_STATE_LEVELS,
  DIRECT_LEVELS,
  PreferenceStateValidationError,
  clean,
  bounded,
  object,
  latestTimestamp,
  stateKind,
  representationLayerForLevel,
  inferredLevel,
  currentEstablishedPreference,
  preferenceEvidenceSnapshot,
  normalizeEvidence,
  transitionFor,
  formatState,
  proposalHash,
  validateStateEvidence,
  preferenceProposalWorld,
  preferenceInferenceWasWithdrawn,
  currentStateForProposal,
  validateCanonicalReviewSnapshot,
  provisionalPreferenceId,
  preferenceVersion,
  appliedPreferenceStateMemory,
} from './preference-state-validation.mjs';

export {
  PREFERENCE_STATE_LEVELS,
  PreferenceStateValidationError,
  preferenceEvidenceSnapshot,
  preferenceProposalWorld,
  preferenceInferenceWasWithdrawn,
  preferenceVersion,
  appliedPreferenceStateMemory,
  currentEstablishedPreference,
  provisionalPreferenceId,
};

export function proposePreferenceStateCore(repository, input = {}, { onStablePreferenceApplied = null } = {}) {
  if (!repository) throw new Error("Preference state proposal requires a repository.");
  const agentId = clean(input.agentId);
  const subjectRole = clean(input.subjectRole);
  const subjectKey = clean(input.subjectKey);
  const canonicalKey = clean(input.canonicalKey).toLocaleLowerCase("en-US");
  const proposedLevel = clean(input.proposedLevel);
  const subjectLabel = clean(input.subjectLabel);
  const objectLabel = clean(input.objectLabel);
  const policyVersion = clean(input.policyVersion);
  const previewStatus = clean(input.previewStatus);
  const evidenceReviewMode = clean(input.evidenceReviewMode) || "bounded";
  const expectedRepresentationLayer = representationLayerForLevel(proposedLevel);
  const representationLayer = clean(input.representationLayer) || expectedRepresentationLayer;
  const stateScopeKey = clean(input.stateScopeKey) || ROOT_STATE_SCOPE_KEY;
  if (!agentId || !["user", "agent", "shared", "other"].includes(subjectRole)
    || !subjectKey || !canonicalKey || !LEVELS.includes(proposedLevel)
    || !subjectLabel || !objectLabel || !policyVersion || !previewStatus
    || !["bounded", "full_canonical"].includes(evidenceReviewMode)
    || representationLayer !== expectedRepresentationLayer
    || !isValidStateScopeKey(stateScopeKey) || stateScopeKey === NON_STATE_SCOPE_KEY) {
    throw new PreferenceStateValidationError("Preference state proposal target is incomplete.");
  }
  if (representationLayer === "established") {
    throw new Error("Established preference requires the dedicated cross-layer promotion policy.");
  }
  const metadata = object(input.metadata);
  const observationHashes = representationLayer === "inferred" && evidenceReviewMode === "full_canonical"
    && metadata.accumulatedPreference === true && Array.isArray(metadata.observationHashes)
    ? new Map(metadata.observationHashes.map(item => [item?.id, item?.hash])) : null;
  const evidence = normalizeEvidence(repository, {
    agentId,
    subjectRole,
    subjectKey,
    canonicalKey,
    evidence: input.evidence,
    observationHashes,
  });
  if (!evidence.length) throw new PreferenceStateValidationError("Preference state proposal requires evidence.");
  const world = preferenceProposalWorld(repository, { agent_id: agentId, subject_role: subjectRole, subject_key: subjectKey, canonical_key: canonicalKey, metadata, evidence });
  const current = repository.getCurrentCanonicalMemory({
    ...world,
    agentId,
    subjectRole,
    subjectKey,
    canonicalKey,
    representationLayer,
    stateFamily: "preference",
    stateScopeKey,
  });
  const requestedPreviousMemoryId = clean(input.previousMemoryId);
  if (requestedPreviousMemoryId && requestedPreviousMemoryId !== current?.id) {
    throw new PreferenceStateValidationError("Preference state proposal does not target the current canonical state.");
  }
  const currentLevel = inferredLevel(current);
  const transition = transitionFor({
    currentLevel,
    proposedLevel,
    previewStatus,
    evidenceReviewMode,
    scopeChange: clean(input.scopeChange),
  });
  const expectedTransition = clean(input.expectedTransition);
  if (expectedTransition && transition !== expectedTransition) {
    throw new Error(
      `Preference transition changed after review: expected ${expectedTransition}, got ${transition}.`,
    );
  }
  if (["challenge", "reinforce", "promote", "downgrade", "narrow_scope", "replace_explicit"]
    .includes(transition) && !current) {
    throw new PreferenceStateValidationError(`Preference transition ${transition} requires a current state.`);
  }
  if (["downgrade", "narrow_scope"].includes(transition)
    && evidenceReviewMode !== "full_canonical") {
    throw new PreferenceStateValidationError("Preference downgrade requires a full canonical evidence review.");
  }
  validateStateEvidence({ proposedLevel, transition, evidence });
  const timestamps = evidence.map((item) => item.knownAt);
  const knownAt = latestTimestamp([input.knownAt, ...timestamps]);
  const validFrom = latestTimestamp([input.validFrom, knownAt], knownAt);
  if (current?.valid_from && validFrom < current.valid_from) {
    throw new PreferenceStateValidationError("Preference proposal cannot predate the current state validity.");
  }
  const proposedKind = stateKind(proposedLevel);
  const scope = object(input.scope);
  const formatted = formatState({
    level: proposedLevel,
    subjectLabel,
    objectLabel,
    scopeLabel: input.scopeLabel,
    language: evidence.every(item => item.language === 'en') ? 'en' : 'zh',
  });
  const confidenceFallback = evidence.length
    ? evidence.reduce((sum, item) => sum + item.confidence, 0) / evidence.length
    : 0.5;
  const confidence = proposedKind === "derived_hypothesis"
    ? Math.min(0.65, bounded(input.confidence, confidenceFallback))
    : bounded(input.confidence, confidenceFallback);
  const candidate = {
    agentId,
    batchId: clean(input.batchId),
    subjectRole,
    subjectKey,
    canonicalKey,
    subjectLabel,
    objectLabel,
    scopeLabel: clean(input.scopeLabel),
    scope,
    representationLayer,
    stateScopeKey,
    previousMemoryId: current?.id || null,
    proposedLevel,
    transition,
    proposedKind,
    title: formatted.title,
    content: formatted.content,
    evidenceReviewMode,
    confidence,
    knownAt,
    validFrom,
    policyVersion,
    previewStatus,
    metrics: object(input.metrics),
    rationale: clean(input.rationale),
    provenance: clean(input.provenance) || "preference-state-proposal-v1",
    evidence,
    metadata,
    createdAt: clean(input.createdAt) || new Date().toISOString(),
  };
  const hash = proposalHash(candidate);
  const id = clean(input.id) || `preference-proposal-${createHash("sha256")
    .update(`${agentId}\u001f${hash}`)
    .digest("hex")
    .slice(0, 24)}`;
  return repository.transaction(() => {
    const saved = repository.recordPreferenceStateProposal({ ...candidate, id, proposalHash: hash });
    const result = applyPreferenceState(repository, saved, { recompute: true, onStablePreferenceApplied });
    return { ...result.proposal, wasInserted: saved.wasInserted };
  });
}

function attachEvidence(repository, proposal, targetMemory) {
  const provenance = 'preference-state-proposal-v1';
  const attachedSources = repository.listMemorySources(targetMemory.id);
  const entityIds = new Set();
  for (const item of proposal.evidence) {
    const evidenceDetail = repository.getMemoryDetail(proposal.agent_id, item.memoryId);
    const currentSnapshotHash = preferenceEvidenceSnapshot(evidenceDetail, {
      memoryId: item.memoryId,
      sourceIds: item.sourceIds,
    });
    if (!item.evidenceSnapshotHash || currentSnapshotHash !== item.evidenceSnapshotHash) {
      throw new Error("Preference proposal evidence changed after review; review it again.");
    }
    if (item.direction === "neutral" || item.memoryId === targetMemory.id) continue;
    const relation = item.direction === "support" ? "supported_by" : "challenged_by";
    for (const entity of evidenceDetail.entities) entityIds.add(entity.id);
    const sources = new Map((evidenceDetail?.sources || []).map((source) => [source.id, source]));
    for (const sourceId of item.sourceIds) {
      const source = sources.get(sourceId);
      const existing = attachedSources.find(link => link.id === sourceId
        && link.relation === `preference_${item.direction}`);
      if (existing && existing.evidenceMetadata?.preferenceProposalId !== proposal.id) continue;
      repository.linkSource(targetMemory.id, sourceId, `preference_${item.direction}`, {
        authority: clean(source?.authority) || "model_inference",
        sourceTrust: bounded(source?.source_trust, 0.5),
        evidenceStrength: bounded(item.confidence, 0.5),
        provenance,
        metadata: {
          preferenceProposalId: proposal.id,
          evidenceMemoryId: item.memoryId,
          signal: item.signal,
          direction: item.direction,
        },
      });
    }
    const existingEdge = repository.findEdge({ agentId: proposal.agent_id, fromMemoryId: targetMemory.id,
      toMemoryId: item.memoryId, relation });
    if (existingEdge && existingEdge.metadata?.preferenceProposalId !== proposal.id) continue;
    repository.upsertEdge({
      agentId: proposal.agent_id,
      fromMemoryId: targetMemory.id,
      toMemoryId: item.memoryId,
      relation,
      direction: "directed",
      weight: item.direction === "support" ? 0.85 : 0.7,
      confidence: item.confidence,
      provenance,
      metadata: {
        preferenceProposalId: proposal.id,
        signal: item.signal,
        evidenceGroupId: item.evidenceGroupId,
        contextId: item.contextId,
      },
    });
  }
  repository.linkMemoryEntities({ memoryId: targetMemory.id, entityIds: [...entityIds] });
}

function preserveLegacyPreferenceApplication(repository, proposal, memory) {
  if (!proposal || proposal.review_state !== 'accepted' || proposal.metadata?.preferenceApplication
    || appliedPreferenceStateMemory(repository, proposal)?.id !== memory.id) return;
  let transition = null;
  const previous = proposal.previousMemoryId ? repository.getMemory(proposal.previousMemoryId) : null;
  const edge = previous && repository.findEdge({ agentId: proposal.agent_id, fromMemoryId: memory.id,
    toMemoryId: previous.id, relation: 'supersedes' });
  const earlier = previous?.metadata?.preferenceProposalId
    ? repository.getPreferenceStateProposal(proposal.agent_id, previous.metadata.preferenceProposalId) : null;
  if (previous?.status === 'superseded' && previous.valid_to === memory.valid_from
    && !previous.metadata?.reportedStateTransitionId && edge?.metadata?.preferenceProposalId === proposal.id
    && earlier?.review_state === 'accepted' && appliedPreferenceStateMemory(repository, earlier)?.id === previous.id) {
    preserveLegacyPreferenceApplication(repository, earlier, previous);
    const fields = { layer: previous.layer, status: previous.status, state_phase: previous.state_phase,
      temporal_state: previous.temporal_state, valid_to: previous.valid_to };
    transition = { memoryId: previous.id,
      before: { ...fields, status: 'active', temporal_state: 'current', valid_to: null, transitionId: '' },
      applied: fields };
    repository.updateMemoryMetadata({ agentId: proposal.agent_id, memoryId: previous.id,
      metadata: { ...previous.metadata, reportedStateTransitionId: proposal.id },
      reason: 'Recover the owner of the recorded legacy preference closure.' });
  }
  repository.database.prepare(`UPDATE memory_preference_state_proposals
    SET metadata_json=json_set(metadata_json, '$.preferenceApplication', json(?)) WHERE agent_id=? AND id=?`)
    .run(JSON.stringify({ version: preferenceVersion(memory), ...(transition ? { transition } : {}) }),
      proposal.agent_id, proposal.id);
}

export function applyPreferenceState(repository, proposal, { recompute = false, onStablePreferenceApplied = null } = {}) {
  if (proposal.review_state === 'dismissed') return { status: 'skipped', proposal, memory: null };
  const applied = appliedPreferenceStateMemory(repository, proposal);
  if (applied?.status === 'superseded' && proposal.metadata?.accumulatedPreference
    && currentEstablishedPreference(repository, { ...memoryWorldScope(applied), agentId: proposal.agent_id,
      subjectRole: proposal.subject_role, subjectKey: proposal.subject_key, canonicalKey: proposal.canonical_key })) {
    return { status: 'existing', proposal, memory: applied };
  }
  const reapply = recompute && proposal.metadata?.preferenceApplication?.invalidated
    || proposal.metadata?.accumulatedPreference && applied?.status === 'superseded'
    && !repository.getCurrentCanonicalMemory({ ...memoryWorldScope(applied), agentId: proposal.agent_id,
      subjectRole: proposal.subject_role, subjectKey: proposal.subject_key, canonicalKey: proposal.canonical_key,
      stateFamily: 'preference', representationLayer: proposal.representation_layer, stateScopeKey: proposal.state_scope_key });
  if (proposal.metadata?.preferenceApplication && !reapply) return { status: 'existing', proposal, memory: applied };
  if (proposal.review_state !== 'pending' && !reapply) return { status: 'existing', proposal, memory: applied };
  const current = currentStateForProposal(repository, proposal);
  validateCanonicalReviewSnapshot(repository, proposal);
  let newestObservation;
  for (const expected of proposal.metadata?.observationHashes || []) {
    const observation = repository.getStateEvidenceObservation(proposal.agent_id, expected.id);
    if (!observation || observation.lifecycle !== 'current' || observation.observation_hash !== expected.hash) {
      throw new PreferenceStateValidationError('Preference evidence changed after accumulation; recompute it.');
    }
    if (!newestObservation || observation.observed_at > newestObservation.observed_at) newestObservation = observation;
  }
  const createsVersion = proposal.metadata?.accumulatedPreference || !['challenge', 'reinforce'].includes(proposal.transition);
  if (current && createsVersion && repository.listCurrentScopedExceptions({ agentId: proposal.agent_id, rootMemoryId: current.id }).length) {
    throw new PreferenceStateValidationError('Preference root state has active scoped exceptions; reconcile their evidence before replacing it.');
  }
  let memory = current;
  let transition = null;
  if (createsVersion) {
    const preview = repository.getMemory(provisionalPreferenceId(proposal));
    if (preview?.status === 'deleted' && !reapply) return { status: 'skipped', proposal, memory: null };
    const memoryId = applied?.id || preview?.id || 'preference-state-' + canonicalHash([proposal.agent_id, proposal.id]).slice(0, 24);
    const extracted = readStateObservationExtractionFields(repository, newestObservation);
    memory = repository.upsertMemory({
      id: memoryId, agentId: proposal.agent_id, kind: proposal.proposed_kind, layer: 'semantic', status: 'active',
      title: proposal.title, content: proposal.content, subjectRole: proposal.subject_role, subjectKey: proposal.subject_key,
      canonicalKey: proposal.canonical_key, ...preferenceProposalWorld(repository, proposal),
      evidenceMode: DIRECT_LEVELS.has(proposal.proposed_level) ? 'explicit' : 'inferred',
      representationLayer: proposal.representation_layer, stateFamily: 'preference', stateScopeKey: proposal.state_scope_key,
      statePhase: 'active', temporalState: 'current', revisionAction: current ? 'update' : 'add',
      knownAt: proposal.known_at, validFrom: proposal.valid_from,
      confidence: proposal.proposed_kind === 'derived_hypothesis' ? Math.min(0.65, proposal.confidence) : proposal.confidence,
      importance: extracted.importance ?? 0.6,
      actorRoles: [{ role: 'preference_holder', actorRole: proposal.subject_role, actorKey: proposal.subject_key,
        isPrimary: true, confidence: proposal.confidence, provenance: 'preference-state-proposal-v1' }],
      metadata: { ...proposal.metadata, ...extracted.metadata, preferenceStateLevel: proposal.proposed_level,
        preferenceScope: proposal.scope, preferenceScopeLabel: proposal.scope_label, preferenceProposalId: proposal.id,
        preferencePolicyVersion: proposal.policy_version, preferencePreviewStatus: proposal.preview_status,
        preferenceTransition: proposal.transition, preferenceMetrics: proposal.metrics },
    });
    if (current) {
      const previousProposal = current.metadata?.preferenceProposalId
        ? repository.getPreferenceStateProposal(proposal.agent_id, current.metadata.preferenceProposalId) : null;
      preserveLegacyPreferenceApplication(repository, previousProposal, current);
      transition = recordStateClosure(repository, proposal, current, () => repository.closeCurrentMemoryState({
        agentId: proposal.agent_id, memoryId: current.id, validTo: proposal.valid_from,
      }));
      repository.upsertEdge({ agentId: proposal.agent_id, fromMemoryId: memory.id, toMemoryId: current.id,
        relation: 'supersedes', direction: 'directed', weight: 1, confidence: proposal.confidence,
        provenance: 'preference-state-proposal-v1', metadata: { preferenceProposalId: proposal.id, transition: proposal.transition } });
    }
  }
  attachEvidence(repository, proposal, memory);
  const application = { ...(createsVersion ? { version: preferenceVersion(memory) } : {}),
    ...(transition ? { transition } : {}) };
  repository.database.prepare(
    "UPDATE memory_preference_state_proposals SET result_memory_id=?, metadata_json=json_set(metadata_json, '$.preferenceApplication', json(?)), updated_at=? WHERE agent_id=? AND id=? AND review_state IN ('pending','accepted')"
  ).run(memory.id, JSON.stringify(application), new Date().toISOString(), proposal.agent_id, proposal.id);
  if (createsVersion) {
    const maintenance = { repository, agentId: proposal.agent_id, memoryIds: [memory.id] };
    updateAssociationGraph(maintenance);
    enqueueMemoryMaintenanceTasks({ ...maintenance, batchId: 'preference-state:' + proposal.id,
      taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding, MAINTENANCE_TASK_TYPES.structureProposal] });
  }
  if (onStablePreferenceApplied && proposal.metadata?.accumulatedPreference && proposal.proposed_level === 'stable_preference'
    && proposal.state_scope_key === ROOT_STATE_SCOPE_KEY) {
    onStablePreferenceApplied(repository, { ...memoryWorldScope(memory), agentId: proposal.agent_id,
      subjectRole: proposal.subject_role, subjectKey: proposal.subject_key, canonicalKey: proposal.canonical_key });
  }
  return { status: proposal.transition === 'challenge' ? 'challenge-accepted'
    : proposal.transition === 'reinforce' ? 'reinforced' : proposal.transition,
    proposal: repository.getPreferenceStateProposal(proposal.agent_id, proposal.id), memory: repository.getMemory(memory.id), previous: current };
}

export function undoPreferenceState(repository, proposal, memory, erasing) {
  if (!memory) return null;
  repository.database.prepare("DELETE FROM memory_edges WHERE agent_id=? AND from_memory_id=? AND json_extract(metadata_json, '$.preferenceProposalId')=?")
    .run(proposal.agent_id, memory.id, proposal.id);
  repository.database.prepare("DELETE FROM memory_sources WHERE memory_id=? AND json_extract(metadata_json, '$.preferenceProposalId')=?")
    .run(memory.id, proposal.id);
  const application = proposal.metadata?.preferenceApplication;
  const ownsVersion = application?.version || memory.metadata?.preferenceProposalId === proposal.id;
  if (ownsVersion) repository.setMemoryDeleted({ agentId: proposal.agent_id, memoryId: memory.id,
    actor: 'preference-review', reason: 'Preference state withdrawn.' });
  if (proposal.metadata?.accumulatedPreference && currentEstablishedPreference(repository,
    { ...memoryWorldScope(memory), agentId: proposal.agent_id, subjectRole: proposal.subject_role,
      subjectKey: proposal.subject_key, canonicalKey: proposal.canonical_key })) return null;
  let owner = proposal;
  let change = application?.transition;
  while (change) {
    const previous = repository.getMemory(change.memoryId);
    if (!previous) return null;
    if (previous.status !== 'deleted' && !erasing?.has(previous.id)) return repository.restoreReportedStateTransition({
      agentId: proposal.agent_id, proposalId: owner.id, ...change, actor: 'preference-review', reason: 'Restore the surviving preference version.',
    });
    owner = repository.getPreferenceStateProposal(proposal.agent_id, previous.metadata?.preferenceProposalId);
    change = owner?.metadata?.preferenceApplication?.transition;
  }
  return null;
}
