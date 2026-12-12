import { createHash } from "node:crypto";
import { isDeepStrictEqual } from 'node:util';
import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES } from './maintenance-tasks.mjs';
import { OrganizationCandidateError, OrganizationInputChangedError } from './organization-error.mjs';
import { assertOrganizationInputCurrent, organizationInputIsCurrent } from './organization-input.mjs';
import { updateStructureAssociations } from './association-graph.mjs';
import { expectedStructureSummary, isFixedScopeMaterial, structureSummaryMatches, structureSummaryMaterial, readStructureSummaryMaterial, structureKnownAt } from './structure-provenance.mjs';
import { enqueueStructureSummaryRefresh } from './structure-summary-refresh.mjs';
import { withEmbeddingInputMutation } from './embedding-invalidation.mjs';
import {
  clean,
  validateMembers,
  existingMembershipIds,
  structureScope,
  validateAttachTarget,
  normalizeProposal,
  proposalHash,
  findWithdrawnStructure,
  pendingStructureMetadata,
  storedSummaryText,
  pendingMembershipMetadata,
  linkProposalMember,
  proposalMembers,
  proposalResultMemory,
} from './structure-proposal-validation.mjs';

export function materializeMemoryStructureProposal(repository, {
  agentId,
  proposalId,
  includeMembers = true,
} = {}) {
  if (!repository) throw new Error("Materializing a structure proposal requires a repository.");
  const normalizedAgentId = clean(agentId);
  const proposal = repository.getStructureProposal(normalizedAgentId, proposalId);
  if (!proposal) throw new Error("Structure proposal does not exist for this Agent.");
  if (proposal.review_state !== "pending") {
    throw new Error(`Only a pending structure proposal can be materialized; it is ${proposal.review_state}.`);
  }
  // A completed legacy write already has a result and owned membership. A
  // proposal that has never been applied still needs its original input version.
  if (!proposal.result_memory_id || proposal.metadata.organizationInput) {
    assertOrganizationInputCurrent(repository, normalizedAgentId, proposal.metadata.organizationInput);
  }
  const target = proposal.operation === "attach"
    ? validateAttachTarget(repository, {
      agentId: normalizedAgentId,
      kind: proposal.kind,
      targetMemoryId: proposal.targetMemoryId,
    })
    : null;
  const members = validateMembers(repository, {
    agentId: normalizedAgentId,
    kind: proposal.kind,
    memberIds: proposal.memberIds,
    minimum: proposal.operation === "attach" ? 1 : 2,
    targetMemoryId: proposal.targetMemoryId,
  });
  const scope = structureScope(members, target);
  if (proposal.result_memory_id) {
    const memory = proposalResultMemory(repository, proposal);
    structureScope(members, memory);
    if (!proposal.metadata.organizationInput) {
      const ownsResult = proposal.operation === 'attach' ? proposal.targetMemoryId === memory.id
        : memory.metadata?.structureProposalId === proposal.id;
      const linked = existingMembershipIds(repository, { agentId: normalizedAgentId, kind: proposal.kind, targetMemoryId: memory.id });
      if (!ownsResult || memory.status !== 'active' || members.some(member => !linked.has(member.id))) {
        throw new OrganizationInputChangedError('The legacy structure result and its membership can no longer be verified.');
      }
    }
    return {
      status: "already-materialized",
      proposal,
      memory,
      addedMemberIds: [],
      members: includeMembers ? proposalMembers(repository, {
        agentId: normalizedAgentId,
        kind: proposal.kind,
        memoryId: memory.id,
      }) : [],
    };
  }

  return repository.transaction(() => {
    const withdrawn = findWithdrawnStructure(repository, { ...proposal, agentId: normalizedAgentId,
      subjectRole: proposal.subject_role, subjectKey: proposal.subject_key });
    if (withdrawn) return { status: 'withdrawn', memory: null, addedMemberIds: [], members: [],
      proposal: repository.resolveStructureProposal({ agentId: normalizedAgentId, proposalId: proposal.id,
        resolution: 'dismissed', resolvedBy: 'system:structure-recovery', note: `Grouping was withdrawn as ${withdrawn.id}.` }) };
    const summaryBefore = proposal.metadata.structureSummaryBefore;
    const linkOnly = Boolean(target && !summaryBefore
      && (proposal.metadata.linkOnly === true || isFixedScopeMaterial(readStructureSummaryMaterial(repository, target))));
    if (target && summaryBefore
      && !structureSummaryMatches(target, { revision: expectedStructureSummary(target).revision, ...summaryBefore })) {
      throw new OrganizationInputChangedError('Structure target summary changed before this attachment could be applied.');
    }
    const existing = target ? existingMembershipIds(repository, {
      agentId: normalizedAgentId, kind: proposal.kind, targetMemoryId: target.id,
    }) : new Set();
    if (target?.kind === 'episode' && summaryBefore) {
      const evidenceIds = proposal.metadata.organizationInput.memories.map(memory => memory.id).filter(id => id !== target.id);
      const finalIds = new Set([...existing, ...proposal.memberIds]);
      if (evidenceIds.length !== finalIds.size || evidenceIds.some(id => !finalIds.has(id))) {
        throw new OrganizationInputChangedError('Episode members changed before this summary could be applied.');
      }
    }
    const knownAt = structureKnownAt(members);
    if (!knownAt) throw new OrganizationCandidateError('Structure members require a valid known or recorded time.');
    const common = {
      ...scope,
      agentId: normalizedAgentId,
      ...storedSummaryText(proposal),
      subjectRole: proposal.subject_role,
      subjectKey: proposal.subject_key,
      actorRoles: proposal.actorRoles,
      confidence: proposal.confidence,
      evidenceMode: "inferred",
      knownAt,
      metadata: pendingStructureMetadata(proposal),
    };
    let memory = target || (proposal.kind === "episode"
      ? repository.upsertEpisode({
        ...common,
        eventDate: proposal.event_date,
        eventStart: proposal.event_start,
        eventEnd: proposal.event_end,
      })
      : repository.upsertTopic(common));
    const addedMemberIds = [];
    for (const member of members) {
      if (existing.has(member.id)) continue;
      linkProposalMember(repository, {
        agentId: normalizedAgentId,
        proposal,
        memoryId: member.id,
        containerId: memory.id,
        metadata: pendingMembershipMetadata(proposal),
      });
      addedMemberIds.push(member.id);
    }
    if (target && proposal.kind === "episode") {
      memory = repository.expandEpisodeToMemories({
        agentId: normalizedAgentId,
        episodeId: target.id,
        memoryIds: members.map((member) => member.id),
      });
    }
    if (target && !linkOnly) {
      const allMembers = repository.listContainerMembers({
        agentId: normalizedAgentId, containerKind: proposal.kind, containerId: target.id,
        relation: proposal.kind === 'episode' ? 'part_of_episode' : 'supports_topic',
        statuses: ['active', 'superseded', 'disputed', 'archived'],
      });
      const attachedKnownAt = structureKnownAt(allMembers);
      if (!attachedKnownAt) throw new OrganizationCandidateError('Structure members require a valid known or recorded time.');
      if (Date.parse(target.known_at) !== Date.parse(attachedKnownAt)) {
        withEmbeddingInputMutation(repository, [target.id], () => repository.database.prepare(`
          UPDATE memory_nodes SET known_at = ?, updated_at = ? WHERE agent_id = ? AND id = ?`)
          .run(attachedKnownAt, new Date().toISOString(), normalizedAgentId, target.id));
      }
    }
    if (target && summaryBefore) {
      memory = repository.updateStructureSummary({ agentId: normalizedAgentId, memoryId: target.id,
        ...storedSummaryText(proposal), proposalId: proposal.id, reason: proposal.rationale,
        erasurePersonMemoryIds: proposal.metadata.erasurePersonMemoryIds });
    }
    const pending = repository.setPendingStructureProposalResult({
      agentId: normalizedAgentId,
      proposalId: proposal.id,
      resultMemoryId: memory.id,
    });
    if (!linkOnly) enqueueMemoryMaintenanceTasks({
      repository,
      agentId: normalizedAgentId,
      batchId: proposal.batch_id || proposal.id,
      memoryIds: [memory.id],
      taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding],
    });
    if (!linkOnly) updateStructureAssociations(repository, normalizedAgentId, [memory.id]);
    return {
      status: "materialized-pending-review",
      proposal: pending,
      memory: repository.getMemory(memory.id),
      addedMemberIds,
      members: includeMembers ? proposalMembers(repository, {
        agentId: normalizedAgentId,
        kind: proposal.kind,
        memoryId: memory.id,
      }) : [],
    };
  });
}

