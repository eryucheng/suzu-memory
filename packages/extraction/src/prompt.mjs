import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
  entityNameKey, personRoleCode, KINSHIP_ROLE_ALIASES, personModelTable, personWorldKey, extractedMemoryWorld, isPersonReference,
  decodePersonText,
  isMemoryKindAllowedForStateFamily,
  isStatefulMemoryKind,
  timestampInTimeZone, formatCalendarTimestamp, calendarWeekdayLabel, isValidCalendarDate,
  sourceCalendarTimeKnown, sourceCalendarTimePrecision, UNKNOWN_CALENDAR_TIME, detectTextLanguage,
} from "@suzu-memory/core";
import { collectCandidateSourceParticipantScope, collectExtractionActors, extractionParticipantNameKey,
  isTemporaryActorEntityId, resolveExtractionActor, resolveExtractionSpeaker,
  scanExtractionWireReferences, temporaryActorEntityId } from './participant-identity.mjs';
import { createExtractionPersonModel, anchorExtractionPerson, extractionPersonText } from './person-model.mjs';
import { extractedTimeFields, extractionModelCalendarTime, sourcedExtractionTime, resolveExtractionCalendarTime } from './temporal-evidence.mjs';
import { decodeExtractionEvidence, formatExtractionEvidence, hasAdjacentNamesakeCueForQuote, locateEntityEvidence, resolveEntityEvidence,
  EXTRACTION_MODEL_EVIDENCE, EXTRACTION_MODEL_DATE, EXTRACTION_MODEL_SOURCE_REFERENCE } from './evidence-references.mjs';
import { extractionJsonText, recoverStructuredDraft } from './structured-draft.mjs';
import { RELATIONSHIP_JUDGMENT, normalizeExtractionRelationshipJudgment,
  validateExtractionRelationshipJudgment } from './relationship-judgment.mjs';
import {
  decodeExtractionEntities, deriveStateLabel, stripKnownPersonEntityRefs,
  extractionEntityScope, extractionEntityReferences, extractionEntityDeclarationsFor,
} from './extraction-helpers.mjs';
export { decodeExtractionEntities, extractionEntityScope, extractionEntityReferences, extractionEntityDeclarationsFor };

const DEFAULT_PROMPT_PATH = fileURLToPath(new URL('../resources/system-prompt.md', import.meta.url));
const ENGLISH_PROMPT_PATH = fileURLToPath(new URL('../resources/system-prompt.en.md', import.meta.url));

export function loadLongTermExtractionSystemPrompt(systemPromptPath = DEFAULT_PROMPT_PATH) {
  return readFileSync(systemPromptPath, 'utf8').trim();
}

const GENERATED_ACTOR_ROLES = MEMORY_ACTOR_ROLES.filter(role => !['subject', 'speaker'].includes(role));
const PERSONAL_ENTITY_KINDS = new Set(['person', 'agent']);
const ACTOR_ENTITY_KINDS = new Set([...PERSONAL_ENTITY_KINDS, 'animal', 'organization']);
const GENERATED_EVIDENCE_MODES = EVIDENCE_MODES.filter(mode => ['explicit', 'observed', 'inferred'].includes(mode));
const personReferencePattern = /^[PE][1-9][0-9]*$/u;
const objectSchema = properties => ({ type: 'object', additionalProperties: false,
  properties, required: Object.keys(properties) });
const description = (zh, en) => ({ zh, en });
const localizeSchema = (template, language) => JSON.parse(JSON.stringify(template,
  (key, value) => key === 'description' && typeof value === 'object' ? value[language] : value));
const text = { type: 'string', minLength: 1 };
const stateLabel = { ...text, description: description('概括这项人物信息的简短命题。', 'A short proposition summarizing this fact about a person.') };
const memoryContentDescription = description('概括这条记忆记录的事项或事实，people 中的人用 ⟦P1⟧ 指称。',
  'Summarize the event or fact recorded in this memory directly. Refer to people in the people table as ⟦P1⟧.');
const score = { type: 'number', minimum: 0, maximum: 1 };
const person = { type: 'object', anyOf: [
  objectSchema({ ref: { type: 'string', pattern: '^[PE][1-9][0-9]*$' } }),
  objectSchema({ name: text }),
] };
const objectTarget = { type: 'object', anyOf: [...person.anyOf, objectSchema({ world: text })],
  description: description('人物用 ref 或 name。事件、事物、声响等非人物对象用 world。',
    'Use ref or name for a person. Use world for a non-person target such as an event, thing, or sound.') };
const subject = { type: 'object', anyOf: [...person.anyOf, objectSchema({
  scope: { type: 'string', enum: ['shared', 'world', 'unknown'] }, name: { type: 'string' },
})], description: description('本批人物用 P。其他人物及参与行动的动物、组织用已声明的 E。共同主体、世界或未知主体用 {"scope":"shared"|"world"|"unknown","name":""}。状态填写实际主体，共同参与的约定属于事件。',
  'Use P for people in this batch and a declared E reference for other people or for animals and organizations taking part in the action. Use {"scope":"shared"|"world"|"unknown","name":""} for a shared, world, or unknown subject. Use the actual holder for a state and event for a mutual agreement.') };
const TARGET_PROPERTIES = {
  identity: {
    identityField: { type: 'string', enum: STATE_IDENTITY_FIELDS,
      description: description('主体本人的身份维度。occupation 包括在职、曾任及退休前的职业。relationship_status 表示婚恋状态。',
        'The subject’s own identity dimension. occupation includes current, past, and pre-retirement jobs. relationship_status is romantic or marital status.') },
    fieldCardinality: { type: 'string', enum: STATE_IDENTITY_FIELD_CARDINALITIES,
      description: description('single=同一时间和范围内单值，婚恋状态使用此值；multi_item=可同时成立多项；sequence=按时间排列的经历。',
        'single means one value in the same time and scope, as with relationship status. multi_item means several values can coexist. sequence is a chronology of experiences.') },
  },
  relationship: { counterpart: { ...person, description: description('填写关系中的另一名参与者，与 subject 指向不同的人。',
    'Identify the other participant in the relationship, a different person from subject.') },
    dimension: { type: 'string', enum: RELATIONSHIP_DIMENSIONS, description: description('亲属填 role，姓名或称谓约定填 naming，人际界限填 boundary，同事等社会关系填 other。',
      'Use role for kinship, naming for names or agreed forms of address, boundary for interpersonal limits, and other for social relationships such as coworkers.') },
    roleCode: { type: 'string', enum: ['', ...[...KINSHIP_ROLE_ALIASES.keys()].map(role => role.replaceAll(' ', '_'))],
      description: description('对端本人担任的明确亲属角色。其他陈述填空字符串。',
        'The explicit kinship role held by the counterpart. Use an empty string for other statements.') }, judgment: RELATIONSHIP_JUDGMENT },
};
const optionalTargetFields = ['roleCode', 'judgment'];
const targetSchema = properties => {
  const schema = objectSchema(properties);
  return { ...schema, required: schema.required.filter(key => !optionalTargetFields.includes(key)) };
};
const identityTarget = objectSchema(TARGET_PROPERTIES.identity);
const relationshipTarget = targetSchema(TARGET_PROPERTIES.relationship);
const TARGET_CATEGORIES = new Set(['identity', 'relationship', 'affective_association']);
const OPTIONAL_OBJECT_TARGET_CATEGORIES = new Set(['belief', 'reflection']);
const OBJECT_TARGET_CATEGORIES = new Set(['belief', 'reflection', 'affective_association']);
const memoryTarget = {
  anyOf: [objectTarget, identityTarget, relationshipTarget, { type: 'null' }],
  description: description(
    '按 category 填 target：identity 填 identityField 与 fieldCardinality；relationship 填 counterpart（异于 subject）与 dimension；affective_association 填对象（{"ref":"P1"}/{"name":"…"}/{"world":"…"}）；belief 和 reflection 有明确对象同上，否则填 null 或省略；其余省略。',
    'Set target by category: identity uses {"identityField":...,"fieldCardinality":...}; relationship uses {"counterpart":...,"dimension":...} (counterpart must differ from subject); affective_association uses an ObjectTarget ({"ref":"P1"}, {"name":"..."}, or {"world":"..."}); belief and reflection use an ObjectTarget when specific, or null/omit otherwise; omit for all other categories.',
  ),
};
// The core ontology owns legal kind/family combinations. The wire category
// selects one combination; storage identity remains with state matching.
const CATEGORIES = Object.fromEntries([
  ...DIRECT_INGESTION_MEMORY_KINDS.filter(kind => !isStatefulMemoryKind(kind))
    .map(kind => [kind, { kind, stateFamily: 'not_applicable' }]),
  ...MEMORY_STATE_FAMILIES.flatMap(stateFamily => DIRECT_INGESTION_MEMORY_KINDS
    .filter(kind => isMemoryKindAllowedForStateFamily(kind, stateFamily))
    .map(kind => [stateFamily === 'goal' ? kind : stateFamily, { kind, stateFamily }])),
]);
const categoryDescriptions = {
  event: description('需后续沿用的决定、约定、方案或持续事项的新进展，以及原话明确讲述的独立经历或已发生的具体变化',
    'A decision, agreement, or plan to carry forward, new progress on an ongoing matter, or a distinct experience or concrete change explicitly reported as having happened.'),
  plan: description('未来打算', 'Future intention.'),
  commitment: description('已答应的责任', 'Accepted responsibility.'),
  open_loop: description('尚待跟进的事项', 'A matter awaiting follow-up.'),
  reflection: description(MEMORY_KIND_DEFINITIONS.reflection.description, 'A person’s reflection on an experience, or a reflection shared by several participants.'),
  identity: description(MEMORY_STATE_FAMILY_DEFINITIONS.identity.description, 'Identity, biographical facts, and the subject’s own romantic or marital status, such as single, dating, or married. Keep these separate from views about a relationship with a specific person.'),
  belief: description(MEMORY_STATE_FAMILY_DEFINITIONS.belief.description, 'Current or previous beliefs and views held by the subject.'),
  preference: description(MEMORY_STATE_FAMILY_DEFINITIONS.preference.description, 'Likes, dislikes, and tendencies in what the person chooses in relation to a specific object, activity, or situation.'),
  habit: description('原文明示频率或条件的重复行为规律', 'A repeated pattern of behavior with an explicitly stated frequency or condition.'),
  disposition: description('明确自述或跨情境的多次行为支持的稳定倾向', 'A stable tendency supported by explicit self-report or repeated behavior across situations.'),
  value: description(MEMORY_STATE_FAMILY_DEFINITIONS.value.description, 'Principles and values the subject regards as important, worth preserving, or worth prioritizing.'),
  capability: description(MEMORY_STATE_FAMILY_DEFINITIONS.capability.description, 'Knowledge, skills, and tasks the subject can perform, with their known proficiency and conditions.'),
  relationship: description(MEMORY_STATE_FAMILY_DEFINITIONS.relationship.description, 'A view of a role, trust, boundary, support, or other relationship, with its direction, holder, and scope. Record an individual’s view and a mutually confirmed relationship separately.'),
  affective_association: description(MEMORY_STATE_FAMILY_DEFINITIONS.affective_association.description, 'An emotional association with its trigger, experiencer, emotion, direct evidence, and changes over time.'),
  self_concept: description(MEMORY_STATE_FAMILY_DEFINITIONS.self_concept.description, 'The subject’s expressed understanding of themselves, their roles, and their life story.'),
  condition: description(MEMORY_STATE_FAMILY_DEFINITIONS.condition.description, 'Real conditions, needs, and constraints within a time and situation.'),
};
const categoryField = categories => ({ type: 'string', enum: categories, description: description(
  categories.map(category => `${category}=${categoryDescriptions[category].zh}`).join('；'),
  categories.map(category => `${category}=${categoryDescriptions[category].en}`).join(' '),
) });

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

