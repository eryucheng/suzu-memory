import assert from "node:assert/strict";
import test from "node:test";

import {
  createOpenAiCompatibleStructuredGenerator,
  DEFAULT_GENERATION_MAX_OUTPUT_TOKENS,
  MAX_PROVIDER_HTTP_MESSAGE_CHARS,
  MAXIMUM_GENERATION_MAX_OUTPUT_TOKENS,
  providerHttpMessage,
} from "../src/index.mjs";

test('cached token measurement is exact across schema and system changes', () => {
  for (const type of ['openai-compatible', 'anthropic-compatible']) {
    const generator = createOpenAiCompatibleStructuredGenerator({ connection: { type, model: 'fixture',
      baseUrl: 'https://fixture.test', apiKey: 'fixture', structuredOutputMode: 'strict-tool' } });
    const request = { systemPrompt: 'Read the evidence.', input: 'One item.',
      schema: { type: 'object', properties: { answer: { type: 'string' } }, required: [] } };
    const receipts = [];
    const count = text => { receipts.push(text); return [...text].length; };
    const measure = () => generator.measureInputTokens(request, count, { cacheStableText: true });
    assert.equal(measure(), generator.measureInputTokens(request, text => [...text].length));
    receipts.length = 0;
    measure();
    assert.deepEqual(receipts, [request.input]);
    request.schema.properties.answer.description = 'Use the source wording.';
    request.systemPrompt = 'Read the source before answering.';
    assert.equal(measure(), generator.measureInputTokens(request, text => [...text].length));
    assert.ok(receipts.some(text => text.includes(request.systemPrompt)));
    assert.ok(receipts.some(text => text.includes(request.schema.properties.answer.description)));
  }
});

function response(payload, { status = 200, headers = {} } = {}) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] || "" },
    text: async () => body,
    json: async () => payload,
  };
}

test('model contract preserves ordered fields, shared shapes and output constraints', async () => {
  const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
  const reference = { ...object({ ref: { type: 'string', pattern: '^P[1-9]\\d*$' } }), title: 'PersonRef' };
  const schema = object({ actor: reference, related: { type: 'array', items: reference, minItems: 1, maxItems: 2, uniqueItems: true },
    status: { type: ['string', 'null'], enum: ['known', null] },
    note: { type: 'string', minLength: 1, description: 'Use the source wording.' },
    score: { type: 'number', minimum: 0, maximum: 1 },
  }, ['actor', 'related', 'status', 'score']);
  const modelSchema = structuredClone(schema);
  const original = structuredClone(modelSchema);
  let payload;
  const generate = createOpenAiCompatibleStructuredGenerator({ connection: { baseUrl: 'https://fixture.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return response({ choices: [{ message: { content: '{"actor":{"ref":"P1"},"related":[{"ref":"P2"}],"status":null,"score":1}' } }] });
    } });
  const request = { promptLanguage: 'en', systemPrompt: 'Read the source.', input: 'evidence',
    schema: { ...schema, properties: { ...schema.properties, serverOnly: { type: 'string' } } }, modelSchema };
  await generate(request);
  const system = payload.messages[0].content;
  assert.match(system, /PersonRef = \{ ref: [A-Za-z]+ \}/u);
  assert.ok(system.includes(JSON.stringify(reference.properties.ref.pattern)));
  assert.equal(system.match(/\^P\[1-9\]/gu).length, 1);
  assert.match(system, /Output = \{\n  actor: PersonRef\n  related: Array<PersonRef> \(1–2 items\) \(unique\)\n  status: "known" \| null\n  note\?: nonempty string \/\* Use the source wording\. \*\/\n  score: number \(0–1\)\n\}/u);
  assert.doesNotMatch(system, /serverOnly|"required"|additionalProperties/u);
  assert.deepEqual(payload.response_format, { type: 'json_object' });
  assert.deepEqual(modelSchema, original);
});

