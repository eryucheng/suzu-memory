import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { validateMemoryTaskOutput } from '@suzu-memory/service';
import { modelOutputContract } from '../../../test/support/model-output-fields.mjs';
import {
  LONG_TERM_EXTRACTION_SCHEMA,
  LONG_TERM_EXTRACTION_REPAIR_SCHEMA,
  extractionRepairModelSchema,
  buildLongTermExtractionRequest,
  decodeLongTermExtractionOutput,
  readExtractionRepairResponse,
  decodeExtractionRepairOutput,
  parseExtractionRepairResultEnvelope,
  parseGeneratedExtractionRepair,
  parseGeneratedLongTermExtraction,
  normalizeGeneratedLongTermExtraction,
  archiveLongTermEvidence,
} from '../src/index.mjs';

test('initial and repair model contracts mark actors, reality, evidenceMode, and time optional with defaults while app schemas stay required', async () => {
  for (const [language, text] of [['zh', '今天去了公园。'], ['en', 'I went to the park today.']]) {
    const { request } = buildLongTermExtractionRequest({
      messages: [{ id: '1', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T08:00:00Z', text }],
    });
    const repairDraftsRequest = {
      schemaName: 'long-term-memory-extraction-repair-v5',
      schema: extractionRepairModelSchema('drafts', language),
      modelSchema: extractionRepairModelSchema('drafts', language),
    };
    const repairMixedRequest = {
      schemaName: 'long-term-memory-extraction-repair-v5',
      schema: extractionRepairModelSchema('mixed', language),
      modelSchema: extractionRepairModelSchema('mixed', language),
    };
    for (const req of [request, repairDraftsRequest, repairMixedRequest]) {
      let contract = '';
      const generate = createOpenAiCompatibleStructuredGenerator({
        connection: { baseUrl: 'https://fixture.test', apiKey: 'fixture', model: 'fixture' },
        fetchImpl: async (_url, { body }) => {
          contract = modelOutputContract(JSON.parse(body));
          return Response.json({ choices: [{ message: { content: req === request ? '{"memories":[]}' : '{"results":[]}' } }] });
        },
      });
      await generate(req);
      assert.equal(contract.match(/^\s*actors\?: /gmu).length, 1);
      assert.equal(contract.match(/^\s*reality\?: /gmu).length, 1);
      assert.equal(contract.match(/^\s*evidenceMode\?: "explicit" \| "observed" \| "inferred"/gmu).length, 1);
      assert.equal(contract.match(/^\s*time\?: /gmu).length, 1);
      const memorySchema = req === request
        ? req.modelSchema.properties.memories.items
        : req.modelSchema.properties.results.items.anyOf.find(branch => branch.properties?.memories).properties.memories.items;
      for (const optionalField of ['actors', 'reality', 'evidenceMode', 'time']) {
        assert.ok(!memorySchema.required.includes(optionalField), `${optionalField} should be optional in modelSchema (${language})`);
        assert.ok(memorySchema.properties[optionalField].description, `${optionalField} should document its default (${language})`);
      }
      assert.match(memorySchema.properties.evidenceMode.description, /explicit/u);
      if (language === 'en') assert.doesNotMatch(contract, /\p{Script=Han}/u);
    }
  }
  const repairItems = LONG_TERM_EXTRACTION_REPAIR_SCHEMA.properties.results.items.anyOf
    .find(branch => branch.properties?.memories).properties.memories.items;
  for (const field of ['actors', 'reality', 'evidenceMode', 'time']) {
    assert.ok(LONG_TERM_EXTRACTION_SCHEMA.properties.memories.items.required.includes(field));
    assert.ok(repairItems.required.includes(field));
  }
});

test('omitted reality, actors, evidenceMode, and time decode to defaults and archive losslessly while explicit values stay intact', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-optional-defaults-'));
  const database = openMemoryDatabase(path.join(root, 'memory.db'));
  const repository = new MemoryRepository(database);
  t.after(() => { database.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const agentId = 'suzu';
  const identity = { agentId, companionId: agentId, companionName: '苏竹', primaryUserId: 'lin', primaryUserName: 'Lin' };
  const { request, built } = buildLongTermExtractionRequest({
    repository,
    identity,
    messages: [
      { id: 'm-default', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T09:00:00Z', text: '今天在湖边散步了。' },
      { id: 'm-explicit', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T09:05:00Z', text: '如果明天我和苏竹去爬山，就早点出发。' },
      { id: 'm-reflection', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T09:10:00Z', text: '我觉得早起很有用。' },
    ],
  });

  const minimalDraft = {
    category: 'event',
    subject: { ref: 'P2' },
    evidence: ['M0001'],
    title: '湖边散步',
    content: '⟦P2⟧在湖边散步。',
    temporalState: 'completed',
    confidence: 0.9,
    importance: 0.5,
  };
  const nullDraft = { ...minimalDraft, reality: null, actors: null, evidenceMode: null, time: null };
  const undefinedDraft = { ...minimalDraft, reality: undefined, actors: undefined, evidenceMode: undefined, time: undefined };
  const explicitDraft = {
    category: 'plan',
    subject: { ref: 'P2' },
    evidence: ['M0002'],
    title: '假设明天爬山',
    content: '如果明天⟦P2⟧和⟦P1⟧去爬山，就早点出发。',
    actors: [{ role: 'participant', person: { ref: 'P1' } }],
    reality: 'hypothetical',
    evidenceMode: 'inferred',
    temporalState: 'planned',
    time: { ref: 'M0002', offset: '1day' },
    confidence: 0.85,
    importance: 0.6,
  };
  const observedDraft = {
    ...minimalDraft,
    title: '观察到湖边散步',
    evidenceMode: 'observed',
  };
  const targetedReflectionDraft = {
    category: 'reflection',
    target: { world: '早起' },
    subject: { ref: 'P2' },
    evidence: ['M0003'],
    title: '早起有用',
    content: '⟦P2⟧觉得早起很有用。',
    temporalState: 'current',
    confidence: 0.88,
    importance: 0.6,
  };

  for (const variant of [minimalDraft, nullDraft, undefinedDraft]) {
    const decoded = decodeLongTermExtractionOutput({ memories: [variant] }, built).memories[0];
    assert.equal(decoded.evidenceMode, 'explicit');
    const validated = validateMemoryTaskOutput(request, { memories: [variant] }).memories[0];
    assert.equal(validated.reality, 'real');
    assert.deepEqual(validated.actors, []);
    assert.equal(validated.evidenceMode, 'explicit');
    assert.equal(validated.time, null);
    assert.equal(Object.hasOwn(validated, 'time'), true);
  }

  const decodedExplicit = validateMemoryTaskOutput(request, { memories: [explicitDraft] }).memories[0];
  assert.equal(decodedExplicit.reality, 'hypothetical');
  assert.equal(decodedExplicit.evidenceMode, 'inferred');
  assert.deepEqual(decodedExplicit.actors, [{ role: 'participant', person: { ref: 'P1' }, confidence: 0.85 }]);
  assert.deepEqual(decodedExplicit.time, { date: '2026-08-05', sourceRef: 'M0002' });
  assert.equal(validateMemoryTaskOutput(request, { memories: [observedDraft] }).memories[0].evidenceMode, 'observed');

  const { evidence: _evidence, ...repairMemory } = minimalDraft;
  for (const repairVariant of [repairMemory, { ...repairMemory, evidenceMode: null }]) {
    const repairWire = {
      results: [{ candidateIndex: 0, status: 'repaired', memories: [{ ...repairVariant, sourceRefs: ['M0001'] }] }],
    };
    const decodedRepair = decodeExtractionRepairOutput(repairWire, built);
    assert.equal(decodedRepair.results[0].memories[0].reality, 'real');
    assert.deepEqual(decodedRepair.results[0].memories[0].actors, []);
    assert.equal(decodedRepair.results[0].memories[0].evidenceMode, 'explicit');
    assert.equal(decodedRepair.results[0].memories[0].time, null);
    const parsedRepair = parseGeneratedExtractionRepair(repairWire, built);
    assert.equal(parsedRepair.results[0].memories[0].reality, 'real');
    assert.deepEqual(parsedRepair.results[0].memories[0].actors, []);
    assert.equal(parsedRepair.results[0].memories[0].evidenceMode, 'explicit');
    assert.equal(parsedRepair.results[0].memories[0].time, null);
  }

  assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ ...minimalDraft, actors: 'bad' }] }, built), /actors/u);
  assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ ...minimalDraft, reality: 'bogus' }] }, built), /reality/u);
  for (const invalidMode of ['', 'bogus', 'manual', 123]) {
    assert.throws(
      () => parseGeneratedLongTermExtraction({ memories: [{ ...minimalDraft, evidenceMode: invalidMode }] }, built),
      /evidenceMode/u,
    );
    assert.equal(validateMemoryTaskOutput(request, { memories: [{ ...minimalDraft, evidenceMode: invalidMode }] }).memories.length, 1);
  }

  const { memories } = normalizeGeneratedLongTermExtraction(
    { memories: [minimalDraft, explicitDraft, observedDraft, targetedReflectionDraft] },
    built,
  );
  assert.equal(memories[0].reality, 'real');
  assert.equal(memories[0].evidenceMode, 'explicit');
  assert.deepEqual(memories[0].actorRoles, []);
  assert.equal(memories[0].eventDate, '');
  assert.equal(memories[1].reality, 'hypothetical');
  assert.equal(memories[1].evidenceMode, 'inferred');
  assert.equal(memories[1].actorRoles.length, 1);
  assert.equal(memories[1].actorRoles[0].role, 'participant');
  assert.equal(memories[1].eventDate, '2026-08-05');
  assert.equal(memories[2].evidenceMode, 'observed');
  assert.equal(memories[3].kind, 'reflection');
  assert.equal(memories[3].stateFamily, 'not_applicable');
  assert.equal(memories[3].stateTarget.objectName, '早起');
  assert.equal(memories[3].evidenceMode, 'explicit');

  const archived = archiveLongTermEvidence({
    repository,
    agentId,
    identity,
    batchId: 'optional-defaults-roundtrip',
    messages: built.messages,
    generatedMemories: memories,
  });
  assert.equal(archived.memoriesStored, 3);
  assert.equal(archived.stateAnalysisRequestsQueued, 1);
  const storedReflection = repository.getMemory(archived.candidateResults[3].memoryId);
  assert.equal(storedReflection.kind, 'reflection');
  assert.equal(storedReflection.metadata.reflectionTarget.objectName, '早起');
  const storedEvent = repository.getMemory(archived.candidateResults[0].memoryId);
  assert.equal(storedEvent.reality, 'real');
  assert.equal(storedEvent.evidence_mode, 'explicit');
  assert.equal(storedEvent.event_date, null);
  assert.equal(storedEvent.event_start, null);
  assert.equal(storedEvent.event_end, null);
  const storedObserved = repository.getMemory(archived.candidateResults[2].memoryId);
  assert.equal(storedObserved.evidence_mode, 'observed');
  const { roles } = repository.getMemoryDetail(agentId, storedEvent.id);
  assert.deepEqual(roles.map(role => role.role), ['subject']);
});