export const detectExtractionLanguage = detectTextLanguage;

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
  return OUTPUT_LANGUAGE_NAMES.get(language) || '沿用直接证据的语言';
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
  english = false,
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
    const record = { ...message, metadata: message.sourceMetadata ?? message.metadata };
    const sourceKnown = sourceCalendarTimeKnown(record);
    const precision = sourceCalendarTimePrecision(record);
    let timeHeader = UNKNOWN_CALENDAR_TIME;
    if (sourceKnown && precision !== 'none' && message.timestamp !== UNKNOWN_CALENDAR_TIME) {
      if (precision === 'date' || isValidCalendarDate(message.timestamp)) {
        const dateText = clean(message.timestamp || message.occurredAt);
        const weekday = calendarWeekdayLabel(dateText);
        timeHeader = weekday ? `${dateText} (${weekday})` : dateText;
      } else {
        const localTimestamp = timestampInTimeZone(message.timestamp, timeZone);
        const weekday = localTimestamp ? calendarWeekdayLabel(localTimestamp.slice(0, 10)) : '';
        const timestamp = localTimestamp || message.timestamp || '';
        timeHeader = `${timestamp}${weekday ? ` (${weekday})` : ''}`;
      }
    }
    const formattedKnownAt = sourceKnown && message.knownAt && message.knownAt !== UNKNOWN_CALENDAR_TIME
      && message.knownAt !== message.occurredAt && (source || precision === 'date')
      ? formatCalendarTimestamp(message.knownAt, timeZone) || message.knownAt
      : '';
    const header = `${includeRefs ? `[${message.memoryRef}] ` : ""}[${timeHeader}] ${
      message.worldFrame ? `[world=${message.worldFrame}:${message.worldId || "primary"}] ` : ""
    }${language === "mixed" && message.sourceLanguage && message.sourceLanguage !== "unknown"
      ? `[source-language=${message.sourceLanguage}] ` : ""
    }${context ? `[${english ? 'Source' : '来源'} ${JSON.stringify(context)}] ` : ""}${personModel.reference(participant, message) || source?.sender.name || roleLabel(message.role, language)}${
      formattedKnownAt ? ` [${english ? 'Known at' : '获知时间'}=${formattedKnownAt}]` : ''
    }${english ? ': ' : '：'}`;
    if (evidenceReferences) modelLines.push(header + formatExtractionEvidence(String(message.text), message.memoryRef, evidenceReferences));
    return header + message.text;
  }).join("\n\n");
  return { input, modelInput: modelLines.join("\n\n") };
}

const entitySchema = { ...objectSchema({
  ref: { type: 'string', pattern: '^E[1-9][0-9]*$' }, kind: { type: 'string', enum: ENTITY_KINDS }, name: text,
  aliases: { type: 'array', items: text, description: description('原文明确提供的其他名称。', 'Other names explicitly given in the source.') },
  evidence: { ...objectSchema({ sourceRef: text, quote: text }),
    description: description('仅新人物（person/agent）填写：本窗口内出现该人物姓名或称谓的消息编号及原文；其他实体省略。',
      'For new people (person/agent) only: the message reference in this window containing their name or form of address and its exact wording; omit for other entities.') },
}), required: ['ref', 'kind', 'name', 'aliases'] };
export const EXTRACTION_ENTITY_SCHEMA = localizeSchema(entitySchema, 'zh');
const entityArray = { type: ['array', 'null'], items: entitySchema,
  description: description('本批可持续指代的人物、地点、组织、物品等；同一对象声明一次，记忆用 E 编号引用。',
    'People, places, organizations, objects, and other entities that can be referred to again in this batch. Declare each once and refer to it in memories by its E reference.') };

const absoluteExtractionTime = { type: 'object', additionalProperties: false, required: [], properties: {
  date: { type: ['string', 'null'], description: description('原文已确定到日的事发日期 YYYY-MM-DD。', 'The event date in YYYY-MM-DD when the source establishes the day.') },
  start: { type: ['string', 'null'], description: description('原文明示的发生时刻，带 UTC 偏移的 ISO 8601。', 'The explicitly stated start time in ISO 8601 with a UTC offset.') },
  end: { type: ['string', 'null'], description: description('原文明示的结束时刻，带 UTC 偏移的 ISO 8601。', 'The explicitly stated end time in ISO 8601 with a UTC offset.') },
} };
const extractionSchema = { ...objectSchema({
  entities: entityArray,
  causalExcerpts: { type: ['array', 'null'], items: objectSchema({
    sourceRef: { type: 'string', pattern: '^M[0-9]{4}$' },
    start: { type: 'string', minLength: 1 }, end: { type: 'string', minLength: 1 },
  }) },
  memories: { type: 'array', description: description('本批新增记忆。保留已确定的事项结果、实际进展、明确约定、人物事实和可独立追溯的经历。没有符合条件的信息时返回空数组。',
    'New memories from this batch. Retain confirmed outcomes, concrete progress, explicit agreements, facts about people, and experiences that can be traced independently. Return an empty array when nothing qualifies.'), items: { ...objectSchema({
    title: { type: 'string', description: description('简短具体的非空标题，用 ⟦P1⟧ 指称 people 表内人物。',
      'A short, specific non-empty title. Refer to people in the people table as ⟦P1⟧.') },
    content: { ...text, description: description(`${memoryContentDescription.zh}文字字段遵循窗口指定的输出语言。`,
      `${memoryContentDescription.en} Use the window’s specified language for text fields.`) },
    category: categoryField(Object.keys(CATEGORIES)),
    target: memoryTarget,
    key: { type: 'string', description: description('状态或反思的稳定键。', 'A stable key for a state or reflection.') },
    label: stateLabel,
    entityRefs: { type: ['array', 'null'], items: { type: 'string', pattern: '^E[1-9][0-9]*$' },
      description: description('仅填本次 entities 中已声明的 E 编号。已列入 people 的人物用结构化人物字段或正文人物引用。无额外实体填空数组或 null。',
        'List only E references declared in entities for this extraction. Use structured person fields or prose person references for people in the people table. Use an empty array or null when there are no additional entities.') },
    subject,
    actors: { type: 'array', description: description('有直接证据的人物角色；无法确定的条目省略。',
      'Include roles with direct evidence and omit uncertain entries.'), items: objectSchema({
      role: { type: 'string', enum: GENERATED_ACTOR_ROLES,
        description: description('experiencer=经历者；observer=直接观察者；participant=行动或决策参与者；belief_holder=观念持有者；preference_holder=偏好持有者。',
          'experiencer experienced the event. observer observed it directly. participant took part in the action or decision. belief_holder holds the belief. preference_holder holds the preference.') },
      person, confidence: score,
    }) },
    reality: { type: 'string', enum: [...REALITY_STATES, 'dream'],
      description: description('用户或助手讨论、构思、修改作品填 real，主体为实际发言或行动的人。作品内的情节填 fictional，主体为故事人物或世界。梦中情节填 dream。',
        'Use real for the user or assistant discussing, planning, or revising a work, with the actual speaker or actor as subject. Use fictional for events in the work, with a character or the story world as subject. Use dream for events within a dream.') },
    evidenceMode: { type: 'string', enum: GENERATED_EVIDENCE_MODES,
      description: description('explicit=原文明示的事实、感受、看法或计划；observed=直接观察结果；inferred=基于证据的可撤销推断。',
        'explicit means a fact, feeling, view, or plan stated in the source. observed means a direct observation. inferred means an inference based on evidence that can be revised.') },
    temporalState: { type: 'string', enum: TEMPORAL_STATES },
    revisionAction: { type: ['string', 'null'], enum: [...REVISION_ACTIONS, null] },
    // The extraction parser handles invalid time without rejecting the memory.
    time: true,
    confidence: { ...score, description: description('证据可靠程度。', 'Reliability of the evidence.') },
    importance: { ...score, description: description('对记忆拥有者的重要程度。', 'Importance to the memory owner.') },
    sourceRefs: { type: 'array', minItems: 1, description: description('支持内容的全部正文消息编号。',
      'All source message references that support the content.'),
      items: { type: 'string', pattern: '^M[0-9]{4}$' } },
  }), required: ['title', 'content', 'category', 'subject', 'actors', 'reality', 'evidenceMode', 'temporalState', 'revisionAction', 'time', 'confidence', 'importance', 'sourceRefs'] } },
}), required: ['memories'] };
export const LONG_TERM_EXTRACTION_SCHEMA = Object.freeze(localizeSchema(extractionSchema, 'zh'));

// Property order guides generation while the host validates the registered schema.
const modelExtractionSchema = structuredClone(extractionSchema);
// Legacy callers can still supply excerpts for independent relation analysis.
delete modelExtractionSchema.properties.causalExcerpts;
const modelMemories = modelExtractionSchema.properties.memories;
delete modelMemories.items.properties.label;
modelMemories.items.properties.content.description = memoryContentDescription;
const modelActors = modelMemories.items.properties.actors;
modelActors.description = description('主语之外有直接证据的参与者及其角色；共同主体列出各方，无额外参与者时可省略。',
  'List directly evidenced participants other than the subject and their roles. For a shared subject, list all parties. Omit when there are no other participants.');
delete modelActors.items.properties.confidence;
modelActors.items.required = ['role', 'person'];
modelMemories.items.properties.reality.description = description(
  '省略默认 real（现实及创作交流可省略）；作品内情节填 fictional，梦中情节填 dream。',
  'Defaults to real when omitted (omit for real life or discussing a work). Use fictional for events in a work, and dream for events within a dream.',
);
modelMemories.items.properties.evidenceMode.description = description(
  '省略默认 explicit（原文明示的事实、感受、看法或计划可省略）；直接观察填 observed，基于证据的可撤销推断填 inferred。',
  'Defaults to explicit when omitted (omit for facts, feelings, views, or plans stated in the source). Use observed for direct observations, and inferred for reversible inferences based on evidence.',
);
modelMemories.items.properties.revisionAction = {
  type: ['string', 'null'],
  enum: [...REVISION_ACTIONS, null],
  description: description('仅 event 和 reflection 填写。event 更正用 correct，取消用 cancel，普通新增可填 null 或省略；reflection 填非 null 枚举值。其余类别省略。',
    'Use only for event and reflection. For event use correct for corrections, cancel for cancellations, or null/omit for a new event; for reflection choose a non-null enum value. Omit for other categories.'),
};
modelMemories.items.properties.key = {
  type: 'string',
  description: description('仅 reflection 填写：同一反思用同一个键，新反思可留空。其余类别省略。',
    'Use only for reflection: stable key for the same reflection, empty for a new reflection. Omit for other categories.'),
};
const modelRelationshipTarget = modelMemories.items.properties.target.anyOf.find(branch => branch.properties?.counterpart);
delete modelRelationshipTarget.properties.judgment;
delete modelRelationshipTarget.properties.roleCode;
const calendarTime = extractionModelCalendarTime('zh');
modelMemories.items.properties.time = {
  description: description('填写事项本身的时间。可以直接填写完整日期。时间不明时可省略或填 null。',
    'Give the time of the matter described. A complete date can be used directly. Omit or use null when the time is unknown.'),
  anyOf: [calendarTime, EXTRACTION_MODEL_DATE, { type: 'null' }, absoluteExtractionTime],
};
{
  const { category, target, revisionAction, key, subject: modelSubject, sourceRefs, title, content, entityRefs, actors,
    reality, evidenceMode, temporalState, time, confidence, importance } = modelMemories.items.properties;
  modelMemories.items.properties = { category, target, revisionAction, key, subject: modelSubject, sourceRefs,
    title, content, entityRefs, actors, reality, evidenceMode, temporalState, time, confidence, importance };
}
modelMemories.items.required = ['category', 'subject', 'sourceRefs', 'title', 'content', 'temporalState', 'confidence', 'importance'];
export const LONG_TERM_EXTRACTION_MODEL_SCHEMA = Object.freeze(localizeSchema(modelExtractionSchema, 'zh'));
const englishModelSchema = localizeSchema(modelExtractionSchema, 'en');
englishModelSchema.properties.memories.items.properties.time.anyOf[0] = extractionModelCalendarTime('en');
export const extractionModelSchema = language => language === 'en' ? englishModelSchema : LONG_TERM_EXTRACTION_MODEL_SCHEMA;

