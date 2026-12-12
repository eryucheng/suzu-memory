const normalize = value => String(value || '').normalize('NFKC').toLowerCase();
const clean = value => normalize(value).trim();
const GENERIC_ENTITY_NAMES = new Set(['人物', '用户', '助手', 'user', 'assistant', 'other']);
const GENERIC_SPAN_LITERALS = new Set(['人物', '用户', '助手', '自己', '大家', '我们', '你们', '他们', '她们', '它们']);

export function clusterDecayMultiplier(peers) {
  if (peers <= 0) return 1;
  if (peers === 1) return 0.55;
  if (peers === 2) return 0.25;
  return Math.max(0.05, 0.25 / (2 ** (peers - 2)));
}

export function createClusterDecayResolver({
  database, agentId, eligibleMemoryIds, describe, disputeSides, cosine, options = {},
}) {
  const episodeClusterCache = new Map();
  let episodeEdgeQuery;
  function episodeClustersFor(nodes) {
    const unread = [];
    const seenUnread = new Set();
    for (const node of nodes) {
      if (episodeClusterCache.has(node.id) || seenUnread.has(node.id)) continue;
      seenUnread.add(node.id);
      unread.push(node);
    }
    if (unread.length) {
      for (const node of unread) {
        const set = new Set();
        if (node.kind === 'episode') set.add(node.id);
        episodeClusterCache.set(node.id, set);
      }
      episodeEdgeQuery ||= database.prepare(`
        SELECT from_memory_id, to_memory_id
        FROM memory_edges INDEXED BY memory_edges_from
        WHERE agent_id = ?
          AND from_memory_id IN (SELECT value FROM json_each(?))
          AND relation = 'part_of_episode'
      `);
      for (const row of episodeEdgeQuery.all(agentId, JSON.stringify(unread.map(node => node.id)))) {
        if (eligibleMemoryIds.has(row.to_memory_id)) {
          episodeClusterCache.get(row.from_memory_id)?.add(row.to_memory_id);
        }
      }
    }
    return nodes.map(node => episodeClusterCache.get(node.id));
  }

  function sharesEpisodeCluster(node, other) {
    if (node.id === other.id) return false;
    const [left, right] = episodeClustersFor([node, other]);
    if (!left.size || !right.size) return false;
    for (const id of left) if (right.has(id)) return true;
    return false;
  }

  let hostEntityIds = null;
  function getHostEntityIds() {
    if (!hostEntityIds) {
      hostEntityIds = new Set(
        database.prepare(`SELECT entity_id FROM actor_entity_bindings WHERE agent_id = ? AND actor_role IN ('user', 'agent')`)
          .all(agentId).map(row => row.entity_id),
      );
    }
    return hostEntityIds;
  }

  const entityInfoCache = new Map();
  let memoryEntitiesQuery, memoryPersonSpansQuery;
  function entityInfoFor(nodes) {
    const unreadMap = new Map();
    for (const node of nodes) {
      if (!entityInfoCache.has(node.id) && !unreadMap.has(node.id)) unreadMap.set(node.id, node);
    }
    if (unreadMap.size) {
      const hosts = getHostEntityIds();
      for (const [id, node] of unreadMap) {
        const keys = new Set();
        const labels = new Set();
        if (node.subject_role === 'other') {
          const subjectKey = clean(node.subject_key);
          if (subjectKey) keys.add('subject:' + subjectKey);
        }
        entityInfoCache.set(id, { keys, labels, rawSpans: [], spansResolved: false });
      }
      const idsJson = JSON.stringify([...unreadMap.keys()]);
      memoryEntitiesQuery ||= database.prepare(`
        SELECT link.memory_id, entity.id, entity.kind, entity.canonical_name
        FROM memory_entities AS link
        JOIN entities AS entity ON entity.id = link.entity_id
        WHERE entity.agent_id = ?
          AND link.memory_id IN (SELECT value FROM json_each(?))
      `);
      for (const row of memoryEntitiesQuery.all(agentId, idsJson)) {
        if (row.kind === 'agent' || row.kind === 'concept' || hosts.has(row.id)) continue;
        const info = entityInfoCache.get(row.memory_id);
        if (!info) continue;
        info.keys.add('id:' + row.id);
        const name = clean(row.canonical_name);
        if (name && !GENERIC_ENTITY_NAMES.has(name)) {
          info.keys.add('name:' + row.kind + ':' + name);
          info.labels.add(name);
        }
      }
      memoryPersonSpansQuery ||= database.prepare(`
        SELECT span.memory_id, span.field, span.start_utf16, span.end_utf16,
               entity.id, entity.kind, entity.canonical_name
        FROM json_each(?) AS target
        CROSS JOIN memory_person_spans AS span ON span.memory_id = target.value
        JOIN entities AS entity ON entity.id = span.entity_id AND entity.agent_id = ?
        WHERE +span.agent_id = ?
      `);
      for (const row of memoryPersonSpansQuery.all(idsJson, agentId, agentId)) {
        if (row.kind === 'agent' || row.kind === 'concept' || hosts.has(row.id)) continue;
        const info = entityInfoCache.get(row.memory_id);
        if (!info) continue;
        info.keys.add('id:' + row.id);
        const name = clean(row.canonical_name);
        if (name && !GENERIC_ENTITY_NAMES.has(name)) {
          info.keys.add('name:' + row.kind + ':' + name);
          info.labels.add(name);
        }
        info.rawSpans.push({ field: row.field, start: row.start_utf16, end: row.end_utf16 });
      }
    }
    return nodes.map(node => entityInfoCache.get(node.id));
  }

  function resolveSpanLiterals(node, info) {
    if (!info || info.spansResolved) return;
    info.spansResolved = true;
    for (const span of info.rawSpans) {
      const sourceText = span.field === 'title' ? node.title : node.content;
      if (typeof sourceText !== 'string') continue;
      const literal = clean(sourceText.slice(span.start, span.end));
      if (Array.from(literal).length >= 2 && !GENERIC_SPAN_LITERALS.has(literal)) {
        info.keys.add('span:' + literal);
        info.labels.add(literal);
      }
    }
    info.rawSpans.length = 0;
  }

  const rawSiblingThreshold = options.sameEntitySiblingCosineThreshold;
  const siblingThreshold = rawSiblingThreshold !== null && rawSiblingThreshold !== undefined && rawSiblingThreshold !== ''
    && Number.isFinite(Number(rawSiblingThreshold))
    ? Math.max(0.5, Math.min(1, Number(rawSiblingThreshold)))
    : 0.84;
  const siblingCache = new Map();

  function isSameEntitySemanticSibling(node, other) {
    if (node.id === other.id) return false;
    const pairKey = node.id < other.id ? node.id + '\u001f' + other.id : other.id + '\u001f' + node.id;
    if (siblingCache.has(pairKey)) return siblingCache.get(pairKey);
    const left = describe(node), right = describe(other);
    if (left.world !== right.world) {
      siblingCache.set(pairKey, false);
      return false;
    }
    if (disputeSides(node.id).some(side => side.id === other.id)
      || disputeSides(other.id).some(side => side.id === node.id)) {
      siblingCache.set(pairKey, false);
      return false;
    }
    const [leftEntity, rightEntity] = entityInfoFor([node, other]);
    resolveSpanLiterals(node, leftEntity);
    resolveSpanLiterals(other, rightEntity);
    let sharedEntity = false;
    for (const key of leftEntity.keys) {
      if (rightEntity.keys.has(key)) { sharedEntity = true; break; }
    }
    if (!sharedEntity) {
      siblingCache.set(pairKey, false);
      return false;
    }
    const combinedLabels = new Set([...leftEntity.labels, ...rightEntity.labels]);
    const stripEntityLabels = terms => {
      if (!combinedLabels.size) return terms;
      const filtered = new Set();
      for (const term of terms) {
        let isEntity = false;
        for (const label of combinedLabels) {
          if (term === label || (/\p{Script=Han}/u.test(label) && Array.from(label).length >= 2 && term.includes(label))) {
            isEntity = true;
            break;
          }
        }
        if (!isEntity) filtered.add(term);
      }
      return filtered;
    };
    const leftTopic = stripEntityLabels(left.topicTerms);
    const rightTopic = stripEntityLabels(right.topicTerms);
    const minTopic = Math.min(leftTopic.size, rightTopic.size);
    let commonTopic = 0;
    if (minTopic >= 2) {
      for (const term of leftTopic) if (rightTopic.has(term)) commonTopic++;
    }
    const lexicalSibling = minTopic >= 2 && commonTopic >= 2 && (commonTopic / minTopic) >= 0.5;
    const hasVectors = Boolean(left.vector?.length && right.vector?.length && left.vector.length === right.vector.length);
    let matched = lexicalSibling;
    if (hasVectors) {
      const sem = cosine(left.vector, right.vector);
      matched = sem >= siblingThreshold || (sem >= Math.max(0.75, siblingThreshold - 0.09) && lexicalSibling);
    }
    siblingCache.set(pairKey, matched);
    return matched;
  }

  function sameCluster(node, other) {
    if (node.id === other.id) return false;
    if (disputeSides(node.id).some(side => side.id === other.id)
      || disputeSides(other.id).some(side => side.id === node.id)) return false;
    return sharesEpisodeCluster(node, other) || isSameEntitySemanticSibling(node, other);
  }

  return {
    preload(nodes) {
      if (!nodes?.length) return;
      episodeClustersFor(nodes);
      entityInfoFor(nodes);
    },
    clusterPressure(fresh, selected) {
      if (!selected.size || !fresh.length) return 1;
      const selectedNodes = [...selected.values()];
      const batch = [...selectedNodes, ...fresh];
      episodeClustersFor(batch);
      entityInfoFor(batch);
      let total = 0;
      for (const node of fresh) {
        let peers = 0;
        for (const other of selectedNodes) {
          if (sameCluster(node, other)) peers++;
        }
        total += clusterDecayMultiplier(peers);
      }
      return total / fresh.length;
    },
  };
}
