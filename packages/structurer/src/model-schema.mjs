import { isDeepStrictEqual } from 'node:util';
import { OrganizationCandidateError, validateWireShape } from '@suzu-memory/core';
import { relationPairScope } from './relation-candidate-policy.mjs';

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

function legacyStructureSchema(schema, scope) {
  return { ...schema, properties: { ...schema.properties,
    ...(!scope.creations && { creations: { type: 'null' } }),
    ...(!scope.attachments && { attachments: { type: 'null' } }),
  } };
}

function sameIdSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const set = new Set(left);
  return set.size === left.length && right.every(id => set.has(id));
}

function compactOrganizationModelScope(scope, material) {
  const currentIds = (material.memories || []).filter(memory => !memory.continuityOnly).map(memory => memory.id);
  const historicalIds = (material.historicalMaterial?.memories || []).filter(memory => !memory.continuityOnly).map(memory => memory.id);
  const allIds = [...historicalIds, ...currentIds];
  const compacted = {};
  if (Object.hasOwn(scope, 'creations')) {
    const { creations } = scope;
    const isStandard = creations !== null
      && sameIdSet(creations.firstMemberId, currentIds)
      && sameIdSet(creations.secondMemberId, allIds)
      && sameIdSet(creations.additionalMemberIds, allIds);
    if (!isStandard) compacted.creations = creations;
  }
  if (Object.hasOwn(scope, 'attachments')) {
    const containers = material.candidateContainers || [];
    const { attachments } = scope;
    if (attachments === null) {
      if (containers.length) compacted.attachments = null;
    } else if (attachments?.targets) {
      const containerById = new Map(containers.map(container => [container.id, container]));
      let allUnrestricted = attachments.targets.length === containers.length;
      const targets = attachments.targets.map(target => {
        const existingMembers = new Set(containerById.get(target.targetMemoryId)?.memberIds || []);
        const defaultAllAddable = allIds.filter(id => !existingMembers.has(id));
        const defaultCurrentAddable = currentIds.filter(id => !existingMembers.has(id));
        if (sameIdSet(target.memberIds, defaultAllAddable) || sameIdSet(target.memberIds, defaultCurrentAddable)) {
          return { targetMemoryId: target.targetMemoryId };
        }
        allUnrestricted = false;
        return target;
      });
      if (!allUnrestricted) compacted.attachments = { targets };
    }
  }
  if (Object.hasOwn(scope, 'relations')) {
    const { relations } = scope;
    const isStandard = Boolean(relations)
      && sameIdSet(relations.currentMemoryIds, currentIds)
      && sameIdSet(relations.historicalMemoryIds, historicalIds)
      && relations.includeCurrentPairs === (currentIds.length > 1);
    if (!isStandard) compacted.relations = relations;
  }
  return compacted;
}

export function organizationModelContract(schema, schemaName, scope, material) {
  if (schemaName === ORGANIZATION_SCHEMA_NAME && scope && material) {
    return { modelSchema: schema, modelScope: compactOrganizationModelScope(scope, material) };
  }
  const standalone = schemaName === 'memory-structure-proposals-v2';
  const combinedStructure = schemaName === 'memory-consolidation-combined-v2' ? schema.properties.structure : undefined;
  if (!standalone && !combinedStructure) return { modelSchema: schema, modelScope: scope };
  const { creations } = scope;
  const modelScope = creations && isDeepStrictEqual(creations.firstMemberId, creations.secondMemberId)
    && isDeepStrictEqual(creations.firstMemberId, creations.additionalMemberIds)
    ? { ...scope, creations: { memberIds: creations.firstMemberId } } : scope;
  const modelSchema = standalone ? legacyStructureSchema(schema, scope)
    : { ...schema, properties: { ...schema.properties, structure: legacyStructureSchema(combinedStructure, scope) } };
  return { modelSchema, modelScope };
}

function allowedAdditions(ids, allowed) {
  return ids == null || (Array.isArray(ids) && ids.every(id => (allowed instanceof Set ? allowed.has(id) : allowed.includes(id))));
}

function invalidSelection(field) {
  return new OrganizationCandidateError(`Organization model selection is outside selectionScope at ${field}.`,
    'MEMORY_ORGANIZATION_INVALID_SELECTION');
}

