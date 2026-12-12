import assert from 'node:assert/strict';
import test from 'node:test';
import { closeAfterTests } from '../../../test/support/suite-resources.mjs';
import {
  actorEntityId,
  isObservedName,
  isReusablePersonName,
  isStateAnalysisTargetComplete,
  MemoryRepository,
  normalizeStateAnalysisTargetSpec,
  openMemoryDatabase,
  worldActorIdentity,
} from '../src/index.mjs';

test('belief targetSpec allows empty values while rejecting malformed objects, and findReusablePersonEntity uses indexed queries', () => {
  assert.deepEqual(normalizeStateAnalysisTargetSpec('belief', {}, { allowEmpty: false }), {});
  assert.deepEqual(normalizeStateAnalysisTargetSpec('belief', null, { allowEmpty: false }), {});
  assert.deepEqual(normalizeStateAnalysisTargetSpec('belief', undefined, { allowEmpty: false }), {});
  assert.equal(isStateAnalysisTargetComplete('belief', {}), true);
  assert.equal(isStateAnalysisTargetComplete('belief', null), true);
  assert.equal(isStateAnalysisTargetComplete('belief', undefined), true);
  assert.equal(isStateAnalysisTargetComplete('belief', { objectRole: 'world', objectKey: '', objectLabel: '早起' }), true);
  assert.equal(isStateAnalysisTargetComplete('belief', { triggerRole: 'world', triggerKey: '', triggerLabel: '早起' }), false);
  assert.equal(isStateAnalysisTargetComplete('belief', 'early-rising'), false);
  assert.throws(() => normalizeStateAnalysisTargetSpec('belief', { triggerRole: 'world', triggerKey: '', triggerLabel: '早起' }, { allowEmpty: false }), /targetSpec/u);

  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'agent-reuse';
  const zhao = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '赵总', metadata: { world: { reality: 'real' } } });
  const zhaoFiction = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '赵总', metadata: { world: { reality: 'fictional', worldId: 'novel', worldFrame: 'fictional' } } });
  const host = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '林岚', metadata: { world: { reality: 'real' } } });
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'user-1', entityId: host.id, displayName: '林岚', provenance: 'test' });
  const external = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '外宾', metadata: { world: { reality: 'real' } } });
  repository.bindActorEntity({ agentId, actorRole: 'other', actorKey: 'ext-account-9', entityId: external.id, displayName: '外宾', provenance: 'test' });
  const lin1 = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '小林', metadata: { world: { reality: 'real' } } });
  const lin2 = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '小林', metadata: { world: { reality: 'real' } } });

  assert.equal(repository.findReusablePersonEntity({ agentId, name: '我妈' }).status, 'ineligible');
  assert.equal(repository.findReusablePersonEntity({ agentId, name: '人物' }).status, 'ineligible');
  assert.equal(repository.findReusablePersonEntity({ agentId, name: '林岚' }).status, 'none');
  assert.equal(repository.findReusablePersonEntity({ agentId, name: '外宾' }).status, 'none');

  const uniqueReal = repository.findReusablePersonEntity({ agentId, name: '赵总', world: { reality: 'real' } });
  assert.equal(uniqueReal.status, 'unique');
  assert.equal(uniqueReal.entity.id, zhao.id);

  const uniqueFiction = repository.findReusablePersonEntity({ agentId, name: '赵总', world: { reality: 'fictional', worldId: 'novel', worldFrame: 'fictional' } });
  assert.equal(uniqueFiction.status, 'unique');
  assert.equal(uniqueFiction.entity.id, zhaoFiction.id);

  assert.equal(repository.findReusablePersonEntity({ agentId, name: '赵总', excludeEntityIds: [zhao.id] }).status, 'none');

  const ambiguous = repository.findReusablePersonEntity({ agentId, name: '小林' });
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.entity, null);
  assert.deepEqual(new Set(ambiguous.entities.map(entity => entity.id)), new Set([lin1.id, lin2.id]));

  // Verify sourceView visibility filtering without serializing sourceView.memoryIds into SQL.
  const mem = repository.upsertMemory({ id: 'mem-zhao', agentId, kind: 'utterance', layer: 'episodic', content: '赵总今天来。' });
  repository.linkMemoryEntity({ memoryId: mem.id, entityId: zhao.id });
  const originalListRefs = repository.listEntityMemoryReferences.bind(repository);
  let receivedEligibleArg;
  repository.listEntityMemoryReferences = options => {
    receivedEligibleArg = options.eligibleMemoryIds;
    return originalListRefs(options);
  };
  const visible = repository.findReusablePersonEntity({
    agentId, name: '赵总', sourceView: { memoryIds: new Set([mem.id]) },
  });
  assert.equal(visible.status, 'unique');
  assert.equal(visible.entity.id, zhao.id);
  assert.equal(receivedEligibleArg, undefined);
  const hidden = repository.findReusablePersonEntity({
    agentId, name: '赵总', sourceView: { memoryIds: new Set(['other-mem']) },
  });
  assert.equal(hidden.status, 'none');
  const inSession = repository.findReusablePersonEntity({
    agentId, name: '赵总', sourceView: { memoryIds: new Set(['other-mem']) }, sessionEntityIds: [zhao.id],
  });
  assert.equal(inSession.status, 'unique');
  assert.equal(inSession.entity.id, zhao.id);
  repository.listEntityMemoryReferences = originalListRefs;

  // Verify hot-path SQL query plans hit covering indexes with zero full table scans.
  const namePlan = database.prepare(`EXPLAIN QUERY PLAN
    SELECT DISTINCT entity.* FROM entity_names name
    JOIN entities entity ON entity.id = name.entity_id AND entity.agent_id = name.agent_id
    WHERE name.agent_id = ? AND name.name_key IN (SELECT value FROM json_each(?))
      AND name.kind = ? ORDER BY entity.id`)
    .all(agentId, JSON.stringify(['赵总']), 'person')
    .map(row => row.detail).join('\n');
  assert.match(namePlan, /USING COVERING INDEX entity_names_lookup/u);
  assert.match(namePlan, /USING INDEX entities_id_agent/u);
  assert.doesNotMatch(namePlan, /\bSCAN (?:entities|entity_names)\b/u);

  const bindingPlan = database.prepare(`EXPLAIN QUERY PLAN
    WITH requested AS (SELECT value AS id FROM json_each(?))
    SELECT binding.entity_id, binding.actor_role, binding.actor_key
    FROM requested
    CROSS JOIN actor_entity_bindings binding
      ON binding.agent_id = ? AND binding.entity_id = requested.id`)
    .all(JSON.stringify([zhao.id]), agentId)
    .map(row => row.detail).join('\n');
  assert.match(bindingPlan, /USING COVERING INDEX actor_entity_bindings_entity/u);
  assert.doesNotMatch(bindingPlan, /\bSCAN actor_entity_bindings\b/u);
});

