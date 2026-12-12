import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenAiCompatibleStructuredGenerator } from '../src/index.mjs';

function jsonResponse(payload, headers = {}) {
  const body = JSON.stringify(payload);
  return {
    ok: true,
    status: 200,
    headers: { get: name => headers[name.toLowerCase()] || '' },
    text: async () => body,
    json: async () => payload,
  };
}

test('truncation always throws MAX_TOKENS with decoded partialOutput and billing receipt across wire protocols', async () => {
  for (const [type, envelope] of [
    ['openai-compatible', {
      id: 'req-openai',
      model: 'fixture-openai',
      usage: { prompt_tokens: 100, completion_tokens: 256, total_tokens: 356 },
      choices: [{ finish_reason: 'length', message: { content: '{"type":"json_object","items":[{"id":"r1"},{"id":' } }],
    }],
    ['anthropic-compatible', {
      id: 'req-anthropic',
      model: 'fixture-anthropic',
      usage: { input_tokens: 90, output_tokens: 256 },
      stop_reason: 'max_tokens',
      content: [{ type: 'text', text: '{"type":"json_object","items":[{"id":"r1"},{"id":' }],
    }],
  ]) {
    let decodeCalls = 0;
    const decodeOutput = value => {
      decodeCalls += 1;
      assert.equal(Object.hasOwn(value, 'type'), false, 'echoed type:json_object must be stripped before decodeOutput');
      return { items: value.items.map(item => ({ id: item.id === 'r1' ? 'canonical-1' : item.id })) };
    };
    const generate = createOpenAiCompatibleStructuredGenerator({
      connection: { type, baseUrl: 'https://api.example.test', model: 'fixture', apiKey: 'secret' },
      fetchImpl: async () => jsonResponse(envelope),
    });

    // Even if a legacy caller passes allowPartialOutput: true, truncation must still throw MAX_TOKENS.
    await assert.rejects(
      generate({
        input: 'evidence',
        schema: { type: 'object', properties: { items: { type: 'array' } }, required: ['items'] },
        allowPartialOutput: true,
        decodeOutput,
      }),
      error => {
        assert.equal(error.code, 'MAX_TOKENS');
        assert.equal(error.outputTruncated, true);
        assert.equal(error.rawOutput, '{"type":"json_object","items":[{"id":"r1"},{"id":');
        assert.deepEqual(error.partialOutput, { items: [{ id: 'canonical-1' }] });
        assert.equal(error.partialDecodeError, undefined);
        assert.equal(error[Symbol.for('@suzu-memory/decoded-model-output')], decodeOutput);
        assert.equal(error.diagnostics.kind, 'output-limit');
        assert.equal(error.diagnostics.finishReason, type === 'anthropic-compatible' ? 'max_tokens' : 'length');
        assert.equal(error.diagnostics.maxOutputTokens, 32_768);
        assert.equal(error.requestId, envelope.id);
        assert.equal(error.model, envelope.model);
        assert.deepEqual(error.usage, envelope.usage);
        assert.equal(error.metadata.outputTruncated, true);
        return true;
      },
    );
    assert.equal(decodeCalls, 1);
  }
});

test('decodeOutput failure on a truncated prefix is captured as partialDecodeError without masking MAX_TOKENS', async () => {
  const decodeFailure = new Error('broken reference in partial payload');
  const generate = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://api.example.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async () => jsonResponse({
      id: 'req-decode-fail',
      model: 'fixture',
      usage: { prompt_tokens: 40, completion_tokens: 120 },
      choices: [{ finish_reason: 'length', message: { content: '{"items":[{"id":"r1"},{"id":' } }],
    }),
  });

  await assert.rejects(
    generate({
      input: 'evidence',
      decodeOutput: () => { throw decodeFailure; },
    }),
    error => {
      assert.equal(error.code, 'MAX_TOKENS');
      assert.equal(error.outputTruncated, true);
      assert.equal(error.partialOutput, null);
      assert.equal(error.partialDecodeError, decodeFailure);
      assert.equal(error.metadata.outputTruncated, true);
      assert.equal(error.usage.completion_tokens, 120);
      assert.equal(error[Symbol.for('@suzu-memory/decoded-model-output')], undefined);
      return true;
    },
  );
});

test('truncation with no closed prefix yields partialOutput null, while closed JSON at limit preserves full partialOutput', async () => {
  const runContent = content => createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://api.example.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async () => jsonResponse({
      id: 'req-edge',
      model: 'fixture',
      usage: { total_tokens: 55 },
      choices: [{ finish_reason: 'length', message: { content } }],
    }),
  })({ input: 'evidence' });

  await assert.rejects(runContent('{"memories":['), error => {
    assert.equal(error.code, 'MAX_TOKENS');
    assert.equal(error.outputTruncated, true);
    assert.equal(error.partialOutput, null);
    assert.equal(error.partialDecodeError, undefined);
    assert.equal(error.rawOutput, '{"memories":[');
    assert.equal(error.metadata.outputTruncated, true);
    return true;
  });

  await assert.rejects(runContent('{"ok":true}'), error => {
    assert.equal(error.code, 'MAX_TOKENS');
    assert.equal(error.outputTruncated, true);
    assert.deepEqual(error.partialOutput, { ok: true });
    assert.equal(error.metadata.outputTruncated, true);
    return true;
  });
});
