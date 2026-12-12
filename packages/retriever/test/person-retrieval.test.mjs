import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryRepository, listPersonFacts, openMemoryDatabase } from '@suzu-memory/core';
import { createRecallPersonProjection, fitRecallRecords, retrieveMemories } from '../src/index.mjs';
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
  assert.match(result.context, /User \(Mira\) repaired a canvas tent/u);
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

test('recall person projection preserves non-empty literal for unnamed third-party people while keeping role fallback for blank literals and host actors', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'person-literal-fallback-'));
  const databasePath = path.join(directory, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  t.after(() => { database.close(); fs.rmSync(directory, { force: true, recursive: true }); });
  const repository = new MemoryRepository(database), agentId = 'test-literal-fallback';

  const user = repository.upsertEntity({ agentId, id: 'host-user', kind: 'person', canonicalName: '用户' });
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'host-user-a', entityId: user.id, displayName: '甲' });
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'host-user-b', entityId: user.id, displayName: '乙' });
  const assistant = repository.upsertEntity({ agentId, id: 'host-agent', kind: 'agent', canonicalName: '助手' });
  repository.bindActorEntity({ agentId, actorRole: 'agent', actorKey: 'agent-a', entityId: assistant.id, displayName: '铃甲' });
  repository.bindActorEntity({ agentId, actorRole: 'agent', actorKey: 'agent-b', entityId: assistant.id, displayName: '铃乙' });
  const unnamedOther = repository.upsertEntity({ agentId, id: 'other-suhe', kind: 'person', canonicalName: '苏禾' });

  const zhProject = createRecallPersonProjection(repository, agentId, { language: 'zh' });
  const enProject = createRecallPersonProjection(repository, agentId, { language: 'en' });
  const page = value => [{ record: { world: {} }, value }];

  const phrase = '用户当天带小橘去宠物诊所称体重，称得十斤半，苏禾说刚刚好。';
  const phraseValue = {
    text: phrase,
    personSpans: [
      { start_utf16: 0, end_utf16: 2, entity_id: user.id },
      { start_utf16: phrase.indexOf('苏禾说刚刚好'), end_utf16: phrase.indexOf('苏禾说刚刚好') + '苏禾说刚刚好'.length, entity_id: unnamedOther.id },
    ],
  };
  assert.equal(zhProject(page(phraseValue)).texts[0], '用户当天带小橘去宠物诊所称体重，称得十斤半，苏禾说刚刚好。');
  assert.equal(enProject(page(phraseValue)).texts[0], 'User当天带小橘去宠物诊所称体重，称得十斤半，苏禾说刚刚好。');

  const blankLiteral = { text: '称得十斤半，   。', personSpans: [{ start_utf16: 6, end_utf16: 9, entity_id: unnamedOther.id }] };
  assert.equal(zhProject(page(blankLiteral)).texts[0], '称得十斤半，人物。');
  assert.equal(enProject(page(blankLiteral)).texts[0], '称得十斤半，Person。');

  const genericPlaceholder = { text: '人物来过。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: unnamedOther.id }] };
  assert.equal(zhProject(page(genericPlaceholder)).texts[0], '人物来过。');
  assert.equal(enProject(page(genericPlaceholder)).texts[0], 'Person来过。');

  const hostLiterals = {
    text: '旧称呼和旧助手聊了天。',
    personSpans: [
      { start_utf16: 0, end_utf16: 3, entity_id: user.id },
      { start_utf16: 4, end_utf16: 7, entity_id: assistant.id },
    ],
  };
  assert.equal(zhProject(page(hostLiterals)).texts[0], '用户和助手聊了天。');
  assert.equal(enProject(page(hostLiterals)).texts[0], 'User和Agent聊了天。');

  repository.upsertMemory({
    id: 'weigh-legacy-span',
    agentId,
    kind: 'event',
    layer: 'episodic',
    content: phraseValue,
  });
  const retrieved = await retrieveMemories({
    databasePath,
    agentId,
    query: '带小橘去宠物诊所称体重',
    options: { execution: 'inline' },
  });
  assert.match(retrieved.context, /用户当天带小橘去宠物诊所称体重，称得十斤半，苏禾说刚刚好。/u);
});

