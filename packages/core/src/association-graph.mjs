import { isStatefulMemoryKind, memoryWorldsCompatible, memoryWorldScope } from "./ontology.mjs";
import { unavailableStructureSummaryIds } from './structure-provenance.mjs';
import { cachedEmbeddingRows, decodeEmbeddingVector, readRetrievalCacheStamp } from './embedding-cache.mjs';
import { ASSOCIATION_PROVENANCE, EXCLUDED_ASSOCIATION_KINDS, associationWorldsDiffer } from './association-graph-changes.mjs';

const DEFAULT_OPTIONS = Object.freeze({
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

const ASSOCIATION_NODE_FILTER = `node.status = 'active'
  AND node.kind NOT IN (${EXCLUDED_ASSOCIATION_KINDS})`;
export const STRUCTURE_ASSOCIATION_PROVENANCE = 'structure-association-v1';
const STRUCTURE_NODE_FILTER = `node.status = 'active' AND node.kind IN ('episode', 'topic')
  AND COALESCE(json_extract(node.metadata_json, '$.eventSourceErased'), 0) = 0
  AND EXISTS (SELECT 1 FROM memory_edges membership INDEXED BY memory_edges_to
    JOIN memory_nodes member ON member.agent_id = membership.agent_id AND member.id = membership.from_memory_id
    WHERE membership.agent_id = node.agent_id AND membership.to_memory_id = node.id
      AND membership.relation = CASE node.kind WHEN 'episode' THEN 'part_of_episode' ELSE 'supports_topic' END
      AND member.status <> 'deleted'
      AND COALESCE(json_extract(member.metadata_json, '$.reportedStateEvidenceUnavailable'), 0) = 0
      AND COALESCE(json_extract(member.metadata_json, '$.eventSourceErased'), 0) = 0)`;

function writeAssociationEdge(repository, edge) {
  repository.upsertEdge(edge, { preserveOtherProvenance: true });
}

function confirmedEventEdgeLookup(database, agentId) {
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

function eventTime(node) {
  const sourceTime = Date.parse(node.event_start || "");
  if (Number.isFinite(sourceTime)) return sourceTime;
  return dateOnlyTime(node.event_date);
}

function sameWorld(left, right) {
  return memoryWorldsCompatible(left, right);
}

function automaticThreadKey(node) {
  if (isStatefulMemoryKind(node.kind) || !Number.isFinite(node.eventTime)) return "";
  return clean(node.canonical_key);
}

function buildThreadAssociations(nodes, seedIds = null) {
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

function pairKey(leftId, rightId) {
  return leftId < rightId ? `${leftId}\u001f${rightId}` : `${rightId}\u001f${leftId}`;
}

function orderedPair(leftId, rightId) {
  return leftId < rightId ? [leftId, rightId] : [rightId, leftId];
}

function pairSimilarity(left, right) {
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

function edgeWeight(similarity, threshold) {
  if (!Number.isFinite(similarity)) return 0;
  return Math.min(1, 0.65 + Math.max(0, similarity - threshold) / Math.max(0.01, 1 - threshold) * 0.35);
}

function automaticSemanticEligible(node) {
  return Boolean(node) && !isStatefulMemoryKind(node.kind);
}

function associationEligible(left, right, similarity, options) {
  return automaticSemanticEligible(left)
    && automaticSemanticEligible(right)
    && similarity.combined >= options.minimumAssociationSimilarity
    && (
      similarity.lexical >= options.minimumAssociationLexicalSimilarity
      || similarity.vector >= options.strongAssociationSimilarity
    );
}

function associationPriority(candidate, options) {
  if (candidate.similarity) {
    const weight = edgeWeight(
      candidate.similarity.combined,
      options.minimumAssociationSimilarity,
    );
    return weight * Math.max(0, Math.min(1, candidate.similarity.combined));
  }
  return Math.max(0, Number(candidate.weight || 0))
    * Math.max(0, Number(candidate.confidence || 0));
}

function associationDegreeLimit(options) {
  return Math.max(0, Math.floor(Number(options.maximumAssociationsPerNode))) || 0;
}

function selectAssociationBudget(candidates, options) {
  const maximumDegree = associationDegreeLimit(options);
  const degrees = new Map();
  if (!maximumDegree) return [];
  return [...candidates]
    .sort((left, right) => (
      associationPriority(right, options) - associationPriority(left, options)
      || right.similarity?.lexical - left.similarity?.lexical
      || right.similarity?.combined - left.similarity?.combined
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

function writeSemanticAssociation(repository, agentId, provenance, value, options) {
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

function loadAssociationNodes(repository, agentId, options, { structures = false, memoryIds = null } = {}) {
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

export function retireStructureAssociations(repository, agentId, memoryId, otherId = null) {
  repository.database.prepare(`UPDATE memory_edges SET weight = 0
    WHERE agent_id = ? AND provenance = ? AND weight > 0
      AND ((from_memory_id = ? AND (? IS NULL OR to_memory_id = ?))
        OR (to_memory_id = ? AND (? IS NULL OR from_memory_id = ?)))`)
    .run(agentId, STRUCTURE_ASSOCIATION_PROVENANCE, memoryId, otherId, otherId, memoryId, otherId, otherId);
}

export function retireIneligibleStructureAssociations(repository, agentId, memoryId) {
  const eligible = repository.database.prepare(`SELECT 1 FROM memory_nodes node
    WHERE node.agent_id = ? AND node.id = ? AND ${STRUCTURE_NODE_FILTER}`).get(agentId, memoryId);
  if (!eligible) retireStructureAssociations(repository, agentId, memoryId);
}

export function updateStructureAssociations(repository, agentId, memoryIds = null, options = DEFAULT_OPTIONS) {
  return repository.transaction(() => {
    const nodes = loadAssociationNodes(repository, agentId, options, { structures: true });
    const byId = new Map(nodes.map(node => [node.id, node]));
    const seeds = memoryIds ? new Set(memoryIds) : new Set(byId.keys());
    const memberships = new Set(repository.database.prepare(`SELECT edge.from_memory_id, edge.to_memory_id
      FROM memory_edges edge JOIN memory_nodes member ON member.id = edge.from_memory_id
      WHERE edge.agent_id = ? AND edge.relation = 'supports_topic' AND member.kind = 'episode'`).all(agentId)
      .map(edge => pairKey(edge.from_memory_id, edge.to_memory_id)));
    const compatible = (left, right, key) => left && right && !memberships.has(key)
      && memoryWorldsCompatible(left, right, { allowRealSpaces: true });
    const existing = repository.database.prepare(`SELECT id, from_memory_id, to_memory_id, weight, confidence
      FROM memory_edges WHERE agent_id = ? AND provenance = ? AND weight > 0`).all(agentId, STRUCTURE_ASSOCIATION_PROVENANCE);
    const candidates = new Map();
    for (const edge of existing) {
      const { from_memory_id: from, to_memory_id: to } = edge;
      const key = pairKey(from, to);
      if (!seeds.has(from) && !seeds.has(to) && compatible(byId.get(from), byId.get(to), key)) {
        candidates.set(key, { existingEdgeId: edge.id, fromMemoryId: from, toMemoryId: to,
          weight: edge.weight, confidence: edge.confidence });
      }
    }
    for (const id of seeds) {
      const seed = byId.get(id);
      if (!seed) continue;
      for (const node of nodes) {
        if (node.id === id || (seeds.has(node.id) && node.id < id)) continue;
        const key = pairKey(id, node.id);
        if (!compatible(seed, node, key)) continue;
        const similarity = pairSimilarity(seed, node);
        if (!associationEligible(seed, node, similarity, options)) continue;
        const [fromMemoryId, toMemoryId] = orderedPair(id, node.id);
        candidates.set(key, { fromMemoryId, toMemoryId, similarity });
      }
    }
    const selected = selectAssociationBudget(candidates.values(), options);
    const retained = new Set(selected.map(edge => pairKey(edge.fromMemoryId, edge.toMemoryId)));
    const changes = selected.filter(edge => !edge.existingEdgeId);
    const retired = existing.filter(edge => !retained.has(pairKey(edge.from_memory_id, edge.to_memory_id)));
    // A retired edge keeps its identity for existing reward and trace records.
    const retire = repository.database.prepare('UPDATE memory_edges SET weight = 0 WHERE id = ?');
    for (const { id } of retired) retire.run(id);
    for (const value of changes) writeSemanticAssociation(repository, agentId, STRUCTURE_ASSOCIATION_PROVENANCE, value, options);
    return { considered: [...seeds].filter(id => byId.has(id)).length, associations: changes.length, retired: retired.length };
  }, { savepoint: true });
}

function entityAssociations(database, agentId, entityIds = null) {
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
    const values = groups.get(row.entity_id) || [];
    row.orderingTime = orderingTime(row);
    values.push(row);
    groups.set(row.entity_id, values);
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

function incidentEdgeIds(condition) {
  return ['from', 'to'].map(endpoint => `SELECT edge.id FROM json_each($memories) AS selected
    CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_${endpoint}
      ON edge.agent_id = $agent AND edge.${endpoint}_memory_id = selected.value
    WHERE edge.provenance = $provenance AND ${condition}`).join(' UNION ');
}

function existingEntityEdges(database, agentId, provenance, memoryIds = null) {
  const condition = "edge.relation = 'shares_entity'";
  const scope = memoryIds ? `edge.id IN (${incidentEdgeIds(condition)})`
    : `edge.agent_id = $agent AND edge.provenance = $provenance AND ${condition}`;
  return database.prepare(`
    SELECT id, from_memory_id, to_memory_id, direction, weight, confidence, metadata_json
    FROM memory_edges edge WHERE ${scope}
  `).all({ agent: agentId, provenance, ...(memoryIds && { memories: JSON.stringify([...memoryIds]) }) });
}

function syncEntityAssociations(repository, agentId, provenance, edges, existing) {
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

function syncChangedEntityAssociations(repository, agentId, provenance, requested, changes, full) {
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

function removeIncidentAssociationEdges(database, agentId, provenance, memoryIds, condition) {
  if (!memoryIds.size) return;
  database.prepare(`DELETE FROM memory_edges WHERE id IN (${incidentEdgeIds(condition)})`)
    .run({ agent: agentId, provenance, memories: JSON.stringify([...memoryIds]) });
}

function pruneIncompatibleAssociationEdges(database, agentId, provenance, memoryIds, full) {
  if (!full && !memoryIds.size) return;
  const condition = "edge.relation <> 'shares_entity'";
  const scope = full ? `edge.agent_id = $agent AND edge.provenance = $provenance AND ${condition}`
    : `edge.id IN (${incidentEdgeIds(condition)})`;
  database.prepare(`DELETE FROM memory_edges WHERE id IN (
    SELECT edge.id FROM memory_edges AS edge
    CROSS JOIN memory_nodes AS source ON source.id = edge.from_memory_id AND source.agent_id = edge.agent_id
    CROSS JOIN memory_nodes AS target ON target.id = edge.to_memory_id AND target.agent_id = edge.agent_id
    WHERE ${scope} AND (${associationWorldsDiffer('source', 'target')})
  )`).run({ agent: agentId, provenance, ...(!full && { memories: JSON.stringify([...memoryIds]) }) });
}

function existingBudgetEdges(database, agentId, provenance, affected) {
  const condition = "edge.relation = 'associated_with'";
  const columns = 'edge.id, edge.from_memory_id, edge.to_memory_id, edge.weight, edge.confidence';
  if (!affected) return database.prepare(`SELECT ${columns} FROM memory_edges AS edge
    WHERE edge.agent_id = ? AND edge.provenance = ? AND ${condition} ORDER BY edge.rowid`).all(agentId, provenance);
  if (!affected.size) return [];
  // The greedy cap can displace edges along an undirected component.
  // Disconnected, already valid components keep all their stored edges.
  const neighbors = ['from', 'to'].map((end, index) => `SELECT edge.${index ? 'from' : 'to'}_memory_id FROM reachable
    CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_${end}
      ON edge.agent_id = $agent AND edge.${end}_memory_id = reachable.id
    WHERE edge.provenance = $provenance AND ${condition}`);
  return database.prepare(`WITH RECURSIVE reachable(id) AS (
    SELECT value FROM json_each($memories) UNION ${neighbors.join(' UNION ')}
  ) SELECT ${columns} FROM reachable CROSS JOIN memory_edges edge INDEXED BY memory_edges_from
    ON edge.agent_id = $agent AND edge.from_memory_id = reachable.id
    WHERE edge.provenance = $provenance AND ${condition} ORDER BY edge.rowid`)
    .all({ agent: agentId, provenance, memories: JSON.stringify([...affected]) });
}

function reconcileAssociationBudget(database, agentId, options, candidates, dirty, full) {
  const affected = new Set(dirty.map(row => row.value));
  for (const { fromMemoryId, toMemoryId } of candidates.values()) {
    affected.add(fromMemoryId);
    affected.add(toMemoryId);
  }
  const existing = existingBudgetEdges(database, agentId, options.provenance, full ? null : affected);
  const readEndpoint = database.prepare(`SELECT node.kind FROM memory_nodes node
    WHERE node.agent_id=? AND node.id=? AND ${ASSOCIATION_NODE_FILTER}`);
  const eligible = new Map();
  const active = id => {
    if (!eligible.has(id)) eligible.set(id, automaticSemanticEligible(readEndpoint.get(agentId, id)));
    return eligible.get(id);
  };
  const confirmed = confirmedEventEdgeLookup(database, agentId);
  const budgetCandidates = new Map();
  for (const edge of existing) {
    const { from_memory_id: from, to_memory_id: to } = edge;
    if (active(from) && active(to) && !confirmed(from, to)) budgetCandidates.set(pairKey(from, to), {
      existingEdgeId: edge.id, fromMemoryId: from, toMemoryId: to, weight: edge.weight, confidence: edge.confidence,
    });
  }
  for (const [key, candidate] of candidates) budgetCandidates.set(key, candidate);
  const selected = selectAssociationBudget(budgetCandidates.values(), options);
  const retained = new Set(selected.map(candidate => candidate.existingEdgeId));
  const remove = database.prepare('DELETE FROM memory_edges WHERE id = ?');
  let pruned = 0;
  for (const edge of existing) {
    if (retained.has(edge.id)) continue;
    remove.run(edge.id);
    pruned++;
  }
  return { associations: selected.filter(candidate => !candidate.existingEdgeId), pruned };
}

function finishGraphChanges(database, agentId, budgetLimit, previousLimit) {
  database.prepare(`DELETE FROM association_graph_changes WHERE agent_id = ?
    AND scope NOT IN ('budget-limit', 'foreign-shares') AND (? OR scope <> 'budget')`)
    .run(agentId, Number(budgetLimit != null));
  if (budgetLimit == null || budgetLimit === previousLimit) return;
  database.prepare("DELETE FROM association_graph_changes WHERE agent_id = ? AND scope = 'budget-limit'").run(agentId);
  database.prepare("INSERT INTO association_graph_changes VALUES (?, 'budget-limit', ?)").run(agentId, String(budgetLimit));
}

export function rebuildAssociationGraph({
  repository,
  agentId,
  options: overrides = {},
} = {}) {
  if (!repository) throw new Error("rebuildAssociationGraph 需要 repository。");
  const normalizedAgentId = String(agentId || "").trim();
  if (!normalizedAgentId) throw new Error("rebuildAssociationGraph 需要 agentId。");
  const options = { ...DEFAULT_OPTIONS, ...overrides };
  return repository.transaction(() => rebuildGraph(repository, normalizedAgentId, options), { savepoint: true });
}

function rebuildGraph(repository, normalizedAgentId, options) {
  const confirmed = confirmedEventEdgeLookup(repository.database, normalizedAgentId);
  const nodes = loadAssociationNodes(repository, normalizedAgentId, options);
  const associationCandidates = [];
  const neighbors = new Map(nodes.map((node) => [node.id, []]));
  for (let leftIndex = 0; leftIndex < nodes.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < nodes.length; rightIndex += 1) {
      const left = nodes[leftIndex];
      const right = nodes[rightIndex];
      if (!sameWorld(left, right)) continue;
      const similarity = pairSimilarity(left, right);
      neighbors.get(left.id).push({ node: right, ...similarity });
      neighbors.get(right.id).push({ node: left, ...similarity });
      if (associationEligible(left, right, similarity, options) && !confirmed(left.id, right.id)) {
        const [fromMemoryId, toMemoryId] = orderedPair(left.id, right.id);
        associationCandidates.push({ fromMemoryId, toMemoryId, similarity });
      }
    }
  }

  const associations = selectAssociationBudget(associationCandidates, options);

  const timelines = [];
  for (const node of nodes) {
    if (!automaticSemanticEligible(node) || !Number.isFinite(node.eventTime)) continue;
    const later = neighbors.get(node.id)
      .filter((candidate) => (
        automaticSemanticEligible(candidate.node)
        && Number.isFinite(candidate.node.eventTime)
        && candidate.node.eventTime > node.eventTime
        && candidate.combined >= options.minimumTimelineSimilarity
        && candidate.lexical >= options.minimumTimelineLexicalSimilarity
      ))
      .map((candidate) => {
        const gapDays = (candidate.node.eventTime - node.eventTime) / 86_400_000;
        const proximity = Math.max(0, 1 - gapDays / Math.max(1, options.maximumTimelineGapDays));
        return {
          ...candidate,
          gapDays,
          timelineScore: candidate.combined * 0.85 + proximity * 0.15,
        };
      })
      .filter((candidate) => candidate.gapDays <= options.maximumTimelineGapDays)
      .sort((left, right) => right.timelineScore - left.timelineScore);
    if (later.length) {
      timelines.push({
        fromMemoryId: node.id,
        toMemoryId: later[0].node.id,
        similarity: later[0],
      });
    }
  }

  const threads = buildThreadAssociations(nodes);
  const database = repository.database;
  const { edges: sharedEntities } = entityAssociations(database, normalizedAgentId);

  let associationEdges = 0;
  let timelineEdges = 0;
  let threadEdges = 0;
  const entityEdges = sharedEntities.size;
  repository.transaction(() => {
    repository.database.prepare(`
      DELETE FROM memory_edges WHERE agent_id = ? AND provenance = ? AND relation <> 'shares_entity'
    `).run(normalizedAgentId, options.provenance);
    for (const value of associations) writeSemanticAssociation(repository, normalizedAgentId, options.provenance, value, options);
    associationEdges = associations.length;
    for (const value of timelines) {
      writeAssociationEdge(repository, {
        agentId: normalizedAgentId,
        fromMemoryId: value.fromMemoryId,
        toMemoryId: value.toMemoryId,
        relation: "timeline_next",
        direction: "directed",
        weight: edgeWeight(value.similarity.combined, options.minimumTimelineSimilarity),
        confidence: Math.max(0, Math.min(1, value.similarity.combined)),
        provenance: options.provenance,
        metadata: {
          gapDays: value.similarity.gapDays,
          vectorSimilarity: Number.isFinite(value.similarity.vector)
            ? value.similarity.vector
            : null,
          lexicalSimilarity: value.similarity.lexical,
        },
      });
      timelineEdges += 1;
    }
    for (const value of threads.edges.values()) {
      if (confirmed(value.fromMemoryId, value.toMemoryId)) continue;
      writeAssociationEdge(repository, {
        agentId: normalizedAgentId,
        fromMemoryId: value.fromMemoryId,
        toMemoryId: value.toMemoryId,
        relation: "same_thread",
        direction: "directed",
        weight: 1,
        confidence: 1,
        provenance: options.provenance,
        metadata: { canonicalKey: value.canonicalKey },
      });
      threadEdges += 1;
    }
    syncEntityAssociations(repository, normalizedAgentId, options.provenance, sharedEntities,
      existingEntityEdges(database, normalizedAgentId, options.provenance));
  });
  const structure = updateStructureAssociations(repository, normalizedAgentId, null, options);
  if (options.provenance === ASSOCIATION_PROVENANCE) {
    finishGraphChanges(database, normalizedAgentId, associationDegreeLimit(options));
  }
  associationEdges += structure.associations;

  return {
    status: "completed",
    memoriesConsidered: nodes.length + structure.considered,
    associationEdges,
    prunedAssociationEdges: structure.retired,
    timelineEdges,
    threadEdges,
    entityEdges,
    totalEdges: associationEdges + timelineEdges + threadEdges + entityEdges,
    provenance: options.provenance,
  };
}

export function updateAssociationGraph({
  repository,
  agentId,
  memoryIds = [],
  candidateMemoryIds = null,
  options: overrides = {},
} = {}) {
  if (!repository) throw new Error("updateAssociationGraph 需要 repository。");
  const normalizedAgentId = String(agentId || "").trim();
  if (!normalizedAgentId) throw new Error("updateAssociationGraph 需要 agentId。");
  const requestedIds = new Set(memoryIds.map(String).map((value) => value.trim()).filter(Boolean));
  const options = { ...DEFAULT_OPTIONS, ...overrides };
  return repository.transaction(() => updateGraph(repository, normalizedAgentId, requestedIds, options, candidateMemoryIds), { savepoint: true });
}

function updateGraph(repository, normalizedAgentId, requestedIds, options, candidateMemoryIds) {
  const database = repository.database;
  const requested = database.prepare(`SELECT node.id, node.kind, node.status,
    node.kind NOT IN (${EXCLUDED_ASSOCIATION_KINDS}) AS ordinary
    FROM json_each(?) AS requested
    CROSS JOIN memory_nodes AS node ON node.id = requested.value
    WHERE node.agent_id = ?`).all(JSON.stringify([...requestedIds]), normalizedAgentId);
  const structureIds = requested.filter(node => ['episode', 'topic'].includes(node.kind)).map(row => row.id);
  const structure = structureIds.length
    ? updateStructureAssociations(repository, normalizedAgentId, structureIds, options)
    : { considered: 0, associations: 0, retired: 0 };
  const ordinary = requested.filter(node => node.ordinary);
  const graphChanges = requestedIds.size ? database.prepare(`SELECT scope, value FROM association_graph_changes
    WHERE agent_id = ? AND scope <> 'foreign-shares'`).all(normalizedAgentId) : [];
  if (!ordinary.length && !graphChanges.some(row => !['budget', 'budget-limit'].includes(row.scope))) {
    return {
      status: structureIds.length ? 'completed' : 'skipped',
      memoriesConsidered: structure.considered,
      associationEdges: structure.associations,
      prunedAssociationEdges: structure.retired,
      timelineEdges: 0,
      threadEdges: 0,
      entityEdges: 0,
      totalEdges: structure.associations,
      provenance: options.provenance,
    };
  }
  const changes = Map.groupBy(graphChanges, change => change.scope);
  const full = options.provenance !== ASSOCIATION_PROVENANCE || changes.has('full');
  const eligibleSeeds = ordinary.filter(node => node.status === 'active');
  const prepareSemantic = (candidateMemoryIds === null || candidateMemoryIds.length > 0) && eligibleSeeds.some(automaticSemanticEligible);
  const previousLimit = Number(changes.get('budget-limit')?.[0].value ?? -1);
  const budgetLimit = prepareSemantic ? associationDegreeLimit(options) : null;
  const previousThreads = (changes.get('thread') || []).map(row => row.value);
  const semanticNodes = prepareSemantic ? loadAssociationNodes(repository, normalizedAgentId, options, {
    memoryIds: candidateMemoryIds === null ? null : [...new Set([...requestedIds, ...candidateMemoryIds])],
  }).filter(automaticSemanticEligible) : [];
  const semanticSeeds = semanticNodes.filter(node => requestedIds.has(node.id));
  const associationCandidates = new Map();
  const timelines = new Map();
  const threadSeeds = [...ordinary.map(node => node.id), ...previousThreads];
  const threadNodes = candidateMemoryIds === null && prepareSemantic ? semanticNodes : database.prepare(`
    SELECT node.id, node.kind, node.reality, node.world_id, node.world_frame, node.canonical_key,
      node.event_start, node.event_date, node.recorded_at FROM memory_nodes node
    WHERE node.agent_id = ? AND ${ASSOCIATION_NODE_FILTER} AND node.canonical_key <> '' AND node.canonical_key IN (
      SELECT canonical_key FROM memory_nodes WHERE agent_id = ? AND id IN (SELECT value FROM json_each(?))
    )`).all(normalizedAgentId, normalizedAgentId, JSON.stringify(threadSeeds))
    .map(node => ({ ...node, eventTime: eventTime(node) }));
  const threads = buildThreadAssociations(threadNodes, threadSeeds);
  const confirmed = confirmedEventEdgeLookup(database, normalizedAgentId);
  for (const seed of semanticSeeds) {
    const candidates = semanticNodes
      .filter((node) => node.id !== seed.id && sameWorld(seed, node))
      .map((node) => ({ node, ...pairSimilarity(seed, node) }));
    const associated = candidates.filter((candidate) => associationEligible(
      seed,
      candidate.node,
      candidate,
      options,
    ));
    for (const candidate of associated) {
      if (confirmed(seed.id, candidate.node.id)) continue;
      const [fromMemoryId, toMemoryId] = orderedPair(seed.id, candidate.node.id);
      associationCandidates.set(pairKey(fromMemoryId, toMemoryId), {
        fromMemoryId,
        toMemoryId,
        similarity: candidate,
      });
    }
    if (Number.isFinite(seed.eventTime)) {
      const timelineCandidates = candidates
        .filter((candidate) => (
          Number.isFinite(candidate.node.eventTime)
          && candidate.combined >= options.minimumTimelineSimilarity
          && candidate.lexical >= options.minimumTimelineLexicalSimilarity
        ))
        .map((candidate) => {
          const gapDays = Math.abs(candidate.node.eventTime - seed.eventTime) / 86_400_000;
          const proximity = Math.max(0, 1 - gapDays / Math.max(1, options.maximumTimelineGapDays));
          return {
            ...candidate,
            gapDays,
            timelineScore: candidate.combined * 0.85 + proximity * 0.15,
          };
        })
        .filter((candidate) => candidate.gapDays <= options.maximumTimelineGapDays);
      for (const direction of ["earlier", "later"]) {
        const selected = timelineCandidates
          .filter((candidate) => direction === "earlier"
            ? candidate.node.eventTime < seed.eventTime
            : candidate.node.eventTime > seed.eventTime)
          .sort((left, right) => right.timelineScore - left.timelineScore)[0];
        if (!selected) continue;
        const fromMemoryId = direction === "earlier" ? selected.node.id : seed.id;
        const toMemoryId = direction === "earlier" ? seed.id : selected.node.id;
        timelines.set(`${fromMemoryId}\u001f${toMemoryId}`, {
          fromMemoryId,
          toMemoryId,
          similarity: selected,
        });
      }
    }
  }
  const { provenance } = options;
  const seeds = new Set(ordinary.map(node => node.id));
  const worldChanges = new Set((changes.get('world') || []).map(row => row.value));
  pruneIncompatibleAssociationEdges(database, normalizedAgentId, provenance, worldChanges, full);
  const replaced = candidateMemoryIds?.length === 0
    ? new Set(ordinary.filter(node => node.status !== 'active' || !automaticSemanticEligible(node)).map(node => node.id)) : seeds;
  removeIncidentAssociationEdges(database, normalizedAgentId, provenance, replaced, "edge.relation <> 'shares_entity'");
  const { associations, pruned } = prepareSemantic
    ? reconcileAssociationBudget(database, normalizedAgentId, options, associationCandidates,
      changes.get('budget') || [], full || previousLimit < 0 || budgetLimit < previousLimit)
    : { associations: [], pruned: 0 };

  for (const id of previousThreads) threads.affectedMemoryIds.add(id);
  removeIncidentAssociationEdges(database, normalizedAgentId, provenance, threads.affectedMemoryIds, "edge.relation = 'same_thread'");
  for (const value of associations) writeSemanticAssociation(repository, normalizedAgentId, provenance, value, options);
  for (const value of timelines.values()) {
    writeAssociationEdge(repository, {
      agentId: normalizedAgentId,
      fromMemoryId: value.fromMemoryId,
      toMemoryId: value.toMemoryId,
      relation: "timeline_next",
      direction: "directed",
      weight: edgeWeight(value.similarity.combined, options.minimumTimelineSimilarity),
      confidence: Math.max(0, Math.min(1, value.similarity.combined)),
      provenance,
      metadata: {
        gapDays: value.similarity.gapDays,
        vectorSimilarity: Number.isFinite(value.similarity.vector)
          ? value.similarity.vector : null,
        lexicalSimilarity: value.similarity.lexical,
      },
    });
  }
  let threadEdges = 0;
  for (const value of threads.edges.values()) {
    if (confirmed(value.fromMemoryId, value.toMemoryId)) continue;
    writeAssociationEdge(repository, {
      agentId: normalizedAgentId,
      fromMemoryId: value.fromMemoryId,
      toMemoryId: value.toMemoryId,
      relation: "same_thread",
      direction: "directed",
      weight: 1,
      confidence: 1,
      provenance,
      metadata: { canonicalKey: value.canonicalKey },
    });
    threadEdges++;
  }
  const entitySeeds = new Set([...seeds, ...(changes.get('share') || []).map(row => row.value)]);
  const entityEdges = syncChangedEntityAssociations(repository, normalizedAgentId, provenance, entitySeeds,
    (changes.get('entity') || []).map(row => JSON.parse(row.value)), full);
  if (provenance === ASSOCIATION_PROVENANCE) finishGraphChanges(database, normalizedAgentId, budgetLimit, previousLimit);
  return {
    status: "completed",
    memoriesConsidered: eligibleSeeds.length + structure.considered,
    associationEdges: associations.length + structure.associations,
    prunedAssociationEdges: pruned + structure.retired,
    timelineEdges: timelines.size,
    threadEdges,
    entityEdges,
    totalEdges: associations.length + structure.associations + timelines.size + threadEdges + entityEdges,
    provenance,
  };
}
