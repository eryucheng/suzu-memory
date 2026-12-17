import { entityLabelKey, entityLabelOccurs, entityNameKey } from './entity-identity.mjs';
import { eventSourceOf, isActorTemporaryForEventSources } from './event-source-contract.mjs';
import { executionEventSourceView } from './event-source-execution.mjs';
import { isCurrentEvidenceSource } from './memory-input.mjs';
import { expandPersonFacts, personRoleCode, personRoleLabels } from './person-facts.mjs';
import { GENERIC_PERSON_LABELS, stripRolePrefix } from './person-equivalence.mjs';
import { isPersonEntity, personEntity, personWorldCompatible, worldActorIdentity } from './person-storage.mjs';
import { readReportedStateDraft } from './reported-state-policy.mjs';

const hostRoles = { user: '用户', agent: '助手' };
const uniqueNames = names => {
  const seen = new Map();
  for (const name of names) {
    if (!name) continue;
    const key = entityNameKey(name);
    if (!seen.has(key)) seen.set(key, name);
  }
  return [...seen.values()];
};

export function isDisplayLabel(key) {
  const role = stripRolePrefix(key);
  return Boolean(key && role && !GENERIC_PERSON_LABELS.has(key) && !GENERIC_PERSON_LABELS.has(role));
}

export function isObservedName(key) {
  const role = stripRolePrefix(key);
  return Boolean(isDisplayLabel(key) && !personRoleCode(role));
}

export function isReusablePersonName(key) {
  if (!isDisplayLabel(key)) return false;
  if (isObservedName(key)) return true;
  const role = stripRolePrefix(key);
  return Boolean(role && role === key && personRoleCode(role));
}

export function canWitnessObservedName(repository, memory) {
  if (memory.metadata?.eventSourceErased || memory.metadata?.provisional
    || memory.metadata?.stateAnalysisDraft || memory.metadata?.reportedStateSuspendedStatus) return false;
  const proposalId = memory.metadata?.reportedStateProposalId;
  if (proposalId) {
    const proposal = repository.getReportedStateProposal(memory.agent_id, proposalId);
    if (proposal && (proposal.review_state === 'dismissed' || proposal.resultMemoryId && proposal.resultMemoryId !== memory.id)) {
      return false;
    }
  }
  if (memory.state_family === 'identity') {
    const claim = readReportedStateDraft(memory).identityClaim;
    if (['credential', 'restricted'].includes(claim?.sensitivity) || ['name', 'alias'].includes(claim?.identityField)) {
      return false;
    }
  }
  if (memory.state_family === 'relationship') {
    const view = readReportedStateDraft(memory).relationshipView;
    if (view?.polarity === 'denied' || view?.relationType === 'naming') return false;
  }
  return true;
}

function isHostPersonEntity(repository, agentId, entity) {
  const worldActor = worldActorIdentity(entity);
  if (worldActor && Object.hasOwn(hostRoles, worldActor.role)) return true;
  return repository.listActorEntityBindings(agentId, { entityId: entity.id })
    .some(binding => Object.hasOwn(hostRoles, binding.actor_role));
}

