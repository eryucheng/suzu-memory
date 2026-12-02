import { DEFAULT_MAXIMUM_PROPOSALS, proposalCountLimit, proposalSchemaForLimit } from './prompt.mjs';
import { MEMORY_EXPLANATORY_RELATIONS, OrganizationCandidateError } from '@suzu-memory/core';

function clean(value) {
  return String(value ?? "").trim();
}

export const MEMORY_RELATION_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['proposals'],
  properties: {
    proposals: {
      type: 'array',
      maxItems: DEFAULT_MAXIMUM_PROPOSALS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['relation', 'fromMemoryId', 'toMemoryId', 'evidenceSourceIds', 'confidence', 'rationale'],
        properties: {
          relation: { type: 'string', enum: Object.keys(MEMORY_EXPLANATORY_RELATIONS),
            description: 'causes 表示引发的变化，reason_for 表示行动或决定的理由，condition_for 表示适用条件。' },
          fromMemoryId: { type: 'string', minLength: 1, description: '原因、理由或条件对应的记忆 ID。' },
          toMemoryId: { type: 'string', minLength: 1, description: '受它影响的行动、决定或状态对应的记忆 ID。' },
          evidenceSourceIds: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', minLength: 1 } },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          rationale: { type: 'string', minLength: 1, description: '说明 fromMemoryId 的原因如何影响 toMemoryId 的具体事项，保留解释者及原话的确定程度。' },
          scope: { type: ['string', 'null'], description: '原话表达的适用时间、对象或场景，未说明时填空字符串。' },
        },
      },
    },
  },
});

const englishDescriptions = {
  relation: 'Use causes for a resulting change, reason_for for a motive or reason for a decision, and condition_for for a condition that must hold.',
  fromMemoryId: 'Memory ID of the cause, reason, or condition.',
  toMemoryId: 'Memory ID of the action, decision, or state it influences.',
  rationale: 'Explain the specific influence from fromMemoryId to toMemoryId, preserving who gave the explanation and how certain it was.',
  scope: 'Time, object, or situation stated in the source that limits the relation. Use an empty string when unstated.',
};

export function relationOutputSchema(maximumProposals, { excerpted = false, language } = {}) {
  const english = language === 'en';
  const template = language ? structuredClone(MEMORY_RELATION_OUTPUT_SCHEMA) : MEMORY_RELATION_OUTPUT_SCHEMA;
  if (language) {
    const item = template.properties.proposals.items;
    item.properties.scope.type = 'string';
    item.required.push('scope');
  }
  if (english) for (const [key, description] of Object.entries(englishDescriptions)) {
    template.properties.proposals.items.properties[key].description = description;
  }
  const { maxItems, ...proposals } = template.properties.proposals;
  const schema = maximumProposals === null
    ? { ...template, properties: { ...template.properties, proposals } }
    : proposalSchemaForLimit(template, maximumProposals);
  if (!excerpted) return schema;
  return { ...schema, required: [...schema.required, 'needsFullEvidence'],
    properties: { ...schema.properties, needsFullEvidence: { type: 'boolean', description: english
      ? 'Set true when the full original text is needed to decide.' : '需要完整原话才能判断时为 true。' } } };
}

export function buildRelationGenerationInput(snapshot, { excerpted = false } = {}) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new Error("Memory relation generation requires a snapshot object.");
  }
  const { memories, retrospectiveContext } = snapshot;
  const sourceRecords = snapshot.sourceRecords.map(source => {
    const range = excerpted && snapshot.sourceExcerpts?.get(source.id);
    return range ? { ...source, content: source.content.slice(range.start, range.end), excerpt: true } : source;
  });
  return JSON.stringify({ memories, sourceRecords, retrospectiveContext,
    ...(snapshot.relationContext ? { relationContext: snapshot.relationContext } : {}) });
}

export function parseRelationGeneration(value, { maximumProposals = DEFAULT_MAXIMUM_PROPOSALS } = {}) {
  let parsed = value;
  if (typeof parsed === "string") {
    const text = parsed.replace(/^\uFEFF/u, "").trim();
    if (!text) throw new Error("Memory relation generator returned empty output.");
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`Memory relation generator did not return valid JSON: ${error.message}`);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Memory relation generator output must be an object.");
  }
  if (!Array.isArray(parsed.proposals)) {
    throw new Error("Memory relation generator output requires a proposals array.");
  }
  const limit = maximumProposals === null ? Infinity : proposalCountLimit(maximumProposals);
  if (parsed.proposals.length > limit) {
    throw new Error(`Memory relation generator returned more than ${limit} proposals.`);
  }
  return {
    ...(Object.hasOwn(parsed, 'needsFullEvidence') ? { needsFullEvidence: parsed.needsFullEvidence } : {}),
    proposals: parsed.proposals.map((proposal, index) => {
      if (proposal instanceof OrganizationCandidateError || !proposal || typeof proposal !== "object" || Array.isArray(proposal)) {
        return proposal;
      }
      return {
        relation: clean(proposal.relation),
        fromMemoryId: clean(proposal.fromMemoryId),
        toMemoryId: clean(proposal.toMemoryId),
        evidenceSourceIds: Array.isArray(proposal.evidenceSourceIds)
          ? [...new Set(proposal.evidenceSourceIds.map(clean).filter(Boolean))]
          : [],
        confidence: proposal.confidence,
        rationale: clean(proposal.rationale),
      ...(Object.hasOwn(proposal, 'scope') ? { scope: proposal.scope ?? '' } : {}),
      };
    }),
  };
}
