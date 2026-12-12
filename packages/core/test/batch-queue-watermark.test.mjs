import assert from 'node:assert/strict';
import test from 'node:test';

import { modelRequestTokenBudget, runModelRequestBatches } from '../src/index.mjs';

function fixedSizeRunner(maxBatchItems) {
  const budget = modelRequestTokenBudget({
    measureInputTokens: request => request.itemCount * 100,
    outputTokenLimit: 4_096,
  }, {
    maximumRequestTokens: maxBatchItems * 100 + 200,
    maximumReservedOutputTokens: 100,
    templateTokens: 100,
  });
  const prepare = items => ({
    request: { itemCount: items.length, ids: items.map(item => item.id ?? item) },
    estimatedOutputTokens: 100,
  });
  return { budget, prepare };
}

const maxTokensError = (message = 'truncated') => Object.assign(new Error(message), { code: 'MAX_TOKENS' });

test('truncation with progress returns remaining items to flat queue head and repacks with queued items instead of splitting tails', async () => {
  const { budget, prepare } = fixedSizeRunner(6);
  const items = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map(id => ({ id }));
  const calls = [];
  const committed = [];
  const failed = [];

  await runModelRequestBatches(items, {
    prepare,
    budget,
    async send(packet, _depth, meta) {
      const ids = packet.items.map(item => item.id);
      calls.push({ ids, reason: meta.reason });
      if (calls.length === 1) {
        committed.push(...ids.slice(0, 2));
        // Even if caller passes retryIndividually: true, truncation must NOT explode into single-item calls.
        return {
          committed: packet.items.slice(0, 2),
          remaining: packet.items.slice(2),
          reason: 'output-truncated',
          error: maxTokensError(),
          retryIndividually: true,
        };
      }
      committed.push(...ids);
      return { remaining: [] };
    },
    onFailure(batch, error) {
      failed.push({ ids: batch.map(item => item.id), error });
    },
  });

  assert.deepEqual(calls, [
    { ids: ['A', 'B', 'C', 'D', 'E', 'F'], reason: 'initial' },
    { ids: ['C', 'D', 'E', 'F', 'G', 'H'], reason: 'output-truncated' },
  ]);
  assert.deepEqual(committed, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
  assert.deepEqual(failed, []);
});

test('defense 1 halves activeWindowCap strictly on zero progress without pulling in queued tail items, then restores full window', async () => {
  const { budget, prepare } = fixedSizeRunner(6);
  const items = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map(id => ({ id }));
  const calls = [];
  const committed = [];

  await runModelRequestBatches(items, {
    prepare,
    budget,
    async send(packet) {
      const ids = packet.items.map(item => item.id);
      calls.push(ids);
      // Fail with 0 progress while A is in a multi-item batch; succeed once shrunk to [A].
      if (ids.includes('A') && ids.length > 1) {
        throw maxTokensError('zero progress');
      }
      committed.push(...ids);
      return { remaining: [] };
    },
    onFailure() {
      assert.fail('No item should fail when single-item [A] succeeds.');
    },
  });

  assert.deepEqual(calls, [
    ['A', 'B', 'C', 'D', 'E', 'F'],
    ['A', 'B', 'C'],
    ['A'],
    ['B', 'C', 'D', 'E', 'F', 'G'],
    ['H'],
  ]);
  assert.deepEqual(committed, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
});

test('defense 2 isolates an unfinishable single item immediately and resumes full-window processing for remaining items', async () => {
  const { budget, prepare } = fixedSizeRunner(4);
  const items = ['A', 'B', 'C', 'D', 'E'].map(id => ({ id }));
  const calls = [];
  const committed = [];
  const failed = [];

  await runModelRequestBatches(items, {
    prepare,
    budget,
    async send(packet) {
      const ids = packet.items.map(item => item.id);
      calls.push(ids);
      if (ids.includes('A')) {
        return { committed: 0, remaining: packet.items, error: maxTokensError('oversized A') };
      }
      committed.push(...ids);
      return { remaining: [] };
    },
    onFailure(batch, error) {
      failed.push({ ids: batch.map(item => item.id), code: error.code });
    },
  });

  assert.deepEqual(calls, [
    ['A', 'B', 'C', 'D'],
    ['A', 'B'],
    ['A'],
    ['B', 'C', 'D', 'E'],
  ]);
  assert.deepEqual(failed, [{ ids: ['A'], code: 'MAX_TOKENS' }]);
  assert.deepEqual(committed, ['B', 'C', 'D', 'E']);
});

test('defense 3a throttles activeWindowCap after consecutive truncations with progress and restores Infinity after one clean pass', async () => {
  const { budget, prepare } = fixedSizeRunner(8);
  const items = Array.from({ length: 12 }, (_, i) => ({ id: `I${i + 1}` }));
  const calls = [];
  const committed = [];

  await runModelRequestBatches(items, {
    prepare,
    budget,
    async send(packet) {
      const ids = packet.items.map(item => item.id);
      calls.push(ids);
      if (calls.length <= 2) {
        // Each of the first two calls commits 2 items then truncates -> 2nd consecutive truncation throttles cap to ceil(2*1.25)=3.
        committed.push(...ids.slice(0, 2));
        return { remaining: packet.items.slice(2), error: maxTokensError() };
      }
      committed.push(...ids);
      return { remaining: [] };
    },
    onFailure() {
      assert.fail('Unexpected failure during adaptive throttling.');
    },
  });

  assert.deepEqual(calls, [
    ['I1', 'I2', 'I3', 'I4', 'I5', 'I6', 'I7', 'I8'],
    ['I3', 'I4', 'I5', 'I6', 'I7', 'I8', 'I9', 'I10'],
    ['I5', 'I6', 'I7'],
    ['I8', 'I9', 'I10', 'I11', 'I12'],
  ]);
  assert.deepEqual(committed, items.map(item => item.id));
});

test('defense 3b forces window cap to 1 when the same head item is requeued more than twice across truncations, then isolates if still stuck', async () => {
  for (const useItemKey of [false, true]) {
    const { budget, prepare } = fixedSizeRunner(4);
    const items = ['BAD', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map(id => ({ id }));
    const calls = [];
    const committed = [];
    const failed = [];

    await runModelRequestBatches(items, {
      prepare,
      budget,
      ...(useItemKey ? { itemKey: item => item.id } : {}),
      refresh: useItemKey ? work => work.map(item => ({ ...item })) : work => work,
      async send(packet) {
        const ids = packet.items.map(item => item.id);
        calls.push(ids);
        if (ids.includes('BAD')) {
          if (ids.length === 1) {
            return { committed: 0, remaining: packet.items, error: maxTokensError('BAD single') };
          }
          // Out-of-order commit of one sibling while BAD remains at head on every truncated call.
          const sibling = packet.items[1];
          committed.push(sibling.id);
          return {
            committed: 1,
            remaining: packet.items.filter(item => item !== sibling),
            error: maxTokensError('BAD omitted'),
          };
        }
        committed.push(...ids);
        return { remaining: [] };
      },
      onFailure(batch, error) {
        failed.push({ ids: batch.map(item => item.id), code: error.code });
      },
    });

    // Call 1: [BAD, B, C, D] -> B commits, stall(BAD)=1
    // Call 2: [BAD, C, D, E] -> C commits, stall(BAD)=2, consecutiveTruncations=2 -> cap=ceil(1*1.25)=2
    // Call 3: [BAD, D] -> D commits, stall(BAD)=3 (>2) -> fuse forces cap=1
    // Call 4: [BAD] -> single item 0 progress -> Defense 2 isolates BAD and restores cap=Infinity
    // Call 5: [E, F, G, H] -> full 4-item batch completes
    assert.deepEqual(calls, [
      ['BAD', 'B', 'C', 'D'],
      ['BAD', 'C', 'D', 'E'],
      ['BAD', 'D'],
      ['BAD'],
      ['E', 'F', 'G', 'H'],
    ]);
    assert.deepEqual(failed, [{ ids: ['BAD'], code: 'MAX_TOKENS' }]);
    assert.deepEqual(committed, ['B', 'C', 'D', 'E', 'F', 'G', 'H']);
  }
});

test('non-output malformed and retryIndividually errors preserve isolated split behavior', async () => {
  const { budget, prepare } = fixedSizeRunner(4);
  const items = ['A', 'B', 'C'].map(id => ({ id }));
  const calls = [];
  const failed = [];

  await runModelRequestBatches(items, {
    prepare,
    budget,
    async send(packet, depth) {
      const ids = packet.items.map(item => item.id);
      calls.push({ ids, depth });
      if (depth === 0) {
        return {
          remaining: packet.items.slice(1),
          error: Object.assign(new Error('invalid item'), { code: 'CUSTOM_INVALID' }),
          retryIndividually: true,
        };
      }
      if (ids[0] === 'B') {
        return {
          remaining: packet.items,
          error: Object.assign(new Error('still invalid'), { code: 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT' }),
          retryIndividually: true,
        };
      }
      return { remaining: [] };
    },
    onFailure(batch, error) {
      failed.push({ ids: batch.map(item => item.id), code: error.code });
    },
  });

  assert.deepEqual(calls, [
    { ids: ['A', 'B', 'C'], depth: 0 },
    { ids: ['B'], depth: 1 },
    { ids: ['C'], depth: 1 },
  ]);
  assert.deepEqual(failed, [{ ids: ['B'], code: 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT' }]);
});
