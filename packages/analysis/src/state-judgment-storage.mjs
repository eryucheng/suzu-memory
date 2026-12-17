import { createHash } from 'node:crypto';
import { executionEventSourceView, readReportedStateDraft, PREFERENCE_SCOPE_KINDS, sourceCalendarTimeKnown } from '@suzu-memory/core';
import { STATE_FAMILY_POLICY } from './state-family-policy.mjs';
import { preferenceEvidenceContext } from './preference-snapshot.mjs';

export const STATE_JUDGMENT_VERSION = 'state-judgment-v1';
export const stateJudgmentHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clean = value => String(value ?? '').trim();
const unique = items => [...new Set(items)];

function stateTextFields(row, fields) {
  const stored = {};
  for (const [name, field] of Object.entries(fields)) {
    stored[name] = row[field];
    const personSpans = row[`${field}PersonSpans`];
    if (personSpans?.length) stored[`${name}PersonSpans`] = personSpans;
  }
  return stored;
}

export function recordStateJudgment(repository, request, judgment, match, snapshot, receipt, sourceMaterial) {
  const {
    agent_id: agentId, state_family: stateFamily, subject_role: subjectRole, subject_key: subjectKey,
    canonical_key: canonicalKey, id: requestId,
  } = request;
  const batchId = 'state-judgment-'+stateJudgmentHash([requestId, judgment.inputHash]).slice(0, 24);
  const sourceIds = unique(request.sourceIds);
  const reference = ({ candidate, predecessorId, memoryId }) => ({
    ...(candidate && { candidateId: candidate.anchor.id }),
    ...(predecessorId && { predecessorId }), ...(memoryId && { memoryId }),
  });
  const run = repository.recordStateAnalysisRun({
    agentId, batchId, stateFamily, subjectRole, subjectKey, canonicalKey,
    analyzerRole: 'state-judgment', promptVersion: STATE_JUDGMENT_VERSION, schemaVersion: STATE_JUDGMENT_VERSION,
    provider: receipt.metadata?.provider, model: receipt.model || 'injected',
    inputHash: judgment.inputHash, status: 'completed', memoryIds: request.memoryIds, sourceIds,
    requestId: receipt.requestId, durationMs: receipt.durationMs, usage: receipt.usage || {},
    costAmount: receipt.costAmount || 0, costCurrency: receipt.costCurrency,
    output: { observations: judgment.observations, formation: judgment.formation,
      links: judgment.links.map(link => ({ ...link, to: reference(link.to) })),
      match: { resolution: judgment.match.resolution, ...reference(judgment.match) } },
    metadata: { stateAnalysisRequestId: requestId, ...(request.metadata.relationshipJudgment && { judgmentSource: 'archive' }),
      ...(receipt.metadata?.firstStageReplayed && { firstStageReplayed: true }), judgmentDiagnostics: {
      ...judgment.diagnostics, resolution: match.resolution, reason: match.reason, ...(match.rationale && { rationale: match.rationale }),
    } }, sourceMaterial,
  });
  const memory = new Map(snapshot.memories.map(item => [item.id, item]));
  const source = new Map(snapshot.sourceRecords.map(item => [item.id, item]));
  const sourceView = stateFamily === 'preference' ? executionEventSourceView(repository, agentId) : null;
  const observations = judgment.observations.map(row => {
    const evidence = memory.get(row.memoryId);
    let layer = request.representation_layer;
    if (stateFamily === 'preference' && row.verdict !== 'assertion' && row.signal !== 'none') layer = 'inferred';
    if (row.verdict === 'assertion' && row.direct) layer = 'reported';
    const qualified = row.subjectMatch === 'same' && ['exact', 'narrower'].includes(row.targetMatch)
      && ['assertion', 'evidence'].includes(row.verdict);
    const qualification = row.verdict === 'irrelevant' || row.verdict === 'protected' ? 'excluded'
      : qualified ? 'qualified' : 'unresolved';
    const signal = stateFamily === 'preference'
      ? layer === 'reported' && row.verdict === 'assertion'
        ? row.stance === 'deny' ? 'explicit_rejection' : 'explicit_preference'
        : row.signal || 'none'
      : row.verdict;
    const direction = row.stance === 'deny' || signal === 'counter_behavior' ? 'opposition'
      : row.stance === 'affirm' || row.stance === 'conditional' ? 'support' : 'neutral';
    const completionAt = request.metadata.eventGoalEvidence
      ? row.sourceIds.map(id => source.get(id)?.knownAt).filter(Boolean).sort().at(-1) : null;
    const stored = repository.getMemory(row.memoryId);
    const evidenceSources = row.sourceIds.map(id => repository.getSource(id));
    const sourceTimeKnown = sourceCalendarTimeKnown(stored)
      && evidenceSources.every(item => !item || sourceCalendarTimeKnown(item));
    const observedAt = sourceTimeKnown
      ? (completionAt || stored.known_at || evidence.eventStart || evidence.eventDate || request.created_at)
      : request.created_at;
    const identity = stateFamily === 'preference' && layer === 'inferred' && evidence.contextBasis !== 'reviewed-episode'
      ? preferenceEvidenceContext(repository, stored, evidenceSources, [], { sourceView }) : evidence;
    return repository.recordStateEvidenceObservation({
      agentId, batchId, stateFamily, subjectRole, subjectKey, canonicalKey, memoryId: row.memoryId,
      evidenceGroupId: identity.evidenceGroupId, contextId: identity.contextId, signal,
      claimedDirection: direction, effectiveDirection: qualification === 'qualified' ? direction : 'neutral',
      qualification, confidence: row.confidence, sourceIds: row.sourceIds, analysisRunIds: [run.id],
      payloadSchemaVersion: STATE_JUDGMENT_VERSION,
      payload: { stateJudgment: row, analysisRequest: { id: requestId },
        ...(!sourceTimeKnown && { sourceTimeKnown: false }),
        ...(stateFamily === 'preference' && { preferenceTarget: { label: request.target_label,
          subjectLabel: snapshot.target.subjectLabel } }) },
      scope: { currentRepresentationLayer: layer, ...stateTextFields(row, { label: 'scope' }) },
      excludedReason: qualification === 'excluded' ? row.reason || row.verdict : '', observedAt,
    });
  });
  return { batchId, run, observations };
}

