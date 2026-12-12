import { memoryWorldScope, memoryWorldsCompatible } from './ontology.mjs';
import { appliedPreferenceStateMemory, currentEstablishedPreference, preferenceInferenceWasWithdrawn,
  preferenceVersion, proposePreferenceStateCore } from './preference-state-model.mjs';
import { currentPreferenceBehavior, preferenceObservationProof, preferenceProofCounts, satisfiesPreferenceProof } from './preference-behavior-proof.mjs';
import { readReportedStateDraft } from './reported-state-evidence-review.mjs';
import { recordStateClosure } from './state-closure.mjs';
import { executionEventSourceView } from './event-source-execution.mjs';
import { isCurrentDisputeAnchor } from './memory-dispute-predicates.mjs';
import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES } from './maintenance-tasks.mjs';
import { updateAssociationGraph } from './association-graph.mjs';
import { sourceCalendarTimeKnown } from './calendar-time.mjs';
import { canonicalHash } from './canonical-hash.mjs';
import { ROOT_STATE_SCOPE_KEY } from './state-scope.mjs';
import {
  accumulationHash, assertPreferencePromotionMetrics, clean, currentAccumulation,
  DEFAULT_PREFERENCE_ESTABLISHED_POLICY, failedPromotionMetrics, normalizePreferenceEstablishedPolicy,
  PREFERENCE_ESTABLISHED_PROMOTION_POLICY_FIELDS, preferencePromotionSource,
  preferencePromotionSourceSnapshotHash, recordPreferencePromotion, sourceSnapshot, writeEstablishedVersion,
} from './state-promotion-validation.mjs';

export {
  DEFAULT_PREFERENCE_ESTABLISHED_POLICY,
  PREFERENCE_ESTABLISHED_PROMOTION_POLICY_FIELDS,
  preferencePromotionSourceSnapshotHash,
  currentEstablishedPreference,
};

export function proposePreferenceEstablishedPromotion(repository, {
  agentId,
  sourceMemoryId,
  policy,
  createdAt = new Date().toISOString(),
  metadata = {},
} = {}) {
  if (!repository) throw new Error("Preference established promotion requires a repository.");
  const normalizedPolicy = normalizePreferenceEstablishedPolicy(policy);
  const { source, preferenceProposal, canonicalReview } = preferencePromotionSource(repository, {
    agentId,
    sourceMemoryId,
  });
  const metrics = assertPreferencePromotionMetrics(source, normalizedPolicy);
  return recordPreferencePromotion(repository, { source, preferenceProposal, canonicalReview, metrics,
    policy: normalizedPolicy, createdAt, metadata });
}

function preferenceSlot(memory) {
  return { ...memoryWorldScope(memory), agentId: memory.agent_id, subjectRole: memory.subject_role,
    subjectKey: memory.subject_key, canonicalKey: memory.canonical_key };
}

function currentPreference(repository, target, representationLayer) {
  return repository.getCurrentCanonicalMemory({ ...target, stateFamily: 'preference',
    stateScopeKey: ROOT_STATE_SCOPE_KEY, representationLayer, includeDisputed: true });
}

const promotionApplication = proposal => proposal?.metadata?.preferencePromotionApplication;
const versionOf = memory => canonicalHash([preferenceVersion(memory), memory.metadata?.automaticPreferencePromotionHash]);

function ownsAutomaticVersion(proposal, memory) {
  const version = memory && promotionApplication(proposal)?.versions.find(item => item.memoryId === memory.id);
  return Boolean(version && !memory.metadata.manuallyEdited && version.hash === versionOf(memory)
    && memory.metadata.statePromotionProposalId === proposal.id);
}

export function appliedStatePromotionMemory(repository, proposal) {
  if (!proposal?.resultMemoryId || !['pending', 'accepted'].includes(proposal.review_state)) return null;
  const memory = repository.getMemory(proposal.resultMemoryId);
  const application = promotionApplication(proposal);
  return memory?.status === 'active' && (!application || !application.ended && ownsAutomaticVersion(proposal, memory))
    ? memory : null;
}

