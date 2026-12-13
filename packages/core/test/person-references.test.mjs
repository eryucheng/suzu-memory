import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase, applyMemoryCandidate, createPersonModelCodec, createPersonTextAccessor,
  decodePersonText, encodePersonText, listPersonFacts, normalizePersonText, proposeMemoryStructure,
  readOrganizationInput, resolveMemoryStructureProposal, searchPersonLexical } from '../src/index.mjs';
import { linkPersonObservation } from './person-evidence-fixture.mjs';

const agentId = 'people-agent';
const span = (entity_id, start_utf16 = 0, end_utf16 = 2) => ({ entity_id, start_utf16, end_utf16 });
const typed = (entityId, text = '人物带来了胶卷') => ({ text, personSpans: [span(entityId)] });
const mention = (text, label, id) => span(id, text.indexOf(label), text.indexOf(label) + label.length);
function setup(t) {
  const database = openMemoryDatabase();
  t.after(() => database.close());
  return new MemoryRepository(database);
}

function person(repository, id, metadata, owner = agentId) {
  return repository.upsertEntity({ id, agentId: owner, canonicalName: id, kind: 'person', metadata });
}

test('wire round trips escapes and only resolves complete unescaped person fences', () => {
  const text = '💡人物带来了 P2-Max、P20、P2P、P3 和 ⟦P99⟧，路径 \\share。';
  const input = { text, personSpans: [span('sister', 2, 4)] };
  const wire = encodePersonText(input, () => 'P3');
  assert.equal(wire, '💡⟦P3⟧带来了 P2-Max、P20、P2P、P3 和 \\⟦P99\\⟧，路径 \\\\share。');
  const entity = ref => ref === 'P3' ? 'sister' : null;
  assert.deepEqual(decodePersonText(wire, entity), input);
  assert.deepEqual(decodePersonText('P3 与 ⟦P2-Max⟧、\\q', entity), { text: 'P3 与 ⟦P2-Max⟧、\\q', personSpans: [] });
  assert.throws(() => decodePersonText('⟦P20⟧', entity), /P20/);
  assert.throws(() => decodePersonText('⟦P03⟧', entity), /P03/);
  assert.throws(() => encodePersonText(input, () => 'P2-Max'), /Unassigned/);
  const unstable = { text: '\r\u0301', personSpans: [span('person', 0, 1)] };
  assert.deepEqual(normalizePersonText(unstable), unstable);
  assert.throws(() => encodePersonText(unstable, () => 'P1'), /surrounding grapheme boundaries/);
});

test('person ranges respect Unicode graphemes and pages leave an oversized range at its original cursor', () => {
  const value = { text: 'a👩🏽‍🚀姐姐e\u0301。', personSpans: [span('sister', 'a👩🏽‍🚀'.length, 'a👩🏽‍🚀姐姐'.length)] };
  const { start_utf16: start, end_utf16: end } = value.personSpans[0];
  for (const range of [span('sister', 2, start), span('sister', end, end + 1), span('sister', end, end), span('sister', 0, 100)]) {
    assert.throws(() => normalizePersonText({ ...value, personSpans: [range] }), /grapheme/);
  }
  assert.throws(() => normalizePersonText({ ...value, personSpans: [span('sister', start, end), span('sister', start, end)] }), /disjoint/);
  assert.throws(() => normalizePersonText('\uD800'), /well-formed/);
  const accessor = createPersonTextAccessor(value);
  assert.throws(() => accessor.slice(start + 1, end), /outside/);
  assert.deepEqual(accessor.page(start, 1), { text: '', personSpans: [], nextOffset: start, done: false });
  assert.deepEqual(accessor.slice(start, end), { text: '姐姐', personSpans: [span('sister')] });
  for (let budget = 0; budget <= value.text.length; budget++) {
    let offset = 0, result = '';
    while (offset < value.text.length) {
      let page = accessor.page(offset, budget);
      if (page.nextOffset === offset) page = accessor.page(offset, value.text.length);
      result += page.text;
      assert.ok(page.nextOffset <= start || page.nextOffset >= end);
      offset = page.nextOffset;
    }
    assert.equal(result, value.text);
  }
});

