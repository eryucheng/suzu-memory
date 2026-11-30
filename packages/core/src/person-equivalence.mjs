import { entityNameKey, entityNameKeys } from './entity-identity.mjs';
import { KINSHIP_ROLE_ALIASES } from './kinship-roles.mjs';
import { isPersonEntity, personWorldCompatible } from './person-storage.mjs';
import { normalizePersonText } from './person-text.mjs';

const possessives = label => [`我${label}`, `我的${label}`, `my ${label}`].map(entityNameKey);
const roleDesignations = new Map([...KINSHIP_ROLE_ALIASES].flatMap(([role, labels]) => {
  const code = role.replaceAll(' ', '_');
  return [role, code, ...labels, ...[role, ...labels].flatMap(possessives)].map(label => [label, code]);
}));

function identifiesPerson(repository, memory, entity, label) {
  if (!entityNameKeys(entity).includes(label)) return false;
  const matches = repository.findEntitiesByName({ agentId: memory.agent_id, name: label })
    .filter(item => isPersonEntity(item) && personWorldCompatible(memory, item.metadata?.world || {}));
  return matches.length === 1 && matches[0].id === entity.id;
}

/** Validate endpoint bindings for an already-qualified affirmative observation. */
export function hasSamePersonWitness(repository, memory, draft, counterpart, other, source, roleIsUnambiguous) {
  const witness = draft.samePerson;
  if (source.id !== witness?.sourceId || !Array.isArray(witness.anchors) || witness.anchors.length !== 2) return false;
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
    const role = roleDesignations.get(label);
    if (role) return entity.id === counterpart.id && roleDesignations.get(entityNameKey(draft.counterpart?.label)) === role
      && roleIsUnambiguous(role);
    return (entity.id !== other.id || label !== entityNameKey(draft.relationshipView.valueText))
      && identifiesPerson(repository, memory, entity, label);
  });
}
