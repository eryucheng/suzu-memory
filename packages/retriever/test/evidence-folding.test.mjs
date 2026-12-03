import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase, proposeMemoryRelation } from '@suzu-memory/core';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { createMemorySearchSession } from '../../service/src/search-session.mjs';
import { closeRetrievalWorker, retrieveMemories } from '../src/index.mjs';

const agentId = 'fold-recall';
const reportedAt = '2026-07-03T08:00:00Z';
const story = { worldId: 'story', worldFrame: 'fictional' };

function fixture(t) {
  const directory = createTestDirectory(path.join(os.tmpdir(), 'suzu-fold-recall-'));
  const databasePath = path.join(directory, 'memory.db');
  const repository = new MemoryRepository(closeAfterTests(openMemoryDatabase(databasePath)));
  t.after(() => closeRetrievalWorker(databasePath));
  const source = (id, content, world = {}) => repository.upsertSource({ agentId, externalId: id,
    sourceKind: 'conversation', occurredAt: reportedAt, content, ...world }).id;
  const add = (id, content, sources, fields = {}) => {
    const utterance = fields.kind === 'utterance';
    repository.upsertMemory({ agentId, id, kind: 'event', layer: utterance ? 'evidence' : 'episodic',
      recordedAt: reportedAt, content, ...fields });
    for (const sourceId of sources) repository.linkSource(id, sourceId, utterance ? 'verbatim' : 'evidence');
  };
  const search = (query, request = {}) => retrieveMemories({ agentId, databasePath, query, ...request,
    options: { language: 'en', execution: 'inline', ...request.options } });
  return { repository, source, add, search };
}

test('complete quotations replace the derived body and keep the event week and applied explanation in recall', async t => {
  const { repository, source, add, search } = fixture(t);
  const first = 'Robin said the riverside cleanup drew volunteers after the flood.';
  const second = 'The riverside cleanup happened the week before my trip. '
    + 'The volunteers carried out storm debris. '.repeat(25) + 'They found a brass compass.';
  const from = source('flood-report', first, story), anchor = source('cleanup-report', second, story);
  const fiction = { ...story, reality: 'fictional' };
  add('first-quote', first, [from], { ...story, reality: 'real', kind: 'utterance', eventStart: reportedAt });
  add('dated-quote', second, [anchor], { ...story, reality: 'real', kind: 'utterance', eventStart: reportedAt });
  add('cleanup', 'The riverside cleanup began the week after the storm.', [from, anchor], { ...fiction,
    title: 'Riverside cleanup', metadata: { eventTimeSourceId: anchor,
      eventTimeRange: { precision: 'week', startDate: '2026-06-22', endDate: '2026-06-28' } } });
  const coordinator = repository.upsertEntity({ agentId, kind: 'person', canonicalName: 'Robin',
    metadata: { world: fiction } });
  add('flood', { text: 'Robin reported storm flooding in the creekside streets.',
    personSpans: [{ start_utf16: 0, end_utf16: 5, entity_id: coordinator.id }] }, [from], fiction);
  proposeMemoryRelation(repository, { agentId, relation: 'reason_for', fromMemoryId: 'flood', toMemoryId: 'cleanup',
    scope: 'Volunteer response', rationale: { text: 'Coordinator organized the response to remove storm debris.',
      personSpans: [{ start_utf16: 0, end_utf16: 11, entity_id: coordinator.id }] },
    evidenceSourceIds: [from, anchor], weight: 1, confidence: 1 });
  const query = 'riverside cleanup';
  const world = { id: story.worldId, frame: story.worldFrame };
  const options = { maximumContextMemories: 3, minimumChainPathScore: 0.99 };
  const result = await search(query, { world, options });
  assert.deepEqual(new Set(result.records.map(record => record.memoryId)), new Set(['first-quote', 'dated-quote']));
  assert.ok(result.context.includes(first));
  assert.ok(result.context.includes(second));
  assert.doesNotMatch(result.context, /began the week after the storm/u);
  const dated = result.records.find(record => record.memoryId === 'dated-quote');
  assert.match(dated.text, /\[Fictional\] Riverside cleanup \[Event week: 2026-06-22 to 2026-06-28\]/u);
  assert.match(dated.text, /Source message date: 2026-07-03/u);
  assert.match(dated.text, /Reason for the decision \(Volunteer response\): Robin organized/u);
  assert.doesNotMatch(result.records.find(record => record.memoryId === 'first-quote').text, /Event week/u);
  const anchored = await search(query, { world, options, anchorMemoryIds: ['cleanup'] });
  assert.ok(anchored.records.some(record => record.memoryId === 'cleanup'));

  const memory = { agentId, withRepository: read => read(repository),
    search: (query, { anchors, options, signal }) => search(query, { world, signal, anchorMemoryIds: anchors,
      options: { ...options, minimumChainPathScore: 0.99, execution: 'worker' } }) };
  const session = createMemorySearchSession({ memory, language: 'en', maximumSearches: Infinity,
    maximumContextMemories: 3 });
  t.after(() => session.close());
  const model = await session.execute({ query });
  assert.deepEqual(new Set(model.memoryIds), new Set(['first-quote', 'dated-quote']));
  assert.match(model.text, /Robin organized[\s\S]*brass compass/u);
  assert.match(model.text, /Event week: 2026-06-22 to 2026-06-28/u);

  const paged = createMemorySearchSession({ memory, language: 'en', maximumSearches: Infinity,
    maximumContextMemories: 3, maximumContextChars: 750 });
  t.after(() => paged.close());
  const page = await paged.execute({ query });
  assert.ok(page.memoryIds.includes('cleanup'));
  assert.ok(page.text.length <= 750);
  const quotePage = page.records.find(record => record.memoryId === 'dated-quote');
  assert.ok(quotePage.nextOffset > 0);
  const reference = 'm' + (page.memoryIds.indexOf('dated-quote') + 1);
  let delivered = quotePage;
  let quote = delivered.text;
  for (let page = 0; page < 3 && delivered.nextOffset !== null; page++) {
    const next = await paged.execute({ query, limit: 1, anchors: [reference] });
    assert.deepEqual(next.memoryIds, ['dated-quote']);
    assert.equal(next.records[0].textVersion, quotePage.textVersion);
    assert.equal(next.records[0].textOffset, delivered.nextOffset);
    assert.ok(next.text.startsWith('Memory reference: ' + reference + '\n'));
    delivered = next.records[0];
    quote += delivered.text;
  }
  assert.equal(delivered.nextOffset, null);
  assert.match(quote, /brass compass/u);
});

