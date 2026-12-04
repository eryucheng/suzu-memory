import {
  expectedStructureSummary,
  readStructureSummaryMaterial,
  structureSummaryMaterial,
  structureKnownAt,
} from './structure-provenance.mjs';
import { retirePendingMemoryMaintenanceTasks } from './maintenance-tasks.mjs';
import {
  invalidateReportedPreferenceEvidence,
  restoreReportedPreferenceEvidence,
  suspendedReportedPreferenceMemory,
  REPORTED_STATE_REINFORCEMENT_PROVENANCE,
} from "./reported-state-policy.mjs";
import { reconcileReportedStateEvidence } from './reported-state-evidence.mjs';
import { reportedStateEvidenceAvailable } from './memory-input.mjs';
import { invalidatePreferenceStateEvidence } from './preference-state-policy.mjs';
import {
  invalidateStateEvidenceMemories,
  materializeStateEvidenceMemory,
  stateEvidenceMayRestore,
} from './state-evidence-memory.mjs';
import { createHash, randomUUID } from "node:crypto";
import { deriveEpisodeBoundary, isValidCalendarDate } from './calendar-time.mjs';
import { enqueueMemoryEmbeddingRefresh, withEmbeddingInputMutation } from './embedding-invalidation.mjs';
import { eventContinuityFingerprint, invalidateEventContinuity } from './event-continuity-policy.mjs';
import { enqueueStructureSummaryRefresh, finishOrganizationInputMutation } from './organization-invalidation.mjs';
import { readOrganizationInput } from './organization-input.mjs';
import { relationProposalOwnsEdge, MEMORY_EXPLANATORY_RELATIONS } from './relation-policy.mjs';
import {
  retireIneligibleStructureAssociations,
  retireStructureAssociations,
  updateStructureAssociations,
} from './association-graph.mjs';
import { refreshMemoryDisputes } from './memory-disputes.mjs';
import { currentEventSourceExecution, executionEventSourceView } from './event-source-execution.mjs';
import { isDeepStrictEqual } from 'node:util';
import { memoryTextFields, writeMemoryPersonSpans } from './person-storage.mjs';
import { normalizePersonStateDraft, ownsPersonFacts } from './person-facts.mjs';
import {
  MEMORY_STATE_FAMILY_STORAGE_VALUES,
  MEMORY_STATE_PHASES,
  REPRESENTATION_LAYERS,
  WORLD_FRAMES,
  memoryWorldsCompatible,
  memoryWorldScope,
  isBigNeuronKind,
  isMemoryKindAllowedForStateFamily,
  isStatefulMemoryKind,
} from "./ontology.mjs";
import { NON_STATE_SCOPE_KEY, ROOT_STATE_SCOPE_KEY, isValidStateScopeKey } from "./state-scope.mjs";
import {
  clean,
  nowIso,
  json,
  canonicalJson,
  parseJson,
  bounded,
  cleanStringList,
  stableId,
  normalizeNode,
  validTimestamp,
  normalizeSource,
  normalizeEdge,
} from './repository-shared.mjs';

function normalizeEvidenceSource(row) {
  if (!row) return null;
  return {
    ...normalizeSource(row),
    source_trust: Number(row.source_trust),
    evidence_strength: Number(row.evidence_strength),
    evidenceMetadata: parseJson(row.link_metadata_json, {}),
  };
}

function normalizeStructureProposal(row) {
  if (!row) return null;
  return {
    ...row,
    operation: clean(row.operation) || "create",
    targetMemoryId: clean(row.target_memory_id),
    memberIds: parseJson(row.member_ids_json, []),
    actorRoles: parseJson(row.actor_roles_json, []),
    confidence: Number(row.confidence),
    metadata: parseJson(row.metadata_json, {}),
  };
}

function normalizeRelationProposal(row, evidence = []) {
  if (!row) return null;
  return {
    ...row,
    weight: Number(row.weight),
    confidence: Number(row.confidence),
    metadata: parseJson(row.metadata_json, {}),
    evidence: evidence.map((item) => ({
      ...normalizeSource(item),
      endpointCoverage: item.endpoint_coverage,
    })),
  };
}

function nodeSnapshot(node) {
  if (!node) return {};
  const {
    metadata_json: _metadataJson,
    ...snapshot
  } = node;
  return snapshot;
}

