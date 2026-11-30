import { createHash } from 'node:crypto';
import { actorEntityId, createPersonModelCodec, createPersonFactView, listPersonFacts, personEntity, personWorldKey,
  boundActorEntity, entityLabelKey, entityLabelMatches, entityNameKey, extractedMemoryWorld, memoryWorldScope,
  KINSHIP_ROLE_ALIASES, personNameTerms, mergePersonModelTables, normalizePersonText, decodePersonText, encodePersonText } from '@suzu-memory/core';
import { resolveExtractionSpeaker } from './participant-identity.mjs';
import { extractionRelationshipComparison, readExtractionRelationships } from './relationship-judgment.mjs';

const real = { reality: 'real' };
const roles = { agent: '助手', user: '用户', other: '人物' };
function addNamedPerson(names, name, id) {
  const label = entityLabelKey(name);
  if (!names.has(label)) names.set(label, new Set());
  names.get(label).add(id);
}

function messagePeople(repository, agentId, message, holder) {
  const text = String(message.text || ''), world = memoryWorldScope(message);
  const facts = listPersonFacts(repository, agentId, { names: personNameTerms(text), world });
  const byName = Map.groupBy(facts, fact => fact.name_key);
  const mentions = new Map(), names = new Map(), nameEvidence = new Set();
  const add = (id, label, groundedRole = false) => {
    for (const { start, end } of entityLabelMatches(text, label)) {
      const key = `${start}:${end}`;
      const match = mentions.get(key) || { start, end, ids: new Set(), groundedRole };
      match.ids.add(id);
      match.groundedRole ||= groundedRole;
      mentions.set(key, match);
    }
  };
  for (const candidates of byName.values()) {
    const ids = [...new Set(candidates.map(fact => fact.holder_entity_id))];
    const { people } = createPersonFactView(repository, agentId, ids, { world });
    const seen = new Set();
    for (const fact of candidates) {
      const id = fact.holder_entity_id;
      const representative = people.get(id)?.representative || id;
      if (seen.has(representative)) continue;
      if (!entityLabelMatches(text, fact.name_text).next().done) {
        seen.add(representative);
        addNamedPerson(names, fact.name_text, id);
        add(id, fact.name_text);
        nameEvidence.add(fact.source_memory_id);
      }
    }
  }
  if (holder) {
    const facts = listPersonFacts(repository, agentId, { holderEntityId: holder, world, dimension: 'role' })
      .filter(fact => fact.direction === 'holder_to_counterpart' && fact.polarity === 'affirmed');
    for (const [code, group] of Map.groupBy(facts, fact => fact.role_code)) {
      const ids = [...new Set(group.map(fact => fact.counterpart_entity_id))];
      if (ids.length !== 1) continue;
      for (const label of KINSHIP_ROLE_ALIASES.get(code.replaceAll('_', ' ')) || []) {
        for (const owner of ['我', '我的', '我家', 'my ']) add(ids[0], owner + label, true);
      }
    }
  }
  return { names, nameEvidence, matches: [...mentions.values()].flatMap(({ start, end, ids, groundedRole }) =>
    [...ids].map(entityId => ({ start, end, entityId, groundedRole: groundedRole && ids.size === 1 }))) };
}

