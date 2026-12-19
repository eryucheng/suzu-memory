import { createHash } from 'node:crypto';
import { clean, parseJson } from './repository-shared.mjs';
import { isValidCalendarDate, sourceCalendarTimeKnown } from './calendar-time.mjs';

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
  const dated = [];
  for (const member of members || []) {
    if (!sourceCalendarTimeKnown(member)) continue;
    const raw = clean(member?.known_at) || clean(member?.recorded_at);
    if (!raw) continue;
    if (isValidCalendarDate(raw)) {
      dated.push({ dateOnly: true, value: raw, sortKey: `${raw}T23:59:59.999Z` });
      continue;
    }
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) dated.push({ dateOnly: false, value: new Date(ms).toISOString(), sortKey: new Date(ms).toISOString() });
  }
  if (!dated.length || dated.length !== (members || []).length) {
    if (!dated.length) return null;
    if ((members || []).some(member => sourceCalendarTimeKnown(member) && !clean(member?.known_at) && !clean(member?.recorded_at))) return null;
  }
  dated.sort((left, right) => left.sortKey.localeCompare(right.sortKey));
  return dated.at(-1).value;
}

// Keep JSON types and duplicate keys until JSON.parse selects the last value.
// SQLite path extraction alone takes the first value and conflates true with 1.
const metadataProjection = (table, keys) => `CASE
  WHEN NOT json_valid(${table}.metadata_json) THEN '{}'
  WHEN json_type(${table}.metadata_json) = 'null' THEN 'null'
  ELSE (SELECT json_group_object(key, json(CASE type
    WHEN 'true' THEN 'true' WHEN 'false' THEN 'false'
    WHEN 'object' THEN value WHEN 'array' THEN value ELSE json_quote(value) END) ORDER BY id)
    FROM json_each(${table}.metadata_json) WHERE key IN (${keys.map(key => `'${key}'`).join(',')})) END`;
const containerMetadata = metadataProjection('node', ['structureSummaryMaterial', 'structureSummaryProposalId',
  'structureProposalId', 'organizationInput']);
const proposalMetadata = metadataProjection('proposal', ['organizationInput', 'fixedScope', 'topicScope', 'erasurePersonMemoryIds']);

const BATCH_SIZE = 256;
function* batches(values) {
  for (let i = 0; i < values.length; i += BATCH_SIZE) yield JSON.stringify(values.slice(i, i + BATCH_SIZE));
}

const ownerColumns = `proposal.id, proposal.title, proposal.content, proposal.member_ids_json, ${proposalMetadata} AS metadata_json`;
const ownerTable = key => `memory_structure_proposals proposal INDEXED BY sqlite_autoindex_memory_structure_proposals_1
  ON proposal.id=${key} AND proposal.agent_id=?`;

function ownerData(title, content, members, metadata) {
  return { title, content, memberIds: parseJson(members, []), metadata: parseJson(metadata, {}) };
}

function planMaterials(memories, owners) {
  const materials = new Map(), pending = new Map();
  for (const memory of memories) {
    const metadata = memory.metadata || parseJson(memory.metadata_json, {});
    const material = metadata.structureSummaryMaterial;
    const recorded = material?.version === 1 && material.contentHash === summaryHash(memory.title, memory.content) ? material : null;
    materials.set(memory.id, recorded);
    if (recorded?.inputVersion) continue;
    const owner = metadata.structureSummaryProposalId || metadata.structureProposalId;
    if (!owner) continue;
    const id = clean(owner);
    if (!pending.has(id)) pending.set(id, []);
    pending.get(id).push(memory);
  }

  const missing = [...pending.keys()].filter(id => !owners.has(id));
  return { missing, resolve() {
    for (const [id, group] of pending) {
      const owner = owners.get(id);
      if (!owner) continue;
      for (const memory of group) {
        materials.set(memory.id, materialFromOwner(memory, materials.get(memory.id), owner));
      }
    }
    return materials;
  } };
}

function loadOwners(database, agentId, missing, owners) {
  if (!missing.length) return;
  const query = database.prepare(`SELECT ${ownerColumns}
      FROM json_each(?) requested CROSS JOIN ${ownerTable('requested.value')}`);
  for (const id of missing) owners.set(id, null);
  for (const batch of batches(missing)) {
    for (const row of query.all(batch, clean(agentId))) {
      owners.set(row.id, ownerData(row.title, row.content, row.member_ids_json, row.metadata_json));
    }
  }
}

function resolveMaterials(repository, agentId, memories) {
  const owners = new Map();
  const plan = planMaterials(memories, owners);
  loadOwners(repository.database, agentId, plan.missing, owners);
  return plan.resolve();
}

export function readStructureSummaryMaterial(repository, memory) {
  return resolveMaterials(repository, memory.agent_id, [memory]).get(memory.id);
}

