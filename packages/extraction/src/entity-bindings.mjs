import { createHash } from 'node:crypto';
import { actorEntityId, boundActorEntity, entityNameKey, entityNameKeys, memoryWorldScope, memoryWorldsCompatible,
  normalizedEntityName, personEntity, personWorldKey } from '@suzu-memory/core';
import { anchorExtractionPerson } from './person-model.mjs';

const personal = new Set(['user', 'agent', 'other']);
const realWorldKey = personWorldKey({});
const personalMention = entity => ['person', 'agent'].includes(entity.kind);
const idFor = (...parts) => 'entity-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);

const qualifiers = mention => mention.aliases.map(entityNameKey).filter(name => name !== entityNameKey(mention.name));
const unresolved = entity => entity.metadata?.resolution === 'unresolved';

function resolveNonPersonDeclaration(matches, mention, used, sameScope) {
  const aliases = qualifiers(mention);
  const name = entityNameKey(mention.name);
  const matchingAlias = (entity, keys) => entityNameKeys(entity).some(label => keys.includes(label));
  const specific = matches.filter(entity => matchingAlias(entity, aliases));
  const candidates = specific.length ? specific : matches.filter(entity => {
    if (!aliases.length || unresolved(entity)) return true;
    // A positive qualifier can reserve an entity for a distinct declaration.
    // Repeating the same name or qualifier can use the same entity again.
    const distinctPeer = [...sameScope.values()].some(peer => peer.ref !== mention.ref && peer.kind === mention.kind
      && entityNameKey(peer.name) === name && matchingAlias(entity, qualifiers(peer)));
    return !distinctPeer && (!used.has(entity.id) || !entityNameKeys(entity).some(label => label !== name));
  });
  if (candidates.length <= 1) return { entity: candidates[0], ambiguous: false };
  const confirmed = candidates.filter(entity => !unresolved(entity));
  if (confirmed.length === 1) return { entity: confirmed[0], ambiguous: false };
  // Ambiguous mentions reuse a stable placeholder across batches.
  return { ambiguous: true, entity: candidates.find(entity => unresolved(entity) && entityNameKey(entity.canonical_name) === name) };
}

