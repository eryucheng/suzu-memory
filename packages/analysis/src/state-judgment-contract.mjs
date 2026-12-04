import { MEMORY_STATE_FAMILIES, RELATIONSHIP_DIMENSIONS,
  PREFERENCE_SCOPE_KINDS, PREFERENCE_BEHAVIOR_SIGNALS, KINSHIP_ROLE_ALIASES } from '@suzu-memory/core';

const object=(properties, required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const choices=values=>({type:'string',enum:values.split(' ')});
const array=items=>({type:'array',items});
const string={type:'string'};
const duration=choices('ongoing temporary one_time ended unknown');
const common={
  memoryId:string,sourceIds:array(string),
  verdict:choices('assertion evidence uncertain irrelevant protected'),
  targetMatch:choices('exact narrower broader contextual none unknown'),
  subjectMatch:choices('same other unknown'),
  basis:choices('self_report report record observation choice inference quotation unknown'),
  stance:choices('affirm deny neutral uncertain mixed conditional deprioritize'),
  time:choices('current past future temporary timeless unknown'),
  change:choices('none start update replace clarify progress narrow widen pause resume complete cancel end interrupt correct_attribution unknown'),
  value:string,scope:string,
  confidence:{type:'number',minimum:0,maximum:1},
  reason:string,
};
const extensions = language => ({
  goal:{intent:choices('wish considering intention plan commitment open_loop external_requirement none unknown'),
    phase:choices('active in_progress blocked paused completed cancelled abandoned historical future unknown'),
    responsibility:choices('subject shared other unknown')},
  condition:{conditionKind:choices('work health resource time institutional social environmental emotional other unknown'),
    effect:choices('constrains enables explains none unknown')},
  habit:{pattern:choices('single repeated habitual interrupted stopped none unknown'),
    regularity:choices('daily weekly occasional context_triggered irregular unknown'),
    constraint:choices('none work health resource institutional social other unknown')},
  identity:{sensitivity:choices('ordinary personal sensitive restricted credential unknown'),duration,values:array(object({value:string,scope:string,stance:choices('affirm deny uncertain'),sourceIds:array(string),change:choices('keep add replace remove unknown'),priorValueRef:string}))},
  preference:{scopeKind:{type:'string',enum:[...PREFERENCE_SCOPE_KINDS,'unknown']},
    signal:{type:'string',enum:[...PREFERENCE_BEHAVIOR_SIGNALS,'none','unknown']}},
  relationship:{relationType:{type:'string',enum:[...RELATIONSHIP_DIMENSIONS,'unknown'],
    description:language === 'en' ? 'Identify the dimension from the evidence. Use role for explicit kinship and boundary for an interpersonal limit.' : '按原话判定关系维度。明确亲属身份用 role，人际界限用 boundary。'},
    direction:choices('holder_to_counterpart counterpart_to_holder mutual_claim about_pair unknown'),
    roleCode: { type: 'string', enum: ['', ...[...KINSHIP_ROLE_ALIASES.keys()].map(role => role.replaceAll(' ', '_'))],
      description: language === 'en' ? 'The explicit kinship role of the counterpart. Use an empty string for other statements.' : '对端本人担任的明确亲属角色。其他陈述填空字符串。' },
    namingType: { ...choices('none counterpart_name same_person'), description: language === 'en'
      ? 'For relationType naming, use counterpart_name for a stated name or same_person for an explicit identity link. Use none otherwise.'
      : 'relationType 为 naming 时，陈述对端姓名用 counterpart_name，明确两人编号指向同一人用 same_person。其他用 none。' },
    samePerson: array(object({ person: string, sourceId: string,
      anchors: array(object({ person: string, quote: string })) })),
    duration},
  disposition:{pattern:choices('single repeated_single_context repeated_cross_context unknown'),
    constraint:choices('none external unknown')},
  affective_association:{triggerType:choices('person place event topic sensory object other unknown'),
    emotion:string,valence:choices('positive negative mixed neutral unknown'),intensity:choices('low medium high unknown'),
    pattern:choices('single repeated stable unknown')},
  capability:{proficiency:choices('novice basic competent advanced expert none unknown'),
    independence:choices('independent assisted tool_dependent not_applicable unknown'),dependency:string,
    pattern:choices('one_off repeated_claim stable_claim not_applicable unknown')},
  self_concept:{conceptType:choices('self_description role_identity narrative_theme personal_standard self_efficacy other unknown'),
    expression:choices('stable_self_definition reflective_reinterpretation unknown')},
});
const link=object({
  from:string,to:string,
  relation:choices('equivalent supports complements adds_value narrows broadens conflicts replaces unrelated unknown'),
  overlap:choices('exact partial none unknown'),
});
const formation=array(object({
  level:choices('selection_tendency situational_tolerance stable_preference no_conclusion'),
  supportIds:array(string),oppositionIds:array(string),reason:string,
}));

export const GENERAL_STATE_JUDGMENT_LANE = 'general';
const specialistFamilies = new Set(['identity', 'preference', 'relationship']);
const generalFamilies = MEMORY_STATE_FAMILIES.filter(family => !specialistFamilies.has(family));
export const isGeneralStateJudgmentFamily = family => generalFamilies.includes(family);

function schemasFor(language) {
  const familyFields = extensions(language);
  return Object.fromEntries(MEMORY_STATE_FAMILIES.map(family => {
    const fields = { ...common, ...familyFields[family] };
    const optional = family === 'identity' ? ['duration'] : family === 'relationship' ? ['roleCode', 'namingType', 'samePerson'] : [];
    const observation = object(fields, Object.keys(fields).filter(key => !optional.includes(key)));
    return [family, { description: 'Suzu state judgment lane ' + family, ...object({
      results: array(object({ taskId: string, matchRef: string, observations: array(observation), links: array(link),
        ...(family === 'preference' ? { formation } : {}) })),
    }) }];
  }));
}

const freeze = value => {
  for (const child of Object.values(value)) if (child && typeof child === 'object' && !Object.isFrozen(child)) freeze(child);
  return Object.freeze(value);
};

export const STATE_JUDGMENT_SCHEMA_NAME = 'memory-state-judgment-v1';
export const STATE_JUDGMENT_SCHEMAS = freeze(schemasFor('zh'));
const englishSchemas = freeze(schemasFor('en'));
const generalFields = {};
const generalExtensions = extensions('zh');
for (const family of generalFamilies) {
  for (const [field, schema] of Object.entries(generalExtensions[family] ?? {})) {
    const previous = generalFields[field];
    generalFields[field] = previous
      ? { ...schema, enum: [...new Set([...previous.enum, ...schema.enum])] }
      : schema;
  }
}
// The fixed wire schema lists the available fields once. The per-task parser
// below enforces the required fields and enum subsets of the declared family.
const generalSchema = freeze({
  description: 'Suzu state judgment lane general',
  ...object({ results: array(object({
    taskId: string, family: { type: 'string', enum: generalFamilies }, matchRef: string,
    observations: array(object({ ...common, ...generalFields }, Object.keys(common))), links: array(link),
  })) }),
});
const generalResultSchemas = freeze(Object.fromEntries(generalFamilies.map(family => {
  const { properties } = STATE_JUDGMENT_SCHEMAS[family].properties.results.items;
  return [family, object({ ...properties, family: { type: 'string', enum: [family] } })];
})));

export const stateJudgmentSchema = (family, language) => family === GENERAL_STATE_JUDGMENT_LANE ? generalSchema
  : (language === 'en' ? englishSchemas : STATE_JUDGMENT_SCHEMAS)[family];

function conforms(value, schema) {
  if (schema.enum) return schema.enum.includes(value);
  if (schema.type === 'array') return Array.isArray(value) && value.every(item => conforms(item, schema.items));
  if (schema.type === 'object') {
    return value != null && typeof value === 'object' && !Array.isArray(value)
      && schema.required.every(key => Object.hasOwn(value, key))
      && Object.entries(value).every(([key, child]) => Object.hasOwn(schema.properties, key)
        && ((child === null && !schema.required.includes(key)) || conforms(child, schema.properties[key])));
  }
  if (schema.type === 'integer') return Number.isSafeInteger(value);
  if (schema.type === 'number') return Number.isFinite(value) && value >= schema.minimum && value <= schema.maximum;
  return typeof value === schema.type;
}

export function readStateJudgmentResults(stateFamily, output, tasks) {
  return inspectStateJudgmentResults(stateFamily, output, tasks).results;
}

export const hasStateJudgmentResults = output => output != null && typeof output === 'object'
  && !Array.isArray(output) && Array.isArray(output.results);
export const STATE_JUDGMENT_CONTAINER_FAILURE = 'malformed-results-container';

export function inspectStateJudgmentResults(stateFamily, output, tasks) {
  const general = stateFamily === GENERAL_STATE_JUDGMENT_LANE;
  const schema = stateJudgmentSchema(stateFamily)?.properties.results.items;
  if (!schema) throw new Error('Unknown state judgment family.');
  const allowed = new Map(general ? tasks.map(({ taskId, family }) => [taskId, generalResultSchemas[family]])
    : tasks.map(taskId => [taskId, schema]));
  const results = new Map();
  const validTaskIds = [], missingTaskIds = [], invalidTaskIds = [], duplicateTaskIds = [];
  const malformedContainer = !hasStateJudgmentResults(output);
  const seen = new Map(), duplicates = new Set();
  if (!malformedContainer) for (const result of output.results) {
    const taskId = result?.taskId;
    if (!allowed.has(taskId)) continue;
    if (seen.has(taskId)) duplicates.add(taskId);
    else seen.set(taskId, result);
  }
  if (!malformedContainer) for (const [taskId, expected] of allowed) {
    if (duplicates.has(taskId)) duplicateTaskIds.push(taskId);
    else if (!seen.has(taskId)) missingTaskIds.push(taskId);
    else if (!expected || !conforms(seen.get(taskId), expected)) invalidTaskIds.push(taskId);
    else {
      results.set(taskId, seen.get(taskId));
      validTaskIds.push(taskId);
    }
  }
  return { results, malformedContainer, validTaskIds, missingTaskIds, invalidTaskIds, duplicateTaskIds };
}