function automaticPreferenceProof(repository, target) {
  const view = executionEventSourceView(repository, target.agentId);
  const observations = (effectiveDirection, limit) => repository.listStateEvidenceObservations(target.agentId,
    { ...target, world: target, stateFamily: 'preference', qualifications: ['qualified'], effectiveDirection, limit })
    .filter(row => row.payload?.stateJudgment?.scopeKind !== 'context_only' && currentPreferenceBehavior(repository, row, view));
  const opposition = observations('opposition', Infinity).length;
  const support = observations('support', 1000).sort((a, b) => a.id.localeCompare(b.id));
  const evidence = support.map(row => {
    const proof = preferenceObservationProof(repository, row, view);
    const dates = row.sourceIds.map(id => repository.getSource(id)).filter(sourceCalendarTimeKnown)
      .map(source => source?.occurred_at || source?.known_at).filter(Boolean).sort();
    return { observationId: row.id, memoryId: row.memory_id, hash: row.observation_hash,
      ...proof, observedAt: dates.at(-1) || null, confidence: row.confidence };
  });
  const metrics = { ...preferenceProofCounts(evidence, repository.timeZone), evidenceProofVersion: 1,
    oppositionRatio: opposition ? opposition / (opposition + support.length) : 0 };
  return { evidence, metrics, hash: canonicalHash(evidence), knownAt: support.map(row => row.observed_at).sort().at(-1) };
}

function evidenceWithdrawn(repository, target, proof) {
  const prior = repository.database.prepare(`SELECT id FROM memory_state_promotion_proposals
    WHERE agent_id=? AND subject_role=? AND subject_key=? AND canonical_key=? AND state_scope_key='root'
      AND review_state IN ('dismissed','revoked')`)
    .all(target.agentId, target.subjectRole, target.subjectKey, target.canonicalKey);
  return prior.some(({ id }) => {
    const proposal = repository.getStatePromotionProposal(target.agentId, id);
    const previous = promotionApplication(proposal)?.evidence || proposal.metadata.erasedPromotionWithdrawal?.evidence;
    const source = repository.getMemory(proposal.sourceMemoryId);
    if (!previous?.length || !memoryWorldsCompatible(source, target, { allowRealSpaces: true })) return false;
    // A repeat interpretation, or a subset of the withdrawn evidence, cannot reapply it.
    return preferenceProofCounts([...previous, ...proof.evidence], repository.timeZone).independentSupport
      <= preferenceProofCounts(previous, repository.timeZone).independentSupport;
  });
}

function recordAutomaticApplication(repository, proposal, memoryId, application) {
  const updated = repository.database.prepare(`UPDATE memory_state_promotion_proposals SET result_memory_id=?,
    metadata_json=json_set(metadata_json,'$.preferencePromotionApplication',json(?)), updated_at=?
    WHERE agent_id=? AND id=? AND review_state IN ('pending','accepted')`)
    .run(memoryId, JSON.stringify(application), new Date().toISOString(), proposal.agent_id, proposal.id);
  if (updated.changes !== 1) throw new Error('State promotion changed while applying its owned version.');
  return repository.getStatePromotionProposal(proposal.agent_id, proposal.id);
}

function applyAutomaticPromotion(repository, proposal, source, proof, previous = null) {
  const draft = promotionApplication(proposal);
  const start = [source.valid_from, previous?.valid_from, proof.knownAt].filter(Boolean).sort().at(-1);
  const result = writeEstablishedVersion(repository, proposal, source,
    { detail: repository.getMemoryDetail(source.agent_id, source.id) }, {
      proof, versionKey: canonicalHash([proposal.id, previous?.id, proof.hash]), knownAt: start, validFrom: start,
    });
  const close = current => recordStateClosure(repository, proposal, current, () =>
    repository.closeCurrentMemoryState({ agentId: proposal.agent_id, memoryId: current.id, validTo: start }));
  if (previous) {
    close(previous);
    repository.upsertEdge({ agentId: proposal.agent_id, fromMemoryId: result.id, toMemoryId: previous.id,
      relation: 'supersedes', direction: 'directed', weight: 1, confidence: result.confidence,
      provenance: 'automatic-state-promotion-v1', metadata: { statePromotionProposalId: proposal.id } });
  }
  const record = recordAutomaticApplication(repository, proposal, result.id, {
    sourceVersion: draft?.sourceVersion || preferenceVersion(source), transition: draft?.transition || close(source),
    versions: [...(draft?.versions || []), { memoryId: result.id, hash: versionOf(result) }],
    evidence: proof.evidence, proofHash: proof.hash, metrics: proof.metrics,
  });
  const maintenance = { repository, agentId: proposal.agent_id, memoryIds: [result.id] };
  updateAssociationGraph(maintenance);
  enqueueMemoryMaintenanceTasks({ ...maintenance, batchId: 'state-promotion:' + result.id,
    taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding, MAINTENANCE_TASK_TYPES.structureProposal] });
  return { status: 'established', proposal: record, memory: result, source: repository.getMemory(source.id) };
}

