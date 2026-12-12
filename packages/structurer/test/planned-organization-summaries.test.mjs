import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { modelOutputContract, modelOutputFields } from '../../../test/support/model-output-fields.mjs';
import { countModelTokens, measureModelInputTokens, MODEL_TOKEN_BUDGETS, locateCausalExcerpt, MemoryRepository, openMemoryDatabase, organizationInputIsCurrent, proposeMemoryStructure,
  readOrganizationInput, readStructureSummaryMaterial, resolveMemoryStructureProposal,
  resolveReportedStateProposal, structureSummaryNeedsRefresh, listPersonFacts, runImmediateMemoryMaintenance,
  updateAssociationGraph } from '@suzu-memory/core';
import { planMemoryConsolidation, runMemoryConsolidation, memoryBudgetError, refreshStructureSummary,
  ORGANIZATION_SCHEMA_NAME, STRUCTURE_SUMMARY_BATCH_NAME } from '../src/index.mjs';
import { assertMemoryTaskRequest, validateMemoryTaskOutput } from '@suzu-memory/service';
import { withUsageRecorder } from '@suzu-memory/usage-ledger';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { processStateAnalysisRequest } from '@suzu-memory/analysis';
import { runSemanticTaskMaintenance } from '@suzu-memory/maintenance';
import { stateJudgmentFixture } from '../../analysis/test/state-judgment-fixture.mjs';
import { prepareStructureMemberships, stageStructureMemberships } from '../src/structure-plans.mjs';
import { generateStructureSummary } from '../src/summary-service.mjs';
import { newOrganizationPart, organizationBudget, prepareOrganizationPart } from '../src/organization-token-budget.mjs';
import { deriveEpisodeBoundary } from '../src/policy.mjs';
import { fixture, creation, noContinuation, singleSummaryName, summaryResult, summaryJsonReply, seedVisitEpisode, addToVisit, splitOrganizationFixture, splitOrganizationGenerator } from './fixtures/planned-organization-helpers.mjs';