const initialCategoryNotes = {
  event: null,
  reflection: null,
  identity: description('个人身份和生平，包括本人的婚恋状态。', 'Biographical facts, including the subject’s own romantic or marital status.'),
  belief: description('独立信念或观点。', 'An independent belief or view.'),
  relationship: description('个人看法与共同确认的关系分别记录。', 'Record individual views and mutual relationships separately.'),
  affective_association: description('与明确诱因相联的情绪。', 'Emotion tied to a trigger, including changes over time.'),
  preference: description('喜恶或选择倾向', 'likes, dislikes or choices'),
  habit: null,
  disposition: null,
  value: description('重视的原则', 'principles the subject values'),
  plan: null,
  commitment: null,
  open_loop: description('待跟进的事项', 'matter awaiting follow-up'),
  capability: description('知识、技能、熟练度和适用条件', 'knowledge or skill, proficiency and conditions'),
  self_concept: description('对自我、角色或人生的理解', 'how the subject sees themselves, their roles or life story'),
  condition: description('现实处境、需求或约束', 'current or past conditions, needs or constraints'),
};

function applyDescriptions(properties, notes, language) {
  for (const [field, note] of Object.entries(notes)) {
    if (note) properties[field].description = note[language];
    else delete properties[field].description;
  }
}

const TEMPORARY_PARTICIPANT_SYSTEM_RULE = Object.freeze({
  zh: '人物表中标为「临时参与者」的角色仅在当前情境一次性出场。事件叙述（title、content）中需要提及该角色时直接写其字面名称，不使用 ⟦P*⟧；仅为持久人物、事件主体或世界对象建立记忆，不将临时参与者用作 subject（即使其主动发言或自报姓名）、actors、target 或 entities 中的实体声明。',
  en: 'People labeled "Temporary participant" in the people table appear only once in this setting. Mention them by literal name in title or content when relevant without using ⟦P*⟧. Keep memory subjects (even when a temporary participant speaks or states their own name), structured actors, targets, and entities declarations for persistent people or non-temporary targets.',
});

export function temporaryParticipantSystemRule(language) {
  return language === 'en' ? TEMPORARY_PARTICIPANT_SYSTEM_RULE.en : TEMPORARY_PARTICIPANT_SYSTEM_RULE.zh;
}

function alignDefaultSystemPromptForTemporaryParticipants(prompt, language) {
  if (language === 'en') {
    return prompt
      .replace(
        'Use ⟦P1⟧ in title and content for people in the people table, and P1 in structured person fields.',
        `Use ⟦P1⟧ in title and content for persistent (non-temporary) people in the people table, and P1 in structured person fields. ${TEMPORARY_PARTICIPANT_SYSTEM_RULE.en}`,
      )
      .replace(
        'Declare a person outside the table once per window with an E reference.',
        'Declare a persistent person outside the table once per window with an E reference.',
      )
      .replace(
        'Use structured person fields or prose person references for people in the people table.',
        'Use structured person fields or prose person references for persistent people in the people table.',
      )
      .replace(
        "When a speaker states their own name or alias, put the speaker's reference in subject.",
        "When a persistent speaker states their own name or alias, put the speaker's reference in subject.",
      )
      .replace(
        'In actors list other directly evidenced participants and their roles, or all participants for a shared subject.',
        'In actors list other directly evidenced persistent participants and their roles, or all persistent participants for a shared subject.',
      );
  }
  return prompt
    .replace(
      'title 和 content 用 ⟦P1⟧ 指称 people 表内人物，人物结构字段用 P1。',
      `title 和 content 用 ⟦P1⟧ 指称 people 表内持久（非临时）人物，人物结构字段用 P1。${TEMPORARY_PARTICIPANT_SYSTEM_RULE.zh}`,
    )
    .replace(
      '表外人物在同一窗口用 E 编号声明一次',
      '表外持久人物在同一窗口用 E 编号声明一次',
    )
    .replace(
      'people 中的人物通过结构化人物字段或正文人物引用表达',
      'people 中的持久人物通过结构化人物字段或正文人物引用表达',
    )
    .replace(
      '说话人自报姓名或别名时，subject 填说话人的编号。',
      '持久说话人自报姓名或别名时，subject 填说话人的编号。',
    )
    .replace(
      'actors 列出主语之外有直接证据的参与者及其角色，共同主体列出各方。',
      'actors 列出主语之外有直接证据的持久参与者及其角色，共同主体列出持久各方。',
    );
}

function initialExtractionModelSchema(language, useDefaultPrompt, hasTemporary = false) {
  const schema = structuredClone(extractionModelSchema(language));
  const { entities, memories } = schema.properties;
  const entity = entities.items.properties;
  entity.evidence.properties.sourceRef = { ...EXTRACTION_MODEL_SOURCE_REFERENCE, title: 'SourceRef' };
  entity.evidence.properties.quote.description = description('逐字抄姓名或称谓。重复时用片段编号和包含该姓名或称谓的唯一短引文。',
    'Copy the name or form of address verbatim. When it repeats, cite a fragment and quote a unique short phrase containing the name or form of address.')[language];
  const item = memories.items;
  const { category, target, revisionAction, key, subject: modelSubject, sourceRefs: _sourceRefs, ...fields } = item.properties;
  item.properties = { category, target, revisionAction, key, subject: modelSubject,
    evidence: localizeSchema(EXTRACTION_MODEL_EVIDENCE, language), ...fields };
  item.required = item.required.map(field => field === 'sourceRefs' ? 'evidence' : field);
  const [calendar, date, unknown] = fields.time.anyOf;
  fields.time.anyOf = [calendar, date, unknown];
  if (!useDefaultPrompt) {
    if (hasTemporary) {
      entities.description = description('本批可持续指代的持久人物、地点、组织、物品等（不含临时参与者）；同一对象声明一次，记忆用 E 编号引用。',
        'Persistent people, places, organizations, objects, and other entities that can be referred to again in this batch (excluding temporary participants). Declare each once and refer to it in memories by its E reference.')[language];
      entity.evidence.description = description('仅新持久人物（person/agent，不含临时参与者）填写：本窗口内出现该人物姓名或称谓的消息编号及原文；其他实体省略。',
        'For new persistent people (person/agent, excluding temporary participants) only: the message reference in this window containing their name or form of address and its exact wording; omit for other entities.')[language];
      applyDescriptions(item.properties, {
        subject: description('本批持久（非临时）人物用 P。其他持久人物及参与行动的动物、组织用已声明的 E。共同主体、世界或未知主体用 {"scope":"shared"|"world"|"unknown","name":""}。不将临时参与者用作主体；状态填写实际持久主体，共同参与的约定属于事件。',
          'Use P for persistent (non-temporary) people in this batch and a declared E reference for other persistent people or for animals and organizations taking part in the action. Use {"scope":"shared"|"world"|"unknown","name":""} for a shared, world, or unknown subject. Do not use a temporary participant as subject. Use the actual persistent holder for a state and event for a mutual agreement.'),
        title: description('简短具体的非空标题，用 ⟦P1⟧ 指称 people 表内持久（非临时）人物；提及临时参与者时直接写字面名称。',
          'A short, specific non-empty title. Refer to persistent (non-temporary) people in the people table as ⟦P1⟧; mention temporary participants by literal name.'),
        content: description('概括这条记忆记录的事项或事实，people 中的持久（非临时）人物用 ⟦P1⟧ 指称，提及临时参与者时直接写字面名称。',
          'Summarize the event or fact recorded in this memory directly. Refer to persistent (non-temporary) people in the people table as ⟦P1⟧, and mention temporary participants by literal name.'),
        actors: description('主语之外有直接证据的持久（非临时）参与者及其角色；共同主体列出持久各方，无额外持久参与者时可省略。',
          'List directly evidenced persistent (non-temporary) participants other than the subject and their roles. For a shared subject, list persistent parties. Omit when there are no other persistent participants.'),
      }, language);
      const modelRelationship = target.anyOf.find(branch => branch.properties?.counterpart);
      if (modelRelationship?.properties?.counterpart) {
        modelRelationship.properties.counterpart.description = description('填写关系中的另一名持久（非临时）参与者，与 subject 指向不同的人。',
          'Identify the other persistent (non-temporary) participant in the relationship, a different person from subject.')[language];
      }
    }
    return schema;
  }

  delete memories.description;
  if (hasTemporary) {
    entities.description = description('本批可持续指代的持久人物、地点、组织、物品等（不含临时参与者）；同一对象声明一次，记忆用 E 编号引用。',
      'Persistent people, places, organizations, objects, and other entities that can be referred to again in this batch (excluding temporary participants). Declare each once and refer to it in memories by its E reference.')[language];
  } else {
    delete entities.description;
  }
  applyDescriptions(entity, { aliases: description('原文提供的其他名称。', 'Other names from the source.'),
    evidence: hasTemporary
      ? description('仅新持久人物（person/agent，不含临时参与者）填写字面姓名或称谓，其他实体省略。',
        'For new persistent people (person/agent, excluding temporary participants) only: literal name or form of address from this window; omit for other entities.')
      : description('仅新人物（person/agent）填写字面姓名或称谓，其他实体省略。',
        'For new people (person/agent) only: literal name or form of address from this window; omit for other entities.') }, language);
  const modelPerson = fields.actors.items.properties.person;
  modelPerson.title = 'Person';
  modelPerson.anyOf[0].title = 'PersonRef';
  modelPerson.anyOf[0].properties.ref.title = 'ParticipantRef';
  modelPerson.anyOf[1].title = 'NamedPerson';
  modelSubject.anyOf = [modelPerson, modelSubject.anyOf.at(-1)];
  const categoryNotes = Object.entries(initialCategoryNotes)
    .filter(([, note]) => note)
    .map(([name, note]) => `${name}=${note[language].replace(/[。.]$/u, '')}`)
    .join(language === 'en' ? '; ' : '；');
  category.description = language === 'en'
    ? `Choose from the memory category enum. Input relationships labels such as support only describe relationships between people. ${categoryNotes}.`
    : `从本契约的记忆类别枚举中选择。输入 relationships 的关系词（如 support）仅用于理解人物关系。${categoryNotes}。`;
  const [modelObjectTarget, modelIdentityTarget, modelRelationship] = target.anyOf;
  delete modelObjectTarget.description;
  modelObjectTarget.anyOf = [modelPerson, modelObjectTarget.anyOf.at(-1)];
  applyDescriptions(modelIdentityTarget.properties, {
    identityField: description('occupation 包括曾任职业。', 'occupation includes past jobs.'),
    fieldCardinality: description('single=单值（婚恋必用），multi_item=可并存，sequence=经历顺序。',
      'single for one value (required for relationship_status), multi_item for coexisting values, sequence for a chronology.'),
  }, language);
  modelRelationship.properties.counterpart = {
    ...modelPerson,
    description: hasTemporary
      ? description('填写关系中的另一名持久（非临时）参与者，与 subject 指向不同的人。',
        'Identify the other persistent (non-temporary) participant in the relationship, a different person from subject.')[language]
      : modelRelationship.properties.counterpart.description,
  };
  applyDescriptions(modelRelationship.properties, {
    dimension: description('人际界限用 boundary，同事等关系用 other。', 'boundary for interpersonal limits, other for coworkers and similar roles.'),
  }, language);
  applyDescriptions(item.properties, {
    subject: hasTemporary
      ? description('人物表持久人物用 {"ref":"P1"}，已声明的持久人、动物或组织用 {"ref":"E1"}，原文名称用 {"name":"…"}，共同/世界/未知主体用 {"scope":"shared"|"world"|"unknown","name":""}；临时参与者不作主体。',
        'Use {"ref":"P1"} for a persistent listed person, {"ref":"E1"} for a declared persistent person, animal or organization, {"name":"…"} for a literal name, or {"scope":"shared"|"world"|"unknown","name":""} for a shared, world, or unknown subject; do not use temporary participants as subject.')
      : description('人物表用 {"ref":"P1"}，已声明的人、动物或组织用 {"ref":"E1"}，原文名称用 {"name":"…"}，共同/世界/未知主体用 {"scope":"shared"|"world"|"unknown","name":""}。',
        'Use {"ref":"P1"} for a listed person, {"ref":"E1"} for a declared person, animal or organization, {"name":"…"} for a literal name, or {"scope":"shared"|"world"|"unknown","name":""} for a shared, world, or unknown subject.'),
    evidence: description('先列核心证据，再列其他支持消息。', 'Primary evidence first, then other supporting messages.'),
    title: hasTemporary
      ? description('简短非空标题；人物表内持久人物用 ⟦P1⟧，临时参与者写字面名称。', 'A short non-empty title; use ⟦P1⟧ for persistent listed people and literal names for temporary participants.')
      : description('简短非空标题。', 'A short non-empty title.'),
    content: hasTemporary
      ? description('title 和 content 中用 ⟦P1⟧ 指称人物表中的持久（非临时）人物，提及临时参与者时直接写字面名称。', 'Use ⟦P1⟧ for persistent (non-temporary) listed people in title and content, and literal names for temporary participants.')
      : description('title 和 content 中用 ⟦P1⟧ 指称人物表中的人。', 'Use ⟦P1⟧ for listed people in title and content.'),
    actors: hasTemporary
      ? description('列出主语之外的持久（非临时）参与人及其角色；无额外持久参与人可省略。', 'List persistent (non-temporary) participants other than the subject; omit when none.')
      : description('无额外参与人可省略。', 'Omit when there are no other participants.'),
    reality: description('省略默认 real；作品情节填 fictional，梦境填 dream。', 'Defaults to real when omitted; fictional for story events, dream for dream events.'),
    evidenceMode: description('省略默认 explicit；直接观察填 observed，基于证据推断填 inferred。', 'Defaults to explicit when omitted; observed for direct observation, inferred for reversible inference.'),
    time: description('时间不明可省略或填 null。', 'Omit or use null when the time is unknown.'),
  }, language);
  delete fields.actors.items.properties.role.description;
  applyDescriptions(calendar.properties, {
    ref: description('本条内提供时间依据的证据。', 'Evidence reference that anchors the time.'),
    date: description('YYYY、YYYY-MM、YYYY-MM-DD，或含首尾的 2023-05..2023-07。', 'YYYY, YYYY-MM, YYYY-MM-DD or inclusive range 2023-05..2023-07.'),
    offset: description('相对发言日。本周 0week，上月 -1month，下周 1week。', 'Relative to the message date. 0week for this week, -1month for last month, 1week for next week.'),
    month: description('配合 year 偏移选择月份。', 'Select a month within a year offset.'),
    day: description('配合 month 偏移，或 year 偏移加 month。', 'Select a day within a month offset, or a year offset with month.'),
    boundary: description('选周期首日或末日。整个周期时省略。', 'Select the first or last day of a period. Omit for the whole period.'),
    through: description('区间结束，含结束日，字段和基准同起点。', 'Inclusive end of a range, with the same fields and anchor as the start.'),
    spansRange: description('事件贯穿整个区间时填 true。', 'Use true when the event spans the whole range.'),
    clock: description('now 取发言时刻。明确钟点用当地 HH:mm 加日期。', 'now takes the message timestamp. Use local HH:mm with a date for a stated time.'),
  }, language);
  return schema;
}
const initialModelSchemas = { zh: initialExtractionModelSchema('zh', true, false), en: initialExtractionModelSchema('en', true, false) };
const initialTemporaryModelSchemas = { zh: initialExtractionModelSchema('zh', true, true), en: initialExtractionModelSchema('en', true, true) };
const customPromptModelSchemas = { zh: initialExtractionModelSchema('zh', false, false), en: initialExtractionModelSchema('en', false, false) };
const customPromptTemporaryModelSchemas = { zh: initialExtractionModelSchema('zh', false, true), en: initialExtractionModelSchema('en', false, true) };

