import { isDeepStrictEqual } from 'node:util';
import { withModelReferences, compactModelMemoryDefaults, compactModelSourceRecord, memoryWorldsCompatible,
  modelRequestTokenBudget, prepareModelRequest, timestampInTimeZone, personModelTable, OrganizationCandidateError, OrganizationInputChangedError, storedPersonText } from '@suzu-memory/core';
import { memoryBudgetError } from './budgeted-parts.mjs';
import { organizationModelContract, organizationSelectionScope, decodeOrganizationSelections, ORGANIZATION_SCHEMA_NAME } from './model-schema.mjs';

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

function orderHistoricalMemories(memories, historicalOrder) {
  if (!Array.isArray(historicalOrder) || !historicalOrder.length) return memories;
  const rank = new Map(historicalOrder.map((id, index) => [id, index]));
  const indexById = new Map(memories.map((memory, index) => [memory.id, index]));
  return [...memories].sort((left, right) => {
    const leftRank = rank.has(left.id) ? rank.get(left.id) : Infinity;
    const rightRank = rank.has(right.id) ? rank.get(right.id) : Infinity;
    if (leftRank !== rightRank) return leftRank - rightRank;
    return indexById.get(left.id) - indexById.get(right.id);
  });
}

const nullableTimeFields = ['eventDate', 'eventStart', 'eventEnd', 'knownAt', 'occurredAt'];
const localizedTimestampPattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{3}))?(Z|[+-]\d{2}:\d{2})$/u;

function sharedMaterialFirst({ memories, sourceRecords = [], ...context }, sharedNewFirst, historicalOrder) {
  const triggerIds = new Set(context.retrospectiveContext.triggerMemoryIds);
  const historicalMemories = orderHistoricalMemories(
    memories.filter(memory => !triggerIds.has(memory.id)),
    historicalOrder,
  );
  const newMemories = memories.filter(memory => triggerIds.has(memory.id));
  const leadingMemories = sharedNewFirst ? newMemories : historicalMemories;
  // Give sources cited by both sides a single place in the shared material.
  const sourceIds = new Set(leadingMemories.flatMap(memory => memory.sourceIds || []));
  const sources = new Map(sourceRecords.map(source => [source.id, source]));
  const leadingSources = [...sourceIds].map(id => sources.get(id)).filter(Boolean);
  const remainingSources = sourceRecords.filter(source => !sourceIds.has(source.id));
  if (sharedNewFirst) {
    return {
      memories: newMemories, sourceRecords: leadingSources,
      historicalMaterial: { memories: historicalMemories, sourceRecords: remainingSources },
      ...context,
    };
  }
  return {
    historicalMaterial: { memories: historicalMemories, sourceRecords: leadingSources },
    memories: newMemories,
    sourceRecords: remainingSources,
    ...context,
  };
}

function localizeTimestamps(material, timeZone) {
  const groups = [
    [material, 'memories', ['eventStart', 'eventEnd', 'knownAt']],
    ...(material.historicalMaterial ? [[material.historicalMaterial, 'memories', ['eventStart', 'eventEnd', 'knownAt']]] : []),
    ...(material.candidateContainers ? [[material, 'candidateContainers', ['eventStart', 'eventEnd', 'knownAt']]] : []),
    ...(material.sourceRecords ? [[material, 'sourceRecords', ['occurredAt', 'knownAt']]] : []),
    ...(material.historicalMaterial?.sourceRecords ? [[material.historicalMaterial, 'sourceRecords', ['occurredAt', 'knownAt']]] : []),
  ];
  const localized = [];
  const offsets = new Set();
  for (const [owner, key, fields] of groups) {
    owner[key] = owner[key].map(record => {
      let copy;
      for (const field of fields) {
        const value = record[field];
        if (!value) continue;
        const formatted = timestampInTimeZone(value, timeZone);
        if (!formatted) continue;
        copy ??= { ...record };
        const match = localizedTimestampPattern.exec(formatted);
        if (match) {
          const [, base, ms, offset] = match;
          const compactBase = ms && ms !== '000' ? `${base}.${ms}` : base;
          offsets.add(offset);
          localized.push({ record: copy, field, base: compactBase, offset });
        } else {
          copy[field] = formatted;
        }
      }
      return copy || record;
    });
  }
  if (!localized.length) return;
  material.timeZone = timeZone;
  if (offsets.size === 1) {
    const [sharedOffset] = offsets;
    material.utcOffset = sharedOffset;
    for (const { record, field, base } of localized) record[field] = base;
  } else {
    for (const { record, field, base, offset } of localized) record[field] = `${base}${offset}`;
  }
}

