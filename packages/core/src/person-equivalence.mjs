import { entityNameKey, entityNameKeys } from './entity-identity.mjs';
import { KINSHIP_ROLE_ALIASES } from './kinship-roles.mjs';
import { isPersonEntity, personWorldCompatible, personWorldKey } from './person-storage.mjs';
import { normalizePersonText } from './person-text.mjs';

export const GENERIC_PERSON_LABELS = Object.freeze(new Set([
  '人物', '用户', '助手', '身份待确认', '未命名人物', '爸妈', '父母',
  'person', 'user', 'assistant', 'agent', 'unresolved person', 'unnamed person',
].map(entityNameKey)));

const ROLE_PREFIX_PATTERN = /^(?:(?:咱们|[我你他她]家|[我你他她咱])的?|(?:my|your|his|her|their|the|an?)\s+)/u;

export function stripRolePrefix(key) {
  return String(key || '').replace(ROLE_PREFIX_PATTERN, '').trim();
}

const roleDesignations = new Map([...KINSHIP_ROLE_ALIASES].flatMap(([role, labels]) => {
  const code = role.replaceAll(' ', '_');
  return [role, code, ...labels].map(label => [entityNameKey(label), code]);
}));

function roleCodeForLabel(value) {
  const key = entityNameKey(value);
  if (!key) return '';
  return roleDesignations.get(key) || roleDesignations.get(stripRolePrefix(key)) || '';
}

function defaultFindNamedEntityIds(repository, memory, label) {
  if (!label || !repository.personStorageEnabled?.()) return [];
  const rows = repository.database.prepare(`
    SELECT DISTINCT fact.holder_entity_id
    FROM person_fact_index AS fact INDEXED BY person_fact_name
    CROSS JOIN memory_nodes node ON node.id = fact.source_memory_id AND node.agent_id = fact.agent_id
    WHERE fact.agent_id = ? AND fact.fact_kind = 'name'
      AND fact.dimension IN ('name', 'alias', 'counterpart_name')
      AND fact.world_scope = ? AND fact.name_key = ?
      AND node.status = 'active' AND node.valid_to IS NULL AND node.temporal_state IN ('current', 'timeless')
  `).all(memory.agent_id, personWorldKey(memory), label);
  return rows.map(row => row.holder_entity_id);
}

function identifiesPerson(repository, memory, entity, label, findNamedEntityIds) {
  if (!label) return false;
  const factIds = new Set((findNamedEntityIds(label) || []).filter(id => {
    const item = id === entity.id ? entity : repository.getEntity(memory.agent_id, id);
    return item && isPersonEntity(item) && personWorldCompatible(memory, item.metadata?.world || {});
  }));
  if (!entityNameKeys(entity).includes(label) && !factIds.has(entity.id)) return false;
  const matches = new Set(repository.findEntitiesByName({ agentId: memory.agent_id, name: label })
    .filter(item => isPersonEntity(item) && personWorldCompatible(memory, item.metadata?.world || {}))
    .map(item => item.id));
  for (const id of factIds) matches.add(id);
  return matches.size === 1 && matches.has(entity.id);
}

/** Validate endpoint bindings for an already-qualified affirmative observation. */
export function hasSamePersonWitness(repository, memory, draft, counterpart, other, source, roleCheck) {
  const witness = draft.samePerson;
  if (source.id !== witness?.sourceId || !Array.isArray(witness.anchors) || witness.anchors.length !== 2) return false;
  const roleIsUnambiguous = typeof roleCheck === 'function'
    ? (entityId, role) => (roleCheck.length >= 2 ? roleCheck(entityId, role) : roleCheck(role))
    : (roleCheck?.roleIsUnambiguous || (() => false));
  const hasRoleFact = typeof roleCheck === 'object' && roleCheck?.hasRoleFact
    ? roleCheck.hasRoleFact
    : () => false;
  const findNamedEntityIds = typeof roleCheck === 'object' && roleCheck?.findNamedEntityIds
    ? roleCheck.findNamedEntityIds
    : label => defaultFindNamedEntityIds(repository, memory, label);
  let anchors;
  try { anchors = normalizePersonText({ text: source.content, personSpans: witness.anchors }).personSpans; }
  catch { return false; }
  const material = repository.readMemoryPersonText(source.evidence_memory_id, 'content');
  const bindings = material?.text === source.content ? material.personSpans : [];
  return [counterpart, other].every(entity => {
    const anchor = anchors.find(item => item.entity_id === entity.id);
    if (!anchor) return false;
    const overlapping = bindings.filter(item => item.start_utf16 < anchor.end_utf16 && anchor.start_utf16 < item.end_utf16);
    if (overlapping.length) return overlapping.length === 1 && overlapping[0].entity_id === entity.id
      && overlapping[0].start_utf16 === anchor.start_utf16 && overlapping[0].end_utf16 === anchor.end_utf16;
    const label = entityNameKey(source.content.slice(anchor.start_utf16, anchor.end_utf16));
    const role = roleCodeForLabel(label);
    if (role) {
      const hasFact = Boolean(hasRoleFact(entity.id, role));
      const counterpartLabelMatches = entity.id === counterpart.id && roleCodeForLabel(draft.counterpart?.label) === role;
      const entityLabelMatches = entityNameKeys(entity).some(key => roleCodeForLabel(key) === role);
      if (!hasFact && !counterpartLabelMatches && !entityLabelMatches) return false;
      if (!roleIsUnambiguous(entity.id, role)) return false;
      if (!hasFact && entityLabelMatches && !counterpartLabelMatches) {
        const candidateKeys = [...new Set([label, stripRolePrefix(label)].filter(Boolean))];
        const namedMatches = new Set(candidateKeys.flatMap(key =>
          repository.findEntitiesByName({ agentId: memory.agent_id, name: key })
            .filter(item => isPersonEntity(item) && personWorldCompatible(memory, item.metadata?.world || {}))
            .map(item => item.id),
        ));
        if ([...namedMatches].some(id => id !== entity.id)) return false;
      }
      return true;
    }
    const blockedByCounterpartName = draft.relationshipView?.namingType === 'counterpart_name'
      && entity.id === other.id && label === entityNameKey(draft.relationshipView.valueText);
    return !blockedByCounterpartName && identifiesPerson(repository, memory, entity, label, findNamedEntityIds);
  });
}
