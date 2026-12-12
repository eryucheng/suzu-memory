import assert from 'node:assert/strict';
import test from 'node:test';
import { STATE_JUDGMENT_SCHEMAS, stateJudgmentSchema, inspectStateJudgmentResults } from '../src/index.mjs';
import { stateJudgmentPrompt } from '../src/state-judgment-batch.mjs';

test('general lane disposition.pattern description is aligned in zh/en and accepts omitted or valid disposition enums only', () => {
  const zhPattern = stateJudgmentSchema('general', 'zh').properties.results.items.properties.observations.items.properties.pattern;
  const enPattern = stateJudgmentSchema('general', 'en').properties.results.items.properties.observations.items.properties.pattern;
  const dispositionEnums = 'single/repeated_single_context/repeated_cross_context/unknown';

  assert.doesNotMatch(enPattern.description, /omit for disposition/iu);
  assert.doesNotMatch(enPattern.description, /task category/iu);
  assert.match(enPattern.description, /task family/u);
  assert.match(enPattern.description, /disposition is optional/u);
  assert.ok(enPattern.description.includes(dispositionEnums));

  assert.match(zhPattern.description, /disposition 可省略/u);
  assert.ok(zhPattern.description.includes(dispositionEnums));
  for (const value of dispositionEnums.split('/')) {
    assert.ok(zhPattern.enum.includes(value));
    assert.ok(enPattern.enum.includes(value));
  }

  const baseObservation = {
    verdict: 'assertion',
    targetMatch: 'exact',
    subjectMatch: 'same',
    basis: 'self_report',
    stance: 'affirm',
    time: 'current',
    change: 'none',
    value: '遇到突发变化先列清单',
    confidence: 0.9,
    constraint: 'none',
  };
  const check = observation => inspectStateJudgmentResults('general', {
    results: [{ taskId: 't1', family: 'disposition', observations: [observation] }],
  }, [{ taskId: 't1', family: 'disposition' }]);

  assert.deepEqual(check(baseObservation).validTaskIds, ['t1']);
  for (const value of ['single', 'repeated_single_context', 'repeated_cross_context', 'unknown']) {
    const inspected = check({ ...baseObservation, pattern: value });
    assert.deepEqual(inspected.validTaskIds, ['t1'], `expected valid disposition.pattern=${value}`);
    assert.equal(inspected.results.get('t1').observations[0].pattern, value);
  }
  for (const invalidValue of ['one_off', 'stable']) {
    const inspected = check({ ...baseObservation, pattern: invalidValue });
    assert.deepEqual(inspected.validTaskIds, []);
    assert.deepEqual(inspected.invalidTaskIds, ['t1']);
  }
});

