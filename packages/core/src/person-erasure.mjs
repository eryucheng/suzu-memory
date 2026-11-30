import { isAffirmativePersonEvidence, normalizePersonStateDraft, ownsPersonFacts, personFactEvidence,
  personIdentityValueSupported } from './person-facts.mjs';
import { readReportedStateDraft } from './reported-state-policy.mjs';

/** Each retained report needs an independent affirmative observation of its state. */
export function retainIndependentPersonReports(repository, agentId, memoryIds, sourceIds) {
  const retained = new Map();
  if (!repository.personStorageEnabled()) return retained;
  for (const id of memoryIds) {
    const memory = repository.getMemory(id);
    if (!ownsPersonFacts(memory) || memory.status !== 'active') continue;
    const draft = normalizePersonStateDraft(repository, memory, readReportedStateDraft(memory));
    const claim = draft.identityClaim;
    const naming = draft.relationshipView;
    const values = claim ? claim.values || [claim] : naming?.namingType === 'counterpart_name' ? [naming] : null;
    const sources = personFactEvidence(repository, memory).filter(source => {
      if (!isAffirmativePersonEvidence(source) || sourceIds.has(source.id) || memoryIds.has(source.evidence_memory_id)) return false;
      const observation = repository.getStateEvidenceObservation(agentId, source.observation_id);
      return observation.sourceIds.every(id => !sourceIds.has(id))
        && (!values || values.some(value => personIdentityValueSupported(source, value.valueText, { single: values.length === 1 })));
    });
    if (sources.length) retained.set(id, { memory, draft, sources });
  }
  for (const id of retained.keys()) memoryIds.delete(id);
  return retained;
}

export function rewriteRetainedPersonReports(repository, retained, { erasedProposals }) {
  const database = repository.database;
  for (const { memory, draft, sources } of retained.values()) {
    const unique = items => [...new Set(items)];
    const nextDraft = { holderEntityId: draft.holderEntityId };
    if (draft.identityClaim) {
      nextDraft.evidenceSourceIds = unique(sources.map(source => source.id));
      nextDraft.evidenceObservationIds = unique(sources.map(source => source.observation_id));
      nextDraft.evidenceMemoryIds = unique(sources.map(source => source.evidence_memory_id));
      const claim = draft.identityClaim;
      nextDraft.identityClaim = claim;
      if (claim.values) {
        const values = claim.values.filter(value => sources.some(source =>
          personIdentityValueSupported(source, value.valueText, { single: claim.values.length === 1 })));
        nextDraft.identityClaim = { ...claim, values, valueText: values.map(value => value.valueText).join('; ') };
      }
    }
    if (draft.relationshipView) {
      nextDraft.counterpart = draft.counterpart;
      nextDraft.relationshipView = draft.relationshipView;
      if (sources.some(source => source.id === draft.samePerson?.sourceId)) nextDraft.samePerson = draft.samePerson;
    }
    const owner = memory.metadata.reportedStateProposalId;
    const metadata = { reportedStateDraft: nextDraft,
      ...(owner && !erasedProposals.has(owner) && { reportedStateProposalId: owner }),
      organizationRevision: Number(memory.metadata.organizationRevision || 0) + 1 };
    const title = '';
    const content = sources.find(source => source.content === memory.content)?.content ?? sources[0].content;
    database.prepare('UPDATE memory_nodes SET title=?,content=?,metadata_json=?,updated_at=? WHERE id=? AND agent_id=?')
      .run(title, content, JSON.stringify(metadata), new Date().toISOString(), memory.id, memory.agent_id);
    for (const field of ['title', 'content']) {
      if (memory[field] !== { title, content }[field]) database.prepare('DELETE FROM memory_person_spans WHERE memory_id=? AND field=?').run(memory.id, field);
    }
    if (erasedProposals.size) database.prepare(`UPDATE memory_sources
      SET metadata_json=json_remove(metadata_json,'$.reportedStateProposalId')
      WHERE memory_id=? AND json_extract(metadata_json,'$.reportedStateProposalId') IN (SELECT value FROM json_each(?))`)
      .run(memory.id, JSON.stringify([...erasedProposals]));
    repository.queuePersonProjection({ factId: memory.id });
    repository.syncSearch(memory.id);
  }
}
