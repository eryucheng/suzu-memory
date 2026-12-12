import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  applyReportedStateProposal,
  databaseInfo,
  deduplicateHistoricalPersonEntities,
  listPersonFacts,
  MEMORY_STATE_FAMILIES,
  MemoryRepository,
  memoryRetrievalContextSourceHash,
  openMemoryDatabase,
  SCHEMA_VERSION,
  searchPersonLexical,
  sqliteFilePath,
} from '../src/index.mjs';
import { createDatabaseAt } from './schema-fixture.mjs';

const sha256 = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

function createWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-person-dedup-'));
  const closables = [];
  t.after(() => {
    for (const db of closables.reverse()) {
      try { db.close(); } catch { /* already closed */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { file: path.join(dir, 'legacy.db'), track(db) { closables.push(db); return db; } };
}

test('T2: same_person merges role entity into named entity and preserves kinship role facts', t => {
  const { file, track } = createWorkspace(t);
  const agentId = 'agent-t2';
  const db74 = createDatabaseAt(file, 74);

  try {
    const repo = new MemoryRepository(db74);
    const holder = repo.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user-1', displayName: '林知' }).entity;
    const sister = repo.upsertEntity({ id: 'entity-sister', agentId, kind: 'person', canonicalName: '我姐' });
    const linwan = repo.upsertEntity({ id: 'entity-linwan', agentId, kind: 'person', canonicalName: '林晚' });
    const other = repo.upsertEntity({ id: 'entity-other', agentId, kind: 'person', canonicalName: '周明' });
    db74.prepare("UPDATE entities SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 'entity-sister'").run();
    db74.prepare("UPDATE entities SET created_at = '2026-01-05T00:00:00.000Z' WHERE id = 'entity-linwan'").run();
    repo.bindActorEntity({ agentId, actorRole: 'other', actorKey: `entity:${sister.id}`, entityId: sister.id, displayName: '我姐' });
    repo.bindActorEntity({ agentId, actorRole: 'other', actorKey: `entity:${linwan.id}`, entityId: linwan.id, displayName: '林晚' });

    const roleSrc = repo.upsertSource({
      agentId, sourceKind: 'conversation', externalId: 't2-role-src', speaker: 'user',
      content: '我姐上周末给我寄了点心。', metadata: { speakerIdentity: { actorRole: 'user', actorKey: 'user-1' } },
    });
    const roleUtt = repo.upsertMemory({
      id: 't2-role-utt', agentId, kind: 'utterance', layer: 'episodic', subjectRole: 'user', subjectKey: 'user-1',
      content: roleSrc.content, actorRoles: [{ role: 'speaker', actorRole: 'user', actorKey: 'user-1', isPrimary: true }],
    });
    repo.linkSource(roleUtt.id, roleSrc.id, 'verbatim');
    const roleObs = repo.recordStateEvidenceObservation({
      id: 't2-role-obs', agentId, stateFamily: 'relationship', subjectRole: 'user', subjectKey: 'user-1',
      canonicalKey: 'rel:sister-role', memoryId: roleUtt.id, evidenceGroupId: 't2-role', signal: 'assertion',
      claimedDirection: 'support', effectiveDirection: 'support', qualification: 'qualified', origin: 'deterministic',
      scope: { currentRepresentationLayer: 'reported' }, payloadSchemaVersion: 'state-obs-v1',
      payload: { stateJudgment: { stance: 'affirm', sourceIds: [roleSrc.id] } }, sourceIds: [roleSrc.id],
    });
    const roleProp = repo.recordReportedStateProposal({
      agentId, stateFamily: 'relationship', subjectRole: 'user', subjectKey: 'user-1',
      canonicalKey: 'rel:sister-role', action: 'create', reviewVersion: 'rel-v1', inputHash: sha256('t2-role-prop'),
      selectedObservationId: roleObs.id, consideredObservationIds: [roleObs.id],
      proposedState: {
        kind: 'relationship', stateFamily: 'relationship', representationLayer: 'reported',
        canonicalKey: 'rel:sister-role', subjectRole: 'user', subjectKey: 'user-1',
        statePhase: 'active', temporalState: 'current', validFrom: '2026-02-01T00:00:00.000Z', holderEntityId: holder.id,
        counterpart: { role: 'other', key: `entity:${sister.id}`, entityId: sister.id, label: '我姐' },
        relationshipView: { relationType: 'role', roleCode: 'older_sister', label: '我姐', polarity: 'affirmed', expressedDirection: 'holder_to_counterpart' },
        content: { text: '她是我姐。', personSpans: [{ start_utf16: 0, end_utf16: 1, entity_id: sister.id }] },
        evidenceObservationIds: [roleObs.id], evidenceMemoryIds: [roleUtt.id], evidenceSourceIds: [roleSrc.id],
      },
    });
    applyReportedStateProposal(repo, { agentId, proposalId: roleProp.id });

    const quote = '我姐就是林晚，她平时住杭州。';
    const spSrc = repo.upsertSource({
      agentId, sourceKind: 'conversation', externalId: 't2-sp-src', speaker: 'user',
      content: quote, metadata: { speakerIdentity: { actorRole: 'user', actorKey: 'user-1' } },
    });
    const leftAnchor = { start_utf16: 0, end_utf16: 2, entity_id: sister.id };
    const rightAnchor = { start_utf16: 4, end_utf16: 6, entity_id: linwan.id };
    const spUtt = repo.upsertMemory({
      id: 't2-sp-utt', agentId, kind: 'utterance', layer: 'episodic', subjectRole: 'user', subjectKey: 'user-1',
      content: { text: quote, personSpans: [leftAnchor, rightAnchor] },
      actorRoles: [{ role: 'speaker', actorRole: 'user', actorKey: 'user-1', isPrimary: true }],
    });
    repo.linkSource(spUtt.id, spSrc.id, 'verbatim');
    const spObs = repo.recordStateEvidenceObservation({
      id: 't2-sp-obs', agentId, stateFamily: 'relationship', subjectRole: 'user', subjectKey: 'user-1',
      canonicalKey: 'rel:sister-name', memoryId: spUtt.id, evidenceGroupId: 't2-sp', signal: 'assertion',
      claimedDirection: 'support', effectiveDirection: 'support', qualification: 'qualified', origin: 'deterministic',
      scope: { currentRepresentationLayer: 'reported' }, payloadSchemaVersion: 'state-obs-v1',
      payload: { stateJudgment: { stance: 'affirm', value: '林晚', sourceIds: [spSrc.id] } }, sourceIds: [spSrc.id],
    });
    const spProp = repo.recordReportedStateProposal({
      agentId, stateFamily: 'relationship', subjectRole: 'user', subjectKey: 'user-1',
      canonicalKey: 'rel:sister-name', action: 'create', reviewVersion: 'rel-v1', inputHash: sha256('t2-sp-prop'),
      selectedObservationId: spObs.id, consideredObservationIds: [spObs.id],
      proposedState: {
        kind: 'relationship', stateFamily: 'relationship', representationLayer: 'reported',
        canonicalKey: 'rel:sister-name', subjectRole: 'user', subjectKey: 'user-1',
        statePhase: 'active', temporalState: 'current', validFrom: '2026-02-02T00:00:00.000Z', holderEntityId: holder.id,
        counterpart: { role: 'other', key: `entity:${sister.id}`, entityId: sister.id, label: '我姐' },
        relationshipView: { relationType: 'naming', namingType: 'same_person', valueText: '林晚', polarity: 'affirmed', expressedDirection: 'holder_to_counterpart' },
        samePerson: { entityId: linwan.id, sourceId: spSrc.id, anchors: [leftAnchor, rightAnchor] },
        content: { text: '我姐叫林晚。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: sister.id }] },
        evidenceObservationIds: [spObs.id], evidenceMemoryIds: [spUtt.id], evidenceSourceIds: [spSrc.id],
      },
    });
    applyReportedStateProposal(repo, { agentId, proposalId: spProp.id });

    const ev = repo.upsertMemory({
      id: 't2-ev-linwan', agentId, kind: 'event', layer: 'episodic',
      content: { text: '林晚和周明一起去看了画展。', personSpans: [
        { start_utf16: 0, end_utf16: 2, entity_id: linwan.id },
        { start_utf16: 3, end_utf16: 5, entity_id: other.id },
      ] },
    });
    repo.linkMemoryEntity({ memoryId: ev.id, entityId: linwan.id });
    repo.linkMemoryEntity({ memoryId: ev.id, entityId: other.id });
    assert.equal(listPersonFacts(repo, agentId).some(f => f.fact_kind === 'same_person'), true);
  } finally {
    db74.close();
  }

  const upgraded = track(openMemoryDatabase(file));
  assert.equal(databaseInfo(upgraded).schemaVersion, SCHEMA_VERSION);
  assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);

  const repo = new MemoryRepository(upgraded);
  assert.equal(repo.getEntity(agentId, 'entity-sister'), null);
  const kept = repo.getEntity(agentId, 'entity-linwan');
  assert.ok(kept);
  assert.equal(kept.canonical_name, '林晚');
  assert.ok(kept.aliases.includes('我姐'));

  const facts = listPersonFacts(repo, agentId);
  assert.equal(facts.some(f => f.fact_kind === 'same_person'), false);
  const roleFact = facts.find(f => f.fact_kind === 'relationship' && f.role_code === 'older_sister');
  assert.ok(roleFact);
  assert.equal(roleFact.counterpart_entity_id, 'entity-linwan');
  assert.equal(searchPersonLexical(repo, agentId, '姐姐').some(hit => hit.memoryId === 't2-ev-linwan'), true);
});

test('T3: protects hosts, external accounts, cross-world, cross-agent, and bare role designations', t => {
  const { file, track } = createWorkspace(t);
  const db74 = createDatabaseAt(file, 74);

  try {
    const repo = new MemoryRepository(db74);
    const agentA = 'agent-a';
    const agentB = 'agent-b';

    repo.ensureActorEntity({ agentId: agentA, actorRole: 'user', actorKey: 'u-host', displayName: '林知' });
    repo.upsertEntity({ id: 'other-linzhi', agentId: agentA, kind: 'person', canonicalName: '林知' });

    const extGu = repo.upsertEntity({ id: 'gu-ext', agentId: agentA, kind: 'person', canonicalName: '顾明' });
    repo.bindActorEntity({ agentId: agentA, actorRole: 'other', actorKey: 'wechat:wx_001', entityId: extGu.id, displayName: '顾明' });
    repo.upsertEntity({ id: 'gu-plain', agentId: agentA, kind: 'person', canonicalName: '顾明' });

    repo.upsertEntity({ id: 'ache-real', agentId: agentA, kind: 'person', canonicalName: '阿澈', metadata: { world: { reality: 'real', worldId: 'main', worldFrame: 'physical' } } });
    repo.upsertEntity({ id: 'ache-fic', agentId: agentA, kind: 'person', canonicalName: '阿澈', metadata: { world: { reality: 'fictional', worldId: 'novel-1', worldFrame: 'fictional' } } });

    repo.upsertEntity({ id: 'han-a', agentId: agentA, kind: 'person', canonicalName: '老韩' });
    repo.upsertEntity({ id: 'han-b', agentId: agentB, kind: 'person', canonicalName: '老韩' });

    for (const [prefix, label] of [['mom', '我妈'], ['boss', '老板'], ['teacher', '老师'], ['person', '人物']]) {
      repo.upsertEntity({ id: `${prefix}-1`, agentId: agentA, kind: 'person', canonicalName: label });
      repo.upsertEntity({ id: `${prefix}-2`, agentId: agentA, kind: 'person', canonicalName: label });
    }
  } finally {
    db74.close();
  }

  const upgraded = track(openMemoryDatabase(file));
  assert.equal(databaseInfo(upgraded).schemaVersion, SCHEMA_VERSION);
  assert.equal(upgraded.prepare("SELECT 1 FROM memory_meta WHERE key = 'person-entity-dedup-v75'").get(), undefined);

  const repo = new MemoryRepository(upgraded);
  assert.equal(repo.listEntities('agent-a', { kind: 'person' }).length, 15);
  assert.equal(repo.listEntities('agent-b', { kind: 'person' }).length, 1);

  repo.upsertEntity({ id: 'dup-alpha-1', agentId: 'agent-a', kind: 'person', canonicalName: '老韩' });
  repo.upsertEntity({ id: 'dup-beta-1', agentId: 'agent-b', kind: 'person', canonicalName: '老韩' });
  const dry = deduplicateHistoricalPersonEntities(repo, { agentId: 'agent-a', dryRun: true });
  assert.equal(dry.mergedGroups, 1);
  assert.equal(dry.mergedEntityCount, 1);
  assert.equal(repo.listEntities('agent-a', { kind: 'person' }).filter(e => e.canonical_name === '老韩').length, 2);

  const applied = deduplicateHistoricalPersonEntities(repo, { agentId: 'agent-a' });
  assert.equal(applied.mergedGroups, 1);
  assert.equal(repo.listEntities('agent-a', { kind: 'person' }).filter(e => e.canonical_name === '老韩').length, 1);
  assert.equal(repo.listEntities('agent-b', { kind: 'person' }).filter(e => e.canonical_name === '老韩').length, 2);
});

test('T4: skips ambiguous and conflicting identity groups (C1-C6) without merging', t => {
  const { file, track } = createWorkspace(t);
  const agentId = 'agent-t4';
  const db74 = createDatabaseAt(file, 74);

  try {
    const repo = new MemoryRepository(db74);
    const host = repo.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'u1', displayName: '林知' }).entity;

    const lin1 = repo.upsertEntity({ id: 'c1-lin-1', agentId, kind: 'person', canonicalName: '小林' });
    const lin2 = repo.upsertEntity({ id: 'c1-lin-2', agentId, kind: 'person', canonicalName: '小林' });
    repo.upsertMemory({
      id: 'c1-event', agentId, kind: 'event', layer: 'episodic',
      content: { text: '小林和小林在会议室见了面。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: lin1.id }, { start_utf16: 3, end_utf16: 5, entity_id: lin2.id }] },
    });

    const jie1 = repo.upsertEntity({ id: 'c2-jie-1', agentId, kind: 'person', canonicalName: '阿杰' });
    const jie2 = repo.upsertEntity({ id: 'c2-jie-2', agentId, kind: 'person', canonicalName: '阿杰' });
    const jieSrc = repo.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'c2-src', speaker: 'user', content: '另一个阿杰是我隔壁邻居。' });
    const jieMem = repo.upsertMemory({
      id: 'c2-mem', agentId, kind: 'event', layer: 'episodic',
      content: { text: '阿杰住在隔壁。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: jie2.id }] },
    });
    repo.linkSource(jieMem.id, jieSrc.id, 'evidence');
    repo.linkMemoryEntity({ memoryId: jieMem.id, entityId: jie2.id });
    assert.ok(jie1.id);

    const zhou1 = repo.upsertEntity({ id: 'c3-zhou-1', agentId, kind: 'person', canonicalName: '小周' });
    const zhou2 = repo.upsertEntity({ id: 'c3-zhou-2', agentId, kind: 'person', canonicalName: '小周' });
    repo.bindActorEntity({ agentId, actorRole: 'other', actorKey: `entity:${zhou1.id}`, entityId: zhou1.id });
    repo.bindActorEntity({ agentId, actorRole: 'other', actorKey: `entity:${zhou2.id}`, entityId: zhou2.id });
    repo.upsertMemory({
      id: 'c3-rel', agentId, kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
      representationLayer: 'reported', status: 'active', subjectRole: 'other', subjectKey: `entity:${zhou1.id}`,
      canonicalKey: 'rel:coworker-zhou', content: '小周和小周是同事。',
      metadata: { reportedStateDraft: { holderEntityId: zhou1.id, counterpart: { role: 'other', key: `entity:${zhou2.id}`, entityId: zhou2.id }, relationshipView: { relationType: 'coworker', polarity: 'affirmed', expressedDirection: 'mutual' } } },
    });

    const wu1 = repo.upsertEntity({ id: 'c4-wu-1', agentId, kind: 'person', canonicalName: '小吴' });
    const wu2 = repo.upsertEntity({ id: 'c4-wu-2', agentId, kind: 'person', canonicalName: '小吴' });
    for (const [idx, entity, roleCode] of [[1, wu1, 'older_brother'], [2, wu2, 'younger_male_cousin']]) {
      const m = repo.upsertMemory({
        id: `c4-role-${idx}`, agentId, kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
        representationLayer: 'reported', status: 'active', temporalState: 'current',
        subjectRole: 'user', subjectKey: 'u1', canonicalKey: `rel:wu-${idx}`, content: `小吴是我的${roleCode}`,
      });
      db74.prepare(`
        INSERT INTO person_fact_index (
          agent_id, source_memory_id, fact_key, fact_kind, holder_entity_id, counterpart_entity_id,
          world_scope, dimension, role_code, name_key, name_text, direction, polarity, evidence_version
        ) VALUES (?, ?, ?, 'relationship', ?, ?, '["real"]', 'role', ?, '', '', 'holder_to_counterpart', 'affirmed', 'v1')
      `).run(agentId, m.id, `fk-c4-${idx}`, host.id, entity.id, roleCode);
    }

    const chen1 = repo.upsertEntity({ id: 'c5-chen-1', agentId, kind: 'person', canonicalName: '小陈' });
    const chen2 = repo.upsertEntity({ id: 'c5-chen-2', agentId, kind: 'person', canonicalName: '小陈' });
    for (const [idx, entity, job] of [[1, chen1, '设计师'], [2, chen2, '律师']]) {
      repo.upsertMemory({
        id: `c5-id-${idx}`, agentId, kind: 'fact', layer: 'semantic', stateFamily: 'identity',
        representationLayer: 'reported', status: 'active', subjectRole: 'other', subjectKey: `entity:${entity.id}`,
        canonicalKey: 'identity:occupation', content: `小陈是${job}。`,
        metadata: { reportedStateDraft: { identityClaim: { identityField: 'occupation', fieldCardinality: 'single', valueText: job } } },
      });
    }

    repo.upsertEntity({ id: 'c6-ning-1', agentId, kind: 'person', canonicalName: '小宁', aliases: ['表哥'] });
    repo.upsertEntity({ id: 'c6-ning-2', agentId, kind: 'person', canonicalName: '小宁', aliases: ['表弟'] });
  } finally {
    db74.close();
  }

  const upgraded = track(openMemoryDatabase(file));
  assert.equal(databaseInfo(upgraded).schemaVersion, SCHEMA_VERSION);

  const repo = new MemoryRepository(upgraded);
  for (const name of ['小林', '阿杰', '小周', '小吴', '小陈', '小宁']) {
    assert.equal(repo.listEntities(agentId, { kind: 'person' }).filter(e => e.canonical_name === name).length, 2);
  }
  const dry = deduplicateHistoricalPersonEntities(repo, { agentId, dryRun: true });
  assert.equal(dry.mergedGroups, 0);
  assert.equal(dry.skippedGroups, 6);
  const reasons = new Set(dry.skipped.map(s => s.reason));
  for (const reason of [
    'co_occurring_in_atomic_memory', 'explicit_namesake_cue', 'mutual_relationship_within_group',
    'conflicting_kinship_roles', 'conflicting_identity_state', 'conflicting_kinship_aliases',
  ]) assert.equal(reasons.has(reason), true);
});

test('T5: atomic rollback on injected failure and strict idempotency on repeated runs', t => {
  const { file, track } = createWorkspace(t);
  const agentId = 'agent-t5';
  const db74 = createDatabaseAt(file, 74);

  try {
    const repo = new MemoryRepository(db74);
    const e1 = repo.upsertEntity({ id: 't5-zhao-1', agentId, kind: 'person', canonicalName: '老赵' });
    const e2 = repo.upsertEntity({ id: 't5-zhao-2', agentId, kind: 'person', canonicalName: '老赵', aliases: ['赵哥'] });
    db74.prepare("UPDATE entities SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 't5-zhao-1'").run();
    db74.prepare("UPDATE entities SET created_at = '2026-01-02T00:00:00.000Z' WHERE id = 't5-zhao-2'").run();
    const m = repo.upsertMemory({
      id: 't5-mem-2', agentId, kind: 'event', layer: 'episodic', subjectRole: 'other', subjectKey: `entity:${e2.id}`,
      content: { text: '老赵买了茶叶。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: e2.id }] },
    });
    repo.linkMemoryEntity({ memoryId: m.id, entityId: e2.id });
    assert.ok(e1.id);
    db74.exec(`
      CREATE TRIGGER fail_v75_delete BEFORE DELETE ON entities
      WHEN OLD.id = 't5-zhao-2'
      BEGIN SELECT RAISE(ABORT, 'INJECTED_DEDUP_FAILURE'); END;
    `);
  } finally {
    db74.close();
  }

  assert.throws(() => openMemoryDatabase(file), /INJECTED_DEDUP_FAILURE/u);
  const inspect = new DatabaseSync(sqliteFilePath(file));
  try {
    assert.equal(inspect.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v, 74);
    assert.equal(inspect.prepare("SELECT COUNT(*) AS c FROM entities WHERE agent_id = 'agent-t5'").get().c, 2);
    assert.equal(inspect.prepare("SELECT subject_key FROM memory_nodes WHERE id = 't5-mem-2'").get().subject_key, 'entity:t5-zhao-2');
    assert.equal(inspect.prepare("SELECT entity_id FROM memory_person_spans WHERE memory_id = 't5-mem-2'").get().entity_id, 't5-zhao-2');
    inspect.exec('DROP TRIGGER fail_v75_delete');
  } finally {
    inspect.close();
  }

  const upgraded = openMemoryDatabase(file);
  try {
    assert.equal(databaseInfo(upgraded).schemaVersion, SCHEMA_VERSION);
    assert.equal(upgraded.prepare("SELECT COUNT(*) AS c FROM entities WHERE agent_id = 'agent-t5'").get().c, 1);
    assert.equal(upgraded.prepare("SELECT subject_key FROM memory_nodes WHERE id = 't5-mem-2'").get().subject_key, 'entity:t5-zhao-1');
  } finally {
    upgraded.close();
  }

  const reopened = track(openMemoryDatabase(file));
  const repo = new MemoryRepository(reopened);
  const snapshot = () => ({
    rev: reopened.prepare("SELECT value FROM memory_meta WHERE key = 'retrieval-revision'").get()?.value,
    entityRev: reopened.prepare("SELECT value FROM memory_meta WHERE key = 'retrieval-entity-revision'").get()?.value,
    totalChanges: reopened.prepare('SELECT total_changes() AS c').get().c,
    entities: reopened.prepare('SELECT * FROM entities ORDER BY id').all(),
    links: reopened.prepare('SELECT * FROM memory_entities ORDER BY memory_id, entity_id, role').all(),
    spans: reopened.prepare('SELECT * FROM memory_person_spans ORDER BY memory_id, field, start_utf16').all(),
    facts: reopened.prepare('SELECT * FROM person_fact_index ORDER BY source_memory_id, fact_key').all(),
  });
  const before = snapshot();
  const r1 = deduplicateHistoricalPersonEntities(repo);
  const after1 = snapshot();
  const r2 = deduplicateHistoricalPersonEntities(repo);
  const after2 = snapshot();
  assert.equal(r1.mergedGroups, 0);
  assert.equal(r1.mergedEntityCount, 0);
  assert.equal(r2.mergedGroups, 0);
  assert.equal(r2.mergedEntityCount, 0);
  assert.deepEqual(after1, before);
  assert.deepEqual(after2, before);
});

test('T6: respects eventSourceErased immutability trigger while merging active duplicates', t => {
  const { file, track } = createWorkspace(t);
  const agentId = 'agent-t6';
  const db74 = createDatabaseAt(file, 74);

  try {
    const repo = new MemoryRepository(db74);
    const e1 = repo.upsertEntity({ id: 't6-han-1', agentId, kind: 'person', canonicalName: '老韩' });
    const e2 = repo.upsertEntity({ id: 't6-han-2', agentId, kind: 'person', canonicalName: '老韩' });
    db74.prepare("UPDATE entities SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 't6-han-1'").run();
    db74.prepare("UPDATE entities SET created_at = '2026-01-02T00:00:00.000Z' WHERE id = 't6-han-2'").run();

    const erasedMem = repo.upsertMemory({
      id: 't6-erased-mem', agentId, kind: 'event', layer: 'episodic', status: 'deleted',
      subjectRole: 'other', subjectKey: `entity:${e2.id}`, content: '[erased]',
    });
    repo.linkMemoryEntity({ memoryId: erasedMem.id, entityId: e2.id });
    repo.upsertMemoryRetrievalContext({
      agentId, memoryId: erasedMem.id, policyVersion: 'ctx-v1',
      sourceHash: memoryRetrievalContextSourceHash(repo.getMemory(erasedMem.id)), contextHash: sha256('erased-ctx'),
      contextText: '已擦除记忆的旧检索上下文内容。', promptVersion: 'p-v1',
    });
    db74.prepare("UPDATE memory_nodes SET metadata_json = json_set(metadata_json, '$.eventSourceErased', 1) WHERE id = ?").run(erasedMem.id);

    const liveMem = repo.upsertMemory({
      id: 't6-live-mem', agentId, kind: 'event', layer: 'episodic', subjectRole: 'other', subjectKey: `entity:${e2.id}`,
      content: { text: '老韩周末去钓鱼。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: e2.id }] },
    });
    repo.linkMemoryEntity({ memoryId: liveMem.id, entityId: e2.id });
    assert.ok(e1.id);
  } finally {
    db74.close();
  }

  const upgraded = track(openMemoryDatabase(file));
  assert.equal(databaseInfo(upgraded).schemaVersion, SCHEMA_VERSION);
  assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
  const repo = new MemoryRepository(upgraded);
  assert.equal(repo.getEntity(agentId, 't6-han-2'), null);
  assert.ok(repo.getEntity(agentId, 't6-han-1'));
  assert.equal(repo.getMemory('t6-erased-mem').subject_key, 'entity:t6-han-2');
  assert.equal(repo.getMemory('t6-live-mem').subject_key, 'entity:t6-han-1');
});

test('T7: EXPLAIN QUERY PLAN confirms index coverage for state pipeline and closure queries', t => {
  const { file, track } = createWorkspace(t);
  const db = track(openMemoryDatabase(file));
  const explain = (sql, ...params) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail).join('\n');
  const familiesJson = JSON.stringify(MEMORY_STATE_FAMILIES);
  const keysJson = JSON.stringify(['entity:e1']);
  const idsJson = JSON.stringify(['e1']);

  for (const [table, indexName] of [
    ['memory_state_analysis_requests', 'memory_state_analysis_requests_target'],
    ['memory_state_evidence_observations', 'memory_state_evidence_observations_target'],
    ['memory_state_analysis_runs', 'memory_state_analysis_runs_target'],
    ['memory_reported_state_proposals', 'memory_reported_state_proposals_target'],
    ['memory_state_promotion_proposals', 'memory_state_promotion_proposals_identity'],
  ]) {
    const plan = explain(`
      WITH families AS (SELECT value AS state_family FROM json_each(?)),
           keys AS (SELECT value AS subject_key FROM json_each(?))
      SELECT t.id FROM families CROSS JOIN keys
      CROSS JOIN ${table} AS t INDEXED BY ${indexName}
        ON t.agent_id = ? AND t.state_family = families.state_family
       AND t.subject_role = 'other' AND t.subject_key = keys.subject_key
    `, familiesJson, keysJson, 'agent-plan');
    assert.match(plan, new RegExp(`USING (?:COVERING )?INDEX ${indexName} \\(agent_id=\\? AND state_family=\\? AND subject_role=\\? AND subject_key=\\?\\)`, 'u'));
    assert.doesNotMatch(plan, new RegExp(`SCAN ${table}\\b`, 'u'));
  }

  for (const [sql, params, expectedIndex] of [
    [
      `WITH target AS (SELECT value AS id FROM json_each(?))
       SELECT b.entity_id FROM target CROSS JOIN actor_entity_bindings AS b INDEXED BY actor_entity_bindings_entity
       ON b.agent_id = ? AND b.entity_id = target.id`,
      [idsJson, 'agent-plan'], 'actor_entity_bindings_entity',
    ],
    [
      `WITH target AS (SELECT value AS id FROM json_each(?))
       SELECT m.entity_id FROM target CROSS JOIN relationship_members AS m INDEXED BY relationship_members_entity
       ON m.agent_id = ? AND m.entity_id = target.id`,
      [idsJson, 'agent-plan'], 'relationship_members_entity',
    ],
    [
      `WITH target_keys AS (SELECT value AS subject_key FROM json_each(?))
       SELECT node.id FROM target_keys CROSS JOIN memory_nodes AS node INDEXED BY idx_nodes_agent_state_identity_recorded
       ON node.agent_id = ? AND node.subject_role = 'other' AND node.subject_key = target_keys.subject_key
         AND node.state_family = 'identity' AND node.representation_layer = 'reported'`,
      [keysJson, 'agent-plan'], 'idx_nodes_agent_state_identity_recorded',
    ],
    [
      `WITH mids AS (SELECT value AS memory_id FROM json_each(?))
       SELECT edge.id FROM mids CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_from
       ON edge.agent_id = ? AND edge.from_memory_id = mids.memory_id`,
      [idsJson, 'agent-plan'], 'memory_edges_from',
    ],
  ]) {
    assert.match(explain(sql, ...params), new RegExp(`USING (?:COVERING )?INDEX ${expectedIndex}`, 'u'));
  }
});
