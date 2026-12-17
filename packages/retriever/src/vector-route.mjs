import { appendUsageEvent } from '@suzu-memory/usage-ledger';
import { withEventSourceExecution, resolveEmbeddingModel } from '@suzu-memory/core';
import { planVectorQuery } from './query.mjs';

function clean(value) {
  return String(value ?? '').trim();
}

function dot(left, right) {
  if (left.length !== right.length) return Number.NEGATIVE_INFINITY;
  let value = 0;
  for (let index = 0; index < left.length; index += 1) value += left[index] * right[index];
  return value;
}

export function vectorScores(input) {
  return withEventSourceExecution(input.repository, () => vectorScoresInExecution(input), { signal: input.signal });
}

async function vectorScoresInExecution({
  repository,
  agentId,
  routes,
  embeddingProvider,
  usageLedgerPath,
  now,
  eligibleMemoryIds = null,
  scopedEmbeddingIds = null,
  embeddingCache = true,
  embeddingCacheMaxBytes,
  signal = null,
}) {
  const plans = routes.map(({ query, name, eligibleMemoryIds }) => ({ ...planVectorQuery(query), eligibleMemoryIds,
    ...(name === 'calendar-topic' ? { source: name } : {}) }));
  if (typeof embeddingProvider !== "function") {
    return plans.map(() => ({ status: "disabled", scores: new Map(), usageRecorded: false }));
  }
  const configuredModel = clean(embeddingProvider.model);
  const dimensions = Number(embeddingProvider.dimensions) || 0;
  const loaded = new Map();
  const vectorsByDimensions = model => {
    if (!loaded.has(model)) {
      const rows = repository.listEmbeddings(agentId, model, {
        includeArchived: true, excludeStateAnalysisDrafts: true, cache: embeddingCache, copy: false, cacheMaxBytes: embeddingCacheMaxBytes,
        memoryIds: scopedEmbeddingIds,
      });
      const allowed = eligibleMemoryIds && !scopedEmbeddingIds
        ? new Set(eligibleMemoryIds.ids(rows.map(row => row.memory_id))) : null;
      const scopedRows = allowed ? rows.filter(row => allowed.has(row.memory_id)) : rows;
      loaded.set(model, new Map([...Map.groupBy(scopedRows, row => row.dimensions)].map(([size, entries]) =>
        [size, new Map(entries.map(row => [row.memory_id, row.vector]))])));
    }
    return loaded.get(model);
  };
  const pending = [...new Map(plans.filter(plan => plan.text).map(plan => [plan.text, plan])).values()];
  const available = pending.length && scopedEmbeddingIds && configuredModel ? vectorsByDimensions(configuredModel) : null;
  if (available && !(dimensions ? available.has(dimensions) : available.size)) {
    return plans.map(plan => ({ status: plan.text ? 'missing-index' : 'not-run', scores: new Map(), usageRecorded: false,
      ...(plan.text && { queryText: plan.text, querySource: plan.source, indexedMemories: 0, model: configuredModel, dimensions }) }));
  }
  const received = new Map();
  async function request(group, batched) {
    let response, failure, usageRecorded = false, warning = '';
    try {
      signal?.throwIfAborted();
      response = await (batched ? embeddingProvider.embedMany(group.map(plan => plan.text), { signal })
        : embeddingProvider(group[0].text, { signal }));
      if (batched && (!Array.isArray(response.vectors) || response.vectors.length !== group.length)) {
        throw new Error('Embedding 批量结果与查询数量不一致。');
      }
    } catch (error) {
      failure = error;
      response ??= error;
    }
    if (usageLedgerPath && response.usage && Object.keys(response.usage).length) {
      try {
        await appendUsageEvent(usageLedgerPath, {
          timestamp: (now instanceof Date ? now : new Date()).toISOString(), agentId,
          provider: response.metadata?.provider || '', model: response.model,
          source: 'memory-retriever', feature: 'memory-retrieval-embedding',
          requestId: response.requestId || '', usage: response.usage,
          metadata: { ...response.metadata, ...(batched ? { batchSize: group.length } : {}) },
        });
        usageRecorded = true;
      } catch (error) { warning = `费用流水写入失败：${error.message}`; }
    }
    for (const [index, plan] of group.entries()) {
      received.set(plan.text, { response, failure, usageRecorded, warning,
        vector: failure ? null : batched ? response.vectors[index] : response.vector });
    }
  }
  if (pending.length > 1 && typeof embeddingProvider.embedMany === 'function') await request(pending, true);
  else await Promise.all(pending.map(plan => request([plan], false)));
  signal?.throwIfAborted();
  return plans.map(plan => {
    if (!plan.text) return { status: 'not-run', scores: new Map(), usageRecorded: false };
    const { response, failure, vector, usageRecorded, warning } = received.get(plan.text);
    const receiptModel = clean(response.model);
    const metadata = { queryText: plan.text, querySource: plan.source, usageRecorded, receiptModel };
    try {
      if (failure) throw failure;
      metadata.model = resolveEmbeddingModel(embeddingProvider, receiptModel, configuredModel);
      if (!vector?.length || (dimensions && dimensions !== vector.length)) {
        throw new Error(`Embedding 维度发生变化：预期 ${dimensions || '>0'}，实际 ${vector?.length || 0}。`);
      }
    } catch (error) {
      const message = clean(error.message).replace(/(Bearer\s+|(?:api[_-]?key|token)=)[^\s&,;]+/giu, '$1***');
      return { ...metadata, model: configuredModel || receiptModel, status: 'error', scores: new Map(),
        warning: [`Embedding 不可用，已退回文本检索：${message}`, warning].filter(Boolean).join('；') };
    }
    const vectors = vectorsByDimensions(metadata.model).get(vector.length) ?? new Map();
    const scoped = plan.eligibleMemoryIds === eligibleMemoryIds ? vectors
      : new Map(plan.eligibleMemoryIds.ids().filter(id => vectors.has(id)).map(id => [id, vectors.get(id)]));
    return { ...metadata, status: scoped.size ? 'ready' : 'missing-index',
      scores: new Map([...scoped].map(([id, embedding]) => [id, dot(vector, embedding)])),
      vectors: scoped, indexedMemories: scoped.size, dimensions: vector.length, warning };
  });
}
