import {
  PREFERENCE_STATE_LEVELS,
  PreferenceStateValidationError,
  appliedPreferenceStateMemory,
  applyPreferenceState,
  currentEstablishedPreference,
  preferenceEvidenceSnapshot,
  preferenceInferenceWasWithdrawn,
  preferenceProposalWorld,
  preferenceVersion,
  proposePreferenceStateCore,
  provisionalPreferenceId,
  undoPreferenceState,
} from './preference-state-model.mjs';
import {
  reconcilePreferenceEstablishedPromotion,
  reconcileAffectedPreferencePromotions,
} from './state-promotion-policy.mjs';

export {
  PREFERENCE_STATE_LEVELS,
  PreferenceStateValidationError,
  appliedPreferenceStateMemory,
  preferenceEvidenceSnapshot,
  preferenceProposalWorld,
  preferenceInferenceWasWithdrawn,
  preferenceVersion,
};

function clean(value) {
  return String(value ?? "").trim();
}

export function proposePreferenceState(repository, input = {}) {
  return proposePreferenceStateCore(repository, input, {
    onStablePreferenceApplied: reconcilePreferenceEstablishedPromotion,
  });
}

export function materializePreferenceStateProposal(repository, { agentId, proposalId } = {}) {
  const proposal = repository.getPreferenceStateProposal(clean(agentId), proposalId);
  if (!proposal) throw new Error('Preference state proposal does not exist for this Agent.');
  if (proposal.representation_layer !== 'inferred') throw new Error('Preference materialization requires an inferred proposal.');
  return repository.transaction(() => {
    const result = applyPreferenceState(repository, proposal, {
      onStablePreferenceApplied: reconcilePreferenceEstablishedPromotion,
    });
    return { ...result, status: ['existing', 'skipped'].includes(result.status) ? result.status : 'created' };
  });
}

export function invalidatePreferenceStateEvidence(repository, { agentId, memoryIds = [], observationIds = [], proposalIds = [] }) {
  if (!memoryIds.length && !observationIds.length && !proposalIds.length) return;
  const affected = repository.database.prepare(`SELECT proposal.id FROM memory_preference_state_proposals proposal
    WHERE proposal.agent_id=? AND proposal.review_state IN ('pending','accepted') AND proposal.result_memory_id IS NOT NULL
      AND (EXISTS (SELECT 1 FROM memory_preference_proposal_evidence evidence WHERE evidence.proposal_id=proposal.id
        AND evidence.memory_id IN (SELECT value FROM json_each(?)))
      OR EXISTS (SELECT 1 FROM json_each(proposal.metadata_json, '$.observationHashes') ref
        WHERE json_extract(ref.value, '$.id') IN (SELECT value FROM json_each(?)))
      OR EXISTS (SELECT 1 FROM json_each(proposal.metadata_json, '$.canonicalReview.observationSnapshots') ref
        WHERE json_extract(ref.value, '$.id') IN (SELECT value FROM json_each(?)))
      OR proposal.id IN (SELECT value FROM json_each(?)))
    ORDER BY proposal.created_at DESC, proposal.id DESC`)
    .all(agentId, JSON.stringify(memoryIds), JSON.stringify(observationIds), JSON.stringify(observationIds), JSON.stringify(proposalIds))
    .map(({ id }) => repository.getPreferenceStateProposal(agentId, id));
  const erasing = new Set(affected.filter(proposal => proposal.metadata?.preferenceApplication?.version
    || repository.getMemory(proposal.resultMemoryId)?.metadata?.preferenceProposalId === proposal.id).map(proposal => proposal.resultMemoryId));
  for (const proposal of affected) {
    const memory = appliedPreferenceStateMemory(repository, proposal);
    repository.database.prepare(`UPDATE memory_preference_state_proposals SET result_memory_id=NULL,
      metadata_json=json_set(metadata_json, '$.preferenceApplication.invalidated', json('true')), updated_at=?
      WHERE agent_id=? AND id=?`).run(new Date().toISOString(), agentId, proposal.id);
    undoPreferenceState(repository, proposal, memory, erasing);
  }
  const observedMemoryIds = observationIds.map(id => repository.getStateEvidenceObservation(agentId, id)?.memory_id).filter(Boolean);
  const targets = repository.getInferredPreferenceTargets({ agentId, memoryIds: [...memoryIds, ...observedMemoryIds] });
  reconcileAffectedPreferencePromotions(repository, agentId, targets);
}

