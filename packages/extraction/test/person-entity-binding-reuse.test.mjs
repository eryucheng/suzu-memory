import assert from 'node:assert/strict';
import test from 'node:test';
import { closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createExtractionEntityBinder } from '../src/entity-bindings.mjs';

const AGENT_ID = 'agent-binder-reuse';
const REAL_WORLD = { reality: 'real', worldId: 'relationship', worldFrame: 'relational' };
const FICTIONAL_WORLD = { reality: 'fictional', worldId: 'novel-1', worldFrame: 'fictional' };
const PARTICIPANTS = [
  { actorRole: 'user', actorKey: 'user-1', name: '林岚', aliases: [] },
  { actorRole: 'agent', actorKey: AGENT_ID, name: '小安', aliases: [] },
];

function personCandidate({
  entityId,
  name,
  aliases = [],
  distinctNamesake = false,
  text = `${name}今天来了。`,
  extraMentions = [],
  unresolvedSubject = null,
}) {
  const spanStart = text.indexOf(name);
  const personSpans = spanStart >= 0 && entityId
    ? { content: [{ start_utf16: spanStart, end_utf16: spanStart + name.length, entity_id: entityId }] }
    : undefined;
  return {
    title: text,
    content: text,
    sourceRefs: [],
    subjectRole: unresolvedSubject ? 'other' : 'other',
    subjectKey: unresolvedSubject ? unresolvedSubject.key : '',
    subjectName: unresolvedSubject ? unresolvedSubject.name : name,
    ...(unresolvedSubject ? {} : { subjectEntityRef: 'E1' }),
    actorRoles: [],
    entityScope: 'scope-1',
    entityMentions: unresolvedSubject ? [] : [
      {
        ref: 'E1',
        kind: 'person',
        name,
        aliases,
        entityId,
        ...(distinctNamesake ? { distinctNamesake: true } : {}),
      },
      ...extraMentions,
    ],
    ...(personSpans ? { personSpans } : {}),
  };
}

test('bare kinship address (外婆) converges to a single entity across batches and unresolved-person bindings', () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);

  // Batch 1: first declaration of 外婆 creates 1 entity.
  const bindBatch1 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-1');
  const c1 = bindBatch1(personCandidate({ entityId: 'entity-waipo-b1', name: '外婆', text: '外婆腌了酸菜。' }), REAL_WORLD);
  const firstId = c1.subjectEntityId;
  assert.equal(firstId, 'entity-waipo-b1');

  // Batch 2 & Batch 3: subsequent declarations without known entityId reuse the same entity and remap spans.
  const bindBatch2 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-2');
  const c2 = bindBatch2(personCandidate({ entityId: 'entity-waipo-b2', name: '外婆', text: '周末去看外婆。' }), REAL_WORLD);
  assert.equal(c2.subjectEntityId, firstId);
  assert.equal(c2.personSpans.content[0].entity_id, firstId);

  const bindBatch3 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-3');
  const c3 = bindBatch3(personCandidate({ entityId: 'entity-waipo-b3', name: '外婆', text: '外婆寄了腊肠。' }), REAL_WORLD);
  assert.equal(c3.subjectEntityId, firstId);
  assert.equal(c3.personSpans.content[0].entity_id, firstId);

  // Batch 4: unresolved-person-* reference to 外婆 binds to the exact same entity instead of creating a 5th row.
  const bindBatch4 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-4');
  const c4 = bindBatch4(personCandidate({
    entityId: '',
    name: '外婆',
    text: '想起外婆做的面条。',
    unresolvedSubject: { key: 'unresolved-person-waipo-b4', name: '外婆' },
  }), REAL_WORLD);
  assert.equal(c4.subjectEntityId, firstId);

  const waipoEntities = repository.findEntitiesByName({ agentId: AGENT_ID, kind: 'person', name: '外婆' });
  assert.equal(waipoEntities.length, 1);
  assert.equal(waipoEntities[0].id, firstId);

  // Fictional 外婆 remains strictly isolated from real-world 外婆.
  const bindFiction = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-fic');
  const cFic = bindFiction(personCandidate({ entityId: 'entity-waipo-fic', name: '外婆', text: '故事里的外婆。' }), FICTIONAL_WORLD);
  assert.notEqual(cFic.subjectEntityId, firstId);
  assert.equal(repository.findEntitiesByName({ agentId: AGENT_ID, kind: 'person', name: '外婆' }).length, 2);
});

