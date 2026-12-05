import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { importDatabaseAsAgent } from '../../service/src/database-backup.mjs';
import { databaseInfo, expectedStructureSummary, listPersonFacts, MemoryRepository, openMemoryDatabase,
  organizationInputIsCurrent, readOrganizationInput, searchPersonLexical, sqliteFilePath } from '../src/index.mjs';
import { SCHEMA_VERSION } from '../src/schema.mjs';
import { createDatabaseAt } from './schema-fixture.mjs';
import { linkPersonObservation, recordPersonObservation } from './person-evidence-fixture.mjs';
import { PERSON_FACT_AFFIRMATION_KEY } from '../src/person-storage.mjs';

const agentId = 'before-import';
const trackedVectorFields = 'memory_id,model,dimensions,content_hash,hex(vector) AS vector,created_at,source_memory_ids_json';
const vectorRows = database => database.prepare(`SELECT ${trackedVectorFields} FROM memory_embeddings ORDER BY memory_id,model`).all();
const cacheRevisions = database => database.prepare('SELECT memory_id,model,cache_revision FROM memory_embeddings ORDER BY memory_id,model').all();
const tasks = database => database.prepare("SELECT * FROM memory_maintenance_tasks WHERE task_type='memory-embedding' ORDER BY id").all();

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-person-schema-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function archiveWords(repository, source) {
  const words = repository.upsertMemory({ id: source.id + '-utterance', agentId, kind: 'utterance', layer: 'evidence', content: source.content });
  repository.linkSource(words.id, source.id, 'verbatim');
}

function seedLegacy(database) {
  const repository = new MemoryRepository(database);
  const holder = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'reader', displayName: '读者' }).entity;
  const sister = repository.upsertEntity({ id: 'unnamed-sister', agentId, kind: 'person', canonicalName: '人物' });
  const counterpart = { role: 'other', key: `entity:${sister.id}`, label: '姐姐' };
  const role = repository.upsertMemory({ id: 'sister-role', agentId, kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
    representationLayer: 'reported', statePhase: 'active', temporalState: 'current', subjectRole: 'user', subjectKey: 'reader',
    content: '她是我的姐姐。', metadata: { reportedStateDraft: { counterpart, relationshipView: {
      relationType: 'role', label: '我的姐姐', polarity: 'affirmed', expressedDirection: 'holder_to_counterpart',
    } } } });
  repository.bindActorEntity({ agentId, actorRole: counterpart.role, actorKey: counterpart.key, entityId: sister.id });
  const link = (memoryId, content) => repository.linkSource(memoryId, repository.upsertSource({ agentId,
    sourceKind: 'conversation', externalId: memoryId, content }).id);
  link(role.id, role.content);
  const identity = repository.upsertMemory({ id: 'known-name', agentId, kind: 'fact', layer: 'semantic', stateFamily: 'identity', statePhase: 'active',
    representationLayer: 'reported', temporalState: 'current', subjectRole: 'user', subjectKey: 'reader', content: '我叫祁岚。',
    metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: '祁岚' } } } });
  link(identity.id, identity.content);
  const original = 'P1 带来了 P2-Max、P20、P2P、P3 和 ⟦P1⟧。';
  const event = repository.upsertMemory({ id: 'generated-event', agentId, kind: 'event', layer: 'episodic', content: original,
    metadata: { extractionBatchId: 'old-batch' } });
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'utterance', content: '我带来了 P2-Max。' });
  archiveWords(repository, source);
  repository.linkSource(event.id, source.id);
  repository.linkMemoryEntity({ memoryId: event.id, entityId: holder.id });
  repository.recordIngestionDecision({ agentId, batchId: 'old-batch', candidateIndex: 0, decision: 'store', resultStatus: 'created',
    candidate: { title: '', content: original, metadata: { actorIdentity: { participants: [
      { ref: 'P1', actorRole: 'user', actorKey: 'reader' },
    ] } } }, memoryId: event.id, sourceIds: [source.id], sourceRefs: ['m1'] });
  const summary = repository.upsertTopic({ agentId, id: 'old-summary', content: '祁岚和 P1 看了胶卷。' });
  repository.linkMemoryToTopic({ agentId, memoryId: event.id, topicId: summary.id });
  const updated = repository.updateStructureSummary({ agentId, memoryId: summary.id, title: '胶卷', content: summary.content });
  // Seed the historical v66 wire fields directly. The current writer only stores stable person ranges.
  const material = { ...updated.metadata.structureSummaryMaterial,
    participantBindings: { P1: { actorRole: 'other', actorKey: counterpart.key } },
    participantNameInput: { labels: [{ name: '祁岚', memoryId: identity.id }] } };
  database.prepare('UPDATE memory_nodes SET metadata_json=? WHERE id=?')
    .run(JSON.stringify({ ...updated.metadata, structureSummaryMaterial: material }), summary.id);
  const oldTask = repository.enqueueMaintenanceTask({ agentId, lane: 'semantic', taskType: 'structure-summary', payload: {
    batchId: 'organization-members:legacy-name', memoryIds: [summary.id], expectedSummary: expectedStructureSummary(updated),
  } });
  repository.upsertEmbedding({ memoryId: event.id, model: 'legacy-vectors', vector: [0.12, -0.8], contentHash: 'legacy-noncurrent-hash', sourceMemoryIds: [event.id] });
  repository.upsertEmbedding({ memoryId: summary.id, model: 'legacy-vectors', vector: [0.33, 0.1], contentHash: 'legacy-summary-hash', sourceMemoryIds: [summary.id] });
  return { holder, sister, original, event, summary, oldTask };
}

