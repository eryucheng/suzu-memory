import { createHash } from 'node:crypto';

const parse = value => { try { return JSON.parse(value); } catch { return {}; } };
const ids = values => [...new Set((Array.isArray(values) ? values : []).filter(value => typeof value === 'string' && value))].sort();
const summaryHash = (title, content) => createHash('sha256').update(JSON.stringify([title, content])).digest('hex');

export const MAX_SUMMARY_SCOPE_MEMBERS = 12;

export function isFixedScopeMaterial(material) {
  return Boolean(material?.fixedScope === true || material?.topicScope === true);
}

export function structureSummaryMaterial(title, content, memoryIds, inputVersion, { fixedScope = false, topicScope = false, erasurePersonMemoryIds } = {}) {
  const scoped = Boolean(fixedScope || topicScope);
  return { version: 1, memoryIds: ids(memoryIds), contentHash: summaryHash(title, content),
    ...(scoped ? { fixedScope: true } : {}),
    ...(topicScope ? { topicScope: true } : {}),
    ...(erasurePersonMemoryIds?.length && { erasurePersonMemoryIds: ids(erasurePersonMemoryIds) }),
    ...(inputVersion ? { inputVersion } : {}) };
}

// A description becomes knowable when the latest evidence it uses does.
export function structureKnownAt(members) {
  const times = members.map(member => [member?.known_at, member?.recorded_at]
    .map(value => Date.parse(value || '')).find(Number.isFinite));
  return times.length && times.every(Number.isFinite)
    ? new Date(Math.max(...times)).toISOString() : null;
}

export function readStructureSummaryMaterial(repository, memory) {
  const metadata = memory.metadata || parse(memory.metadata_json);
  const material = metadata.structureSummaryMaterial;
  const recorded = material?.version === 1 && material.contentHash === summaryHash(memory.title, memory.content) ? material : null;
  if (recorded?.inputVersion) return recorded;
  // Old unchanged generated summaries already have a persisted proposal owner.
  // Do not guess provenance for human rewrites or unrecorded summary versions.
  const ownerId = metadata.structureSummaryProposalId || metadata.structureProposalId;
  const owner = ownerId ? repository.getStructureProposal(memory.agent_id, ownerId) : null;
  if (!owner || owner.title !== memory.title || owner.content !== memory.content) return recorded;
  const inputVersion = owner.metadata?.organizationInput;
  // An older refresh could retain its attachment owner. Only a summary with
  // the same published text and member set can use that proposal's snapshot.
  const sourceIds = ids([...owner.memberIds, ...(inputVersion?.memories || []).map(item => item.id)]);
  if (recorded && JSON.stringify(ids(recorded.memoryIds)) !== JSON.stringify(sourceIds)) return recorded;
  const topicScope = memory.kind === 'topic' && owner.metadata?.topicScope === true;
  const fixedScope = owner.metadata?.fixedScope === true || topicScope;
  return structureSummaryMaterial(memory.title, memory.content, sourceIds, inputVersion, {
    fixedScope,
    topicScope,
    erasurePersonMemoryIds: owner.metadata?.erasurePersonMemoryIds,
  });
}

export function expectedStructureSummary(memory) {
  return { title: memory.title, content: memory.content, revision: memory.metadata?.structureSummaryRevision ?? 0 };
}

export function structureSummaryMatches(memory, expected) {
  return Boolean(memory && memory.title === expected.title && memory.content === expected.content
    && (memory.metadata?.structureSummaryRevision ?? 0) === (expected.revision ?? 0));
}

export function structureSummaryMembersMatch(material, containerId, memberIds, currentInput) {
  if (![1, 2].includes(material?.inputVersion?.version) || !Array.isArray(material.inputVersion.memories)) return false;
  const recordedIds = material.memoryIds.filter(id => id !== containerId);
  const recorded = material.inputVersion.memories.filter(item => item.id !== containerId);
  const current = new Map(currentInput.memories.map(item => [item.id, item.fingerprint]));
  const selected = new Set(memberIds);
  return recordedIds.length === selected.size && recordedIds.every(id => selected.has(id))
    && recorded.length === selected.size && recorded.every(({ id, fingerprint }) =>
      selected.has(id) && fingerprint && current.get(id) === fingerprint);
}