test('ensureActorEntity reuses unique named person entity for unresolved-person-* while isolating hosts, external accounts, cross-world, kinship, and ambiguous namesakes', () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'agent-actor-reuse';

  const suhe = repository.upsertEntity({
    agentId,
    kind: 'person',
    canonicalName: '苏禾',
    metadata: { world: { reality: 'real' }, source: 'declared' },
  });
  const suheFictional = repository.upsertEntity({
    agentId,
    kind: 'person',
    canonicalName: '苏禾',
    metadata: { world: { reality: 'fictional', worldId: 'novel', worldFrame: 'fictional' } },
  });
  const host = repository.upsertEntity({
    agentId,
    kind: 'person',
    canonicalName: '林岚',
    metadata: { world: { reality: 'real' } },
  });
  repository.bindActorEntity({
    agentId,
    actorRole: 'user',
    actorKey: 'user-1',
    entityId: host.id,
    displayName: '林岚',
    provenance: 'test',
  });
  const external = repository.upsertEntity({
    agentId,
    kind: 'person',
    canonicalName: '外宾',
    metadata: { world: { reality: 'real' } },
  });
  repository.bindActorEntity({
    agentId,
    actorRole: 'other',
    actorKey: 'ext-account-9',
    entityId: external.id,
    displayName: '外宾',
    provenance: 'test',
  });
  const fictionalWorld = { reality: 'fictional', worldId: 'novel', worldFrame: 'fictional' };
  const fictionalExternal = repository.upsertEntity({
    id: actorEntityId(agentId, 'other', 'ext-fictional-9', fictionalWorld),
    agentId,
    kind: 'person',
    canonicalName: '异界外宾',
    metadata: { actorRole: 'other', actorKey: 'ext-fictional-9', world: fictionalWorld },
  });
  assert.deepEqual(worldActorIdentity(fictionalExternal), { role: 'other', key: 'ext-fictional-9' });
  const lin1 = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '小林', metadata: { world: { reality: 'real' } } });
  const lin2 = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '小林', metadata: { world: { reality: 'real' } } });

  const countBefore = repository.listEntities(agentId, { kind: 'person' }).length;

  // 1) Reuse existing named real-world entity for unresolved-person-* and incrementally merge new aliases only.
  const reused1 = repository.ensureActorEntity({
    agentId,
    actorRole: 'other',
    actorKey: 'unresolved-person-1',
    displayName: '苏禾',
    aliases: ['阿禾'],
    provenance: 'extraction-reference',
    world: { reality: 'real' },
  });
  assert.equal(reused1.wasCreated, false);
  assert.equal(reused1.entity.id, suhe.id);
  assert.equal(reused1.entity.canonical_name, '苏禾');
  assert.deepEqual(reused1.entity.aliases, ['阿禾']);
  assert.equal(reused1.entity.metadata.source, 'declared');
  assert.equal(reused1.binding.entity_id, suhe.id);
  assert.equal(repository.listEntities(agentId, { kind: 'person' }).length, countBefore);

  // Second distinct unresolved-person-* key also binds to the same entity without creating a new row.
  const reused2 = repository.ensureActorEntity({
    agentId,
    actorRole: 'other',
    actorKey: 'unresolved-person-2',
    displayName: '苏禾',
    provenance: 'extraction-reference',
    world: { reality: 'real' },
  });
  assert.equal(reused2.wasCreated, false);
  assert.equal(reused2.entity.id, suhe.id);
  assert.equal(repository.listEntities(agentId, { kind: 'person' }).length, countBefore);

  // Fictional unresolved-person-* reuses the fictional 苏禾, never the real one.
  const reusedFictional = repository.ensureActorEntity({
    agentId,
    actorRole: 'other',
    actorKey: 'unresolved-person-fictional',
    displayName: '苏禾',
    world: fictionalWorld,
  });
  assert.equal(reusedFictional.wasCreated, false);
  assert.equal(reusedFictional.entity.id, suheFictional.id);

  // New non-real world (dream) creates a distinct world-scoped entity and subsequent unresolved-person-* in the same dream world reuses it.
  const dreamWorld = { reality: 'dream', worldId: 'dream-1', worldFrame: 'dream' };
  const dreamCreated = repository.ensureActorEntity({
    agentId,
    actorRole: 'other',
    actorKey: 'unresolved-person-dream-1',
    displayName: '苏禾',
    world: dreamWorld,
  });
  assert.equal(dreamCreated.wasCreated, true);
  assert.notEqual(dreamCreated.entity.id, suhe.id);
  assert.notEqual(dreamCreated.entity.id, suheFictional.id);
  assert.deepEqual(dreamCreated.entity.metadata.world, dreamWorld);
  const dreamReused = repository.ensureActorEntity({
    agentId,
    actorRole: 'other',
    actorKey: 'unresolved-person-dream-2',
    displayName: '苏禾',
    world: dreamWorld,
  });
  assert.equal(dreamReused.wasCreated, false);
  assert.equal(dreamReused.entity.id, dreamCreated.entity.id);

  // 2) Host, external account (real and fictional), kinship, ambiguous namesakes, and non-unresolved actorKey must NOT falsely merge.
  const hostAttempt = repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: 'unresolved-person-host', displayName: '林岚', world: { reality: 'real' },
  });
  assert.equal(hostAttempt.wasCreated, true);
  assert.notEqual(hostAttempt.entity.id, host.id);

  const externalAttempt = repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: 'unresolved-person-ext', displayName: '外宾', world: { reality: 'real' },
  });
  assert.equal(externalAttempt.wasCreated, true);
  assert.notEqual(externalAttempt.entity.id, external.id);

  assert.equal(repository.findReusablePersonEntity({ agentId, name: '异界外宾', world: fictionalWorld }).status, 'none');

  const kinship1 = repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: 'unresolved-person-mom-1', displayName: '我妈', world: { reality: 'real' },
  });
  const kinship2 = repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: 'unresolved-person-mom-2', displayName: '我妈', world: { reality: 'real' },
  });
  assert.equal(kinship1.wasCreated, true);
  assert.equal(kinship2.wasCreated, true);
  assert.notEqual(kinship1.entity.id, kinship2.entity.id);

  const ambiguousAttempt = repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: 'unresolved-person-lin', displayName: '小林', world: { reality: 'real' },
  });
  assert.equal(ambiguousAttempt.wasCreated, true);
  assert.notEqual(ambiguousAttempt.entity.id, lin1.id);
  assert.notEqual(ambiguousAttempt.entity.id, lin2.id);

  const nonUnresolvedExternal = repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: 'ext-1', displayName: '苏禾', world: { reality: 'real' },
  });
  assert.equal(nonUnresolvedExternal.wasCreated, true);
  assert.notEqual(nonUnresolvedExternal.entity.id, suhe.id);
});

