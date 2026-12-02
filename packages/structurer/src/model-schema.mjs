import { OrganizationCandidateError, validateWireShape } from '@suzu-memory/core';
import { relationPairScope } from './relation-candidate-policy.mjs';

const idSchema = ids => ({ type: 'string', enum: ids });
const withMembers = (schema, ids) => ({ ...schema, items: idSchema(ids) });
const combinedSchemas = new Set(['memory-consolidation-combined-v2', 'memory-organization-decisions-v2']);
export const ORGANIZATION_SCHEMA_NAME = 'memory-organization-decisions-v4';
const sharedSchemas = new Set(['memory-organization-decisions-v3', ORGANIZATION_SCHEMA_NAME]);

function structureSelection(material, allIds) {
  const retrospective = material.retrospectiveContext;
  const targets = (material.candidateContainers || []).filter(container => container.addableMemberIds.length
    && (!retrospective || [...container.memberIds, ...container.addableMemberIds]
      .some(id => retrospective.triggerMemoryIds.includes(id))));
  return {
    creations: allIds.length < 2 ? null : {
      firstMemberId: retrospective?.triggerMemoryIds || allIds,
      secondMemberId: retrospective ? [...retrospective.historicalMemoryIds,
        ...(retrospective.includeTriggerPairs ? retrospective.triggerMemoryIds : [])] : allIds,
      additionalMemberIds: allIds,
    },
    attachments: !targets.length ? null : {
      targets: targets.map(container => ({ targetMemoryId: container.id, memberIds: container.addableMemberIds })),
    },
  };
}

function relationSelection(material, allIds) {
  const context = relationPairScope(material);
  const currentMemoryIds = context?.anchorMemoryIds || allIds;
  return { relations: {
    currentMemoryIds,
    historicalMemoryIds: context?.candidateMemoryIds || [],
    includeCurrentPairs: currentMemoryIds.length > 1 && (context?.includeAnchorPairs ?? true),
  } };
}

export function organizationSelectionScope(schemaName, material, outputs) {
  const allIds = [...(material.historicalMaterial?.memories || []), ...material.memories]
    .filter(memory => !memory.continuityOnly).map(memory => memory.id);
  if (sharedSchemas.has(schemaName)) return {
    ...(outputs.includes('structure') ? structureSelection(material, allIds) : {}),
    ...(outputs.includes('relations') ? relationSelection(material, allIds) : {}),
  };
  if (combinedSchemas.has(schemaName)) return { ...structureSelection(material, allIds), ...relationSelection(material, allIds) };
  if (['memory-structure-proposals-v2', 'memory-structure-memberships-v1'].includes(schemaName)) return structureSelection(material, allIds);
  if (schemaName === 'memory-relation-proposals-v2') return relationSelection(material, allIds);
  return null;
}

function structureSchema(schema, scope) {
  const { creations, attachments } = schema.properties;
  const creationProperties = creations.items.properties;
  const attachmentProperties = attachments.items.properties;
  return { ...schema, properties: { ...schema.properties,
    creations: !scope.creations ? { type: 'null' } : { ...creations,
      items: { ...creations.items, properties: { ...creationProperties,
        firstMemberId: idSchema(scope.creations.firstMemberId), secondMemberId: idSchema(scope.creations.secondMemberId),
        additionalMemberIds: withMembers(creationProperties.additionalMemberIds, scope.creations.additionalMemberIds) } } },
    attachments: !scope.attachments ? { type: 'null' } : { ...attachments, items: { ...attachments.items, properties: {
      ...attachmentProperties, targetMemoryId: idSchema(scope.attachments.targets.map(target => target.targetMemoryId)),
    } } },
  } };
}

function relationSchema(schema, { relations }) {
  const proposals = schema.properties.proposals;
  const { properties } = proposals.items;
  const ids = [...relations.currentMemoryIds, ...relations.historicalMemoryIds];
  return { ...schema, properties: { ...schema.properties, proposals: { ...proposals,
    items: { ...proposals.items, properties: { ...properties,
      fromMemoryId: { ...properties.fromMemoryId, enum: ids },
      toMemoryId: { ...properties.toMemoryId, enum: ids },
    } },
  } } };
}

export function organizationModelSchema(schema, schemaName, scope) {
  if (!scope) return schema;
  if (combinedSchemas.has(schemaName)) return { ...schema, properties: {
    structure: structureSchema(schema.properties.structure, scope),
    relations: relationSchema(schema.properties.relations, scope),
  } };
  return scope.relations ? relationSchema(schema, scope) : structureSchema(schema, scope);
}

function allowedAdditions(ids, allowed) {
  return ids === undefined || (Array.isArray(ids) && ids.every(id => allowed.includes(id)));
}

function invalidSelection(field) {
  return new OrganizationCandidateError(`Organization model selection is outside selectionScope at ${field}.`,
    'MEMORY_ORGANIZATION_INVALID_SELECTION');
}

