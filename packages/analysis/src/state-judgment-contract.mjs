import { MEMORY_STATE_FAMILIES, RELATIONSHIP_DIMENSIONS,
  PREFERENCE_SCOPE_KINDS, PREFERENCE_BEHAVIOR_SIGNALS, KINSHIP_ROLE_ALIASES } from '@suzu-memory/core';

const object=(properties, required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const choices=values=>({type:'string',enum:values.split(' ')});
const array=items=>({type:'array',items});
const string={type:'string'};
const duration=choices('ongoing temporary one_time ended unknown');
const commonOptional = new Set(['memoryId', 'sourceIds', 'scope', 'reason']);
const familyOptional = {
  identity: ['value', 'duration', 'values'],
  preference: ['signal'],
  relationship: ['roleCode', 'namingType', 'samePerson'],
  disposition: ['pattern'],
  capability: ['dependency'],
};

function commonFields(language, { model = false } = {}) {
  const english = language === 'en';
  const fields = {
    memoryId: model ? { ...string, description: english ? 'Omit when the task has one memory; required when it has multiple.' : '任务仅 1 条记忆时省略；多条时必填。' } : string,
    sourceIds: model ? { ...array(string), description: english ? 'Omit when the memory has one source; list supporting source IDs when it has multiple.' : '记忆仅 1 个来源时省略；多来源时填支持判断的来源 ID。' } : array(string),
    verdict: choices('assertion evidence uncertain irrelevant protected'),
    targetMatch: choices('exact narrower broader contextual none unknown'),
    subjectMatch: choices('same other unknown'),
    basis: choices('self_report report record observation choice inference quotation unknown'),
    stance: choices('affirm deny neutral uncertain mixed conditional deprioritize'),
    time: choices('current past future temporary timeless unknown'),
    change: choices('none start update replace clarify progress narrow widen pause resume complete cancel end interrupt correct_attribution unknown'),
    value: string,
    scope: model ? { ...string, description: english ? 'State explicit object, setting, usage context, period, or exception; omit when unstated.' : '原话明确限定对象、场景、用途、时段或例外时填写；无限定省略。' } : string,
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    ...(model ? {} : { reason: string }),
  };
  return fields;
}

const extensions = (language, { model = false } = {}) => {
  const english = language === 'en';
  return {
    goal:{intent:choices('wish considering intention plan commitment open_loop external_requirement none unknown'),
      phase:choices('active in_progress blocked paused completed cancelled abandoned historical future unknown'),
      responsibility:choices('subject shared other unknown')},
    condition:{conditionKind:choices('work health resource time institutional social environmental emotional other unknown'),
      effect:choices('constrains enables explains none unknown')},
    habit:{pattern:choices('single repeated habitual interrupted stopped none unknown'),
      regularity:choices('daily weekly occasional context_triggered irregular unknown'),
      constraint:choices('none work health resource institutional social other unknown')},
    identity:{
      ...(model && { value: { ...string, description: english
        ? 'For single or sequence fields; when identityField is name or alias, put only the bare name, alias, or title itself and move usage context/setting to scope; omit for multi_item fields.'
        : '单值或顺序字段填写；identityField 为 name 或 alias 时只写姓名、别名或称号本体，使用场景与用途拆入 scope；multi_item 字段省略。' } }),
      sensitivity:choices('ordinary personal sensitive restricted credential unknown'),duration,
      values:{ ...array(object({
        value: model ? { ...string, description: english
          ? 'Item value; when identityField is name or alias, put only the bare name, alias, or title itself, or "" when removing.'
          : '该项取值；identityField 为 name 或 alias 时只写姓名、别名或称号本体，停用时填 ""。' } : string,
        scope: model ? { ...string, description: english
          ? 'Explicit usage context, setting, or qualifier for this item; omit when unstated.'
          : '该项明确的使用场景、用途或限定条件；无限定省略。' } : string,
        stance:choices('affirm deny uncertain'), sourceIds:array(string),
        change:choices('keep add replace remove unknown'), priorValueRef:string,
      }, ['value', 'stance', 'change'])),
      ...(model && { description: english ? 'For multi_item fields only; omit for single-value fields.' : '仅 multi_item 字段填写；单值字段省略。' }) }},
    preference:{scopeKind:{type:'string',enum:[...PREFERENCE_SCOPE_KINDS,'unknown']},
      signal:{type:'string',enum:[...PREFERENCE_BEHAVIOR_SIGNALS,'none','unknown'],
        ...(model && { description: english ? 'For behavioral evidence only; omit for explicit self-reports or when no signal applies.' : '仅行为旁证填写；明确自述或无信号省略。' })}},
    relationship:{relationType:{type:'string',enum:[...RELATIONSHIP_DIMENSIONS,'unknown'],
      description:english ? 'Identify the dimension from the evidence. Use role for explicit kinship and boundary for an interpersonal limit.' : '按原话判定关系维度。明确亲属身份用 role，人际界限用 boundary。'},
      direction:choices('holder_to_counterpart counterpart_to_holder mutual_claim about_pair unknown'),
      roleCode: { type: 'string', enum: ['', ...[...KINSHIP_ROLE_ALIASES.keys()].map(role => role.replaceAll(' ', '_'))],
        description: english ? 'The explicit kinship role of the counterpart. Omit for other statements.' : '对端本人担任的明确亲属角色；其他陈述省略。' },
      namingType: { ...choices('none counterpart_name same_person'), description: english
        ? 'For relationType naming, use counterpart_name for a stated name or same_person for an explicit identity link. Omit otherwise.'
        : 'relationType 为 naming 时，陈述对端姓名用 counterpart_name，明确两人编号指向同一人用 same_person；其他省略。' },
      samePerson: {
        ...array(object({
          person: model ? { ...string, description: english
            ? 'Person reference (P#) of the other entity identified as the same person as counterpart (must differ from both holder and counterpart).'
            : '与 counterpart 指向同一人的另一人物编号（P#，不可与 holder 或 counterpart 相同）。' } : string,
          sourceId: model ? { ...string, description: english
            ? 'Cited source ID (s#) containing the explicit same-person evidence (must be within this observation\'s sourceIds).'
            : '包含两人等同依据的来源编号（须在当前观测引用的 sourceIds 内）。' } : string,
          anchors: {
            ...array(object({
              person: model ? { ...string, description: english
                ? 'Person reference (P#) denoted by this quote (either counterpart or samePerson.person).'
                : '该段引文指代的人物编号（P#，须为 counterpart 或 samePerson.person 之一）。' } : string,
              quote: model ? { ...string, description: english
                ? 'Verbatim name or form of address appearing in sourceId.'
                : 'sourceId 原话中逐字出现的称呼或姓名片段。' } : string,
            })),
            ...(model && { description: english
              ? 'Exactly two non-overlapping verbatim anchors from sourceId, one for counterpart and one for samePerson.person.'
              : '恰好 2 条互不重叠的字面原话锚点，分别对应 counterpart 与 samePerson.person。' }),
          },
        })),
        ...(model && { description: english
          ? 'Include one entry only when namingType is same_person; omit otherwise.'
          : '仅 namingType 为 same_person 时填写（含 1 项）；其他省略。' }),
      },
      duration},
    disposition:{pattern:choices('single repeated_single_context repeated_cross_context unknown'),
      constraint:choices('none external unknown')},
    affective_association:{triggerType:choices('person place event topic sensory object other unknown'),
      emotion:string,valence:choices('positive negative mixed neutral unknown'),intensity:choices('low medium high unknown'),
      pattern:choices('single repeated stable unknown')},
    capability:{proficiency:choices('novice basic competent advanced expert none unknown'),
      independence:choices('independent assisted tool_dependent not_applicable unknown'),
      dependency: model ? { ...string, description: english ? 'Name external human or tool dependency when required; omit when independent.' : '有外部人或工具依赖时填写；独立完成省略。' } : string,
      pattern:choices('one_off repeated_claim stable_claim not_applicable unknown')},
    self_concept:{conceptType:choices('self_description role_identity narrative_theme personal_standard self_efficacy other unknown'),
      expression:choices('stable_self_definition reflective_reinterpretation unknown')},
  };
};

function linkSchema(language, { model = false } = {}) {
  const english = language === 'en';
  return object({
    from: model ? { ...string, description: english ? 'Omit when the task has one memory; required when it has multiple.' : '任务仅 1 条记忆时省略；多条时必填。' } : string,
    to: string,
    relation: choices('equivalent supports complements adds_value narrows broadens conflicts replaces unrelated unknown'),
    overlap: choices('exact partial none unknown'),
  }, ['to', 'relation', 'overlap']);
}

function formationSchema(language, { model = false } = {}) {
  const english = language === 'en';
  return {
    ...array(object({
      level: choices('selection_tendency situational_tolerance stable_preference no_conclusion'),
      supportIds: array(string),
      oppositionIds: array(string),
      ...(model ? {} : { reason: string }),
    }, ['level', 'supportIds'])),
    ...(model && { description: english ? 'Include only when a preference conclusion is supported; omit otherwise.' : '仅可形成偏好结论时填写；无结论省略。' }),
  };
}

export const GENERAL_STATE_JUDGMENT_LANE = 'general';
const specialistFamilies = new Set(['identity', 'preference', 'relationship']);
const generalFamilies = MEMORY_STATE_FAMILIES.filter(family => !specialistFamilies.has(family));
export const isGeneralStateJudgmentFamily = family => generalFamilies.includes(family);

function resultFields(language, observation, { model = false, preference = false, general = false } = {}) {
  const english = language === 'en';
  const family = general ? (model ? {
    type: 'string', enum: generalFamilies,
    description: english
      ? 'Copy the task family first, then include all required extension fields for that family.'
      : '先复制本任务的 family，再据此填写该 family 必填的扩展字段。',
  } : { type: 'string', enum: generalFamilies }) : null;
  const matchRef = model ? { ...string, description: english
    ? 'Set cN for a matching candidate, tN for an earlier task, or ambiguous if unresolved; omit for a new state.'
    : '匹配已有候选填 cN 或更早任务 tN，不确定填 ambiguous；独立新状态省略。' } : string;
  const links = { ...array(linkSchema(language, { model })),
    ...(model && { description: english
      ? 'When matchRef cites a cN or tN, include the link to that target with its relation and overlap (use exact when completing, cancelling, ending, or explicitly replacing the prior state); omit only when no relationship applies.'
      : '匹配已有 cN 或 tN 时，填写当前记忆与该目标的关系及 overlap（完成、取消、结束或明确替换旧状态填 exact）；独立新状态无关系时省略。' }) };
  return {
    taskId: string,
    ...(family ? { family } : {}),
    matchRef,
    observations: array(observation),
    links,
    ...(preference ? { formation: formationSchema(language, { model }) } : {}),
  };
}

function schemasFor(language, { model = false } = {}) {
  const baseCommon = commonFields(language, { model });
  const familyFields = extensions(language, { model });
  const requiredCommon = Object.keys(baseCommon).filter(key => !commonOptional.has(key));
  const perFamily = Object.fromEntries(MEMORY_STATE_FAMILIES.map(family => {
    const fields = { ...baseCommon, ...familyFields[family] };
    const optional = new Set([...commonOptional, ...(familyOptional[family] || [])]);
    const observation = object(fields, Object.keys(fields).filter(key => !optional.has(key)));
    return [family, { description: 'Suzu state judgment lane ' + family, ...object({
      results: array(object(resultFields(language, observation, { model, preference: family === 'preference' }), ['taskId', 'observations'])),
    }) }];
  }));
  const mergedGeneralFields = {};
  for (const family of generalFamilies) {
    for (const [field, schema] of Object.entries(familyFields[family] ?? {})) {
      const previous = mergedGeneralFields[field];
      mergedGeneralFields[field] = previous
        ? { ...schema, enum: [...new Set([...previous.enum, ...schema.enum])] }
        : schema;
    }
  }
  if (model) {
    const english = language === 'en';
    mergedGeneralFields.pattern = {
      ...mergedGeneralFields.pattern,
      description: english
        ? 'Use only values allowed for the task family (habit uses single/repeated/habitual/interrupted/stopped/none/unknown; disposition is optional and uses single/repeated_single_context/repeated_cross_context/unknown; affective_association uses single/repeated/stable/unknown; capability uses one_off/repeated_claim/stable_claim/not_applicable/unknown).'
        : '按本任务 family 选用对应枚举（habit 用 single/repeated/habitual/interrupted/stopped/none/unknown；disposition 可省略，填写时用 single/repeated_single_context/repeated_cross_context/unknown；affective_association 用 single/repeated/stable/unknown；capability 用 one_off/repeated_claim/stable_claim/not_applicable/unknown）。',
    };
    mergedGeneralFields.regularity = {
      ...mergedGeneralFields.regularity,
      description: english ? 'For habit only; omit for other families.' : '仅 habit 填写；其他 family 省略。',
    };
    mergedGeneralFields.constraint = {
      ...mergedGeneralFields.constraint,
      description: english
        ? 'For habit use none/work/health/resource/institutional/social/other/unknown; for disposition use only none/external/unknown.'
        : 'habit 用 none/work/health/resource/institutional/social/other/unknown；disposition 只用 none/external/unknown。',
    };
  }
  // The fixed wire schema lists the available fields once. The per-task parser
  // below enforces the required fields and enum subsets of the declared family.
  perFamily[GENERAL_STATE_JUDGMENT_LANE] = {
    description: 'Suzu state judgment lane general',
    ...object({ results: array(object(
      resultFields(language, object({ ...baseCommon, ...mergedGeneralFields }, requiredCommon), { model, general: true }),
      model ? ['taskId', 'family', 'observations'] : ['taskId', 'observations'],
    )) }),
  };
  return perFamily;
}

const freeze = value => {
  for (const child of Object.values(value)) if (child && typeof child === 'object' && !Object.isFrozen(child)) freeze(child);
  return Object.freeze(value);
};

export const STATE_JUDGMENT_SCHEMA_NAME = 'memory-state-judgment-v1';
const compatibilitySchemas = freeze(schemasFor('zh', { model: false }));
export const STATE_JUDGMENT_SCHEMAS = freeze(Object.fromEntries(MEMORY_STATE_FAMILIES.map(family => [family, compatibilitySchemas[family]])));
const generalSchema = compatibilitySchemas[GENERAL_STATE_JUDGMENT_LANE];
const chineseModelSchemas = freeze(schemasFor('zh', { model: true }));
const englishModelSchemas = freeze(schemasFor('en', { model: true }));
const generalResultSchemas = freeze(Object.fromEntries(generalFamilies.map(family => {
  const { properties, required } = STATE_JUDGMENT_SCHEMAS[family].properties.results.items;
  return [family, object({ ...properties, family: { type: 'string', enum: [family] } }, required)];
})));
const commonFieldNames = new Set(Object.keys(commonFields('zh')));
const mergedGeneralFieldNames = new Set(
  Object.keys(generalSchema.properties.results.items.properties.observations.items.properties)
    .filter(key => !commonFieldNames.has(key)),
);
const requiredCommonFieldSet = new Set(
  Object.keys(commonFields('zh')).filter(key => !commonOptional.has(key)),
);
const requiredProtectedCommonFieldSet = new Set(
  [...requiredCommonFieldSet].filter(key => key !== 'value'),
);
const familyObservationSchemas = freeze(Object.fromEntries(MEMORY_STATE_FAMILIES.map(family => {
  const observation = STATE_JUDGMENT_SCHEMAS[family].properties.results.items.properties.observations.items;
  return [family, {
    default: observation,
    irrelevant: object(observation.properties, observation.required.filter(key => requiredCommonFieldSet.has(key))),
    protected: object(observation.properties, observation.required.filter(key => requiredProtectedCommonFieldSet.has(key))),
  }];
})));

export const stateJudgmentSchema = (family, language) => {
  if (!language) return family === GENERAL_STATE_JUDGMENT_LANE ? generalSchema : STATE_JUDGMENT_SCHEMAS[family];
  const schemas = language === 'en' ? englishModelSchemas : chineseModelSchemas;
  return schemas[family];
};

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

function observationSchemaForRow(row, observationSchemas) {
  if (row?.verdict === 'protected') return observationSchemas.protected;
  if (row?.verdict === 'irrelevant') return observationSchemas.irrelevant;
  return observationSchemas.default;
}

function conformsTaskResult(value, schema, family) {
  const observationSchemas = familyObservationSchemas[family];
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!schema.required.every(key => Object.hasOwn(value, key))) return false;
  return Object.entries(value).every(([key, child]) => {
    if (!Object.hasOwn(schema.properties, key)) return false;
    if (child === null && !schema.required.includes(key)) return true;
    if (key === 'observations' && observationSchemas) {
      return Array.isArray(child) && child.every(row => conforms(row, observationSchemaForRow(row, observationSchemas)));
    }
    return conforms(child, schema.properties[key]);
  });
}