export function extractionRepairDraftProperties(language, { hasTemporary = false } = {}) {
  const table = hasTemporary ? initialTemporaryModelSchemas : initialModelSchemas;
  const { entities, memories } = table[language === 'en' ? 'en' : 'zh'].properties;
  const { evidence: _evidence, ...properties } = memories.items.properties;
  const { sourceRefs } = extractionModelSchema(language).properties.memories.items.properties;
  return { entities, sourceRefs, memories: { ...memories, items: { ...memories.items,
    properties: { ...properties, sourceRefs },
    required: memories.items.required.map(field => field === 'evidence' ? 'sourceRefs' : field),
  } } };
}

export function buildLongTermExtractionRequest({ systemPrompt, ...source }) {
  const built = buildLongTermExtractionInput(source);
  const english = built.promptLanguage === 'en';
  const hasTemporary = built.participants.some(person => person.temporary);
  const suppliedPrompt = clean(systemPrompt);
  const defaultPrompt = loadLongTermExtractionSystemPrompt(english ? ENGLISH_PROMPT_PATH : undefined);
  const resolvedPrompt = suppliedPrompt
    || (hasTemporary ? alignDefaultSystemPromptForTemporaryParticipants(defaultPrompt, built.promptLanguage) : defaultPrompt);
  const modelSchemas = suppliedPrompt
    ? (hasTemporary ? customPromptTemporaryModelSchemas : customPromptModelSchemas)
    : (hasTemporary ? initialTemporaryModelSchemas : initialModelSchemas);
  return { built, request: {
    input: built.input,
    modelInput: built.modelInput,
    systemPrompt: resolvedPrompt,
    promptLanguage: built.promptLanguage,
    schema: LONG_TERM_EXTRACTION_SCHEMA,
    modelSchema: modelSchemas[built.promptLanguage],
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
  memoryOwner,
  userName,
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
  const allMessages = standardizedWindows.flatMap(window => {
    const scoped = message => ({ ...message, archiveWindowId: window.id });
    return [...window.previousContextMessages.map(scoped), ...window.messages, ...window.continuationGuidanceMessages.map(scoped)];
  });
  const language = standardizedWindows[0].sourceLanguage;
  const sameLanguage = standardizedWindows.every(window => window.sourceLanguage === language);
  const promptLanguage = sameLanguage && language === 'en' ? 'en' : 'zh';
  const english = promptLanguage === 'en';
  const section = (zh, en) => `【${english ? en : zh}】`;
  memoryOwner ??= english ? 'Memory owner' : '记忆拥有者';
  userName ??= english ? 'User' : '对方';
  const participants = collectExtractionActors(allMessages, { companionName: memoryOwner, primaryUserName: userName, ...identity });
  const agentId = identity.agentId || identity.companionId || 'agent';
  const personModel = createExtractionPersonModel(repository, agentId, allMessages, participants, readEntityHints, promptLanguage);
  const owner = participants.find(participant => participant.actorRole === 'agent');
  const evidenceReferences = new Map();
  const entityHintMemoryIds = new Set(personModel.hintMemoryIds);
  const windowLanguages = standardizedWindows.flatMap(({ label, sourceLanguage }) => {
    const name = OUTPUT_LANGUAGE_NAMES.get(sourceLanguage);
    return name ? [`${label}：${name}`] : [];
  });
  const languageInstruction = !sameLanguage && windowLanguages.length
    ? `${windowLanguages.join('；')}。其余窗口沿用直接证据的语言`
    : extractionOutputLanguage(sameLanguage ? language : 'mixed');
  const ownerRef = owner ? personModel.reference(owner) : memoryOwner;
  const precisions = new Set(allMessages.map(message => {
    const record = { ...message, metadata: message.sourceMetadata ?? message.metadata };
    return !sourceCalendarTimeKnown(record) || message.timestamp === UNKNOWN_CALENDAR_TIME
      ? 'none' : sourceCalendarTimePrecision(record);
  }));
  const timeNotes = [
    english ? `Time zone: ${timeZone}. Message timestamps include the UTC offset. Resolve relative dates from the local date of each message.`
      : `时间基准时区：${timeZone}。消息时间按该时区显示并带 UTC 偏移；相对日期以对应消息的当地日期为准。`,
    ...(precisions.has('date') ? [
      english ? 'Messages stamped YYYY-MM-DD provide a calendar date only (no clock time).'
        : '仅标 YYYY-MM-DD 的消息只提供公历日期，不含具体时刻。',
    ] : []),
    ...(precisions.has('none') ? [
      english ? 'Messages stamped [unknown] have no calendar anchor: keep unanchored relative timing in content and omit time, while still recording explicit calendar dates or ranges stated in the text in time.'
        : '标为 [unknown] 的消息无日历基准：未写明公历日期的相对时间留在正文并留空 time，原文明确陈述的公历日期或区间照常写入 time。',
    ] : []),
  ];
  const parts = [
    section(`输出语言：${languageInstruction}`, 'Output language: English'),
    english ? `Memory owner: ${ownerRef}` : `记忆拥有者：${ownerRef}`,
    ...timeNotes,
    section('人物表', 'People'),
    JSON.stringify(personModelTable(personModel)),
  ];
  for (const window of standardizedWindows) {
    const messageOptions = { timeZone, language: window.sourceLanguage, english, participants, personModel };
    const { input: previousContext } = formatMessages(window.previousContextMessages, messageOptions);
    const conversation = formatMessages(window.messages, { ...messageOptions, includeRefs: true, evidenceReferences });
    const { input: continuationGuidance } = formatMessages(window.continuationGuidanceMessages, messageOptions);
    if (standardizedWindows.length > 1 || window.id) {
      parts.push('', section(`语义归档窗口 ${window.label}`, `Archive window ${window.label}`));
    }
    const entityHints = new Map();
    for (const message of window.messages) for (const { name, reality, narrative, memoryIds } of personModel.hintsByMessage.get(message) || []) {
      if (!narrative) continue;
      for (const id of memoryIds) entityHintMemoryIds.add(id);
      entityHints.set(JSON.stringify([name, reality]), { name, reality });
    }
    if (entityHints.size) parts.push('', section('已知实体', 'Known entities'), JSON.stringify([...entityHints.values()]));
    const relationships = [...personModel.relationshipComparisons(window.id).values()];
    if (relationships.length) {
      for (const entry of relationships) entityHintMemoryIds.add(entry.memoryId);
      parts.push('', section('可匹配的已有关系', 'Existing relationship candidates'), JSON.stringify(relationships.map(entry => entry.display)));
    }
    const sameNames = personModel.sameNameCandidates(window.messages);
    if (sameNames.length) {
      parts.push('', section('同名人物候选', 'People who share a name'), JSON.stringify(sameNames),
        english ? 'Choose the P reference using the source text and relationships. When the person is ambiguous, preserve the literal name in the memory text and use name in the person field.'
          : '结合对应原话和人物关系选择 P 编号。归属未明时，正文保留字面称呼，人物字段填写 name。');
    }
    if (previousContext) {
      parts.push(
        "",
        section('只读的前文衔接', 'Earlier context'),
        "",
        previousContext,
      );
    }
    if (conversation.input) {
      parts.push('', section('待提取记忆的对话正文', 'Conversation evidence'), '', conversation);
    }
    if (continuationGuidance) {
      parts.push(
        "",
        section('只读的后文衔接', 'Later context'),
        "",
        continuationGuidance,
      );
    }
  }
  const render = field => `${parts.map(part => typeof part === 'string' ? part : part[field]).join("\n").trim()}\n`;
  return {
    input: render('input'),
    modelInput: render('modelInput'),
    promptLanguage,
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

function exactFields(value, required, optional, path, english = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(english ? `${path} must be an object.` : `${path} 必须是对象。`);
  const missing = required.filter(key => !Object.hasOwn(value, key));
  const unexpected = Object.keys(value).filter(key => !required.includes(key) && !optional.includes(key));
  if (missing.length || unexpected.length) throw new Error(english
    ? `${path} has missing fields: ${missing.join(', ') || 'none'}. Unexpected fields: ${unexpected.join(', ') || 'none'}.`
    : `${path} 字段不符合约定；缺少：${missing.join(', ') || '无'}；不适用：${unexpected.join(', ') || '无'}。`);
}

function requireEnum(value, allowed, path, english = false) {
  if (!allowed.includes(value)) {
    const received = JSON.stringify(value)?.slice(0, 80);
    throw new Error(english ? `${path} received ${received}. Allowed values: ${allowed.map(String).join(', ')}.`
      : `${path} 无效（收到 ${received}，允许值：${allowed.map(String).join(', ')}）。`);
  }
}

function decodeExtractionLabel(value, { codec, personModel, declarationFor, path, english = false, allowEmpty = false } = {}) {
  const raw = clean(value);
  const refs = scanExtractionWireReferences(raw);
  if (!refs.length) return raw;
  const entityFor = codec ? codec.decodeEntity : personModel ? ref => personModel.entityId(ref) : null;
  const labelFor = codec ? codec.readableLabel : personModel ? personModel.readableLabel : null;
  const unresolvedError = token => new Error(english
    ? `${path} contains an unresolved placeholder ⟦${token}⟧.`
    : `${path} 包含无法解码的占位符 ⟦${token}⟧。`);
  const resolvedDeclarations = new Map();
  for (const token of refs) {
    if (token.startsWith('P')) {
      if (!entityFor || !isPersonReference(token)) throw unresolvedError(token);
      let entityId;
      try { entityId = entityFor(token); } catch { throw unresolvedError(token); }
      if (!entityId) throw unresolvedError(token);
    } else {
      if (!/^E[1-9][0-9]*$/u.test(token)) throw unresolvedError(token);
      const entity = declarationFor?.(token);
      if (!entity || typeof entity.name !== 'string' || !clean(entity.name)) throw unresolvedError(token);
      resolvedDeclarations.set(token, { name: clean(entity.name) });
    }
  }
  const decoded = clean(decodePersonText(raw, entityFor || undefined, labelFor || undefined,
    ref => resolvedDeclarations.get(ref)).text);
  const remaining = scanExtractionWireReferences(decoded);
  if ((!allowEmpty && !decoded) || remaining.length) throw unresolvedError(remaining[0] || refs[0]);
  return decoded;
}

function decodePersonLabelField(entry, fieldPath, decodeOptions) {
  if (!isPlainObject(entry)) return entry;
  let next = entry;
  if (Object.hasOwn(entry, 'name') && typeof entry.name === 'string') {
    const decoded = decodeExtractionLabel(entry.name, { ...decodeOptions, path: `${fieldPath}.name`, allowEmpty: Boolean(entry.scope) });
    if (decoded !== entry.name) next = { ...next, name: decoded };
  }
  if (Object.hasOwn(entry, 'world') && typeof entry.world === 'string') {
    const decoded = decodeExtractionLabel(entry.world, { ...decodeOptions, path: `${fieldPath}.world` });
    if (decoded !== entry.world) next = { ...next, world: decoded };
  }
  return next;
}

function validatePerson(value, path, { scope = false, world = false, english = false } = {}) {
  exactFields(value, [], ['ref', 'name', ...(scope ? ['scope'] : []), ...(world ? ['world'] : [])], path, english);
  if (Object.hasOwn(value, 'ref') && Object.keys(value).length === 1 && typeof value.ref === 'string' && personReferencePattern.test(value.ref)) return;
  if (Object.hasOwn(value, 'name') && Object.keys(value).length === 1 && typeof value.name === 'string' && clean(value.name)) return;
  if (world && Object.keys(value).length === 1 && typeof value.world === 'string' && clean(value.world)) return;
  if (scope && Object.keys(value).sort().join() === 'name,scope'
    && ['shared', 'world', 'unknown'].includes(value.scope) && typeof value.name === 'string') return;
  throw new Error(english
    ? `${path} must contain a person reference or literal name${scope ? ', or a subject scope' : ''}${world ? ', or a world object' : ''}.`
    : `${path} 必须是人物引用、原文名称${scope ? '或明确的主体范围' : ''}${world ? '或世界对象' : ''}。`);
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

function decodeExtractionOutput(value, english = false) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(extractionJsonText(value)); }
  catch (error) { throw new Error((english ? 'Long-term extraction did not return valid JSON: ' : '长期记忆提取模型输出不是有效 JSON：') + error.message); }
}

const extractionDate = new RegExp(EXTRACTION_MODEL_DATE.pattern, 'u');
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function unwrapLegacyTarget(category, target) {
  if (!isPlainObject(target)) return target;
  const keys = Object.keys(target);
  if (keys.length !== 1) return target;
  if ((category === 'belief' || category === 'reflection') && keys[0] === 'object') return target.object;
  if (category === 'affective_association' && keys[0] === 'trigger') return target.trigger;
  return target;
}

function unwrapLegacyClassification(memory) {
  if (!isPlainObject(memory) || !isPlainObject(memory.classification)) return memory;
  const candidate = { ...memory };
  const classification = memory.classification;
  const category = typeof candidate.category === 'string' ? candidate.category : classification.category;
  const conflicts = {};
  for (const [field, rawValue] of Object.entries(classification)) {
    if (field === 'classification') {
      conflicts[field] = rawValue;
      continue;
    }
    const existing = candidate[field];
    const normalizedNew = field === 'target' ? unwrapLegacyTarget(category, rawValue) : rawValue;
    const normalizedExisting = field === 'target' ? unwrapLegacyTarget(category, existing) : existing;
    if (!Object.hasOwn(candidate, field) || existing == null) {
      candidate[field] = rawValue;
    } else if (rawValue == null || isDeepStrictEqual(normalizedExisting, normalizedNew)) {
      continue;
    } else {
      conflicts[field] = rawValue;
    }
  }
  if (Object.keys(conflicts).length) candidate.classification = conflicts;
  else delete candidate.classification;
  return candidate;
}

function stateDraftKey(category, label, candidate) {
  const identity = [category, label, candidate.content, candidate.subject, candidate.target, candidate.sourceRefs];
  return 'state-draft-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24);
}

const SUBJECT_SCOPES = new Set(['shared', 'world', 'unknown']);

function decodePersonReference(value, { allowScope = false } = {}) {
  if (typeof value === 'string') return personReferencePattern.test(value) ? { ref: value } : value;
  if (isPlainObject(value) && Object.hasOwn(value, 'ref') && typeof value.ref === 'string' && personReferencePattern.test(value.ref)
    && Object.hasOwn(value, 'name') && Object.keys(value).length === 2) return { ref: value.ref };
  if (allowScope && isPlainObject(value) && SUBJECT_SCOPES.has(value.scope) && value.name == null) {
    return { ...value, name: '' };
  }
  return value;
}

function decodeTargetPeople(target, category) {
  if (OBJECT_TARGET_CATEGORIES.has(category)) return decodePersonReference(target);
  if (!isPlainObject(target)) return target;
  const decoded = { ...target };
  if (Object.hasOwn(decoded, 'counterpart')) decoded.counterpart = decodePersonReference(decoded.counterpart);
  const claim = decoded.judgment?.samePerson;
  if (claim && typeof claim === 'object' && Object.hasOwn(claim, 'person') && Array.isArray(claim.anchors)) {
    decoded.judgment = { ...decoded.judgment, samePerson: { ...claim, person: decodePersonReference(claim.person),
      anchors: claim.anchors.map(anchor => anchor && Object.hasOwn(anchor, 'person')
        ? { ...anchor, person: decodePersonReference(anchor.person) } : anchor) } };
  }
  return decoded;
}

function restoreMemoryFields(memory) {
  const category = memory?.category;
  if (typeof category !== 'string' || !Object.hasOwn(CATEGORIES, category)) return memory;
  const { kind, stateFamily } = CATEGORIES[category];
  const stateful = isStatefulMemoryKind(kind);
  const hasTarget = TARGET_CATEGORIES.has(stateFamily) || OPTIONAL_OBJECT_TARGET_CATEGORIES.has(category);
  const candidate = { ...memory };
  if (Object.hasOwn(candidate, 'target')) candidate.target = unwrapLegacyTarget(category, candidate.target);
  if (OPTIONAL_OBJECT_TARGET_CATEGORIES.has(category) && candidate.target === '') candidate.target = null;
  if (OPTIONAL_OBJECT_TARGET_CATEGORIES.has(category) && Object.hasOwn(candidate, 'target') && candidate.target === undefined) delete candidate.target;
  if (category === 'identity' && isPlainObject(candidate.target)) {
    let fieldCardinality = candidate.target.fieldCardinality;
    if (fieldCardinality === 'single_item') fieldCardinality = 'single';
    if (candidate.target.identityField === 'relationship_status'
      && STATE_IDENTITY_FIELD_CARDINALITIES.includes(fieldCardinality)) {
      fieldCardinality = 'single';
    }
    if (fieldCardinality !== candidate.target.fieldCardinality) {
      candidate.target = { ...candidate.target, fieldCardinality };
    }
  }
  if (category === 'relationship' && isPlainObject(candidate.target) && candidate.target.roleCode == null) {
    const { roleCode: _roleCode, ...target } = candidate.target;
    candidate.target = target;
  }
  if (!hasTarget) delete candidate.target;
  if (Object.hasOwn(candidate, 'subject')) candidate.subject = decodePersonReference(candidate.subject, { allowScope: true });
  if (Object.hasOwn(candidate, 'target')) candidate.target = decodeTargetPeople(candidate.target, category);
  if (!stateful) delete candidate.label;
  if (kind === 'event') delete candidate.key;
  if (kind === 'reflection') {
    if (candidate.key == null) candidate.key = '';
    if (candidate.revisionAction == null) candidate.revisionAction = 'add';
  }
  if (candidate.temporalState === 'ongoing') candidate.temporalState = 'in_progress';
  if (stateful) {
    if (candidate.revisionAction == null) candidate.revisionAction = null;
    if (candidate.label == null || (typeof candidate.label === 'string' && !clean(candidate.label))) {
      const derivedLabel = typeof candidate.title === 'string' ? deriveStateLabel(candidate.title) : '';
      if (derivedLabel) candidate.label = derivedLabel;
      else if (candidate.label == null) candidate.label = '';
    }
    if (candidate.key == null || candidate.key === '') {
      // This key identifies this draft. State matching owns the final identity.
      candidate.key = stateDraftKey(category, candidate.label, candidate);
    }
  } else if (kind === 'event' && candidate.revisionAction == null && TEMPORAL_STATES.includes(candidate.temporalState)) {
    candidate.revisionAction = candidate.temporalState === 'cancelled' ? 'cancel' : 'add';
  }
  if (candidate.reality == null) candidate.reality = 'real';
  if (candidate.evidenceMode == null) candidate.evidenceMode = 'explicit';
  if (candidate.actors == null) candidate.actors = [];
  if (Array.isArray(candidate.actors)) candidate.actors = candidate.actors.map(actor => {
    if (!actor || typeof actor !== 'object' || Array.isArray(actor)) return actor;
    return { ...actor, ...(Object.hasOwn(actor, 'person') && { person: decodePersonReference(actor.person) }),
      ...(!Object.hasOwn(actor, 'confidence') && { confidence: candidate.confidence }) };
  });
  if (!Object.hasOwn(candidate, 'time') || candidate.time === undefined) candidate.time = null;
  if (typeof candidate.time === 'string' && extractionDate.test(candidate.time)) candidate.time = { date: candidate.time };
  return candidate;
}

/** Restore the application representation before validating any model draft. */
const calendarArgumentKeys = Object.keys(calendarTime.properties).filter(key => key !== 'date');
const hasCalendarArguments = time => time && typeof time === 'object'
  && calendarArgumentKeys.some(key => Object.hasOwn(time, key));

export function decodeLongTermExtractionOutput(output, { evidenceReferences, messages, timeZone, personModel, discardLegacyTimeEvidence = false } = {}) {
  if (!isPlainObject(output) || !Array.isArray(output.memories)) return output;
  const memories = output.memories.map(unwrapLegacyClassification);
  const hasCalendar = memories.some(memory => hasCalendarArguments(memory?.time));
  let references = evidenceReferences;
  if (!references && messages && (hasCalendar || memories.some(memory => memory && Object.hasOwn(memory, 'evidence')))) {
    references = new Map();
    for (const message of messages) formatExtractionEvidence(message.text, message.memoryRef, references);
  }
  const byRef = messages ? new Map(messages.map(message => [message.memoryRef, message])) : null;
  return { ...output,
    ...(Object.hasOwn(output, 'entities') ? { entities: decodeExtractionEntities(output.entities) } : {}),
    memories: memories.map(memory => {
      if (!memory || typeof memory !== 'object' || Array.isArray(memory)) return memory;
      let draft = restoreMemoryFields(decodeExtractionEvidence(memory, references));
      if (draft === memory) draft = { ...draft };
      if (discardLegacyTimeEvidence) delete draft.timeEvidence;
      if (hasCalendarArguments(draft.time)) {
        const ref = references?.get(draft.time.ref);
        const anchor = Array.isArray(draft.sourceRefs) && draft.sourceRefs.includes(ref) ? byRef?.get(ref) : null;
        draft.time = resolveExtractionCalendarTime(draft.time, anchor, timeZone);
      }
      if (Array.isArray(draft.entityRefs) && personModel && draft.entityRefs.some(isPersonReference)) {
        draft.entityRefs = stripKnownPersonEntityRefs(draft, personModel, byRef);
      }
      return draft;
    }),
  };
}

/** Parse the model contract. Identity references are resolved at normalization. */
export function parseGeneratedLongTermExtraction(value, context = {}) {
  const output = decodeExtractionOutput(value, context.promptLanguage === 'en');
  return parseDecodedLongTermExtraction(decodeLongTermExtractionOutput(output, context), context);
}

export function parseDecodedLongTermExtraction(output, context = {}) {
  return parseExtractionCandidates(output, context).parsed;
}

function parseExtractionCandidates(parsed, context, { failures, normalize = false, entityBindings } = {}) {
  const { messages, timeZone } = context;
  const english = context.promptLanguage === 'en';
  const say = (zh, en) => english ? en : zh;
  const fields = (...args) => exactFields(...args, english);
  const enumValue = (...args) => requireEnum(...args, english);
  const personValue = (value, path, options) => validatePerson(value, path, { ...options, english });
  let validationError;
  try {
    fields(parsed, ['memories'], ['entities', 'causalExcerpts'], say('长期记忆提取模型输出', 'Extraction output'));
  } catch (error) {
    if (!failures || !Array.isArray(parsed?.memories)) throw error;
    validationError = error;
  }
  if (!Array.isArray(parsed.memories)) throw new Error(say('memories 必须是数组。', 'memories must be an array.'));
  const messagesByRef = messages ? new Map(messages.map(message => [message.memoryRef, message])) : null;
  const { byRef: entityByRef, errors: entityErrors, reanchors, tableError } = extractionEntityTable(parsed.entities, {
    bindings: entityBindings, inspect: Boolean(failures), english, findMessage: messagesByRef && (ref => messagesByRef.get(ref)),
    messages, personModel: context.personModel, participants: context.participants, identity: context,
  });
  const getEntity = ref => {
    const entity = entityByRef.get(ref);
    const issue = entityErrors.get(ref) || (!entity && tableError);
    if (issue) throw issue;
    return entity;
  };
  const normalizeMemory = normalize ? extractionMemoryNormalizer(context, entityByRef, messagesByRef, reanchors) : null;
  const properties = LONG_TERM_EXTRACTION_SCHEMA.properties.memories.items.properties;
  const knownParticipant = person => context.participants?.length && !person.scope && !person.ref?.startsWith('E')
    ? resolveExtractionActor(person, context) : null;
  const parseMemory = (candidate, index) => {
    const path = `memories[${index}]`;
    if (isPlainObject(candidate?.classification) && Object.keys(candidate.classification).length) {
      const keys = Object.keys(candidate.classification).join(', ');
      throw new Error(say(`${path} 顶层字段与 classification 冲突：${keys}。`,
        `${path} has conflicting top-level and classification fields: ${keys}.`));
    }
    enumValue(candidate?.category, Object.keys(CATEGORIES), `${path}.category`);
    const { kind, stateFamily } = CATEGORIES[candidate.category];
    const stateful = isStatefulMemoryKind(kind);
    const memoryRequiredFields = ['category', 'title', 'content', 'subject', 'actors', 'reality', 'evidenceMode', 'temporalState',
      'revisionAction', 'confidence', 'importance',
      ...(kind === 'reflection' ? ['key'] : stateful ? ['key', 'label'] : []),
      ...(TARGET_CATEGORIES.has(stateFamily) ? ['target'] : [])];
    const memoryOptionalFields = ['entityRefs', 'time', 'evidence', 'sourceRefs', ...(OPTIONAL_OBJECT_TARGET_CATEGORIES.has(candidate.category) ? ['target'] : [])];
    fields(candidate, memoryRequiredFields, memoryOptionalFields, path);
    for (const field of ['title', 'content']) {
      if (typeof candidate[field] !== 'string' || (field === 'content' && !clean(candidate[field]))) throw new Error(say(`${path}.${field} 无效。`, `${path}.${field} is invalid.`));
    }
    for (const field of ['reality', 'evidenceMode', 'temporalState']) {
      enumValue(candidate[field], properties[field].enum, `${path}.${field}`);
    }
    enumValue(candidate.revisionAction, stateful ? [...REVISION_ACTIONS, null] : REVISION_ACTIONS,
      `${path}.revisionAction`);
    for (const field of ['key', 'label'].filter(key => memoryRequiredFields.includes(key))) {
      if (typeof candidate[field] !== 'string' || (kind !== 'reflection' && !clean(candidate[field]))) {
        if (field === 'label') {
          throw new Error(say(
            `${path}.label 不能为空（状态记忆须提供非空 title 或 label）。`,
            `${path}.label must be a nonempty string (stateful memories require a non-empty title or label).`,
          ));
        }
        throw new Error(say(`${path}.${field} 不能为空。`, `${path}.${field} must be a nonempty string.`));
      }
    }
    const target = candidate.target;
    if (OBJECT_TARGET_CATEGORIES.has(candidate.category) && (!OPTIONAL_OBJECT_TARGET_CATEGORIES.has(candidate.category) || target != null)) {
      personValue(target, `${path}.target`, { world: true });
    } else if (stateFamily === 'identity') {
      const targetPath = `${path}.target`;
      fields(target, Object.keys(TARGET_PROPERTIES.identity), [], targetPath);
      for (const [field, schema] of Object.entries(TARGET_PROPERTIES.identity)) {
        enumValue(target[field], schema.enum, `${targetPath}.${field}`);
      }
      if (target.identityField === 'relationship_status' && target.fieldCardinality !== 'single') {
        throw new Error(say(`${targetPath}.fieldCardinality 在 relationship_status 下须为 single。`,
          `${targetPath}.fieldCardinality must be single for relationship_status.`));
      }
    } else if (stateFamily === 'relationship') {
      const targetPath = `${path}.target`;
      fields(target, Object.keys(TARGET_PROPERTIES.relationship).filter(key => !optionalTargetFields.includes(key)),
        optionalTargetFields, targetPath);
      personValue(target.counterpart, `${targetPath}.counterpart`);
      enumValue(target.dimension, TARGET_PROPERTIES.relationship.dimension.enum, `${targetPath}.dimension`);
      if (target.roleCode !== undefined) enumValue(target.roleCode, TARGET_PROPERTIES.relationship.roleCode.enum, `${targetPath}.roleCode`);
    }
    personValue(candidate.subject, `${path}.subject`, { scope: true });
    if (stateful && candidate.subject.scope === 'shared') {
      throw new Error(say(`${path}.subject 需要一名明确的个人。按原话为每名有独立证据的人填写其 ref 或 name。`,
        `${path}.subject needs one person. Give a ref or name for each person with independent evidence.`)
        + (kind === 'commitment' ? say('双方确认的共同约定使用 event，保留各方参与者与原话。',
          ' Use event for a mutual agreement and preserve all participants and their quotations.') : ''));
    }
    const assertDistinctRelationshipParticipants = (subjectValue, counterpartValue) => {
      const holder = knownParticipant(subjectValue);
      const other = knownParticipant(counterpartValue);
      const holderName = !subjectValue.ref && !subjectValue.scope && extractionParticipantNameKey(subjectValue.name);
      const otherName = !counterpartValue.ref && !counterpartValue.scope && extractionParticipantNameKey(counterpartValue.name);
      if ((subjectValue.ref && subjectValue.ref === counterpartValue.ref)
        || (holder?.key && holder.key === other?.key && holder.role === other.role
          && Boolean(holder.temporary) === Boolean(other.temporary))
        || (holderName && holderName === otherName)) {
        throw new Error(say(`${path}.target.counterpart 需要填写关系中的另一名参与者。`,
          `${path}.target.counterpart must be the other participant.`));
      }
    };
    if (stateFamily === 'relationship') {
      const { counterpart, dimension, roleCode } = target;
      if (roleCode && (dimension !== 'role' || personRoleCode(roleCode) !== roleCode)) {
        throw new Error(say('关系角色编码须对应已判定的亲属关系。', 'roleCode must match an identified kinship role.'));
      }
      if (!scanExtractionWireReferences(candidate.subject.name).length
        && !scanExtractionWireReferences(counterpart.name).length) {
        assertDistinctRelationshipParticipants(candidate.subject, counterpart);
      }
    }
    if (!Array.isArray(candidate.actors)) throw new Error(say(`${path}.actors 必须是数组。`, `${path}.actors must be an array.`));
    for (const [actorIndex, actor] of candidate.actors.entries()) {
      const actorPath = `${path}.actors[${actorIndex}]`;
      fields(actor, ['role', 'person', 'confidence'], [], actorPath);
      enumValue(actor.role, GENERATED_ACTOR_ROLES, `${actorPath}.role`);
      personValue(actor.person, `${actorPath}.person`);
      if (typeof actor.confidence !== 'number' || !Number.isFinite(actor.confidence) || actor.confidence < 0 || actor.confidence > 1) {
        throw new Error(say(`${actorPath}.confidence 无效。`, `${actorPath}.confidence must be between 0 and 1.`));
      }
    }
    for (const field of ['confidence', 'importance']) {
      if (typeof candidate[field] !== 'number' || !Number.isFinite(candidate[field]) || candidate[field] < 0 || candidate[field] > 1) {
        throw new Error(say(`${path}.${field} 必须在 0 到 1 之间。`, `${path}.${field} must be between 0 and 1.`));
      }
    }
    const entityRefs = candidate.entityRefs ?? [];
    const invalidEntityRefs = () => new Error(say(`${path}.entityRefs 无效。`, `${path}.entityRefs contains an invalid entity reference.`));
    if (!Array.isArray(entityRefs) || entityRefs.some(ref => typeof ref !== 'string' || !isPersonReference(ref) && !getEntity(ref))) {
      throw invalidEntityRefs();
    }
    const inspectRef = (entry, requireActor) => {
      if (entry?.ref?.startsWith('P') && context.personModel) {
        resolveExtractionActor(entry, context);
        return;
      }
      if (!entry?.ref?.startsWith('E')) return;
      const entity = getEntity(entry.ref);
      if (!entity || requireActor && !ACTOR_ENTITY_KINDS.has(entity.kind)) {
        throw new Error(say(`${path} 的实体引用类型不适用。`, `${path} uses an ineligible entity reference.`));
      }
    };
    inspectRef(candidate.subject, true);
    candidate.actors.forEach(actor => inspectRef(actor.person, true));
    if (OBJECT_TARGET_CATEGORIES.has(candidate.category) && target) inspectRef(target, false);
    else if (stateFamily === 'relationship' && target?.counterpart) inspectRef(target.counterpart, true);
    const evidenceError = message => Object.assign(new Error(message), { repairField: 'sourceRefs' });
    if (Object.hasOwn(candidate, 'evidence')) {
      throw evidenceError(say(`${path}.evidence 的主证据或补充证据编号不符合本批正文。`,
        `${path}.evidence must use primary and supporting references from this batch.`));
    }
    if (!Array.isArray(candidate.sourceRefs) || !candidate.sourceRefs.length
      || candidate.sourceRefs.some(ref => typeof ref !== 'string' || !/^M[0-9]{4}$/u.test(ref))) {
      throw evidenceError(say(`${path}.sourceRefs 无效。`, `${path}.sourceRefs must contain valid message references.`));
    }
    if (messagesByRef) {
      const issue = checkExtractionSourceRefs(candidate.sourceRefs, ref => messagesByRef.get(ref));
      if (issue?.missingRefs) throw evidenceError(say(`${path}.sourceRefs 引用了允许范围之外的消息：${issue.missingRefs.join('、')}。`,
        `${path}.sourceRefs cites unavailable messages: ${issue.missingRefs.join(', ')}.`));
      if (issue) throw new Error(say(`${path}.sourceRefs 跨归档窗口，每条记忆应引用同一窗口的原话。`,
        `${path}.sourceRefs must cite evidence from a single archive window.`));
    }
    if (stateFamily === 'relationship') {
      const { judgment, dimension, roleCode } = target;
      if (judgment !== undefined || context.requireRelationshipJudgment) {
        const windowId = messagesByRef?.get(candidate.sourceRefs[0])?.archiveWindowId;
        validateExtractionRelationshipJudgment(judgment, context.personModel?.relationshipComparisons(windowId), candidate.sourceRefs, context.promptLanguage);
        if (dimension === 'role' && !roleCode) throw new Error(say('亲属关系的 roleCode 须填写对应编码。', 'A kinship relation requires its roleCode.'));
        if (dimension !== 'naming' && judgment.namingType !== 'none') {
          throw new Error(say('命名类型须对应 naming 关系。', 'A namingType requires the naming relation dimension.'));
        }
      }
    }
    const evidence = candidate.sourceRefs.map(ref => messagesByRef?.get(ref)).filter(Boolean);
    const codec = context.personModel && messagesByRef && context.personModel.scope(candidate, evidence);
    const participants = [candidate.subject, ...candidate.actors.map(actor => actor.person),
      ...(stateFamily === 'relationship' && target?.counterpart ? [target.counterpart] : [])];
    const people = [...participants, ...(OBJECT_TARGET_CATEGORIES.has(candidate.category) && target ? [target] : [])];
    if (codec) {
      for (const entry of people) if (entry?.ref?.startsWith('P')) codec.decodeEntity(entry.ref);
    }
    const redundantPeople = entityRefs.filter(isPersonReference);
    if (redundantPeople.length) {
      if (!codec) throw invalidEntityRefs();
      for (const ref of redundantPeople) {
        try {
          if (!codec.decodeEntity(ref)) throw invalidEntityRefs();
        } catch {
          throw invalidEntityRefs();
        }
      }
    }
    const referencedEntityRefs = extractionEntityReferences(candidate);
    for (const ref of referencedEntityRefs) if (entityErrors.has(ref)) throw entityErrors.get(ref);
    const decodeLabelOptions = { codec, personModel: context.personModel, declarationFor: getEntity, english };
    const decodedSubject = decodePersonLabelField(candidate.subject, `${path}.subject`, decodeLabelOptions);
    const decodedActors = candidate.actors.map((actor, actorIndex) => {
      const decodedPerson = decodePersonLabelField(actor.person, `${path}.actors[${actorIndex}].person`, decodeLabelOptions);
      return decodedPerson === actor.person ? actor : { ...actor, person: decodedPerson };
    });
    let decodedTarget = target;
    if (OBJECT_TARGET_CATEGORIES.has(candidate.category) && target) {
      decodedTarget = decodePersonLabelField(target, `${path}.target`, decodeLabelOptions);
    } else if (stateFamily === 'relationship' && target) {
      const decodedCounterpart = decodePersonLabelField(target.counterpart, `${path}.target.counterpart`, decodeLabelOptions);
      let decodedJudgment = target.judgment;
      if (decodedJudgment?.samePerson) {
        const claim = decodedJudgment.samePerson;
        const decodedClaimPerson = decodePersonLabelField(claim.person, `${path}.target.judgment.samePerson.person`, decodeLabelOptions);
        const decodedAnchors = Array.isArray(claim.anchors)
          ? claim.anchors.map((anchor, anchorIndex) => {
            const decodedAnchorPerson = decodePersonLabelField(anchor?.person, `${path}.target.judgment.samePerson.anchors[${anchorIndex}].person`, decodeLabelOptions);
            return decodedAnchorPerson === anchor?.person ? anchor : { ...anchor, person: decodedAnchorPerson };
          }) : claim.anchors;
        if (decodedClaimPerson !== claim.person || decodedAnchors !== claim.anchors) {
          decodedJudgment = { ...decodedJudgment, samePerson: { ...claim, person: decodedClaimPerson, anchors: decodedAnchors } };
        }
      }
      if (decodedCounterpart !== target.counterpart || decodedJudgment !== target.judgment) {
        decodedTarget = { ...target, counterpart: decodedCounterpart, ...(decodedJudgment !== undefined && { judgment: decodedJudgment }) };
      }
      if (decodedSubject !== candidate.subject || decodedCounterpart !== target.counterpart) {
        assertDistinctRelationshipParticipants(decodedSubject, decodedCounterpart);
      }
    }
    const time = sourcedExtractionTime(candidate.time, timeZone, { kind, temporalState: candidate.temporalState, sourceRefs: candidate.sourceRefs },
      messagesByRef && (ref => messagesByRef.get(ref)));
    const source = messagesByRef?.get(candidate.sourceRefs[0]);
    const reality = candidate.reality === 'dream' ? 'dream' : extractedMemoryWorld(candidate, source).reality;
    const memory = { ...candidate, subject: decodedSubject, actors: decodedActors,
      ...(Object.hasOwn(candidate, 'target') ? { target: decodedTarget } : {}),
      reality, ...(candidate.entityRefs != null ? { entityRefs: [...new Set(entityRefs.filter(ref => !isPersonReference(ref)))] } : {}),
      title: clean(candidate.title), content: clean(candidate.content), time, sourceRefs: [...new Set(candidate.sourceRefs)] };
    return normalizeMemory ? normalizeMemory(memory, evidence, codec, referencedEntityRefs) : memory;
  };
  const memories = [], validDrafts = [], validIndices = [];
  for (const [index, candidate] of parsed.memories.entries()) {
    try {
      const normalized = parseMemory(candidate, index);
      if (normalized) { memories.push(normalized); validDrafts.push(candidate); validIndices.push(index); }
    } catch (error) {
      if (!failures) throw error;
      failures.push({ index, candidate, error });
      validationError ??= error;
    }
  }
  return { validationError, validDrafts, validIndices, parsed: { ...(parsed.entities != null ? { entities: [...entityByRef.values()] } : {}),
    ...(Array.isArray(parsed.causalExcerpts) ? { causalExcerpts: parsed.causalExcerpts } : {}), memories } };
}

const entityBindingConflict = ({ ref, name }) =>
  new Error(`Entity ${ref} is bound to ${name}; use a new reference for a different entity.`);

function extractionEntityTable(value, { bindings = new Map(), inspect = false, english = false, findMessage, messages, personModel, participants = [], identity = {} } = {}) {
  const byRef = new Map(bindings);
  const errors = new Map(), reanchors = new Map();
  if (value == null && !bindings.size) return { byRef, errors, reanchors };
  const matchesTemporaryInEvidence = (name, aliases, rawEvidence) => {
    const citedRef = typeof rawEvidence?.sourceRef === 'string' ? rawEvidence.sourceRef.split('.')[0] : '';
    const citedMessage = citedRef ? findMessage?.(citedRef) : null;
    const scopeMessages = citedMessage ? [citedMessage] : (Array.isArray(messages) ? messages : []);
    const scope = collectCandidateSourceParticipantScope(scopeMessages, { ...identity, participants });
    return scope.isTemporaryName(name, aliases);
  };
  const bindingHasWireRefs = entry => Boolean(entry) && (scanExtractionWireReferences(entry.name).length > 0
    || (Array.isArray(entry.aliases) && entry.aliases.some(alias => scanExtractionWireReferences(alias).length > 0)));
  let tableError;
  const refs = new Set();
  const rawByRef = new Map();
  if (value != null) {
    if (!Array.isArray(value)) {
      tableError = new Error(english ? 'entities must be an array.' : 'entities 必须是数组。');
      if (!inspect) throw tableError;
    } else {
      for (const [index, entity] of value.entries()) {
        const ref = entity?.ref;
        const path = `entities[${index}]`;
        try {
          exactFields(entity, ['ref', 'kind', 'name', 'aliases'], ['evidence'], path, english);
          if (typeof ref !== 'string' || !/^E[1-9][0-9]*$/u.test(ref) || refs.has(ref) || errors.has(ref)
            || !ENTITY_KINDS.includes(entity.kind) || typeof entity.name !== 'string' || !clean(entity.name)
            || !Array.isArray(entity.aliases) || entity.aliases.some(alias => typeof alias !== 'string' || !clean(alias))) {
            throw new Error(english ? `${path} is invalid.` : `${path} 无效。`);
          }
          let evidence, location, temporary = false;
          try {
            ({ evidence, location } = resolveEntityEvidence(entity.evidence, {
              isPerson: PERSONAL_ENTITY_KINDS.has(entity.kind), findMessage, messages, english, validateFields: exactFields,
            }));
          } catch (error) {
            if (PERSONAL_ENTITY_KINDS.has(entity.kind) && matchesTemporaryInEvidence(entity.name, entity.aliases, entity.evidence)) {
              temporary = true;
            } else {
              throw error;
            }
          }
          refs.add(ref);
          rawByRef.set(ref, { ref, kind: entity.kind, name: entity.name, aliases: entity.aliases, evidence, location, path, temporary });
        } catch (error) {
          if (!inspect) throw error;
          errors.set(ref, error);
          if (!bindings.has(ref) || bindingHasWireRefs(bindings.get(ref))) byRef.delete(ref);
        }
      }
    }
  }
  const resolved = new Set();
  const decodeBound = (bound, ref, visiting) => {
    if (!bindingHasWireRefs(bound)) return bound;
    const declarationFor = targetRef => resolveEntity(targetRef, visiting);
    const name = decodeExtractionLabel(bound.name, { personModel, declarationFor, path: `entities.${ref}.name`, english });
    const aliases = [...new Set((bound.aliases || []).map((alias, aliasIndex) =>
      decodeExtractionLabel(alias, { personModel, declarationFor, path: `entities.${ref}.aliases[${aliasIndex}]`, english })))];
    return { ...bound, name, aliases };
  };
  const resolveEntity = (ref, visiting = new Set()) => {
    if (resolved.has(ref)) return byRef.get(ref);
    if (errors.has(ref)) throw errors.get(ref);
    if (visiting.has(ref)) {
      throw new Error(english ? `Entity ${ref} contains a circular reference.` : `实体 ${ref} 存在循环引用。`);
    }
    const raw = rawByRef.get(ref);
    if (!raw) {
      const bound = byRef.get(ref);
      if (!bound) return bound;
      if (!bindingHasWireRefs(bound)) {
        resolved.add(ref);
        return bound;
      }
      visiting.add(ref);
      const decoded = decodeBound(bound, ref, visiting);
      visiting.delete(ref);
      byRef.set(ref, decoded);
      resolved.add(ref);
      return decoded;
    }
    visiting.add(ref);
    const declarationFor = targetRef => resolveEntity(targetRef, visiting);
    const name = decodeExtractionLabel(raw.name, { personModel, declarationFor, path: `${raw.path}.name`, english });
    const aliases = [...new Set(raw.aliases.map((alias, aliasIndex) =>
      decodeExtractionLabel(alias, { personModel, declarationFor, path: `${raw.path}.aliases[${aliasIndex}]`, english })))];
    const rawKnown = bindings.get(ref);
    const known = rawKnown ? decodeBound(rawKnown, ref, visiting) : null;
    visiting.delete(ref);
    if (!known) {
      byRef.set(ref, {
        ref, kind: raw.kind, name, aliases,
        ...(raw.evidence && { evidence: raw.evidence }),
        ...(raw.temporary && { temporary: true }),
      });
    } else {
      if (known !== rawKnown) byRef.set(ref, known);
      if (known.kind !== raw.kind) throw new Error(`Entity ${ref} has type ${known.kind}; use a new reference for a different type.`);
      const previous = raw.location && known.evidence && locateEntityEvidence(known.evidence.sourceRef, known.evidence.quote, findMessage);
      const sameAnchor = previous && previous.message === raw.location.message && known.evidence.quote === raw.evidence.quote
        && (previous.sourceRef === raw.location.sourceRef || raw.location.sourceRef === raw.location.message.memoryRef
          || (previous.offset + previous.text.indexOf(raw.evidence.quote) === raw.location.offset + raw.location.text.indexOf(raw.evidence.quote)
            && [previous, raw.location].every(part => part.text.indexOf(raw.evidence.quote) === part.text.lastIndexOf(raw.evidence.quote))));
      const sameWindowAndWorld = Boolean(previous && raw.location
        && clean(previous.message.archiveWindowId) === clean(raw.location.message.archiveWindowId)
        && personWorldKey(previous.message) === personWorldKey(raw.location.message));
      const canReanchor = previous && previous.message === raw.location.message && PERSONAL_ENTITY_KINDS.has(known.kind);
      const canReuseSameWindow = sameWindowAndWorld && previous.message !== raw.location.message
        && PERSONAL_ENTITY_KINDS.has(known.kind)
        && !hasAdjacentNamesakeCueForQuote(raw.location.message.text, raw.evidence.quote, known.name);
      if (entityNameKey(name) !== entityNameKey(known.name) || (previous && !sameAnchor && !canReanchor && !canReuseSameWindow)) {
        throw entityBindingConflict(known);
      }
      if (canReanchor && !sameAnchor) reanchors.set(ref, raw.evidence);
      if (aliases.length) {
        const current = byRef.get(ref) || known;
        const mergedAliases = [...(current.aliases || [])];
        const existingKeys = new Set([current.name, ...mergedAliases].map(entityNameKey));
        let added = false;
        for (const alias of aliases) {
          const aliasKey = entityNameKey(alias);
          if (!aliasKey || existingKeys.has(aliasKey)) continue;
          existingKeys.add(aliasKey);
          mergedAliases.push(alias);
          added = true;
        }
        if (added) byRef.set(ref, { ...current, aliases: mergedAliases });
      }
    }
    resolved.add(ref);
    return byRef.get(ref);
  };
  for (const ref of new Set([...rawByRef.keys(), ...bindings.keys()])) {
    try {
      resolveEntity(ref);
    } catch (error) {
      if (!inspect) throw error;
      errors.set(ref, error);
      if (!bindings.has(ref) || bindingHasWireRefs(bindings.get(ref))) byRef.delete(ref);
    }
  }
  return { byRef, errors, reanchors, ...(tableError && { tableError }) };
}

export function parseExtractionEntities(value) {
  return parseDecodedExtractionEntities(decodeExtractionEntities(value));
}

export function parseDecodedExtractionEntities(value) {
  return [...extractionEntityTable(value).byRef.values()];
}

/** Resolve host references once; keep declared entity references for the local
 * repository transaction that binds persistent entities. */
export function normalizeGeneratedLongTermExtraction(value, context = {}) {
  const output = decodeExtractionOutput(value, context.promptLanguage === 'en');
  const { parsed } = parseExtractionCandidates(decodeLongTermExtractionOutput(output, context), context, { normalize: true });
  return { memories: parsed.memories };
}

/** Inspect a batch once, keeping valid candidates and the original failed drafts. */
export function inspectGeneratedLongTermExtraction(value, context = {}, entityBindings) {
  let output;
  try {
    let recovery, syntaxError;
    try { output = decodeExtractionOutput(value, context.promptLanguage === 'en'); }
    catch (error) {
      recovery = recoverStructuredDraft(value, 'memories');
      if (!recovery) throw error;
      output = recovery.output;
      syntaxError = error;
    }
    const inspected = inspectDecodedLongTermExtraction(decodeLongTermExtractionOutput(output, context), context, entityBindings);
    if (!inspected.output || !recovery?.remainder) return inspected;
    return { ...inspected, rawRemainder: recovery.remainder, validationError: inspected.validationError || syntaxError };
  } catch (validationError) {
    return { validationError, causalExcerpts: output?.causalExcerpts };
  }
}

export function inspectDecodedLongTermExtraction(output, context = {}, entityBindings) {
  try {
    const failures = [];
    const { parsed, validationError, validDrafts, validIndices } = parseExtractionCandidates(output, context, { failures, normalize: true, entityBindings });
    return { output: { memories: parsed.memories }, validDrafts, validIndices, failures, validationError,
      originalCount: output.memories.length, entities: output.entities, causalExcerpts: parsed.causalExcerpts };
  } catch (validationError) { return { validationError, causalExcerpts: output?.causalExcerpts }; }
}

function extractionMemoryNormalizer(context, declarations, messagesByRef, reanchors) {
  const identityScope = context.entityScope || extractionEntityScope(context.messages);
  const english = context.promptLanguage === 'en';
  const findMessage = ref => messagesByRef?.get(ref);
  function normalizeMention(declaration, candidate, sources, people, sourceScope) {
    if (!messagesByRef) return declaration;
    if (PERSONAL_ENTITY_KINDS.has(declaration.kind)) {
      const evidenceMessage = declaration.evidence?.sourceRef
        ? findMessage(String(declaration.evidence.sourceRef).split('.')[0])
        : null;
      const mentionSources = evidenceMessage && !sources.includes(evidenceMessage)
        ? [...sources, evidenceMessage]
        : sources;
      const mentionScope = mentionSources === sources
        ? sourceScope
        : collectCandidateSourceParticipantScope(mentionSources, { ...context, agentId: context.agentId });
      if (declaration.temporary || mentionScope.isTemporaryName(declaration.name, declaration.aliases)) {
        return { ...declaration, temporary: true };
      }
      const options = { candidate, sources, findMessage, personModel: context.personModel, agentId: context.agentId,
        declarations: people, entityTable: declarations, windowMessages: context.messages };
      const confirmed = anchorExtractionPerson(declaration, options);
      const updated = reanchors.get(declaration.ref);
      if (!updated) return confirmed;
      const moved = anchorExtractionPerson({ ...declaration, evidence: updated }, options);
      if (moved.entityId !== confirmed.entityId) throw entityBindingConflict(declaration);
      return moved;
    }
    if (!declaration.evidence) return declaration;
    const { sourceRef, quote } = declaration.evidence;
    const location = locateEntityEvidence(sourceRef, quote, findMessage);
    if (!location) return declaration;
    const matchedQuote = location.quote ?? quote;
    const index = location.text.indexOf(matchedQuote), start = location.offset + index;
    const parent = location.message.memoryRef;
    return { ...declaration, evidence: { sourceRef: parent, quote: matchedQuote,
      ...(location.sourceRef !== parent && { fragmentRef: location.sourceRef }),
      ...(index >= 0 && index === location.text.lastIndexOf(matchedQuote) && { start_utf16: start, end_utf16: start + matchedQuote.length }) } };
  }
  function identity(person, actor = false, decodeOptions = {}) {
    const decodeName = (value, field, allowEmpty = false) =>
      decodeExtractionLabel(value, { ...decodeOptions, path: field, english, allowEmpty });
    if (person.scope) {
      return { role: person.scope, key: '', name: decodeName(person.name, 'subject.name', true), status: 'scope' };
    }
    if (person.world) {
      return { role: 'world', key: '', name: decodeName(person.world, 'target.world'), status: 'scope' };
    }
    if (person.ref?.startsWith('E')) {
      const entity = decodeOptions.declarationFor?.(person.ref) || declarations.get(person.ref);
      const actorKinds = actor ? ACTOR_ENTITY_KINDS : PERSONAL_ENTITY_KINDS;
      const name = decodeName(entity.name, `entities.${person.ref}.name`);
      const resolvedEntity = name === entity.name ? entity : { ...entity, name };
      return {
        role: actorKinds.has(entity.kind) ? 'other' : 'world',
        key: '',
        name,
        status: 'entity',
        entity: resolvedEntity,
        ...(entity.temporary ? { temporary: true } : {}),
      };
    }
    const name = typeof person.name === 'string' ? decodeName(person.name, 'person.name') : person.name;
    const actorContext = decodeOptions.scopedParticipants
      ? { ...context, participants: decodeOptions.scopedParticipants }
      : context;
    return resolveExtractionActor({ ref: person.ref, name }, actorContext);
  }
  return (candidate, evidence, codec, referencedEntityRefs = extractionEntityReferences(candidate)) => {
    const model = context.personModel;
    const sourceScope = collectCandidateSourceParticipantScope(evidence, { ...context, agentId: context.agentId });
    const referenced = referencedEntityRefs.map(ref => declarations.get(ref)).filter(Boolean);
    const people = referenced.filter(entity => PERSONAL_ENTITY_KINDS.has(entity.kind));
    const mentions = referenced.map(declaration => normalizeMention(declaration, candidate, evidence, people, sourceScope));
    const mentionByRef = new Map(mentions.map(entity => [entity.ref, entity]));
    const decodeOptions = {
      codec,
      personModel: model,
      declarationFor: ref => mentionByRef.get(ref) || declarations.get(ref),
      ...(sourceScope.hasEventSource ? { scopedParticipants: sourceScope.participants } : {}),
    };
    const title = extractionPersonText(candidate.title, codec, mentions);
    const content = extractionPersonText(candidate.content, codec, mentions);
    const { kind, stateFamily } = CATEGORIES[candidate.category];
    const holder = identity(candidate.subject, true, decodeOptions);
    const target = candidate.target;
    const label = clean(candidate.label);
    const stateLabel = (codec || mentions.length)
      ? extractionPersonText(label, codec, mentions, { matchMentions: false }).text : label;
    let stateTarget;
    if (stateFamily === 'identity') stateTarget = { ...target };
    else if (target) {
      const prefix = stateFamily === 'belief' || kind === 'reflection' ? 'object'
        : stateFamily === 'relationship' ? 'counterpart' : 'trigger';
      const other = identity(prefix === 'counterpart' ? target.counterpart : target, prefix === 'counterpart', decodeOptions);
      stateTarget = { [`${prefix}Role`]: other.role, [`${prefix}Name`]: other.name, [`${prefix}Key`]: other.key, [`${prefix}IdentityStatus`]: other.status,
        ...(other.temporary ? { [`${prefix}Temporary`]: true } : {}),
        ...(other.entity ? { [`${prefix}EntityRef`]: other.entity.ref } : {}),
        ...(stateFamily === 'relationship' ? { relationshipDimension: target.dimension, ...(target.roleCode && { roleCode: target.roleCode }) } : {}),
        ...(other.entityId && { [prefix + 'EntityId']: other.entityId, [prefix + 'Kind']: other.role === 'agent' ? 'agent' : 'person' }) };
    }
    const canonicalKey = clean(candidate.key);
    const key = (codec || mentions.length)
      ? extractionPersonText(canonicalKey, codec, mentions, { matchMentions: false }) : { text: canonicalKey, personSpans: [] };
    let temporarySamePerson = false;
    const resolveSamePersonRef = ref => {
      if (ref?.startsWith('E')) {
        const mention = mentions.find(entity => entity.ref === ref);
        if (mention?.temporary) {
          temporarySamePerson = true;
          return temporaryActorEntityId(context.agentId || 'agent', 'other', ref);
        }
        return mention?.entityId;
      }
      const entityId = codec?.decodeEntity(ref);
      if (isTemporaryActorEntityId(entityId)) temporarySamePerson = true;
      return entityId;
    };
    const relationshipJudgment = stateFamily === 'relationship' && target?.judgment
      ? (() => {
        const normalized = normalizeExtractionRelationshipJudgment(target, model?.relationshipComparisons(evidence[0]?.archiveWindowId),
          resolveSamePersonRef,
          input => extractionPersonText(input, codec, mentions));
        return normalized && temporarySamePerson ? { ...normalized, temporarySamePerson: true } : normalized;
      })()
      : null;
    return { kind, title: title.text, content: content.text,
      ...((title.personSpans.length || content.personSpans.length) && { personSpans: { title: title.personSpans, content: content.personSpans } }),
      ...(holder.entityId && { subjectEntityId: holder.entityId }),
      ...(holder.temporary && { subjectTemporary: true }),
      ...(codec?.sourcePeople?.size && { sourcePeople: [...codec.sourcePeople.values()] }),
      subjectRole: holder.role, subjectName: holder.name, subjectKey: holder.key, subjectIdentityStatus: holder.status,
      ...(holder.entity ? { subjectEntityRef: holder.entity.ref } : {}),
      actorRoles: candidate.actors.map(actor => { const person = identity(actor.person, true, decodeOptions);
        return { role: actor.role, actorRole: person.role, actorKey: person.key, actorName: person.name, identityStatus: person.status,
          ...(person.temporary ? { temporary: true } : {}),
          ...(person.entity ? { entityRef: person.entity.ref } : {}), ...(person.entityId && { entityId: person.entityId }), confidence: actor.confidence }; }),
      ...(mentions.length ? { entityScope: identityScope, entityMentions: mentions } : {}),
      canonicalKey: key.personSpans.length ? stateDraftKey(stateFamily, key.personSpans.map(span => span.entity_id).join(' ') + ' ' + key.text, candidate) : key.text,
      stateFamily, stateLabel,
      ...(stateTarget ? { stateTarget } : {}),
      ...(relationshipJudgment && { relationshipJudgment }),
      reality: candidate.reality, evidenceMode: candidate.evidenceMode, temporalState: candidate.temporalState,
      revisionAction: candidate.revisionAction,
      ...extractedTimeFields(candidate.time),
      confidence: candidate.confidence, importance: candidate.importance, sourceRefs: candidate.sourceRefs,
    };
  };
}
