import { isStatefulMemoryKind, memoryWorldsCompatible, memoryWorldScope } from "./ontology.mjs";
import { unavailableStructureSummaryIds } from './structure-provenance.mjs';
import { cachedEmbeddingRows, decodeEmbeddingVector, readRetrievalCacheStamp } from './embedding-cache.mjs';
import { ASSOCIATION_PROVENANCE, EXCLUDED_ASSOCIATION_KINDS } from './association-graph-changes.mjs';

export const DEFAULT_OPTIONS = Object.freeze({
  provenance: ASSOCIATION_PROVENANCE,
  minimumAssociationSimilarity: 0.68,
  strongAssociationSimilarity: 0.82,
  minimumAssociationLexicalSimilarity: 0.08,
  minimumTimelineSimilarity: 0.62,
  minimumTimelineLexicalSimilarity: 0.12,
  maximumAssociationsPerNode: 3,
  maximumTimelineGapDays: 7,
  maximumTermDocumentRatio: 0.12,
});

export const ASSOCIATION_NODE_FILTER = `node.status = 'active'
  AND node.kind NOT IN (${EXCLUDED_ASSOCIATION_KINDS})`;
export const STRUCTURE_ASSOCIATION_PROVENANCE = 'structure-association-v1';
export const STRUCTURE_NODE_FILTER = `node.status = 'active' AND node.kind IN ('episode', 'topic')
  AND COALESCE(json_extract(node.metadata_json, '$.eventSourceErased'), 0) = 0
  AND EXISTS (SELECT 1 FROM memory_edges membership INDEXED BY memory_edges_to
    JOIN memory_nodes member ON member.agent_id = membership.agent_id AND member.id = membership.from_memory_id
    WHERE membership.agent_id = node.agent_id AND membership.to_memory_id = node.id
      AND membership.relation = CASE node.kind WHEN 'episode' THEN 'part_of_episode' ELSE 'supports_topic' END
      AND member.status <> 'deleted'
      AND COALESCE(json_extract(member.metadata_json, '$.reportedStateEvidenceUnavailable'), 0) = 0
      AND COALESCE(json_extract(member.metadata_json, '$.eventSourceErased'), 0) = 0)`;

export function writeAssociationEdge(repository, edge) {
  repository.upsertEdge(edge, { preserveOtherProvenance: true });
}

export function confirmedEventEdgeLookup(database, agentId) {
  const lookup = database.prepare(`SELECT 1 FROM memory_edges WHERE agent_id=?
    AND from_memory_id=? AND to_memory_id=? AND relation='same_thread'
    AND provenance IN ('event-continuity-v1','event-continuity-human-v1')`);
  return (from, to) => lookup.get(agentId, from, to) || lookup.get(agentId, to, from);
}

export function retireRedundantEventAssociations(database, agentId = null, from = null, to = null) {
  const restricted = agentId !== null;
  database.prepare(`DELETE FROM memory_edges AS weak
    WHERE weak.provenance = 'association-builder-v1' AND weak.relation IN ('associated_with','same_thread')
    ${restricted ? `AND weak.agent_id=? AND ((weak.from_memory_id=? AND weak.to_memory_id=?)
      OR (weak.from_memory_id=? AND weak.to_memory_id=?))` : ''}
    AND EXISTS (SELECT 1 FROM memory_edges AS confirmed WHERE confirmed.agent_id=weak.agent_id
      AND confirmed.relation='same_thread' AND confirmed.provenance IN ('event-continuity-v1','event-continuity-human-v1')
      AND ((confirmed.from_memory_id=weak.from_memory_id AND confirmed.to_memory_id=weak.to_memory_id)
        OR (confirmed.from_memory_id=weak.to_memory_id AND confirmed.to_memory_id=weak.from_memory_id)))`)
    .run(...(restricted ? [agentId, from, to, to, from] : []));
}

function clean(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase().trim();
}

function parseJson(value, fallback = {}) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function dot(left, right) {
  if (!left || !right || left.length !== right.length) return Number.NEGATIVE_INFINITY;
  let value = 0;
  for (let index = 0; index < left.length; index += 1) value += left[index] * right[index];
  return value;
}