test('the provider reports interrupted success bodies as network errors and never retries 501', async () => {
  let calls = 0;
  const makeGenerator = fetchImpl => createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://api.example.test/v1', model: 'fixture', apiKey: 'fixture',
      maximumTransportAttempts: 2, transportRetryDelayMs: 0 },
    fetchImpl,
  });
  const interrupted = makeGenerator(async () => {
    calls++;
    return { ...response({}), text: async () => { throw new Error('Body stream closed.'); } };
  });
  await assert.rejects(interrupted({ input: 'evidence' }), error =>
    error.diagnostics.kind === 'network' && error.diagnostics.status === 200 && error.transportAttempts === 2);
  assert.equal(calls, 2);

  calls = 0;
  const unsupported = makeGenerator(async () => {
    calls++;
    return response({ error: { message: 'Endpoint unavailable.' } }, { status: 501 });
  });
  await assert.rejects(unsupported({ input: 'evidence' }), /501/u);
  assert.equal(calls, 1);
});

test('generation timeout covers response bodies and retries with a fresh request deadline', async () => {
  for (const maximumTransportAttempts of [1, 2]) {
    let calls = 0;
    let aborted = 0;
    const generate = createOpenAiCompatibleStructuredGenerator({ timeoutMs: 1000,
      connection: { baseUrl: 'https://api.example.test/v1', model: 'fixture', apiKey: 'secret',
        maximumTransportAttempts, transportRetryDelayMs: 0 },
      fetchImpl: async (_url, { signal }) => {
        calls++;
        const valid = { choices: [{ message: { content: '{"ok":true}' } }] };
        if (calls > 1) return response(valid);
        return { ...response(valid), text: () => new Promise((resolve, reject) => {
          const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(JSON.stringify(valid)); }, 1100);
          const abort = () => { clearTimeout(timer); aborted++; reject(signal.reason); };
          signal.addEventListener('abort', abort, { once: true });
        }) };
      },
    });
    if (maximumTransportAttempts === 1) {
      await assert.rejects(generate({ input: 'evidence' }), error => error.code === 'MEMORY_PROVIDER_TRANSPORT_EXHAUSTED'
        && error.diagnostics.kind === 'timeout');
    } else assert.deepEqual((await generate({ input: 'evidence' })).output, { ok: true });
    assert.equal(calls, maximumTransportAttempts);
    assert.equal(aborted, 1);
  }
});

test('caller cancellation stops response reads and every transport retry wait', { timeout: 3000 }, async () => {
  for (const phase of ['body', 'network', 'envelope', 'http']) {
    const controller = new AbortController();
    const reason = new DOMException('User cancelled generation.', 'AbortError');
    let started;
    const entered = new Promise(resolve => { started = resolve; });
    let calls = 0, requestSignal;
    const generate = createOpenAiCompatibleStructuredGenerator({
      connection: { baseUrl: 'https://provider.invalid', model: 'fixture', apiKey: 'fixture', transportRetryDelayMs: 5000 },
      fetchImpl: async (_url, { signal }) => {
        calls++;
        requestSignal = signal;
        if (phase === 'body') return { ...response({}), text: () => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          started();
        }) };
        started();
        if (phase === 'network') throw new Error('Connection interrupted');
        return response(phase === 'envelope' ? 'not-json' : {}, { status: phase === 'http' ? 503 : 200 });
      },
    });
    const pending = generate({ input: 'evidence', signal: controller.signal });
    const rejected = assert.rejects(pending, { name: 'AbortError' });
    await entered;
    // Give the completed transport failure a turn to enter its retry wait.
    await new Promise(resolve => setImmediate(resolve));
    controller.abort(reason);
    assert.equal(requestSignal.aborted, true, phase);
    await rejected;
    assert.equal(calls, 1, phase);
    await assert.rejects(generate({ signal: controller.signal }), { name: 'AbortError' });
    assert.equal(calls, 1, 'An already cancelled request must not be sent.');
  }
});