function structureChecks({ creations, attachments }) {
  return {
    creations: item => {
      if (!creations?.firstMemberId.includes(item.firstMemberId)) throw invalidSelection('creations.firstMemberId');
      if (!creations.secondMemberId.includes(item.secondMemberId)) throw invalidSelection('creations.secondMemberId');
      if (!allowedAdditions(item.additionalMemberIds, creations.additionalMemberIds)) throw invalidSelection('creations.additionalMemberIds');
      return item;
    },
    attachments: item => {
      const target = attachments?.targets.find(target => target.targetMemoryId === item.targetMemoryId);
      if (!target) throw invalidSelection('attachments.targetMemoryId');
      if (!Array.isArray(item.memberIds) || !item.memberIds.length || !allowedAdditions(item.memberIds, target.memberIds)) {
        throw invalidSelection('attachments.memberIds');
      }
      return item;
    },
  };
}

function relationChecks({ relations }) {
  if (!relations) return {};
  const current = new Set(relations.currentMemoryIds);
  const history = new Set(relations.historicalMemoryIds);
  return { proposals: item => {
    const { fromMemoryId, toMemoryId } = item;
    const fromCurrent = current.has(fromMemoryId), toCurrent = current.has(toMemoryId);
    const cross = (fromCurrent && history.has(toMemoryId)) || (toCurrent && history.has(fromMemoryId));
    if (cross || (relations.includeCurrentPairs && fromCurrent && toCurrent)) return item;
    throw invalidSelection('proposals.fromMemoryId and toMemoryId');
  } };
}

function checkSelectionLists(output, checks, schema) {
  const rejections = new Map();
  if (schema && output !== undefined) {
    const properties = Object.fromEntries(Object.entries(schema.properties).map(([key, list]) => [key, { ...list, items: true }]));
    try { validateWireShape({ ...schema, properties }, output); }
    catch (error) { return { output: undefined, rejections, error }; }
  }
  if (!output || typeof output !== 'object' || Array.isArray(output)) return { output, rejections };
  const checked = { ...output };
  let position = 0;
  for (const [list, check] of Object.entries(checks)) {
    if (!Array.isArray(output[list])) continue;
    checked[list] = output[list].map(item => {
      const index = position++;
      try {
        if (schema) validateWireShape(schema.properties[list].items, item, `${list}[${index}]`);
        return item && typeof item === 'object' && !Array.isArray(item) ? check(item) : item;
      }
      catch (error) {
        if (error.code === 'MEMORY_TASK_SCHEMA_INVALID') {
          error = new OrganizationCandidateError(error.message, error.code);
        }
        if (!(error instanceof OrganizationCandidateError)) throw error;
        rejections.set(index, error);
      }
    });
  }
  return { output: checked, rejections };
}

function restoreSelectionRejections(decoded, rejections) {
  if (!rejections.size || !Array.isArray(decoded?.proposals)) return decoded;
  return { ...decoded, proposals: decoded.proposals.map((proposal, index) => rejections.get(index) || proposal) };
}

function normalizeRelationScopes(output) {
  if (!Array.isArray(output?.proposals)) return output;
  return { ...output, proposals: output.proposals.map(item => item && typeof item === 'object' && !Array.isArray(item) && item.scope == null
    ? { ...item, scope: '' } : item) };
}

export function decodeOrganizationSelections(output, scope, decode, schemaName, modelSchema) {
  // Check short IDs and named slots before reference restoration or flattening.
  if (combinedSchemas.has(schemaName) || sharedSchemas.has(schemaName)) {
    const relationModelSchema = modelSchema?.properties.relations;
    const relationOutput = relationModelSchema ? normalizeRelationScopes(output?.relations) : output?.relations;
    const checked = {
      structure: checkSelectionLists(output?.structure, structureChecks(scope), modelSchema?.properties.structure),
      relations: checkSelectionLists(relationOutput, relationChecks(scope), relationModelSchema),
      ...(modelSchema && { continuity: checkSelectionLists(output?.continuity, { matches: item => item }, modelSchema.properties.continuity) }),
    };
    const decoded = decode({ ...output, ...Object.fromEntries(Object.entries(checked).map(([key, result]) => [key, result.output])) });
    const { structure, relations } = checked;
    if (Object.hasOwn(decoded, 'structure')) decoded.structure = restoreSelectionRejections(decoded.structure, structure.rejections);
    if (Object.hasOwn(decoded, 'relations')) decoded.relations = restoreSelectionRejections(decoded.relations, relations.rejections);
    for (const [key, result] of Object.entries(checked)) {
      if (!result.error) continue;
      if (!decoded.decodeErrors) Object.defineProperty(decoded, 'decodeErrors', { value: {} });
      decoded.decodeErrors[key] = result.error;
    }
    return decoded;
  }
  const checked = checkSelectionLists(output, scope.relations ? relationChecks(scope) : structureChecks(scope));
  return restoreSelectionRejections(decode(checked.output), checked.rejections);
}