const GENERIC_TERMS = new Set([
  "用户", "对方", "agent", "我们", "记得", "事情", "事件", "当时", "之后", "后来",
  "一次", "一个", "这个", "那个", "自己", "已经", "没有", "还是",
]);

function lexicalTerms(value) {
  const text = clean(value);
  const terms = new Set();
  for (const match of text.matchAll(/[\p{Script=Han}]+/gu)) {
    const sequence = match[0];
    for (const width of [2, 3, 4]) {
      for (let index = 0; index + width <= sequence.length; index += 1) {
        const term = sequence.slice(index, index + width);
        if (!GENERIC_TERMS.has(term)) terms.add(term);
      }
    }
  }
  for (const match of text.matchAll(/[a-z0-9][a-z0-9_.-]{1,}/gu)) {
    if (!GENERIC_TERMS.has(match[0])) terms.add(match[0]);
  }
  return terms;
}

const nodeTerms = new Map();
const MAX_TERMS_CACHE_BYTES = 96 * 1024 * 1024;
let termsCacheBytes = 0;

function cachedNodeTerms(identity, { id, title, content }) {
  const key = `${identity}:${id}`;
  const previous = identity && nodeTerms.get(key);
  if (previous) {
    nodeTerms.delete(key);
    if (previous.title === title && previous.content === content) {
      nodeTerms.set(key, previous);
      return previous.terms;
    }
    termsCacheBytes -= previous.bytes;
  }
  const terms = lexicalTerms(`${title || ''}\n${content || ''}`);
  let bytes = 128 + (id.length + title.length + content.length) * 2;
  for (const term of terms) bytes += 56 + term.length * 2;
  if (!identity || bytes > MAX_TERMS_CACHE_BYTES) return terms;
  while (termsCacheBytes + bytes > MAX_TERMS_CACHE_BYTES || nodeTerms.size >= 16_384) {
    const oldest = nodeTerms.keys().next().value;
    termsCacheBytes -= nodeTerms.get(oldest).bytes;
    nodeTerms.delete(oldest);
  }
  nodeTerms.set(key, { title, content, terms, bytes });
  termsCacheBytes += bytes;
  return terms;
}

function lexicalSimilarity(left, right) {
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const term of left) {
    if (right.has(term)) intersection += 1;
  }
  if (!intersection) return 0;
  return intersection / Math.sqrt(left.size * right.size);
}

function dateOnlyTime(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(String(value || ""))) return Number.NaN;
  return Date.parse(`${value}T00:00:00.000Z`);
}