function retireAutomaticPromotion(repository, proposal, reason, erasing = null) {
  const application = promotionApplication(proposal);
  if (!application || application.ended) return null;
  recordAutomaticApplication(repository, proposal, proposal.resultMemoryId || null, { ...application, ended: reason });
  for (const { memoryId } of application.versions) {
    const memory = repository.getMemory(memoryId);
    if (!ownsAutomaticVersion(proposal, memory) || memory.status === 'deleted' || erasing?.has(memoryId)) continue;
    repository.setMemoryDeleted({ agentId: proposal.agent_id, memoryId, actor: 'preference-promotion', reason });
    repository.database.prepare(`DELETE FROM memory_edges WHERE agent_id=? AND from_memory_id=?
      AND json_extract(metadata_json,'$.statePromotionProposalId')=?`).run(proposal.agent_id, memoryId, proposal.id);
  }
  const source = repository.getMemory(proposal.sourceMemoryId);
  if (!source || erasing?.has(source.id) || source.status !== 'superseded' || source.metadata?.manuallyEdited
    || preferenceVersion(source) !== application.sourceVersion) return null;
  const current = currentEstablishedPreference(repository, preferenceSlot(source));
  if (current && !erasing?.has(current.id)) return null;
  return repository.restoreReportedStateTransition({ agentId: proposal.agent_id, proposalId: proposal.id,
    ...application.transition, actor: 'preference-promotion', reason });
}

// The previous established conclusion supplies the judgment that these are
// comparable behaviors. Recompute the remaining level using the same proof rules.
export function recoverPreferenceAfterPromotionLoss(repository, target, proof = automaticPreferenceProof(repository, target)) {
  const current = currentPreference(repository, target, 'inferred');
  if (current?.metadata?.manuallyEdited || currentEstablishedPreference(repository, target)) return current;
  const evidence = [...new Map(proof.evidence.map(item => [item.memoryId, item])).values()];
  const metrics = preferenceProofCounts(evidence, repository.timeZone);
  const level = ['stable_preference', 'selection_tendency'].find(candidate => satisfiesPreferenceProof(candidate, metrics));
  if (!level) return current;
  const observationHashes = evidence.map(item => ({ id: item.observationId, hash: item.hash }));
  const existing = current?.metadata?.observationHashes || [];
  const existingById = new Map(existing.map(({ id, hash }) => [id, hash]));
  if (current?.metadata?.preferenceStateLevel === level && existing.length === observationHashes.length
    && observationHashes.every(({ id, hash }) => existingById.get(id) === hash)) return current;
  if (preferenceInferenceWasWithdrawn(repository, target, evidence.flatMap(item => item.sourceIds))) return current;
  const exemplar = repository.getStateEvidenceObservation(target.agentId, evidence[0].observationId);
  const labels = exemplar?.payload.preferenceTarget;
  const objectLabel = labels?.label || exemplar?.payload.stateJudgment?.value;
  if (!objectLabel) return current;
  const proposal = proposePreferenceStateCore(repository, {
    ...target, subjectLabel: labels?.subjectLabel || target.subjectKey, objectLabel,
    scope: { kind: 'exact_object', label: objectLabel, context: '' }, proposedLevel: level,
    evidenceReviewMode: 'full_canonical', policyVersion: 'state-judgment-v1', previewStatus: level,
    previousMemoryId: current?.id, validFrom: current?.valid_from,
    rationale: 'The remaining qualified behavior supports this inferred level.',
    evidence: evidence.map(item => ({ ...item, direction: 'support' })),
    metrics: { ...metrics, evidenceProofVersion: 1 },
    metadata: { accumulatedPreference: true, observationIds: observationHashes.map(item => item.id),
      observationHashes, accumulationHash: accumulationHash(level, observationHashes) },
  }, { onStablePreferenceApplied: reconcilePreferenceEstablishedPromotion });
  return repository.getMemory(proposal.resultMemoryId);
}

