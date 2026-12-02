import { analysisCountLimit } from '@suzu-memory/analysis';

function clean(value) {
  return String(value ?? "").trim();
}

export const PREFERENCE_COUNTER_MATCH_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["analyses"],
  properties: {
    analyses: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "observationId", "memoryId", "sourceIds", "relation",
          "scopeOverlap", "temporalRelation", "confidence", "rationale",
        ],
        properties: {
          observationId: { type: "string", minLength: 1, description: '候选反向表达或行为的观察编号。' },
          memoryId: { type: "string", minLength: 1, description: '该候选自己的记忆编号。' },
          sourceIds: {
            type: "array",
            minItems: 1,
            uniqueItems: true,
            items: { type: "string", minLength: 1 },
            description: '该候选中支持本判断的原话来源编号。',
          },
          relation: {
            type: "string",
            description: '该候选对当前偏好的反证或例外类型。',
            enum: [
              "same_scope_conflict", "subcategory_exception", "context_exception",
              "temporary_condition", "historical_only", "not_conflict", "unknown",
            ],
          },
          scopeOverlap: {
            type: "string",
            description: '候选的适用范围与当前偏好的重叠程度。subset 表示候选范围更窄。',
            enum: ["exact", "subset", "partial", "disjoint", "unknown"],
          },
          temporalRelation: {
            type: "string",
            description: '候选证据的有效时间与当前偏好有效期的关系。',
            enum: ["overlaps_current", "predates_current", "future", "unknown"],
          },
          confidence: { type: "number", minimum: 0, maximum: 1, description: '证据支持本次比较判断的程度。' },
          rationale: { type: "string", minLength: 1, description: '简述证据支持的差异，例如子类、场景或时间。' },
        },
      },
    },
  },
});

export const PREFERENCE_COUNTER_MATCH_CONTRACT = Object.freeze({
  role: "counter-evidence-match",
  schemaName: "memory-preference-counter-match-v1",
  promptVersion: "preference-counter-match-v1",
  promptFile: "preference-counter-match-system-prompt.md",
  schema: PREFERENCE_COUNTER_MATCH_SCHEMA,
});

const RELATIONS = PREFERENCE_COUNTER_MATCH_SCHEMA.properties.analyses.items.properties.relation.enum;
const SCOPE_OVERLAPS = PREFERENCE_COUNTER_MATCH_SCHEMA.properties.analyses.items.properties.scopeOverlap.enum;
const TEMPORAL_RELATIONS = PREFERENCE_COUNTER_MATCH_SCHEMA.properties.analyses.items.properties.temporalRelation.enum;

function enumValue(value, field, allowed) {
  const normalized = clean(value);
  if (!allowed.includes(normalized)) {
    throw new Error(`${field} has an unknown value: ${normalized || "(empty)"}.`);
  }
  return normalized;
}

export function parsePreferenceCounterMatchGeneration(value, { maximumAnalyses = Infinity } = {}) {
  let parsed = value;
  if (typeof parsed === "string") {
    const text = parsed.replace(/^\uFEFF/u, "").trim();
    if (!text) throw new Error("Preference counter matcher returned empty output.");
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`Preference counter matcher did not return valid JSON: ${error.message}`);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
    || !Array.isArray(parsed.analyses)) {
    throw new Error("Preference counter matcher output requires an analyses array.");
  }
  const limit = analysisCountLimit(maximumAnalyses);
  if (parsed.analyses.length > limit) {
    throw new Error(`Preference counter matcher returned more than ${limit} analyses.`);
  }
  return {
    analyses: parsed.analyses.map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(`Preference counter analysis ${index} must be an object.`);
      }
      const observationId = clean(item.observationId);
      const memoryId = clean(item.memoryId);
      const sourceIds = [...new Set(
        (Array.isArray(item.sourceIds) ? item.sourceIds : []).map(clean).filter(Boolean),
      )];
      const confidence = Number(item.confidence);
      const rationale = clean(item.rationale);
      if (!observationId || !memoryId || !sourceIds.length || !Number.isFinite(confidence)
        || confidence < 0 || confidence > 1 || !rationale) {
        throw new Error(`Preference counter analysis ${index} has an invalid envelope.`);
      }
      return {
        observationId,
        memoryId,
        sourceIds,
        relation: enumValue(item.relation, `analyses[${index}].relation`, RELATIONS),
        scopeOverlap: enumValue(
          item.scopeOverlap,
          `analyses[${index}].scopeOverlap`,
          SCOPE_OVERLAPS,
        ),
        temporalRelation: enumValue(
          item.temporalRelation,
          `analyses[${index}].temporalRelation`,
          TEMPORAL_RELATIONS,
        ),
        confidence,
        rationale,
      };
    }),
  };
}

export function buildPreferenceCounterMatchGenerationInput(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new Error("Preference counter matcher requires a bounded snapshot.");
  }
  return JSON.stringify(snapshot, null, 2);
}