test('nickname <-> full-name+alias merges bidirectionally without splitting into duplicate entities', () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);

  // Direction 1: nickname first (宁宁), then full name + alias (方宁 / 宁宁), then full name alone (方宁).
  const b1 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-1');
  const r1 = b1(personCandidate({ entityId: 'entity-nn-1', name: '宁宁', text: '宁宁来喝茶。' }), REAL_WORLD);
  const ningId = r1.subjectEntityId;

  const b2 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-2');
  const r2 = b2(personCandidate({ entityId: 'entity-fn-2', name: '方宁', aliases: ['宁宁'], text: '方宁带了茶叶。' }), REAL_WORLD);
  assert.equal(r2.subjectEntityId, ningId);
  assert.equal(r2.personSpans.content[0].entity_id, ningId);
  const ningEntity = repository.getEntity(AGENT_ID, ningId);
  assert.equal(ningEntity.canonical_name, '宁宁');
  assert.deepEqual(ningEntity.aliases, ['方宁']);

  const b3 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-3');
  const r3 = b3(personCandidate({ entityId: 'entity-fn-3', name: '方宁', text: '方宁约下周见。' }), REAL_WORLD);
  assert.equal(r3.subjectEntityId, ningId);
  assert.equal(repository.findEntitiesByNames({ agentId: AGENT_ID, kind: 'person', names: ['宁宁', '方宁'] }).length, 1);

  // Direction 2: full name first (赵敏), then nickname + full alias (敏敏 / 赵敏), then nickname alone (敏敏).
  const b4 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-4');
  const r4 = b4(personCandidate({ entityId: 'entity-zm-1', name: '赵敏', text: '赵敏发了消息。' }), REAL_WORLD);
  const minId = r4.subjectEntityId;

  const b5 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-5');
  const r5 = b5(personCandidate({ entityId: 'entity-mm-2', name: '敏敏', aliases: ['赵敏'], text: '敏敏晚上有空。' }), REAL_WORLD);
  assert.equal(r5.subjectEntityId, minId);
  assert.equal(r5.personSpans.content[0].entity_id, minId);
  const minEntity = repository.getEntity(AGENT_ID, minId);
  assert.equal(minEntity.canonical_name, '赵敏');
  assert.deepEqual(minEntity.aliases, ['敏敏']);

  const b6 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-6');
  const r6 = b6(personCandidate({ entityId: 'entity-mm-3', name: '敏敏', text: '敏敏明天出差。' }), REAL_WORLD);
  assert.equal(r6.subjectEntityId, minId);
  assert.equal(repository.findEntitiesByNames({ agentId: AGENT_ID, kind: 'person', names: ['赵敏', '敏敏'] }).length, 1);
});