/** Resolve visible observed names for person entities from literal spans or non-host active source witnesses. */
export function listObservedPersonNames(repository, agentId, entities, {
  names, world, at, sourceView = executionEventSourceView(repository, agentId),
  includeRoles = false, requireSourceLiteral = true, includeUtterances = true,
} = {}) {
  if (!entities.length || !repository.personStorageEnabled()) return [];
  const requested = names && new Set(names.map(entityNameKey));
  const acceptsLabel = includeRoles ? isDisplayLabel : isObservedName;
  const spans = repository.database.prepare(`SELECT span.memory_id, span.start_utf16, span.end_utf16,
      CASE span.field WHEN 'title' THEN memory.title ELSE memory.content END AS text
    FROM memory_person_spans span CROSS JOIN memory_nodes memory ON memory.id=span.memory_id
    WHERE span.agent_id=? AND span.entity_id=? AND memory.status='active' AND memory.layer<>'provisional'
      AND memory.kind NOT IN ('utterance','topic','episode','topic_or_episode')`);
  const entityNamesQuery = repository.database.prepare(
    'SELECT name_key FROM entity_names WHERE agent_id=? AND entity_id=? ORDER BY name_key',
  );
  let linkedMemoriesQuery = null;
  const linkedMemories = () => linkedMemoriesQuery ||= repository.database.prepare(`
    SELECT memory.id, (memory.kind = 'utterance') AS is_utterance,
      MAX(ref.direct) AS has_direct,
      json_group_array(CASE WHEN ref.direct = 0 THEN json_array(ref.actor_role, ref.actor_key) END) AS actor_refs
    FROM (
      SELECT span.memory_id, 1 AS direct, '' AS actor_role, '' AS actor_key
      FROM memory_person_spans span WHERE span.agent_id=? AND span.entity_id=?
      UNION
      SELECT link.memory_id, 1 AS direct, '' AS actor_role, '' AS actor_key
      FROM memory_entities link WHERE link.entity_id=?
      UNION
      SELECT role.memory_id, 0 AS direct, role.actor_role, role.actor_key
      FROM actor_entity_bindings binding
      JOIN memory_actor_roles role ON role.agent_id=binding.agent_id
        AND role.actor_role=binding.actor_role AND role.actor_key=binding.actor_key
      WHERE binding.agent_id=? AND binding.entity_id=?
    ) ref
    JOIN memory_nodes memory ON memory.id=ref.memory_id
    WHERE memory.agent_id=? AND memory.status='active' AND memory.layer<>'provisional'
      ${includeUtterances ? '' : "AND memory.kind<>'utterance'"}
    GROUP BY memory.id
    ORDER BY is_utterance ASC, memory.id ASC
  `);
  return entities.flatMap(entity => {
    if (!isPersonEntity(entity) || world && !personWorldCompatible(world, entity.metadata?.world || {})) return [];
    const idKey = entityNameKey(entity.id);
    const storedNameKeys = entityNamesQuery.all(agentId, entity.id).map(row => row.name_key);
    const labels = uniqueNames([entity.canonical_name, ...(entity.aliases || []), ...storedNameKeys]).filter(label => {
      const key = entityNameKey(label);
      return key && key !== idKey && acceptsLabel(key);
    });
    const matchingLabels = requested ? labels.filter(label => requested.has(entityNameKey(label))) : labels;
    if (!matchingLabels.length) return [];
    const remaining = new Set(matchingLabels.map(entityNameKey));
    const witnesses = new Map();
    const directKeys = new Set();
    for (const span of spans.iterate(agentId, entity.id)) {
      const key = entityNameKey(span.text.slice(span.start_utf16, span.end_utf16));
      if (!remaining.has(key)) continue;
      const memory = repository.getMemory(span.memory_id);
      if (!memory || !canWitnessObservedName(repository, memory)
        || world && !personWorldCompatible(world, memory)
        || sourceView && !sourceView.allows(memory)
        || at != null && !(Date.parse(memory.known_at || memory.recorded_at) <= at)) continue;
      const label = entityLabelKey(key);
      const supported = repository.listMemorySources(memory.id).some(source => isCurrentEvidenceSource(memory, source)
        && !source.metadata?.eventSourceErased && (!sourceView || sourceView.sourceIds.has(source.id))
        && (at == null || Date.parse(source.known_at || source.occurred_at || source.recorded_at) <= at)
        && (!requireSourceLiteral || entityLabelOccurs(entityLabelKey(source.content), label))
        && repository.isCurrentReviewSource(agentId, source.id));
      if (!supported) continue;
      witnesses.set(key, memory);
      directKeys.add(key);
      remaining.delete(key);
      if (!remaining.size) break;
    }
    if (requireSourceLiteral && remaining.size && !isHostPersonEntity(repository, agentId, entity)) {
      const allLabelEntries = labels.map(label => ({ key: entityNameKey(label), labelKey: entityLabelKey(label) }));
      for (const { id: memoryId, has_direct: hasDirect, actor_refs: actorRefsJson } of linkedMemories().iterate(agentId, entity.id, entity.id, agentId, entity.id, agentId)) {
        const memory = repository.getMemory(memoryId);
        if (!memory || !canWitnessObservedName(repository, memory)
          || world && !personWorldCompatible(world, memory)
          || sourceView && !sourceView.allows(memory)
          || at != null && !(Date.parse(memory.known_at || memory.recorded_at) <= at)) continue;
        const activeSources = repository.listMemorySources(memory.id).filter(source => isCurrentEvidenceSource(memory, source)
          && !source.metadata?.eventSourceErased && (!sourceView || sourceView.sourceIds.has(source.id))
          && (at == null || Date.parse(source.known_at || source.occurred_at || source.recorded_at) <= at)
          && repository.isCurrentReviewSource(agentId, source.id));
        if (!activeSources.length) continue;
        if (!hasDirect) {
          const eventSources = [eventSourceOf(memory), ...activeSources.map(eventSourceOf)].filter(Boolean);
          const actorRefs = JSON.parse(actorRefsJson).filter(Boolean);
          if (actorRefs.length && actorRefs.every(([actorRole, actorKey]) =>
            isActorTemporaryForEventSources(eventSources, actorRole, actorKey))) continue;
        }
        const sourceTextKeys = activeSources.map(source => entityLabelKey(source.content));
        const sourceMatchedKeys = new Set();
        for (const { key, labelKey } of allLabelEntries) {
          if (sourceTextKeys.some(textKey => entityLabelOccurs(textKey, labelKey))) {
            sourceMatchedKeys.add(key);
          }
        }
        if (!sourceMatchedKeys.size) continue;
        for (const key of remaining) {
          witnesses.set(key, memory);
          if (sourceMatchedKeys.has(key)) directKeys.add(key);
        }
        break;
      }
    }
    const direct = [];
    const expanded = [];
    for (const label of matchingLabels) {
      const key = entityNameKey(label);
      const memory = witnesses.get(key);
      if (!memory) continue;
      (directKeys.has(key) ? direct : expanded).push({ entityId: entity.id, label, memory });
    }
    return [...direct, ...expanded];
  });
}

