import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { memoryWorldScope, memoryWorldsCompatible, REAL_WORLD_COMPATIBLE_FRAMES } from './ontology.mjs';
import { normalizePersonText } from './person-text.mjs';

export const PERSON_TEXT_FIELDS = ['title', 'content'];
export const PERSON_FACT_AFFIRMATION_KEY = 'person-fact-affirmation-v2';
export const REPORTED_COUNTERPART_INDEX = 'memory_nodes_reported_counterpart';
export const CREATE_REPORTED_COUNTERPART_INDEX = `CREATE INDEX ${REPORTED_COUNTERPART_INDEX}
  ON memory_nodes(agent_id, json_extract(metadata_json,'$.reportedStateDraft.counterpart.role'),
    json_extract(metadata_json,'$.reportedStateDraft.counterpart.key'))
  WHERE representation_layer='reported' AND state_family='relationship'`;
export const isPersonEntity = entity => ['person', 'agent'].includes(entity?.kind);
export const personWorldCompatible = (left, right) => memoryWorldsCompatible(left, right, { allowRealSpaces: true });

export function actorEntityId(agentId, role, key) {
  const digest = createHash('sha256').update([agentId, role, key].join('\u001f')).digest('hex').slice(0, 24);
  return 'actor-entity-' + digest;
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