test('repair-v5 tolerates top-level type:json_object echo and hoists nested results[i].entities while keeping strict checks', () => {
  const { built } = buildLongTermExtractionRequest({
    messages: [
      { id: 'm1', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T09:00:00Z', text: '楼下扫地阿姨和林聊起了面馆老板。' },
    ],
  });
  const e1 = { ref: 'E1', kind: 'person', name: '扫地阿姨', aliases: [], evidence: { sourceRef: 'M0001', quote: '扫地阿姨' } };
  const e2 = { ref: 'E2', kind: 'person', name: '面馆老板', aliases: [], evidence: { sourceRef: 'M0001', quote: '面馆老板' } };
  const memoryFor = ref => ({
    category: 'event', title: '聊天', content: '聊天内容。',
    subject: { ref }, evidenceMode: 'explicit', temporalState: 'completed',
    confidence: 0.9, importance: 0.5, sourceRefs: ['M0001'],
  });

  // 1) Top-level type:json_object + nested results[i].entities merged and deduplicated against top-level entities.
  const combinedWire = {
    type: 'json_object',
    entities: [{ ...e1, description: '小区保洁' }],
    results: [
      { candidateIndex: 0, status: 'repaired', entities: [e1, e2], memories: [memoryFor('E1'), memoryFor('E2')] },
    ],
  };
  const parsed = parseGeneratedExtractionRepair(combinedWire, built);
  assert.deepEqual(parsed.entities, [e1, e2]);
  assert.equal(parsed.results.length, 1);
  assert.equal(Object.hasOwn(parsed.results[0], 'entities'), false);
  assert.equal(parsed.results[0].memories.length, 2);

  // 2) Truncated raw string with echoed type:json_object recovers cleanly through readExtractionRepairResponse.
  const truncatedRaw = `{"type":"json_object","results":[{"candidateIndex":0,"status":"repaired","entities":[${JSON.stringify(e1)}],"memories":[${JSON.stringify(memoryFor('E1'))}]},{"candidateIndex":1`;
  const recovered = readExtractionRepairResponse(truncatedRaw);
  assert.equal(Object.hasOwn(recovered, 'type'), false);
  assert.deepEqual(recovered.entities, [e1]);
  assert.equal(recovered.results.length, 1);
  assert.equal(Object.hasOwn(recovered.results[0], 'entities'), false);

  // 3) Direct parseExtractionRepairResultEnvelope accepts optional entities array on repaired memory result, rejects non-array / wrong status.
  assert.equal(parseExtractionRepairResultEnvelope({ candidateIndex: 0, status: 'repaired', entities: [e1], memories: [memoryFor('E1')] }).candidateIndex, 0);
  assert.throws(() => parseExtractionRepairResultEnvelope({ candidateIndex: 0, status: 'repaired', entities: 'bad', memories: [memoryFor('E1')] }), /entities/u);
  assert.throws(() => parseExtractionRepairResultEnvelope({ candidateIndex: 0, status: 'rejected', entities: [e1], reason: 'nope' }), /fields do not match/u);
  assert.throws(() => parseExtractionRepairResultEnvelope({ candidateIndex: 0, status: 'repaired', entities: [e1], sourceRefs: ['M0001'] }), /fields do not match/u);

  // 4) Non-json_object top-level type or conflicting nested entity ref must still throw.
  assert.throws(() => readExtractionRepairResponse({ type: 'other', results: [] }), /results array/u);
  assert.throws(() => parseGeneratedExtractionRepair({
    entities: [e1],
    results: [{ candidateIndex: 0, status: 'repaired', entities: [{ ...e2, ref: 'E1' }], memories: [memoryFor('E1')] }],
  }, built), /entities\[1\]/u);

  // 5) Harmless companion fields on repair-v5 envelopes normalize cleanly while conflicting payloads still reject.
  const tolerantWire = {
    entities: null,
    results: [
      { candidateIndex: 0, status: 'repaired', reason: 'Fixed wording.', sourceRefs: null, entities: [e1], memories: [memoryFor('E1')] },
      { candidateIndex: 1, status: 'repaired', reason: 'Fixed evidence.', sourceRefs: ['M0001'], entities: [], memories: [] },
      { candidateIndex: 2, status: 'rejected', reason: 'Unsupported.', memories: [], sourceRefs: null, entities: [] },
      { candidateIndex: 3, status: 'pending', reason: 'Needs review.', memories: null, sourceRefs: [], entities: null },
    ],
  };
  const tolerantParsed = parseGeneratedExtractionRepair(tolerantWire, built);
  assert.equal(tolerantParsed.results.length, 4);
  assert.equal(Object.hasOwn(tolerantParsed.results[0], 'reason'), false);
  assert.equal(Object.hasOwn(tolerantParsed.results[0], 'sourceRefs'), false);
  assert.equal(tolerantParsed.results[0].memories.length, 1);
  assert.deepEqual(tolerantParsed.results[1], { candidateIndex: 1, status: 'repaired', sourceRefs: ['M0001'] });
  assert.deepEqual(tolerantParsed.results[2], { candidateIndex: 2, status: 'rejected', reason: 'Unsupported.' });
  assert.deepEqual(tolerantParsed.results[3], { candidateIndex: 3, status: 'pending', reason: 'Needs review.' });
  assert.throws(() => parseExtractionRepairResultEnvelope({
    candidateIndex: 0, status: 'rejected', reason: 'Conflict', memories: [memoryFor('E1')],
  }), /fields do not match/u);
  assert.throws(() => parseExtractionRepairResultEnvelope({
    candidateIndex: 0, status: 'repaired', sourceRefs: ['M0001'], memories: [memoryFor('E1')],
  }), /fields do not match/u);
});