function materialFromOwner(memory, recorded, owner) {
  if (owner.title !== memory.title || owner.content !== memory.content) return recorded;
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
  limit = Infinity,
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
  const material = sourceView?.structureMaterials
    ? sourceView.structureMaterials.get(container.id) : readStructureSummaryMaterial(repository, container);
  const defining = new Set(material?.memoryIds || []);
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
  const normalizedLimit = limit === undefined || limit === null || limit === Infinity
    ? Infinity
    : Number.isFinite(Number(limit)) ? Math.max(0, Math.trunc(Number(limit))) : Infinity;
  const selected = filtered.map(row => row.id);
  return Number.isFinite(normalizedLimit) ? selected.slice(0, normalizedLimit) : selected;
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

function readContainers(repository, agentId) {
  const rows = repository.database.prepare(`SELECT id, kind, status, title, content, ${containerMetadata} AS metadata_json
    FROM memory_nodes node INDEXED BY memory_nodes_agent_kind
    WHERE agent_id = ? AND kind IN ('topic', 'episode')`).all(agentId);
  for (const row of rows) row.metadata = parseJson(row.metadata_json, {});
  return rows;
}

// A frontier only becomes reachable after the previous page's eligibility
// checks. Cache both absent leaves (undefined) and unusable summaries (null).
function* expansionRequests(complete, visibility, expansion) {
  const materials = complete ?? new Map(), owners = new Map();
  let step = expansion.next();
  while (!step.done) {
    const { members, containers } = step.value;
    if (members) {
      const ids = visibility.missing(members);
      if (ids.length) yield { type: 'visibility', ids };
    } else if (!complete) {
      const ids = [...containers].filter(id => !materials.has(id));
      if (ids.length) {
        const rows = [];
        yield { type: 'material', ids, rows };
        for (const id of ids) materials.set(id, undefined);
        const plan = planMaterials(rows, owners);
        if (plan.missing.length) yield { type: 'owner', ids: plan.missing, owners };
        for (const [id, material] of plan.resolve()) materials.set(id, material);
      }
    }
    step = expansion.next(materials);
  }
  return step.value;
}

// The initial statement cannot touch proposals: a fold may need none.
// Subsequent statements include owner lookups and continue through node
// pages until another owner would exceed the statement's budget.
function expansionSql(visibility, withOwners) {
  const ownerJoin = withOwners
    ? `LEFT JOIN ${ownerTable("CASE WHEN page.key='owner' THEN requested.value END")}` : '';
  const ownerFields = withOwners ? ownerColumns : 'NULL, NULL, NULL, NULL, NULL';
  return `WITH RECURSIVE found(key_id, node_id, node_kind, heading, body, material,
      owner_id, owner_title, owner_body, members, metadata) AS (
      VALUES (NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)
      UNION ALL
      SELECT requested.value, node.id,
        CASE WHEN page.key='material' THEN node.kind END,
        CASE WHEN page.key='material' THEN node.title END,
        CASE WHEN page.key='material' THEN node.content END,
        CASE WHEN page.key='material' THEN ${containerMetadata} END,
        ${ownerFields}
      FROM found CROSS JOIN json_each(CASE WHEN key_id IS NULL THEN ?
        ELSE memory_next_summary_page(key_id, node_id, node_kind, heading, body, material,
          owner_id, owner_title, owner_body, members, metadata) END) page
      CROSS JOIN json_each(page.value) requested
      LEFT JOIN memory_nodes node INDEXED BY memory_nodes_id_agent
        ON node.id=CASE WHEN page.key!='owner' THEN requested.value END
        AND node.agent_id=? AND CASE WHEN page.key='material' THEN node.kind IN ('topic','episode')
          ELSE (${visibility?.where ?? '0'}) END
      ${ownerJoin}
    )
    SELECT owner_id AS id FROM found WHERE owner_id IS NOT NULL`;
}

function loadExpansionPage(database, agentId, visibility, request) {
  if (request.type === 'owner') return loadOwners(database, agentId, request.ids, request.owners);
  if (request.type === 'visibility') {
    const query = database.prepare(`SELECT requested.value AS key, node.id
      FROM json_each(?) requested LEFT JOIN memory_nodes node INDEXED BY memory_nodes_id_agent
        ON node.id=requested.value AND node.agent_id=? AND (${visibility.where})`);
    for (const batch of batches(request.ids)) {
      for (const row of query.all(batch, agentId, ...visibility.parameters)) {
        visibility.record(row.key, row.id !== null);
      }
    }
    return;
  }
  const query = database.prepare(`SELECT node.id, node.kind, node.title, node.content, ${containerMetadata} AS metadata_json
    FROM json_each(?) requested CROSS JOIN memory_nodes node INDEXED BY memory_nodes_id_agent
      ON node.id=requested.value AND node.agent_id=? AND node.kind IN ('topic','episode')`);
  for (const batch of batches(request.ids)) request.rows.push(...query.all(batch, agentId));
}

/** Resolve the entire fold, including an extended ranking window. */
export function resolveStructureExpansion(repository, agentId, complete, visibility, expansion) {
  const { database } = repository;
  const requests = expansionRequests(complete, visibility, expansion);
  let step = requests.next();
  if (step.done) return step.value;
  if (typeof database.function !== 'function') {
    while (!step.done) {
      loadExpansionPage(database, agentId, visibility, step.value);
      step = requests.next();
    }
    return step.value;
  }

  // The recursive term pulls the next ID set without starting SQL per level.
  let offset = 0, outstanding = 0, ownerSlots = 0;
  function nextPage() {
    if (step.done) return null;
    const { type, ids } = step.value;
    const limit = type === 'owner' ? ownerSlots : BATCH_SIZE;
    if (!limit) return null;
    const page = ids.slice(offset, offset + limit);
    offset += page.length;
    if (type === 'owner') ownerSlots -= page.length;
    outstanding = page.length;
    return JSON.stringify({ [type]: page });
  }

  // LEFT JOIN gives one completion per key, including denied or missing IDs.
  database.function('memory_next_summary_page', { directOnly: true },
    (key, id, kind, title, content, metadata_json, owner, heading, body, members, metadata) => {
      const request = step.value;
      if (request.type === 'visibility') visibility.record(key, id !== null);
      else if (request.type === 'owner') {
        request.owners.set(key, owner === null ? null : ownerData(heading, body, members, metadata));
      } else if (id !== null) request.rows.push({ id, kind, title, content, metadata_json });
      if (--outstanding) return null;
      if (offset === request.ids.length) {
        offset = 0;
        step = requests.next();
      }
      return nextPage();
    });
  const args = [agentId, ...(visibility?.parameters ?? [])];
  database.prepare(expansionSql(visibility, false)).all(nextPage(), ...args);
  if (!step.done) {
    const query = database.prepare(expansionSql(visibility, true));
    while (!step.done) {
      ownerSlots = BATCH_SIZE;
      query.all(nextPage(), ...args, clean(agentId));
    }
  }
  return step.value;
}

export function readStructureAvailability(repository, agentId, materials = null) {
  const unavailable = new Set(summaryRefreshTargets(repository, agentId));
  if (!unavailable.size) return { unavailable, materials };
  materials ??= resolveMaterials(repository, agentId, readContainers(repository, agentId));
  const parents = new Map();
  for (const [id, material] of materials) {
    for (const memberId of material?.memoryIds || []) {
      if (!parents.has(memberId)) parents.set(memberId, []);
      parents.get(memberId).push(id);
    }
  }
  // A parent still contains the old child summary even before its own refresh is enqueued.
  for (const id of unavailable) for (const parent of parents.get(id) || []) unavailable.add(parent);
  return { unavailable, materials };
}

export function unavailableStructureSummaryIds(repository, agentId, materials) {
  return readStructureAvailability(repository, agentId, materials).unavailable;
}

/** Typed membership and the inputs of the actual stored summary have different
 * lifetimes: detaching an edge does not erase the information in an old summary. */
export function readStructureDependencies(repository, agentId) {
  const rows = readContainers(repository, agentId);
  const materials = resolveMaterials(repository, agentId, rows);
  const containers = new Map(rows.map(memory => [memory.id, { memory, memberIds: [], retiredMemberIds: [],
    material: materials.get(memory.id) }]));
  const edges = repository.database.prepare(`SELECT edge.from_memory_id, edge.to_memory_id, edge.relation, member.status
    FROM json_each(?) requested CROSS JOIN memory_edges edge INDEXED BY memory_edges_to
      ON edge.to_memory_id=requested.value AND edge.agent_id=? AND edge.relation IN ('supports_topic', 'part_of_episode')
    CROSS JOIN memory_nodes member INDEXED BY memory_nodes_id_agent
      ON member.id=edge.from_memory_id AND member.agent_id=edge.agent_id`);
  for (const batch of batches([...containers.keys()])) {
    for (const edge of edges.all(batch, agentId)) {
      const container = containers.get(edge.to_memory_id);
      if (edge.relation === (container.memory.kind === 'topic' ? 'supports_topic' : 'part_of_episode')) {
        (edge.status === 'deleted' ? container.retiredMemberIds : container.memberIds).push(edge.from_memory_id);
      }
    }
  }
  for (const container of containers.values()) {
    container.memberIds = ids(container.memberIds);
    const summaryMembers = container.material?.memoryIds || [];
    container.dependencyIds = ids([...summaryMembers, ...(isFixedScopeMaterial(container.material) ? [] : container.memberIds)]);
    const { metadata } = container.memory;
    container.erasureDependencyIds = ids([...container.dependencyIds,
      ...(!container.material ? container.retiredMemberIds : []),
      ...(metadata.structureSummaryMaterial?.memoryIds || []),
      ...(container.material?.erasurePersonMemoryIds || metadata.structureSummaryMaterial?.erasurePersonMemoryIds || []),
      ...(metadata.organizationInput?.memories || []).map(item => item.id)]);
  }
  return containers;
}
