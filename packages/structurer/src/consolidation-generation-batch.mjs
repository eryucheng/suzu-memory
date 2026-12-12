import { mergeEventSourceMaterials, resolveModelOutput, markDecodedModelOutput } from '@suzu-memory/core';
import { EVENT_CONTINUITY_SCHEMA, eventContinuityModelSchema } from '@suzu-memory/analysis';
import { prepareGenerationRequest, mergeGenerationMaterials, withGenerationReferences } from './generation-input.mjs';
import { organizationPromptResource, sharedOrganizationMaterialInstruction } from './organization-language.mjs';
import { isMemoryBudgetError } from './budgeted-parts.mjs';
import { MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA, withStructureModelOutput } from './prompt.mjs';
import { relationOutputSchema } from './relation-prompt.mjs';
import { ORGANIZATION_SCHEMA_NAME } from './model-schema.mjs';

function clean(value) {
  return String(value ?? "").trim();
}

function combinedSchema(calls, mode = 'schema') {
  return {
    type: "object",
    additionalProperties: false,
    required: calls.map((call) => call.key),
    properties: Object.fromEntries(calls.map((call) => [call.key,
      mode === 'model' ? call.request.modelSchemaTemplate || call.request.modelSchema || call.request.schema
        : mode === 'wire' ? call.request.wireValidationSchema || call.request.modelSchemaTemplate || call.request.modelSchema || call.request.schema
          : call.request.schema])),
  };
}

const organizationCalls = language => [
  { key: 'structure', request: withStructureModelOutput({ schema: MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA,
    schemaName: 'memory-structure-memberships-v1', promptLanguage: language }) },
  { key: 'relations', request: { schema: relationOutputSchema(null), modelSchema: relationOutputSchema(null, { language }),
    wireValidationSchema: relationOutputSchema(null) } },
  { key: 'continuity', request: { schema: EVENT_CONTINUITY_SCHEMA, modelSchema: eventContinuityModelSchema(language),
    wireValidationSchema: EVENT_CONTINUITY_SCHEMA } },
];
export const ORGANIZATION_DECISIONS_SCHEMA = combinedSchema(organizationCalls('zh'));
const organizationModelSchemas = { zh: combinedSchema(organizationCalls('zh'), 'model'), en: combinedSchema(organizationCalls('en'), 'model') };
const organizationWireValidationSchema = combinedSchema(organizationCalls('zh'), 'wire');
const organizationPrompt = organizationPromptResource('organization-system-prompt');

function combinedPrompt(calls, historicalPrefix, language) {
  const english = language === 'en';
  const shared = sharedOrganizationMaterialInstruction(language);
  return [
    english ? 'Complete each of the following tasks using the shared material.' : '使用共享材料，分别完成以下任务。',
    ...(historicalPrefix ? [shared] : []),
    ...(calls.length === 3
      ? [english ? 'Continuity identifies progress and corrections on the same matter. Grouping preserves unresolved accounts. Causality records influences supported by the sources.'
        : '事件延续判断同一事项的进展和明确更正。归组保留尚待核实的不同说法。因果记录原话支持的独立影响。'] : []),
    "",
    ...calls.map((call) => [
      `## ${call.key}`,
      clean(call.request.organizationPrompt ?? (historicalPrefix
        ? call.request.systemPrompt.replace(`${sharedOrganizationMaterialInstruction(call.request.promptLanguage)}\n\n`, '') : call.request.systemPrompt)),
    ].join("\n")),
  ].join("\n\n");
}

function outputUsage(generation, calls, index) {
  return { usage: index === 0 ? generation?.usage || {} : null,
    costAmount: index === 0 ? generation?.costAmount : 0,
    metadata: { ...generation?.metadata, combinedConsolidation: true,
      combinedOutputs: calls.map(call => call.key), usageRecordedByOutput: calls[0].key } };
}

