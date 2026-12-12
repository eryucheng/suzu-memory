import { createHash } from 'node:crypto';
import { canonicalHash } from './canonical-hash.mjs';
import { executionEventSourceView } from './event-source-execution.mjs';
import { memoryWorldScope, memoryWorldsCompatible } from './ontology.mjs';
import { currentPreferenceBehavior } from './preference-behavior-proof.mjs';
import { appliedPreferenceStateMemory, preferenceEvidenceSnapshot } from './preference-state-model.mjs';
import { ROOT_STATE_SCOPE_KEY } from './state-scope.mjs';

export const DEFAULT_PREFERENCE_ESTABLISHED_POLICY = Object.freeze({
  version: 'behavioral-preference-established-v1',
  minimumConfidence: 0.6,
  minimumStableSupportScore: 0,
  minimumIndependentSupport: 4,
  minimumDistinctDays: 3,
  minimumDistinctContexts: 3,
  minimumChoiceEvidence: 2,
  maximumOppositionRatio: 0,
});

export const PREFERENCE_ESTABLISHED_PROMOTION_POLICY_FIELDS = Object.freeze([
  'version',
  'minimumConfidence',
  'minimumStableSupportScore',
  'minimumIndependentSupport',
  'minimumDistinctDays',
  'minimumDistinctContexts',
  'minimumChoiceEvidence',
  'maximumOppositionRatio',
]);

export function clean(value) {
  return String(value ?? '').trim();
}

export const accumulationHash = (level, refs) => createHash('sha256').update(JSON.stringify([level, refs])).digest('hex');

function integer(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw new Error(`${name} must be a non-negative integer.`);
  return number;
}

function ratio(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1) throw new Error(`${name} must be between 0 and 1.`);
  return number;
}

export function normalizePreferenceEstablishedPolicy(policy) {
  const value = policy && typeof policy === 'object' && !Array.isArray(policy) ? policy : {};
  const normalized = {
    version: clean(value.version),
    minimumConfidence: ratio(value.minimumConfidence, 'minimumConfidence'),
    minimumStableSupportScore: Number(value.minimumStableSupportScore),
    minimumIndependentSupport: integer(value.minimumIndependentSupport, 'minimumIndependentSupport'),
    minimumDistinctDays: integer(value.minimumDistinctDays, 'minimumDistinctDays'),
    minimumDistinctContexts: integer(value.minimumDistinctContexts, 'minimumDistinctContexts'),
    minimumChoiceEvidence: integer(value.minimumChoiceEvidence, 'minimumChoiceEvidence'),
    maximumOppositionRatio: ratio(value.maximumOppositionRatio, 'maximumOppositionRatio'),
  };
  if (!normalized.version || !Number.isFinite(normalized.minimumStableSupportScore) || normalized.minimumStableSupportScore < 0) {
    throw new Error('Established preference promotion requires an explicit versioned policy.');
  }
  return normalized;
}

export function failedPromotionMetrics(source, policy, metrics) {
  return [
    [Number(source.confidence) >= policy.minimumConfidence, 'confidence'],
    [Number(metrics.independentSupport || 0) >= policy.minimumIndependentSupport, 'independent support'],
    [Number(metrics.distinctSupportDays || 0) >= policy.minimumDistinctDays, 'distinct days'],
    [Number(metrics.distinctSupportContexts || 0) >= policy.minimumDistinctContexts, 'distinct contexts'],
    [Number(metrics.choiceEvidenceCount || 0) >= policy.minimumChoiceEvidence, 'choice evidence'],
    ...(metrics.evidenceProofVersion === 1 ? [] : [
      [Number(metrics.supportScore || 0) >= policy.minimumStableSupportScore, 'support score'],
      [Number(metrics.oppositionRatio || 0) <= policy.maximumOppositionRatio, 'opposition ratio'],
    ]),
  ].filter(([passed]) => !passed).map(([, label]) => label);
}

export function assertPreferencePromotionMetrics(source, policy) {
  const metrics = source.metadata?.preferenceMetrics || {};
  const failed = failedPromotionMetrics(source, policy, metrics);
  if (failed.length) throw new Error(`Preference is not eligible for established promotion: ${failed.join(', ')}.`);
  return metrics;
}

