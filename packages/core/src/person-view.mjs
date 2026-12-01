import { entityLabelKey, entityLabelOccurs, entityNameKey } from './entity-identity.mjs';
import { executionEventSourceView } from './event-source-execution.mjs';
import { isCurrentEvidenceSource } from './memory-input.mjs';
import { expandPersonFacts, personRoleCode, personRoleLabels } from './person-facts.mjs';
import { isPersonEntity, personEntity, personWorldCompatible, worldActorIdentity } from './person-storage.mjs';

const hostRoles = { user: '用户', agent: '助手' };
const uniqueNames = names => [...new Map(names.filter(Boolean).map(name => [entityNameKey(name), name])).values()];

const genericLabels = new Set(['人物', '用户', '助手', '身份待确认', '爸妈', '父母']);

function isObservedName(key) {
  const role = key.replace(/^(?:[我你他她](?:家)?的?|(?:my|your|his|her|their)\s+)/u, '');
  return key && role && !genericLabels.has(role) && !personRoleCode(role);
}

/** An archived literal span can identify a mention before a formal name is known. */
export function listObservedPersonNames(repository, agentId, entities, {
  names, world, at, sourceView = executionEventSourceView(repository, agentId),
} = {}) {
  if (!entities.length || !repository.personStorageEnabled()) return [];
  const requested = names && new Set(names.map(entityNameKey));
  const spans = repository.database.prepare(`SELECT span.memory_id, span.start_utf16, span.end_utf16,
      CASE span.field WHEN 'title' THEN memory.title ELSE memory.content END AS text
    FROM memory_person_spans span CROSS JOIN memory_nodes memory ON memory.id=span.memory_id
    WHERE span.agent_id=? AND span.entity_id=? AND memory.status='active' AND memory.layer<>'provisional'
      AND memory.state_family='not_applicable' AND memory.kind NOT IN ('utterance','topic','episode','topic_or_episode')`);
  return entities.flatMap(entity => {
    if (!isPersonEntity(entity) || world && !personWorldCompatible(world, entity.metadata?.world || {})) return [];
    const labels = uniqueNames([entity.canonical_name, ...entity.aliases]).filter(label => {
      const key = entityNameKey(label);
      return (!requested || requested.has(key)) && isObservedName(key);
    });
    if (!labels.length) return [];
    const remaining = new Set(labels.map(entityNameKey));
    const witnesses = new Map();
    for (const span of spans.iterate(agentId, entity.id)) {
      const key = entityNameKey(span.text.slice(span.start_utf16, span.end_utf16));
      if (!remaining.has(key)) continue;
      const memory = repository.getMemory(span.memory_id);
      if (memory.metadata?.eventSourceErased || memory.metadata?.provisional
        || world && !personWorldCompatible(world, memory)
        || sourceView && !sourceView.allows(memory)
        || at != null && !(Date.parse(memory.known_at || memory.recorded_at) <= at)) continue;
      const label = entityLabelKey(key);
      const supported = repository.listMemorySources(memory.id).some(source => isCurrentEvidenceSource(memory, source)
        && !source.metadata?.eventSourceErased && (!sourceView || sourceView.sourceIds.has(source.id))
        && (at == null || Date.parse(source.known_at || source.occurred_at || source.recorded_at) <= at)
        && entityLabelOccurs(entityLabelKey(source.content), label)
        && repository.isCurrentReviewSource(agentId, source.id));
      if (!supported) continue;
      witnesses.set(key, memory);
      remaining.delete(key);
      if (!remaining.size) break;
    }
    return labels.flatMap(label => {
      const memory = witnesses.get(entityNameKey(label));
      return memory ? [{ entityId: entity.id, label, memory }] : [];
    });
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
      ? uniqueNames(members.map(({ entity }) => listObservedPersonNames(repository, agentId, [entity], options)[0]?.label)) : [];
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