export function materializePendingMemoryStructureProposals(repository, {
  agentId,
  limit = 100,
} = {}) {
  if (!repository) throw new Error("Materializing pending structure proposals requires a repository.");
  const normalizedAgentId = clean(agentId);
  if (!normalizedAgentId) throw new Error("Materializing pending structure proposals requires agentId.");
  const materialized = [];
  const skipped = [];
  const retired = [];
  const failed = [];
  const size = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
  const page = repository.database.prepare(`SELECT id FROM memory_structure_proposals
    WHERE agent_id = ? AND review_state = 'pending' AND result_memory_id IS NULL AND id > ?
    ORDER BY id LIMIT ?`);
  let cursor = '';
  for (;;) {
    const proposals = page.all(normalizedAgentId, cursor, size);
    if (!proposals.length) break;
    for (const { id } of proposals) {
      cursor = id;
      try {
        const result = materializeMemoryStructureProposal(repository, { agentId: normalizedAgentId, proposalId: id });
        if (result.status === 'already-materialized') skipped.push(result);
        else if (result.status === 'withdrawn') retired.push(result);
        else materialized.push(result);
      } catch (error) {
        failed.push({ proposalId: id, error: error.message });
      }
    }
  }
  return {
    total: materialized.length + skipped.length + retired.length + failed.length,
    materialized,
    skipped,
    retired,
    failed,
  };
}