test('planned organization decodes and applies attachments across real spaces while excluding imagined events', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const studio = { reality: 'real', worldId: 'studio', worldFrame: 'physical' };
  const group = { reality: 'real', worldId: 'museum-group', worldFrame: 'unknown' };
  const addEvent = (id, content, world, eventStart) => {
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content, occurredAt: eventStart, ...world });
    const memory = repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: id, content,
      eventStart, knownAt: eventStart, subjectRole: 'user', subjectKey: 'lin', ...world });
    repository.linkSource(id, source.id);
    return memory;
  };
  const original = addEvent('visit', 'Lin toured the space exhibit at the museum.', studio, '2026-07-11T08:00:00Z');
  const photos = addEvent('photos', 'Lin shared photos of the space exhibit in the group chat.', group, '2026-07-12T08:00:00Z');
  const imagined = [
    ['novel', 'A novel describes an imaginary tour of the space exhibit.', { reality: 'fictional', worldId: 'novel', worldFrame: 'fictional' }],
    ['dream', 'Lin dreamed of touring an exhibit on the moon.', { reality: 'fictional', worldId: 'dream', worldFrame: 'dream' }],
    ['roleplay', 'Lin pretended to give a tour of the space exhibit.', { reality: 'roleplay', worldId: 'museum-group', worldFrame: 'unknown' }],
  ].map(([id, content, world]) => addEvent(id, content, world, photos.event_start));
  const episode = repository.upsertEpisode({ agentId, title: 'Museum visit', content: original.content, ...studio });
  const topic = repository.upsertTopic({ agentId, title: 'Space exhibits', content: 'Lin takes an interest in space exhibits.', ...studio });
  const reflection = repository.upsertMemory({ id: 'reflection', agentId, kind: 'reflection', layer: 'semantic',
    title: 'Quiet exhibits', content: 'Lin found it easier to concentrate in the quiet exhibit.', subjectRole: 'user',
    subjectKey: 'lin', ...studio });
  const reflectionSource = repository.upsertSource({ agentId, sourceKind: 'conversation_turn', externalId: reflection.id,
    content: reflection.content, occurredAt: photos.event_start, knownAt: '2026-07-12T14:00:00Z' });
  repository.linkSource(reflection.id, reflectionSource.id);
  repository.linkMemoryToEpisode({ agentId, episodeId: episode.id, memoryId: original.id });
  repository.linkMemoryToTopic({ agentId, topicId: topic.id, memoryId: original.id });
  repository.upsertEdge({ agentId, fromMemoryId: photos.id, toMemoryId: original.id, relation: 'associated_with', weight: 1 });
  const plan = planMemoryConsolidation({ repository, agentId, organizeNewMemories: true,
    triggerMemoryIds: [photos.id, reflection.id, ...imagined.map(memory => memory.id)] });

  let decisions = 0;
  const generator = Object.assign(async request => {
    assert.notEqual(request.schemaName, singleSummaryName, 'Episode and topic attachments must be linkOnly.');
    const input = JSON.parse(request.modelInput);
    assert.equal(request.schemaName, ORGANIZATION_SCHEMA_NAME);
    decisions++;
    const references = new Map(input.memories.map(({ title, id }) => [title, id]));
    assert.ok(input.memoryDefaults);
    for (const memory of [photos, reflection, ...imagined]) {
      const wire = input.memories.find(row => row.title === memory.title);
      const withDefaults = { ...input.memoryDefaults, ...wire };
      for (const [camel, snake] of Object.entries({ worldId: 'world_id', worldFrame: 'world_frame',
        reality: 'reality', temporalState: 'temporal_state', layer: 'layer', subjectRole: 'subject_role', subjectKey: 'subject_key' })) {
        assert.equal(withDefaults[camel], memory[snake]);
      }
    }
    assert.match(references.get(photos.title), /^e[1-9][0-9]*$/u);
    assert.match(references.get(reflection.title), /^m[1-9][0-9]*$/u);
    assert.ok(input.candidateContainers.every(container => /^c[1-9][0-9]*$/u.test(container.id)));
    const availableEvents = [...input.memories, ...input.historicalMaterial.memories].filter(row => row.kind === 'event');
    assert.ok(input.continuityEvents.length);
    for (const { memoryId, candidateIds } of input.continuityEvents) {
      assert.ok(candidateIds.every(id => id !== memoryId && availableEvents.some(event => event.id === id)));
    }
    assert.ok(!Object.hasOwn(input, 'candidatePools'));
    const source = input.sourceRecords.find(item => item.content === reflection.content);
    assert.equal(input.timeZone, 'Asia/Shanghai');
    assert.equal(input.utcOffset, '+08:00');
    assert.equal(source.knownAt, '2026-07-12T22:00:00');
    assert.ok(!Object.hasOwn(source, 'sourceKind') && !Object.hasOwn(source, 'recordedAt'));
    const { memoryId, candidateId } = request.modelSchema.properties.continuity.properties.matches.items.properties;
    assert.ok(!Object.hasOwn(memoryId, 'pattern') && !Object.hasOwn(candidateId, 'pattern'));
    const decode = attachments => request.decodeOutput({ structure: { creations: [], attachments }, relations: { proposals: [] },
      ...(input.continuityEvents ? { continuity: noContinuation(input.continuityEvents) } : {}) });
    const attachment = (targetMemoryId, memoryId) => ({ targetMemoryId, confidence: 0.9, memberIds: [memoryId] });
    const attachments = [episode, topic].map(container => {
      const target = input.candidateContainers.find(candidate => candidate.title === container.title);
      assert.ok(target);
      const allowed = input.selectionScope.attachments?.targets.find(item => item.targetMemoryId === target.id);
      assert.ok(allowed?.memberIds.includes(references.get(photos.title)), 'The real group event must be a selectable member.');
      for (const memory of imagined) {
        const ref = references.get(memory.title);
        assert.ok(ref);
        assert.ok(!allowed.memberIds.includes(ref));
        assert.equal(decode([attachment(target.id, ref)]).structure.proposals[0].code, 'MEMORY_ORGANIZATION_INVALID_SELECTION');
      }
      return attachment(target.id, references.get(photos.title));
    });
    const output = decode(attachments);
    assert.deepEqual(output.structure.proposals.map(proposal => [proposal.targetMemoryId, proposal.memberIds]), [
      [episode.id, [photos.id]], [topic.id, [photos.id]],
    ]);
    validateMemoryTaskOutput(request, output);
    return { output };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });
  const result = await runMemoryConsolidation({ repository, agentId, runId: plan.id, structureGenerator: generator, relationGenerator: generator });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(decisions, 1);
  const proposals = result.structure.proposed;
  assert.equal(proposals.length, 2);
  assert.ok(proposals.every(proposal => proposal.review_state === 'pending'));
  const episodeMembers = () => repository.listEpisodeMembers({ agentId, episodeId: episode.id }).map(member => member.id).sort();
  const topicMembers = () => repository.listTopicMembers({ agentId, topicId: topic.id }).map(member => member.id).sort();
  assert.deepEqual(episodeMembers(), [photos.id, original.id]);
  assert.deepEqual(topicMembers(), [photos.id, original.id]);
  assert.equal(repository.getMemory(episode.id).event_end, photos.event_start);
  assert.equal(repository.getMemory(episode.id).content, original.content);
  assert.equal(repository.getMemory(topic.id).content, topic.content);
  resolveMemoryStructureProposal(repository, { agentId, proposalId: proposals.find(proposal => proposal.kind === 'episode').id, action: 'dismiss' });
  assert.deepEqual(episodeMembers(), [original.id]);
  assert.deepEqual(topicMembers(), [photos.id, original.id]);
});


