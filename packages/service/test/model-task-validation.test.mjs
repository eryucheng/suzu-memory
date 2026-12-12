import assert from 'node:assert/strict';
import test from 'node:test';
import * as analysis from '@suzu-memory/analysis';
import { LONG_TERM_EXTRACTION_SCHEMA, LONG_TERM_EXTRACTION_REPAIR_SCHEMA, buildLongTermExtractionRequest,
  parseGeneratedLongTermExtraction, parseGeneratedExtractionRepair, normalizeGeneratedLongTermExtraction,
  inspectDecodedLongTermExtraction,
  NAME_ADDRESS_REVIEW_SCHEMA_NAME, NAME_ADDRESS_REVIEW_SCHEMA, nameAddressReviewSchema,
  parseNameAddressReview, runNameAddressBatchReview } from '@suzu-memory/extraction';
import { MEMORY_STRUCTURE_OUTPUT_SCHEMA, MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA, MEMORY_RELATION_OUTPUT_SCHEMA } from '@suzu-memory/structurer';
import { MEMORY_RETRIEVAL_CONTEXT_PROPOSAL_SCHEMA, MEMORY_RETRIEVAL_CONTEXT_CRITIC_SCHEMA } from '@suzu-memory/embedding-indexer';
import { assertMemoryTaskRequest, isMemoryStateAnalysisRequest, validateMemoryTaskOutput, validateMemoryExtractionOutput } from '../src/index.mjs';
import { createOpenAiCompatibleStructuredGenerator } from '../../providers/src/index.mjs';
import { modelOutputContract, modelOutputFields } from '../../../test/support/model-output-fields.mjs';

test('external extraction decodes each reply once without changing its evidence references', () => {
  const { request } = buildLongTermExtractionRequest({ messages: [
    { id: 'walk', role: 'user', speaker: 'Lin', timestamp: '2026-08-04T09:00:00Z', text: 'Lin walked to the pier.' },
  ] });
  const decode = request.decodeOutput;
  let calls = 0;
  request.decodeOutput = wire => {
    calls++;
    return decode(wire);
  };
  const wire = { memories: [{ category: 'event', title: 'Walk', content: 'Lin walked to the pier.',
    subject: { name: 'Lin' }, evidence: ['M0001.1'], evidenceMode: 'explicit', temporalState: 'completed',
    time: null, confidence: 1, importance: 0.5 }] };
  const original = structuredClone(wire);
  assert.deepEqual(validateMemoryTaskOutput(request, wire).memories, [{
    category: 'event', title: 'Walk', content: 'Lin walked to the pier.',
    subject: { name: 'Lin' }, actors: [], reality: 'real', sourceRefs: ['M0001'],
    evidenceMode: 'explicit', temporalState: 'completed', revisionAction: 'add',
    time: null, confidence: 1, importance: 0.5,
  }]);
  assert.equal(calls, 1);
  assert.deepEqual(wire, original);

  const unknown = { memories: [{ ...original.memories[0], evidence: ['M0001.1', 'M9999'] }] };
  const originalUnknown = structuredClone(unknown);
  const validatedUnknown = validateMemoryTaskOutput(request, unknown);
  assert.equal(validatedUnknown.memories.length, 1);
  assert.equal(calls, 2);
  assert.deepEqual(unknown, originalUnknown);
  assert.throws(() => parseGeneratedLongTermExtraction(unknown, request.extractionContext), /evidence/u);

  // Mixed batch (1 valid + 1 bad M9999) passes container validation so per-item inspection preserves the valid item.
  const mixed = { memories: [original.memories[0], { ...original.memories[0], evidence: ['M9999'] }] };
  const validatedMixed = validateMemoryExtractionOutput(request, mixed);
  const inspectedMixed = inspectDecodedLongTermExtraction(validatedMixed, request.extractionContext);
  assert.equal(inspectedMixed.output.memories.length, 1);
  assert.deepEqual(inspectedMixed.failures.map(f => f.index), [1]);

  // Known P1 in entityRefs is stripped cleanly at decode even when P1 is absent from title/content.
  const withPersonRef = {
    entities: [{ ref: 'E1', kind: 'place', name: 'pier', aliases: [] }],
    memories: [{ ...original.memories[0], entityRefs: ['P1', 'E1'] }],
  };
  assert.deepEqual(validateMemoryExtractionOutput(request, withPersonRef).memories[0].entityRefs, ['E1']);
  const withUnknownPersonRef = {
    entities: [{ ref: 'E1', kind: 'place', name: 'pier', aliases: [] }],
    memories: [{ ...original.memories[0], entityRefs: ['P42', 'E1'] }],
  };
  assert.throws(() => parseGeneratedLongTermExtraction(withUnknownPersonRef, request.extractionContext), /invalid entity reference/u);
});

