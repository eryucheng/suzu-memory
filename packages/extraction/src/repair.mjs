import { LONG_TERM_EXTRACTION_SCHEMA, decodeExtractionEntities, decodeLongTermExtractionOutput,
  parseDecodedLongTermExtraction, parseDecodedExtractionEntities, extractionRepairDraftProperties } from './prompt.mjs';
import { extractionJsonText, recoverStructuredDraft } from './structured-draft.mjs';

const objectSchema = properties => ({ type: 'object', additionalProperties: false,
  properties, required: Object.keys(properties) });
const candidateIndex = { type: 'integer', minimum: 0 };
const reason = { type: 'string', minLength: 1 };
const sourceRefs = LONG_TERM_EXTRACTION_SCHEMA.properties.memories.items.properties.sourceRefs;
const repaired = { type: 'string', enum: ['repaired'] };

function extractionRepairSchema({ entities, memories }, mode = 'mixed', evidenceRefs = sourceRefs, forModel = false) {
  const failureStatuses = forModel ? [['rejected', 'pending']] : [['rejected'], ['pending']];
  return { ...objectSchema({
    ...(mode === 'evidence' ? {} : { entities }),
    results: { type: 'array', items: { type: 'object', anyOf: [
      ...(mode === 'drafts' ? [] : [objectSchema({ candidateIndex, status: repaired, sourceRefs: evidenceRefs })]),
      ...(mode === 'evidence' ? [] : [objectSchema({ candidateIndex, status: repaired,
        memories: { type: 'array', minItems: 1, items: memories.items } })]),
      ...failureStatuses.map(statuses => objectSchema({ candidateIndex, status: { type: 'string', enum: statuses }, reason })),
    ] } },
  }), required: ['results'] };
}

export const LONG_TERM_EXTRACTION_REPAIR_SCHEMA = extractionRepairSchema(LONG_TERM_EXTRACTION_SCHEMA.properties);
const modelSchemas = Object.fromEntries(['zh', 'en'].map(language => {
  const properties = extractionRepairDraftProperties(language);
  return [language, Object.fromEntries(['drafts', 'mixed', 'evidence'].map(mode =>
    [mode, extractionRepairSchema(properties, mode, properties.sourceRefs, true)]))];
}));
export const LONG_TERM_EXTRACTION_REPAIR_MODEL_SCHEMA = modelSchemas.zh.drafts;

export function extractionRepairModelSchema(mode, language) {
  return modelSchemas[language === 'en' ? 'en' : 'zh'][mode];
}

export function readExtractionRepairResponse(output, { recoverMalformed = true } = {}) {
  let parsed = output;
  if (typeof output === 'string') {
    try { parsed = JSON.parse(extractionJsonText(output)); }
    catch (error) {
      const recovery = recoverMalformed && recoverStructuredDraft(output, 'results');
      if (!recovery) throw error;
      parsed = recovery.output;
    }
  }
  if (!parsed || Array.isArray(parsed) || Object.keys(parsed).some(key => !['results', 'entities'].includes(key)) || !Array.isArray(parsed.results)) {
    throw new Error('Extraction repair requires a results array and optional entities.');
  }
  return parsed;
}

export function decodeExtractionRepairOutput(output, context = {}) {
  if (!Array.isArray(output?.results)) return output;
  const repairContext = { ...context, discardLegacyTimeEvidence: true };
  return { ...output,
    ...(Object.hasOwn(output, 'entities') ? { entities: decodeExtractionEntities(output.entities) } : {}),
    results: output.results.map(result => result?.status === 'repaired' && Array.isArray(result.memories)
      ? { ...result, memories: decodeLongTermExtractionOutput({ memories: result.memories }, repairContext).memories } : result),
  };
}

// Validate ownership and the response envelope before replacing a repair draft.
// Memory fields and entity references are validated against their own context.
export function parseExtractionRepairResultEnvelope(result) {
  if (!result || Array.isArray(result) || !Number.isInteger(result.candidateIndex) || result.candidateIndex < 0) {
    throw new Error('Extraction repair requires a non-negative candidateIndex.');
  }
  const repaired = result.status === 'repaired';
  const evidenceOnly = repaired && Object.hasOwn(result, 'sourceRefs');
  const keys = repaired ? ['candidateIndex', evidenceOnly ? 'sourceRefs' : 'memories', 'status'] : ['candidateIndex', 'reason', 'status'];
  if (Object.keys(result).sort().join() !== keys.join()
    || !['repaired', 'rejected', 'pending'].includes(result.status)) {
    throw new Error('Extraction repair result fields do not match its status.');
  }
  if (repaired) {
    if (evidenceOnly) {
      if (!Array.isArray(result.sourceRefs) || !result.sourceRefs.length
        || result.sourceRefs.some(ref => typeof ref !== 'string' || !/^M[0-9]{4}$/u.test(ref))) {
        throw new Error('Extraction evidence repair requires valid sourceRefs.');
      }
      return result;
    }
    if (!Array.isArray(result.memories) || !result.memories.length
      || result.memories.some(memory => !memory || typeof memory !== 'object' || Array.isArray(memory))) {
      throw new Error('A repaired candidate must contain a non-empty array of memory objects.');
    }
    return result;
  }
  if (typeof result.reason !== 'string' || !result.reason.trim()) throw new Error('Extraction repair requires a reason.');
  return { ...result, reason: result.reason.trim() };
}

export function parseGeneratedExtractionRepair(output, context) {
  const parsed = typeof output === 'string' ? JSON.parse(extractionJsonText(output)) : output;
  return parseDecodedExtractionRepair(decodeExtractionRepairOutput(parsed, context), context);
}

export function parseDecodedExtractionRepair(output, context) {
  const parsed = readExtractionRepairResponse(output, { recoverMalformed: false });
  const entities = parseDecodedExtractionEntities(parsed.entities);
  return { ...(Object.hasOwn(parsed, 'entities') ? { entities } : {}), results: parsed.results.map(result => {
    const envelope = parseExtractionRepairResultEnvelope(result);
    if (envelope.status !== 'repaired' || envelope.sourceRefs) return envelope;
    const { memories } = parseDecodedLongTermExtraction({ entities, memories: envelope.memories }, context);
    return { ...envelope, memories };
  }) };
}