test('a planned episode publishes only occurred bounds and recalculates them after an attachment is withdrawn', async t => {
  const f = fixture(t, ':memory:', { eventFieldsById: {
    old: { kind: 'plan', eventDate: '2026-05-06', temporalState: 'planned', stateFamily: 'goal' },
    closed: { eventDate: '2026-05-10' },
    cancelled: { eventStart: '2026-05-16T09:30:00Z' },
    refund: { eventEnd: '2026-05-19' },
  } });
  const plan = planMemoryConsolidation({ ...f, triggerMemoryIds: ['closed', 'cancelled'], organizeNewMemories: true });
  const generate = async request => request.schemaName === 'memory-structure-memberships-v1'
    ? { output: { proposals: [creation(['old', 'closed', 'cancelled'])] } }
    : { output: summaryResult(request, { title: 'Museum visit', content: 'The closure was announced and Lin cancelled the visit.' }) };
  const result = await runMemoryConsolidation({ ...f, runId: plan.id, structureGenerator: generate });
  assert.equal(result.status, 'completed', result.error);
  const [creationProposal] = result.structure.proposed;
  const read = () => f.repository.getMemory(creationProposal.result_memory_id);
  const dates = () => { const episode = read(); return [episode.event_date, episode.event_start, episode.event_end]; };
  assert.equal(creationProposal.review_state, 'pending');
  assert.deepEqual(dates(), [null, '2026-05-10', '2026-05-16']);

  const attachment = await addToVisit(f, read().id, 'refund');
  assert.equal(attachment.metadata.linkOnly, true);
  assert.deepEqual(dates(), [null, '2026-05-10', '2026-05-19']);
  resolveMemoryStructureProposal(f.repository, { agentId: f.agentId, proposalId: attachment.id, action: 'dismiss' });
  assert.deepEqual(dates(), [null, '2026-05-10', '2026-05-16']);
});

