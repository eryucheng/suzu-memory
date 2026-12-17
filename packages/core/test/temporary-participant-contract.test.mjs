import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SCHEMA_VERSION,
  MemoryRepository,
  openMemoryDatabase,
  normalizeEventSource,
  normalizeEventSourceWithDiagnostics,
  evidenceSourceSpeakerIdentity,
  createMemoryPersonModel,
  listObservedPersonNames,
  searchPersonLexical,
  inputEventContentHash,
  loadMemoryTemporaryActorChecker,
} from '../src/index.mjs';
import { listNonHostPersonEntityIdsForMemories } from '../src/person-projection.mjs';
import { syncPersonSearchEntries } from '../src/person-search.mjs';

const AGENT_ID = 'agent-suzu';

function makeEventSource(overrides = {}) {
  return {
    version: 1,
    owner: 'host-app',
    recipientAgentId: AGENT_ID,
    eventId: 'evt-1',
    spaceId: 'hall-a',
    eventType: 'conversation.turn',
    commitSequence: 1,
    sender: { kind: 'agent', id: 'guest-1', name: '许昭' },
    topology: {
      kind: 'space',
      spaceKind: 'shared',
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'local-user', id: 'user-main', name: '程砚' },
        { kind: 'agent', id: 'guest-1', name: '许昭', temporary: true },
      ],
    },
    ...overrides,
  };
}

test('temporary participant event-source validation, fixed-identity normalization, and hash compatibility', () => {
  assert.equal(SCHEMA_VERSION, 76);

  // Valid temporary: true / false / omitted
  const tempRes = normalizeEventSourceWithDiagnostics(makeEventSource(), AGENT_ID, { primaryUserId: 'user-main' });
  assert.equal(tempRes.warnings.length, 0);
  assert.equal(tempRes.source.topology.participants[2].temporary, true);

  const falseRes = normalizeEventSourceWithDiagnostics(makeEventSource({
    topology: {
      kind: 'space',
      spaceKind: 'shared',
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'agent', id: 'peer-1', name: '顾言', temporary: false },
      ],
    },
  }), AGENT_ID, { primaryUserId: 'user-main' });
  const omittedRes = normalizeEventSourceWithDiagnostics(makeEventSource({
    topology: {
      kind: 'space',
      spaceKind: 'shared',
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'agent', id: 'peer-1', name: '顾言' },
      ],
    },
  }), AGENT_ID, { primaryUserId: 'user-main' });
  assert.equal(falseRes.warnings.length, 0);
  assert.equal(Object.hasOwn(falseRes.source.topology.participants[1], 'temporary'), false);
  assert.deepEqual(falseRes.source, omittedRes.source);

  // Invalid non-boolean temporary values
  for (const bad of ['true', 1, null, {}, []]) {
    assert.throws(
      () => normalizeEventSource(makeEventSource({
        topology: {
          kind: 'space',
          spaceKind: 'shared',
          participants: [
            { kind: 'agent', id: AGENT_ID, name: '铃音' },
            { kind: 'agent', id: 'guest-1', name: '许昭', temporary: bad },
          ],
        },
      }), AGENT_ID),
      { code: 'EVENT_SOURCE_TOPOLOGY_INVALID' },
    );
  }

  // Conflicting declarations for the same (kind, id) in one event
  assert.throws(
    () => normalizeEventSource(makeEventSource({
      topology: {
        kind: 'space',
        spaceKind: 'shared',
        participants: [
          { kind: 'agent', id: AGENT_ID, name: '铃音' },
          { kind: 'agent', id: 'guest-1', name: '许昭', temporary: true },
          { kind: 'agent', id: 'guest-1', name: '许昭', temporary: false },
        ],
      },
    }), AGENT_ID),
    { code: 'EVENT_SOURCE_TOPOLOGY_INVALID' },
  );

  // Fixed-identity mislabeling: recipient Agent & effective primaryUserId are normalized away with warnings
  const mislabeled = normalizeEventSourceWithDiagnostics(makeEventSource({
    eventId: 'evt-fixed-mislabel',
    sender: { kind: 'local-user', id: 'user-main', name: '程砚' },
    topology: {
      kind: 'direct-user-agent-dm',
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音', temporary: true },
        { kind: 'local-user', id: 'user-main', name: '程砚', temporary: true },
      ],
    },
  }), AGENT_ID, { primaryUserId: 'user-main' });
  assert.equal(mislabeled.warnings.length, 2);
  assert.deepEqual(mislabeled.warnings.map(w => w.reason).sort(), [
    'primary-user-cannot-be-temporary',
    'recipient-agent-cannot-be-temporary',
  ]);
  assert.ok(mislabeled.warnings.every(w => w.code === 'EVENT_SOURCE_TEMPORARY_NORMALIZED' && w.eventId === 'evt-fixed-mislabel'));
  assert.ok(mislabeled.source.topology.participants.every(p => !p.temporary));

  // Direct DM with temporary guest when primaryUserId is empty or different
  const guestDm = normalizeEventSourceWithDiagnostics(makeEventSource({
    eventId: 'evt-guest-dm',
    sender: { kind: 'local-user', id: 'guest-dm', name: '许昭' },
    topology: {
      kind: 'direct-user-agent-dm',
      participants: [
        { kind: 'agent', id: AGENT_ID, name: '铃音' },
        { kind: 'local-user', id: 'guest-dm', name: '许昭', temporary: true },
      ],
    },
  }), AGENT_ID, { primaryUserId: '' });
  assert.equal(guestDm.warnings.length, 0);
  assert.equal(guestDm.source.topology.participants[1].temporary, true);

  // Hash compatibility: eventSourceDiagnostics does not change inputEventContentHash
  const baseEvent = {
    protocol_version: 2,
    event_type: 'conversation.turn',
    actor_role: 'user',
    actor_key: 'user-main',
    participants: [{ id: AGENT_ID, role: 'companion', name: '铃音' }, { id: 'user-main', role: 'user', name: '程砚' }],
    world_id: 'hall-a',
    world_frame: 'relational',
    occurred_at: '2026-10-12T10:00:00.000Z',
    known_at: '2026-10-12T10:00:00.000Z',
    content: { text: '你好' },
    source: { kind: 'product-event', locator: 'event://host-app/evt-fixed-mislabel' },
    metadata: { eventSource: mislabeled.source },
  };
  const hashClean = inputEventContentHash(baseEvent);
  const hashWithDiagnostics = inputEventContentHash({
    ...baseEvent,
    metadata: { ...baseEvent.metadata, eventSourceDiagnostics: { warnings: mislabeled.warnings } },
  });
  assert.equal(hashWithDiagnostics, hashClean);
});

