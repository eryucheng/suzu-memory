import { organizationInputIsCurrent, readOrganizationInput, readOrganizationWorkInput } from './organization-input.mjs';
import { resolveMemoryStructureProposal } from './structure-policy.mjs';
import { DIRECT_INGESTION_MEMORY_KINDS, memoryWorldsCompatible } from './ontology.mjs';
import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES } from './maintenance-tasks.mjs';
import { createHash } from 'node:crypto';
import { isFixedScopeMaterial, readStructureSummaryMaterial } from './structure-provenance.mjs';
import { retireStaleRelationProposal } from './relation-policy.mjs';
import { retireIneligibleStructureAssociations } from './association-graph.mjs';
import { enqueueStructureSummaryRefresh } from './structure-summary-refresh.mjs';

export { enqueueStructureSummaryRefresh };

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
    if (memory.kind === 'episode') continue;
    const material = readStructureSummaryMaterial(repository, memory);
    if (isFixedScopeMaterial(material) && !material.memoryIds.some(memberId => changed.has(memberId))) continue;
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

function fixedScopeStructureTarget(repository, agentId, proposal) {
  if (!proposal.result_memory_id || proposal.metadata?.structureSummaryBefore) return null;
  const target = repository.getMemory(proposal.result_memory_id);
  if (!target || target.agent_id !== agentId || target.kind !== proposal.kind || target.status !== 'active') return null;
  const material = readStructureSummaryMaterial(repository, target);
  const fixedScope = isFixedScopeMaterial(material)
    || proposal.metadata?.fixedScope === true
    || proposal.metadata?.topicScope === true
    || proposal.metadata?.linkOnly === true;
  return fixedScope ? target : null;
}

function trackedStructureProposalMemberIds(proposal) {
  const inputIds = (proposal.metadata?.organizationInput?.memories || []).map(item => item?.id);
  return [...new Set([...(proposal.memberIds || []), ...inputIds].filter(id => typeof id === 'string' && id))];
}

function allTrackedMembersActive(repository, agentId, container, memberIds) {
  return memberIds.length > 0 && memberIds.every(memberId => {
    const member = repository.getMemory(memberId);
    return Boolean(member && member.agent_id === agentId && member.status === 'active'
      && memoryWorldsCompatible(container, member, { allowRealSpaces: true }));
  });
}

function syncFixedScopeProposalInputs(repository, agentId, proposalIds) {
  if (!proposalIds.length) return;
  const update = repository.database.prepare(`UPDATE memory_structure_proposals
    SET metadata_json = json_remove(json_set(metadata_json, '$.organizationInput', json(?)), '$.evidenceSuspended')
    WHERE agent_id = ? AND id = ? AND review_state = 'pending'`);
  for (const id of proposalIds) {
    const proposal = repository.getStructureProposal(agentId, id);
    if (!proposal || proposal.review_state !== 'pending') continue;
    const trackedIds = trackedStructureProposalMemberIds(proposal);
    if (!trackedIds.length) continue;
    const version = proposal.metadata?.organizationInput?.version;
    const currentInput = readOrganizationInput(repository, agentId, trackedIds, version ? { version } : undefined);
    update.run(JSON.stringify(currentInput), agentId, id);
  }
}

export function invalidateChangedOrganizationInput(repository, agentId, memoryIds, { disputeStatus = false } = {}) {
  if (!memoryIds.length) return;
  const preservedFixedScopeIds = invalidateOrganizationProposals(repository, { agentId, memoryIds }) || [];
  const revision = disputeStatus ? '$.memoryDisputeRevision' : '$.organizationRevision';
  const advance = repository.database.prepare(`UPDATE memory_nodes SET metadata_json = json_set(metadata_json,
    ?, COALESCE(json_extract(metadata_json, ?), 0) + 1) WHERE agent_id = ? AND id = ?`);
  for (const id of memoryIds) advance.run(revision, revision, agentId, id);
  syncFixedScopeProposalInputs(repository, agentId, preservedFixedScopeIds);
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
    const preservedFixedScopeIds = [];
    const structures = repository.database.prepare(`SELECT id FROM memory_structure_proposals proposal
      WHERE agent_id = ? AND review_state = 'pending' AND (
        EXISTS (SELECT 1 FROM json_each(member_ids_json) WHERE value IN (SELECT value FROM json_each(?)))
        OR EXISTS (SELECT 1 FROM json_each(metadata_json, '$.organizationInput.memories')
          WHERE json_extract(value, '$.id') IN (SELECT value FROM json_each(?))))`).all(agentId, selected, selected);
    for (const { id } of structures) {
      const proposal = repository.getStructureProposal(agentId, id);
      if (proposal.review_state !== 'pending' || organizationInputIsCurrent(repository, agentId, proposal.metadata.organizationInput)) continue;
      const fixedScopeTarget = fixedScopeStructureTarget(repository, agentId, proposal);
      if (fixedScopeTarget && allTrackedMembersActive(repository, agentId, fixedScopeTarget, trackedStructureProposalMemberIds(proposal))) {
        preservedFixedScopeIds.push(id);
        continue;
      }
      // A published episode's wording depends on its membership. Retain its
      // surviving member edges and mark its pending proposal suspended when
      // a member leaves active status or for legacy non-fixed-scope episodes.
      if (proposal.kind === 'episode' && proposal.result_memory_id) {
        repository.database.prepare(`UPDATE memory_structure_proposals
          SET metadata_json = json_set(metadata_json, '$.evidenceSuspended', 1)
          WHERE agent_id = ? AND id = ?`).run(agentId, id);
        continue;
      }
      resolveMemoryStructureProposal(repository, { agentId, proposalId: id, action: 'dismiss', resolvedBy: actor, note });
    }
    syncFixedScopeProposalInputs(repository, agentId, preservedFixedScopeIds);
    const relations = repository.database.prepare(`SELECT id FROM memory_relation_proposals
      WHERE agent_id = ? AND review_state IN ('pending', 'accepted')
        AND (from_memory_id IN (SELECT value FROM json_each(?)) OR to_memory_id IN (SELECT value FROM json_each(?)))`)
      .all(agentId, selected, selected);
    for (const { id } of relations) {
      const proposal = repository.getRelationProposal(agentId, id);
      retireStaleRelationProposal(repository, proposal);
    }
    return preservedFixedScopeIds;
  });
}