test('normal archive and manual edits preserve referenced identity, validate world and roll back the whole write', t => {
  const repository = setup(t);
  const first = person(repository, 'first');
  const duplicate = person(repository, 'second');
  person(repository, 'wrong-agent', {}, 'foreign-agent');
  const world = { worldId: 'novel', reality: 'fictional', worldFrame: 'fictional' };
  person(repository, 'wrong-world', { world });
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'archive', content: '她带来了胶卷' });
  const { memory } = applyMemoryCandidate(repository, { agentId, kind: 'event', reality: 'real', evidenceMode: 'explicit',
    sourceIds: [source.id], title: typed(first.id, '人物来访'), content: typed(first.id), subjectRole: 'other', subjectKey: 'visitor' });
  assert.equal(memory.content, '人物带来了胶卷');
  assert.deepEqual(repository.readMemoryPersonText(memory.id, 'content'), typed(first.id));
  repository.linkMemoryEntity({ memoryId: memory.id, entityId: first.id });
  assert.deepEqual(repository.listEntityMemoryReferences({ agentId, entityIds: [first.id] }).map(row => ({ ...row })),
    [{ entityId: first.id, memoryId: memory.id, source: 'direct' }]);
  const version = readOrganizationInput(repository, agentId, [memory.id]);
  repository.upsertEntity({ id: first.id, agentId, kind: 'person', canonicalName: '新显示名' });
  assert.equal(version.version, 2);
  assert.equal(readOrganizationInput(repository, agentId, [memory.id]).hash, version.hash);
  for (const entityId of ['wrong-agent', 'wrong-world']) {
    assert.throws(() => repository.editMemoryManually({ agentId, memoryId: memory.id, patch: { content: typed(entityId) } }), /Agent and world/);
    assert.deepEqual(repository.readMemoryPersonText(memory.id, 'content'), typed(first.id));
  }
  assert.throws(() => repository.upsertMemory({ id: 'rejected', agentId, kind: 'event', layer: 'episodic', content: typed('wrong-agent') }), /Agent and world/);
  assert.equal(repository.getMemory('rejected'), null);
  repository.editMemoryManually({ agentId, memoryId: memory.id, patch: { content: typed(duplicate.id) } });
  assert.notEqual(readOrganizationInput(repository, agentId, [memory.id]).hash, version.hash);
  assert.deepEqual(repository.readMemoryPersonText(memory.id, 'content'), typed(duplicate.id));
  repository.editMemoryManually({ agentId, memoryId: memory.id, patch: { content: memory.content } });
  assert.deepEqual(repository.getMemoryDetail(agentId, memory.id).personSpans, { title: [span(first.id)], content: [] });
});

function report(repository, { id, content, draft, subjectKey = 'owner', family = 'identity', world = {} }) {
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content, ...world });
  const memory = repository.upsertMemory({ agentId, id, kind: family === 'relationship' ? 'relationship' : 'fact',
    layer: family === 'relationship' ? 'relational' : 'semantic', stateFamily: family, statePhase: 'active',
    representationLayer: 'reported', temporalState: 'current', subjectRole: 'user', subjectKey, canonicalKey: id, content, ...world,
    metadata: { reportedStateDraft: draft } });
  if (draft.samePerson) linkPersonObservation(repository, memory, source, { value: draft.relationshipView.valueText });
  else repository.linkSource(memory.id, source.id);
  return { source, memory };
}

