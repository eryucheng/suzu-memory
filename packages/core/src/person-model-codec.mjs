import { createPersonTextAccessor, decodePersonText, encodePersonText, isPersonReference, joinPersonText,
  normalizePersonText, personTextEntityIds, personTextWireView, renderPersonText } from './person-text.mjs';
import { entityNameKey } from './entity-identity.mjs';
import { eventSourceOf, isEventSourceActorTemporary, isEventSourceSenderTemporary } from './event-source-contract.mjs';
import { executionEventSourceView } from './event-source-execution.mjs';
import { boundActorEntity, personEntity, personWorldKey, personWorldCompatible } from './person-storage.mjs';
import { createPersonFactView, visiblePersonRoleLabels } from './person-view.mjs';

function mapFields(value, entityFields, textFields, entity, text, key = '') {
  if (textFields.has(key)) return text(value);
  if (Array.isArray(value)) return value.map(item => mapFields(item, entityFields, textFields, entity, text, key));
  if (entityFields.has(key)) return value == null || value === '' ? value : entity(value);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([field, item]) =>
    [field, mapFields(item, entityFields, textFields, entity, text, field)]));
  return value;
}

function intersectSourceViews(requestView, groupView) {
  if (!requestView || !groupView || requestView === groupView) return requestView || groupView;
  const intersect = (left, right) => new Set([...(left || [])].filter(id => right?.has(id)));
  return { sourceIds: intersect(requestView.sourceIds, groupView.sourceIds),
    observationIds: intersect(requestView.observationIds, groupView.observationIds),
    allows: memory => requestView.allows(memory) && groupView.allows(memory) };
}

const ENGLISH_PERSON_ROLES = new Map([['助手', 'Agent'], ['用户', 'User'], ['人物', 'Person']]);
export const personModelRoleLabel = (role, language) => language === 'en' ? ENGLISH_PERSON_ROLES.get(role) ?? role : role;

function commonTables(groups, genericRole) {
  const [first, ...others] = groups;
  if (!first) return { people: {}, relationships: [] };
  const people = Object.fromEntries(Object.entries(first.people).flatMap(([reference, fields]) => {
    if (!others.every(group => group.people[reference])) return [];
    const shared = fields.slice(1).filter(field => others.every(group => group.people[reference].slice(1).includes(field)));
    const role = others.every(group => group.people[reference][0] === fields[0]) ? fields[0] : genericRole;
    return [[reference, [role, ...shared]]];
  }));
  const relationshipKeys = others.map(group => new Set(group.relationships.map(row => JSON.stringify(row))));
  return { people, relationships: first.relationships.filter(row => relationshipKeys.every(keys => keys.has(JSON.stringify(row)))) };
}

