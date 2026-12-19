import { setTimeout as wait } from 'node:timers/promises';

const clean = value => String(value ?? '').trim();

export const MAX_PROVIDER_HTTP_MESSAGE_CHARS = 2_000;

export function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

export function requireBoundedInteger(value, fallback, minimum, maximum, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be an integer between ${minimum} and ${maximum}, got ${String(value)}.`);
  }
  return value;
}

function retryableHttpStatus(status) {
  return [408, 425, 429].includes(status) || (status >= 500 && status < 600 && status !== 501);
}

export function responseHeader(response, name) {
  return clean(response?.headers?.get?.(name));
}

export function providerHttpMessage(payload, status, label) {
  const rawMessage = clean(payload?.error?.message || payload?.message);
  const message = rawMessage.length > MAX_PROVIDER_HTTP_MESSAGE_CHARS
    ? `${rawMessage.slice(0, MAX_PROVIDER_HTTP_MESSAGE_CHARS)}…（原长 ${rawMessage.length} 字，已截断）`
    : rawMessage;
  return `${label} API 请求失败（${status}）${message ? `：${message}` : '。'}`;
}

function transportError(message, attempt, maximumAttempts, diagnostics) {
  return Object.assign(new Error(message), { code: 'MEMORY_PROVIDER_TRANSPORT_EXHAUSTED',
    transportAttempts: attempt, maximumTransportAttempts: maximumAttempts, diagnostics });
}

/** Retries the HTTP exchange. The task owns decoding and validating a successful envelope. */
export async function requestCompatibleJson({ url, fetchImpl, headers, body, signal, timeoutMs, label,
  maximumTransportAttempts, transportRetryDelayMs }) {
  const maximumAttempts = boundedInteger(maximumTransportAttempts, 3, 1, 5);
  const retryDelay = boundedInteger(transportRetryDelayMs, 500, 0, 30_000);
  for (let attempt = 1; attempt <= maximumAttempts; attempt++) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const attemptSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let response, envelope, failure;
    let bodyText = '';
    let retryable = true;
    try {
      response = await fetchImpl(url, { method: 'POST', headers, body, signal: attemptSignal });
      const hasText = typeof response.text === 'function';
      if (hasText) bodyText = await response.text();
      try { envelope = hasText ? JSON.parse(bodyText.replace(/^\uFEFF/u, '')) : await response.json(); }
      catch (error) { if (attemptSignal.aborted || !(error instanceof SyntaxError)) throw error; }
    } catch (error) {
      const timedOut = controller.signal.aborted;
      const message = timedOut ? `${label} API 请求超过 ${timeoutMs}ms。`
        : `无法连接${label} API：${clean(error?.message) || '未知网络错误'}`;
      const status = Number(response?.status) || 0;
      failure = transportError(`${message}（已尝试 ${attempt} 次）`, attempt, maximumAttempts,
        { kind: timedOut ? 'timeout' : 'network', ...(status ? { status } : {}) });
      retryable = !response || response.ok || retryableHttpStatus(status);
    } finally {
      clearTimeout(timer);
    }
    signal?.throwIfAborted();
    if (!failure) {
      const status = Number(response.status) || 0;
      const requestId = responseHeader(response, 'x-request-id') || responseHeader(response, 'x-dashscope-request-id');
      const retryableStatus = retryableHttpStatus(status);
      if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
        const contentType = responseHeader(response, 'content-type') || 'unknown';
        const details = `status=${status}，attempt=${attempt}/${maximumAttempts}，contentType=${contentType}，responseCharacters=${bodyText.length}`
          + (requestId ? `，requestId=${requestId}` : '');
        failure = transportError(`${label} API 返回的不是有效响应 JSON（${details}）。`, attempt, maximumAttempts,
          { kind: 'invalid-response-envelope', status, contentType, responseCharacters: bodyText.length, requestId });
        retryable = response.ok || retryableStatus;
      } else if (!response.ok && retryableStatus) {
        const message = providerHttpMessage(envelope, status, label);
        failure = transportError(attempt > 1 ? `${message}（已尝试 ${attempt} 次）` : message, attempt, maximumAttempts,
          { kind: 'retryable-http-status', status, requestId });
      } else return { response, envelope, transportAttempts: attempt };
    }
    if (!retryable || attempt === maximumAttempts) throw failure;
    await wait(retryDelay * attempt, undefined, { signal });
  }
}
