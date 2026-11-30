import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ENTITY_KINDS,
  DIRECT_INGESTION_MEMORY_KINDS,
  STATE_IDENTITY_FIELDS,
  STATE_IDENTITY_FIELD_CARDINALITIES,
  RELATIONSHIP_DIMENSIONS,
  DEFAULT_MEMORY_TIME_ZONE,
  EVIDENCE_MODES,
  MEMORY_ACTOR_ROLES,
  MEMORY_KIND_DEFINITIONS,
  MEMORY_STATE_FAMILIES,
  MEMORY_STATE_FAMILY_DEFINITIONS,
  REALITY_STATES,
  REVISION_ACTIONS,
  TEMPORAL_STATES,
  entityNameKey, personRoleCode, KINSHIP_ROLE_ALIASES, personModelTable,
  isMemoryKindAllowedForStateFamily,
  isStatefulMemoryKind,
  timestampInTimeZone,
} from "@suzu-memory/core";
import { collectExtractionActors, extractionParticipantNameKey, resolveExtractionActor, resolveExtractionSpeaker } from './participant-identity.mjs';
import { createExtractionPersonModel, anchorExtractionPerson, extractionPersonText } from './person-model.mjs';
import { EXTRACTION_MODEL_CALENDAR_TIME, normalizeExtractionTime, resolveExtractionCalendarTime } from './temporal-evidence.mjs';
import { decodeExtractionEvidence, formatExtractionEvidence, EXTRACTION_MODEL_EVIDENCE, EXTRACTION_MODEL_DATE } from './evidence-references.mjs';
import { extractionJsonText, recoverStructuredDraft } from './structured-draft.mjs';
import { RELATIONSHIP_JUDGMENT, normalizeExtractionRelationshipJudgment,
  validateExtractionRelationshipJudgment } from './relationship-judgment.mjs';

const GENERATED_ACTOR_ROLES = MEMORY_ACTOR_ROLES.filter(role => !['subject', 'speaker'].includes(role));
const PERSONAL_ENTITY_KINDS = new Set(['person', 'agent']);
const ACTOR_ENTITY_KINDS = new Set([...PERSONAL_ENTITY_KINDS, 'animal', 'organization']);
const GENERATED_EVIDENCE_MODES = EVIDENCE_MODES.filter(mode => ['explicit', 'observed', 'inferred'].includes(mode));
const objectSchema = properties => ({ type: 'object', additionalProperties: false,
  properties, required: Object.keys(properties) });
const text = { type: 'string', minLength: 1 };
const stateKey = { ...text, description: '按状态的维度、对象和适用范围命名的简短稳定键。' };
const stateLabel = { ...text, description: '概括这项人物信息的简短命题。' };
const memoryContentDescription = '写独立可读的正文。people 中的人用 ⟦P1⟧ 指称；原话引文保留字面文字。';
const score = { type: 'number', minimum: 0, maximum: 1 };
const person = { type: 'object', anyOf: [
  objectSchema({ ref: { type: 'string', pattern: '^[PE][1-9][0-9]*$' } }),
  objectSchema({ name: text }),
] };
const objectTarget = { type: 'object', anyOf: [...person.anyOf, objectSchema({ world: text })],
  description: '人物用 ref 或 name。事件、事物、声响等非人物对象用 world。' };
const subject = { type: 'object', anyOf: [...person.anyOf, objectSchema({
  scope: { type: 'string', enum: ['shared', 'world', 'unknown'] }, name: { type: 'string' },
})], description: '本批人物用 P。其他人物及参与行动的动物、组织用已声明的 E。共同主体、世界或未知主体使用 scope。状态填写实际主体，共同参与的约定属于事件。' };
const TARGET_PROPERTIES = {
  identity: {
    identityField: { type: 'string', enum: STATE_IDENTITY_FIELDS,
      description: '主体本人的身份维度。occupation 包括在职、曾任及退休前的职业。relationship_status 表示婚恋状态。' },
    fieldCardinality: { type: 'string', enum: STATE_IDENTITY_FIELD_CARDINALITIES,
      description: 'single=同一时间和范围内单值，婚恋状态使用此值；multi_item=可同时成立多项；sequence=按时间排列的经历。' },
  },
  belief: { object: objectTarget },
  relationship: { counterpart: { ...person, description: '关系中不同于 subject 的另一名参与者。' },
    dimension: { type: 'string', enum: RELATIONSHIP_DIMENSIONS, description: '亲属填 role，姓名或称谓约定填 naming，人际界限填 boundary，同事等社会关系填 other。' },
    roleCode: { type: 'string', enum: ['', ...[...KINSHIP_ROLE_ALIASES.keys()].map(role => role.replaceAll(' ', '_'))],
      description: '对端本人担任的明确亲属角色。其他陈述填空字符串。' }, judgment: RELATIONSHIP_JUDGMENT },
  affective_association: { trigger: objectTarget },
};
const optionalTargetFields = ['roleCode', 'judgment'];
const targetSchema = properties => {
  const schema = objectSchema(properties);
  return { ...schema, required: schema.required.filter(key => !optionalTargetFields.includes(key)) };
};
const viewpointTarget = { anyOf: [objectSchema(TARGET_PROPERTIES.belief), { type: 'null' }],
  description: '明确谈到的对象。对象不明确时填 null。' };
// The core ontology owns legal kind/family combinations. The wire category
// selects one combination; storage identity remains with state matching.
const CATEGORIES = Object.fromEntries([
  ...DIRECT_INGESTION_MEMORY_KINDS.filter(kind => !isStatefulMemoryKind(kind))
    .map(kind => [kind, { kind, stateFamily: 'not_applicable' }]),
  ...MEMORY_STATE_FAMILIES.flatMap(stateFamily => DIRECT_INGESTION_MEMORY_KINDS
    .filter(kind => isMemoryKindAllowedForStateFamily(kind, stateFamily))
    .map(kind => [stateFamily === 'goal' ? kind : stateFamily, { kind, stateFamily }])),
]);
const categoryField = categories => ({ type: 'string', enum: categories,
  description: categories.map(category => `${category}=${category === 'event' ? '需后续沿用的决定、约定、方案或持续事项的新进展，以及原话明确讲述的独立经历或已发生的具体变化'
    : category === 'reflection' ? MEMORY_KIND_DEFINITIONS.reflection.description : category === 'plan' ? '未来打算'
      : category === 'commitment' ? '已答应的责任' : category === 'open_loop' ? '尚待跟进的事项'
        : category === 'habit' ? '原文明示频率或条件的重复行为规律'
          : category === 'disposition' ? '明确自述或跨情境的多次行为支持的稳定倾向'
        : MEMORY_STATE_FAMILY_DEFINITIONS[CATEGORIES[category].stateFamily].description}`).join('；') });
