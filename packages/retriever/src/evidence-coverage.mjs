import { BIG_NEURON_KINDS, reportedStateEvidenceAvailable } from '@suzu-memory/core';

export function createEvidenceCoverage(database, agentId, eligibleMemoryIds, allowsSource, options) {
  const depthLimit = Math.max(1, Math.trunc(Number(options.maximumChainDepth) || 3));
  const children = new Map(), direct = new Map(), resolved = new Map();
  const supportedBy = new Map(), sourceTurnKeys = new Map(), resolvedTurnKeys = new Map();
  const stats = { queries: 0, edgeRows: 0, sourceRows: 0 };
  let read, readTurnLinks, readDirectOnly, readSourceTurns;
  function load(ids, withChildren) {
    const sourceIds = ids.filter(id => !direct.has(id));
    const edgeIds = withChildren ? ids.filter(id => !children.has(id)) : [];
    if (!sourceIds.length && !edgeIds.length) return;
    read ||= database.prepare(`
      SELECT memory_id AS parent, source_id AS target, 0 AS is_edge FROM memory_sources link
        WHERE memory_id IN (SELECT value FROM json_each(?)) AND ${reportedStateEvidenceAvailable('link')}
      UNION ALL
      SELECT from_memory_id, to_memory_id, 1 FROM memory_edges edge INDEXED BY memory_edges_from
        WHERE agent_id = ? AND from_memory_id IN (SELECT value FROM json_each(?)) AND relation = 'supported_by'
          AND ${reportedStateEvidenceAvailable('edge')}
      UNION ALL
      SELECT to_memory_id, from_memory_id, 1 FROM memory_edges INDEXED BY memory_edges_to
        WHERE agent_id = ? AND to_memory_id IN (SELECT value FROM json_each(?)) AND relation IN ('supports_topic', 'part_of_episode')
    `);
    const edges = JSON.stringify(edgeIds);
    const rows = read.all(JSON.stringify(sourceIds), agentId, edges, agentId, edges);
    stats.queries++;
    for (const id of sourceIds) direct.set(id, new Set());
    for (const id of edgeIds) children.set(id, new Set());
    for (const row of rows) {
      if (!row.is_edge) {
        stats.sourceRows++;
        if (!allowsSource || allowsSource(row.parent, row.target)) direct.get(row.parent).add(row.target);
      } else {
        stats.edgeRows++;
        if (eligibleMemoryIds.has(row.target)) children.get(row.parent).add(row.target);
      }
    }
  }
  function loadTurnLinks(ids) {
    const sourceIds = ids.filter(id => !direct.has(id));
    const edgeIds = ids.filter(id => !supportedBy.has(id));
    if (!sourceIds.length && !edgeIds.length) return;
    readTurnLinks ||= database.prepare(`
      SELECT memory_id AS parent, source_id AS target, 0 AS is_edge FROM memory_sources link
        WHERE memory_id IN (SELECT value FROM json_each(?)) AND ${reportedStateEvidenceAvailable('link')}
      UNION ALL
      SELECT from_memory_id, to_memory_id, 1 FROM memory_edges edge INDEXED BY memory_edges_from
        WHERE agent_id = ? AND from_memory_id IN (SELECT value FROM json_each(?)) AND relation = 'supported_by'
          AND ${reportedStateEvidenceAvailable('edge')}
    `);
    const rows = readTurnLinks.all(JSON.stringify(sourceIds), agentId, JSON.stringify(edgeIds));
    stats.queries++;
    for (const id of sourceIds) direct.set(id, new Set());
    for (const id of edgeIds) supportedBy.set(id, new Set());
    for (const row of rows) {
      if (!row.is_edge) {
        stats.sourceRows++;
        if (!allowsSource || allowsSource(row.parent, row.target)) direct.get(row.parent).add(row.target);
      } else {
        stats.edgeRows++;
        if (eligibleMemoryIds.has(row.target)) supportedBy.get(row.parent).add(row.target);
      }
    }
  }
  function loadDirectOnly(ids) {
    const sourceIds = ids.filter(id => !direct.has(id));
    if (!sourceIds.length) return;
    readDirectOnly ||= database.prepare(`
      SELECT memory_id AS parent, source_id AS target FROM memory_sources link
        WHERE memory_id IN (SELECT value FROM json_each(?)) AND ${reportedStateEvidenceAvailable('link')}
    `);
    const rows = readDirectOnly.all(JSON.stringify(sourceIds));
    stats.queries++;
    for (const id of sourceIds) direct.set(id, new Set());
    for (const row of rows) {
      stats.sourceRows++;
      if (!allowsSource || allowsSource(row.parent, row.target)) direct.get(row.parent).add(row.target);
    }
  }
  function loadSourceTurns(sourceIds) {
    const missing = sourceIds.filter(id => !sourceTurnKeys.has(id));
    if (!missing.length) return;
    readSourceTurns ||= database.prepare(`
      SELECT id,
        COALESCE(
          NULLIF(TRIM(json_extract(metadata_json, '$.eventMetadata.memoryWindow.unitId')), ''),
          CASE
            WHEN NULLIF(TRIM(json_extract(metadata_json, '$.eventMetadata.host.turnId')), '') IS NOT NULL
            THEN 'host:' || COALESCE(TRIM(json_extract(metadata_json, '$.eventMetadata.host.id')), '')
              || ':' || COALESCE(TRIM(json_extract(metadata_json, '$.eventMetadata.host.sessionId')), '')
              || ':' || TRIM(json_extract(metadata_json, '$.eventMetadata.host.turnId'))
            ELSE NULL
          END,
          NULLIF(TRIM(json_extract(metadata_json, '$.memoryWindow.unitId')), ''),
          NULLIF(TRIM(json_extract(metadata_json, '$.turnId')), '')
        ) AS turn_key
      FROM source_records
      WHERE agent_id = ? AND id IN (SELECT value FROM json_each(?))
    `);
    for (const id of missing) sourceTurnKeys.set(id, 'source:' + id);
    for (const row of readSourceTurns.all(agentId, JSON.stringify(missing))) {
      if (row.turn_key) sourceTurnKeys.set(row.id, 'turn:' + row.turn_key);
    }
  }
  return { stats, direct, resolved,
    sourcesFor(ids) {
      const pending = [...new Set(ids)].filter(id => eligibleMemoryIds.has(id) && !resolved.has(id))
        .map(id => ({ id, frontier: [id], seen: new Set([id]), sources: new Set() }));
      // Resolve each root to the same depth, independent of other candidates
      // or cache warm-up order. Shared rows are read only once per selection.
      for (let depth = 0; depth <= depthLimit && pending.some(item => item.frontier.length); depth++) {
        const frontier = [...new Set(pending.flatMap(item => item.frontier))];
        load(frontier, depth < depthLimit);
        for (const item of pending) {
          const next = [];
          for (const id of item.frontier) {
            for (const source of direct.get(id)) item.sources.add(source);
            if (depth === depthLimit) continue;
            for (const child of children.get(id)) {
              if (item.seen.has(child)) continue;
              item.seen.add(child);
              next.push(child);
            }
          }
          item.frontier = next;
        }
      }
      for (const item of pending) resolved.set(item.id, item.sources);
      return ids.map(id => resolved.get(id) || new Set());
    },
    turnKeysFor(nodes) {
      const pending = [];
      const seen = new Set();
      for (const node of nodes) {
        if (!node || !eligibleMemoryIds.has(node.id) || BIG_NEURON_KINDS.includes(node.kind)) continue;
        if (resolvedTurnKeys.has(node.id) || seen.has(node.id)) continue;
        seen.add(node.id);
        pending.push(node);
      }
      if (pending.length) {
        loadTurnLinks(pending.map(node => node.id));
        const hopIds = [...new Set(pending.flatMap(node => [...(supportedBy.get(node.id) || [])]))];
        if (hopIds.length) loadDirectOnly(hopIds);
        const allSources = new Set();
        const nodeSources = new Map();
        for (const node of pending) {
          const sources = new Set(direct.get(node.id) || []);
          for (const child of supportedBy.get(node.id) || []) {
            for (const source of direct.get(child) || []) sources.add(source);
          }
          nodeSources.set(node.id, sources);
          for (const source of sources) allSources.add(source);
        }
        if (allSources.size) loadSourceTurns([...allSources]);
        for (const node of pending) {
          const keys = new Set();
          for (const source of nodeSources.get(node.id)) keys.add(sourceTurnKeys.get(source));
          if (!keys.size) {
            const evidence = node.metadata?.stateEvidence || node.metadata?.preferenceEvidence;
            if (evidence?.memoryId) keys.add('utterance:' + evidence.memoryId);
            else if (node.kind === 'utterance') keys.add('utterance:' + node.id);
          }
          resolvedTurnKeys.set(node.id, keys);
        }
      }
      return nodes.map(node => (node && !BIG_NEURON_KINDS.includes(node.kind)
        ? resolvedTurnKeys.get(node.id) : null) || new Set());
    },
  };
}
