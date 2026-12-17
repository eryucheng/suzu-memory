import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMemoryService, inspectDatabaseBackup } from '../src/index.mjs';
import { applyReportedStateProposal, createEventSourceView, listPersonFacts, openMemoryDatabase, searchPersonLexical } from '@suzu-memory/core';
import { linkPersonObservation, recordPersonObservation } from '../../core/test/person-evidence-fixture.mjs';

const owner = 'partitioned-product';
const scope = (experienceUpperBound,globalEventUpperBound,clearedThroughExperienceSequence = 0,contentRevision = 0) => ({
  version: 2,owner,agentId: 'agent-a',agentGeneration: 1,experienceUpperBound,globalEventUpperBound,clearedThroughExperienceSequence,contentRevision,
});
const event = (id,experienceSequence,commitSequence,observation) => ({ occurredAt: '2026-10-06T00:00:00.000Z',content: { text: id },
  source: { version: 2,owner,eventId: id,recipientAgentId: 'agent-a',agentGeneration: 1,spaceId: observation ? 'group-a' : 'direct-a',
    eventType: 'message.created',commitSequence,sender: { kind: 'local-user',id: 'user-a' },topology: { kind: 'space' },
    experienceRef: { experienceId: `experience-${experienceSequence}`,experienceSequence,itemIndex: 0,sourceEventId: id },
    ...(observation ? { observation } : {}) } });
function fixture() {
  const dataRoot = createTestDirectory(path.join(os.tmpdir(),'memory-experience-'));
  return closeAfterTests(createMemoryService({ dataRoot,agentId: 'agent-a',defaults: { primaryUserId: 'user-a',userName: 'User',memoryOwner: 'A' } }));
}

test('experience consumption advances independently of global sequence and admits an old message on its new observation',() => {
  const memory = fixture(),first = scope(1,1000);
  assert.equal(memory.appendEventSources({ scope: first,events: [event('direct-new',1,1000)] }).inserted,1);
  const next = scope(2,2000),observed = event('group-old',2,10,{ eventId: 'observed-now',commitSequence: 2000 });
  assert.equal(memory.appendEventSources({ scope: next,events: [observed] }).inserted,1);
  assert.equal(memory.appendEventSources({ scope: next,events: [observed] }).reused,1);
  const progress = memory.getEventSourceProgress({ scope: next });
  assert.equal(progress.consumedThroughExperienceSequence,2);assert.equal(progress.consumedThroughSequence,0);
  assert.deepEqual(memory.listInputEvents().items.map(row => row.metadata.eventSource.eventId).sort(),['direct-new','group-old']);
  assert.throws(() => memory.appendEventSources({ scope: next,events: [event('future',3,2000)] }),{ code: 'EVENT_SOURCE_FUTURE' });
});

test('experience recall returns only evidence within the fixed experience range', async () => {
  const memory = fixture();
  memory.appendEventSources({ scope: scope(3, 2000), events: [
    { ...event('before-clear', 1, 1000), content: { text: '清空前修过天文钟摆。' } },
    { ...event('group-old', 2, 10, { eventId: 'observed-now', commitSequence: 2000 }),
      content: { text: '群里提到天文钟摆需要校准。' } },
    { ...event('later-experience', 3, 1500), content: { text: '后来换掉了天文钟摆。' } },
  ] });
  const archive = await memory.processPendingEvents({ generator: async () => ({ output: { memories: [] } }) });
  assert.equal(archive.eventsProcessed, 3);

  const recall = globalUpper => memory.search('天文钟摆', {
    sourceScope: scope(2, globalUpper, 1), persistTrace: false, options: { execution: 'inline' },
  });
  assert.equal((await recall(1999)).status, 'no-match');
  const result = await recall(2000);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.records.flatMap(row => row.eventSources.map(source => source.eventId)), ['group-old']);
});

