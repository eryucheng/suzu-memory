import { createHash } from 'node:crypto';
import { actorEntityId, createPersonModelCodec, createPersonFactView, listPersonFacts, personEntity, personWorldKey,
  boundActorEntity, entityLabelKey, entityLabelMatches, entityNameKey, extractedMemoryWorld, memoryWorldScope,
  KINSHIP_ROLE_ALIASES, personRoleCode, personNameTerms, mergePersonModelTables, normalizePersonText, decodePersonText, encodePersonText } from '@suzu-memory/core';
import { collectExtractionActors, resolveExtractionSpeaker } from './participant-identity.mjs';
import { extractionRelationshipComparison, readExtractionRelationships } from './relationship-judgment.mjs';
import { locateExtractionEvidence } from './evidence-references.mjs';

const real = { reality: 'real' };
const realWorldKey = personWorldKey(real);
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

export function createExtractionPersonModel(repository, agentId, messages, participants, readEntityHints, language) {
  const unboundPeople = new Map(), actors = new Map(), mentions = new Map(), worlds = new Map();
  const worldActors = new Map(), mentionsByWindow = new Map();
  const hintsByMessage = new Map(), observedNames = new Map(), hintMemoryIds = new Set(), namesByMessage = new Map();
  const include = (world, id) => {
    const key = personWorldKey(world);
    if (!worlds.has(key)) worlds.set(key, { id: key, world, entityIds: new Set() });
    worlds.get(key).entityIds.add(id);
  };
  const groupedMessages = Map.groupBy(messages, personWorldKey);
  if (!groupedMessages.size) groupedMessages.set(realWorldKey, []);
  const owner = participants.find(person => person.actorRole === 'agent');
  const user = participants.find(person => person.actorRole === 'user');
  const actorKey = person => person.actorRole + '\u001f' + person.actorKey;
  const byActor = new Map(participants.map(person => [actorKey(person), person]));
  for (const [key, records] of groupedMessages) {
    const world = records.length ? memoryWorldScope(records[0]) : real;
    const members = groupedMessages.size === 1 ? participants : collectExtractionActors(records, {
      agentId, companionId: owner?.actorKey, companionName: owner?.name, primaryUserId: user?.actorKey, primaryUserName: user?.name,
    }).map(person => byActor.get(actorKey(person))).filter(Boolean);
    const local = new Map();
    worldActors.set(key, local);
    for (const person of members) {
      const { actorRole, actorKey } = person;
      const bound = repository && boundActorEntity(repository, agentId, actorRole, actorKey, world);
      const id = bound?.id || actorEntityId(agentId, actorRole, actorKey, world);
      local.set(person, id);
      actors.set(id, person);
      if (!bound) unboundPeople.set(id, { name: person.name, role: roles[actorRole], metadata: { world } });
      include(world, id);
    }
  }
  for (const message of messages) if (repository) {
    const speaker = resolveExtractionSpeaker(message, participants);
    const world = memoryWorldScope(message);
    const holder = worldActors.get(personWorldKey(world))?.get(speaker);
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
    const window = message.archiveWindowId || '';
    if (!mentionsByWindow.has(window)) mentionsByWindow.set(window, new Set());
    for (const { entityId } of matches) mentionsByWindow.get(window).add(entityId);
    namesByMessage.set(message, names);
  }
  const model = createPersonModelCodec({ repository, agentId, groups: [...worlds.values()], unboundPeople, language });
  const scope = (candidate, evidence) => {
    const world = extractedMemoryWorld(candidate, evidence[0]);
    const key = personWorldKey(world);
    const allowed = worlds.get(key)?.entityIds || [];
    const windowIds = [...new Set(evidence.map(message => message.archiveWindowId || ''))];
    const entityIds = [...allowed].filter(id => actors.has(id) || windowIds.some(window => mentionsByWindow.get(window)?.has(id)));
    return createPersonModelCodec({ repository, agentId, world, entityIds, unboundPeople, references: model.references, language });
  };
  const byRef = new Map([...model.references].map(([id, ref]) => [ref, id]));
  const bySource = new Map(messages.map(message => [message.memoryRef, message]));
  let previousActors;
  const referenceFor = (id, world) => {
    const direct = model.references.get(id);
    const key = world && personWorldKey(world);
    if (!key || key === realWorldKey) return direct;
    // Archived repair drafts can carry the original host ID from before actors were scoped by world.
    previousActors ??= new Map(participants.map(person => [
      (repository && boundActorEntity(repository, agentId, person.actorRole, person.actorKey, real))?.id
        || actorEntityId(agentId, person.actorRole, person.actorKey), person,
    ]));
    return model.references.get(worldActors.get(key)?.get(previousActors.get(id))) || direct;
  };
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
  return { ...table, scope, hintsByMessage, hintMemoryIds, relationshipComparisons, language,
    sameNameCandidates(messages) {
      return messages.flatMap(message => [...(namesByMessage.get(message) || [])].flatMap(([name, ids]) => {
        if (ids.size < 2) return [];
        const refs = [...ids].map(id => model.references.get(id));
        const people = [...new Map(refs.map(ref => [samePerson.get(ref) || ref, ref])).values()];
        return people.length > 1 ? [{ sourceRef: message.memoryRef, name, people }] : [];
      }));
    },
    entityId: ref => byRef.get(ref),
    draftWorld(memory) {
      const ref = memory.sourceRefs?.[0] || memory.evidence?.[0] || memory.evidence?.primary;
      const source = ref && bySource.get(String(ref).split('.')[0]);
      return source && extractedMemoryWorld(memory, source);
    },
    encodeDraftText: (value, world) => encodePersonText(value, id => referenceFor(id, world)),
    decodeDraftText: text => decodePersonText(text, ref => byRef.get(ref)),
    referenceFor,
    reference(person, message) {
      if (message) return model.references.get(worldActors.get(personWorldKey(message))?.get(person));
      return [...worldActors.values()].map(group => model.references.get(group.get(person))).filter(Boolean).join('、');
    },
    actor(ref) {
      const id = byRef.get(ref);
      const host = actors.get(id);
      const entity = id && repository && personEntity(repository, agentId, id);
      if (host) return { role: host.actorRole, key: host.actorKey, name: host.name, status: 'bound', entityId: id };
      if (entity) return { role: 'other', key: 'entity:' + id, name: entity.canonical_name, status: 'bound', entityId: id };
      throw new RangeError(language === 'en' ? 'Unknown person reference. Use this request’s people table.' : '未知人物引用。');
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
  const map = (value, key, world) => {
    if (draftTextFields.has(key)) {
      if (toWire && typeof value === 'object' && value?.personSpans) {
        try { return model.encodeDraftText(value, world); } catch { return value.text; }
      }
      if (!toWire && typeof value === 'string') {
        try {
          const typed = model?.decodeDraftText(value);
          return typed?.personSpans.length ? typed : typed?.text ?? value;
        } catch { return ''; }
      }
    }
    if (Array.isArray(value)) return value.map(item => map(item, key, toWire && key === 'memories' ? model.draftWorld(item) : world));
    if (!value || typeof value !== 'object') return value;
    if (toWire && typeof value.entityId === 'string' && Object.keys(value).length === 1) {
      const ref = model.referenceFor(value.entityId, world);
      return ref ? { ref } : { name: model.language === 'en' ? 'Unresolved person' : '身份待确认' };
    }
    if (!toWire && /^P[1-9][0-9]*$/u.test(value.ref || '') && Object.keys(value).length === 1) {
      const entityId = model?.entityId(value.ref);
      return entityId ? { entityId } : { name: model?.language === 'zh' ? '身份待确认' : 'Unresolved person' };
    }
    return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, map(item, field, world)]));
  };
  return map(draft);
}