const classificationBranches = [
  objectSchema({ category: categoryField(['event']) }),
  { ...objectSchema({ category: categoryField(['reflection']), key: { type: 'string', description: '同一反思的稳定键；新反思可留空。' },
    target: viewpointTarget }), required: ['category', 'key'] },
  ...Object.entries(TARGET_PROPERTIES).map(([category, properties]) => objectSchema({
    category: categoryField([category]), key: stateKey, label: stateLabel, target: targetSchema(properties),
  })),
  objectSchema({ category: categoryField(Object.keys(CATEGORIES).filter(category =>
    isStatefulMemoryKind(CATEGORIES[category].kind) && !TARGET_PROPERTIES[category])), key: stateKey, label: stateLabel }),
];

function clean(value) {
  return String(value ?? "").trim();
}

export function normalizeExtractionLanguage(value) {
  const normalized = clean(value).toLowerCase();
  if (["zh", "zh-cn", "chinese", "中文", "汉语"].includes(normalized)) return "zh";
  if (["en", "en-us", "en-gb", "english", "英语"].includes(normalized)) return "en";
  if (["mixed", "bilingual", "双语", "中英混合"].includes(normalized)) return "mixed";
  if (normalized === 'unknown') return 'unknown';
  return "";
}

/** Set a default for a complete text using Han characters and English words. */
export function detectExtractionLanguage(value) {
  const text = String(value || "");
  const han = (text.match(/\p{Script=Han}/gu) || []).length;
  const latin = (text.match(/[A-Za-z]+/gu) || []).length;
  if (!han && !latin) return "unknown";
  if (!han) return "en";
  if (!latin) return "zh";
  const smallerShare = Math.min(han, latin) / (han + latin);
  // Treat substantial text in both scripts as mixed.
  return smallerShare >= 0.25 ? "mixed" : han > latin ? "zh" : "en";
}

export function extractionContextLanguage(records, textOf = record => record.text, languageOf = record => record.outputLanguage) {
  const languages = new Set();
  const unlabelled = [];
  for (const record of records) {
    const language = normalizeExtractionLanguage(languageOf(record));
    if (language) {
      if (language !== 'unknown') languages.add(language);
    } else {
      unlabelled.push(textOf(record));
    }
  }
  if (unlabelled.length) {
    const language = detectExtractionLanguage(unlabelled.join('\n'));
    if (language !== 'unknown') languages.add(language);
  }
  return languages.size > 1 ? 'mixed' : [...languages][0] || 'unknown';
}

function archiveWindowLanguage(window, messages) {
  const declared = normalizeExtractionLanguage(
    window?.sourceLanguage || window?.outputLanguage || window?.language,
  );
  if (declared && declared !== 'unknown') return declared;
  return extractionContextLanguage(messages, message => message.text,
    message => normalizeExtractionLanguage(message.sourceLanguage) === 'unknown' ? '' : message.sourceLanguage);
}

function roleLabel(role, language) {
  if (language === "en") return role === "assistant" ? "Agent" : "User";
  if (language === "mixed") return role === "assistant" ? "agent" : "user";
  return role === "assistant" ? "我" : "对方";
}

const OUTPUT_LANGUAGE_NAMES = new Map([
  ['zh', '中文'],
  ['en', 'English'],
]);

export function extractionOutputLanguage(language) {
  const name = OUTPUT_LANGUAGE_NAMES.get(language);
  return name ? `沿用直接证据的语言，语种不清时用${name}` : '沿用直接证据的语言';
}

export function assignMemoryRefs(messages = [], start = 1) {
  return messages.map((message, index) => ({
    ...message,
    memoryRef: `M${String(start + index).padStart(4, "0")}`,
  }));
}

function formatMessages(messages, {
  includeRefs = false,
  language = "unknown",
  participants = [],
  personModel,
  timeZone = DEFAULT_MEMORY_TIME_ZONE,
  evidenceReferences,
} = {}) {
  const modelLines = [];
  const input = messages.map((message) => {
    const source = message.eventSource;
    const participant = resolveExtractionSpeaker(message, participants);
    const context = source ? { spaceId: source.spaceId, spaceKind: source.topology?.spaceKind || source.topology?.kind } : null;
    const header = `${includeRefs ? `[${message.memoryRef}] ` : ""}[${timestampInTimeZone(message.timestamp, timeZone) || message.timestamp || ""}] ${
      message.worldFrame ? `[world=${message.worldFrame}:${message.worldId || "primary"}] ` : ""
    }${language === "mixed" && message.sourceLanguage && message.sourceLanguage !== "unknown"
      ? `[source-language=${message.sourceLanguage}] ` : ""
    }${context ? `[来源 ${JSON.stringify(context)}] ` : ""}${participant ? personModel.reference(participant) : source?.sender.name || roleLabel(message.role, language)}${
      source && message.knownAt && message.knownAt !== message.occurredAt ? ` [获知时间=${timestampInTimeZone(message.knownAt, timeZone) || message.knownAt}]` : ''
    }：`;
    if (evidenceReferences) modelLines.push(header + formatExtractionEvidence(String(message.text), message.memoryRef, evidenceReferences));
    return header + message.text;
  }).join("\n\n");
  return { input, modelInput: modelLines.join("\n\n") };
}

export const EXTRACTION_ENTITY_SCHEMA = { ...objectSchema({
  ref: { type: 'string', pattern: '^E[1-9][0-9]*$' }, kind: { type: 'string', enum: ENTITY_KINDS }, name: text,
  aliases: { type: 'array', items: text, description: '原文明确提供的其他名称。' },
  evidence: { ...objectSchema({ sourceRef: text, quote: text }),
    description: '本窗口内出现新人物姓名或称谓的消息编号，以及该姓名或称谓的原文。' },
}), required: ['ref', 'kind', 'name', 'aliases'] };
const entityArray = { type: ['array', 'null'], items: EXTRACTION_ENTITY_SCHEMA,
  description: '本批可持续指代的人物、地点、组织、物品等；同一对象声明一次，记忆用 E 编号引用。' };

export function decodeExtractionEntities(entities) {
  if (!Array.isArray(entities)) return entities;
  return entities.map(entity => {
    if (!entity || typeof entity !== 'object' || Array.isArray(entity)) return entity;
    return Object.fromEntries(Object.entries(entity).filter(([field, value]) => Object.hasOwn(EXTRACTION_ENTITY_SCHEMA.properties, field) && (field !== 'evidence' || value != null)));
  });
}

