import { isDeepStrictEqual } from 'node:util';
import { aggregateComparableSourceOrder, compareSourceOrders, ROOT_STATE_SCOPE_KEY, executionEventSourceView,
  isCurrentEvidenceSource, isReportedStateActionAllowedForFamily,
  isRepeatedReportedStateClosure, readReportedStateDraft, withdrawnReportedPreferenceSources,
  isCurrentDisputeAnchor, memoryWorldsCompatible, preferenceInferenceWasWithdrawn, proposePreferenceState,
  currentEstablishedPreference, reconcilePreferenceEstablishedPromotion,
  isPreferenceBehaviorObservation, modelCalendarFields, relationshipComparisonVersion,
  sourceCalendarTimeKnown } from '@suzu-memory/core';
import { preferenceProofCounts, satisfiesPreferenceProof } from './preference-proof.mjs';
import { currentPreferenceBehavior, preferenceObservationProof } from './preference-snapshot.mjs';
import { STATE_FAMILY_POLICY, stateJudgmentLayer, hasKnownRelationshipType } from './state-family-policy.mjs';
import { currentStateComparison, stateCandidateView, stateTargetsCompatible, storedTarget } from './state-memory-candidates.mjs';
import { draftStateJudgment, previousIdentityValues, readStateJudgment, stateJudgmentHash } from './state-judgment-storage.mjs';
import { bindStateJudgment, comparable, linkMatchesTarget, ongoingSetting } from './state-judgment-binding.mjs';

export { bindStateJudgment };

const clean = value => String(value ?? '').trim();
const unique = values => [...new Set(values)];

function targetScope(request, canonicalKey, scopeKey, world) {
  return { ...world, agentId: request.agent_id, subjectRole: request.subject_role, subjectKey: request.subject_key,
    canonicalKey, stateFamily: request.state_family,
    representationLayer: stateJudgmentLayer(request), stateScopeKey: scopeKey, includeHistorical: true, includeDisputed: true };
}

function changedComparison() {
  return Object.assign(new Error('State comparison version changed during judgment.'), { code: 'STATE_ANALYSIS_INPUT_CHANGED' });
}

function earlierEvidenceTargetIsCurrent(repository, previous, target, world, sourceView) {
  if (!target.canonicalKey || target.canonicalKey !== previous.canonical_key
    || !memoryWorldsCompatible(target.world, world, { allowRealSpaces: true })) return false;
  return target.evidence?.some(({ observationId, reportId }) => {
    const observation = repository.getStateEvidenceObservation(previous.agent_id, observationId);
    if (observation?.lifecycle !== 'current' || observation.qualification !== 'qualified'
      || observation.canonical_key !== target.canonicalKey || observation.payload.analysisRequest?.id !== previous.id
      || sourceView && !sourceView.observationIds.has(observationId)) return false;
    if (reportId) {
      const report = repository.getMemory(reportId);
      if (report?.status !== 'active' || sourceView && !sourceView.allows(report)) return false;
    }
    const evidence = repository.getMemory(observation.memory_id);
    const activeSources = new Set(repository.listMemorySources(observation.memory_id)
      .filter(source => isCurrentEvidenceSource(evidence, source)
        && (evidence.kind !== 'utterance' || source.content === evidence.content)
        && (!sourceView || sourceView.sourceIds.has(source.id))).map(source => source.id));
    return observation.sourceIds.length > 0 && observation.sourceIds.every(id => activeSources.has(id));
  });
}

function relationshipViewMatches(view, row) {
  return !view || view.relationType === row.relationType
    && (!view.roleCode || view.roleCode === row.roleCode)
    && (!view.namingType || view.namingType === row.namingType)
    && (!view.expressedDirection || view.expressedDirection === row.direction);
}

function availablePreferenceBehavior(repository, observation, sourceView, snapshot, memory) {
  if (!isPreferenceBehaviorObservation(observation, sourceView)) return false;
  const compared = snapshot?.comparisonMemories?.find(item => item.id === observation.memory_id);
  return compared && observation.sourceIds.every(id => compared.sourceIds.includes(id))
    ? (!memory || memory.status === 'active')
    : currentPreferenceBehavior(repository, observation, sourceView, memory);
}