test('scoped observations require complete direct evidence and every referenced analysis', async () => {
  const memory = fixture(), agentId = 'agent-a', sourceScope = scope(2, 20);
  const events = [event('first', 1, 1), event('second', 2, 2, { eventId: 'seen', commitSequence: 20 }), event('later', 3, 30)];
  memory.appendEventSources({ scope: scope(3, 30), events });
  await memory.processPendingEvents({ generator: async () => ({ output: { memories: [] } }), runMaintenance: false });
  memory.withRepository(repository => {
    const db = repository.database;
    const [first, second, later] = events.map(({ content }) => db.prepare(`SELECT s.id AS sourceId, l.memory_id AS memoryId
      FROM source_records s JOIN memory_sources l ON l.source_id=s.id WHERE s.content=?`).get(content.text));
    const target = { agentId, stateFamily: 'preference', subjectRole: 'user', subjectKey: 'user-a', canonicalKey: 'preference:scope' };
    const material = { version: 1, sourceScope, memoryIds: [], sourceIds: [], eventSources: [] };
    const run = (id, analyzerRole, changes = {}) => repository.recordStateAnalysisRun({
      ...target, id, analyzerRole, promptVersion: '1', schemaVersion: '1', inputHash: id, status: 'completed',
      memoryIds: [first.memoryId, second.memoryId], sourceIds: [first.sourceId, second.sourceId], sourceMaterial: material, ...changes,
    });
    const observe = (id, analysisRunIds, evidence = first) => repository.recordStateEvidenceObservation({
      ...target, id, analysisRunIds, memoryId: evidence.memoryId, sourceIds: [evidence.sourceId], evidenceGroupId: id,
      origin: analysisRunIds.length ? 'llm' : 'manual', signal: 'preference', claimedDirection: 'support',
      effectiveDirection: 'support', qualification: 'qualified', payloadSchemaVersion: '1',
    });
    const expected = new Set(['manual', 'empty', 'shared', 'observed', 'earlier', 'combined', 'independent']);
    observe('manual', []);
    for (const role of ['object-grounding', 'explicit-expression', 'behavior-conditions', 'sharing-affect', 'time-scope']) {
      run(role, role);
      observe(role, [role]);
      expected.add(role);
      for (const [kind, changes] of Object.entries({
        mixedMemory: { memoryIds: [first.memoryId, later.memoryId], sourceIds: [first.sourceId] },
        mixedSource: {},
        missingMemory: {}, missingSource: {}, boolean: { sourceMaterial: { ...material, version: true } },
      })) {
        const id = role + kind;
        run(id, role, changes);
        observe(id, [id]);
        if (kind === 'mixedSource') db.prepare('UPDATE memory_state_analysis_run_sources SET source_id=? WHERE analysis_run_id=? AND source_id=?')
          .run(later.sourceId, id, second.sourceId);
        if (kind === 'missingMemory') db.prepare('DELETE FROM memory_state_analysis_run_memories WHERE analysis_run_id=?').run(id);
        if (kind === 'missingSource') db.prepare('DELETE FROM memory_state_analysis_run_sources WHERE analysis_run_id=?').run(id);
      }
    }
    for (const [id, changes] of Object.entries({
      empty: {}, observed: { eventSources: [events[1].source] }, earlier: { eventSources: [events[0].source] },
      future: { eventSources: [events[0].source, events[2].source] },
      generation: { eventSources: [{ ...events[0].source, agentGeneration: 2 }] },
      agent: { sourceScope: { agentId: 'agent-b' } }, version: { version: '1' }, boolean: { version: true },
      memories: { memoryIds: [first.memoryId, later.memoryId] }, sources: { sourceIds: [later.sourceId] },
      wrongMemory: { memoryIds: {} }, wrongSource: { sourceIds: null }, wrongEvent: { eventSources: '[]' },
      malformed: {}, scalar: {},
    })) {
      run(id, 'evidence-review', { sourceMaterial: { ...material, ...changes } });
      observe(id, [id]);
    }
    db.prepare('UPDATE memory_state_analysis_runs SET metadata_json=? WHERE id=?').run('{', 'malformed');
    db.prepare('UPDATE memory_state_analysis_runs SET metadata_json=? WHERE id=?').run('{"eventSourceMaterial":1}', 'scalar');
    observe('shared', ['empty', 'object-grounding']);
    observe('mixed', ['object-grounding', 'generation']);
    observe('combined', ['empty', 'earlier'], second);
    observe('independent', ['empty'], second);
    observe('direct', ['empty']);
    db.prepare('UPDATE memory_state_observation_sources SET source_id=? WHERE observation_id=?').run(later.sourceId, 'direct');
    const visible = value => createEventSourceView(repository, value, agentId).observationIds;
    assert.deepEqual(visible(sourceScope), expected);
    repository.transaction(() => {
      assert.deepEqual(visible(scope(2, 19)), new Set(['manual', 'empty', 'earlier']));
      assert.deepEqual(visible(scope(2, 20, 1)), new Set(['independent']));
    });

    // Stored JSON follows JSON.parse: the last occurrence wins, including a wrong type.
    const update = db.prepare('UPDATE memory_state_analysis_runs SET metadata_json=? WHERE id=?');
    const envelope = JSON.stringify({ eventSourceMaterial: material });
    for (const id of ['empty', 'object-grounding']) {
      for (const [key, good, bad] of [
        ['eventSourceMaterial', material, null], ['version', 1, true],
        ['sourceScope', sourceScope, { agentId: 'agent-b' }], ['agentId', agentId, 'agent-b'],
      ]) {
        const member = value => `"${key}":${JSON.stringify(value)}`;
        const duplicate = (first, last) => envelope.replace(member(good), `${member(first)},${member(last)}`);
        update.run(duplicate(good, bad), id);
        const excluded = visible(sourceScope);
        assert.ok(!excluded.has(id) && !excluded.has('shared'), `${id}: invalid final ${key}`);
        assert.ok(excluded.has('manual'));
        update.run(duplicate(bad, good), id);
        assert.deepEqual(visible(sourceScope), expected, `${id}: valid final ${key}`);
      }
    }
  });
});

