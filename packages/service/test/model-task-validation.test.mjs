import assert from 'node:assert/strict';
import test from 'node:test';
import * as analysis from '@suzu-memory/analysis';
import { LONG_TERM_EXTRACTION_SCHEMA, LONG_TERM_EXTRACTION_REPAIR_SCHEMA, buildLongTermExtractionRequest,
  parseGeneratedLongTermExtraction, normalizeGeneratedLongTermExtraction } from '@suzu-memory/extraction';
import { MEMORY_STRUCTURE_OUTPUT_SCHEMA, MEMORY_RELATION_OUTPUT_SCHEMA } from '@suzu-memory/structurer';
import { MEMORY_RETRIEVAL_CONTEXT_PROPOSAL_SCHEMA, MEMORY_RETRIEVAL_CONTEXT_CRITIC_SCHEMA } from '@suzu-memory/embedding-indexer';
import { assertMemoryTaskRequest, validateMemoryTaskOutput } from '../src/index.mjs';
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
  const wire = { memories: [{ classification: { category: 'event' }, title: 'Walk', content: 'Lin walked to the pier.',
    subject: { name: 'Lin' }, evidence: ['M0001.1'], evidenceMode: 'explicit', temporalState: 'completed',
    time: null, confidence: 1, importance: 0.5 }] };
  const original = structuredClone(wire);
  assert.deepEqual(validateMemoryTaskOutput(request, wire).memories, [{
    classification: { category: 'event' }, title: 'Walk', content: 'Lin walked to the pier.',
    subject: { name: 'Lin' }, actors: [], reality: 'real', sourceRefs: ['M0001'],
    evidenceMode: 'explicit', temporalState: 'completed', revisionAction: 'add',
    time: null, confidence: 1, importance: 0.5,
  }]);
  assert.equal(calls, 1);
  assert.deepEqual(wire, original);

  const unknown = { memories: [{ ...original.memories[0], evidence: ['M0001.1', 'M9999'] }] };
  const originalUnknown = structuredClone(unknown);
  assert.throws(() => validateMemoryTaskOutput(request, unknown), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  assert.equal(calls, 2);
  assert.deepEqual(unknown, originalUnknown);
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
  assert.equal(contract.match(/\bclassification: /gu).length, 1);
  assert.equal(contract.match(/\btemporalState: /gu).length, 1);
  const base = { title: '小林负责蓝色书架', content: '小林负责蓝色书架。',
    subject: { name: '小林' }, actors: [], reality: 'real', evidenceMode: 'explicit',
    temporalState: 'current', revisionAction: 'add', time: null, confidence: 0.9, importance: 0.5, sourceRefs: ['M0001'] };
  const targets = {
    identity: { identityField: 'other', fieldCardinality: 'single' },
    belief: { object: { world: '天气' } },
    relationship: { counterpart: { name: 'Mio' }, dimension: 'support' },
    affective_association: { trigger: { world: 'flowers' } },
  };
  for (const [category, target] of Object.entries(targets)) {
    const candidate = { ...base, classification: { category, key: 'bookshelf-responsibility', label: '负责的书架', target } };
    const output = { memories: [candidate] };
    assert.deepEqual(validateMemoryTaskOutput(request, output), output);
    for (const wrong of [{}, { ...target, unrelatedPerson: '无关人物' }]) {
      const invalid = { memories: [{ ...candidate, classification: { ...candidate.classification, target: wrong } }] };
      assert.throws(() => validateMemoryTaskOutput(request, invalid), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
      assert.throws(() => parseGeneratedLongTermExtraction(invalid), /target/);
    }
    const { target: ignored, ...missing } = candidate.classification;
    assert.throws(() => validateMemoryTaskOutput(request, { memories: [{ ...candidate, classification: missing }] }));
  }
  const event = { ...base, classification: { category: 'event' } };
  const state = { ...base, revisionAction: null, classification: { category: 'belief' }, target: targets.belief };
  const [normalizedState] = validateMemoryTaskOutput(request, { memories: [state] }).memories;
  assert.equal(normalizedState.revisionAction, null);
  assert.equal(normalizedState.classification.label, state.title);
  assert.deepEqual(normalizedState.classification.target, targets.belief);
  assert.throws(() => validateMemoryTaskOutput(request, { memories: [{ ...state,
    classification: { category: 'belief', target: { object: { world: 'water' } } } }] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  for (const invalid of [{ ...event, classification: { category: ['event'] } }, { ...event, subject: { ref: ['P1'] } }]) {
    assert.throws(() => validateMemoryTaskOutput(request, { memories: [invalid] }));
    assert.throws(() => parseGeneratedLongTermExtraction({ memories: [invalid] }));
  }
  assert.deepEqual(validateMemoryTaskOutput(request, { memories: [event] }).memories, [event]);
  const { time: omittedTime, ...withoutTime } = event;
  const invalidTime = { ...event, time: { date: '日期待定', start: 1234 } };
  for (const draft of [withoutTime, { ...event, time: { offset: '1week' } }, invalidTime]) {
    assert.deepEqual(validateMemoryTaskOutput(request, { memories: [draft] }).memories, [event]);
  }
  const causal = { memories: [{ ...event, title: '参观取消', content: '小林因为博物馆闭馆取消了参观。' }],
    causalExcerpts: [{ sourceRef: 'M0001', start: '因为博物馆闭馆', end: '取消了参观。' }] };
  assert.deepEqual(validateMemoryTaskOutput(request, causal), causal);
  assert.throws(() => validateMemoryTaskOutput(request, { ...causal,
    causalExcerpts: [{ ...causal.causalExcerpts[0], start: 123 }] }), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  for (const field of ['retentionReason', 'stateFamily', 'canonicalKey']) {
    assert.throws(() => validateMemoryTaskOutput(request, { memories: [{ ...event, [field]: '' }] }));
  }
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
  assert.deepEqual(validateMemoryTaskOutput(repair, legacyRepair), repaired);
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
    assert.throws(() => validateMemoryTaskOutput(request, { entities: people(evidence), memories: [withEntity] }));
    assert.throws(() => validateMemoryTaskOutput(repair, { ...repairedEntity, entities: people(evidence) }));
  }
  const { kind: ignoredKind, ...entityWithoutKind } = observedEntity[0];
  assert.throws(() => validateMemoryTaskOutput(request, { entities: [entityWithoutKind], memories: [withEntity] }),
    { code: 'MEMORY_TASK_SCHEMA_INVALID' });
  await generator(repair);
  assert.deepEqual(modelOutputFields(payload), new Set(Object.keys(repair.schema.properties)));
  assert.throws(() => assertMemoryTaskRequest({ ...request, schemaName: 'long-term-memory-extraction-v2' }), /Unknown Memory task/);
});

test('extraction, repair, structure and relation use their registered owner contracts', () => {
  for (const schemaName of ['long-term-memory-extraction-v4']) {
    const request = { schemaName, schema: LONG_TERM_EXTRACTION_SCHEMA };
    validateMemoryTaskOutput(request, { memories: [] });
    assert.throws(() => validateMemoryTaskOutput(request, { memories: [{ content: 'unsupported' }] }));
  }
  const repair = { schemaName: 'long-term-memory-extraction-repair-v5', schema: LONG_TERM_EXTRACTION_REPAIR_SCHEMA };
  validateMemoryTaskOutput(repair, { results: [{ candidateIndex: 2, status: 'rejected', reason: 'No supporting source.' }] });
  validateMemoryTaskOutput(repair, { results: [] });
  assert.throws(() => validateMemoryTaskOutput(repair, { results: [{ candidateIndex: 2, status: 'repaired', memories: [] }] }));
  assert.throws(() => validateMemoryTaskOutput(repair, { results: [{ candidateIndex: 2, status: 'rejected', reason: '' }] }));
  assert.throws(() => validateMemoryTaskOutput(repair, { memories: [] }));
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
