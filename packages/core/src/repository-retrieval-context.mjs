import { createHash } from "node:crypto";
import { normalizePersonText } from './person-text.mjs';
import { personEntity } from './person-storage.mjs';
import { cachedEmbeddingRows, decodeEmbeddingVector } from './embedding-cache.mjs';
import { withEmbeddingInputMutation } from './embedding-invalidation.mjs';
import { memoryRetrievalContextSourceHash } from "./retrieval-context.mjs";
import {
  clean,
  nowIso,
  json,
  canonicalJson,
  parseJson,
  cleanStringList,
  stableId,
} from './repository-shared.mjs';

const MAXIMUM_RETRIEVAL_CONTEXT_QUERY_TERMS = 12;

function normalizeRetrievalContext(row) {
  if (!row) return null;
  return {
    ...row,
    queryTerms: parseJson(row.query_terms_json, []),
    usage: parseJson(row.usage_json, {}),
    metadata: parseJson(row.metadata_json, {}),
  };
}

export const retrievalContextAndEmbeddingMethods = {
  getCurrentMemoryRetrievalContext(memoryId, { policyVersion = "" } = {}) {
    const memory = this.getMemory(clean(memoryId));
    if (!memory) return null;
    const sourceHash = memoryRetrievalContextSourceHash(memory);
    const normalizedPolicyVersion = clean(policyVersion);
    const row = normalizedPolicyVersion
      ? this.database.prepare(`
        SELECT * FROM memory_retrieval_contexts
        WHERE agent_id = ? AND memory_id = ? AND policy_version = ? AND source_hash = ?
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `).get(memory.agent_id, memory.id, normalizedPolicyVersion, sourceHash)
      : this.database.prepare(`
        SELECT * FROM memory_retrieval_contexts
        WHERE agent_id = ? AND memory_id = ? AND source_hash = ?
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `).get(memory.agent_id, memory.id, sourceHash);
    return normalizeRetrievalContext(row);
  },

  listMemoryRetrievalContexts({ agentId, memoryId = "", limit = 100 } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedMemoryId = clean(memoryId);
    if (!normalizedAgentId) throw new Error("Listing retrieval contexts requires agentId.");
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    const rows = normalizedMemoryId
      ? this.database.prepare(`
        SELECT * FROM memory_retrieval_contexts
        WHERE agent_id = ? AND memory_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `).all(normalizedAgentId, normalizedMemoryId, maximum)
      : this.database.prepare(`
        SELECT * FROM memory_retrieval_contexts
        WHERE agent_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `).all(normalizedAgentId, maximum);
    return rows.map(normalizeRetrievalContext);
  },

  upsertMemoryRetrievalContext({
    agentId,
    memoryId,
    policyVersion,
    sourceHash,
    contextText,
    queryTerms = [],
    personSpans,
    provider = "",
    model = "",
    promptVersion,
    proposalRequestId = "",
    criticRequestId = "",
    usage = {},
    metadata = {},
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedMemoryId = clean(memoryId);
    const normalizedPolicyVersion = clean(policyVersion);
    const normalizedSourceHash = clean(sourceHash);
    const normalizedContextText = String(contextText ?? "").trim().replace(/\s+/gu, " ");
    if (!Array.isArray(queryTerms)) {
      throw new Error("Retrieval context queryTerms must be an array.");
    }
    const terms = new Map();
    for (const [index, term] of queryTerms.entries()) {
      const text = clean(term);
      if (text && !terms.has(text)) terms.set(text, normalizePersonText({ text, personSpans: personSpans?.queryTerms?.[index] }));
    }
    const normalizedQueryTerms = [...terms.keys()];
    const coordinates = { context: normalizePersonText({ text: normalizedContextText, personSpans: personSpans?.context }).personSpans,
      queryTerms: normalizedQueryTerms.map(term => terms.get(term).personSpans) };
    const hasCoordinates = coordinates.context.length || coordinates.queryTerms.some(spans => spans.length);
    const normalizedPromptVersion = clean(promptVersion);
    const memory = this.getMemory(normalizedMemoryId);
    if (!memory || memory.agent_id !== normalizedAgentId) {
      throw new Error("Retrieval context requires a memory from the same Agent.");
    }
    if ([...coordinates.context, ...coordinates.queryTerms.flat()].some(span =>
      !personEntity(this, normalizedAgentId, span.entity_id, memory))) {
      throw new RangeError('Retrieval context requires people in the source world.');
    }
    if (!normalizedPolicyVersion) throw new Error("Retrieval context requires policyVersion.");
    if (!/^[a-f0-9]{64}$/u.test(normalizedSourceHash)) {
      throw new Error("Retrieval context requires a SHA-256 sourceHash.");
    }
    if (normalizedSourceHash !== memoryRetrievalContextSourceHash(memory)) {
      throw new Error("Retrieval context source changed before it could be stored.");
    }
    const personExpansion = (spans) => spans.reduce(
      (extra, span) => extra + Math.max(0, (span.end_utf16 - span.start_utf16) - 4),
      0,
    );
    const maxContextChars = Math.min(2000, Math.max(1200, 600 + personExpansion(coordinates.context)));
    if (!normalizedContextText || normalizedContextText.length > maxContextChars) {
      throw new Error(`Retrieval context must contain between 1 and ${maxContextChars} characters.`);
    }
    if (normalizedQueryTerms.length > MAXIMUM_RETRIEVAL_CONTEXT_QUERY_TERMS) {
      throw new Error(`Retrieval context cannot exceed ${MAXIMUM_RETRIEVAL_CONTEXT_QUERY_TERMS} query terms.`);
    }
    if (normalizedQueryTerms.some((term, index) => {
      const maxTermChars = Math.max(120, 40 + personExpansion(coordinates.queryTerms[index] || []));
      return term.length > maxTermChars;
    })) {
      throw new Error("Retrieval context query terms exceed maximum allowed length.");
    }
    if (!normalizedPromptVersion) throw new Error("Retrieval context requires promptVersion.");
    const contextHash = createHash("sha256")
      .update(canonicalJson({
        contextText: normalizedContextText,
        queryTerms: normalizedQueryTerms,
        ...(hasCoordinates && { personSpans: coordinates }),
      }, {}))
      .digest("hex");
    const id = stableId(
      "retrieval-context",
      normalizedAgentId,
      normalizedMemoryId,
      normalizedPolicyVersion,
      normalizedSourceHash,
    );
    const existing = normalizeRetrievalContext(this.database.prepare(`
      SELECT * FROM memory_retrieval_contexts
      WHERE agent_id = ? AND memory_id = ? AND policy_version = ? AND source_hash = ?
    `).get(
      normalizedAgentId,
      normalizedMemoryId,
      normalizedPolicyVersion,
      normalizedSourceHash,
    ));
    if (existing) {
      if (existing.context_hash !== contextHash) {
        throw new Error("Retrieval context output changed without a policy version change.");
      }
      return { ...existing, wasInserted: false, sourceCurrent: true };
    }
    withEmbeddingInputMutation(this, [normalizedMemoryId], () => {
      const current = this.getMemory(normalizedMemoryId);
      if (!current || normalizedSourceHash !== memoryRetrievalContextSourceHash(current)) {
        throw new Error("Retrieval context source changed before it could be stored.");
      }
      this.database.prepare(`
        INSERT INTO memory_retrieval_contexts (
          id, memory_id, agent_id, policy_version, source_hash, context_hash,
          context_text, query_terms_json, provider, model, prompt_version,
          proposal_request_id, critic_request_id, usage_json, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        normalizedMemoryId,
        normalizedAgentId,
        normalizedPolicyVersion,
        normalizedSourceHash,
        contextHash,
        normalizedContextText,
        json(normalizedQueryTerms, []),
        clean(provider),
        clean(model),
        normalizedPromptVersion,
        clean(proposalRequestId),
        clean(criticRequestId),
        json(usage, {}),
        json({ ...metadata, ...(hasCoordinates && { personSpans: coordinates }) }, {}),
        nowIso(),
      );
      this.syncSearch(normalizedMemoryId);
    });
    return {
      ...this.getCurrentMemoryRetrievalContext(normalizedMemoryId, {
        policyVersion: normalizedPolicyVersion,
      }),
      wasInserted: true,
      sourceCurrent: true,
    };
  },

  upsertEmbedding({
    memoryId,
    model,
    vector,
    contentHash = "",
    sourceMemoryIds = [],
  }) {
    const normalizedMemoryId = clean(memoryId);
    const normalizedModel = clean(model);
    const values = vector instanceof Float32Array
      ? vector
      : Float32Array.from(Array.isArray(vector) ? vector : []);
    if (!normalizedMemoryId || !this.getMemory(normalizedMemoryId)) {
      throw new Error("Embedding requires an existing memoryId.");
    }
    if (!normalizedModel) throw new Error("Embedding requires model.");
    if (!values.length) throw new Error("Embedding vector cannot be empty.");
    const blob = Buffer.from(
      values.buffer.slice(values.byteOffset, values.byteOffset + values.byteLength),
    );
    this.database.prepare(`
      INSERT INTO memory_embeddings (
        memory_id, model, dimensions, content_hash, vector, created_at, source_memory_ids_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(memory_id, model) DO UPDATE SET
        dimensions = excluded.dimensions,
        content_hash = excluded.content_hash,
        vector = excluded.vector,
        source_memory_ids_json = excluded.source_memory_ids_json,
        created_at = excluded.created_at
    `).run(
      normalizedMemoryId,
      normalizedModel,
      values.length,
      clean(contentHash),
      blob,
      nowIso(),
      JSON.stringify(cleanStringList(sourceMemoryIds)),
    );
    return {
      memoryId: normalizedMemoryId,
      model: normalizedModel,
      dimensions: values.length,
      contentHash: clean(contentHash),
    };
  },

  /** Cached rows returned with copy: false own shared, read-only vectors. */
  listEmbeddings(agentId, model, {
    includeArchived = false,
    excludeStateAnalysisDrafts = false,
    memoryIds = null,
    contentHashes = [],
    dimensions = 0,
    sourceView = null,
    cache = false,
    copy = true,
    cacheMaxBytes,
  } = {}) {
    const selected = memoryIds == null ? null : [...new Set(memoryIds.map(clean).filter(Boolean))].sort();
    const hashes = [...new Set(contentHashes.map(clean).filter(Boolean))].sort();
    const read = () => this.readEmbeddingRows(agentId, model, { includeArchived, excludeStateAnalysisDrafts, memoryIds: selected, contentHashes: hashes });
    const rows = cache ? cachedEmbeddingRows(this.database, JSON.stringify([agentId, model, includeArchived, excludeStateAnalysisDrafts, selected, hashes]), read,
      { maximumBytes: cacheMaxBytes, copy }) : read();
    if (!dimensions && !sourceView) return rows;
    return rows.filter(row => {
      if (dimensions && row.dimensions !== dimensions) return false;
      if (!sourceView) return true;
      const ids = parseJson(row.source_memory_ids_json, []);
      return Array.isArray(ids) && ids.includes(row.memory_id) && ids.every(id => sourceView.memoryIds.has(id));
    });
  },

  readEmbeddingRows(agentId, model, { includeArchived, excludeStateAnalysisDrafts, memoryIds = null, contentHashes = [] }) {
    const statusClause = includeArchived
      ? "node.status <> 'deleted'"
      : "node.status = 'active'";
    const selection = memoryIds == null ? '' : ` AND embedding.memory_id IN (
      SELECT value FROM json_each(?)
      UNION SELECT memory_id FROM memory_embeddings WHERE model = ? AND content_hash IN (SELECT value FROM json_each(?))
    )`;
    return this.database.prepare(`
      SELECT embedding.memory_id, embedding.model, embedding.dimensions,
             embedding.content_hash, embedding.vector, embedding.source_memory_ids_json, node.kind,
             node.layer, node.importance, node.recorded_at
      FROM memory_embeddings AS embedding
      JOIN memory_nodes AS node ON node.id = embedding.memory_id
      WHERE node.agent_id = ? AND embedding.model = ? AND ${statusClause}${selection}
        ${excludeStateAnalysisDrafts ? "AND json_extract(node.metadata_json, '$.stateAnalysisDraft') IS NOT 1" : ''}
    `).all(agentId, model, ...(memoryIds == null ? [] : [JSON.stringify(memoryIds), model, JSON.stringify(contentHashes)])).map((row) => ({
      ...row,
      vector: decodeEmbeddingVector(row.vector),
      importance: Number(row.importance),
    })).filter(row => row.vector.length === row.dimensions);
  },
};
