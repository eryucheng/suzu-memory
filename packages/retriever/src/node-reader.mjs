import { addCalendarDays, isCurrentDisputeAnchor, MEMORY_DISPUTE_PROVENANCE, memoryWorldsCompatible,
  sourceCalendarTimeKnown } from '@suzu-memory/core';
import { memoryKnownBy, memoryRecordedCalendarDate, memoryWithinCalendarWindow } from './temporal-ranking.mjs';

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
  world, cutoffDate, anchors, timeZone, calendarWindow }) {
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
  let calendarRegistered = false;
  const calendarWindows = new Map();
  const calendarCandidates = calendarWindow && calendarIds(calendarWindow);
  const laterReports = new Map();
  const reportSlots = database.prepare(`${sql} AND node.state_family='preference' AND node.representation_layer='reported'
    AND node.status IN ('active','disputed') AND node.subject_role=? AND node.subject_key=?
    AND node.canonical_key=? AND node.state_scope_key=?
    ORDER BY CASE WHEN json_extract(node.metadata_json, '$.sourceTimeKnown') = 0 THEN ''
      ELSE COALESCE(node.known_at, node.valid_from, node.recorded_at) END DESC, node.id`);
  const subsetSql = `SELECT node.id FROM json_each(?) candidate CROSS JOIN memory_nodes node
    INDEXED BY memory_nodes_id_agent ON node.id=candidate.value WHERE ${base}`;
  let subsetQuery;
  const specialSelection = calendarCandidates ? subsetSql : sql;
  const specialParameters = calendarCandidates ? [JSON.stringify([...calendarCandidates]), ...parameters] : parameters;
  const specialIds = calendarCandidates?.size === 0 ? [] : database.prepare(`${specialSelection} AND (
    json_extract(node.metadata_json, '$.memoryDisputeSide')=1
    OR (node.state_family='preference' AND node.representation_layer<>'reported'
      AND (json_type(node.metadata_json, '$.accumulatedPreference') IS NOT NULL
        OR json_type(node.metadata_json, '$.automaticPreferencePromotionHash') IS NOT NULL)))`)
    .all(...specialParameters).map(row => row.id);
  const excluded = specialIds.filter(id => {
    const node = getRaw(id);
    if (node.metadata?.memoryDisputeSide && !node.metadata.manuallyEdited && !disputes.get(id).length) return true;
    if (node.state_family === 'preference' && node.representation_layer !== 'reported'
      && (node.metadata?.accumulatedPreference || node.metadata?.automaticPreferencePromotionHash)) {
      const match = reportSlots.all(...parameters, node.subject_role, node.subject_key, node.canonical_key, node.state_scope_key)
        .find(({ id }) => {
          const report = getRaw(id);
          return !report.metadata?.memoryDisputeSide
            && (report.status === 'active' || isCurrentDisputeAnchor(report))
            && memoryWorldsCompatible(node, report, { allowRealSpaces: true });
        });
      if (match) {
        const report = getRaw(match.id);
        if (!calendarWindow || memoryRecordedCalendarDate(report, timeZone) <= calendarWindow.endDate) return true;
        laterReports.set(id, report);
      }
    }
    return false;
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
  function calendarIds(window) {
    const { startDate, endDate } = window;
    const key = startDate + '/' + endDate;
    if (!calendarWindows.has(key)) {
      if (!calendarRegistered) {
        database.function('memory_recall_in_window', { varargs: true }, (start, end, ...fields) => Number(
          memoryWithinCalendarWindow(calendarNode(...fields), { startDate: start, endDate: end }, timeZone)));
        calendarRegistered = true;
      }
      // Stored ISO offsets and the query time zone can be on opposite sides of the date line.
      const first = addCalendarDays(startDate, -2), after = addCalendarDays(endDate, 3);
      const trustedEventSql = "(json_extract(metadata_json, '$.sourceTimeKnown') IS NOT 0 OR json_extract(metadata_json, '$.explicitEventTime') = 1)";
      const knownSourceSql = "json_extract(metadata_json, '$.sourceTimeKnown') IS NOT 0";
      const rows = database.prepare(`
        WITH bounds(agent, first_date, last_date, first_stamp, after_stamp) AS (VALUES (?, ?, ?, ?, ?)),
        candidates AS (
          SELECT id FROM bounds CROSS JOIN memory_nodes WHERE agent_id=agent AND ${trustedEventSql}
            AND event_date BETWEEN first_date AND last_date
          UNION SELECT id FROM bounds CROSS JOIN memory_nodes WHERE agent_id=agent AND ${trustedEventSql}
            AND event_date IS NULL AND event_start>=first_stamp AND event_start<after_stamp
          UNION SELECT id FROM bounds CROSS JOIN memory_nodes WHERE agent_id=agent AND ${knownSourceSql}
            AND known_at>=first_stamp AND known_at<after_stamp
          UNION SELECT id FROM bounds CROSS JOIN memory_nodes WHERE agent_id=agent AND ${knownSourceSql}
            AND known_at IS NULL
            AND ((valid_from>=first_stamp AND valid_from<after_stamp) OR (recorded_at>=first_stamp AND recorded_at<after_stamp))
          UNION SELECT id FROM bounds CROSS JOIN memory_nodes WHERE agent_id=agent AND ${trustedEventSql}
            AND kind='episode' AND event_start<after_stamp AND event_end>=first_stamp
          UNION SELECT id FROM bounds CROSS JOIN memory_nodes WHERE agent_id=agent AND ${knownSourceSql}
            AND kind='utterance' AND event_date IS NOT NULL AND event_start>=first_stamp AND event_start<after_stamp
          UNION SELECT id FROM bounds CROSS JOIN memory_nodes WHERE agent_id=agent AND ${knownSourceSql}
            AND kind='utterance' AND event_date IS NULL AND event_start IS NULL AND recorded_at>=first_stamp AND recorded_at<after_stamp
          UNION SELECT id FROM bounds CROSS JOIN memory_nodes WHERE agent_id=agent AND ${trustedEventSql}
            AND event_date IS NULL AND event_start IS NULL
            AND json_extract(metadata_json, '$.eventTimeRange.startDate')<=last_date
            AND json_extract(metadata_json, '$.eventTimeRange.endDate')>=first_date
          UNION SELECT id FROM bounds CROSS JOIN memory_nodes WHERE agent_id=agent AND ${trustedEventSql}
            AND json_extract(metadata_json, '$.expectedDate') BETWEEN first_date AND last_date
          UNION SELECT id FROM bounds CROSS JOIN memory_nodes WHERE agent_id=agent AND ${trustedEventSql}
            AND json_extract(metadata_json, '$.expectedStart')>=first_stamp AND json_extract(metadata_json, '$.expectedStart')<after_stamp
          UNION SELECT id FROM bounds CROSS JOIN memory_nodes WHERE agent_id=agent AND ${trustedEventSql}
            AND json_extract(metadata_json, '$.expectedTimeRange.startDate')<=last_date
            AND json_extract(metadata_json, '$.expectedTimeRange.endDate')>=first_date
          UNION SELECT id FROM bounds CROSS JOIN memory_nodes WHERE agent_id=agent AND state_family='goal'
            AND event_date IS NULL AND event_start IS NULL AND COALESCE(json_extract(metadata_json, '$.reportedStateDraft.goalClaim.deadlineDate'),
              json_extract(metadata_json, '$.goalClaim.deadlineDate')) BETWEEN first_date AND last_date
        )
        SELECT node.id FROM candidates CROSS JOIN memory_nodes node ON node.id=candidates.id CROSS JOIN bounds WHERE ${base}
          AND memory_recall_in_window(first_date, last_date, ${dateColumns})
      `).all(agentId, startDate, endDate, first, after, ...parameters);
      calendarWindows.set(key, new Set(rows.map(row => row.id)));
    }
    return calendarWindows.get(key);
  }
  function selection({ ids, window } = {}) {
    const filters = [], args = [...eligibleParameters];
    const calendar = window && calendarIds(window);
    const match = ids && calendar ? new Set([...ids].filter(id => calendar.has(id))) : ids ? new Set(ids) : calendar;
    if (match) { filters.push('node.id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify([...match])); }
    const where = [eligibleWhere, ...filters].join(' AND ');
    const select = `${selectIds} WHERE ${where}`;
    let count;
    // Share only base visibility between selections. Person and calendar
    // mismatches must not become cached denials on another route.
    const visibility = {
      where: base, parameters,
      missing: ids => [...new Set(ids)].filter(id =>
        (!match || match.has(id)) && !hidden.has(id) && !rawVisibility.has(id)),
      record(id, allowed) { rawVisibility.set(id, allowed); },
    };
    return { where, parameters: args, visibility,
      prefetch(ids) {
        const missing = visibility.missing(ids);
        for (let i = 0; i < missing.length; i += 256) {
          subsetQuery ??= database.prepare(subsetSql);
          const batch = missing.slice(i, i + 256);
          const rows = subsetQuery.all(JSON.stringify(batch), ...parameters);
          for (const id of batch) rawVisibility.set(id, false);
          for (const { id } of rows) rawVisibility.set(id, true);
        }
      },
      has(id) {
        return (!match || match.has(id)) && has(id);
      },
      get size() { return count ??= database.prepare(`SELECT COUNT(*) AS total FROM (${select})`).get(...args).total; },
      ids: subset => database.prepare(subset ? `${select} AND node.id IN (SELECT value FROM json_each(?))` : select)
        .all(...args, ...(subset ? [JSON.stringify(subset)] : [])).map(row => row.id),
    };
  }
  return { selection, nodeById, disputes, laterReports, load(scope, ids) {
    const idsInScope = scope.ids(ids);
    for (const id of idsInScope) rawVisibility.set(id, true);
    reader.load(idsInScope.filter(id => !pending.has(id)));
    const statusOrder = node => pending.has(node.id) ? 2 : node.status === 'active' ? 0 : 1;
    const knownRecorded = node => (sourceCalendarTimeKnown(node) ? String(node.recorded_at || '') : '');
    return idsInScope.map(id => nodeById.get(id)).sort((a, b) => statusOrder(a) - statusOrder(b)
      || knownRecorded(b).localeCompare(knownRecorded(a))
      || a.id.localeCompare(b.id));
  } };
}