test('non-identity state memories witness observed person names for placeholder spans without leaking retracted, future, generic, or unwitnessed names', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'person-state-observed-'));
  const databasePath = path.join(directory, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  t.after(() => { database.close(); fs.rmSync(directory, { force: true, recursive: true }); });
  const repository = new MemoryRepository(database), agentId = 'test-state-observed';

  const introDay = '2026-09-05T10:00:00Z';
  const day = '2026-09-10T10:00:00Z';
  const user = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'owner', displayName: '用户' }).entity;
  const xiaozhou = repository.upsertEntity({ agentId, id: 'entity-xiaozhou', kind: 'person', canonicalName: '小周' });
  const unwitnessed = repository.upsertEntity({ agentId, id: 'entity-unwitnessed', kind: 'person', canonicalName: '何阿姨' });
  const genericEn = repository.upsertEntity({ agentId, id: 'entity-generic-en', kind: 'person', canonicalName: 'Person' });
  const genericAssistant = repository.upsertEntity({ agentId, id: 'entity-generic-asst', kind: 'person', canonicalName: 'Assistant' });

  // The entity's literal mention lives on a non-identity state memory
  // (affective_association) with empty person_fact_index, while subsequent event/goal spans store '人物'.
  const introSource = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-intro',
    content: '反复看小周白天排练吉他的视频，看着看着就笑。',
    occurredAt: introDay, knownAt: introDay,
  });
  const introState = repository.upsertMemory({
    id: 'reported-state-xiaozhou-video', agentId, kind: 'belief_state', layer: 'semantic',
    stateFamily: 'affective_association', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: 'owner',
    title: {
      text: '用户看小周排练视频就笑',
      personSpans: [
        { start_utf16: 0, end_utf16: 2, entity_id: user.id },
        { start_utf16: 3, end_utf16: 5, entity_id: xiaozhou.id },
      ],
    },
    content: {
      text: '用户反复看小周白天排练吉他的视频，看着看着就笑。',
      personSpans: [
        { start_utf16: 0, end_utf16: 2, entity_id: user.id },
        { start_utf16: 5, end_utf16: 7, entity_id: xiaozhou.id },
      ],
    },
    knownAt: introDay, recordedAt: introDay, validFrom: introDay,
  });
  repository.linkSource(introState.id, introSource.id);

  const lampSource = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-lamp',
    content: '给小周下单了台护眼台灯，快递后天到前台，希望他别嫌弃。',
    occurredAt: day, knownAt: day,
  });
  const lampEvent = repository.upsertMemory({
    id: 'mem-lamp-event', agentId, kind: 'event', layer: 'episodic',
    title: {
      text: '用户给人物下单护眼台灯',
      personSpans: [
        { start_utf16: 0, end_utf16: 2, entity_id: user.id },
        { start_utf16: 3, end_utf16: 5, entity_id: xiaozhou.id },
      ],
    },
    content: {
      text: '用户给人物下单护眼台灯，快递后天到前台。',
      personSpans: [
        { start_utf16: 0, end_utf16: 2, entity_id: user.id },
        { start_utf16: 3, end_utf16: 5, entity_id: xiaozhou.id },
      ],
    },
    eventStart: day, knownAt: day, recordedAt: day,
  });
  repository.linkSource(lampEvent.id, lampSource.id);

  const lampGoal = repository.upsertMemory({
    id: 'mem-lamp-goal', agentId, kind: 'plan', layer: 'prospective',
    stateFamily: 'goal', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: 'owner',
    content: {
      text: '用户给人物买的护眼台灯预计后天到前台，用户希望人物别嫌弃。',
      personSpans: [
        { start_utf16: 0, end_utf16: 2, entity_id: user.id },
        { start_utf16: 3, end_utf16: 5, entity_id: xiaozhou.id },
        { start_utf16: 19, end_utf16: 21, entity_id: user.id },
        { start_utf16: 23, end_utf16: 25, entity_id: xiaozhou.id },
      ],
    },
    knownAt: day, recordedAt: day, validFrom: day,
  });
  repository.linkSource(lampGoal.id, lampSource.id);

  const unwitnessedSource = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-unwitnessed',
    content: '我妈抢了三回话。', occurredAt: day, knownAt: day,
  });
  const unwitnessedMem = repository.upsertMemory({
    id: 'mem-unwitnessed', agentId, kind: 'event', layer: 'episodic',
    content: { text: '何阿姨抢了三回话。', personSpans: [{ start_utf16: 0, end_utf16: 3, entity_id: unwitnessed.id }] },
    knownAt: day, recordedAt: day,
  });
  repository.linkSource(unwitnessedMem.id, unwitnessedSource.id);

  const genericSource = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-generic',
    content: 'Person and Assistant visited the shop.', occurredAt: day, knownAt: day,
  });
  for (const [id, entity, label] of [['mem-generic-en', genericEn, 'Person'], ['mem-generic-asst', genericAssistant, 'Assistant']]) {
    const mem = repository.upsertMemory({
      id, agentId, kind: 'event', layer: 'episodic',
      content: { text: `${label} visited the shop.`, personSpans: [{ start_utf16: 0, end_utf16: label.length, entity_id: entity.id }] },
      knownAt: day, recordedAt: day,
    });
    repository.linkSource(mem.id, genericSource.id);
  }

  // Normal recall renders 小周 for both episodic event and reported-state goal, with zero '人物' leak.
  const retrieved = await retrieveMemories({
    databasePath, agentId, query: '小周 护眼台灯',
    options: { execution: 'inline' },
  });
  assert.ok(retrieved.trace.matchedEntityIds.includes(xiaozhou.id));
  assert.match(retrieved.context, /用户给小周下单护眼台灯，快递后天到前台。/u);
  assert.match(retrieved.context, /用户给小周买的护眼台灯预计后天到前台，用户希望小周别嫌弃。/u);
  assert.doesNotMatch(retrieved.context, /人物/u);

  // Restricted sourceView and earlier cutoff MUST NOT leak 小周 from canonical_name.
  const page = [{ record: { world: {} }, value: repository.readMemoryPersonText(lampEvent.id, 'content') }];
  const restricted = createRecallPersonProjection(repository, agentId, {
    language: 'zh', sourceView: { sourceIds: new Set(), allows: () => false },
  });
  assert.equal(restricted(page).texts[0], '用户给人物下单护眼台灯，快递后天到前台。');

  const beforeIntro = createRecallPersonProjection(repository, agentId, {
    language: 'zh', at: Date.parse('2026-09-01T00:00:00Z'),
  });
  assert.equal(beforeIntro(page).texts[0], '用户给人物下单护眼台灯，快递后天到前台。');

  // Normalized canonical_name witnessed by an active memory+source resolves cleanly; generic labels stay generic.
  const zhProject = createRecallPersonProjection(repository, agentId, { language: 'zh' });
  const enProject = createRecallPersonProjection(repository, agentId, { language: 'en' });
  assert.equal(
    zhProject([{ record: { world: {} }, value: { text: '人物抢了三回话。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: unwitnessed.id }] } }]).texts[0],
    '何阿姨抢了三回话。',
  );
  assert.equal(
    enProject([{ record: { world: {} }, value: { text: '人物 visited the shop.', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: genericEn.id }] } }]).texts[0],
    'Person visited the shop.',
  );
  assert.equal(
    enProject([{ record: { world: {} }, value: { text: '人物 visited the shop.', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: genericAssistant.id }] } }]).texts[0],
    'Person visited the shop.',
  );

  // Deleting only introState keeps 小周 witnessed by active lampSource; deleting all witnessing memories falls back to 人物.
  repository.setMemoryDeleted({ agentId, memoryId: introState.id });
  assert.equal(zhProject(page).texts[0], '用户给小周下单护眼台灯，快递后天到前台。');
  repository.setMemoryDeleted({ agentId, memoryId: lampEvent.id });
  repository.setMemoryDeleted({ agentId, memoryId: lampGoal.id });
  assert.equal(zhProject(page).texts[0], '用户给人物下单护眼台灯，快递后天到前台。');
});