test('relation contracts accept scoped explanatory relations', () => {
  const legacy = { relation: 'causes', fromMemoryId: 'a', toMemoryId: 'b', evidenceSourceIds: ['s'], confidence: 0.9,
    rationale: 'The stated experience changed the decision.' };
  const v2 = { schemaName: 'memory-relation-proposals-v2', schema: MEMORY_RELATION_OUTPUT_SCHEMA };
  for (const relation of ['causes', 'reason_for', 'condition_for']) {
    const output = validateMemoryTaskOutput(v2, { proposals: [{ ...legacy, relation, scope: 'Night-shift period.' }] });
    assert.equal(output.proposals[0].scope, 'Night-shift period.');
  }
  validateMemoryTaskOutput(v2, { proposals: [legacy, { ...legacy, scope: null }] });
  validateMemoryTaskOutput(v2, { proposals: [] });
  assert.throws(() => validateMemoryTaskOutput(v2, { proposals: [{ ...legacy, scope: [] }] }));
});

test('extraction contracts retain typed targets without replicating the common memory body', async () => {
  const request = { schemaName: 'long-term-memory-extraction-v4', schema: LONG_TERM_EXTRACTION_SCHEMA };
  const original = structuredClone(request.schema);
  let payload;
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://api.example.test', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async (_url, options) => {
      payload = JSON.parse(options.body);
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"memories":[]}' } }] }) };
    },
  });
  await generator(request);
  assert.deepEqual(request.schema, original);
  assert.deepEqual(modelOutputFields(payload), new Set(Object.keys(original.properties)));
  const contract = modelOutputContract(payload);
  assert.doesNotMatch(contract, /\bclassification\??: /u);
  assert.equal(contract.match(/\bcategory: /gu).length, 1);
  assert.equal(contract.match(/\btarget\?: /gu).length, 1);
  assert.equal(contract.match(/\btemporalState: /gu).length, 1);
  const base = { title: '小林负责蓝色书架', content: '小林负责蓝色书架。',
    subject: { name: '小林' }, actors: [], reality: 'real', evidenceMode: 'explicit',
    temporalState: 'current', revisionAction: 'add', time: null, confidence: 0.9, importance: 0.5, sourceRefs: ['M0001'] };
  const targets = {
    identity: { identityField: 'other', fieldCardinality: 'single' },
    belief: { world: '天气' },
    relationship: { counterpart: { name: 'Mio' }, dimension: 'support' },
    affective_association: { world: 'flowers' },
  };
  for (const [category, target] of Object.entries(targets)) {
    const candidate = { ...base, category, key: 'bookshelf-responsibility', label: '负责的书架', target };
    const output = { memories: [candidate] };
    assert.deepEqual(validateMemoryTaskOutput(request, output), output);
    for (const wrong of [{}, { ...target, unrelatedPerson: '无关人物' }]) {
      const invalid = { memories: [{ ...candidate, target: wrong }] };
      assert.equal(validateMemoryTaskOutput(request, invalid).memories.length, 1);
      assert.throws(() => parseGeneratedLongTermExtraction(invalid), /target/);
    }
    const { target: ignored, ...missing } = candidate;
    if (category === 'belief') {
      assert.deepEqual(validateMemoryTaskOutput(request, { memories: [missing] }), { memories: [missing] });
      assert.deepEqual(validateMemoryTaskOutput(request, { memories: [{ ...missing, target: null }] }), { memories: [{ ...missing, target: null }] });
    } else {
      assert.throws(() => parseGeneratedLongTermExtraction({ memories: [missing] }), /target/);
    }
  }
  const event = { ...base, category: 'event' };
  const state = { ...base, revisionAction: null, category: 'belief', target: targets.belief };
  const [normalizedState] = validateMemoryTaskOutput(request, { memories: [state] }).memories;
  assert.equal(normalizedState.revisionAction, null);
  assert.equal(normalizedState.label, state.title);
  assert.deepEqual(normalizedState.target, targets.belief);
  const [legacyState] = validateMemoryTaskOutput(request, { memories: [{ ...base, revisionAction: null,
    classification: { category: 'belief', target: { object: { world: '天气' } } } }] }).memories;
  assert.deepEqual(legacyState.target, targets.belief);
  assert.equal(Object.hasOwn(legacyState, 'classification'), false);
  for (const identityField of ['relationship_status', 'occupation']) {
    const [normalizedIdentity] = validateMemoryTaskOutput(request, { memories: [{
      ...base, revisionAction: null, category: 'identity',
      target: { identityField, fieldCardinality: 'single_item' },
    }] }).memories;
    assert.deepEqual(normalizedIdentity.target, { identityField, fieldCardinality: 'single' });
  }
  assert.deepEqual(validateMemoryTaskOutput(request, { memories: [{
    ...base, revisionAction: null, category: 'identity',
    target: { identityField: 'relationship_status', fieldCardinality: 'multi_item' },
  }] }).memories[0].target, { identityField: 'relationship_status', fieldCardinality: 'single' });
  assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ ...state,
    classification: { category: 'belief', target: { object: { world: 'water' } } } }] }), /classification/u);
  for (const invalid of [{ ...event, category: ['event'] }, { ...event, classification: { category: ['event'] } }, { ...event, subject: { ref: ['P1'] } }]) {
    assert.throws(() => parseGeneratedLongTermExtraction({ memories: [invalid] }));
  }
  assert.deepEqual(validateMemoryTaskOutput(request, { memories: [event] }).memories, [event]);
  const { time: omittedTime, ...withoutTime } = event;
  const invalidTime = { ...event, time: { date: '日期待定', start: 1234 } };
  for (const draft of [withoutTime, { ...event, time: { offset: '1week' } }, invalidTime]) {
    assert.deepEqual(parseGeneratedLongTermExtraction({ memories: [draft] }).memories, [event]);
  }
  const causal = { memories: [{ ...event, title: '参观取消', content: '小林因为博物馆闭馆取消了参观。' }],
    causalExcerpts: [{ sourceRef: 'M0001', start: '因为博物馆闭馆', end: '取消了参观。' }] };
  assert.deepEqual(validateMemoryTaskOutput(request, causal), causal);
  assert.throws(() => validateMemoryTaskOutput(request, { ...causal,
    causalExcerpts: [{ ...causal.causalExcerpts[0], start: 123 }] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  for (const field of ['retentionReason', 'stateFamily', 'canonicalKey']) {
    assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ ...event, [field]: '' }] }));
  }
  assert.deepEqual(validateMemoryTaskOutput(request, { memories: [{ ...event, label: event.title }] }).memories, [event]);
  assert.deepEqual(validateMemoryTaskOutput(request, { memories: [{ ...event,
    classification: { category: 'event', label: event.title } }] }).memories, [event]);
  assert.throws(() => normalizeGeneratedLongTermExtraction({ memories: [{ ...event, subject: { ref: 'P99' } }] }, { participants: [] }), /未知人物引用/);
  const repair = { schemaName: 'long-term-memory-extraction-repair-v5', schema: LONG_TERM_EXTRACTION_REPAIR_SCHEMA };
  const repaired = { results: [{ candidateIndex: 3, status: 'repaired', memories: [event] }] };
  assert.deepEqual(validateMemoryTaskOutput(repair, repaired), repaired);
  const evidenceRepair = { results: [{ candidateIndex: 3, status: 'repaired', sourceRefs: ['M0001'] }] };
  assert.deepEqual(validateMemoryTaskOutput(repair, evidenceRepair), evidenceRepair);
  const legacyRepair = { results: [{ ...repaired.results[0], memories: [{ ...invalidTime,
    timeEvidence: { sourceRef: 'M0001', quote: '原话中的日期' } }] }] };
  assert.equal(Object.hasOwn(validateMemoryTaskOutput(repair, legacyRepair).results[0].memories[0], 'timeEvidence'), false);
  assert.deepEqual(parseGeneratedExtractionRepair(legacyRepair), repaired);
  const entity = { ref: 'E1', kind: 'animal', name: '瓦片', aliases: [] };
  const withEntity = { ...event, entityRefs: ['E1'] };
  const observedEntity = [{ ...entity, description: '一只猫' }];
  const extracted = validateMemoryTaskOutput(request, { entities: observedEntity, memories: [withEntity] });
  assert.deepEqual(extracted, { entities: [entity], memories: [withEntity] });
  const repairedEntity = { entities: observedEntity, results: [{ candidateIndex: 3, status: 'repaired', memories: [withEntity] }] };
  assert.deepEqual(validateMemoryTaskOutput(repair, repairedEntity), { ...repairedEntity, entities: [entity] });
  const people = evidence => [{ ref: 'E1', kind: 'person', name: '小林', aliases: [], evidence }];
  const anchor = { sourceRef: 'M0001', quote: '小林' };
  assert.deepEqual(validateMemoryTaskOutput(request, { entities: people(anchor), memories: [withEntity] }).entities, people(anchor));
  assert.deepEqual(validateMemoryTaskOutput(repair, { ...repairedEntity, entities: people(anchor) }).entities, people(anchor));
  for (const evidence of [{ sourceRef: 'M0001' }, { sourceRef: ['M0001'], quote: '小林' },
    { sourceRef: 'P1', quote: '小林' }, { sourceRef: 'M0001', quote: '' }, { sourceRef: 'M0001', quote: '小林', offset: 0 }]) {
    assert.throws(() => parseGeneratedLongTermExtraction({ entities: people(evidence), memories: [withEntity] }));
    assert.throws(() => parseGeneratedExtractionRepair({ ...repairedEntity, entities: people(evidence) }));
  }
  const { kind: ignoredKind, ...entityWithoutKind } = observedEntity[0];
  assert.throws(() => parseGeneratedLongTermExtraction({ entities: [entityWithoutKind], memories: [withEntity] }));
  assert.throws(() => validateMemoryTaskOutput(request, { type: 'other', memories: [] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  assert.throws(() => validateMemoryTaskOutput(request, { entities: 'not-an-array', memories: [] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  await generator(repair);
  assert.deepEqual(modelOutputFields(payload), new Set(Object.keys(repair.schema.properties)));
  assert.throws(() => assertMemoryTaskRequest({ ...request, schemaName: 'long-term-memory-extraction-v2' }), /Unknown Memory task/);
});

test('extraction, repair, structure and relation use their registered owner contracts', () => {
  for (const schemaName of ['long-term-memory-extraction-v4']) {
    const request = { schemaName, schema: LONG_TERM_EXTRACTION_SCHEMA };
    validateMemoryTaskOutput(request, { memories: [] });
    assert.throws(() => validateMemoryTaskOutput(request, { results: [] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
    assert.throws(() => parseGeneratedLongTermExtraction({ memories: [{ content: 'unsupported' }] }));
  }
  const repair = { schemaName: 'long-term-memory-extraction-repair-v5', schema: LONG_TERM_EXTRACTION_REPAIR_SCHEMA };
  validateMemoryTaskOutput(repair, { results: [{ candidateIndex: 2, status: 'rejected', reason: 'No supporting source.' }] });
  validateMemoryTaskOutput(repair, { results: [] });
  assert.throws(() => parseGeneratedExtractionRepair({ results: [{ candidateIndex: 2, status: 'repaired', memories: [] }] }));
  assert.throws(() => parseGeneratedExtractionRepair({ results: [{ candidateIndex: 2, status: 'rejected', reason: '' }] }));
  assert.throws(() => validateMemoryTaskOutput(repair, { memories: [] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  assert.throws(() => validateMemoryTaskOutput(repair, { type: 'other', results: [] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  for (const [schemaName, schema] of [['memory-structure-proposals-v2', MEMORY_STRUCTURE_OUTPUT_SCHEMA], ['memory-relation-proposals-v2', MEMORY_RELATION_OUTPUT_SCHEMA]]) {
    validateMemoryTaskOutput({ schemaName, schema }, { proposals: [] });
    assert.throws(() => validateMemoryTaskOutput({ schemaName, schema }, { proposals: [{}] }));
  }
  const structureRequest = { schemaName: 'memory-structure-proposals-v2', schema: MEMORY_STRUCTURE_OUTPUT_SCHEMA };
  const creation = { operation: 'create', kind: 'topic', title: 'Museum visits', content: 'Repeated museum visits.',
    memberIds: ['first', 'second'], subjectRole: 'unknown', subjectKey: '', actorRoles: [], confidence: 0.9, rationale: 'A recurring activity.' };
  validateMemoryTaskOutput(structureRequest, { proposals: [creation] });
  assert.throws(() => validateMemoryTaskOutput(structureRequest, { proposals: [{ ...creation, memberIds: ['first'] }] }),
    { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  assert.throws(() => assertMemoryTaskRequest({ schemaName: 'unknown-task', schema: { type: 'object' } }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
});

test('retrieval-context wire bounds precede normalization and real critic semantics still reject approval with issues', () => {
  const proposal = { schemaName: 'memory_retrieval_context_proposal_v1', schema: MEMORY_RETRIEVAL_CONTEXT_PROPOSAL_SCHEMA };
  validateMemoryTaskOutput(proposal, { context: 'A valid retrieval context.', queryTerms: ['search'] });
  for (const output of [{ context: 123456789, queryTerms: [] }, { context: 'Valid context.', queryTerms: [12] },
    { context: 'Valid context.', queryTerms: Array.from({ length: 13 }, (_, i) => `query-${i}`) }]) {
    assert.throws(() => validateMemoryTaskOutput(proposal, output), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  }
  const critic = { schemaName: 'memory_retrieval_context_critic_v1', schema: MEMORY_RETRIEVAL_CONTEXT_CRITIC_SCHEMA };
  validateMemoryTaskOutput(critic, { approved: true, issues: [] });
  assert.throws(() => validateMemoryTaskOutput(critic, { approved: true, issues: ['contradiction'] }), /存在审查问题/u);
});

test('combined consolidation validates both child domains and disallows undeclared children', () => {
  const schema = { type: 'object', additionalProperties: false, required: ['structure', 'relations'],
    properties: { structure: MEMORY_STRUCTURE_OUTPUT_SCHEMA, relations: MEMORY_RELATION_OUTPUT_SCHEMA } };
  const request = { schemaName: 'memory-consolidation-combined-v2', schema };
  const output = { structure: { proposals: [] }, relations: { proposals: [] } };
  validateMemoryTaskOutput(request, output);
  assert.throws(() => validateMemoryTaskOutput(request, { ...output, relations: { proposals: [{}] } }));
  assert.throws(() => validateMemoryTaskOutput(request, { ...output, extra: {} }));
});
test('state judgment validates the declared lane and only normalizes the reply container', () => {
  for (const stateFamily of ['general', 'identity', 'preference', 'relationship']) {
    const tasks = [{ taskId: 't1', stateAnalysisRequestId: 'state-request',
      ...(stateFamily === 'general' && { family: 'belief' }) }];
    const call = { schemaName: analysis.STATE_JUDGMENT_SCHEMA_NAME, stateFamily, promptLanguage: 'en',
      schema: analysis.stateJudgmentSchema(stateFamily), modelSchema: analysis.stateJudgmentSchema(stateFamily, 'en'),
      stateAnalysisTasks: tasks };
    assertMemoryTaskRequest(call);
    const results = [null, { taskId: 't99' }, { taskId: 't1', extra: true }, { taskId: 't1' }];
    assert.deepEqual(validateMemoryTaskOutput(call, { results, extra: true }), { results });
    assert.deepEqual(validateMemoryTaskOutput(call, { results: [] }), { results: [] });
    for (const bad of [null, [], {}, { results: 'bad' }]) {
      assert.throws(() => validateMemoryTaskOutput(call, bad),
        { code: 'MEMORY_TASK_SCHEMA_INVALID', retryReason: 'malformed-results-container' });
    }
    for (const altered of [{ schema: {} }, { modelSchema: {} }, { stateAnalysisTasks: [{ ...tasks[0], taskId: 't2' }] },
      { stateAnalysisTasks: [...tasks, { ...tasks[0], taskId: 't2' }] }]) {
      assert.throws(() => validateMemoryTaskOutput({ ...call, ...altered }, {}),
        error => error.code === 'MEMORY_TASK_SCHEMA_INVALID' && !error.retryReason);
    }
  }
});

test('event continuity accepts empty or null quotes on non-contradiction entries and structure memberships require nonempty episode content', () => {
  const continuityRequest = { schemaName: 'memory-event-continuity-v2', schema: analysis.EVENT_CONTINUITY_SCHEMA };
  const matches = [
    { memoryId: 'e1', resolution: 'new', candidateId: '', relation: '', rationale: 'Distinct matter.', newQuote: '', oldQuote: '' },
    { memoryId: 'e2', resolution: 'ambiguous', candidateId: '', relation: '', rationale: 'Unclear match.', newQuote: null, oldQuote: null },
    { memoryId: 'e3', resolution: 'matched', candidateId: 'e0', relation: 'same_thread', rationale: 'Follow-up.', newQuote: '', oldQuote: null },
  ];
  assert.deepEqual(validateMemoryTaskOutput(continuityRequest, { matches }), { matches });

  const membershipRequest = { schemaName: 'memory-structure-memberships-v1', schema: MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA };
  const episodeBase = { operation: 'create', kind: 'episode', title: 'Museum visit', memberIds: ['m1', 'm2'],
    subjectRole: 'user', subjectKey: 'lin', actorRoles: [], confidence: 0.9, rationale: 'Same visit.' };
  for (const variant of [episodeBase, { ...episodeBase, content: '' }, { ...episodeBase, content: null }]) {
    assert.throws(() => validateMemoryTaskOutput(membershipRequest, { proposals: [variant] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  }
  const validEpisode = validateMemoryTaskOutput(membershipRequest, {
    proposals: [{ ...episodeBase, content: 'Lin’s planned museum visit.' }],
  });
  assert.equal(validEpisode.proposals[0].content, 'Lin’s planned museum visit.');
  const legacyStructureRequest = { schemaName: 'memory-structure-proposals-v2', schema: MEMORY_STRUCTURE_OUTPUT_SCHEMA };
  assert.throws(() => validateMemoryTaskOutput(legacyStructureRequest, { proposals: [episodeBase] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  assert.throws(() => validateMemoryTaskOutput(legacyStructureRequest, { proposals: [{ ...episodeBase, content: '' }] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  const slimAttach = validateMemoryTaskOutput(legacyStructureRequest, {
    proposals: [
      { operation: 'attach', targetMemoryId: 'container-1', memberIds: ['m1'], confidence: 0.9 },
      { operation: 'attach', targetMemoryId: 'container-2', title: null, content: null, memberIds: ['m2'], confidence: 0.8 },
    ],
  });
  assert.equal(slimAttach.proposals.length, 2);
  assert.equal(slimAttach.proposals[0].title, '');
  assert.equal(slimAttach.proposals[0].content, '');
  assert.equal(slimAttach.proposals[1].title, '');
  assert.equal(slimAttach.proposals[1].content, '');
});

test('task validation accepts slim outputs for continuity, structure, relations, and multilingual state judgment modelSchemas', () => {
  // Continuity slim output (omitted rationale, candidateId, relation)
  const continuityRequest = { schemaName: 'memory-event-continuity-v2', schema: analysis.EVENT_CONTINUITY_SCHEMA };
  assert.deepEqual(validateMemoryTaskOutput(continuityRequest, { matches: [] }), { matches: [] });
  assert.deepEqual(validateMemoryTaskOutput(continuityRequest, {
    matches: [
      { memoryId: 'e1', resolution: 'ambiguous' },
      { memoryId: 'e2', resolution: 'matched', candidateId: 'e0', relation: 'completes' },
    ],
  }), {
    matches: [
      { memoryId: 'e1', resolution: 'ambiguous' },
      { memoryId: 'e2', resolution: 'matched', candidateId: 'e0', relation: 'completes' },
    ],
  });

  // Structure membership slim output (omitted subjectRole, subjectKey, actorRoles, rationale)
  const membershipRequest = { schemaName: 'memory-structure-memberships-v1', schema: MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA };
  const parsedMembership = validateMemoryTaskOutput(membershipRequest, {
    proposals: [{ operation: 'create', kind: 'episode', title: 'Museum visit', content: 'Lin’s planned museum visit.', memberIds: ['m1', 'm2'], confidence: 0.9 }],
  });
  assert.equal(parsedMembership.proposals[0].subjectRole, undefined);
  assert.equal(parsedMembership.proposals[0].actorRoles, undefined);
  assert.equal(parsedMembership.proposals[0].rationale, '');

  // Relation slim output (omitted evidenceSourceIds and scope)
  const relationRequest = { schemaName: 'memory-relation-proposals-v2', schema: MEMORY_RELATION_OUTPUT_SCHEMA };
  const parsedRelation = validateMemoryTaskOutput(relationRequest, {
    proposals: [{ relation: 'causes', fromMemoryId: 'm1', toMemoryId: 'm2', confidence: 0.9, rationale: '闭馆导致取消。' }],
  });
  assert.deepEqual(parsedRelation.proposals[0].evidenceSourceIds, []);

  // State judgment modelSchema accepted across zh, mixed, en for all 4 lanes
  for (const stateFamily of ['general', 'identity', 'preference', 'relationship']) {
    for (const promptLanguage of ['zh', 'mixed', 'en']) {
      const tasks = [{ taskId: 't1', stateAnalysisRequestId: 'state-request',
        ...(stateFamily === 'general' && { family: 'goal' }) }];
      const call = {
        schemaName: analysis.STATE_JUDGMENT_SCHEMA_NAME, stateFamily, promptLanguage,
        schema: analysis.stateJudgmentSchema(stateFamily),
        modelSchema: analysis.stateJudgmentSchema(stateFamily, promptLanguage),
        stateAnalysisTasks: tasks,
      };
      assertMemoryTaskRequest(call);
      assert.equal(isMemoryStateAnalysisRequest(call), true);
    }
  }

  // Identity modelSchema clarifies bare name/alias value vs scope without changing wire compatibility schema
  const zhIdentityObs = analysis.stateJudgmentSchema('identity', 'zh').properties.results.items.properties.observations.items.properties;
  const enIdentityObs = analysis.stateJudgmentSchema('identity', 'en').properties.results.items.properties.observations.items.properties;
  const compatIdentityObs = analysis.STATE_JUDGMENT_SCHEMAS.identity.properties.results.items.properties.observations.items.properties;
  assert.match(zhIdentityObs.value.description, /name.*alias.*scope/u);
  assert.match(zhIdentityObs.values.items.properties.value.description, /name.*alias/u);
  assert.match(zhIdentityObs.values.items.properties.scope.description, /场景|用途/u);
  assert.match(enIdentityObs.value.description, /name or alias.*scope/iu);
  assert.match(enIdentityObs.values.items.properties.value.description, /name or alias/iu);
  assert.match(enIdentityObs.values.items.properties.scope.description, /usage context|setting/iu);
  assert.equal(compatIdentityObs.value.description, undefined);
  assert.equal(compatIdentityObs.values.items.properties.value.description, undefined);
  assert.equal(compatIdentityObs.values.items.properties.scope.description, undefined);

  // Unified name & address review contract registration and routing across zh, mixed, en × extraction_person, state_identity
  for (const promptLanguage of ['zh', 'mixed', 'en']) {
    const stateReviewCall = {
      schemaName: NAME_ADDRESS_REVIEW_SCHEMA_NAME,
      reviewStage: 'state_identity',
      promptLanguage,
      schema: NAME_ADDRESS_REVIEW_SCHEMA,
      modelSchema: nameAddressReviewSchema(promptLanguage, 'state_identity'),
    };
    assertMemoryTaskRequest(stateReviewCall);
    assert.equal(isMemoryStateAnalysisRequest(stateReviewCall), true);
    assert.throws(() => validateMemoryExtractionOutput(stateReviewCall, { items: [] }),
      { code: 'MEMORY_EXTRACTION_SCHEMA_UNKNOWN' });
    const stateOutput = {
      items: [
        { itemId: 'r1', decision: 'fix', value: '陈思远', scope: '正式图纸落款' },
        { itemId: 'r2', decision: 'confirm', value: 'Alexander, King of Macedon' },
        { itemId: 'r3', decision: 'not_a_name', value: '' },
      ],
    };
    assert.deepEqual(validateMemoryTaskOutput(stateReviewCall, stateOutput), stateOutput);

    const extractionReviewCall = {
      schemaName: NAME_ADDRESS_REVIEW_SCHEMA_NAME,
      reviewStage: 'extraction_person',
      promptLanguage,
      schema: NAME_ADDRESS_REVIEW_SCHEMA,
      modelSchema: nameAddressReviewSchema(promptLanguage, 'extraction_person'),
    };
    assertMemoryTaskRequest(extractionReviewCall);
    assert.equal(isMemoryStateAnalysisRequest(extractionReviewCall), false);
    const extractionOutput = {
      items: [
        { itemId: 'r1', decision: 'confirm' },
        { itemId: 'r2', decision: 'fix', name: '陆青', aliases: [], sourceRef: 'M0004', quote: '陆青' },
        { itemId: 'r3', decision: 'not_a_name' },
      ],
    };
    assert.deepEqual(validateMemoryTaskOutput(extractionReviewCall, extractionOutput), extractionOutput);
    assert.deepEqual(validateMemoryExtractionOutput(extractionReviewCall, extractionOutput), extractionOutput);

    assert.throws(() => validateMemoryTaskOutput({ ...stateReviewCall, schema: {} }, { items: [] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
    assert.throws(() => validateMemoryTaskOutput({ ...stateReviewCall, modelSchema: {} }, { items: [] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
    assert.throws(() => validateMemoryTaskOutput({ ...stateReviewCall, modelSchema: nameAddressReviewSchema(promptLanguage, 'extraction_person') }, { items: [] }),
      { code: 'MEMORY_TASK_SCHEMA_INVALID' });
    assert.throws(() => validateMemoryTaskOutput({ ...stateReviewCall, reviewStage: 'unknown_stage' }, { items: [] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
    assert.throws(() => validateMemoryTaskOutput({ ...stateReviewCall, reviewStage: undefined }, { items: [] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
    for (const badContainer of [null, [], {}, { items: 'bad' }, { items: [], extra: true }, { type: 'other', items: [] }]) {
      assert.throws(() => validateMemoryTaskOutput(stateReviewCall, badContainer), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
    }
    const malformedItemPayload = { items: [{ itemId: 'r1', decision: 'invalid', value: '陈思远' }] };
    const extraFieldItemPayload = { items: [{ itemId: 'r1', decision: 'confirm', value: '陈思远', extra: true }] };
    assert.deepEqual(validateMemoryTaskOutput(stateReviewCall, malformedItemPayload), malformedItemPayload);
    assert.deepEqual(validateMemoryTaskOutput(stateReviewCall, extraFieldItemPayload), extraFieldItemPayload);
    assert.throws(() => parseNameAddressReview(malformedItemPayload), { code: 'NAME_ADDRESS_REVIEW_INVALID' });
    assert.throws(() => parseNameAddressReview(extraFieldItemPayload), { code: 'NAME_ADDRESS_REVIEW_INVALID' });
  }
  assert.equal(isMemoryStateAnalysisRequest({ schemaName: 'memory-event-continuity-v2' }), false);
});

test('validateMemoryTaskOutput wraps name/address review at container level so 1 malformed item does not fail sibling items', async () => {
  const items = [
    { itemId: 'r1', ref: 'E1', name: '方宁', aliases: [], evidence: { sourceRef: 'M0001', quote: '这丫头' }, relatedSourceRefs: ['M0001'], contextSummary: 's1', clues: ['anchor_not_literal_name'] },
    { itemId: 'r2', ref: 'E2', name: '唐老板', aliases: [], evidence: { sourceRef: 'M0002', quote: '茶馆老板姓唐' }, relatedSourceRefs: ['M0002'], contextSummary: 's2', clues: ['anchor_not_literal_name'] },
  ];
  const sourceMessages = [
    { ref: 'M0001', content: '这丫头把合同改完了。' },
    { ref: 'M0002', content: '茶馆老板姓唐。' },
  ];

  // Case A: item 2 is malformed on first reply, recovers on single-item retry
  let callsA = 0;
  const resA = await runNameAddressBatchReview({
    stage: 'extraction_person',
    language: 'zh',
    items,
    sourceMessages,
    generator: async request => {
      callsA++;
      const payload = JSON.parse(request.input);
      const output = callsA === 1
        ? {
          items: [
            { itemId: 'r1', decision: 'confirm' },
            { itemId: 'r2', decision: 'invalid_decision', extraField: true },
          ],
        }
        : {
          items: [{ itemId: payload.items[0].itemId, decision: 'fix', name: '唐老板' }],
        };
      return {
        model: 'review-model',
        requestId: `wrapped-a-${callsA}`,
        output: validateMemoryExtractionOutput(request, output),
      };
    },
  });
  assert.equal(callsA, 2);
  assert.equal(resA.byItemId.get('r1')?.decision, 'confirm');
  assert.equal(resA.byItemId.get('r2')?.decision, 'fix');
  assert.equal(resA.errorsByItemId.size, 0);

  // Case B: item 2 stays malformed on retry -> item 1 still succeeds, item 2 isolated in errorsByItemId
  let callsB = 0;
  const resB = await runNameAddressBatchReview({
    stage: 'state_identity',
    language: 'zh',
    items,
    sourceMessages,
    generator: async request => {
      callsB++;
      const output = callsB === 1
        ? { items: [{ itemId: 'r1', decision: 'confirm' }, { itemId: 'r2', decision: 'bogus' }] }
        : { items: [{ itemId: 'r2', decision: 'still_bogus' }] };
      return {
        model: 'review-model',
        requestId: `wrapped-b-${callsB}`,
        output: validateMemoryTaskOutput(request, output),
      };
    },
  });
  assert.equal(callsB, 2);
  assert.equal(resB.byItemId.get('r1')?.decision, 'confirm');
  assert.equal(resB.byItemId.has('r2'), false);
  assert.equal(resB.errorsByItemId.get('r2')?.code, 'NAME_ADDRESS_REVIEW_INVALID');
});

test('validateMemoryTaskOutput tolerates echoed top-level type:json_object and nested repair result entities', () => {
  const baseEvent = {
    category: 'event', title: '扫地阿姨搭话', content: '扫地阿姨和林搭话。',
    subject: { ref: 'E1' }, actors: [], reality: 'real', evidenceMode: 'explicit',
    temporalState: 'completed', revisionAction: 'add', time: null, confidence: 0.9, importance: 0.5, sourceRefs: ['M0001'],
  };
  const entity = { ref: 'E1', kind: 'person', name: '扫地阿姨', aliases: [], evidence: { sourceRef: 'M0001', quote: '扫地阿姨' } };

  // Extraction v4 with echoed top-level type:json_object (without mutating input).
  const extractionRequest = { schemaName: 'long-term-memory-extraction-v4', schema: LONG_TERM_EXTRACTION_SCHEMA };
  const extractionOutput = { type: 'json_object', entities: [entity], memories: [baseEvent] };
  const originalExtraction = structuredClone(extractionOutput);
  assert.deepEqual(validateMemoryTaskOutput(extractionRequest, extractionOutput), { entities: [entity], memories: [baseEvent] });
  assert.deepEqual(extractionOutput, originalExtraction);
  assert.throws(() => validateMemoryTaskOutput(extractionRequest, { type: 'other', memories: [baseEvent] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });

  // Repair v5 with echoed top-level type:json_object AND nested results[i].entities.
  const repairRequest = { schemaName: 'long-term-memory-extraction-repair-v5', schema: LONG_TERM_EXTRACTION_REPAIR_SCHEMA };
  const repairOutput = {
    type: 'json_object',
    results: [{ candidateIndex: 0, status: 'repaired', entities: [{ ...entity, description: '保洁人员' }], memories: [baseEvent] }],
  };
  const originalRepair = structuredClone(repairOutput);
  assert.deepEqual(validateMemoryTaskOutput(repairRequest, repairOutput), {
    entities: [entity],
    results: [{ candidateIndex: 0, status: 'repaired', memories: [baseEvent] }],
  });
  assert.deepEqual(repairOutput, originalRepair);
  assert.throws(() => validateMemoryTaskOutput(repairRequest, { type: 'other', results: [] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
});