const absoluteExtractionTime = { type: 'object', additionalProperties: false, required: [], properties: {
  date: { type: ['string', 'null'], description: '原文已确定到日的事发日期 YYYY-MM-DD。' },
  start: { type: ['string', 'null'], description: '原文明示的发生时刻，带 UTC 偏移的 ISO 8601。' },
  end: { type: ['string', 'null'], description: '原文明示的结束时刻，带 UTC 偏移的 ISO 8601。' },
} };
export const LONG_TERM_EXTRACTION_SCHEMA = Object.freeze({ ...objectSchema({
  entities: entityArray,
  causalExcerpts: { type: ['array', 'null'], items: objectSchema({
    sourceRef: { type: 'string', pattern: '^M[0-9]{4}$' },
    start: { type: 'string', minLength: 1 }, end: { type: 'string', minLength: 1 },
  }) },
  memories: { type: 'array', description: '本批新增记忆。保留已确定的事项结果、实际进展、明确约定、人物事实和可独立追溯的经历。没有符合条件的信息时返回空数组。', items: { ...objectSchema({
    title: { type: 'string', description: '简短具体的标题，用 ⟦P1⟧ 指称 people 表内人物。' },
    content: { ...text, description: `${memoryContentDescription}；文字字段遵循窗口指定的输出语言。` },
    classification: { type: 'object', description: '按 category 对应的分支填写类型、稳定键、命题和目标对象。', anyOf: classificationBranches },
    entityRefs: { type: ['array', 'null'], items: { type: 'string', pattern: '^E[1-9][0-9]*$' }, description: '本条明确涉及的实体编号。' },
    subject,
    actors: { type: 'array', description: '有直接证据的人物角色；无法确定的条目省略。', items: objectSchema({
      role: { type: 'string', enum: GENERATED_ACTOR_ROLES,
        description: 'experiencer=经历者；observer=直接观察者；participant=行动或决策参与者；belief_holder=观念持有者；preference_holder=偏好持有者。' },
      person, confidence: score,
    }) },
    reality: { type: 'string', enum: [...REALITY_STATES, 'dream'],
      description: '用户或助手讨论、构思、修改作品填 real，主体为实际发言或行动的人。作品内的情节填 fictional，主体为故事人物或世界。梦中情节填 dream。' },
    evidenceMode: { type: 'string', enum: GENERATED_EVIDENCE_MODES,
      description: 'explicit=原文明示的事实、感受、看法或计划；observed=直接观察结果；inferred=基于证据的可撤销推断。' },
    temporalState: { type: 'string', enum: TEMPORAL_STATES },
    revisionAction: { type: ['string', 'null'], enum: [...REVISION_ACTIONS, null] },
    // The extraction parser handles invalid time without rejecting the memory.
    time: true,
    confidence: { ...score, description: '证据可靠程度。' },
    importance: { ...score, description: '对记忆拥有者的重要程度。' },
    sourceRefs: { type: 'array', minItems: 1, description: '支持内容的全部正文消息编号。',
      items: { type: 'string', pattern: '^M[0-9]{4}$' } },
  }), required: ['title', 'content', 'classification', 'subject', 'actors', 'reality', 'evidenceMode', 'temporalState', 'revisionAction', 'time', 'confidence', 'importance', 'sourceRefs'] } },
}), required: ['memories'] });

// Property order guides generation while the host validates the registered schema.
const modelExtractionSchema = structuredClone(LONG_TERM_EXTRACTION_SCHEMA);
// Legacy callers can still supply excerpts for independent relation analysis.
delete modelExtractionSchema.properties.causalExcerpts;
const modelMemories = modelExtractionSchema.properties.memories;
modelMemories.items.properties.content.description = `${memoryContentDescription}。`;
const modelActors = modelMemories.items.properties.actors;
modelActors.description = '主语之外有直接证据的参与者及其角色；共同主体列出各方，没有额外参与者时填空数组。';
delete modelActors.items.properties.confidence;
modelActors.items.required = ['role', 'person'];
delete modelMemories.items.properties.revisionAction;
modelMemories.items.required = modelMemories.items.required.filter(field => field !== 'revisionAction');
modelMemories.items.properties.time = {
  description: '相对时间填写日历参数。区间填写起点和 through。完整日期可直接填写。发生时间不明时为 null。',
  anyOf: [EXTRACTION_MODEL_CALENDAR_TIME, EXTRACTION_MODEL_DATE, { type: 'null' }, absoluteExtractionTime],
};
const modelClassification = modelMemories.items.properties.classification;
modelClassification.description = 'belief 填观点对象，relationship 填对方与关系维度，affective_association 填触发对象，identity 填身份维度。';
const modelClassificationBranches = modelClassification.anyOf;
const modelReflection = modelClassificationBranches.find(branch => branch.properties.category.enum.includes('reflection'));
modelReflection.properties.category.description = '人物对经历表达的看法或反思。填写实际表达者及明确对象。';
for (const branch of modelClassificationBranches) {
  if (branch.properties.category.enum.includes('relationship')) branch.properties.target.required.push('judgment');
  if (!Object.hasOwn(branch.properties, 'label')) {
    branch.properties.revisionAction = branch.properties.category.enum.includes('event')
      ? { type: ['string', 'null'], enum: [...REVISION_ACTIONS, null], description: '选择英文枚举值。更正用 correct，取消用 cancel。新增事件可填 null。' }
      : { type: 'string', enum: REVISION_ACTIONS };
    branch.required.push('revisionAction');
    continue;
  }
  delete branch.properties.key;
  delete branch.properties.label;
  branch.required = branch.required.filter(field => field !== 'key' && field !== 'label');
}
export const LONG_TERM_EXTRACTION_MODEL_SCHEMA = Object.freeze(modelExtractionSchema);

const initialModelSchema = structuredClone(LONG_TERM_EXTRACTION_MODEL_SCHEMA);
const initialModelItem = initialModelSchema.properties.memories.items;
const { classification, subject: modelSubject, sourceRefs: _sourceRefs, ...memoryFields } = initialModelItem.properties;
initialModelItem.properties = {
  classification,
  subject: modelSubject,
  evidence: EXTRACTION_MODEL_EVIDENCE,
  ...memoryFields,
};
initialModelItem.required = initialModelItem.required.map(field => field === 'sourceRefs' ? 'evidence' : field);

export function buildLongTermExtractionRequest({ systemPrompt, ...source }) {
  const built = buildLongTermExtractionInput(source);
  return { built, request: {
    input: built.input,
    modelInput: built.modelInput,
    systemPrompt,
    schema: LONG_TERM_EXTRACTION_SCHEMA,
    modelSchema: initialModelSchema,
    schemaName: 'long-term-memory-extraction-v4',
    timeZone: built.timeZone,
    extractionContext: built,
    decodeOutput: output => decodeLongTermExtractionOutput(output, built),
  } };
}