test('bare kinship addresses reuse unique same-world entities while preserving isObservedName and rejecting deictic kinship and placeholders', () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'agent-kinship-reuse';
  const realWorld = { reality: 'real' };
  const fictionalWorld = { reality: 'fictional', worldId: 'story-1', worldFrame: 'fictional' };

  // isObservedName keeps its strict observed-name semantics.
  assert.equal(isObservedName('姥姥'), false);
  assert.equal(isObservedName('爸'), false);
  assert.equal(isObservedName('我妈'), false);
  assert.equal(isReusablePersonName('姥姥'), true);
  assert.equal(isReusablePersonName('爸'), true);
  assert.equal(isReusablePersonName('妈妈'), true);
  assert.equal(isReusablePersonName('我妈'), false);
  assert.equal(isReusablePersonName('他爸'), false);
  assert.equal(isReusablePersonName('my mom'), false);
  assert.equal(isReusablePersonName('人物'), false);
  assert.equal(isReusablePersonName('用户'), false);
  assert.equal(isReusablePersonName('助手'), false);
  assert.equal(isReusablePersonName('爸妈'), false);

  for (const ineligible of ['我妈', '我的妈', '他爸', '你姐', 'my mom', '人物', '用户', '助手', '爸妈']) {
    assert.equal(repository.findReusablePersonEntity({ agentId, name: ineligible }).status, 'ineligible');
  }

  // Real-world bare kinship entity is reused across direct lookup and unresolved-person-* bindings.
  const laolao = repository.upsertEntity({
    agentId, kind: 'person', canonicalName: '姥姥', metadata: { world: realWorld },
  });
  const laolaoFictional = repository.upsertEntity({
    agentId, kind: 'person', canonicalName: '姥姥', metadata: { world: fictionalWorld },
  });

  const foundReal = repository.findReusablePersonEntity({ agentId, name: '姥姥', world: realWorld });
  assert.equal(foundReal.status, 'unique');
  assert.equal(foundReal.entity.id, laolao.id);

  const foundFictional = repository.findReusablePersonEntity({ agentId, name: '姥姥', world: fictionalWorld });
  assert.equal(foundFictional.status, 'unique');
  assert.equal(foundFictional.entity.id, laolaoFictional.id);

  const countBefore = repository.listEntities(agentId, { kind: 'person' }).length;
  const u1 = repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: 'unresolved-person-laolao-1', displayName: '姥姥', world: realWorld,
  });
  const u2 = repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: 'unresolved-person-laolao-2', displayName: '姥姥', world: realWorld,
  });
  assert.equal(u1.wasCreated, false);
  assert.equal(u1.entity.id, laolao.id);
  assert.equal(u2.wasCreated, false);
  assert.equal(u2.entity.id, laolao.id);
  assert.equal(repository.listEntities(agentId, { kind: 'person' }).length, countBefore);
});