test('fixed-scope episode attachments are linkOnly across restarts and preserve initial defining provenance', async t => {
  const databasePath = path.join(createTestDirectory(path.join(os.tmpdir(), 'episode-summary-')), 'memory.db');
  const f = fixture(t, databasePath), episode = seedVisitEpisode(f);
  f.repository.upsertEdge({ agentId: f.agentId, fromMemoryId: 'cancelled', toMemoryId: 'refund', relation: 'associated_with', weight: 1 });
  const attachment = await addToVisit(f, episode.id, 'cancelled', null, creation(['cancelled', 'refund'], 'Refund'));
  assert.ok(attachment);
  assert.equal(attachment.metadata.linkOnly, true);
  const material = () => readStructureSummaryMaterial(f.repository, f.repository.getMemory(episode.id));
  assert.equal(material().fixedScope, true);
  assert.deepEqual(material().memoryIds, ['closed', 'old']);
  assert.equal(f.repository.getMemory(episode.id).content, episode.content);
  resolveMemoryStructureProposal(f.repository, { agentId: f.agentId, proposalId: attachment.id, action: 'accept' });
  f.database.close();
  f.repository = new MemoryRepository(closeAfterTests(openMemoryDatabase(databasePath)));
  resolveMemoryStructureProposal(f.repository, { agentId: f.agentId, proposalId: attachment.id, action: 'dismiss' });
  assert.equal(f.repository.getMemory(episode.id).content, episode.content);
  assert.deepEqual(material().memoryIds, ['closed', 'old']);
  assert.deepEqual(f.repository.listEpisodeMembers({ agentId: f.agentId, episodeId: episode.id }).map(memory => memory.id).sort(), ['closed', 'old']);
});

for (const changed of ['edit', 'delete', 'source']) test(`episode append stays linkOnly with zero summary calls after member ${changed}`, async t => {
  const f = fixture(t), episode = seedVisitEpisode(f);
  if (changed === 'edit') f.repository.editMemoryManually({ agentId: f.agentId, memoryId: 'old', patch: { content: 'Lin planned a morning visit.' } });
  if (changed === 'delete') f.repository.setMemoryDeleted({ agentId: f.agentId, memoryId: 'old' });
  if (changed === 'source') f.repository.upsertSource({ agentId: f.agentId, sourceKind: 'conversation', externalId: 'evidence',
    content: 'Correction: Lin cancelled the planned visit because the museum was closed.' });
  const attachment = await addToVisit(f, episode.id, 'cancelled');
  assert.equal(attachment.metadata.linkOnly, true);
  assert.equal(f.repository.getMemory(episode.id).content, episode.content);
  assert.deepEqual(f.repository.listMaintenanceTasks(f.agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] }), []);
});

test('a topic summary receives the stored plan date and sourceDate on its members', async t => {
  const f = fixture(t);
  const topic = f.repository.upsertTopic({ agentId: f.agentId, title: 'Museum visits', content: 'Lin’s museum visits.' });
  for (const id of ['old', 'closed']) f.repository.linkMemoryToTopic({ agentId: f.agentId, topicId: topic.id, memoryId: id });
  const source = f.repository.upsertSource({ agentId: f.agentId, sourceKind: 'conversation', externalId: 'invite',
    occurredAt: '2026-09-05T16:23:00Z', speaker: 'Lin', content: 'Would you like to join our museum visit next Sunday?' });
  f.repository.upsertMemory({ id: 'invite', agentId: f.agentId, kind: 'event', layer: 'episodic', title: 'Museum visit',
    content: 'Lin and Mira agreed to visit the museum next Sunday.', eventDate: '2026-09-13', temporalState: 'planned',
    knownAt: '2026-09-07T01:00:00Z',
    metadata: { eventTimeSourceId: source.id } });
  f.repository.linkSource('invite', source.id);
  const summary = await generateStructureSummary({ ...f, memoryId: topic.id, extraMemberIds: ['invite'], generator: async request => {
    const input = JSON.parse(request.modelInput ?? request.input);
    assert.equal(input.previousSummary, undefined);
    assert.equal(input.newMembers, undefined);
    const [invite] = input.members.filter(member => member.eventDate === '2026-09-13');
    assert.equal(invite.temporalState, 'planned');
    assert.equal(invite.sourceDate, '2026-09-06');
    assert.equal(invite.source, undefined);
    return { output: { title: 'Museum visits', content: 'Lin and Mira’s museum outings.' } };
  } });
  assert.equal(summary.content, 'Lin and Mira’s museum outings.');
  assert.equal(f.repository.getMemory('invite').metadata.eventTimeSourceId, source.id);
});

