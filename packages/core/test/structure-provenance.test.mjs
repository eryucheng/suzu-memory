import { trackStructureProposalReads } from '../../../test/support/structure-reads.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase, readStructureSummaryMaterial } from '../src/index.mjs';
import { readStructureDependencies, structureSummaryMaterial } from '../src/structure-provenance.mjs';

function fixture(t) {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const agentId = 'agent-a';
  const text = { title: '北极星', content: '青港'.repeat(2500) };
  const proposal = (id, owner = agentId) => repository.recordStructureProposal({
    ...text, agentId: owner, id, proposalHash: id, kind: 'topic', memberIds: ['b', 'a'],
    metadata: { organizationInput: { memories: [{ id: 'c' }, { id: 'a' }] }, topicScope: true,
      erasurePersonMemoryIds: ['person'] },
  });
  const topic = (id, metadata, overrides) => repository.upsertTopic({ ...text, agentId, id, metadata, ...overrides });
  return { database, repository, agentId, text, proposal, topic };
}

test('shared owners supply data, not shared eligibility or scope', t => {
  const { repository, database, agentId, text, proposal, topic } = fixture(t);
  proposal('original');
  proposal('foreign', 'agent-b');
  const owner = { structureProposalId: 'original' };
  const recorded = structureSummaryMaterial(text.title, text.content, ['a', 'b']);
  topic('match', { structureProposalId: 'foreign', structureSummaryProposalId: ' original ',
    organizationInput: { memories: [{ id: 'old' }] } });
  topic('other-title', owner, { title: '青港' });
  topic('other-content', owner, { content: text.content + '。' });
  topic('different-set', { ...owner, structureSummaryMaterial: recorded });
  topic('missing', { ...owner, structureSummaryProposalId: 'missing' });
  topic('foreign-owner', { structureProposalId: 'foreign' });
  repository.upsertEpisode({ ...text, agentId, id: 'episode', eventDate: '2026-10-06', metadata: owner });
  const dependencies = readStructureDependencies(repository, agentId);
  const match = dependencies.get('match');
  assert.deepEqual(match.material.memoryIds, ['a', 'b', 'c']);
  assert.equal(match.material.topicScope, true);
  assert.equal(match.material.fixedScope, true);
  assert.deepEqual(match.erasureDependencyIds, ['a', 'b', 'c', 'old', 'person']);
  assert.equal(dependencies.get('episode').material.fixedScope, undefined);
  assert.deepEqual(dependencies.get('different-set').material, recorded);
  for (const id of ['other-title', 'other-content', 'missing', 'foreign-owner']) {
    assert.equal(dependencies.get(id).material, null);
  }
  for (const [id, { material }] of dependencies) {
    assert.deepEqual(readStructureSummaryMaterial(repository, repository.getMemory(id)), material);
  }

  const update = database.prepare("UPDATE memory_structure_proposals SET metadata_json=? WHERE id='original'");
  for (const [metadata, fixed] of [
    ['{"fixedScope":true,"fixedScope":1}', false],
    ['{"fixedScope":false,"fixedScope":true}', true],
    ['{"topicScope":true,"topicScope":null}', false],
    ['{"topicScope":"true"}', false], ['null', false], ['{', false],
  ]) {
    update.run(metadata);
    const { material } = readStructureDependencies(repository, agentId).get('match');
    assert.equal(material.fixedScope === true, fixed);
    assert.deepEqual(material.memoryIds, ['a', 'b']);
  }
  const node = database.prepare("UPDATE memory_nodes SET metadata_json=? WHERE id='match'");
  node.run('{"structureProposalId":"original","structureProposalId":null}');
  assert.equal(readStructureDependencies(repository, agentId).get('match').material, null);
  node.run('{"structureProposalId":false,"structureProposalId":"original"}');
  assert.deepEqual(readStructureDependencies(repository, agentId).get('match').material.memoryIds, ['a', 'b']);
});

test('proposal reads grow by distinct unresolved owners, not summaries or unrelated proposals', t => {
  const { repository, database, agentId, text, proposal, topic } = fixture(t);
  const input = { version: 2, memories: [{ id: 'a' }] };
  proposal('unrelated');
  topic('intact', { structureProposalId: 'unrelated',
    structureSummaryMaterial: structureSummaryMaterial(text.title, text.content, ['a'], input) });
  topic('manual', {});
  const reads = trackStructureProposalReads(t, database);
  let size = 0;
  for (const count of [0, 1, 255, 256, 257]) {
    repository.transaction(() => {
      while (size < count) {
        const id = 'owner-' + size++;
        proposal(id);
        topic('one-' + id, { structureProposalId: id });
        topic('two-' + id, { structureSummaryProposalId: id }, { title: '改写' });
      }
    });
    reads.length = 0;
    const dependencies = readStructureDependencies(repository, agentId);
    assert.deepEqual(dependencies.get('intact').material.inputVersion, input);
    assert.equal(reads.length, Math.ceil(count / 256));
    assert.ok(reads.every(batch => batch.length <= 256));
    assert.deepEqual(reads.flat().sort(), Array.from({ length: count }, (_, i) => 'owner-' + i).sort());
  }
});