test('experience clear persists the fence, preserves later input, and scrubs managed backups by the owning experience cutoff',async () => {
  const memory = fixture(),before = scope(2,2000);
  const old = { ...event('old-source',1,1000),content: { text: 'old-private-marker' } },later = { ...event('later-source',2,2000),content: { text: 'later-private-marker' } };
  memory.appendEventSources({ scope: before,events: [old,later] });
  const backup = memory.backupDatabase(),cleared = scope(2,2001,1,1);
  const result = await memory.eraseEventSources({ id: 'clear-first-experience',scope: cleared });
  assert.equal(result.complete,true);
  assert.throws(() => memory.getEventSourceProgress({ scope: before }),{ code: 'EVENT_SOURCE_SCOPE_STALE' });
  assert.equal(memory.appendEventSources({ scope: cleared,events: [old] }).inserted,0);
  const rows = memory.listInputEvents({ limit: 100 }).items;
  assert.ok(!JSON.stringify(rows).includes('old-private-marker'));assert.ok(JSON.stringify(rows).includes('later-private-marker'));
  const db = closeAfterTests(openMemoryDatabase(backup.databasePath,{ readOnly: true }));
  try {
    const saved = JSON.stringify(db.prepare('SELECT * FROM memory_input_events').all());
    assert.ok(!saved.includes('old-private-marker'));assert.ok(saved.includes('later-private-marker'));
  } finally { db.close(); }
  assert.equal(inspectDatabaseBackup(backup.databasePath).status,'valid');
  assert.equal(memory.getEventSourceProgress({ scope: cleared }).consumedThroughExperienceSequence,2);
});