for (const version of [56, 64, 66]) test(`genuine schema v${version} to v67 preserves vector tuples and outstanding embedding tasks`, t => {
  const filename = path.join(temporary(t), 'legacy.db');
  const old = createDatabaseAt(filename, version);
  const fixture = seedLegacy(old);
  const before = vectorRows(old), oldTasks = tasks(old);
  const beforeRevisions = version === 66 ? cacheRevisions(old) : null;
  if (version === 64) old.exec('DROP TABLE memory_fts');
  old.close();
  const readOnly = openMemoryDatabase(filename, { readOnly: true });
  assert.equal(databaseInfo(readOnly).schemaVersion, version);
  const readOnlyRepository = new MemoryRepository(readOnly);
  assert.deepEqual(readOnlyRepository.readMemoryPersonText(fixture.event.id, 'content'), { text: fixture.original, personSpans: [] });
  assert.deepEqual(listPersonFacts(readOnlyRepository, agentId), []);
  assert.equal(readOrganizationInput(readOnlyRepository, agentId, [fixture.event.id]).version, 1);
  assert.ok(readOnlyRepository.search(agentId, '胶卷').some(match => match.id === fixture.summary.id));
  readOnly.close();

  const upgraded = openMemoryDatabase(filename);
  const repository = new MemoryRepository(upgraded);
  assert.equal(databaseInfo(upgraded).schemaVersion, SCHEMA_VERSION);
  assert.equal(upgraded.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(vectorRows(upgraded), before);
  if (beforeRevisions) assert.deepEqual(cacheRevisions(upgraded), beforeRevisions);
  else assert.ok(cacheRevisions(upgraded).every(row => row.cache_revision === ''));
  assert.deepEqual(tasks(upgraded), oldTasks);
  const migrated = repository.readMemoryPersonText(fixture.event.id, 'content');
  assert.equal(migrated.text, fixture.original);
  assert.deepEqual(migrated.personSpans, [{ start_utf16: 0, end_utf16: 2, entity_id: fixture.holder.id }]);
  assert.deepEqual(repository.readMemoryPersonText(fixture.summary.id, 'content').personSpans.map(span => span.entity_id),
    [fixture.holder.id, fixture.sister.id]);
  const [fact] = listPersonFacts(repository, agentId, { holderEntityId: fixture.holder.id, roleCode: 'older_sister' });
  assert.equal(fact.counterpart_entity_id, fixture.sister.id);
  assert.equal(repository.getMaintenanceTask(agentId, fixture.oldTask.id).status, 'completed');
  assert.equal(repository.getMemory(fixture.summary.id).metadata.structureSummaryMaterial.inputVersion.version, 2);
  const sql = name => upgraded.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(name).sql;
  assert.ok(sql('memory_fts_people').includes(`tokenize = '${databaseInfo(upgraded).searchTokenizer}'`));
  const expected = searchPersonLexical(repository, agentId, '祁岚');
  assert.ok(expected.some(hit => hit.memoryId === fixture.event.id));
  upgraded.exec('DROP TABLE memory_fts_people');
  upgraded.close();

  const repaired = openMemoryDatabase(filename);
  const repairedRepository = new MemoryRepository(repaired);
  assert.deepEqual(searchPersonLexical(repairedRepository, agentId, '祁岚'), expected);
  assert.equal(repaired.prepare('SELECT count(*) count FROM schema_migrations WHERE version=67').get().count, 1);
  assert.deepEqual(vectorRows(repaired), before);
  assert.deepEqual(tasks(repaired), oldTasks);
  repaired.close();
});

test('v67 separates normalized literal numbers, product positions and changed decision evidence from typed references', t => {
  const filename = path.join(temporary(t), 'legacy-positions.db');
  const database = createDatabaseAt(filename, 66);
  const repository = new MemoryRepository(database);
  const { holder } = seedLegacy(database);
  const create = (id, content, words) => {
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content: words });
    archiveWords(repository, source);
    const memory = repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', content, metadata: { extractionBatchId: id } });
    repository.linkSource(id, source.id);
    repository.recordIngestionDecision({ agentId, decision: 'store', resultStatus: 'created', batchId: id, candidateIndex: 0,
      memoryId: memory.id, sourceIds: [source.id], candidate: { content, metadata: { actorIdentity: { participants: [
        { ref: 'P1', actorRole: 'user', actorKey: 'reader' },
      ] } } } });
    return source;
  };
  create('width', 'P1 和一块芯片都出现了。', '我买了 Ｐ１ 型号的芯片。');
  create('slot', '芯片型号为 P1。', '我讨论了芯片的型号。');
  const source = create('changed', 'P1 带来了胶卷。', '我带来了胶卷。');
  repository.upsertSource({ agentId, sourceKind: source.source_kind, externalId: source.external_id,
    knownAt: source.known_at, recordedAt: source.recorded_at, content: '原话被换成另一段。' });
  const historical = create('old-edit', 'P1 带来了胶卷。', '我带来了胶卷。');
  const replaced = '没有人带胶卷。';
  // Reproduce an older writer keeping the original recorded_at and leaving its archived utterance intact.
  database.prepare('UPDATE source_records SET content=?,content_hash=? WHERE id=?')
    .run(replaced, createHash('sha256').update(replaced).digest('hex'), historical.id);
  database.close();
  const upgraded = openMemoryDatabase(filename);
  try {
    const current = new MemoryRepository(upgraded);
    for (const id of ['width', 'slot', 'changed', 'old-edit']) assert.deepEqual(current.listMemoryPersonSpans(id).content, []);
    assert.equal(current.listMemoryPersonSpans('generated-event').content[0].entity_id, holder.id);
    const stats = JSON.parse(upgraded.prepare("SELECT value FROM memory_meta WHERE key='person-migration-v67'").get().value);
    assert.ok(stats.unboundByReason.literalConflict >= 2);
    assert.ok(stats.unboundByReason.sourceVersionChanged >= 1);
    assert.equal(Object.values(stats.unboundByReason).reduce((sum, count) => sum + count, 0), stats.unbound);
    const before = upgraded.prepare("SELECT value FROM memory_meta WHERE key='retrieval-entity-revision'").get().value;
    assert.equal(listPersonFacts(current, agentId, { name: '祁岚' }).length, 1);
    const oldNameSource = current.listMemorySources('known-name')[0];
    current.upsertSource({ agentId, sourceKind: oldNameSource.source_kind, externalId: oldNameSource.external_id,
      knownAt: oldNameSource.known_at, recordedAt: oldNameSource.recorded_at, content: '我不叫祁岚。' });
    assert.deepEqual(listPersonFacts(current, agentId, { name: '祁岚' }), []);
    assert.equal(searchPersonLexical(current, agentId, '祁岚').some(hit => hit.memoryId === 'generated-event'), false);
    assert.notEqual(upgraded.prepare("SELECT value FROM memory_meta WHERE key='retrieval-entity-revision'").get().value, before);
  } finally { upgraded.close(); }
});