for (const explicitLimit of [undefined, 17]) test(`output truncation is a typed failure without a transport retry at ${explicitLimit ?? 'the provider default'}`, async () => {
  let calls = 0;
  const maximum = explicitLimit ?? 32_768;
  const generate = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://api.example.test/v1', model: 'fixture', apiKey: 'secret' },
    maxOutputTokens: 32768,
    fetchImpl: async (_url, options) => {
      calls++;
      assert.equal(JSON.parse(options.body).max_tokens, maximum);
      return response({ id: 'truncated', model: 'fixture', usage: { prompt_tokens: 20, completion_tokens: maximum },
        choices: [{ finish_reason: 'length', message: { content: '{"memories":[' } }] });
    },
  });
  await assert.rejects(generate({ input: 'source', maxOutputTokens: explicitLimit }), error => error.code === 'MAX_TOKENS'
    && error.usage.completion_tokens === maximum && error.requestId === 'truncated'
    && error.diagnostics.maxOutputTokens === maximum);
  assert.equal(calls, 1);
});

test('a malformed completed output retains the provider usage for failure accounting', async () => {
  const generate = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://api.example.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async () => response({ model: 'fixture', usage: { total_tokens: 42 },
      choices: [{ finish_reason: 'stop', message: { content: 'invalid json' } }] }),
  });
  await assert.rejects(generate({ input: 'source' }), error => error.usage.total_tokens === 42
    && error.model === 'fixture' && /有效 JSON/u.test(error.message));
});

test('a truncated reply always throws MAX_TOKENS with complete partialOutput and billing metadata', async () => {
  const entry = { id: 'valid', explanation: 'A quoted "value" and a closing bracket ] in a string' };
  const content = '{"results":[' + JSON.stringify(entry) + ',{"id":';
  const generate = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://api.example.test', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async () => response({ id: 'partial-results', usage: { total_tokens: 37 },
      choices: [{ finish_reason: 'length', message: { content } }] }),
  });
  const request = { input: 'evidence', schema: { type: 'object' } };
  await assert.rejects(generate(request), error => {
    assert.equal(error.code, 'MAX_TOKENS');
    assert.equal(error.outputTruncated, true);
    assert.equal(error.rawOutput, content);
    assert.deepEqual(error.partialOutput, { results: [entry] });
    assert.equal(error.usage.total_tokens, 37);
    assert.equal(error.metadata.outputTruncated, true);
    return true;
  });
});

test("OpenAI-compatible generator requests JSON and returns the shared generator envelope", async () => {
  let request = null;
  const generate = createOpenAiCompatibleStructuredGenerator({
    connection: {
      name: "DeepSeek",
      type: "openai-compatible",
      baseUrl: "https://api.example.test/v1",
      model: "deepseek-chat",
      apiKey: "secret",
      extraHeaders: { "X-Evaluation": "header-pass-through", Authorization: "must-not-override" },
      structuredOutputMode: "strict-tool",
      extraBody: {
        tools: [{ type: "function" }],
        tool_choice: "required",
        thinking: { type: "disabled" },
        model: "must-not-override",
      },
    },
    fetchImpl: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return response({
        id: "request-1",
        model: "deepseek-chat",
        choices: [{ message: { content: "```json\n{\"analyses\":[]}\n```" } }],
        usage: { prompt_tokens: 12, completion_tokens: 4 },
      });
    },
  });
  const result = await generate({
    input: "evidence",
    systemPrompt: "analyze",
    schemaName: "memory-goal-v1",
    schema: { type: "object", required: ["analyses"] },
  });
  assert.equal(request.url, "https://api.example.test/v1/chat/completions");
  assert.equal(request.options.headers.Authorization, "Bearer secret");
  assert.equal(request.options.headers["X-Evaluation"], "header-pass-through");
  assert.equal(request.body.model, "deepseek-chat");
  assert.deepEqual(request.body.thinking, { type: "disabled" });
  assert.deepEqual(request.body.response_format, { type: "json_object" });
  assert.equal(request.body.tools, undefined);
  assert.equal(request.body.tool_choice, undefined);
  assert.match(request.body.messages[0].content, /Output = \{\n  analyses: any\n  \.\.\.\n\}/u);
  assert.deepEqual(result.output, { analyses: [] });
  assert.deepEqual(result.usage, { prompt_tokens: 12, completion_tokens: 4 });
  assert.equal(result.model, "deepseek-chat");
  assert.equal(result.requestId, "request-1");
  assert.equal(result.metadata.provider, "DeepSeek");
  assert.equal(generate.supportsCombinedConsolidation, true);
});