export function createExtractionPersonModel(repository, agentId, messages, participants, readEntityHints) {
  const unboundPeople = new Map(), actors = new Map(), mentions = new Map(), worlds = new Map();
  const hintsByMessage = new Map(), observedNames = new Map(), hintMemoryIds = new Set(), namesByMessage = new Map();
  const include = (world, id) => {
    const key = personWorldKey(world);
    if (!worlds.has(key)) worlds.set(key, { id: key, world, entityIds: new Set() });
    worlds.get(key).entityIds.add(id);
  };
  for (const person of participants) {
    const bound = repository && boundActorEntity(repository, agentId, person.actorRole, person.actorKey, real);
    const id = bound?.id || actorEntityId(agentId, person.actorRole, person.actorKey);
    actors.set(id, person);
    if (!bound) unboundPeople.set(id, { name: person.name, role: roles[person.actorRole] });
    include(real, id);
  }
  for (const message of messages) if (repository) {
    const speaker = resolveExtractionSpeaker(message, participants);
    const holder = speaker && [...actors].find(([, person]) => person === speaker)?.[0];
    const world = memoryWorldScope(message);
    const { matches, names, nameEvidence } = messagePeople(repository, agentId, message, holder);
    for (const match of matches) include(world, match.entityId);
    for (const id of nameEvidence) hintMemoryIds.add(id);
    const hints = readEntityHints?.([message], participants, names) || [];
    hintsByMessage.set(message, hints);
    for (const { name, people } of hints) for (const { entityId, world: described, memoryIds } of people || []) {
      if (personWorldKey(world) !== personWorldKey(described) && world.worldId !== described.worldId) continue;
      include(described, entityId);
      matches.push({ entityId });
      addNamedPerson(names, name, entityId);
      if (!observedNames.has(entityId)) observedNames.set(entityId, new Set());
      observedNames.get(entityId).add(name);
      for (const id of memoryIds) hintMemoryIds.add(id);
    }
    mentions.set(message, matches);
    namesByMessage.set(message, names);
  }
  const model = createPersonModelCodec({ repository, agentId, groups: [...worlds.values()], unboundPeople });
  const scope = (candidate, evidence) => {
    const world = extractedMemoryWorld(candidate, evidence[0]);
    const key = personWorldKey(world);
    const allowed = worlds.get(key)?.entityIds || [];
    const windowIds = new Set(evidence.map(message => message.archiveWindowId || ''));
    const inWindow = new Set(messages.filter(message => windowIds.has(message.archiveWindowId || '')).flatMap(message =>
      (mentions.get(message) || []).map(item => item.entityId)));
    const entityIds = [...allowed].filter(id => actors.has(id) || inWindow.has(id));
    return createPersonModelCodec({ repository, agentId, world, entityIds, unboundPeople, references: model.references });
  };
  const byRef = new Map([...model.references].map(([id, ref]) => [ref, id]));
  let comparisonsByWindow;
  const emptyComparisons = new Map();
  const relationshipComparisons = (windowId = '') => {
    if (comparisonsByWindow) return comparisonsByWindow.get(windowId) || emptyComparisons;
    comparisonsByWindow = new Map();
    for (const [world, records] of Map.groupBy(messages, personWorldKey)) {
      if (!worlds.has(world)) continue;
      const windows = new Set(), windowsByPerson = new Map();
      for (const message of records) {
        const id = message.archiveWindowId || '';
        windows.add(id);
        for (const { entityId } of mentions.get(message) || []) {
          if (!windowsByPerson.has(entityId)) windowsByPerson.set(entityId, new Set());
          windowsByPerson.get(entityId).add(id);
        }
      }
      const counterparts = [...worlds.get(world).entityIds].map(id => {
        const actor = actors.get(id);
        return actor ? [actor.actorRole, actor.actorKey] : ['other', 'entity:' + id];
      });
      const relationships = readExtractionRelationships(repository, agentId, world, model.forGroup(world).evidence, counterparts);
      for (const relationship of relationships) {
        const from = actors.has(relationship.holder) ? windows : windowsByPerson.get(relationship.holder);
        const to = actors.has(relationship.counterpart) ? windows : windowsByPerson.get(relationship.counterpart);
        if (!from || !to) continue;
        const [smaller, larger] = from.size <= to.size ? [from, to] : [to, from];
        let comparison;
        for (const id of smaller) {
          if (!larger.has(id)) continue;
          comparison ??= extractionRelationshipComparison(relationship, id => model.references.get(id));
          if (!comparisonsByWindow.has(id)) comparisonsByWindow.set(id, new Map());
          comparisonsByWindow.get(id).set(comparison.display.ref, comparison);
        }
      }
    }
    return comparisonsByWindow.get(windowId) || emptyComparisons;
  };
  const table = mergePersonModelTables([...worlds.keys()].map(id => model.forGroup(id)));
  const samePerson = new Map(table.relationships.filter(([, relation]) => relation === 'same_person')
    .map(([ref, , primary]) => [ref, primary]));
  for (const { world, entityIds } of worlds.values()) for (const id of entityIds) {
    const labels = table.people[model.references.get(id)];
    const names = observedNames.get(id);
    if (labels && names) for (const name of names) if (!labels.includes(name)) labels.push(name);
    if (labels && world.reality !== 'real') labels.push([world.reality, world.worldId, world.worldFrame].join('/'));
  }
  return { ...table, scope, hintsByMessage, hintMemoryIds, relationshipComparisons,
    sameNameCandidates(messages) {
      return messages.flatMap(message => [...(namesByMessage.get(message) || [])].flatMap(([name, ids]) => {
        if (ids.size < 2) return [];
        const refs = [...ids].map(id => model.references.get(id));
        const people = [...new Map(refs.map(ref => [samePerson.get(ref) || ref, ref])).values()];
        return people.length > 1 ? [{ sourceRef: message.memoryRef, name, people }] : [];
      }));
    },
    entityId: ref => byRef.get(ref),
    encodeDraftText: value => encodePersonText(value, id => model.references.get(id)),
    decodeDraftText: text => decodePersonText(text, ref => byRef.get(ref)),
    referenceFor: id => model.references.get(id),
    reference(person) { return model.references.get([...actors].find(([, actor]) => actor === person)?.[0]); },
    actor(ref) {
      const id = byRef.get(ref);
      const host = actors.get(id);
      const entity = id && repository && personEntity(repository, agentId, id);
      if (host) return { role: host.actorRole, key: host.actorKey, name: host.name, status: 'bound', entityId: id };
      if (entity) return { role: 'other', key: 'entity:' + id, name: entity.canonical_name, status: 'bound', entityId: id };
      throw new RangeError('未知人物引用。');
    },
    anchor(message, start, end, world) {
      const id = mentions.get(message)?.find(match => match.groundedRole && match.start === start && match.end === end)?.entityId;
      return id && personEntity(repository, agentId, id, world)?.id;
    },
    isCurrent: () => [...worlds.keys()].every(id => model.forGroup(id).isCurrent()),
  };
}

