import { structureGenerationMaterial } from './generation-input.mjs';
import { OrganizationCandidateError } from '@suzu-memory/core';
import { organizationPromptResource } from './organization-language.mjs';

export const structureSummaryInstructions = organizationPromptResource('summary-system-prompt');

export const MEMORY_STRUCTURE_SUMMARY_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false, required: ['title', 'content'],
  properties: { title: { type: 'string', minLength: 1 }, content: { type: 'string', minLength: 1 } },
});

export const structureSummaryModelSchema = (kind, language) => ({ ...MEMORY_STRUCTURE_SUMMARY_SCHEMA,
  properties: {
    title: { ...MEMORY_STRUCTURE_SUMMARY_SCHEMA.properties.title, description: language === 'en'
      ? 'Give a concise title. Retain the existing title if it still fits.' : '简明标明主题或事件。适用时沿用原事件标题。' },
    content: { ...MEMORY_STRUCTURE_SUMMARY_SCHEMA.properties.content, description: language === 'en'
      ? (kind === 'episode' ? 'Summarize the course and outcome in one or two sentences.' : 'State the stable scope of the topic in one sentence.')
      : (kind === 'episode' ? '用一两句话概括这件事的经过与结果。' : '用一句话概括这个主题的稳定范围。') },
  },
});

export function parseStructureSummary(output) {
  if (typeof output === 'string') {
    try { output = JSON.parse(output); } catch { output = null; }
  }
  if (!output || typeof output.title !== 'string' || !output.title.trim()
    || typeof output.content !== 'string' || !output.content.trim()) {
    throw new OrganizationCandidateError('Structure summary requires one result with title and content for this group.',
      'MEMORY_STRUCTURE_SUMMARY_RESULT_INVALID');
  }
  return { title: output.title.trim(), content: output.content.trim() };
}

function clean(value) {
  return String(value ?? "").trim();
}

export const DEFAULT_MAXIMUM_PROPOSALS = 20;

export function proposalCountLimit(value = DEFAULT_MAXIMUM_PROPOSALS) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('maximumProposals must be a non-negative safe integer.');
  }
  return value;
}

export function proposalSchemaForLimit(schema, maximumProposals = DEFAULT_MAXIMUM_PROPOSALS) {
  return { ...schema, properties: { ...schema.properties,
    proposals: { ...schema.properties.proposals, maxItems: proposalCountLimit(maximumProposals) },
  } };
}

const actorRoleSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["role", "actorRole", "actorKey", "isPrimary", "confidence"],
  properties: {
    role: {
      type: "string",
      enum: [
        "subject", "experiencer", "speaker", "observer",
        "participant", "belief_holder", "preference_holder",
      ],
    },
    actorRole: {
      type: "string",
      enum: ["user", "agent", "shared", "other", "world", "unknown"],
    },
    actorKey: { type: "string" },
    isPrimary: { type: "boolean" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
  },
});

const summaryFields = {
  title: { type: 'string' },
  content: { type: 'string', minLength: 1, description: '主题概括稳定主题与归属范围，事件概括目标、进展和结果。' },
  memberIds: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', minLength: 1 } },
  confidence: { type: 'number', minimum: 0, maximum: 1 },
  rationale: { type: 'string', description: '简述成员之间的实际联系及归组依据。' },
};
const createFields = {
  operation: { type: 'string', enum: ['create'] },
  kind: { type: 'string', enum: ['episode', 'topic'] },
  ...summaryFields,
  memberIds: { ...summaryFields.memberIds, minItems: 2 },
  subjectRole: { type: 'string', enum: ['user', 'agent', 'shared', 'other', 'world', 'unknown'] },
  subjectKey: { type: 'string' },
  actorRoles: { type: 'array', items: actorRoleSchema },
};
const attachFields = {
  operation: { type: 'string', enum: ['attach'] },
  targetMemoryId: { type: 'string', minLength: 1 },
  ...summaryFields,
};

