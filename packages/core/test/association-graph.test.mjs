import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase, rebuildAssociationGraph, updateAssociationGraph } from '../src/index.mjs';

const agentId = 'graph-test';
const provenance = 'association-builder-v1';

function event(repository, id, day, fields = {}) {
  return repository.upsertMemory({ agentId, id, kind: 'event', layer: 'episodic', content: id, worldId: 'real-world',
    worldFrame: 'physical', eventDate: `2026-07-0${day}`, ...fields });
}

test('local entity and thread changes match a rebuild after unlink, world move, archive and deletion', t => {
  const database = openMemoryDatabase();
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const options = { minimumAssociationSimilarity: 2, minimumTimelineSimilarity: 2 };
  const place = repository.upsertEntity({ id: 'place', agentId, kind: 'place', canonicalName: 'Courtyard' });
  const person = repository.upsertEntity({ id: 'person', agentId, kind: 'person', canonicalName: 'Morgan' });
  event(repository, 'old', 1, { canonicalKey: 'visit' });
  event(repository, 'blocker', 2, { worldId: 'other-world', canonicalKey: 'visit' });
  event(repository, 'middle', 3, { canonicalKey: 'visit' });
  event(repository, 'new', 4, { canonicalKey: 'visit' });
  event(repository, 'later', 5, { canonicalKey: 'visit' });
  event(repository, 'latest', 6, { canonicalKey: 'visit' });
  for (const id of ['old', 'blocker', 'middle', 'new', 'later', 'latest']) {
    repository.linkMemoryEntity({ memoryId: id, entityId: place.id, role: 'location' });
  }
  for (const id of ['old', 'middle']) repository.linkMemoryEntity({ memoryId: id, entityId: person.id, role: 'participant' });
  repository.linkMemoryEntity({ memoryId: 'old', entityId: place.id, role: 'about' });
  const rebuild = () => rebuildAssociationGraph({ repository, agentId, options });
  const read = () => database.prepare(`SELECT id, from_memory_id, to_memory_id, relation, direction, weight, confidence, metadata_json
    FROM memory_edges WHERE agent_id = ? AND provenance = ?
    ORDER BY relation, from_memory_id, to_memory_id`).all(agentId, provenance);
  const check = ids => {
    updateAssociationGraph({ repository, agentId, memoryIds: ids, options });
    const actual = read();
    rebuild();
    assert.deepEqual(actual, read());
    return actual;
  };
  rebuild();
  repository.unlinkMemoryEntity({ memoryId: 'blocker', entityId: place.id, role: 'location' });
  const shared = check(['blocker']).find(edge => edge.from_memory_id === 'middle'
    && edge.to_memory_id === 'old' && edge.relation === 'shares_entity');
  assert.deepEqual(JSON.parse(shared.metadata_json).entities.map(entity => [entity.entityId, entity.toRole]),
    [[person.id, 'participant'], [place.id, 'about,location']]);
  repository.upsertEdge({ agentId, fromMemoryId: 'old', toMemoryId: 'middle', relation: 'shares_entity',
    direction: 'undirected', provenance, metadata: JSON.parse(shared.metadata_json) });
  assert.ok(check(['blocker']).every(edge => edge.relation !== 'shares_entity'
    || edge.from_memory_id !== 'old' || edge.to_memory_id !== 'middle'));

  repository.editMemoryManually({ agentId, memoryId: 'middle', patch: { worldId: 'other-world' } });
  const moved = check(['middle']);
  assert.ok(moved.some(edge => edge.from_memory_id === 'old' && edge.to_memory_id === 'new' && edge.relation === 'same_thread'));
  repository.updateMemoryStatus('new', 'archived');
  assert.ok(check(['new']).some(edge => edge.from_memory_id === 'old' && edge.to_memory_id === 'later' && edge.relation === 'same_thread'));

  database.prepare('DELETE FROM memory_nodes WHERE id=?').run('later');
  const removed = check(['later']);
  assert.ok(removed.every(edge => edge.from_memory_id !== 'later' && edge.to_memory_id !== 'later'));
  assert.ok(removed.some(edge => edge.from_memory_id === 'old' && edge.to_memory_id === 'latest' && edge.relation === 'same_thread'));
});

test('incremental associations replace stale neighbors after a persisted vector changes across connections', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-association-vectors-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'memory.db');
  function withRepository(callback) {
    const database = openMemoryDatabase(file);
    try {
      return callback(new MemoryRepository(database), database);
    } finally { database.close(); }
  }
  withRepository(repository => {
    for (const [index, id] of ['neighbor', 'seed', 'unrelated'].entries()) {
      event(repository, id, index + 1);
      repository.upsertEmbedding({ memoryId: id, model: 'fixture', vector: id === 'neighbor' ? [1, 0] : [0, 1] });
    }
  });
  const associations = () => withRepository((repository, database) => {
    updateAssociationGraph({ repository, agentId, memoryIds: ['seed'] });
    return database.prepare(`SELECT from_memory_id, to_memory_id FROM memory_edges
      WHERE agent_id = ? AND provenance = ? AND relation = 'associated_with' ORDER BY from_memory_id, to_memory_id`)
      .all(agentId, provenance).map(Object.values);
  });
  assert.deepEqual(associations(), [['seed', 'unrelated']]);
  assert.deepEqual(associations(), [['seed', 'unrelated']]);
  withRepository((_repository, database) => database.prepare('UPDATE memory_embeddings SET vector=? WHERE memory_id=?')
    .run(new Uint8Array(new Float32Array([1, 0]).buffer), 'seed'));
  assert.deepEqual(associations(), [['neighbor', 'seed']]);
});

