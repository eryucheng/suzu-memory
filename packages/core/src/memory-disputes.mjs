import { createHash } from 'node:crypto';
import { memoryWorldsCompatible } from './ontology.mjs';
import { readOrganizationInput } from './organization-input.mjs';
import { finishOrganizationInputMutation } from './organization-invalidation.mjs';

export const MEMORY_DISPUTE_PROVENANCE = 'memory-dispute-v1';
const hash = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const memoryVersion = memory => memory && hash([memory.title, memory.content, memory.kind, memory.subject_role,
  memory.subject_key, memory.kind === 'event' ? null : memory.canonical_key, memory.state_family, memory.state_scope_key, memory.representation_layer,
  memory.reality, memory.world_id, memory.world_frame, memory.valid_from]);
const sourceVersion = source => source && hash([source.content_hash, source.speaker, source.known_at,
  source.world_id, source.world_frame, source.revision_id]);

export function isCurrentDisputeAnchor(memory) {
  return memory?.status === 'disputed' && memory.metadata?.memoryDisputeBase === true && !memory.valid_to;
}

export function isCurrentStateVersion(memory) {
  return memory?.status === 'active' || isCurrentDisputeAnchor(memory);
}

export function currentDisputeAnchorSql(table = '') {
  const column = name => table ? `${table}.${name}` : name;
  return `(${column('status')} = 'disputed' AND ${column('valid_to')} IS NULL
    AND json_extract(${column('metadata_json')}, '$.memoryDisputeBase') = 1)`;
}

function supportingSourceIsCurrent(verbatim, agentId, source, version) {
  if (!source || source.lifecycle !== 'active' || source.evidenceMetadata?.reportedStateEvidenceUnavailable
    || sourceVersion(source) !== version) return false;
  // Soft deleting speech removes its evidence even while its source row is retained.
  const speech = verbatim.all(source.id, agentId);
  return !speech.length || speech.some(row => row.status === 'active' && row.content === source.content);
}

export function recordMemoryDispute(repository, { anchor, side, proposalId = '', confidence }) {
  const evidence = memory => repository.listMemorySources(memory.id).filter(source => source.lifecycle === 'active')
    .map(source => [source.id, sourceVersion(source)]);
  const sources = evidence(side);
  if (!sources.length || !memoryWorldsCompatible(anchor, side, { allowRealSpaces: true })) {
    throw new Error('Memory dispute requires direct evidence and a compatible current state.');
  }
  repository.upsertEdge({ agentId: side.agent_id, fromMemoryId: side.id, toMemoryId: anchor.id,
    relation: 'contradicts', direction: 'undirected', weight: 1, confidence, provenance: MEMORY_DISPUTE_PROVENANCE,
    metadata: { proposalId, anchorVersion: memoryVersion(anchor), sideVersion: memoryVersion(side),
      anchorSources: evidence(anchor), sources } });
}

