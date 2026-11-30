import { isCurrentDisputeAnchor, MEMORY_DISPUTE_PROVENANCE, memoryWorldsCompatible } from '@suzu-memory/core';
import { memoryKnownBy, memoryWithinCalendarWindow } from './temporal-ranking.mjs';

const parse = value => { try { return JSON.parse(value); } catch { return {}; } };
const ELIGIBILITY_FIELDS = new Set(['id', 'agent_id', 'status', 'kind', 'layer', 'subject_role', 'subject_key',
  'state_family', 'canonical_key', 'state_phase', 'temporal_state', 'reality', 'world_id', 'world_frame',
  'known_at', 'recorded_at', 'event_date', 'event_start', 'event_end', 'valid_from', 'valid_to', 'importance', 'confidence',
  'representation_layer', 'state_scope_key', 'evidence_mode', 'metadata_json']);

/** Load metadata by ID, then hydrate the bodies a route actually uses. */
export function createNodeReader(database, agentId, options = {}) {
  const deferred = options.deferNodeBodies !== false && options.sqlPrefilter !== false;
  const allColumns = deferred ? database.prepare('PRAGMA table_info(memory_nodes)').all().map(row => row.name) : null;
  const columns = allColumns?.filter(name => ELIGIBILITY_FIELDS.has(name));
  const nodes = new Map();
  const bodies = new Map();
  const stats = { deferred, metadataRows: 0, bodyRows: 0, bodyQueries: 0 };
  const bodyQuery = deferred ? database.prepare('SELECT * FROM memory_nodes WHERE agent_id=? AND id=?') : null;
  function store(row) {
    bodies.set(row.id, row);
    const node = nodes.get(row.id);
    if (node) for (const [key, value] of Object.entries(row)) Object.defineProperty(node, key, {
      value, enumerable: true, writable: true, configurable: true,
    });
  }
  function body(id) {
    if (!bodies.has(id)) {
      const row = bodyQuery.get(agentId, id);
      stats.bodyQueries++; stats.bodyRows += row ? 1 : 0;
      if (row) store(row);
      else bodies.set(id, { title: '', content: '' });
    }
    return bodies.get(id);
  }
  const lazyPrototype = Object.create(null);
  for (const field of allColumns || []) if (!ELIGIBILITY_FIELDS.has(field)) Object.defineProperty(lazyPrototype, field, {
    get() { return body(this.id)[field]; },
  });
  const fields = columns ? columns.join(',') : '*';
  const read = database.prepare(`SELECT ${fields} FROM memory_nodes WHERE agent_id=?
    AND id IN (SELECT value FROM json_each(?))`);
  function load(ids) {
    const unique = [...new Set(ids)];
    const missing = unique.filter(id => !nodes.has(id));
    if (missing.length) {
      for (const id of missing) nodes.set(id, null);
      for (const row of read.all(agentId, JSON.stringify(missing))) {
        stats.metadataRows++;
        if (!deferred) stats.bodyRows++;
        row.confidence = Number(row.confidence); row.importance = Number(row.importance);
        row.metadata = parse(row.metadata_json);
        if (deferred) Object.setPrototypeOf(row, lazyPrototype);
        nodes.set(row.id, row);
      }
    }
    return unique.map(id => nodes.get(id)).filter(Boolean);
  }
  return { stats, load,
    get: id => nodes.has(id) ? nodes.get(id) : load([id])[0],
    hydrate(candidates) {
      if (!deferred) return;
      const ids = [...new Set(candidates.map(node => node.id))].filter(id => nodes.has(id) && !bodies.has(id));
      if (!ids.length) return;
      const rows = database.prepare(`SELECT * FROM memory_nodes WHERE agent_id=?
        AND id IN (SELECT value FROM json_each(?))`).all(agentId, JSON.stringify(ids));
      stats.bodyQueries++; stats.bodyRows += rows.length;
      for (const row of rows) store(row);
    },
  };
}