test('permanent source erasure removes owned person facts and derived terms from surviving typed memories', async () => {
  const service = fixture();
  const agentId = 'agent-a';
  const name = '旧段落姓名';
  service.appendEventSources({ scope: scope(2,2000), events: [
    { ...event('private-name', 1, 1000), content: { text: '我叫' + name + '。' } },
    { ...event('kept', 2, 2000), content: { text: '我后来带来了胶卷。' } },
  ] });
  await service.processPendingEvents({ generator: async () => ({ output: { memories: [] } }) });
  let entityId;
  service.withRepository(repository => {
    entityId = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user-a', displayName: '读者' }).entity.id;
    const sources = repository.database.prepare('SELECT id,content FROM source_records WHERE agent_id=?').all(agentId);
    const previous = sources.find(source => source.content.includes(name));
    const later = sources.find(source => source.content.includes('胶卷'));
    const report = repository.upsertMemory({ id: 'identity-person-fact', agentId, kind: 'fact', layer: 'semantic',
      content: previous.content, subjectRole: 'user', subjectKey: 'user-a', stateFamily: 'identity', statePhase: 'active',
      temporalState: 'current', representationLayer: 'reported',
      metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: name } } } });
    repository.linkSource(report.id, previous.id);
    for (const [id, source] of [['erased-span', previous], ['kept-span', later]]) {
      repository.upsertMemory({ agentId, id, kind: 'event', layer: 'episodic',
        content: { text: '人物整理档案。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: entityId }] } });
      repository.linkSource(id, source.id);
    }
    assert.ok(searchPersonLexical(repository, agentId, name).some(hit => hit.memoryId === 'kept-span'));
  });
  const result = await service.eraseEventSources({ id: 'erase-person-fact-source', scope: scope(2,2001,1,1) });
  assert.equal(result.complete, true);
  service.withRepository(repository => {
    assert.deepEqual(listPersonFacts(repository, agentId, { name }), []);
    assert.deepEqual(searchPersonLexical(repository, agentId, name), []);
    assert.deepEqual(repository.listMemoryPersonSpans('erased-span').content, []);
    assert.deepEqual(repository.listMemoryPersonSpans('kept-span').content,
      [{ start_utf16: 0, end_utf16: 2, entity_id: entityId }]);
    assert.deepEqual(repository.database.prepare('PRAGMA foreign_key_check').all(), []);
  });
});