test("DashScope saved base URL uses its OpenAI-compatible text endpoint", async () => {
  let requestedUrl = "";
  const generate = createOpenAiCompatibleStructuredGenerator({
    connection: {
      type: "dashscope",
      baseUrl: "https://dashscope.aliyuncs.com/api/v1",
      model: "fixture-qwen",
      key: "secret",
    },
    fetchImpl: async (url) => {
      requestedUrl = url;
      return response({ choices: [{ message: { content: "{\"analyses\":[]}" } }] });
    },
  });
  await generate({ input: "evidence", systemPrompt: "analyze" });
  assert.equal(requestedUrl, "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
});

test("Anthropic-compatible generation reads JSON across text blocks", async () => {
  let request;
  const schema = { type: "object", properties: { choice: { type: "string" } },
    required: ["choice"], additionalProperties: false };
  const generate = createOpenAiCompatibleStructuredGenerator({
    connection: { type: "anthropic-compatible", baseUrl: "https://api.example.test", model: "fixture", apiKey: "secret" },
    fetchImpl: async (url, options) => {
      request = { url, body: JSON.parse(options.body) };
      return response({ stop_reason: "end_turn", content: [
        { type: "thinking", thinking: "Consider the evidence." },
        { type: "text", text: '{"choice":' }, { type: "text", text: '"A"}' },
      ] });
    },
  });
  const result = await generate({ input: "option", systemPrompt: "choose", schemaName: "answer-v2", schema });
  assert.equal(request.url, "https://api.example.test/v1/messages");
  assert.ok(request.body.system.startsWith("choose\n\n"));
  assert.equal(request.body.tools, undefined);
  assert.equal(request.body.tool_choice, undefined);
  assert.match(request.body.system, /Output = \{\n  choice: string\n\}/u);
  assert.deepEqual(result.output, { choice: "A" });
  assert.equal(result.metadata.schemaName, "answer-v2");
});

test("configured provider errors do not expose credentials and invalid JSON is rejected", async () => {
  const generate = createOpenAiCompatibleStructuredGenerator({
    connection: {
      baseUrl: "https://api.example.test",
      model: "fixture",
      apiKey: "do-not-leak",
      maximumTransportAttempts: 1,
    },
    fetchImpl: async () => response({ error: { message: "provider unavailable" } }, { status: 503 }),
  });
  await assert.rejects(
    () => generate({ input: "evidence", systemPrompt: "analyze" }),
    (error) => /503.*provider unavailable/u.test(error.message) && !error.message.includes("do-not-leak"),
  );

  const invalid = createOpenAiCompatibleStructuredGenerator({
    connection: {
      baseUrl: "https://api.example.test",
      model: "fixture",
      apiKey: "secret",
    },
    fetchImpl: async () => response({ choices: [{ message: { content: "not-json" } }] }),
  });
  await assert.rejects(
    () => invalid({ input: "evidence", systemPrompt: "analyze" }),
    /不是有效 JSON/u,
  );
});

test("retries a broken HTTP response envelope without exposing its body", async () => {
  let calls = 0;
  const generate = createOpenAiCompatibleStructuredGenerator({
    connection: {
      baseUrl: "https://api.example.test",
      model: "fixture",
      apiKey: "secret",
      maximumTransportAttempts: 3,
      transportRetryDelayMs: 0,
    },
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) {
        return response("private upstream proxy body", {
          headers: { "content-type": "text/html", "x-request-id": `broken-${calls}` },
        });
      }
      return response({
        id: "recovered-request",
        choices: [{ message: { content: '{"analyses":[]}' } }],
      });
    },
  });
  const result = await generate({ input: "evidence", systemPrompt: "analyze" });
  assert.equal(calls, 3);
  assert.equal(result.requestId, "recovered-request");
  assert.equal(result.metadata.transportAttempts, 3);

  const alwaysBroken = createOpenAiCompatibleStructuredGenerator({
    connection: {
      baseUrl: "https://api.example.test",
      model: "fixture",
      apiKey: "secret",
      maximumTransportAttempts: 2,
      transportRetryDelayMs: 0,
    },
    fetchImpl: async () => response("private upstream proxy body", {
      headers: { "content-type": "text/html", "x-request-id": "broken-final" },
    }),
  });
  await assert.rejects(
    () => alwaysBroken({ input: "evidence", systemPrompt: "analyze" }),
    (error) => error.code === "MEMORY_PROVIDER_TRANSPORT_EXHAUSTED"
      && error.transportAttempts === 2
      && error.maximumTransportAttempts === 2
      && error.diagnostics.kind === "invalid-response-envelope"
      && /attempt=2\/2/u.test(error.message)
      && /contentType=text\/html/u.test(error.message)
      && /requestId=broken-final/u.test(error.message)
      && !error.message.includes("private upstream proxy body"),
  );
});

