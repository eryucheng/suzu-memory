import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, listPersonFacts, openMemoryDatabase, prepareMemoryEmbeddingDocument,
  searchPersonLexical, actorEntityId } from '../src/index.mjs';

for (const scope of ['host-bound', 'fictional']) test(`search and embedding documents follow ${scope} participant names`, t => {
  const database = openMemoryDatabase();
  t.after(() => database.close());
  const repo = new MemoryRepository(database);
  const agentId = 'participants';
  const world = scope === 'fictional' ? { reality: 'fictional', worldId: 'story', worldFrame: 'fictional' } : {};
  const actor = (role, key, canonicalName) => scope === 'host-bound'
    ? repo.ensureActorEntity({ agentId, actorRole: role, actorKey: key, displayName: canonicalName }).entity
    : repo.upsertEntity({
    id: actorEntityId(agentId, role, key, world), agentId, kind: role === 'agent' ? 'agent' : 'person',
    canonicalName, metadata: { actorRole: role, actorKey: key, world },
  });
  const nate = actor('agent', 'nate', 'Nate');
  const joanna = actor('user', 'joanna', 'Joanna');
  const content = { text: 'Agent gave User a stuffed pup.', personSpans: [
    { start_utf16: 0, end_utf16: 5, entity_id: nate.id },
    { start_utf16: 11, end_utf16: 15, entity_id: joanna.id },
  ] };
  const memory = repo.upsertMemory({ agentId, kind: 'event', layer: 'episodic', content, ...world });
  const search = phrase => repo.search(agentId, phrase, { indexedOnly: true, idsOnly: true });
  const document = prepareMemoryEmbeddingDocument(repo, memory);
  assert.deepEqual(search('Nate gave Joanna a stuffed pup'), [memory.id]);
  assert.match(document.text, /Nate gave Joanna a stuffed pup/u);
  repo.upsertEmbedding({ memoryId: memory.id, model: 'test-vectors', vector: [1, 0], contentHash: document.contentHash });

  actor('agent', 'nate', 'Nathan');
  assert.deepEqual(search('Nate gave Joanna'), []);
  assert.deepEqual(search('Nathan gave Joanna'), [memory.id]);
  assert.match(prepareMemoryEmbeddingDocument(repo, repo.getMemory(memory.id)).text, /Nathan gave Joanna/u);
  assert.equal(repo.listEmbeddings(agentId, 'test-vectors').length, 0);
  assert.equal(repo.getMemory(memory.id).content, content.text);
});

test('person search and reverse lookup reflect source-backed facts and late actor bindings', t => {
  const database = openMemoryDatabase();
  t.after(() => database.close());
  const repo = new MemoryRepository(database);
  const agentId = 'query-plan-agent';
  const world = { reality: 'real', worldId: 'primary', worldFrame: 'physical' };
  const holder = repo.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'reader', displayName: '读者' }).entity;
  const other = repo.upsertEntity({ agentId, kind: 'person', canonicalName: '姐姐' });
  const factInput = { agentId, subjectRole: 'user', subjectKey: 'reader', temporalState: 'current', statePhase: 'active', representationLayer: 'reported', ...world };
  const role = repo.upsertMemory({ ...factInput, id: 'sister', kind: 'relationship', layer: 'relational', stateFamily: 'relationship', content: '她是我姐',
    metadata: { reportedStateDraft: { counterpart: { role: 'other', key: 'entity:' + other.id, entityId: other.id },
      relationshipView: { relationType: 'role', roleCode: 'older_sister', expressedDirection: 'holder_to_counterpart', polarity: 'affirmed' } } } });
  const name = repo.upsertMemory({ ...factInput, id: 'name', kind: 'fact', layer: 'semantic', stateFamily: 'identity', content: '我叫读者',
    metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: '读者' } } } });
  for (const record of [role, name]) repo.linkSource(record.id, repo.upsertSource({ agentId, sourceKind: 'conversation',
    externalId: record.id, content: record.content, ...world }).id);
  const typed = { text: '人物在冲洗胶卷。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: other.id }] };
  repo.upsertMemory({ agentId, id: 'ref', kind: 'event', layer: 'episodic', content: typed, ...world });
  const outsider = repo.upsertEntity({ agentId, kind: 'person', canonicalName: '白雀' });
  const actor = { agentId, actorRole: 'other', actorKey: 'group-speaker', entityId: outsider.id };
  const unboundName = repo.upsertMemory({ ...factInput, id: 'unbound-name', kind: 'fact', layer: 'semantic', stateFamily: 'identity',
    subjectRole: actor.actorRole, subjectKey: actor.actorKey, content: '我叫白雀。',
    metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: '白雀' } } } });
  const unboundRole = repo.upsertMemory({ ...factInput, id: 'unbound-role', kind: 'relationship', layer: 'relational',
    stateFamily: 'relationship', content: '白雀是我妹妹。', metadata: { reportedStateDraft: {
      counterpart: { role: actor.actorRole, key: actor.actorKey },
      relationshipView: { relationType: 'role', roleCode: 'younger_sister', expressedDirection: 'holder_to_counterpart', polarity: 'affirmed' },
    } } });
  for (const record of [unboundName, unboundRole]) repo.linkSource(record.id, repo.upsertSource({ agentId, sourceKind: 'conversation',
    externalId: record.id, content: record.content, ...world }).id);

  for (const scope of [world, undefined]) {
    const relatives = listPersonFacts(repo, agentId, { holderEntityId: holder.id, roleCode: 'older_sister', world: scope });
    assert.deepEqual(relatives.map(fact => fact.counterpart_entity_id), [other.id]);
  }
  assert.deepEqual(listPersonFacts(repo, agentId, { name: '读者', world }).map(fact => fact.holder_entity_id), [holder.id]);
  assert.ok(repo.listEntityMemoryReferences({ agentId, entityIds: [other.id] }).some(row => row.memoryId === 'ref'));
  const find = text => searchPersonLexical(repo, agentId, text, { world, limit: 1 }).map(row => row.memoryId);
  assert.deepEqual(find('读者的姐姐'), ['ref']);
  assert.deepEqual(find('姐'), ['ref']);
  assert.deepEqual(find('读者的姐姐从没去过'), []);
  repo.editMemoryManually({ agentId, memoryId: 'ref', patch: { content: { ...typed, text: '人物开始冲洗。' } } });
  assert.deepEqual(find('读者的姐姐'), ['ref']);
  const outsiderFacts = () => listPersonFacts(repo, agentId, { entityIds: [outsider.id], world });
  assert.deepEqual(outsiderFacts(), []);
  repo.bindActorEntity(actor);
  assert.deepEqual(outsiderFacts().map(row => [row.source_memory_id, row.holder_entity_id, row.counterpart_entity_id]),
    [[unboundName.id, outsider.id, null], [unboundRole.id, holder.id, outsider.id]]);
});

