import { requireBoundedInteger, responseHeader, providerHttpMessage, requestCompatibleJson } from './openai-compatible-transport.mjs';
import { normalizeOpenAiCompatibleBaseUrl, openAiCompatibleEndpoint } from './openai-compatible-url.mjs';
import { renderModelContract } from './model-contract.mjs';

export const DEFAULT_GENERATION_MAX_OUTPUT_TOKENS = 32_768;
export const MAXIMUM_GENERATION_MAX_OUTPUT_TOKENS = 262_144;
const MINIMUM_GENERATION_MAX_OUTPUT_TOKENS = 256;
const DEFAULT_GENERATION_TIMEOUT_MS = 180_000;
const MINIMUM_GENERATION_TIMEOUT_MS = 1_000;
const MAXIMUM_GENERATION_TIMEOUT_MS = 600_000;

function schemaDeclaresType(schema) {
  if (!schema || typeof schema !== 'object') return false;
  if (Object.hasOwn(schema.properties || {}, 'type')) return true;
  if (Array.isArray(schema.required) && schema.required.includes('type')) return true;
  return Array.isArray(schema.anyOf) && schema.anyOf.some(schemaDeclaresType);
}

function stripJsonObjectTypeEcho(output, request) {
  if (!output || typeof output !== 'object' || Array.isArray(output) || output.type !== 'json_object') return output;
  if (schemaDeclaresType(request?.modelSchema) || schemaDeclaresType(request?.schema)) return output;
  const { type: ignored, ...rest } = output;
  return rest;
}

function modelReceipt(request, information, output) {
  const cleaned = stripJsonObjectTypeEcho(output, request);
  const { decodeOutput } = request;
  const receipt = { ...information, output: decodeOutput ? decodeOutput(cleaned, information.metadata.responseFormat) : cleaned };
  if (decodeOutput) Object.defineProperty(receipt, Symbol.for('@suzu-memory/decoded-model-output'), { value: decodeOutput });
  return receipt;
}

function clean(value) {
  return String(value ?? '').trim();
}

function jsonName(value) {
  return clean(value).replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 64) || 'memory_analysis';
}

export function openAiCompatibleChatEndpoint(baseUrl, type = '', endpoint = '') {
  const normalized = normalizeOpenAiCompatibleBaseUrl(baseUrl, type);
  if (clean(endpoint)) return openAiCompatibleEndpoint(normalized, endpoint, type);
  const parsed = new URL(normalized);
  if (parsed.pathname.endsWith('/chat/completions')) return parsed.toString();
  if (parsed.pathname.endsWith('/v1')) return openAiCompatibleEndpoint(normalized, 'chat/completions');
  return openAiCompatibleEndpoint(normalized, 'v1/chat/completions');
}

