import { createHash } from 'node:crypto';
import { actorEntityId, createPersonModelCodec, createPersonFactView, isObservedName, listPersonFacts, personEntity, personWorldKey,
  boundActorEntity, entityLabelKey, entityLabelMatches, entityLabelOccurs, entityNameKey, extractedMemoryWorld, memoryWorldScope,
  KINSHIP_ROLE_ALIASES, personRoleCode, personNameTerms, mergePersonModelTables, normalizePersonText, decodePersonText, encodePersonText,
  renderPersonText, isPersonReference,
} from '@suzu-memory/core';
import { stripPossessivePrefix } from './extraction-helpers.mjs';
import { collectExtractionActors, extractionActorMapKey, isTemporaryActorEntityId, resolveExtractionSpeaker, temporaryActorEntityId } from './participant-identity.mjs';
import { extractionRelationshipComparison, readExtractionRelationships } from './relationship-judgment.mjs';
import { hasAdjacentNamesakeCue, locateExtractionEvidence, locateEntityEvidence } from './evidence-references.mjs';

const real = { reality: 'real' };
const realWorldKey = personWorldKey(real);
const roles = { agent: '助手', user: '用户', other: '人物' };
const draftDeclarationPrefix = 'extraction-declaration:';
const draftUnassignedPrefix = 'extraction-unassigned:';
const isDeclarationRef = ref => typeof ref === 'string' && /^E[1-9][0-9]*$/u.test(ref);
const draftDeclaration = ref => ({ name: '⟦' + ref + '⟧', entityId: draftDeclarationPrefix + ref });

