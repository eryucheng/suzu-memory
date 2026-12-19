import { setTimeout as wait } from 'node:timers/promises';

import { normalizeEmbeddingVector } from '@suzu-memory/providers';
import { appendUsageEvent } from "@suzu-memory/usage-ledger";
import { executionEventSourceView, eventSourceMaterial, currentEventSourceExecution,
  assertEventSourceExecutionCurrent, resolveEmbeddingModel, prepareMemoryEmbeddingDocument } from '@suzu-memory/core';

export { buildMemoryEmbeddingDocument, memoryEmbeddingContentHash, prepareMemoryEmbeddingDocument } from '@suzu-memory/core';

const DEFAULT_EXCLUDED_KINDS = Object.freeze(["topic_or_episode"]);
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_CONCURRENCY = 2;

function clean(value) {
  return String(value ?? "").trim();
}

function positiveBudget(value) {
  if (value === undefined || value === null || value === '' || value === Infinity) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
}

function resolveEmbeddingDocumentOptions({
  embeddingProvider,
  maximumInputChars,
  maxInputChars,
  maximumContextChars,
  maxContextChars,
}) {
  const options = {};
  const inputLimits = [
    maximumInputChars,
    maxInputChars,
    embeddingProvider?.maximumInputChars,
    embeddingProvider?.maxInputChars,
  ].map(positiveBudget).filter((value) => value !== null);
  const contextLimits = [
    maximumContextChars,
    maxContextChars,
    embeddingProvider?.maximumContextChars,
    embeddingProvider?.maxContextChars,
  ].map(positiveBudget).filter((value) => value !== null);
  if (inputLimits.length) options.maximumInputChars = Math.min(...inputLimits);
  if (contextLimits.length) options.maximumContextChars = Math.min(...contextLimits);
  return options;
}

function rethrowExecutionFailure(error) {
  assertEventSourceExecutionCurrent();
  if (['AbortError', 'TimeoutError'].includes(error?.name) || String(error?.code || '').startsWith('EVENT_SOURCE_')) throw error;
}

function listSearchableMemories(repository, agentId, memoryIds) {
  const result = [];
  let offset = 0;
  while (true) {
    const page = repository.listMemories(agentId, {
      statuses: ["active", "superseded", "disputed"],
      memoryIds,
      limit: 200,
      offset,
    });
    result.push(...page.items);
    offset += page.items.length;
    if (!page.items.length || result.length >= page.total) break;
  }
  return result;
}

function listIndexableMemories(repository, agentId, memoryIds) {
  const searchable = listSearchableMemories(repository, agentId, memoryIds);
  const active = searchable.filter(memory => memory.status === 'active');
  const provisional = typeof repository.listPendingProvisionalMemories === "function"
    ? repository.listPendingProvisionalMemories(agentId, { limit: Infinity, memoryIds })
    : [];
  return {
    active,
    provisional,
    all: [...new Map(
      [...searchable, ...provisional].map((memory) => [memory.id, memory]),
    ).values()],
  };
}

function isRetryable(error) {
  if (error?.code === 'MEMORY_PROVIDER_TRANSPORT_EXHAUSTED') return false;
  if (error?.retryable || error?.name === "AbortError") return true;
  return /HTTP\s+(?:429|5\d\d)\b/u.test(String(error?.message || ""));
}

async function requestVectors(provider, texts, context) {
  const batched = typeof provider?.embedMany === 'function';
  const response = await (batched ? provider.embedMany(texts, context) : provider(texts[0], context));
  return { ...response, vectors: batched ? response.vectors : [response.vector] };
}

async function requestVectorsWithRetry(provider, texts, maxRetries, retryDelayMs, context, recordResponse) {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    assertEventSourceExecutionCurrent();
    let response;
    try {
      response = await requestVectors(provider, texts, context);
    } catch (error) {
      await recordResponse(error);
      assertEventSourceExecutionCurrent();
      if (!isRetryable(error) || attempt >= maxRetries) throw error;
      await wait(Math.min(4_000, retryDelayMs * (2 ** attempt)), undefined, { signal: context.signal });
      continue;
    }
    await recordResponse(response);
    assertEventSourceExecutionCurrent();
    return response;
  }
}