// The ledger keeps its original payload. This projection gives consumers a
// common read view of stored evidence while preserving the original audit.
const historicalClaims = {
  goal: p => ({ ...p.target, ...p.holder, ...p.lifecycle, value:p.target?.goalText,
    intent:p.target?.intentionLevel, phase:p.lifecycle?.lifecycle, time:p.lifecycle?.lifecycle }),
  condition: p => ({ ...p, value:p.matchedLabel, time:p.temporality, stance:p.conditionPresence }),
  belief: p => ({ ...p.proposition, ...p.holder, ...p.time, value:p.proposition?.claimText }),
  habit: p => ({ ...p, value:p.matchedLabel, pattern:p.patternType, scopeLabel:p.scopeLabel||p.contextLabel }),
  identity: p => ({ ...p.field, ...p.subject, ...p.boundary, ...p.time, value:p.field?.valueText,
    scopeLabel:p.field?.valueScope, stance:p.field?.statementPolarity, time:p.time?.factTime }),
  preference: p => ({ ...p.objectGrounding, ...p.explicitExpression, ...p.timeScope,
    scopeLabel:p.timeScope?.contextLabel, value:p.objectGrounding?.matchedLabel,
    stance:p.explicitExpression?.expressionType, signal:p.selectedSignals?.signal }),
  relationship: p => ({ ...p.grounding, ...p.perspective, ...p.scopeTime, value:p.grounding?.relationLabel, stance:p.grounding?.polarity }),
  disposition: p => ({ ...p, value:p.responseLabel, scopeLabel:p.situationLabel,
    stance:p.tendencyPresence, pattern:p.crossContext, constraint:p.externalConstraint }),
  affective_association: p => ({ ...p.trigger, ...p.experiencer, ...p.time, value:p.trigger?.emotionLabel,
    emotion:p.trigger?.emotionLabel, pattern:p.basis?.recurrence }),
  capability: p => ({ ...p.skill, ...p.holder, ...p.conditions, ...p.timeRelation, value:p.skill?.skillLabel,
    proficiency:p.performance?.proficiencyClaim, dependency:p.conditions?.dependencyLabel, pattern:p.conditions?.repeatability }),
  self_concept: p => ({ ...p.concept, ...p.holder, ...p.stability, ...p.time,
    value:p.concept?.conceptLabel, expression:p.stability?.expressionType }),
  value: p => ({ ...p.target, ...p.holder, ...p.time, value:p.target?.valueLabel }),
};
const historicalAffirmation = new Set(['affirm','affirms','asserts','present','likes','prefers','protects']);
const historicalDenial = new Set(['deny','denies','dislikes','avoids','rejects','absent']);
const historicalChange = { changed:'update', clarified:'clarify', ended:'end', stopped:'end',
  revoked:'end', retired:'end', completed:'complete', cancelled:'cancel', interrupted:'interrupt',
  denies_prior_state:'correct_attribution', denies_prior_holding:'correct_attribution' };