test('a verified v1 summary snapshot with the same hash becomes v2 and sees later typed ranges', t => {
  const filename = path.join(temporary(t), 'legacy-input.db');
  const database = createDatabaseAt(filename, 66);
  const repository = new MemoryRepository(database);
  const member = { agentId, id: 'member-without-identity', kind: 'event', layer: 'episodic', content: '人物在冲洗胶卷。' };
  repository.upsertMemory(member);
  repository.upsertTopic({ agentId, id: 'same-hash-summary', content: '冲洗胶卷' });
  repository.linkMemoryToTopic({ agentId, memoryId: member.id, topicId: 'same-hash-summary' });
  const summary = repository.updateStructureSummary({ agentId, memoryId: 'same-hash-summary', title: '胶卷', content: '冲洗胶卷' });
  const v1 = summary.metadata.structureSummaryMaterial.inputVersion;
  database.close();
  const upgraded = openMemoryDatabase(filename);
  try {
    const current = new MemoryRepository(upgraded);
    const { inputVersion, inputVersionV1 } = current.getMemory(summary.id).metadata.structureSummaryMaterial;
    assert.deepEqual(inputVersionV1, v1);
    assert.deepEqual(inputVersion, { ...v1, version: 2 });
    assert.equal(organizationInputIsCurrent(current, agentId, inputVersion), true);
    const person = current.upsertEntity({ agentId, kind: 'person', canonicalName: '收稿人' });
    current.upsertMemory({ ...member, content: { text: member.content, personSpans: [
      { start_utf16: 0, end_utf16: 2, entity_id: person.id },
    ] } });
    assert.equal(organizationInputIsCurrent(current, agentId, inputVersion), false);
    assert.equal(organizationInputIsCurrent(current, agentId, inputVersionV1), false);
  } finally { upgraded.close(); }
});