export function resolvePreferenceStateProposal(repository, { agentId, proposalId, action, resolvedBy = 'human', note = '' } = {}) {
  if (!repository) throw new Error('Resolving a preference state proposal requires a repository.');
  if (!['accept', 'dismiss'].includes(action)) throw new Error('Unknown preference state proposal action.');
  return repository.transaction(() => {
    let proposal = repository.getPreferenceStateProposal(clean(agentId), proposalId);
    if (!proposal) throw new Error('Preference state proposal does not exist for this Agent.');
    const applied = appliedPreferenceStateMemory(repository, proposal);
    if (proposal.review_state !== 'pending' && !(action === 'dismiss' && proposal.review_state === 'accepted' && applied)) {
      throw new Error('Preference state proposal is already ' + proposal.review_state + '.');
    }
    if (action === 'dismiss') {
      const resolved = repository.resolvePreferenceStateProposal({ agentId, proposalId, resolution: 'dismissed', resolvedBy, note });
      const restored = undoPreferenceState(repository, proposal, applied);
      const preview = repository.getMemory(provisionalPreferenceId(proposal));
      if (preview && preview.id !== applied?.id && preview.status !== 'deleted') repository.setMemoryDeleted({
        agentId, memoryId: preview.id, actor: resolvedBy, reason: 'Preference state withdrawn.',
      });
      return { status: 'dismissed', proposal: resolved, memory: null, restored,
        previous: proposal.previousMemoryId ? repository.getMemory(proposal.previousMemoryId) : null };
    }
    const result = applied ? { memory: applied } : applyPreferenceState(repository, proposal, {
      onStablePreferenceApplied: reconcilePreferenceEstablishedPromotion,
    });
    if (!result.memory) throw new Error('Preference state has no valid result to confirm.');
    proposal = repository.resolvePreferenceStateProposal({ agentId, proposalId, resolution: 'accepted',
      resultMemoryId: result.memory.id, resolvedBy, note });
    return { status: proposal.transition === 'challenge' ? 'challenge-accepted'
      : proposal.transition === 'reinforce' ? 'reinforced' : proposal.transition,
      proposal, memory: result.memory, previous: proposal.previousMemoryId ? repository.getMemory(proposal.previousMemoryId) : null };
  });
}

// Recover the recorded conclusion whose evidence still matches. Model
// interpretation remains in the original analysis, separate from startup.
export function recoverPreferenceStateProposal(repository, proposal) {
  if (!proposal || proposal.review_state === 'dismissed' || proposal.representation_layer !== 'inferred') return null;
  const { agent_id: agentId, id: proposalId } = proposal;
  const valid = proposal.evidence.every(item => {
    const detail = repository.getMemoryDetail(agentId, item.memoryId);
    if (!detail || detail.memory.status !== 'active') return false;
    try { return preferenceEvidenceSnapshot(detail, item) === item.evidenceSnapshotHash; }
    catch (error) { if (error instanceof PreferenceStateValidationError) return false; throw error; }
  }) && (proposal.metadata.observationHashes || []).every(({ id, hash }) => {
    const item = repository.getStateEvidenceObservation(agentId, id);
    return item?.lifecycle === 'current' && item.observation_hash === hash;
  });
  if (!valid) {
    if (proposal.resultMemoryId) invalidatePreferenceStateEvidence(repository, { agentId, proposalIds: [proposalId] });
    return null;
  }
  if (appliedPreferenceStateMemory(repository, proposal)?.status === 'active') return null;
  const world = preferenceProposalWorld(repository, proposal);
  if (proposal.metadata?.accumulatedPreference && currentEstablishedPreference(repository, {
    ...world, agentId, subjectRole: proposal.subject_role, subjectKey: proposal.subject_key,
    canonicalKey: proposal.canonical_key,
  })) return null;
  const current = repository.getCurrentCanonicalMemory({ ...world, agentId,
    stateFamily: 'preference', subjectRole: proposal.subject_role, subjectKey: proposal.subject_key,
    canonicalKey: proposal.canonical_key, representationLayer: 'inferred', stateScopeKey: proposal.state_scope_key });
  if (current && current.id !== proposal.resultMemoryId && current.id !== proposal.previousMemoryId) return null;
  return repository.transaction(() => applyPreferenceState(repository, proposal, {
    recompute: true,
    onStablePreferenceApplied: reconcilePreferenceEstablishedPromotion,
  }));
}
