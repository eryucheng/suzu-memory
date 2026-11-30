import { memoryWorldScope } from '@suzu-memory/core';
import { createHash } from 'node:crypto';
import { readReportedStateDraft, executionEventSourceView, assertEventSourceExecutionCurrent, ROOT_STATE_SCOPE_KEY,
  memoryWorldsCompatible, modelCalendarFields, isCurrentDisputeAnchor, readVisibleMemoryDisputes,
  currentEstablishedPreference } from '@suzu-memory/core';
import { syncMemoryEmbeddings } from '@suzu-memory/embedding-indexer';
import { englishIndexTerms, lexicalScore, planBm25Queries, prepareLexicalQuery, recallCorePhrases } from '@suzu-memory/retriever';
import { readReportedPreferenceClaim, readStateJudgment } from './state-judgment-storage.mjs';
import { stateJudgmentLayer } from './state-family-policy.mjs';
import { currentPreferenceBehavior } from './preference-snapshot.mjs';

const STATE_VECTOR_CANDIDATE_LIMIT = 6;

export function storedTarget(memory, earlierRequest = null) {
  const metadataTarget = memory.metadata?.stateTarget;
  const target = metadataTarget && Object.keys(metadataTarget).length ? metadataTarget : earlierRequest?.targetSpec;
  if (memory.state_family !== 'relationship' && target) return target;
  const stored = readReportedStateDraft(memory);
  if (stored?.counterpart && stored.relationshipView) return { ...target,
    counterpartRole: stored.counterpart.role, counterpartKey: stored.counterpart.key,
    counterpartEntityId: stored.counterpart.entityId, roleCode: stored.relationshipView?.roleCode,
    relationshipDimension: stored.relationshipView.relationType, relationshipLabel: stored.relationshipView.label,
    ...(stored.relationshipView.expressedDirection && { direction: stored.relationshipView.expressedDirection }) };
  if (target) return target;
  if (stored?.identityClaim) return { identityField: stored.identityClaim.identityField };
  if (stored?.counterpart) return { counterpartRole: stored.counterpart.role, counterpartKey: stored.counterpart.key,
    counterpartEntityId: stored.counterpart.entityId, roleCode: stored.relationshipView?.roleCode,
    relationshipDimension: stored.relationshipView?.relationType };
  const trigger = stored.affectiveClaim?.trigger;
  if (trigger) return { triggerRole: trigger.role, triggerKey: trigger.key, triggerLabel: trigger.label };
  return null;
}

export function stateTargetsCompatible(request, targetSpec) {
  if (!targetSpec) return request.state_family !== 'relationship';
  const prefix = { belief: 'object', relationship: 'counterpart', affective_association: 'trigger' }[request.state_family];
  if (prefix && targetSpec[`${prefix}EntityId`] && request.targetSpec[`${prefix}EntityId`]
    && targetSpec[`${prefix}EntityId`] !== request.targetSpec[`${prefix}EntityId`]) return false;
  if (request.state_family === 'identity') return targetSpec.identityField === request.targetSpec.identityField;
  if (request.state_family === 'relationship') {
    const expected = request.targetSpec;
    return targetSpec.counterpartEntityId && expected.counterpartEntityId
      ? targetSpec.counterpartEntityId === expected.counterpartEntityId
      : targetSpec.counterpartRole === expected.counterpartRole && targetSpec.counterpartKey === expected.counterpartKey;
  }
  const sameEntity = prefix && targetSpec[`${prefix}EntityId`]
    && targetSpec[`${prefix}EntityId`] === request.targetSpec[`${prefix}EntityId`];
  if (request.state_family === 'affective_association') return targetSpec.triggerRole === request.targetSpec.triggerRole
    && targetSpec.triggerKey === request.targetSpec.triggerKey
    && (sameEntity || targetSpec.triggerRole !== 'world' || String(targetSpec.triggerLabel).normalize('NFKC').toLowerCase()
      === String(request.targetSpec.triggerLabel).normalize('NFKC').toLowerCase());
  return true;
}