test('failed v67 work rolls back the schema, evidence rows, and unchanged vectors', t => {
  const filename = path.join(temporary(t), 'rollback.db');
  const database = createDatabaseAt(filename, 66);
  seedLegacy(database);
  const before = vectorRows(database);
  database.exec(`CREATE TRIGGER fail_v67 BEFORE INSERT ON memory_meta WHEN NEW.key='person-migration-v67'
    BEGIN SELECT RAISE(ABORT, 'v67 failure fixture'); END`);
  database.close();
  assert.throws(() => openMemoryDatabase(filename), /v67 failure fixture/);
  const rejected = new DatabaseSync(sqliteFilePath(filename));
  assert.equal(databaseInfo(rejected).schemaVersion, 66);
  assert.equal(rejected.prepare("SELECT count(*) count FROM sqlite_schema WHERE name IN ('memory_person_spans','person_fact_index','memory_fts_people')").get().count, 0);
  assert.deepEqual(vectorRows(rejected), before);
  rejected.exec('DROP TRIGGER fail_v67');
  rejected.close();
  const recovered = openMemoryDatabase(filename);
  assert.equal(databaseInfo(recovered).schemaVersion, SCHEMA_VERSION);
  recovered.close();
});

test('a v66 observation without a source version cannot attest equivalence after a v67 source edit', t => {
  const filename = path.join(temporary(t), 'unversioned-observation.sqlite');
  const subject = { agentId, stateFamily: 'relationship', subjectRole: 'user', subjectKey: 'reader', canonicalKey: 'sister-equivalence' };
  const legacy = createDatabaseAt(filename, 66);
  let source, observation, draft;
  try {
    const repository = new MemoryRepository(legacy);
    const holder = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'reader', displayName: '读者' }).entity;
    const sister = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '未命名人物' });
    const known = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '白雀' });
    source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'sister-assertion',
      occurredAt: '2026-08-02T08:00:00.000Z', content: '姐姐就是白雀。' });
    observation = recordPersonObservation(repository, { id: subject.canonicalKey, agent_id: agentId, state_family: subject.stateFamily,
      subject_role: subject.subjectRole, subject_key: subject.subjectKey, canonical_key: subject.canonicalKey }, source);
    assert.equal(observation.payload.personSourceVersions, undefined);
    draft = { ...subject, kind: 'relationship', representationLayer: 'reported', statePhase: 'active', temporalState: 'current',
      validFrom: source.occurred_at, content: source.content, holderEntityId: holder.id,
      counterpart: { role: 'other', key: 'entity:' + sister.id, entityId: sister.id, label: '姐姐' },
      relationshipView: { relationType: 'naming', namingType: 'same_person', expressedDirection: 'holder_to_counterpart', polarity: 'affirmed' },
      samePerson: { entityId: known.id, sourceId: source.id, anchors: [
        { start_utf16: 0, end_utf16: 2, entity_id: sister.id }, { start_utf16: 4, end_utf16: 6, entity_id: known.id },
      ] }, evidenceObservationIds: [observation.id], evidenceMemoryIds: [observation.memory_id], evidenceSourceIds: [source.id] };
  } finally { legacy.close(); }

  const upgraded = openMemoryDatabase(filename);
  try {
    assert.equal(databaseInfo(upgraded).schemaVersion, SCHEMA_VERSION);
    const repository = new MemoryRepository(upgraded);
    const revised = repository.upsertSource({ agentId, sourceKind: source.source_kind, externalId: source.external_id,
      occurredAt: source.occurred_at, knownAt: source.known_at, content: '姐姐不是白雀。' });
    assert.equal(revised.id, source.id);
    assert.notEqual(revised.content_hash, source.content_hash);
    assert.throws(() => repository.recordReportedStateProposal({ ...subject, action: 'create', proposedState: draft,
      reviewVersion: 'fixture-v1', inputHash: 'unversioned-assertion', selectedObservationId: observation.id,
      consideredObservationIds: [observation.id] }), /requires an observed source version/u);
    const direct = repository.upsertMemory({ ...draft, layer: 'relational', metadata: { reportedStateDraft: draft } });
    repository.linkSource(direct.id, revised.id, 'reported_state_create', { metadata: { observationId: observation.id } });
    const sourceView = { allows: () => true, sourceIds: new Set([revised.id]), observationIds: new Set([observation.id]) };
    assert.deepEqual(listPersonFacts(repository, agentId), []);
    assert.deepEqual(listPersonFacts(repository, agentId, { sourceView }), []);
  } finally { upgraded.close(); }
});

