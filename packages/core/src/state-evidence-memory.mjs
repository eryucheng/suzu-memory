import { createHash } from 'node:crypto';
import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES, retirePendingMemoryMaintenanceTasks } from './maintenance-tasks.mjs';
import { reportedStateEvidenceMemoryFingerprint, reportedStateSourceFingerprint } from './reported-state-policy.mjs';
import { evidenceSourceSpeakerIdentity } from './memory-input.mjs';
import { MEMORY_STATE_FAMILY_ALLOWED_KINDS } from './ontology.mjs';
import { boundActorEntity } from './person-storage.mjs';
import { readStateObservationExtractionFields } from './state-extraction-fields.mjs';
import { memoryTextLanguage } from './text-language.mjs';

const PREFERENCE_PROVENANCE = 'preference-evidence-v1';
const STATE_PROVENANCE = 'state-evidence-v1';
const STATEMENTS = new Set(['likes', 'prefers', 'dislikes', 'avoids']);
const ACTIONS = new Set(['choice', 'acceptance', 'avoidance']);
export const PREFERENCE_SCOPE_KINDS = Object.freeze(['exact_object', 'subcategory', 'category', 'context_only']);
export const PREFERENCE_BEHAVIOR_SIGNALS = Object.freeze([
  'active_choice', 'voluntary_acceptance', 'repeated_behavior', 'active_sharing', 'counter_behavior',
]);
const clean = value => String(value ?? '').trim();
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function preferenceEvidenceKind({ stateJudgment: judgment, objectGrounding: object, explicitExpression: statement,
  behaviorConditions: behavior, timeScope: time }) {
  if (judgment) {
    if (judgment.verdict !== 'evidence' || judgment.subjectMatch !== 'same'
      || !['exact','narrower'].includes(judgment.targetMatch) || !clean(judgment.value)) return null;
    if (judgment.basis === 'report') return 'report';
    if (['active_choice','voluntary_acceptance','counter_behavior'].includes(judgment.signal)
      && ['current','past','temporary'].includes(judgment.time)) return 'single_behavior';
    return null;
  }
  if (!['exact', 'subcategory'].includes(object?.targetMatch) || !clean(object.matchedLabel)
    || !['current', 'timeless', 'historical'].includes(time?.stateTime)
    || !PREFERENCE_SCOPE_KINDS.includes(time.scopeKind) || (time.scopeKind === 'context_only' && !clean(time.contextLabel))) return null;
  if (statement?.directness === 'explicit_reported_statement' && STATEMENTS.has(statement.expressionType)) return 'report';
  if (statement?.directness === 'quoted_or_roleplay'
    || (statement?.directness === 'explicit_self_statement'
      && ['likes', 'prefers', 'dislikes'].includes(statement.expressionType))) return null;
  if (time.occurrencePattern === 'single' && time.stateTime !== 'timeless' && ACTIONS.has(behavior?.behaviorType)) {
    return 'single_behavior';
  }
  return null;
}

function evidenceKind(observation) {
  if (observation?.lifecycle !== 'current') return null;
  if (observation.state_family === 'preference') return preferenceEvidenceKind(observation.payload);
  const { stateJudgment: claim } = observation.payload;
  if (observation.qualification !== 'qualified' || claim?.verdict !== 'evidence' || claim.basis !== 'report' || claim.direct
    || claim.subjectMatch !== 'same' || !['exact', 'narrower'].includes(claim.targetMatch)
    || !['affirm', 'deny', 'conditional', 'mixed', 'deprioritize'].includes(claim.stance)
    || ['credential', 'restricted'].includes(claim.sensitivity)) return null;
  return clean(claim.value) || claim.values?.some(item => clean(item.value) && ['affirm', 'deny'].includes(item.stance))
    ? 'report' : null;
}

export function stateEvidenceSourceVersion(source) {
  return [reportedStateSourceFingerprint(source), evidenceSourceSpeakerIdentity(source), source.world_id, source.world_frame, source.revision_id];
}

function isAttributedReport(request, detail, sources) {
  const speakerRoles = detail.roles.filter(role => role.role === 'speaker');
  const fallback = speakerRoles.length === 1
    ? { actorRole: speakerRoles[0].actor_role, actorKey: speakerRoles[0].actor_key } : null;
  const speakers = sources.map(source => evidenceSourceSpeakerIdentity(source) || fallback);
  const owner = clean(request.metadata?.actorIdentity?.companionId) || request.agent_id;
  return speakers.every(speaker => speaker?.actorKey && (speaker.actorKey !== request.subject_key
    || speaker.actorRole && speaker.actorRole !== request.subject_role))
    && speakers.some(speaker => speaker.actorKey !== owner || speaker.actorRole && speaker.actorRole !== 'agent');
}