test('topic summaries receive the original report dates alongside member event weeks', async t => {
  const f = fixture(t), { repository, agentId } = f;
  const cocoWeek = { startDate: '2023-07-24', endDate: '2023-07-30', precision: 'week' };
  const shadowWeek = { startDate: '2023-07-31', endDate: '2023-08-06', precision: 'week' };
  const report = (id, occurredAt, content) => repository.upsertSource({ agentId, sourceKind: 'conversation',
    externalId: id, occurredAt, content });
  const coco = report('coco-report', '2023-08-10T16:10:00Z', 'I got a puppy named Coco two weeks ago.');
  const shadow = report('shadow-report', '2023-08-13T07:14:00Z', 'I adopted Shadow from a shelter last week.');
  for (const [id, content, source, range] of [
    ['coco', 'Lin got Coco two weeks before the message.', coco, cocoWeek],
    ['shadow', 'Lin adopted Shadow the week before the message.', shadow, shadowWeek],
  ]) {
    repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic', title: id, content,
      metadata: { eventTimeRange: range, ...(id === 'coco' && { eventTimeSourceId: source.id }) } });
    repository.linkSource(id, source.id);
  }
  repository.linkSource('coco', shadow.id);
  repository.upsertMemory({ id: 'puppy-state', agentId, kind: 'fact', layer: 'semantic',
    content: 'Lin named the shelter puppy Shadow.', eventDate: '2023-08-13' });
  const memberIds = ['coco', 'shadow', 'puppy-state'];
  const bounds = deriveEpisodeBoundary(memberIds.map(id => repository.getMemory(id)), repository.timeZone);
  assert.deepEqual(bounds, { eventDate: null, eventStart: '2023-07-24', eventEnd: '2023-08-13' });
  const proposal = proposeMemoryStructure(repository, { ...creation(memberIds, 'Puppy adoptions'), ...bounds,
    agentId, content: 'Lin adopted two puppies.', fixedScope: true });
  const episode = repository.getMemory(proposal.result_memory_id);
  assert.deepEqual([episode.event_date, episode.event_start, episode.event_end], [null, '2023-07-24', '2023-08-13']);
  const topic = repository.upsertTopic({ agentId, title: 'Puppies', content: 'Lin’s puppy adoptions.' });
  for (const id of memberIds) repository.linkMemoryToTopic({ agentId, topicId: topic.id, memoryId: id });

  await generateStructureSummary({ ...f, memoryId: topic.id, generator: async request => {
    const { members } = JSON.parse(request.modelInput ?? request.input);
    const byTitle = new Map(members.map(member => [member.title, member]));
    assert.deepEqual(byTitle.get('coco').eventTimeRange, cocoWeek);
    assert.equal(byTitle.get('coco').sourceDate, '2023-08-11');
    assert.deepEqual(byTitle.get('shadow').eventTimeRange, shadowWeek);
    assert.equal(byTitle.get('shadow').sourceDate, '2023-08-13');
    assert.equal(members.find(member => member.eventDate === '2023-08-13').sourceDate, undefined);
    return { output: { title: 'Puppies', content: 'Lin’s puppy adoptions and pet care.' } };
  } });
});

