import { resolveModelOutput, validateWireShape } from '@suzu-memory/core';
import { isDeepStrictEqual } from 'node:util';
import { LONG_TERM_EXTRACTION_SCHEMA, LONG_TERM_EXTRACTION_REPAIR_SCHEMA, decodeLongTermExtractionOutput,
  decodeExtractionRepairOutput, parseDecodedExtractionRepair, parseDecodedLongTermExtraction } from '@suzu-memory/extraction';
import * as analysis from '@suzu-memory/analysis';
import { MEMORY_STRUCTURE_OUTPUT_SCHEMA, MEMORY_RELATION_OUTPUT_SCHEMA,
  MEMORY_STRUCTURE_SUMMARY_SCHEMA, MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA, parseStructureSummary,
  parseStructureGeneration, parseRelationGeneration, proposalSchemaForLimit,
  relationOutputSchema, ORGANIZATION_SCHEMA_NAME, ORGANIZATION_DECISIONS_SCHEMA,
  STRUCTURE_SUMMARY_BATCH_NAME, structureSummaryBatchSchema } from '@suzu-memory/structurer';
import { MEMORY_RETRIEVAL_CONTEXT_PROPOSAL_SCHEMA, MEMORY_RETRIEVAL_CONTEXT_CRITIC_SCHEMA,
  parseMemoryRetrievalContextProposal, parseMemoryRetrievalContextCritique } from '@suzu-memory/embedding-indexer';

const tasks = new Map([
  ['memory-event-continuity-v2', [analysis.EVENT_CONTINUITY_SCHEMA, analysis.parseEventContinuity]],
  ['long-term-memory-extraction-v4', [LONG_TERM_EXTRACTION_SCHEMA, parseDecodedLongTermExtraction]],
  ['long-term-memory-extraction-repair-v5', [LONG_TERM_EXTRACTION_REPAIR_SCHEMA, parseDecodedExtractionRepair]],
  ['memory-structure-proposals-v2', [MEMORY_STRUCTURE_OUTPUT_SCHEMA, parseStructureGeneration]],
  ['memory-structure-memberships-v1', [MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA, parseStructureGeneration]],
  ['memory-structure-summary-v1', [MEMORY_STRUCTURE_SUMMARY_SCHEMA, parseStructureSummary]],
  ['memory-relation-proposals-v2', [MEMORY_RELATION_OUTPUT_SCHEMA, parseRelationGeneration]],
  ['memory_retrieval_context_proposal_v1', [MEMORY_RETRIEVAL_CONTEXT_PROPOSAL_SCHEMA, parseMemoryRetrievalContextProposal]],
  ['memory_retrieval_context_critic_v1', [MEMORY_RETRIEVAL_CONTEXT_CRITIC_SCHEMA, parseMemoryRetrievalContextCritique]],
]);
const invalid = message => Object.assign(new Error(message), { code: 'MEMORY_TASK_SCHEMA_INVALID' });
const objectSchema = properties => ({ type: 'object', additionalProperties: false,
  required: Object.keys(properties), properties });

function declaredProposalSchema(template, declared) {
  const limit = declared?.properties?.proposals?.maxItems;
  let expected = template;
  try { if (limit !== undefined) expected = proposalSchemaForLimit(template, limit); }
  catch { throw invalid('A proposal request requires a finite non-negative budget.'); }
  if (!isDeepStrictEqual(declared, expected)) throw invalid('Proposal generation changed its result contract.');
  return expected;
}

function declaredRelationSchema(declared) {
  const template = relationOutputSchema(declared?.properties?.proposals?.maxItems === undefined ? null : undefined,
    { excerpted: Object.hasOwn(declared?.properties || {}, 'needsFullEvidence') });
  return declaredProposalSchema(template, declared);
}

/** Dispatch only registered Memory task schemas to their existing domain parser.
 * Combined calls retain the exact child declarations and validate every child. */
