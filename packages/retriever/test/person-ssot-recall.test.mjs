import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { closeRetrievalWorker, createRecallPersonProjection, retrieveMemories } from '../src/index.mjs';
import { createMemorySearchSession } from '../../service/src/search-session.mjs';

test('retrieveMemories and search session share SSOT for 2-char placeholder-span third-party names without LIMIT 20 truncation or topic pollution', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'person-ssot-recall-'));
  const databasePath = path.join(directory, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  t.after(async () => {
    await closeRetrievalWorker(databasePath);
    database.close();
    fs.rmSync(directory, { force: true, recursive: true });
  });
  const repository = new MemoryRepository(database);
  const agentId = 'ssot-recall-agent';
  const day = '2026-09-10T10:00:00Z';
  const zhaomin = repository.upsertEntity({
    agentId, id: 'entity-zhaomin', kind: 'person', canonicalName: '敏敏', aliases: ['赵敏'],
  });
  const laohan = repository.upsertEntity({
    agentId, id: 'entity-laohan', kind: 'person', canonicalName: '老韩',
  });

  const soup = repository.upsertMemory({
    id: 'mem-soup', agentId, kind: 'event', layer: 'episodic', importance: 0.3,
    title: '送汤',
    content: { text: '上周四送汤，人物喝完直夸。', personSpans: [{ start_utf16: 6, end_utf16: 8, entity_id: zhaomin.id }] },
    knownAt: day, recordedAt: day,
  });
  repository.linkSource(soup.id, repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-soup',
    content: '上周四给赵敏送汤，她喝完直夸。', occurredAt: day, knownAt: day,
  }).id);

  const plane = repository.upsertMemory({
    id: 'mem-plane', agentId, kind: 'event', layer: 'episodic', importance: 0.3,
    title: '借木工刨子',
    content: { text: '把木工刨子借给人物。', personSpans: [{ start_utf16: 7, end_utf16: 9, entity_id: laohan.id }] },
    knownAt: day, recordedAt: day,
  });
  repository.linkSource(plane.id, repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-plane',
    content: '今天把木工刨子借给老韩了。', occurredAt: day, knownAt: day,
  }).id);

  for (let i = 0; i < 25; i++) {
    const num = String(i + 1).padStart(2, '0');
    const offZhaomin = repository.upsertMemory({
      id: `mem-zhaomin-off-${num}`, agentId, kind: 'event', layer: 'episodic', importance: 0.95,
      title: `阳台浇花${num}`,
      content: { text: `人物周末整理阳台花盆第${num}号。`, personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: zhaomin.id }] },
      knownAt: day, recordedAt: day,
    });
    repository.linkSource(offZhaomin.id, repository.upsertSource({
      agentId, sourceKind: 'conversation_turn', externalId: `src-zhaomin-off-${num}`,
      content: `赵敏周末整理阳台花盆第${num}号。`, occurredAt: day, knownAt: day,
    }).id);

    const offLaohan = repository.upsertMemory({
      id: `mem-laohan-off-${num}`, agentId, kind: 'event', layer: 'episodic', importance: 0.95,
      title: `修剪绿植${num}`,
      content: { text: `人物周日在院子修剪绿植第${num}盆。`, personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: laohan.id }] },
      knownAt: day, recordedAt: day,
    });
    repository.linkSource(offLaohan.id, repository.upsertSource({
      agentId, sourceKind: 'conversation_turn', externalId: `src-laohan-off-${num}`,
      content: `老韩周日在院子修剪绿植第${num}盆。`, occurredAt: day, knownAt: day,
    }).id);
  }

  for (const execution of ['inline', 'worker']) {
    const byAlias = await retrieveMemories({
      databasePath, agentId, query: '赵敏喝完直夸', now: new Date('2026-09-12T10:00:00Z'),
      options: { execution, maximumContextMemories: 8 },
    });
    assert.equal(byAlias.status, 'ready');
    assert.ok(byAlias.trace.matchedEntityIds.includes(zhaomin.id));
    assert.deepEqual(byAlias.records.map(record => record.memoryId), [soup.id]);
    assert.match(byAlias.context, /上周四送汤，赵敏喝完直夸。/u);
    assert.doesNotMatch(byAlias.context, /人物/u);
    assert.doesNotMatch(byAlias.context, /阳台花盆/u);

    const byCanonical = await retrieveMemories({
      databasePath, agentId, query: '敏敏喝完直夸', now: new Date('2026-09-12T10:00:00Z'),
      options: { execution, maximumContextMemories: 8 },
    });
    assert.equal(byCanonical.status, 'ready');
    assert.ok(byCanonical.trace.matchedEntityIds.includes(zhaomin.id));
    assert.deepEqual(byCanonical.records.map(record => record.memoryId), [soup.id]);
    assert.match(byCanonical.context, /上周四送汤，赵敏喝完直夸。/u);
    assert.doesNotMatch(byCanonical.context, /人物/u);

    const byLaohan = await retrieveMemories({
      databasePath, agentId, query: '借给老韩的木工刨子', now: new Date('2026-09-12T10:00:00Z'),
      options: { execution, maximumContextMemories: 8 },
    });
    assert.equal(byLaohan.status, 'ready');
    assert.ok(byLaohan.trace.matchedEntityIds.includes(laohan.id));
    assert.deepEqual(byLaohan.records.map(record => record.memoryId), [plane.id]);
    assert.match(byLaohan.context, /把木工刨子借给老韩。/u);
    assert.doesNotMatch(byLaohan.context, /人物/u);
    assert.doesNotMatch(byLaohan.context, /修剪绿植/u);
  }

  const session = createMemorySearchSession({
    memory: {
      agentId,
      withRepository: read => read(repository),
      search: (query, { anchors, options, signal }) => retrieveMemories({
        databasePath, agentId, query, now: new Date('2026-09-12T10:00:00Z'),
        anchorMemoryIds: anchors, signal, options: { ...options, execution: 'inline' },
      }),
    },
    language: 'zh',
    maximumSearches: Infinity,
    maximumContextMemories: 8,
  });
  t.after(() => session.close());
  const sessionResult = await session.execute({ query: '赵敏喝完直夸' });
  assert.match(sessionResult.text, /"P\d+":\["人物","赵敏"\]/u);
  assert.doesNotMatch(sessionResult.text, /"P\d+":\["人物"\]/u);

  const denied = repository.upsertEntity({ agentId, id: 'entity-denied-ssot', kind: 'person', canonicalName: '林假' });
  const deniedMem = repository.upsertMemory({
    id: 'mem-denied-ssot', agentId, kind: 'relationship', layer: 'relational',
    stateFamily: 'relationship', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: 'owner',
    content: { text: '用户否认对方是人物。', personSpans: [{ start_utf16: 7, end_utf16: 9, entity_id: denied.id }] },
    knownAt: day, recordedAt: day, validFrom: day,
    metadata: { reportedStateDraft: { relationshipView: { relationType: 'other', namingType: 'none', polarity: 'denied', expressedDirection: 'about_pair' } } },
  });
  repository.linkSource(deniedMem.id, repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-denied-ssot', content: '对方不是林假。', occurredAt: day, knownAt: day,
  }).id);

  const restricted = repository.upsertEntity({ agentId, id: 'entity-restricted-ssot', kind: 'person', canonicalName: '沈密' });
  const restrictedMem = repository.upsertMemory({
    id: 'mem-restricted-ssot', agentId, kind: 'fact', layer: 'semantic',
    stateFamily: 'identity', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'other', subjectKey: 'entity:' + restricted.id,
    content: { text: '人物的私密证件信息。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: restricted.id }] },
    knownAt: day, recordedAt: day, validFrom: day,
    metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', sensitivity: 'restricted', valueText: '沈密' } } },
  });
  repository.linkSource(restrictedMem.id, repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-restricted-ssot', content: '沈密的证件号。', occurredAt: day, knownAt: day,
  }).id);

  const erased = repository.upsertEntity({ agentId, id: 'entity-erased-ssot', kind: 'person', canonicalName: '周擦' });
  const erasedMem = repository.upsertMemory({
    id: 'mem-erased-ssot', agentId, kind: 'event', layer: 'episodic',
    content: { text: '人物送来一盒茶叶。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: erased.id }] },
    knownAt: day, recordedAt: day,
  });
  const erasedSrc = repository.upsertSource({
    agentId, sourceKind: 'conversation_turn', externalId: 'src-erased-ssot', content: '周擦送来一盒茶叶。', occurredAt: day, knownAt: day,
  });
  repository.linkSource(erasedMem.id, erasedSrc.id);
  repository.database.prepare("UPDATE source_records SET metadata_json=json_set(metadata_json,'$.eventSourceErased',json('true')) WHERE id=?")
    .run(erasedSrc.id);

  for (const [query, entityId] of [
    ['林假 否认', denied.id],
    ['沈密 证件', restricted.id],
    ['周擦 茶叶', erased.id],
  ]) {
    const res = await retrieveMemories({ databasePath, agentId, query, now: new Date('2026-09-12T10:00:00Z'), options: { execution: 'inline' } });
    assert.ok(!res.trace.matchedEntityIds.includes(entityId), `${query} should not match ${entityId}`);
    assert.doesNotMatch(res.context, new RegExp(query.split(' ')[0], 'u'));
  }

  repository.setMemoryDeleted({ agentId, memoryId: plane.id });
  for (let i = 0; i < 25; i++) {
    repository.setMemoryDeleted({ agentId, memoryId: `mem-laohan-off-${String(i + 1).padStart(2, '0')}` });
  }
  const afterDelete = await retrieveMemories({
    databasePath, agentId, query: '借给老韩的木工刨子', now: new Date('2026-09-12T10:00:00Z'),
    options: { execution: 'inline' },
  });
  assert.ok(!afterDelete.trace.matchedEntityIds.includes(laohan.id));
  const zhProject = createRecallPersonProjection(repository, agentId, { language: 'zh' });
  assert.equal(
    zhProject([{ record: { world: {} }, value: { text: '人物来过。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: laohan.id }] } }]).texts[0],
    '人物来过。',
  );
  const beforeDay = createRecallPersonProjection(repository, agentId, { language: 'zh', at: Date.parse('2026-09-01T00:00:00Z') });
  assert.equal(
    beforeDay([{ record: { world: {} }, value: repository.readMemoryPersonText(soup.id, 'content') }]).texts[0],
    '上周四送汤，人物喝完直夸。',
  );
  const blocked = createRecallPersonProjection(repository, agentId, { language: 'zh', sourceView: { sourceIds: new Set(), allows: () => false } });
  assert.equal(
    blocked([{ record: { world: {} }, value: repository.readMemoryPersonText(soup.id, 'content') }]).texts[0],
    '上周四送汤，人物喝完直夸。',
  );
});