const historicalTime = { active:'current',paused:'current',in_progress:'current',blocked:'current',historical:'past',
  current:'current',timeless:'timeless',future:'future',temporary:'temporary',past:'past' };
const historicalBasis = new Map([
  ['self_report','self_report'],['explicit_self_statement','self_report'],['explicit_self_report','self_report'],
  ['explicit_self_description','self_report'],['explicit_self_definition','self_report'],['explicit_self_reflection','self_report'],
  ['explicit_reported_statement','report'],['explicit_report','report'],['third_party_report','report'],
  ['direct_observation','observation'],['observed_behavior','observation'],['inferred','inference'],
  ['quoted_or_roleplay','quotation'],
]);

export function readStateJudgment(observation) {
  const payload=observation?.payload;
  if (payload?.stateJudgment) return payload.stateJudgment;
  const read=historicalClaims[observation?.state_family];
  if (!read||!payload||!Object.keys(payload).length) return null;
  const row=read(payload);
  const attribution=row.attribution||row.directness||row.evidenceBasis||row.evidenceType;
  const basis=historicalBasis.get(attribution)||'unknown';
  const qualified=observation.qualification==='qualified';
  if(row.sensitivity==='credential'||row.classification==='credential_or_secret')return {
    memoryId:observation.memory_id,sourceIds:observation.sourceIds,verdict:'protected',reason:'protected-identity-evidence',
  };
  const {
    intent,phase,responsibility,conditionKind,effect,pattern,regularity,constraint,sensitivity,scopeKind,
    relationType,direction,duration,triggerType,emotion,valence,intensity,proficiency,independence,dependency,conceptType,expression,
  }=row;
  return {
    memoryId:observation.memory_id,sourceIds:observation.sourceIds, confidence:observation.confidence,
    verdict:qualified?(basis==='self_report'?'assertion':'evidence'):observation.qualification==='excluded'?'irrelevant':'uncertain',
    targetMatch:({subcategory:'narrower',broader_category:'broader'})[row.targetMatch]||row.targetMatch||'unknown',
    subjectMatch:({yes:'same',no:'other'})[row.holderMatch||row.subjectMatch||row.experiencerMatch]
      || (qualified?'same':'unknown'),
    basis,stance:historicalAffirmation.has(row.stance)?'affirm':historicalDenial.has(row.stance)?'deny':row.stance||'uncertain',
    time:historicalTime[row.time||row.stateTime||row.factTime]||'unknown',
    change:historicalChange[row.changeCue||row.revisionCue||row.revocationCue]||'none',
    value:clean(row.value),scope:clean(row.scopeLabel),reason:row.rationale||observation.excluded_reason||'',
    ...Object.fromEntries(Object.entries({intent,phase,responsibility,conditionKind,effect,pattern,regularity,constraint,sensitivity,scopeKind,
      signal:row.signal||observation.signal,relationType,direction,duration,triggerType,emotion,valence,intensity,proficiency,independence,
      dependency,conceptType,expression}).filter(([,value])=>value!=null)),
  };
}