export function resolveStateJudgmentMatch(repository, request, input, snapshot, comparisons) {
  const match = input.match;
  const rationale = input.observations.find(row => row.reason && row.verdict !== 'protected')?.reason || '';
  const reason = match.reasonCode || (match.resolution === 'ambiguous' ? 'state-target-ambiguous' : rationale);
  if (match.resolution !== 'matched') return { resolution: match.resolution, reason, rationale };
  const matched = (current, anchor, fields) => {
    const relationship = request.state_family === 'relationship' && readReportedStateDraft(current || anchor).relationshipView;
    if (relationship) {
      const assertions = input.observations.filter(row => row.direct && row.verdict === 'assertion'
        && comparable.has(row.targetMatch) && hasKnownRelationshipType(row)
        && !['counterpart_to_holder', 'unknown'].includes(row.direction));
      if (assertions.length && !assertions.some(row => relationshipViewMatches(relationship, row))) {
        return { resolution: 'ambiguous', reason: 'relationship-state-dimension-mismatch', rationale };
      }
    }
    return { resolution: 'matched', reason, rationale, current, ...fields, ...(relationship && { relationship }) };
  };
  let candidate = match.candidate;
  if (candidate?.extractedComparison) {
    const { memoryId, canonicalKey, scopeKey, state } = candidate.extractedComparison;
    // Earlier queued archive results only recorded the selected memory ID.
    const legacy = !canonicalKey && repository.getMemory(memoryId);
    const unavailable = { resolution: 'ambiguous', reason: 'relationship-comparison-changed-since-extraction', rationale };
    if (!canonicalKey && !legacy) return unavailable;
    const scope = targetScope(request, canonicalKey || legacy.canonical_key, scopeKey || legacy.state_scope_key, snapshot.world);
    let current;
    try { current = currentStateComparison(repository, { ...scope, includeHistorical: false }); }
    catch (error) {
      if (error.code === 'EVENT_SOURCE_TASK_DEFERRED') return unavailable;
      throw error;
    }
    if (current?.id !== memoryId || current.valid_to || !stateTargetsCompatible(request, storedTarget(current))
      || (state && relationshipComparisonVersion(current) !== state)) return unavailable;
    const view = { id: current.id, canonicalKey: current.canonical_key };
    return matched(current, current, { candidate: { anchor: view, current: view, scopeKey: current.state_scope_key } });
  }
  const sourceView = executionEventSourceView(repository, request.agent_id);
  if (match.predecessorId) {
    const unavailable = { resolution: 'ambiguous', reason: 'earlier-state-unavailable', rationale };
    const previous = repository.getStateAnalysisRequest(request.agent_id, match.predecessorId);
    const prior = previous?.status === 'completed' && previous.metadata?.stateJudgmentResult;
    if (!prior) return unavailable;
    if (!prior.stateId) {
      if (previous.state_family !== request.state_family
        || previous.subject_role !== request.subject_role || previous.subject_key !== request.subject_key
        || stateJudgmentLayer(previous) !== stateJudgmentLayer(request)
        || !stateTargetsCompatible(request, prior.target)
        || !earlierEvidenceTargetIsCurrent(repository, previous, prior, snapshot.world, sourceView)) return unavailable;
      const { canonicalKey, scopeKey } = prior;
      const current = currentStateComparison(repository, targetScope(request, canonicalKey, scopeKey, snapshot.world));
      // An evidence-only target can already have a state. Apply transitions
      // against the version presented in this request.
      const compared = current && comparisons.find(item => item.current?.id === current.id);
      if (current && (!compared || !isDeepStrictEqual(stateCandidateView(repository, current), compared.current))) {
        throw changedComparison();
      }
      return matched(current, null, { canonicalKey, scopeKey, candidate: compared, predecessorId: match.predecessorId });
    }
    const node = repository.getMemory(prior.stateId);
    if (!node || node.status === 'deleted' || request.state_family === 'relationship'
      && !stateTargetsCompatible(request, storedTarget(node))) return unavailable;
    const view = stateCandidateView(repository, node);
    const crossesReportBoundary = request.state_family === 'preference'
      && (stateJudgmentLayer(request) === 'reported') !== (node.representation_layer === 'reported');
    candidate = { anchor: view, current: crossesReportBoundary ? null : view, scopeKey: node.state_scope_key };
  }
  const current = currentStateComparison(repository, targetScope(request, candidate.anchor.canonicalKey, candidate.scopeKey, snapshot.world));
  const retained = repository.getMemory(candidate.anchor.id);
  if (!retained || retained.status === 'deleted' || sourceView && (!sourceView.allows(retained) || current && !sourceView.allows(current))) {
    throw changedComparison();
  }
  if (request.state_family === 'relationship'
    && [retained, current].some(state => state && !stateTargetsCompatible(request, storedTarget(state)))) throw changedComparison();
  if (candidate.observationId) {
    const observation = repository.getStateEvidenceObservation(request.agent_id, candidate.observationId);
    if (!availablePreferenceBehavior(repository, observation, sourceView, snapshot, retained) || observation.canonical_key !== candidate.anchor.canonicalKey
      || !memoryWorldsCompatible(snapshot.world, observation.world, { allowRealSpaces: true })) throw changedComparison();
  }
  if ((current?.id || '') !== (candidate.current?.id || '')
    || current && !isDeepStrictEqual(stateCandidateView(repository, current), candidate.current)) throw changedComparison();
  return matched(current, retained, { candidate, predecessorId: match.predecessorId });
}