const draftTextFields = new Set(['title', 'content', 'label', 'key', 'value', 'scope']);

export function mapExtractionDraft(draft, model, { toWire = false } = {}) {
  const map = (value, key) => {
    if (draftTextFields.has(key)) {
      if (toWire && typeof value === 'object' && value?.personSpans) {
        try { return model.encodeDraftText(value); } catch { return value.text; }
      }
      if (!toWire && typeof value === 'string') {
        try {
          const typed = model?.decodeDraftText(value);
          return typed?.personSpans.length ? typed : typed?.text ?? value;
        } catch { return ''; }
      }
    }
    if (Array.isArray(value)) return value.map(item => map(item, key));
    if (!value || typeof value !== 'object') return value;
    if (toWire && typeof value.entityId === 'string' && Object.keys(value).length === 1) {
      const ref = model.referenceFor(value.entityId);
      return ref ? { ref } : { name: '身份待确认' };
    }
    if (!toWire && /^P[1-9][0-9]*$/u.test(value.ref || '') && Object.keys(value).length === 1) {
      const entityId = model?.entityId(value.ref);
      return entityId ? { entityId } : { name: '身份待确认' };
    }
    return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, map(item, field)]));
  };
  return map(draft);
}

export function anchorExtractionPerson(declaration, { candidate, sources, findMessage, personModel, agentId }) {
  const evidence = declaration.evidence;
  const anchor = evidence && findMessage(evidence.sourceRef);
  const first = sources[0];
  const inWindow = anchor && first && anchor.archiveWindowId === first.archiveWindowId
    && personWorldKey(extractedMemoryWorld(candidate, anchor)) === personWorldKey(extractedMemoryWorld(candidate, first));
  const eligible = evidence ? (inWindow ? [anchor] : []) : sources;
  const labels = [declaration.name, ...declaration.aliases];
  const mentions = label => eligible.flatMap(message =>
    [...entityLabelMatches(String(message.text), label)].map(range => ({ message, ...range })));
  const label = evidence?.quote || labels.find(label => mentions(label).length);
  if (!label || !labels.some(name => [...entityLabelMatches(entityLabelKey(label), entityLabelKey(name))].length)) {
    throw new RangeError('人物声明的原话锚点应对应姓名或称谓。');
  }
  const occurrences = mentions(label);
  if (!occurrences.length || evidence && occurrences.length !== 1) throw new RangeError('人物声明缺少可定位的原话锚点。');
  const [{ message, start, end }] = occurrences;
  const world = extractedMemoryWorld(candidate, message);
  const known = personModel?.anchor(message, start, end, world);
  const aliases = declaration.aliases.filter(name => [...entityLabelMatches(String(message.text), name)].length);
  const fingerprint = [agentId, message.id || message.memoryRef, message.timestamp, message.text, personWorldKey(world), declaration.kind, start, end];
  const entityId = known || 'entity-' + createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex').slice(0, 24);
  return { ...declaration, aliases, entityId, world, ...(known && { known: true }),
    evidence: { sourceRef: message.memoryRef, quote: message.text.slice(start, end), start_utf16: start, end_utf16: end } };
}

export function extractionPersonText(value, codec, declarations) {
  const { text, personSpans } = codec ? codec.decodeText(value) : normalizePersonText(value);
  const candidates = declarations.filter(entity => entity.entityId && entity.evidence);
  for (const entity of candidates) {
    const label = entity.evidence.quote;
    if (candidates.some(other => other.entityId !== entity.entityId && entityLabelKey(other.evidence.quote) === entityLabelKey(label))) continue;
    for (const { start, end } of entityLabelMatches(text, label)) {
      if (!personSpans.some(span => span.start_utf16 < end && start < span.end_utf16)) {
        personSpans.push({ start_utf16: start, end_utf16: end, entity_id: entity.entityId });
      }
    }
  }
  return normalizePersonText({ text, personSpans: personSpans.sort((left, right) => left.start_utf16 - right.start_utf16) });
}