// Membership planning uses the same semantic boundary as persistence, before
// purchasing a summary. No proposal or temporary container is written here.
export function validateStructureMembership(repository, input) {
  const candidate = normalizeProposal(repository, input, { requireSummary: false });
  if (findWithdrawnStructure(repository, candidate)) {
    throw new OrganizationCandidateError('This structure grouping was withdrawn for the same evidence.', 'MEMORY_STRUCTURE_WITHDRAWN');
  }
  return candidate;
}

export function proposeMemoryStructure(repository, input = {}) {
  return repository.transaction(() => {
    const candidate = normalizeProposal(repository, input);
    const withdrawn = findWithdrawnStructure(repository, candidate);
    if (withdrawn) return { ...repository.getStructureProposal(candidate.agentId, withdrawn.id), wasInserted: false };
    const hash = proposalHash(candidate);
    const id = clean(input.id) || `structure-proposal-${createHash("sha256")
      .update(`${candidate.agentId}\u001f${hash}`).digest("hex").slice(0, 24)}`;
    const proposal = repository.recordStructureProposal({
      ...candidate,
      id,
      proposalHash: hash,
    });
    if (!proposal.wasInserted) return proposal;
    const materialized = materializeMemoryStructureProposal(repository, {
      agentId: candidate.agentId,
      proposalId: proposal.id,
      includeMembers: false,
    });
    return {
      ...materialized.proposal,
      wasInserted: true,
      materialization: materialized.status,
    };
  });
}

function restoreStructureSummary(repository, memory, dismissedId) {
  const ownerId = memory.metadata?.structureSummaryProposalId;
  if (!ownerId || memory.status !== 'active') return null;
  let owner = repository.getStructureProposal(memory.agent_id, ownerId);
  // Preserve subsequent edits made outside this proposal's summary chain.
  const generatedHash = createHash('sha256').update(JSON.stringify([memory.title, memory.content])).digest('hex');
  if (!owner || ((owner.title !== memory.title || owner.content !== memory.content)
    && memory.metadata.structureSummaryHash !== generatedHash)) return null;
  const members = existingMembershipIds(repository, { agentId: memory.agent_id, kind: memory.kind, targetMemoryId: memory.id });
  const seen = new Set(), versions = [];
  let restored = { title: memory.title, content: memory.content, proposalId: ownerId };
  while (owner && !seen.has(owner.id)) {
    seen.add(owner.id);
    const before = owner.metadata.structureSummaryBefore;
    if (!before) return null;
    versions.push(owner);
    restored = { title: before.title, content: before.content, personSpans: before.personSpans,
      proposalId: '', material: before.material || null };
    const previous = before.proposalId ? repository.getStructureProposal(memory.agent_id, before.proposalId) : null;
    if (!previous || previous.title !== before.title || previous.content !== before.content) break;
    owner = previous;
  }
  const replayed = new Set();
  for (const version of versions.reverse()) {
    const input = version.metadata.organizationInput;
    if (version.id === dismissedId || version.review_state === 'dismissed'
      || !organizationInputIsCurrent(repository, memory.agent_id, input)
      || input.memories.some(item => !members.has(item.id))) break;
    restored = { title: version.title, content: version.content, proposalId: version.id, personSpans: version.metadata.personSpans,
      material: structureSummaryMaterial(version.title, version.content, [...input.memories.map(item => item.id)], input,
        { erasurePersonMemoryIds: version.metadata.erasurePersonMemoryIds }) };
    replayed.add(version.id);
  }
  if (restored.proposalId === ownerId) return null;
  if (restored.material && (!organizationInputIsCurrent(repository, memory.agent_id, restored.material.inputVersion)
    || restored.material.memoryIds.some(id => !members.has(id)))) {
    enqueueStructureSummaryRefresh(repository, memory.agent_id, memory);
    return memory;
  }
  const needsRefresh = versions.some(version => version.id !== dismissedId && version.review_state !== 'dismissed'
    && !replayed.has(version.id) && version.memberIds.some(id => members.has(id)));
  const result = repository.updateStructureSummary({ agentId: memory.agent_id, memoryId: memory.id,
    ...storedSummaryText(restored, restored.personSpans), proposalId: restored.proposalId,
    erasurePersonMemoryIds: restored.material?.erasurePersonMemoryIds,
    sourceMemoryIds: restored.material?.memoryIds || null,
    fixedScope: isFixedScopeMaterial(restored.material),
    topicScope: memory.kind === 'topic' && restored.material?.topicScope === true,
    reason: 'Structure attachment dismissed.' });
  if (needsRefresh && memory.kind !== 'episode') repository.enqueueMaintenanceTask({ agentId: memory.agent_id, lane: 'semantic',
    taskType: MAINTENANCE_TASK_TYPES.structureSummary,
    payload: { batchId: dismissedId, memoryIds: [memory.id],
      expectedSummary: expectedStructureSummary(result) } });
  else enqueueMemoryMaintenanceTasks({ repository, agentId: memory.agent_id, batchId: dismissedId,
    memoryIds: [memory.id], taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding] });
  return result;
}