const draftActions = new Set(['create', 'reinforce', 'supersede', 'narrow_scope', 'add_scoped_exception', 'pause', 'resume', 'dispute']);
const comparableStance = new Set(['affirm', 'deny', 'conditional', 'mixed', 'deprioritize']);
const terminal = new Set(['complete', 'cancel', 'end', 'interrupt', 'correct_attribution']);
const endedGoalPhases = { completed: 'complete', cancelled: 'cancel', abandoned: 'cancel' };
const goalPhaseByAction = { pause: 'paused', resume: 'active', progress_update: 'in_progress' };

function endingAction(family, row) {
  if (terminal.has(row.change)) return row.change === 'end' ? STATE_FAMILY_POLICY[family].end : row.change;
  return family === 'goal' ? endedGoalPhases[row.phase] : undefined;
}

function canEndCurrent(family, current, action) {
  return current && isReportedStateActionAllowedForFamily(action, family)
    && (current.status !== 'superseded' || isRepeatedReportedStateClosure(current, action));
}

function reportable(family, row, current, relationship) {
  const stanceSupported = comparableStance.has(row.stance) || STATE_FAMILY_POLICY[family].otherStances?.includes(row.stance);
  const ending = endingAction(family, row);
  const openCurrent = current && current.status !== 'superseded';
  const changesPriorState = row.time === 'past' && (ending
    ? canEndCurrent(family, current, ending) : openCurrent && row.change === 'update');
  if (row.verdict !== 'assertion' || !row.direct || !comparable.has(row.targetMatch)
    || !stanceSupported || (!changesPriorState && !ongoingSetting(family, row) && !STATE_FAMILY_POLICY[family].times.includes(row.time))) return false;
  if (family === 'identity') return row.sensitivity !== 'unknown' && (row.value || row.values.length || ending);
  if (!row.value && !ending) return false;
  if (family === 'goal') {
    if (['subject', 'shared'].includes(row.responsibility)) {
      return ['intention', 'plan', 'commitment', 'open_loop'].includes(row.intent) || Boolean(ending);
    }
    if (row.responsibility === 'other') {
      return row.intent === 'open_loop'
        || Boolean(ending && current && (current.kind === 'open_loop'
          || readReportedStateDraft(current).goalClaim?.intentionLevel === 'open_loop'));
    }
    return false;
  }
  if (family === 'habit') return ['habitual', 'repeated', 'interrupted', 'stopped'].includes(row.pattern);
  if (family === 'preference') return ['affirm', 'deny'].includes(row.stance) && row.scopeKind !== 'unknown'
    && (row.scopeKind !== 'context_only' || Boolean(row.scope));
  if (family === 'relationship') {
    return !['counterpart_to_holder', 'unknown'].includes(row.direction) && hasKnownRelationshipType(row)
      && relationshipViewMatches(relationship, row);
  }
  if (family === 'affective_association') return Boolean(row.emotion) && row.intensity !== 'unknown'
    && row.valence !== 'unknown';
  if (family === 'self_concept') return row.expression !== 'unknown';
  return true;
}

