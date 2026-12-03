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
  add('superset', 'Archive catalog covers records from the north and south reading rooms.', [a, b], { title: 'Archive catalog' });
  add('another-world', 'Archive catalog is incomplete in the version of the story.', [a],
    { ...story, reality: 'fictional', title: 'Archive catalog' });
  add('additional', 'The catalog for the archive can be browsed offline.', [fresh]);
  const result = await search('archive catalog', { options: { maximumContextMemories: 3 } });
  assert.deepEqual(new Set(result.records.map(record => record.memoryId)), new Set(['superset', 'another-world', 'additional']));
  const superset = result.records.find(record => record.memoryId === 'superset');
  assert.match(superset.text, /Event date: 2026-06-22/u);
  assert.match(superset.text, /north and south reading rooms/u);
  assert.doesNotMatch(result.context, /Archive catalog of north records/u);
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
  add('adoption-episode', 'Puppy adoptions brought Coco and Shadow to Lin’s home.', [],
    { kind: 'episode', title: 'Puppy adoptions' });
  const members = ['coco-event', 'shadow-event'];
  for (const id of members) repository.upsertEdge({ agentId, relation: 'part_of_episode', fromMemoryId: id,
    toMemoryId: 'adoption-episode' });
  repository.updateStructureSummary({ agentId, memoryId: 'adoption-episode', title: 'Puppy adoptions',
    content: 'Puppy adoptions brought Coco and Shadow to Lin’s home.', sourceMemoryIds: members });
  const result = await search('puppy adoptions', { anchorMemoryIds: ['adoption-episode'],
    options: { maximumContextMemories: 3 } });
  assert.deepEqual(result.records.map(record => record.memoryId), ['adoption-episode']);
  const [{ text }] = result.records;
  assert.match(text, /coco \[Event week: 2023-07-24 to 2023-07-30\]\nSource message date: 2023-08-11/u);
  assert.match(text, /shadow \[Event week: 2023-07-31 to 2023-08-06\]\nSource message date: 2023-08-13/u);
});
