import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MemoryRepository,
  actorEntityId,
  beginEventSourceCleanup,
  cleanEventSourceDatabase,
  openMemoryDatabase,
  worldActorIdentity,
} from '../src/index.mjs';
import { projectIndexedParticipantText } from '../src/person-storage.mjs';

const agentId = 'cleanup-entity-test';
const owner = 'test-host';

function appendSourcedEvent(repository, { sequence, spaceId, content, world = {} }) {
  const { event: input } = repository.appendInputEvent({
    agentId,
    externalId: `evt-${sequence}`,
    eventType: 'conversation.turn',
    actorRole: 'user',
    actorKey: 'joanna',
    occurredAt: `2026-07-0${sequence}T08:00:00.000Z`,
    content: { text: content },
    ...(world.worldId && { worldId: world.worldId }),
    ...(world.worldFrame && { worldFrame: world.worldFrame }),
    metadata: {
      eventSource: { version: 1, owner, recipientAgentId: agentId, eventId: `evt-${sequence}`, spaceId, commitSequence: sequence },
    },
  });
  const source = repository.upsertSource({
    agentId,
    sourceKind: 'conversation',
    externalId: `src-${sequence}`,
    content,
    metadata: { inputEventIds: [input.id] },
    ...world,
  });
  return { input, source };
}

test('event source cleanup preserves non-real-world worldActorEntity metadata and references', t => {
  const database = openMemoryDatabase();
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const world = { reality: 'fictional', worldId: 'story-world', worldFrame: 'fictional' };
  const joanna = repository.upsertEntity({
    id: actorEntityId(agentId, 'user', 'joanna', world),
    agentId,
    kind: 'person',
    canonicalName: 'Joanna',
    metadata: { actorRole: 'user', actorKey: 'joanna', world },
  });

  const first = appendSourcedEvent(repository, { sequence: 1, spaceId: 'space-a', content: 'I found a brass key.', world });
  const second = appendSourcedEvent(repository, { sequence: 2, spaceId: 'space-b', content: 'I opened the iron gate.', world });

  for (const [prefix, item] of [['erased', first], ['kept', second]]) {
    repository.upsertMemory({
      id: `${prefix}-utterance`,
      agentId,
      kind: 'utterance',
      layer: 'evidence',
      content: item.source.content,
      subjectRole: 'user',
      subjectKey: 'joanna',
      ...world,
    });
    repository.linkSource(`${prefix}-utterance`, item.source.id, 'verbatim');
    repository.upsertMemoryRole({
      agentId,
      memoryId: `${prefix}-utterance`,
      role: 'speaker',
      actorRole: 'user',
      actorKey: 'joanna',
      isPrimary: true,
    });

    repository.upsertMemory({
      id: `${prefix}-event`,
      agentId,
      kind: 'event',
      layer: 'episodic',
      content: {
        text: `User acted in ${prefix}.`,
        personSpans: [{ start_utf16: 0, end_utf16: 4, entity_id: joanna.id }],
      },
      subjectRole: 'user',
      subjectKey: 'joanna',
      ...world,
    });
    repository.linkSource(`${prefix}-event`, item.source.id, 'evidence');
    repository.linkMemoryEntity({ memoryId: `${prefix}-event`, entityId: joanna.id, role: 'subject' });
  }

  const scope = { version: 1, owner, agentId, eventUpperBound: 2, clears: [{ spaceId: 'space-a', throughSequence: 1 }] };
  const job = beginEventSourceCleanup(repository, { agentId, id: 'erase-space-a', scope });
  cleanEventSourceDatabase(repository, { agentId, id: job.id });

  const after = repository.getEntity(agentId, joanna.id);
  assert.equal(after.canonical_name, 'Joanna');
  assert.deepEqual(worldActorIdentity(after), { role: 'user', key: 'joanna' });
  assert.equal(after.metadata.world.worldId, 'story-world');

  const refs = repository.listEntityMemoryReferences({ agentId, entityIds: [joanna.id] });
  assert.ok(refs.some(row => row.memoryId === 'kept-utterance' && row.source === 'actor'));
  assert.ok(refs.some(row => row.memoryId === 'kept-event' && row.source === 'direct'));

  const projected = projectIndexedParticipantText(repository, repository.getMemory('kept-event'));
  assert.equal(projected?.content, 'Joanna acted in kept.');
});

test('event source cleanup re-syncs FTS when stripping erased aliases or names from a surviving concept entity', t => {
  for (const variant of ['canonical-and-alias-erased', 'alias-only-erased']) {
    t.test(variant, () => {
      const database = openMemoryDatabase();
      t.after(() => database.close());
      const repository = new MemoryRepository(database);
      const concept = repository.upsertEntity({
        agentId,
        kind: 'concept',
        canonicalName: variant === 'canonical-and-alias-erased' ? '恢复点目标' : 'RPO',
        aliases: variant === 'canonical-and-alias-erased'
          ? ['RPO', 'SECRET_ERASED_TERM']
          : ['SECRET_ERASED_TERM'],
      });

      const first = appendSourcedEvent(repository, {
        sequence: 1,
        spaceId: 'space-a',
        content: '我们用 SECRET_ERASED_TERM 表示恢复点目标。',
      });
      const second = appendSourcedEvent(repository, {
        sequence: 2,
        spaceId: 'space-b',
        content: '备份的 RPO 定为十分钟。',
      });

      repository.upsertMemory({
        id: 'erased-concept-mem',
        agentId,
        kind: 'event',
        layer: 'episodic',
        content: first.source.content,
      });
      repository.linkSource('erased-concept-mem', first.source.id, 'evidence');
      repository.linkMemoryEntity({ memoryId: 'erased-concept-mem', entityId: concept.id, role: 'about' });

      repository.upsertMemory({
        id: 'kept-concept-mem',
        agentId,
        kind: 'event',
        layer: 'episodic',
        content: second.source.content,
      });
      repository.linkSource('kept-concept-mem', second.source.id, 'evidence');
      repository.linkMemoryEntity({ memoryId: 'kept-concept-mem', entityId: concept.id, role: 'about' });

      assert.ok(repository.search(agentId, 'SECRET_ERASED_TERM', { indexedOnly: true, idsOnly: true }).includes('kept-concept-mem'));

      const scope = { version: 1, owner, agentId, eventUpperBound: 2, clears: [{ spaceId: 'space-a', throughSequence: 1 }] };
      const job = beginEventSourceCleanup(repository, { agentId, id: `erase-${variant}`, scope });
      cleanEventSourceDatabase(repository, { agentId, id: job.id });

      const after = repository.getEntity(agentId, concept.id);
      assert.equal(after.canonical_name, 'RPO');
      assert.deepEqual(after.aliases, []);

      assert.deepEqual(repository.search(agentId, 'SECRET_ERASED_TERM', { indexedOnly: true, idsOnly: true }), []);
      if (variant === 'canonical-and-alias-erased') {
        assert.deepEqual(repository.search(agentId, '恢复点目标', { indexedOnly: true, idsOnly: true }), []);
      }
      assert.deepEqual(repository.search(agentId, 'RPO', { indexedOnly: true, idsOnly: true }), ['kept-concept-mem']);

      const ftsRow = database.prepare('SELECT content FROM memory_fts WHERE memory_id = ?').get('kept-concept-mem');
      const lexicalRow = database.prepare('SELECT lexical_text FROM memory_fts_rows WHERE memory_id = ?').get('kept-concept-mem');
      assert.ok(!ftsRow.content.includes('SECRET_ERASED_TERM'));
      assert.ok(!lexicalRow.lexical_text.includes('secret_erased_term'));
    });
  }
});
