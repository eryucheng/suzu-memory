import { createHash } from 'node:crypto';
import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES, retirePendingMemoryMaintenanceTasks } from './maintenance-tasks.mjs';
import { reportedStateEvidenceMemoryFingerprint, reportedStateSourceFingerprint } from './reported-state-evidence-review.mjs';
import { evidenceSourceSpeakerIdentity } from './evidence-source-helpers.mjs';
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
  const sourceVersion = observation.state_family === 'preference' ? '' : hash(materialVersion);
  return { kind, request, detail, sources, version, sourceVersion };
}

function formatStateEvidenceContent(sources, { english }) {
  return sources.map(source => {
    const prefix = (clean(source.speaker) || (english ? 'Source' : '原话')) + (english ? ': ' : '：');
    return prefix + source.content;
  }).join('\n');
}

function formatStateEvidenceTitle(entries, { preference, sources, english }) {
  const primary = entries[0];
  const kind = primary.kind;
  const label = english ? (preference ? kind === 'report' ? 'Preference report' : 'Observed choice' : 'Reported statement')
    : (preference ? kind === 'report' ? '偏好转述' : '单次行为' : '转述');
  const subject = entries.map(entry => clean(entry.request.metadata?.subjectName)).find(Boolean) || '';
  const quotedObjects = [];
  const seen = new Set();
  for (const entry of entries) {
    const { stateJudgment, objectGrounding } = entry.observation.payload;
    const object = clean(stateJudgment?.value || objectGrounding?.matchedLabel);
    if (object && !seen.has(object) && sources.some(source => source.content.includes(object))) {
      seen.add(object);
      quotedObjects.push(object);
    }
  }
  const base = subject ? (english ? `${label} about ${subject}` : `关于${subject}的${label}`) : label;
  const joinedObjects = quotedObjects.join(english ? '; ' : '、');
  return [base, joinedObjects].filter(Boolean).join(' · ');
}

function observationIdsOf(applied) {
  if (!applied) return [];
  if (Array.isArray(applied.observationIds) && applied.observationIds.length) return [...new Set(applied.observationIds.filter(Boolean))];
  return applied.observationId ? [applied.observationId] : [];
}

function resolveSurvivingStateEntries(repository, agentId, observationIds, expectedSourceVersion = '') {
  const entries = [];
  for (const obsId of new Set(observationIds.filter(Boolean))) {
    const observation = repository.getStateEvidenceObservation(agentId, obsId);
    if (!observation || observation.lifecycle !== 'current') continue;
    if (observation.state_family !== 'preference' && observation.qualification !== 'qualified') continue;
    const kind = evidenceKind(observation);
    if (!kind) continue;
    const input = readEvidence(repository, observation, kind);
    if (!input) continue;
    if (expectedSourceVersion && input.sourceVersion !== expectedSourceVersion) continue;
    entries.push({ observation, ...input });
  }
  return entries;
}