function readEvidence(repository, observation, kind = evidenceKind(observation)) {
  const requestId = observation.payload.analysisRequest?.id;
  if (!kind || !requestId) return null;
  const agentId = observation.agent_id;
  const request = repository.getStateAnalysisRequest(agentId, requestId);
  if (!request || request.state_family !== observation.state_family || request.subject_role !== observation.subject_role
    || request.subject_key !== observation.subject_key
    || request.canonical_key !== observation.canonical_key || !request.memoryIds.includes(observation.memory_id)
    || observation.sourceIds.some(id => !request.sourceIds.includes(id))) return null;
  const detail = repository.getMemoryDetail(agentId, observation.memory_id);
  // Structured facts and events already carry their own subject and sources.
  if (!detail || detail.memory.kind !== 'utterance' || detail.memory.status !== 'active') return null;
  const byId = new Map(detail.sources.filter(source => source.relation === 'verbatim' && source.lifecycle === 'active')
    .map(source => [source.id, source]));
  const { stateJudgment, explicitExpression, behaviorConditions, objectGrounding, timeScope } = observation.payload;
  const claim = stateJudgment || (kind === 'report' ? explicitExpression : behaviorConditions);
  const sourceIds = [...new Set([...(claim.sourceIds || []), ...(objectGrounding?.sourceIds || []),
    ...(timeScope?.sourceIds || [])])].sort();
  if (!claim.sourceIds?.length || sourceIds.some(id => !observation.sourceIds.includes(id))) return null;
  const sources = sourceIds.map(id => byId.get(id));
  const originalText = clean(detail.memory.content);
  if (!originalText || !sources.length || sources.some(source => clean(source?.content) !== originalText)) return null;
  if (kind === 'report' && stateJudgment && !isAttributedReport(request, detail, sources)) return null;
  const materialVersion = observation.state_family === 'preference'
    ? [detail.memory.content, detail.memory.subject_role, detail.memory.subject_key, sources.map(reportedStateSourceFingerprint)]
    : [reportedStateEvidenceMemoryFingerprint(detail), sources.map(stateEvidenceSourceVersion)];
  const version = hash([observation.id, observation.observation_hash, ...materialVersion]);
  return { kind, request, detail, sources, version };
}

export function materializeStateEvidenceMemory(repository, observation, { restoring = false } = {}) {
  const kind = evidenceKind(observation);
  if (!kind) return null;
  const input = readEvidence(repository, observation, kind);
  const agentId = observation.agent_id;
  const preference = observation.state_family === 'preference';
  if (!preference && !input) return null;
  const key = preference ? observation.canonical_key
    : [observation.state_family, input.request.metadata?.originalCanonicalKey || observation.canonical_key];
  const prefix = preference ? 'preference-evidence-' : 'state-evidence-';
  const id = prefix + hash([agentId, observation.subject_role, observation.subject_key, key, observation.memory_id]).slice(0, 24);
  const existing = repository.getMemory(id);
  if (restoring && !preference && !existing) return null;
  // A removed result stays removed across re-analysis of the same utterance.
  if (existing?.status === 'deleted') return { kind, memory: null };
  if (existing?.metadata?.manuallyEdited) return { kind, memory: existing.status === 'active' ? existing : null };
  const metadataKey = preference ? 'preferenceEvidence' : 'stateEvidence';
  const applied = existing?.metadata?.[metadataKey];
  // Changed material needs a new analysis. A restart cannot give old
  // attribution to a replacement source or edit.
  if (!input || (applied?.observationId === observation.id && applied.version !== input.version)) {
    if (applied?.observationId === observation.id && existing.status === 'active') repository.updateMemoryStatus(id, 'archived');
    return null;
  }
  const { request, detail, sources, version } = input;
  if (existing?.status === 'active' && applied?.version === version) return { kind, memory: existing };
  const { stateJudgment, objectGrounding, timeScope } = observation.payload;
  const subject = clean(request.metadata?.subjectName);
  const english = memoryTextLanguage(sources) === 'en';
  const label = english ? (preference ? kind === 'report' ? 'Preference report' : 'Observed choice' : 'Reported statement')
    : (preference ? kind === 'report' ? '偏好转述' : '单次行为' : '转述');
  const object = clean(stateJudgment?.value || objectGrounding?.matchedLabel);
  const quotedObject = sources.some(source => source.content.includes(object)) ? object : '';
  const title = [subject ? (english ? `${label} about ${subject}` : `关于${subject}的${label}`) : label, quotedObject].filter(Boolean).join(' · ');
  const content = sources.map(source => (clean(source.speaker) || (english ? 'Source' : '原话'))
    + (english ? ': ' : '：') + source.content).join('\n');
  const provenance = preference ? PREFERENCE_PROVENANCE : STATE_PROVENANCE;
  const family = observation.state_family;
  const extracted = readStateObservationExtractionFields(repository, observation);
  return repository.transaction(() => {
    const memory = repository.upsertMemory({ id, agentId,
      kind: preference ? 'fact' : MEMORY_STATE_FAMILY_ALLOWED_KINDS[family][0],
      ...(!preference && { stateFamily: family }), layer: 'evidence', title, content,
      subjectRole: observation.subject_role, subjectKey: observation.subject_key, ...observation.world,
      evidenceMode: kind === 'report' ? 'explicit' : 'observed',
      temporalState: kind === 'single_behavior' || (timeScope?.stateTime === 'historical' || stateJudgment?.time === 'past') ? 'historical' : 'current',
      knownAt: detail.memory.known_at || observation.observed_at, recordedAt: observation.observed_at,
      confidence: observation.confidence, importance: extracted.importance ?? 0.5,
      metadata: { sourceTimeKnown: detail.memory.metadata?.sourceTimeKnown,
        ...extracted.metadata,
        ...(!preference && { stateTarget: request.targetSpec }),
        [metadataKey]: { kind, version, observationId: observation.id, memoryId: observation.memory_id,
          ...(!preference && { targetLabel: request.target_label, canonicalKey: request.canonical_key }),
          subjectLabel: subject, stateTime: stateJudgment?.time || timeScope?.stateTime,
          scope: { kind: stateJudgment?.scopeKind || timeScope?.scopeKind, context: stateJudgment?.scope || timeScope?.contextLabel } } },
    });
    repository.database.prepare('DELETE FROM memory_sources WHERE memory_id=? AND provenance=?').run(id, provenance);
    for (const source of sources) repository.linkSource(id, source.id, 'evidence', {
      authority: kind === 'report' ? 'hearsay' : 'verbatim_record', sourceTrust: 0.5, evidenceStrength: 1, provenance,
    });
    repository.upsertEdge({ agentId, fromMemoryId: id, toMemoryId: observation.memory_id,
      relation: 'supported_by', direction: 'directed', weight: 1, confidence: 1, provenance });
    const entity = boundActorEntity(repository, agentId, observation.subject_role, observation.subject_key, memory);
    if (entity) repository.linkMemoryEntities({ memoryId: id, entityIds: [entity.id] });
    enqueueMemoryMaintenanceTasks({ repository, agentId, batchId: `${id}:${version}`, memoryIds: [id],
      taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding] });
    return { kind, memory };
  });
}

