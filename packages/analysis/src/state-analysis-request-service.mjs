import { isDeepStrictEqual } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { assertEventSourceExecutionCurrent, executionEventSourceView, appliedReportedStateMemory, calendarDateKey, eventGoalEvidenceIsCurrent, isStateAnalysisTargetComplete, ROOT_STATE_SCOPE_KEY,
  isPreferenceBehaviorObservation, materializeStateEvidenceMemory, memoryWorldScope, memoryWorldsCompatible,
  PreferenceStateValidationError } from '@suzu-memory/core';
import { resolveExtractedCandidateIdentity, fallbackStateAnalysisToProvisionalReview } from '@suzu-memory/extraction';
import { syncMemoryEmbeddings } from '@suzu-memory/embedding-indexer';
import { STATE_FAMILY_POLICY } from './state-family-policy.mjs';
import { buildPreferenceEvidenceSnapshot, currentPreferenceBehavior } from './preference-snapshot.mjs';
import { analysisSourceMaterial } from './source-material.mjs';
import { isStateAnalysisBudgetError } from './request-budget.mjs';
import { prepareStateMemoryCandidates, bindStateJudgmentTarget, stateCandidateView, readStateComparison } from './state-memory-candidates.mjs';
import { proposeReportedStateFromReview } from './reported-state-persistence.mjs';
import { withStateAnalysisExecution, withStateAnalysisExecutions, isStateAnalysisExecutionObsolete } from './state-analysis-execution.mjs';
import { buildStateJudgmentCheckpointRequest, createStateJudgmentBatch, stateJudgmentLanguage } from './state-judgment-batch.mjs';
import { applyPreferenceJudgment, bindStateJudgment, formReportedState, resolveStateJudgmentMatch } from './state-judgment-engine.mjs';
import { hasNameAddressReviewCandidates, reviewStateIdentityBatch } from './identity-name-review.mjs';
import { recordStateJudgment, previousIdentityValues, STATE_JUDGMENT_VERSION, stateJudgmentHash } from './state-judgment-storage.mjs';
import { queueCounterpartRelationshipRequests } from './relationship-requests.mjs';
import { prepareExtractedRelationship } from './extracted-relationship-judgment.mjs';

export const STATE_ANALYSIS_REQUEST_PROCESSOR_VERSION = 'state-analysis-request-v10';
export const DEFAULT_MAXIMUM_STATE_REQUESTS = 500;
export const REPORTED_PREFERENCE_REVIEW_VERSION = STATE_JUDGMENT_VERSION;
export const REPORTED_STATE_REQUEST_REVIEW_VERSIONS = Object.freeze(Object.fromEntries(
  Object.keys(STATE_FAMILY_POLICY).map(family => [family, STATE_JUDGMENT_VERSION])));

const clean = value => String(value ?? '').trim();
const sameMembers = (left, right) => isDeepStrictEqual([...new Set(left)].sort(), [...new Set(right)].sort());

function stripPendingReviewFlag(generation) {
  if (!generation?.metadata || !Object.hasOwn(generation.metadata, 'nameAddressReviewPending')) return generation;
  const { nameAddressReviewPending: _ignored, ...metadata } = generation.metadata;
  return { ...generation, metadata };
}

function supportedRequest(request) {
  if (!STATE_FAMILY_POLICY[request.state_family] || !isStateAnalysisTargetComplete(request.state_family, request.targetSpec)) return false;
  if (request.representation_layer === 'reported') return request.evidence_mode === 'explicit';
  return request.representation_layer === 'inferred' && ['observed', 'inferred'].includes(request.evidence_mode);
}

function embedsComparisonDraft(request) {
  // First-pass observations can compare locally while their attribution is unresolved.
  return !request.metadata.relationshipJudgment
    && (request.state_family === 'preference' || request.representation_layer === 'reported');
}

