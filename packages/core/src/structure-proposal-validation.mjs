import { createHash } from "node:crypto";
import { isDeepStrictEqual } from 'node:util';
import { OrganizationCandidateError, OrganizationInputChangedError } from './organization-error.mjs';
import { readOrganizationInput, assertOrganizationInputCurrent } from './organization-input.mjs';
import {
  expectedStructureSummary,
  isFixedScopeMaterial,
  structureSummaryMatches,
  structureSummaryMaterial,
  readStructureSummaryMaterial,
} from './structure-provenance.mjs';
import { isValidCalendarDate } from './calendar-time.mjs';
import { memoryTextFields } from './person-storage.mjs';
import {
  MEMORY_ACTOR_ROLES,
  SUBJECT_ROLES,
  memoryWorldsCompatible,
} from "./ontology.mjs";

export function clean(value) {
  return String(value ?? "").trim();
}

function bounded(value, fallback, minimum = 0, maximum = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, number));
}

function validTimestamp(value) {
  return Number.isFinite(Date.parse(clean(value)));
}

function normalizeActorRoles(values) {
  const roles = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const role = clean(value?.role);
    const actorRole = clean(value?.actorRole ?? value?.actor_role);
    const actorKey = clean(value?.actorKey ?? value?.actor_key);
    if (!MEMORY_ACTOR_ROLES.includes(role)) {
      throw new OrganizationCandidateError(`Unknown memory actor role: ${role || "(empty)"}.`);
    }
    if (!SUBJECT_ROLES.includes(actorRole)) {
      throw new OrganizationCandidateError(`Unknown actor identity role: ${actorRole || "(empty)"}.`);
    }
    if (!["world", "unknown"].includes(actorRole) && !actorKey) {
      throw new OrganizationCandidateError("Memory actor role requires actorKey.");
    }
    const key = `${role}\u001f${actorRole}\u001f${actorKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    roles.push({
      role,
      actorRole,
      actorKey,
      isPrimary: Boolean(value?.isPrimary ?? value?.is_primary),
      confidence: bounded(value?.confidence, 1),
      provenance: clean(value?.provenance),
      metadata: value?.metadata && typeof value.metadata === "object" && !Array.isArray(value.metadata)
        ? value.metadata
        : {},
    });
  }
  return roles.sort((left, right) => (
    left.role.localeCompare(right.role)
    || left.actorRole.localeCompare(right.actorRole)
    || left.actorKey.localeCompare(right.actorKey)
  ));
}

export function validateMembers(repository, {
  agentId,
  kind,
  memberIds,
  minimum = 2,
  targetMemoryId = "",
}) {
  const ids = [...new Set(
    (Array.isArray(memberIds) ? memberIds : []).map(clean).filter(Boolean),
  )];
  if (ids.length < minimum) {
    throw new OrganizationCandidateError(`A structure proposal requires at least ${minimum} distinct member${minimum === 1 ? "" : "s"}.`);
  }
  if (clean(targetMemoryId) && ids.includes(clean(targetMemoryId))) {
    throw new OrganizationCandidateError("A structure target cannot also be one of its members.");
  }
  const members = ids.map((id) => repository.getMemory(id));
  if (members.some((memory) => !memory || memory.agent_id !== agentId)) {
    throw new OrganizationCandidateError("Every proposed member must exist for the same Agent.");
  }
  if (members.some((memory) => memory.status === "deleted")) {
    throw new OrganizationCandidateError("Deleted memories cannot become structure proposal members.");
  }
  if (
    kind === "episode"
    && members.some((memory) => ["episode", "topic", "topic_or_episode"].includes(memory.kind))
  ) {
    throw new OrganizationCandidateError("An episode proposal can contain only concrete memories.");
  }
  if (
    kind === "topic"
    && members.some((memory) => ["topic", "topic_or_episode"].includes(memory.kind))
  ) {
    throw new OrganizationCandidateError("A topic proposal cannot contain another topic.");
  }
  return members;
}

export function existingMembershipIds(repository, { agentId, kind, targetMemoryId }) {
  if (!clean(targetMemoryId)) return new Set();
  const statuses = ["active", "superseded", "disputed", "archived"];
  return new Set(repository.listContainerMemberIds({
    agentId,
    containerId: targetMemoryId,
    containerKind: kind,
    relation: kind === "episode" ? "part_of_episode" : "supports_topic",
    statuses,
  }));
}

export function structureScope(members, target = null) {
  const origin = target || members[0];
  if (members.some(member => !memoryWorldsCompatible(origin, member, { allowRealSpaces: true }))) {
    throw new OrganizationCandidateError("Structure members and target must share their reality and world scope.");
  }
  return { reality: origin.reality, worldId: origin.world_id, worldFrame: origin.world_frame };
}

export function validateAttachTarget(repository, { agentId, kind, targetMemoryId }) {
  const target = repository.getMemory(clean(targetMemoryId));
  if (!target || target.agent_id !== agentId) {
    throw new OrganizationCandidateError("Attach proposal target must exist for the same Agent.");
  }
  if (target.status !== "active" || target.kind !== kind) {
    throw new OrganizationCandidateError(`Attach proposal target must be an active ${kind} node.`);
  }
  return target;
}

export function normalizeProposal(repository, input = {}, { requireSummary = true } = {}) {
  if (!repository) throw new Error("Structure proposal requires a repository.");
  const agentId = clean(input.agentId);
  const operation = clean(input.operation) || "create";
  const targetMemoryId = clean(input.targetMemoryId ?? input.target_memory_id);
  const kind = clean(input.kind);
  if (!agentId || !["create", "attach"].includes(operation) || !["episode", "topic"].includes(kind)) {
    throw new OrganizationCandidateError("Structure proposal requires agentId, create/attach operation, and episode/topic kind.");
  }
  if (operation === "create" && targetMemoryId) {
    throw new OrganizationCandidateError("Create proposal cannot reference an existing target.");
  }
  if (operation === "attach" && !targetMemoryId) {
    throw new OrganizationCandidateError("Attach proposal requires targetMemoryId.");
  }

  if (input.expectedInput) assertOrganizationInputCurrent(repository, agentId, input.expectedInput);
  const target = operation === "attach"
    ? validateAttachTarget(repository, { agentId, kind, targetMemoryId })
    : null;
  let memberIds = [...new Set(
    (Array.isArray(input.memberIds) ? input.memberIds : []).map(clean).filter(Boolean),
  )];
  const members = validateMembers(repository, {
    agentId,
    kind,
    memberIds,
    minimum: operation === "attach" ? 1 : 2,
    targetMemoryId,
  });
  structureScope(members, target);
  let existing = new Set();
  if (target) {
    if (input.expectedTarget && !structureSummaryMatches(target, { revision: expectedStructureSummary(target).revision, ...input.expectedTarget })) {
      throw new OrganizationInputChangedError('Structure target summary changed after generation; regenerate from its current summary.');
    }
    existing = existingMembershipIds(repository, { agentId, kind, targetMemoryId });
    if (input.expectedTarget?.memberIds && (existing.size !== input.expectedTarget.memberIds.length
      || input.expectedTarget.memberIds.some(id => !existing.has(id)))) {
      throw new OrganizationInputChangedError('Structure target members changed after generation; regenerate from its current members.');
    }
    memberIds = memberIds.filter((id) => !existing.has(id));
    if (!memberIds.length) {
      throw new OrganizationCandidateError("Attach proposal must add at least one new member.", 'MEMORY_STRUCTURE_NO_NEW_MEMBERS');
    }
  }
  const targetSpans = target ? repository.listMemoryPersonSpans(target.id) : { title: [], content: [] };
  const fields = memoryTextFields(input, { trimContent: true });
  const linkOnly = Boolean(target && input.linkOnly === true);
  const content = linkOnly ? target.content : (fields.content?.text || target?.content || '');
  const title = linkOnly ? target.title : (fields.title?.text || target?.title || '');
  const personSpans = linkOnly ? targetSpans : {
    title: fields.title?.text ? fields.title.personSpans : targetSpans.title,
    content: fields.content?.text ? fields.content.personSpans : targetSpans.content,
  };
  const summaryChange = target && !linkOnly && (title !== target.title || content !== target.content
    || !isDeepStrictEqual(personSpans, targetSpans)) ? {
    structureSummaryBefore: { ...expectedStructureSummary(target),
      ...(targetSpans.title.length || targetSpans.content.length ? { personSpans: targetSpans } : {}),
      material: readStructureSummaryMaterial(repository, target),
      proposalId: target.metadata?.structureSummaryProposalId || '' },
  } : {};
  const subjectRole = target ? target.subject_role : clean(input.subjectRole) || "unknown";
  const subjectKey = target ? target.subject_key : clean(input.subjectKey);
  const eventDate = target ? clean(target.event_date) : clean(input.eventDate);
  const eventStart = target ? clean(target.event_start) : clean(input.eventStart);
  const eventEnd = target ? clean(target.event_end) : clean(input.eventEnd);
  const actorRoles = target
    ? normalizeActorRoles(repository.listMemoryRoles(target.id))
    : normalizeActorRoles(input.actorRoles);
  const primarySubjects = actorRoles.filter(actor => actor.role === 'subject' && actor.isPrimary);
  if (primarySubjects.length > 1 || primarySubjects.some(actor => actor.actorRole !== subjectRole || actor.actorKey !== subjectKey)) {
    throw new OrganizationCandidateError('A primary subject in actorRoles must match subjectRole and subjectKey.', 'MEMORY_STRUCTURE_INVALID_SUBJECT');
  }
  if (requireSummary && !content) throw new OrganizationCandidateError("Structure proposal content cannot be empty.");
  if (!SUBJECT_ROLES.includes(subjectRole)) {
    throw new OrganizationCandidateError(`Unknown structure subject role: ${subjectRole}.`);
  }
  if (!["world", "unknown"].includes(subjectRole) && !subjectKey) {
    throw new OrganizationCandidateError("Structure proposal subject requires subjectKey.");
  }
  if (kind === "episode") {
    if (eventDate && !isValidCalendarDate(eventDate)) {
      throw new OrganizationCandidateError("Episode proposal eventDate must be a valid YYYY-MM-DD date.");
    }
    if (eventStart && !validTimestamp(eventStart)) {
      throw new OrganizationCandidateError("Episode proposal eventStart must be a valid timestamp.");
    }
    if (eventEnd && !validTimestamp(eventEnd)) {
      throw new OrganizationCandidateError("Episode proposal eventEnd must be a valid timestamp.");
    }
    if (eventEnd && !eventStart) {
      throw new OrganizationCandidateError("Episode proposal eventEnd requires eventStart.");
    }
    if (eventStart && eventEnd && Date.parse(eventEnd) < Date.parse(eventStart)) {
      throw new OrganizationCandidateError("Episode proposal eventEnd cannot be before eventStart.");
    }
  } else if (eventDate || eventStart || eventEnd) {
    throw new OrganizationCandidateError("Topic proposal cannot carry event time.");
  }
  const fixedScope = operation === 'create' && (input.fixedScope === true || (kind === 'topic' && input.topicScope === true));
  const topicScope = kind === 'topic' && fixedScope;
  const scopeUnchanged = Boolean(target && !summaryChange.structureSummaryBefore
    && (linkOnly || isFixedScopeMaterial(readStructureSummaryMaterial(repository, target))));
  return {
    agentId,
    batchId: clean(input.batchId),
    operation,
    targetMemoryId: target?.id || "",
    kind,
    title,
    content,
    subjectRole,
    subjectKey,
    eventDate: eventDate || null,
    eventStart: eventStart || null,
    eventEnd: eventEnd || null,
    memberIds,
    actorRoles,
    confidence: bounded(input.confidence, 0.5),
    rationale: clean(input.rationale),
    provenance: clean(input.provenance) || "structure-proposal-v1",
    metadata: { ...(input.metadata && typeof input.metadata === "object" && !Array.isArray(input.metadata) ? input.metadata : {}),
      ...(personSpans.title.length || personSpans.content.length ? { personSpans } : {}),
      ...summaryChange,
      ...(fixedScope ? { fixedScope: true } : {}),
      ...(topicScope ? { topicScope: true } : {}),
      ...(linkOnly ? { linkOnly: true } : {}),
      organizationInput: readOrganizationInput(repository, agentId, scopeUnchanged ? memberIds : [...memberIds, ...existing]) },
    createdAt: clean(input.createdAt) || new Date().toISOString(),
  };
}

export function proposalHash(candidate) {
  return createHash("sha256").update(JSON.stringify({
    operation: candidate.operation,
    targetMemoryId: candidate.targetMemoryId,
    kind: candidate.kind,
    title: candidate.title,
    content: candidate.content,
    subjectRole: candidate.subjectRole,
    subjectKey: candidate.subjectKey,
    eventDate: candidate.eventDate,
    eventStart: candidate.eventStart,
    eventEnd: candidate.eventEnd,
    memberIds: [...candidate.memberIds].sort(),
    actorRoles: candidate.actorRoles.map((actor) => ({
      role: actor.role,
      actorRole: actor.actorRole,
      actorKey: actor.actorKey,
      isPrimary: actor.isPrimary,
    })),
    inputHash: candidate.metadata.organizationInput.hash,
    ...(candidate.metadata.personSpans && { personSpans: candidate.metadata.personSpans }),
  })).digest("hex");
}

export function findWithdrawnStructure(repository, candidate) {
  return repository.database.prepare(`SELECT id FROM memory_structure_proposals
    WHERE agent_id=? AND operation=? AND target_memory_id IS ? AND kind=? AND subject_role=? AND subject_key=?
      AND review_state='dismissed' AND resolved_by NOT LIKE 'system:%'
      AND (json_extract(metadata_json, '$.organizationInput.hash')=?
        OR json_type(metadata_json, '$.organizationInput') IS NULL)
      AND json_array_length(member_ids_json)=? AND NOT EXISTS (
        SELECT 1 FROM json_each(member_ids_json) member WHERE member.value NOT IN (SELECT value FROM json_each(?)))
    ORDER BY resolved_at DESC, id LIMIT 1`).get(candidate.agentId, candidate.operation, candidate.targetMemoryId || null,
    candidate.kind, candidate.subjectRole, candidate.subjectKey, candidate.metadata.organizationInput.hash,
    candidate.memberIds.length, JSON.stringify(candidate.memberIds));
}

export function pendingStructureMetadata(proposal) {
  const { organizationInput, structureSummaryBefore, fixedScope, topicScope, linkOnly, erasurePersonMemoryIds, personSpans, ...metadata } = proposal.metadata;
  const isTopicScope = proposal.kind === 'topic' && (topicScope === true || fixedScope === true);
  const isFixedScope = fixedScope === true || isTopicScope;
  return {
    ...metadata,
    structureProposalId: proposal.id,
    structureProposalProvenance: proposal.provenance,
    structureReviewState: "pending",
    structureSummaryMaterial: structureSummaryMaterial(proposal.title, proposal.content, proposal.memberIds, organizationInput,
      { fixedScope: isFixedScope, topicScope: isTopicScope, erasurePersonMemoryIds }),
  };
}

export function storedSummaryText(summary, personSpans = summary.metadata?.personSpans) {
  return { title: personSpans?.title?.length ? { text: summary.title, personSpans: personSpans.title } : summary.title,
    content: personSpans?.content?.length ? { text: summary.content, personSpans: personSpans.content } : summary.content };
}

export function pendingMembershipMetadata(proposal) {
  return {
    structureProposalId: proposal.id,
    structureReviewState: "pending",
  };
}

export function linkProposalMember(repository, {
  agentId,
  proposal,
  memoryId,
  containerId,
  metadata,
}) {
  const linkOptions = {
    agentId,
    memoryId,
    confidence: proposal.confidence,
    provenance: proposal.provenance,
    metadata,
  };
  return proposal.kind === "episode"
    ? repository.linkMemoryToEpisode({ ...linkOptions, episodeId: containerId })
    : repository.linkMemoryToTopic({ ...linkOptions, topicId: containerId });
}

export function proposalMembers(repository, { agentId, kind, memoryId }) {
  return kind === "episode"
    ? repository.listEpisodeMembers({ agentId, episodeId: memoryId })
    : repository.listTopicMembers({ agentId, topicId: memoryId });
}

export function proposalResultMemory(repository, proposal) {
  const memory = repository.getMemory(proposal.result_memory_id);
  if (!memory || memory.agent_id !== proposal.agent_id || memory.kind !== proposal.kind) {
    throw new Error("Structure proposal points to an invalid result memory.");
  }
  if (memory.status === "deleted") {
    throw new Error("Structure proposal result memory was deleted before review.");
  }
  return memory;
}