function restoreDraftDeclarationSpans(value) {
  const personSpans = [...value.personSpans];
  // Earlier repair drafts kept E tokens in the literal gaps between P spans.
  for (const token of value.text.matchAll(/⟦(E[1-9][0-9]*)⟧/gu)) {
    const start = token.index, end = start + token[0].length;
    if (!personSpans.some(span => span.start_utf16 < end && span.end_utf16 > start)) {
      personSpans.push({ start_utf16: start, end_utf16: end, entity_id: draftDeclaration(token[1]).entityId });
    }
  }
  return { ...value, personSpans: personSpans.sort((left, right) => left.start_utf16 - right.start_utf16) };
}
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
  const worldActors = new Map(), actorsByWindow = new Map(), mentionsByWindow = new Map();
  const windowKey = message => JSON.stringify([message?.archiveWindowId || '', personWorldKey(message)]);
  const hintsByMessage = new Map(), observedNames = new Map(), hintMemoryIds = new Set(), namesByMessage = new Map();
  const include = (world, id) => {
    const key = personWorldKey(world);
    if (!worlds.has(key)) worlds.set(key, { id: key, world, entityIds: new Set() });
    worlds.get(key).entityIds.add(id);
  };
  const groupedMessages = Map.groupBy(messages, personWorldKey);
  if (!groupedMessages.size) groupedMessages.set(realWorldKey, []);
  const owner = participants.find(person => person.actorRole === 'agent' && !person.temporary);
  const user = participants.find(person => person.actorRole === 'user' && !person.temporary);
  const byActor = new Map(participants.map(person => [extractionActorMapKey(person), person]));
  const collectActors = records => collectExtractionActors(records, {
    agentId, companionId: owner?.actorKey, companionName: owner?.name, primaryUserId: user?.actorKey, primaryUserName: user?.name,
  }).map(person => byActor.get(extractionActorMapKey(person))).filter(Boolean);
  for (const [key, records] of groupedMessages) {
    const world = records.length ? memoryWorldScope(records[0]) : real;
    const members = groupedMessages.size === 1 ? participants : collectActors(records);
    const local = new Map();
    worldActors.set(key, local);
    for (const person of members) {
      const { actorRole, actorKey } = person;
      const bound = !person.temporary && repository && boundActorEntity(repository, agentId, actorRole, actorKey, world);
      const id = person.temporary
        ? temporaryActorEntityId(agentId, actorRole, actorKey, world)
        : (bound?.id || actorEntityId(agentId, actorRole, actorKey, world));
      local.set(person, id);
      actors.set(id, person);
      if (!bound) unboundPeople.set(id, { name: person.name, role: roles[actorRole], metadata: { world } });
      include(world, id);
    }
  }
  for (const [key, records] of Map.groupBy(messages, windowKey)) {
    const group = worldActors.get(personWorldKey(records[0]));
    actorsByWindow.set(key, new Set(collectActors(records).map(person => group.get(person)).filter(Boolean)));
  }
  for (const message of messages) if (repository) {
    const speaker = resolveExtractionSpeaker(message, participants);
    const world = memoryWorldScope(message);
    const messageTempBoundIds = new Set();
    const messageActors = collectActors([message]);
    const persistentInMessage = new Set(
      messageActors.filter(person => !person.temporary).map(person => `${person.actorRole}\u001f${person.actorKey}`),
    );
    const tempBoundSeeds = [];
    for (const person of messageActors) {
      if (!person.temporary) continue;
      if (persistentInMessage.has(`${person.actorRole}\u001f${person.actorKey}`)) continue;
      const bound = boundActorEntity(repository, agentId, person.actorRole, person.actorKey, world);
      if (bound?.id) {
        messageTempBoundIds.add(bound.id);
        tempBoundSeeds.push(bound.id);
      }
    }
    if (tempBoundSeeds.length && repository.personStorageEnabled?.()) {
      const factView = createPersonFactView(repository, agentId, tempBoundSeeds, { world });
      for (const [entityId] of factView.people) messageTempBoundIds.add(entityId);
    }
    const holder = worldActors.get(personWorldKey(world))?.get(speaker);
    const { matches: rawMatches, names, nameEvidence } = messagePeople(repository, agentId, message, holder);
    const matches = messageTempBoundIds.size
      ? rawMatches.filter(match => !messageTempBoundIds.has(match.entityId))
      : rawMatches;
    if (messageTempBoundIds.size) {
      for (const [nameKey, ids] of names) {
        for (const id of messageTempBoundIds) ids.delete(id);
        if (!ids.size) names.delete(nameKey);
      }
    }
    for (const match of matches) include(world, match.entityId);
    for (const id of nameEvidence) hintMemoryIds.add(id);
    const hints = readEntityHints?.([message], participants, names) || [];
    hintsByMessage.set(message, hints);
    for (const { name, people } of hints) for (const { entityId, world: described, memoryIds } of people || []) {
      if (messageTempBoundIds.has(entityId)) continue;
      if (personWorldKey(world) !== personWorldKey(described) && world.worldId !== described.worldId) continue;
      include(described, entityId);
      const messageText = String(message.text || '');
      let matchedSpan = false;
      if (isObservedName(entityNameKey(name))) {
        for (const { start, end } of entityLabelMatches(messageText, name)) {
          matches.push({ start, end, entityId });
          matchedSpan = true;
        }
        if (!matchedSpan) {
          const lowerText = messageText.toLowerCase();
          const lowerName = name.toLowerCase();
          if (lowerText.length === messageText.length) {
            for (const { start, end } of entityLabelMatches(lowerText, lowerName)) {
              matches.push({ start, end, entityId });
              matchedSpan = true;
            }
          }
        }
      }
      if (!matchedSpan) matches.push({ entityId });
      addNamedPerson(names, name, entityId);
      if (!observedNames.has(entityId)) observedNames.set(entityId, new Set());
      observedNames.get(entityId).add(name);
      for (const id of memoryIds) hintMemoryIds.add(id);
    }
    mentions.set(message, matches);
    const key = windowKey(message);
    if (!mentionsByWindow.has(key)) mentionsByWindow.set(key, new Set());
    for (const { entityId } of matches) mentionsByWindow.get(key).add(entityId);
    namesByMessage.set(message, names);
  }
  const model = createPersonModelCodec({ repository, agentId, groups: [...worlds.values()], unboundPeople, language });
  const byRef = new Map([...model.references].map(([id, ref]) => [ref, id]));
  const scope = (candidate, evidence) => {
    const source = evidence[0];
    const sourceKey = personWorldKey(source);
    const target = extractedMemoryWorld(candidate, source);
    const targetKey = personWorldKey(target);
    const mentioned = mentionsByWindow.get(windowKey(source));
    const sourceActors = actorsByWindow.get(windowKey(source));
    const local = new Set([...(worlds.get(targetKey)?.entityIds || [])].filter(id => mentioned?.has(id)
      || sourceKey === targetKey && sourceActors?.has(id)));
    // A narrative derived from real dialogue can still name the people in that dialogue.
    const frame = sourceKey === realWorldKey && ['fictional', 'hypothetical', 'dream'].includes(target.worldFrame)
      ? new Set([...(worlds.get(sourceKey)?.entityIds || [])].filter(id => sourceActors?.has(id) || mentioned?.has(id))) : new Set();
    const sourcePeople = new Map();
    const decodeEntity = ref => {
      const id = byRef.get(ref);
      if (local.has(id)) return id;
      if (!frame.has(id)) throw new RangeError('Unassigned person reference in model group: ' + ref);
      sourcePeople.set(id, actor(ref));
      return id;
    };
    const readableLabel = id => sourcePeople.get(id)?.name || displayLabels.get(id) || table.people[model.references.get(id)][0];
    return { decodeEntity, sourcePeople, readableLabel,
      decodeText: (value, declarationFor) => decodePersonText(value, decodeEntity, id =>
        actors.get(id)?.temporary ? readableLabel(id)
          : (sourcePeople.get(id)?.name || table.people[model.references.get(id)][0]), declarationFor),
      decodeReadableText: (value, declarationFor) => decodePersonText(value, decodeEntity, readableLabel, declarationFor),
      renderText: value => renderPersonText(value, readableLabel) };
  };
  const bySource = new Map(messages.map(message => [message.memoryRef, message]));
  let previousActors;
  const referenceFor = (id, world) => {
    const direct = model.references.get(id);
    const key = world && personWorldKey(world);
    if (direct || !key || key === realWorldKey) return direct;
    // Archived repair drafts can carry the original host ID from before actors were scoped by world.
    previousActors ??= new Map(participants.map(person => [
      (repository && boundActorEntity(repository, agentId, person.actorRole, person.actorKey, real))?.id
        || actorEntityId(agentId, person.actorRole, person.actorKey), person,
    ]));
    return model.references.get(worldActors.get(key)?.get(previousActors.get(id)));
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
      const counterparts = [...worlds.get(world).entityIds]
        .filter(id => !actors.get(id)?.temporary)
        .map(id => {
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
  const metaTags = new Set(['同名人物', '身份待区分', 'Shared name', 'Ambiguous identity', '临时参与者', 'Temporary participant']);
  const temporaryLabel = language === 'en' ? 'Temporary participant' : '临时参与者';
  const displayLabels = new Map();
  for (const { world, entityIds } of worlds.values()) for (const id of entityIds) {
    const labels = table.people[model.references.get(id)];
    const names = observedNames.get(id);
    if (labels && names) for (const name of names) if (!labels.includes(name)) labels.push(name);
    const host = actors.get(id);
    if (labels && host?.temporary && !labels.includes(temporaryLabel)) labels.push(temporaryLabel);
    const primary = labels?.slice(1).find(item => item && !metaTags.has(item));
    const entity = repository && !host?.temporary && personEntity(repository, agentId, id);
    const fallback = (host?.name && host.name !== '未命名人物' ? host.name : '')
      || entity?.canonical_name || labels?.[0] || (language === 'en' ? 'Person' : '人物');
    displayLabels.set(id, primary || fallback);
    if (labels && world.reality !== 'real') labels.push([world.reality, world.worldId, world.worldFrame].join('/'));
  }
  const actor = ref => {
    const id = byRef.get(ref);
    const host = actors.get(id);
    const entity = id && !host?.temporary && repository && personEntity(repository, agentId, id);
    if (host) return {
      role: host.actorRole,
      key: host.actorKey,
      name: host.name,
      status: 'bound',
      entityId: id,
      ...(host.temporary ? { temporary: true } : {}),
    };
    if (entity) return { role: 'other', key: 'entity:' + id, name: entity.canonical_name, status: 'bound', entityId: id };
    throw new RangeError(language === 'en' ? 'Unknown person reference. Use this request’s people table.' : '未知人物引用。');
  };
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
    readableLabel: id => displayLabels.get(id) || table.people[model.references.get(id)]?.[0] || (language === 'en' ? 'Person' : '人物'),
    decodeReadableText: (value, declarationFor) => decodePersonText(value, ref => byRef.get(ref),
      id => displayLabels.get(id) || table.people[model.references.get(id)]?.[0] || (language === 'en' ? 'Person' : '人物'), declarationFor),
    draftSourceWorld(memory) {
      const ref = memory.sourceRefs?.[0] || memory.evidence?.[0] || memory.evidence?.primary;
      const source = ref && bySource.get(String(ref).split('.')[0]);
      return source && memoryWorldScope(source);
    },
    encodeDraftText: (value, world) => encodePersonText(value.draftWire ? value : restoreDraftDeclarationSpans(value),
      id => id.startsWith(draftDeclarationPrefix) ? id.slice(draftDeclarationPrefix.length)
        : id.startsWith(draftUnassignedPrefix) ? id.slice(draftUnassignedPrefix.length)
          : referenceFor(id, world),
      undefined, ref => isPersonReference(ref) || isDeclarationRef(ref)),
    decodeDraftText: text => decodePersonText(text,
      ref => byRef.get(ref) || (isPersonReference(ref) ? draftUnassignedPrefix + ref : undefined),
      id => id.startsWith(draftUnassignedPrefix) ? '⟦' + id.slice(draftUnassignedPrefix.length) + '⟧' : '人物',
      draftDeclaration),
    referenceFor,
    reference(person, message) {
      if (message) return model.references.get(worldActors.get(personWorldKey(message))?.get(person));
      return [...worldActors.values()].map(group => model.references.get(group.get(person))).filter(Boolean).join('、');
    },
    actor,
    groundedAnchor(message, start, end, world) {
      const id = mentions.get(message)?.find(match => match.groundedRole && match.start === start && match.end === end)?.entityId;
      if (id && personEntity(repository, agentId, id, world)) return id;
    },
    persistedPerson: (id, world) => repository && personEntity(repository, agentId, id, world),
    anchorIdentities(message, start, end, world) {
      return [...new Set((mentions.get(message) || []).filter(match => match.start === start && match.end === end
        && personEntity(repository, agentId, match.entityId, world)).map(({ entityId }) => {
        const ref = model.references.get(entityId);
        return byRef.get(samePerson.get(ref)) || entityId;
      }))];
    },
    isCurrent: () => [...worlds.keys()].every(id => model.forGroup(id).isCurrent()),
  };
}

const draftTextFields = new Set(['title', 'content', 'label', 'key', 'value', 'scope', 'world', 'name', 'aliases']);

export function mapExtractionDraft(draft, model, { toWire = false } = {}) {
  const map = (value, key, world) => {
    if (draftTextFields.has(key)) {
      if (toWire && typeof value === 'object' && value?.personSpans) {
        try { return model.encodeDraftText(value, world); } catch { return value.text; }
      }
      if (!toWire && typeof value === 'string') {
        try {
          const typed = model?.decodeDraftText(value);
          return typed && (typed.personSpans.length || typed.text !== value) ? { ...typed, draftWire: true } : value;
        } catch { return value; }
      }
    }
    if (Array.isArray(value)) return value.map(item => {
      if (key === 'entityRefs') {
        if (toWire && item?.entityId) return model.referenceFor(item.entityId) || item;
        if (!toWire && typeof item === 'string' && /^P[1-9][0-9]*$/u.test(item)) {
          const entityId = model?.entityId(item);
          return entityId ? { entityId } : { ref: item };
        }
        return item;
      }
      return map(item, key, toWire && key === 'memories' ? model.draftSourceWorld(item) : world);
    });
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

function namedAnchor(message, start, end, name) {
  const matches = [...entityLabelMatches(message.text.slice(start, end), name)];
  return matches.length >= 1
    ? { start: start + matches[0].start, end: start + matches[0].end, ...(matches.length > 1 && { repeated: true }) }
    : { start, end };
}

function addressSpans(message, { start, end }, name, aliases) {
  const quote = message.text.slice(start, end);
  const names = [...entityLabelMatches(quote, name)];
  const matches = names.length ? names : aliases.flatMap(alias => [...entityLabelMatches(quote, alias)]);
  return matches.length ? matches.map(span => ({ start: start + span.start, end: start + span.end })) : [{ start, end }];
}

export function anchorExtractionPerson(declaration, { candidate, sources, findMessage, personModel, agentId, declarations = [], entityTable, windowMessages }) {
  const evidence = declaration.evidence;
  const location = evidence && locateExtractionEvidence(evidence.sourceRef, findMessage);
  const anchor = location?.message;
  const first = sources[0];
  const inWindow = anchor && first && anchor.archiveWindowId === first.archiveWindowId
    && personWorldKey(anchor) === personWorldKey(first)
    && personWorldKey(extractedMemoryWorld(candidate, anchor)) === personWorldKey(extractedMemoryWorld(candidate, first));
  let eligible = evidence ? (inWindow ? [location] : []) : sources.map(message => ({ message, text: String(message.text), offset: 0 }));
  const aliasesInScope = declaration.aliases.filter(alias => !declarations.some(other => other.ref !== declaration.ref
    && entityLabelKey(other.name) === entityLabelKey(alias) && entityLabelKey(other.name) !== entityLabelKey(declaration.name)));
  const labels = [declaration.name, ...aliasesInScope];
  const mentions = (label, scope = eligible) => scope.flatMap(({ message, text, offset }) =>
    [...entityLabelMatches(text, label)].map(({ start, end }) => ({ message, start: start + offset, end: end + offset })));
  let label = evidence?.quote || labels.find(item => mentions(item).length);
  if (!evidence && !label && Array.isArray(windowMessages) && first) {
    const firstWindow = String(first.archiveWindowId ?? '').trim();
    const firstWorld = personWorldKey(first);
    const firstTargetWorld = personWorldKey(extractedMemoryWorld(candidate, first));
    const fallbackEligible = windowMessages
      .filter(message => !sources.includes(message)
        && String(message.archiveWindowId ?? '').trim() === firstWindow
        && personWorldKey(message) === firstWorld
        && personWorldKey(extractedMemoryWorld(candidate, message)) === firstTargetWorld)
      .map(message => ({ message, text: String(message.text), offset: 0 }));
    const fallbackLabel = labels.find(item => mentions(item, fallbackEligible).length);
    if (fallbackLabel) {
      eligible = fallbackEligible;
      label = fallbackLabel;
    }
  }
  const english = personModel?.language === 'en';
  const missingAnchor = () => {
    throw new RangeError(english ? 'The person’s quoted anchor must be locatable in the cited evidence.' : '人物声明缺少可定位的原话锚点。');
  };
  if (!label) missingAnchor();
  const occurrences = mentions(label);
  if (!occurrences.length) missingAnchor();
  const [{ message, start, end }] = occurrences;
  const world = extractedMemoryWorld(candidate, message);
  const name = entityLabelKey(declaration.name);
  const selected = namedAnchor(message, start, end, declaration.name);
  const literal = [...entityLabelMatches(message.text, declaration.name)];
  const isNameAnchor = literal.some(span => span.start === selected.start && span.end === selected.end);
  const explicitNamesake = isNameAnchor && literal.some(span => hasAdjacentNamesakeCue(message.text, span.start, span.end));
  const namesakes = explicitNamesake && literal.length > 1;
  const competitors = entityTable ? [...entityTable.values()] : declarations;
  const sameNamePeer = competitors.some(other => other.ref !== declaration.ref
    && ['person', 'agent'].includes(other.kind)
    && entityLabelKey(other.name) === name);
  const knownSameName = Boolean(personModel?.sameNameCandidates?.([message])
    ?.some(entry => entityLabelKey(entry.name) === name));
  const hasNamesakeEvidence = explicitNamesake || sameNamePeer || knownSameName;
  if (evidence && selected.repeated && hasNamesakeEvidence) missingAnchor();
  const repeated = evidence && occurrences.length > 1;
  const identityAt = (start, end) => personModel?.anchorIdentities(message, start, end, world) || [];
  // A saved name can match every occurrence in the message. Explicitly
  // distinguished namesakes need a binding at their own source coordinates.
  const identities = (repeated ? occurrences : [occurrences[0]]).map(span => (explicitNamesake || namesakes) ? [] : identityAt(span.start, span.end));
  const ids = new Set(identities.flat());
  const ownSpans = occurrences.filter(occurrence => occurrence.message === message)
    .flatMap(occurrence => addressSpans(message, occurrence, declaration.name, aliasesInScope));
  for (const other of competitors) {
    if (other.ref === declaration.ref || !['person', 'agent'].includes(other.kind)) continue;
    const otherName = entityLabelKey(other.name);
    if (repeated && otherName === name && declarations.includes(other)) missingAnchor();
    if (otherName === name) continue;
    const otherLocation = other.evidence && locateEntityEvidence(other.evidence.sourceRef, other.evidence.quote, findMessage);
    if (other.evidence && otherLocation?.message !== message || !other.evidence && !declarations.includes(other)) continue;
    const otherText = otherLocation?.text ?? message.text;
    const otherLabel = otherLocation?.quote || other.evidence?.quote || [other.name, ...other.aliases].find(term =>
      !entityLabelMatches(otherText, term).next().done);
    for (const span of entityLabelMatches(otherText, otherLabel)) {
      const offset = otherLocation?.offset || 0;
      const otherSpans = addressSpans(message, { start: span.start + offset, end: span.end + offset }, other.name, other.aliases);
      if (otherSpans.some(otherSpan => ownSpans.some(own => own.start === otherSpan.start && own.end === otherSpan.end))) missingAnchor();
    }
  }
  if (ids.size > 1 || repeated && (hasNamesakeEvidence
    || (ids.size > 0 && identities.some(group => group.length !== 1)))) missingAnchor();

  const selectedSpans = addressSpans(message, { start, end }, declaration.name, aliasesInScope);
  const coordinate = selectedSpans.length === 1 ? selectedSpans[0] : selected;
  const fingerprint = [agentId, message.id || message.memoryRef, message.timestamp, message.text, personWorldKey(world), declaration.kind];
  const idAt = (start, end) => 'entity-' + createHash('sha256').update(JSON.stringify([...fingerprint, start, end])).digest('hex').slice(0, 24);
  const canonical = !hasNamesakeEvidence && !namesakes && !personRoleCode(stripPossessivePrefix(name)) && isNameAnchor
    && new Set(literal.flatMap(span => identityAt(span.start, span.end))).size <= 1 ? literal : [coordinate];
  const persistedAt = (start, end) => {
    const entity = personModel?.persistedPerson(idAt(start, end), world);
    if (entity && entityLabelKey(entity.canonical_name) !== name) missingAnchor();
    return entity?.id;
  };
  const selectedId = persistedAt(selected.start, selected.end) || persistedAt(start, end);
  const persisted = new Set(canonical.map(span => persistedAt(span.start, span.end)).filter(Boolean));
  const grounded = personModel?.groundedAnchor(message, start, end, world);
  const established = ids.values().next().value;
  const establishedPerson = personModel?.persistedPerson(established, world);
  const reusableEstablished = established && (
    established === grounded
    || !establishedPerson
    || entityLabelKey(establishedPerson.canonical_name) === name
    || entityLabelOccurs(entityLabelKey(label), name)
  ) ? established : undefined;
  const known = selectedId || grounded || reusableEstablished || (persisted.size === 1 ? persisted.values().next().value : undefined);
  const aliases = aliasesInScope;
  const identity = persisted.size > 1 ? selected : canonical[0];
  const entityId = known || idAt(identity.start, identity.end);
  const fragmentRef = evidence?.sourceRef !== message.memoryRef ? evidence?.sourceRef : undefined;
  return { ...declaration, aliases, entityId, world, ...(known && { known: true }),
    ...(hasNamesakeEvidence && { distinctNamesake: true }),
    evidence: { sourceRef: message.memoryRef, quote: message.text.slice(start, end), start_utf16: start, end_utf16: end,
      ...(fragmentRef && { fragmentRef }) } };
}

export function extractionPersonText(value, codec, declarations, { matchMentions = true } = {}) {
  const candidates = declarations.filter(entity => !entity.temporary && entity.entityId && entity.evidence);
  const declarationFor = ref => declarations.find(item => item.ref === ref && (
    (item.entityId && item.evidence) || (!item.entityId && typeof item.name === 'string' && item.name.trim())
  ));
  const decoded = codec ? codec.decodeText(value, declarationFor)
    : decodePersonText(value, undefined, undefined, declarationFor);
  const { text, personSpans } = decoded;
  if (matchMentions) {
    const candidateLabels = entity => [...new Set([entity.name, entity.evidence.quote].filter(Boolean))];
    for (const entity of candidates) {
      for (const label of candidateLabels(entity)) {
        const key = entityLabelKey(label);
        if (candidates.some(other => other.entityId !== entity.entityId
          && candidateLabels(other).some(otherLabel => entityLabelKey(otherLabel) === key))) continue;
        for (const match of entityLabelMatches(text, label)) {
          const spans = label === entity.evidence.quote && entityLabelKey(label) !== entityLabelKey(entity.name)
            ? addressSpans({ text }, match, entity.name, entity.aliases || [])
            : [match];
          for (const { start, end } of spans) {
            if (!personSpans.some(span => span.start_utf16 < end && start < span.end_utf16)) {
              personSpans.push({ start_utf16: start, end_utf16: end, entity_id: entity.entityId });
            }
          }
        }
      }
    }
  }
  // Only narrative characters have spans in a narrative record. Source participants retain their literals and bindings.
  return normalizePersonText({ text, personSpans: personSpans.filter(span => !codec?.sourcePeople?.has(span.entity_id) && !isTemporaryActorEntityId(span.entity_id))
    .sort((left, right) => left.start_utf16 - right.start_utf16) });
}