function validatePreflight(repository, request, snapshot) {
  if (!sameMembers(snapshot.memories.map(item => item.id), request.memoryIds)) return 'request-memory-became-ineligible';
  if (!sameMembers(snapshot.sourceRecords.map(item => item.id), request.sourceIds)) return 'request-source-boundary-mismatch';
  if (snapshot.memories.some(memory => memory.kind === 'utterance'
    && !(memory.storedSubjectRole === request.subject_role && memory.storedSubjectKey === request.subject_key)
    && !memory.actorRoles.some(role => ['subject', 'speaker', 'participant'].includes(role.role)
      && role.actorRole === request.subject_role && role.actorKey === request.subject_key))) {
    if (request.metadata.stateJudgmentRecovery) {
      const current = repository.listStateEvidenceObservations(request.agent_id, { stateFamily:'preference',
        subjectRole:request.subject_role,subjectKey:request.subject_key,canonicalKey:request.canonical_key,lifecycles:['current'],limit:1000 });
      if (snapshot.memories.every(memory=>current.some(item=>item.memory_id===memory.id
        && memory.sourceIds.every(id=>item.sourceIds.includes(id))))) return '';
    }
    const candidate = repository.getIngestionDecisionByBatchCandidate(request.agent_id, request.batch_id, request.candidate_index)?.candidate;
    if (!candidate) return 'request-subject-identity-mismatch';
    const identity = resolveExtractedCandidateIdentity(candidate, request.agent_id,
      candidate.metadata?.actorIdentity || request.metadata?.actorIdentity || {});
    if (candidate.subjectRole !== request.subject_role || identity.subjectKey !== request.subject_key) return 'request-subject-identity-mismatch';
  }
  return '';
}

function fallbackRequest(repository, request, reason, eventGoalStatus = 'failed') {
  if (request.metadata?.eventGoalEvidence) {
    const resolved = repository.resolveStateAnalysisRequest({ agentId: request.agent_id, requestId: request.id,
      status: eventGoalStatus, errorMessage: reason });
    return { status: 'completed-without-proposal', reason, request: resolved,
      evaluation: null, merged: null, review: null, proposal: null };
  }
  const fallback = fallbackStateAnalysisToProvisionalReview({ repository, request, reason });
  return {
    status: fallback.provisional ? 'provisional-review' : 'completed-without-proposal',
    reason: fallback.provisional ? reason : fallback.request.error_message,
    request: fallback.request, evaluation: null, merged: null, review: null, proposal: null,
    provisional: fallback.provisional, ingestionDecision: fallback.decision,
  };
}

function retryOrFallbackRequest(repository, request, error, retryStage) {
  const reason = clean(error.message) || 'state-judgment-failed';
  if (isStateAnalysisBudgetError(error)) return fallbackRequest(repository, request, reason);
  const recorded = repository.recordStateAnalysisRequestFailure({
    agentId: request.agent_id, requestId: request.id, errorMessage: reason,
    errorDetails: { stage: 'state-judgment', stateFamily: request.state_family, errorCode: error.code || '',
      retryReason: error.retryReason || error.metadata?.stateJudgmentBatch?.failureReason || error.code || retryStage,
      ...(error.requestId && { modelRequestId: error.requestId }),
      providerDiagnostics: error.diagnostics || error.metadata?.providerDiagnostics || {} },
    maxAttempts: error.code === 'MAX_TOKENS' ? 1 : 3,
  });
  const attempts = { attemptCount: recorded.attemptCount, maxAttempts: recorded.maxAttempts, failure: recorded.failure };
  if (recorded.exhausted) return { ...fallbackRequest(repository, recorded.request, reason), ...attempts };
  return { status: 'retry-pending', reason, request: recorded.request, proposal: null, ...attempts };
}

function evidenceSnapshot(repository, request, snapshotOptions, extra = {}) {
  return buildPreferenceEvidenceSnapshot({
    repository, agentId: request.agent_id, subjectRole: request.subject_role, subjectKey: request.subject_key,
    canonicalKey: request.canonical_key, memoryIds: request.memoryIds, ...snapshotOptions,
    allowUtteranceEvidence: true, allowedSourceIds: request.sourceIds, analysisRequestId: request.id, ...extra,
  });
}

const MAX_PREFERENCE_HISTORY_SUPPORT = 8;
const MAX_PREFERENCE_HISTORY_OPPOSITION = 4;