function linkToCurrent(row, judgment, match) {
  return judgment.links.find(link => link.from === row.memoryId
    && linkMatchesTarget(link, match)) || null;
}

function reportedAction(family, row, match, link, scopeKey, target) {
  const { current } = match;
  const ending = endingAction(family, row);
  if (!current) {
    if (family === 'preference' && match.candidate?.anchor.representationLayer === 'established'
      && row.stance === 'deny' && row.time === 'current' && row.change === 'end') return 'create';
    return ending || terminal.has(row.change) || row.time === 'past' ? null : 'create';
  }
  if (!link) {
    if (match.resolution !== 'matched' || row.targetMatch !== 'exact') return null;
    if (ending) return canEndCurrent(family, current, ending) ? ending : null;
    if (family === 'goal' && row.time !== 'past' && ['pause', 'resume', 'progress'].includes(row.change)) {
      return row.change === 'progress' ? 'progress_update' : row.change;
    }
    if (row.change === 'update' && isReportedStateActionAllowedForFamily('supersede', family)) {
      return 'supersede';
    }
    return null;
  }
  if (['none', 'unknown'].includes(link.overlap) || ['unrelated', 'unknown'].includes(link.relation)) return null;
  if (ending) return link.overlap === 'exact' && canEndCurrent(family, current, ending) ? ending : null;
  const explicitReplacement = !match.predecessorId && row.targetMatch === 'exact' && row.change === 'update';
  if (link.relation === 'replaces' && (explicitReplacement || link.overlap === 'exact' && ['update','clarify','widen'].includes(row.change)
    || family === 'identity' && row.values.length)) return 'supersede';
  if (link.relation === 'conflicts') {
    const identity = readReportedStateDraft(current).identityClaim;
    const sameSingleSlot = link.overlap === 'partial' && match.resolution === 'matched' && row.targetMatch === 'exact'
      && ['affirm', 'deny'].includes(row.stance) && ['current', 'timeless'].includes(row.time)
      && family === 'identity' && target.fieldCardinality === 'single' && identity?.fieldCardinality === 'single'
      && identity.identityField === target.identityField && (match.predecessorId || current.id === match.candidate?.anchor.id);
    if (link.overlap !== 'exact' && !sameSingleSlot) return null;
    if (['update', 'clarify'].includes(row.change)) return 'supersede';
    return row.time !== 'past' && ['none', 'unknown'].includes(row.change)
      && (current.status === 'active' || isCurrentDisputeAnchor(current)) ? 'dispute' : null;
  }
  if (row.time === 'past') return null;
  if (family === 'goal' && ['pause', 'resume', 'progress'].includes(row.change)) {
    return row.change === 'progress' ? 'progress_update' : row.change;
  }
  if (link.relation === 'narrows' && link.overlap === 'partial' && scopeKey === ROOT_STATE_SCOPE_KEY
    && row.scope && ['affirm', 'deny'].includes(row.stance)) {
    const prior = readReportedStateDraft(current);
    const polarity = family === 'preference' ? { positive: 'affirm', negative: 'deny' }[prior.preferenceClaim?.polarity]
      : family === 'disposition' ? { present: 'affirm', absent: 'deny' }[prior.dispositionClaim?.presence] : undefined;
    if (polarity && polarity !== row.stance) return 'add_scoped_exception';
  }
  if (link.relation === 'narrows' && link.overlap === 'partial' && row.change === 'narrow'
    && isReportedStateActionAllowedForFamily('narrow_scope', family)) return 'narrow_scope';
  if (link.relation === 'broadens' && link.overlap === 'partial' && row.change === 'widen'
    && isReportedStateActionAllowedForFamily('supersede', family)) return 'supersede';
  if (link.relation === 'adds_value' && family === 'identity') return 'supersede';
  if (family === 'goal' && link.relation === 'narrows') return 'progress_update';
  if (['supports', 'equivalent', 'complements'].includes(link.relation)) return 'reinforce';
  return null;
}