function assertCanonicalReviewStillCurrent(repository, source, canonicalReview) {
  const observationSnapshots = Array.isArray(canonicalReview?.observationSnapshots)
    ? canonicalReview.observationSnapshots : [];
  if (!observationSnapshots.length) {
    throw new Error('Established promotion requires a complete canonical review snapshot.');
  }
  const observations = repository.listStateEvidenceObservations(source.agent_id, {
    world: source, stateFamily: 'preference', subjectRole: source.subject_role,
    subjectKey: source.subject_key, canonicalKey: source.canonical_key, lifecycles: ['current'], limit: 1000,
  });
  const expectedIds = observationSnapshots.map(item => clean(item?.id)).sort();
  const currentIds = observations.map(item => item.id).sort();
  if (!expectedIds.length || JSON.stringify(expectedIds) !== JSON.stringify(currentIds)) {
    throw new Error('Preference evidence changed after inferred-state review; review it again.');
  }
  const currentById = new Map(observations.map(item => [item.id, item]));
  if (observationSnapshots.some(item => currentById.get(clean(item?.id))?.observation_hash !== clean(item?.hash))) {
    throw new Error('Preference evidence classification changed after inferred-state review.');
  }
}

export function currentAccumulation(repository, source, proposal) {
  const { observationHashes: refs, accumulationHash: proofHash, accumulatedPreference } = proposal.metadata;
  if (!accumulatedPreference || proposal.metrics?.evidenceProofVersion !== 1 || !refs?.length
    || refs.length !== proposal.evidence.length || proofHash !== source.metadata?.accumulationHash
    || canonicalHash(refs) !== canonicalHash(source.metadata?.observationHashes ?? [])
    || proofHash !== accumulationHash(proposal.proposed_level, refs)) return false;
  const sourceView = executionEventSourceView(repository, source.agent_id);
  const observations = new Map(refs.map(({ id, hash }) => {
    const row = repository.getStateEvidenceObservation(source.agent_id, id);
    if (row?.observation_hash !== hash || !currentPreferenceBehavior(repository, row, sourceView)
      || row.subject_role !== source.subject_role || row.subject_key !== source.subject_key || row.canonical_key !== source.canonical_key
      || !memoryWorldsCompatible(source, row.world, { allowRealSpaces: true })) return [id, null];
    return [id, row];
  }));
  return proposal.evidence.every(item => {
    const row = observations.get(item.label?.observationId);
    return row?.memory_id === item.memoryId && row.effective_direction === item.direction
      && canonicalHash([...row.sourceIds].sort()) === canonicalHash([...item.sourceIds].sort())
      && preferenceEvidenceSnapshot(repository.getMemoryDetail(source.agent_id, item.memoryId), item) === item.evidenceSnapshotHash;
  });
}

export function preferencePromotionSource(repository, { agentId, sourceMemoryId }) {
  const source = repository.getMemory(clean(sourceMemoryId));
  if (!source || source.agent_id !== clean(agentId) || source.status !== 'active'
    || source.representation_layer !== 'inferred' || source.state_family !== 'preference'
    || source.state_scope_key !== ROOT_STATE_SCOPE_KEY
    || source.metadata?.preferenceStateLevel !== 'stable_preference') {
    throw new Error('Established preference promotion requires the active inferred stable preference root.');
  }
  const current = repository.getCurrentCanonicalMemory({
    ...memoryWorldScope(source), agentId: source.agent_id, subjectRole: source.subject_role,
    subjectKey: source.subject_key, canonicalKey: source.canonical_key,
    representationLayer: 'inferred', stateFamily: 'preference', stateScopeKey: ROOT_STATE_SCOPE_KEY,
  });
  if (current?.id !== source.id) {
    throw new Error('Established preference promotion source is not the current inferred state.');
  }
  const preferenceProposal = repository.getPreferenceStateProposal(source.agent_id, source.metadata?.preferenceProposalId);
  const canonicalReview = source.metadata?.canonicalReview;
  if (!preferenceProposal || appliedPreferenceStateMemory(repository, preferenceProposal)?.id !== source.id
    || preferenceProposal.evidence_review_mode !== 'full_canonical'
    || preferenceProposal.representation_layer !== 'inferred') {
    throw new Error('Established preference promotion requires an applied full canonical inferred proposal.');
  }
  if (preferenceProposal.provenance === 'preference-state-proposal-v1') {
    if (!currentAccumulation(repository, source, preferenceProposal)) {
      throw new Error('Preference evidence changed after inferred-state review; review it again.');
    }
  } else {
    if (preferenceProposal.provenance !== 'approved-canonical-preference-review-v1'
      || canonicalReview?.establishedPromotionAllowed !== false) {
      throw new Error('Established preference promotion requires an applied full canonical inferred proposal.');
    }
    assertCanonicalReviewStillCurrent(repository, source, canonicalReview);
  }
  if (repository.listCurrentScopedExceptions({ agentId: source.agent_id, rootMemoryId: source.id }).length) {
    throw new Error('Established preference promotion requires scoped exceptions to be reattached first.');
  }
  return { source, preferenceProposal, canonicalReview };
}