export function recoverEndedPreferencePromotion(repository, target) {
  const world = memoryWorldScope(target);
  const ended = repository.database.prepare(`SELECT 1 FROM memory_state_promotion_proposals proposal
    JOIN memory_nodes source ON source.id=proposal.source_memory_id AND source.agent_id=proposal.agent_id
    WHERE proposal.agent_id=? AND proposal.subject_role=? AND proposal.subject_key=? AND proposal.canonical_key=?
      AND (json_type(proposal.metadata_json,'$.preferencePromotionApplication.ended')='text'
        OR json_type(proposal.metadata_json,'$.erasedPromotionWithdrawal')='object')
      AND memory_worlds_compatible(source.reality, source.world_id, source.world_frame, ?, ?, ?) LIMIT 1`)
    .get(target.agentId, target.subjectRole, target.subjectKey, target.canonicalKey, world.reality, world.worldId, world.worldFrame);
  if (ended && !currentEstablishedPreference(repository, target)) recoverPreferenceAfterPromotionLoss(repository, target);
}

export function retireErasedPreferencePromotions(repository, agentId, erasing) {
  if (!erasing.size) return [];
  const ids = JSON.stringify([...erasing]);
  const rows = repository.database.prepare(`SELECT id FROM memory_state_promotion_proposals
    WHERE agent_id=? AND (result_memory_id IN (SELECT value FROM json_each(?))
      OR source_memory_id IN (SELECT value FROM json_each(?)))
      AND json_type(metadata_json,'$.preferencePromotionApplication')='object'`).all(agentId, ids, ids);
  return rows.flatMap(({ id }) => {
    const proposal = repository.getStatePromotionProposal(agentId, id);
    const target = preferenceSlot(repository.getMemory(proposal.sourceMemoryId));
    if (promotionApplication(proposal).ended) return [target];
    const restored = retireAutomaticPromotion(repository, proposal, 'preference-source-erased', erasing);
    return restored ? [] : [target];
  });
}

export function retainErasedPromotionWithdrawals(repository, agentId, memoryIds, sourceIds) {
  const database = repository.database;
  const reviewed = database.prepare(`SELECT id FROM memory_state_promotion_proposals
    WHERE agent_id=? AND review_state IN ('dismissed','revoked')`).all(agentId);
  const write = database.prepare(`UPDATE memory_state_promotion_proposals SET title='', content='Withdrawal',
    result_memory_id=NULL, resolution_note='', revocation_note='', metadata_json=? WHERE agent_id=? AND id=?`);
  for (const { id } of reviewed) {
    const proposal = repository.getStatePromotionProposal(agentId, id);
    const evidence = promotionApplication(proposal)?.evidence || proposal.metadata.erasedPromotionWithdrawal?.evidence;
    if (!evidence?.length) continue;
    const surviving = evidence.filter(item => !memoryIds.has(item.memoryId) && item.sourceIds.every(id => !sourceIds.has(id)));
    if (!surviving.length || surviving.length === evidence.length
      && !memoryIds.has(proposal.sourceMemoryId) && !memoryIds.has(proposal.resultMemoryId)) continue;
    write.run(JSON.stringify({ erasedPromotionWithdrawal: { evidence: surviving.map(({ evidenceGroupId, sourceIds }) =>
      ({ evidenceGroupId, sourceIds })) } }), agentId, id);
  }
}

function hasPromotionConflict(repository, target, proof, versionIds) {
  if (proof.metrics.oppositionRatio > 0) return true;
  const reported = currentPreference(repository, target, 'reported');
  if (isCurrentDisputeAnchor(reported) || readReportedStateDraft(reported)?.preferenceClaim?.polarity === 'negative'
    || reported?.metadata?.preferenceStateLevel === 'explicit_rejection') return true;
  return Boolean(repository.database.prepare(`SELECT 1 FROM memory_edges WHERE agent_id=?
    AND from_memory_id IN (SELECT value FROM json_each(?)) AND relation='challenged_by' AND weight>0 LIMIT 1`)
    .get(target.agentId, JSON.stringify(versionIds)));
}