test('model groups share stable short IDs with source and world restricted names and no cross-group decoding', t => {
  const repository = setup(t);
  const identities = ['one', 'two'];
  for (const id of identities) {
    person(repository, id);
    repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: id, entityId: id, displayName: '匿名用户' });
  }
  const name = id => report(repository, { id: `${id}-name`, subjectKey: id, content: '我叫苏洛。',
    draft: { identityClaim: { identityField: 'name', valueText: '苏洛' } } });
  const first = name('one'), second = name('two');
  const world = { worldId: 'novel', reality: 'fictional', worldFrame: 'fictional' };
  person(repository, 'character', { world });
  const global = createPersonModelCodec({ repository, agentId, entityIds: identities });
  assert.deepEqual(global.people.P1, ['用户', '苏洛', '同名人物']);
  const allowed = new Set([first.memory.id]);
  const sourceView = { allows: memory => allowed.has(memory.id), sourceIds: new Set([first.source.id]) };
  const codec = createPersonModelCodec({ repository, agentId, sourceView, groups: [
    { id: 'first', entityIds: ['one'] }, { id: 'second', texts: [typed('two')] },
    { id: 'story', world, entityIds: ['character'] },
  ] });
  assert.deepEqual(codec.people, {});
  assert.deepEqual(codec.forGroup('first').people, { P1: ['用户', '苏洛'] });
  assert.deepEqual(codec.forGroup('second').people, { P2: ['用户', '匿名用户'] });
  assert.deepEqual(codec.forGroup('story').people, { P3: ['人物'] });
  const scoped = codec.forGroup('first');
  assert.equal(scoped.renderEvidence(typed('one')), '苏洛带来了胶卷');
  assert.equal(codec.forGroup('second').renderEvidence(typed('two')), '匿名用户带来了胶卷');
  assert.throws(() => scoped.renderEvidence(typed('character')), /model group/);
  assert.deepEqual(scoped.encodeFields({ actor: 'one', content: typed('one'), ordinary: 'P2' },
    { entityFields: ['actor'], textFields: ['content'] }), { actor: 'P1', content: '⟦P1⟧带来了胶卷', ordinary: 'P2' });
  assert.throws(() => scoped.decodeText('⟦P2⟧'), /model group/);
  for (const content of [['⟦P1⟧', 'literal'], null, [{ p: 'P1' }]]) {
    assert.throws(() => scoped.decodeFields({ content }, { textFields: ['content'] }), TypeError);
  }
  assert.equal(scoped.decodeEntity('P1'), 'one');
  assert.throws(() => createPersonModelCodec({ repository, agentId, world, entityIds: ['one'] }), /world/);
  assert.throws(() => createPersonModelCodec({ repository, agentId, entityIds: ['one', 'character'] }), /world/);
  assert.equal(global.isCurrent(), true);
  repository.setMemoryDeleted({ agentId, memoryId: second.memory.id });
  assert.equal(global.isCurrent(), false);
  assert.equal(scoped.isCurrent(), true);
});

test('a grouped request exposes only names visible at every group cutoff and source scope', t => {
  const repository = setup(t);
  person(repository, 'owner');
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'owner', entityId: 'owner', displayName: '读者' });
  const { source, memory } = report(repository, { id: 'current-name', content: '我叫新名字。',
    draft: { identityClaim: { identityField: 'name', valueText: '新名字' } } });
  const restricted = { sourceIds: new Set(), observationIds: new Set(), allows: () => false };
  const past = { id: 'past', at: '2001-01-01T00:00:00Z' }, current = { id: 'current' }, hidden = { id: 'hidden', sourceView: restricted };
  const groups = [past, current, hidden].map(group => ({ ...group, entityIds: ['owner'] }));
  const codec = createPersonModelCodec({ repository, agentId, groups });
  assert.deepEqual(codec.forGroup('current').people.P1, ['用户', '新名字']);
  assert.deepEqual(codec.forGroup('past').people.P1, ['用户', '读者']);
  assert.deepEqual(codec.forGroup('hidden').people.P1, ['用户', '读者']);
  assert.equal(codec.forGroup('current').renderEvidence(typed('owner')), '新名字带来了胶卷');
  assert.equal(codec.forGroup('past').renderEvidence(typed('owner')), '读者带来了胶卷');
  assert.equal(codec.forGroup('hidden').renderEvidence(typed('owner')), '读者带来了胶卷');
  assert.deepEqual(codec.people.P1, ['用户']);
  const wider = { sourceIds: new Set([source.id]), allows: row => row.id === memory.id };
  const narrowed = createPersonModelCodec({ repository, agentId, sourceView: restricted, groups: [{ ...current, entityIds: ['owner'], sourceView: wider }] });
  assert.deepEqual(narrowed.forGroup('current').people.P1, ['用户', '读者']);
});