test('reopening an earlier v67 restores indexed actor binding and rechecks equivalence evidence', t => {
  const filename = path.join(temporary(t), 'earlier-v67.sqlite');
  const database = openMemoryDatabase(filename);
  let sourceView, accepted;
  try {
    const repository = new MemoryRepository(database);
    const actor = { agentId, actorRole: 'user', actorKey: 'reader' };
    const holder = repository.ensureActorEntity({ ...actor, displayName: '读者' }).entity;
    const sister = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '未命名人物' });
    const other = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '白雀' });
    const content = '姐姐就是白雀。';
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'identity-assertion', content });
    const report = repository.upsertMemory({ agentId, kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
      statePhase: 'active', temporalState: 'current', representationLayer: 'reported', subjectRole: actor.actorRole,
      subjectKey: actor.actorKey, canonicalKey: 'person-equivalence', content, metadata: { reportedStateDraft: { holderEntityId: holder.id,
        counterpart: { role: 'other', key: 'entity:' + sister.id, entityId: sister.id, label: '姐姐' },
        relationshipView: { relationType: 'naming', namingType: 'same_person', expressedDirection: 'holder_to_counterpart', polarity: 'affirmed' },
        samePerson: { entityId: other.id, sourceId: source.id, anchors: [
          { start_utf16: 0, end_utf16: 2, entity_id: sister.id },
          { start_utf16: 4, end_utf16: 6, entity_id: other.id },
        ] } } } });
    const observation = linkPersonObservation(repository, report, source);
    sourceView = { allows: () => true, sourceIds: new Set([source.id]), observationIds: new Set([observation.id]) };
    accepted = listPersonFacts(repository, agentId, { sourceView });
    assert.deepEqual(accepted.map(fact => fact.fact_kind), ['same_person']);
    database.exec(`DROP INDEX memory_nodes_reported_counterpart;
      UPDATE memory_sources SET metadata_json=json_remove(metadata_json,'$.personFactSamePersonWitness')`);
    database.prepare('DELETE FROM memory_meta WHERE key=?').run(PERSON_FACT_AFFIRMATION_KEY);
  } finally { database.close(); }

  const reopened = openMemoryDatabase(filename);
  try {
    const resumed = new MemoryRepository(reopened);
    assert.deepEqual(listPersonFacts(resumed, agentId, { sourceView }), accepted);
    const newcomer = resumed.upsertEntity({ agentId, kind: 'person', canonicalName: '后来者' });
    resumed.bindActorEntity({ agentId, actorRole: 'other', actorKey: 'new-speaker', entityId: newcomer.id });
    assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), []);
    reopened.prepare(`UPDATE memory_state_evidence_observations SET payload_json=json_remove(payload_json,'$.stateJudgment')
      WHERE id=?`).run([...sourceView.observationIds][0]);
    reopened.prepare('DELETE FROM memory_meta WHERE key=?').run(PERSON_FACT_AFFIRMATION_KEY);
  } finally { reopened.close(); }
  const verified = openMemoryDatabase(filename);
  try {
    const resumed = new MemoryRepository(verified);
    assert.deepEqual(listPersonFacts(resumed, agentId), []);
    assert.deepEqual(listPersonFacts(resumed, agentId, { sourceView }), []);
  } finally { verified.close(); }
});