function findPriorStateMemory(repository, agentId, current, targetMemoryId) {
  if (!current || !targetMemoryId) return null;
  const visited = new Set();
  let cursor = current;
  while (cursor && !visited.has(cursor.id)) {
    if (cursor.id === targetMemoryId) return cursor;
    visited.add(cursor.id);
    const proposalId = cursor.metadata?.reportedStateProposalId;
    const proposal = proposalId ? repository.getReportedStateProposal(agentId, proposalId) : null;
    const previousId = (proposal && proposal.action !== 'dispute' && proposal.previousMemoryId)
      || cursor.metadata?.reportedStatePreviousMemoryId
      || repository.database.prepare(`SELECT to_memory_id FROM memory_edges
        WHERE agent_id = ? AND from_memory_id = ? AND relation = 'supersedes'
        ORDER BY rowid DESC LIMIT 1`).get(agentId, cursor.id)?.to_memory_id
      || '';
    const previous = previousId ? repository.getMemory(previousId) : null;
    cursor = previous && previous.agent_id === agentId && previous.state_family === current.state_family
      ? previous : null;
  }
  return null;
}

function resolvePriorIdentityValueIndex(repository, agentId, current, previous, ref) {
  if (!ref || !current) return -1;
  if (ref.memoryId === current.id) {
    return Number.isInteger(ref.index) && ref.index >= 0 && ref.index < previous.length ? ref.index : -1;
  }
  const ancestor = findPriorStateMemory(repository, agentId, current, ref.memoryId);
  if (!ancestor) return -1;
  const priorValue = previousIdentityValues(ancestor)[ref.index];
  return priorValue ? previous.findIndex(value => isDeepStrictEqual(value, priorValue)) : -1;
}

function resolveIdentityValues(repository, request, row, match) {
  const previous = previousIdentityValues(match.current);
  const all = new Map(previous.map((value, index) => [index, value]));
  const written = [];
  for (const item of row.values) {
    let ref = item.priorValueRef;
    if (ref?.previousRequestId) {
      const earlier = repository.getStateAnalysisRequest(request.agent_id, ref.previousRequestId);
      ref = earlier?.metadata?.stateJudgmentResult?.values?.[ref.position];
    }
    const targetIndex = resolvePriorIdentityValueIndex(repository, request.agent_id, match.current, previous, ref);
    const prior = targetIndex >= 0 ? previous[targetIndex] : null;
    const next = { valueText: clean(item.value), valueScope: clean(item.scope),
      ...(item.valuePersonSpans && { valuePersonSpans: item.valuePersonSpans }),
      ...(item.scopePersonSpans && { scopePersonSpans: item.scopePersonSpans }) };
    if (item.change === 'add' && item.stance === 'affirm' && next.valueText) {
      const index = [...all].find(([, value]) => isDeepStrictEqual(value, next))?.[0]
        ?? Math.max(-1, ...all.keys())+1;
      all.set(index, next);
      written.push([item, next]);
    } else if (prior && all.has(targetIndex) && ['remove', 'replace', 'keep'].includes(item.change)) {
      if (item.change === 'remove') all.delete(targetIndex);
      if (item.change === 'replace' && item.stance === 'affirm' && next.valueText) {
        all.set(targetIndex, next);
        written.push([item, next]);
      }
      if (item.change === 'keep') written.push([item, prior]);
    }
  }
  return { values: [...all.values()], written, changed: !isDeepStrictEqual([...all.values()], previous) };
}

function resolveSimultaneousReports(peers, links, snapshot, actions) {
  const ids = new Set(peers.map(row => row.memoryId));
  const replaced = new Set(links.filter(link => link.relation === 'replaces' && link.overlap === 'exact'
    && ids.has(link.from)).map(link => link.to.memoryId));
  const remaining = peers.filter(row => !replaced.has(row.memoryId));
  if (remaining.length < 2) return remaining[0];

  // A shared import time may still cover distinct, explicitly dated utterances.
  const dates = new Map(snapshot.sourceRecords.map(source => [source.id, Date.parse(source.occurredAt)]));
  const times = remaining.map(row => row.sourceIds.length === 1 ? dates.get(row.sourceIds[0]) : NaN);
  const latest = Math.max(...times);
  const tied = Number.isFinite(latest) ? remaining.filter((_, index) => times[index] === latest) : remaining;
  if (tied.length === 1) return tied[0];

  // Only equivalent claims may use snapshot order to choose a representative.
  const claim = ({ memoryId, sourceIds, confidence, reason, ...fields }) => fields;
  const first = claim(tied[0]);
  if (tied.some(row => actions.get(row.memoryId) !== actions.get(tied[0].memoryId)
    || !isDeepStrictEqual(first, claim(row)))) return null;
  const byId = new Map(tied.map(row => [row.memoryId, row]));
  return byId.get(snapshot.memories.find(memory => byId.has(memory.id)).id);
}