function stripNullTimeFields(record) {
  let result;
  for (const field of nullableTimeFields) {
    if (record[field] !== null) continue;
    result ??= { ...record };
    delete result[field];
  }
  return result || record;
}

function compactMemory({ confidence, importance, entities, actorRoles, ...memory }, { includeActorRoles = true } = {}) {
  const cleaned = stripNullTimeFields(memory);
  if (!includeActorRoles) return cleaned;
  const participants = actorRoles?.filter(role => role.person !== cleaned.subject || !role.person
    && (role.actorRole !== cleaned.subjectRole || role.actorKey !== cleaned.subjectKey))
    .map(({ role, person, actorRole, actorKey }) => person ? { role, person } : { role, actorRole, actorKey });
  return { ...cleaned, ...(participants?.length && { actorRoles: participants }) };
}

function compactRows(material) {
  material.memories = material.memories.map(memory => compactMemory(memory));
  if (material.sourceRecords) material.sourceRecords = material.sourceRecords.map(compactModelSourceRecord);
}

/** Canonical IDs stay in the application contract. Only the model wire uses local references. */
export function withGenerationReferences(request, {
  historicalPrefix = false, sharedNewFirst = false, historicalOrder, sharedHistoryPrefixCount, preferredMemoryDefaults,
} = {}) {
  const rawMaterial = JSON.parse(request.input);
  const { memories, candidateContainers, sourceRecords } = rawMaterial;
  let personMemoryRows = memories;
  let personSourceRows = sourceRecords;
  let personModelOptions;
  if (historicalPrefix && rawMaterial.retrospectiveContext) {
    const triggerIds = new Set(rawMaterial.retrospectiveContext.triggerMemoryIds);
    const historicalMemories = orderHistoricalMemories(
      memories.filter(memory => !triggerIds.has(memory.id)),
      historicalOrder,
    );
    const newMemories = memories.filter(memory => triggerIds.has(memory.id));
    const leadingMemories = sharedNewFirst ? newMemories : historicalMemories;
    const trailingMemories = sharedNewFirst ? historicalMemories : newMemories;
    personMemoryRows = [...leadingMemories, ...trailingMemories];
    let leadingSourceIds;
    if (sourceRecords) {
      leadingSourceIds = new Set(leadingMemories.flatMap(memory => memory.sourceIds || []));
      const sourcesById = new Map(sourceRecords.map(source => [source.id, source]));
      personSourceRows = [
        ...[...leadingSourceIds].map(id => sourcesById.get(id)).filter(Boolean),
        ...sourceRecords.filter(source => !leadingSourceIds.has(source.id)),
      ];
    }
    personModelOptions = { leadingMemoryCount: leadingMemories.length, leadingSourceIds };
  }
  const personModel = request.buildPersonModel?.(
    [...personMemoryRows, ...(candidateContainers || [])],
    personSourceRows,
    request.promptLanguage,
    personModelOptions,
  );
  const material = personModel ? {
    ...rawMaterial, ...(sourceRecords && { sourceRecords: sourceRecords.map(row => personModel.source(row)) }), memories: memories.map(row => personModel.row(row.id)),
    ...(candidateContainers && { candidateContainers: candidateContainers.map(row => personModel.row(row.id)) }),
    ...(Object.keys(personModel.people).length && personModelTable(personModel)),
  } : rawMaterial;
  request = { ...request, rawMaterial, input: JSON.stringify(material), personModel };
  const input = historicalPrefix
    ? sharedMaterialFirst(material, sharedNewFirst, historicalOrder)
    : { ...material };
  if (request.timeZone) localizeTimestamps(input, request.timeZone);
  compactRows(input);
  if (input.historicalMaterial) compactRows(input.historicalMaterial);
  if (input.candidateContainers) input.candidateContainers = input.candidateContainers
    .map(container => compactMemory(container, { includeActorRoles: false }));
  let computedMemoryDefaults;
  if (request.schemaName === ORGANIZATION_SCHEMA_NAME) {
    const leadingHistorical = Boolean(historicalPrefix && !sharedNewFirst && input.historicalMaterial);
    const combined = leadingHistorical
      ? [...input.historicalMaterial.memories, ...input.memories]
      : [...input.memories, ...(input.historicalMaterial?.memories || [])];
    const historyLength = input.historicalMaterial?.memories.length || 0;
    const baselineLength = leadingHistorical
      ? (Number.isSafeInteger(sharedHistoryPrefixCount) && sharedHistoryPrefixCount >= 2
        ? Math.min(sharedHistoryPrefixCount, historyLength) : historyLength)
      : 0;
    const baseline = baselineLength >= 2 ? input.historicalMaterial.memories.slice(0, baselineLength) : undefined;
    const { memoryDefaults, memories } = compactModelMemoryDefaults(combined, {
      baseline,
      preferredDefaults: leadingHistorical ? preferredMemoryDefaults : undefined,
    });
    computedMemoryDefaults = memoryDefaults;
    if (memoryDefaults) {
      input.memoryDefaults = memoryDefaults;
      if (input.candidateContainers) {
        input.candidateContainers = input.candidateContainers.map(container => Object.fromEntries(
          Object.entries(container).filter(([key, value]) => !Object.hasOwn(memoryDefaults, key) || memoryDefaults[key] !== value),
        ));
      }
    }
    if (leadingHistorical) {
      const historyCount = input.historicalMaterial.memories.length;
      input.historicalMaterial.memories = memories.slice(0, historyCount);
      input.memories = memories.slice(historyCount);
    } else {
      const newCount = input.memories.length;
      input.memories = memories.slice(0, newCount);
      if (input.historicalMaterial) input.historicalMaterial.memories = memories.slice(newCount);
    }
  }
  const memoryRows = rows => rows.map(row => [row, row.kind === 'event' ? 'e' : 'm']);
  const sourceRows = (rows = []) => rows.map(row => [row, 's']);
  const memorySourceRows = (rows = []) => rows.flatMap(row => (row.sourceIds || []).map(id => [{ id }, 's']));
  const history = [
    ...memoryRows(input.historicalMaterial?.memories || []),
    ...memorySourceRows(input.historicalMaterial?.memories || []),
    ...sourceRows(input.historicalMaterial?.sourceRecords),
  ];
  const current = memoryRows(input.memories);
  const sources = [
    ...sourceRows(input.sourceRecords),
    ...memorySourceRows(input.memories),
  ];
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
  const wireValidationSchema = request.wireValidationSchema || modelSchemaTemplate;
  const modelMaterial = JSON.parse(referenced.modelInput);
  const selectionScope = organizationSelectionScope(request.schemaName, modelMaterial, request.combinedOutputs);
  if (modelMaterial.candidateContainers) modelMaterial.candidateContainers = modelMaterial.candidateContainers
    .map(({ addableMemberIds, ...container }) => container);
  delete modelMaterial.retrospectiveContext;
  delete modelMaterial.relationContext;
  const { modelSchema, modelScope } = organizationModelContract(modelSchemaTemplate, request.schemaName, selectionScope, modelMaterial);
  if (modelScope && Object.keys(modelScope).length) modelMaterial.selectionScope = modelScope;
  return { ...referenced, modelSchemaTemplate, modelSchema, modelInput: JSON.stringify(modelMaterial),
    ...(computedMemoryDefaults ? { historicalMemoryDefaults: computedMemoryDefaults } : {}),
    decodeOutput: (output, responseFormat) => decodeOrganizationSelections(referenced.encodeReferences(output), selectionScope,
      referenced.decodeOutput, request.schemaName,
      request.schemaName === ORGANIZATION_SCHEMA_NAME && responseFormat === 'json-object' ? wireValidationSchema : undefined) };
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