export function buildLongTermExtractionInput({
  messages = [],
  previousContextMessages = [],
  continuationGuidanceMessages = [],
  archiveWindows = [],
  outputLanguage,
  memoryOwner = "记忆拥有者",
  userName = "对方",
  identity = {},
  timeZone = DEFAULT_MEMORY_TIME_ZONE,
  readEntityHints,
  repository = identity.personRepository,
}) {
  const sourceWindows = Array.isArray(archiveWindows) && archiveWindows.length
    ? archiveWindows
    : [{
      id: "",
      messages,
      outputLanguage,
      previousContextMessages,
      continuationGuidanceMessages,
    }];
  let nextRef = 1;
  const observedWindowIds = new Set();
  const standardizedWindows = sourceWindows.map((window, index) => {
    const windowMessages = window.messages || [];
    const archiveWindowId = clean(window.id)
      || (sourceWindows.length > 1 ? `archive-window:${clean(windowMessages[0]?.id) || index + 1}` : "");
    if (observedWindowIds.has(archiveWindowId)) {
      throw new Error(`Duplicate archive window id: ${archiveWindowId || "(empty)"}.`);
    }
    observedWindowIds.add(archiveWindowId);
    const archiveContinuityId = clean(window.continuityId) || archiveWindowId;
    const language = archiveWindowLanguage(window, windowMessages);
    const standardized = assignMemoryRefs(windowMessages, nextRef).map((message) => ({
      ...message,
      sourceLanguage: normalizeExtractionLanguage(message.sourceLanguage) || undefined,
      outputLanguage: language,
      archiveWindowId,
      archiveContinuityId,
      archiveWindowLabel: `W${String(index + 1).padStart(4, "0")}`,
    }));
    nextRef += standardized.length;
    return {
      id: archiveWindowId,
      continuityId: archiveContinuityId,
      label: `W${String(index + 1).padStart(4, "0")}`,
      sourceLanguage: language,
      messages: standardized,
      previousContextMessages: [...(window.previousContextMessages || [])],
      continuationGuidanceMessages: [...(window.continuationGuidanceMessages || [])],
    };
  });
  const standardized = standardizedWindows.flatMap((window) => window.messages);
  const allMessages = standardizedWindows.flatMap(window => [...window.previousContextMessages, ...window.messages, ...window.continuationGuidanceMessages]);
  const participants = collectExtractionActors(allMessages, { companionName: memoryOwner, primaryUserName: userName, ...identity });
  const agentId = identity.agentId || identity.companionId || 'agent';
  const personModel = createExtractionPersonModel(repository, agentId, allMessages, participants, readEntityHints);
  const owner = participants.find(participant => participant.actorRole === 'agent');
  const evidenceReferences = new Map();
  const entityHintMemoryIds = new Set(personModel.hintMemoryIds);
  const language = standardizedWindows[0].sourceLanguage;
  const sameLanguage = standardizedWindows.every(window => window.sourceLanguage === language);
  const windowDefaults = standardizedWindows.flatMap(({ label, sourceLanguage }) => {
    const name = OUTPUT_LANGUAGE_NAMES.get(sourceLanguage);
    return name ? [`${label} ${name}`] : [];
  });
  const languageInstruction = !sameLanguage && windowDefaults.length
    ? `沿用直接证据的语言，语种不清时按窗口默认（${windowDefaults.join('，')}）`
    : extractionOutputLanguage(sameLanguage ? language : 'mixed');
  const parts = [
    `【输出语言：${languageInstruction}】`,
    `记忆拥有者：${owner ? personModel.reference(owner) : memoryOwner}`,
    `时间基准时区：${timeZone}。消息时间按该时区显示并带 UTC 偏移；相对日期以对应消息的当地日期为准。`,
    '【人物表】',
    JSON.stringify(personModelTable(personModel)),
  ];
  for (const window of standardizedWindows) {
    const { input: previousContext } = formatMessages(window.previousContextMessages, {
      timeZone,
      language: window.sourceLanguage,
      participants, personModel,
    });
    const conversation = formatMessages(window.messages, {
      timeZone,
      includeRefs: true,
      language: window.sourceLanguage,
      participants, personModel,
      evidenceReferences,
    });
    const { input: continuationGuidance } = formatMessages(window.continuationGuidanceMessages, {
      timeZone,
      language: window.sourceLanguage,
      participants, personModel,
    });
    if (standardizedWindows.length > 1 || window.id) {
      parts.push("", `【语义归档窗口 ${window.label}】`);
    }
    const entityHints = new Map();
    for (const message of window.messages) for (const { name, reality, narrative, memoryIds } of personModel.hintsByMessage.get(message) || []) {
      if (!narrative) continue;
      for (const id of memoryIds) entityHintMemoryIds.add(id);
      entityHints.set(JSON.stringify([name, reality]), { name, reality });
    }
    if (entityHints.size) parts.push('', '【已知实体】', JSON.stringify([...entityHints.values()]));
    const relationships = [...personModel.relationshipComparisons(window.id).values()];
    if (relationships.length) {
      for (const entry of relationships) entityHintMemoryIds.add(entry.memoryId);
      parts.push('', '【可匹配的已有关系】', JSON.stringify(relationships.map(entry => entry.display)));
    }
    const sameNames = personModel.sameNameCandidates(window.messages);
    if (sameNames.length) {
      parts.push('', '【同名人物候选】', JSON.stringify(sameNames),
        '结合对应原话和人物关系选择 P 编号。归属未明时，正文保留字面称呼，人物字段填写 name。');
    }
    if (previousContext) {
      parts.push(
        "",
        "【只读的前文衔接】",
        "",
        previousContext,
      );
    }
    if (conversation.input) {
      parts.push("", "【待提取记忆的对话正文】", "", conversation);
    }
    if (continuationGuidance) {
      parts.push(
        "",
        "【只读的后文衔接】",
        "",
        continuationGuidance,
      );
    }
  }
  const render = field => `${parts.map(part => typeof part === 'string' ? part : part[field]).join("\n").trim()}\n`;
  return {
    input: render('input'),
    modelInput: render('modelInput'),
    evidenceReferences,
    entityHintMemoryIds: [...entityHintMemoryIds],
    messages: standardized,
    archiveWindows: standardizedWindows,
    previousContextMessages: standardizedWindows.flatMap(
      (window) => window.previousContextMessages,
    ),
    continuationGuidanceMessages: standardizedWindows.flatMap(
      (window) => window.continuationGuidanceMessages,
    ),
    participants, personModel, agentId,
    timeZone,
  };
}