test('typed fixed-scope episodes attach members with zero summary calls and stay stable across person fact changes', async t => {
  const f = fixture(t), { repository, agentId } = f;
  const user = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'lin', displayName: '用户' }).entity;
  const assistant = repository.ensureActorEntity({ agentId, actorRole: 'agent', actorKey: 'owner', displayName: '助手' }).entity;
  const text = (person, suffix) => ({ text: '人物' + suffix, personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: person.id }] });
  for (const [id, person, suffix] of [['old', user, '订了票。'], ['closed', user, '发现闭馆。'],
    ['cancelled', assistant, '帮忙取消了订单。'], ['refund', user, '收到退款。']]) {
    repository.editMemoryManually({ agentId, memoryId: id, patch: { content: text(person, suffix) } });
  }
  const proposal = proposeMemoryStructure(repository, { ...creation(['old', 'closed'], '参观'), agentId,
    content: text(user, '计划参观博物馆的相关事项。'), fixedScope: true });
  const episode = repository.getMemory(proposal.result_memory_id);
  for (const member of ['cancelled', 'refund']) {
    const attached = await addToVisit(f, episode.id, member);
    assert.ok(attached);
    assert.equal(attached.metadata.linkOnly, true);
  }
  const current = repository.getMemory(episode.id);
  assert.equal(current.content, episode.content);
  assert.deepEqual(repository.listMemoryPersonSpans(episode.id).content.map(span => span.entity_id), [user.id]);
  assert.deepEqual(readStructureSummaryMaterial(repository, current).memoryIds, ['closed', 'old']);
  assert.deepEqual(repository.listEpisodeMembers({ agentId, episodeId: episode.id }).map(m => m.id).sort(), ['cancelled', 'closed', 'old', 'refund']);

  const assertUnchanged = async () => {
    assert.equal(structureSummaryNeedsRefresh(repository, agentId, episode.id), false);
    const pending = repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] });
    assert.ok(!pending.some(task => task.payload.memoryIds.includes(episode.id)));
    await runSemanticTaskMaintenance({ repository, agentId,
      structureGenerator: async () => { throw new Error('Unexpected summary generation.'); } });
    assert.deepEqual(repository.getMemory(episode.id), current);
  };
  const report = (id, stateFamily, content, draft) => {
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content });
    repository.upsertMemory({ id, agentId, kind: stateFamily === 'relationship' ? 'relationship' : 'fact',
      layer: stateFamily === 'relationship' ? 'relational' : 'semantic', content, stateFamily,
      representationLayer: 'reported', subjectRole: 'user', subjectKey: 'lin', temporalState: 'current',
      metadata: { reportedStateDraft: draft } });
    repository.linkSource(id, source.id, 'reported_state_create', { authority: 'subject_firsthand' });
  };
  report('visit-host-name', 'identity', '我叫许弦。', { identityClaim: { identityField: 'name', valueText: '许弦' } });
  assert.ok(listPersonFacts(repository, agentId, { name: '许弦' }).some(fact => fact.holder_entity_id === user.id));
  await assertUnchanged();
  report('visit-host-relation', 'relationship', '我和助手是搭档。', {
    holderEntityId: user.id, counterpart: { role: 'agent', key: 'owner', entityId: assistant.id },
    relationshipView: { relationType: 'other', expressedDirection: 'holder_to_counterpart', polarity: 'affirmed' },
  });
  assert.ok(listPersonFacts(repository, agentId, { entityIds: [user.id] }).some(fact => fact.counterpart_entity_id === assistant.id));
  await assertUnchanged();
  for (const memoryId of ['visit-host-name', 'visit-host-relation']) repository.setMemoryDeleted({ agentId, memoryId });
  assert.deepEqual(listPersonFacts(repository, agentId, { entityIds: [user.id, assistant.id] }), []);
  await assertUnchanged();
});

test('organization caps persisted and planned targets together and reserves the strongest existing candidates', t => {
  const { repository, agentId } = fixture(t);
  const addTopic = (title, content, memberIds = ['old', 'closed']) => proposeMemoryStructure(repository,
    { ...creation(memberIds, title), kind: 'topic', agentId, content }).result_memory_id;
  const duplicates = ['重复主题 A', '重复主题 Ａ'].map(title => addTopic(title, '同一稳定范围', ['closed', 'refund']));
  assert.equal(new Set(duplicates).size, 2);
  for (let i = 0; i < 14; i++) addTopic('邻近主题 ' + i, '主题范围 ' + i);
  const strongest = addTopic('最直接的主题', '本次参观的资料', ['old', 'refund']);
  const episode = seedVisitEpisode({ repository, agentId });
  const structurePlans = Array.from({ length: 4 }, (_, i) => ({ ...creation(['closed', 'refund'], '待写主题 ' + i),
    id: 'plan-' + i, kind: 'topic', summary: { title: '待写主题 ' + i, content: '主题范围' },
    inputVersion: readOrganizationInput(repository, agentId, ['closed', 'refund']) }));
  const generator = () => { throw new Error('Planning does not call the generator.'); };
  const packet = prepareOrganizationPart(newOrganizationPart('cap', ['refund']), {
    repository, agentId, structurePlans, includeContinuity: false, budget: organizationBudget(generator),
    selectionPolicy: { maximumCandidates: null },
  });
  assert.ok(!packet.budgetOverflow);
  const { candidateContainers } = JSON.parse(packet.request.input);
  assert.equal(candidateContainers.length, 10);
  assert.ok(candidateContainers.some(row => row.id === strongest));
  assert.ok(candidateContainers.some(row => row.id === episode.id));
  assert.ok(candidateContainers.some(row => row.planned));
  assert.equal(candidateContainers.filter(row => duplicates.includes(row.id)).length, 1);
});

