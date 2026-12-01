import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { retrieveMemories } from '../src/index.mjs';
import { createMemorySearchSession } from '../../service/src/search-session.mjs';

test('lexical evidence recognizes an exact phrase containing a host participant name', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'person-exact-phrase-'));
  const databasePath = path.join(directory, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  t.after(() => { database.close(); fs.rmSync(directory, { force: true, recursive: true }); });
  const repository = new MemoryRepository(database), agentId = 'test-participant-phrase';
  const actor = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'mira', displayName: 'Mira' }).entity;
  repository.upsertMemory({ id: 'tent-repair', agentId, kind: 'event', layer: 'episodic', content: {
    text: 'User repaired a canvas tent.', personSpans: [{ start_utf16: 0, end_utf16: 4, entity_id: actor.id }],
  } });
  const result = await retrieveMemories({ databasePath, agentId, query: 'Mira repaired a canvas tent',
    options: { execution: 'inline', language: 'en' } });
  assert.equal(result.candidates.find(item => item.memoryId === 'tent-repair')?.exactPhrase, true);
  assert.match(result.context, /Mira repaired a canvas tent/u);
});

test('lexical recall binds names and kinship to indexed people at the query cutoff', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'person-recall-'));
  const databasePath = path.join(directory, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  t.after(() => { database.close(); fs.rmSync(directory, { force: true, recursive: true }); });
  const repository = new MemoryRepository(database), agentId = 'test-person-lookup';
  const day = '2026-03-05T08:00:00Z', later = '2026-04-05T08:00:00Z';
  const holder = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'reader', displayName: '读者' }).entity;
  const companion = repository.ensureActorEntity({ agentId, actorRole: 'agent', actorKey: 'agent', displayName: '助手' }).entity;
  const person = (id, label, content) => {
    const entity = repository.upsertEntity({ agentId, id, kind: 'person', canonicalName: label });
    repository.bindActorEntity({ agentId, role: 'other', actorRole: 'other', actorKey: 'entity:' + id,
      entityId: id, displayName: label });
    repository.upsertMemory({ id: id + '-record', agentId, kind: 'event', layer: 'episodic',
      content: { text: label + content, personSpans: [{ start_utf16: 0, end_utf16: label.length, entity_id: id }] },
      eventStart: day, knownAt: day, recordedAt: day });
    return entity;
  };
  const sister = person('sister', '姐姐', '在修理一台胶卷相机。');
  const mother = person('mother', '母亲', '在制作手工纸。');
  const father = person('father', '父亲', '在练习木工。');
  const otherSister = person('other-sister', '姐姐', '正在修理墨水笔。');
  const report = (id, subject, family, content, draft, at = day) => {
    const role = subject === holder ? 'user' : 'agent';
    const key = subject === holder ? 'reader' : 'agent';
    const source = repository.upsertSource({ agentId, externalId: id, sourceKind: 'conversation_turn',
      content, occurredAt: at, knownAt: at });
    repository.upsertMemory({ id, agentId, kind: family === 'relationship' ? 'relationship' : 'fact',
      layer: family === 'relationship' ? 'relational' : 'semantic', stateFamily: family,
      representationLayer: 'reported', temporalState: 'current', subjectRole: role, subjectKey: key,
      content, knownAt: at, recordedAt: at, validFrom: at, metadata: { reportedStateDraft: draft } });
    repository.linkSource(id, source.id, 'reported_state_create', { authority: 'subject_firsthand' });
  };
  for (const [subject, entity, code, label] of [[holder, sister, 'older_sister', '姐姐'], [holder, mother, 'mother', '母亲'],
    [holder, father, 'father', '父亲'], [companion, otherSister, 'older_sister', '姐姐']]) {
    report(entity.id + '-role', subject, 'relationship', '这是我的' + label, { holderEntityId: subject.id,
      counterpart: { role: 'other', key: 'entity:' + entity.id, entityId: entity.id, label },
      relationshipView: { relationType: 'role', roleCode: code, label, expressedDirection: 'holder_to_counterpart', polarity: 'affirmed' } });
  }
  report('name', holder, 'identity', '我叫祁野。', { identityClaim: { identityField: 'name', valueText: '祁野' } });
  report('alias', holder, 'identity', '我的别名是纸鹤。', { identityClaim: { identityField: 'alias', valueText: '纸鹤' } }, later);
  const perspective = { speakerRole: 'user', speakerKey: 'reader', addresseeRole: 'agent', addresseeKey: 'agent' };
  const lookup = (query, now = '2026-05-01T00:00:00Z', time) => retrieveMemories({ databasePath, agentId, query, now, time,
    world: { reality: 'real' }, queryPerspective: perspective });
  for (const [query, ids] of [['祁野', [holder.id]], ['我姐的相机', [sister.id]], ['妈做什么？', [mother.id]], ['爸妈', [father.id, mother.id]]]) {
    const result = await lookup(query);
    assert.deepEqual(new Set(result.trace.matchedEntityIds), new Set(ids), query);
    assert.equal(result.vector.status, 'disabled');
  }
  const session = createMemorySearchSession({ memory: { agentId, withRepository: read => read(repository),
    search: (query, request) => retrieveMemories({ databasePath, agentId, query, ...request,
      queryPerspective: perspective, world: { reality: 'real' } }) } });
  t.after(() => session.close());
  const page = await session.execute({ query: '我姐的相机' });
  const rendered = /(⟦P[0-9]+⟧)在修理一台胶卷相机/u.exec(page.text);
  assert.ok(rendered, page.text);
  assert.ok(page.text.includes(JSON.stringify([ '人物', '姐姐' ])), page.text);
  assert.equal(session.decodeReply(rendered[0]), '姐姐在修理一台胶卷相机');

  const current = await lookup('纸鹤的姐姐修什么？');
  assert.deepEqual(current.trace.matchedEntityIds, [sister.id]);
  const historical = await lookup('纸鹤的姐姐修什么？', '2026-03-28T00:00:00Z', { order: 'latest', topic: '纸鹤的姐姐修什么？' });
  assert.deepEqual(historical.trace.matchedEntityIds, []);
  assert.doesNotMatch(historical.context, /纸鹤/u);
});

test('a named speaker and matching topic admit their original statement', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'person-statement-'));
  const databasePath = path.join(directory, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  t.after(() => { database.close(); fs.rmSync(directory, { force: true, recursive: true }); });
  const repository = new MemoryRepository(database), agentId = 'test-person-statement';
  const actors = [
    { actorRole: 'user', actorKey: 'rin', displayName: 'Rin' },
    { actorRole: 'agent', actorKey: 'suzu', displayName: 'Suzu' },
  ];
  const entityIds = actors.map(actor => repository.ensureActorEntity({ agentId, ...actor }).entity.id);
  const statements = ['I like hotpot.', 'I dislike hotpot.'];
  for (const [index, actor] of actors.entries()) {
    const id = 'statement-' + actor.actorKey;
    repository.upsertMemory({ id, agentId, kind: 'utterance', layer: 'episodic', content: statements[index],
      subjectRole: actor.actorRole, subjectKey: actor.actorKey });
    repository.linkMemoryEntities({ memoryId: id, entityIds });
  }
  const result = await retrieveMemories({ databasePath, agentId, query: 'Suzu likes hotpot',
    queryPerspective: { speakerRole: 'agent', speakerKey: 'suzu', speakerNames: ['Suzu'],
      addresseeRole: 'user', addresseeKey: 'rin', addresseeNames: ['Rin'] } });
  assert.match(result.context, /I dislike hotpot\./u);
});