test('third-party person entities without person_fact_index are lexically indexed when source-witnessed and respect safety boundaries', t => {
  const database = openMemoryDatabase();
  t.after(() => database.close());
  const repo = new MemoryRepository(database);
  const agentId = 'thirdparty-lexical';
  const world = { reality: 'real', worldId: 'primary', worldFrame: 'physical' };
  const zhaomin = repo.upsertEntity({
    agentId, id: 'entity-zhaomin', kind: 'person', canonicalName: '敏敏', aliases: ['赵敏'],
  });
  const soup = repo.upsertMemory({
    agentId, id: 'mem-soup', kind: 'event', layer: 'episodic',
    content: { text: '上周四送汤，人物喝完直夸。', personSpans: [{ start_utf16: 6, end_utf16: 8, entity_id: zhaomin.id }] },
    ...world,
  });
  const linkedByEntity = repo.upsertMemory({
    agentId, id: 'mem-entity-only', kind: 'event', layer: 'episodic',
    content: '一起买了甜品带回家。', ...world,
  });
  repo.linkMemoryEntity({ memoryId: linkedByEntity.id, entityId: zhaomin.id });
  const find = text => searchPersonLexical(repo, agentId, text, { world }).map(row => row.memoryId).sort();

  // Before any active source witness, neither canonical_name nor alias leaks into lexical search.
  assert.deepEqual(find('赵敏'), []);
  assert.deepEqual(find('敏敏'), []);

  // Linking an active source mentioning 赵敏 witnesses the entity and indexes both canonical_name and aliases.
  const src = repo.upsertSource({
    agentId, sourceKind: 'conversation', externalId: 'src-zhaomin-soup',
    content: '上周四给赵敏送了一锅汤，她喝完直夸好喝。', ...world,
  });
  repo.linkSource(soup.id, src.id);
  assert.deepEqual(find('赵敏'), ['mem-entity-only', 'mem-soup']);
  assert.deepEqual(find('敏敏'), ['mem-entity-only', 'mem-soup']);

  // Adding a new alias via upsertEntity automatically refreshes memory_fts_people without manual rebuild.
  repo.upsertEntity({ agentId, id: zhaomin.id, kind: 'person', canonicalName: '敏敏', aliases: ['赵敏', '小敏'] });
  assert.deepEqual(find('小敏'), ['mem-entity-only', 'mem-soup']);

  // Generic placeholder entity names never index into memory_fts_people.
  const unnamed = repo.upsertEntity({ agentId, id: 'entity-unnamed', kind: 'person', canonicalName: '未命名人物' });
  const genericMem = repo.upsertMemory({
    agentId, id: 'mem-generic', kind: 'event', layer: 'episodic',
    content: { text: '人物来过。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: unnamed.id }] },
    ...world,
  });
  const genericSrc = repo.upsertSource({
    agentId, sourceKind: 'conversation', externalId: 'src-generic', content: '未命名人物来过。', ...world,
  });
  repo.linkSource(genericMem.id, genericSrc.id);
  assert.deepEqual(find('未命名人物'), []);

  // Deleting the sole witnessing memory withdraws fallback terms from all linked memories.
  repo.setMemoryDeleted({ agentId, memoryId: soup.id, deleted: true });
  assert.deepEqual(find('赵敏'), []);
  assert.deepEqual(find('敏敏'), []);
  assert.deepEqual(find('小敏'), []);

  // Restoring the witnessing memory restores lexical hits.
  repo.setMemoryDeleted({ agentId, memoryId: soup.id, deleted: false });
  assert.deepEqual(find('赵敏'), ['mem-entity-only', 'mem-soup']);
});