async function recordUsage({
  ledgerPath,
  response,
  agentId,
  model,
  batchSize,
  dimensions,
}) {
  if (!clean(ledgerPath) || !response?.usage || !Object.keys(response.usage).length) return [];
  const errors = [];
  try {
    await appendUsageEvent(ledgerPath, {
      agentId,
      provider: response.metadata?.provider || "",
      model: clean(response.model) || model,
      source: "memory-embedding-indexer",
      feature: "memory-index-embedding",
      requestId: response.requestId,
      usage: response.usage,
      metadata: { ...response.metadata, batchSize, dimensions },
    });
  } catch (error) {
    errors.push(error.message);
  }
  return errors;
}

function storePreparedEmbeddings({ repository, agentId, model, items, vectors, sourceView, documentOptions = {}, assertMemoryCurrent }) {
  if (!items.length) return { stored: [], skipped: [], failures: [] };
  return repository.transaction(() => {
    const stored = [], skipped = [], failures = [];
    for (let index = 0; index < items.length; index++) {
      assertEventSourceExecutionCurrent();
      const item = items[index], current = repository.getMemory(item.memory.id);
      if (!current || current.status === 'deleted') { skipped.push(item.memory.id); continue; }
      let document;
      try {
        assertMemoryCurrent?.(current.id);
        document = prepareMemoryEmbeddingDocument(repository, current, { sourceView, ...documentOptions });
        if (current.agent_id !== agentId || (sourceView && !sourceView.allows(current)) || document.contentHash !== item.contentHash) {
          throw Object.assign(new Error('Embedding source changed before persistence.'), { code: 'MEMORY_EMBEDDING_SOURCE_CHANGED' });
        }
      } catch (error) {
        rethrowExecutionFailure(error);
        failures.push({ memoryIds: [item.memory.id], error: error.message, errorCode: error.code });
        continue;
      }
      repository.upsertEmbedding({ memoryId: current.id, model, vector: vectors[index], contentHash: document.contentHash,
        sourceMemoryIds: document.retrievalContext?.sourceMemoryIds || [current.id] });
      stored.push(current.id);
    }
    return { stored, skipped, failures };
  });
}

