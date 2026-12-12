import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { entityNameKey } from './entity-identity.mjs';
import { memoryWorldScope, memoryWorldsCompatible, REAL_WORLD_COMPATIBLE_FRAMES } from './ontology.mjs';
import { normalizePersonText, renderPersonText } from './person-text.mjs';

export const PERSON_TEXT_FIELDS = ['title', 'content'];
export const PERSON_FACT_AFFIRMATION_KEY = 'person-fact-affirmation-v2';
export const REPORTED_COUNTERPART_INDEX = 'memory_nodes_reported_counterpart';
export const CREATE_REPORTED_COUNTERPART_INDEX = `CREATE INDEX ${REPORTED_COUNTERPART_INDEX}
  ON memory_nodes(agent_id, json_extract(metadata_json,'$.reportedStateDraft.counterpart.role'),
    json_extract(metadata_json,'$.reportedStateDraft.counterpart.key'))
  WHERE representation_layer='reported' AND state_family='relationship'`;
export const isPersonEntity = entity => ['person', 'agent'].includes(entity?.kind);
export const personWorldCompatible = (left, right) => memoryWorldsCompatible(left, right, { allowRealSpaces: true });

export function actorEntityId(agentId, role, key, world) {
  const identity = [agentId, role, key];
  if (world && !personWorldCompatible(world, {})) identity.push(personWorldKey(world));
  const digest = createHash('sha256').update(identity.join('\u001f')).digest('hex').slice(0, 24);
  return 'actor-entity-' + digest;
}

export function unresolvedPersonEntityId(agentId, kind, name, world) {
  const digest = createHash('sha256')
    .update(JSON.stringify([agentId, 'unresolved', kind, entityNameKey(name), personWorldKey(world)]))
    .digest('hex')
    .slice(0, 24);
  return 'entity-' + digest;
}

export function personFactSourceVersion(source) {
  return createHash('sha256').update(JSON.stringify([source.id, source.content_hash, source.occurred_at,
    source.known_at, source.speaker, memoryWorldScope(source)])).digest('hex');
}

export function observedPersonSourceVersion(observation, sourceId) {
  const versions = observation?.payload?.personSourceVersions;
  return Array.isArray(versions) ? versions.find(item => item?.sourceId === sourceId)?.version : undefined;
}

export function personWorldKey(value) {
  const { reality, worldId, worldFrame } = memoryWorldScope(value);
  return JSON.stringify(reality === 'real' && REAL_WORLD_COMPATIBLE_FRAMES.includes(worldFrame)
    ? ['real'] : [reality, worldId, worldFrame]);
}

export function personEntity(repository, agentId, entityId, world) {
  const entity = entityId && repository.getEntity(agentId, entityId);
  return isPersonEntity(entity) && (!world || personWorldCompatible(world, entity.metadata?.world || {})) ? entity : null;
}

export function worldActorIdentity(entity) {
  const { actorRole, actorKey, world } = entity.metadata || {};
  if (actorRole && actorKey && world && !personWorldCompatible(world, {})
    && entity.id === actorEntityId(entity.agent_id, actorRole, actorKey, world)) return { role: actorRole, key: actorKey };
  return null;
}

export function worldActorEntity(repository, agentId, role, key, world) {
  return world && !personWorldCompatible(world, {})
    ? personEntity(repository, agentId, actorEntityId(agentId, role, key, world), world) : null;
}

export function boundActorEntity(repository, agentId, role, key, world) {
  if (!role || !key) return null;
  const scoped = worldActorEntity(repository, agentId, role, key, world);
  if (scoped) return scoped;
  const id = repository.getActorEntityBinding({ agentId, actorRole: role, actorKey: key })?.entity_id;
  return personEntity(repository, agentId, id || (role === 'other' && key.startsWith('entity:') ? key.slice(7) : ''), world);
}

export function hasPersonStorage(database) {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_person_spans'").get());
}

export function readMemoryPersonSpans(database, memoryId) {
  const fields = { title: [], content: [] };
  for (const { field, ...span } of database.prepare(`SELECT field, start_utf16, end_utf16, entity_id
    FROM memory_person_spans WHERE memory_id=? ORDER BY field, start_utf16`).all(memoryId)) fields[field].push(span);
  return fields;
}

