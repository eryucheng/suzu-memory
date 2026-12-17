import {
  normalizedSearchDocument,
  removeSearchRows,
  buildMemorySearchDocument,
  withSearchTransaction,
} from './search-index.mjs';
import { STRUCTURE_ASSOCIATION_PROVENANCE } from './association-graph.mjs';
import { MEMORY_DISPUTE_PROVENANCE } from './memory-dispute-predicates.mjs';
import { projectIndexedParticipantText } from './person-storage.mjs';
import {
  clean,
  bounded,
  normalizeNode,
  normalizeEdge,
} from './repository-shared.mjs';

export const searchIndexMethods = {
  syncSearch(memoryId) {
    // SAVEPOINT also nests inside a transaction opened directly by a host.
    return withSearchTransaction(this.database, () => {
      this.syncSearchEntry(memoryId);
      this.queuePersonProjection({ searchId: memoryId });
    });
  },

  syncSearchEntry(memoryId) {
    const memory = this.getMemory(memoryId);
    if (!memory) return;
    if (memory.status === 'deleted' || memory.metadata?.stateAnalysisDraft === true) {
      removeSearchRows(this.database, memoryId);
      return;
    }
    const retrievalContext = this.getCurrentMemoryRetrievalContext(memoryId);
    const conceptLabels = this.listMemoryConceptLabels({ agentId: memory.agent_id, memoryIds: [memory.id] }).get(memory.id);
    const participantText = projectIndexedParticipantText(this, memory);
    const document = buildMemorySearchDocument(participantText ? { ...memory, ...participantText } : memory, { conceptLabels });
    const indexedContent = [
      document.content,
      retrievalContext?.context_text,
      ...(retrievalContext?.queryTerms || []),
    ].map(clean).filter(Boolean).join("\n");
    const lexicalText = normalizedSearchDocument(`${document.title}\n${document.content}`);
    const indexedRows = Boolean(this.database.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_fts_rows'").get());
    if (indexedRows) {
      const current = this.database.prepare(`SELECT fts.rowid, fts.memory_id, fts.agent_id, fts.title, fts.content, search.lexical_text
        FROM memory_fts_rows search LEFT JOIN memory_fts fts ON fts.rowid=search.fts_rowid
        WHERE search.memory_id=? LIMIT 2`).all(memory.id);
      if (current.length === 1 && current[0].memory_id === memory.id && current[0].agent_id === memory.agent_id
        && current[0].title === document.title && current[0].content === indexedContent) {
        if (current[0].lexical_text !== lexicalText) this.database.prepare('UPDATE memory_fts_rows SET lexical_text=? WHERE fts_rowid=?')
          .run(lexicalText, current[0].rowid);
        return;
      }
    }
    removeSearchRows(this.database, memoryId);
    const inserted = this.database.prepare(`
      INSERT INTO memory_fts (memory_id, agent_id, title, content)
      VALUES (?, ?, ?, ?)
    `).run(memory.id, memory.agent_id, document.title, indexedContent);
    if (indexedRows) {
      this.database.prepare(`INSERT INTO memory_fts_rows(fts_rowid,memory_id,agent_id,lexical_text) VALUES(?,?,?,?)`)
        .run(inserted.lastInsertRowid, memory.id, memory.agent_id, lexicalText);
    }
  },

  searchShortLexical(agentId, terms, { eligibleMemoryIds = null, eligibleSelection = null,
    limit = 20, worldId = '', worldFrame = '', idsOnly = false } = {}) {
    const texts = [...new Set(terms.map(normalizedSearchDocument).filter(Boolean))];
    if (!texts.length || !this.database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts_rows'").get()) return [];
    const scope = eligibleSelection ? `AND (${eligibleSelection.where})`
      : eligibleMemoryIds === null ? "AND node.status IN ('active','superseded','disputed')"
        : 'AND node.id IN (SELECT value FROM json_each(?))';
    const frequency = idsOnly ? '' : 'COUNT(*) OVER (PARTITION BY hits.term) AS documentFrequency,';
    const bodyRank = idsOnly ? '' : '(instr(memory_search_text(node.content), hits.term) > 0) DESC,';
    const rows = this.database.prepare(`WITH documents AS ${idsOnly ? '' : 'MATERIALIZED'} (
        SELECT node.id, search.lexical_text
        FROM memory_fts_rows search JOIN memory_nodes node ON node.id = search.memory_id
        WHERE search.agent_id = ? ${scope}
          ${worldId ? 'AND node.world_id = ?' : ''} ${worldFrame ? 'AND node.world_frame = ?' : ''}
      ), hits AS MATERIALIZED (
        SELECT docs.id, term.value AS term FROM documents docs CROSS JOIN json_each(?) term
        WHERE instr(docs.lexical_text, term.value) > 0
      ), ranked AS (
        SELECT hits.id, hits.term, ${frequency}
          ROW_NUMBER() OVER (PARTITION BY hits.term ORDER BY (instr(memory_search_text(node.title), hits.term) > 0) DESC,
            ${bodyRank} node.importance DESC,
            CASE WHEN COALESCE(json_extract(node.metadata_json, '$.sourceTimeKnown'), 1) = 0 THEN '' ELSE node.recorded_at END DESC,
            node.id) AS rank
        FROM hits JOIN memory_nodes node ON node.id = hits.id
      ) SELECT ${idsOnly ? 'id' : '*, (SELECT COUNT(*) FROM documents) AS documentCount'}
      FROM ranked WHERE rank <= ? ORDER BY term, rank`)
      .all(clean(agentId), ...(eligibleSelection?.parameters ?? (eligibleMemoryIds === null ? [] : [JSON.stringify([...eligibleMemoryIds])])),
        ...(worldId ? [worldId] : []), ...(worldFrame ? [worldFrame] : []), JSON.stringify(texts),
        Math.max(1, Math.min(100, Math.trunc(Number(limit) || 20))));
    return idsOnly ? rows.map(row => row.id) : rows;
  },

  search(agentId, query, {
    limit = 10,
    includeArchived = false,
    kinds = [],
    layers = [],
    worldId = "",
    worldFrame = "",
    eligibleMemoryIds = null,
    eligibleSelection = null,
    acceptMatch = null,
    indexedOnly = false,
    idsOnly = false,
    rankOnly = false,
  } = {}) {
    const text = clean(query);
    if (!text) return [];
    const maximum = Math.min(100, Math.max(1, Math.trunc(limit)));
    const statusClause = includeArchived
      ? "node.status <> 'deleted'"
      : "node.status = 'active'";
    const normalizedKinds = [...new Set(kinds.map(clean).filter(Boolean))];
    const normalizedLayers = [...new Set(layers.map(clean).filter(Boolean))];
    const normalizedWorldId = clean(worldId);
    const normalizedWorldFrame = clean(worldFrame);
    const eligibleClause = eligibleSelection ? `AND (${eligibleSelection.where})` : eligibleMemoryIds === null
      ? "" : "AND node.id IN (SELECT value FROM json_each(?))";
    const kindClause = normalizedKinds.length
      ? `AND node.kind IN (${normalizedKinds.map(() => "?").join(", ")})`
      : "";
    const layerClause = normalizedLayers.length
      ? `AND node.layer IN (${normalizedLayers.map(() => "?").join(", ")})`
      : "";
    const worldIdClause = normalizedWorldId ? "AND node.world_id = ?" : "";
    const worldFrameClause = normalizedWorldFrame ? "AND node.world_frame = ?" : "";
    const filters = [
      ...(eligibleSelection?.parameters ?? (eligibleMemoryIds === null ? [] : [JSON.stringify([...eligibleMemoryIds])])),
      ...(normalizedWorldId ? [normalizedWorldId] : []),
      ...(normalizedWorldFrame ? [normalizedWorldFrame] : []),
      ...normalizedKinds,
      ...normalizedLayers,
    ];
    // The limit counts accepted matches. Iterate the indexed result prefix
    // so rejected word fragments cannot spend another memory's result slot.
    const readMatches = (statement, parameters) => {
      const matches = [];
      let readAny = false;
      function* rows(database) {
        if (typeof statement.iterate === 'function') return yield* statement.iterate(...parameters);
        if (!acceptMatch) return yield* statement.all(...parameters);
        // Node 22.5–22.12 has no statement iterator; keep its reads paged.
        const page = database.prepare(`${statement.sourceSQL} LIMIT ? OFFSET ?`);
        database.exec('SAVEPOINT memory_search_read');
        try {
          for (let offset = 0;; offset += maximum) {
            const batch = page.all(...parameters, maximum, offset);
            yield* batch;
            if (batch.length < maximum) break;
          }
        } finally { database.exec('RELEASE memory_search_read'); }
      }
      for (const raw of rows(this.database)) {
        readAny = true;
        const { search_document: document, ...row } = raw;
        const memory = rankOnly ? row : !idsOnly || acceptMatch ? normalizeNode(row) : null;
        if (acceptMatch && !acceptMatch(memory, document)) continue;
        matches.push(idsOnly ? row.id : memory);
        if (matches.length >= maximum) break;
      }
      return { matches, readAny };
    };
    const limitClause = acceptMatch ? "" : "LIMIT ?";
    const limitParameters = acceptMatch ? [] : [maximum];
    const fts = Boolean(this.database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts'").get());
    const columns = document => rankOnly ? `node.id, node.status, ${document}.title || char(10) || ${document}.content AS search_document` : !idsOnly || acceptMatch
      ? `node.*, ${document}.title || char(10) || ${document}.content AS search_document` : 'node.id';
    if (fts) try {
      const { matches, readAny } = readMatches(this.database.prepare(`
        SELECT ${columns('memory_fts')}, bm25(memory_fts) AS search_rank
        FROM memory_fts
        JOIN memory_nodes AS node ON node.id = memory_fts.memory_id
        WHERE memory_fts MATCH ?
          AND memory_fts.agent_id = ?
          AND ${statusClause}
          ${eligibleClause}
          ${worldIdClause}
          ${worldFrameClause}
          ${kindClause}
          ${layerClause}
        ORDER BY search_rank ASC, node.importance DESC, node.id ASC
        ${limitClause}
      `), [`"${text.replaceAll('"', '""')}"`, agentId, ...filters, ...limitParameters]);
      if (readAny) return matches;
    } catch (error) {
      if (error.code !== 'ERR_SQLITE_ERROR') throw error;
      // Short queries and builds without the preferred tokenizer use LIKE below.
    }
    if (indexedOnly) return [];
    const pattern = `%${text.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
    const document = fts ? 'fts_row' : 'node';
    return readMatches(this.database.prepare(`
      SELECT ${columns(document)}, 0 AS search_rank
      FROM memory_nodes AS node
      ${fts ? 'JOIN memory_fts AS fts_row ON fts_row.memory_id = node.id' : ''}
        WHERE node.agent_id = ?
          AND ${statusClause}
          ${eligibleClause}
          ${worldIdClause}
          ${worldFrameClause}
          ${kindClause}
        ${layerClause}
        AND (${document}.title LIKE ? ESCAPE '\\' OR ${document}.content LIKE ? ESCAPE '\\')
      ORDER BY node.importance DESC,
        CASE WHEN COALESCE(json_extract(node.metadata_json, '$.sourceTimeKnown'), 1) = 0 THEN '' ELSE node.recorded_at END DESC,
        node.id ASC
      ${limitClause}
    `), [agentId, ...filters, pattern, pattern, ...limitParameters]).matches;
  },

  expand(agentId, seedIds, {
    maxDepth = 2,
    maxNodes = 30,
    minimumWeight = 0,
    relations = [],
    excludeProvenance = '',
    traversal = "both",
    includeDeleted = false,
    worldId = "",
    worldFrame = "",
    allowedMemoryIds = null,
  } = {}) {
    const requestedSeeds = [...new Set(seedIds.map(clean).filter(Boolean))];
    const normalizedWorldId = clean(worldId);
    const normalizedWorldFrame = clean(worldFrame);
    const nodeStatus = this.database.prepare(`
      SELECT status, world_id, world_frame FROM memory_nodes WHERE agent_id = ? AND id = ?
    `);
    const nodeAllowed = (id) => {
      if (allowedMemoryIds && !allowedMemoryIds.has(id)) return false;
      const row = nodeStatus.get(agentId, id);
      return Boolean(
        row
        && (includeDeleted || row.status !== "deleted")
        && (!normalizedWorldId || row.world_id === normalizedWorldId)
        && (!normalizedWorldFrame || row.world_frame === normalizedWorldFrame),
      );
    };
    const seeds = requestedSeeds.filter(nodeAllowed);
    const depthLimit = Math.min(8, Math.max(0, Math.trunc(maxDepth)));
    const nodeLimit = maxNodes === Infinity ? Infinity : Math.min(500, Math.max(seeds.length, Math.trunc(maxNodes)));
    const relationSet = new Set(relations.map(clean).filter(Boolean));
    const visited = new Map(seeds.map((id) => [id, 0]));
    const queue = [...seeds];
    const traversedEdges = [];

    const outgoing = this.database.prepare(`
      SELECT * FROM memory_edges
      WHERE agent_id = ? AND from_memory_id = ? AND weight >= ?
      ORDER BY weight DESC, updated_at DESC
    `);
    const incoming = this.database.prepare(`
      SELECT * FROM memory_edges
      WHERE agent_id = ? AND to_memory_id = ? AND weight >= ?
      ORDER BY weight DESC, updated_at DESC
    `);

    for (let index = 0; index < queue.length && visited.size < nodeLimit; index += 1) {
      const current = queue[index];
      const depth = visited.get(current);
      if (depth >= depthLimit) continue;

      const candidates = [];
      if (traversal !== "incoming") {
        candidates.push(...outgoing.all(agentId, current, bounded(minimumWeight, 0)));
      }
      if (traversal !== "outgoing") {
        candidates.push(...incoming.all(agentId, current, bounded(minimumWeight, 0)));
      }
      for (const row of candidates) {
        const edge = normalizeEdge(row);
        if (relationSet.size && !relationSet.has(edge.relation)) continue;
        if (excludeProvenance && edge.provenance === excludeProvenance) continue;
        if ([STRUCTURE_ASSOCIATION_PROVENANCE, MEMORY_DISPUTE_PROVENANCE].includes(edge.provenance) && edge.weight <= 0) continue;
        const neighbor = edge.from_memory_id === current
          ? edge.to_memory_id
          : edge.from_memory_id;
        if (!nodeAllowed(neighbor)) continue;
        traversedEdges.push(edge);
        if (visited.has(neighbor)) continue;
        visited.set(neighbor, depth + 1);
        queue.push(neighbor);
        if (visited.size >= nodeLimit) break;
      }
    }

    const nodes = [...visited.entries()]
      .map(([id, depth]) => ({ ...this.getMemory(id), depth }))
      .filter((node) => node.id);
    return {
      nodes,
      edges: [...new Map(traversedEdges.map((edge) => [edge.id, edge])).values()],
    };
  },
};