function splitGeneration(generation, calls) {
  const output = generation?.output;
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    throw new Error("Combined consolidation did not return an object.");
  }
  return calls.map((call, index) => markDecodedModelOutput(call.request, {
      ...generation,
      output: output[call.key],
      ...outputUsage(generation, calls, index),
    }));
}

function sharedOrganizationMaterial(calls, baseMaterials) {
  const material = mergeGenerationMaterials(baseMaterials);
  const continuity = calls.find(call => call.key === 'continuity');
  if (!continuity) return material;
  const { memories: events, events: continuityEvents, memoryOwner } = continuity.request.rawMaterial || JSON.parse(continuity.request.input);
  const memories = new Map(material.memories.map(memory => [memory.id, memory]));
  const sources = new Map((material.sourceRecords || []).map(source => [source.id, source]));
  for (const { sources: evidence, ...event } of events) {
    for (const source of evidence) if (!sources.has(source.id)) sources.set(source.id, source);
    const existing = memories.get(event.id);
    const sourceIds = [...new Set([...(existing?.sourceIds || []), ...evidence.map(source => source.id)])];
    const merged = existing
      ? { ...existing, ...Object.fromEntries(Object.entries(event).filter(([key]) => !Object.hasOwn(existing, key))), sourceIds }
      : { ...event, kind: 'event', continuityOnly: true, sourceIds };
    memories.set(event.id, merged);
  }
  return { ...material, memories: [...memories.values()], sourceRecords: [...sources.values()], continuityEvents, memoryOwner };
}

function decodeConsolidationOutputs(output, calls, fixed) {
  const decoded = {}, errors = {};
  for (const { key, request } of calls) {
    let value = output?.[key];
    if (fixed && key === 'structure' && value && typeof value === 'object' && !Array.isArray(value)
      && (Array.isArray(value.creations) || Array.isArray(value.attachments))) {
      value = {
        ...value,
        ...(value.creations == null ? { creations: [] } : {}),
        ...(value.attachments == null ? { attachments: [] } : {}),
      };
    }
    try { decoded[key] = request.decodeModelOutput && value !== undefined ? request.decodeModelOutput(value) : value; }
    catch (error) { errors[key] = error; }
  }
  if (Object.keys(errors).length) Object.defineProperty(decoded, 'decodeErrors', { value: errors });
  return decoded;
}

export function buildConsolidationRequest(calls, { sharedNewFirst = false, retrospectiveContext, historicalOrder,
  sharedHistoryPrefixCount, preferredMemoryDefaults, fixed = false, timeZone: projectTimeZone, baseMaterials, buildPersonModel, promptLanguage = calls[0]?.request.promptLanguage } = {}) {
  const continuity = calls.find(call => call.key === 'continuity');
  if (!fixed && calls.length === 1 && !continuity) return calls[0].request;
  const first = calls[0]?.request;
  const timeZone = projectTimeZone || calls.find(call => call.request.timeZone)?.request.timeZone;
  const material = sharedOrganizationMaterial(calls,
    baseMaterials ?? calls.filter(call => call !== continuity).map(call => call.request.rawMaterial || JSON.parse(call.request.input)));
  if (continuity || fixed) material.retrospectiveContext ??= retrospectiveContext;
  if (fixed) material.tasks = calls.map(call => call.key);
  const historicalPrefix = Boolean(material.retrospectiveContext);
  const planned = calls.some(call => call.request.schemaName === 'memory-structure-memberships-v1');
  return withGenerationReferences({
    ...first,
    buildPersonModel: buildPersonModel || calls.find(call => call.request.buildPersonModel)?.request.buildPersonModel,
    input: JSON.stringify(material),
    ...(timeZone ? { timeZone } : {}),
    systemPrompt: fixed ? organizationPrompt(promptLanguage) : combinedPrompt(calls, historicalPrefix, promptLanguage),
    promptLanguage,
    schema: fixed ? ORGANIZATION_DECISIONS_SCHEMA : combinedSchema(calls),
    modelSchema: fixed ? organizationModelSchemas[promptLanguage === 'en' ? 'en' : 'zh'] : combinedSchema(calls, 'model'),
    wireValidationSchema: fixed ? organizationWireValidationSchema : combinedSchema(calls, 'wire'),
    decodeModelOutput: output => decodeConsolidationOutputs(output, calls, fixed),
    schemaName: fixed ? ORGANIZATION_SCHEMA_NAME : continuity ? 'memory-organization-decisions-v3'
      : planned ? 'memory-organization-decisions-v2' : 'memory-consolidation-combined-v2',
    analyzerRole: "memory-consolidation-combined",
    combinedOutputs: calls.map(call => call.key),
    ...(calls.some(call => call.request.sourceMaterial)
      ? { sourceMaterial: mergeEventSourceMaterials(calls.map(call => call.request.sourceMaterial)) } : {}),
  }, { historicalPrefix, sharedNewFirst, historicalOrder, sharedHistoryPrefixCount, preferredMemoryDefaults });
}