function resolveTaskParser(request) {
  if (request?.schemaName === ORGANIZATION_SCHEMA_NAME) {
    const outputs = request.combinedOutputs;
    if (!isDeepStrictEqual(request.schema, ORGANIZATION_DECISIONS_SCHEMA) || !Array.isArray(outputs) || !outputs.length
      || new Set(outputs).size !== outputs.length || outputs.some(key => !Object.hasOwn(ORGANIZATION_DECISIONS_SCHEMA.properties, key))) {
      throw invalid('Organization decisions require the fixed contract and distinct tasks.');
    }
    return output => {
      if (!output || typeof output !== 'object' || Array.isArray(output)) throw invalid('Organization decisions require an object.');
      // The business branches own their validation and keep usable siblings.
      const result = Object.fromEntries(outputs.filter(key => Object.hasOwn(output, key)).map(key => [key, output[key]]));
      if (output.decodeErrors) Object.defineProperty(result, 'decodeErrors', { value: output.decodeErrors });
      return result;
    };
  }
  if (request?.schemaName === STRUCTURE_SUMMARY_BATCH_NAME) {
    const count = Object.keys(request.schema?.properties ?? {}).length;
    if (count < 2 || !isDeepStrictEqual(request.schema, structureSummaryBatchSchema(count))) {
      throw invalid('Summary batches require one keyed field per group.');
    }
    return output => {
      if (!output || typeof output !== 'object' || Array.isArray(output)) throw invalid('A summary batch requires a keyed object.');
      return output;
    };
  }
  if (request?.schemaName === analysis.STATE_JUDGMENT_SCHEMA_NAME) {
    const general = request.stateFamily === analysis.GENERAL_STATE_JUDGMENT_LANE;
    const schema = analysis.stateJudgmentSchema(request.stateFamily);
    const children = request.stateAnalysisTasks;
    const taskIds = Array.isArray(children) ? children.map(task => task?.taskId) : [];
    if (!schema || !isDeepStrictEqual(request.schema, schema) || !taskIds.length
      || (request.modelSchema && !isDeepStrictEqual(request.modelSchema, analysis.stateJudgmentSchema(request.stateFamily, request.promptLanguage)))
      || taskIds.some((taskId, index) => taskId !== 't'+(index+1))
      || children.some(task => !task?.stateAnalysisRequestId || (general && !analysis.isGeneralStateJudgmentFamily(task.family)))
      || new Set(children.map(task => task.stateAnalysisRequestId)).size !== children.length) {
      throw invalid('State judgment requires its registered lane contract and distinct tasks.');
    }
    return output => {
      if (!analysis.hasStateJudgmentResults(output)) {
        throw Object.assign(invalid('State judgment requires an object with a results array.'),
          { retryReason: analysis.STATE_JUDGMENT_CONTAINER_FAILURE });
      }
      return { results: output.results };
    };
  }
  const task = tasks.get(request?.schemaName);
  if (task) {
    if (task[1] === parseStructureGeneration) {
      const schema = declaredProposalSchema(task[0], request.schema);
      return output => parseStructureGeneration(output, { schema });
    }
    if (task[1] === parseRelationGeneration) {
      const schema = declaredRelationSchema(request.schema);
      return output => parseRelationGeneration(output, { maximumProposals: schema.properties.proposals.maxItems ?? null });
    }
    if (!isDeepStrictEqual(request.schema, task[0])) throw invalid('The Memory task schema changed without a version change.');
    return task[1];
  }
  if (['memory-consolidation-combined-v2', 'memory-organization-decisions-v2'].includes(request?.schemaName)) {
    const schemas = {
      structure: declaredProposalSchema(request.schemaName.startsWith('memory-organization-decisions-')
        ? MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA : MEMORY_STRUCTURE_OUTPUT_SCHEMA, request.schema?.properties?.structure),
      relations: declaredRelationSchema(request.schema?.properties?.relations),
    };
    if (!isDeepStrictEqual(request.schema, objectSchema(schemas))) {
      throw invalid('Combined consolidation requires exactly structure and relations.');
    }
    return output => ({
      structure: parseStructureGeneration(output.structure, { schema: schemas.structure }),
      relations: parseRelationGeneration(output.relations, { maximumProposals: schemas.relations.properties.proposals.maxItems ?? null }),
    });
  }
  if (request?.schemaName === 'memory-organization-decisions-v3') {
    const outputs = request.combinedOutputs;
    if (!Array.isArray(outputs) || !outputs.includes('continuity') || new Set(outputs).size !== outputs.length
      || outputs.some(key => !['structure', 'relations', 'continuity'].includes(key))) {
      throw invalid('Organization decisions require continuity and may include structure and relations.');
    }
    const properties = request.schema?.properties;
    const schemas = Object.fromEntries(outputs.map(key => [key, key === 'structure'
      ? declaredProposalSchema(MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA, properties?.structure)
      : key === 'relations' ? declaredRelationSchema(properties?.relations) : analysis.EVENT_CONTINUITY_SCHEMA]));
    if (!isDeepStrictEqual(request.schema, objectSchema(schemas))) throw invalid('Organization decisions changed their result contract.');
    return output => Object.fromEntries(outputs.map(key => [key, key === 'structure'
      ? parseStructureGeneration(output.structure, { schema: schemas.structure })
      : key === 'relations' ? parseRelationGeneration(output.relations, { maximumProposals: schemas.relations.properties.proposals.maxItems ?? null })
        : analysis.parseEventContinuity(output.continuity)]));
  }
  throw invalid(`Unknown Memory task schema: ${request?.schemaName || '<missing>'}.`);
}

export function assertMemoryTaskRequest(request) { resolveTaskParser(request); }

export function isMemoryStateAnalysisRequest(request) {
  return request?.schemaName === analysis.STATE_JUDGMENT_SCHEMA_NAME;
}

export function validateMemoryTaskOutput(request, output) {
  const parse = resolveTaskParser(request);
  const decode = parse === parseDecodedLongTermExtraction ? decodeLongTermExtractionOutput
    : parse === parseDecodedExtractionRepair ? decodeExtractionRepairOutput : null;
  const context = request.extractionContext || { timeZone: request.timeZone };
  const value = request.decodeOutput ? resolveModelOutput(request, { output })
    : decode ? decode(output, context) : output;
  if ([analysis.STATE_JUDGMENT_SCHEMA_NAME, ORGANIZATION_SCHEMA_NAME, STRUCTURE_SUMMARY_BATCH_NAME].includes(request.schemaName)) {
    return parse(value);
  }
  validateWireShape(request.schema, value);
  return decode ? parse(value, context) : parse(value);
}
