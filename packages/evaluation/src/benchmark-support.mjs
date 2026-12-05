import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AsyncResource } from 'node:async_hooks';
import { benchmarkInteger } from './benchmark-contract.mjs';

export const digest = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
export const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

export function createBenchmarkLimiter(concurrency, onChange = () => {}) {
  const maximum = benchmarkInteger(concurrency, 3, 'concurrency');
  let active = 0;
  const queue = [];
  const publish = () => onChange({ active, queued: queue.length, maximum });
  const pump = () => {
    while (active < maximum && queue.length) {
      const job = queue.shift();
      job.signal?.removeEventListener('abort', job.cancel);
      active++;
      publish();
      Promise.resolve().then(() => { job.signal?.throwIfAborted(); return job.operation(); })
        .then(job.resolve, job.reject).finally(() => { active--; publish(); pump(); });
    }
  };
  return (operation, { signal } = {}) => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const job = { operation: AsyncResource.bind(operation, 'memory-benchmark-limiter'), resolve, reject, signal };
    job.cancel = () => {
      const index = queue.indexOf(job);
      if (index !== -1) { queue.splice(index, 1); reject(signal.reason); publish(); }
    };
    signal?.addEventListener('abort', job.cancel, { once: true });
    queue.push(job);
    pump();
  });
}

export async function mapBenchmarkConcurrent(items, concurrency, operation) {
  let next = 0;
  const results = new Array(items.length);
  const settled = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await operation(items[index], index); }
  }));
  const failed = settled.find(item => item.status === 'rejected');
  if (failed) throw failed.reason;
  return results;
}

export function benchmarkImplementationHash() {
  const packages = fileURLToPath(new URL('../../', import.meta.url));
  const hash = createHash('sha256');
  const names = ['analysis', 'config', 'core', 'embedding-indexer', 'evaluation', 'extraction', 'host-adapter',
    'ingestion', 'maintenance', 'providers', 'retriever', 'runtime', 'service', 'structurer', 'usage-ledger', 'visualization'];
  for (const name of names) {
    const root = path.join(packages, name);
    for (const file of fs.readdirSync(root, { recursive: true }).filter(file => /^(?:src[\\/]|resources[\\/]|package\.json$)/u.test(file)).sort()) {
      const full = path.join(root, file);
      if (fs.statSync(full).isFile()) hash.update(`${name}/${file.replaceAll('\\', '/')}\0`).update(fs.readFileSync(full));
    }
  }
  return hash.digest('hex');
}