test('organization preserves equal titles with different topic contents and separate times on the same day', t => {
  const day = '2026-10-20';
  const { repository, agentId } = fixture(t, ':memory:', { eventFieldsById: {
    old: { eventDate: day, eventStart: day + 'T00:00:00Z' }, closed: { eventDate: day, eventStart: day + 'T01:00:00Z' },
    cancelled: { eventDate: day, eventStart: day + 'T08:00:00Z' }, refund: { eventDate: day, eventStart: day + 'T09:00:00Z' },
  } });
  repository.upsertEdge({ agentId, fromMemoryId: 'refund', toMemoryId: 'closed', relation: 'associated_with', weight: 1 });
  const topics = ['美术馆展览的参观时间及拼车约定。', '社区志愿活动的交通和场地。'].map(content =>
    proposeMemoryStructure(repository, { ...creation(['closed', 'refund'], '活动安排'), kind: 'topic', agentId, content }).result_memory_id);
  const episodes = [['old', 'closed'], ['cancelled', 'refund']].map((memberIds, index) =>
    proposeMemoryStructure(repository, { ...creation(memberIds, '工作室签到'), agentId, content: '工作室进门签到。',
      eventDate: day, eventStart: day + (index ? 'T08:00:00Z' : 'T00:00:00Z'),
      eventEnd: day + (index ? 'T09:00:00Z' : 'T01:00:00Z') }).result_memory_id);
  const packet = prepareOrganizationPart(newOrganizationPart('separate-scopes', ['refund']), {
    repository, agentId, includeContinuity: false, budget: organizationBudget(() => {}),
    selectionPolicy: { maximumCandidates: null },
  });
  const { candidateContainers } = JSON.parse(packet.request.input);
  assert.deepEqual(new Set(candidateContainers.filter(row => topics.includes(row.id)).map(row => row.id)), new Set(topics));
  const retainedEpisodes = candidateContainers.filter(row => episodes.includes(row.id));
  assert.deepEqual(new Set(retainedEpisodes.map(row => row.id)), new Set(episodes));
  assert.equal(new Set(retainedEpisodes.map(row => row.eventStart)).size, 2);
  assert.ok(retainedEpisodes.every(row => row.eventDate === day));
});

test('a complete summary can exceed the default target and still update its container', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'owner';
  const content = '看完了展览。' + '甲'.repeat(24_000) + '末尾还记着展览延长了开放时间。';
  const topic = repository.upsertTopic({ agentId, title: '展览', content: '这次看展的概要。' });
  repository.upsertMemory({ id: 'visit', agentId, kind: 'event', layer: 'episodic', content });
  repository.linkMemoryToTopic({ agentId, topicId: topic.id, memoryId: 'visit' });
  const summary = '参观了临时延长开放时间的展览。';
  let calls = 0;
  const result = await refreshStructureSummary({ repository, agentId, memoryId: topic.id, generator: async request => {
    calls++;
    assert.match(request.input, /末尾还记着展览延长了开放时间/u);
    assert.equal(request.maxOutputTokens, undefined);
    const total = measureModelInputTokens(request) + MODEL_TOKEN_BUDGETS.request.templateTokens + 384;
    assert.ok(total > 24_000, String(total));
    assert.deepEqual(request.budgetDiagnostics, { estimatedRequestTokens: total, targetRequestTokens: 24_000 });
    return { output: { title: topic.title, content: summary } };
  } });
  assert.equal(result.status, 'completed');
  assert.equal(calls, 1);
  assert.equal(repository.getMemory(topic.id).content, summary);
});