test('changing the world of a signed source removes the fact, lexical hit and current cache revision', t => {
  const repository = setup(t);
  person(repository, 'owner');
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'owner', entityId: 'owner', displayName: '读者' });
  repository.upsertMemory({ agentId, id: 'person-reference', kind: 'event', layer: 'episodic', content: typed('owner') });
  const { source } = report(repository, { id: 'name', content: '我叫祁岚。', draft: { identityClaim: { identityField: 'name', valueText: '祁岚' } } });
  const revision = () => repository.database.prepare("SELECT value FROM memory_meta WHERE key='retrieval-entity-revision'").get().value;
  const initial = revision();
  assert.equal(listPersonFacts(repository, agentId, { name: '祁岚' }).length, 1);
  assert.ok(searchPersonLexical(repository, agentId, '祁岚').some(hit => hit.memoryId === 'person-reference'));
  const move = (worldId, worldFrame) => repository.upsertSource({ agentId, sourceKind: source.source_kind, externalId: source.external_id,
    occurredAt: source.occurred_at, knownAt: source.known_at, speaker: source.speaker, content: source.content, worldId, worldFrame });
  move('dream', 'dream');
  assert.deepEqual(listPersonFacts(repository, agentId, { name: '祁岚' }), []);
  assert.deepEqual(searchPersonLexical(repository, agentId, '祁岚'), []);
  assert.notEqual(revision(), initial);
  move(source.world_id, source.world_frame);
  assert.equal(listPersonFacts(repository, agentId, { name: '祁岚' }).length, 1);
});

test('proposal withdrawal restores the exact typed summary without changing later editions', t => {
  const repository = setup(t);
  person(repository, 'alice');
  person(repository, 'belle');
  const member = id => repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content: id });
  member('one'); member('two'); member('three'); member('four');
  const created = proposeMemoryStructure(repository, { agentId, kind: 'episode', title: '出门',
    content: typed('alice'), memberIds: ['one', 'two'] });
  const memoryId = created.result_memory_id;
  const append = id => proposeMemoryStructure(repository, { agentId, kind: 'episode', operation: 'attach', targetMemoryId: memoryId,
    title: '出门', content: typed('belle'), memberIds: [id] });
  const second = append('three');
  assert.deepEqual(repository.readMemoryPersonText(memoryId, 'content'), typed('belle'));
  resolveMemoryStructureProposal(repository, { agentId, proposalId: second.id, action: 'dismiss' });
  assert.deepEqual(repository.readMemoryPersonText(memoryId, 'content'), typed('alice'));
  const third = append('four');
  repository.editMemoryManually({ agentId, memoryId, patch: { content: '改写后的摘要' } });
  resolveMemoryStructureProposal(repository, { agentId, proposalId: third.id, action: 'dismiss' });
  assert.deepEqual(repository.readMemoryPersonText(memoryId, 'content'), { text: '改写后的摘要', personSpans: [] });
});

