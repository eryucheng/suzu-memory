import assert from "node:assert/strict";
import test from "node:test";

import { createOpenAiCompatibleEmbeddingProvider } from "../src/index.mjs";

test('only the indexing call can preserve good positions from a partially invalid vector response', async () => {
  const provider = createOpenAiCompatibleEmbeddingProvider({ baseUrl: 'https://example.test/v1', apiKey: 'fixture',
    model: 'embedding-test', fetchImplementation: async () => new Response(JSON.stringify({ data: [
      { index: 1, embedding: [0, 0] }, { index: 0, embedding: [1, 0] },
    ], usage: { prompt_tokens: 2 } })) });
  await assert.rejects(() => provider.embedMany(['first', 'second']), /零向量/u);
  const result = await provider.embedMany(['first', 'second'], { allowPartialVectors: true });
  assert.deepEqual(result.vectors, [Float32Array.of(1, 0), null]);
  assert.equal(result.usage.prompt_tokens, 2);
});

test("OpenAI compatible embedding provider supports ordered batches without breaking single queries", async () => {
  const requests = [];
  const provider = createOpenAiCompatibleEmbeddingProvider({
    baseUrl: "https://example.test/v1",
    apiKey: "test-key",
    model: "embedding-test",
    dimensions: 3,
    fetchImplementation: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      const inputs = JSON.parse(options.body).input;
      return new Response(JSON.stringify({
        model: "embedding-test",
        data: inputs.map((_, index) => ({
          index: inputs.length - index - 1,
          embedding: [inputs.length - index, 1, 0],
        })).reverse(),
        usage: { prompt_tokens: inputs.length },
      }), {
        status: 200,
        headers: { "content-type": "application/json", "x-request-id": "request-1" },
      });
    },
  });

  const batch = await provider.embedMany(["甲", "乙"]);
  assert.equal(batch.vectors.length, 2);
  assert.equal(batch.vectors[0].length, 3);
  assert.ok(Math.abs(batch.vectors[0][0] - 1 / Math.sqrt(2)) < 1e-6);
  assert.ok(Math.abs(batch.vectors[1][0] - 2 / Math.sqrt(5)) < 1e-6);
  assert.equal(batch.requestId, "request-1");
  assert.deepEqual(requests[0].body, {
    model: "embedding-test",
    input: ["甲", "乙"],
    dimensions: 3,
  });

  const single = await provider("丙");
  assert.equal(single.vector.length, 3);
  assert.equal(single.vectors.length, 1);
  assert.equal(provider.model, "embedding-test");
  assert.equal(provider.dimensions, 3);
});

test('rejects ambiguous batches and unusable vectors while retaining the charged response', async () => {
  for (const data of [
    [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }],
    [{ index: 0, embedding: [1, 0] }, { index: 2, embedding: [0, 1] }],
    [{ index: 0, embedding: [1, 0] }, { embedding: [0, 1] }],
    [{ index: 0, embedding: [0, 0] }, { index: 1, embedding: [0, 1] }],
  ]) {
    const provider = createOpenAiCompatibleEmbeddingProvider({
      baseUrl: 'https://example.test/v1', apiKey: 'test-key', model: 'embedding-test',
      fetchImplementation: async () => new Response(JSON.stringify({
        data, model: 'embedding-test', usage: { prompt_tokens: 17, total_tokens: 17 },
      }), { headers: { 'x-request-id': 'charged-invalid-response' } }),
    });
    await assert.rejects(provider.embedMany(['Caroline likes swimming.', 'Melanie likes hiking.']), error => {
      assert.match(error.message, /index|向量/u);
      assert.deepEqual(error.usage, { prompt_tokens: 17, total_tokens: 17 });
      assert.equal(error.model, 'embedding-test');
      assert.equal(error.requestId, 'charged-invalid-response');
      return true;
    });
  }
});

test('embedding retries a connection reset and rate limit while preserving the successful receipt', async () => {
  const bodies = [];
  const provider = createOpenAiCompatibleEmbeddingProvider({
    baseUrl: 'https://example.test/v1', apiKey: 'test-key', model: 'embedding-test', transportRetryDelayMs: 0,
    fetchImplementation: async (_url, { body }) => {
      bodies.push(body);
      if (bodies.length === 1) throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
      if (bodies.length === 2) return new Response('busy', { status: 429 });
      return Response.json({ data: [{ index: 0, embedding: [0, 2] }], usage: { prompt_tokens: 3 } },
        { headers: { 'x-request-id': 'embedding-after-retry' } });
    },
  });
  const result = await provider('same evidence');
  assert.equal(bodies.length, 3);
  assert.equal(new Set(bodies).size, 1);
  assert.equal(result.requestId, 'embedding-after-retry');
  assert.equal(result.metadata.transportAttempts, 3);
  assert.deepEqual([...result.vector], [0, 1]);
});

test('embedding gives up after its bounded retry budget and does not retry an invalid request', async () => {
  for (const status of [400, 503]) {
    let calls = 0;
    const provider = createOpenAiCompatibleEmbeddingProvider({
      baseUrl: 'https://example.test/v1', apiKey: 'test-key', model: 'embedding-test',
      maximumTransportAttempts: 2, transportRetryDelayMs: 0,
      fetchImplementation: async () => {
        calls++;
        return Response.json({ error: { message: 'Embedding unavailable for this request.' } }, { status });
      },
    });
    await assert.rejects(provider('evidence'), error => status === 503
      ? error.code === 'MEMORY_PROVIDER_TRANSPORT_EXHAUSTED' && error.transportAttempts === 2
      : error.message.includes('HTTP') || error.message.includes('400'));
    assert.equal(calls, status === 503 ? 2 : 1);
  }
});