test('rebinds typed spans, facts and people FTS without collisions in an imported database', t => {
  const root = temporary(t);
  const sourcePath = path.join(root, 'before-import.db');
  const old = createDatabaseAt(sourcePath, 66);
  const fixture = seedLegacy(old);
  old.close();
  const upgraded = openMemoryDatabase(sourcePath);
  upgraded.close();
  const databasePath = path.join(root, 'rebound.db');
  const target = 'after-import';
  importDatabaseAsAgent({ sourcePath, databasePath, agentId: target });
  const database = openMemoryDatabase(databasePath);
  try {
    const repository = new MemoryRepository(database);
    for (const table of ['memory_nodes', 'memory_person_spans', 'person_fact_index', 'memory_fts_people']) {
      assert.deepEqual(database.prepare(`SELECT DISTINCT agent_id FROM ${table}`).all().map(row => row.agent_id), [target]);
    }
    assert.equal(repository.readMemoryPersonText(fixture.event.id, 'content').personSpans[0].entity_id, fixture.holder.id);
    assert.ok(searchPersonLexical(repository, target, '祁岚').some(hit => hit.memoryId === fixture.event.id));
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { database.close(); }
});

test('v67 migration backfills person spans for provisional memories linked only via provisional_memory_id', t => {
  const filename = path.join(temporary(t), 'v66-provisional-person-spans.db');
  const legacy = createDatabaseAt(filename, 66);
  let holder;
  try {
    const repository = new MemoryRepository(legacy);
    holder = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'reader', displayName: '读者' }).entity;
    const source = repository.upsertSource({
      agentId,
      sourceKind: 'conversation',
      externalId: 'prov-src-1',
      content: '我去了京都。',
    });
    archiveWords(repository, source);
    const provisional = repository.upsertMemory({
      id: 'provisional-person-event',
      agentId,
      kind: 'event',
      layer: 'provisional',
      title: 'P1 行程',
      content: 'P1 去了京都。',
      metadata: { extractionBatchId: 'prov-batch-1' },
    });
    repository.linkSource(provisional.id, source.id, 'evidence');
    repository.recordIngestionDecision({
      agentId,
      batchId: 'prov-batch-1',
      candidateIndex: 0,
      decision: 'review',
      resultStatus: 'pending_review',
      candidate: {
        title: 'P1 行程',
        content: 'P1 去了京都。',
        metadata: {
          actorIdentity: {
            participants: [{ ref: 'P1', actorRole: 'user', actorKey: 'reader', entityId: holder.id }],
          },
        },
      },
      provisionalMemoryId: provisional.id,
      sourceIds: [source.id],
      sourceRefs: ['m1'],
    });
  } finally { legacy.close(); }

  const upgraded = openMemoryDatabase(filename);
  try {
    assert.equal(databaseInfo(upgraded).schemaVersion, SCHEMA_VERSION);
    assert.equal(upgraded.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
    const repository = new MemoryRepository(upgraded);
    assert.deepEqual(repository.readMemoryPersonText('provisional-person-event', 'title').personSpans, [
      { start_utf16: 0, end_utf16: 2, entity_id: holder.id },
    ]);
    assert.deepEqual(repository.readMemoryPersonText('provisional-person-event', 'content').personSpans, [
      { start_utf16: 0, end_utf16: 2, entity_id: holder.id },
    ]);
    const stats = JSON.parse(upgraded.prepare("SELECT value FROM memory_meta WHERE key='person-migration-v67'").get().value);
    assert.equal(stats.spans, 2);
    assert.equal(stats.unboundByReason.missingEvidence || 0, 0);
  } finally { upgraded.close(); }
});