function structureChecks({ creations, attachments }) {
  const firstAllowed = creations ? new Set(creations.firstMemberId || []) : null;
  const secondAllowed = creations ? new Set(creations.secondMemberId || []) : null;
  const allAllowed = creations
    ? new Set(creations.additionalMemberIds ?? [...firstAllowed, ...secondAllowed])
    : null;
  const requiresSecondGroup = Boolean(
    creations && firstAllowed.size > 0
    && [...firstAllowed].some(id => !secondAllowed.has(id)),
  );
  return {
    creations: item => {
      if (!creations) throw invalidSelection('creations');
      if (typeof item.firstMemberId !== 'string' || !item.firstMemberId || !allAllowed.has(item.firstMemberId)) {
        throw invalidSelection('creations.firstMemberId');
      }
      if (typeof item.secondMemberId !== 'string' || !item.secondMemberId
        || !allAllowed.has(item.secondMemberId) || item.secondMemberId === item.firstMemberId) {
        throw invalidSelection('creations.secondMemberId');
      }
      if (!allowedAdditions(item.additionalMemberIds, allAllowed)) {
        throw invalidSelection('creations.additionalMemberIds');
      }
      const members = [item.firstMemberId, item.secondMemberId, ...(item.additionalMemberIds || [])];
      if (!members.some(id => firstAllowed.has(id))) throw invalidSelection('creations.firstMemberId');
      if (requiresSecondGroup && !members.some(id => secondAllowed.has(id))) {
        throw invalidSelection('creations.secondMemberId');
      }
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

function checkSelectionLists(output, checks, schema, { rejectItem } = {}) {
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
        return rejectItem ? rejectItem(item, error) : undefined;
      }
    });
  }
  return { output: checked, rejections };
}

function continuityWireRejection(item, error) {
  if (!item || typeof item !== 'object' || Array.isArray(item)
    || typeof item.memoryId !== 'string' || !item.memoryId.trim()) return undefined;
  return {
    memoryId: item.memoryId.trim(),
    resolution: typeof item.resolution === 'string' ? item.resolution : '',
    candidateId: typeof item.candidateId === 'string' ? item.candidateId : '',
    relation: typeof item.relation === 'string' ? item.relation : '',
    ...(typeof item.rationale === 'string' ? { rationale: item.rationale } : {}),
    ...(typeof item.newQuote === 'string' ? { newQuote: item.newQuote } : {}),
    ...(typeof item.oldQuote === 'string' ? { oldQuote: item.oldQuote } : {}),
    wireRejection: { code: error.code || 'MEMORY_TASK_SCHEMA_INVALID', message: error.message },
  };
}

function restoreSelectionRejections(decoded, rejections) {
  if (!rejections.size || !Array.isArray(decoded?.proposals)) return decoded;
  return { ...decoded, proposals: decoded.proposals.map((proposal, index) => rejections.get(index) || proposal) };
}

function normalizeStructureLists(output) {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return output;
  if (!Array.isArray(output.creations) && !Array.isArray(output.attachments)) return output;
  return {
    ...output,
    ...(output.creations == null ? { creations: [] } : {}),
    ...(output.attachments == null ? { attachments: [] } : {}),
  };
}

function normalizeRelationScopes(output) {
  if (!Array.isArray(output?.proposals)) return output;
  return { ...output, proposals: output.proposals.map(item => item && typeof item === 'object' && !Array.isArray(item) && item.scope == null
    ? { ...item, scope: '' } : item) };
}

export function decodeOrganizationSelections(output, scope, decode, schemaName, modelSchema) {
  // Check short IDs and named slots before reference restoration or flattening.
  if (combinedSchemas.has(schemaName) || sharedSchemas.has(schemaName)) {
    const structureModelSchema = modelSchema?.properties.structure;
    const structureOutput = structureModelSchema ? normalizeStructureLists(output?.structure) : output?.structure;
    const relationModelSchema = modelSchema?.properties.relations;
    const relationOutput = relationModelSchema ? normalizeRelationScopes(output?.relations) : output?.relations;
    const checked = {
      structure: checkSelectionLists(structureOutput, structureChecks(scope), structureModelSchema),
      relations: checkSelectionLists(relationOutput, relationChecks(scope), relationModelSchema),
      ...(modelSchema && { continuity: checkSelectionLists(output?.continuity, { matches: item => item }, modelSchema.properties.continuity, { rejectItem: continuityWireRejection }) }),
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