function orderingTime(node) {
  const stateful = isStatefulMemoryKind(node.kind);
  const eventDateTime = dateOnlyTime(node.event_date);
  for (const value of [
    stateful ? node.valid_from : "",
    node.event_start,
    Number.isFinite(eventDateTime)
      ? new Date(eventDateTime).toISOString()
      : "",
    node.known_at,
    node.recorded_at,
  ]) {
    const timestamp = Date.parse(value || "");
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return Number.NaN;
}

export function eventTime(node) {
  const sourceTime = Date.parse(node.event_start || "");
  if (Number.isFinite(sourceTime)) return sourceTime;
  return dateOnlyTime(node.event_date);
}

export function sameWorld(left, right) {
  return memoryWorldsCompatible(left, right);
}

function automaticThreadKey(node) {
  if (isStatefulMemoryKind(node.kind) || !Number.isFinite(node.eventTime)) return "";
  return clean(node.canonical_key);
}

export function buildThreadAssociations(nodes, seedIds = null) {
  const groups = new Map();
  for (const node of nodes) {
    const canonicalKey = automaticThreadKey(node);
    if (!canonicalKey) continue;
    const world = memoryWorldScope(node);
    const groupKey = JSON.stringify([world.reality, world.worldId, world.worldFrame, canonicalKey]);
    const members = groups.get(groupKey) || [];
    members.push(node);
    groups.set(groupKey, members);
  }
  const selectedSeeds = seedIds ? new Set(seedIds) : null;
  const affectedMemoryIds = new Set();
  const edges = new Map();
  for (const members of groups.values()) {
    if (selectedSeeds && !members.some((node) => selectedSeeds.has(node.id))) continue;
    members.sort((left, right) => (
      left.eventTime - right.eventTime
      || left.id.localeCompare(right.id)
    ));
    for (const member of members) affectedMemoryIds.add(member.id);
    for (let index = 1; index < members.length; index += 1) {
      const fromMemoryId = members[index - 1].id;
      const toMemoryId = members[index].id;
      edges.set(`${fromMemoryId}\u001f${toMemoryId}`, {
        fromMemoryId,
        toMemoryId,
        canonicalKey: automaticThreadKey(members[index]),
      });
    }
  }
  return { edges, affectedMemoryIds };
}

export function pairKey(leftId, rightId) {
  return leftId < rightId ? `${leftId}\u001f${rightId}` : `${rightId}\u001f${leftId}`;
}

export function orderedPair(leftId, rightId) {
  return leftId < rightId ? [leftId, rightId] : [rightId, leftId];
}

export function pairSimilarity(left, right) {
  let vector = Number.NEGATIVE_INFINITY;
  for (const [model, leftVector] of left.vectors) {
    vector = Math.max(vector, dot(leftVector, right.vectors.get(model)));
  }
  const lexical = lexicalSimilarity(left.terms, right.terms);
  const combined = Number.isFinite(vector)
    ? Math.max(vector, vector * 0.9 + lexical * 0.1)
    : lexical;
  return { vector, lexical, combined };
}

export function edgeWeight(similarity, threshold) {
  if (!Number.isFinite(similarity)) return 0;
  return Math.min(1, 0.65 + Math.max(0, similarity - threshold) / Math.max(0.01, 1 - threshold) * 0.35);
}

export function automaticSemanticEligible(node) {
  return Boolean(node) && !isStatefulMemoryKind(node.kind);
}

export function associationEligible(left, right, similarity, options) {
  return automaticSemanticEligible(left)
    && automaticSemanticEligible(right)
    && similarity.combined >= options.minimumAssociationSimilarity
    && (
      similarity.lexical >= options.minimumAssociationLexicalSimilarity
      || similarity.vector >= options.strongAssociationSimilarity
    );
}

function finiteScore(value, fallback = -1) {
  return Number.isFinite(value) ? value : fallback;
}

function associationPriority(candidate, options) {
  if (candidate.similarity) {
    const combined = candidate.similarity.combined;
    if (!Number.isFinite(combined)) return 0;
    const weight = edgeWeight(combined, options.minimumAssociationSimilarity);
    return weight * Math.max(0, Math.min(1, combined));
  }
  const weight = Number(candidate.weight);
  const confidence = Number(candidate.confidence);
  return Math.max(0, Number.isFinite(weight) ? weight : 0)
    * Math.max(0, Number.isFinite(confidence) ? confidence : 0);
}

export function associationDegreeLimit(options) {
  return Math.max(0, Math.floor(Number(options.maximumAssociationsPerNode))) || 0;
}

export function selectAssociationBudget(candidates, options) {
  const maximumDegree = associationDegreeLimit(options);
  const degrees = new Map();
  if (!maximumDegree) return [];
  return [...candidates]
    .sort((left, right) => (
      associationPriority(right, options) - associationPriority(left, options)
      || finiteScore(right.similarity?.lexical) - finiteScore(left.similarity?.lexical)
      || finiteScore(right.similarity?.combined) - finiteScore(left.similarity?.combined)
      || left.fromMemoryId.localeCompare(right.fromMemoryId)
      || left.toMemoryId.localeCompare(right.toMemoryId)
    ))
    .filter((candidate) => {
      const fromDegree = degrees.get(candidate.fromMemoryId) || 0;
      const toDegree = degrees.get(candidate.toMemoryId) || 0;
      if (fromDegree >= maximumDegree || toDegree >= maximumDegree) return false;
      degrees.set(candidate.fromMemoryId, fromDegree + 1);
      degrees.set(candidate.toMemoryId, toDegree + 1);
      return true;
    });
}

export function writeSemanticAssociation(repository, agentId, provenance, value, options) {
  writeAssociationEdge(repository, {
    agentId,
    fromMemoryId: value.fromMemoryId,
    toMemoryId: value.toMemoryId,
    relation: 'associated_with',
    direction: 'undirected',
    weight: edgeWeight(value.similarity.combined, options.minimumAssociationSimilarity),
    confidence: Math.max(0, Math.min(1, value.similarity.combined)),
    provenance,
    metadata: {
      vectorSimilarity: Number.isFinite(value.similarity.vector) ? value.similarity.vector : null,
      lexicalSimilarity: value.similarity.lexical,
    },
  });
}

function readAssociationEmbeddings(database, memoryIds, previous) {
  const versioned = database.prepare("SELECT 1 FROM memory_meta WHERE key='embedding-cache-row-revisions'").get();
  const eligible = `FROM json_each(?) AS eligible
    CROSS JOIN memory_embeddings AS embedding ON embedding.memory_id = eligible.value`;
  const columns = `embedding.rowid, embedding.memory_id, embedding.model
    ${versioned ? ', embedding.cache_revision' : ''}`;
  const decode = row => ({ ...row, vector: decodeEmbeddingVector(row.vector) });
  if (!versioned || !previous?.length) {
    return database.prepare(`SELECT ${columns}, embedding.vector ${eligible}`).all(memoryIds).map(decode);
  }

  const key = row => JSON.stringify([row.memory_id, row.model]);
  const priorByKey = new Map(previous.map(row => [key(row), row]));
  const indexed = database.prepare(`SELECT ${columns} ${eligible}`).all(memoryIds);
  const changed = indexed.filter(row => priorByKey.get(key(row))?.cache_revision !== row.cache_revision);
  for (const row of changed.length ? database.prepare(`SELECT ${columns}, embedding.vector
    FROM json_each(?) AS changed CROSS JOIN memory_embeddings AS embedding ON embedding.rowid = changed.value`)
    .all(JSON.stringify(changed.map(row => row.rowid))) : []) {
    priorByKey.set(key(row), decode(row));
  }
  return indexed.map(row => priorByKey.get(key(row))).filter(Boolean);
}

export function loadAssociationNodes(repository, agentId, options, { structures = false, memoryIds = null } = {}) {
  const database = repository.database;
  const projection = `node.id, node.kind, node.reality, node.world_id, node.world_frame,
    node.event_date, node.event_start, node.recorded_at, node.canonical_key, node.title, node.content`;
  const rows = database.prepare(`
    SELECT ${projection}
    FROM memory_nodes AS node
    WHERE node.agent_id = ? AND ${structures ? STRUCTURE_NODE_FILTER : ASSOCIATION_NODE_FILTER}
      ${memoryIds ? 'AND node.id IN (SELECT value FROM json_each(?))' : ''}
    ORDER BY node.recorded_at ASC, node.id ASC
  `).all(agentId, ...(memoryIds ? [JSON.stringify(memoryIds)] : []));
  const unavailable = structures ? unavailableStructureSummaryIds(repository, agentId) : null;
  const identity = readRetrievalCacheStamp(database)?.identity;
  const nodes = rows.filter(row => !unavailable?.has(row.id)).map((row) => ({
    ...row,
    terms: cachedNodeTerms(identity, row),
    vectors: new Map(),
    eventTime: eventTime(row),
  }));
  const documentFrequency = new Map();
  for (const node of nodes) {
    for (const term of node.terms) {
      documentFrequency.set(term, (documentFrequency.get(term) || 0) + 1);
    }
  }
  const maximumDocuments = Math.max(
    3,
    Math.floor(nodes.length * Number(options.maximumTermDocumentRatio)),
  );
  for (const node of nodes) {
    node.terms = new Set(
      [...node.terms].filter((term) => documentFrequency.get(term) <= maximumDocuments),
    );
  }
  const byId = new Map(nodes.filter(automaticSemanticEligible).map(node => [node.id, node]));
  // Structure membership can change independently of embeddings. Cache the
  // active container vectors and apply current membership through byId.
  const loadEmbeddings = previous => {
    const ids = structures ? database.prepare(`SELECT id FROM memory_nodes
      WHERE agent_id = ? AND kind IN ('episode', 'topic') AND status = 'active'`).all(agentId).map(row => row.id)
      : [...byId.keys()];
    return readAssociationEmbeddings(database, JSON.stringify(ids), previous);
  };
  const embeddings = !byId.size ? [] : memoryIds ? loadEmbeddings()
    : cachedEmbeddingRows(database, JSON.stringify(['association', agentId, structures]), loadEmbeddings, { copy: false });
  for (const row of embeddings) {
    const node = byId.get(row.memory_id);
    if (node) node.vectors.set(row.model, row.vector);
  }
  return nodes;
}

export function entityAssociations(database, agentId, entityIds = null) {
  const groups = new Map();
  const scoped = entityIds && `json_each($entities) AS selected
    CROSS JOIN entities AS entity ON entity.id = selected.value
    CROSS JOIN memory_entities AS link INDEXED BY memory_entities_entity ON link.entity_id = entity.id
    CROSS JOIN memory_nodes AS node ON node.id = link.memory_id AND node.agent_id = entity.agent_id`;
  const all = `memory_entities AS link
    JOIN entities AS entity ON entity.id = link.entity_id
    JOIN memory_nodes AS node ON node.id = link.memory_id AND node.agent_id = entity.agent_id`;
  for (const row of database.prepare(`
    SELECT link.memory_id, link.entity_id, GROUP_CONCAT(link.role, ',' ORDER BY link.role) AS role,
      entity.kind AS entity_kind, entity.canonical_name, node.kind, node.reality, node.world_id, node.world_frame,
      node.valid_from, node.event_start, node.event_date, node.known_at, node.recorded_at
    FROM ${scoped || all}
    WHERE entity.agent_id = $agent AND ${ASSOCIATION_NODE_FILTER}
    GROUP BY link.memory_id, link.entity_id, entity.kind, entity.canonical_name
    ORDER BY link.entity_id ASC, node.recorded_at ASC, link.memory_id ASC
  `).all({ agent: agentId, ...(entityIds && { entities: JSON.stringify([...entityIds]) }) })) {
    const world = memoryWorldScope(row);
    const groupKey = JSON.stringify([row.entity_id, world.reality, world.worldId, world.worldFrame]);
    const values = groups.get(groupKey) || [];
    row.orderingTime = orderingTime(row);
    values.push(row);
    groups.set(groupKey, values);
  }
  const edges = new Map();
  const addEdge = (left, right, entity) => {
    if (!sameWorld(left, right)) return;
    const [fromMemoryId, toMemoryId] = orderedPair(left.memory_id, right.memory_id);
    const key = pairKey(fromMemoryId, toMemoryId);
    const current = edges.get(key) || { fromMemoryId, toMemoryId, entities: [] };
    const from = left.memory_id === fromMemoryId ? left : right;
    const to = left.memory_id === toMemoryId ? left : right;
    current.entities.push({
      entityId: entity.entity_id,
      kind: entity.entity_kind,
      canonicalName: entity.canonical_name,
      fromRole: from.role,
      toRole: to.role,
    });
    edges.set(key, current);
  };
  for (const members of groups.values()) {
    members.sort((left, right) => {
      const leftTime = Number.isFinite(left.orderingTime)
        ? left.orderingTime
        : Number.POSITIVE_INFINITY;
      const rightTime = Number.isFinite(right.orderingTime)
        ? right.orderingTime
        : Number.POSITIVE_INFINITY;
      return leftTime - rightTime || left.memory_id.localeCompare(right.memory_id);
    });
    for (let index = 1; index < members.length; index += 1) {
      addEdge(members[index - 1], members[index], members[index]);
    }
  }
  return { edges, members: new Set([...groups.values()].flatMap(members => members.map(row => row.memory_id))) };
}

export function incidentEdgeIds(condition) {
  return ['from', 'to'].map(endpoint => `SELECT edge.id FROM json_each($memories) AS selected
    CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_${endpoint}
      ON edge.agent_id = $agent AND edge.${endpoint}_memory_id = selected.value
    WHERE edge.provenance = $provenance AND ${condition}`).join(' UNION ');
}

export function existingEntityEdges(database, agentId, provenance, memoryIds = null) {
  const condition = "edge.relation = 'shares_entity'";
  const scope = memoryIds ? `edge.id IN (${incidentEdgeIds(condition)})`
    : `edge.agent_id = $agent AND edge.provenance = $provenance AND ${condition}`;
  return database.prepare(`
    SELECT id, from_memory_id, to_memory_id, direction, weight, confidence, metadata_json
    FROM memory_edges edge WHERE ${scope}
  `).all({ agent: agentId, provenance, ...(memoryIds && { memories: JSON.stringify([...memoryIds]) }) });
}

export function syncEntityAssociations(repository, agentId, provenance, edges, existing) {
  const direction = "undirected";
  const weight = 0.9;
  const confidence = 1;
  const remove = repository.database.prepare("DELETE FROM memory_edges WHERE id = ?");
  const changes = new Map(edges);
  for (const edge of existing) {
    const key = pairKey(edge.from_memory_id, edge.to_memory_id);
    const expected = edges.get(key);
    if (!expected || expected.fromMemoryId !== edge.from_memory_id) {
      remove.run(edge.id);
    } else if (edge.direction === direction && edge.weight === weight && edge.confidence === confidence
      && edge.metadata_json === JSON.stringify({ entities: expected.entities })) {
      changes.delete(key);
    }
  }
  for (const edge of changes.values()) {
    writeAssociationEdge(repository, {
      agentId,
      fromMemoryId: edge.fromMemoryId,
      toMemoryId: edge.toMemoryId,
      relation: "shares_entity",
      direction,
      weight,
      confidence,
      provenance,
      metadata: { entities: edge.entities },
    });
  }
}

export function syncChangedEntityAssociations(repository, agentId, provenance, requested, changes, full) {
  const database = repository.database;
  // An edge owned by another writer can suppress a generated pair. The
  // complete count in that case is the count of eligible pairs before writes.
  if (full || database.prepare(`SELECT 1 FROM association_graph_changes
    WHERE agent_id = ? AND scope = 'foreign-shares' LIMIT 1`).get(agentId)) {
    const { edges } = entityAssociations(database, agentId);
    syncEntityAssociations(repository, agentId, provenance, edges, existingEntityEdges(database, agentId, provenance));
    return edges.size;
  }

  const entityIds = new Set();
  const impactedMemoryIds = new Set(requested);
  for (const row of database.prepare(`SELECT DISTINCT link.entity_id FROM json_each(?) AS requested
    CROSS JOIN memory_entities AS link ON link.memory_id = requested.value`).all(JSON.stringify([...requested]))) {
    entityIds.add(row.entity_id);
  }
  for (const [entityId, memoryId] of changes) {
    entityIds.add(entityId);
    if (memoryId) impactedMemoryIds.add(memoryId);
  }
  if (entityIds.size || impactedMemoryIds.size) {
    const { edges, members } = entityAssociations(database, agentId, entityIds);
    for (const id of members) impactedMemoryIds.add(id);
    const existing = existingEntityEdges(database, agentId, provenance, impactedMemoryIds);
    for (const { from_memory_id: from, to_memory_id: to, metadata_json: metadata } of existing) {
      const [fromMemoryId, toMemoryId] = orderedPair(from, to);
      const key = pairKey(from, to);
      const edge = edges.get(key) || { fromMemoryId, toMemoryId, entities: [] };
      for (const entity of parseJson(metadata)?.entities || []) {
        if (entityIds.has(entity.entityId) || edge.entities.some(item => item.entityId === entity.entityId)) continue;
        edge.entities.push(from === fromMemoryId ? entity : { ...entity, fromRole: entity.toRole, toRole: entity.fromRole });
      }
      if (edge.entities.length) edges.set(key, edge);
    }
    for (const edge of edges.values()) edge.entities.sort((left, right) =>
      Buffer.compare(Buffer.from(left.entityId), Buffer.from(right.entityId)));
    syncEntityAssociations(repository, agentId, provenance, edges, existing);
  }
  return database.prepare(`SELECT COUNT(*) AS count FROM memory_edges
    WHERE agent_id = ? AND provenance = ? AND relation = 'shares_entity'`).get(agentId, provenance).count;
}