test('a warmed incremental graph applies the degree limit to dirty components outside the requested seed', t => {
  const database = openMemoryDatabase();
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  for (const [index, id] of ['a', 'b', 'c', 'd', 'seed'].entries()) event(repository, id, index + 1);
  const options = { maximumAssociationsPerNode: 2, minimumAssociationSimilarity: 2 };
  rebuildAssociationGraph({ repository, agentId, options });
  for (const [id, weight] of [['b', 0.9], ['c', 0.8], ['d', 0.7]]) {
    repository.upsertEdge({ agentId, fromMemoryId: id, toMemoryId: 'a', relation: 'associated_with',
      provenance, weight, direction: 'undirected' });
  }
  const edges = () => database.prepare(`SELECT from_memory_id FROM memory_edges WHERE agent_id = ?
    AND provenance = ? AND relation = 'associated_with' ORDER BY from_memory_id`).all(agentId, provenance).map(row => row.from_memory_id);
  const update = maximumAssociationsPerNode => updateAssociationGraph({ repository, agentId, memoryIds: ['seed'],
    options: { ...options, maximumAssociationsPerNode } });
  assert.equal(update(2).prunedAssociationEdges, 1);
  assert.deepEqual(edges(), ['b', 'c']);
  assert.equal(update(1).prunedAssociationEdges, 1);
  assert.deepEqual(edges(), ['b']);
});

test('shared-entity adjacency partitions by world so interleaved cross-world memories do not break same-world chains', t => {
  const database = openMemoryDatabase();
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const options = { minimumAssociationSimilarity: 2, minimumTimelineSimilarity: 2 };
  const user = repository.upsertEntity({ id: 'shared-user', agentId, kind: 'person', canonicalName: '用户' });
  const specs = [
    ['real-1', 1, { reality: 'real', worldId: 'primary', worldFrame: 'physical' }],
    ['fictional-1', 2, { reality: 'fictional', worldId: 'novel', worldFrame: 'fictional' }],
    ['real-2', 3, { reality: 'real', worldId: 'primary', worldFrame: 'physical' }],
    ['hypothetical-1', 4, { reality: 'hypothetical', worldId: 'what-if', worldFrame: 'hypothetical' }],
    ['fictional-2', 5, { reality: 'fictional', worldId: 'novel', worldFrame: 'fictional' }],
    ['real-3', 6, { reality: 'real', worldId: 'primary', worldFrame: 'physical' }],
  ];
  for (const [id, day, world] of specs) {
    event(repository, id, day, world);
    repository.linkMemoryEntity({ memoryId: id, entityId: user.id, role: 'subject' });
  }
  const readShares = () => database.prepare(`
    SELECT from_memory_id, to_memory_id FROM memory_edges
    WHERE agent_id = ? AND provenance = ? AND relation = 'shares_entity'
    ORDER BY from_memory_id, to_memory_id
  `).all(agentId, provenance).map(row => [row.from_memory_id, row.to_memory_id]);

  rebuildAssociationGraph({ repository, agentId, options });
  assert.deepEqual(readShares(), [
    ['fictional-1', 'fictional-2'],
    ['real-1', 'real-2'],
    ['real-2', 'real-3'],
  ]);

  // Interleave another hypothetical memory before adding real-4 and verify incremental update matches rebuild.
  event(repository, 'hypothetical-2', 7, { reality: 'hypothetical', worldId: 'what-if', worldFrame: 'hypothetical' });
  event(repository, 'real-4', 8, { reality: 'real', worldId: 'primary', worldFrame: 'physical' });
  for (const id of ['hypothetical-2', 'real-4']) {
    repository.linkMemoryEntity({ memoryId: id, entityId: user.id, role: 'subject' });
  }
  updateAssociationGraph({ repository, agentId, memoryIds: ['hypothetical-2', 'real-4'], options });
  const incremental = readShares();
  assert.deepEqual(incremental, [
    ['fictional-1', 'fictional-2'],
    ['hypothetical-1', 'hypothetical-2'],
    ['real-1', 'real-2'],
    ['real-2', 'real-3'],
    ['real-3', 'real-4'],
  ]);
  rebuildAssociationGraph({ repository, agentId, options });
  assert.deepEqual(readShares(), incremental);
});
