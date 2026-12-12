import assert from 'node:assert/strict';
import test from 'node:test';
import { closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { ORGANIZATION_SCHEMA_NAME } from '../src/index.mjs';
import { withGenerationReferences } from '../src/generation-input.mjs';
import { newOrganizationPart, organizationBudget, prepareOrganizationPart } from '../src/organization-token-budget.mjs';

function createRepo(agentId = 'owner') {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'lin', displayName: 'Lin' });
  const addRecord = ({
    id, content, knownAt, kind = 'event', layer = 'episodic', temporalState = 'completed',
    subjectRole = 'user', subjectKey = 'lin', status = 'active',
  }) => {
    const source = repository.upsertSource({
      agentId, sourceKind: 'conversation', externalId: id, content, occurredAt: knownAt, knownAt,
    });
    repository.upsertMemory({
      id, agentId, kind, layer, temporalState, status, title: id, content,
      knownAt, ...(kind === 'event' ? { eventStart: knownAt } : {}),
      subjectRole, subjectKey,
    });
    repository.linkSource(id, source.id);
    return source;
  };
  return { repository, agentId, addRecord };
}

test('withGenerationReferences strips null dates, compacts shared/DST timestamps, slims candidateContainers with memoryDefaults, deduplicates modelScope, and strictly enforces selectionScope', () => {
  const baseSchema = { type: 'object', properties: { structure: { type: 'object' }, relations: { type: 'object' } } };
  const makeRequest = ({ timeZone = 'Asia/Shanghai', memories, candidateContainers = [], sourceRecords = [], retrospectiveContext, relationContext }) =>
    withGenerationReferences({
      schemaName: ORGANIZATION_SCHEMA_NAME,
      schema: baseSchema,
      combinedOutputs: ['structure', 'relations'],
      timeZone,
      input: JSON.stringify({ memories, candidateContainers, sourceRecords, retrospectiveContext, relationContext, tasks: ['structure', 'relations'] }),
    }, { historicalPrefix: Boolean(retrospectiveContext), sharedNewFirst: false });

  // 1) Shared UTC offset + null date stripping + container actorRoles removal + container memoryDefaults + standard modelScope omitted.
  const sharedReq = makeRequest({
    memories: [
      {
        id: 'hist-1', kind: 'event', layer: 'episodic', title: 'H1', content: 'Historical event.',
        subjectRole: 'user', subjectKey: 'lin', reality: 'real', worldId: 'primary', worldFrame: 'physical', temporalState: 'completed',
        eventDate: null, eventStart: '2026-09-01T05:14:51.000Z', eventEnd: null, knownAt: '2026-09-01T05:14:51.000Z',
        actorRoles: [{ role: 'participant', actorRole: 'other', actorKey: 'alice' }], sourceIds: ['src-1'],
      },
      {
        id: 'new-1', kind: 'event', layer: 'episodic', title: 'N1', content: 'New event 1.',
        subjectRole: 'user', subjectKey: 'lin', reality: 'real', worldId: 'primary', worldFrame: 'physical', temporalState: 'completed',
        eventDate: null, eventStart: '2026-09-02T05:14:51.250Z', eventEnd: null, knownAt: null, sourceTimeKnown: false,
        actorRoles: [], sourceIds: ['src-2'],
      },
      {
        id: 'new-2', kind: 'event', layer: 'episodic', title: 'N2', content: 'New event 2.',
        subjectRole: 'user', subjectKey: 'lin', reality: 'real', worldId: 'primary', worldFrame: 'physical', temporalState: 'completed',
        eventDate: '2026-09-03', eventStart: null, eventEnd: null, knownAt: '2026-09-03T06:00:00.000Z',
        actorRoles: [], sourceIds: ['src-2'],
      },
    ],
    candidateContainers: [
      {
        id: 'cont-1', kind: 'topic', layer: 'semantic', title: 'T1', content: 'Topic scope.',
        subjectRole: 'user', subjectKey: 'lin', reality: 'real', worldId: 'primary', worldFrame: 'physical', temporalState: 'completed',
        eventDate: null, eventStart: null, eventEnd: null, knownAt: '2026-09-01T05:14:51.000Z',
        actorRoles: [{ role: 'participant', actorRole: 'other', actorKey: 'alice' }, { role: 'participant', actorRole: 'other', actorKey: 'bob' }],
        memberIds: ['hist-1'], addableMemberIds: ['new-1', 'new-2'], memberCount: 1,
      },
    ],
    sourceRecords: [
      { id: 'src-1', sourceKind: 'input-event:conversation.turn', occurredAt: '2026-09-01T05:14:51.000Z', knownAt: '2026-09-01T05:14:51.000Z', content: 'Short history source.' },
      { id: 'src-2', sourceKind: 'conversation_turn', occurredAt: null, knownAt: null, sourceTimeKnown: false, content: 'Short new source.' },
    ],
    retrospectiveContext: { triggerMemoryIds: ['new-1', 'new-2'], historicalMemoryIds: ['hist-1'], includeTriggerPairs: true },
    relationContext: { anchorMemoryIds: ['new-1', 'new-2'], candidateMemoryIds: ['hist-1'], includeAnchorPairs: true },
  });

  const sharedWire = JSON.parse(sharedReq.modelInput);
  assert.equal(sharedWire.timeZone, 'Asia/Shanghai');
  assert.equal(sharedWire.utcOffset, '+08:00');
  assert.equal(sharedWire.historicalMaterial.memories[0].eventStart, '2026-09-01T13:14:51');
  assert.equal(sharedWire.memories[0].eventStart, '2026-09-02T13:14:51.250');
  assert.equal(sharedWire.memories[0].sourceTimeKnown, false);
  for (const field of ['eventDate', 'eventEnd', 'knownAt']) assert.ok(!Object.hasOwn(sharedWire.memories[0], field));
  assert.equal(sharedWire.memories[1].eventDate, '2026-09-03');
  assert.ok(!Object.hasOwn(sharedWire.memories[1], 'eventStart'));
  assert.equal(sharedWire.historicalMaterial.sourceRecords[0].occurredAt, '2026-09-01T13:14:51');
  assert.ok(!Object.hasOwn(sharedWire.historicalMaterial.sourceRecords[0], 'sourceKind'));
  assert.ok(!Object.hasOwn(sharedWire.sourceRecords[0], 'occurredAt'));
  assert.ok(!Object.hasOwn(sharedWire.sourceRecords[0], 'knownAt'));
  assert.equal(sharedWire.sourceRecords[0].sourceTimeKnown, false);

  // Container strips actorRoles and compresses shared defaults without changing memoryDefaults (layer stays 'episodic').
  assert.equal(sharedWire.memoryDefaults.layer, 'episodic');
  const [cont] = sharedWire.candidateContainers;
  assert.ok(!Object.hasOwn(cont, 'actorRoles'));
  assert.equal(cont.layer, 'semantic');
  for (const field of ['reality', 'worldId', 'worldFrame', 'subjectRole', 'subjectKey', 'temporalState', 'eventDate', 'eventStart', 'eventEnd']) {
    assert.ok(!Object.hasOwn(cont, field), `Container should omit default/null field ${field}.`);
  }
  assert.equal(cont.knownAt, '2026-09-01T13:14:51');

  // Standard partition omits selectionScope completely on the wire, yet decodeOutput still strictly enforces it.
  assert.equal(sharedWire.selectionScope, undefined);
  const histRef = sharedWire.historicalMaterial.memories[0].id;
  const new1Ref = sharedWire.memories[0].id;
  const decodedSwapped = sharedReq.decodeOutput({
    structure: {
      proposals: [
        { operation: 'create', kind: 'episode', title: 'Ok', firstMemberId: histRef, secondMemberId: new1Ref, confidence: 0.8 },
      ],
      creations: [{ kind: 'episode', title: 'Ok', firstMemberId: histRef, secondMemberId: new1Ref, confidence: 0.8 }],
      attachments: [],
    },
    relations: { proposals: [] },
  });
  assert.equal(decodedSwapped.structure.proposals[0].code, undefined);
  const decodedInvalid = sharedReq.decodeOutput({
    structure: {
      proposals: [
        { operation: 'create', kind: 'episode', title: 'Bad', firstMemberId: histRef, secondMemberId: histRef, confidence: 0.8 },
        { operation: 'attach', targetMemoryId: cont.id, memberIds: [histRef], confidence: 0.8 },
      ],
      creations: [{ kind: 'episode', title: 'Bad', firstMemberId: histRef, secondMemberId: histRef, confidence: 0.8 }],
      attachments: [{ targetMemoryId: cont.id, memberIds: [histRef], confidence: 0.8 }],
    },
    relations: { proposals: [{ relation: 'causes', fromMemoryId: histRef, toMemoryId: histRef, confidence: 0.8, rationale: 'Bad.' }] },
  });
  assert.equal(decodedInvalid.structure.proposals[0].code, 'MEMORY_ORGANIZATION_INVALID_SELECTION');
  assert.equal(decodedInvalid.structure.proposals[1].code, 'MEMORY_ORGANIZATION_INVALID_SELECTION');
  assert.equal(decodedInvalid.relations.proposals[0].code, 'MEMORY_ORGANIZATION_INVALID_SELECTION');

  // 2) DST mixed UTC offsets preserve per-record offsets while stripping .000, and mixed unrestricted/restricted containers keep { targetMemoryId } vs { targetMemoryId, memberIds }.
  const dstReq = makeRequest({
    timeZone: 'America/New_York',
    memories: [
      {
        id: 'hist-winter', kind: 'event', layer: 'episodic', title: 'Winter', content: 'Winter event.',
        subjectRole: 'user', subjectKey: 'lin', reality: 'real', worldId: 'primary', worldFrame: 'physical', temporalState: 'completed',
        eventStart: '2026-01-15T13:00:00.000Z', knownAt: '2026-01-15T13:00:00.000Z', sourceIds: ['s-w'],
      },
      {
        id: 'new-summer', kind: 'event', layer: 'episodic', title: 'Summer', content: 'Summer event.',
        subjectRole: 'user', subjectKey: 'lin', reality: 'real', worldId: 'primary', worldFrame: 'physical', temporalState: 'completed',
        eventStart: '2026-07-15T13:00:00.000Z', knownAt: '2026-07-15T13:00:00.000Z', sourceIds: ['s-s'],
      },
      {
        id: 'new-dream', kind: 'event', layer: 'episodic', title: 'Dream', content: 'Dream event.',
        subjectRole: 'user', subjectKey: 'lin', reality: 'imaginary', worldId: 'dream', worldFrame: 'fictional', temporalState: 'completed',
        eventStart: '2026-07-15T14:00:00.000Z', knownAt: '2026-07-15T14:00:00.000Z', sourceIds: ['s-s'],
      },
    ],
    candidateContainers: [
      {
        id: 'cont-all', kind: 'topic', layer: 'semantic', title: 'All', content: 'All.',
        subjectRole: 'user', subjectKey: 'lin', reality: 'real', worldId: 'primary', worldFrame: 'physical', temporalState: 'completed',
        memberIds: ['hist-winter'], addableMemberIds: ['new-summer', 'new-dream'], memberCount: 1,
      },
      {
        id: 'cont-real', kind: 'topic', layer: 'semantic', title: 'Real', content: 'Real only.',
        subjectRole: 'user', subjectKey: 'lin', reality: 'real', worldId: 'primary', worldFrame: 'physical', temporalState: 'completed',
        memberIds: ['hist-winter'], addableMemberIds: ['new-summer'], memberCount: 1,
      },
    ],
    sourceRecords: [
      { id: 's-w', sourceKind: 'conversation_turn', occurredAt: '2026-01-15T13:00:00.000Z', knownAt: '2026-01-15T13:00:00.000Z', content: 'Winter note.' },
      { id: 's-s', sourceKind: 'conversation_turn', occurredAt: '2026-07-15T13:00:00.000Z', knownAt: '2026-07-15T13:00:00.000Z', content: 'Summer note.' },
    ],
    retrospectiveContext: { triggerMemoryIds: ['new-summer', 'new-dream'], historicalMemoryIds: ['hist-winter'], includeTriggerPairs: true },
    relationContext: { anchorMemoryIds: ['new-summer', 'new-dream'], candidateMemoryIds: ['hist-winter'], includeAnchorPairs: false },
  });
  const dstWire = JSON.parse(dstReq.modelInput);
  assert.equal(dstWire.timeZone, 'America/New_York');
  assert.equal(dstWire.utcOffset, undefined);
  assert.equal(dstWire.historicalMaterial.memories[0].eventStart, '2026-01-15T08:00:00-05:00');
  assert.equal(dstWire.memories[0].eventStart, '2026-07-15T09:00:00-04:00');
  assert.equal(dstWire.selectionScope.creations, undefined);
  assert.equal(dstWire.selectionScope.relations.includeCurrentPairs, false);
  const cAll = dstWire.candidateContainers.find(c => c.title === 'All');
  const cReal = dstWire.candidateContainers.find(c => c.title === 'Real');
  const summerRef = dstWire.memories.find(m => m.title === 'Summer').id;
  assert.deepEqual(dstWire.selectionScope.attachments.targets, [
    { targetMemoryId: cAll.id },
    { targetMemoryId: cReal.id, memberIds: [summerRef] },
  ]);
});