/** Personal declarations are bound by source coordinates. Other entities keep their scoped declaration bindings. */
export function createExtractionEntityBinder(repository, agentId, candidates, participants = [], batchId = '', sourceByRef = new Map()) {
  const otherDeclarations = candidates.flatMap(candidate => (candidate.entityMentions || []).filter(mention => !personalMention(mention)));
  const entities = otherDeclarations.length ? repository.findEntitiesByNames({ agentId,
    names: otherDeclarations.flatMap(entity => [entity.name, ...entity.aliases]) }).filter(entity => !personalMention(entity)) : [];
  const persisted = otherDeclarations.length ? repository.listIngestionEntityBindings({ agentId, batchId,
    entityScopes: candidates.map(candidate => candidate.entityScope).filter(Boolean) }) : [];
  const nonPersonBindings = new Map(persisted.map(({ scope, ref, entity }) => [scope + ':' + ref, entity]));
  const actors = new Map(), usedByScope = new Map(), declarationsByScope = new Map();
  const actorKey = (role, key) => role + '\u001f' + key;
  const byActor = new Map(participants.map(person => [actorKey(person.actorRole, person.actorKey), person]));
  const actorsByWorld = new Map();
  for (const candidate of candidates) {
    const declarations = declarationsByScope.get(candidate.entityScope) || new Map();
    for (const mention of candidate.entityMentions || []) if (!personalMention(mention)) declarations.set(mention.ref, mention);
    declarationsByScope.set(candidate.entityScope, declarations);
  }
  for (const binding of persisted) {
    if (!usedByScope.has(binding.scope)) usedByScope.set(binding.scope, new Set());
    usedByScope.get(binding.scope).add(binding.entity.id);
  }
  const actorEntity = (role, key, name, world) => {
    if (!personal.has(role) || !key || !name) return null;
    const participant = byActor.get(actorKey(role, key));
    const scope = participant && world;
    const cacheKey = JSON.stringify([role, key, scope && personWorldKey(scope)]);
    if (!actors.has(cacheKey)) {
      const displayName = participant?.name || name;
      let entity;
      if (scope) {
        const existing = boundActorEntity(repository, agentId, role, key, scope);
        const canonicalName = normalizedEntityName(displayName);
        entity = existing?.canonical_name === canonicalName ? existing : repository.upsertEntity({
          id: existing?.id || actorEntityId(agentId, role, key, scope), agentId,
          kind: existing?.kind || (role === 'agent' ? 'agent' : 'person'), canonicalName,
          metadata: { actorRole: role, actorKey: key, world: scope },
        });
        if (existing && entity !== existing) repository.queuePersonProjection({ agentId, entityId: entity.id });
      } else {
        entity = repository.ensureActorEntity({ agentId, actorRole: role, actorKey: key,
          displayName, provenance: 'extraction-reference' }).entity;
      }
      actors.set(cacheKey, entity);
    }
    return actors.get(cacheKey);
  };
  return (candidate, world) => {
    const namespace = JSON.stringify([batchId, candidate.entityScope || '', world]);
    const refs = new Map(), mentionBindings = [];
    if (!usedByScope.has(namespace)) usedByScope.set(namespace, new Set());
    const reserved = usedByScope.get(namespace);
    const nonPersonRefs = {};
    const messages = candidate.sourceRefs.map(ref => sourceByRef.get(ref)?.message).filter(Boolean);
    const worldKey = personWorldKey(world);
    const actorWorld = worldKey !== realWorldKey && messages.some(message => personWorldKey(message) === worldKey)
      ? memoryWorldScope(world) : null;
    for (let mention of candidate.entityMentions || []) {
      let entity;
      if (personalMention(mention)) {
        if (!mention.entityId) mention = anchorExtractionPerson(mention, {
          candidate, sources: messages, findMessage: ref => sourceByRef.get(ref)?.message, agentId,
        });
        entity = personEntity(repository, agentId, mention.entityId, world);
        if (!entity && !mention.known) {
          entity = repository.upsertEntity({ id: mention.entityId, agentId, kind: mention.kind, canonicalName: mention.name,
            metadata: { world }, aliases: mention.aliases });
        }
        if (!entity) throw new RangeError('Person declaration is outside the evidence world.');
        mentionBindings.push({ entityId: entity.id, sourceRef: mention.evidence?.sourceRef });
      } else {
        const key = namespace + ':' + mention.ref;
        const names = new Set([mention.name, ...mention.aliases].map(entityNameKey));
        const same = entities.filter(item => item.kind === mention.kind && entityNameKeys(item).some(name => names.has(name))
          && memoryWorldsCompatible(world, item.metadata?.world || {}, { allowRealSpaces: true }));
        entity = nonPersonBindings.get(key);
        if (!entity) {
          const choice = resolveNonPersonDeclaration(same, mention, reserved, declarationsByScope.get(candidate.entityScope));
          entity = choice.entity;
          if (!entity) {
            const id = choice.ambiguous ? idFor(agentId, 'unresolved', mention.kind, entityNameKey(mention.name), world) : idFor(agentId, key);
            entity = repository.upsertEntity({ id, agentId, kind: mention.kind, canonicalName: mention.name,
              aliases: choice.ambiguous ? [] : mention.aliases,
              metadata: { world, ...(choice.ambiguous && { resolution: 'unresolved' }) } });
            entities.push(entity);
          }
        }
        if (!unresolved(entity) && [mention.name, ...mention.aliases].some(name => !entityNameKeys(entity).includes(entityNameKey(name)))) {
          entity = repository.upsertEntity({ id: entity.id, agentId, kind: entity.kind, canonicalName: entity.canonical_name,
            aliases: [mention.name, ...mention.aliases], metadata: { ...entity.metadata, world: entity.metadata?.world || world } });
          entities[entities.findIndex(item => item.id === entity.id)] = entity;
        }
        nonPersonBindings.set(key, entity);
        nonPersonRefs[mention.ref] = entity.id;
        reserved.add(entity.id);
        mentionBindings.push({ entityId: entity.id, labels: [mention.name, ...mention.aliases] });
      }
      refs.set(mention.ref, entity);
    }
    const linked = new Set([...refs.values()].map(entity => entity.id));
    const sourcePeople = new Map();
    for (const { role, key, name, entityId } of candidate.sourcePeople || []) {
      const entity = actorEntity(role, key, name, null);
      if (entity?.id !== entityId) throw new RangeError('Source participant binding changed during extraction.');
      sourcePeople.set(entity.id, entity);
      linked.add(entity.id);
    }
    function bindPerson(role, key, name, ref, entityId) {
      const declared = refs.get(ref);
      if (declared) {
        const actorKey = 'entity:' + declared.id;
        repository.bindActorEntity({ agentId, actorRole: 'other', actorKey, entityId: declared.id,
          displayName: name, provenance: 'extraction-entity-reference' });
        return { role: 'other', key: actorKey, entity: declared };
      }
      const entity = sourcePeople.get(entityId) || actorEntity(role, key, name, actorWorld);
      if (entity) linked.add(entity.id);
      return { role, key, entity };
    }
    const subject = bindPerson(candidate.subjectRole, candidate.subjectKey, candidate.subjectName, candidate.subjectEntityRef, candidate.subjectEntityId);
    const actorRoles = candidate.actorRoles.map(({ entityRef, ...actor }) => {
      const fixed = bindPerson(actor.actorRole, actor.actorKey, actor.actorName || actor.metadata?.actorName, entityRef, actor.entityId);
      return { ...actor, actorRole: fixed.role, actorKey: fixed.key, ...(fixed.entity && { entityId: fixed.entity.id }) };
    });
    const stateTarget = candidate.stateTarget && { ...candidate.stateTarget };
    for (const prefix of ['object', 'counterpart', 'trigger']) {
      if (!stateTarget || !Object.hasOwn(stateTarget, prefix + 'Role')) continue;
      const ref = stateTarget[prefix + 'EntityRef'];
      const declared = refs.get(ref);
      const fixed = stateTarget[prefix + 'Role'] === 'world' ? { entity: declared }
        : bindPerson(stateTarget[prefix + 'Role'], stateTarget[prefix + 'Key'], stateTarget[prefix + 'Name'], ref, stateTarget[prefix + 'EntityId']);
      delete stateTarget[prefix + 'EntityRef'];
      if (fixed.entity) {
        stateTarget[prefix + 'EntityId'] = fixed.entity.id;
        stateTarget[prefix + 'Kind'] = fixed.entity.kind;
      }
      if (fixed.role) {
        stateTarget[prefix + 'Role'] = fixed.role;
        stateTarget[prefix + 'Key'] = fixed.key;
      }
    }
    for (const { entity_id: id } of Object.values(candidate.personSpans || {}).flat()) {
      let entity = personEntity(repository, agentId, id, world);
      if (!entity) {
        const key = personWorldKey(actorWorld || {});
        if (!actorsByWorld.has(key)) actorsByWorld.set(key, new Map(participants.map(person => [
          actorEntityId(agentId, person.actorRole, person.actorKey, actorWorld), person,
        ])));
        const host = actorsByWorld.get(key).get(id);
        if (host) {
          actorEntity(host.actorRole, host.actorKey, host.name, actorWorld);
          entity = personEntity(repository, agentId, id, world);
        }
      }
      if (!entity) throw new RangeError('Person reference is outside the evidence world.');
    }
    const { subjectEntityRef, entityMentions, ...stored } = candidate;
    return { ...stored, subjectRole: subject.role, subjectKey: subject.key,
      ...(subject.entity && { subjectEntityId: subject.entity.id }), actorRoles,
      ...(stateTarget && { stateTarget }), entityIds: [...linked], entityMentionEvidence: mentionBindings,
      ...(Object.keys(nonPersonRefs).length && { entityBindingScope: namespace, entityBindings: nonPersonRefs }) };
  };
}