export const memoryMethods = {
  upsertMemory({
    id = "",
    agentId,
    kind,
    layer,
    title = "",
    content,
    subjectRole = "unknown",
    subjectKey = "",
    canonicalKey = "",
    reality = "real",
    worldId = "primary",
    worldFrame = "unknown",
    evidenceMode = "imported",
    representationLayer = "unspecified",
    stateFamily = "",
    statePhase = "",
    stateScopeKey = "",
    temporalState = "historical",
    revisionAction = "add",
    eventDate = null,
    eventStart = null,
    eventEnd = null,
    knownAt = null,
    validFrom = null,
    validTo = null,
    recordedAt = nowIso(),
    status = "active",
    confidence = 1,
    importance = 0.5,
    perspective = "",
    actorRoles = [],
    metadata = {},
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedKind = clean(kind);
    const normalizedLayer = clean(layer);
    const fields = memoryTextFields({ title, content });
    const normalizedContent = fields.content.text;
    const normalizedRepresentationLayer = clean(representationLayer) || "unspecified";
    const normalizedWorldId = clean(worldId) || "primary";
    const normalizedWorldFrame = clean(worldFrame) || "unknown";
    const stateful = isStatefulMemoryKind(normalizedKind);
    const normalizedStateFamily = clean(stateFamily)
      || (stateful ? "unspecified" : "not_applicable");
    const normalizedStatePhase = clean(statePhase)
      || (stateful ? "unspecified" : "not_applicable");
    const normalizedStateScopeKey = clean(stateScopeKey)
      || (stateful ? ROOT_STATE_SCOPE_KEY : NON_STATE_SCOPE_KEY);
    if (!normalizedAgentId || !normalizedKind || !normalizedLayer) {
      throw new Error("Memory requires agentId, kind, and layer.");
    }
    if (!normalizedContent.trim()) throw new Error("Memory content cannot be empty.");
    if (!WORLD_FRAMES.includes(normalizedWorldFrame)) {
      throw new Error("Memory worldFrame is invalid.");
    }
    if (!REPRESENTATION_LAYERS.includes(normalizedRepresentationLayer)) {
      throw new Error("Memory representationLayer is invalid.");
    }
    if (!MEMORY_STATE_FAMILY_STORAGE_VALUES.includes(normalizedStateFamily)) {
      throw new Error("Memory stateFamily is invalid.");
    }
    if (!MEMORY_STATE_PHASES.includes(normalizedStatePhase)) {
      throw new Error("Memory statePhase is invalid.");
    }
    if (!isValidStateScopeKey(normalizedStateScopeKey)) {
      throw new Error("Memory stateScopeKey is invalid.");
    }
    if (!stateful && (normalizedStateFamily !== "not_applicable"
      || normalizedStatePhase !== "not_applicable"
      || normalizedStateScopeKey !== NON_STATE_SCOPE_KEY)) {
      throw new Error("Non-state memory cannot carry stateFamily or statePhase or stateScopeKey.");
    }
    if (stateful && normalizedStateFamily === "not_applicable") {
      throw new Error("Stateful memory cannot use a not_applicable stateFamily.");
    }
    if (stateful && normalizedStatePhase === "not_applicable") {
      throw new Error("Stateful memory cannot use a not_applicable statePhase.");
    }
    if (stateful && normalizedStateScopeKey === NON_STATE_SCOPE_KEY) {
      throw new Error("Stateful memory cannot use a not_applicable stateScopeKey.");
    }
    if (stateful && normalizedStateFamily !== "unspecified"
      && !isMemoryKindAllowedForStateFamily(normalizedKind, normalizedStateFamily)) {
      throw new Error(`Memory kind ${normalizedKind} is not allowed for stateFamily ${normalizedStateFamily}.`);
    }

    const memoryId = clean(id) || `mem-${randomUUID()}`;
    return withEmbeddingInputMutation(this, [memoryId], () => {
      const existingMemory = this.getMemory(memoryId);
      if (existingMemory && existingMemory.agent_id !== normalizedAgentId) {
        throw new Error("Memory id already belongs to another Agent.");
      }
      if (existingMemory && existingMemory.state_scope_key !== normalizedStateScopeKey) {
        throw new Error("A memory node cannot change its state scope identity.");
      }
      const coordinates = this.personStorageEnabled() ? this.listMemoryPersonSpans(memoryId) : null;
      const personSpans = { title: fields.title.personSpans, content: fields.content.personSpans };
      if (!coordinates && Object.values(personSpans).some(spans => spans.length)) throw new Error('Person spans require schema v67.');
      const personTextRevision = Number(existingMemory?.metadata?.personTextRevision || 0) + Number(Boolean(coordinates
        && !isDeepStrictEqual(coordinates, personSpans)));
      const state = { agent_id: normalizedAgentId, state_family: normalizedStateFamily,
        representation_layer: normalizedRepresentationLayer, subject_role: clean(subjectRole), subject_key: clean(subjectKey),
        reality: clean(reality) || 'real', world_id: normalizedWorldId, world_frame: normalizedWorldFrame };
      const nextMetadata = { ...metadata, ...(personTextRevision && { personTextRevision }) };
      if (coordinates && ownsPersonFacts(state) && nextMetadata.reportedStateDraft) {
        nextMetadata.reportedStateDraft = normalizePersonStateDraft(this, state, nextMetadata.reportedStateDraft);
      }
      const timestamp = nowIso();
      this.database.prepare(`
        INSERT INTO memory_nodes (
          id, agent_id, kind, layer, title, content, event_date, event_start, event_end,
          known_at, recorded_at, status, confidence, importance, perspective,
          metadata_json, created_at, updated_at, subject_role, subject_key,
          canonical_key, reality, world_id, world_frame, evidence_mode, representation_layer, state_family, state_phase,
          state_scope_key,
          temporal_state, revision_action,
          valid_from, valid_to
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          kind = excluded.kind,
          layer = excluded.layer,
          title = excluded.title,
          content = excluded.content,
          event_date = excluded.event_date,
          event_start = excluded.event_start,
          event_end = excluded.event_end,
          known_at = excluded.known_at,
          recorded_at = excluded.recorded_at,
          status = excluded.status,
          confidence = excluded.confidence,
          importance = excluded.importance,
          perspective = excluded.perspective,
          metadata_json = excluded.metadata_json,
          subject_role = excluded.subject_role,
          subject_key = excluded.subject_key,
          canonical_key = excluded.canonical_key,
          reality = excluded.reality,
          world_id = excluded.world_id,
          world_frame = excluded.world_frame,
          evidence_mode = excluded.evidence_mode,
          representation_layer = excluded.representation_layer,
          state_family = excluded.state_family,
          state_phase = excluded.state_phase,
          state_scope_key = excluded.state_scope_key,
          temporal_state = excluded.temporal_state,
          revision_action = excluded.revision_action,
          valid_from = excluded.valid_from,
          valid_to = excluded.valid_to,
          updated_at = excluded.updated_at
      `).run(
        memoryId,
        normalizedAgentId,
        normalizedKind,
        normalizedLayer,
        fields.title.text,
        normalizedContent,
        eventDate || null,
        eventStart || null,
        eventEnd || null,
        knownAt || recordedAt,
        recordedAt,
        status,
        bounded(confidence, 1),
        bounded(importance, 0.5),
        clean(perspective),
        json(nextMetadata, {}),
        timestamp,
        timestamp,
        clean(subjectRole) || "unknown",
        clean(subjectKey),
        clean(canonicalKey),
        clean(reality) || "real",
        normalizedWorldId,
        normalizedWorldFrame,
        clean(evidenceMode) || "imported",
        normalizedRepresentationLayer,
        normalizedStateFamily,
        normalizedStatePhase,
        normalizedStateScopeKey,
        clean(temporalState) || "historical",
        clean(revisionAction) || "add",
        validFrom || null,
        validTo || null,
      );
      if (coordinates) writeMemoryPersonSpans(this, { ...state, id: memoryId, title: fields.title.text, content: normalizedContent }, personSpans);
      this.syncPrimarySubjectRole({
        memoryId,
        agentId: normalizedAgentId,
        actorRole: clean(subjectRole) || "unknown",
        actorKey: clean(subjectKey),
      });
      for (const role of Array.isArray(actorRoles) ? actorRoles : []) {
        this.upsertMemoryRole({
          memoryId,
          agentId: normalizedAgentId,
          ...role,
        });
      }
      if (ownsPersonFacts(state) || ownsPersonFacts(existingMemory)) this.queuePersonProjection({ factId: memoryId });
      this.syncSearch(memoryId);
      return this.getMemory(memoryId);
    }, { utteranceNeighbors: normalizedKind === 'utterance' || this.getMemory(memoryId)?.kind === 'utterance' });
  },

  getMemory(id) {
    return normalizeNode(
      this.database.prepare("SELECT * FROM memory_nodes WHERE id = ?").get(id),
    );
  },

  upsertEpisode({
    agentId,
    eventDate = null,
    eventStart = null,
    eventEnd = null,
    evidenceMode = "manual",
    temporalState = eventEnd ? "completed" : "historical",
    ...memory
  }) {
    const normalizedDate = clean(eventDate);
    const normalizedStart = clean(eventStart);
    const normalizedEnd = clean(eventEnd);
    if (normalizedDate && !isValidCalendarDate(normalizedDate)) {
      throw new Error("Episode eventDate must be a valid YYYY-MM-DD date.");
    }
    if (normalizedStart && !validTimestamp(normalizedStart)) {
      throw new Error("Episode eventStart must be a valid timestamp.");
    }
    if (normalizedEnd && !validTimestamp(normalizedEnd)) {
      throw new Error("Episode eventEnd must be a valid timestamp.");
    }
    if (normalizedEnd && !normalizedStart) {
      throw new Error("Episode eventEnd requires eventStart.");
    }
    if (normalizedStart && normalizedEnd && Date.parse(normalizedEnd) < Date.parse(normalizedStart)) {
      throw new Error("Episode eventEnd cannot be before eventStart.");
    }
    return this.upsertMemory({
      ...memory,
      agentId,
      kind: "episode",
      layer: "episodic",
      eventDate: normalizedDate || null,
      eventStart: normalizedStart || null,
      eventEnd: normalizedEnd || null,
      evidenceMode: clean(evidenceMode) || "manual",
      temporalState: clean(temporalState) || "historical",
    });
  },

  upsertTopic({
    agentId,
    eventDate = null,
    eventStart = null,
    eventEnd = null,
    evidenceMode = "manual",
    temporalState = "timeless",
    ...memory
  }) {
    if (clean(eventDate) || clean(eventStart) || clean(eventEnd)) {
      throw new Error("Topic cannot carry event time; link time-bearing memories instead.");
    }
    return this.upsertMemory({
      ...memory,
      agentId,
      kind: "topic",
      layer: "semantic",
      eventDate: null,
      eventStart: null,
      eventEnd: null,
      evidenceMode: clean(evidenceMode) || "manual",
      temporalState: clean(temporalState) || "timeless",
    });
  },

  linkMemoryToEpisode({
    agentId,
    memoryId,
    episodeId,
    weight = 0.95,
    confidence = 1,
    provenance = "manual-structure",
    metadata = {},
  }) {
    return this.linkMemoryContainer({
      agentId,
      memoryId,
      containerId: episodeId,
      containerKind: "episode",
      relation: "part_of_episode",
      weight,
      confidence,
      provenance,
      metadata,
    });
  },

  linkMemoryToTopic({
    agentId,
    memoryId,
    topicId,
    weight = 0.9,
    confidence = 1,
    provenance = "manual-structure",
    metadata = {},
  }) {
    return this.linkMemoryContainer({
      agentId,
      memoryId,
      containerId: topicId,
      containerKind: "topic",
      relation: "supports_topic",
      weight,
      confidence,
      provenance,
      metadata,
    });
  },

  linkMemoryContainer({
    agentId,
    memoryId,
    containerId,
    containerKind,
    relation,
    weight,
    confidence,
    provenance,
    metadata,
  }) {
    const normalizedAgentId = clean(agentId);
    const source = this.getMemory(clean(memoryId));
    const container = this.getMemory(clean(containerId));
    if (!normalizedAgentId || !source || source.agent_id !== normalizedAgentId) {
      throw new Error("Membership source must exist for this Agent.");
    }
    if (!container || container.agent_id !== normalizedAgentId) {
      throw new Error("Membership target must exist for this Agent.");
    }
    if (source.status === "deleted" || container.status === "deleted") {
      throw new Error("Deleted memories cannot participate in active membership.");
    }
    if (container.kind !== containerKind) {
      throw new Error(`Membership target must be a ${containerKind} node.`);
    }
    if (containerKind === "episode" && ["episode", "topic", "topic_or_episode"].includes(source.kind)) {
      throw new Error("Only concrete memories can be members of an episode.");
    }
    if (containerKind === "topic" && ["topic", "topic_or_episode"].includes(source.kind)) {
      throw new Error("A topic cannot support another topic in the current model.");
    }
    if (!memoryWorldsCompatible(source, container, { allowRealSpaces: true })) {
      throw new Error("Membership source and target must share their reality and world scope.");
    }
    const link = {
      agentId: normalizedAgentId,
      fromMemoryId: source.id,
      toMemoryId: container.id,
      relation,
      direction: "directed",
      weight,
      confidence,
      provenance,
      metadata,
    };
    if (source.kind !== 'episode') return this.upsertEdge(link);
    return this.transaction(() => {
      const edge = this.upsertEdge(link);
      retireStructureAssociations(this, normalizedAgentId, source.id, container.id);
      return edge;
    });
  },

  listEpisodeMembers({ agentId, episodeId, statuses = ["active"] }) {
    return this.listContainerMembers({
      agentId,
      containerId: episodeId,
      containerKind: "episode",
      relation: "part_of_episode",
      statuses,
    });
  },

  listTopicMembers({ agentId, topicId, statuses = ["active"] }) {
    return this.listContainerMembers({
      agentId,
      containerId: topicId,
      containerKind: "topic",
      relation: "supports_topic",
      statuses,
    });
  },

  expandEpisodeToMemories({ agentId, episodeId, memoryIds = [] }) {
    const normalizedAgentId = clean(agentId);
    const episode = this.getMemory(clean(episodeId));
    if (!normalizedAgentId || !episode || episode.agent_id !== normalizedAgentId) {
      throw new Error("Episode expansion target must exist for this Agent.");
    }
    if (episode.kind !== "episode" || episode.status === "deleted") {
      throw new Error("Episode expansion target must be a non-deleted episode.");
    }
    const members = cleanStringList(memoryIds).map((id) => this.getMemory(id));
    if (members.some((memory) => !memory || memory.agent_id !== normalizedAgentId)) {
      throw new Error("Episode expansion members must exist for the same Agent.");
    }
    if (members.some((memory) => (
      memory.status === "deleted"
      || ["episode", "topic", "topic_or_episode"].includes(memory.kind)
    ))) {
      throw new Error("Episode expansion accepts only non-deleted concrete memories.");
    }
    if (members.some(memory => !memoryWorldsCompatible(episode, memory, { allowRealSpaces: true }))) {
      throw new Error("Episode expansion members must share the episode's reality and world scope.");
    }

    const linked = this.listEpisodeMembers({ agentId: normalizedAgentId, episodeId: episode.id,
      statuses: ['active', 'superseded', 'disputed', 'archived'] });
    const memories = [...new Map([...linked, ...members].map(memory => [memory.id, memory])).values()];
    if ((!episode.metadata.structureProposalId || episode.metadata.manuallyEdited)
      && (episode.event_date || episode.event_start || episode.event_end)) {
      memories.push(episode);
    }
    const { eventDate, eventStart, eventEnd } = deriveEpisodeBoundary(memories, this.timeZone);

    withEmbeddingInputMutation(this, [episode.id], () => this.database.prepare(`
      UPDATE memory_nodes
      SET event_date = ?, event_start = ?, event_end = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND kind = 'episode' AND status <> 'deleted'
    `).run(
      eventDate,
      eventStart,
      eventEnd,
      nowIso(),
      normalizedAgentId,
      episode.id,
    ));
    return this.getMemory(episode.id);
  },

  listContainerMembers({
    agentId,
    containerId,
    containerKind,
    relation,
    statuses = ["active"],
  }) {
    const normalizedAgentId = clean(agentId);
    const container = this.getMemory(clean(containerId));
    if (!normalizedAgentId || !container || container.agent_id !== normalizedAgentId) {
      throw new Error("Membership target must exist for this Agent.");
    }
    if (container.kind !== containerKind) {
      throw new Error(`Membership target must be a ${containerKind} node.`);
    }
    const normalizedStatuses = [...new Set(
      (Array.isArray(statuses) ? statuses : [statuses]).map(clean).filter(Boolean),
    )];
    if (!normalizedStatuses.length) return [];
    const edges = this.database.prepare(`
      SELECT edge.*
      FROM memory_edges AS edge
      JOIN memory_nodes AS member ON member.id = edge.from_memory_id
      WHERE edge.agent_id = ? AND edge.to_memory_id = ? AND edge.relation = ?
        AND member.agent_id = ?
        AND member.status IN (${normalizedStatuses.map(() => "?").join(", ")})
      ORDER BY COALESCE(member.event_start, member.event_date, member.recorded_at) ASC,
        member.id ASC
    `).all(
      normalizedAgentId,
      container.id,
      relation,
      normalizedAgentId,
      ...normalizedStatuses,
    ).map(normalizeEdge);
    return edges.map((edge) => ({
      ...this.getMemory(edge.from_memory_id),
      membership: edge,
    }));
  },

  unlinkMemoryFromEpisode({ agentId, memoryId, episodeId }) {
    return this.unlinkMemoryContainer({
      agentId,
      memoryId,
      containerId: episodeId,
      relation: "part_of_episode",
    });
  },

  unlinkMemoryFromTopic({ agentId, memoryId, topicId }) {
    return this.unlinkMemoryContainer({
      agentId,
      memoryId,
      containerId: topicId,
      relation: "supports_topic",
    });
  },

  unlinkMemoryContainer({ agentId, memoryId, containerId, relation }) {
    const owner = clean(agentId), memberId = clean(memoryId), targetId = clean(containerId);
    return this.transaction(() => {
      const removed = Number(this.database.prepare(`DELETE FROM memory_edges
        WHERE agent_id = ? AND from_memory_id = ? AND to_memory_id = ? AND relation = ?`)
        .run(owner, memberId, targetId, clean(relation)).changes || 0);
      const container = removed && this.getMemory(targetId);
      if (isBigNeuronKind(container?.kind)) retireIneligibleStructureAssociations(this, owner, targetId);
      if (container?.status === 'active' && isBigNeuronKind(container.kind)
        && readStructureSummaryMaterial(this, container)?.memoryIds.includes(memberId)) {
        enqueueStructureSummaryRefresh(this, owner, container);
      } else if (container?.kind === 'topic' && this.getMemory(memberId)?.kind === 'episode') {
        updateStructureAssociations(this, owner, [targetId, memberId]);
      }
      return removed;
    });
  },

  recordStructureProposal({
    id,
    agentId,
    batchId = "",
    operation = "create",
    targetMemoryId = null,
    kind,
    title = "",
    content,
    subjectRole = "unknown",
    subjectKey = "",
    eventDate = null,
    eventStart = null,
    eventEnd = null,
    memberIds = [],
    actorRoles = [],
    confidence = 0.5,
    rationale = "",
    provenance = "",
    proposalHash,
    metadata = {},
    createdAt = nowIso(),
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedOperation = clean(operation) || "create";
    const normalizedTargetMemoryId = clean(targetMemoryId) || null;
    const normalizedKind = clean(kind);
    const normalizedContent = clean(content);
    const normalizedProposalHash = clean(proposalHash);
    const proposalId = clean(id);
    if (
      !proposalId
      || !normalizedAgentId
      || !["create", "attach"].includes(normalizedOperation)
      || !["episode", "topic"].includes(normalizedKind)
      || !normalizedContent
      || !normalizedProposalHash
    ) {
      throw new Error("Structure proposal record is incomplete.");
    }
    const idOwner = this.database.prepare(`
      SELECT agent_id FROM memory_structure_proposals WHERE id = ?
    `).get(proposalId);
    if (idOwner && idOwner.agent_id !== normalizedAgentId) {
      throw new Error("Structure proposal id already belongs to another Agent.");
    }
    const timestamp = clean(createdAt) || nowIso();
    const insertion = this.database.prepare(`
      INSERT INTO memory_structure_proposals (
        id, agent_id, batch_id, operation, target_memory_id, kind, title, content,
        subject_role, subject_key, event_date, event_start, event_end,
        member_ids_json, actor_roles_json, confidence, rationale, provenance,
        proposal_hash, review_state, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
      ON CONFLICT(agent_id, proposal_hash) DO NOTHING
    `).run(
      proposalId,
      normalizedAgentId,
      clean(batchId),
      normalizedOperation,
      normalizedTargetMemoryId,
      normalizedKind,
      clean(title),
      normalizedContent,
      clean(subjectRole) || "unknown",
      clean(subjectKey),
      clean(eventDate) || null,
      clean(eventStart) || null,
      clean(eventEnd) || null,
      json(memberIds, []),
      json(actorRoles, []),
      bounded(confidence, 0.5),
      clean(rationale),
      clean(provenance),
      normalizedProposalHash,
      json(metadata, {}),
      timestamp,
      timestamp,
    );
    const proposal = normalizeStructureProposal(this.database.prepare(`
      SELECT * FROM memory_structure_proposals
      WHERE agent_id = ? AND proposal_hash = ?
    `).get(normalizedAgentId, normalizedProposalHash));
    return {
      ...proposal,
      wasInserted: Number(insertion.changes || 0) === 1,
    };
  },

  getStructureProposal(agentId, proposalId) {
    return normalizeStructureProposal(this.database.prepare(`
      SELECT * FROM memory_structure_proposals WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(proposalId)));
  },

  listStructureProposals(agentId, {
    reviewStates = [],
    batchId = "",
    limit = 100,
    actionableOnly = false,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listStructureProposals requires agentId.");
    const states = [...new Set(
      (Array.isArray(reviewStates) ? reviewStates : [reviewStates]).map(clean).filter(Boolean),
    )];
    if (states.some((state) => !["pending", "accepted", "dismissed"].includes(state))) {
      throw new Error("Unknown structure proposal review state.");
    }
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (states.length) {
      clauses.push(`review_state IN (${states.map(() => "?").join(", ")})`);
      parameters.push(...states);
    }
    if (clean(batchId)) {
      clauses.push("batch_id = ?");
      parameters.push(clean(batchId));
    }
    if (actionableOnly) clauses.push("(review_state <> 'pending' OR COALESCE(json_extract(metadata_json, '$.evidenceSuspended'), 0) = 0)");
    return this.database.prepare(`
      SELECT * FROM memory_structure_proposals
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(
      ...parameters,
      Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100))),
    ).map(normalizeStructureProposal);
  },

  resolveStructureProposal({
    agentId,
    proposalId,
    resolution,
    resultMemoryId = null,
    resolvedBy = "human",
    note = "",
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedResolution = clean(resolution);
    const proposal = this.getStructureProposal(normalizedAgentId, proposalId);
    if (!proposal) throw new Error("Structure proposal does not exist for this Agent.");
    const withdrawing = normalizedResolution === 'dismissed' && proposal.review_state === 'accepted' && proposal.result_memory_id;
    if (proposal.review_state !== "pending" && !withdrawing) {
      throw new Error(`Structure proposal is already ${proposal.review_state}.`);
    }
    if (!["accepted", "dismissed"].includes(normalizedResolution)) {
      throw new Error(`Unknown structure proposal resolution: ${normalizedResolution || "(empty)"}.`);
    }
    const normalizedMemoryId = clean(resultMemoryId) || null;
    if (normalizedResolution === "accepted") {
      const memory = this.getMemory(normalizedMemoryId);
      if (!memory || memory.agent_id !== normalizedAgentId || memory.kind !== proposal.kind) {
        throw new Error("Accepted structure proposal requires a matching result memory.");
      }
    } else if (normalizedMemoryId) {
      throw new Error("Dismissed structure proposal cannot reference a result memory.");
    }
    const metadata = withdrawing ? { ...proposal.metadata, structureConfirmation: {
      resolvedAt: proposal.resolved_at, resolvedBy: proposal.resolved_by, note: proposal.resolution_note,
    } } : proposal.metadata;
    const resolvedAt = nowIso();
    const resolutionResult = this.database.prepare(`
      UPDATE memory_structure_proposals
      SET review_state = ?, result_memory_id = ?, resolution_note = ?, resolved_by = ?,
          resolved_at = ?, updated_at = ?, metadata_json = ?
      WHERE agent_id = ? AND id = ? AND review_state = ?
    `).run(
      normalizedResolution,
      normalizedMemoryId,
      clean(note),
      clean(resolvedBy) || "human",
      resolvedAt,
      resolvedAt,
      json(metadata, {}),
      normalizedAgentId,
      proposal.id,
      proposal.review_state,
    );
    if (Number(resolutionResult.changes || 0) !== 1) {
      throw new Error("Structure proposal changed while it was being resolved.");
    }
    return this.getStructureProposal(normalizedAgentId, proposal.id);
  },

  setPendingStructureProposalResult({
    agentId,
    proposalId,
    resultMemoryId,
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedProposalId = clean(proposalId);
    const normalizedMemoryId = clean(resultMemoryId);
    const proposal = this.getStructureProposal(normalizedAgentId, normalizedProposalId);
    if (!proposal) throw new Error("Structure proposal does not exist for this Agent.");
    if (proposal.review_state !== "pending") {
      throw new Error(`Only a pending structure proposal can receive a provisional result; it is ${proposal.review_state}.`);
    }
    const memory = this.getMemory(normalizedMemoryId);
    if (!memory || memory.agent_id !== normalizedAgentId || memory.kind !== proposal.kind) {
      throw new Error("Provisional structure proposal result requires a matching memory.");
    }
    if (proposal.result_memory_id) {
      if (proposal.result_memory_id !== memory.id) {
        throw new Error("Structure proposal already points to another result memory.");
      }
      return proposal;
    }
    const timestamp = nowIso();
    const updated = this.database.prepare(`
      UPDATE memory_structure_proposals
      SET result_memory_id = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND review_state = 'pending' AND result_memory_id IS NULL
    `).run(memory.id, timestamp, normalizedAgentId, proposal.id);
    if (Number(updated.changes || 0) !== 1) {
      throw new Error("Structure proposal changed while its provisional result was being recorded.");
    }
    return this.getStructureProposal(normalizedAgentId, proposal.id);
  },

  removeStructureProposalMemberships({ agentId, proposalId }) {
    const normalizedAgentId = clean(agentId);
    const normalizedProposalId = clean(proposalId);
    if (!normalizedAgentId || !normalizedProposalId) {
      throw new Error("Removing proposal memberships requires Agent and proposal id.");
    }
    return this.transaction(() => {
      const memberships = this.database.prepare(`DELETE FROM memory_edges
        WHERE agent_id = ? AND relation IN ('part_of_episode', 'supports_topic')
          AND json_extract(metadata_json, '$.structureProposalId') = ?
        RETURNING to_memory_id`).all(normalizedAgentId, normalizedProposalId);
      for (const id of new Set(memberships.map(row => row.to_memory_id))) retireIneligibleStructureAssociations(this, normalizedAgentId, id);
      return memberships.length;
    });
  },

  updateStructureProposalMembershipReviewState({
    agentId,
    proposalId,
    reviewState,
    reviewedBy = "",
    reviewedAt = nowIso(),
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedProposalId = clean(proposalId);
    const normalizedReviewState = clean(reviewState);
    const timestamp = new Date(clean(reviewedAt));
    if (!normalizedAgentId || !normalizedProposalId || !["pending", "accepted"].includes(normalizedReviewState)
      || !Number.isFinite(timestamp.getTime())) {
      throw new Error("Updating structure proposal memberships requires Agent, proposal, review state, and valid time.");
    }
    const edges = this.database.prepare(`
      SELECT id, metadata_json
      FROM memory_edges
      WHERE agent_id = ?
        AND relation IN ('part_of_episode', 'supports_topic')
        AND json_extract(metadata_json, '$.structureProposalId') = ?
    `).all(normalizedAgentId, normalizedProposalId);
    const update = this.database.prepare(`
      UPDATE memory_edges
      SET metadata_json = ?
      WHERE agent_id = ? AND id = ?
    `);
    for (const edge of edges) {
      const metadata = parseJson(edge.metadata_json, {});
      update.run(canonicalJson({
        ...metadata,
        structureReviewState: normalizedReviewState,
        ...(normalizedReviewState === "accepted" ? {
          structureReviewedBy: clean(reviewedBy) || "human",
          structureReviewedAt: timestamp.toISOString(),
        } : {}),
      }, {}), normalizedAgentId, edge.id);
    }
    return edges.length;
  },

  recordRelationProposal({
    id,
    agentId,
    batchId = "",
    relation,
    fromMemoryId,
    toMemoryId,
    weight = 0.5,
    confidence = 0.5,
    rationale = "",
    provenance = "",
    proposalHash,
    evidence = [],
    metadata = {},
    createdAt = nowIso(),
  }) {
    const proposalId = clean(id);
    const normalizedAgentId = clean(agentId);
    const normalizedRelation = clean(relation);
    const normalizedFromMemoryId = clean(fromMemoryId);
    const normalizedToMemoryId = clean(toMemoryId);
    const normalizedProposalHash = clean(proposalHash);
    if (
      !proposalId
      || !normalizedAgentId
      || !Object.hasOwn(MEMORY_EXPLANATORY_RELATIONS, normalizedRelation)
      || !normalizedFromMemoryId
      || !normalizedToMemoryId
      || normalizedFromMemoryId === normalizedToMemoryId
      || !normalizedProposalHash
    ) {
      throw new Error("Relation proposal record is incomplete.");
    }
    const endpoints = this.database.prepare(`
      SELECT id FROM memory_nodes
      WHERE agent_id = ? AND id IN (?, ?) AND status <> 'deleted'
    `).all(normalizedAgentId, normalizedFromMemoryId, normalizedToMemoryId);
    if (endpoints.length !== 2) {
      throw new Error("Relation proposal endpoints must exist for the same Agent.");
    }
    const normalizedEvidence = (Array.isArray(evidence) ? evidence : []).map((item) => ({
      sourceId: clean(item?.sourceId ?? item?.source_id),
      endpointCoverage: clean(item?.endpointCoverage ?? item?.endpoint_coverage),
    }));
    if (!normalizedEvidence.length
      || normalizedEvidence.some((item) => (
        !item.sourceId || !["from", "to", "both"].includes(item.endpointCoverage)
      ))) {
      throw new Error("Relation proposal requires validated source evidence.");
    }
    const uniqueEvidence = new Map();
    for (const item of normalizedEvidence) uniqueEvidence.set(item.sourceId, item);
    const sources = this.database.prepare(`
      SELECT id FROM source_records
      WHERE agent_id = ? AND id IN (${[...uniqueEvidence].map(() => "?").join(", ")})
    `).all(normalizedAgentId, ...uniqueEvidence.keys());
    if (sources.length !== uniqueEvidence.size) {
      throw new Error("Relation proposal evidence must belong to the same Agent.");
    }
    const idOwner = this.database.prepare(`
      SELECT agent_id FROM memory_relation_proposals WHERE id = ?
    `).get(proposalId);
    if (idOwner && idOwner.agent_id !== normalizedAgentId) {
      throw new Error("Relation proposal id already belongs to another Agent.");
    }
    const timestamp = clean(createdAt) || nowIso();
    return this.transaction(() => {
      const insertion = this.database.prepare(`
        INSERT INTO memory_relation_proposals (
          id, agent_id, batch_id, relation, from_memory_id, to_memory_id,
          direction, weight, confidence, rationale, provenance, proposal_hash,
          review_state, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'directed', ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
        ON CONFLICT(agent_id, proposal_hash) DO NOTHING
      `).run(
        proposalId,
        normalizedAgentId,
        clean(batchId),
        normalizedRelation,
        normalizedFromMemoryId,
        normalizedToMemoryId,
        bounded(weight, 0.5),
        bounded(confidence, 0.5),
        clean(rationale),
        clean(provenance),
        normalizedProposalHash,
        json(metadata, {}),
        timestamp,
        timestamp,
      );
      const stored = this.database.prepare(`
        SELECT id FROM memory_relation_proposals
        WHERE agent_id = ? AND proposal_hash = ?
      `).get(normalizedAgentId, normalizedProposalHash);
      if (Number(insertion.changes || 0) === 1) {
        const insertEvidence = this.database.prepare(`
          INSERT INTO memory_relation_proposal_evidence (
            proposal_id, agent_id, source_id, endpoint_coverage, created_at
          ) VALUES (?, ?, ?, ?, ?)
        `);
        for (const item of uniqueEvidence.values()) {
          insertEvidence.run(
            stored.id,
            normalizedAgentId,
            item.sourceId,
            item.endpointCoverage,
            timestamp,
          );
        }
      }
      return {
        ...this.getRelationProposal(normalizedAgentId, stored.id),
        wasInserted: Number(insertion.changes || 0) === 1,
      };
    });
  },

  getRelationProposal(agentId, proposalId) {
    const normalizedAgentId = clean(agentId);
    const row = this.database.prepare(`
      SELECT * FROM memory_relation_proposals WHERE agent_id = ? AND id = ?
    `).get(normalizedAgentId, clean(proposalId));
    if (!row) return null;
    const evidence = this.database.prepare(`
      SELECT source.*, evidence.endpoint_coverage
      FROM memory_relation_proposal_evidence AS evidence
      JOIN source_records AS source ON source.id = evidence.source_id
      WHERE evidence.agent_id = ? AND evidence.proposal_id = ?
      ORDER BY source.occurred_at ASC, source.recorded_at ASC, source.id ASC
    `).all(normalizedAgentId, row.id);
    return normalizeRelationProposal(row, evidence);
  },

  listRelationProposals(agentId, {
    reviewStates = [],
    batchId = "",
    limit = 100,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listRelationProposals requires agentId.");
    const states = cleanStringList(Array.isArray(reviewStates) ? reviewStates : [reviewStates]);
    if (states.some((state) => !["pending", "accepted", "dismissed", "revoked"].includes(state))) {
      throw new Error("Unknown relation proposal review state.");
    }
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (states.length) {
      clauses.push(`review_state IN (${states.map(() => "?").join(", ")})`);
      parameters.push(...states);
    }
    if (clean(batchId)) {
      clauses.push("batch_id = ?");
      parameters.push(clean(batchId));
    }
    const rows = this.database.prepare(`
      SELECT id FROM memory_relation_proposals
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(
      ...parameters,
      Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100))),
    );
    return rows.map((row) => this.getRelationProposal(normalizedAgentId, row.id));
  },

  setPendingRelationProposalResult({ agentId, proposalId, resultEdgeId, resultEdgeUpdatedAt }) {
    const proposal = this.getRelationProposal(agentId, proposalId);
    const edge = this.getEdge(agentId, resultEdgeId);
    if (!proposal || proposal.review_state !== 'pending' || proposal.result_edge_id
      || !relationProposalOwnsEdge({ ...proposal, result_edge_id: resultEdgeId,
        result_edge_updated_at: resultEdgeUpdatedAt }, edge)) {
      throw new Error('Pending relation proposal requires its exact owned result edge.');
    }
    const result = this.database.prepare(`UPDATE memory_relation_proposals
      SET result_edge_id = ?, result_edge_updated_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND review_state = 'pending' AND result_edge_id IS NULL`)
      .run(edge.id, edge.updated_at, nowIso(), agentId, proposal.id);
    if (Number(result.changes) !== 1) throw new Error('Relation proposal changed while applying its result.');
    return this.getRelationProposal(agentId, proposal.id);
  },

  resolveRelationProposal({
    agentId,
    proposalId,
    resolution,
    resultEdgeId = null,
    resultEdgeUpdatedAt = null,
    resolvedBy = "human",
    note = "",
  }) {
    return this.transaction(() => {
      const normalizedAgentId = clean(agentId);
      const normalizedResolution = clean(resolution);
      const proposal = this.getRelationProposal(normalizedAgentId, proposalId);
      if (!proposal) throw new Error("Relation proposal does not exist for this Agent.");
      if (proposal.review_state !== "pending") {
        throw new Error(`Relation proposal is already ${proposal.review_state}.`);
      }
      if (!["accepted", "dismissed"].includes(normalizedResolution)) {
        throw new Error(`Unknown relation proposal resolution: ${normalizedResolution || "(empty)"}.`);
      }
      const normalizedEdgeId = clean(resultEdgeId) || null;
      const normalizedEdgeUpdatedAt = clean(resultEdgeUpdatedAt) || null;
      if (normalizedResolution === "accepted") {
        const edge = normalizedEdgeId ? this.getEdge(normalizedAgentId, normalizedEdgeId) : null;
        if (!relationProposalOwnsEdge(proposal, edge) || edge.updated_at !== normalizedEdgeUpdatedAt) {
          throw new Error("Accepted relation proposal requires the exact resulting edge version.");
        }
      } else if (normalizedEdgeId || normalizedEdgeUpdatedAt) {
        throw new Error("Dismissed relation proposal cannot reference a result edge.");
      }
      if (normalizedResolution === 'dismissed') {
        const edge = this.getEdge(normalizedAgentId, proposal.result_edge_id);
        if (relationProposalOwnsEdge(proposal, edge)) this.database.prepare(
          'DELETE FROM memory_edges WHERE agent_id = ? AND id = ? AND updated_at = ?')
          .run(normalizedAgentId, edge.id, proposal.result_edge_updated_at);
      }
      const resolvedAt = nowIso();
      const result = this.database.prepare(`
        UPDATE memory_relation_proposals
        SET review_state = ?, result_edge_id = ?, result_edge_updated_at = ?,
            resolution_note = ?, resolved_by = ?, resolved_at = ?, updated_at = ?
        WHERE agent_id = ? AND id = ? AND review_state = 'pending'
      `).run(
        normalizedResolution,
        normalizedEdgeId,
        normalizedEdgeUpdatedAt,
        clean(note),
        clean(resolvedBy) || "human",
        resolvedAt,
        resolvedAt,
        normalizedAgentId,
        proposal.id,
      );
      if (Number(result.changes || 0) !== 1) {
        throw new Error("Relation proposal changed while it was being resolved.");
      }
      return this.getRelationProposal(normalizedAgentId, proposal.id);
    });
  },

  revokeRelationProposal({
    agentId,
    proposalId,
    revokedBy = "human",
    note = "",
  }) {
    return this.transaction(() => {
      const normalizedAgentId = clean(agentId);
      const proposal = this.getRelationProposal(normalizedAgentId, proposalId);
      if (!proposal) throw new Error("Relation proposal does not exist for this Agent.");
      if (!['pending', 'accepted'].includes(proposal.review_state)) {
        throw new Error(`Only a live relation proposal can be revoked; it is ${proposal.review_state}.`);
      }
      const edge = this.getEdge(normalizedAgentId, proposal.result_edge_id);
      if (!relationProposalOwnsEdge(proposal, edge)) {
        throw new Error("Applied relation edge has changed and cannot be revoked safely.");
      }
      const revokedAt = nowIso();
      const deletion = this.database.prepare(`
        DELETE FROM memory_edges
        WHERE agent_id = ? AND id = ? AND updated_at = ?
      `).run(normalizedAgentId, edge.id, proposal.result_edge_updated_at);
      if (Number(deletion.changes || 0) !== 1) {
        throw new Error("Applied relation edge changed while it was being revoked.");
      }
      const update = this.database.prepare(`
        UPDATE memory_relation_proposals
        SET review_state = 'revoked', revoked_by = ?, revocation_note = ?,
            revoked_at = ?, updated_at = ?
        WHERE agent_id = ? AND id = ? AND review_state IN ('pending', 'accepted')
      `).run(
        clean(revokedBy) || "human",
        clean(note),
        revokedAt,
        revokedAt,
        normalizedAgentId,
        proposal.id,
      );
      if (Number(update.changes || 0) !== 1) {
        throw new Error("Relation proposal changed while it was being revoked.");
      }
      return this.getRelationProposal(normalizedAgentId, proposal.id);
    });
  },
};

export const memoryRecordMethods = {
  listMemories(agentId, {
    query = "",
    statuses = ["active"],
    kinds = [],
    memoryIds = null,
    limit = 50,
    offset = 0,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listMemories 需要 agentId。");
    const normalizedStatuses = [...new Set(
      (Array.isArray(statuses) ? statuses : [statuses]).map(clean).filter(Boolean),
    )];
    const normalizedKinds = [...new Set(
      (Array.isArray(kinds) ? kinds : [kinds]).map(clean).filter(Boolean),
    )];
    const maximum = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 50)));
    const skip = Math.max(0, Math.trunc(Number(offset) || 0));
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (memoryIds != null) {
      clauses.push('id IN (SELECT value FROM json_each(?))');
      parameters.push(JSON.stringify([...new Set(memoryIds.map(clean).filter(Boolean))]));
    }
    if (normalizedStatuses.length) {
      clauses.push(`status IN (${normalizedStatuses.map(() => "?").join(", ")})`);
      parameters.push(...normalizedStatuses);
    }
    if (normalizedKinds.length) {
      clauses.push(`kind IN (${normalizedKinds.map(() => "?").join(", ")})`);
      parameters.push(...normalizedKinds);
    }
    const text = clean(query);
    if (text) {
      clauses.push("(title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')");
      const pattern = `%${text.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
      parameters.push(pattern, pattern);
    }
    const rows = this.database.prepare(`
      SELECT * FROM memory_nodes
      WHERE ${clauses.join(" AND ")}
      ORDER BY
        CASE status WHEN 'active' THEN 0 WHEN 'deleted' THEN 2 ELSE 1 END,
        COALESCE(event_date, event_start, recorded_at) DESC,
        updated_at DESC
      LIMIT ? OFFSET ?
    `).all(...parameters, maximum, skip).map(normalizeNode);
    const total = Number(this.database.prepare(`
      SELECT COUNT(*) AS count FROM memory_nodes
      WHERE ${clauses.join(" AND ")}
    `).get(...parameters).count || 0);
    return {
      items: rows,
      total,
      limit: maximum,
      offset: skip,
    };
  },

  listMemorySources(memoryId) {
    // Follow supplementary evidence at read time so the state's own source
    // links describe how its original claim was established.
    const rows = this.database.prepare(`
        SELECT source.*, link.relation, link.authority,
               link.source_trust, link.evidence_strength,
               link.provenance AS evidence_provenance,
               link.metadata_json AS link_metadata_json,
               link.created_at AS evidence_created_at,
               link.updated_at AS evidence_updated_at
        FROM memory_sources AS link
        JOIN source_records AS source ON source.id = link.source_id
         WHERE link.memory_id = ? AND ${reportedStateEvidenceAvailable('link')}
        UNION ALL
        SELECT source.*, 'reported_state_reinforce', link.authority, link.source_trust, edge.confidence,
               edge.provenance, edge.metadata_json, edge.created_at, edge.updated_at
        FROM memory_nodes AS state
        JOIN memory_edges AS edge
          ON edge.agent_id = state.agent_id AND edge.from_memory_id = state.id AND edge.relation = 'supported_by'
          AND edge.provenance = ?
        JOIN memory_nodes AS evidence ON evidence.id = edge.to_memory_id AND evidence.status <> 'deleted'
        JOIN json_each(edge.metadata_json, '$.evidenceSourceIds') AS ref
        JOIN source_records AS source ON source.id = ref.value AND source.lifecycle = 'active'
        JOIN memory_sources AS link ON link.rowid = (
          SELECT rowid FROM memory_sources WHERE memory_id = evidence.id AND source_id = source.id ORDER BY relation LIMIT 1
        )
        WHERE state.id = ? AND state.representation_layer = 'reported' AND state.status <> 'deleted'
          AND NOT EXISTS (SELECT 1 FROM memory_sources WHERE memory_id = state.id AND source_id = source.id)
        ORDER BY occurred_at ASC, recorded_at ASC
      `).all(memoryId, REPORTED_STATE_REINFORCEMENT_PROVENANCE, memoryId);
    const scope = currentEventSourceExecution()?.sourceScope;
    const allowed = scope && rows.some(row => row.evidence_provenance === REPORTED_STATE_REINFORCEMENT_PROVENANCE)
      ? executionEventSourceView(this, scope.agentId).sourceIds : null;
    return rows.filter(row => !allowed || row.evidence_provenance !== REPORTED_STATE_REINFORCEMENT_PROVENANCE
      || allowed.has(row.id)).map(normalizeEvidenceSource);
  },

  getMemoryDetail(agentId, memoryId) {
    const memory = this.getMemory(memoryId);
    if (!memory || memory.agent_id !== clean(agentId)) return null;
    return {
      memory,
      personSpans: this.listMemoryPersonSpans(memoryId),
      sources: this.listMemorySources(memoryId),
      roles: this.listMemoryRoles(memoryId),
      actorEntities: this.listMemoryActorEntities(memoryId),
      entities: this.listMemoryEntities(memoryId),
      relationships: this.listMemoryRelationships(memoryId),
      edges: this.database.prepare(`
        SELECT * FROM memory_edges
        WHERE agent_id = ? AND (from_memory_id = ? OR to_memory_id = ?)
        ORDER BY updated_at DESC
      `).all(agentId, memoryId, memoryId).map(normalizeEdge),
      mutations: this.database.prepare(`
        SELECT * FROM memory_mutations
        WHERE agent_id = ? AND memory_id = ?
        ORDER BY created_at DESC, rowid DESC
      `).all(agentId, memoryId).map((row) => ({
        ...row,
        before: parseJson(row.before_json, {}),
        after: parseJson(row.after_json, {}),
      })),
    };
  },

  recordMutation({
    agentId,
    memoryId,
    action,
    actor = "human",
    reason = "",
    before,
    after,
  }) {
    const mutationId = `mutation-${randomUUID()}`;
    this.database.prepare(`
      INSERT INTO memory_mutations (
        id, agent_id, memory_id, action, actor, reason,
        before_json, after_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      mutationId,
      clean(agentId),
      clean(memoryId),
      clean(action),
      clean(actor) || "human",
      clean(reason),
      json(nodeSnapshot(before), {}),
      json(nodeSnapshot(after), {}),
      nowIso(),
    );
    return mutationId;
  },

  editMemoryManually({
    agentId,
    memoryId,
    patch = {},
    actor = "human",
    reason = "",
  }) {
    const before = this.getMemory(memoryId);
    if (!before || before.agent_id !== clean(agentId)) throw new Error("没有找到要编辑的记忆。");
    const beforeSpans = this.listMemoryPersonSpans(memoryId);
    const fields = memoryTextFields(patch);
    const content = fields.content?.text ?? before.content;
    const title = fields.title?.text ?? before.title;
    const spansChanged = Object.entries(fields).some(([field, value]) => !isDeepStrictEqual(value.personSpans, beforeSpans[field]));
    const changesSummary = ['episode', 'topic'].includes(before.kind) && (title !== before.title || content !== before.content || spansChanged);
    if (!content.trim()) throw new Error("记忆正文不能为空。");
    const eventDate = Object.hasOwn(patch, "eventDate")
      ? clean(patch.eventDate) || null
      : before.event_date;
    if (eventDate && !/^\d{4}-\d{2}-\d{2}$/u.test(eventDate)) {
      throw new Error("事件日期必须为空或 YYYY-MM-DD。");
    }
    const metadata = {
      ...before.metadata, manuallyEdited: true,
      ...(changesSummary ? { structureSummaryRevision: expectedStructureSummary(before).revision + 1 } : {}),
    };
    if (['eventDate', 'eventStart', 'eventEnd'].some(field => Object.hasOwn(patch, field))
      || (metadata.eventTimeRange && content !== before.content)) {
      delete metadata.eventTimeRange;
      delete metadata.eventTimeSourceId;
    }
    const continuityFingerprint = eventContinuityFingerprint(this, agentId, memoryId);
    const organizationBefore = readOrganizationInput(this, agentId, [memoryId]);
    let invalidatedMemoryIds = [];
    let after;
    this.transaction(() => {
      after = this.upsertMemory({
        id: before.id,
        agentId: before.agent_id,
        kind: clean(patch.kind) || before.kind,
        layer: clean(patch.layer) || before.layer,
        title: fields.title ?? { text: title, personSpans: beforeSpans.title },
        content: fields.content ?? { text: content, personSpans: beforeSpans.content },
        subjectRole: clean(patch.subjectRole) || before.subject_role,
        subjectKey: Object.hasOwn(patch, "subjectKey") ? patch.subjectKey : before.subject_key,
        canonicalKey: Object.hasOwn(patch, "canonicalKey") ? patch.canonicalKey : before.canonical_key,
        reality: clean(patch.reality) || before.reality,
        worldId: Object.hasOwn(patch, "worldId") ? patch.worldId : before.world_id,
        worldFrame: Object.hasOwn(patch, "worldFrame") ? patch.worldFrame : before.world_frame,
        evidenceMode: "manual",
        representationLayer: Object.hasOwn(patch, "representationLayer")
          ? patch.representationLayer
          : before.representation_layer,
        stateFamily: Object.hasOwn(patch, "stateFamily")
          ? patch.stateFamily
          : before.state_family,
        statePhase: Object.hasOwn(patch, "statePhase")
          ? patch.statePhase
          : before.state_phase,
        stateScopeKey: before.state_scope_key,
        temporalState: clean(patch.temporalState) || before.temporal_state,
        revisionAction: before.revision_action,
        eventDate,
        eventStart: Object.hasOwn(patch, "eventStart") ? patch.eventStart || null : before.event_start,
        eventEnd: Object.hasOwn(patch, "eventEnd") ? patch.eventEnd || null : before.event_end,
        knownAt: Object.hasOwn(patch, "knownAt") ? patch.knownAt || null : before.known_at,
        validFrom: before.valid_from,
        validTo: before.valid_to,
        recordedAt: before.recorded_at,
        status: before.status,
        confidence: Object.hasOwn(patch, "confidence") ? patch.confidence : before.confidence,
        importance: Object.hasOwn(patch, "importance") ? patch.importance : before.importance,
        perspective: Object.hasOwn(patch, "perspective") ? patch.perspective : before.perspective,
        metadata,
      });
      if (spansChanged || before.content !== after.content || before.title !== after.title || before.known_at !== after.known_at
        || before.event_start !== after.event_start || before.event_date !== after.event_date
        || before.subject_role !== after.subject_role || before.subject_key !== after.subject_key) {
        invalidateStateEvidenceMemories(this, { agentId, memoryIds: [memoryId] });
        invalidatePreferenceStateEvidence(this, { agentId, memoryIds: [memoryId] });
        const observations = this.database.prepare(`SELECT id FROM memory_state_evidence_observations
          WHERE agent_id=? AND memory_id=? AND state_family='preference' AND lifecycle='current'
            AND json_extract(scope_json, '$.currentRepresentationLayer')='inferred'`).all(agentId, memoryId);
        for (const { id } of observations) this.withdrawStateEvidenceObservation({ agentId, observationId: id });
      }
      if (before.kind === 'utterance' && (spansChanged || before.content !== after.content || before.title !== after.title
        || before.subject_role !== after.subject_role || before.subject_key !== after.subject_key
        || before.known_at !== after.known_at || before.event_start !== after.event_start)) {
        invalidateReportedPreferenceEvidence(this, { agentId, memoryIds: [memoryId], evidenceOnly: true });
        reconcileReportedStateEvidence(this, { agentId, memoryIds: [memoryId] });
      }
      refreshMemoryDisputes(this, agentId, before.kind === 'utterance' ? null : [memoryId]);
      if ((before.kind === 'event' || after.kind === 'event') && continuityFingerprint !== eventContinuityFingerprint(this, agentId, memoryId)) {
        invalidatedMemoryIds = invalidateEventContinuity(this, { agentId, memoryId });
        after = this.getMemory(memoryId);
      }
      this.database.prepare(`
        DELETE FROM memory_edges
        WHERE agent_id = ? AND provenance = 'association-builder-v1'
          AND (from_memory_id = ? OR to_memory_id = ?)
      `).run(agentId, memoryId, memoryId);
      if (isBigNeuronKind(before.kind) && (spansChanged || ['title', 'content', 'reality', 'world_id', 'world_frame']
        .some(field => before[field] !== after[field]))) {
        retireStructureAssociations(this, agentId, memoryId);
      }
      finishOrganizationInputMutation(this, { agentId, before: organizationBefore });
      after = this.getMemory(memoryId);
      this.recordMutation({
        agentId,
        memoryId,
        action: "edit",
        actor,
        reason,
        before: { ...before, personSpans: beforeSpans },
        after: { ...after, personSpans: this.listMemoryPersonSpans(memoryId) },
      });
    });
    return { ...after, eventContinuityInvalidatedMemoryIds: invalidatedMemoryIds };
  },

  updateStructureSummary({ agentId, memoryId, title, content, proposalId = '', sourceMemoryIds, topicScope = false,
    erasurePersonMemoryIds,
    actor = 'memory-structurer', reason = '' }) {
    const before = this.getMemory(memoryId);
    const fields = memoryTextFields({ title, content }, { trimContent: true });
    if (!before || before.agent_id !== clean(agentId) || !['episode', 'topic'].includes(before.kind)
      || before.status !== 'active' || !fields.content.text) throw new Error('Structure summary requires an active container and nonempty content.');
    const beforeSpans = this.listMemoryPersonSpans(memoryId);
    const personSpans = { title: fields.title.personSpans, content: fields.content.personSpans };
    const spansChanged = !isDeepStrictEqual(beforeSpans, personSpans);
    if (spansChanged && !this.personStorageEnabled()) throw new Error('Person spans require schema v67.');
    const metadata = { ...before.metadata };
    metadata.structureSummaryHash = createHash('sha256').update(JSON.stringify([fields.title.text, fields.content.text])).digest('hex');
    metadata.structureSummaryRevision = expectedStructureSummary(before).revision + 1;
    if (spansChanged) metadata.personTextRevision = Number(metadata.personTextRevision || 0) + 1;
    // The proposal owns its old rationale and input versions. A refreshed node
    // retains only the provenance of the summary it actually exposes.
    delete metadata.organizationInput;
    delete metadata.structureSummaryBefore;
    delete metadata.structureProposalRationale;
    const members = sourceMemoryIds === undefined ? this.listContainerMembers({ agentId, containerId: memoryId,
      containerKind: before.kind, relation: before.kind === 'topic' ? 'supports_topic' : 'part_of_episode',
      statuses: ['active', 'superseded', 'disputed', 'archived'] }).map(member => member.id) : sourceMemoryIds;
    if (members) metadata.structureSummaryMaterial = structureSummaryMaterial(fields.title.text, fields.content.text, members,
      readOrganizationInput(this, before.agent_id, members), { topicScope, erasurePersonMemoryIds });
    else delete metadata.structureSummaryMaterial;
    if (proposalId) metadata.structureSummaryProposalId = proposalId;
    else delete metadata.structureSummaryProposalId;
    return withEmbeddingInputMutation(this, [before.id], () => {
      const organizationBefore = readOrganizationInput(this, before.agent_id, [before.id]);
      const knownAt = topicScope && members ? structureKnownAt(members.map(id => this.getMemory(id))) : null;
      this.database.prepare(`UPDATE memory_nodes SET title = ?, content = ?, metadata_json = ?,
        known_at = COALESCE(?, known_at), updated_at = ? WHERE agent_id = ? AND id = ?`)
        .run(fields.title.text, fields.content.text, json(metadata, {}), knownAt, nowIso(), before.agent_id, before.id);
      if (spansChanged) writeMemoryPersonSpans(this, { ...before, title: fields.title.text, content: fields.content.text }, personSpans);
      if (spansChanged || before.title !== fields.title.text || before.content !== fields.content.text) {
        retireStructureAssociations(this, before.agent_id, before.id);
      }
      this.syncSearch(before.id);
      finishOrganizationInputMutation(this, { agentId: before.agent_id, before: organizationBefore });
      const after = this.getMemory(before.id);
      this.recordMutation({ agentId: before.agent_id, memoryId: before.id, action: 'edit', actor, reason,
        before: { ...before, personSpans: beforeSpans }, after: { ...after, personSpans } });
      return after;
    });
  },

  updateMemoryMetadata({
    agentId,
    memoryId,
    metadata,
    actor = "system",
    reason = "",
  }) {
    const before = this.getMemory(memoryId);
    const normalizedMetadata = metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? metadata
      : null;
    if (!before || before.agent_id !== clean(agentId)) throw new Error("没有找到要更新元数据的记忆。");
    if (!normalizedMetadata) throw new Error("记忆元数据必须是对象。");
    let after;
    withEmbeddingInputMutation(this, [before.id], () => {
      this.database.prepare(`
        UPDATE memory_nodes
        SET metadata_json = ?, updated_at = ?
        WHERE agent_id = ? AND id = ?
      `).run(
        json(normalizedMetadata, {}),
        nowIso(),
        clean(agentId),
        before.id,
      );
      after = this.getMemory(before.id);
      if (ownsPersonFacts(before)) this.queuePersonProjection({ factId: before.id });
      this.recordMutation({
        agentId: clean(agentId),
        memoryId: before.id,
        action: "edit",
        actor: clean(actor) || "system",
        reason: clean(reason),
        before,
        after,
      });
    }, { utteranceNeighbors: before.kind === 'utterance' });
    return after;
  },

  setMemoryDeleted({
    agentId,
    memoryId,
    deleted = true,
    actor = "human",
    reason = "",
  }) {
    const before = this.getMemory(memoryId);
    if (!before || before.agent_id !== clean(agentId)) throw new Error("没有找到要修改的记忆。");
    const targetStatus = deleted ? "deleted" : "active";
    if (before.metadata?.reportedStateSuspendedStatus) {
      if (!deleted) throw new Error('Restore the original evidence to recover this reported state.');
      if (before.status === targetStatus) {
        const { reportedStateSuspendedStatus, ...metadata } = before.metadata;
        return this.updateMemoryMetadata({ agentId, memoryId, metadata, actor, reason });
      }
    }
    if (before.status === targetStatus) return before;
    if (!deleted && !stateEvidenceMayRestore(this, before)) {
      throw new Error("State evidence requires its original current observation and sources before it can be restored.");
    }
    if (!deleted && before.state_family === 'preference' && before.metadata?.reportedStateProposalId) {
      const proposal = this.getReportedStateProposal(agentId, before.metadata.reportedStateProposalId);
      if (suspendedReportedPreferenceMemory(this, proposal)?.id === before.id) {
        throw new Error('This reported preference can be recovered by restoring its original evidence.');
      }
    }
    const organizationBefore = readOrganizationInput(this, agentId, [memoryId]);
    let invalidatedMemoryIds = [];
    let after;
    this.transaction(() => {
      after = this.updateMemoryStatus(memoryId, targetStatus);
      finishOrganizationInputMutation(this, { agentId, before: organizationBefore });
      after = this.getMemory(memoryId);
      if (before.kind === 'event') {
        invalidatedMemoryIds = invalidateEventContinuity(this, { agentId, memoryId,
          reason: deleted ? '事件已删除，原关联判断失效。' : '事件已恢复，需要重新判断关联。' });
        after = this.getMemory(memoryId);
      }
      if (deleted) {
        invalidateReportedPreferenceEvidence(this, { agentId, memoryIds: [memoryId], reversible: before.kind === 'utterance' });
        invalidateStateEvidenceMemories(this, { agentId, memoryIds: [memoryId] });
        invalidatePreferenceStateEvidence(this, { agentId, memoryIds: [memoryId] });
        retirePendingMemoryMaintenanceTasks(this, { agentId, memoryId });
        this.database.prepare(`
          DELETE FROM memory_edges
          WHERE agent_id = ? AND provenance = 'association-builder-v1'
            AND (from_memory_id = ? OR to_memory_id = ?)
        `).run(agentId, memoryId, memoryId);
      } else if (before.kind === 'utterance') {
        restoreReportedPreferenceEvidence(this, { agentId, memoryId });
        const observations = this.listStateEvidenceObservations(agentId, { memoryId, lifecycles: ['current'], limit: 1000 });
        for (const observation of observations) materializeStateEvidenceMemory(this, observation, { restoring: true });
      }
      if (before.kind === 'utterance') reconcileReportedStateEvidence(this, { agentId, memoryIds: [memoryId] });
      if (before.kind === 'utterance') refreshMemoryDisputes(this, agentId);
      if (!deleted && before.status === 'deleted') enqueueMemoryEmbeddingRefresh(this, [after]);
      this.recordMutation({
        agentId,
        memoryId,
        action: deleted ? "delete" : "restore",
        actor,
        reason,
        before,
        after,
      });
    });
    return { ...after, eventContinuityInvalidatedMemoryIds: invalidatedMemoryIds };
  },

  findCanonicalMemories({
    agentId,
    subjectRole,
    subjectKey,
    canonicalKey,
    reality = "",
    worldId = "",
    worldFrame = "",
    representationLayer = "",
    stateFamily = "",
    stateScopeKey = "",
    statuses = ["active"],
  }) {
    const normalizedStatuses = [...new Set(statuses.map(clean).filter(Boolean))];
    const world = reality || worldId || worldFrame ? memoryWorldScope({ reality, worldId: worldId || undefined, worldFrame: worldFrame || undefined }) : null;
    const normalizedRepresentationLayer = clean(representationLayer);
    const normalizedStateFamily = clean(stateFamily);
    const normalizedStateScopeKey = clean(stateScopeKey)
      || (normalizedStateFamily && normalizedStateFamily !== NON_STATE_SCOPE_KEY
        ? ROOT_STATE_SCOPE_KEY
        : normalizedStateFamily === NON_STATE_SCOPE_KEY ? NON_STATE_SCOPE_KEY : "");
    if (normalizedRepresentationLayer && !REPRESENTATION_LAYERS.includes(normalizedRepresentationLayer)) {
      throw new Error("Canonical memory representationLayer is invalid.");
    }
    if (normalizedStateFamily && !MEMORY_STATE_FAMILY_STORAGE_VALUES.includes(normalizedStateFamily)) {
      throw new Error("Canonical memory stateFamily is invalid.");
    }
    if (normalizedStateScopeKey && !isValidStateScopeKey(normalizedStateScopeKey)) {
      throw new Error("Canonical memory stateScopeKey is invalid.");
    }
    if (!normalizedStatuses.length) return [];
    const worldFilter = world ? "AND memory_worlds_compatible(reality, world_id, world_frame, ?, ?, ?)" : "";
    const representationFilter = normalizedRepresentationLayer ? "AND representation_layer = ?" : "";
    const stateFamilyFilter = normalizedStateFamily ? "AND state_family = ?" : "";
    const stateScopeFilter = normalizedStateScopeKey ? "AND state_scope_key = ?" : "";
    return this.database.prepare(`
      SELECT * FROM memory_nodes
      WHERE agent_id = ?
        AND subject_role = ?
        AND subject_key = ?
        AND canonical_key = ?
        ${worldFilter}
        ${representationFilter}
        ${stateFamilyFilter}
        ${stateScopeFilter}
        AND status IN (${normalizedStatuses.map(() => "?").join(", ")})
      ORDER BY updated_at DESC
    `).all(
      agentId,
      subjectRole,
      subjectKey,
      canonicalKey,
      ...(world ? [world.reality, world.worldId, world.worldFrame] : []),
      ...(normalizedRepresentationLayer ? [normalizedRepresentationLayer] : []),
      ...(normalizedStateFamily ? [normalizedStateFamily] : []),
      ...(normalizedStateScopeKey ? [normalizedStateScopeKey] : []),
      ...normalizedStatuses,
    ).map(normalizeNode);
  },
};

export const memoryStatusMethods = {
  updateMemoryStatus(id, status, { refreshDisputes = true } = {}) {
    const before = this.getMemory(id);
    return withEmbeddingInputMutation(this, [id], () => {
      const changed = this.database.prepare(`
        UPDATE memory_nodes SET status = ?, updated_at = ? WHERE id = ?
      `).run(status, nowIso(), id);
      if (status !== 'active' && isBigNeuronKind(before?.kind)) retireStructureAssociations(this, before.agent_id, id);
      if (Number(changed.changes || 0) > 0) this.syncSearch(id);
      if (ownsPersonFacts(before)) this.queuePersonProjection({ factId: id });
      if (refreshDisputes && before) refreshMemoryDisputes(this, before.agent_id, [id]);
      return this.getMemory(id);
    }, { utteranceNeighbors: before?.kind === 'utterance' });
  },
};

export const memoryEdgeMethods = {
  getEdge(agentId, edgeId) {
    return normalizeEdge(this.database.prepare(`
      SELECT * FROM memory_edges WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(edgeId)));
  },

  findEdge({ agentId, fromMemoryId, toMemoryId, relation }) {
    return normalizeEdge(this.database.prepare(`
      SELECT * FROM memory_edges
      WHERE agent_id = ? AND from_memory_id = ? AND to_memory_id = ? AND relation = ?
    `).get(
      clean(agentId),
      clean(fromMemoryId),
      clean(toMemoryId),
      clean(relation),
    ));
  },

  upsertEdge({
    id = "",
    agentId,
    fromMemoryId,
    toMemoryId,
    relation,
    direction = "directed",
    weight = 0.5,
    confidence = 1,
    provenance = "",
    metadata = {},
  }, { preserveOtherProvenance = false } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedFromMemoryId = clean(fromMemoryId);
    const normalizedToMemoryId = clean(toMemoryId);
    const normalizedRelation = clean(relation);
    if (!normalizedAgentId || !normalizedFromMemoryId || !normalizedToMemoryId || !normalizedRelation) {
      throw new Error("Edge requires agentId, fromMemoryId, toMemoryId, and relation.");
    }
    if (normalizedFromMemoryId === normalizedToMemoryId) {
      throw new Error("Memory edge cannot point to itself.");
    }
    const endpointCount = Number(this.database.prepare(`
      SELECT COUNT(*) AS count
      FROM memory_nodes
      WHERE agent_id = ? AND id IN (?, ?)
    `).get(
      normalizedAgentId,
      normalizedFromMemoryId,
      normalizedToMemoryId,
    ).count || 0);
    if (endpointCount !== 2) {
      throw new Error("Memory edge endpoints must exist for the same Agent.");
    }

    const edgeId = clean(id) || stableId(
      "edge",
      normalizedAgentId,
      normalizedFromMemoryId,
      normalizedToMemoryId,
      normalizedRelation,
    );
    const timestamp = nowIso();
    const write = () => this.database.prepare(`
      INSERT INTO memory_edges (
        id, agent_id, from_memory_id, to_memory_id, relation, direction,
        weight, confidence, provenance, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, from_memory_id, to_memory_id, relation) DO UPDATE SET
        direction = excluded.direction,
        weight = excluded.weight,
        confidence = excluded.confidence,
        provenance = excluded.provenance,
        metadata_json = excluded.metadata_json,
        updated_at = CASE WHEN excluded.updated_at > memory_edges.updated_at THEN excluded.updated_at
          ELSE strftime('%Y-%m-%dT%H:%M:%fZ', memory_edges.updated_at, '+0.001 seconds') END
      ${preserveOtherProvenance ? "WHERE memory_edges.provenance = excluded.provenance" : ""}
    `).run(
      edgeId,
      normalizedAgentId,
      normalizedFromMemoryId,
      normalizedToMemoryId,
      normalizedRelation,
      direction,
      bounded(weight, 0.5),
      bounded(confidence, 1),
      clean(provenance),
      json(metadata, {}),
      timestamp,
      timestamp,
    );
    if (normalizedRelation === 'followed_by') withEmbeddingInputMutation(this, [normalizedFromMemoryId, normalizedToMemoryId], write);
    else write();
    return normalizeEdge(this.database.prepare(`
      SELECT * FROM memory_edges
      WHERE agent_id = ? AND from_memory_id = ? AND to_memory_id = ? AND relation = ?
    `).get(
      normalizedAgentId,
      normalizedFromMemoryId,
      normalizedToMemoryId,
      normalizedRelation,
    ));
  },
};