export function sourceSnapshot(repository, source) {
  const detail = repository.getMemoryDetail(source.agent_id, source.id);
  const evidenceEdges = detail.edges.filter(edge => (
    edge.from_memory_id === source.id && ['supported_by', 'challenged_by'].includes(edge.relation)
  )).map(edge => ({
    id: edge.id, toMemoryId: edge.to_memory_id, relation: edge.relation, direction: edge.direction,
    weight: Number(edge.weight), confidence: Number(edge.confidence), provenance: edge.provenance, metadata: edge.metadata,
  })).sort((left, right) => left.id.localeCompare(right.id));
  if (!evidenceEdges.some(edge => edge.relation === 'supported_by')) {
    throw new Error('Established preference promotion requires auditable support edges.');
  }
  const targetMemories = evidenceEdges.map(edge => {
    const memory = repository.getMemory(edge.toMemoryId);
    if (!memory || memory.agent_id !== source.agent_id || memory.status === 'deleted') {
      throw new Error('Established preference promotion evidence memory is unavailable.');
    }
    return {
      id: memory.id, content: memory.content, subjectRole: memory.subject_role, subjectKey: memory.subject_key,
      knownAt: memory.known_at, eventStart: memory.event_start, status: memory.status,
    };
  }).sort((left, right) => left.id.localeCompare(right.id));
  return {
    hash: canonicalHash({
      source: {
        id: source.id, content: source.content, subjectRole: source.subject_role, subjectKey: source.subject_key,
        canonicalKey: source.canonical_key, representationLayer: source.representation_layer,
        stateFamily: source.state_family, stateScopeKey: source.state_scope_key, status: source.status,
        validFrom: source.valid_from, validTo: source.valid_to, confidence: Number(source.confidence), metadata: source.metadata,
      },
      sources: detail.sources.map(item => ({
        id: item.id, content: item.content, occurredAt: item.occurred_at, knownAt: item.known_at,
        speaker: item.speaker, authority: item.authority,
        sourceTrust: Number(item.source_trust), evidenceStrength: Number(item.evidence_strength),
      })).sort((left, right) => left.id.localeCompare(right.id)),
      evidenceEdges,
      targetMemories,
    }),
    detail,
    evidenceEdges,
  };
}

export function preferencePromotionSourceSnapshotHash(repository, source) {
  return sourceSnapshot(repository, source).hash;
}

export function recordPreferencePromotion(repository, { source, preferenceProposal, canonicalReview, metrics,
  policy, createdAt, knownAt = new Date(createdAt).toISOString(), metadata }) {
  const snapshot = sourceSnapshot(repository, source);
  const timestamp = new Date(createdAt).toISOString();
  const candidate = {
    agentId: source.agent_id, stateFamily: 'preference', subjectRole: source.subject_role,
    subjectKey: source.subject_key, canonicalKey: source.canonical_key, stateScopeKey: source.state_scope_key,
    sourceMemoryId: source.id, proposedKind: 'preference', title: source.title, content: source.content,
    confidence: Number(source.confidence), knownAt, validFrom: knownAt, policyVersion: policy.version,
    sourceSnapshotHash: snapshot.hash,
    metadata: {
      ...metadata,
      preferenceEstablishedPromotion: {
        policy, metrics, sourcePreferenceProposalId: preferenceProposal.id,
        ...(canonicalReview && { canonicalReviewHash: canonicalReview.reviewHash, canonicalReviewBatchId: canonicalReview.batchId }),
      },
    },
  };
  const proposalHash = canonicalHash(candidate);
  const id = `state-promotion-${createHash('sha256').update(`${source.agent_id}\u001f${proposalHash}`).digest('hex').slice(0, 24)}`;
  return repository.recordStatePromotionProposal({ ...candidate, id, proposalHash, createdAt: timestamp });
}