test('an aggregate uses its stored summary inputs and stays when quotations cover only one member', async t => {
  const { repository, source, add, search } = fixture(t);
  const first = 'The harbor renewal opened the north walkway.', second = 'The harbor renewal also rebuilt an accessible ramp.';
  const a = source('walkway-source', first), b = source('ramp-source', second);
  add('walkway', first, [a], { kind: 'utterance' });
  add('ramp', second, [b], { kind: 'utterance' });
  add('walkway-event', 'The north walkway opened during harbor renewal.', [a]);
  add('ramp-event', 'A wheelchair ramp was rebuilt during harbor renewal.', [b]);
  add('summary', 'The harbor renewal opened a walkway and rebuilt the accessible ramp.', [], { kind: 'topic', layer: 'semantic' });
  repository.upsertEdge({ agentId, relation: 'supports_topic', fromMemoryId: 'walkway-event', toMemoryId: 'summary' });
  repository.updateStructureSummary({ agentId, memoryId: 'summary', title: 'Harbor renewal',
    content: 'The harbor renewal opened a walkway and rebuilt the accessible ramp.',
    sourceMemoryIds: ['walkway-event', 'ramp-event'] });
  const recall = excludedMemoryIds => search('harbor renewal', {
    options: { maximumContextMemories: 3, excludedMemoryIds: ['walkway-event', 'ramp-event', ...excludedMemoryIds] },
  });
  const partial = await recall(['ramp']);
  assert.deepEqual(new Set(partial.records.map(record => record.memoryId)), new Set(['walkway', 'summary']));
  assert.match(partial.context, /rebuilt the accessible ramp/u);
  const complete = await recall([]);
  assert.deepEqual(new Set(complete.records.map(record => record.memoryId)), new Set(['walkway', 'ramp']));
  assert.ok(complete.context.includes(first) && complete.context.includes(second));
});

