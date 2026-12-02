import { isDeepStrictEqual } from 'node:util';
import { withModelReferences, compactModelMemoryDefaults, compactModelSourceRecord, memoryWorldsCompatible,
  modelRequestTokenBudget, prepareModelRequest, timestampInTimeZone, personModelTable, OrganizationCandidateError, OrganizationInputChangedError, storedPersonText } from '@suzu-memory/core';
import { memoryBudgetError } from './budgeted-parts.mjs';
import { organizationModelSchema, organizationSelectionScope, decodeOrganizationSelections, ORGANIZATION_SCHEMA_NAME } from './model-schema.mjs';

export function structureGenerationMaterial(snapshot) {
  const memories = snapshot.currentMemories;
  const ids = new Set(memories.map(memory => memory.id));
  return { memories, candidateContainers: snapshot.candidateContainers.map(container => {
    const members = new Set(container.memberIds);
    const { memberIdsTruncated, ...view } = container;
    return { ...view, memberIds: container.memberIds.filter(id => ids.has(id)),
      addableMemberIds: memories.filter(memory => !members.has(memory.id)
        && memoryWorldsCompatible(container, memory, { allowRealSpaces: true }))
        .map(memory => memory.id) };
  }), ...(snapshot.eventContinuity ? { eventContinuity: snapshot.eventContinuity } : {}),
  retrospectiveContext: snapshot.retrospectiveContext };
}

export function mergeGenerationMaterials(materials) {
  const result = {}, memories = new Map();
  for (const material of materials) {
    for (const memory of material.memories) {
      const merged = memories.get(memory.id) || {};
      for (const [key, value] of Object.entries(memory)) {
        if (Object.hasOwn(merged, key) && !isDeepStrictEqual(merged[key], value)) {
          throw new Error(`Organization inputs disagree on memory field ${key}.`);
        }
        merged[key] = value;
      }
      memories.set(memory.id, merged);
    }
    for (const [key, value] of Object.entries(material)) {
      if (key === 'memories') continue;
      if (Object.hasOwn(result, key) && !isDeepStrictEqual(result[key], value)) {
        throw new Error(`Organization inputs disagree on ${key}.`);
      }
      result[key] = value;
    }
  }
  return { memories: [...memories.values()], ...result };
}

const referenceFields = new Set(['id', 'memberIds', 'addableMemberIds', 'sourceIds', 'evidenceSourceIds',
  'triggerMemoryIds', 'historicalMemoryIds', 'firstMemberId', 'secondMemberId', 'additionalMemberIds', 'anchorMemoryIds', 'candidateMemoryIds',
  'fromMemoryId', 'toMemoryId', 'targetMemoryId', 'groups',
  'memoryId', 'candidateId', 'candidateIds', 'closedDisputeCandidateIds', 'canonicalKey']);

function sharedMaterialFirst({ memories, sourceRecords = [], ...context }, sharedNewFirst) {
  const triggerIds = new Set(context.retrospectiveContext.triggerMemoryIds);
  const historicalMemories = memories.filter(memory => !triggerIds.has(memory.id));
  const newMemories = memories.filter(memory => triggerIds.has(memory.id));
  const leadingMemories = sharedNewFirst ? newMemories : historicalMemories;
  // Give sources cited by both sides a single place in the shared material.
  const sourceIds = new Set(leadingMemories.flatMap(memory => memory.sourceIds || []));
  const sources = new Map(sourceRecords.map(source => [source.id, source]));
  const leadingSources = [...sourceIds].map(id => sources.get(id)).filter(Boolean);
  const remainingSources = sourceRecords.filter(source => !sourceIds.has(source.id));
  if (sharedNewFirst) return {
    memories: newMemories, sourceRecords: leadingSources,
    historicalMaterial: { memories: historicalMemories, sourceRecords: remainingSources },
    ...context,
  };
  return {
    historicalMaterial: { memories: historicalMemories, sourceRecords: leadingSources },
    memories: newMemories,
    sourceRecords: remainingSources,
    ...context,
  };
}

function localizeTimestamps(material, timeZone) {
  const { historicalMaterial = {} } = material;
  const memories = [...material.memories, ...(historicalMaterial.memories || []), ...(material.candidateContainers || [])];
  const sources = [...(material.sourceRecords || []), ...(historicalMaterial.sourceRecords || [])];
  for (const [records, fields] of [[memories, ['eventStart', 'eventEnd', 'knownAt']],
    [sources, ['occurredAt', 'knownAt']]]) {
    for (const record of records) for (const field of fields) {
      const value = record[field];
      if (value) record[field] = timestampInTimeZone(value, timeZone) || value;
    }
  }
}

function compactMemory({ confidence, importance, entities, actorRoles, ...memory }) {
  const participants = actorRoles?.filter(role => role.person !== memory.subject || !role.person
    && (role.actorRole !== memory.subjectRole || role.actorKey !== memory.subjectKey))
    .map(({ role, person, actorRole, actorKey }) => person ? { role, person } : { role, actorRole, actorKey });
  return { ...memory, ...(participants?.length && { actorRoles: participants }) };
}

function compactRows(material) {
  material.memories = material.memories.map(compactMemory);
  if (material.sourceRecords) material.sourceRecords = material.sourceRecords.map(compactModelSourceRecord);
}