export function reconcilePreferenceEstablishedPromotion(repository, target, { allowCreate = true } = {}) {
  return repository.transaction(() => {
    const established = currentEstablishedPreference(repository, target);
    const active = established?.metadata?.statePromotionProposalId
      ? repository.getStatePromotionProposal(target.agentId, established.metadata.statePromotionProposalId) : null;
    const application = promotionApplication(active);
    if (established && (!application || application.ended || !ownsAutomaticVersion(active, established))) return null;
    if (!established && !allowCreate) return null;
    const source = established ? repository.getMemory(active.sourceMemoryId) : currentPreference(repository, target, 'inferred');
    if (!source || source.metadata?.preferenceStateLevel !== 'stable_preference'
      || source.metadata.preferenceScope?.kind === 'context_only') return null;
    const policy = application ? active.metadata.preferenceEstablishedPromotion.policy : DEFAULT_PREFERENCE_ESTABLISHED_POLICY;
    const proof = automaticPreferenceProof(repository, target);
    const blocked = failedPromotionMetrics(source, policy, proof.metrics).length
      || hasPromotionConflict(repository, target, proof, [source.id, established?.id].filter(Boolean));
    if (established) {
      if (blocked) {
        const restoredSource = retireAutomaticPromotion(repository, active, 'preference-evidence-changed')
          || recoverPreferenceAfterPromotionLoss(repository, target, proof);
        return { status: 'retired', restoredSource };
      }
      return application.proofHash === proof.hash ? { status: 'established', proposal: active, memory: established }
        : applyAutomaticPromotion(repository, active, source, proof, established);
    }
    if (blocked || source.status !== 'active' || evidenceWithdrawn(repository, target, proof)) return null;
    const preferenceProposal = repository.getPreferenceStateProposal(target.agentId, source.metadata.preferenceProposalId);
    if (preferenceProposal?.provenance !== 'preference-state-proposal-v1' || preferenceProposal.evidence_review_mode !== 'full_canonical'
      || appliedPreferenceStateMemory(repository, preferenceProposal)?.id !== source.id
      || !currentAccumulation(repository, source, preferenceProposal)
      || repository.listCurrentScopedExceptions({ agentId: target.agentId, rootMemoryId: source.id }).length) return null;
    const knownAt = [source.valid_from, proof.knownAt].filter(Boolean).sort().at(-1);
    const previous = repository.database.prepare(`SELECT id FROM memory_state_promotion_proposals
      WHERE agent_id=? AND source_memory_id=? AND json_type(metadata_json,'$.preferencePromotionApplication.ended')='text'
      ORDER BY rowid DESC LIMIT 1`).get(target.agentId, source.id);
    const proposal = recordPreferencePromotion(repository, { source, preferenceProposal, metrics: proof.metrics, policy,
      createdAt: new Date().toISOString(), knownAt,
      metadata: { automaticProofHash: proof.hash, ...(previous && { previousPromotionId: previous.id }) } });
    if (proposal.review_state !== 'pending' || promotionApplication(proposal)) return null;
    return applyAutomaticPromotion(repository, proposal, source, proof);
  });
}

export function reconcileAffectedPreferencePromotions(repository, agentId, targets) {
  if (!targets.length) return;
  const rows = repository.database.prepare(`SELECT id FROM memory_nodes WHERE agent_id=? AND state_family='preference'
    AND representation_layer='established' AND status='active'
    AND json_type(metadata_json,'$.automaticPreferencePromotionHash')='text'`).all(agentId);
  for (const { id } of rows) {
    const target = preferenceSlot(repository.getMemory(id));
    if (targets.some(item => item.subjectRole === target.subjectRole && item.subjectKey === target.subjectKey
      && item.canonicalKey === target.canonicalKey)) reconcilePreferenceEstablishedPromotion(repository, target, { allowCreate: false });
  }
}