export function formReportedState(repository, request, snapshot, judgment, match, record, semantic) {
  const family = request.state_family;
  const result = reason => ({ status: 'skipped', reason, representationLayer: 'reported' });
  if (match.resolution === 'ambiguous') return result(match.reason || 'state-target-ambiguous');
  const scopeKey = match.scopeKey || match.candidate?.scopeKey || ROOT_STATE_SCOPE_KEY;
  if (stateJudgmentLayer(request) === 'inferred') {
    if (!judgment.observations.some(row => row.direct && row.verdict === 'assertion')) return result('state-evidence-awaits-formation');
    // A direct report can arrive through a behavioral intake. Only a reported
    // version that was present in the comparison can be changed by this judgment.
    const current = repository.getCurrentCanonicalMemory({ ...targetScope(request, request.canonical_key, scopeKey, snapshot.world),
      representationLayer: 'reported' });
    const version = current && stateCandidateView(repository, current);
    if (version && ![match.candidate?.anchor, match.candidate?.current].some(view => isDeepStrictEqual(view, version))) {
      return result('reported-version-outside-comparison');
    }
    match = { ...match, current };
  }
  // An evidence-only anchor supplies the target identity. Transitions use the actual reported version.
  const { current } = match;
  const eventFollowUp = Boolean(request.metadata.eventGoalEvidence);
  if (eventFollowUp && (!current || current.canonical_key !== request.canonical_key)) {
    return result('event-goal-target-not-matched');
  }
  const byMemory = new Map(record.observations.map(item => [item.memory_id, item]));
  const calendarOrderKey = memoryId => {
    const observation = byMemory.get(memoryId);
    return observation?.payload?.sourceTimeKnown === false ? '' : (observation?.observed_at || '');
  };
  const candidates = judgment.observations.filter(row => byMemory.get(row.memoryId)?.qualification === 'qualified'
    && reportable(family, row, current, match.relationship))
    .sort((a, b) => calendarOrderKey(b.memoryId).localeCompare(calendarOrderKey(a.memoryId)));
  if (!candidates.length) return result(judgment.match.reasonCode === 'model-returned-no-observations'
    ? judgment.match.reasonCode : 'no-qualified-direct-state-evidence');
  const actions = new Map();
  let latest;
  for (const item of candidates) {
    const time = calendarOrderKey(item.memoryId);
    if (actions.size && time !== latest) break;
    const action = reportedAction(family, item, match, current ? linkToCurrent(item, judgment, match) : null, scopeKey, snapshot.target);
    if (!action || (eventFollowUp && !['complete', 'cancel'].includes(action))) continue;
    latest = time;
    actions.set(item.memoryId, action);
  }
  if (!actions.size) return result('state-transition-evidence-incomplete');
  const peers = candidates.filter(item => actions.has(item.memoryId));
  const row = peers.length === 1 ? peers[0] : resolveSimultaneousReports(peers, judgment.links, snapshot, actions);
  if (!row) return result('conflicting-state-evidence');
  let action = actions.get(row.memoryId);
  const selected = byMemory.get(row.memoryId);
  if (current && action === 'supersede' && !sourceCalendarTimeKnown(current) && selected.payload?.sourceTimeKnown === false) {
    const currentOrder = aggregateComparableSourceOrder(repository.listMemorySources(current.id));
    const incomingOrder = aggregateComparableSourceOrder(selected.sourceIds.map(id => repository.getSource(id)).filter(Boolean));
    const currentLink = linkToCurrent(row, judgment, match);
    const hasExplicitRevision = currentLink?.relation === 'replaces'
      || ['update', 'clarify', 'widen', 'narrow', 'end', 'complete', 'cancel', 'interrupt', 'correct_attribution'].includes(row.change);
    if (compareSourceOrders(currentOrder, incomingOrder) === 'conflict' && !hasExplicitRevision) {
      action = 'dispute';
    }
  }
  if (action === 'dispute' && repository.hasReportedDisputeForSources(request.agent_id, current.id, selected.sourceIds)) {
    return result('reported-dispute-already-recorded');
  }
  if (family === 'preference') {
    const withdrawn = withdrawnReportedPreferenceSources(repository, {
      agentId: request.agent_id, subjectRole: request.subject_role, subjectKey: request.subject_key,
      canonicalKey: request.canonical_key, stateLabel: request.target_label, world: snapshot.world,
    });
    if (selected.sourceIds.some(id => withdrawn.has(id))) return result('reported-preference-evidence-withdrawn');
  }
  const hasUnresolvedPeer = !['update', 'correct_attribution'].includes(row.change)
    && judgment.links.some(item => item.relation === 'conflicts' && item.to.memoryId
      && (item.from === row.memoryId || item.to.memoryId === row.memoryId));
  if (hasUnresolvedPeer && action !== 'dispute') return result('conflicting-state-evidence');
  let draft = row;
  if (family === 'preference' && action === 'reinforce') {
    const currentScope = readReportedStateDraft(current).preferenceClaim?.scope;
    if (currentScope) draft = { ...draft, scopeKind: currentScope.kind, scope: currentScope.context || '', storedPreferenceScope: currentScope };
  }
  let identityValues;
  if (family === 'identity' && snapshot.target.fieldCardinality === 'multi_item' && draftActions.has(action) && action !== 'dispute') {
    identityValues = resolveIdentityValues(repository, request, row, match);
    const rejectedAll = row.values.length > 0
      && row.values.every(item => !clean(item.value) && item.stance === 'uncertain' && item.change === 'unknown');
    if (!identityValues.values.length && identityValues.changed && current) action = 'retire';
    else if (!identityValues.values.length) {
      return result(rejectedAll ? 'no-qualified-direct-state-evidence' : 'identity-value-reference-unresolved');
    } else if (current && !identityValues.changed && !identityValues.written.length) {
      return result(rejectedAll ? 'no-qualified-direct-state-evidence' : 'identity-value-reference-unresolved');
    } else if (identityValues.changed && current) action = 'supersede';
    draft = { ...row, values: identityValues.values };
  }
  if (family === 'goal' && goalPhaseByAction[action]) draft = { ...draft, time: 'current', phase: goalPhaseByAction[action] };
  if (row.time === 'future' && ['identity', 'relationship'].includes(family)) draft = { ...draft, time: 'current' };
  const supporting = [selected];
  for (const peer of candidates) {
    if (peer === row || action === 'dispute') continue;
    if (family === 'relationship' && (peer.relationType !== row.relationType
      || peer.roleCode !== row.roleCode || peer.direction !== row.direction)) continue;
    if (judgment.links.some(item => item.to.memoryId && ['supports', 'equivalent', 'complements', 'adds_value'].includes(item.relation)
      && ((item.from === peer.memoryId && item.to.memoryId === row.memoryId)
        || (item.from === row.memoryId && item.to.memoryId === peer.memoryId)))) supporting.push(byMemory.get(peer.memoryId));
  }
  const target = { ...snapshot.target,
    ...(family === 'relationship' && { relationshipDimension: row.relationType, direction: row.direction,
      roleCode: row.roleCode || undefined }),
    stateFamily: family, currentRepresentationLayer: 'reported', stateScopeKey: scopeKey,
    canonicalKey: request.canonical_key };
  const priorGoal = action === 'progress_update' ? readReportedStateDraft(current).goalClaim : null;
  const calendarFields = ['eventDate', 'eventStart', 'eventEnd', 'eventTimeRange'];
  const advancesGoal = action === 'progress_update' && (current.state_phase !== 'in_progress'
    || clean(priorGoal?.text) !== row.value
    || !isDeepStrictEqual(repository.listMemoryPersonSpans(current.id).content, row.valuePersonSpans || [])
    || Object.entries(modelCalendarFields(semantic, calendarFields)).some(([key, value]) => calendarFields.includes(key)
      && value && !isDeepStrictEqual(value, modelCalendarFields(current, [key])[key])));
  const proposedState = (draftActions.has(action) || advancesGoal) ? draftStateJudgment({
    family, row: draft, target, observation: selected, evidence: supporting, current: advancesGoal ? current : null,
  }) : null;
  return { status: 'ready', action, stage: 'proposal', representationLayer: 'reported',
    currentStateId: current?.id || '', selectedObservationId: selected.id,
    consideredObservationIds: supporting.map(item => item.id), proposedState,
    snapshot: { agentId: request.agent_id, target, currentState: current, observations: supporting },
    identityValues };
}