/** Reference IDs are request-wide. Group tables hold scoped facts and the top-level table exposes only shared material. */
export function createPersonModelCodec({ repository, agentId, entityIds = [], texts = [], groups, world, at,
  sourceView = repository && executionEventSourceView(repository, agentId), references = new Map(), unboundPeople = new Map(),
  speakerEntityId, includeObservedNames = false, language = 'zh' }) {
  const english = language === 'en';
  const byId = new Map(references), byReference = new Map([...byId].map(([id, ref]) => [ref, id])), codecs = new Map();
  const material = groups ?? [{ id: '', entityIds, texts, world }];
  for (const group of material) {
    if (codecs.has(group.id)) throw new RangeError('Duplicate person model group: ' + group.id);
    const ids = new Set([...(group.entityIds || []), ...(group.texts || []).flatMap(personTextEntityIds)]);
    let groupWorld = group.world || world;
    for (const id of ids) {
      const entity = repository && personEntity(repository, agentId, id, groupWorld) || unboundPeople.get(id);
      if (entity && groupWorld && !personWorldCompatible(groupWorld, entity.metadata?.world || {})) {
        throw new RangeError('Person model entity is outside the request world: ' + id);
      }
      if (!entity) throw new RangeError('Person model entity is outside the request Agent or world: ' + id);
      groupWorld ||= entity.metadata?.world || {};
      if (!byId.has(id)) {
        const reference = 'P' + (byId.size + 1);
        byId.set(id, reference);
        byReference.set(reference, id);
      }
    }
    const lookup = () => {
      const view = repository ? createPersonFactView(repository, agentId, ids,
        { world: groupWorld, sourceView: intersectSourceViews(sourceView, group.sourceView), at: group.at ?? at,
          includeObservedNames })
        : { people: new Map(), facts: [] };
      for (const id of ids) if (!view.people.has(id) && unboundPeople.has(id)) {
        const entry = unboundPeople.get(id);
        view.people.set(id, { representative: id, aliases: [], role: entry.role, name: entry.name });
      }
      return view;
    };
    const describe = ({ people: viewsById, facts }, displayLabels) => {
      const people = {}, relationships = [], evidence = [], relationshipEvidence = [];
      const primary = new Map();
      const roles = visiblePersonRoleLabels({ people: viewsById, facts }, speakerEntityId, language);
      const allowedPeople = [...ids].filter(id => viewsById.has(id));
      const nameKey = id => {
        const person = viewsById.get(id);
        return entityNameKey(person.name || person.observedName);
      };
      const byName = Map.groupBy(allowedPeople.filter(nameKey), nameKey);
      for (const id of allowedPeople) {
        const person = viewsById.get(id), reference = byId.get(id);
        const collisions = byName.get(nameKey(id)) || [];
        const duplicateName = collisions.some(other => viewsById.get(other).representative !== person.representative);
        const label = person.name || roles.get(person.representative) || person.observedName;
        const role = personModelRoleLabel(person.role, language);
        displayLabels?.set(reference, label || role);
        people[reference] = [role, ...(label ? [label] : []), ...person.aliases.filter(alias => alias !== label),
          ...(duplicateName ? [english ? 'Shared name' : '同名人物'] : []),
          ...(person.ambiguous ? [english ? 'Ambiguous identity' : '身份待区分'] : [])];
        if (primary.has(person.representative)) relationships.push([reference, 'same_person', primary.get(person.representative)]);
        else primary.set(person.representative, reference);
      }
      const relationshipKeys = new Set(relationships.map(row => JSON.stringify(row)));
      for (const fact of facts) {
        const left = viewsById.get(fact.holder_entity_id), right = viewsById.get(fact.counterpart_entity_id);
        const first = left && primary.get(left.representative), second = right && primary.get(right.representative);
        if (!first && !second) continue;
        if (fact.fact_kind === 'relationship') {
          if (!first || !second || first === second) continue;
          const label = fact.role_code || fact.dimension;
          const relation = [first, label, second, ...(fact.direction === 'holder_to_counterpart' && fact.polarity === 'affirmed'
            ? [] : [fact.direction, fact.polarity])];
          const key = JSON.stringify(relation);
          if (!relationshipKeys.has(key)) {
            relationshipKeys.add(key);
            relationships.push(relation);
          }
          relationshipEvidence.push([fact.source_memory_id, fact.fact_key, fact.evidence_version]);
        }
        evidence.push([fact.source_memory_id, fact.fact_key, fact.evidence_version]);
      }
      return { people, relationships, evidence, relationshipEvidence };
    };
    const displayLabels = new Map();
    const table = describe(lookup(), displayLabels);
    const signature = JSON.stringify(table);
    const encodeEntity = id => {
      if (!ids.has(id)) throw new RangeError('Person entity is outside the model group: ' + id);
      return byId.get(id);
    };
    const decodeEntity = reference => {
      const id = isPersonReference(reference) && byReference.get(reference);
      if (!ids.has(id)) throw new RangeError('Unassigned person reference in model group: ' + reference);
      return id;
    };
    const encodeText = value => encodePersonText(value, encodeEntity);
    const decodeText = value => decodePersonText(value, decodeEntity, id => table.people[byId.get(id)][0]);
    codecs.set(group.id, { ...table, encodeEntity, decodeEntity, encodeText, decodeText,
      renderEvidence: value => renderPersonText(value, id => displayLabels.get(encodeEntity(id))),
      wireView: value => personTextWireView(value, encodeEntity),
      renderText(value) {
        const { people } = lookup();
        return renderPersonText(value, id => people.get(id)?.name || people.get(id)?.role);
      },
      encodeFields: (value, { entityFields = [], textFields = [] }) =>
        mapFields(value, new Set(entityFields), new Set(textFields), encodeEntity, encodeText),
      decodeFields: (value, { entityFields = [], textFields = [] }) =>
        mapFields(value, new Set(entityFields), new Set(textFields), decodeEntity, decodeText),
      isCurrent({ displayNames = true } = {}) {
        sourceView?.assertCurrent?.();
        if (group.sourceView !== sourceView) group.sourceView?.assertCurrent?.();
        const current = describe(lookup());
        if (displayNames) return signature === JSON.stringify(current);
        return JSON.stringify([Object.keys(table.people), table.relationships, table.relationshipEvidence])
          === JSON.stringify([Object.keys(current.people), current.relationships, current.relationshipEvidence]);
      },
    });
  }
  const forGroup = id => {
    const codec = codecs.get(id);
    if (!codec) throw new RangeError('Unknown person model group: ' + id);
    return codec;
  };
  return { ...(groups ? commonTables([...codecs.values()], english ? 'Person' : '人物') : forGroup('')), forGroup, references: byId };
}

