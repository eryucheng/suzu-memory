import { memoryWorldScope } from '../src/index.mjs';

export function recordPersonObservation(repository, report, source, { stance = 'affirm', value } = {}) {
  const agentId = report.agent_id;
  const target = { agentId, stateFamily: report.state_family, subjectRole: report.subject_role,
    subjectKey: report.subject_key, canonicalKey: report.canonical_key };
  const id = `${report.id}:${source.id}`;
  const material = repository.upsertMemory({ agentId, subjectRole: target.subjectRole, subjectKey: target.subjectKey,
    id: 'utterance:' + id, kind: 'utterance', layer: 'episodic', content: source.content, ...memoryWorldScope(report),
    actorRoles: [{ role: 'speaker', actorRole: target.subjectRole, actorKey: target.subjectKey, isPrimary: true }] });
  repository.linkSource(material.id, source.id, 'verbatim');
  const direction = stance === 'affirm' ? 'support' : 'opposition';
  return repository.recordStateEvidenceObservation({ ...target, id: 'observation:' + id, memoryId: material.id,
    evidenceGroupId: id, signal: 'assertion', claimedDirection: direction, effectiveDirection: direction,
    qualification: 'qualified', origin: 'deterministic', scope: { currentRepresentationLayer: 'reported' },
    payloadSchemaVersion: 'person-observation-v1', payload: { stateJudgment: { stance, value, sourceIds: [source.id] } },
    sourceIds: [source.id],
  });
}

export function linkPersonObservation(repository, report, source, options) {
  const observation = recordPersonObservation(repository, report, source, options);
  repository.linkSource(report.id, source.id, 'reported_state_create', { metadata: { observationId: observation.id } });
  return observation;
}
