import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Tokenizer } from '@huggingface/tokenizers';

export const MODEL_TOKEN_BUDGETS = Object.freeze({
  request: Object.freeze({ maximumRequestTokens: 24_000, maximumReservedOutputTokens: 8_192, templateTokens: 512 }),
  organization: Object.freeze({ maximumRequestTokens: 24_000, maximumReservedOutputTokens: 6_144, templateTokens: 512 }),
  archive: Object.freeze({ coreTokens: 13_000, contextTokens: 3_000 }),
});

const resource = name => new URL(`../resources/deepseek-v41/${name}`, import.meta.url);
let tokenizer;

export function countModelTokens(text) {
  tokenizer ??= new Tokenizer(JSON.parse(gunzipSync(readFileSync(resource('tokenizer.json.gz')))),
    JSON.parse(readFileSync(resource('tokenizer_config.json'))));
  return tokenizer.encode(text, { add_special_tokens: false }).ids.length;
}

// A persisted fragment is part of a single logical model message.
export function countInputEventTokens(events) {
  const fragments = new Map();
  let total = 0;
  for (const event of events) {
    const text = String(event.content?.text ?? '');
    const parent = event.metadata?.suzuMemoryFragment?.parentEventId;
    if (parent) fragments.set(parent, (fragments.get(parent) || '') + text);
    else total += countModelTokens(text);
  }
  for (const text of fragments.values()) total += countModelTokens(text);
  return total;
}

export function measureModelInputTokens(request, generator) {
  if (generator?.measureInputTokens) return generator.measureInputTokens(request, countModelTokens, { cacheStableText: true });
  return countModelTokens(request.systemPrompt || '') + countModelTokens(request.modelInput ?? request.input ?? '')
    + countModelTokens(JSON.stringify(request.modelSchema ?? request.schema ?? {}));
}