export const personModelTable = ({ people, relationships }) => ({ people, relationships });

export function mergePersonModelTables(codecs) {
  return { people: Object.assign({}, ...codecs.map(codec => codec.people)),
    relationships: [...new Map(codecs.flatMap(codec => codec.relationships).map(row => [JSON.stringify(row), row])).values()] };
}

export const PERSON_MODEL_TEXT_INSTRUCTION = '正文中的已知人物用 people 中的编号写成 ⟦P1⟧，人物字段填写 P1。relationships 的顺序为持有人、关系、对端。字面围栏和反斜线前加反斜线。引述原话时保留证据中的字面文字。';
export const personModelTextInstruction = language => language === 'en'
  ? 'Refer to people from the people table as ⟦P1⟧ in prose and P1 in structured person fields. Relationships list the holder, relation, and counterpart. Escape literal brackets and backslashes with a backslash. Preserve the wording of direct quotations.'
  : PERSON_MODEL_TEXT_INSTRUCTION;

export function memoryPersonText(repository, row, field) {
  const value = row[field];
  if (typeof value !== 'string') return normalizePersonText(value);
  const stored = row.id && repository.readMemoryPersonText(row.id, field);
  if (!stored?.personSpans.length) return normalizePersonText(value);
  if (value === stored.text) return stored;
  const prefix = value.endsWith('…') ? value.slice(0, -1) : value;
  if (stored.text.startsWith(prefix)) {
    const part = createPersonTextAccessor(stored).page(0, prefix.length);
    return joinPersonText([part, value.endsWith('…') ? '…' : '']);
  }
  return normalizePersonText(value);
}