const englishPossessivePrefix = /^(?:(?:my|your|his|her|its|our|their|the|a|an)|.+?(?:'s|s'))\s+/u;
const chinesePossessivePrefix = /^(?:我家的?|我们的?|咱们的?|我的?|你的?|您的?|他的?|她的?|他们的?|她们的?|.+?的)/u;

function stripPossessivePrefix(labelKey) {
  const stripped = labelKey.replace(englishPossessivePrefix, '').replace(chinesePossessivePrefix, '').trim();
  return stripped || labelKey;
}

function kinshipRoleAliases(roleCode) {
  if (!roleCode) return [];
  const role = roleCode.replaceAll('_', ' ');
  return [...new Set([role, ...(KINSHIP_ROLE_ALIASES.get(role) || [])].map(entityLabelKey).filter(Boolean))];
}

function personAnchorMatchesName(quote, name) {
  const quoteKey = entityLabelKey(quote);
  const nameKey = entityLabelKey(name);
  if (!quoteKey || !nameKey) return false;
  if (!entityLabelMatches(quoteKey, nameKey).next().done) return true;
  const quoteCore = stripPossessivePrefix(quoteKey);
  const nameCore = stripPossessivePrefix(nameKey);
  if (!quoteCore || !nameCore) return false;
  if (quoteCore === nameCore) return true;
  const quoteRole = personRoleCode(quoteCore);
  const nameRole = personRoleCode(nameCore);
  if (quoteRole && nameRole) return quoteRole === nameRole;
  const terms = [nameCore, ...kinshipRoleAliases(nameRole)];
  return terms.some(term => !entityLabelMatches(quoteKey, term).next().done);
}