test('person-view resolves relationship-only, source-normalized, and bare-kinship entities while blocking denied, erased, future, and ambiguous leaks', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'person-p12-resolution-'));
  const databasePath = path.join(directory, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  t.after(() => { database.close(); fs.rmSync(directory, { force: true, recursive: true }); });
  const repository = new MemoryRepository(database), agentId = 'test-p12-resolution';

  const day = '2026-09-12T10:00:00Z';
  const user = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'owner', displayName: '用户' }).entity;
  const shenqing = repository.upsertEntity({ agentId, id: 'entity-shenqing', kind: 'person', canonicalName: '沈清' });
  const sister = repository.upsertEntity({ agentId, id: 'entity-jie', kind: 'person', canonicalName: '姐' });
  const deniedPerson = repository.upsertEntity({ agentId, id: 'entity-denied', kind: 'person', canonicalName: '假名字' });
  const restrictedPerson = repository.upsertEntity({ agentId, id: 'entity-restricted', kind: 'person', canonicalName: '隐秘名' });
  const erasedPerson = repository.upsertEntity({ agentId, id: 'entity-erased', kind: 'person', canonicalName: '已删人' });
  const ambiguousPerson = repository.upsertEntity({ agentId, id: 'entity-ambiguous', kind: 'person', canonicalName: '多绑定人' });
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'amb-a', entityId: ambiguousPerson.id, displayName: '甲' });
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'amb-b', entityId: ambiguousPerson.id, displayName: '乙' });

  // 1. Relationship-only literal witness.
  const relSource = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-shenqing',
    content: '刚跟沈清聊吃的才撑住夜班。', occurredAt: day, knownAt: day,
  });
  const relMem = repository.upsertMemory({
    id: 'rel-shenqing', agentId, kind: 'relationship', layer: 'relational',
    stateFamily: 'relationship', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: 'owner',
    content: {
      text: '用户夜班时与沈清聊吃的。',
      personSpans: [
        { start_utf16: 0, end_utf16: 2, entity_id: user.id },
        { start_utf16: 6, end_utf16: 8, entity_id: shenqing.id },
      ],
    },
    knownAt: day, recordedAt: day, validFrom: day,
    metadata: {
      reportedStateDraft: {
        relationshipView: { relationType: 'other', namingType: 'none', polarity: 'affirmed', expressedDirection: 'about_pair' },
      },
    },
  });
  repository.linkSource(relMem.id, relSource.id);

  // 2. Bare kinship label without speakerEntityId kinship fact (mirrors 妈 / 姐).
  const sisterSource = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-jie',
    content: '还没想好姐的生日礼物，她当护士太忙了。', occurredAt: day, knownAt: day,
  });
  const sisterMem = repository.upsertMemory({
    id: 'goal-jie', agentId, kind: 'open_loop', layer: 'prospective',
    stateFamily: 'goal', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: 'owner',
    content: { text: '用户尚未想好姐的生日礼物。', personSpans: [
      { start_utf16: 0, end_utf16: 2, entity_id: user.id },
      { start_utf16: 6, end_utf16: 7, entity_id: sister.id },
    ] },
    knownAt: day, recordedAt: day, validFrom: day,
  });
  repository.linkSource(sisterMem.id, sisterSource.id);

  // 3. Denied relationship and restricted identity name MUST NOT witness a display name.
  const deniedSource = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-denied',
    content: '他不是假名字。', occurredAt: day, knownAt: day,
  });
  const deniedMem = repository.upsertMemory({
    id: 'rel-denied', agentId, kind: 'relationship', layer: 'relational',
    stateFamily: 'relationship', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: 'owner',
    content: { text: '用户否认对方是假名字。', personSpans: [{ start_utf16: 7, end_utf16: 10, entity_id: deniedPerson.id }] },
    knownAt: day, recordedAt: day, validFrom: day,
    metadata: {
      reportedStateDraft: {
        relationshipView: { relationType: 'other', namingType: 'none', polarity: 'denied', expressedDirection: 'about_pair' },
      },
    },
  });
  repository.linkSource(deniedMem.id, deniedSource.id);

  const restrictedSource = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-restricted',
    content: '证件名是隐秘名。', occurredAt: day, knownAt: day,
  });
  const restrictedMem = repository.upsertMemory({
    id: 'id-restricted', agentId, kind: 'fact', layer: 'semantic',
    stateFamily: 'identity', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'other', subjectKey: 'entity:' + restrictedPerson.id,
    content: { text: '隐秘名的证件信息。', personSpans: [{ start_utf16: 0, end_utf16: 3, entity_id: restrictedPerson.id }] },
    knownAt: day, recordedAt: day, validFrom: day,
    metadata: {
      reportedStateDraft: { identityClaim: { identityField: 'name', sensitivity: 'restricted', valueText: '隐秘名' } },
    },
  });
  repository.linkSource(restrictedMem.id, restrictedSource.id);

  // 4. Erased source MUST NOT witness a display name.
  const erasedSource = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-erased',
    content: '已删人来过。', occurredAt: day, knownAt: day,
  });
  const erasedMem = repository.upsertMemory({
    id: 'evt-erased', agentId, kind: 'event', layer: 'episodic',
    content: { text: '已删人来过。', personSpans: [{ start_utf16: 0, end_utf16: 3, entity_id: erasedPerson.id }] },
    knownAt: day, recordedAt: day,
  });
  repository.linkSource(erasedMem.id, erasedSource.id);
  repository.database.prepare("UPDATE source_records SET metadata_json=json_set(metadata_json,'$.eventSourceErased',json('true')) WHERE id=?")
    .run(erasedSource.id);

  const zhProject = createRecallPersonProjection(repository, agentId, { language: 'zh', speakerEntityId: user.id });
  const refProject = createRecallPersonProjection(repository, agentId, { language: 'zh', speakerEntityId: user.id, references: new Map() });
  const placeholder = (id, suffix = '来过。') => [{ record: { world: {} }, value: {
    text: '人物' + suffix, personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: id }],
  } }];

  assert.equal(zhProject(placeholder(shenqing.id, '打电话说要熬夜。')).texts[0], '沈清打电话说要熬夜。');
  assert.equal(zhProject(placeholder(sister.id, '的生日礼物。')).texts[0], '姐的生日礼物。');
  assert.deepEqual(refProject(placeholder(shenqing.id)).people.P1, ['人物', '沈清']);
  assert.deepEqual(refProject(placeholder(sister.id)).people.P1, ['人物', '姐']);

  // Safety boundaries: denied relationship, restricted identity, erased source, ambiguous bindings, and restricted sourceView.
  assert.equal(zhProject(placeholder(deniedPerson.id)).texts[0], '人物来过。');
  assert.equal(zhProject(placeholder(restrictedPerson.id)).texts[0], '人物来过。');
  assert.equal(zhProject(placeholder(erasedPerson.id)).texts[0], '人物来过。');
  assert.equal(zhProject(placeholder(ambiguousPerson.id)).texts[0], '用户来过。');

  const blocked = createRecallPersonProjection(repository, agentId, {
    language: 'zh', sourceView: { sourceIds: new Set(), allows: () => false },
  });
  assert.equal(blocked(placeholder(shenqing.id)).texts[0], '人物来过。');
  assert.equal(blocked(placeholder(sister.id)).texts[0], '人物来过。');
});