export function writeMemoryPersonSpans(repository, memory, values) {
  let changed = false;
  const previous = repository.listMemoryPersonSpans(memory.id);
  for (const field of PERSON_TEXT_FIELDS) {
    if (!Object.hasOwn(values, field)) continue;
    const { personSpans } = normalizePersonText({ text: memory[field], personSpans: values[field] });
    for (const { entity_id: id } of personSpans) {
      if (!personEntity(repository, memory.agent_id, id, memory)) {
        throw new RangeError('Person span requires a person in the memory’s Agent and world: ' + id);
      }
    }
    if (isDeepStrictEqual(personSpans, previous[field])) continue;
    repository.database.prepare('DELETE FROM memory_person_spans WHERE memory_id=? AND field=?').run(memory.id, field);
    const insert = repository.database.prepare(`INSERT INTO memory_person_spans
      (memory_id, agent_id, field, start_utf16, end_utf16, entity_id) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const { start_utf16: start, end_utf16: end, entity_id: entity } of personSpans) {
      insert.run(memory.id, memory.agent_id, field, start, end, entity);
    }
    changed = true;
  }
  return changed;
}

/** A supplied field replaces its references. Omitted fields keep their version. */
export function memoryTextFields(input, { trimContent = false } = {}) {
  return Object.fromEntries(PERSON_TEXT_FIELDS.filter(field => Object.hasOwn(input, field)).map(field => {
    const value = input[field];
    const trim = field === 'title' || trimContent;
    if (value && typeof value === 'object' && (Object.hasOwn(value, 'text') || Object.hasOwn(value, 'personSpans'))) {
      const text = normalizePersonText(value);
      if (trim && text.text.trim() !== text.text) throw new RangeError('Normalize a typed memory field before assigning person spans.');
      return [field, text];
    }
    const text = String(value ?? '');
    return [field, normalizePersonText(trim ? text.trim() : text)];
  }));
}

export function storedPersonText(text, personSpans) {
  return personSpans?.length ? { text, personSpans } : text;
}

export const isNamedParticipantRole = role => role === 'user' || role === 'agent';

function indexedParticipantLookup(repository, agentId) {
  const people = new Map();
  return (id, memory) => {
    if (!people.has(id)) {
      const entity = personEntity(repository, agentId, id);
      const actor = entity && worldActorIdentity(entity);
      const labels = !entity ? [] : actor ? [isNamedParticipantRole(actor.role) && entity.canonical_name]
        : repository.listActorEntityBindings(agentId, { entityId: id })
          .filter(binding => isNamedParticipantRole(binding.actor_role)).map(binding => binding.display_name);
      const names = new Set(labels.filter(Boolean));
      people.set(id, names.size === 1 ? { name: names.values().next().value, world: entity.metadata?.world || {} } : null);
    }
    const person = people.get(id);
    return person && personWorldCompatible(memory, person.world) ? person.name : '';
  };
}

function renderIndexedParticipantText(memory, spans, nameFor) {
  if (!spans?.title.length && !spans?.content.length) return null;
  const names = new Map([...new Set([...spans.title, ...spans.content].map(span => span.entity_id))]
    .map(id => [id, nameFor(id, memory)]).filter(([, name]) => name));
  if (!names.size) return null;
  const projection = Object.fromEntries(PERSON_TEXT_FIELDS.map(field => [field,
    renderPersonText(storedPersonText(memory[field], spans[field]), id => names.get(id))]));
  return PERSON_TEXT_FIELDS.some(field => projection[field] !== memory[field]) ? projection : null;
}

/** Search documents can use names supplied by the host independent of conversation evidence. */
export function projectIndexedParticipantText(repository, memory) {
  if (memory.kind === 'utterance') return null;
  return renderIndexedParticipantText(memory, repository.listMemoryPersonSpans?.(memory.id),
    indexedParticipantLookup(repository, memory.agent_id));
}

export function projectIndexedParticipantTexts(repository, agentId, memories, projections) {
  const candidates = new Map(memories.filter(memory => memory.kind !== 'utterance' && !projections.has(memory.id))
    .map(memory => [memory.id, memory]));
  if (!candidates.size || !repository.personStorageEnabled()) return;
  for (const id of candidates.keys()) projections.set(id, null);
  const rows = repository.database.prepare(`SELECT memory_id, field, start_utf16, end_utf16, entity_id
    FROM json_each(?) requested CROSS JOIN memory_person_spans span ON span.memory_id=requested.value`)
    .all(JSON.stringify([...candidates.keys()]));
  const nameFor = indexedParticipantLookup(repository, agentId);
  for (const [id, spans] of Map.groupBy(rows, row => row.memory_id)) {
    const fields = { title: [], content: [] };
    for (const { field, start_utf16, end_utf16, entity_id } of spans) fields[field].push({ start_utf16, end_utf16, entity_id });
    for (const field of PERSON_TEXT_FIELDS) fields[field].sort((a, b) => a.start_utf16 - b.start_utf16);
    const projection = renderIndexedParticipantText(candidates.get(id), fields, nameFor);
    if (projection) projections.set(id, projection);
  }
}