export function anchorExtractionPerson(declaration, { candidate, sources, findMessage, personModel, agentId }) {
  const evidence = declaration.evidence;
  const location = evidence && locateExtractionEvidence(evidence.sourceRef, findMessage);
  const anchor = location?.message;
  const first = sources[0];
  const inWindow = anchor && first && anchor.archiveWindowId === first.archiveWindowId
    && personWorldKey(extractedMemoryWorld(candidate, anchor)) === personWorldKey(extractedMemoryWorld(candidate, first));
  const eligible = evidence ? (inWindow ? [location] : []) : sources.map(message => ({ message, text: String(message.text), offset: 0 }));
  const labels = [declaration.name, ...declaration.aliases];
  const mentions = label => eligible.flatMap(({ message, text, offset }) =>
    [...entityLabelMatches(text, label)].map(({ start, end }) => ({ message, start: start + offset, end: end + offset })));
  const label = evidence?.quote || labels.find(label => mentions(label).length);
  const english = personModel?.language === 'en';
  if (!label || !labels.some(name => personAnchorMatchesName(label, name))) {
    throw new RangeError(english ? 'The person’s quoted anchor must match their name or form of address.' : '人物声明的原话锚点应对应姓名或称谓。');
  }
  const occurrences = mentions(label);
  if (!occurrences.length || evidence && occurrences.length !== 1) {
    throw new RangeError(english ? 'The person’s quoted anchor must be locatable in the cited evidence.' : '人物声明缺少可定位的原话锚点。');
  }
  const [{ message, start, end }] = occurrences;
  const world = extractedMemoryWorld(candidate, message);
  const known = personModel?.anchor(message, start, end, world);
  const aliases = declaration.aliases.filter(name => [...entityLabelMatches(String(message.text), name)].length);
  const fingerprint = [agentId, message.id || message.memoryRef, message.timestamp, message.text, personWorldKey(world), declaration.kind, start, end];
  const entityId = known || 'entity-' + createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex').slice(0, 24);
  const fragmentRef = evidence?.sourceRef !== message.memoryRef ? evidence?.sourceRef : undefined;
  return { ...declaration, aliases, entityId, world, ...(known && { known: true }),
    evidence: { sourceRef: message.memoryRef, quote: message.text.slice(start, end), start_utf16: start, end_utf16: end,
      ...(fragmentRef && { fragmentRef }) } };
}

export function extractionPersonText(value, codec, declarations) {
  const { text, personSpans } = codec ? codec.decodeText(value) : normalizePersonText(value);
  const candidates = declarations.filter(entity => entity.entityId && entity.evidence);
  const candidateLabels = entity => [...new Set([entity.evidence.quote, entity.name].filter(Boolean))];
  for (const entity of candidates) {
    for (const label of candidateLabels(entity)) {
      const key = entityLabelKey(label);
      if (candidates.some(other => other.entityId !== entity.entityId
        && candidateLabels(other).some(otherLabel => entityLabelKey(otherLabel) === key))) continue;
      for (const { start, end } of entityLabelMatches(text, label)) {
        if (!personSpans.some(span => span.start_utf16 < end && start < span.end_utf16)) {
          personSpans.push({ start_utf16: start, end_utf16: end, entity_id: entity.entityId });
        }
      }
    }
  }
  return normalizePersonText({ text, personSpans: personSpans.sort((left, right) => left.start_utf16 - right.start_utf16) });
}