test('retrieveMemories finds placeholder-span third-party memories via witnessed alias fallback', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'person-alias-recall-'));
  const databasePath = path.join(directory, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  t.after(() => { database.close(); fs.rmSync(directory, { force: true, recursive: true }); });
  const repository = new MemoryRepository(database);
  const agentId = 'alias-recall-agent';
  const day = '2026-09-10T10:00:00Z';
  const zhaomin = repository.upsertEntity({
    agentId, id: 'entity-zhaomin', kind: 'person', canonicalName: '敏敏', aliases: ['赵敏'],
  });
  const soup = repository.upsertMemory({
    id: 'mem-soup', agentId, kind: 'event', layer: 'episodic',
    title: '送汤',
    content: { text: '上周四送汤，人物喝完直夸。', personSpans: [{ start_utf16: 6, end_utf16: 8, entity_id: zhaomin.id }] },
    knownAt: day, recordedAt: day,
  });
  const source = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-soup',
    content: '上周四给赵敏送汤，她喝完直夸。', occurredAt: day, knownAt: day,
  });
  repository.linkSource(soup.id, source.id);

  const byAlias = await retrieveMemories({
    databasePath, agentId, query: '赵敏喝完直夸', now: new Date('2026-09-12T10:00:00Z'),
  });
  assert.equal(byAlias.status, 'ready');
  assert.ok(byAlias.candidates.some(candidate => candidate.memoryId === soup.id), byAlias.context);

  const byCanonical = await retrieveMemories({
    databasePath, agentId, query: '敏敏喝完直夸', now: new Date('2026-09-12T10:00:00Z'),
  });
  assert.equal(byCanonical.status, 'ready');
  assert.ok(byCanonical.candidates.some(candidate => candidate.memoryId === soup.id), byCanonical.context);
});