function writeStateEvidenceNode(repository, { id, entries, preference }) {
  const primary = entries[0];
  const { observation, kind, request, detail, sources, version, sourceVersion } = primary;
  const agentId = observation.agent_id;
  const metadataKey = preference ? 'preferenceEvidence' : 'stateEvidence';
  const provenance = preference ? PREFERENCE_PROVENANCE : STATE_PROVENANCE;
  const family = observation.state_family;
  const english = memoryTextLanguage(sources) === 'en';
  const subject = entries.map(entry => clean(entry.request.metadata?.subjectName)).find(Boolean) || '';
  const { stateJudgment, timeScope } = observation.payload;
  const title = formatStateEvidenceTitle(entries, { preference, sources, english });
  const content = formatStateEvidenceContent(sources, { english });
  const extracted = readStateObservationExtractionFields(repository, observation);
  const observationIds = entries.map(entry => entry.observation.id);
  const confidence = Math.max(...entries.map(entry => Number(entry.observation.confidence) || 0));
  const importance = Math.max(...entries.map(entry => readStateObservationExtractionFields(repository, entry.observation).importance ?? 0.5));
  const isHistorical = entry => entry.kind === 'single_behavior'
    || entry.observation.payload.timeScope?.stateTime === 'historical'
    || entry.observation.payload.stateJudgment?.time === 'past';
  const temporalState = entries.some(entry => !isHistorical(entry)) ? 'current' : 'historical';
  const targetMemoryIds = [...new Set(entries.map(entry => entry.observation.memory_id))];

  return repository.transaction(() => {
    const memory = repository.upsertMemory({
      id, agentId,
      kind: preference ? 'fact' : MEMORY_STATE_FAMILY_ALLOWED_KINDS[family][0],
      ...(!preference && { stateFamily: family }), layer: 'evidence', title, content,
      subjectRole: observation.subject_role, subjectKey: observation.subject_key, ...observation.world,
      evidenceMode: kind === 'report' ? 'explicit' : 'observed',
      temporalState,
      knownAt: detail.memory.known_at || observation.observed_at, recordedAt: observation.observed_at,
      status: 'active',
      confidence, importance,
      metadata: {
        sourceTimeKnown: detail.memory.metadata?.sourceTimeKnown,
        ...extracted.metadata,
        ...(!preference && { stateTarget: request.targetSpec }),
        [metadataKey]: {
          kind, version, observationId: observation.id,
          ...(!preference && { observationIds, sourceVersion }),
          memoryId: observation.memory_id,
          ...(!preference && { targetLabel: request.target_label, canonicalKey: request.canonical_key }),
          subjectLabel: subject, stateTime: stateJudgment?.time || timeScope?.stateTime,
          scope: { kind: stateJudgment?.scopeKind || timeScope?.scopeKind, context: stateJudgment?.scope || timeScope?.contextLabel },
        },
      },
    });
    repository.database.prepare('DELETE FROM memory_sources WHERE memory_id=? AND provenance=?').run(id, provenance);
    for (const source of sources) repository.linkSource(id, source.id, 'evidence', {
      authority: kind === 'report' ? 'hearsay' : 'verbatim_record', sourceTrust: 0.5, evidenceStrength: 1, provenance,
    });
    repository.database.prepare(`DELETE FROM memory_edges
      WHERE agent_id=? AND from_memory_id=? AND relation='supported_by' AND provenance=?
        AND to_memory_id NOT IN (SELECT value FROM json_each(?))`)
      .run(agentId, id, provenance, JSON.stringify(targetMemoryIds));
    for (const toMemoryId of targetMemoryIds) {
      repository.upsertEdge({ agentId, fromMemoryId: id, toMemoryId,
        relation: 'supported_by', direction: 'directed', weight: 1, confidence: 1, provenance });
    }
    const desiredEntities = [];
    const desiredEntityIds = new Set();
    for (const entry of entries) {
      const entity = boundActorEntity(repository, agentId, entry.observation.subject_role, entry.observation.subject_key, memory);
      if (entity && !desiredEntityIds.has(entity.id)) {
        desiredEntityIds.add(entity.id);
        desiredEntities.push(entity);
      }
    }
    for (const linked of repository.listMemoryEntities(id)) {
      if (linked.link_role === 'about' && !desiredEntityIds.has(linked.id)) {
        repository.unlinkMemoryEntity({ memoryId: id, entityId: linked.id, role: linked.link_role });
      }
    }
    if (desiredEntities.length) {
      repository.linkMemoryEntities({ memoryId: id, entityIds: desiredEntities.map(entity => entity.id) });
    }
    enqueueMemoryMaintenanceTasks({
      repository, agentId,
      batchId: `${id}:${hash([title, content, observationIds]).slice(0, 16)}`,
      memoryIds: [id],
      taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding],
    });
    return { kind, memory: repository.getMemory(id) || memory };
  });
}