function appendPreferenceHistory(repository, request, snapshot, context) {
  const keys = [...new Set(context.candidates.map(item => item.anchor.canonicalKey).filter(Boolean))];
  if (!keys.length) return;
  const seen = new Set(request.memoryIds);
  const comparisonMemories = [];
  const sources = new Map(snapshot.sourceRecords.map(row => [row.id, row]));
  const sourceView = executionEventSourceView(repository, request.agent_id);
  const include = item => {
    if (seen.has(item.memory_id)) return false;
    const requestId = item.payload.analysisRequest?.id;
    const earlier = requestId && repository.getStateAnalysisRequest(request.agent_id, requestId);
    if (!earlier || earlier.status !== 'completed') return false;
    const material = evidenceSnapshot(repository, earlier, {}, { memoryIds: [item.memory_id], allowedSourceIds: item.sourceIds });
    const [memory] = material.memories;
    if (!memory || memory.sourceIds.length !== item.sourceIds.length
      || memory.kind === 'utterance' && material.sourceRecords.some(source => source.content !== memory.content)) return false;
    seen.add(item.memory_id);
    comparisonMemories.push(memory);
    for (const source of material.sourceRecords) if (!sources.has(source.id)) sources.set(source.id, source);
    return true;
  };
  for (const canonicalKey of keys) {
    const observations = repository.listStateEvidenceObservations(request.agent_id, { stateFamily: 'preference', canonicalKey,
      subjectRole: request.subject_role, subjectKey: request.subject_key, world: snapshot.world,
      qualifications: ['qualified'], activeMemory: true, limit: 1000 })
      .filter(item => !seen.has(item.memory_id) && isPreferenceBehaviorObservation(item, sourceView));
    const support = observations.filter(item => item.effective_direction === 'support').map(item => ({ item,
      day: item.payload?.sourceTimeKnown === false ? '' : calendarDateKey(item.observed_at, repository.timeZone) }));
    const contexts = new Set(), days = new Set(), tried = new Set();
    const pick = predicate => support.find(row => {
      if (tried.has(row.item.memory_id) || !predicate(row)) return false;
      tried.add(row.item.memory_id);
      return include(row.item);
    });
    for (let comparisons = 0; comparisons < MAX_PREFERENCE_HISTORY_SUPPORT; comparisons++) {
      const newContext = ({ item }) => item.context_id && !contexts.has(item.context_id);
      const newDay = row => row.day && !days.has(row.day);
      const next = (!comparisons && pick(row => row.item.signal === 'active_choice'))
        || pick(row => newContext(row) && newDay(row)) || pick(newContext) || pick(newDay) || pick(() => true);
      if (!next) break;
      if (next.item.context_id) contexts.add(next.item.context_id);
      if (next.day) days.add(next.day);
    }
    let oppositions = 0;
    for (const item of observations) {
      if (item.effective_direction === 'opposition' && include(item)) {
        oppositions++;
        if (oppositions >= MAX_PREFERENCE_HISTORY_OPPOSITION) break;
      }
    }
  }
  snapshot.comparisonMemories = comparisonMemories;
  snapshot.sourceRecords = [...sources.values()];
}

const hasExtractedRelationship = request => request.state_family === 'relationship' && request.metadata.relationshipJudgment;

function prepareEvidence(options, request) {
  const { repository, snapshotOptions } = options;
  const snapshot = evidenceSnapshot(repository, request, snapshotOptions);
  const problem = validatePreflight(repository, request, snapshot);
  snapshot.target = { ...snapshot.target, stateLabel: request.target_label,
    subjectLabel: request.metadata?.subjectName || request.subject_key, ...request.targetSpec,
    canonicalKey: request.metadata.originalCanonicalKey || request.canonical_key };
  return { request, repository, snapshot, problem };
}

async function prepareJob(options, evidence) {
  const { repository, embeddingProvider, usageLedgerPath, analysisExecution, draftEmbeddingFailures, preparedComparisons } = options;
  const { request, snapshot } = evidence;
  const language = stateJudgmentLanguage(snapshot, request.state_family);
  let context;
  const eventEvidence = request.metadata.eventGoalEvidence;
  if (eventEvidence) {
    if (!eventGoalEvidenceIsCurrent(repository, request.agent_id, eventEvidence)) return { problem: 'event-continuity-evidence-changed' };
    const current = repository.getCurrentCanonicalMemory({ ...snapshot.world, agentId: request.agent_id,
      subjectRole: request.subject_role, subjectKey: request.subject_key, canonicalKey: request.canonical_key,
      representationLayer: 'reported', stateFamily: 'goal', includeDisputed: true });
    if (!current || !memoryWorldsCompatible(snapshot.world, current, { allowRealSpaces: true })) {
      return { problem: 'event-goal-no-longer-open' };
    }
    const goal = stateCandidateView(repository, current);
    context = { candidates: [{ anchor: goal, current: goal, scopeKey: current.state_scope_key }] };
  } else if (request.metadata.stateJudgmentRecovery) {
    context = { candidates: [], draft: repository.materializeStateAnalysisMemory(request.agent_id,request.id) };
  } else {
    if (draftEmbeddingFailures?.has(request.id)) throw draftEmbeddingFailures.get(request.id);
    const comparison = preparedComparisons?.get(request.id);
    preparedComparisons?.delete(request.id);
    context = await prepareStateMemoryCandidates({ repository, request, comparison,
      embeddingProvider: embedsComparisonDraft(request) ? embeddingProvider : null, usageLedgerPath }) || { candidates: [] };
  }
  if (context.draft) snapshot.world = memoryWorldScope(context.draft);
  else if (request.metadata.stateJudgmentRecovery?.world) snapshot.world = request.metadata.stateJudgmentRecovery.world;
  if (request.state_family === 'preference') {
    appendPreferenceHistory(repository, request, snapshot, context);
  }
  const candidates = context.candidates.flatMap(item => [item.anchor, ...(item.current ? [item.current] : [])]);
  const comparisonMemories = snapshot.comparisonMemories || [];
  analysisExecution.track([
    eventEvidence?.targetMemoryId,
    ...snapshot.memories.flatMap(item => item.episodeIds || []),
    ...(context.draft ? [context.draft.id] : []), ...candidates.map(item => item.id), ...comparisonMemories.map(item => item.id),
  ]);
  const material = analysisSourceMaterial({ ...snapshot, stateCandidates: [...candidates, ...comparisonMemories],
    semanticMemory: context.draft });
  const job = { repository, request, snapshot, context, material, language, execution: analysisExecution };
  const single = buildStateJudgmentCheckpointRequest(job);
  const checkpoint = analysisExecution.firstStage(single, snapshot);
  return { ...job, checkpoint, inputHash: stateJudgmentHash([single.input, single.schema, single.systemPrompt, material, request.input_hash]) };
}