export function resolveStatePromotionProposal(repository, {
  agentId,
  proposalId,
  action,
  resolvedBy = "human",
  note = "",
} = {}) {
  if (!repository) throw new Error("Resolving state promotion requires a repository.");
  const normalizedAgentId = clean(agentId);
  const proposal = repository.getStatePromotionProposal(normalizedAgentId, proposalId);
  if (!proposal) throw new Error("State promotion proposal does not exist for this Agent.");
  const application = promotionApplication(proposal);
  if (application) {
    return repository.transaction(() => {
      if (application.ended) throw new Error('State promotion has already retired from evidence changes.');
      if (action === 'dismiss' && proposal.review_state === 'pending') {
        const restoredSource = retireAutomaticPromotion(repository, proposal, 'promotion-dismissed');
        const record = repository.resolveStatePromotionProposalRecord({
          agentId: normalizedAgentId, proposalId: proposal.id, resolution: 'dismissed', resolvedBy, note,
        });
        const source = repository.getMemory(proposal.sourceMemoryId);
        return { status: 'dismissed', proposal: record, memory: null,
          restoredSource: restoredSource || (source && recoverPreferenceAfterPromotionLoss(repository, preferenceSlot(source))) };
      }
      const memory = appliedStatePromotionMemory(repository, proposal);
      if (action !== 'accept' || !memory) throw new Error('State promotion has no current owned result for this action.');
      const record = proposal.review_state === 'accepted' ? proposal : repository.resolveStatePromotionProposalRecord({
        agentId: normalizedAgentId, proposalId: proposal.id, resolution: 'accepted', resultMemoryId: memory.id, resolvedBy, note,
      });
      return { status: 'established', proposal: record, memory, source: repository.getMemory(proposal.sourceMemoryId) };
    });
  }
  if (proposal.review_state !== "pending") {
    throw new Error(`State promotion proposal is already ${proposal.review_state}.`);
  }
  if (action === "dismiss") {
    return repository.resolveStatePromotionProposalRecord({
      agentId: normalizedAgentId,
      proposalId: proposal.id,
      resolution: "dismissed",
      resolvedBy,
      note,
    });
  }
  if (action !== "accept") throw new Error("Unknown state promotion action.");
  return repository.transaction(() => {
    const { source } = preferencePromotionSource(repository, {
      agentId: normalizedAgentId,
      sourceMemoryId: proposal.sourceMemoryId,
    });
    const snapshot = sourceSnapshot(repository, source);
    if (snapshot.hash !== proposal.source_snapshot_hash) {
      throw new Error("State promotion source changed after review; review it again.");
    }
    const established = repository.getCurrentCanonicalMemory({
    ...memoryWorldScope(source),
      agentId: normalizedAgentId,
      subjectRole: proposal.subject_role,
      subjectKey: proposal.subject_key,
      canonicalKey: proposal.canonical_key,
      representationLayer: "established",
      stateFamily: proposal.state_family,
      stateScopeKey: proposal.state_scope_key,
    });
    if (established) throw new Error("State promotion target changed after proposal creation.");
    const result = writeEstablishedVersion(repository, proposal, source, snapshot);
    repository.closeCurrentMemoryState({
      agentId: normalizedAgentId,
      memoryId: source.id,
      validTo: proposal.valid_from,
    });
    const record = repository.resolveStatePromotionProposalRecord({
      agentId: normalizedAgentId,
      proposalId: proposal.id,
      resolution: "accepted",
      resultMemoryId: result.id,
      resolvedBy,
      note,
    });
    return {
      status: "established",
      proposal: record,
      memory: repository.getMemory(result.id),
      source: repository.getMemory(source.id),
    };
  });
}