test('a topic summary reserves its template inside the declared context window', async t => {
  const f = fixture(t);
  const topic = f.repository.upsertTopic({ agentId: f.agentId, title: 'Museum visits', content: 'Lin’s museum visits.' });
  for (const id of ['old', 'closed']) f.repository.linkMemoryToTopic({ agentId: f.agentId, topicId: topic.id, memoryId: id });
  const contextTokenLimit = 4_000;
  const generator = summaryJsonReply({ title: topic.title, content: topic.content }, { checkPayload(payload) {
    const inputTokens = payload.messages.reduce((sum, { role, content }) => sum + countModelTokens(role) + countModelTokens(content),
      0);
    assert.ok(payload.max_tokens > 0);
    assert.equal(inputTokens + 512 + payload.max_tokens, contextTokenLimit);
  } });
  generator.contextTokenLimit = contextTokenLimit;
  const result = await refreshStructureSummary({ ...f, memoryId: topic.id, generator });
  assert.equal(result.status, 'completed');
});

test('withdrawing an older fixed-scope episode addition retains later members without summary refresh', async t => {
  const f = fixture(t), episode = seedVisitEpisode(f);
  const before = await addToVisit(f, episode.id, 'cancelled');
  await addToVisit(f, episode.id, 'refund');
  resolveMemoryStructureProposal(f.repository, { agentId: f.agentId, proposalId: before.id, action: 'dismiss' });
  assert.deepEqual(f.repository.listEpisodeMembers({ agentId: f.agentId, episodeId: episode.id }).map(m => m.id).sort(), ['closed', 'old', 'refund']);
  assert.equal(f.repository.getMemory(episode.id).content, episode.content);
  assert.deepEqual(f.repository.listMaintenanceTasks(f.agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] }), []);
  const skipped = await refreshStructureSummary({ ...f, memoryId: episode.id,
    generator: async () => { assert.fail('Episode summary refresh must be skipped.'); } });
  assert.deepEqual(skipped, { status: 'skipped', reason: 'episode-fixed-scope', warnings: [] });
});

test('structure summary requests pass through expectedDate and expectedTimeRange on topic members and omit absent or unknown-time fields', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'summary-expected-agent';
  const topic = repository.upsertTopic({ agentId, title: '快递进度', content: '下单与预计到达记录。' });
  const seed = (id, title, metadata) => {
    const memory = repository.upsertMemory({
      id, agentId, kind: 'event', layer: 'episodic', title, content: title,
      eventDate: '2026-09-05', knownAt: '2026-09-05T08:00:00.000Z', metadata,
    });
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content: title, occurredAt: '2026-09-05T08:00:00.000Z' });
    repository.linkSource(memory.id, source.id);
    repository.linkMemoryToTopic({ agentId, topicId: topic.id, memoryId: memory.id });
    return memory;
  };
  seed('sum-point', '下单咖啡机', { expectedDate: '2026-09-07' });
  seed('sum-range', '定制书架', { expectedTimeRange: { startDate: '2026-09-10', endDate: '2026-09-12', precision: 'range' } });
  seed('sum-plain', '普通事件', {});
  seed('sum-unknown', '未知时间事件', { expectedDate: '2026-09-07', sourceTimeKnown: false });

  let captured;
  await generateStructureSummary({
    repository, agentId, memoryId: topic.id,
    generator: async request => {
      captured = JSON.parse(request.input);
      return { output: { title: '快递进度', content: '网购下单与物流范围。' } };
    },
  });
  const byTitle = new Map(captured.members.map(member => [member.title, member]));
  assert.equal(byTitle.get('下单咖啡机').expectedDate, '2026-09-07');
  assert.equal(Object.hasOwn(byTitle.get('下单咖啡机'), 'expectedTimeRange'), false);
  assert.deepEqual(byTitle.get('定制书架').expectedTimeRange, { startDate: '2026-09-10', endDate: '2026-09-12', precision: 'range' });
  assert.equal(Object.hasOwn(byTitle.get('普通事件'), 'expectedDate'), false);
  assert.equal(Object.hasOwn(byTitle.get('未知时间事件'), 'expectedDate'), false);
});