test('permanent erasure keeps independent affirmative observations and their person anchors', async () => {
  const service = fixture();
  const agentId = 'agent-a';
  const erased = '我信任木子。我的姐姐叫余真。陆明是我弟弟。';
  const surviving = '我和木子讨论了电影里的“信任”这个词。复述清单注明姐姐、获奖者白雀。';
  service.appendEventSources({ scope: scope(2, 2000), events: [
    { ...event('erased-assertions', 1, 1000), content: { text: erased } },
    { ...event('surviving-assertions', 2, 2000), content: { text: surviving } },
  ] });
  await service.processPendingEvents({ generator: async () => ({ output: { memories: [] } }) });
  let namingId, survivingObservation;
  const snapshot = repository => ({
    statuses: ['unrelated-mention', namingId, 'surviving-relation'].map(id => repository.getMemory(id).status),
    facts: listPersonFacts(repository, agentId).map(row => [row.source_memory_id, row.fact_kind, row.role_code || row.name_text || row.dimension]),
    hits: [['winner-ref', '余真'], ['brother-ref', '读者的弟弟']].map(([id, query]) =>
      searchPersonLexical(repository, agentId, query).some(hit => hit.memoryId === id)),
    draft: repository.getMemory(namingId).metadata.reportedStateDraft,
    foreignKeys: repository.database.prepare('PRAGMA foreign_key_check').all(),
  });
  const before = service.withRepository(repository => {
    const holder = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user-a', displayName: '读者' }).entity;
    const person = (id, canonicalName) => repository.upsertEntity({ agentId, id, kind: 'person', canonicalName }).id;
    const other = person('other', '木子'), older = person('older', '未命名人物');
    const known = person('known', '获奖者白雀'), brother = person('brother', '陆明');
    const records = repository.database.prepare('SELECT id, content FROM source_records WHERE agent_id=?').all(agentId);
    const source = text => repository.getSource(records.find(row => row.content === text).id);
    const first = source(erased), live = source(surviving);
    const span = (label, entity_id) => {
      const start_utf16 = surviving.indexOf(label);
      return { start_utf16, end_utf16: start_utf16 + label.length, entity_id };
    };
    const subject = { agentId, stateFamily: 'relationship', subjectRole: 'user', subjectKey: 'user-a' };
    const draft = (entityId, label, view) => ({ holderEntityId: holder.id,
      counterpart: { role: 'other', key: 'entity:' + entityId, entityId, label },
      relationshipView: { expressedDirection: 'holder_to_counterpart', polarity: 'affirmed', ...view },
    });
    const report = (id, content, reportedStateDraft) => {
      const record = repository.upsertMemory({ ...subject, id, canonicalKey: id, kind: 'relationship', layer: 'relational',
        representationLayer: 'reported', statePhase: 'active', temporalState: 'current', content, metadata: { reportedStateDraft } });
      linkPersonObservation(repository, record, first);
      return record;
    };
    const trust = report('unrelated-mention', '我信任木子。', draft(other, '木子', { relationType: 'trust', label: '信任' }));
    repository.linkSource(trust.id, live.id);
    const brotherReport = report('surviving-relation', '陆明是我弟弟。', draft(brother, '弟弟',
      { relationType: 'role', roleCode: 'younger_brother' }));
    linkPersonObservation(repository, brotherReport, live);

    const canonicalKey = 'surviving-name';
    const target = { id: canonicalKey, agent_id: agentId, state_family: 'relationship', canonical_key: canonicalKey,
      subject_role: 'user', subject_key: 'user-a' };
    const observations = [first, live].map(source => recordPersonObservation(repository, target, source, { value: '余真' }));
    const evidenceObservationIds = observations.map(item => item.id);
    survivingObservation = observations[1];
    const proposal = repository.recordReportedStateProposal({ ...subject, canonicalKey, action: 'create',
      reviewVersion: 'person-assertions-v1', inputHash: canonicalKey, selectedObservationId: observations[0].id,
      consideredObservationIds: evidenceObservationIds, proposedState: { ...subject, canonicalKey, kind: 'relationship',
        representationLayer: 'reported', statePhase: 'active', temporalState: 'current', validFrom: first.occurred_at, content: '称名已核对。',
        ...draft(older, '我的姐姐', { relationType: 'naming', namingType: 'counterpart_name', valueText: '余真' }),
        samePerson: { entityId: known, sourceId: live.id, anchors: [span('姐姐', older), span('获奖者白雀', known)] },
        evidenceObservationIds, evidenceMemoryIds: observations.map(item => item.memory_id), evidenceSourceIds: [first.id, live.id],
      } });
    namingId = applyReportedStateProposal(repository, { agentId, proposalId: proposal.id }).memory.id;
    const fromLive = { allows: () => true, sourceIds: new Set([live.id]), observationIds: new Set([survivingObservation.id]) };
    assert.equal(listPersonFacts(repository, agentId, { sourceView: fromLive }).some(row => row.source_memory_id === trust.id), false);

    for (const [id, entity_id] of [['winner-ref', known], ['brother-ref', brother]]) {
      repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic',
        content: { text: '人物带来了胶卷。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id }] } });
      repository.linkSource(id, live.id);
    }
    return snapshot(repository);
  });
  assert.deepEqual(before.hits, [true, true]);
  assert.ok(before.facts.some(row => row[2] === 'trust'));
  assert.equal((await service.eraseEventSources({ id: 'erase-owned-assertions', scope: scope(2, 2001, 1, 1) })).complete, true);
  const after = service.withRepository(repository => {
    assert.deepEqual(repository.listMemorySources(namingId).map(source => source.content), [surviving]);
    assert.equal(repository.getStateEvidenceObservation(agentId, survivingObservation.id).lifecycle, 'current');
    assert.deepEqual(repository.readMemoryPersonText('winner-ref', 'content'), { text: '人物带来了胶卷。',
      personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: 'known' }] });
    return snapshot(repository);
  });
  assert.deepEqual(after.statuses, ['deleted', 'active', 'active']);
  assert.deepEqual(after.hits, [true, true]);
  assert.deepEqual(after.facts, [[namingId, 'name', '余真'], [namingId, 'same_person', 'naming'],
    ['surviving-relation', 'relationship', 'younger_brother']]);
  assert.deepEqual(after.draft.relationshipView, before.draft.relationshipView);
  assert.deepEqual(after.draft.counterpart, before.draft.counterpart);
  assert.deepEqual(after.draft.samePerson, before.draft.samePerson);
  assert.deepEqual(after.foreignKeys, []);
});

