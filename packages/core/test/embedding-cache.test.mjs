import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '../src/index.mjs';

test('vector cache reads remain independent and current across cache budgets', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  for (let i = 0; i < 10; i++) {
    repository.upsertMemory({ id: `v-${i}`, agentId: 'cache-agent', kind: 'fact', layer: 'semantic', content: '缓存验证' });
    repository.upsertEmbedding({ memoryId: `v-${i}`, model: 'cache', vector: new Float32Array(1024).fill(i) });
  }
  const read = cacheMaxBytes => repository.listEmbeddings('cache-agent', 'cache', { cache: true, cacheMaxBytes });
  for (const budget of [65536, 1024, undefined]) {
    const result = read(budget);
    assert.equal(result.length, 10);
    const value = result[0].vector[0];
    result[0].vector[0] = 999;
    assert.equal(read(budget)[0].vector[0], value);
  }
  repository.upsertEmbedding({ memoryId: 'v-0', model: 'cache', vector: new Float32Array(1024).fill(0.25) });
  assert.equal(read()[0].vector[0], 0.25);
  assert.throws(() => read(-1), RangeError);
});

test('read-only vector rows survive connection reopen and refresh on the next write', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-embedding-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'memory.db');
  const agentId = 'cache-agent';
  const model = 'fixture';
  function withRepository(callback) {
    const database = openMemoryDatabase(file);
    try { return callback(new MemoryRepository(database)); }
    finally { database.close(); }
  }
  withRepository(repository => {
    repository.upsertMemory({ id: 'event', agentId, kind: 'event', layer: 'episodic', content: 'A visit.' });
    repository.upsertEmbedding({ memoryId: 'event', model, vector: [1, 0] });
  });
  const read = repository => repository.listEmbeddings(agentId, model, { cache: true, copy: false });
  const previous = withRepository(read);
  const reopened = withRepository(read);
  assert.deepEqual(reopened, previous);
  assert.ok(reopened[0].vector instanceof Float32Array);
  const independent = withRepository(repository => repository.listEmbeddings(agentId, model, { cache: true }));
  independent[0].vector[0] = 99;
  assert.deepEqual([...reopened[0].vector], [1, 0]);

  withRepository(repository => repository.upsertEmbedding({ memoryId: 'event', model, vector: [0, 1] }));
  const updated = withRepository(read);
  assert.deepEqual([...updated[0].vector], [0, 1]);
  assert.deepEqual([...previous[0].vector], [1, 0]);
  withRepository(repository => repository.updateMemoryStatus('event', 'deleted'));
  assert.deepEqual(withRepository(read), []);
});