test('primary user recall rendering binds role and learned name/alias without duplicating role words or leaking across boundaries', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'person-primary-user-binding-'));
  const databasePath = path.join(directory, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  t.after(() => { database.close(); fs.rmSync(directory, { force: true, recursive: true }); });
  const repository = new MemoryRepository(database);
  const agentId = 'primary-user-binding-agent';
  const day1 = '2026-09-10T10:00:00Z';
  const day2 = '2026-09-15T10:00:00Z';

  const user = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'owner', displayName: '用户' }).entity;
  const assistant = repository.ensureActorEntity({ agentId, actorRole: 'agent', actorKey: 'agent', displayName: '小铃' }).entity;
  const shenqing = repository.upsertEntity({ agentId, id: 'entity-shenqing-bind', kind: 'person', canonicalName: '沈清' });

  const thirdPartySrc = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-shenqing-bind',
    content: '沈清今天带了一盒绿豆糕过来。', occurredAt: day1, knownAt: day1,
  });
  const thirdPartyMem = repository.upsertMemory({
    id: 'mem-shenqing-bind', agentId, kind: 'event', layer: 'episodic',
    content: { text: '沈清带了一盒绿豆糕。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: shenqing.id }] },
    knownAt: day1, recordedAt: day1,
  });
  repository.linkSource(thirdPartyMem.id, thirdPartySrc.id);

  const coffeeSrc = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-coffee-beans',
    content: '今天站在咖啡机旁边录了半分钟视频，还打折囤了两袋咖啡豆。', occurredAt: day1, knownAt: day1,
  });
  const coffeeMem = repository.upsertMemory({
    id: 'mem-coffee-beans', agentId, kind: 'event', layer: 'episodic',
    subjectRole: 'user', subjectKey: 'owner',
    content: {
      text: '用户站在咖啡机旁边录了半分钟视频，还跟沈清和小铃分享了咖啡豆折扣。',
      personSpans: [
        { start_utf16: 0, end_utf16: 2, entity_id: user.id },
        { start_utf16: 19, end_utf16: 21, entity_id: shenqing.id },
        { start_utf16: 22, end_utf16: 24, entity_id: assistant.id },
      ],
    },
    knownAt: day1, recordedAt: day1,
  });
  repository.linkSource(coffeeMem.id, coffeeSrc.id);

  // 1. Before learning any name/alias: role stays clean '用户' / 'User' without duplicate parentheses.
  const unnamedZh = await retrieveMemories({
    databasePath, agentId, query: '咖啡机 咖啡豆折扣',
    options: { execution: 'inline', language: 'zh' },
  });
  assert.match(unnamedZh.context, /用户站在咖啡机旁边录了半分钟视频，还跟沈清和小铃分享了咖啡豆折扣。/u);
  assert.doesNotMatch(unnamedZh.context, /用户（用户）|用户（User）/u);

  const unnamedEn = await retrieveMemories({
    databasePath, agentId, query: '咖啡机 咖啡豆折扣',
    options: { execution: 'inline', language: 'en' },
  });
  assert.match(unnamedEn.context, /User站在咖啡机旁边录了半分钟视频，还跟沈清和小铃分享了咖啡豆折扣。/u);
  assert.doesNotMatch(unnamedEn.context, /User \(User\)|User \(用户\)/u);

  // 2. Learn name='高老师' in person_fact_index.
  const gaoSrc = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-name-gao',
    content: '平时大家都叫我高老师。', occurredAt: day2, knownAt: day2,
  });
  repository.upsertMemory({
    id: 'mem-name-gao', agentId, kind: 'fact', layer: 'semantic',
    stateFamily: 'identity', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: 'owner',
    content: '用户被称为高老师。', knownAt: day2, recordedAt: day2, validFrom: day2,
    metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: '高老师' } } },
  });
  repository.linkSource('mem-name-gao', gaoSrc.id, 'reported_state_create', { authority: 'subject_firsthand' });

  // Underlying person_fact_index SSOT preserves the clean bare name.
  assert.deepEqual(
    listPersonFacts(repository, agentId, { holderEntityId: user.id, dimension: 'name' }).map(f => f.name_text),
    ['高老师'],
  );

  const perspective = { speakerRole: 'user', speakerKey: 'owner', addresseeRole: 'agent', addresseeKey: 'agent' };
  const namedZh = await retrieveMemories({
    databasePath, agentId, query: '咖啡机 咖啡豆折扣', now: new Date('2026-09-20T00:00:00Z'),
    queryPerspective: perspective, options: { execution: 'inline', language: 'zh' },
  });
  assert.match(namedZh.context, /用户（高老师）站在咖啡机旁边录了半分钟视频，还跟沈清和小铃分享了咖啡豆折扣。/u);
  assert.doesNotMatch(namedZh.context, /沈清（|小铃（/u);
  assert.match(namedZh.candidates.find(item => item.memoryId === coffeeMem.id).content, /用户（高老师）站在咖啡机旁边/u);

  const namedEn = await retrieveMemories({
    databasePath, agentId, query: '咖啡机 咖啡豆折扣', now: new Date('2026-09-20T00:00:00Z'),
    queryPerspective: perspective, options: { execution: 'inline', language: 'en' },
  });
  assert.match(namedEn.context, /User \(高老师\)站在咖啡机旁边录了半分钟视频，还跟沈清和小铃分享了咖啡豆折扣。/u);

  // 3. References table mode stays ['用户', '高老师'] and decodeReply still outputs natural '高老师'.
  const session = createMemorySearchSession({
    memory: {
      agentId,
      withRepository: read => read(repository),
      search: (query, request) => retrieveMemories({
        databasePath, agentId, query, now: new Date('2026-09-20T00:00:00Z'),
        ...request, queryPerspective: perspective, options: { ...request.options, execution: 'inline' },
      }),
    },
    language: 'zh',
  });
  t.after(() => session.close());
  const sessionPage = await session.execute({ query: '咖啡机 咖啡豆折扣' });
  const refMatch = /(⟦P\d+⟧)站在咖啡机旁边/u.exec(sessionPage.text);
  assert.ok(refMatch, sessionPage.text);
  assert.match(sessionPage.text, /"P\d+":\["用户","高老师"\]/u);
  assert.equal(session.decodeReply(`${refMatch[1]}，这袋咖啡豆是打折囤的。`), '高老师，这袋咖啡豆是打折囤的。');

  // 4. Paging / truncation preserves primary user role binding on every page where the span appears.
  const prefix = '整理书架层板与台灯底座。'.repeat(6);
  const longDoc = {
    text: prefix + '用户站旁边录了半分钟视频。',
    personSpans: [{ start_utf16: prefix.length, end_utf16: prefix.length + 2, entity_id: user.id }],
  };
  const projectZh = createRecallPersonProjection(repository, agentId, { language: 'zh', speakerEntityId: user.id });
  const page1 = fitRecallRecords([{ memoryId: 'm-long', document: longDoc }], 80, projectZh, 'zh');
  assert.ok(page1.records[0].nextOffset != null);
  assert.ok(page1.text.length <= 80);
  assert.doesNotMatch(page1.text, /高老师/u);
  const page2 = fitRecallRecords(
    [{ memoryId: 'm-long', document: longDoc, textOffset: page1.records[0].nextOffset }],
    120, projectZh, 'zh',
  );
  assert.equal(page2.records[0].nextOffset, null);
  assert.match(page2.text, /用户（高老师）站旁边录了半分钟视频。/u);

  // 5. Cutoff `at` and `sourceView` isolation prevent leaking '高老师'.
  const beforeGao = createRecallPersonProjection(repository, agentId, {
    language: 'zh', speakerEntityId: user.id, at: Date.parse('2026-09-12T00:00:00Z'),
  });
  const spanPage = [{ record: { world: {} }, value: repository.readMemoryPersonText(coffeeMem.id, 'content') }];
  assert.equal(beforeGao(spanPage).texts[0], '用户站在咖啡机旁边录了半分钟视频，还跟沈清和小铃分享了咖啡豆折扣。');

  const blockedView = createRecallPersonProjection(repository, agentId, {
    language: 'zh', speakerEntityId: user.id, sourceView: { sourceIds: new Set([coffeeSrc.id]), allows: () => false },
  });
  assert.equal(blockedView(spanPage).texts[0], '用户站在咖啡机旁边录了半分钟视频，还跟沈清和小铃分享了咖啡豆折扣。');
  assert.equal(
    blockedView([{ record: { world: {} }, value: { text: '人物来过。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: shenqing.id }] } }]).texts[0],
    '人物来过。',
  );

  // 6. When name is retracted and only an alias ('陈思远') is learned, natural recall binds role + alias.
  repository.setMemoryDeleted({ agentId, memoryId: 'mem-name-gao' });
  const aliasSrc = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-alias-chen',
    content: '熟人平时叫我陈思远。', occurredAt: day2, knownAt: day2,
  });
  repository.upsertMemory({
    id: 'mem-alias-chen', agentId, kind: 'fact', layer: 'semantic',
    stateFamily: 'identity', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: 'owner',
    content: '用户的别称是陈思远。', knownAt: day2, recordedAt: day2, validFrom: day2,
    metadata: { reportedStateDraft: { identityClaim: { identityField: 'alias', valueText: '陈思远' } } },
  });
  repository.linkSource('mem-alias-chen', aliasSrc.id, 'reported_state_create', { authority: 'subject_firsthand' });

  const aliasZh = createRecallPersonProjection(repository, agentId, { language: 'zh', speakerEntityId: user.id });
  const aliasEn = createRecallPersonProjection(repository, agentId, { language: 'en', speakerEntityId: user.id });
  assert.equal(aliasZh(spanPage).texts[0], '用户（陈思远）站在咖啡机旁边录了半分钟视频，还跟沈清和小铃分享了咖啡豆折扣。');
  assert.equal(aliasEn(spanPage).texts[0], 'User (陈思远)站在咖啡机旁边录了半分钟视频，还跟沈清和小铃分享了咖啡豆折扣。');
  assert.equal(beforeGao(spanPage).texts[0], '用户站在咖啡机旁边录了半分钟视频，还跟沈清和小铃分享了咖啡豆折扣。');

  // 7. Restricted, denied, and erased primary-user name/alias facts never leak.
  repository.setMemoryDeleted({ agentId, memoryId: 'mem-alias-chen' });

  const restrictedSrc = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-user-restricted',
    content: '证件上的名字是私密高。', occurredAt: day2, knownAt: day2,
  });
  repository.upsertMemory({
    id: 'mem-user-restricted', agentId, kind: 'fact', layer: 'semantic',
    stateFamily: 'identity', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: 'owner',
    content: '私密证件名。', knownAt: day2, recordedAt: day2, validFrom: day2,
    metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', sensitivity: 'restricted', valueText: '私密高' } } },
  });
  repository.linkSource('mem-user-restricted', restrictedSrc.id);

  const deniedSrc = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-user-denied',
    content: '我不叫假名高。', occurredAt: day2, knownAt: day2,
  });
  repository.upsertMemory({
    id: 'mem-user-denied', agentId, kind: 'relationship', layer: 'relational',
    stateFamily: 'relationship', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: 'owner',
    content: '用户否认叫假名高。', knownAt: day2, recordedAt: day2, validFrom: day2,
    metadata: {
      reportedStateDraft: {
        holderEntityId: user.id,
        counterpart: { role: 'user', key: 'owner', entityId: user.id, label: '用户' },
        relationshipView: { relationType: 'naming', namingType: 'counterpart_name', valueText: '假名高', polarity: 'denied', expressedDirection: 'holder_to_counterpart' },
      },
    },
  });
  repository.linkSource('mem-user-denied', deniedSrc.id);

  const erasedSrc = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-user-erased',
    content: '我叫已擦高。', occurredAt: day2, knownAt: day2,
  });
  repository.upsertMemory({
    id: 'mem-user-erased', agentId, kind: 'fact', layer: 'semantic',
    stateFamily: 'identity', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: 'owner',
    content: '我叫已擦高。', knownAt: day2, recordedAt: day2, validFrom: day2,
    metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: '已擦高' } } },
  });
  repository.linkSource('mem-user-erased', erasedSrc.id);
  assert.equal(
    createRecallPersonProjection(repository, agentId, { language: 'zh', speakerEntityId: user.id })(spanPage).texts[0],
    '用户（已擦高）站在咖啡机旁边录了半分钟视频，还跟沈清和小铃分享了咖啡豆折扣。',
  );
  repository.setMemoryDeleted({ agentId, memoryId: 'mem-user-erased' });
  repository.database.prepare("UPDATE source_records SET metadata_json=json_set(metadata_json,'$.eventSourceErased',json('true')) WHERE id=?")
    .run(erasedSrc.id);

  const safeZh = createRecallPersonProjection(repository, agentId, { language: 'zh', speakerEntityId: user.id });
  assert.equal(safeZh(spanPage).texts[0], '用户站在咖啡机旁边录了半分钟视频，还跟沈清和小铃分享了咖啡豆折扣。');

  // 8. English host user with role-named displayName ('User') vs learned name ('Alice').
  const enAgentId = 'primary-user-binding-en';
  const enUser = repository.ensureActorEntity({ agentId: enAgentId, actorRole: 'user', actorKey: 'en-owner', displayName: 'User' }).entity;
  const enPage = [{ record: { world: {} }, value: {
    text: 'User bought a new lamp.', personSpans: [{ start_utf16: 0, end_utf16: 4, entity_id: enUser.id }],
  } }];
  assert.equal(createRecallPersonProjection(repository, enAgentId, { language: 'en' })(enPage).texts[0], 'User bought a new lamp.');
  assert.equal(createRecallPersonProjection(repository, enAgentId, { language: 'zh' })(enPage).texts[0], '用户 bought a new lamp.');

  const aliceSrc = repository.upsertSource({
    agentId: enAgentId, sourceKind: 'conversation_turn', externalId: 'src-name-alice',
    content: 'My name is Alice.', occurredAt: day2, knownAt: day2,
  });
  repository.upsertMemory({
    id: 'mem-name-alice', agentId: enAgentId, kind: 'fact', layer: 'semantic',
    stateFamily: 'identity', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: 'en-owner',
    content: 'User is named Alice.', knownAt: day2, recordedAt: day2, validFrom: day2,
    metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: 'Alice' } } },
  });
  repository.linkSource('mem-name-alice', aliceSrc.id, 'reported_state_create', { authority: 'subject_firsthand' });
  assert.equal(createRecallPersonProjection(repository, enAgentId, { language: 'en' })(enPage).texts[0], 'User (Alice) bought a new lamp.');
  assert.equal(createRecallPersonProjection(repository, enAgentId, { language: 'zh' })(enPage).texts[0], '用户（Alice） bought a new lamp.');
});