// The model uses two uniform lists. Application consumers retain one proposal contract.
export function withStructureModelOutput(request) {
  const english = request.promptLanguage === 'en';
  const limit = request.schema.properties.proposals.maxItems;
  const variants = request.schema.properties.proposals.items.anyOf;
  const createTemplate = variants.find(item => item.properties.operation.enum.includes('create')).properties;
  const attachTemplate = variants.find(item => item.properties.operation.enum.includes('attach')).properties;
  // Required scalar references do not depend on provider support for minItems.
  const memberFields = { firstMemberId: { type: 'string' },
    additionalMemberIds: { type: 'array', items: { type: 'string' } } };
  const creationFields = { ...createTemplate, ...memberFields, secondMemberId: { type: 'string' } };
  const attachmentFields = { ...attachTemplate, memberIds: { type: 'array', items: { type: 'string' } },
  };
  if (english) {
    const content = 'Summarize the stable scope of a topic or the goal, progress, and outcome of an episode.';
    creationFields.content = { ...creationFields.content, description: request.schemaName === 'memory-structure-memberships-v1'
      ? 'For a new topic, state its stable scope in one sentence. For a new episode, use an empty string.' : content };
    creationFields.rationale = { ...creationFields.rationale, description: 'Briefly explain the actual connection between the members.' };
    if (attachmentFields.content) attachmentFields.content = { ...attachmentFields.content, description: content };
  }
  delete attachmentFields.rationale;
  delete creationFields.memberIds;
  const list = fields => ({ type: 'array', items: {
    type: 'object', additionalProperties: false,
    required: Object.keys(fields).filter(key => key !== 'operation'),
    properties: Object.fromEntries(Object.entries(fields).filter(([key]) => key !== 'operation')),
  } });
  const membership = request.schemaName === 'memory-structure-memberships-v1';
  const selectionInstructions = membership
    ? '按 selectionScope 选 ID。追加成员取自对应目标的 memberIds。选择表为 null 的类别返回空列表。'
    : '按 selectionScope.creations 中对应字段选新组成员。只有 memberIds 时，三个字段共用该列表。追加目标及成员取自 selectionScope.attachments.targets。值为 null 的类别返回 null。';
  return { ...request,
    systemPrompt: english ? [
      request.systemPrompt,
      'Put new groups in creations and additions to existing groups in attachments.',
      limit === undefined ? 'Propose groups supported by the evidence.' : `Return up to ${limit} proposals across both lists.`,
      'Use firstMemberId and secondMemberId for two different members and additionalMemberIds for the rest.',
      'List each attachment target once, with only its new members that fit the topic or episode.',
      membership ? 'Use the IDs in selectionScope and the target’s memberIds. Return an empty list for a null selection.'
        : 'Choose new members from the corresponding lists in selectionScope.creations. When it contains only memberIds, use that list for all three member fields. Choose each attachment target and its members from selectionScope.attachments.targets. Return null for a null category.',
    ].filter(Boolean).join('\n\n') : `${request.systemPrompt}\n\n新建分组写入 creations，追加已有分组写入 attachments。`
      + (limit === undefined ? '只提交有明确材料支持的归组。' : `两份列表合计最多 ${limit} 条。`)
      + '\ncreations 用 firstMemberId 和 secondMemberId 选择两个不同的成员，其余成员放入 additionalMemberIds。\n'
      + 'attachments 只列有新成员的目标，每个目标一项。memberIds 只列符合主题范围或属于同一件事的新成员。\n'
      + selectionInstructions,
    modelSchema: { type: 'object', additionalProperties: false, required: ['creations', 'attachments'],
      properties: { creations: list(creationFields), attachments: list(attachmentFields) } },
    decodeModelOutput: output => {
      if (Array.isArray(output?.proposals)) return output;
      if (!output || !['creations', 'attachments'].every(key => output[key] === null || Array.isArray(output[key]))) {
        throw new Error('Structure model output requires creations and attachments lists.');
      }
      return { proposals: [['creations', 'create'], ['attachments', 'attach']].flatMap(([key, operation]) =>
        (output[key] || []).map(item => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
          if (operation === 'attach') {
            if (!Array.isArray(item.memberIds) || !item.memberIds.length
              || item.memberIds.some(id => typeof id !== 'string' || !id)) {
              return new OrganizationCandidateError('Structure attachment requires new member IDs.');
            }
            return { ...item, operation, memberIds: [...new Set(item.memberIds)], rationale: '' };
          }
          const { firstMemberId, secondMemberId, additionalMemberIds, ...fields } = item;
          const memberIds = additionalMemberIds === undefined || Array.isArray(additionalMemberIds)
            ? [...new Set([firstMemberId, secondMemberId, ...(additionalMemberIds || [])].filter(Boolean))] : [];
          return { ...fields, operation, memberIds };
        })) };
    },
  };
}