/** Canonical IDs stay in the application contract. Only the model wire uses local references. */
export function withGenerationReferences(request, { historicalPrefix = false, sharedNewFirst = false, selectionInBody = false } = {}) {
  const rawMaterial = JSON.parse(request.input);
  const { memories, candidateContainers, sourceRecords } = rawMaterial;
  const personModel = request.buildPersonModel?.([...memories, ...(candidateContainers || [])], sourceRecords, request.promptLanguage);
  const material = personModel ? {
    ...rawMaterial, ...(sourceRecords && { sourceRecords: sourceRecords.map(row => personModel.source(row)) }), memories: memories.map(row => personModel.row(row.id)),
    ...(candidateContainers && { candidateContainers: candidateContainers.map(row => personModel.row(row.id)) }),
    ...(Object.keys(personModel.people).length && personModelTable(personModel)),
  } : rawMaterial;
  request = { ...request, rawMaterial, input: JSON.stringify(material), personModel };
  const input = historicalPrefix ? sharedMaterialFirst(material, sharedNewFirst) : material;
  if (request.timeZone) localizeTimestamps(input, request.timeZone);
  compactRows(input);
  if (input.historicalMaterial) compactRows(input.historicalMaterial);
  if (input.candidateContainers) input.candidateContainers = input.candidateContainers.map(compactMemory);
  if (request.schemaName === ORGANIZATION_SCHEMA_NAME) {
    const newCount = input.memories.length;
    const { memoryDefaults, memories } = compactModelMemoryDefaults([...input.memories, ...(input.historicalMaterial?.memories || [])]);
    if (memoryDefaults) input.memoryDefaults = memoryDefaults;
    input.memories = memories.slice(0, newCount);
    if (input.historicalMaterial) input.historicalMaterial.memories = memories.slice(newCount);
  }
  const memoryRows = rows => rows.map(row => [row, row.kind === 'event' ? 'e' : 'm']);
  const sourceRows = (rows = []) => rows.map(row => [row, 's']);
  const history = [...memoryRows(input.historicalMaterial?.memories || []), ...sourceRows(input.historicalMaterial?.sourceRecords)];
  const current = memoryRows(input.memories);
  const sources = sourceRows(input.sourceRecords);
  const containers = (input.candidateContainers || []).map(row => [row, 'c']);
  // Number the actual shared rows before any rows specific to the part.
  const rows = historicalPrefix && sharedNewFirst
    ? [...current, ...sources, ...history, ...containers] : [...history, ...current, ...containers, ...sources];
  const prefixes = new Map();
  for (const [{ id }, prefix] of rows) if (prefix !== 's' || !prefixes.has(id)) prefixes.set(id, prefix);
  for (const [{ canonicalKey }] of rows) if (canonicalKey && !prefixes.has(canonicalKey)) prefixes.set(canonicalKey, 'k');
  const referenced = withModelReferences(request, { material: input, fields: referenceFields, ids: prefixes.keys(),
    referencePrefix: id => prefixes.get(id) });
  const modelSchemaTemplate = request.modelSchema || request.schema;
  const modelMaterial = JSON.parse(referenced.modelInput);
  const selectionScope = organizationSelectionScope(request.schemaName, modelMaterial, request.combinedOutputs);
  if (modelMaterial.candidateContainers) modelMaterial.candidateContainers = modelMaterial.candidateContainers
    .map(({ addableMemberIds, ...container }) => container);
  delete modelMaterial.retrospectiveContext;
  delete modelMaterial.relationContext;
  if (selectionInBody) {
    if (selectionScope && Object.keys(selectionScope).length) modelMaterial.selectionScope = selectionScope;
    return { ...referenced, modelSchemaTemplate, modelSchema: modelSchemaTemplate, modelInput: JSON.stringify(modelMaterial),
      decodeOutput: (output, responseFormat) => decodeOrganizationSelections(referenced.encodeReferences(output), selectionScope,
        referenced.decodeOutput, request.schemaName,
        request.schemaName === ORGANIZATION_SCHEMA_NAME && responseFormat === 'json-object' ? modelSchemaTemplate : undefined) };
  }
  const selection = {
    ...(selectionScope?.attachments && { attachments: selectionScope.attachments }),
    ...(selectionScope?.relations && (input.relationContext || input.retrospectiveContext) && { relations: selectionScope.relations }),
  };
  if (Object.keys(selection).length) modelMaterial.selectionScope = selection;
  return { ...referenced, modelSchemaTemplate,
    modelInput: JSON.stringify(modelMaterial), modelSchema: organizationModelSchema(modelSchemaTemplate, request.schemaName, selectionScope) };
}

export function decodeGenerationText(model, ids, value) {
  if (!model) return value;
  if (!model.isCurrent({ displayNames: false })) throw new OrganizationInputChangedError('Person evidence changed during generation.');
  const scope = model.scope(ids);
  try {
    const { text, personSpans } = scope.decodeText(value);
    return storedPersonText(text, personSpans);
  } catch (cause) { throw new OrganizationCandidateError(cause.message); }
}

export function prepareGenerationRequest(request, maximumCharacters, generator) {
  if (maximumCharacters !== undefined && maximumCharacters !== Infinity && (!Number.isSafeInteger(maximumCharacters) || maximumCharacters < 1)) {
    throw new Error('maximumRequestCharacters must be a positive safe integer.');
  }
  if (maximumCharacters !== undefined && maximumCharacters !== Infinity) {
    const characters = generator?.measureRequest ? generator.measureRequest(request)
      : request.input.length + request.systemPrompt.length + JSON.stringify(request.schema).length;
    if (characters > maximumCharacters) {
      throw memoryBudgetError(`Complete organization request (${characters} characters) exceeds the ${maximumCharacters}-character budget.`);
    }
  }
  const packet = maximumCharacters === undefined || generator?.contextTokenLimit != null || generator?.maximumContextTokens != null
    ? prepareModelRequest(request, modelRequestTokenBudget(generator)) : { request };
  if (packet.budgetFailure) throw memoryBudgetError(packet.budgetFailure);
  generator?.assertRequestBudget?.(packet.request);
  return packet;
}