test('same-world derived subsets share the superset slot and refill with independent evidence', async t => {
  const { source, add, search } = fixture(t);
  const a = source('north', 'Archive catalog includes north records.');
  const b = source('south', 'Archive catalog includes south records.');
  const fresh = source('independent', 'Archive catalog can be browsed offline.');
  add('subset', 'Archive catalog of north records.', [a], { title: 'Archive catalog', eventDate: '2026-06-22' });
  add('superset', 'Archive catalog of north records. The catalog also covers the south reading room.', [a, b],
    { title: 'Archive catalog' });
  add('another-world', 'Archive catalog is incomplete in the version of the story.', [a],
    { ...story, reality: 'fictional', title: 'Archive catalog' });
  add('additional', 'The catalog for the archive can be browsed offline.', [fresh]);
  const result = await search('archive catalog', { options: { maximumContextMemories: 3 } });
  assert.ok(result.graph.contextSelection.decisions.some(decision => decision.memoryIds.includes('subset')));
  assert.deepEqual(result.graph.contextSelection.evidenceFolds, [{ memoryId: 'subset', recipientId: 'superset' }]);
  assert.deepEqual(new Set(result.records.map(record => record.memoryId)), new Set(['superset', 'another-world', 'additional']));
  const superset = result.records.find(record => record.memoryId === 'superset');
  assert.match(superset.text, /Event date: 2026-06-22/u);
  assert.match(superset.text, /south reading room/u);
  assert.equal(result.context.match(/Archive catalog of north records/gu)?.length, 1);
});

test('same-body facts retain distinct structured subjects and fold only into a summary with the same subject', async t => {
  for (const names of [['张三', '李四'], ['小林', '小林']]) {
    await t.test(names.join(' / '), async t => {
      const { repository, source, add, search } = fixture(t);
      const ids = ['first', 'second'];
      const bindings = ids.map((key, index) => repository.ensureActorEntity({
        agentId, actorRole: 'other', actorKey: key, displayName: names[index],
      }).entity.id);
      assert.notEqual(bindings[0], bindings[1]);
      const subjects = ids.map(key => ({ subjectRole: 'other', subjectKey: key }));
      const anchor = source('contacts', names.join('和') + '各自确认了联系人名单。');
      const content = '确认了联系人名单。';
      ids.forEach((id, index) => add(id, content, [anchor], { kind: 'fact', ...subjects[index] }));
      const queryPerspective = { speakerKey: ids[0], speakerNames: [names[0]], addresseeKey: ids[1], addresseeNames: [names[1]] };
      const options = { language: 'zh', maximumContextMemories: 2 };
      const query = '确认联系人名单';
      const paired = await search(query, { queryPerspective, options });
      assert.deepEqual(new Set(paired.records.map(record => record.memoryId)), new Set(ids));
      assert.deepEqual(paired.graph.contextSelection.evidenceFolds ?? [], []);
      ids.forEach((id, index) => assert.ok(paired.records.find(record => record.memoryId === id).text.includes('关于' + names[index])));

      add('summary', content + '稍后更新了编号。', [anchor], { ...subjects[0] });
      const covered = await search(query, { queryPerspective, anchorMemoryIds: ['summary'], options: { ...options, maximumContextMemories: 3 } });
      assert.deepEqual(new Set(covered.records.map(record => record.memoryId)), new Set(['summary', 'second']));
      assert.deepEqual(covered.graph.contextSelection.evidenceFolds, [{ memoryId: 'first', recipientId: 'summary' }]);
    });
  }
});