test('kinship and same-person projections update names and FTS while original typed records and vectors stay stable', t => {
  const repository = setup(t);
  const database = repository.database;
  const holder = person(repository, 'owner');
  const sister = person(repository, 'unnamed');
  const known = repository.upsertEntity({ agentId, kind: 'person', id: 'known', canonicalName: '得奖的那位祁岚' });
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: holder.id, entityId: holder.id, displayName: '苏洛' });
  const store = (id, entityId) => repository.upsertMemory({ agentId, id, kind: 'event', layer: 'episodic', content: typed(entityId) });
  const memories = [store('from-relation', sister.id), store('from-past', known.id)];
  for (const memory of memories) repository.upsertEmbedding({ memoryId: memory.id, model: 'fixture', vector: [1, 0], contentHash: 'stored' });
  const snapshot = () => [database.prepare("SELECT * FROM memory_nodes WHERE id IN ('from-relation','from-past') ORDER BY id").all(),
    database.prepare('SELECT * FROM memory_person_spans ORDER BY memory_id').all(),
    database.prepare('SELECT * FROM memory_embeddings ORDER BY memory_id').all(), readOrganizationInput(repository, agentId, memories.map(memory => memory.id))];
  const before = snapshot();
  const embeddingTasks = () => repository.listMaintenanceTasks(agentId, { taskTypes: ['memory-embedding'] }).map(task => task.id);
  const priorTasks = embeddingTasks();
  const counterpart = { role: 'other', key: 'entity:' + sister.id, entityId: sister.id, label: '姐姐' };
  const relationshipView = { relationType: 'role', roleCode: 'older_sister', polarity: 'affirmed', expressedDirection: 'holder_to_counterpart' };
  const role = report(repository, { id: 'family-role', family: 'relationship', content: '我姐带来了胶卷。', draft: { counterpart, relationshipView } });
  const kinship = () => listPersonFacts(repository, agentId, { holderEntityId: holder.id, dimension: 'role', roleCode: 'older_sister' });
  assert.equal(kinship()[0].counterpart_entity_id, sister.id);
  const hits = text => searchPersonLexical(repository, agentId, text).map(hit => hit.memoryId).sort();
  assert.ok(hits('苏洛的姐姐').includes('from-relation'));
  assert.ok(hits('姐').includes('from-relation'));
  assert.ok(!hits('姐').includes('from-past'));

  const namingContent = '我姐叫祁岚。姐姐就是得奖的那位祁岚。';
  const witness = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'sister-name', content: namingContent });
  const naming = report(repository, { id: 'sister-name', family: 'relationship', content: namingContent,
    draft: { counterpart, relationshipView: { ...relationshipView, relationType: 'naming', namingType: 'counterpart_name', valueText: '祁岚' },
      samePerson: { entityId: known.id, sourceId: witness.id, anchors: [
        mention(namingContent, '姐姐', sister.id), mention(namingContent, '得奖的那位祁岚', known.id),
      ] } } });
  const codec = createPersonModelCodec({ repository, agentId, entityIds: [holder.id, sister.id, known.id] });
  assert.deepEqual(codec.relationships, [['P3', 'same_person', 'P2'], ['P1', 'older_sister', 'P2']]);
  assert.equal(codec.decodeEntity('P3'), known.id);
  assert.equal(codec.decodeEntity('P2'), sister.id);
  assert.deepEqual(hits('祁岚').filter(id => id.startsWith('from-')), ['from-past', 'from-relation']);
  assert.ok(hits('苏洛的姐姐').includes('from-past'));
  assert.equal(listPersonFacts(repository, agentId, { name: '祁岚' })[0].holder_entity_id, sister.id);

  repository.setMemoryDeleted({ agentId, memoryId: naming.memory.id });
  assert.equal(codec.isCurrent(), false);
  assert.deepEqual(hits('祁岚').filter(id => id.startsWith('from-')), []);
  assert.ok(!hits('苏洛的姐姐').includes('from-past'));
  assert.ok(hits('苏洛的姐姐').includes('from-relation'));
  repository.closeCurrentMemoryState({ agentId, memoryId: role.memory.id, validTo: '2027-01-01T00:00:00Z' });
  assert.deepEqual(kinship(), []);
  assert.ok(!hits('姐').includes('from-relation'));
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(embeddingTasks(), priorTasks);
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
});