export function materializeStateEvidenceMemory(repository, observation, { restoring = false } = {}) {
  const kind = evidenceKind(observation);
  if (!kind) return null;
  const input = readEvidence(repository, observation, kind);
  const agentId = observation.agent_id;
  const preference = observation.state_family === 'preference';
  if (!preference && !input) return null;
  const sourceIds = input ? input.sources.map(source => source.id).sort() : [];
  const prefix = preference ? 'preference-evidence-' : 'state-evidence-';
  const id = preference
    ? prefix + hash([agentId, observation.subject_role, observation.subject_key, observation.canonical_key, observation.memory_id]).slice(0, 24)
    : prefix + hash([agentId, observation.subject_role, observation.subject_key, sourceIds]).slice(0, 24);
  const existing = repository.getMemory(id);
  if (restoring && !preference && !existing) return null;
  // A removed result stays removed across re-analysis of the same utterance.
  if (existing?.status === 'deleted') return { kind, memory: null };
  if (existing?.metadata?.manuallyEdited) return { kind, memory: existing.status === 'active' ? existing : null };
  const metadataKey = preference ? 'preferenceEvidence' : 'stateEvidence';
  const applied = existing?.metadata?.[metadataKey];
  const knownObservationIds = observationIdsOf(applied);
  const hasObservation = knownObservationIds.includes(observation.id);
  // Changed material needs a new analysis. A restart cannot give old
  // attribution to a replacement source or edit.
  const versionMismatch = preference
    ? applied?.observationId === observation.id && applied.version !== input?.version
    : hasObservation && (applied?.sourceVersion ? applied.sourceVersion !== input.sourceVersion : applied?.version !== input.version);
  if (!input || versionMismatch) {
    if ((preference ? applied?.observationId === observation.id : hasObservation) && existing?.status === 'active') {
      repository.updateMemoryStatus(id, 'archived');
    }
    return null;
  }
  const { version, sourceVersion } = input;
  const currentEntry = { observation, ...input };
  if (preference) {
    if (existing?.status === 'active' && applied?.version === version) return { kind, memory: existing };
    return writeStateEvidenceNode(repository, { id, entries: [currentEntry], preference: true });
  }
  if (existing?.status === 'active' && applied?.sourceVersion === sourceVersion) {
    const existingEntries = resolveSurvivingStateEntries(repository, agentId, knownObservationIds, sourceVersion);
    const entity = boundActorEntity(repository, agentId, observation.subject_role, observation.subject_key, existing);
    const needsEntity = Boolean(entity && !repository.listMemoryEntities(id).some(item => item.id === entity.id));
    const needsEdge = !repository.findEdge({
      agentId, fromMemoryId: id, toMemoryId: observation.memory_id, relation: 'supported_by',
    });
    if (hasObservation && existingEntries.length === knownObservationIds.length && !needsEntity && !needsEdge) {
      return { kind, memory: existing };
    }
    const mergedEntries = existingEntries.some(entry => entry.observation.id === observation.id)
      ? existingEntries
      : [...existingEntries, currentEntry];
    return writeStateEvidenceNode(repository, { id, entries: mergedEntries, preference: false });
  }
  return writeStateEvidenceNode(repository, { id, entries: [currentEntry], preference: false });
}

export function materializePreferenceEvidenceMemory(repository, observation) {
  if (observation?.state_family !== 'preference') return null;
  return materializeStateEvidenceMemory(repository, observation)?.memory ?? null;
}

export function stateEvidenceMayRestore(repository, memory) {
  const evidence = memory.metadata?.stateEvidence || memory.metadata?.preferenceEvidence;
  if (!evidence) return true;
  const ids = observationIdsOf(evidence);
  return ids.some(observationId => {
    const observation = repository.getStateEvidenceObservation(memory.agent_id, observationId);
    const read = observation && readEvidence(repository, observation);
    if (!read) return false;
    return evidence.sourceVersion ? read.sourceVersion === evidence.sourceVersion
      : Boolean(evidence.version && read.version === evidence.version);
  });
}

