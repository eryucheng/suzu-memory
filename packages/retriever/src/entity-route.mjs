import {
  ENTITY_KINDS, listPersonFacts, listObservedPersonNames, createPersonFactView,
  personEntity, boundActorEntity, worldActorIdentity, memoryWorldsCompatible,
} from '@suzu-memory/core';
import { normalizedBoundedOccurrences, normalizeOccurrenceTerm, personQueryNames, queryRoleMentions } from './query.mjs';

export function isPersonEntity(entity) {
  return entity.kind === 'person' || entity.kind === 'agent';
}

function entitySearchLabels(names) {
  return names.flatMap(({ label, nameEvidence }) => {
    label = String(label || '').normalize('NFKC').trim();
    const normalized = label.toLocaleLowerCase('zh-CN');
    if (normalized.length < 2) return [];
    const latin = /^[\p{Script=Latin}\p{N}\s'_’.-]+$/u.test(normalized);
    return [{ label, length: normalized.length, latin, text: latin ? normalizeOccurrenceTerm(normalized) : normalized, nameEvidence }];
  }).sort((left, right) => right.length - left.length);
}

export function prepareEntitySearchIndex(repository, agentId) {
  const kinds = ENTITY_KINDS.filter(kind => !['person', 'agent'].includes(kind));
  return repository.listEntities(agentId, { kinds }).map(entity => ({
    entity, labels: entitySearchLabels([entity.canonical_name, ...entity.aliases].map(label => ({ label }))),
  }));
}

function entityLabelStarts(query, { text, latin }) {
  if (latin) return normalizedBoundedOccurrences(query.replace(/’/gu, "'"), text);
  const starts = [];
  for (let at = query.indexOf(text); at >= 0; at = query.indexOf(text, at + 1)) starts.push(at);
  return starts;
}

function personQueryMentions(repository, agentId, query, perspective, view, explicitIds) {
  const names = personQueryNames(query);
  const nameFacts = listPersonFacts(repository, agentId, { ...view, names });
  const hosts = ['user', 'agent'].flatMap(actorRole => repository.listActorEntityBindings(agentId, { actorRole }));
  const entities = new Map(), namesById = new Map();
  const entity = id => {
    if (!entities.has(id)) entities.set(id, personEntity(repository, agentId, id, view.world));
    return entities.get(id);
  };
  const addName = (id, label, nameEvidence) => {
    if (!label || !entity(id)) return;
    const names = namesById.get(id) || [];
    names.push({ label, nameEvidence });
    namesById.set(id, names);
  };
  for (const fact of nameFacts) addName(fact.holder_entity_id, fact.name_text, repository.getMemory(fact.source_memory_id));
  for (const host of hosts) addName(host.entity_id, host.display_name);
  const namedEntities = repository.findEntitiesByNames({ agentId, names }).filter(entity => {
    if (!worldActorIdentity(entity)) return true;
    addName(entity.id, entity.canonical_name);
    return false;
  });
  for (const { entityId, label, memory } of listObservedPersonNames(repository, agentId, namedEntities, { ...view, names })) {
    addName(entityId, label, memory);
  }
  const labelsById = new Map([...namesById].map(([id, labels]) => [id, entitySearchLabels(labels)]));

  const mentions = new Map(), holderSpans = [];
  const actor = owner => boundActorEntity(repository, agentId, perspective[owner + 'Role'], perspective[owner + 'Key'], view.world)?.id;
  const speaker = actor('speaker'), addressee = actor('addressee');
  const personIds = new Set([...namesById.keys(), ...explicitIds, ...[speaker, addressee].filter(Boolean)]);
  const persons = createPersonFactView(repository, agentId, personIds, view).people;
  const groupOf = id => persons.get(id)?.memberIds || [id];
  const add = (id, mention) => {
    if (!entity(id)) return;
    const list = mentions.get(id) || [];
    list.push({ ...mention, entityId: id });
    mentions.set(id, list);
  };
  const roleCache = new Map();
  const rolesFor = (id, code) => {
    if (!id) return [];
    const key = id + ':' + code;
    if (!roleCache.has(key)) roleCache.set(key, groupOf(id).flatMap(holderEntityId => listPersonFacts(repository, agentId,
      { ...view, world: entity(holderEntityId)?.metadata?.world || view.world || {}, holderEntityId, roleCode: code })));
    return roleCache.get(key);
  };
  for (const mention of queryRoleMentions(query)) {
    let holder, nameStart;
    if (mention.owner === 'speaker') holder = speaker;
    if (mention.owner === 'addressee') holder = addressee;
    if (mention.owner === 'bare') {
      const codes = ['爸妈', '父母'].includes(mention.lexicalLabel) ? ['father', 'mother'] : [mention.role];
      const fromSpeaker = codes.some(code => rolesFor(speaker, code).length);
      const fromAddressee = perspective.speakerRole === 'agent' && codes.some(code => rolesFor(addressee, code).length);
      if (fromSpeaker !== fromAddressee) holder = fromSpeaker ? speaker : addressee;
    }
    if (mention.owner === 'named') {
      const matches = [...labelsById].flatMap(([id, labels]) => labels.filter(label =>
        entityLabelStarts(mention.before, label).includes(mention.before.length - label.length))
        .map(({ length }) => ({ id, length }))).sort((left, right) => right.length - left.length);
      const longest = matches.filter(match => match.length === matches[0]?.length);
      const distinct = new Set(longest.map(({ id }) => persons.get(id)?.representative || id));
      if (distinct.size === 1) {
        holder = longest[0].id;
        const possessive = query.slice(0, mention.ownerEnd).match(/(?:的|['’]s)\s*$/u)?.[0] || '';
        nameStart = mention.ownerEnd - possessive.length - longest[0].length;
      }
    }
    const facts = rolesFor(holder, mention.role);
    if (facts.length && nameStart !== undefined) holderSpans.push({ start: nameStart, end: mention.ownerEnd });
    for (const fact of facts) {
      const relationship = repository.getMemory(fact.source_memory_id);
      const ref = fact.counterpart_entity_id;
      const scoped = createPersonFactView(repository, agentId, [ref], { ...view, world: relationship }).people;
      for (const id of scoped.get(ref)?.memberIds || [ref]) {
        if (scoped.has(id)) persons.set(id, scoped.get(id));
        add(id, { ...mention, relationship, referentId: scoped.get(ref)?.representative || ref });
      }
    }
  }
  for (const [id, labels] of labelsById) for (const label of labels) {
    for (const start of entityLabelStarts(query, label)) if (!holderSpans.some(span => start >= span.start && start + label.length <= span.end)) {
      for (const member of groupOf(id)) add(member, { label: label.label, start, end: start + label.length,
        nameEvidence: label.nameEvidence, referentId: persons.get(id)?.representative || id });
    }
  }
  for (const id of explicitIds) {
    const person = persons.get(id);
    for (const member of groupOf(id)) add(member, { label: person?.name || person?.role || '人物',
      start: -1, end: -1, referentId: person?.representative || id, selected: true });
  }
  return { holderSpans, mentions, person: id => persons.get(id), hostBindings: Map.groupBy(hosts, host => host.entity_id),
    rows: [...mentions.keys()].map(id => ({ entity: entity(id), labels: [] })) };
}

export function entitySeedScores(repository, agentId, query, index, { eligibleMemoryIds, nodeById, queryPerspective, view, personEntityIds }) {
  const normalizedQuery = query.normalize("NFKC").toLocaleLowerCase("zh-CN");
  const scores = new Map(), rankingScores = new Map(), topicalRankingScores = new Map();
  const topicalIds = new Set(), sparsePersonMemoryIds = new Set(), namedSpeakerMemoryIds = new Set();
  const matches = [], named = [];
  const { mentions: people, holderSpans, rows, person, hostBindings } = personQueryMentions(
    repository, agentId, normalizedQuery, queryPerspective, view, personEntityIds);
  const roleLabels = [...new Set([...people.values()].flatMap(mentions => mentions.map(mention => mention.lexicalLabel).filter(Boolean)))];
  const lexicalQuery = holderSpans.reduce((text, { start, end }) =>
    text.slice(0, start) + ' '.repeat(end - start) + text.slice(end), normalizedQuery);
  for (const { entity, labels } of [...index, ...rows]) {
    const mentions = [...labels.flatMap(label => entityLabelStarts(normalizedQuery, label)
      .map(start => ({ label: label.label, start, end: start + label.length, entityId: entity.id }))),
    ...(people.get(entity.id) || [])];
    if (mentions.length) named.push({ entity, mentions });
  }
  const references = repository.listEntityMemoryReferences({ agentId, entityIds: named.map(item => item.entity.id),
    statuses: ['active', 'superseded', 'disputed', 'archived'] }).filter(ref => eligibleMemoryIds.has(ref.memoryId));
  const byEntity = new Map();
  for (const reference of references) {
    const links = byEntity.get(reference.entityId) || { direct: [], actor: [] };
    links[reference.source].push(reference.memoryId); byEntity.set(reference.entityId, links);
  }
  for (const { entity, mentions } of named) for (const mention of mentions) {
    const fact = mention.relationship || mention.nameEvidence;
    if (!fact || !eligibleMemoryIds.has(fact.id)) continue;
    const relevant = byEntity.get(entity.id) || { direct: [], actor: [] };
    relevant.direct.push(fact.id);
    byEntity.set(entity.id, relevant);
  }
  const eligible = named.filter(item => byEntity.has(item.entity.id));
  const mentions = eligible.filter(item => item.entity.kind !== 'concept').flatMap(item => item.mentions);
  // A longer declared name owns its mention; a short prefix is not another
  // resolved object. Shared or overlapping mentions retain all candidates.
  const maximalMentions = mentions.filter(mention => !mentions.some(other =>
    other.start <= mention.start && other.end >= mention.end && other.end - other.start > mention.end - mention.start));
  const resolved = maximalMentions.filter(mention => !maximalMentions.some(other => (other.referentId || other.entityId) !== (mention.referentId || mention.entityId)
    && other.start < mention.end && mention.start < other.end));
  const confidence = label => Math.min(1, 0.75 + label.length / Math.max(20, normalizedQuery.length) * 0.25);
  const resolvedByEntity = Map.groupBy(resolved, mention => mention.entityId);
  const entityLabels = new Set(), resolvedPersonLabels = new Set();
  for (const { entity, mentions } of eligible) {
    const resolvedMentions = resolvedByEntity.get(entity.id) || [];
    const explicit = mentions.find(mention => mention.selected || !isPersonEntity(entity) && !mention.relationship && !mention.nameEvidence);
    const visibleNames = resolvedMentions.length ? resolvedMentions : mentions.filter(mention => !mention.relationship);
    const match = explicit || visibleNames[0];
    if (!match) continue;
    const matchedLabel = match.label, score = confidence(matchedLabel);
    const scopedActor = worldActorIdentity(entity);
    const inWorld = (mention, id) => {
      const scope = mention.relationship || mention.nameEvidence;
      const world = scope || (isPersonEntity(entity) && (entity.metadata?.world || {}));
      const node = nodeById.get(id);
      if (!scope && scopedActor && node?.kind === 'utterance'
        && node.world_id === world.worldId && node.world_frame === world.worldFrame
        && node.subject_role === scopedActor.role && node.subject_key === scopedActor.key) return true;
      return !world || memoryWorldsCompatible(world, node, { allowRealSpaces: true });
    };
    const allowed = id => explicit && inWorld(explicit, id) || visibleNames.some(mention => inWorld(mention, id));
    const links = byEntity.get(entity.id);
    const directMemoryIds = links.direct.filter(allowed), actorMemoryIds = links.actor.filter(allowed);
    const memoryIds = [...new Set([...directMemoryIds, ...actorMemoryIds])];
    if (!memoryIds.length) continue;
    const host = ['用户', '助手'].includes(person(entity.id)?.role);
    const hostActors = scopedActor
      ? [{ actor_role: scopedActor.role, actor_key: scopedActor.key }] : hostBindings.get(entity.id) || [];
    const selectivity = isPersonEntity(entity)
      ? 1 - Math.log1p(memoryIds.length) / Math.log1p(eligibleMemoryIds.size + 1)
      : 1 / Math.sqrt(1 + Math.log2(1 + memoryIds.length));
    // An explicit concept label can guide the text search without having its
    // own entity route or contributing another score.
    const lexicalMentions = entity.kind === 'concept' ? mentions : resolvedMentions;
    if (!isPersonEntity(entity)) for (const mention of lexicalMentions) entityLabels.add(mention.label.toLocaleLowerCase('zh-CN'));
    else if (resolvedMentions.length) resolvedPersonLabels.add(matchedLabel);
    for (const memoryId of memoryIds) {
      const ranking = Math.max(0, ...resolvedMentions.filter(mention => inWorld(mention, memoryId))
        .map(mention => confidence(mention.label)));
      if (entity.kind !== 'concept') scores.set(memoryId, Math.max(scores.get(memoryId) || 0, score));
      if (ranking) {
        const node = hostActors.length ? nodeById.get(memoryId) : null;
        const namedSpeaker = node?.kind === 'utterance' && hostActors.some(actor =>
          actor.actor_role === node.subject_role && actor.actor_key === node.subject_key);
        rankingScores.set(memoryId, Math.max(rankingScores.get(memoryId) || 0, ranking * selectivity));
        if (namedSpeaker) namedSpeakerMemoryIds.add(memoryId);
        if (!host) topicalRankingScores.set(memoryId, Math.max(topicalRankingScores.get(memoryId) || 0, ranking * selectivity));
        if (!isPersonEntity(entity)) topicalIds.add(memoryId);
        else if (!host && memoryIds.length <= 12) sparsePersonMemoryIds.add(memoryId);
      }
    }
    matches.push({
      entityId: entity.id,
      kind: entity.kind,
      canonicalName: isPersonEntity(entity) ? person(entity.id)?.name || matchedLabel : entity.canonical_name,
      matchedLabel,
      memoryIds,
      directMemoryIds,
      actorMemoryIds,
    });
  }
  return { scores, rankingScores, topicalRankingScores, matches, topicalIds, sparsePersonMemoryIds, namedSpeakerMemoryIds,
    roleLabels, lexicalQuery, entityLabels: [...entityLabels], resolvedPersonLabels: [...resolvedPersonLabels] };
}