const goalPhase = { in_progress: 'in_progress', paused: 'paused', blocked: 'interrupted', completed: 'completed', cancelled: 'cancelled' };
const goalTime = { future: 'planned', in_progress: 'in_progress', completed: 'completed', cancelled: 'cancelled' };
const knownStance = row => row.stance === 'deny' ? 'denies' : row.stance === 'affirm' ? 'affirms' : row.stance;
const prefers = row => row.stance === 'deny' ? 'negative' : 'positive';
export function statePreferenceScope(row, target) {
  return row.storedPreferenceScope || { kind: row.scopeKind,
    ...(row.scopeKind === 'subcategory' && row.scope ? stateTextFields(row, { label: 'scope' }) : { label: target.stateLabel }),
    ...(row.scopeKind === 'context_only' ? stateTextFields(row, { context: 'scope' }) : { context: '' }) };
}
const holderStatus = row => row.userReportedOther ? 'user-reported' : 'directly-reported';
const reportFor = row => ({ holderStatementStatus: holderStatus(row), externalVerificationStatus: 'unverified' });
const claimFor = {
  goal: row => ({
    ...stateTextFields(row, { text: 'value' }), intentionLevel: row.intent, responsibility: row.responsibility,
    lifecycle: row.time === 'future' ? 'future' : row.phase,
    holderStatementStatus: holderStatus(row), sharedConfirmation: row.responsibility === 'shared' ? 'unconfirmed' : 'not-applicable',
    executionStatus: 'unverified', completionStatus: 'not-established',
  }),
  condition: row => ({ presence: row.stance === 'deny' ? 'absent' : 'present', conditionKind: row.conditionKind,
    effect: row.effect, temporality: row.time, scope: stateTextFields(row, { matchedLabel: 'value', scopeLabel: 'scope' }), ...reportFor(row) }),
  belief: row => ({ ...stateTextFields(row, { text: 'value' }), stance: knownStance(row), truthStatus: 'unverified' }),
  habit: row => ({ patternType: row.pattern, regularity: row.regularity, constraint: row.constraint,
    scope: stateTextFields(row, { matchedLabel: 'value', scopeLabel: 'scope' }), holderStatementStatus: holderStatus(row),
    observedRegularityStatus: 'unverified', preferenceStatus: 'not-inferred' }),
  identity: (row, target) => ({
    identityField: target.identityField, identityLabel: target.stateLabel, fieldCardinality: target.fieldCardinality,
    ...(row.values.length ? { valueText: row.values.map(value => value.valueText).join('; '), values: row.values }
      : stateTextFields(row, { valueText: 'value' })), scope: stateTextFields(row, { valueScope: 'scope' }),
    sensitivity: row.sensitivity, ...reportFor(row),
  }),
  preference: (row, target) => ({ objectLabel: target.stateLabel, polarity: prefers(row),
    expressionType: row.stance === 'deny' ? 'dislikes' : 'prefers', scope: statePreferenceScope(row, target),
    holderStatementStatus: holderStatus(row), crossContextStability: 'unverified', behavioralSupportStatus: 'not-evaluated' }),
  relationship: row => ({ relationType: row.relationType, polarity: row.stance === 'deny' ? 'denied'
    : row.stance === 'conditional' ? 'conditional' : 'affirmed', label: row.value, scopeLabel: row.scope,
    ...(row.roleCode && { roleCode: row.roleCode }),
    ...(row.namingType && { namingType: row.namingType, valueText: row.value }),
    ...(row.valuePersonSpans?.length && { labelPersonSpans: row.valuePersonSpans }),
    ...(row.scopePersonSpans?.length && { scopePersonSpans: row.scopePersonSpans }),
    conditionLabel: row.stance === 'conditional' ? row.scope : '', duration: row.duration,
    holderViewStatus: holderStatus(row), expressedDirection: row.direction, truthStatus: 'unverified',
    sharedConfirmation: 'unconfirmed', runtimeAuthority: 'none' }),
  disposition: row => ({ presence: row.stance === 'deny' ? 'absent' : 'present',
    scope: stateTextFields(row, { responseLabel: 'value', situationLabel: 'scope' }),
    holderStatementStatus: row.userReportedOther ? 'user-reported' : 'direct-self-description',
    crossContextStatus: 'unverified', externalConstraintStatus: row.constraint, objectiveDispositionStatus: 'not-established' }),
  affective_association: (row, target) => ({
    trigger: { role: target.triggerRole, key: target.triggerKey, type: row.triggerType, label: target.triggerLabel,
      targetMatch: row.targetMatch === 'narrower' ? 'subcategory' : row.targetMatch },
    emotion: { ...stateTextFields(row, { label: 'emotion' }), valence: row.valence, intensity: row.intensity },
    recurrence: row.pattern, holderStatementStatus: holderStatus(row), crossTimeStability: 'unverified', activationBiasStatus: 'disabled',
  }),
  capability: row => ({ ...stateTextFields(row, { skillLabel: 'value', scopeLabel: 'scope', dependencyLabel: 'dependency' }),
    claimedProficiency: row.proficiency === 'none' ? 'unknown' : row.proficiency,
    independence: row.independence, repeatability: row.pattern, verificationStatus: 'unverified' }),
  self_concept: row => ({ conceptType: row.conceptType, ...stateTextFields(row, { label: 'value', scopeLabel: 'scope' }),
    expressionType: row.expression, status: 'subjective-current-understanding' }),
  value: row => ({ ...stateTextFields(row, { valueLabel: 'value', scopeLabel: 'scope' }), stance: row.stance,
    declarationBasis: 'explicit_principle', aggregationStatus: 'unverified-stability' }),
};