export function applyPreferenceJudgment(repository, request, judgment, world, snapshot) {
  const agentId = request.agent_id;
  const subjectRole = request.subject_role, subjectKey = request.subject_key, canonicalKey = request.canonical_key;
  const target = { ...world, agentId, subjectRole, subjectKey, canonicalKey };
  const established = currentEstablishedPreference(repository, target);
  const promotion = reconcilePreferenceEstablishedPromotion(repository, target);
  if (established || promotion?.memory) return { proposal: null, promotion,
    preview: { status: promotion?.status || 'established', ...promotion?.proposal?.metadata.preferencePromotionApplication?.metrics } };
  const formation = judgment.formation;
  if (!formation) return { proposal: null, preview: { status: 'behavior-only' } };
  const memoryIds = unique([...formation.supportIds, ...formation.oppositionIds]);
  const observations = memoryIds.length ? repository.listStateEvidenceObservations(agentId, { world, subjectRole, subjectKey,
    canonicalKey, memoryIds, stateFamily: 'preference', qualifications: ['qualified'], activeMemory: true, limit: Infinity }) : [];
  const sourceView = executionEventSourceView(repository, agentId);
  const byMemory = new Map();
  for (const item of observations) if (!byMemory.has(item.memory_id) && availablePreferenceBehavior(repository, item, sourceView, snapshot)) {
    byMemory.set(item.memory_id, item);
  }
  const support = formation.supportIds.map(id => byMemory.get(id)).filter(item => item?.effective_direction === 'support');
  const opposition = formation.oppositionIds.map(id => byMemory.get(id)).filter(item => item?.effective_direction === 'opposition');
  const supportProof = new Map(support.map(item => [item.id, preferenceObservationProof(repository, item, sourceView)]));
  const proof = preferenceProofCounts([...supportProof.values()], repository.timeZone);
  const level = formation.level;
  const preview = { ...proof, status: 'behavior-only' };
  if (!satisfiesPreferenceProof(level, proof) || !support.length && !opposition.length) return { proposal: null, preview };
  const entries = unique([...support, ...opposition]);
  if (preferenceInferenceWasWithdrawn(repository, target, entries.flatMap(item => item.sourceIds))) {
    return { proposal: null, preview };
  }
  const current = repository.getCurrentCanonicalMemory({ ...world, agentId, subjectRole, subjectKey, canonicalKey,
    stateFamily: 'preference', representationLayer: 'inferred' });
  if (level === 'no_conclusion' && !current) return { proposal: null, preview };
  const observationHashes = entries.map(id => ({ id: id.id, hash: id.observation_hash }));
  const accumulationHash = stateJudgmentHash([level, observationHashes]);
  if (current?.metadata.accumulationHash === accumulationHash) return { proposal: null, preview };
  const objectLabel = request.target_label;
  const scoped = support.map(readStateJudgment).find(item => item?.scopeKind === 'context_only');
  const proposal = proposePreferenceState(repository, {
    agentId, subjectRole, subjectKey, canonicalKey,
    subjectLabel: request.metadata?.subjectName || subjectKey, objectLabel, scopeLabel: scoped?.scope || '',
    scope: { kind: scoped ? 'context_only' : 'exact_object', label: objectLabel, context: scoped?.scope || '' },
    proposedLevel: level, evidenceReviewMode: 'full_canonical', policyVersion: 'state-judgment-v1',
    previewStatus: level, rationale: formation.reason, previousMemoryId: current?.id,
    evidence: entries.map(item => ({ memoryId: item.memory_id, observationId: item.id,
      ...(supportProof.get(item.id) || preferenceObservationProof(repository, item, sourceView)),
      confidence: item.confidence, direction: item.effective_direction })),
    metrics: { ...proof, evidenceProofVersion: 1 },
    metadata: { accumulatedPreference: true, observationIds: entries.map(row => row.id), observationHashes, accumulationHash },
  });
  return { proposal, preview: { ...proof, status: level } };
}