test("recovers a complete JSON object followed by trailing prose while rejecting structural JSON corruption", async () => {
  const runContent = async content => {
    const generate = createOpenAiCompatibleStructuredGenerator({
      connection: { baseUrl: "https://api.example.test/v1", model: "fixture", apiKey: "secret" },
      fetchImpl: async () => response({ choices: [{ finish_reason: "stop", message: { content } }] }),
    });
    return generate({ input: "evidence", systemPrompt: "analyze" });
  };

  for (const content of [
    '{"structure":{"creations":[],"attachments":[]},"note":"a } and \\"quote\\" inside"}\n\nNote: No new groups were needed.',
    '```json\n{"structure":{"creations":[],"attachments":[]}}\n```\n说明：已完成整理。',
    '{"ok":true} Done.',
  ]) {
    const result = await runContent(content);
    assert.equal(typeof result.output, "object");
    assert.ok(!Array.isArray(result.output));
  }

  for (const corrupted of [
    '{"structure":{"creations":[]}}, "relations":{"proposals":[]}}',
    '{"structure":{"creations":[]}} "relations":{"proposals":[]}}',
    '{"a":1}{"a":2}',
    '{"a":1}\n{"a":2}',
    '{"a":1}\nCorrection: {"a":2}',
    '```json\n{"a":1}\n```\n```json\n{"a":2}\n```',
    '{"a":1}}',
    '{"a":1} }',
    '{"a":1}garbage',
    '{"a":1}\ntrue',
    '{"a":1}\n[1, 2]',
    '{"a":1',
  ]) {
    await assert.rejects(
      () => runContent(corrupted),
      error => error.code === "MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT" && /不是有效 JSON/u.test(error.message),
      `Expected strict rejection for: ${corrupted}`,
    );
  }
});