test('planned organization preserves complete >160-char historical sourceRecords deduplicated with shared s-references and byte-identical history prefix across parts', async () => {
  const { repository, agentId, addRecord } = createRepo();
  const shortText = 'Lin picked up the ceramic bowls from the studio shelf.';
  const longHistoryOnly = '这是一封很长的历史书信正文，记录了许多日常琐事与背景细节。'.repeat(10);
  const longSharedLetter = '这是一封超过一百六十字符的历史长信，同时被新记忆直接引用作为共享证据。'.repeat(8);
  assert.ok(shortText.length <= 160);
  assert.ok(longHistoryOnly.length > 160);
  assert.ok(longSharedLetter.length > 160);

  const shortSrc = repository.upsertSource({
    agentId, sourceKind: 'input-event:conversation.turn', externalId: 'src-short',
    content: shortText, occurredAt: '2026-01-01T08:00:00.000Z', knownAt: '2026-01-01T08:00:00.000Z',
  });
  const longOnlySrc = repository.upsertSource({
    agentId, sourceKind: 'input-event:conversation.turn', externalId: 'src-long-only',
    content: longHistoryOnly, occurredAt: '2026-01-02T08:00:00.000Z', knownAt: '2026-01-02T08:00:00.000Z',
  });
  const longSharedSrc = repository.upsertSource({
    agentId, sourceKind: 'input-event:conversation.turn', externalId: 'src-long-shared',
    content: longSharedLetter, occurredAt: '2026-01-03T08:00:00.000Z', knownAt: '2026-01-03T08:00:00.000Z',
  });
  const seedWithSource = (id, content, knownAt, source) => {
    repository.upsertMemory({
      id, agentId, kind: 'event', layer: 'episodic', temporalState: 'completed',
      title: id, content, knownAt, eventStart: knownAt, subjectRole: 'user', subjectKey: 'lin',
    });
    repository.linkSource(id, source.id);
  };
  seedWithSource('hist-short', 'Picked up ceramic bowls.', '2026-01-01T08:00:00.000Z', shortSrc);
  seedWithSource('hist-long-only', 'Received long letter about family plans.', '2026-01-02T08:00:00.000Z', longOnlySrc);
  seedWithSource('hist-long-shared', 'Read shared letter about travel schedule.', '2026-01-03T08:00:00.000Z', longSharedSrc);

  addRecord({ id: 'new-p0', content: 'Lin sorted the studio bowls for shipping.', knownAt: '2026-02-01T08:00:00.000Z' });
  const newP1Src = addRecord({ id: 'new-p1', content: 'Lin followed up on the travel schedule from the shared letter.', knownAt: '2026-02-02T08:00:00.000Z' });
  repository.linkSource('new-p1', longSharedSrc.id);
  assert.ok(newP1Src);

  for (const h of ['hist-short', 'hist-long-only', 'hist-long-shared']) {
    repository.upsertEdge({ agentId, fromMemoryId: 'new-p0', toMemoryId: h, relation: 'associated_with', weight: 0.9, confidence: 1 });
    repository.upsertEdge({ agentId, fromMemoryId: 'new-p1', toMemoryId: h, relation: 'associated_with', weight: 0.9, confidence: 1 });
  }

  const budget = organizationBudget({ supportsCombinedConsolidation: true, supportsPlannedOrganization: true });
  const part0 = prepareOrganizationPart(newOrganizationPart('long-0', ['new-p0']), {
    repository, agentId, budget, excludedIds: ['new-p1'],
  });
  const part1 = prepareOrganizationPart(newOrganizationPart('long-1', ['new-p1']), {
    repository, agentId, budget, excludedIds: ['new-p0'],
    prefixHistoryIds: part0.historicalOrder, preferredMemoryDefaults: part0.historicalMemoryDefaults,
  });

  // Internal snapshot keeps all sourceRecords intact.
  const snap0SourceIds = new Set(part0.prepared.relations.snapshot.sourceRecords.map(source => source.id));
  assert.ok(snap0SourceIds.has(shortSrc.id));
  assert.ok(snap0SourceIds.has(longOnlySrc.id));
  assert.ok(snap0SourceIds.has(longSharedSrc.id));

  const wire0 = JSON.parse(part0.request.modelInput);
  const wire1 = JSON.parse(part1.request.modelInput);

  // historicalMaterial.sourceRecords preserves all three historical sources (>160 chars included) in both parts.
  const expectedHistoricalContents = [shortText, longHistoryOnly, longSharedLetter].sort();
  assert.deepEqual(wire0.historicalMaterial.sourceRecords.map(source => source.content).sort(), expectedHistoricalContents);
  assert.deepEqual(wire1.historicalMaterial.sourceRecords.map(source => source.content).sort(), expectedHistoricalContents);
  assert.ok(part0.request.modelInput.includes(longHistoryOnly));
  assert.ok(part1.request.modelInput.includes(longHistoryOnly));
  assert.ok(part0.request.modelInput.includes(longSharedLetter));
  assert.ok(part1.request.modelInput.includes(longSharedLetter));

  // Shared long source appears once in historicalMaterial.sourceRecords and is not duplicated in trailing sourceRecords.
  const sharedInHistory0 = wire0.historicalMaterial.sourceRecords.find(source => source.content === longSharedLetter);
  const sharedInHistory1 = wire1.historicalMaterial.sourceRecords.find(source => source.content === longSharedLetter);
  assert.ok(sharedInHistory0 && sharedInHistory1);
  assert.equal(sharedInHistory0.id, sharedInHistory1.id);
  assert.match(sharedInHistory1.id, /^s[1-9][0-9]*$/u);
  assert.ok(!Object.hasOwn(sharedInHistory1, 'sourceKind'));
  assert.equal(wire1.sourceRecords.some(source => source.content === longSharedLetter), false);

  // Every memory sourceId uses short s-references, zero raw UUID leakage.
  for (const rawId of [shortSrc.id, longOnlySrc.id, longSharedSrc.id]) {
    assert.ok(!part0.request.modelInput.includes(rawId), `Raw source ID ${rawId} must not leak into part 0 wire.`);
    assert.ok(!part1.request.modelInput.includes(rawId), `Raw source ID ${rawId} must not leak into part 1 wire.`);
  }
  const histSharedRow0 = wire0.historicalMaterial.memories.find(memory => memory.title === 'hist-long-shared');
  const histSharedRow1 = wire1.historicalMaterial.memories.find(memory => memory.title === 'hist-long-shared');
  const newP1Row = wire1.memories.find(memory => memory.title === 'new-p1');
  assert.deepEqual(histSharedRow0.sourceIds, histSharedRow1.sourceIds);
  assert.ok(newP1Row.sourceIds.includes(sharedInHistory1.id));
  assert.deepEqual(histSharedRow1.sourceIds, [sharedInHistory1.id]);

  // historicalMaterial prefix is byte-identical between part 0 and part 1.
  assert.deepEqual(wire0.historicalMaterial, wire1.historicalMaterial);
  const historyPrefix = '{"historicalMaterial":' + JSON.stringify(wire0.historicalMaterial);
  assert.ok(part0.request.modelInput.startsWith(historyPrefix));
  assert.ok(part1.request.modelInput.startsWith(historyPrefix));
});