test('general lane strips harmless null/empty sibling placeholder fields for all 9 families while keeping strict guardrails', () => {
  const base = {
    verdict: 'assertion',
    targetMatch: 'exact',
    subjectMatch: 'same',
    basis: 'self_report',
    stance: 'affirm',
    time: 'current',
    change: 'none',
    value: '稳定状态陈述',
    confidence: 0.9,
  };
  const familyCases = [
    { family: 'goal', own: { intent: 'plan', phase: 'active', responsibility: 'subject' }, siblings: { dependency: null, regularity: '', emotion: null, conceptType: '' } },
    { family: 'condition', own: { conditionKind: 'work', effect: 'constrains' }, siblings: { intent: null, pattern: '', valence: null } },
    { family: 'belief', own: {}, siblings: { pattern: null, intent: '', regularity: null, triggerType: '' } },
    { family: 'habit', own: { pattern: 'habitual', regularity: 'daily', constraint: 'none' }, siblings: { intent: null, effect: '', expression: null } },
    { family: 'disposition', own: { constraint: 'none' }, siblings: { regularity: '', intent: null, proficiency: '' } },
    { family: 'affective_association', own: { triggerType: 'place', emotion: '安心', valence: 'positive', intensity: 'medium', pattern: 'stable' }, siblings: { intent: null, conditionKind: '', dependency: '' } },
    { family: 'capability', own: { proficiency: 'competent', independence: 'independent', pattern: 'stable_claim' }, siblings: { phase: null, regularity: '', conceptType: null } },
    { family: 'self_concept', own: { conceptType: 'self_description', expression: 'stable_self_definition' }, siblings: { intent: '', constraint: null, emotion: '' } },
    { family: 'value', own: {}, siblings: { phase: null, regularity: '', proficiency: null, triggerType: '' } },
  ];

  const tasks = familyCases.map((entry, index) => ({ taskId: `t${index + 1}`, family: entry.family }));
  const results = familyCases.map((entry, index) => ({
    taskId: `t${index + 1}`,
    family: entry.family,
    observations: [{ ...base, ...entry.own, ...entry.siblings }],
  }));
  const inspected = inspectStateJudgmentResults('general', { results }, tasks);
  assert.deepEqual(inspected.invalidTaskIds, []);
  assert.deepEqual(inspected.validTaskIds, tasks.map(task => task.taskId));
  for (const [index, entry] of familyCases.entries()) {
    const normalizedRow = inspected.results.get(`t${index + 1}`).observations[0];
    for (const siblingKey of Object.keys(entry.siblings)) {
      assert.equal(Object.hasOwn(normalizedRow, siblingKey), false, `${entry.family} should strip sibling ${siblingKey}`);
    }
  }

  // Guardrails: non-empty sibling value, unknown key, and invalid own enum are strictly rejected.
  const nonEmptySibling = inspectStateJudgmentResults('general', {
    results: [{ taskId: 't1', family: 'belief', observations: [{ ...base, intent: 'plan' }] }],
  }, [{ taskId: 't1', family: 'belief' }]);
  assert.deepEqual(nonEmptySibling.invalidTaskIds, ['t1']);

  const unknownKey = inspectStateJudgmentResults('general', {
    results: [{ taskId: 't1', family: 'belief', observations: [{ ...base, bogus: null }] }],
  }, [{ taskId: 't1', family: 'belief' }]);
  assert.deepEqual(unknownKey.invalidTaskIds, ['t1']);

  const invalidOwnEnum = inspectStateJudgmentResults('general', {
    results: [{ taskId: 't1', family: 'disposition', observations: [{ ...base, constraint: 'none', pattern: 'one_off' }] }],
  }, [{ taskId: 't1', family: 'disposition' }]);
  assert.deepEqual(invalidOwnEnum.invalidTaskIds, ['t1']);
});

test('protected and irrelevant rows relax irrelevant family extension fields while preserving assertion and invalid-enum checks', () => {
  const common = {
    targetMatch: 'exact',
    subjectMatch: 'same',
    basis: 'self_report',
    stance: 'neutral',
    time: 'current',
    change: 'none',
    confidence: 0.9,
  };

  for (const [lane, family, extras] of [
    ['general', 'affective_association', { triggerType: null, emotion: '', valence: null }],
    ['general', 'goal', { intent: '', phase: null }],
    ['general', 'condition', { conditionKind: null, effect: '' }],
    ['identity', 'identity', { sensitivity: null }],
    ['relationship', 'relationship', { relationType: '', direction: null, duration: '' }],
    ['preference', 'preference', { scopeKind: '', signal: null }],
  ]) {
    const declarations = lane === 'general' ? [{ taskId: 't1', family }] : ['t1'];
    const wrap = row => ({
      results: [{ taskId: 't1', ...(lane === 'general' && { family }), observations: [row] }],
    });

    // protected omitting value & all family extensions
    const protectedOmitted = inspectStateJudgmentResults(lane, wrap({ ...common, verdict: 'protected' }), declarations);
    assert.deepEqual(protectedOmitted.validTaskIds, ['t1'], `${family} protected omitted should pass`);
    assert.equal(protectedOmitted.results.get('t1').observations[0].value, '');

    // protected with null/empty family extension placeholders
    const protectedPlaceholders = inspectStateJudgmentResults(lane, wrap({ ...common, verdict: 'protected', value: null, ...extras }), declarations);
    assert.deepEqual(protectedPlaceholders.validTaskIds, ['t1'], `${family} protected placeholders should pass`);
    assert.equal(protectedPlaceholders.results.get('t1').observations[0].value, '');

    // irrelevant omitting all family extensions
    const irrelevantOmitted = inspectStateJudgmentResults(lane, wrap({ ...common, verdict: 'irrelevant', value: '' }), declarations);
    assert.deepEqual(irrelevantOmitted.validTaskIds, ['t1'], `${family} irrelevant omitted should pass`);

    // irrelevant with null/empty family extension placeholders
    const irrelevantPlaceholders = inspectStateJudgmentResults(lane, wrap({ ...common, verdict: 'irrelevant', value: '', ...extras }), declarations);
    assert.deepEqual(irrelevantPlaceholders.validTaskIds, ['t1'], `${family} irrelevant placeholders should pass`);

    // assertion still strictly requires family extension fields
    const assertionMissing = inspectStateJudgmentResults(lane, wrap({ ...common, verdict: 'assertion', value: '有主张' }), declarations);
    assert.deepEqual(assertionMissing.invalidTaskIds, ['t1'], `${family} assertion missing extensions must fail`);
  }

  // identity (multi_item) irrelevant row omitting BOTH value and sensitivity passes
  const identityMultiIrrelevant = inspectStateJudgmentResults('identity', {
    results: [{ taskId: 't1', observations: [{ ...common, verdict: 'irrelevant' }] }],
  }, ['t1']);
  assert.deepEqual(identityMultiIrrelevant.validTaskIds, ['t1']);

  // protected row with invalid non-empty enum value is still rejected
  const invalidProtectedEnum = inspectStateJudgmentResults('general', {
    results: [{ taskId: 't1', family: 'goal', observations: [{ ...common, verdict: 'protected', phase: 'bad' }] }],
  }, [{ taskId: 't1', family: 'goal' }]);
  assert.deepEqual(invalidProtectedEnum.invalidTaskIds, ['t1']);
});