function anthropicMessagesEndpoint(baseUrl) {
  let parsed;
  try { parsed = new URL(clean(baseUrl)); }
  catch { throw new Error('Provider API 地址必须是 HTTP(S) URL。'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Provider API 地址必须是 HTTP(S) URL。');
  const pathname = parsed.pathname.replace(/\/+$/u, '');
  if (!pathname.endsWith('/v1/messages')) parsed.pathname = pathname + '/v1/messages';
  return parsed.toString();
}

function jsonText(value) {
  return clean(value).replace(/^\uFEFF/u, '').replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim();
}

function leadingJsonObject(text) {
  if (!text.startsWith('{')) return null;
  const closing = [];
  let quoted = false, escaped = false, end = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{' || char === '[') closing.push(char === '{' ? '}' : ']');
    else if (char === '}' || char === ']') {
      if (closing.pop() !== char) return null;
      if (!closing.length) { end = index + 1; break; }
    }
  }
  if (!end || end >= text.length) return null;
  const rawTrailing = text.slice(end);
  let trailing = rawTrailing.trim();
  const closedFence = trailing.startsWith('```');
  if (closedFence) trailing = trailing.slice(3).trim();
  else if (!/^\s/u.test(rawTrailing)) return null;
  if (trailing && (/^[,:{}[\]"]/u.test(trailing) || /[{}]/u.test(trailing)
    || /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/u.test(trailing))) return null;
  const parsed = JSON.parse(text.slice(0, end));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

function parseJsonContent(value, english) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  const text = jsonText(value);
  if (!text) throw Object.assign(new Error(english ? 'The memory provider returned no structured content.' : '记忆处理 API 没有返回结构化内容。'),
    { code: 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT' });
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(english ? 'The response must be a JSON object.' : '顶层必须是 JSON 对象');
    }
    return parsed;
  } catch (cause) {
    try {
      const recovered = leadingJsonObject(text);
      if (recovered) return recovered;
    } catch {
      // Preserve the original strict JSON parse failure.
    }
    const error = new Error((english ? 'The memory provider did not return valid JSON: ' : '记忆处理 API 返回的不是有效 JSON：') + cause.message, { cause });
    error.code = 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT';
    Object.defineProperty(error, 'rawOutput', { value });
    throw error;
  }
}

function completionContent(payload, anthropicCompatible) {
  if (anthropicCompatible) return (payload?.content || []).filter(block => block.type === 'text').map(block => block.text).join('');
  const content = payload?.choices?.[0]?.message?.content;
  return Array.isArray(content) ? content.map(part => part?.text ?? part?.content ?? '').join('') : content;
}

// Preserve complete task fields and array entries when the provider stops at its output limit.
function completedJsonFields(value) {
  const text = jsonText(value);
  if (!text.startsWith('{')) return null;
  const closing = [];
  let quoted = false, escaped = false, end = 0, suffix = '';
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{' || char === '[') closing.push(char === '{' ? '}' : ']');
    else if (char === '}' || char === ']') {
      if (closing.pop() !== char || !closing.length) break;
    }
    if ((char === ',' || char === '}' || char === ']')
      && (closing.length === 1 || (closing.length === 2 && closing[1] === ']'))) {
      end = char === ',' ? index : index + 1;
      suffix = closing.toReversed().join('');
    }
  }
  if (!end) return null;
  try { return JSON.parse(text.slice(0, end) + suffix); }
  catch { return null; }
}

export function createOpenAiCompatibleStructuredGenerator({
  connection = {},
  fetchImpl = globalThis.fetch,
  timeoutMs,
  maxOutputTokens,
  getSignal,
} = {}) {
  const apiKey = clean(connection.apiKey || connection.key);
  const model = clean(connection.model);
  const anthropicCompatible = clean(connection.type).toLowerCase() === 'anthropic-compatible';
  const endpoint = anthropicCompatible ? anthropicMessagesEndpoint(connection.baseUrl)
    : openAiCompatibleChatEndpoint(connection.baseUrl, connection.type, connection.endpoint);
  if (!apiKey) throw new Error('记忆处理 API 缺少可用密钥。');
  if (!model) throw new Error('记忆处理 API 缺少文字模型名称。');
  if (typeof fetchImpl !== 'function') throw new Error('记忆处理 API 缺少 HTTP 客户端。');
  const rawTimeoutMs = timeoutMs !== undefined ? timeoutMs : connection.timeoutMs;
  const requestTimeoutMs = requireBoundedInteger(
    rawTimeoutMs,
    DEFAULT_GENERATION_TIMEOUT_MS,
    MINIMUM_GENERATION_TIMEOUT_MS,
    MAXIMUM_GENERATION_TIMEOUT_MS,
    'timeoutMs',
  );
  const outputLimit = requireBoundedInteger(
    maxOutputTokens,
    DEFAULT_GENERATION_MAX_OUTPUT_TOKENS,
    MINIMUM_GENERATION_MAX_OUTPUT_TOKENS,
    MAXIMUM_GENERATION_MAX_OUTPUT_TOKENS,
    'maxOutputTokens',
  );
  const tokenCaches = new WeakMap();
  const extraBody = connection.extraBody && typeof connection.extraBody === 'object' && !Array.isArray(connection.extraBody)
    ? { ...connection.extraBody } : {};
  delete extraBody.tools;
  delete extraBody.tool_choice;
  delete extraBody.response_format;

  const buildPayload = ({ input, modelInput, systemPrompt, promptLanguage, schema, modelSchema, maxOutputTokens: requestOutputLimit } = {}) => {
    const schemaInstruction = promptLanguage === 'en'
      ? 'Return one compact single-line JSON object matching Output without line breaks or indentation. ? marks optional keys. Choose one alternative at |. Objects allow only listed keys unless ... is shown.'
      : '按 Output 返回一个单行紧凑 JSON 对象（不要换行和缩进空格）。? 表示可选字段，| 分隔的形式选一种。对象按列出的字段填写，... 表示允许其他字段。';
    const system = `${clean(systemPrompt)}\n\n${schemaInstruction}\n${renderModelContract(modelSchema ?? schema ?? {})}`;
    const content = String(modelInput ?? input ?? '');
    const maxTokens = requireBoundedInteger(requestOutputLimit, outputLimit, 1, outputLimit, 'maxOutputTokens');
    const payload = { ...extraBody, model, temperature: 0, max_tokens: maxTokens };
    return anthropicCompatible ? { ...payload, system, messages: [{ role: 'user', content }] }
      : { ...payload, messages: [{ role: 'system', content: system }, { role: 'user', content }],
        response_format: { type: 'json_object' } };
  };
  const generate = async function generate(request = {}) {
    const { signal } = request;
    const english = request.promptLanguage === 'en';
    const signals = [signal, getSignal?.()].filter(Boolean);
    const operationSignal = signals.length ? AbortSignal.any(signals) : undefined;
    operationSignal?.throwIfAborted();
    const started = Date.now();
    const payload = buildPayload(request);
    const { response, envelope, transportAttempts } = await requestCompatibleJson({
      url: endpoint, fetchImpl, body: JSON.stringify(payload), signal: operationSignal,
      timeoutMs: requestTimeoutMs, label: '记忆处理',
      maximumTransportAttempts: connection.maximumTransportAttempts,
      transportRetryDelayMs: connection.transportRetryDelayMs,
      headers: {
        ...(connection.extraHeaders && typeof connection.extraHeaders === 'object'
          && !Array.isArray(connection.extraHeaders) ? connection.extraHeaders : {}),
        ...(anthropicCompatible
          ? (clean(connection.authMode).toLowerCase() === 'auth-token'
            ? { Authorization: 'Bearer ' + apiKey, 'anthropic-version': '2023-06-01' }
            : { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' })
          : { Authorization: 'Bearer ' + apiKey }),
        'Content-Type': 'application/json',
        'User-Agent': 'suzu-memory/0.1',
      },
    });
    if (!response.ok) throw Object.assign(new Error(providerHttpMessage(envelope, response.status, '记忆处理')), { status: response.status });

    const finishReason = anthropicCompatible ? envelope.stop_reason : envelope.choices?.[0]?.finish_reason;
    const responseInfo = {
      usage: envelope.usage || {},
      model: clean(envelope.model) || model,
      requestId: clean(envelope.id) || responseHeader(response, 'x-request-id') || responseHeader(response, 'x-dashscope-request-id'),
      durationMs: Date.now() - started,
      metadata: {
        provider: clean(connection.name || connection.provider || connection.type) || 'OpenAI Compatible',
        responseFormat: 'json-object',
        schemaName: jsonName(request.schemaName ?? 'memory-analysis-v1'),
        transportAttempts,
        ...(request.budgetDiagnostics && { budgetDiagnostics: request.budgetDiagnostics }),
      },
    };
    try {
      const content = completionContent(envelope, anthropicCompatible);
      if (['length', 'max_tokens'].includes(finishReason)) {
        responseInfo.metadata.outputTruncated = true;
        let rawPartial = null;
        try { rawPartial = parseJsonContent(content, english); }
        catch { rawPartial = completedJsonFields(content); }
        let partialOutput = null;
        let partialDecodeError;
        let partialDecoded = false;
        if (rawPartial && typeof rawPartial === 'object' && !Array.isArray(rawPartial)) {
          const cleaned = stripJsonObjectTypeEcho(rawPartial, request);
          if (request.decodeOutput) {
            try {
              partialOutput = request.decodeOutput(cleaned, responseInfo.metadata.responseFormat);
              partialDecoded = true;
            } catch (decodeError) {
              partialOutput = null;
              partialDecodeError = decodeError;
            }
          } else {
            partialOutput = cleaned;
          }
        }
        const error = Object.assign(new Error('Memory provider output reached the configured token limit.'), {
          code: 'MAX_TOKENS',
          outputTruncated: true,
          rawOutput: content,
          partialOutput,
          ...(partialDecodeError !== undefined && { partialDecodeError }),
          diagnostics: { kind: 'output-limit', finishReason, maxOutputTokens: payload.max_tokens },
        });
        if (partialDecoded) {
          Object.defineProperty(error, Symbol.for('@suzu-memory/decoded-model-output'), { value: request.decodeOutput });
        }
        throw error;
      }
      return modelReceipt(request, responseInfo, parseJsonContent(content, english));
    } catch (error) {
      Object.assign(error, responseInfo);
      throw error;
    }
  };
  generate.supportsCombinedConsolidation = true;
  generate.supportsPlannedOrganization = true;
  generate.measureRequest = request => JSON.stringify(buildPayload(request)).length;
  generate.measureInputTokens = (request, count, { cacheStableText = false } = {}) => {
    const payload = buildPayload(request);
    let cache = tokenCaches.get(count);
    if (cacheStableText && !cache) tokenCaches.set(count, cache = new Map());
    const stableCount = cacheStableText ? text => {
      if (cache.has(text)) return cache.get(text);
      const tokens = count(text);
      if (cache.size >= 64) cache.delete(cache.keys().next().value);
      cache.set(text, tokens);
      return tokens;
    } : count;
    return stableCount(payload.system ?? '') + payload.messages.reduce((total, { role, content }) => total + stableCount(role)
      + (role === 'system' ? stableCount(content) : count(content)), 0);
  };
  generate.outputTokenLimit = outputLimit;
  return generate;
}
