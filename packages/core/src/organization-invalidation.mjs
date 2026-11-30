import { organizationInputIsCurrent, readOrganizationInput, readOrganizationWorkInput } from './organization-input.mjs';
import { resolveMemoryStructureProposal } from './structure-policy.mjs';
import { DIRECT_INGESTION_MEMORY_KINDS } from './ontology.mjs';
import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES } from './maintenance-tasks.mjs';
import { createHash } from 'node:crypto';
import { expectedStructureSummary, readStructureSummaryMaterial } from './structure-provenance.mjs';
import { retireStaleRelationProposal } from './relation-policy.mjs';
import { retireIneligibleStructureAssociations, retireStructureAssociations } from './association-graph.mjs';

export function enqueueStructureSummaryRefresh(repository, agentId, memory) {
  const members = repository.listContainerMembers({ agentId, containerId: memory.id, containerKind: memory.kind,
    relation: memory.kind === 'topic' ? 'supports_topic' : 'part_of_episode',
    statuses: ['active', 'superseded', 'disputed', 'archived'] });
  const input = readOrganizationInput(repository, agentId, members.map(member => member.id));
  retireStructureAssociations(repository, agentId, memory.id);
  repository.enqueueMaintenanceTask({ agentId, lane: 'semantic', taskType: MAINTENANCE_TASK_TYPES.structureSummary,
    payload: { batchId: `organization-members:${input.hash}`, memoryIds: [memory.id],
      expectedSummary: expectedStructureSummary(memory) } });
}

function refreshDependentSummaries(repository, agentId, memoryIds) {
  const changed = new Set(memoryIds);
  const selected = JSON.stringify(memoryIds);
  const parents = new Set(repository.database.prepare(`SELECT DISTINCT to_memory_id AS id FROM memory_edges
    WHERE agent_id = ? AND relation IN ('supports_topic', 'part_of_episode')
      AND from_memory_id IN (SELECT value FROM json_each(?))`).all(agentId, selected).map(row => row.id));
  for (const id of parents) {
    const memory = repository.getMemory(id);
    if (memory?.status !== 'active') continue;
    retireIneligibleStructureAssociations(repository, agentId, id);
    const material = readStructureSummaryMaterial(repository, memory);
    if (material?.topicScope && !material.memoryIds.some(id => changed.has(id))) continue;
    const owner = repository.getStructureProposal(agentId,
      memory.metadata?.structureSummaryProposalId || memory.metadata?.structureProposalId || '');
    const hash = createHash('sha256').update(JSON.stringify([memory.title, memory.content])).digest('hex');
    // Only regenerate a summary still owned by the automatic organization flow.
    // A human rewrite is an independent assertion and must remain untouched.
    if (!material
      && (!owner || ((owner.title !== memory.title || owner.content !== memory.content)
        && memory.metadata.structureSummaryHash !== hash))) continue;
    enqueueStructureSummaryRefresh(repository, agentId, memory);
  }
}

export function invalidateChangedOrganizationInput(repository, agentId, memoryIds, { disputeStatus = false } = {}) {
  if (!memoryIds.length) return;
  invalidateOrganizationProposals(repository, { agentId, memoryIds });
  const revision = disputeStatus ? '$.memoryDisputeRevision' : '$.organizationRevision';
  const advance = repository.database.prepare(`UPDATE memory_nodes SET metadata_json = json_set(metadata_json,
    ?, COALESCE(json_extract(metadata_json, ?), 0) + 1) WHERE agent_id = ? AND id = ?`);
  for (const id of memoryIds) advance.run(revision, revision, agentId, id);
  refreshDependentSummaries(repository, agentId, memoryIds);
}

// Called inside the mutation owner's transaction. Advancing only on a semantic
// change distinguishes an edit/restore from already retired work, including ABA
// edits, without letting access statistics or maintenance timestamps trigger LLMs.
export function finishOrganizationInputMutation(repository, { agentId, before, enqueue = false, continuityMemoryIds = [], disputeStatus = false }) {
  const previous = new Map((before?.memories || []).map(memory => [memory.id, memory.fingerprint]));
  const current = readOrganizationInput(repository, agentId, [...previous.keys()]);
  const memoryIds = current.memories.filter(memory => memory.fingerprint !== previous.get(memory.id)).map(memory => memory.id);
  invalidateChangedOrganizationInput(repository, agentId, memoryIds, { disputeStatus });
  if (enqueue) {
    // Dependent events may belong to different source ranges and must remain
    // claimable separately when a caller maintains an earlier range.
    const batches = [memoryIds, ...continuityMemoryIds.filter(id => !memoryIds.includes(id)).map(id => [id])];
    for (const ids of batches) {
      const active = ids.filter(id => {
        const memory = repository.getMemory(id);
        return memory?.status === 'active' && DIRECT_INGESTION_MEMORY_KINDS.includes(memory.kind);
      });
      if (active.length) enqueueMemoryMaintenanceTasks({ repository, agentId, memoryIds: active,
        batchId: `organization-input:${readOrganizationWorkInput(repository, agentId, active).hash}`,
        taskTypes: [MAINTENANCE_TASK_TYPES.structureProposal] });
    }
  }
}

// Mutation owners retire only derivatives that depended on the changed records.
// Existing dismissal/revocation routines retain their ownership and rollback rules.
export function invalidateOrganizationProposals(repository, { agentId, memoryIds }) {
  const selected = JSON.stringify([...new Set(memoryIds)]);
  const actor = 'system:organization-invalidation';
  const note = 'Organization evidence changed; the previous proposal is no longer current.';
  return repository.transaction(() => {
    const structures = repository.database.prepare(`SELECT id FROM memory_structure_proposals proposal
      WHERE agent_id = ? AND review_state = 'pending' AND (
        EXISTS (SELECT 1 FROM json_each(member_ids_json) WHERE value IN (SELECT value FROM json_each(?)))
        OR EXISTS (SELECT 1 FROM json_each(metadata_json, '$.organizationInput.memories')
          WHERE json_extract(value, '$.id') IN (SELECT value FROM json_each(?))))`).all(agentId, selected, selected);
    for (const { id } of structures) {
      const proposal = repository.getStructureProposal(agentId, id);
      if (proposal.review_state !== 'pending' || organizationInputIsCurrent(repository, agentId, proposal.metadata.organizationInput)) continue;
      // A published episode's wording depends on its entire membership. A
      // change to that evidence invalidates its summary, not its surviving
      // member edges. The parent refresh below reads the current members.
      if (proposal.kind === 'episode' && proposal.result_memory_id) {
        repository.database.prepare(`UPDATE memory_structure_proposals
          SET metadata_json = json_set(metadata_json, '$.evidenceSuspended', 1)
          WHERE agent_id = ? AND id = ?`).run(agentId, id);
        continue;
      }
      resolveMemoryStructureProposal(repository, { agentId, proposalId: id, action: 'dismiss', resolvedBy: actor, note });
    }
    const relations = repository.database.prepare(`SELECT id FROM memory_relation_proposals
      WHERE agent_id = ? AND review_state IN ('pending', 'accepted')
        AND (from_memory_id IN (SELECT value FROM json_each(?)) OR to_memory_id IN (SELECT value FROM json_each(?)))`)
      .all(agentId, selected, selected);
    for (const { id } of relations) {
      const proposal = repository.getRelationProposal(agentId, id);
      retireStaleRelationProposal(repository, proposal);
    }
  });
}
