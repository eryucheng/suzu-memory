import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { createTestDirectory } from '../../../test/support/suite-resources.mjs';
import { MemoryRepository, openMemoryDatabase, ensureCompanionRelationshipStructure } from '../src/index.mjs';

test('opening a v69 database removes generated groups and links while preserving explicit relationships and participants', t => {
  const directory = createTestDirectory(path.join(os.tmpdir(), 'relationship-migration-'));
  const filename = path.join(directory, 'memory.db');
  const agentId = 'owner';
  const automatic = 'deterministic-relationship-membership-v1';
  const before = openMemoryDatabase(filename);
  let primary, generated, adopted, expanded, renamed, participantIds;
  try {
    const repository = new MemoryRepository(before);
    primary = ensureCompanionRelationshipStructure({ repository, agentId });
    const people = [primary.user, primary.companion];
    repository.upsertMemory({ agentId, id: 'outing', kind: 'event', layer: 'episodic', content: '一起去爬山。',
      actorRoles: [{ role: 'participant', actorRole: 'user', actorKey: 'user' },
        { role: 'participant', actorRole: 'agent', actorKey: agentId }] });
    participantIds = repository.getMemoryDetail(agentId, 'outing').actorEntities.map(actor => actor.entity.id).sort();

    const seedGroup = key => {
      const relationship = repository.upsertRelationship({ agentId, relationshipKey: 'participants:' + key,
        label: key, metadata: { reality: 'real', scope: 'shared-participants', provenance: automatic } });
      for (const person of people) repository.addRelationshipMember({ agentId, relationshipId: relationship.id,
        entityId: person.id, provenance: automatic });
      repository.linkMemoryToRelationship({ agentId, memoryId: 'outing', relationshipId: relationship.id,
        membershipType: 'shared_experience', provenance: automatic });
      return relationship;
    };
    generated = seedGroup('generated');
    adopted = seedGroup('adopted');
    expanded = seedGroup('expanded');
    renamed = seedGroup('renamed');
    for (const relationship of [adopted, primary.relationship]) repository.linkMemoryToRelationship({
      agentId, memoryId: 'outing', relationshipId: relationship.id, membershipType: 'about', provenance: 'human',
    });
    repository.addRelationshipMember({ agentId, relationshipId: expanded.id, entityId: people[0].id,
      memberRole: 'organizer', provenance: 'human' });
    before.prepare("UPDATE relationships SET label='爬山队', updated_at='2099-01-01T00:00:00.000Z' WHERE id=?").run(renamed.id);

    // Version 70 changes data only. Restore the migration marker to exercise reopening a v69 store.
    before.prepare('DELETE FROM schema_migrations WHERE version=70').run();
  } finally {
    before.close();
  }

  const upgraded = openMemoryDatabase(filename);
  t.after(() => upgraded.close());
  const repository = new MemoryRepository(upgraded);
  assert.equal(repository.getRelationship(agentId, generated.id), null);
  assert.deepEqual(new Set(repository.listRelationships(agentId).map(relationship => relationship.id)),
    new Set([primary.relationship.id, adopted.id, expanded.id, renamed.id]));
  assert.equal(repository.getRelationship(agentId, renamed.id).label, '爬山队');
  assert.ok(repository.getRelationship(agentId, expanded.id).members.some(member => member.member_role === 'organizer'));

  const detail = repository.getMemoryDetail(agentId, 'outing');
  assert.deepEqual(detail.actorEntities.map(actor => actor.entity.id).sort(), participantIds);
  assert.deepEqual(participantIds, [primary.user.id, primary.companion.id].sort());
  assert.deepEqual(new Set(detail.relationships.map(row => row.relationship_id)), new Set([adopted.id, primary.relationship.id]));
  assert.ok(detail.relationships.every(row => row.membership_type === 'about' && row.provenance === 'human'));
  assert.deepEqual(repository.listRelationshipMemories({ agentId, relationshipId: adopted.id }).map(memory => memory.id), ['outing']);
  assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
});