test("strips echoed top-level type:json_object only when target schema does not declare a type property", async () => {
  const run = async (content, request, finishReason = "stop") => {
    const generate = createOpenAiCompatibleStructuredGenerator({
      connection: { baseUrl: "https://api.example.test/v1", model: "deepseek-chat", apiKey: "secret" },
      fetchImpl: async () => response({ choices: [{ finish_reason: finishReason, message: { content } }] }),
    });
    return generate(request);
  };

  const noTypeSchema = {
    type: "object",
    additionalProperties: false,
    required: ["memories"],
    properties: { memories: { type: "array", items: { type: "object" } } },
  };
  const stripped = await run('{"type":"json_object","memories":[{"id":1}]}', { input: "evidence", schema: noTypeSchema });
  assert.deepEqual(stripped.output, { memories: [{ id: 1 }] });

  await assert.rejects(() => run('{"type":"json_object","memories":[{"id":1},{"id":', {
    input: "evidence", schema: noTypeSchema,
  }, "length"), error => {
    assert.equal(error.code, 'MAX_TOKENS');
    assert.equal(error.outputTruncated, true);
    assert.deepEqual(error.partialOutput, { memories: [{ id: 1 }] });
    assert.equal(error.metadata.outputTruncated, true);
    return true;
  });

  // Non-json_object unexpected type values stay intact so downstream validation can reject them.
  const otherType = await run('{"type":"event","memories":[]}', { input: "evidence", schema: noTypeSchema });
  assert.deepEqual(otherType.output, { type: "event", memories: [] });

  // Schemas that genuinely declare top-level `type` retain `"type": "json_object"`.
  const typedSchema = {
    type: "object",
    additionalProperties: false,
    required: ["type", "value"],
    properties: { type: { type: "string" }, value: { type: "string" } },
  };
  const preserved = await run('{"type":"json_object","value":"format-name"}', { input: "evidence", schema: typedSchema });
  assert.deepEqual(preserved.output, { type: "json_object", value: "format-name" });

  const anyOfTypedSchema = {
    anyOf: [
      { type: "object", properties: { type: { type: "string" } }, required: ["type"] },
      { type: "object", properties: { other: { type: "string" } }, required: ["other"] },
    ],
  };
  const preservedAnyOf = await run('{"type":"json_object"}', { input: "evidence", schema: anyOfTypedSchema });
  assert.deepEqual(preservedAnyOf.output, { type: "json_object" });
});

test("both Chinese and English structured requests instruct compact single-line JSON output", async () => {
  for (const type of ["openai-compatible", "anthropic-compatible"]) {
    const payloads = [];
    const generate = createOpenAiCompatibleStructuredGenerator({
      connection: { type, baseUrl: "https://api.example.test/v1", model: "fixture", apiKey: "secret" },
      fetchImpl: async (_url, init) => {
        payloads.push(JSON.parse(init.body));
        return type === "anthropic-compatible"
          ? response({ stop_reason: "end_turn", content: [{ type: "text", text: '{"ok":true}' }] })
          : response({ choices: [{ message: { content: '{"ok":true}' } }] });
      },
    });
    const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };
    await generate({ input: "evidence", systemPrompt: "analyze", promptLanguage: "zh", schema });
    await generate({ input: "evidence", systemPrompt: "analyze", promptLanguage: "en", schema });
    const systemText = payload => type === "anthropic-compatible" ? payload.system : payload.messages[0].content;
    assert.ok(
      systemText(payloads[0]).includes("按 Output 返回一个单行紧凑 JSON 对象（不要换行和缩进空格）。"),
      `Chinese ${type} payload should require compact single-line JSON`,
    );
    assert.ok(
      systemText(payloads[1]).includes("Return one compact single-line JSON object matching Output without line breaks or indentation."),
      `English ${type} payload should require compact single-line JSON`,
    );
  }
});

