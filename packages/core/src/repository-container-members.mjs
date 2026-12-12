import { deriveEpisodeBoundary } from './calendar-time.mjs';
import { withEmbeddingInputMutation } from './embedding-invalidation.mjs';
import { memoryWorldsCompatible } from './ontology.mjs';
import {
  clean,
  nowIso,
  cleanStringList,
  normalizeNode,
  normalizeEdge,
} from './repository-shared.mjs';

export function expandEpisodeToMemories(repository, { agentId, episodeId, memoryIds = [] }) {
  const normalizedAgentId = clean(agentId);
  const episode = repository.getMemory(clean(episodeId));
  if (!normalizedAgentId || !episode || episode.agent_id !== normalizedAgentId) {
    throw new Error("Episode expansion target must exist for this Agent.");
  }
  if (episode.kind !== "episode" || episode.status === "deleted") {
    throw new Error("Episode expansion target must be a non-deleted episode.");
  }
  const members = cleanStringList(memoryIds).map((id) => repository.getMemory(id));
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

  const linkedRows = repository.database.prepare(`
    SELECT
      member.id,
      member.kind,
      member.event_date,
      member.event_start,
      member.event_end,
      json_extract(member.metadata_json, '$.eventTimeRange.startDate') AS event_range_start,
      json_extract(member.metadata_json, '$.eventTimeRange.endDate') AS event_range_end,
      json_extract(member.metadata_json, '$.expectedDate') AS expected_date,
      json_extract(member.metadata_json, '$.expectedTimeRange.startDate') AS expected_range_start,
      json_extract(member.metadata_json, '$.expectedTimeRange.endDate') AS expected_range_end,
      json_extract(member.metadata_json, '$.sourceTimeKnown') AS meta_source_time_known,
      json_extract(member.metadata_json, '$.timelineOrder') AS meta_timeline_order,
      json_extract(member.metadata_json, '$.eventMetadata.sourceTimeKnown') AS event_meta_source_time_known,
      json_extract(member.metadata_json, '$.eventMetadata.timelineOrder') AS event_meta_timeline_order
    FROM memory_edges AS edge INDEXED BY memory_edges_to
    JOIN memory_nodes AS member
      ON member.id = edge.from_memory_id AND member.agent_id = edge.agent_id
    WHERE edge.agent_id = ?
      AND edge.to_memory_id = ?
      AND edge.relation = 'part_of_episode'
      AND member.status IN ('active', 'superseded', 'disputed', 'archived')
  `).all(normalizedAgentId, episode.id);
  const linked = linkedRows.map((row) => {
    const metadata = {};
    if (row.meta_source_time_known === 0 || row.meta_source_time_known === false) {
      metadata.sourceTimeKnown = false;
    }
    if (row.meta_timeline_order != null) {
      metadata.timelineOrder = row.meta_timeline_order;
    }
    const eventMetaTimeUnknown = row.event_meta_source_time_known === 0 || row.event_meta_source_time_known === false;
    if (eventMetaTimeUnknown || row.event_meta_timeline_order != null) {
      metadata.eventMetadata = {
        ...(eventMetaTimeUnknown ? { sourceTimeKnown: false } : {}),
        ...(row.event_meta_timeline_order != null ? { timelineOrder: row.event_meta_timeline_order } : {}),
      };
    }
    if (row.event_range_start && row.event_range_end) {
      metadata.eventTimeRange = { startDate: row.event_range_start, endDate: row.event_range_end };
    }
    if (row.expected_date) {
      metadata.expectedDate = row.expected_date;
    }
    if (row.expected_range_start && row.expected_range_end) {
      metadata.expectedTimeRange = { startDate: row.expected_range_start, endDate: row.expected_range_end };
    }
    return {
      id: row.id,
      kind: row.kind,
      event_date: row.event_date,
      event_start: row.event_start,
      event_end: row.event_end,
      metadata,
    };
  });
  const memories = [...new Map([...linked, ...members].map(memory => [memory.id, memory])).values()];
  if ((!episode.metadata.structureProposalId || episode.metadata.manuallyEdited)
    && (episode.event_date || episode.event_start || episode.event_end)) {
    memories.push(episode);
  }
  const { eventDate, eventStart, eventEnd } = deriveEpisodeBoundary(memories, repository.timeZone);

  withEmbeddingInputMutation(repository, [episode.id], () => repository.database.prepare(`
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
  return repository.getMemory(episode.id);
}

function resolveContainerQuery(repository, { agentId, containerId, containerKind, statuses = ["active"] }) {
  const normalizedAgentId = clean(agentId);
  const container = repository.getMemory(clean(containerId));
  if (!normalizedAgentId || !container || container.agent_id !== normalizedAgentId) {
    throw new Error("Membership target must exist for this Agent.");
  }
  if (container.kind !== containerKind) {
    throw new Error(`Membership target must be a ${containerKind} node.`);
  }
  const normalizedStatuses = [...new Set(
    (Array.isArray(statuses) ? statuses : [statuses]).map(clean).filter(Boolean),
  )];
  return { normalizedAgentId, container, normalizedStatuses };
}

export function listContainerMemberIds(repository, {
  agentId,
  containerId,
  containerKind,
  relation,
  statuses = ["active"],
}) {
  const { normalizedAgentId, container, normalizedStatuses } = resolveContainerQuery(repository, {
    agentId,
    containerId,
    containerKind,
    statuses,
  });
  if (!normalizedStatuses.length) return [];
  return repository.database.prepare(`
    SELECT edge.from_memory_id AS id
    FROM memory_edges AS edge INDEXED BY memory_edges_to
    JOIN memory_nodes AS member
      ON member.id = edge.from_memory_id AND member.agent_id = edge.agent_id
    WHERE edge.agent_id = ?
      AND edge.to_memory_id = ?
      AND edge.relation = ?
      AND member.status IN (${normalizedStatuses.map(() => "?").join(", ")})
    ORDER BY edge.weight DESC, member.recorded_at DESC, member.id ASC
  `).all(
    normalizedAgentId,
    container.id,
    relation,
    ...normalizedStatuses,
  ).map((row) => row.id);
}

export function listContainerMembers(repository, {
  agentId,
  containerId,
  containerKind,
  relation,
  statuses = ["active"],
}) {
  const { normalizedAgentId, container, normalizedStatuses } = resolveContainerQuery(repository, {
    agentId,
    containerId,
    containerKind,
    statuses,
  });
  if (!normalizedStatuses.length) return [];
  const rows = repository.database.prepare(`
    SELECT
      member.*,
      edge.id AS edge_id,
      edge.agent_id AS edge_agent_id,
      edge.from_memory_id AS edge_from_memory_id,
      edge.to_memory_id AS edge_to_memory_id,
      edge.relation AS edge_relation,
      edge.direction AS edge_direction,
      edge.weight AS edge_weight,
      edge.confidence AS edge_confidence,
      edge.provenance AS edge_provenance,
      edge.metadata_json AS edge_metadata_json,
      edge.created_at AS edge_created_at,
      edge.updated_at AS edge_updated_at
    FROM memory_edges AS edge INDEXED BY memory_edges_to
    JOIN memory_nodes AS member
      ON member.id = edge.from_memory_id AND member.agent_id = edge.agent_id
    WHERE edge.agent_id = ?
      AND edge.to_memory_id = ?
      AND edge.relation = ?
      AND member.status IN (${normalizedStatuses.map(() => "?").join(", ")})
    ORDER BY COALESCE(member.event_start, member.event_date, member.recorded_at) ASC,
      member.id ASC
  `).all(
    normalizedAgentId,
    container.id,
    relation,
    ...normalizedStatuses,
  );
  return rows.map(({
    edge_id,
    edge_agent_id,
    edge_from_memory_id,
    edge_to_memory_id,
    edge_relation,
    edge_direction,
    edge_weight,
    edge_confidence,
    edge_provenance,
    edge_metadata_json,
    edge_created_at,
    edge_updated_at,
    ...memberRow
  }) => ({
    ...normalizeNode(memberRow),
    membership: normalizeEdge({
      id: edge_id,
      agent_id: edge_agent_id,
      from_memory_id: edge_from_memory_id,
      to_memory_id: edge_to_memory_id,
      relation: edge_relation,
      direction: edge_direction,
      weight: edge_weight,
      confidence: edge_confidence,
      provenance: edge_provenance,
      metadata_json: edge_metadata_json,
      created_at: edge_created_at,
      updated_at: edge_updated_at,
    }),
  }));
}