function combinedCharacterBudget(calls, taskBudgets) {
  const limits = calls.map(call => taskBudgets[call.key]);
  return limits.includes(undefined) ? undefined : limits.reduce((total, limit) => total + limit, 0);
}

export function prepareConsolidationGeneration(calls, { generator, taskBudgets, sharedNewFirst, fullRelationRequest }) {
  const maximumCharacters = combinedCharacterBudget(calls, taskBudgets);
  const budgeted = inputs => prepareGenerationRequest(buildConsolidationRequest(inputs, { sharedNewFirst }), maximumCharacters, generator);
  if (fullRelationRequest && calls.length === 2) {
    const fullCalls = calls.map(call => call.key === 'relations' ? { ...call, request: fullRelationRequest } : call);
    try {
      const packet = budgeted(fullCalls);
      if (!packet.budgetOverflow) return { ...packet, fullRelationSelected: true };
    }
    catch (error) {
      if (!isMemoryBudgetError(error)) throw error;
    }
  }
  return { ...budgeted(calls), fullRelationSelected: false };
}

export function createConsolidationGenerationBatch(generator, combinedRequest, taskBudgets, materialOptions) {
  if (typeof generator !== "function") {
    throw new Error("Combined consolidation requires a generator.");
  }
  const calls = [];
  let scheduled = false;

  function enqueue(key, request) {
    return new Promise((resolve, reject) => {
      calls.push({ key, request, resolve, reject });
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(async () => {
        const pending = calls.splice(0);
        scheduled = false;
        let generation;
        try {
          // A sibling can fail its input check before joining the prepared batch.
          const expected = combinedRequest.combinedOutputs;
          const request = expected?.length !== pending.length || !pending.every(call => expected.includes(call.key))
            ? prepareGenerationRequest(buildConsolidationRequest(pending, materialOptions),
              combinedCharacterBudget(pending, taskBudgets), generator).request : combinedRequest;
          generation = await generator(request);
          if (!request.combinedOutputs) {
            pending[0].resolve(generation);
            return;
          }
          const output = resolveModelOutput(request, generation);
          const outputs = splitGeneration({ ...generation, output, personModel: request.personModel }, pending);
          pending.forEach((call, index) => {
            const error = output.decodeErrors?.[call.key];
            if (error) call.reject(Object.assign(new Error(error.message, { cause: error }), outputs[index],
              { code: 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT' }));
            else call.resolve(outputs[index]);
          });
        } catch (error) {
          const response = generation || error;
          pending.forEach((call, index) => call.reject(Object.assign(new Error(error.message, { cause: error }), error, {
            name: error.name, model: response?.model, requestId: response?.requestId, durationMs: response?.durationMs,
            ...outputUsage(response, pending, index),
          })));
        }
      });
    });
  }

  return {
    structure: (request) => enqueue("structure", request),
    relations: (request) => enqueue("relations", request),
    continuity: (request) => enqueue("continuity", request),
  };
}