async function prepareDraftEmbeddings(options, requests, assertLeaseAndEvidence) {
  const { repository, agentId, embeddingProvider, usageLedgerPath, snapshotOptions } = options;
  if (typeof embeddingProvider !== 'function') return;
  const drafts = new Map();
  const owners = new Map();
  const preparedComparisons = new Map();
  const draftEmbeddingFailures = new Map();
  for (const request of requests) {
    if (!supportedRequest(request) || request.subject_role === 'shared' || request.metadata.stateJudgmentRecovery
      || request.metadata.eventGoalEvidence || !embedsComparisonDraft(request)) continue;
    try {
      assertLeaseAndEvidence(request);
      if (validatePreflight(repository, request, evidenceSnapshot(repository, request, snapshotOptions))) continue;
      const draft = repository.materializeStateAnalysisMemory(agentId, request.id);
      if (draft) drafts.set(request, draft);
    } catch (error) {
      assertEventSourceExecutionCurrent();
      draftEmbeddingFailures.set(request.id, error);
    }
  }
  const version = repository.database.prepare('PRAGMA data_version');
  const { data_version: before } = version.get();
  for (const [request, draft] of drafts) {
    try {
      const comparison = readStateComparison(repository, request, draft, embeddingProvider);
      preparedComparisons.set(request.id, comparison);
      if (comparison.hasVectors && !comparison.draftVector) owners.set(draft.id, request);
    } catch (error) {
      assertEventSourceExecutionCurrent();
      draftEmbeddingFailures.set(request.id, error);
    }
  }
  if (owners.size) {
    try {
      const report = await syncMemoryEmbeddings({ repository, agentId, embeddingProvider, batchSize: 10,
        ledgerPath: usageLedgerPath, memoryIds: [...owners.keys()],
        assertMemoryCurrent: id => assertLeaseAndEvidence(owners.get(id)),
      });
      for (const failure of report.failures) for (const id of failure.memoryIds) {
        draftEmbeddingFailures.set(owners.get(id).id, Object.assign(new Error(failure.error), { code: failure.errorCode }));
      }
    } catch (error) {
      assertEventSourceExecutionCurrent();
      for (const request of owners.values()) draftEmbeddingFailures.set(request.id, error);
    }
  }
  if (version.get().data_version !== before) preparedComparisons.clear();
  return { draftEmbeddingFailures, preparedComparisons };
}

function completeRequest(repository, request, record, result, review, preferenceProposal, stateJudgmentResult, accumulating) {
  const proposal = result?.proposal;
  const outcome = proposal?.review_state === 'pending' || preferenceProposal?.review_state === 'pending' ? 'proposal-pending'
    : accumulating ? 'accumulating' : 'no-proposal';
  const resolved = repository.resolveStateAnalysisRequest({ agentId: request.agent_id, requestId: request.id,
    status: 'completed', analysisBatchId: record.batchId,
    metadata: { processorVersion: STATE_ANALYSIS_REQUEST_PROCESSOR_VERSION, outcome,
      reviewStatus: review.status, reviewReason: clean(review.reason), proposalId: clean(proposal?.id),
      preferenceProposalId: clean(preferenceProposal?.id), stateJudgmentResult, firstStage: null, stateCandidateIds: [],
      ...(request.metadata.relationshipJudgment && { relationshipJudgment: null, extractionReceipt: null }),
      stateIdentityResolution: { resolution: request.metadata.stateIdentityResolution?.resolution || '' } },
  });
  return { status: outcome === 'proposal-pending' ? outcome : 'completed-without-proposal',
    reason: clean(result?.reason || review.reason), request: resolved, proposal: proposal || null,
    ...(preferenceProposal || request.representation_layer === 'inferred' || !accumulating ? { preferenceProposal } : {}),
    ...(result?.automaticApplication && { automaticApplication: result.automaticApplication }) };
}