test('a surviving observation of a different counterpart name does not preserve the erased name', async () => {
  const service = fixture();
  const agentId = 'agent-a';
  const previousName = '芷旧', currentName = '清禾';
  const previousText = '姐姐叫芷旧。', currentText = '姐姐现在叫清禾。';
  service.appendEventSources({ scope: scope(2, 2000), events: [
    { ...event('old-counterpart-name', 1, 1000), content: { text: previousText } },
    { ...event('new-counterpart-name', 2, 2000), content: { text: currentText } },
  ] });
  await service.processPendingEvents({ generator: async () => ({ output: { memories: [] } }) });
  let reportId, sourceView;
  const reports = repository => listPersonFacts(repository, agentId).filter(row => row.source_memory_id === reportId)
    .map(row => row.name_text);
  const hit = repository => searchPersonLexical(repository, agentId, previousName).some(row => row.memoryId === 'sister-reference');
  service.withRepository(repository => {
    const subject = { agentId, stateFamily: 'relationship', subjectRole: 'user', subjectKey: 'user-a', canonicalKey: 'sister-name' };
    const target = { id: subject.canonicalKey, agent_id: agentId, state_family: subject.stateFamily,
      subject_role: subject.subjectRole, subject_key: subject.subjectKey, canonical_key: subject.canonicalKey };
    const sources = repository.database.prepare('SELECT id FROM source_records WHERE agent_id=? AND content=?');
    const [first, live] = [previousText, currentText].map(text => repository.getSource(sources.get(agentId, text).id));
    const a = recordPersonObservation(repository, target, first, { value: previousName });
    const b = recordPersonObservation(repository, target, live, { value: currentName });
    const holder = repository.ensureActorEntity({ agentId, actorRole: subject.subjectRole, actorKey: subject.subjectKey, displayName: '读者' }).entity;
    const sister = repository.upsertEntity({ id: 'sister', agentId, kind: 'person', canonicalName: '未命名人物' });
    const proposal = repository.recordReportedStateProposal({ ...subject, action: 'create', reviewVersion: 'fixture-v1', inputHash: 'sister-name',
      selectedObservationId: a.id, consideredObservationIds: [a.id, b.id], proposedState: { ...subject, kind: 'relationship',
        representationLayer: 'reported', statePhase: 'active', temporalState: 'current', validFrom: first.occurred_at,
        holderEntityId: holder.id, content: previousText,
        counterpart: { role: 'other', key: 'entity:' + sister.id, entityId: sister.id, label: '姐姐' },
        relationshipView: { relationType: 'naming', namingType: 'counterpart_name', valueText: previousName,
          expressedDirection: 'holder_to_counterpart', polarity: 'affirmed' },
        evidenceObservationIds: [a.id, b.id], evidenceMemoryIds: [a.memory_id, b.memory_id], evidenceSourceIds: [first.id, live.id],
      } });
    reportId = applyReportedStateProposal(repository, { agentId, proposalId: proposal.id }).memory.id;
    repository.upsertMemory({ agentId, id: 'sister-reference', kind: 'event', layer: 'episodic',
      content: { text: '人物带来胶卷。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: sister.id }] } });
    repository.linkSource('sister-reference', live.id);
    sourceView = { allows: () => true, sourceIds: new Set([live.id]), observationIds: new Set([b.id]) };
    assert.deepEqual(reports(repository), [previousName]);
    assert.deepEqual(listPersonFacts(repository, agentId, { sourceView }), []);
    assert.equal(hit(repository), true);
  });
  assert.equal((await service.eraseEventSources({ id: 'erase-previous-counterpart-name', scope: scope(2, 2001, 1, 1) })).complete, true);
  service.withRepository(repository => {
    assert.equal(repository.getMemory(reportId).status, 'deleted');
    assert.deepEqual(reports(repository), []);
    assert.deepEqual(listPersonFacts(repository, agentId, { sourceView }), []);
    assert.equal(hit(repository), false);
    assert.deepEqual(repository.database.prepare('PRAGMA foreign_key_check').all(), []);
  });
});

test('permanent erasure keeps an independently supported report and scrubs an erased fact-only endpoint label', async () => {
  const service = fixture();
  const agentId = 'agent-a';
  const publicName = '祁岚', privateName = '仅在初次见面出现的名字';
  const privateBody = `我叫${publicName}。我的妹妹叫${privateName}。`;
  const independentBody = `再次确认，我叫${publicName}。`;
  service.appendEventSources({ scope: scope(2,2000), events: [
    { ...event('first-and-private', 1, 1000), content: { text: privateBody } },
    { ...event('repeated-public', 2, 2000), content: { text: independentBody } },
  ] });
  await service.processPendingEvents({ generator: async () => ({ output: { memories: [] } }) });
  let hostId, originalSourceId, survivingSourceId;
  service.withRepository(repository => {
    hostId = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user-a', displayName: '读者' }).entity.id;
    const other = repository.upsertEntity({ agentId, id: 'fact-only', kind: 'person', canonicalName: privateName, aliases: ['旧私有别名'] });
    const sources = repository.database.prepare('SELECT id,content FROM source_records WHERE agent_id=?').all(agentId);
    originalSourceId = sources.find(row => row.content === privateBody).id;
    survivingSourceId = sources.find(row => row.content === independentBody).id;
    const target = { agentId, subjectRole: 'user', subjectKey: 'user-a', statePhase: 'active', temporalState: 'current', representationLayer: 'reported' };
    const shared = repository.upsertMemory({ ...target, id: 'two-receipts', canonicalKey: 'two-receipts', kind: 'fact', layer: 'semantic', stateFamily: 'identity',
      title: privateName, content: privateBody, metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: publicName } } } });
    const single = repository.upsertMemory({ ...target, id: 'single-receipt', kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
      content: `妹妹叫${privateName}。`, metadata: { reportedStateDraft: { counterpart: { role: 'other', key: 'entity:' + other.id, entityId: other.id },
        relationshipView: { relationType: 'naming', namingType: 'counterpart_name', valueText: privateName, polarity: 'affirmed', expressedDirection: 'holder_to_counterpart' } } } });
    for (const id of [originalSourceId, survivingSourceId]) {
      linkPersonObservation(repository, shared, repository.getSource(id), { value: publicName });
    }
    repository.linkSource(single.id, originalSourceId);
    repository.upsertMemory({ agentId, id: 'surviving-span', kind: 'event', layer: 'episodic',
      content: { text: '人物冲洗胶卷。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: hostId }] } });
    repository.linkSource('surviving-span', survivingSourceId);
    assert.equal(listPersonFacts(repository, agentId, { name: privateName }).length, 1);
  });
  const erased = await service.eraseEventSources({ id: 'erase-one-proof', scope: scope(2,2001,1,1) });
  assert.equal(erased.complete, true);
  service.withRepository(repository => {
    const report = repository.getMemory('two-receipts');
    assert.equal(report.status, 'active');
    assert.ok(!JSON.stringify(report).includes(privateName));
    assert.deepEqual(repository.listMemorySources(report.id).map(source => source.id), [survivingSourceId]);
    assert.equal(repository.getMemory('single-receipt').status, 'deleted');
    assert.equal(repository.getEntity(agentId, 'fact-only').canonical_name, 'fact-only');
    assert.deepEqual(repository.findEntitiesByName({ agentId, name: privateName }), []);
    assert.deepEqual(listPersonFacts(repository, agentId, { name: privateName }), []);
    assert.equal(listPersonFacts(repository, agentId, { name: publicName }).length, 1);
    assert.ok(searchPersonLexical(repository, agentId, publicName).some(hit => hit.memoryId === 'surviving-span'));
    assert.deepEqual(repository.listMemoryPersonSpans('surviving-span').content, [{ start_utf16: 0, end_utf16: 2, entity_id: hostId }]);
    assert.deepEqual(repository.database.prepare('PRAGMA foreign_key_check').all(), []);
  });
});