test('fact and lexical projection roll back at the same savepoint as reported evidence', t => {
  const repository = setup(t);
  const who = person(repository, 'owner');
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: who.id, entityId: who.id, displayName: '初始昵称' });
  repository.upsertMemory({ agentId, id: 'existing', kind: 'event', layer: 'episodic', content: typed(who.id) });
  repository.transaction(() => {
    assert.throws(() => repository.transaction(() => {
      report(repository, { id: 'discarded', content: '我叫撤回事例。', draft: { identityClaim: { identityField: 'name', valueText: '撤回事例' } } });
      throw new Error('rollback test');
    }), /rollback test/);
    report(repository, { id: 'retained', content: '我叫有效名字。', draft: { identityClaim: { identityField: 'name', valueText: '有效名字' } } });
  });
  assert.deepEqual(listPersonFacts(repository, agentId, { name: '撤回事例' }), []);
  assert.deepEqual(searchPersonLexical(repository, agentId, '撤回事例'), []);
  assert.ok(searchPersonLexical(repository, agentId, '有效名字').some(hit => hit.memoryId === 'existing'));
  assert.throws(() => repository.transaction(() => {
    repository.setMemoryDeleted({ agentId, memoryId: 'retained' });
    throw new Error('cancel');
  }), /cancel/);
  assert.ok(searchPersonLexical(repository, agentId, '有效名字').some(hit => hit.memoryId === 'existing'));
});

test('a closed chain of affirmed same-person observations keeps all request references reversible', t => {
  const repository = setup(t);
  for (const id of ['owner', '甲', '乙', '丙']) person(repository, id);
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'owner', entityId: 'owner', displayName: '读者' });
  for (const [left, right] of [['甲', '乙'], ['乙', '丙'], ['丙', '甲']]) {
    const id = `${left}-${right}`, content = `${left}和${right}是同一个人。`;
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content });
    report(repository, { id, content, family: 'relationship', draft: {
      counterpart: { role: 'other', key: 'entity:' + left, entityId: left },
      relationshipView: { relationType: 'naming', namingType: 'same_person', polarity: 'affirmed', expressedDirection: 'holder_to_counterpart' },
      samePerson: { entityId: right, sourceId: source.id, anchors: [mention(content, left, left), mention(content, right, right)] },
    } });
  }
  const codec = createPersonModelCodec({ repository, agentId, entityIds: ['甲', '乙', '丙'] });
  assert.equal(listPersonFacts(repository, agentId).filter(fact => fact.fact_kind === 'same_person').length, 3);
  assert.deepEqual(codec.relationships, [['P2', 'same_person', 'P1'], ['P3', 'same_person', 'P1']]);
  assert.deepEqual(['P1', 'P2', 'P3'].map(codec.decodeEntity), ['甲', '乙', '丙']);
});

test('decodePersonText decodes non-person E declarations without spans while keeping undeclared E tokens literal', () => {
  const declarations = new Map([
    ['E1', { ref: 'E1', name: '小林', entityId: 'person-lin' }],
    ['E4', { ref: 'E4', name: '小橘' }],
    ['E5', { ref: 'E5', name: '清溪茶馆' }],
  ]);
  const entity = ref => ref === 'P2' ? 'user-1' : null;
  const decoded = decodePersonText(
    String.raw`⟦P2⟧和⟦E1⟧带⟦E4⟧去⟦E5⟧，纸上写着 \⟦E4\⟧、⟦E99⟧ 和 ⟦E0⟧。`,
    entity,
    () => '用户',
    ref => declarations.get(ref),
  );
  assert.equal(decoded.text, '用户和小林带小橘去清溪茶馆，纸上写着 ⟦E4⟧、⟦E99⟧ 和 ⟦E0⟧。');
  assert.deepEqual(decoded.personSpans, [
    { start_utf16: 0, end_utf16: 2, entity_id: 'user-1' },
    { start_utf16: 3, end_utf16: 5, entity_id: 'person-lin' },
  ]);
  assert.throws(() => decodePersonText('⟦E2⟧', entity, () => '用户', () => ({ name: '空标识', entityId: '' })), /Unassigned person reference: E2/);
  assert.throws(() => decodePersonText('⟦E3⟧', entity, () => '用户', () => ({ name: '   ' })), /nonempty readable labels/);
});