export function invalidateStateEvidenceMemories(repository, { agentId, memoryIds = [], observationIds = [], sourceIds = [] }) {
  if (!memoryIds.length && !observationIds.length && !sourceIds.length) return;
  const directRows = memoryIds.length || sourceIds.length ? repository.database.prepare(`
    SELECT DISTINCT node.id FROM memory_edges edge JOIN memory_nodes node ON node.id=edge.from_memory_id
    WHERE edge.agent_id=? AND edge.provenance IN (?,?) AND edge.relation='supported_by' AND node.status='active'
      AND edge.to_memory_id IN (SELECT value FROM json_each(?))
    UNION
    SELECT node.id FROM memory_sources link JOIN memory_nodes node ON node.id=link.memory_id
    WHERE node.agent_id=? AND link.provenance IN (?,?) AND node.status='active'
      AND link.source_id IN (SELECT value FROM json_each(?))
  `).all(agentId, PREFERENCE_PROVENANCE, STATE_PROVENANCE, JSON.stringify(memoryIds),
    agentId, PREFERENCE_PROVENANCE, STATE_PROVENANCE, JSON.stringify(sourceIds)) : [];
  const archived = new Set();
  for (const { id } of directRows) {
    archived.add(id);
    repository.updateMemoryStatus(id, 'archived');
    retirePendingMemoryMaintenanceTasks(repository, { agentId, memoryId: id });
  }
  if (!observationIds.length) return;
  const obsRows = repository.database.prepare(`
    WITH observations AS (SELECT id, memory_id FROM memory_state_evidence_observations
      WHERE agent_id=? AND id IN (SELECT value FROM json_each(?)))
    SELECT DISTINCT node.id FROM memory_edges edge JOIN memory_nodes node ON node.id=edge.from_memory_id
    WHERE edge.agent_id=? AND edge.provenance IN (?,?) AND edge.relation='supported_by' AND node.status='active'
      AND edge.to_memory_id IN (SELECT memory_id FROM observations)
      AND (
        COALESCE(json_extract(node.metadata_json,'$.stateEvidence.observationId'),
          json_extract(node.metadata_json,'$.preferenceEvidence.observationId')) IN (SELECT id FROM observations)
        OR EXISTS (SELECT 1 FROM json_each(node.metadata_json,'$.stateEvidence.observationIds') obs
          WHERE obs.value IN (SELECT id FROM observations))
      )
  `).all(agentId, JSON.stringify(observationIds), agentId, PREFERENCE_PROVENANCE, STATE_PROVENANCE);
  const invalidated = new Set(observationIds);
  for (const { id } of obsRows) {
    if (archived.has(id)) continue;
    const node = repository.getMemory(id);
    const applied = node?.metadata?.stateEvidence;
    if (applied) {
      const remainingIds = observationIdsOf(applied).filter(obsId => !invalidated.has(obsId));
      const surviving = resolveSurvivingStateEntries(repository, agentId, remainingIds, applied.sourceVersion || '');
      if (surviving.length) {
        if (node.metadata?.manuallyEdited) {
          const nextMetadata = {
            ...node.metadata,
            stateEvidence: {
              ...applied,
              observationId: surviving[0].observation.id,
              observationIds: surviving.map(entry => entry.observation.id),
            },
          };
          repository.database.prepare('UPDATE memory_nodes SET metadata_json=?, updated_at=? WHERE agent_id=? AND id=?')
            .run(JSON.stringify(nextMetadata), new Date().toISOString(), agentId, id);
        } else {
          writeStateEvidenceNode(repository, { id, entries: surviving, preference: false });
        }
        continue;
      }
    }
    repository.updateMemoryStatus(id, 'archived');
    retirePendingMemoryMaintenanceTasks(repository, { agentId, memoryId: id });
  }
}
