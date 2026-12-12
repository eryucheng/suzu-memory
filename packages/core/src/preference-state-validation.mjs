import { memoryWorldScope, commonMemoryWorld, memoryWorldsCompatible } from './ontology.mjs';
import { isDeepStrictEqual } from 'node:util';
import { memoryTextLanguage } from './text-language.mjs';
import { canonicalHash } from "./canonical-hash.mjs";
import { readStateAnalysisSemanticMemory } from './reported-state-evidence-review.mjs';
import { ROOT_STATE_SCOPE_KEY } from "./state-scope.mjs";

export const LEVELS = Object.freeze([
  "situational_tolerance",
  "selection_tendency",
  "stable_preference",
  "direct_preference",
  "explicit_rejection",
  "no_conclusion",
]);

export const PREFERENCE_STATE_LEVELS = LEVELS;

const POSITIVE_LEVEL_RANK = Object.freeze({
  no_conclusion: 0,
  situational_tolerance: 1,
  selection_tendency: 2,
  stable_preference: 3,
  direct_preference: 4,
});

export const DIRECT_LEVELS = new Set(["direct_preference", "explicit_rejection"]);
const CHALLENGE_PREVIEWS = new Set([
  "conflicting-evidence",
  "state-change-review-required",
]);
const SUPPORT_SIGNALS = new Set([
  "explicit_preference",
  "active_choice",
  "repeated_behavior",
  "active_sharing",
  "voluntary_acceptance",
]);
const OPPOSITION_SIGNALS = new Set(["explicit_rejection", "counter_behavior"]);

export class PreferenceStateValidationError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'PreferenceStateValidationError';
    this.code = 'MEMORY_PREFERENCE_STATE_VALIDATION_FAILED';
  }
}

export function clean(value) {
  return String(value ?? "").trim();
}

export function bounded(value, fallback = 0.5) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, number));
}

export function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function cleanStringList(values) {
  return [...new Set(
    (Array.isArray(values) ? values : []).map(clean).filter(Boolean),
  )];
}

function validTimestamp(value) {
  return Number.isFinite(Date.parse(clean(value)));
}

export function latestTimestamp(values, fallback = new Date().toISOString()) {
  const timestamps = values.map(clean).filter(validTimestamp).map((value) => new Date(value).toISOString());
  return timestamps.sort().at(-1) || fallback;
}

export function stateKind(level) {
  return DIRECT_LEVELS.has(level) ? "preference" : "derived_hypothesis";
}

export function representationLayerForLevel(level) {
  return DIRECT_LEVELS.has(level) ? "reported" : "inferred";
}

export function inferredLevel(memory) {
  const stored = clean(memory?.metadata?.preferenceStateLevel);
  if (LEVELS.includes(stored)) return stored;
  if (memory?.kind === "preference") {
    return memory.evidence_mode === "explicit" ? "direct_preference" : "stable_preference";
  }
  return "";
}

function directionForEvidence(item) {
  if (clean(item?.ignoredReason)) return "neutral";
  const explicit = clean(item?.direction);
  if (["support", "opposition", "neutral"].includes(explicit)) return explicit;
  const signal = clean(item?.signal);
  if (SUPPORT_SIGNALS.has(signal)) return "support";
  if (OPPOSITION_SIGNALS.has(signal)) return "opposition";
  return "neutral";
}

function currentPreference(repository, target, representationLayer) {
  return repository.getCurrentCanonicalMemory({ ...target, stateFamily: 'preference',
    stateScopeKey: ROOT_STATE_SCOPE_KEY, representationLayer, includeDisputed: true });
}

export function currentEstablishedPreference(repository, target) {
  return currentPreference(repository, target, 'established');
}