function exactFields(value, required, optional, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path} 必须是对象。`);
  const missing = required.filter(key => !Object.hasOwn(value, key));
  const unexpected = Object.keys(value).filter(key => !required.includes(key) && !optional.includes(key));
  if (missing.length || unexpected.length) throw new Error(`${path} 字段不符合约定；缺少：${missing.join(', ') || '无'}；不适用：${unexpected.join(', ') || '无'}。`);
}

function requireEnum(value, allowed, path) {
  if (!allowed.includes(value)) {
    const received = JSON.stringify(value)?.slice(0, 80);
    throw new Error(`${path} 无效（收到 ${received}，允许值：${allowed.map(String).join(', ')}）。`);
  }
}

function validatePerson(value, path, { scope = false, world = false } = {}) {
  exactFields(value, [], ['ref', 'name', ...(scope ? ['scope'] : []), ...(world ? ['world'] : [])], path);
  if (Object.hasOwn(value, 'ref') && Object.keys(value).length === 1 && typeof value.ref === 'string' && /^[PE][1-9][0-9]*$/u.test(value.ref)) return;
  if (Object.hasOwn(value, 'name') && Object.keys(value).length === 1 && typeof value.name === 'string' && clean(value.name)) return;
  if (world && Object.keys(value).length === 1 && typeof value.world === 'string' && clean(value.world)) return;
  if (scope && Object.keys(value).sort().join() === 'name,scope'
    && ['shared', 'world', 'unknown'].includes(value.scope) && typeof value.name === 'string') return;
  throw new Error(`${path} 必须是人物引用、原文名称${scope ? '或明确的主体范围' : ''}${world ? '或世界对象' : ''}。`);
}

export function checkExtractionSourceRefs(sourceRefs, findMessage) {
  const missingRefs = [];
  const windows = new Set();
  for (const ref of sourceRefs) {
    const message = findMessage(ref);
    if (message) windows.add(clean(message.archiveWindowId));
    else missingRefs.push(ref);
  }
  if (missingRefs.length) return { reason: 'unknown-source-ref', missingRefs };
  if (windows.size > 1) return { reason: 'cross-window-evidence' };
  return null;
}

function decodeExtractionOutput(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(extractionJsonText(value)); }
  catch (error) { throw new Error(`长期记忆提取模型输出不是有效 JSON：${error.message}`); }
}

const extractionDate = new RegExp(EXTRACTION_MODEL_DATE.pattern, 'u');
const memoryFieldsOutsideClassification = new Set([
  ...Object.keys(LONG_TERM_EXTRACTION_SCHEMA.properties.memories.items.properties).filter(field => !['classification', 'revisionAction'].includes(field)),
  'evidence',
]);

function restoreMemoryFieldLocations(memory) {
  const classification = memory?.classification;
  if (!classification || typeof classification !== 'object' || Array.isArray(classification)) return memory;
  const misplaced = Object.keys(classification).filter(field => memoryFieldsOutsideClassification.has(field));
  if (!misplaced.length) return memory;
  const candidate = { ...memory, classification: { ...classification } };
  for (const field of misplaced) {
    if (Object.hasOwn(memory, field) && !isDeepStrictEqual(memory[field], classification[field])) continue;
    candidate[field] = classification[field];
    delete candidate.classification[field];
  }
  return candidate;
}

function stateDraftKey(category, label, candidate) {
  const identity = [category, label, candidate.content, candidate.subject, candidate.classification.target, candidate.sourceRefs];
  return 'state-draft-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24);
}

function restoreMemoryFields(memory) {
  const category = memory.classification?.category;
  if (typeof category !== 'string' || !Object.hasOwn(CATEGORIES, category)) return memory;
  const { kind, stateFamily } = CATEGORIES[category];
  const stateful = isStatefulMemoryKind(kind);
  const hasTarget = Object.hasOwn(TARGET_PROPERTIES, stateFamily) || kind === 'reflection';
  const candidate = { ...memory, classification: { ...memory.classification } };
  const { classification } = candidate;
  if (category === 'relationship' && classification.target && classification.target.roleCode == null) {
    const { roleCode, ...target } = classification.target;
    classification.target = target;
  }
  const fields = [
    ...(stateful ? ['key', 'label'] : kind === 'reflection' ? ['key'] : []),
    ...(hasTarget ? ['target'] : []),
  ];
  for (const field of fields) {
    if (!Object.hasOwn(candidate, field)) continue;
    // A misplaced value can be moved without interpreting it. Leave conflicting
    // values for validation instead of choosing a target or an identity.
    if (classification[field] == null) classification[field] = candidate[field];
    else if (candidate[field] != null && !isDeepStrictEqual(candidate[field], classification[field])) continue;
    delete candidate[field];
  }
  if (Object.hasOwn(classification, 'revisionAction')) {
    if (candidate.revisionAction == null) candidate.revisionAction = classification.revisionAction;
    if (classification.revisionAction == null || candidate.revisionAction === classification.revisionAction) delete classification.revisionAction;
  }
  if (!hasTarget) {
    delete classification.target;
    delete candidate.target;
  }
  if (!stateful) {
    delete classification.label;
    delete candidate.label;
  }
  if (kind === 'reflection') {
    if (classification.key == null) classification.key = '';
    if (candidate.revisionAction == null) candidate.revisionAction = 'add';
  }
  for (const [field, value] of Object.entries(classification)) {
    if (value === null && !fields.includes(field) && field !== 'category') delete classification[field];
  }
  if (stateful) {
    if (candidate.revisionAction == null) candidate.revisionAction = null;
    if (classification.label == null && typeof candidate.title === 'string') classification.label = candidate.title.trim();
    if (classification.key == null) {
      // This key identifies this draft. State matching owns the final identity.
      classification.key = stateDraftKey(category, classification.label, candidate);
    }
  } else if (kind === 'event' && candidate.revisionAction == null && TEMPORAL_STATES.includes(candidate.temporalState)) {
    candidate.revisionAction = candidate.temporalState === 'cancelled' ? 'cancel' : 'add';
  }
  candidate.reality ??= 'real';
  if (!Object.hasOwn(candidate, 'actors')) candidate.actors = [];
  if (Array.isArray(candidate.actors)) candidate.actors = candidate.actors.map(actor =>
    actor && typeof actor === 'object' && !Array.isArray(actor) && !Object.hasOwn(actor, 'confidence')
      ? { ...actor, confidence: candidate.confidence } : actor);
  candidate.time ??= null;
  if (typeof candidate.time === 'string' && extractionDate.test(candidate.time)) candidate.time = { date: candidate.time };
  return candidate;
}

/** Restore the application representation before validating any model draft. */
const calendarArgumentKeys = Object.keys(EXTRACTION_MODEL_CALENDAR_TIME.properties).filter(key => key !== 'date');
const hasCalendarArguments = time => time && typeof time === 'object'
  && calendarArgumentKeys.some(key => Object.hasOwn(time, key));

export function decodeLongTermExtractionOutput(output, { evidenceReferences, messages, timeZone, discardLegacyTimeEvidence = false } = {}) {
  if (!Array.isArray(output?.memories)) return output;
  const memories = output.memories.map(restoreMemoryFieldLocations);
  const hasCalendar = memories.some(memory => hasCalendarArguments(memory?.time));
  let references = evidenceReferences;
  if (!references && messages && (hasCalendar || memories.some(memory => memory && Object.hasOwn(memory, 'evidence')))) {
    references = new Map();
    for (const message of messages) formatExtractionEvidence(message.text, message.memoryRef, references);
  }
  const byRef = hasCalendar && messages ? new Map(messages.map(message => [message.memoryRef, message])) : null;
  return { ...output,
    ...(Object.hasOwn(output, 'entities') ? { entities: decodeExtractionEntities(output.entities) } : {}),
    memories: memories.map(memory => {
      if (!memory || typeof memory !== 'object' || Array.isArray(memory)) return memory;
      const draft = restoreMemoryFields(decodeExtractionEvidence(memory, references));
      if (discardLegacyTimeEvidence) delete draft.timeEvidence;
      if (hasCalendarArguments(draft.time)) {
        const ref = references?.get(draft.time.ref);
        const anchor = Array.isArray(draft.sourceRefs) && draft.sourceRefs.includes(ref) ? byRef?.get(ref) : null;
        draft.time = resolveExtractionCalendarTime(draft.time, anchor, timeZone);
      }
      return draft;
    }),
  };
}

/** Parse the model contract. Identity references are resolved at normalization. */
export function parseGeneratedLongTermExtraction(value, context = {}) {
  return parseExtractionCandidates(decodeExtractionOutput(value), context).parsed;
}

function parseExtractionCandidates(parsed, context, { failures, normalize = false, entityBindings } = {}) {
  const { messages, timeZone } = context;
  parsed = decodeLongTermExtractionOutput(parsed, context);
  let validationError;
  try {
    exactFields(parsed, ['memories'], ['entities', 'causalExcerpts'], '长期记忆提取模型输出');
  } catch (error) {
    if (!failures || !Array.isArray(parsed?.memories)) throw error;
    validationError = error;
  }
  if (!Array.isArray(parsed.memories)) throw new Error('memories 必须是数组。');
  const { byRef: entityByRef, errors: entityErrors, tableError } = extractionEntityTable(parsed.entities, entityBindings, Boolean(failures));
  const getEntity = ref => {
    const entity = entityByRef.get(ref);
    const issue = entityErrors.get(ref) || (!entity && tableError);
    if (issue) throw issue;
    return entity;
  };
  const messagesByRef = messages ? new Map(messages.map(message => [message.memoryRef, message])) : null;
  const normalizeMemory = normalize ? extractionMemoryNormalizer(context, entityByRef, messagesByRef) : null;
  const properties = LONG_TERM_EXTRACTION_SCHEMA.properties.memories.items.properties;
  const optionalFields = ['entityRefs', 'time', 'evidence', 'sourceRefs'];
  const requiredFields = Object.keys(properties).filter(key => !optionalFields.includes(key));
  const knownParticipant = person => context.participants?.length && !person.scope && !person.ref?.startsWith('E')
    ? resolveExtractionActor(person, context) : null;
  const parseMemory = (candidate, index) => {
    const path = `memories[${index}]`;
    const classification = candidate?.classification;
    requireEnum(classification?.category, Object.keys(CATEGORIES), `${path}.classification.category`);
    exactFields(candidate, requiredFields, optionalFields, path);
    for (const field of ['title', 'content']) {
      if (typeof candidate[field] !== 'string' || (field === 'content' && !clean(candidate[field]))) throw new Error(`${path}.${field} 无效。`);
    }
    for (const field of ['reality', 'evidenceMode', 'temporalState']) {
      requireEnum(candidate[field], properties[field].enum, `${path}.${field}`);
    }
    const { kind, stateFamily } = CATEGORIES[classification.category];
    requireEnum(candidate.revisionAction, isStatefulMemoryKind(kind) ? [...REVISION_ACTIONS, null] : REVISION_ACTIONS,
      `${path}.revisionAction`);
    const required = ['category', ...(kind === 'reflection' ? ['key'] : isStatefulMemoryKind(kind) ? ['key', 'label'] : []),
      ...(TARGET_PROPERTIES[stateFamily] ? ['target'] : [])];
    exactFields(classification, required, kind === 'reflection' ? ['target'] : [], `${path}.classification`);
    for (const field of ['key', 'label'].filter(key => required.includes(key))) {
      if (typeof classification[field] !== 'string' || (kind !== 'reflection' && !clean(classification[field]))) throw new Error(`${path}.classification.${field} 不能为空。`);
    }
    const targetProperties = kind === 'reflection' && classification.target != null ? TARGET_PROPERTIES.belief : TARGET_PROPERTIES[stateFamily];
    if (targetProperties) {
      const targetPath = `${path}.classification.target`;
      exactFields(classification.target, Object.keys(targetProperties).filter(key => !optionalTargetFields.includes(key)),
        optionalTargetFields.filter(key => Object.hasOwn(targetProperties, key)), targetPath);
      for (const [field, schema] of Object.entries(targetProperties)) {
        const entry = classification.target[field];
        if (field === 'judgment' || (field === 'roleCode' && entry === undefined)) continue;
        if (schema.anyOf) validatePerson(entry, `${targetPath}.${field}`, { world: field !== 'counterpart' });
        else requireEnum(entry, schema.enum, `${targetPath}.${field}`);
      }
    }
    validatePerson(candidate.subject, `${path}.subject`, { scope: true });
    if (isStatefulMemoryKind(kind) && candidate.subject.scope === 'shared') {
      throw new Error(`${path}.subject 需要一名明确的个人。按原话为每名有独立证据的人填写其 ref 或 name。`
        + (kind === 'commitment' ? '双方确认的共同约定使用 event，保留各方参与者与原话。' : ''));
    }
    if (stateFamily === 'relationship') {
      const { counterpart, dimension, roleCode } = classification.target;
      if (roleCode && (dimension !== 'role' || personRoleCode(roleCode) !== roleCode)) throw new Error('关系角色编码须对应已判定的亲属关系。');
      const holder = knownParticipant(candidate.subject);
      const other = knownParticipant(counterpart);
      const holderName = !candidate.subject.ref && !candidate.subject.scope && extractionParticipantNameKey(candidate.subject.name);
      const otherName = !counterpart.ref && !counterpart.scope && extractionParticipantNameKey(counterpart.name);
      if ((candidate.subject.ref && candidate.subject.ref === counterpart.ref)
        || (holder?.key && holder.key === other?.key && holder.role === other.role)
        || (holderName && holderName === otherName)) {
        throw new Error(`${path}.classification.target.counterpart 需要填写关系中的另一名参与者。`);
      }
    }
    if (!Array.isArray(candidate.actors)) throw new Error(`${path}.actors 必须是数组。`);
    for (const [actorIndex, actor] of candidate.actors.entries()) {
      const actorPath = `${path}.actors[${actorIndex}]`;
      exactFields(actor, ['role', 'person', 'confidence'], [], actorPath);
      requireEnum(actor.role, GENERATED_ACTOR_ROLES, `${actorPath}.role`);
      validatePerson(actor.person, `${actorPath}.person`);
      if (typeof actor.confidence !== 'number' || !Number.isFinite(actor.confidence) || actor.confidence < 0 || actor.confidence > 1) throw new Error(`${actorPath}.confidence 无效。`);
    }
    for (const field of ['confidence', 'importance']) {
      if (typeof candidate[field] !== 'number' || !Number.isFinite(candidate[field]) || candidate[field] < 0 || candidate[field] > 1) throw new Error(`${path}.${field} 必须在 0 到 1 之间。`);
    }
    const entityRefs = candidate.entityRefs ?? [];
    if (!Array.isArray(entityRefs) || entityRefs.some(ref => typeof ref !== 'string' || !getEntity(ref))) throw new Error(`${path}.entityRefs 无效。`);
    const inspectRef = (entry, requireActor) => {
      if (entry?.ref?.startsWith('P') && context.personModel) {
        resolveExtractionActor(entry, context);
        return;
      }
      if (!entry?.ref?.startsWith('E')) return;
      const entity = getEntity(entry.ref);
      if (!entity || requireActor && !ACTOR_ENTITY_KINDS.has(entity.kind)) throw new Error(`${path} 的实体引用类型不适用。`);
    };
    inspectRef(candidate.subject, true);
    candidate.actors.forEach(actor => inspectRef(actor.person, true));
    if (classification.target) for (const [key, entry] of Object.entries(classification.target)) inspectRef(entry, key === 'counterpart');
    const evidenceError = message => Object.assign(new Error(message), { repairField: 'sourceRefs' });
    if (Object.hasOwn(candidate, 'evidence')) {
      throw evidenceError(`${path}.evidence 的主证据或补充证据编号不符合本批正文。`);
    }
    if (!Array.isArray(candidate.sourceRefs) || !candidate.sourceRefs.length
      || candidate.sourceRefs.some(ref => typeof ref !== 'string' || !/^M[0-9]{4}$/u.test(ref))) throw evidenceError(`${path}.sourceRefs 无效。`);
    if (messagesByRef) {
      const issue = checkExtractionSourceRefs(candidate.sourceRefs, ref => messagesByRef.get(ref));
      if (issue?.missingRefs) throw evidenceError(`${path}.sourceRefs 引用了允许范围之外的消息：${issue.missingRefs.join('、')}。`);
      if (issue) throw new Error(`${path}.sourceRefs 跨归档窗口，每条记忆应引用同一窗口的原话。`);
    }
    if (stateFamily === 'relationship') {
      const { judgment, dimension, roleCode } = classification.target;
      if (judgment !== undefined || context.requireRelationshipJudgment) {
        const windowId = messagesByRef?.get(candidate.sourceRefs[0])?.archiveWindowId;
        validateExtractionRelationshipJudgment(judgment, context.personModel?.relationshipComparisons(windowId), candidate.sourceRefs);
        if (dimension === 'role' && !roleCode) throw new Error('亲属关系的 roleCode 须填写对应编码。');
        if (dimension !== 'naming' && judgment.namingType !== 'none') throw new Error('命名类型须对应 naming 关系。');
      }
    }
    if (context.personModel && messagesByRef) {
      const codec = context.personModel.scope(candidate, candidate.sourceRefs.map(ref => messagesByRef.get(ref)));
      const people = [candidate.subject, ...candidate.actors.map(actor => actor.person),
        ...Object.values(classification.target || {})];
      for (const entry of people) if (entry?.ref?.startsWith('P')) codec.decodeEntity(entry.ref);
    }
    const resolvedTime = normalizeExtractionTime(candidate.time, timeZone);
    const time = resolvedTime?.sourceRef && !candidate.sourceRefs.includes(resolvedTime.sourceRef) ? null : resolvedTime;
    return { ...candidate, ...(candidate.entityRefs != null ? { entityRefs: [...new Set(entityRefs)] } : {}), title: clean(candidate.title), content: clean(candidate.content), time,
      sourceRefs: [...new Set(candidate.sourceRefs)] };
  };
  const memories = [];
  for (const [index, candidate] of parsed.memories.entries()) {
    try {
      const memory = parseMemory(candidate, index);
      const normalized = normalizeMemory ? normalizeMemory(memory, index) : memory;
      if (normalized) memories.push(normalized);
    } catch (error) {
      if (!failures) throw error;
      failures.push({ index, candidate, error });
      validationError ??= error;
    }
  }
  return { validationError, parsed: { ...(parsed.entities != null ? { entities: [...entityByRef.values()] } : {}),
    ...(Array.isArray(parsed.causalExcerpts) ? { causalExcerpts: parsed.causalExcerpts } : {}), memories } };
}

function extractionEntityTable(value, bindings = new Map(), inspect = false) {
  const byRef = new Map(bindings);
  const errors = new Map();
  if (value == null) return { byRef, errors };
  if (!Array.isArray(value)) {
    const tableError = new Error('entities 必须是数组。');
    if (!inspect) throw tableError;
    return { byRef, errors, tableError };
  }
  const refs = new Set();
  for (const [index, entity] of value.entries()) {
    const ref = entity?.ref;
    try {
      exactFields(entity, ['ref', 'kind', 'name', 'aliases'], ['evidence'], `entities[${index}]`);
      if (typeof ref !== 'string' || !/^E[1-9][0-9]*$/u.test(ref) || refs.has(ref) || errors.has(ref)
        || !ENTITY_KINDS.includes(entity.kind) || typeof entity.name !== 'string' || !clean(entity.name)
        || !Array.isArray(entity.aliases) || entity.aliases.some(alias => typeof alias !== 'string' || !clean(alias))) throw new Error(`entities[${index}] 无效。`);
      if (entity.evidence != null) {
        exactFields(entity.evidence, ['sourceRef', 'quote'], [], 'entities.evidence');
        if (typeof entity.evidence.sourceRef !== 'string' || !/^M[0-9]{4}$/u.test(entity.evidence.sourceRef)
          || typeof entity.evidence.quote !== 'string' || !entity.evidence.quote.trim()) {
          throw new Error('新人物原话锚点无效。');
        }
      }
      refs.add(ref);
      const known = bindings.get(ref);
      if (!known) {
        byRef.set(ref, { ref, kind: entity.kind, name: clean(entity.name), aliases: [...new Set(entity.aliases.map(clean))],
          ...(entity.evidence && { evidence: entity.evidence }) });
      } else {
        if (known.kind !== entity.kind) throw new Error(`Entity ${ref} has type ${known.kind}; use a new reference for a different type.`);
        const names = new Set([known.name, ...known.aliases].map(entityNameKey));
        if ([entity.name, ...entity.aliases].some(name => !names.has(entityNameKey(name)))) {
          throw new Error(`Entity ${ref} is bound to ${known.name}; use a new reference for a different entity.`);
        }
      }
    } catch (error) {
      if (!inspect) throw error;
      errors.set(ref, error);
      if (!bindings.has(ref)) byRef.delete(ref);
    }
  }
  return { byRef, errors };
}

export function parseExtractionEntities(value) {
  return [...extractionEntityTable(decodeExtractionEntities(value)).byRef.values()];
}

export function extractionEntityScope(messages = []) {
  return createHash('sha256').update(JSON.stringify(messages.map(message => message.id || message.memoryRef))).digest('hex').slice(0, 24);
}

export function extractionEntityReferences(candidate) {
  const samePerson = candidate?.classification?.target?.judgment?.samePerson;
  return [...new Set([
    ...(Array.isArray(candidate?.entityRefs) ? candidate.entityRefs : []), candidate?.subject?.ref,
    ...(Array.isArray(candidate?.actors) ? candidate.actors.map(actor => actor?.person?.ref) : []),
    ...Object.values(candidate?.classification?.target || {}).map(value => value?.ref),
    samePerson?.person?.ref, ...(Array.isArray(samePerson?.anchors) ? samePerson.anchors.map(anchor => anchor?.person?.ref) : []),
  ].filter(ref => typeof ref === 'string' && /^E[1-9][0-9]*$/u.test(ref)))];
}

export function extractionEntityDeclarationsFor(memories, entities, boundRefs) {
  if (entities == null) return [];
  const refs = new Set(memories.flatMap(extractionEntityReferences));
  if (!refs.size) return [];
  return Array.isArray(entities) ? entities.filter(entity => refs.has(entity?.ref) && !boundRefs?.has(entity.ref)) : entities;
}

/** Resolve host references once; keep declared entity references for the local
 * repository transaction that binds persistent entities. */
export function normalizeGeneratedLongTermExtraction(value, context = {}) {
  const { parsed } = parseExtractionCandidates(decodeExtractionOutput(value), context, { normalize: true });
  return { memories: parsed.memories };
}

/** Inspect a batch once, keeping valid candidates and the original failed drafts. */
export function inspectGeneratedLongTermExtraction(value, context = {}, entityBindings) {
  let output;
  try {
    let recovery, syntaxError;
    try { output = decodeExtractionOutput(value); }
    catch (error) {
      recovery = recoverStructuredDraft(value, 'memories');
      if (!recovery) throw error;
      output = recovery.output;
      syntaxError = error;
    }
    const failures = [];
    const { parsed, validationError } = parseExtractionCandidates(output, context, { failures, normalize: true, entityBindings });
    return { output: { memories: parsed.memories }, failures, validationError: validationError || (recovery?.remainder ? syntaxError : undefined),
      ...(recovery?.remainder ? { rawRemainder: recovery.remainder } : {}),
      originalCount: output.memories.length, entities: output.entities, causalExcerpts: parsed.causalExcerpts };
  } catch (validationError) {
    return { validationError, causalExcerpts: output?.causalExcerpts };
  }
}

function extractionMemoryNormalizer(context, declarations, messagesByRef) {
  const identityScope = context.entityScope || extractionEntityScope(context.messages);
  function identity(person, actor = false) {
    if (person.scope) return { role: person.scope, key: '', name: clean(person.name), status: 'scope' };
    if (person.world) return { role: 'world', key: '', name: clean(person.world), status: 'scope' };
    if (person.ref?.startsWith('E')) {
      const entity = declarations.get(person.ref);
      const actorKinds = actor ? ACTOR_ENTITY_KINDS : PERSONAL_ENTITY_KINDS;
      return { role: actorKinds.has(entity.kind) ? 'other' : 'world', key: '', name: entity.name, status: 'entity', entity };
    }
    return resolveExtractionActor({ ref: person.ref, name: person.name }, context);
  }
  return candidate => {
    const evidence = candidate.sourceRefs.map(ref => messagesByRef?.get(ref)).filter(Boolean);
    const model = context.personModel;
    const codec = model?.scope(candidate, evidence);
    const mentions = extractionEntityReferences(candidate).map(ref => declarations.get(ref)).filter(Boolean).map(declaration =>
      PERSONAL_ENTITY_KINDS.has(declaration.kind) && messagesByRef
        ? anchorExtractionPerson(declaration, { candidate, sources: evidence,
          findMessage: ref => messagesByRef.get(ref), personModel: model, agentId: context.agentId })
        : declaration);
    const title = extractionPersonText(candidate.title, codec, mentions);
    const content = extractionPersonText(candidate.content, codec, mentions);
    let { kind, stateFamily } = CATEGORIES[candidate.classification.category];
    const holder = identity(candidate.subject, true);
    const target = candidate.classification.target;
    const targetedBelief = kind === 'reflection' && ['user', 'other'].includes(holder.role)
      && candidate.evidenceMode === 'explicit' && Boolean(target?.object);
    if (targetedBelief) ({ kind, stateFamily } = CATEGORIES.belief);
    const label = targetedBelief ? title.text || content.text : clean(candidate.classification.label);
    const stateLabel = codec && !targetedBelief ? codec.decodeText(label).text : label;
    let stateTarget;
    if (stateFamily === 'identity') stateTarget = { ...target };
    else if (target) {
      const prefix = stateFamily === 'belief' || kind === 'reflection' ? 'object'
        : stateFamily === 'relationship' ? 'counterpart' : 'trigger';
      const other = identity(target[prefix], prefix === 'counterpart');
      stateTarget = { [`${prefix}Role`]: other.role, [`${prefix}Name`]: other.name, [`${prefix}Key`]: other.key, [`${prefix}IdentityStatus`]: other.status,
        ...(other.entity ? { [`${prefix}EntityRef`]: other.entity.ref } : {}),
        ...(stateFamily === 'relationship' ? { relationshipDimension: target.dimension, ...(target.roleCode && { roleCode: target.roleCode }) } : {}),
        ...(other.entityId && { [prefix + 'EntityId']: other.entityId, [prefix + 'Kind']: other.role === 'agent' ? 'agent' : 'person' }) };
    }
    const canonicalKey = targetedBelief ? stateDraftKey('belief', stateLabel, candidate) : clean(candidate.classification.key);
    const key = codec ? codec.decodeText(canonicalKey) : { text: canonicalKey, personSpans: [] };
    const relationshipJudgment = stateFamily === 'relationship' && target?.judgment
      ? normalizeExtractionRelationshipJudgment(target, model?.relationshipComparisons(evidence[0]?.archiveWindowId),
        ref => mentions.find(entity => entity.ref === ref)?.entityId || codec?.decodeEntity(ref),
        input => extractionPersonText(input, codec, mentions)) : null;
    return { kind, title: title.text, content: content.text,
      ...((title.personSpans.length || content.personSpans.length) && { personSpans: { title: title.personSpans, content: content.personSpans } }),
      ...(holder.entityId && { subjectEntityId: holder.entityId }),
      subjectRole: holder.role, subjectName: holder.name, subjectKey: holder.key, subjectIdentityStatus: holder.status,
      ...(holder.entity ? { subjectEntityRef: holder.entity.ref } : {}),
      actorRoles: candidate.actors.map(actor => { const person = identity(actor.person, true);
        return { role: actor.role, actorRole: person.role, actorKey: person.key, actorName: person.name, identityStatus: person.status,
          ...(person.entity ? { entityRef: person.entity.ref } : {}), ...(person.entityId && { entityId: person.entityId }), confidence: actor.confidence }; }),
      ...(mentions.length ? { entityScope: identityScope, entityMentions: mentions } : {}),
      canonicalKey: key.personSpans.length ? stateDraftKey(stateFamily, key.personSpans.map(span => span.entity_id).join(' ') + ' ' + key.text, candidate) : key.text,
      stateFamily, stateLabel,
      ...(stateTarget ? { stateTarget } : {}),
      ...(relationshipJudgment && { relationshipJudgment }),
      reality: candidate.reality, evidenceMode: candidate.evidenceMode, temporalState: candidate.temporalState,
      revisionAction: targetedBelief ? null : candidate.revisionAction,
      eventDate: candidate.time?.date || '',
      eventStart: candidate.time?.start ? new Date(candidate.time.start).toISOString() : '',
      eventEnd: candidate.time?.end ? new Date(candidate.time.end).toISOString() : '',
      ...(candidate.time?.range ? { eventTimeRange: candidate.time.range } : {}),
      ...(candidate.time?.sourceRef ? { eventTimeSourceRef: candidate.time.sourceRef } : {}),
      confidence: candidate.confidence, importance: candidate.importance, sourceRefs: candidate.sourceRefs,
    };
  };
}