function applyJudgment(options, job, judgment, generation) {
  const { repository, analysisExecution, reviewVersion } = options;
  const { request, snapshot, context } = job;
  return repository.transaction(() => {
    const match = resolveStateJudgmentMatch(repository, request, judgment, snapshot, context.candidates);
    analysisExecution.assertCurrent();
    const bound = bindStateJudgmentTarget(repository, request, context, match, judgment.inputHash);
    snapshot.target = { ...snapshot.target, canonicalKey: bound.canonical_key };
    snapshot.currentState = match.candidate?.current || null;
    const evidenceMaterial = analysisSourceMaterial({ ...snapshot,
      memories: snapshot.memories.map(({episodeIds,...memory})=>memory) }, { includeComparisons: false });
    const record = recordStateJudgment(repository, bound, judgment, match, snapshot, generation, evidenceMaterial);
    const review = formReportedState(repository, bound, snapshot, judgment, match, record, context.draft);
    const materialized = record.observations.map(observation => ({ observation,
      evidence: materializeStateEvidenceMemory(repository, observation) }));
    const hasReportEvidence = materialized.some(({ evidence }) => evidence?.kind === 'report');
    let preferenceProposal = null;
    let inferredPreference = null;
    if (bound.state_family === 'preference') {
      // An unresolved target may keep its attributable evidence. Its formation
      // does not borrow an existing target until its identity is known.
      try {
        inferredPreference = applyPreferenceJudgment(repository, bound,
          match.resolution === 'ambiguous' ? { ...judgment, formation: null } : judgment, snapshot.world, snapshot);
        preferenceProposal = inferredPreference.proposal;
      } catch (error) {
        if (!(error instanceof PreferenceStateValidationError)) throw error;
        review.preferenceFormationReason = error.message;
      }
    }
    const evaluation = { status: 'completed', reason: '', batchId: record.batchId, snapshot,
      runs: { judgment: record.run }, observations: record.observations, judgment };
    if (bound.state_family === 'relationship' && !job.extractedJudgment) {
      evaluation.counterpartRequests = queueCounterpartRelationshipRequests(repository, bound, evaluation);
    }
    const merged = { observations: record.observations };
    const accumulating = bound.state_family === 'preference' && (bound.representation_layer === 'inferred'
      || record.observations.some(observation => currentPreferenceBehavior(repository, observation)));
    if (!bound.metadata.eventGoalEvidence && !hasReportEvidence && review.status !== 'ready'
      && !['reported-preference-evidence-withdrawn', 'reported-dispute-already-recorded'].includes(review.reason)
      && !accumulating
      && !preferenceProposal) {
      return { ...fallbackRequest(repository, bound, review.reason), evaluation, merged, review };
    }
    const result = review.status === 'ready' ? proposeReportedStateFromReview({
      repository, reviewResult: review, reviewVersion: clean(reviewVersion) || STATE_JUDGMENT_VERSION,
      batchId: record.batchId, metadata: {
        stateAnalysisRequestId: bound.id,
        semanticMemoryId: context.draft?.id || '',
        ...(context.draft && { semanticMemorySnapshot: { title: context.draft.title, content: context.draft.content } }),
        ...(bound.metadata.eventGoalEvidence && { eventGoalEvidence: bound.metadata.eventGoalEvidence }),
        processorVersion: STATE_ANALYSIS_REQUEST_PROCESSOR_VERSION,
      },
    }) : null;
    const state = result?.proposal && repository.getReportedStateProposal(bound.agent_id, result.proposal.id);
    const written = state && appliedReportedStateMemory(repository, state);
    const storedValues = written ? previousIdentityValues(written) : [];
    const values = judgment.observations.flatMap(row => row.values || []).map(item => {
      const value = review.identityValues?.written.find(([origin]) => origin === item)?.[1];
      const index = value ? storedValues.findIndex(stored => isDeepStrictEqual(stored, value)) : -1;
      return index >= 0 ? { memoryId: written.id, index } : null;
    });
    const stateId = (state?.action === 'dispute' && written ? state.previousMemoryId : written?.id)
      || inferredPreference?.promotion?.memory?.id || preferenceProposal?.resultMemoryId || '';
    const targetEvidence = stateId || match.resolution === 'ambiguous' ? [] : materialized.flatMap(({ observation, evidence }) => {
      if (evidence?.kind === 'report') return evidence.memory ? [{ observationId: observation.id, reportId: evidence.memory.id }] : [];
      return accumulating && observation.qualification === 'qualified' ? [{ observationId: observation.id }] : [];
    });
    return { ...completeRequest(repository, bound, record, result, review, preferenceProposal,
      { stateId, values, ...(targetEvidence.length && { canonicalKey: bound.canonical_key,
        target: bound.targetSpec, world: snapshot.world, scopeKey: match.scopeKey || match.candidate?.scopeKey || ROOT_STATE_SCOPE_KEY,
        evidence: targetEvidence }) }, accumulating), evaluation, merged, review, inferredPreference };
  });
}