test('links and samePerson model schema descriptions and prompts are aligned in zh/en without altering compatibility schemas', () => {
  // links descriptions across lanes and languages
  for (const lane of ['general', 'goal', 'identity', 'preference', 'relationship']) {
    const zhLinks = stateJudgmentSchema(lane, 'zh').properties.results.items.properties.links;
    const enLinks = stateJudgmentSchema(lane, 'en').properties.results.items.properties.links;
    assert.match(zhLinks.description, /cN.*tN.*overlap/u);
    assert.match(enLinks.description, /cN.*tN.*overlap/u);
  }
  for (const lang of ['zh', 'en']) {
    const generalPrompt = stateJudgmentPrompt('general', lang);
    const goalPrompt = stateJudgmentPrompt('goal', lang);
    assert.match(generalPrompt, /cN.*tN/u);
    assert.match(generalPrompt, /eventRelation[\s\S]*links[\s\S]*exact/u);
    assert.match(goalPrompt, /eventRelation[\s\S]*links[\s\S]*exact/u);
  }

  // samePerson modelSchema descriptions in zh/en; compatibility schema unchanged
  for (const lang of ['zh', 'en']) {
    const obsProps = stateJudgmentSchema('relationship', lang).properties.results.items.properties.observations.items.properties;
    const samePerson = obsProps.samePerson;
    assert.ok(samePerson.description?.length > 0);
    assert.ok(samePerson.items.properties.person.description?.length > 0);
    assert.ok(samePerson.items.properties.sourceId.description?.length > 0);
    assert.ok(samePerson.items.properties.anchors.description?.length > 0);
    assert.ok(samePerson.items.properties.anchors.items.properties.person.description?.length > 0);
    assert.ok(samePerson.items.properties.anchors.items.properties.quote.description?.length > 0);
  }
  const compatSamePerson = STATE_JUDGMENT_SCHEMAS.relationship.properties.results.items.properties.observations.items.properties.samePerson;
  assert.equal(compatSamePerson.description, undefined);
  assert.equal(compatSamePerson.items.properties.person.description, undefined);
  assert.equal(compatSamePerson.items.properties.sourceId.description, undefined);
  assert.equal(compatSamePerson.items.properties.anchors.description, undefined);
  assert.equal(compatSamePerson.items.properties.anchors.items.properties.person.description, undefined);
  assert.equal(compatSamePerson.items.properties.anchors.items.properties.quote.description, undefined);
});