function withdrawStructureCreation(repository, proposal, memory, actor, reason) {
  if (!memory || memory.status !== 'active' || memory.metadata?.manuallyEdited
    || memory.metadata?.structureProposalId !== proposal.id) return null;
  const agentId = memory.agent_id;
  const remaining = repository.listContainerMembers({ agentId, containerId: memory.id, containerKind: memory.kind,
    relation: memory.kind === 'topic' ? 'supports_topic' : 'part_of_episode',
    statuses: ['active', 'superseded', 'disputed', 'archived'] });
  const material = readStructureSummaryMaterial(repository, memory);
  const ownsSummary = !memory.metadata?.structureSummaryProposalId
    && memory.title === proposal.title && memory.content === proposal.content
    && isDeepStrictEqual(repository.listMemoryPersonSpans(memory.id), proposal.metadata.personSpans ?? { title: [], content: [] });
  if (!remaining.length) {
    if (ownsSummary) return repository.setMemoryDeleted({ agentId, memoryId: memory.id, actor, reason });
    // A later generated summary with no surviving members can no longer serve as evidence.
    if (material?.memoryIds.length) return repository.updateMemoryStatus(memory.id, 'archived');
    return null;
  }
  const ids = new Set(remaining.map(member => member.id));
  if (!ownsSummary && (!material || material.memoryIds.every(id => ids.has(id)))) return null;

  if (memory.kind === 'topic' && isFixedScopeMaterial(material)) {
    enqueueStructureSummaryRefresh(repository, agentId, memory);
    return memory;
  }

  // Retain the container and independent membership. Immediately use existing
  // evidence in place of the old summary while its normal refresh is pending.
  const [first] = remaining;
  const result = repository.updateStructureSummary({ agentId, memoryId: memory.id,
    ...storedSummaryText(first, repository.listMemoryPersonSpans(first.id)), sourceMemoryIds: [first.id],
    fixedScope: isFixedScopeMaterial(material),
    topicScope: memory.kind === 'topic' && material?.topicScope === true,
    actor, reason });
  if (remaining.length > 1 && memory.kind !== 'episode') repository.enqueueMaintenanceTask({ agentId, lane: 'semantic', taskType: MAINTENANCE_TASK_TYPES.structureSummary,
    payload: { batchId: proposal.id, memoryIds: [memory.id], expectedSummary: expectedStructureSummary(result),
      invalidatesSummary: false } });
  enqueueMemoryMaintenanceTasks({ repository, agentId, batchId: proposal.id, memoryIds: [memory.id],
    taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding] });
  return result;
}