export function selectBoundedSummaryMemberIds(repository, agentId, container, {
  limit = MAX_SUMMARY_SCOPE_MEMBERS,
  sourceView = null,
} = {}) {
  const relation = container.kind === 'topic' ? 'supports_topic' : 'part_of_episode';
  const rows = repository.database.prepare(`
    SELECT member.id, member.known_at, member.recorded_at
    FROM memory_edges AS edge INDEXED BY memory_edges_to
    JOIN memory_nodes AS member
      ON member.id = edge.from_memory_id AND member.agent_id = edge.agent_id
    WHERE edge.agent_id = ?
      AND edge.to_memory_id = ?
      AND edge.relation = ?
      AND member.status IN ('active', 'superseded', 'disputed', 'archived')
  `).all(agentId, container.id, relation);
  const filtered = sourceView ? rows.filter(row => sourceView.memoryIds.has(row.id)) : rows;
  const defining = new Set(readStructureSummaryMaterial(repository, container)?.memoryIds || []);
  const timeText = row => row.known_at || row.recorded_at || '';
  const timeMs = row => {
    const parsed = Date.parse(timeText(row));
    return Number.isFinite(parsed) ? parsed : -Infinity;
  };
  filtered.sort((left, right) => {
    const leftDefining = defining.has(left.id) ? 0 : 1;
    const rightDefining = defining.has(right.id) ? 0 : 1;
    if (leftDefining !== rightDefining) return leftDefining - rightDefining;
    const diff = timeMs(right) - timeMs(left);
    if (diff !== 0) return diff;
    return timeText(right).localeCompare(timeText(left)) || left.id.localeCompare(right.id);
  });
  return filtered.slice(0, Math.max(0, limit)).map(row => row.id);
}

function summaryRefreshTargets(repository, agentId, memoryId = null) {
  const rows = repository.database.prepare(`SELECT DISTINCT node.id
    FROM memory_maintenance_tasks task
    JOIN memory_nodes node ON node.agent_id = task.agent_id AND node.id = json_extract(task.payload_json, '$.memoryIds[0]')
    WHERE task.agent_id = ? AND task.lane = 'semantic' AND task.task_type = 'structure-summary'
      AND node.kind = 'topic'
      AND json_extract(task.payload_json, '$.invalidatesSummary') IS NOT 0
      AND (task.status <> 'completed' OR json_extract(task.result_json, '$.status') IS NOT 'completed')
      AND (? IS NULL OR node.id = ?)
      AND json_extract(task.payload_json, '$.expectedSummary.title') = node.title
      AND json_extract(task.payload_json, '$.expectedSummary.content') = node.content
      AND COALESCE(json_extract(task.payload_json, '$.expectedSummary.revision'), 0)
        = COALESCE(json_extract(node.metadata_json, '$.structureSummaryRevision'), 0)`).all(agentId, memoryId, memoryId);
  return rows.map(row => row.id);
}

export function structureSummaryNeedsRefresh(repository, agentId, memoryId) {
  return summaryRefreshTargets(repository, agentId, memoryId).length > 0;
}

export function unavailableStructureSummaryIds(repository, agentId) {
  const unavailable = new Set(summaryRefreshTargets(repository, agentId));
  if (!unavailable.size) return unavailable;
  const parents = new Map();
  for (const { memory, material } of readStructureDependencies(repository, agentId).values()) {
    for (const memberId of material?.memoryIds || []) {
      if (!parents.has(memberId)) parents.set(memberId, []);
      parents.get(memberId).push(memory.id);
    }
  }
  // A parent still contains the old child summary even before its own refresh is enqueued.
  for (const id of unavailable) for (const parent of parents.get(id) || []) unavailable.add(parent);
  return unavailable;
}

/** Typed membership and the inputs of the actual stored summary have different
 * lifetimes: detaching an edge does not erase the information in an old summary. */
export function readStructureDependencies(repository, agentId) {
  const rows = repository.database.prepare(`SELECT * FROM memory_nodes
    WHERE agent_id = ? AND kind IN ('topic', 'episode')`).all(agentId);
  const containers = new Map(rows.map(memory => [memory.id, { memory, memberIds: [], retiredMemberIds: [],
    material: readStructureSummaryMaterial(repository, memory) }]));
  for (const edge of repository.database.prepare(`SELECT edge.from_memory_id, edge.to_memory_id, edge.relation, member.status
    FROM memory_edges edge JOIN memory_nodes member ON member.id = edge.from_memory_id AND member.agent_id = edge.agent_id
    WHERE edge.agent_id = ? AND edge.relation IN ('supports_topic', 'part_of_episode')`).all(agentId)) {
    const container = containers.get(edge.to_memory_id);
    if (container && edge.relation === (container.memory.kind === 'topic' ? 'supports_topic' : 'part_of_episode')) {
      (edge.status === 'deleted' ? container.retiredMemberIds : container.memberIds).push(edge.from_memory_id);
    }
  }
  for (const container of containers.values()) {
    container.memberIds = ids(container.memberIds);
    const summaryMembers = container.material?.memoryIds || [];
    container.dependencyIds = ids([...summaryMembers, ...(isFixedScopeMaterial(container.material) ? [] : container.memberIds)]);
    const metadata = parse(container.memory.metadata_json);
    container.erasureDependencyIds = ids([...container.dependencyIds,
      ...(!container.material ? container.retiredMemberIds : []),
      ...(metadata.structureSummaryMaterial?.memoryIds || []),
      ...(container.material?.erasurePersonMemoryIds || metadata.structureSummaryMaterial?.erasurePersonMemoryIds || []),
      ...(metadata.organizationInput?.memories || []).map(item => item.id)]);
  }
  return containers;
}