async function processClaimed(options, batch, staged) {
  const { repository, requestId, agentId, analysisExecution } = options;
  const request = repository.getStateAnalysisRequest(agentId, requestId);
  if (!request) throw new Error('State analysis request was not found.');
  if (request.status !== 'pending') return { status: 'already-resolved', reason: request.status, request, proposal: null };
  if (!supportedRequest(request)) return { status: 'unsupported', reason: request.state_family, request, proposal: null };
  if (request.subject_role === 'shared') return fallbackRequest(repository, request, 'reported-state-family-requires-individual-subject');

  const finished = Promise.withResolvers();
  async function attempt() {
    let retryStage = 'prepare-state-judgment';
    const waiting = response => ({ status: 'waiting-for-predecessor', ...response, request, proposal: null });
    try {
      const evidence = prepareEvidence(options, request);
      let job, preparationError;
      if (!evidence.problem && !hasExtractedRelationship(request)) {
        try { job = await prepareJob(options, evidence); }
        catch (error) { preparationError = error; }
      }
      const problem = evidence.problem || job?.problem;
      if (!job || problem) {
        // Even a failed preparation occupies its evidence position. Archive
        // results only bind to the live comparison after this turn is granted.
        const response = await batch.submit({ ...evidence, local: true, error: preparationError, finished: finished.promise });
        if (response.predecessorId) return waiting(response);
        if (problem) return fallbackRequest(repository, request, problem, 'cancelled');
        analysisExecution.assertCurrent();
        const current = repository.getStateAnalysisRequest(agentId, requestId);
        const fresh = prepareEvidence(options, current);
        if (fresh.problem) return fallbackRequest(repository, current, fresh.problem, 'cancelled');
        const { snapshot } = fresh;
        const draft = repository.materializeStateAnalysisMemory(agentId, requestId);
        if (draft) snapshot.world = memoryWorldScope(draft);
        let { judgment, canonicalKey, candidates } = prepareExtractedRelationship(repository, current, snapshot);
        const language = stateJudgmentLanguage(snapshot, current.state_family);
        const extractedJob = {
          ...fresh,
          context: { draft, candidates, defaultCanonicalKey: canonicalKey },
          material: analysisSourceMaterial({ ...snapshot, stateCandidates: [], semanticMemory: draft }),
          language,
          execution: analysisExecution,
          extractedJudgment: judgment,
        };
        if (hasNameAddressReviewCandidates(extractedJob, judgment)) {
          retryStage = 'name-address-review';
          const reviewed = await reviewStateIdentityBatch({
            entries: [{ job: extractedJob, judgment }],
            repository,
            agentId: current.agent_id,
            language,
            generator: options.generator,
            usageLedgerPath: options.usageLedgerPath,
          });
          if (reviewed.results[0].error) throw reviewed.results[0].error;
          judgment = reviewed.results[0].judgment;
          extractedJob.extractedJudgment = judgment;
        }
        analysisExecution.finishAnalysis();
        retryStage = 'apply-state-judgment';
        return applyJudgment(options, extractedJob, judgment, current.metadata.extractionReceipt || {});
      }

      if (staged) {
        const previousId = staged.scope.earlier.get(clean(staged.result.matchRef));
        const previous = previousId && repository.getStateAnalysisRequest(agentId, previousId);
        const target = previous?.metadata.stateJudgmentResult;
        if (previous && previous.status !== 'pending' && !target?.stateId && !target?.evidence?.length
          && staged.job.checkpoint.contractHash === job.checkpoint.contractHash && staged.scope.codec.isCurrent({ displayNames: false })) {
          // The old wire scope is only valid for auditing this unavailable
          // predecessor, not as a checkpoint for a new comparison.
          retryStage = 'bind-state-judgment';
          let judgment = bindStateJudgment(staged.result, staged.scope, job.snapshot, job.inputHash, request.state_family);
          if (judgment.match.predecessorId === previousId) {
            retryStage = 'name-address-review';
            const reviewed = await reviewStateIdentityBatch({
              entries: [{ job, judgment }],
              repository,
              agentId: job.request.agent_id,
              language: job.language,
              generator: options.generator,
              usageLedgerPath: options.usageLedgerPath,
            });
            if (reviewed.results[0].error) throw reviewed.results[0].error;
            judgment = reviewed.results[0].judgment;
            analysisExecution.finishAnalysis();
            retryStage = 'apply-state-judgment';
            return applyJudgment(options, job, judgment, { ...staged.generation, usage: null, costAmount: 0 });
          }
        }
      }

      const runInScope = AsyncLocalStorage.snapshot();
      const refresh = () => runInScope(() => {
        analysisExecution.refreshComparisons();
        const fresh = prepareEvidence(options, request);
        return fresh.problem ? fresh : prepareJob(options, fresh);
      });
      retryStage = 'state-judgment-dispatch';
      const response = await batch.submit({ ...job, finished: finished.promise, refresh });
      if (response.predecessorId) return waiting(response);
      job = response.job;
      if (response.reviewError) {
        if (!isStateAnalysisExecutionObsolete(response.reviewError) && response.stage1Checkpoint) {
          try {
            const { generation: stage1Generation, judgment: stage1Judgment } = response.stage1Checkpoint;
            job.checkpoint.save({
              ...stage1Generation,
              output: stage1Judgment,
              metadata: { ...stage1Generation.metadata, nameAddressReviewPending: true },
            });
          } catch (saveError) {
            if (isStateAnalysisExecutionObsolete(saveError)) throw saveError;
          }
        }
        retryStage = 'name-address-review';
        throw response.reviewError;
      }
      let generation = response.generation;
      let judgment = response.judgment ?? generation.output;
      if (response.result) {
        if (!response.judgment) {
          retryStage = 'bind-state-judgment';
          judgment = bindStateJudgment(response.result, response.scope, job.snapshot, job.inputHash, job.request.state_family);
          if (hasNameAddressReviewCandidates(job, judgment)) {
            retryStage = 'save-state-judgment-checkpoint';
            job.checkpoint.save({
              ...generation,
              output: judgment,
              metadata: { ...generation.metadata, nameAddressReviewPending: true },
            });
            retryStage = 'name-address-review';
            const reviewed = await reviewStateIdentityBatch({
              entries: [{ job, judgment }],
              repository,
              agentId: job.request.agent_id,
              language: job.language,
              generator: options.generator,
              usageLedgerPath: options.usageLedgerPath,
            });
            if (reviewed.results[0].error) throw reviewed.results[0].error;
            judgment = reviewed.results[0].judgment;
          }
          job.execution.finishAnalysis();
        }
        generation = stripPendingReviewFlag(generation);
        retryStage = 'save-state-judgment-checkpoint';
        job.checkpoint.save({ ...generation, output: judgment });
      } else if (generation?.metadata?.nameAddressReviewPending) {
        retryStage = 'name-address-review';
        const reviewed = await reviewStateIdentityBatch({
          entries: [{ job, judgment }],
          repository,
          agentId: job.request.agent_id,
          language: job.language,
          generator: options.generator,
          usageLedgerPath: options.usageLedgerPath,
        });
        if (reviewed.results[0].error) throw reviewed.results[0].error;
        judgment = reviewed.results[0].judgment;
        job.execution.finishAnalysis();
        generation = stripPendingReviewFlag(generation);
        retryStage = 'save-state-judgment-checkpoint';
        job.checkpoint.save({ ...generation, output: judgment });
      }
      retryStage = 'apply-state-judgment';
      return applyJudgment(options, job, judgment, generation);
    } catch (error) {
      assertEventSourceExecutionCurrent();
      if (isStateAnalysisExecutionObsolete(error)) throw error;
      return retryOrFallbackRequest(repository, request, error, retryStage);
    }
  }

  let result;
  try { return result = await attempt(); }
  finally { finished.resolve(result || { request: repository.getStateAnalysisRequest(agentId, requestId) }); }
}