export function preferenceEvidenceSnapshot(detail, { memoryId, sourceIds }) {
  if (!detail?.memory) throw new PreferenceStateValidationError(`Preference proposal evidence ${memoryId} is unavailable.`);
  const sources = new Map(detail.sources.map((source) => [source.id, source]));
  if (sourceIds.some((sourceId) => !sources.has(sourceId))) {
    throw new PreferenceStateValidationError(`Preference proposal evidence ${memoryId} references an unrelated source.`);
  }
  const memory = detail.memory;
  return canonicalHash({
    memory: {
      id: memory.id,
      agentId: memory.agent_id,
      kind: memory.kind,
      content: memory.content,
      subjectRole: memory.subject_role,
      subjectKey: memory.subject_key,
      canonicalKey: memory.canonical_key,
      reality: memory.reality,
      evidenceMode: memory.evidence_mode,
      representationLayer: memory.representation_layer,
      stateFamily: memory.state_family,
      temporalState: memory.temporal_state,
      eventStart: memory.event_start,
      eventEnd: memory.event_end,
      knownAt: memory.known_at,
      validFrom: memory.valid_from,
      validTo: memory.valid_to,
      status: memory.status,
    },
    roles: detail.roles.map((role) => ({
      role: role.role,
      actorRole: role.actor_role,
      actorKey: role.actor_key,
      isPrimary: role.is_primary,
    })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    sources: sourceIds.map((sourceId) => {
      const source = sources.get(sourceId);
      return {
        id: source.id,
        sourceKind: source.source_kind,
        externalId: source.external_id,
        occurredAt: source.occurred_at,
        knownAt: source.known_at,
        speaker: source.speaker,
        content: source.content,
        authority: source.authority,
        sourceTrust: source.source_trust,
        evidenceStrength: source.evidence_strength,
      };
    }).sort((left, right) => left.id.localeCompare(right.id)),
  });
}

export function normalizeEvidence(repository, { agentId, subjectRole, subjectKey, canonicalKey, evidence, observationHashes }) {
  const seen = new Set();
  return (Array.isArray(evidence) ? evidence : []).map((item, index) => {
    const memoryId = clean(item?.memoryId ?? item?.memory_id);
    const memory = repository.getMemory(memoryId);
    if (!memoryId || !memory || memory.agent_id !== agentId || memory.status === "deleted") {
      throw new PreferenceStateValidationError(`Preference proposal evidence ${index} must exist for the same Agent.`);
    }
    if (seen.has(memoryId)) {
      throw new PreferenceStateValidationError(`Preference proposal evidence repeats memoryId: ${memoryId}`);
    }
    seen.add(memoryId);
    const evidenceGroupId = clean(item?.evidenceGroupId ?? item?.evidence_group_id);
    const signal = clean(item?.signal);
    const sourceIds = cleanStringList(item?.sourceIds ?? item?.source_ids).sort();
    if (!evidenceGroupId || !signal || !sourceIds.length) {
      throw new PreferenceStateValidationError(`Preference proposal evidence ${memoryId} requires a group, signal, and direct sources.`);
    }
    const direction = directionForEvidence(item);
    const confidence = bounded(item?.confidence, 0.5);
    if (memory.subject_role !== subjectRole || memory.subject_key !== subjectKey) {
      // Raw speech retains its speaker. A qualified observation can establish
      // a different holder for the accumulated behavior and its exact sources.
      const observationId = clean(item?.observationId);
      const expectedHash = observationHashes?.get(observationId);
      const observation = expectedHash ? repository.getStateEvidenceObservation(agentId, observationId) : null;
      if (memory.status !== "active" || !observation || observation.observation_hash !== expectedHash
        || observation.lifecycle !== "current" || observation.qualification !== "qualified"
        || observation.state_family !== "preference" || observation.scope?.currentRepresentationLayer !== "inferred"
        || observation.subject_role !== subjectRole || observation.subject_key !== subjectKey
        || observation.canonical_key !== canonicalKey || observation.memory_id !== memoryId
        || signal.startsWith("explicit_") || observation.signal !== signal
        || observation.effective_direction !== direction || observation.confidence !== confidence
        || observation.sourceIds.length !== sourceIds.length
        || observation.sourceIds.some(sourceId => !sourceIds.includes(sourceId))) {
        throw new PreferenceStateValidationError(`Preference proposal evidence ${memoryId} belongs to a different subject.`);
      }
    }
    const detail = repository.getMemoryDetail(agentId, memoryId);
    const evidenceSnapshotHash = preferenceEvidenceSnapshot(detail, {
      memoryId,
      sourceIds,
    });
    return {
      memoryId,
      evidenceGroupId,
      contextId: clean(item?.contextId ?? item?.context_id),
      signal,
      direction,
      confidence,
      sourceIds,
      evidenceSnapshotHash,
      language: memoryTextLanguage(detail.sources.filter(source => sourceIds.includes(source.id))),
      knownAt: memory.known_at || memory.event_start || memory.recorded_at,
      label: { ...object(item) },
    };
  });
}

export function transitionFor({ currentLevel, proposedLevel, previewStatus, evidenceReviewMode, scopeChange }) {
  if (!currentLevel) return "create";
  if (proposedLevel === "no_conclusion" && evidenceReviewMode === "full_canonical") return "downgrade";
  if (CHALLENGE_PREVIEWS.has(previewStatus)) return "challenge";
  if (previewStatus === "behavioral-opposition" && evidenceReviewMode !== "full_canonical") {
    return "challenge";
  }
  if (DIRECT_LEVELS.has(proposedLevel)) {
    return proposedLevel === currentLevel ? "reinforce" : "replace_explicit";
  }
  if (DIRECT_LEVELS.has(currentLevel)) return "challenge";
  if (proposedLevel === currentLevel) {
    if (scopeChange === "narrower") {
      return evidenceReviewMode === "full_canonical" ? "narrow_scope" : "challenge";
    }
    return "reinforce";
  }
  const currentRank = POSITIVE_LEVEL_RANK[currentLevel];
  const proposedRank = POSITIVE_LEVEL_RANK[proposedLevel];
  if (!Number.isFinite(currentRank) || !Number.isFinite(proposedRank)) return "challenge";
  if (proposedRank > currentRank) return "promote";
  return evidenceReviewMode === "full_canonical" ? "downgrade" : "challenge";
}

export function formatState({ level, subjectLabel, objectLabel, scopeLabel, language }) {
  const holder = clean(subjectLabel);
  const target = clean(objectLabel);
  if (language === 'en') {
    const scope = clean(scopeLabel) ? ` in ${clean(scopeLabel)}` : '';
    const content = {
      situational_tolerance: `${holder} accepts ${target}${scope}, but the evidence does not show a preference.`,
      selection_tendency: `${holder} tends to choose ${target}${scope}.`,
      stable_preference: `${holder} shows a stable preference for ${target}${scope}.`,
      direct_preference: `${holder} explicitly likes ${target}${scope}.`,
      explicit_rejection: `${holder} explicitly dislikes ${target}${scope}.`,
      no_conclusion: `There is insufficient evidence to tell whether ${holder} prefers ${target}${scope}.`,
    };
    return { title: `${holder}'s preference for ${target}`, content: content[level] };
  }
  const scope = clean(scopeLabel) ? `在${clean(scopeLabel)}中` : "";
  const title = `${holder}对${target}的偏好认识`;
  const contentByLevel = {
    situational_tolerance: `${holder}${scope}对${target}表现为可以接受，但现有证据不足以说明喜欢。`,
    selection_tendency: `${holder}${scope}表现出对${target}的选择倾向。`,
    stable_preference: `${holder}${scope}对${target}表现出稳定偏好。`,
    direct_preference: `${holder}明确表示${scope}喜欢${target}。`,
    explicit_rejection: `${holder}明确表示${scope}不喜欢${target}。`,
    no_conclusion: `目前没有足够证据判断${holder}${scope}是否偏好${target}。`,
  };
  return { title, content: contentByLevel[level] };
}

export function proposalHash(candidate) {
  return canonicalHash({
    agentId: candidate.agentId,
    subjectRole: candidate.subjectRole,
    subjectKey: candidate.subjectKey,
    canonicalKey: candidate.canonicalKey,
    representationLayer: candidate.representationLayer,
    stateScopeKey: candidate.stateScopeKey,
    previousMemoryId: candidate.previousMemoryId,
    subjectLabel: candidate.subjectLabel,
    objectLabel: candidate.objectLabel,
    scopeLabel: candidate.scopeLabel,
    proposedLevel: candidate.proposedLevel,
    transition: candidate.transition,
    scope: candidate.scope,
    evidenceReviewMode: candidate.evidenceReviewMode,
    policyVersion: candidate.policyVersion,
    evidence: candidate.evidence.map((item) => ({
      memoryId: item.memoryId,
      evidenceGroupId: item.evidenceGroupId,
      contextId: item.contextId,
      signal: item.signal,
      direction: item.direction,
      confidence: item.confidence,
      sourceIds: item.sourceIds,
      evidenceSnapshotHash: item.evidenceSnapshotHash,
      agency: item.label.agency,
      constraint: item.label.constraint,
      alternatives: item.label.alternatives,
      instrumentalGoal: item.label.instrumentalGoal,
      opportunityCost: item.label.opportunityCost,
      topicInitiation: item.label.topicInitiation,
      affectiveExpression: item.label.affectiveExpression,
      canDecline: item.label.canDecline,
      ignoredReason: item.label.ignoredReason,
    })),
    metadata: candidate.metadata,
  });
}

export function validateStateEvidence({ proposedLevel, transition, evidence }) {
  const support = evidence.filter((item) => item.direction === "support");
  const opposition = evidence.filter((item) => item.direction === "opposition");
  if (transition === "challenge") {
    if (!opposition.length) {
      throw new PreferenceStateValidationError("A preference challenge requires opposition evidence.");
    }
    return;
  }
  if (["direct_preference"].includes(proposedLevel)
    && !support.some((item) => item.signal === "explicit_preference")) {
    throw new PreferenceStateValidationError("A direct preference proposal requires explicit preference evidence.");
  }
  if (proposedLevel === "explicit_rejection"
    && !opposition.some((item) => item.signal === "explicit_rejection")) {
    throw new PreferenceStateValidationError("An explicit rejection proposal requires explicit rejection evidence.");
  }
  if (["situational_tolerance", "selection_tendency", "stable_preference"].includes(proposedLevel)
    && !support.length) {
    throw new PreferenceStateValidationError("A positive preference state proposal requires supporting evidence.");
  }
}

export function preferenceProposalWorld(repository, proposal) {
  const semantic = readStateAnalysisSemanticMemory(repository, proposal);
  if (semantic) return memoryWorldScope(semantic);
  const observationIds = cleanStringList([
    ...(proposal.metadata?.observationIds || []),
    ...(proposal.metadata?.canonicalReview?.observationSnapshots || []).map(item => item.id),
    ...proposal.evidence.map(item => item.label?.observationId || item.observationId),
  ]);
  if (observationIds.length) {
    const observations = observationIds.map(id => repository.getStateEvidenceObservation(proposal.agent_id, id));
    if (observations.some(item => !item || item.state_family !== 'preference' || item.subject_role !== proposal.subject_role
      || item.subject_key !== proposal.subject_key || item.canonical_key !== proposal.canonical_key)) {
      throw new PreferenceStateValidationError('Preference proposal observation escaped its fixed target.');
    }
    const world = commonMemoryWorld(observations.map(item => item.world));
    if (!world) throw new PreferenceStateValidationError('Preference proposal observations cross incompatible worlds.');
    return world;
  }
  const memories = proposal.evidence.map(item => repository.getMemory(item.memoryId));
  const world = commonMemoryWorld(memories, semantic);
  if (!world) throw new PreferenceStateValidationError('Preference proposal evidence crosses incompatible worlds.');
  return world;
}

export function preferenceInferenceWasWithdrawn(repository, target, sourceIds) {
  const { agentId, canonicalKey, subjectRole, subjectKey } = target;
  const proof = cleanStringList(sourceIds).sort();
  return repository.listPreferenceStateProposals(agentId, { canonicalKey, reviewStates: ['dismissed'], limit: 500 })
    .some(item => {
      if (item.subject_role !== subjectRole || item.subject_key !== subjectKey || item.resolved_by === 'preference-accumulation'
        || !isDeepStrictEqual(cleanStringList(item.evidence.flatMap(row => row.sourceIds)).sort(), proof)) return false;
      try {
        return memoryWorldsCompatible(target, preferenceProposalWorld(repository, item), { allowRealSpaces: true });
      } catch (error) {
        if (error instanceof PreferenceStateValidationError) return false;
        throw error;
      }
    });
}

export function currentStateForProposal(repository, proposal) {
  const current = repository.getCurrentCanonicalMemory({
    ...preferenceProposalWorld(repository, proposal),
    agentId: proposal.agent_id,
    subjectRole: proposal.subject_role,
    subjectKey: proposal.subject_key,
    canonicalKey: proposal.canonical_key,
    representationLayer: proposal.representation_layer,
    stateFamily: "preference",
    stateScopeKey: proposal.state_scope_key,
  });
  if ((current?.id || "") !== (proposal.previousMemoryId || "")) {
    throw new PreferenceStateValidationError("Preference state changed after proposal creation; review it again.");
  }
  return current;
}

export function validateCanonicalReviewSnapshot(repository, proposal) {
  const review = proposal.metadata?.canonicalReview;
  if (!review) return;
  if (proposal.representation_layer !== "inferred"
    || proposal.state_scope_key !== ROOT_STATE_SCOPE_KEY
    || review.representationLayer !== "inferred"
    || review.stateScopeKey !== ROOT_STATE_SCOPE_KEY
    || review.establishedPromotionAllowed !== false) {
    throw new Error("Canonical preference review crossed its approved representation boundary.");
  }
  const observationSnapshots = Array.isArray(review.observationSnapshots)
    ? review.observationSnapshots
    : [];
  if (!observationSnapshots.length
    || observationSnapshots.some((item) => (
      !clean(item?.id) || !/^[0-9a-f]{64}$/u.test(clean(item?.hash))
    ))) {
    throw new Error("Canonical preference review snapshot is incomplete; review it again.");
  }
  const world = preferenceProposalWorld(repository, proposal);
  const currentObservations = repository.listStateEvidenceObservations(proposal.agent_id, {
    world,
    stateFamily: "preference",
    subjectRole: proposal.subject_role,
    subjectKey: proposal.subject_key,
    canonicalKey: proposal.canonical_key,
    lifecycles: ["current"],
    limit: 1000,
  });
  const expectedIds = observationSnapshots.map((item) => clean(item.id)).sort();
  const currentIds = currentObservations.map((item) => item.id).sort();
  if (JSON.stringify(currentIds) !== JSON.stringify(expectedIds)) {
    throw new Error("Preference evidence set changed after canonical review; review it again.");
  }
  const currentById = new Map(currentObservations.map((item) => [item.id, item]));
  if (observationSnapshots.some((item) => (
    currentById.get(clean(item.id))?.observation_hash !== clean(item.hash)
  ))) {
    throw new Error("Preference evidence observation changed after canonical review; review it again.");
  }
  for (const [role, runId] of [
    ["preference-state-synthesizer", clean(review.synthesisRunId)],
    ["preference-state-critic", clean(review.criticRunId)],
  ]) {
    const run = runId ? repository.getStateAnalysisRun(proposal.agent_id, runId) : null;
    if (!run || run.status !== "completed" || run.state_family !== "preference"
      || run.analyzer_role !== role || run.subject_role !== proposal.subject_role
      || run.subject_key !== proposal.subject_key
      || run.canonical_key !== proposal.canonical_key) {
      throw new Error("Canonical preference review audit run is unavailable; review it again.");
    }
  }
}

export function provisionalPreferenceId(proposal) {
  return 'pending-preference-' + canonicalHash([proposal.agent_id, proposal.id]).slice(0, 24);
}

export function preferenceVersion(memory) {
  return canonicalHash([memory.id, memory.title, memory.content, memory.layer, memory.kind,
    memory.subject_role, memory.subject_key, memory.canonical_key, memory.state_scope_key,
    memory.representation_layer, memoryWorldScope(memory), memory.valid_from,
    memory.metadata?.preferenceStateLevel, memory.metadata?.observationHashes]);
}

export function appliedPreferenceStateMemory(repository, proposal, { includeDeleted = false } = {}) {
  if (!proposal?.resultMemoryId || proposal.review_state === 'dismissed') return null;
  const memory = repository.getMemory(proposal.resultMemoryId);
  if (!memory || memory.agent_id !== proposal.agent_id || (!includeDeleted && memory.status === 'deleted')) return null;
  const application = proposal.metadata?.preferenceApplication;
  if (application?.version) return !memory.metadata?.manuallyEdited
    && application.version === preferenceVersion(memory) ? memory : null;
  if (application) return memory;
  return memory.metadata?.preferenceProposalId === proposal.id && memory.title === proposal.title
    && memory.content === proposal.content && !memory.metadata?.manuallyEdited ? memory : null;
}