test('findReusablePersonEntity and ensureActorEntity match bidirectionally via aliases and converge ambiguous hits onto one unresolved placeholder', () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'agent-alias-snowball';
  const realWorld = { reality: 'real' };

  // 1) Short name first, then full name + short alias.
  const minmin = repository.upsertEntity({
    agentId, kind: 'person', canonicalName: '敏敏', metadata: { world: realWorld },
  });
  const matchByAlias = repository.findReusablePersonEntity({
    agentId, name: '赵敏', aliases: ['敏敏'], world: realWorld,
  });
  assert.equal(matchByAlias.status, 'unique');
  assert.equal(matchByAlias.entity.id, minmin.id);

  const mergedViaActor = repository.ensureActorEntity({
    agentId,
    actorRole: 'other',
    actorKey: 'unresolved-person-zhaomin',
    displayName: '赵敏',
    aliases: ['敏敏'],
    world: realWorld,
  });
  assert.equal(mergedViaActor.wasCreated, false);
  assert.equal(mergedViaActor.entity.id, minmin.id);
  assert.equal(mergedViaActor.entity.canonical_name, '敏敏');
  assert.deepEqual(mergedViaActor.entity.aliases, ['赵敏']);

  // Subsequent lookup by full name alone finds the same entity.
  const matchByFullName = repository.findReusablePersonEntity({
    agentId, name: '赵敏', world: realWorld,
  });
  assert.equal(matchByFullName.status, 'unique');
  assert.equal(matchByFullName.entity.id, minmin.id);

  // 2) Full name first, then short name + full alias.
  const shenqing = repository.upsertEntity({
    agentId, kind: 'person', canonicalName: '沈清', metadata: { world: realWorld },
  });
  const matchReverse = repository.ensureActorEntity({
    agentId,
    actorRole: 'other',
    actorKey: 'unresolved-person-xiaoqing',
    displayName: '小清',
    aliases: ['沈清'],
    world: realWorld,
  });
  assert.equal(matchReverse.wasCreated, false);
  assert.equal(matchReverse.entity.id, shenqing.id);
  assert.equal(matchReverse.entity.canonical_name, '沈清');
  assert.deepEqual(matchReverse.entity.aliases, ['小清']);

  // 3) Strict-superset specificity disambiguates when two distinct people share a nickname.
  const zhoumin = repository.upsertEntity({
    agentId, kind: 'person', canonicalName: '周敏', aliases: ['敏敏'], metadata: { world: realWorld },
  });
  const specificZhao = repository.findReusablePersonEntity({
    agentId, name: '赵敏', aliases: ['敏敏'], world: realWorld,
  });
  assert.equal(specificZhao.status, 'unique');
  assert.equal(specificZhao.entity.id, minmin.id);
  const specificZhou = repository.findReusablePersonEntity({
    agentId, name: '敏敏', aliases: ['周敏'], world: realWorld,
  });
  assert.equal(specificZhou.status, 'unique');
  assert.equal(specificZhou.entity.id, zhoumin.id);

  // Bare shared nickname is ambiguous and converges onto ONE unresolved placeholder across repeated calls.
  const countBeforeAmbiguous = repository.listEntities(agentId, { kind: 'person' }).length;
  const amb1 = repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: 'unresolved-person-mm-1', displayName: '敏敏', aliases: ['小敏'], world: realWorld,
  });
  assert.equal(amb1.wasCreated, true);
  assert.notEqual(amb1.entity.id, minmin.id);
  assert.notEqual(amb1.entity.id, zhoumin.id);
  assert.equal(amb1.entity.metadata.resolution, 'unresolved');
  assert.deepEqual(amb1.entity.aliases, []);

  const amb2 = repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: 'unresolved-person-mm-2', displayName: '敏敏', world: realWorld,
  });
  assert.equal(amb2.wasCreated, false);
  assert.equal(amb2.entity.id, amb1.entity.id);

  const amb3 = repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: 'unresolved-person-mm-3', displayName: '敏敏', world: realWorld,
  });
  assert.equal(amb3.wasCreated, false);
  assert.equal(amb3.entity.id, amb1.entity.id);

  // Only 1 unresolved placeholder row was added, never snowballing into 4th/5th rows.
  assert.equal(repository.listEntities(agentId, { kind: 'person' }).length, countBeforeAmbiguous + 1);

  // Leftover unresolved placeholder does not pollute ambiguous.entities or block unique reuse once disambiguated.
  const ambLookup = repository.findReusablePersonEntity({ agentId, name: '敏敏', world: realWorld });
  assert.equal(ambLookup.status, 'ambiguous');
  assert.deepEqual(new Set(ambLookup.entities.map(entity => entity.id)), new Set([minmin.id, zhoumin.id]));
  assert.equal(ambLookup.unresolvedEntity?.id, amb1.entity.id);

  // Excluding one of the two confirmed candidates resolves uniquely to the other despite the placeholder.
  const excludedOne = repository.findReusablePersonEntity({
    agentId, name: '敏敏', world: realWorld, excludeEntityIds: [zhoumin.id],
  });
  assert.equal(excludedOne.status, 'unique');
  assert.equal(excludedOne.entity.id, minmin.id);
});