function makeBatch(options, requestIds) {
  return createStateJudgmentBatch({ ...options.firstStageBatchOptions, generator: options.generator,
    agentId: options.agentId, usageLedgerPath: options.usageLedgerPath, requestIds });
}

const attemptSummary = result => ({ status: result.status, reason: clean(result.reason),
  attemptCount: Number(result.attemptCount || result.request?.metadata?.attemptCount || 0), failure: result.failure || null });

export async function processStateAnalysisRequest(options = {}) {
  const batch = makeBatch(options, [options.requestId]);
  return withStateAnalysisExecution(options, async claimed => {
    try { return await processClaimed(claimed, batch); }
    finally { batch.complete(options.requestId); }
  });
}

export async function processPendingStateAnalysisRequests({ maxRequests = DEFAULT_MAXIMUM_STATE_REQUESTS, onProposal, ...options } = {}) {
  const { repository, generator } = options;
  const agentId = clean(options.agentId);
  const maximum = Number(maxRequests);
  if (!repository || !agentId) throw new Error('State analysis requires a repository and Agent.');
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > DEFAULT_MAXIMUM_STATE_REQUESTS) {
    throw new Error('State analysis batch processing requires maxRequests between 1 and 500.');
  }
  if (typeof generator !== 'function') throw new Error('State analysis batch processing requires a generator.');
  options.agentId = agentId;
  const requests = [];
  const stateFamilies = Object.keys(STATE_FAMILY_POLICY);
  let after;
  while (requests.length < maximum) {
    const page = repository.listStateAnalysisRequests(agentId, {
      statuses: ['pending'], stateFamilies, limit: DEFAULT_MAXIMUM_STATE_REQUESTS, after,
    });
    requests.push(...page.filter(supportedRequest).slice(0, maximum - requests.length));
    if (page.length < DEFAULT_MAXIMUM_STATE_REQUESTS) break;
    after = page.at(-1);
  }
  const results = [];
  if (requests.length) {
    const ids = requests.map(request => request.id);
    const batch = makeBatch(options, ids);
    let proposalOrder = ids;
    const settled = await withStateAnalysisExecutions(options, ids, claimed => processClaimed(claimed, batch), {
      prepare: (claimed, assertLeaseAndEvidence) => prepareDraftEmbeddings(options, claimed, assertLeaseAndEvidence),
      onSettled: id => batch.complete(id),
      async finalize(initial, resume) {
        const outcomes = new Map(ids.map((id, index) => [id, initial[index]]));
        const lanes = batch.orderedRequestLanes();
        const ordered = new Set(lanes.flat());
        lanes.push(...ids.filter(id => !ordered.has(id)).map(id => [id]));
        proposalOrder = lanes.flat();
        const resolved = new Map();
        await batch.recoverLanes(lanes, async lane => {
          let unsettled;
          for (const id of lane) {
            const attempts = [];
            const failure = error => {
              assertEventSourceExecutionCurrent();
              return { status: 'retryable-failure', reason: error.message, request: repository.getStateAnalysisRequest(agentId, id) };
            };
            const outcome = outcomes.get(id);
            let result = outcome.status === 'fulfilled' ? outcome.value : failure(outcome.reason);
            let automaticRetries = 0;
            while (['retry-pending', 'waiting-for-predecessor'].includes(result.status)) {
              if (unsettled) {
                result = { status: 'deferred', reason: 'state-analysis-predecessor-pending',
                  request: repository.getStateAnalysisRequest(agentId, id), proposal: null };
                break;
              }
              if (result.status === 'retry-pending') { attempts.push(attemptSummary(result)); automaticRetries++; }
              const retry = makeBatch(options, [id]);
              const staged = result.staged;
              try { result = await resume(id, claimed => processClaimed(claimed, retry, staged)); }
              catch (error) { result = failure(error); }
              finally { retry.complete(id); }
            }
            attempts.push(attemptSummary(result));
            if (!result.request || result.request.status === 'pending') unsettled = true;
            resolved.set(id, { ...result, automaticRetries, attempts });
          }
        });
        return ids.map(id => ({ status: 'fulfilled', value: resolved.get(id) }));
      },
    });
    const groupResults = new Map(ids.map((id, index) => {
      const result = settled[index].value;
      return [id, result.attempts ? result : { ...result, automaticRetries: 0, attempts: [attemptSummary(result)] }];
    }));
    results.push(...groupResults.values());
    for (const id of proposalOrder) {
      const proposal = groupResults.get(id).proposal;
      if (proposal) await onProposal?.(proposal);
    }
  }
  const counts = Object.fromEntries(['proposal-pending', 'completed-without-proposal', 'provisional-review', 'retry-pending',
    'retryable-failure', 'blocked', 'already-resolved', 'deferred'].map(status => [status, results.filter(result => result.status === status).length]));
  return {
    status: !results.length ? 'empty' : counts.deferred === results.length ? 'deferred'
      : counts['retryable-failure'] || counts.blocked || results.some(result => result.request?.status === 'failed')
        ? 'partial-failure' : 'completed',
    processorVersion: STATE_ANALYSIS_REQUEST_PROCESSOR_VERSION, agentId, maxRequests: maximum, selected: requests.length,
    automaticRetries: results.reduce((total, result) => total+result.automaticRetries, 0),
    retriesScheduled: counts['retry-pending'], sentToReview: counts['provisional-review'], counts, results,
  };
}