export function materializePreferenceEvidenceMemory(repository, observation) {
  if (observation?.state_family !== 'preference') return null;
  return materializeStateEvidenceMemory(repository, observation)?.memory ?? null;
}

export function stateEvidenceMayRestore(repository, memory) {
  const evidence = memory.metadata?.stateEvidence || memory.metadata?.preferenceEvidence;
  if (!evidence) return true;
  const observation = repository.getStateEvidenceObservation(memory.agent_id, evidence.observationId);
  return Boolean(observation && evidence.version && readEvidence(repository, observation)?.version === evidence.version);
}

export function invalidateStateEvidenceMemories(repository, { agentId, memoryIds = [], observationIds = [], sourceIds = [] }) {
  if (!memoryIds.length && !observationIds.length && !sourceIds.length) return;
  const rows = repository.database.prepare(`
    WITH changed AS (SELECT value AS id FROM json_each(?)),
      observations AS (SELECT id, memory_id FROM memory_state_evidence_observations
        WHERE agent_id=? AND id IN (SELECT value FROM json_each(?)))
    SELECT DISTINCT node.id FROM memory_edges edge JOIN memory_nodes node ON node.id=edge.from_memory_id
    WHERE edge.agent_id=? AND edge.provenance IN (?,?) AND edge.relation='supported_by' AND node.status='active'
      AND edge.to_memory_id IN (SELECT id FROM changed UNION SELECT memory_id FROM observations)
      AND (edge.to_memory_id IN changed OR COALESCE(json_extract(node.metadata_json,'$.stateEvidence.observationId'),
        json_extract(node.metadata_json,'$.preferenceEvidence.observationId'))
        IN (SELECT id FROM observations))
    UNION
    SELECT node.id FROM memory_sources link JOIN memory_nodes node ON node.id=link.memory_id
    WHERE node.agent_id=? AND link.provenance IN (?,?) AND node.status='active'
      AND link.source_id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(memoryIds), agentId, JSON.stringify(observationIds), agentId, PREFERENCE_PROVENANCE, STATE_PROVENANCE,
    agentId, PREFERENCE_PROVENANCE, STATE_PROVENANCE, JSON.stringify(sourceIds));
  for (const { id } of rows) {
    repository.updateMemoryStatus(id, 'archived');
    retirePendingMemoryMaintenanceTasks(repository, { agentId, memoryId: id });
  }
}