export function stateCandidateView(repository, memory) {
  const detail = repository.getMemoryDetail(memory.agent_id, memory.id);
  const sourceView = executionEventSourceView(repository, memory.agent_id);
  const disputed = isCurrentDisputeAnchor(memory) && (!sourceView
    || readVisibleMemoryDisputes(repository.database, memory.agent_id, sourceView.memoryIds).has(memory.id));
  return {
    id: memory.id, kind: memory.kind, title: memory.title, content: memory.content,
    subjectRole: memory.subject_role, subjectKey: memory.subject_key,
    canonicalKey: memory.canonical_key, representationLayer: memory.representation_layer,
    temporalState: memory.temporal_state, statePhase: memory.state_phase,
    ...modelCalendarFields(memory, ['knownAt', 'validFrom', 'validTo', 'eventDate', 'eventStart'], detail.sources),
    reality: memory.reality, worldId: memory.world_id, worldFrame: memory.world_frame,
    ...(disputed && { status: 'disputed' }),
    evidenceOnly: memory.metadata?.stateAnalysisDraft === true,
    roles: detail.roles.map(role => ({ role: role.role, actorRole: role.actor_role, actorKey: role.actor_key })),
    sourceIds: detail.sources.map(source => source.id),
  };
}

export function currentStateComparison(repository, scope) {
  if (scope.stateFamily === 'preference' && scope.representationLayer === 'inferred' && scope.stateScopeKey === ROOT_STATE_SCOPE_KEY) {
    const established = currentEstablishedPreference(repository, scope);
    if (established) return established;
  }
  return repository.getCurrentCanonicalMemory(scope);
}

export function readStateComparison(repository, request, draft, embeddingProvider) {
  const comparisonLayer = stateJudgmentLayer(request);
  const isPreference = request.state_family === 'preference';
  const sourceView = executionEventSourceView(repository, request.agent_id);
  const dimensions = embeddingProvider?.dimensions || 0;
  const rows = repository.database.prepare(`SELECT node.id, node.recorded_at, node.status, node.layer, node.valid_to,
      node.state_family, node.state_scope_key, node.canonical_key, node.reality, node.world_id, node.world_frame,
      node.metadata_json, earlier.canonical_key AS earlierKey, earlier.target_spec_json AS earlierTarget,
      embedding.source_memory_ids_json AS vectorSources
    FROM memory_nodes node LEFT JOIN memory_state_analysis_requests earlier ON earlier.agent_id = node.agent_id
      AND json_extract(node.metadata_json, '$.stateAnalysisDraft') = 1
      AND earlier.id = json_extract(node.metadata_json, '$.stateAnalysisRequestId')
    LEFT JOIN memory_embeddings embedding ON embedding.memory_id = node.id AND embedding.model = ?
      AND (? = 0 OR embedding.dimensions = ?) AND length(embedding.vector) = 4 * embedding.dimensions
    WHERE node.agent_id = ? AND node.subject_role = ? AND node.subject_key = ? AND node.state_family = ?
      AND (node.representation_layer = ? OR (? AND node.representation_layer = 'established'
        AND node.status = 'active' AND node.state_scope_key = 'root')
        OR (? AND node.representation_layer = 'reported' AND node.status IN ('active', 'disputed') AND node.state_scope_key = 'root'))
      AND (node.status IN ('active', 'superseded', 'disputed') OR node.layer = 'provisional' AND node.status <> 'deleted')
      AND node.reality = ? AND node.id <> ?
    ORDER BY node.recorded_at DESC, node.id`).all(embeddingProvider?.model || '', dimensions, dimensions,
      request.agent_id, request.subject_role, request.subject_key,
      request.state_family, comparisonLayer, isPreference ? 1 : 0, isPreference && comparisonLayer === 'inferred' ? 1 : 0,
      draft.reality, draft.id);
  const eligible = rows.flatMap(({ metadata_json, earlierKey, earlierTarget, vectorSources, ...node }) => {
    const memory = { ...node, metadata: JSON.parse(metadata_json) };
    if (memory.metadata.memoryDisputeSide || !memoryWorldsCompatible(draft, memory, { allowRealSpaces: true })
      || (sourceView && !sourceView.allows(memory))) return [];
    const current = memory.status === 'active' || isCurrentDisputeAnchor(memory);
    if (memory.state_scope_key !== ROOT_STATE_SCOPE_KEY
      && !(isPreference && comparisonLayer === 'reported' && current && memory.state_scope_key.startsWith('scope:'))) return [];
    const targetSpec = storedTarget(memory, earlierTarget && { targetSpec: JSON.parse(earlierTarget) });
    if (!stateTargetsCompatible(request, targetSpec)) return [];
    const historical = memory.status === 'superseded' && memory.layer !== 'provisional';
    const needsReview = !current && !historical;
    return !needsReview || memory.layer === 'provisional'
      ? [{ id: memory.id, root: memory.state_scope_key === ROOT_STATE_SCOPE_KEY, current, targetSpec,
        canonicalKey: earlierKey || memory.canonical_key, needsReview, vectorSources }] : [];
  });
  const provisionalIds = eligible.filter(item => item.needsReview).map(item => item.id);
  const pending = new Set();
  for (let offset = 0; offset < provisionalIds.length; offset += 200) {
    for (const id of repository.listPendingProvisionalMemories(request.agent_id, {
      memoryIds: provisionalIds.slice(offset, offset + 200), idsOnly: true, limit: 5000,
    })) pending.add(id);
  }
  const candidates = eligible.filter(item => !item.needsReview || pending.has(item.id));
  const hasVectors = typeof embeddingProvider === 'function' && candidates.length > STATE_VECTOR_CANDIDATE_LIMIT
    && candidates.some(({ id, vectorSources }) => {
      if (vectorSources == null) return false;
      if (!sourceView) return true;
      const ids = JSON.parse(vectorSources);
      return Array.isArray(ids) && ids.includes(id) && ids.every(key => sourceView.memoryIds.has(key));
    });
  const draftVector = hasVectors ? readStateDraftVector(repository, draft, embeddingProvider, sourceView) : null;
  return { draft, candidates, hasVectors, draftVector };
}