test("generator passes high maxOutputTokens budgets and rejects invalid or out-of-range parameters with RangeError", async () => {
  const connection = { baseUrl: "https://api.example.test/v1", model: "fixture", apiKey: "secret" };
  for (const explicitLimit of [undefined, 65_536, 131_072, MAXIMUM_GENERATION_MAX_OUTPUT_TOKENS]) {
    const expected = explicitLimit ?? DEFAULT_GENERATION_MAX_OUTPUT_TOKENS;
    let sentMaxTokens = null;
    const generate = createOpenAiCompatibleStructuredGenerator({
      connection,
      ...(explicitLimit === undefined ? {} : { maxOutputTokens: explicitLimit }),
      fetchImpl: async (_url, init) => {
        sentMaxTokens = JSON.parse(init.body).max_tokens;
        return response({ choices: [{ message: { content: '{"ok":true}' } }] });
      },
    });
    assert.equal(generate.outputTokenLimit, expected);
    await generate({ input: "Owen met Tessa at Northstar." });
    assert.equal(sentMaxTokens, expected);
  }

  for (const invalidOutputLimit of [
    0, -1, 255, MAXIMUM_GENERATION_MAX_OUTPUT_TOKENS + 1, 1024.5, NaN, Infinity, null, "", "65536", true,
  ]) {
    assert.throws(
      () => createOpenAiCompatibleStructuredGenerator({ connection, maxOutputTokens: invalidOutputLimit }),
      RangeError,
      `Expected RangeError for constructor maxOutputTokens=${String(invalidOutputLimit)}`,
    );
  }

  for (const invalidTimeout of [0, -1, 999, 600_001, 1500.5, NaN, Infinity, null, "", "5000", false]) {
    assert.throws(
      () => createOpenAiCompatibleStructuredGenerator({ connection, timeoutMs: invalidTimeout }),
      RangeError,
      `Expected RangeError for timeoutMs=${String(invalidTimeout)}`,
    );
    assert.throws(
      () => createOpenAiCompatibleStructuredGenerator({ connection: { ...connection, timeoutMs: invalidTimeout } }),
      RangeError,
      `Expected RangeError for connection.timeoutMs=${String(invalidTimeout)}`,
    );
  }

  const generate = createOpenAiCompatibleStructuredGenerator({
    connection,
    maxOutputTokens: 65_536,
    fetchImpl: async () => response({ choices: [{ message: { content: '{"ok":true}' } }] }),
  });
  for (const invalidRequestLimit of [0, -10, 65_537, 12.5, NaN, Infinity, null, "", "2048", true]) {
    await assert.rejects(
      () => generate({ input: "Owen reviewed Northstar notes.", maxOutputTokens: invalidRequestLimit }),
      RangeError,
      `Expected RangeError for request maxOutputTokens=${String(invalidRequestLimit)}`,
    );
  }
});

test("providerHttpMessage preserves up to 2000-char upstream errors and marks longer messages with original length", async () => {
  assert.ok(MAX_PROVIDER_HTTP_MESSAGE_CHARS >= 2_000);
  const mediumError = `程砚在青港北极星项目排障详情：${"A".repeat(1_200)}（尾段关键信息）`;
  assert.ok(mediumError.length > 500 && mediumError.length <= MAX_PROVIDER_HTTP_MESSAGE_CHARS);
  const mediumRendered = providerHttpMessage({ error: { message: mediumError } }, 400, "记忆处理");
  assert.ok(mediumRendered.includes(mediumError));
  assert.doesNotMatch(mediumRendered, /已截断/u);

  const exactLimitError = "B".repeat(MAX_PROVIDER_HTTP_MESSAGE_CHARS);
  const exactRendered = providerHttpMessage({ error: { message: exactLimitError } }, 422, "记忆处理");
  assert.ok(exactRendered.includes(exactLimitError));
  assert.doesNotMatch(exactRendered, /已截断/u);

  const longError = `${"C".repeat(MAX_PROVIDER_HTTP_MESSAGE_CHARS)}${"D".repeat(345)}`;
  const longRendered = providerHttpMessage({ error: { message: longError } }, 500, "记忆处理");
  assert.ok(longRendered.includes("C".repeat(MAX_PROVIDER_HTTP_MESSAGE_CHARS)));
  assert.ok(!longRendered.includes("D"));
  assert.ok(longRendered.includes(`…（原长 ${longError.length} 字，已截断）`));

  const generate = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: "https://api.example.test/v1", model: "fixture", apiKey: "secret", maximumTransportAttempts: 1 },
    fetchImpl: async () => response({ error: { message: longError } }, { status: 400 }),
  });
  await assert.rejects(
    () => generate({ input: "程砚记录北极星进度。" }),
    (error) => error.status === 400
      && error.message.includes("C".repeat(MAX_PROVIDER_HTTP_MESSAGE_CHARS))
      && error.message.includes(`…（原长 ${longError.length} 字，已截断）`),
  );
});