export function revokeStatePromotionProposal(repository, {
  agentId,
  proposalId,
  revokedBy = "human",
  note,
} = {}) {
  if (!repository) throw new Error("Revoking state promotion requires a repository.");
  const normalizedAgentId = clean(agentId);
  const proposal = repository.getStatePromotionProposal(normalizedAgentId, proposalId);
  if (!proposal || proposal.review_state !== "accepted") {
    throw new Error("Only an accepted state promotion can be revoked.");
  }
  if (!clean(note)) throw new Error("Revoking a state promotion requires a reason.");
  return repository.transaction(() => {
    const application = promotionApplication(proposal);
    if (application) {
      if (application.ended) throw new Error('State promotion has already retired from evidence changes.');
      const restoredSource = retireAutomaticPromotion(repository, proposal, 'promotion-revoked');
      const record = repository.revokeStatePromotionProposalRecord({
        agentId: normalizedAgentId, proposalId: proposal.id, revokedBy, note,
      });
      const source = repository.getMemory(proposal.sourceMemoryId);
      return { status: 'revoked', proposal: record, memory: repository.getMemory(proposal.resultMemoryId),
        restoredSource: restoredSource || (source && recoverPreferenceAfterPromotionLoss(repository, preferenceSlot(source))) };
    }
    const result = repository.getMemory(proposal.resultMemoryId);
    const source = repository.getMemory(proposal.sourceMemoryId);
    const currentEstablished = result && repository.getCurrentCanonicalMemory({
    ...memoryWorldScope(result),
      agentId: normalizedAgentId,
      subjectRole: proposal.subject_role,
      subjectKey: proposal.subject_key,
      canonicalKey: proposal.canonical_key,
      representationLayer: "established",
      stateFamily: proposal.state_family,
      stateScopeKey: proposal.state_scope_key,
    });
    const currentInferred = repository.getCurrentCanonicalMemory({
    ...memoryWorldScope(source),
      agentId: normalizedAgentId,
      subjectRole: proposal.subject_role,
      subjectKey: proposal.subject_key,
      canonicalKey: proposal.canonical_key,
      representationLayer: "inferred",
      stateFamily: proposal.state_family,
      stateScopeKey: proposal.state_scope_key,
    });
    const edge = result && source && repository.findEdge({
      agentId: normalizedAgentId,
      fromMemoryId: result.id,
      toMemoryId: source.id,
      relation: "established_from",
    });
    if (!result || currentEstablished?.id !== result.id || currentInferred
      || !source || source.status !== "superseded"
      || source.valid_to !== result.valid_from || !edge
      || repository.listCurrentScopedExceptions({
        agentId: normalizedAgentId,
        rootMemoryId: result.id,
      }).length) {
      throw new Error("State promotion has later changes and cannot be revoked safely.");
    }
    const sourceDetail = repository.getMemoryDetail(normalizedAgentId, source.id);
    repository.closeCurrentMemoryState({
      agentId: normalizedAgentId,
      memoryId: result.id,
      validTo: new Date().toISOString(),
    });
    repository.updateMemoryStatus(result.id, "disputed");
    repository.upsertMemory({
      id: source.id,
      agentId: normalizedAgentId,
      kind: source.kind,
      layer: source.layer,
      title: source.title,
      content: source.content,
      subjectRole: source.subject_role,
      subjectKey: source.subject_key,
      canonicalKey: source.canonical_key,
      ...memoryWorldScope(source),
      evidenceMode: source.evidence_mode,
      representationLayer: source.representation_layer,
      stateFamily: source.state_family,
      statePhase: source.state_phase,
      stateScopeKey: source.state_scope_key,
      temporalState: "current",
      revisionAction: source.revision_action,
      eventDate: source.event_date,
      eventStart: source.event_start,
      eventEnd: source.event_end,
      knownAt: source.known_at,
      validFrom: source.valid_from,
      validTo: null,
      recordedAt: source.recorded_at,
      status: "active",
      confidence: source.confidence,
      importance: source.importance,
      perspective: source.perspective,
      actorRoles: sourceDetail.roles.map((role) => ({
        role: role.role,
        actorRole: role.actor_role,
        actorKey: role.actor_key,
        isPrimary: role.is_primary,
        confidence: role.confidence,
        provenance: role.provenance,
        metadata: role.metadata,
      })),
      metadata: source.metadata,
    });
    const record = repository.revokeStatePromotionProposalRecord({
      agentId: normalizedAgentId,
      proposalId: proposal.id,
      revokedBy,
      note,
    });
    return {
      status: "revoked",
      proposal: record,
      memory: repository.getMemory(result.id),
      restoredSource: repository.getMemory(source.id),
    };
  });
}