export async function syncMemoryEmbeddings({
  repository,
  agentId,
  embeddingProvider,
  model = embeddingProvider?.model,
  dimensions = embeddingProvider?.dimensions || 0,
  maximumInputChars,
  maxInputChars,
  maximumContextChars,
  maxContextChars,
  ledgerPath = "",
  batchSize = DEFAULT_BATCH_SIZE,
  concurrency = DEFAULT_CONCURRENCY,
  maxRetries = 2,
  retryDelayMs = 500,
  excludedKinds = DEFAULT_EXCLUDED_KINDS,
  memoryIds = [],
  limit = Number.POSITIVE_INFINITY,
  force = false,
  dryRun = false,
  continueOnError = true,
  onProgress = null,
  assertMemoryCurrent = null,
} = {}) {
  if (!repository?.listMemories || !repository?.upsertEmbedding) {
    throw new Error("syncMemoryEmbeddings 需要 MemoryRepository。");
  }
  const normalizedAgentId = clean(agentId);
  const normalizedModel = clean(model);
  if (!normalizedAgentId) throw new Error("syncMemoryEmbeddings 需要 agentId。");
  if (typeof embeddingProvider !== "function") throw new Error("syncMemoryEmbeddings 需要 embeddingProvider。");
  if (!normalizedModel) throw new Error("syncMemoryEmbeddings 需要明确的 model。");

  const excluded = new Set((Array.isArray(excludedKinds) ? excludedKinds : []).map(clean));
  const selectedIds = new Set((Array.isArray(memoryIds) ? memoryIds : []).map(clean).filter(Boolean));
  const indexable = listIndexableMemories(repository, normalizedAgentId, selectedIds.size ? [...selectedIds] : null);
  const sourceView = executionEventSourceView(repository, normalizedAgentId);
  // Analysis drafts use the same node and vector stores, but are only indexed
  // when explicitly requested; they are not recalled as established memories.
  for (const id of selectedIds) {
    if (indexable.all.some(memory => memory.id === id)) continue;
    const memory = repository.getMemory(id);
    if (memory?.agent_id === normalizedAgentId && memory.status !== 'deleted'
      && memory.metadata?.stateAnalysisDraft === true) indexable.all.push(memory);
  }
  const all = indexable.all;
  const longTerm = all.filter((memory) => !excluded.has(memory.kind));
  const eligible = longTerm
    .filter((memory) => !sourceView || sourceView.allows(memory))
    .filter((memory) => !selectedIds.size || selectedIds.has(memory.id))
    .sort((left, right) => left.id.localeCompare(right.id));
  const normalizedDimensions = Math.max(0, Math.trunc(Number(dimensions) || 0));
  const existing = new Set(force || !eligible.length ? [] : repository.listEmbeddings(normalizedAgentId, normalizedModel, {
    includeArchived: true, memoryIds: eligible.map(memory => memory.id), dimensions: normalizedDimensions, sourceView,
  }).map(row => row.memory_id));
  const documentOptions = resolveEmbeddingDocumentOptions({
    embeddingProvider,
    maximumInputChars,
    maxInputChars,
    maximumContextChars,
    maxContextChars,
  });
  const prepared = [], preparationFailures = [];
  let reused = 0;
  for (const memory of eligible) {
    assertEventSourceExecutionCurrent();
    try {
      assertMemoryCurrent?.(memory.id);
      if (existing.has(memory.id)) { reused++; continue; }
      prepared.push({ memory, ...prepareMemoryEmbeddingDocument(repository, memory, { sourceView, ...documentOptions }) });
    } catch (error) {
      rethrowExecutionFailure(error);
      if (!continueOnError) throw error;
      preparationFailures.push({ memoryIds: [memory.id], error: error.message, errorCode: error.code });
    }
  }
  const byContent = new Map(force || !prepared.length ? [] : repository.listEmbeddings(normalizedAgentId, normalizedModel, {
    includeArchived: true, memoryIds: [], contentHashes: prepared.map(item => item.contentHash),
    dimensions: normalizedDimensions, sourceView,
  }).map(embedding => [embedding.content_hash, embedding]));
  const copied = [];
  const allPending = prepared.filter((item) => {
    if (!byContent.has(item.contentHash)) return true;
    copied.push(item);
    return false;
  });
  const pending = allPending.slice(
    0,
    Math.max(0, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : prepared.length),
  );
  const copies = dryRun ? { stored: copied.map(item => item.memory.id), skipped: [], failures: [] }
    : storePreparedEmbeddings({ repository, agentId: normalizedAgentId, model: normalizedModel, sourceView, documentOptions,
      items: copied, vectors: copied.map(item => byContent.get(item.contentHash).vector), assertMemoryCurrent });
  const failures = [...preparationFailures, ...copies.failures];
  const report = {
    status: dryRun ? "planned" : "ready",
    agentId: normalizedAgentId,
    model: normalizedModel,
    dimensions: normalizedDimensions,
    totalActive: indexable.active.length,
    totalIndexable: all.length,
    totalFormalActive: indexable.active.length,
    totalProvisional: indexable.provisional.length,
    totalEligible: eligible.length,
    excludedByKind: all.length - longTerm.length,
    notSelected: selectedIds.size ? longTerm.length - eligible.length : 0,
    reused: reused + copies.stored.length,
    copied: copies.stored.length,
    pending: pending.length,
    deferred: allPending.length - pending.length,
    added: 0,
    skipped: copies.skipped.length,
    failed: failures.reduce((total, failure) => total + failure.memoryIds.length, 0),
    failures,
    usageLoggingErrors: [],
  };
  if (!dryRun && report.failed) report.status = report.copied ? 'partial' : 'error';
  if (dryRun || !pending.length) return report;

  const effectiveBatchSize = typeof embeddingProvider.embedMany === "function"
    ? Math.max(1, Math.min(10, Math.trunc(Number(batchSize) || DEFAULT_BATCH_SIZE)))
    : 1;
  const maximumConcurrent = typeof embeddingProvider.embedMany === 'function'
    && continueOnError && Number.isSafeInteger(concurrency) && concurrency > 0
    ? concurrency : 1;
  // Scope, model and target dimensions are fixed for this synchronization.
  const groups = force ? pending.map(item => [item])
    : [...Map.groupBy(pending, item => item.contentHash).values()]
      .flatMap(bucket => [...Map.groupBy(bucket, item => item.text).values()]);
  const batches = [];
  for (let offset = 0; offset < groups.length; offset += effectiveBatchSize) {
    batches.push(groups.slice(offset, offset + effectiveBatchSize));
  }
  let expectedDimensions = report.dimensions;
  let completed = 0;
  const requestBatch = async batch => requestVectorsWithRetry(
    embeddingProvider,
    batch.map(([item]) => item.text),
    Math.max(0, Math.trunc(Number(maxRetries) || 0)),
    Math.max(1, Math.trunc(Number(retryDelayMs) || 500)),
    { sourceMaterial: eventSourceMaterial(repository, normalizedAgentId,
      batch.flat().flatMap(item => [item.memory.id, ...(item.retrievalContext?.sourceMemoryIds || [])])),
      signal: currentEventSourceExecution()?.signal, allowPartialVectors: continueOnError,
      model: normalizedModel, dimensions: expectedDimensions },
    async response => report.usageLoggingErrors.push(...await recordUsage({
      ledgerPath, response, agentId: normalizedAgentId, model: normalizedModel,
      batchSize: batch.length, dimensions: expectedDimensions,
    })),
  );
  function storeResponse(batch, response) {
    resolveEmbeddingModel(embeddingProvider, response.model, normalizedModel);
    if (!Array.isArray(response.vectors) || response.vectors.length !== batch.length) {
      throw new Error(`Embedding provider 应返回 ${batch.length} 个向量。`);
    }
    const items = [], vectors = [], vectorFailures = [];
    for (const [position, value] of response.vectors.entries()) {
      try {
        const vector = normalizeEmbeddingVector(value, 'provider');
        if (!expectedDimensions) expectedDimensions = vector.length;
        if (vector.length !== expectedDimensions) {
          throw new Error(`Embedding 维度发生变化：预期 ${expectedDimensions}，实际 ${vector.length}。`);
        }
        for (const item of batch[position]) { items.push(item); vectors.push(vector); }
      } catch (error) {
        if (!continueOnError) throw error;
        for (const item of batch[position]) vectorFailures.push({ memoryIds: [item.memory.id], error: error.message });
      }
    }
    const written = storePreparedEmbeddings({ repository, agentId: normalizedAgentId,
      model: normalizedModel, items, vectors, sourceView, documentOptions, assertMemoryCurrent });
    report.added += written.stored.length;
    report.skipped += written.skipped.length;
    report.failed += vectorFailures.length + written.failures.length;
    report.failures.push(...vectorFailures, ...written.failures);
  }
  for (let offset = 0; offset < batches.length; offset += maximumConcurrent) {
    const window = batches.slice(offset, offset + maximumConcurrent);
    const outcomes = await Promise.allSettled(window.map(requestBatch));
    assertEventSourceExecutionCurrent();
    for (const [index, batch] of window.entries()) {
      const outcome = outcomes[index];
      const nodes = batch.flat();
      try {
        if (outcome.status === 'rejected') throw outcome.reason;
        storeResponse(batch, outcome.value);
      } catch (error) {
        rethrowExecutionFailure(error);
        report.failed += nodes.length;
        report.failures.push({ memoryIds: nodes.map(item => item.memory.id), error: error.message, errorCode: error.code });
        if (!continueOnError) throw error;
      }
      completed += nodes.length;
      report.dimensions = expectedDimensions;
      if (typeof onProgress === 'function') onProgress({ completed, total: pending.length, added: report.added, failed: report.failed });
    }
  }
  report.status = report.failed ? (report.added || report.copied ? "partial" : "error") : "ready";
  return report;
}

export {
  DEFAULT_BATCH_SIZE,
  DEFAULT_EXCLUDED_KINDS,
};

export {
  assessMemoryRetrievalContextCriticNeed,
  normalizeProposal as parseMemoryRetrievalContextProposal,
  normalizeCritique as parseMemoryRetrievalContextCritique,
  assessMemoryRetrievalContextNeed,
  generateMemoryRetrievalContexts,
  CRITIC_SCHEMA as MEMORY_RETRIEVAL_CONTEXT_CRITIC_SCHEMA,
  DEFAULT_CONTEXT_EXCLUDED_KINDS,
  DEFAULT_POLICY_VERSION as DEFAULT_RETRIEVAL_CONTEXT_POLICY_VERSION,
  DEFAULT_PROMPT_VERSION as DEFAULT_RETRIEVAL_CONTEXT_PROMPT_VERSION,
  DEFAULT_SHORT_CONTENT_THRESHOLD_CHARS,
  PROPOSAL_SCHEMA as MEMORY_RETRIEVAL_CONTEXT_PROPOSAL_SCHEMA,
} from "./contextualizer.mjs";