export function createPersonFactView(repository, agentId, ids, options) {
  const { entityIds, facts } = expandPersonFacts(repository, agentId, ids, options);
  const people = new Map();
  const names = Map.groupBy(facts.filter(fact => fact.fact_kind === 'name'), fact => fact.holder_entity_id);
  const neighbors = new Map([...entityIds].map(id => [id, new Set()]));
  for (const fact of facts) if (fact.fact_kind === 'same_person') {
    neighbors.get(fact.holder_entity_id).add(fact.counterpart_entity_id);
    neighbors.get(fact.counterpart_entity_id).add(fact.holder_entity_id);
  }
  const describe = (members, ambiguous = false) => {
    const hosts = members.flatMap(member => member.bindings);
    const ordered = members.slice().sort((a, b) => a.entity.created_at.localeCompare(b.entity.created_at)
      || a.entity.id.localeCompare(b.entity.id));
    const representative = hosts[0]?.entity_id || ordered[0].entity.id;
    const labels = members.flatMap(member => names.get(member.entity.id) || []);
    const reported = uniqueNames(labels.filter(fact => fact.dimension === 'name').map(fact => fact.name_text));
    const counterpart = uniqueNames(labels.filter(fact => fact.dimension === 'counterpart_name').map(fact => fact.name_text));
    const hostNames = uniqueNames(hosts.map(binding => binding.display_name));
    const candidates = reported.length ? reported : counterpart.length ? counterpart : hostNames;
    const name = candidates.length === 1 ? candidates[0] : '';
    const aliases = uniqueNames(labels.filter(fact => fact.dimension === 'alias').map(fact => fact.name_text));
    const observed = options?.includeObservedNames && !candidates.length && !ambiguous
      ? uniqueNames(members.map(({ entity }) =>
        listObservedPersonNames(repository, agentId, [entity], options)[0]?.label
        || listObservedPersonNames(repository, agentId, [entity], { ...options, requireSourceLiteral: false, includeRoles: true })[0]?.label))
      : [];
    const person = { representative, memberIds: ordered.map(member => member.entity.id), name, aliases,
      ...(observed.length === 1 && { observedName: observed[0] }),
      role: hostRoles[hosts[0]?.actor_role] || '人物', ambiguous: ambiguous || candidates.length > 1 };
    for (const member of members) people.set(member.entity.id, person);
  };
  const visited = new Set();
  for (const id of entityIds) {
    if (visited.has(id)) continue;
    const group = new Set([id]);
    for (const member of group) {
      visited.add(member);
      for (const neighbor of neighbors.get(member)) group.add(neighbor);
    }
    const members = [...group].flatMap(entityId => {
      const entity = personEntity(repository, agentId, entityId, options?.world);
      if (!entity) return [];
      const bindings = repository.listActorEntityBindings(agentId, { entityId })
        .filter(binding => Object.hasOwn(hostRoles, binding.actor_role));
      const actor = !bindings.length && worldActorIdentity(entity);
      if (actor) bindings.push({ actor_role: actor.role, entity_id: entity.id, display_name: entity.canonical_name });
      return [{ entity, bindings }];
    });
    if (members.flatMap(member => member.bindings).length > 1) {
      for (const member of members) describe([member], true);
    } else if (members.length) describe(members);
  }
  return { people, facts };
}

export function visiblePersonRoleLabels({ people, facts }, holderId, language) {
  const roles = new Map();
  if (!holderId) return roles;
  const speaker = people.get(holderId)?.representative || holderId;
  for (const fact of facts) {
    const holder = people.get(fact.holder_entity_id)?.representative || fact.holder_entity_id;
    const counterpart = people.get(fact.counterpart_entity_id)?.representative;
    if (holder !== speaker || !counterpart || !fact.role_code
      || fact.direction !== 'holder_to_counterpart' || fact.polarity !== 'affirmed') continue;
    const codes = roles.get(counterpart) || new Set();
    codes.add(fact.role_code);
    roles.set(counterpart, codes);
  }
  return new Map([...roles].flatMap(([id, codes]) => {
    if (codes.size !== 1) return [];
    const [code] = codes;
    const label = language === 'en' ? code.replaceAll('_', ' ') : personRoleLabels(code)[0];
    return label ? [[id, label]] : [];
  }));
}
