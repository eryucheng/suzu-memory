import { isDeepStrictEqual } from 'node:util';
import { stripJsonObjectTypeEcho } from '@suzu-memory/core';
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
const buildRepairModelSchemas = hasTemporary => Object.fromEntries(['zh', 'en'].map(language => {
  const properties = extractionRepairDraftProperties(language, { hasTemporary });
  return [language, Object.fromEntries(['drafts', 'mixed', 'evidence'].map(mode =>
    [mode, extractionRepairSchema(properties, mode, properties.sourceRefs, true)]))];
}));
const modelSchemas = buildRepairModelSchemas(false);
const temporaryModelSchemas = buildRepairModelSchemas(true);
export const LONG_TERM_EXTRACTION_REPAIR_MODEL_SCHEMA = modelSchemas.zh.drafts;

export function extractionRepairModelSchema(mode, language, { hasTemporary = false } = {}) {
  return (hasTemporary ? temporaryModelSchemas : modelSchemas)[language === 'en' ? 'en' : 'zh'][mode];
}

function mergeEntityDeclarations(existing, additions) {
  const merged = Array.isArray(existing) ? [...existing] : [];
  for (const entity of additions) {
    if (entity && typeof entity === 'object' && !Array.isArray(entity)
      && merged.some(item => isDeepStrictEqual(item, entity))) continue;
    merged.push(entity);
  }
  return merged;
}

function hoistRepairResultEntities(output) {
  if (!output || typeof output !== 'object' || Array.isArray(output) || !Array.isArray(output.results)) return output;
  if (Object.hasOwn(output, 'entities') && !Array.isArray(output.entities)) return output;
  let hoisted = false;
  let entities = Object.hasOwn(output, 'entities') ? [...output.entities] : [];
  const results = output.results.map(result => {
    if (!result || typeof result !== 'object' || Array.isArray(result)
      || result.status !== 'repaired' || Object.hasOwn(result, 'sourceRefs')
      || !Array.isArray(result.memories) || !Array.isArray(result.entities)) return result;
    hoisted = true;
    entities = mergeEntityDeclarations(entities, result.entities);
    const { entities: ignored, ...rest } = result;
    return rest;
  });
  if (!hoisted) return output;
  return { ...output, ...(entities.length || Object.hasOwn(output, 'entities') ? { entities } : {}), results };
}

export function normalizeRepairResultEnvelope(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const next = { ...result };
  if (next.status === 'repaired') {
    delete next.reason;
    if (Object.hasOwn(next, 'entities') && next.entities == null) delete next.entities;
    const hasSourceRefs = Array.isArray(next.sourceRefs) && next.sourceRefs.length > 0;
    const hasMemories = Array.isArray(next.memories) && next.memories.length > 0;
    if (hasSourceRefs) {
      if (Object.hasOwn(next, 'entities') && Array.isArray(next.entities) && !next.entities.length) delete next.entities;
      if (Object.hasOwn(next, 'memories') && (next.memories == null || (Array.isArray(next.memories) && !next.memories.length))) delete next.memories;
    }
    if (hasMemories) {
      if (Object.hasOwn(next, 'sourceRefs') && (next.sourceRefs == null || (Array.isArray(next.sourceRefs) && !next.sourceRefs.length))) delete next.sourceRefs;
    }
    return next;
  }
  if (next.status === 'rejected' || next.status === 'pending') {
    for (const field of ['memories', 'sourceRefs', 'entities']) {
      if (Object.hasOwn(next, field) && (next[field] == null || (Array.isArray(next[field]) && !next[field].length))) {
        delete next[field];
      }
    }
  }
  return next;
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
  parsed = stripJsonObjectTypeEcho(parsed);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.hasOwn(parsed, 'entities') && parsed.entities === null) {
    const { entities: _entities, ...rest } = parsed;
    parsed = rest;
  }
  parsed = hoistRepairResultEntities(parsed);
  if (!parsed || Array.isArray(parsed) || Object.keys(parsed).some(key => !['results', 'entities'].includes(key)) || !Array.isArray(parsed.results)) {
    throw new Error('Extraction repair requires a results array and optional entities.');
  }
  return parsed;
}

export function decodeExtractionRepairOutput(output, context = {}) {
  let cleaned = stripJsonObjectTypeEcho(output);
  if (!Array.isArray(cleaned?.results)) return cleaned;
  if (Object.hasOwn(cleaned, 'entities') && cleaned.entities === null) {
    const { entities: _entities, ...rest } = cleaned;
    cleaned = rest;
  }
  const repairContext = { ...context, discardLegacyTimeEvidence: true };
  const decoded = {
    ...cleaned,
    ...(Object.hasOwn(cleaned, 'entities') ? { entities: decodeExtractionEntities(cleaned.entities) } : {}),
    results: cleaned.results.map(rawResult => {
      const result = normalizeRepairResultEnvelope(rawResult);
      return result?.status === 'repaired' && Array.isArray(result.memories)
        ? {
          ...result,
          ...(Object.hasOwn(result, 'entities') ? { entities: decodeExtractionEntities(result.entities) } : {}),
          memories: decodeLongTermExtractionOutput({ memories: result.memories }, repairContext).memories,
        } : result;
    }),
  };
  return hoistRepairResultEntities(decoded);
}

// Validate ownership and the response envelope before replacing a repair draft.
// Memory fields and entity references are validated against their own context.
export function parseExtractionRepairResultEnvelope(rawResult) {
  const result = normalizeRepairResultEnvelope(rawResult);
  if (!result || Array.isArray(result) || !Number.isInteger(result.candidateIndex) || result.candidateIndex < 0) {
    throw new Error('Extraction repair requires a non-negative candidateIndex.');
  }
  const repaired = result.status === 'repaired';
  const evidenceOnly = repaired && Object.hasOwn(result, 'sourceRefs');
  const hasEntities = repaired && !evidenceOnly && Object.hasOwn(result, 'entities');
  const keys = repaired
    ? ['candidateIndex', ...(hasEntities ? ['entities'] : []), evidenceOnly ? 'sourceRefs' : 'memories', 'status']
    : ['candidateIndex', 'reason', 'status'];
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
    if (hasEntities && !Array.isArray(result.entities)) {
      throw new Error('Extraction repair entities must be an array.');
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