const dateColumns = 'node.kind, node.state_family, node.event_date, node.event_start, node.event_end, node.known_at, node.valid_from, node.recorded_at, node.metadata_json';
function calendarNode(kind, state_family, event_date, event_start, event_end, known_at, valid_from, recorded_at, metadata) {
  return { kind, state_family, event_date, event_start, event_end, known_at, valid_from, recorded_at, metadata: parse(metadata) };
}

export function createRecallEligibility(database, agentId, { reader, provisional, unavailable, sourceView,
  world, cutoffDate, anchors, timeZone }) {
  const pending = new Map(provisional.map(node => [node.id, node]));
  const conditions = [`node.agent_id=?`, `(node.status IN ('active','superseded','disputed')
    OR node.id IN (SELECT value FROM json_each(?)))`];
  const parameters = [agentId, JSON.stringify([...pending.keys()])];
  if (!world.allowCrossWorld) {
    for (const [column, value] of [['reality', world.reality], ['world_id', world.id], ['world_frame', world.frame]]) {
      if (!value) continue;
      conditions.push(`node.${column}=?`);
      parameters.push(value);
    }
  }
  if (sourceView) {
    conditions.push(`node.id IN (SELECT value FROM json_each(?))
      AND json_extract(node.metadata_json, '$.eventSourceErased') IS NOT 1`);
    parameters.push(JSON.stringify([...sourceView.memoryIds]));
  }
  if (unavailable.size) {
    conditions.push('node.id NOT IN (SELECT value FROM json_each(?))');
    parameters.push(JSON.stringify([...unavailable]));
  }
  if (cutoffDate) {
    database.function('memory_recall_known', { varargs: true }, (...fields) => Number(memoryKnownBy(calendarNode(...fields), cutoffDate, timeZone)));
    conditions.push(`(node.id IN (SELECT value FROM json_each(?)) OR memory_recall_known(${dateColumns}))`);
    parameters.push(JSON.stringify(anchors));
  }
  const selectIds = 'SELECT node.id FROM memory_nodes node';
  const base = conditions.join(' AND ');
  const sql = `${selectIds} WHERE ${base}`;
  const rawQuery = database.prepare(`${sql} AND node.id=?`);
  const rawVisibility = new Map();
  const rawAllows = id => {
    if (!rawVisibility.has(id)) rawVisibility.set(id, Boolean(rawQuery.get(...parameters, id)));
    return rawVisibility.get(id);
  };
  const neighborIds = new Map();
  const readDisputes = database.prepare(`SELECT from_memory_id, to_memory_id FROM memory_edges
    WHERE agent_id=? AND relation='contradicts' AND provenance=? AND weight>0
      AND (from_memory_id=? OR to_memory_id=?) ORDER BY rowid`);
  const disputes = { get(id) {
    if (!neighborIds.has(id)) {
      const sides = rawAllows(id) ? readDisputes.all(agentId, MEMORY_DISPUTE_PROVENANCE, id, id)
        .map(edge => edge.from_memory_id === id ? edge.to_memory_id : edge.from_memory_id).filter(rawAllows) : [];
      neighborIds.set(id, sides);
    }
    return neighborIds.get(id);
  } };
  const getRaw = id => pending.get(id) || reader.get(id);
  const reportSlots = database.prepare(`${sql} AND node.state_family='preference' AND node.representation_layer='reported'
    AND node.status IN ('active','disputed') AND node.subject_role=? AND node.subject_key=?
    AND node.canonical_key=? AND node.state_scope_key=?`);
  const specialIds = database.prepare(`${sql} AND (
    json_extract(node.metadata_json, '$.memoryDisputeSide')=1
    OR (node.state_family='preference' AND node.representation_layer<>'reported'
      AND (json_type(node.metadata_json, '$.accumulatedPreference') IS NOT NULL
        OR json_type(node.metadata_json, '$.automaticPreferencePromotionHash') IS NOT NULL)))`).all(...parameters).map(row => row.id);
  const excluded = specialIds.filter(id => {
    const node = getRaw(id);
    if (node.state_family === 'preference' && node.representation_layer !== 'reported'
      && (node.metadata?.accumulatedPreference || node.metadata?.automaticPreferencePromotionHash)) {
      const reports = reportSlots.all(...parameters, node.subject_role, node.subject_key, node.canonical_key, node.state_scope_key);
      if (reports.some(({ id }) => {
        const report = getRaw(id);
        return !report.metadata?.memoryDisputeSide && (report.status === 'active' || isCurrentDisputeAnchor(report))
          && memoryWorldsCompatible(node, report, { allowRealSpaces: true });
      })) return true;
    }
    return node.metadata?.memoryDisputeSide && !node.metadata.manuallyEdited && !disputes.get(id).length;
  });
  const eligibleWhere = excluded.length ? `${base} AND node.id NOT IN (SELECT value FROM json_each(?))` : base;
  const eligibleParameters = excluded.length ? [...parameters, JSON.stringify(excluded)] : parameters;
  const hidden = new Set(excluded), visibleNodes = new Map();
  const has = id => !hidden.has(id) && rawAllows(id);
  const nodeById = { get(id) {
    if (!has(id)) return undefined;
    if (!visibleNodes.has(id)) {
      const node = getRaw(id);
      if (isCurrentDisputeAnchor(node) && !disputes.get(id).length) {
        const { memoryDisputeBase, ...metadata } = node.metadata;
        visibleNodes.set(id, new Proxy(node, { get(target, key) {
          if (key === 'status') return 'active';
          if (key === 'metadata') return metadata;
          if (key === 'metadata_json') return JSON.stringify(metadata);
          return target[key];
        } }));
      } else visibleNodes.set(id, node);
    }
    return visibleNodes.get(id);
  } };
  let calendarRegistered = false;
  function selection({ ids, window } = {}) {
    const filters = [], args = [...eligibleParameters];
    if (ids) { filters.push('node.id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify([...ids])); }
    if (window) {
      if (!calendarRegistered) {
        database.function('memory_recall_in_window', { varargs: true }, (startDate, endDate, ...fields) => Number(
          memoryWithinCalendarWindow(calendarNode(...fields), { startDate, endDate }, timeZone)));
        calendarRegistered = true;
      }
      filters.push(`memory_recall_in_window(?, ?, ${dateColumns})`);
      args.push(window.startDate, window.endDate);
    }
    const where = [eligibleWhere, ...filters].join(' AND ');
    const select = `${selectIds} WHERE ${where}`;
    const match = ids && new Set(ids);
    const byId = window && database.prepare(`${select} AND node.id=?`);
    const calendarIds = new Map();
    let count;
    return { where, parameters: args,
      has(id) {
        if (!has(id) || match && !match.has(id)) return false;
        if (!window) return true;
        if (!calendarIds.has(id)) calendarIds.set(id, Boolean(byId.get(...args, id)));
        return calendarIds.get(id);
      },
      get size() { return count ??= database.prepare(`SELECT COUNT(*) AS total FROM (${select})`).get(...args).total; },
      ids: subset => database.prepare(subset ? `${select} AND node.id IN (SELECT value FROM json_each(?))` : select)
        .all(...args, ...(subset ? [JSON.stringify(subset)] : [])).map(row => row.id),
    };
  }
  return { selection, nodeById, disputes, load(scope, ids) {
    const idsInScope = scope.ids(ids);
    for (const id of idsInScope) rawVisibility.set(id, true);
    reader.load(idsInScope.filter(id => !pending.has(id)));
    const statusOrder = node => pending.has(node.id) ? 2 : node.status === 'active' ? 0 : 1;
    return idsInScope.map(id => nodeById.get(id)).sort((a, b) => statusOrder(a) - statusOrder(b)
      || b.recorded_at.localeCompare(a.recorded_at) || a.id.localeCompare(b.id));
  } };
}