test('same-body facts with the same subject retain different object identities', async t => {
  const { repository, source, add, search } = fixture(t);
  repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'zhang', displayName: '张三' });
  const objects = ['first-zhou', 'second-zhou'].map(actorKey => repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey, displayName: '小周',
  }).entity.id);
  const text = '与小周确认了联系人名单。';
  const anchor = source('contacts', '张三确认了两份联系人名单，随后核对了编号。');
  const statement = (entityId, suffix = '') => ({ text: text + suffix,
    personSpans: [{ start_utf16: 1, end_utf16: 3, entity_id: entityId }] });
  const subject = { subjectRole: 'other', subjectKey: 'zhang' };
  for (const [id, object] of [['first', objects[0]], ['second', objects[1]], ['duplicate', objects[0]]]) {
    add(id, statement(object), [anchor], { ...subject, kind: 'fact', title: '联系人名单 ' + id });
  }
  const query = '确认联系人名单';
  const options = { language: 'zh', maximumContextMemories: 2 };
  const paired = await search(query, { anchorMemoryIds: ['first'], options });
  assert.deepEqual(new Set(paired.records.map(record => record.memoryId)), new Set(['first', 'second']));
  assert.deepEqual(paired.graph.contextSelection.evidenceFolds ?? [], []);

  const withoutLimitPressure = await search(query, { anchorMemoryIds: ['first'],
    options: { ...options, maximumContextMemories: 3 } });
  assert.deepEqual(new Set(withoutLimitPressure.records.map(record => record.memoryId)), new Set(['first', 'second']));
  assert.deepEqual(withoutLimitPressure.graph.contextSelection.evidenceFolds ?? [], []);

  add('summary', statement(objects[0], '随后核对了编号。'), [anchor], { ...subject, title: '联系人名单的补记' });
  const covered = await search(query, { anchorMemoryIds: ['summary'],
    options: { ...options, maximumContextMemories: 4, excludedMemoryIds: ['duplicate'] } });
  assert.deepEqual(new Set(covered.records.map(record => record.memoryId)), new Set(['summary', 'second']));
  assert.deepEqual(covered.graph.contextSelection.evidenceFolds, [{ memoryId: 'first', recipientId: 'summary' }]);
});

test('same-body facts deduplicate matching person spans after Unicode normalization', async t => {
  const { repository, source, add, search } = fixture(t);
  repository.ensureActorEntity({ agentId, actorRole: 'other', actorKey: 'zhang', displayName: '张三' });
  const { entity: zhou } = repository.ensureActorEntity({
    agentId, actorRole: 'other', actorKey: 'zhou', displayName: '小周',
  });
  const text = '已核对Ⅱ号联系人名单，与小周确认通过。';
  const anchor = source('contacts', text);
  for (const [id, body] of [['first', text], ['duplicate', text.replace('Ⅱ', 'II')]]) {
    const start = body.indexOf('小周');
    add(id, { text: body, personSpans: [{ start_utf16: start, end_utf16: start + 2, entity_id: zhou.id }] },
      [anchor], { subjectRole: 'other', subjectKey: 'zhang', kind: 'fact', title: '已核对联系人名单' });
  }
  const result = await search('核对联系人名单', { anchorMemoryIds: ['first'],
    options: { language: 'zh', maximumContextMemories: 2 } });
  assert.deepEqual(result.records.map(record => record.memoryId), ['first']);
});

test('an episode displays each folded event range together with its own source message date', async t => {
  const { repository, source, add, search } = fixture(t);
  for (const [id, occurredAt, startDate, endDate] of [
    ['coco', '2023-08-10T16:10:00Z', '2023-07-24', '2023-07-30'],
    ['shadow', '2023-08-13T07:14:00Z', '2023-07-31', '2023-08-06'],
  ]) {
    const anchor = source(id, `Puppy adoptions: Lin described adopting ${id}.`, { occurredAt });
    add(`${id}-event`, `Puppy adoptions: Lin adopted ${id}.`, [anchor],
      { title: id, metadata: { eventTimeSourceId: anchor, eventTimeRange: { startDate, endDate, precision: 'week' } } });
  }
  const content = 'Puppy adoptions: Lin adopted coco. Puppy adoptions: Lin adopted shadow.';
  add('adoption-episode', content, [], { kind: 'episode', title: 'Puppy adoptions' });
  const members = ['coco-event', 'shadow-event'];
  for (const id of members) repository.upsertEdge({ agentId, relation: 'part_of_episode', fromMemoryId: id,
    toMemoryId: 'adoption-episode' });
  repository.updateStructureSummary({ agentId, memoryId: 'adoption-episode', title: 'Puppy adoptions',
    content, sourceMemoryIds: members });
  const result = await search('puppy adoptions', { anchorMemoryIds: ['adoption-episode'],
    options: { maximumContextMemories: 3 } });
  assert.deepEqual(result.records.map(record => record.memoryId), ['adoption-episode']);
  const [{ text }] = result.records;
  assert.match(text, /coco \[Event week: 2023-07-24 to 2023-07-30\]\nSource message date: 2023-08-11/u);
  assert.match(text, /shadow \[Event week: 2023-07-31 to 2023-08-06\]\nSource message date: 2023-08-13/u);
});