test('readback, projection, lexical search, observed names, and batch query plans isolate temporary actors on indexed paths', () => {
  const database = openMemoryDatabase(':memory:');
  const repository = new MemoryRepository(database);
  try {
    const world = { worldId: 'hall-a', worldFrame: 'relational' };
    const { entity: persistentPerson } = repository.ensureActorEntity({
      agentId: AGENT_ID,
      actorRole: 'other',
      actorKey: 'shared-key-1',
      displayName: '顾言',
      provenance: 'test',
    });

    const persistentEventSource = makeEventSource({
      eventId: 'evt-pers',
      commitSequence: 1,
      sender: { kind: 'agent', id: 'shared-key-1', name: '顾言' },
      topology: {
        kind: 'space',
        spaceKind: 'shared',
        participants: [
          { kind: 'agent', id: AGENT_ID, name: '铃音' },
          { kind: 'agent', id: 'shared-key-1', name: '顾言' },
        ],
      },
    });
    const temporaryEventSource = makeEventSource({
      eventId: 'evt-temp',
      commitSequence: 2,
      sender: { kind: 'agent', id: 'shared-key-1', name: '顾言' },
      topology: {
        kind: 'space',
        spaceKind: 'shared',
        participants: [
          { kind: 'agent', id: AGENT_ID, name: '铃音' },
          { kind: 'agent', id: 'shared-key-1', name: '顾言', temporary: true },
        ],
      },
    });

    const persSource = repository.upsertSource({
      agentId: AGENT_ID,
      sourceKind: 'input-event:conversation.turn',
      externalId: 'src-pers',
      occurredAt: '2026-10-12T10:00:00.000Z',
      speaker: '顾言',
      ...world,
      content: '顾言确认周五评审北极星方案。',
      metadata: {
        eventSource: persistentEventSource,
        speakerIdentity: { actorRole: 'other', actorKey: 'shared-key-1' },
      },
    });
    const tempSource = repository.upsertSource({
      agentId: AGENT_ID,
      sourceKind: 'input-event:conversation.turn',
      externalId: 'src-temp',
      occurredAt: '2026-10-12T10:05:00.000Z',
      speaker: '顾言',
      ...world,
      content: '顾言顺路帮演出嘉宾核对了进场牌。',
      metadata: {
        eventSource: temporaryEventSource,
        speakerIdentity: { actorRole: 'other', actorKey: 'shared-key-1' },
      },
    });

    assert.deepEqual(evidenceSourceSpeakerIdentity(persSource), { actorRole: 'other', actorKey: 'shared-key-1' });
    assert.equal(evidenceSourceSpeakerIdentity(tempSource), null);

    // Deliberately create a row carrying actor_roles on a temporary source to test defense-in-depth readback isolation
    const persMemory = repository.upsertMemory({
      id: 'mem-pers-utt',
      agentId: AGENT_ID,
      kind: 'utterance',
      layer: 'evidence',
      content: persSource.content,
      subjectRole: 'other',
      subjectKey: 'shared-key-1',
      reality: 'real',
      ...world,
      actorRoles: [{ role: 'speaker', actorRole: 'other', actorKey: 'shared-key-1', isPrimary: true, confidence: 1 }],
      metadata: { speaker: '顾言', eventSource: persistentEventSource },
    });
    repository.linkSource(persMemory.id, persSource.id, 'verbatim');

    const tempMemory = repository.upsertMemory({
      id: 'mem-temp-utt',
      agentId: AGENT_ID,
      kind: 'utterance',
      layer: 'evidence',
      content: tempSource.content,
      subjectRole: 'other',
      subjectKey: 'shared-key-1',
      reality: 'real',
      ...world,
      actorRoles: [{ role: 'speaker', actorRole: 'other', actorKey: 'shared-key-1', isPrimary: true, confidence: 1 }],
      metadata: { speaker: '顾言', eventSource: temporaryEventSource },
    });
    repository.linkSource(tempMemory.id, tempSource.id, 'verbatim');

    // 1. listEntityMemoryReferences excludes temporary actor link while keeping persistent
    const refs = repository.listEntityMemoryReferences({ agentId: AGENT_ID, entityIds: [persistentPerson.id] });
    assert.ok(refs.some(ref => ref.memoryId === persMemory.id));
    assert.ok(!refs.some(ref => ref.memoryId === tempMemory.id));

    // 2. listMemoryActorEntities & listActorEntityMemories exclude temporary actor link
    assert.equal(repository.listMemoryActorEntities(tempMemory.id).length, 0);
    assert.deepEqual(
      repository.listMemoryActorEntities(persMemory.id).map(entry => entry.role).sort(),
      ['speaker', 'subject'],
    );
    const actorMems = repository.listActorEntityMemories({ agentId: AGENT_ID, entityId: persistentPerson.id });
    assert.deepEqual([...new Set(actorMems.map(m => m.id))], [persMemory.id]);

    // 3. createMemoryPersonModel isolates both memory row and source row for temporary source
    const personModel = createMemoryPersonModel(
      repository,
      AGENT_ID,
      [
        { ...persMemory, actorRoles: repository.listMemoryRoles(persMemory.id) },
        { ...tempMemory, actorRoles: repository.listMemoryRoles(tempMemory.id) },
      ],
      { sourceRows: [{ id: persSource.id }, { id: tempSource.id }] },
    );
    assert.ok(personModel.row(persMemory.id).subject);
    assert.equal(personModel.row(tempMemory.id).subject, undefined);
    assert.ok(personModel.source({ id: persSource.id, speaker: '顾言' }).speaker.startsWith('P'));
    assert.equal(personModel.source({ id: tempSource.id, speaker: '顾言' }).speaker, '顾言');

    // 4. listNonHostPersonEntityIdsForMemories excludes temporary actor link
    assert.deepEqual(listNonHostPersonEntityIdsForMemories(repository, AGENT_ID, [tempMemory.id]), []);
    assert.deepEqual(listNonHostPersonEntityIdsForMemories(repository, AGENT_ID, [persMemory.id]), [persistentPerson.id]);

    // 5. syncPersonSearchEntries & searchPersonLexical exclude temporary utterance
    syncPersonSearchEntries(repository, new Set([persMemory.id, tempMemory.id]));
    const lexicalHits = searchPersonLexical(repository, AGENT_ID, '顾言', { world });
    assert.ok(lexicalHits.some(hit => hit.memoryId === persMemory.id));
    assert.ok(!lexicalHits.some(hit => hit.memoryId === tempMemory.id));

    // 6. listObservedPersonNames does not witness from temporary utterance
    repository.updateMemoryStatus(persMemory.id, 'deleted');
    const observedFromTempOnly = listObservedPersonNames(repository, AGENT_ID, [persistentPerson], { world });
    assert.equal(observedFromTempOnly.length, 0);

    // 7. EXPLAIN QUERY PLAN verifies indexed batch access (no full table scan on memory_nodes/memory_sources/source_records)
    const checker = loadMemoryTemporaryActorChecker(database, AGENT_ID, [persMemory.id, tempMemory.id]);
    assert.equal(checker(persMemory.id, 'other', 'shared-key-1'), false);
    assert.equal(checker(tempMemory.id, 'other', 'shared-key-1'), true);

    const planFlagged = database.prepare(`
      EXPLAIN QUERY PLAN
      WITH requested AS (SELECT value AS memory_id FROM json_each(?))
      SELECT DISTINCT requested.memory_id
      FROM requested
      CROSS JOIN memory_nodes node INDEXED BY memory_nodes_id_agent
        ON node.id = requested.memory_id AND node.agent_id = ?
      LEFT JOIN memory_sources link ON link.memory_id = node.id
      LEFT JOIN source_records source INDEXED BY source_records_id_agent
        ON source.id = link.source_id AND source.agent_id = node.agent_id
      WHERE instr(node.metadata_json, '"temporary"') > 0
         OR instr(source.metadata_json, '"temporary"') > 0
    `).all(JSON.stringify([persMemory.id, tempMemory.id]), AGENT_ID).map(row => row.detail);
    assert.ok(planFlagged.some(detail => detail.includes('memory_nodes_id_agent')), planFlagged.join('\n'));
    assert.ok(planFlagged.some(detail => detail.includes('source_records_id_agent')), planFlagged.join('\n'));
    assert.ok(planFlagged.every(detail => !/\bSCAN (?:node|link|source)\b/u.test(detail)), planFlagged.join('\n'));
  } finally {
    database.close();
  }
});