export function draftStateJudgment({ family, row, target, observation, evidence, current }) {
  const { claim, kind } = STATE_FAMILY_POLICY[family];
  const phase = row.time === 'future' ? 'future' : row.phase;
  const proposedKind = family === 'goal' && ['commitment', 'open_loop'].includes(row.intent) ? row.intent : kind;
  const updatedClaim = claimFor[family](row, target, observation);
  const previousGoal = current && readReportedStateDraft(current).goalClaim;
  return {
    kind: current?.kind || proposedKind, stateFamily: family, representationLayer: 'reported', subjectRole: target.subjectRole,
    subjectKey: target.subjectKey, canonicalKey: target.canonicalKey, evidenceMode: 'explicit',
    temporalState: family === 'goal' ? goalTime[phase] || 'current' : row.time === 'timeless' ? 'timeless' : 'current',
    statePhase: family === 'goal' ? goalPhase[phase] || 'active' : 'active',
    validFrom: observation.payload?.sourceTimeKnown === false ? null : observation.observed_at, [claim]: previousGoal ? { ...updatedClaim,
      intentionLevel: previousGoal.intentionLevel, responsibility: previousGoal.responsibility,
      sharedConfirmation: previousGoal.sharedConfirmation, executionStatus: previousGoal.executionStatus,
      completionStatus: previousGoal.completionStatus } : updatedClaim,
    ...(family === 'relationship' && { holderEntityId: row.holderEntityId,
      counterpart: { role: target.counterpartRole, key: target.counterpartKey, label: target.counterpartLabel,
        entityId: row.counterpartEntityId || target.counterpartEntityId },
      ...(row.samePerson && { samePerson: row.samePerson }) }),
    ...(family === 'belief' && target.objectRole && {
      propositionTarget: { role: target.objectRole, key: target.objectKey, label: target.objectLabel },
    }),
    scope: observation.scope, evidenceObservationIds: evidence.map(item => item.id),
    evidenceMemoryIds: unique(evidence.map(item => item.memory_id)), evidenceSourceIds: unique(evidence.flatMap(item => item.sourceIds)),
  };
}

export function previousIdentityValues(memory) {
  const claim = readReportedStateDraft(memory).identityClaim;
  if (!claim?.valueText || claim.sensitivity === 'credential') return [];
  return claim.values || [{ valueText: clean(claim.valueText), valueScope: clean(claim.scope?.valueScope),
    ...(claim.valueTextPersonSpans?.length && { valuePersonSpans: claim.valueTextPersonSpans }),
    ...(claim.scope?.valueScopePersonSpans?.length && { scopePersonSpans: claim.scope.valueScopePersonSpans }) }];
}


export function readReportedPreferenceClaim(memory) {
  const stored = readReportedStateDraft(memory).preferenceClaim;
  if (!stored || !["positive", "negative"].includes(clean(stored.polarity))) return null;
  const scope = stored.scope && typeof stored.scope === "object"
    ? stored.scope
    : stored;
  const kind = clean(scope.kind || scope.scopeKind);
  const label = clean(scope.label || scope.scopeLabel);
  if (!label || !PREFERENCE_SCOPE_KINDS.includes(kind)) return null;
  return {
    polarity: clean(stored.polarity),
    scope: {
      kind,
      label,
      context: clean(scope.context || scope.contextLabel),
      ...(scope.labelPersonSpans?.length && { labelPersonSpans: scope.labelPersonSpans }),
      ...(scope.contextPersonSpans?.length && { contextPersonSpans: scope.contextPersonSpans }),
    },
  };
}