// The disputed status is owned by the set of live sides. Closing the base
// interval parks all its edges, so undoing a later change can restore them.
export function refreshMemoryDisputes(repository, agentId, memoryIds = null) {
  const database = repository.database;
  const edges = database.prepare(`SELECT id, from_memory_id, to_memory_id, weight, metadata_json FROM memory_edges
    WHERE agent_id = ? AND relation = 'contradicts' AND provenance = ?`).all(agentId, MEMORY_DISPUTE_PROVENANCE);
  const endpoints = memoryIds && new Set(memoryIds);
  const anchors = new Map(), sides = new Map(), liveAnchors = new Set(), liveSides = new Set();
  if (endpoints) {
    // Continuity invalidation can remove the last edge before refreshing its anchor.
    for (const id of endpoints) {
      const anchor = repository.getMemory(id);
      if (anchor?.agent_id === agentId && anchor.metadata?.memoryDisputeBase) anchors.set(id, anchor);
    }
    if (!anchors.size && !edges.some(edge => endpoints.has(edge.from_memory_id) || endpoints.has(edge.to_memory_id))) return;
  } else for (const { id } of database.prepare(`SELECT id FROM memory_nodes WHERE agent_id = ? AND status = 'disputed'
    AND json_extract(metadata_json, '$.memoryDisputeBase') = 1`).all(agentId)) anchors.set(id, repository.getMemory(id));
  if (!edges.length && !anchors.size) return;
  const read = (rows, id) => {
    if (!rows.has(id)) rows.set(id, repository.getMemory(id));
    return rows.get(id);
  };
  const weight = database.prepare('UPDATE memory_edges SET weight = ? WHERE id = ? AND weight <> ?');
  const verbatim = database.prepare(`SELECT node.status, node.content FROM memory_sources link
    JOIN memory_nodes node ON node.id = link.memory_id AND node.kind = 'utterance'
    WHERE link.source_id = ? AND link.relation = 'verbatim' AND node.agent_id = ?`);
  const current = (memory, pairs) => {
    const evidence = new Map(repository.listMemorySources(memory.id).map(source => [source.id, source]));
    return pairs.map(([id, version]) => supportingSourceIsCurrent(verbatim, agentId, evidence.get(id), version));
  };
  for (const edge of edges) {
    const anchor = read(anchors, edge.to_memory_id), side = read(sides, edge.from_memory_id);
    const proof = JSON.parse(edge.metadata_json);
    const open = isCurrentStateVersion(anchor)
      && side?.metadata?.memoryDisputeSide === true && ['active', 'disputed', 'archived'].includes(side.status)
      && !side.metadata.manuallyEdited && memoryVersion(side) === proof.sideVersion
      && memoryVersion(anchor) === proof.anchorVersion
      && (!proof.proposalId || ['pending', 'accepted'].includes(repository.getReportedStateProposal(agentId, proof.proposalId)?.review_state));
    const live = open && current(side, proof.sources).every(Boolean)
      && (!proof.anchorSources.length || current(anchor, proof.anchorSources).some(Boolean));
    const next = live ? 1 : 0;
    if (next !== edge.weight) weight.run(next, edge.id, next);
    if (live) { liveAnchors.add(anchor.id); liveSides.add(side.id); }
  }
  const before = anchors.size ? readOrganizationInput(repository, agentId, [...anchors.keys()]) : null;
  for (const anchor of anchors.values()) {
    if (anchor?.status === 'active' && liveAnchors.has(anchor.id)) {
      database.prepare(`UPDATE memory_nodes SET metadata_json = json_set(metadata_json, '$.memoryDisputeBase', json('true'))
        WHERE id = ?`).run(anchor.id);
      repository.updateMemoryStatus(anchor.id, 'disputed', { refreshDisputes: false });
    } else if (anchor?.metadata?.memoryDisputeBase && !liveAnchors.has(anchor.id)
      && (isCurrentDisputeAnchor(anchor) || !edges.some(edge => edge.to_memory_id === anchor.id))) {
      database.prepare(`UPDATE memory_nodes SET metadata_json = json_remove(metadata_json, '$.memoryDisputeBase')
        WHERE id = ?`).run(anchor.id);
      if (isCurrentDisputeAnchor(anchor)) repository.updateMemoryStatus(anchor.id, 'active', { refreshDisputes: false });
    }
  }
  for (const side of sides.values()) {
    if (!side || side.status === 'deleted') continue;
    if (side.metadata?.manuallyEdited) {
      if (side.status === 'disputed') repository.updateMemoryStatus(side.id, 'active', { refreshDisputes: false });
      continue;
    }
    const next = liveSides.has(side.id) ? 'disputed' : 'archived';
    if (side.status !== next) repository.updateMemoryStatus(side.id, next, { refreshDisputes: false });
  }
  if (before) finishOrganizationInputMutation(repository, { agentId, before, disputeStatus: true });
}

export function readVisibleMemoryDisputes(database, agentId, eligibleIds) {
  const neighbors = new Map();
  for (const { from_memory_id: side, to_memory_id: base } of database.prepare(`SELECT from_memory_id, to_memory_id
    FROM memory_edges WHERE agent_id = ? AND relation = 'contradicts' AND provenance = ? AND weight > 0`).all(agentId, MEMORY_DISPUTE_PROVENANCE)) {
    if (!eligibleIds.has(side) || !eligibleIds.has(base)) continue;
    for (const [left, right] of [[side, base], [base, side]]) {
      if (!neighbors.has(left)) neighbors.set(left, []);
      neighbors.get(left).push(right);
    }
  }
  return neighbors;
}