function readStateDraftVector(repository, draft, embeddingProvider, sourceView) {
  return repository.listEmbeddings(draft.agent_id, embeddingProvider.model, {
    includeArchived: true, memoryIds: [draft.id], dimensions: embeddingProvider.dimensions, sourceView,
  })[0]?.vector;
}

function stateShortlist(repository, draft, draftQuery, candidates, embeddings, vector) {
  if (candidates.length <= STATE_VECTOR_CANDIDATE_LIMIT) return { items: candidates, scores: new Map() };
  const scores = new Map();
  const nearest = [];
  for (const { memory_id: id, vector: other } of embeddings) {
    if (other.length !== vector?.length) continue;
    const score = vector.reduce((sum, value, index) => sum + value * other[index], 0);
    scores.set(id, score);
    if (nearest.length === STATE_VECTOR_CANDIDATE_LIMIT && score <= nearest.at(-1).score) continue;
    nearest.push({ id, score });
    nearest.sort((a, b) => b.score - a.score);
    if (nearest.length > STATE_VECTOR_CANDIDATE_LIMIT) nearest.pop();
  }
  const eligibleMemoryIds = candidates.map(item => item.id);
  const ids = new Set([...nearest.map(item => item.id), ...eligibleMemoryIds.slice(0, STATE_VECTOR_CANDIDATE_LIMIT)]);
  const [phrase] = recallCorePhrases(draft.content);
  const planned = planBm25Queries(draft.content).flatMap(({ text }) => {
    const forms = draftQuery.englishForms[text];
    return forms ? englishIndexTerms(forms) : [text];
  });
  const terms = [...new Set([phrase, ...planned].filter(Boolean))];
  const short = terms.filter(term => Array.from(term).length < 3);
  const limit = STATE_VECTOR_CANDIDATE_LIMIT;
  for (const term of terms.filter(term => !short.includes(term))) {
    for (const id of repository.search(draft.agent_id, term, {
      eligibleMemoryIds, idsOnly: true, includeArchived: true, indexedOnly: true, limit,
    })) ids.add(id);
  }
  if (short.length) {
    for (const id of repository.searchShortLexical(draft.agent_id, short, { eligibleMemoryIds, idsOnly: true, limit })) ids.add(id);
  }
  return { items: candidates.filter(item => ids.has(item.id)), scores };
}

