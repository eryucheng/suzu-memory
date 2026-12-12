import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canonicalHash,
  canonicalJson,
  canonicalJsonValue,
  stripJsonObjectTypeEcho,
} from '../src/index.mjs';

test('canonicalHash normalizes key order and falls back safely on undefined', () => {
  assert.equal(canonicalHash({ b: 1, a: { d: 2, c: 3 } }), canonicalHash({ a: { c: 3, d: 2 }, b: 1 }));
  assert.equal(canonicalHash(undefined), canonicalHash({}));
  assert.equal(canonicalHash(null), canonicalHash({}));
  assert.notEqual(canonicalHash(0), canonicalHash({}));
  assert.notEqual(canonicalHash(false), canonicalHash({}));
  assert.notEqual(canonicalHash(''), canonicalHash({}));
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson(undefined, []), '[]');
  assert.deepEqual(Object.keys(canonicalJsonValue({ z: 1, a: 2 })), ['a', 'z']);
});

test('stripJsonObjectTypeEcho removes echoed json_object type unless schema declares type', () => {
  assert.deepEqual(
    stripJsonObjectTypeEcho({ type: 'json_object', results: [] }),
    { results: [] },
  );
  assert.deepEqual(
    stripJsonObjectTypeEcho({ type: 'other', results: [] }),
    { type: 'other', results: [] },
  );
  assert.deepEqual(
    stripJsonObjectTypeEcho(
      { type: 'json_object', value: 1 },
      { modelSchema: { type: 'object', properties: { type: { type: 'string' }, value: { type: 'number' } } } },
    ),
    { type: 'json_object', value: 1 },
  );
  assert.deepEqual(
    stripJsonObjectTypeEcho(
      { type: 'json_object', value: 1 },
      { schema: { anyOf: [{ type: 'object', required: ['type'] }] } },
    ),
    { type: 'json_object', value: 1 },
  );
});
