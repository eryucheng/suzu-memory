import { createHash } from 'node:crypto';
import { hasKnownRelationshipType } from './state-family-policy.mjs';
import { boundActorEntity } from '@suzu-memory/core';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);

// A counterpart's own statement is evidence for a separate directed request,
// never confirmation of the original holder's view or of a shared relationship.
export function queueCounterpartRelationshipRequests(repository, request, evaluation) {
  if (request.metadata?.reverseOfRequestId || evaluation.status === 'incomplete') return [];
  const snapshot = evaluation.snapshot;
  const counterpart = { subjectRole: snapshot.target.counterpartRole, subjectKey: snapshot.target.counterpartKey,
    label: snapshot.target.counterpartLabel };
  const groups = new Map();
  for (const row of evaluation.judgment.observations) {
    if (!['exact', 'narrower'].includes(row.targetMatch) || row.direction !== 'counterpart_to_holder'
      || !['affirm', 'deny', 'conditional'].includes(row.stance) || !row.value || !hasKnownRelationshipType(row)) continue;
    const memory = snapshot.memories.find(item => item.id === row.memoryId);
    if (!memory) continue;
    const self = speaker => speaker?.actorKey === counterpart.subjectKey && (!speaker.actorRole || speaker.actorRole === counterpart.subjectRole);
    const sources = snapshot.sourceRecords.filter(source => row.sourceIds.includes(source.id) && (
      source.speakerIdentity?.actorKey ? self(source.speakerIdentity)
        : memory.actorRoles.some(role => role.role === 'speaker' && self(role))
    ));
    if (!sources.length) continue;
    const holderId = row.holderEntityId || boundActorEntity(repository, request.agent_id, request.subject_role,
      request.subject_key, snapshot.world)?.id;
    const counterpartId = row.counterpartEntityId || boundActorEntity(repository, request.agent_id, counterpart.subjectRole,
      counterpart.subjectKey, snapshot.world)?.id;
    if (!holderId || !counterpartId || holderId === counterpartId) continue;
    const key = digest([holderId, counterpartId, row.relationType, row.roleCode, row.scope]);
    const grounding = { holderId, counterpartId, relationType: row.relationType, roleCode: row.roleCode,
      relationLabel: row.value, confidence: row.confidence };
    const group = groups.get(key) || { grounding, memories: [], sourceIds: new Set() };
    group.memories.push(memory);
    sources.forEach(source => group.sourceIds.add(source.id));
    groups.set(key, group);
  }
  if (!groups.size) return [];
  const existing = repository.listStateAnalysisRequests(request.agent_id, {
    stateFamily: 'relationship', batchId: request.batch_id, limit: 500,
  });
  const original = repository.getIngestionDecisionByBatchCandidate(request.agent_id, request.batch_id, request.candidate_index)?.candidate;
  return repository.transaction(() => [...groups].flatMap(([key, group]) => {
    const sourceIds = [...group.sourceIds].sort();
    const subject = counterpart;
    if (existing.some(other => other.id !== request.id && other.subject_role === subject.subjectRole
      && other.subject_key === subject.subjectKey
      && other.targetSpec.counterpartRole === request.subject_role
      && other.targetSpec.counterpartKey === request.subject_key
      && (!other.targetSpec.relationshipDimension || other.targetSpec.relationshipDimension === group.grounding.relationType)
      && sourceIds.every(id => other.sourceIds.includes(id)))) return [];
    const batchId = `relationship-direction-${digest([request.id, key])}`;
    const canonicalKey = `relationship-${digest([subject.subjectRole, subject.subjectKey,
      group.grounding.holderId, group.grounding.counterpartId, key])}`;
    const targetSpec = { counterpartRole: request.subject_role, counterpartKey: request.subject_key,
      counterpartLabel: request.metadata?.subjectName || request.subject_key,
      direction: 'holder_to_counterpart', relationshipDimension: group.grounding.relationType,
      counterpartEntityId: group.grounding.holderId, counterpartKind: repository.getEntity(request.agent_id, group.grounding.holderId).kind,
      ...(group.grounding.roleCode && { roleCode: group.grounding.roleCode }) };
    const sources = snapshot.sourceRecords.filter(source => group.sourceIds.has(source.id));
    const content = sources.map(source => source.content).join('\n');
    const targetLabel = group.grounding.relationLabel;
    const result = repository.recordStateAnalysisRequest({
      agentId: request.agent_id, batchId, candidateIndex: 0,
      stateFamily: 'relationship', subjectRole: subject.subjectRole, subjectKey: subject.subjectKey,
      canonicalKey, targetLabel, targetSpec, representationLayer: 'reported', evidenceMode: 'explicit',
      memoryIds: group.memories.map(memory => memory.id), sourceIds,
      metadata: { actorIdentity: request.metadata?.actorIdentity, sourceLanguage: request.metadata?.sourceLanguage,
        entityIds: request.metadata?.entityIds || original?.entityIds || [],
        archiveWindowId: request.metadata?.archiveWindowId, subjectName: subject.label,
        candidateKind: 'relationship', revisionAction: 'add', temporalState: 'unknown',
        extractionBatchId: batchId, generator: 'suzu-memory-relationship-direction-v1', reverseOfRequestId: request.id },
      createdAt: request.created_at,
    });
    if (result.wasInserted) repository.recordIngestionDecision({
      agentId: request.agent_id, batchId, candidateIndex: 0, decision: 'store', resultStatus: 'analysis_pending',
      candidate: { kind: 'relationship', stateFamily: 'relationship', title: targetLabel, content,
        subjectRole: subject.subjectRole, subjectName: subject.label, subjectKey: subject.subjectKey, canonicalKey,
        stateLabel: targetLabel, stateTarget: { counterpartRole: targetSpec.counterpartRole,
          counterpartName: targetSpec.counterpartLabel, counterpartKey: targetSpec.counterpartKey,
          relationshipDimension: targetSpec.relationshipDimension, counterpartEntityId: targetSpec.counterpartEntityId,
          counterpartKind: targetSpec.counterpartKind,
          ...(targetSpec.roleCode && { roleCode: targetSpec.roleCode }) },
        reality: original?.reality || 'unknown', evidenceMode: 'explicit', temporalState: 'unknown', revisionAction: 'add',
        entityIds: request.metadata?.entityIds || original?.entityIds || [],
        metadata: { actorIdentity: request.metadata?.actorIdentity },
        actorRoles: [], sourceRefs: sourceIds, confidence: group.grounding.confidence,
        importance: 0.5 },
      sourceRefs: sourceIds, sourceIds, knownAt: sources.map(source => Date.parse(source.knownAt))
        .filter(Number.isFinite).sort((a, b) => a - b).map(time => new Date(time).toISOString())[0] || null,
    });
    return [result];
  }));
}