function loadMemoriesById(repository, agentId, memoryIds) {
  const ids = [...new Set(memoryIds)];
  const memories = new Map();
  for (let offset = 0; offset < ids.length; offset += 200) {
    const { items } = repository.listMemories(agentId, { memoryIds: ids.slice(offset, offset + 200), statuses: [], limit: 200 });
    for (const memory of items) memories.set(memory.id, memory);
  }
  return memories;
}

// Candidate selection is local; the existing evidence call resolves identity.
export async function prepareStateMemoryCandidates({ repository, request, embeddingProvider, usageLedgerPath, comparison }) {
  const draft = comparison?.draft || repository.materializeStateAnalysisMemory(request.agent_id, request.id);
  if (!draft) return null;
  const { candidates, hasVectors, draftVector } = comparison || readStateComparison(repository, request, draft, embeddingProvider);
  const smallCandidatePool = candidates.length <= STATE_VECTOR_CANDIDATE_LIMIT;
  let vector = draftVector;
  if (hasVectors && !vector) {
    if (comparison) vector = readStateDraftVector(repository, draft, embeddingProvider, executionEventSourceView(repository, request.agent_id));
    if (!vector) {
      await syncMemoryEmbeddings({ repository, agentId: request.agent_id,
        embeddingProvider, memoryIds: [draft.id], ledgerPath: usageLedgerPath, continueOnError: false });
      vector = readStateDraftVector(repository, draft, embeddingProvider, executionEventSourceView(repository, request.agent_id));
      if (!vector) throw new Error('State analysis semantic memory has no current embedding.');
    }
  }
  assertEventSourceExecutionCurrent();
  const sourceView = executionEventSourceView(repository, request.agent_id);
  const comparisonLayer = stateJudgmentLayer(request);
  const isPreference = request.state_family === 'preference';
  const reportedPreference = isPreference && comparisonLayer === 'reported';
  const inferredPreference = isPreference && comparisonLayer === 'inferred';
  const embeddings = vector ? repository.listEmbeddings(request.agent_id, embeddingProvider.model, { includeArchived: true,
    memoryIds: candidates.map(item => item.id), dimensions: vector.length, sourceView }) : [];
  const draftQuery = prepareLexicalQuery(draft.content);
  const { items, scores } = stateShortlist(repository, draft, draftQuery, candidates, embeddings, vector);
  const memories = loadMemoriesById(repository, request.agent_id, items.map(item => item.id));
  const ranked = [];
  for (const item of items) {
    const memory = memories.get(item.id);
    if (!memory || memory.status === 'deleted' || (sourceView && !sourceView.allows(memory))) continue;
    const lexical = lexicalScore(draftQuery, `${memory.title}\n${memory.content}`).score;
    ranked.push({ ...item, memory, score: scores.get(memory.id) ?? -1, lexical });
  }
  if (isPreference) {
    const formalKeys = new Set(candidates.filter(item => item.root && item.current).map(item => item.canonicalKey));
    const observations = repository.listStateEvidenceObservations(request.agent_id, { stateFamily: 'preference',
      subjectRole: request.subject_role, subjectKey: request.subject_key, world: memoryWorldScope(draft),
      qualifications: ['qualified'], limit: 1000 }).filter(observation => !formalKeys.has(observation.canonical_key));
    const observedMemories = loadMemoriesById(repository, request.agent_id, observations.map(observation => observation.memory_id));
    const slots = new Map();
    for (const observation of observations) {
      const key = observation.canonical_key;
      const memory = observedMemories.get(observation.memory_id) ?? null;
      if (!currentPreferenceBehavior(repository, observation, sourceView, memory)) continue;
      const label = observation.payload.preferenceTarget?.label || readStateJudgment(observation)?.value;
      if (!label) continue;
      const lexical = lexicalScore(draftQuery, label).score;
      if (slots.has(key) && slots.get(key).lexical >= lexical) continue;
      slots.set(key, { memory, canonicalKey: key, observationId: observation.id, observation, label, lexical, score: -1 });
    }
    ranked.push(...slots.values());
  }
  const slotId = item => inferredPreference ? item.canonicalKey
    : item.observation ? item.observation.id : item.memory.id;
  ranked.sort((a, b) => b.memory.recorded_at.localeCompare(a.memory.recorded_at));
  // A small preference pool can keep every stored candidate before filling slots with observations.
  const storedFirst = isPreference && smallCandidatePool;
  const byScore = (a, b) => (storedFirst ? Number(Boolean(a.observation)) - Number(Boolean(b.observation)) : 0)
    || b.score - a.score || b.lexical - a.lexical;
  // Reserve recent candidates for short references and rows awaiting indexing.
  const selected = [...new Map([
    ...[...ranked].sort(byScore).slice(0, STATE_VECTOR_CANDIDATE_LIMIT),
    ...[...ranked].sort((a, b) => b.lexical - a.lexical || b.score - a.score).slice(0, 2),
    ...ranked.slice(0, 2),
  ].map(item => [slotId(item), item])).values()];
  const views = new Map();
  const viewFor = memory => {
    if (!views.has(memory.id)) views.set(memory.id, stateCandidateView(repository, memory));
    return views.get(memory.id);
  };
  const withCurrent = selected.map(({ memory, canonicalKey, targetSpec, observationId, observation, label }) => {
    const preferenceClaim = reportedPreference && !observation && memory.representation_layer === 'reported'
      ? readReportedPreferenceClaim(memory) : null;
    const anchor = { ...(observation ? { id: memory.id, title: label, content: readStateJudgment(observation)?.value || label,
      evidenceOnly: true, sourceIds: observation.sourceIds } : viewFor(memory)),
      ...(targetSpec ? { targetSpec: Object.fromEntries(Object.entries(targetSpec)
        .filter(([key]) => !key.endsWith('EntityId') && key !== 'relationshipLabel')) } : {}),
      ...(preferenceClaim ? { preferenceClaim } : {}),
      canonicalKey };
    const scopeKey = observation ? ROOT_STATE_SCOPE_KEY : memory.state_scope_key;
    const world = observation?.world || memory;
    const scope = { ...memoryWorldScope(world), agentId: request.agent_id, subjectRole: request.subject_role,
      subjectKey: request.subject_key, canonicalKey: anchor.canonicalKey, representationLayer: comparisonLayer,
      stateFamily: request.state_family, stateScopeKey: scopeKey };
    const current = currentStateComparison(repository, { ...scope, includeHistorical: true, includeDisputed: true });
    if (current && sourceView && !sourceView.allows(current)) return null;
    if (current && (!memoryWorldsCompatible(world, current, { allowRealSpaces: true })
      || !stateTargetsCompatible(request, storedTarget(current)))) return null;
    return { anchor, current: current ? viewFor(current) : null, scopeKey, ...(observationId && { observationId }) };
  }).filter(Boolean);
  return { draft, candidates: withCurrent };
}

export function bindStateJudgmentTarget(repository, request, context, match, inputHash) {
  const canonicalKey = match.canonicalKey || match.candidate?.anchor.canonicalKey || (match.resolution === 'new' && context.defaultCanonicalKey)
    || (request.metadata.stateJudgmentRecovery || request.metadata.originalCanonicalKey) && request.canonical_key
    || 'state-' + createHash('sha256').update(request.id).digest('hex').slice(0, 24);
  return repository.bindStateAnalysisTarget({
    agentId: request.agent_id, requestId: request.id, canonicalKey, metadata: {
      semanticMemoryId: context.draft?.id || '', stateIdentityInputHash: inputHash,
      stateIdentityResolution: { resolution: match.resolution, candidateId: match.candidate?.anchor.id || '',
        rationale: match.rationale || match.reason },
      stateCandidateIds: context.candidates.map(candidate => candidate.anchor.id),
    },
  });
}