function copyPromotionEvidence(repository, proposal, snapshot, result) {
  for (const linked of snapshot.detail.sources) {
    repository.linkSource(result.id, linked.id, 'established_evidence', {
      authority: linked.authority, sourceTrust: linked.source_trust, evidenceStrength: linked.evidence_strength,
      provenance: 'accepted-state-promotion-v1', metadata: { statePromotionProposalId: proposal.id },
    });
  }
  for (const edge of snapshot.evidenceEdges) {
    repository.upsertEdge({
      agentId: proposal.agent_id, fromMemoryId: result.id, toMemoryId: edge.toMemoryId,
      relation: edge.relation, direction: edge.direction, weight: edge.weight, confidence: edge.confidence,
      provenance: 'accepted-state-promotion-v1',
      metadata: { ...edge.metadata, statePromotionProposalId: proposal.id, inheritedFromEdgeId: edge.id },
    });
  }
}

function linkAutomaticProof(repository, proposal, result, proof) {
  const linkedIds = new Set();
  for (const item of proof.evidence) {
    const selected = new Set(item.sourceIds);
    for (const source of repository.listMemorySources(item.memoryId)) {
      if (!selected.has(source.id) || linkedIds.has(source.id)) continue;
      repository.linkSource(result.id, source.id, 'established_evidence', {
        authority: source.authority, sourceTrust: source.source_trust, evidenceStrength: source.evidence_strength,
        provenance: 'automatic-state-promotion-v1', metadata: { statePromotionProposalId: proposal.id },
      });
      linkedIds.add(source.id);
    }
    repository.upsertEdge({
      agentId: proposal.agent_id, fromMemoryId: result.id, toMemoryId: item.memoryId,
      relation: 'supported_by', direction: 'directed', weight: 1, confidence: item.confidence,
      provenance: 'automatic-state-promotion-v1', metadata: { statePromotionProposalId: proposal.id },
    });
  }
}

export function writeEstablishedVersion(repository, proposal, source, snapshot, {
  proof = null, versionKey = proposal.id, knownAt = proposal.known_at, validFrom = proposal.valid_from,
} = {}) {
  const provenance = proof ? 'automatic-state-promotion-v1' : 'accepted-state-promotion-v1';
  const { reportedStateTransitionId, ...metadata } = source.metadata;
  const memoryId = `established-state-${createHash('sha256').update(`${proposal.agent_id}\u001f${versionKey}`).digest('hex').slice(0, 24)}`;
  const result = repository.upsertMemory({
    id: memoryId, agentId: proposal.agent_id, kind: proposal.proposed_kind, layer: 'semantic',
    title: proposal.title, content: proposal.content, subjectRole: proposal.subject_role,
    subjectKey: proposal.subject_key, canonicalKey: proposal.canonical_key, ...memoryWorldScope(source),
    evidenceMode: 'inferred', representationLayer: 'established', stateFamily: proposal.state_family,
    statePhase: source.state_phase, stateScopeKey: proposal.state_scope_key, temporalState: 'current',
    revisionAction: 'update', knownAt, validFrom, status: 'active', confidence: proposal.confidence,
    importance: source.importance, perspective: source.perspective,
    actorRoles: snapshot.detail.roles.map(role => ({
      role: role.role, actorRole: role.actor_role, actorKey: role.actor_key, isPrimary: role.is_primary,
      confidence: role.confidence, provenance, metadata: role.metadata,
    })),
    metadata: {
      ...metadata, statePromotionProposalId: proposal.id, establishedFromMemoryId: source.id,
      establishedPolicyVersion: proposal.policy_version,
      ...(proof && { automaticPreferencePromotionHash: proof.hash, preferenceMetrics: proof.metrics }),
    },
  });
  if (proof) linkAutomaticProof(repository, proposal, result, proof);
  else copyPromotionEvidence(repository, proposal, snapshot, result);
  repository.upsertEdge({
    agentId: proposal.agent_id, fromMemoryId: result.id, toMemoryId: source.id,
    relation: 'established_from', direction: 'directed', weight: 1, confidence: proposal.confidence,
    provenance, metadata: { statePromotionProposalId: proposal.id },
  });
  return result;
}