test('pre-existing ambiguous namesakes converge onto a single unresolved placeholder while preserving distinctNamesake, host, excludeEntityIds, and sourceView boundaries', () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);

  const s1 = repository.upsertEntity({ agentId: AGENT_ID, kind: 'person', canonicalName: '周砚', metadata: { world: REAL_WORLD } });
  const s2 = repository.upsertEntity({ agentId: AGENT_ID, kind: 'person', canonicalName: '周砚', metadata: { world: REAL_WORLD } });

  // 1) Repeated ambiguous mentions across batches and unresolved-person-* never snowball into 4th/5th rows.
  const b1 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-amb-1');
  const a1 = b1(personCandidate({ entityId: 'entity-zy-b1', name: '周砚', aliases: ['小周'], text: '周砚发来照片。' }), REAL_WORLD);
  const placeholderId = a1.subjectEntityId;
  assert.notEqual(placeholderId, s1.id);
  assert.notEqual(placeholderId, s2.id);
  assert.equal(a1.personSpans.content[0].entity_id, placeholderId);
  const placeholder = repository.getEntity(AGENT_ID, placeholderId);
  assert.equal(placeholder.metadata.resolution, 'unresolved');
  assert.deepEqual(placeholder.aliases, []);

  const b2 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-amb-2');
  const a2 = b2(personCandidate({ entityId: 'entity-zy-b2', name: '周砚', text: '周砚说晚点到。' }), REAL_WORLD);
  assert.equal(a2.subjectEntityId, placeholderId);
  assert.equal(a2.personSpans.content[0].entity_id, placeholderId);

  const b3 = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-amb-3');
  const a3 = b3(personCandidate({
    entityId: '',
    name: '周砚',
    text: '周砚打来电话。',
    unresolvedSubject: { key: 'unresolved-person-zy-b3', name: '周砚' },
  }), REAL_WORLD);
  assert.equal(a3.subjectEntityId, placeholderId);

  const allZhouyan = repository.findEntitiesByName({ agentId: AGENT_ID, kind: 'person', name: '周砚' });
  assert.equal(allZhouyan.length, 3); // s1, s2, and exactly ONE unresolved placeholder.
  assert.equal(allZhouyan.filter(entity => entity.metadata?.resolution !== 'unresolved').length, 2);

  // 2) distinctNamesake: true still creates an independent confirmed entity row.
  const bNamesake = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-namesake');
  const namesake = bNamesake(personCandidate({
    entityId: 'entity-zy-distinct',
    name: '周砚',
    distinctNamesake: true,
    text: '另一个叫周砚的同事。',
  }), REAL_WORLD);
  assert.equal(namesake.subjectEntityId, 'entity-zy-distinct');
  assert.equal(repository.getEntity(AGENT_ID, 'entity-zy-distinct').metadata.distinctNamesake, true);
  assert.equal(repository.getEntity(AGENT_ID, 'entity-zy-distinct').metadata.resolution, undefined);

  // 3) Host entity (user/agent) is never reused or mutated by a non-host mention with the same name/alias.
  const host = repository.ensureActorEntity({
    agentId: AGENT_ID, actorRole: 'user', actorKey: 'user-1', displayName: '林岚', provenance: 'host',
  }).entity;
  const bHost = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-host');
  const nonHost = bHost(personCandidate({
    entityId: 'entity-other-linlan',
    name: '阿岚',
    aliases: ['林岚'],
    text: '阿岚来送快递。',
  }), REAL_WORLD);
  assert.equal(nonHost.subjectEntityId, 'entity-other-linlan');
  assert.notEqual(nonHost.subjectEntityId, host.id);
  assert.deepEqual(repository.getEntity(AGENT_ID, host.id).aliases, []);

  // 4) Same-candidate excludeEntityIds prevents two separate mentions in the same candidate from colliding.
  const existingZhao = repository.upsertEntity({ agentId: AGENT_ID, kind: 'person', canonicalName: '赵明', metadata: { world: REAL_WORLD } });
  const bPair = createExtractionEntityBinder(repository, AGENT_ID, [], PARTICIPANTS, 'batch-pair');
  const pairResult = bPair(personCandidate({
    entityId: 'entity-zhao-first',
    name: '赵明',
    text: '赵明和另一位赵明见面。',
    extraMentions: [{ ref: 'E2', kind: 'person', name: '赵明', aliases: [], entityId: 'entity-zhao-second' }],
  }), REAL_WORLD);
  assert.ok(pairResult.entityIds.includes(existingZhao.id));
  assert.ok(pairResult.entityIds.includes('entity-zhao-second'));
  assert.equal(new Set(pairResult.entityIds).size, 2);

  // 5) sourceView isolation prevents reusing entities outside the active event source view.
  const hiddenOnly = repository.upsertEntity({ agentId: AGENT_ID, kind: 'person', canonicalName: '隐身人', metadata: { world: REAL_WORLD } });
  const hiddenMem = repository.upsertMemory({ id: 'mem-hidden-1', agentId: AGENT_ID, kind: 'utterance', layer: 'episodic', content: '隐身人路过。' });
  repository.linkMemoryEntity({ memoryId: hiddenMem.id, entityId: hiddenOnly.id });
  assert.equal(
    repository.findReusablePersonEntity({
      agentId: AGENT_ID,
      name: '隐身人',
      aliases: ['小隐'],
      world: REAL_WORLD,
      sourceView: { memoryIds: new Set(['other-visible-mem']) },
    }).status,
    'none',
  );
  assert.equal(
    repository.findReusablePersonEntity({
      agentId: AGENT_ID,
      name: '小隐',
      aliases: ['隐身人'],
      world: REAL_WORLD,
      sourceView: { memoryIds: new Set([hiddenMem.id]) },
    }).entity?.id,
    hiddenOnly.id,
  );
});