export function readStateJudgmentResults(stateFamily, output, tasks) {
  return inspectStateJudgmentResults(stateFamily, output, tasks).results;
}

export const hasStateJudgmentResults = output => output != null && typeof output === 'object'
  && !Array.isArray(output) && Array.isArray(output.results);
export const STATE_JUDGMENT_CONTAINER_FAILURE = 'malformed-results-container';

const habitExternalConstraints = new Set(['work', 'health', 'resource', 'institutional', 'social', 'other']);
const habitOnlyPatterns = new Set(['repeated', 'habitual', 'interrupted', 'stopped', 'none']);
const habitRegularities = new Set(['daily', 'weekly', 'occasional', 'context_triggered', 'irregular', 'unknown']);

function normalizeFamilyResult(family, result, { general = false } = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)
    || !Array.isArray(result.observations)) return result;
  const familyProps = familyObservationSchemas[family]?.default.properties;
  if (!familyProps) return result;
  let changed = false;
  const observations = result.observations.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    let next = row;
    const clone = () => (next === row ? (changed = true, next = { ...row }) : next);
    if (general) {
      for (const [key, val] of Object.entries(row)) {
        if (mergedGeneralFieldNames.has(key) && !Object.hasOwn(familyProps, key) && (val === null || val === '')) {
          delete clone()[key];
        }
      }
    }
    if (family === 'disposition') {
      if (habitExternalConstraints.has(next.constraint)) clone().constraint = 'external';
      if (habitOnlyPatterns.has(next.pattern)) delete clone().pattern;
      if (Object.hasOwn(next, 'regularity')
        && (next.regularity === null || next.regularity === '' || habitRegularities.has(next.regularity))) {
        delete clone().regularity;
      }
    } else if (family === 'habit' && next.constraint === 'external') {
      clone().constraint = 'other';
    }
    if (next.verdict === 'protected' || next.verdict === 'irrelevant') {
      for (const [key, val] of Object.entries(next)) {
        if (!commonFieldNames.has(key) && Object.hasOwn(familyProps, key) && (val === null || val === '')) {
          delete clone()[key];
        }
      }
      if (next.verdict === 'protected' && (!Object.hasOwn(next, 'value') || next.value === null)) {
        clone().value = '';
      }
    }
    for (const key of familyOptional[family] || []) {
      if (familyProps[key]?.enum && Object.hasOwn(next, key) && next[key] === '') {
        delete clone()[key];
      }
    }
    return next;
  });
  return changed ? { ...result, observations } : result;
}

export function inspectStateJudgmentResults(stateFamily, output, tasks) {
  const general = stateFamily === GENERAL_STATE_JUDGMENT_LANE;
  const schema = stateJudgmentSchema(stateFamily)?.properties.results.items;
  if (!schema) throw new Error('Unknown state judgment family.');
  const allowed = new Map(general ? tasks.map(({ taskId, family }) => [taskId, { family, schema: generalResultSchemas[family] }])
    : tasks.map(taskId => [taskId, { family: stateFamily, schema }]));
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
    else {
      const normalized = expected?.schema ? normalizeFamilyResult(expected.family, seen.get(taskId), { general }) : seen.get(taskId);
      if (!expected?.schema || !conformsTaskResult(normalized, expected.schema, expected.family)) invalidTaskIds.push(taskId);
      else {
        results.set(taskId, normalized);
        validTaskIds.push(taskId);
      }
    }
  }
  return { results, malformedContainer, validTaskIds, missingTaskIds, invalidTaskIds, duplicateTaskIds };
}