export const MEMORY_STRUCTURE_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["proposals"],
  properties: {
    proposals: {
      type: "array",
      maxItems: DEFAULT_MAXIMUM_PROPOSALS,
      items: { anyOf: [createFields, attachFields].map(properties => ({
        type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
      })) },
    },
  },
});

// A new topic defines its scope with the members that establish it. An episode
// is summarized after all stages have contributed to its membership.
export const MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA = Object.freeze({ ...MEMORY_STRUCTURE_OUTPUT_SCHEMA,
  properties: { proposals: { type: 'array',
    items: { anyOf: [createFields, attachFields].map(fields => {
      const properties = fields === createFields ? { ...fields,
        content: { type: 'string', description: '新 topic 填一句话概括稳定主题与归属范围。新 episode 填空字符串。' },
      } : Object.fromEntries(Object.entries(fields).filter(([key]) => !['title', 'content'].includes(key)));
      return { type: 'object', additionalProperties: false,
        required: Object.keys(properties).filter(key => key !== 'content'), properties };
    }) },
  } },
});

export function buildStructureGenerationInput(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new Error("Memory structure generation requires a snapshot object.");
  }
  return JSON.stringify(structureGenerationMaterial(snapshot));
}

export function parseStructureGeneration(value, { schema = MEMORY_STRUCTURE_OUTPUT_SCHEMA,
  maximumProposals = schema.properties.proposals.maxItems, onRejected } = {}) {
  let parsed = value;
  if (typeof parsed === "string") {
    const text = parsed.replace(/^\uFEFF/u, "").trim();
    if (!text) throw new Error("Memory structure generator returned empty output.");
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`Memory structure generator did not return valid JSON: ${error.message}`);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Memory structure generator output must be an object.");
  }
  if (!Array.isArray(parsed.proposals)) {
    throw new Error("Memory structure generator output requires a proposals array.");
  }
  const limit = maximumProposals === undefined ? undefined : proposalCountLimit(maximumProposals);
  if (limit !== undefined && parsed.proposals.length > limit) {
    throw Object.assign(new Error(`Memory structure generator returned more than ${limit} proposals.`),
      { code: 'MEMORY_STRUCTURE_OUTPUT_FULL' });
  }
  return {
    proposals: parsed.proposals.flatMap((proposal, index) => {
      if (proposal instanceof OrganizationCandidateError || !proposal || typeof proposal !== "object" || Array.isArray(proposal)) {
        const error = proposal instanceof OrganizationCandidateError ? proposal : new Error(`Structure proposal ${index} must be an object.`);
        if (!onRejected) throw error;
        onRejected({ index, error });
        return [];
      }
      return [{
        operation: clean(proposal.operation),
        targetMemoryId: clean(proposal.targetMemoryId),
        kind: clean(proposal.kind),
        title: clean(proposal.title),
        content: typeof proposal.content === 'string' ? clean(proposal.content) : '',
        subjectRole: clean(proposal.subjectRole) || "unknown",
        subjectKey: clean(proposal.subjectKey),
        eventDate: clean(proposal.eventDate) || null,
        eventStart: clean(proposal.eventStart) || null,
        eventEnd: clean(proposal.eventEnd) || null,
        memberIds: Array.isArray(proposal.memberIds) ? proposal.memberIds.map(clean).filter(Boolean) : [],
        actorRoles: Array.isArray(proposal.actorRoles) ? proposal.actorRoles : [],
        confidence: proposal.confidence,
        rationale: clean(proposal.rationale),
      }];
    }),
  };
}