/** The same record material supplies request tables, output scopes and manual quote coordinates. */
export function createMemoryPersonModel(repository, agentId, rows, {
  sourceView, at, sourceRows = [], language, leadingMemoryCount, leadingSourceIds,
} = {}) {
  const records = new Map(rows.map(row => {
    const world = row.reality === undefined && row.id ? repository.getMemory(row.id) || row : row;
    const texts = Object.fromEntries(['title', 'content'].filter(field => row[field] != null)
      .map(field => [field, memoryPersonText(repository, row, field)]));
    const rowEventSource = eventSourceOf(row) || eventSourceOf(world);
    const actor = (role, key) => {
      if (isEventSourceActorTemporary(rowEventSource, role, key)) return undefined;
      return boundActorEntity(repository, agentId, role, key, world)?.id;
    };
    const subject = actor(row.subjectRole ?? row.subject_role, row.subjectKey ?? row.subject_key);
    const actors = (row.actorRoles || []).map(item => actor(item.actorRole ?? item.actor_role, item.actorKey ?? item.actor_key));
    const entityIds = [subject, ...actors].filter(Boolean);
    return [row.id, { row, world, texts, subject, actors, entityIds }];
  }));
  const sources = new Map(sourceRows.flatMap(row => {
    const source = repository.getSource(row.id);
    const sourceEvent = eventSourceOf(source) || eventSourceOf(row);
    const actor = source?.metadata?.speakerIdentity;
    if (!actor || isEventSourceSenderTemporary(sourceEvent)
      || isEventSourceActorTemporary(sourceEvent, actor.actorRole, actor.actorKey)) return [];
    const person = boundActorEntity(repository, agentId, actor.actorRole, actor.actorKey, source);
    return person ? [[row.id, { world: person.metadata?.world || {}, entityIds: [person.id], texts: {} }]] : [];
  }));
  let orderedItems;
  if (leadingMemoryCount != null || leadingSourceIds) {
    const allRecords = [...records.values()];
    const split = leadingMemoryCount != null ? Math.max(0, Math.min(allRecords.length, leadingMemoryCount)) : allRecords.length;
    const leadingRecords = allRecords.slice(0, split);
    const trailingRecords = allRecords.slice(split);
    const leadingSources = [];
    const trailingSources = [];
    for (const [id, entry] of sources) {
      if (leadingSourceIds?.has(id)) leadingSources.push(entry);
      else trailingSources.push(entry);
    }
    orderedItems = [...leadingRecords, ...leadingSources, ...trailingRecords, ...trailingSources];
  } else {
    orderedItems = [...records.values(), ...sources.values()];
  }
  const worlds = Map.groupBy(orderedItems, record => personWorldKey(record.world));
  const group = (id, items) => ({
    id,
    world: items[0]?.world,
    entityIds: items.flatMap(item => [
      ...item.entityIds,
      ...Object.values(item.texts).flatMap(personTextEntityIds),
    ]),
    texts: items.flatMap(item => Object.values(item.texts)),
  });
  const model = createPersonModelCodec({ repository, agentId, sourceView, at, language,
    groups: [...worlds].map(([id, items]) => group(id, items)) });
  const scopes = [...worlds.keys()].map(id => model.forGroup(id));
  const codecFor = record => model.forGroup(personWorldKey(record.world));
  return { ...mergePersonModelTables(scopes),
    row(id) {
      const record = records.get(id);
      if (!record) return undefined;
      const codec = codecFor(record);
      const { subjectKey, subject_key, ...row } = record.row;
      return { ...row, ...Object.fromEntries(Object.entries(record.texts).map(([field, value]) => [field, codec.encodeText(value)])),
        ...(record.subject ? { subject: codec.encodeEntity(record.subject) } : { ...(subjectKey && { subjectKey }), ...(subject_key && { subject_key }) }),
        ...(row.actorRoles && { actorRoles: row.actorRoles.map((item, index) => record.actors[index]
          ? { role: item.role, person: codec.encodeEntity(record.actors[index]) } : item) }) };
    },
    source(row) {
      const person = sources.get(row.id);
      if (!person) return row;
      return { ...row, speaker: codecFor(person).encodeEntity(person.entityIds[0]) };
    },
    scope(ids, scopeLanguage = language) {
      const items = [...new Set(ids)].map(id => records.get(id)).filter(Boolean);
      const sourceIds = new Set(items.flatMap(({ row }) => [...(row.sourceIds || []), ...(row.sources || []).map(source => source.id)]));
      for (const id of sourceIds) {
        const source = sources.get(id);
        if (source && personWorldCompatible(items[0].world, source.world)) items.push(source);
      }
      const scope = group('', items);
      return createPersonModelCodec({ repository, agentId, sourceView, at, language: scopeLanguage, ...scope, references: model.references });
    },
    wireView(id, field) {
      const record = records.get(id);
      return record && codecFor(record).wireView(record.texts[field]);
    },
    isCurrent: options => scopes.every(scope => scope.isCurrent(options)),
  };
}
