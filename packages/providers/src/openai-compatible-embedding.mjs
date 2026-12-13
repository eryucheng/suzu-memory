import { openAiCompatibleEndpoint } from "./openai-compatible-url.mjs";
import { providerHttpMessage, requestCompatibleJson, responseHeader } from "./openai-compatible-transport.mjs";

function clean(value) {
  return String(value ?? "").trim();
}

export function normalizeEmbeddingVector(input, source = "API") {
  const vector = Float32Array.from(Array.isArray(input) || input instanceof Float32Array ? input : []);
  if (!vector.length || vector.some((value) => !Number.isFinite(value))) {
    throw new Error(`Embedding ${source} 返回了无效向量。`);
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (!norm) throw new Error(`Embedding ${source} 返回了零向量。`);
  for (let index = 0; index < vector.length; index += 1) vector[index] /= norm;
  return vector;
}

export function createOpenAiCompatibleEmbeddingProvider({
  baseUrl,
  type = "",
  endpoint = "embeddings",
  apiKey = "",
  apiKeyEnv = "",
  model,
  dimensions = 0,
  modelAliases = [],
  timeoutMs = 30_000,
  maximumTransportAttempts,
  transportRetryDelayMs,
  extraHeaders = {},
  extraBody = {},
  fetchImplementation = globalThis.fetch,
} = {}) {
  if (!clean(baseUrl)) throw new Error("Embedding provider 需要 baseUrl。");
  if (!clean(model)) throw new Error("Embedding provider 需要 model。");
  if (typeof fetchImplementation !== "function") throw new Error("当前运行时没有 fetch。");
  const fixed = structuredClone({ baseUrl, type, endpoint, model: clean(model), dimensions, extraBody, extraHeaders });
  const describeRequest = inputs => {
    const texts = (Array.isArray(inputs) ? inputs : [inputs]).map((text) => String(text || ""));
    if (!texts.length || texts.some((text) => !text.trim())) {
      throw new Error("Embedding provider 需要非空文本。");
    }
    return { url: openAiCompatibleEndpoint(fixed.baseUrl, fixed.endpoint, fixed.type),
      body: { ...fixed.extraBody, model: fixed.model, input: texts,
        ...(Number(fixed.dimensions) > 0 ? { dimensions: Number(fixed.dimensions) } : {}) } };
  };
  async function requestEmbeddings(inputs, { signal, allowPartialVectors = false } = {}) {
    signal?.throwIfAborted();
    const actual = describeRequest(inputs);
    const texts = actual.body.input;
    const secret = clean(apiKey) || clean(process.env[clean(apiKeyEnv)]);
    if (!secret) throw new Error("Embedding API Key 未配置。");
    const { response, envelope: parsed, transportAttempts } = await requestCompatibleJson({
      url: actual.url, fetchImpl: fetchImplementation, body: JSON.stringify(actual.body), signal,
      timeoutMs: Math.max(1, Number(timeoutMs)), label: "Embedding", maximumTransportAttempts, transportRetryDelayMs,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
        ...fixed.extraHeaders,
      },
    });
    const receipt = {
      model: parsed.model || fixed.model,
      usage: parsed.usage || {},
      requestId: responseHeader(response, "x-request-id") || parsed.request_id || "",
      metadata: { provider: "openai-compatible", transportAttempts },
    };
    try {
      if (!response.ok) throw new Error(providerHttpMessage(parsed, response.status, "Embedding"));
      const data = Array.isArray(parsed?.data) ? [...parsed.data] : [];
      if (data.length !== texts.length) {
        throw new Error(`Embedding API 应返回 ${texts.length} 个向量，实际返回 ${data.length} 个。`);
      }
      const indices = new Set(data.map(item => item?.index));
      if (indices.size !== texts.length || [...indices].some(index => !Number.isInteger(index) || index < 0 || index >= texts.length)) {
        throw new Error("Embedding API 返回的 index 未完整对应输入文本。");
      }
      data.sort((left, right) => left.index - right.index);
      const vectors = data.map(item => {
        try { return normalizeEmbeddingVector(item.embedding); }
        catch (error) {
          if (!allowPartialVectors) throw error;
          return null;
        }
      });
      return {
        ...receipt,
        vectors,
      };
    } catch (error) {
      Object.assign(error, receipt);
      throw error;
    }
  }

  const embed = async function embed(text, context) {
    const response = await requestEmbeddings([text], context);
    return {
      ...response,
      vector: response.vectors[0],
    };
  };
  embed.embedMany = requestEmbeddings;
  embed.describeRequest = describeRequest;
  embed.model = clean(model);
  embed.modelAliases = Array.isArray(modelAliases) ? modelAliases.map(clean) : [];
  embed.dimensions = Math.max(0, Math.trunc(Number(dimensions) || 0));
  return embed;
}