test('a rolling episode cannot replace a selected duration it omits or contradicts', async t => {
  for (const summary of ['那段时间她经常走路回家。', '她第一次走路回家用了四十分钟。']) {
    await t.test(summary, async t => {
      const { repository, source, add, search } = fixture(t);
      const fact = '她第一次走路回家用了快一个钟头。';
      const anchor = source('walk', fact);
      add('walk', fact, [anchor], { title: '走路回家', eventDate: '2026-07-03' });
      add('episode', summary, [], { kind: 'episode', title: '通勤记录' });
      repository.updateStructureSummary({ agentId, memoryId: 'episode', title: '通勤记录',
        content: summary, sourceMemoryIds: ['walk'] });

      const result = await search('走路回家', { options: { language: 'zh', maximumContextMemories: 2 } });
      assert.deepEqual(result.graph.contextSelection.decisions[0].memoryIds, ['walk']);
      assert.deepEqual(result.graph.contextSelection.evidenceFolds ?? [], []);
      const record = result.records.find(record => record.memoryId === 'walk');
      assert.match(record.text, /记忆编号：walk[\s\S]*她第一次走路回家用了快一个钟头。/u);
      assert.ok(result.records.find(record => record.memoryId === 'episode').text.includes(summary));
    });
  }
});

test('a broad topic leaves selected naming exceptions and changes of byline in the delivered records', async t => {
  const { repository, source, add, search } = fixture(t);
  const facts = [
    ['deadline', '截稿日称呼例外', '截稿日仍叫秦渡，不叫先生。'],
    ['byline', '节目单署名变更', '节目单署名由秦渡改为沈砚，海报不改。'],
  ];
  for (const [id, title, fact] of facts) add(id, fact, [source(id, fact)], { title });
  const summary = '截稿日的称呼和节目单的署名各有约定。平时可以称先生。';
  add('topic', summary, [], { kind: 'topic', title: '称呼与署名约定' });
  repository.updateStructureSummary({ agentId, memoryId: 'topic', title: '称呼与署名约定',
    content: summary, sourceMemoryIds: facts.map(([id]) => id) });

  for (const [id, query, fact] of facts) {
    const result = await search(query, { options: { language: 'zh', maximumContextMemories: 3 } });
    assert.deepEqual(result.graph.contextSelection.decisions[0].memoryIds, [id]);
    assert.ok(!result.graph.contextSelection.evidenceFolds?.some(fold => fold.memoryId === id));
    assert.ok(result.records.find(record => record.memoryId === id).text.includes(fact));
  }
});

test('identical names attached to distinct people do not establish summary coverage', async t => {
  const { repository, source, add, search } = fixture(t);
  const fact = '小祝的包裹送到街角便利店。';
  const anchor = source('parcel', fact);
  const people = ['customer', 'clerk'].map(key => {
    const person = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '小祝', identityKey: key });
    repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: key, entityId: person.id, displayName: '小祝' });
    return person;
  });
  const statement = (person, prefix = '') => ({ text: prefix + fact,
    personSpans: [{ start_utf16: prefix.length, end_utf16: prefix.length + 2, entity_id: person.id }] });
  add('parcel', statement(people[0]), [anchor], { title: '街角便利店' });
  const summary = statement(people[1], '记录了两次取件。');
  add('episode', summary, [], { kind: 'episode', title: '取件记录' });
  repository.updateStructureSummary({ agentId, memoryId: 'episode', title: '取件记录',
    content: summary, sourceMemoryIds: ['parcel'] });

  assert.notEqual(people[0].id, people[1].id);
  const memory = { agentId, withRepository: read => read(repository),
    search: (query, { options }) => search(query, { options }) };
  const session = createMemorySearchSession({ memory, language: 'zh', maximumContextMemories: 2 });
  t.after(() => session.close());
  const result = await session.execute({ query: '街角便利店' });
  assert.deepEqual(new Set(result.memoryIds), new Set(['parcel', 'episode']));
  const references = [...result.text.matchAll(/⟦(P\d+)⟧的包裹送到街角便利店/gu)].map(([, id]) => id);
  assert.equal(new Set(references).size, 2);
  assert.equal(result.text.match(/同名人物/gu)?.length, 2);
});