export function modelRequestTokenBudget(generator, { maximumRequestTokens,
  maximumReservedOutputTokens = MODEL_TOKEN_BUDGETS.request.maximumReservedOutputTokens,
  templateTokens = MODEL_TOKEN_BUDGETS.request.templateTokens } = {}) {
  const target = maximumRequestTokens === undefined ? MODEL_TOKEN_BUDGETS.request.maximumRequestTokens : maximumRequestTokens;
  for (const [name, value] of Object.entries({ maximumRequestTokens: target, maximumReservedOutputTokens })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive safe integer.`);
  }
  if (!Number.isSafeInteger(templateTokens) || templateTokens < 0) throw new Error('templateTokens must be a non-negative safe integer.');
  const { contextTokenLimit, maximumContextTokens } = generator ?? {};
  for (const [name, value] of Object.entries({ contextTokenLimit, maximumContextTokens })) {
    if (value != null && (!Number.isSafeInteger(value) || value < 1)) {
      throw new Error(`Generator ${name} must be a positive safe integer.`);
    }
  }
  const hardRequestTokens = Math.min(maximumRequestTokens ?? Infinity, contextTokenLimit ?? Infinity, maximumContextTokens ?? Infinity);
  return { generator, maximumRequestTokens: Math.min(target, hardRequestTokens), hardRequestTokens, templateTokens,
    maximumReservedOutputTokens: Math.min(maximumReservedOutputTokens, generator?.outputTokenLimit ?? Infinity) };
}

export function prepareModelRequest(request, budget, estimatedOutputTokens = budget.maximumReservedOutputTokens) {
  const reservedOutputTokens = Math.min(estimatedOutputTokens, budget.maximumReservedOutputTokens,
    request.maxOutputTokens ?? Infinity);
  const prepared = { ...request };
  delete prepared.budgetDiagnostics;
  const inputTokens = measureModelInputTokens(prepared, budget.generator);
  const inputWithTemplate = inputTokens + (budget.templateTokens || 0);
  const totalTokens = inputWithTemplate + reservedOutputTokens;
  const hardLimit = budget.hardRequestTokens ?? Infinity;
  const budgetFailure = totalTokens > hardLimit
    ? `The complete request uses ${totalTokens} tokens including output reserve and template allowance, exceeding its ${hardLimit}-token hard limit.` : '';
  // The packing estimate does not cap provider replies. Only a declared
  // context window can further reduce the caller's or provider's output cap.
  if (!budgetFailure && Number.isFinite(hardLimit)) {
    prepared.maxOutputTokens = Math.min(request.maxOutputTokens ?? Infinity,
      budget.generator?.outputTokenLimit ?? Infinity, hardLimit - inputWithTemplate);
  }
  const budgetOverflow = !budgetFailure && totalTokens > budget.maximumRequestTokens
    ? `The complete request uses ${totalTokens} tokens including its output and template reserves, exceeding its ${budget.maximumRequestTokens}-token batching target.` : '';
  if (budgetOverflow) prepared.budgetDiagnostics = { estimatedRequestTokens: totalTokens, targetRequestTokens: budget.maximumRequestTokens };
  return { request: prepared, inputTokens, reservedOutputTokens, totalTokens, budgetFailure, budgetOverflow };
}

// Grow the trial prefix, then find the boundary without building every prefix.
export function fittingPrefix(values, fits) {
  let low = 0, high = 1;
  while (high <= values.length && fits(values.slice(0, high))) {
    if (high === values.length) return values;
    low = high;
    high = Math.min(high * 2, values.length);
  }
  while (high - low > 1) {
    const middle = Math.floor((high + low) / 2);
    if (fits(values.slice(0, middle))) low = middle;
    else high = middle;
  }
  return values.slice(0, low);
}

/** Measure the request built with its actual shared material. A single task can
 * use the available output allowance even when its estimated reply is larger. */
export function fitModelRequestBatch(items, prepare, budget) {
  const tested = new Map();
  const chosen = fittingPrefix(items, batch => {
    const prepared = prepare(batch);
    const packet = prepared.totalTokens === undefined
      ? prepareModelRequest(prepared.request, budget, prepared.estimatedOutputTokens) : prepared;
    tested.set(batch.length, { ...prepared, ...packet, items: batch });
    return !packet.budgetFailure && !packet.budgetOverflow && (batch.length === 1
      || (prepared.estimatedOutputTokens ?? 0) <= budget.maximumReservedOutputTokens);
  });
  return tested.get(chosen.length || 1);
}

// Keep relevance order when the packet is full. Skip a candidate only when it
// cannot fit even without the other optional material.
export function fitModelRequestContext(required, candidates, prepare) {
  let chosen = [], packet = prepare(required, chosen);
  if (packet.budgetFailure || packet.budgetOverflow) return { selected: chosen, packet };
  for (let start = 0; start < candidates.length;) {
    const tested = new Map();
    const prefix = fittingPrefix(candidates.slice(start), added => {
      const next = prepare(required, [...chosen, ...added]);
      tested.set(added.length, next);
      return !next.budgetFailure && !next.budgetOverflow;
    });
    if (prefix.length) {
      chosen = [...chosen, ...prefix];
      packet = tested.get(prefix.length);
    }
    start += prefix.length;
    if (start === candidates.length) break;
    const nextAlone = chosen.length ? prepare(required, [candidates[start]]) : tested.get(1);
    if (!nextAlone.budgetFailure && !nextAlone.budgetOverflow) break;
    start++;
  }
  return { selected: chosen, packet };
}

export function splitModelRequestItems(items, { smallerFirst = false } = {}) {
  if (items.length < 2) return [];
  const middle = smallerFirst ? Math.floor(items.length / 2) : Math.ceil(items.length / 2);
  return [items.slice(0, middle), items.slice(middle)];
}

export function modelRequestFailureKind(error) {
  if (['MEMORY_STRUCTURE_INPUT_TOO_LARGE', 'MEMORY_STATE_ANALYSIS_INPUT_TOO_LARGE', 'INPUT_EVENT_CHUNK_LIMIT'].includes(error?.code)) return 'input';
  if (['MAX_TOKENS', 'MEMORY_OUTPUT_LIMIT', 'MEMORY_STRUCTURE_OUTPUT_FULL'].includes(error?.code)) return 'output';
  if (error?.code === 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT') return 'malformed';
  return '';
}

/** Advance independent requests in order. Each adapter writes its own
 * results before returning unresolved work. Refresh may defer items that
 * depend on the current packet until its results have settled. */
export async function runModelRequestBatches(items, { prepare, budget, send, onFailure, refresh = work => work }) {
  const pending = [{ depth: 0, items, reason: 'initial' }];
  let sent = false;
  while (pending.length) {
    const { depth, items: current, reason } = pending.shift();
    const refreshed = await refresh(current, sent);
    const siblings = Array.isArray(refreshed) ? refreshed : refreshed.items;
    if (refreshed.deferred?.length) pending.unshift({ depth, reason, items: refreshed.deferred });
    if (!siblings.length) continue;
    const packet = fitModelRequestBatch(siblings, prepare, budget);
    const remainder = siblings.slice(packet.items.length);
    if (remainder.length) pending.unshift({ items: remainder, depth, reason: 'request-budget' });
    if (packet.budgetFailure) {
      await onFailure(packet.items, packet.budgetFailure);
      continue;
    }
    let outcome;
    sent = true;
    try { outcome = await send(packet, depth, { reason, budgetSplit: Boolean(remainder.length) }); }
    catch (error) { outcome = { remaining: packet.items, error }; }
    if (!outcome?.remaining?.length) continue;
    const { remaining, error, retryIndividually } = outcome;
    const kind = modelRequestFailureKind(error);
    const children = kind === 'input' || kind === 'output' || (kind === 'malformed' && depth === 0)
      ? splitModelRequestItems(remaining) : [];
    const retryGroups = retryIndividually && depth === 0 ? remaining.map(item => [item])
      : children.length ? children : kind === 'output' && remaining.length < packet.items.length ? [remaining] : [];
    if (retryGroups.length) pending.unshift(...retryGroups.map(items => ({
      items, depth: depth + 1, reason: outcome.reason || error?.code || 'invalid-result',
    })));
    else await onFailure(remaining, error);
  }
}

// The work owner defines how to partition its scope. This runner owns budget
// failures, checkpoints and retries, never the meaning of a comparison pair.
export async function runCheckpointedModelParts({ parts, prepare, execute, checkpoint,
  partition, onSplit = () => {}, settlePartial = false }) {
  const split = (part, index, error, { beforeExecution = false, required = true } = {}) => {
    const kind = modelRequestFailureKind(error);
    const limitedRetry = settlePartial && (kind === 'malformed' || kind === 'output');
    const children = limitedRetry && part.outputRetried ? [] : partition(part, { beforeExecution });
    if (!children.length) {
      if (!required) return false;
      part.status = 'blocked'; part.error = error.message; part.errorCode = error.code;
      if (error.diagnostics) part.providerDiagnostics = error.diagnostics;
      checkpoint(); return false;
    }
    if (limitedRetry || part.outputRetried) for (const child of children) child.outputRetried = true;
    onSplit(part, children);
    part.status = 'partitioned'; part.error = error.message;
    parts.splice(index + 1, 0, ...children); checkpoint(); return true;
  };
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (['completed', 'blocked', 'partitioned'].includes(part.status)) continue;
    let prepared;
    try {
      prepared = await prepare(part);
    } catch (error) {
      if (modelRequestFailureKind(error) !== 'input') throw error;
      split(part, index, error, { beforeExecution: true });
      continue;
    }
    if (prepared.budgetOverflow && split(part, index, new Error(prepared.budgetOverflow), { beforeExecution: true, required: false })) continue;
    try { part.result = await execute(part, prepared); }
    catch (error) {
      const kind = modelRequestFailureKind(error);
      if (!kind || (kind === 'malformed' && !settlePartial)) throw error;
      split(part, index, error);
      continue;
    }
    part.status = "completed";
    checkpoint();
  }
  return parts;
}