export function benchmarkRedactor(config, environment) {
  const secrets = new Set();
  for (const provider of Object.values(config.providers || {})) {
    if (!provider) continue;
    for (const value of [provider.apiKey, environment[provider.apiKeyEnv], ...Object.values(provider.extraHeaders || {})]) {
      if (typeof value === 'string' && value) secrets.add(value);
    }
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  return value => JSON.parse(JSON.stringify(value), (_key, item) => typeof item === 'string'
    ? ordered.reduce((text, secret) => text.split(secret).join('[REDACTED]'), item) : item);
}

export function summarizeMemoryBenchmark(rows, total) {
  const scored = rows.filter(row => ['completed', 'failed'].includes(row.status));
  const summary = { total, finished: rows.length, pending: total - rows.length,
    completed: rows.filter(row => row.status === 'completed').length,
    failures: rows.filter(row => row.status === 'failed').length,
    excluded: rows.filter(row => row.status === 'excluded').length,
    correct: scored.filter(row => row.grade?.correct === true).length, scored: scored.length,
    accuracy: scored.length ? scored.filter(row => row.grade?.correct === true).length / scored.length : null,
    searches: rows.reduce((sum, row) => sum + (row.search?.searches || 0), 0) };
  return { ...summary, byMode: Object.fromEntries([...new Set(rows.map(row => row.mode))].map(mode => {
    const subset = scored.filter(row => row.mode === mode);
    return [mode, { total: rows.filter(row => row.mode === mode).length, scored: subset.length,
      correct: subset.filter(row => row.grade?.correct === true).length,
      failures: subset.filter(row => row.status === 'failed').length,
      accuracy: subset.length ? subset.filter(row => row.grade?.correct === true).length / subset.length : null }];
  })) };
}

function trimText(value) {
  return String(value ?? '').trim();
}

export async function flushBenchmarkOrganization(adapter, memory, archivePass, options) {
  if (archivePass.progress?.pending?.inputEvents !== 0
    || !memory.maintenanceStatus({ limit: 1 }).structureQueue.pendingMemoryCount) return null;
  return adapter.onIdle({ ...options, processInputEvents: false, flushStructure: true });
}

export function questionFailure(error) {
  const message = trimText(error?.message) || 'Unknown question failure.';
  const code = trimText(error?.code || error?.cause?.code);
  if (error?.name === 'AssertionError' || code === 'ERR_ASSERTION') {
    return { message, code, kind: 'application', status: null, retryable: false, infrastructure: false, fatal: false };
  }
  const status = Number(error?.status || error?.diagnostics?.status
    || message.match(/(?:HTTP\s*|API\s*请求失败[（(]\s*)(\d{3})/iu)?.[1]) || null;
  const quota = /insufficient[_\s-]*(?:quota|balance|credit)|余额不足|额度不足|credit balance/iu.test(message);
  const timeout = error?.name === 'AbortError' || error?.diagnostics?.kind === 'timeout'
    || /TIMEOUT|TIMEDOUT/iu.test(code) || /timed?\s*out|timeout|超时|请求超过\s*\d+ms/iu.test(message);
  const network = error?.diagnostics?.kind === 'network'
    || /^(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_SOCKET)$/u.test(code)
    || /fetch failed|network (?:error|unavailable)|无法连接记忆处理 API/iu.test(message);
  const kind = quota ? 'quota' : status ? `http-${status}` : timeout ? 'timeout' : network ? 'network' : 'application';
  const fatal = quota || [401, 402, 403].includes(status);
  const retryable = !fatal && (timeout || network || [408, 425, 429].includes(status) || (status >= 500 && status < 600));
  return { message, code, kind, status, retryable, infrastructure: fatal || retryable, fatal };
}

/** Classify preparation diagnostics without treating memory quality failures as outages. */
export function memoryPreparationDiagnostics({ passes = [], inputEvents = [], inputBatches = [], finalProgress,
  expectedEvents = 0, mappedEvents = 0 } = {}) {
  const infrastructureFailures = new Map();
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    const message = value.message || value.errorMessage || (typeof value.error === 'string' ? value.error : '') || value.last_error;
    if (message) {
      const failure = questionFailure({ ...value, message,
        code: value.code || value.errorCode, name: value.name || value.errorName,
        diagnostics: value.diagnostics || value.providerDiagnostics });
      if (failure.infrastructure) infrastructureFailures.set(JSON.stringify(failure), failure);
    }
    for (const key of ['error', 'failures', 'maintenance', 'semantic', 'embedding', 'tasks', 'results', 'result', 'input', 'batches',
      'semanticTasks', 'stateAnalysis', 'automaticStateAcceptance', 'pendingStateMaterialization',
      'consolidation', 'structures', 'retrievalContexts', 'reports', 'failed']) visit(value[key]);
  };
  visit(passes);
  for (const event of inputEvents) visit(event.metadata?.suzuMemoryProcessing?.failureHistory);
  const batches = passes.flatMap(pass => pass.input || []).flatMap(input => input.batches || []);
  const finalBatches = new Map(inputBatches.map(batch => [batch.id, batch.output]));
  const blockingInputFailures = new Map();
  for (const event of inputEvents) {
    if (event.lifecycle !== 'active' || event.processing_disposition === 'quarantined') continue;
    const output = finalBatches.get(event.batch_id);
    const last = event.metadata?.suzuMemoryProcessing?.lastFailure;
    const failure = event.status === 'archived'
      ? output?.degraded && questionFailure({ message: output.generationError, code: output.generationErrorCode })
      : last && questionFailure({ message: last.errorMessage, code: last.errorCode, name: last.errorName });
    if (failure?.infrastructure) blockingInputFailures.set(JSON.stringify(failure), failure);
  }
  return {
    quarantinedMessages: new Set(inputEvents.filter(event => event.processing_disposition === 'quarantined')
      .map(event => event.metadata?.suzuMemoryFragment?.parentEventId || event.external_id || event.id)).size,
    archiveOnlyBatches: batches.filter(batch => batch.generationDiagnostics?.degraded).length,
    unresolvedExtractionCandidates: batches.reduce((sum, batch) => sum + Number(batch.generationDiagnostics?.unresolvedCandidateCount || 0), 0),
    incompleteExtractionBatches: batches.filter(batch => batch.generationDiagnostics?.candidateValidationIncomplete).length,
    failedMaintenancePasses: passes.filter(pass => pass.failures?.length || ['failed', 'partial-failure', 'completed-with-failures', 'degraded'].includes(pass.status)).length,
    pendingWork: Number(finalProgress?.total || 0), failedWork: Number(finalProgress?.failures || 0),
    missingInputEvents: Math.max(0, expectedEvents - mappedEvents),
    infrastructureFailures: [...infrastructureFailures.values()],
    blockingInputFailures: [...blockingInputFailures.values()],
  };
}

export function finalInputBatches(service, events) {
  const ids = [...new Set(events.map(event => event.batch_id).filter(Boolean))];
  return service.withRepository(repository => ids.map(id => repository.getInputBatch(service.agentId, id)).filter(Boolean), { readOnly: true });
}

/** Count provider transport attempts in the same budget as evaluator retries. */
export async function runQuestionOperation(operation, { delayMs = 500, onAttempts = () => {}, maximumAttempts = 3, signal } = {}) {
  if (!Number.isSafeInteger(maximumAttempts) || maximumAttempts < 1) throw new RangeError('maximumAttempts must be a positive integer.');
  let attempts = 0;
  while (true) {
    signal?.throwIfAborted();
    try {
      const result = await operation();
      attempts += Math.max(1, Number(result?.metadata?.transportAttempts) || 1);
      onAttempts(attempts);
      return result;
    } catch (error) {
      attempts += Math.max(1, Number(error?.transportAttempts) || 1);
      onAttempts(attempts);
      const nextInvocationAttempts = Math.max(1, Number(error?.maximumTransportAttempts || error?.transportAttempts) || 1);
      signal?.throwIfAborted();
      if (!questionFailure(error).retryable || attempts + nextInvocationAttempts > maximumAttempts) throw error;
      if (delayMs > 0) {
        const { setTimeout: wait } = await import('node:timers/promises');
        await wait(delayMs * attempts, undefined, { signal });
      }
    }
  }
}