function withdrawStructureResult(repository, proposal, actor, reason) {
  const original = proposal.result_memory_id ? repository.getMemory(proposal.result_memory_id) : null;
  if (original && (original.agent_id !== proposal.agent_id || original.kind !== proposal.kind)) {
    throw new Error('Structure proposal points to an invalid result memory.');
  }
  const removedMemberships = proposal.result_memory_id ? repository.removeStructureProposalMemberships({
    agentId: proposal.agent_id, proposalId: proposal.id,
  }) : 0;
  let memory = null;
  if (proposal.operation === 'create') memory = withdrawStructureCreation(repository, proposal, original, actor, reason);
  else if (original && proposal.metadata.structureSummaryBefore) {
    memory = restoreStructureSummary(repository, original, proposal.id);
  }
  if (proposal.operation === 'attach' && !memory && original?.kind === 'topic' && original.status === 'active' && removedMemberships) {
    const material = readStructureSummaryMaterial(repository, original);
    if (material?.memoryIds.some(id => proposal.memberIds.includes(id))) {
      enqueueStructureSummaryRefresh(repository, original.agent_id, original);
    }
  }
  if (removedMemberships && original?.kind === 'episode' && (memory ?? original).status === 'active'
    && original.metadata.structureProposalId && !original.metadata.manuallyEdited) {
    memory = repository.expandEpisodeToMemories({ agentId: original.agent_id, episodeId: original.id });
  }
  if (removedMemberships && proposal.operation === 'attach' && original?.kind === 'topic') {
    const episodes = proposal.memberIds.filter(id => repository.getMemory(id)?.kind === 'episode');
    if (episodes.length) updateStructureAssociations(repository, original.agent_id, [original.id, ...episodes]);
  }
  return { memory, removedMemberships };
}

export function resolveMemoryStructureProposal(repository, {
  agentId,
  proposalId,
  action,
  resolvedBy = "human",
  note = "",
} = {}) {
  if (!repository) throw new Error("Resolving a structure proposal requires a repository.");
  const normalizedAgentId = clean(agentId);
  const normalizedAction = clean(action);
  const proposal = repository.getStructureProposal(normalizedAgentId, proposalId);
  if (!proposal) throw new Error("Structure proposal does not exist for this Agent.");
  const withdrawing = normalizedAction === 'dismiss' && proposal.review_state === 'accepted' && proposal.result_memory_id;
  if (proposal.review_state !== "pending" && !withdrawing) {
    throw new Error(`Structure proposal is already ${proposal.review_state}.`);
  }
  if (!["accept", "dismiss"].includes(normalizedAction)) {
    throw new Error(`Unknown structure proposal action: ${normalizedAction || "(empty)"}.`);
  }
  if (normalizedAction === "dismiss") {
    return repository.transaction(() => {
      const result = withdrawStructureResult(repository, proposal, resolvedBy,
        clean(note) || 'Structure proposal was dismissed during review.');
      return {
        status: "dismissed",
        proposal: repository.resolveStructureProposal({
          agentId: normalizedAgentId,
          proposalId: proposal.id,
          resolution: "dismissed",
          resolvedBy,
          note,
        }),
        ...result,
        members: [],
      };
    });
  }

  const materialized = materializeMemoryStructureProposal(repository, {
    agentId: normalizedAgentId,
    proposalId: proposal.id,
  });
  if (materialized.status === 'withdrawn') {
    throw new OrganizationCandidateError('This structure grouping was withdrawn for the same evidence.', 'MEMORY_STRUCTURE_WITHDRAWN');
  }
  return repository.transaction(() => {
    let memory = materialized.memory;
    const reviewedAt = new Date().toISOString();
    if (proposal.operation === "create") {
      memory = repository.updateMemoryMetadata({
        agentId: normalizedAgentId,
        memoryId: memory.id,
        metadata: {
          ...memory.metadata,
          structureReviewState: "accepted",
          structureReviewedBy: clean(resolvedBy) || "human",
          structureReviewedAt: reviewedAt,
        },
        actor: resolvedBy,
        reason: clean(note) || "Structure proposal accepted during review.",
      });
    }
    repository.updateStructureProposalMembershipReviewState({
      agentId: normalizedAgentId,
      proposalId: proposal.id,
      reviewState: "accepted",
      reviewedBy: resolvedBy,
      reviewedAt,
    });
    const resolved = repository.resolveStructureProposal({
      agentId: normalizedAgentId,
      proposalId: proposal.id,
      resolution: "accepted",
      resultMemoryId: memory.id,
      resolvedBy,
      note,
    });
    return {
      status: "accepted",
      proposal: resolved,
      memory: repository.getMemory(memory.id),
      addedMemberIds: proposal.memberIds,
      members: proposalMembers(repository, {
        agentId: normalizedAgentId,
        kind: proposal.kind,
        memoryId: memory.id,
      }),
    };
  });
}
