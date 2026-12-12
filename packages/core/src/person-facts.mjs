import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { entityLabelKey, entityLabelOccurs, entityNameKey } from './entity-identity.mjs';
import { executionEventSourceView } from './event-source-execution.mjs';
import { KINSHIP_ROLE_ALIASES } from './kinship-roles.mjs';
import { reportedStateEvidenceAvailable } from './evidence-source-helpers.mjs';
import { personEntity, personFactSourceVersion, personWorldCompatible, personWorldKey, worldActorEntity } from './person-storage.mjs';
import { readReportedStateDraft } from './reported-state-evidence-review.mjs';
import { hasSamePersonWitness } from './person-equivalence.mjs';

const clean = value => typeof value === 'string' ? value.trim() : '';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const roles = new Map([...KINSHIP_ROLE_ALIASES].flatMap(([role, aliases]) => {
  const code = role.replaceAll(' ', '_');
  return [code, role, ...aliases].map(alias => [entityNameKey(alias), code]);
}));
export const personRoleCode = value => roles.get(entityNameKey(value)) || '';
export const personRoleLabels = code => KINSHIP_ROLE_ALIASES.get(code.replaceAll('_', ' ')) || [];

export function ownsPersonFacts(memory) {
  return memory?.representation_layer === 'reported' && ['identity', 'relationship'].includes(memory.state_family);
}

function actorEndpoint(repository, memory, role, key, entityId, { oldEndpoint = false } = {}) {
  if (!['user', 'agent', 'other'].includes(role) || !key) return null;
  const bound = worldActorEntity(repository, memory.agent_id, role, key, memory)?.id
    || repository.getActorEntityBinding({ agentId: memory.agent_id, actorRole: role, actorKey: key })?.entity_id;
  if (bound && entityId && bound !== entityId) return null;
  const oldId = oldEndpoint && role === 'other' && key?.startsWith('entity:') ? key.slice(7) : '';
  return personEntity(repository, memory.agent_id, entityId || bound || oldId, memory);
}

/** Resolve stable endpoints at state publication. Older endpoint keys remain usable during conversion. */
export function normalizePersonStateDraft(repository, memory, draft, { legacyRoleCode } = {}) {
  const holder = actorEndpoint(repository, memory, memory.subject_role, memory.subject_key, draft.holderEntityId);
  if (!holder) return draft;
  const normalized = { ...draft, holderEntityId: holder.id };
  const counterpart = draft.counterpart;
  if (!counterpart || !draft.relationshipView) return normalized;
  const end = actorEndpoint(repository, memory, counterpart.role, counterpart.key, counterpart.entityId, { oldEndpoint: true });
  if (!end || holder.id === end.id) return normalized;
  normalized.counterpart = { ...counterpart, entityId: end.id };
  const view = draft.relationshipView;
  if (view.relationType === 'role') {
    const roleCode = personRoleCode(view.roleCode || view.label)
      || (!view.roleCode && legacyRoleCode?.({ memory, holder, counterpart, view, end }));
    if (roleCode) normalized.relationshipView = { ...view, roleCode };
  }
  return normalized;
}

function* readPersonFactEvidence(repository, memory, details) {
  const draft = readReportedStateDraft(memory);
  const expectsObservation = Boolean(draft.evidenceObservationIds?.length
    || memory.state_family === 'relationship' && memory.metadata.reportedStateProposalId);
  const statement = repository.database.prepare(`SELECT source.id, ${details ? 'source.content,' : ''} source.content_hash, source.revision_id,
      source.occurred_at, source.known_at, source.speaker, source.world_id, source.world_frame,
      json_extract(source.metadata_json,'$.reality') AS reality,
      observation.id AS observation_id, ${details ? `observation.memory_id AS evidence_memory_id, observation.observation_hash,
      observation.effective_direction, CASE WHEN json_type(observation.payload_json,'$.stateJudgment')='object'
        THEN json_extract(observation.payload_json,'$.stateJudgment') END AS judgment_json,
      json_type(observation.payload_json,'$.personSourceVersions') IS 'array' AS versioned_observation,` : ''}
      json_extract(link.metadata_json,'$.personFactSourceVersion') AS recorded_version
      ${details ? ", MAX(json_extract(link.metadata_json,'$.personFactSamePersonWitness')) AS published_witness" : ''}
    FROM memory_sources link JOIN source_records source ON source.id=link.source_id AND source.agent_id=?
    JOIN memory_nodes report ON report.id=link.memory_id AND report.agent_id=source.agent_id
    LEFT JOIN memory_state_evidence_observations observation ON observation.id=json_extract(link.metadata_json,'$.observationId')
      AND observation.agent_id=report.agent_id AND observation.state_family=report.state_family
      AND observation.subject_role=report.subject_role AND observation.subject_key=report.subject_key
      AND observation.canonical_key=report.canonical_key AND observation.lifecycle='current' AND observation.qualification='qualified'
      AND json_extract(observation.scope_json,'$.currentRepresentationLayer')='reported'
    WHERE link.memory_id=? AND source.lifecycle='active' AND ${reportedStateEvidenceAvailable('link')}
      AND (json_extract(link.metadata_json,'$.reportedStateProposalId') IS NULL OR EXISTS (
        SELECT 1 FROM memory_reported_state_proposals owner JOIN memory_reported_state_proposal_observations evidence
          ON evidence.proposal_id=owner.id AND evidence.agent_id=owner.agent_id AND evidence.observation_id=observation.id
        WHERE owner.id=json_extract(link.metadata_json,'$.reportedStateProposalId') AND owner.agent_id=source.agent_id
          AND owner.result_memory_id=report.id AND owner.review_state IN ('pending','accepted')
      ))
      AND ((NOT ? AND json_extract(link.metadata_json,'$.observationId') IS NULL AND NOT EXISTS (
        SELECT 1 FROM memory_sources other WHERE other.memory_id=link.memory_id
          AND json_type(other.metadata_json,'$.observationId')='text'
      )) OR (observation.id IS NOT NULL AND EXISTS (
        SELECT 1 FROM memory_state_observation_sources support
        JOIN memory_nodes material ON material.id=observation.memory_id AND material.agent_id=report.agent_id AND material.status<>'deleted'
        JOIN memory_sources direct ON direct.memory_id=material.id AND direct.source_id=support.source_id
        WHERE support.observation_id=observation.id AND support.agent_id=report.agent_id AND support.source_id=source.id
      ) AND (json_type(observation.payload_json,'$.personSourceVersions') IS NULL OR EXISTS (
        SELECT 1 FROM json_each(observation.payload_json,'$.personSourceVersions') version
        WHERE json_extract(version.value,'$.sourceId')=source.id
          AND json_extract(version.value,'$.version')=json_extract(link.metadata_json,'$.personFactSourceVersion')
      ))))
    ${details ? 'GROUP BY source.id, observation_id, recorded_version ORDER BY source.id, observation_id' : ''}`);
  const parameters = [memory.agent_id, memory.id, Number(expectsObservation)];
  for (const { judgment_json, ...source } of statement.iterate?.(...parameters) ?? statement.all(...parameters)) {
    if (source.recorded_version !== personFactSourceVersion(source) || !personWorldCompatible(memory, source)
      || !repository.isCurrentReviewSource(memory.agent_id, source.id)) continue;
    yield details ? { ...source, judgment: JSON.parse(judgment_json) } : source;
  }
}

export const personFactEvidence = (repository, memory) => [...readPersonFactEvidence(repository, memory, true)];

export function isAffirmativePersonEvidence(source) {
  const sourceIds = source.judgment?.sourceIds;
  return Boolean(source.observation_id && source.effective_direction === 'support' && source.judgment?.stance === 'affirm'
    && (sourceIds === undefined || (Array.isArray(sourceIds) && sourceIds.includes(source.id))));
}

export function personIdentityValueSupported(source, value, { single = false } = {}) {
  if (!isAffirmativePersonEvidence(source)) return false;
  const key = entityNameKey(value);
  const { values, value: observed } = source.judgment;
  if (Array.isArray(values) && values.length) return values.some(item => item?.stance === 'affirm'
    && Array.isArray(item.sourceIds) && item.sourceIds.includes(source.id)
    && entityNameKey(item.value) === key);
  return observed ? entityNameKey(observed) === key : single;
}

function stateCanSupplyFacts(memory) {
  return ownsPersonFacts(memory) && memory.layer !== 'provisional' && !memory.metadata?.stateAnalysisDraft
    && !memory.metadata?.reportedStateSuspendedStatus && !memory.metadata?.eventSourceErased
    && (memory.status === 'active' && ['current', 'timeless'].includes(memory.temporal_state)
      || memory.status === 'superseded' && Boolean(memory.valid_to));
}

export function personRoleUnambiguous(repository, memory, holderId, counterpartId, roleCode) {
  return listPersonFacts(repository, memory.agent_id, { holderEntityId: holderId, roleCode, world: memory, sourceView: null })
    .every(fact => fact.counterpart_entity_id === counterpartId);
}

function equivalenceEvidence(repository, memory, draft, holder, counterpart, other, source, publishWitness) {
  const witness = draft.samePerson;
  if (!source.versioned_observation || !isAffirmativePersonEvidence(source)
    || witness.sourceId !== source.id || !Array.isArray(witness.anchors) || witness.anchors.length !== 2
    || witness.anchors.some(anchor => !anchor || typeof anchor !== 'object')) return false;
  // A publication binds the source ranges to these endpoints for this report.
  const receipt = hash([memory.id, memory.subject_role, memory.subject_key, personWorldKey(memory), holder.id,
    counterpart.id, other.id, draft.relationshipView.namingType, entityNameKey(draft.relationshipView.valueText),
    witness.anchors.map(anchor => [anchor.start_utf16, anchor.end_utf16, anchor.entity_id]), source.recorded_version, source.observation_hash]);
  if (source.published_witness === receipt) return true;
  if (!publishWitness || !hasSamePersonWitness(repository, memory, draft, counterpart, other, source, {
    roleIsUnambiguous: (entityId, role) => personRoleUnambiguous(repository, memory, holder.id, entityId, role),
    hasRoleFact: (entityId, role) => listPersonFacts(repository, memory.agent_id, {
      holderEntityId: holder.id, roleCode: role, world: memory, sourceView: null,
    }).some(fact => fact.counterpart_entity_id === entityId),
    findNamedEntityIds: label => listPersonFacts(repository, memory.agent_id, {
      name: label, world: memory, sourceView: null,
    }).filter(fact => fact.fact_kind === 'name' && ['name', 'alias', 'counterpart_name'].includes(fact.dimension))
      .map(fact => fact.holder_entity_id),
  })) return false;
  repository.database.prepare(`UPDATE memory_sources SET metadata_json=json_set(metadata_json,'$.personFactSamePersonWitness',?)
    WHERE memory_id=? AND source_id=? AND json_extract(metadata_json,'$.personFactSourceVersion')=?
      AND json_extract(metadata_json,'$.observationId')=?`)
    .run(receipt, memory.id, source.id, source.recorded_version, source.observation_id);
  return true;
}

export function projectPersonFacts(repository, memory, { sourceView, evidenceFilter = () => true, publishWitness = false } = {}) {
  if (!stateCanSupplyFacts(memory)) return [];
  const owner = memory.metadata.reportedStateProposalId && repository.getReportedStateProposal(memory.agent_id, memory.metadata.reportedStateProposalId);
  if (owner && (owner.review_state === 'dismissed' || owner.resultMemoryId && owner.resultMemoryId !== memory.id)) return [];
  const draft = normalizePersonStateDraft(repository, memory, readReportedStateDraft(memory));
  const holder = actorEndpoint(repository, memory, memory.subject_role, memory.subject_key, draft.holderEntityId);
  if (!holder) return [];
  const view = draft.relationshipView;
  const naming = view?.relationType === 'naming' && ['counterpart_name', 'same_person'].includes(view.namingType);
  const needsDetails = memory.state_family === 'identity' || naming;
  const evidence = [];
  for (const source of readPersonFactEvidence(repository, memory, needsDetails)) {
    if (!evidenceFilter(source) || sourceView && (!sourceView.sourceIds.has(source.id)
      || source.observation_id && !sourceView.observationIds?.has(source.observation_id))) continue;
    evidence.push(source);
    if (!needsDetails) break;
  }
  if (!evidence.length) return [];
  const rows = new Map();
  const add = (kind, first, second, dimension, { roleCode = '', name = '', basis = evidence, direction = '', polarity = '' } = {}) => {
    const key = entityNameKey(name);
    const factKey = JSON.stringify([kind, first, second, dimension, roleCode, key]);
    const version = [memory.status, memory.valid_from, memory.valid_to, memory.state_scope_key];
    if (kind === 'relationship') version.push(view);
    else version.push(null, basis.map(({ published_witness, effective_direction, observation_hash,
      evidence_memory_id, versioned_observation, judgment, ...source }) => source));
    if (kind === 'same_person') version.push(draft.samePerson);
    if (!rows.has(factKey)) rows.set(factKey, {
      fact_key: factKey, fact_kind: kind, holder_entity_id: first, counterpart_entity_id: second,
      world_scope: personWorldKey(memory), dimension, role_code: roleCode, name_key: key, name_text: name, direction, polarity,
      evidence_version: hash(version),
    });
  };
  const named = (id, dimension, value, single = false) => {
    const name = clean(value);
    if (!name) return [];
    // Historical name links used literal occurrences as provenance before state judgments carried a value.
    const basis = evidence.filter(source => source.judgment?.stance
      ? personIdentityValueSupported(source, name, { single })
      : entityLabelOccurs(entityLabelKey(source.content), entityLabelKey(name)));
    if (basis.length) add('name', id, null, dimension, { name, basis });
    return basis;
  };
  if (memory.state_family === 'identity') {
    const claim = draft.identityClaim;
    if (['name', 'alias'].includes(claim?.identityField) && !['credential', 'restricted'].includes(claim.sensitivity)) {
      const values = claim.values || [claim];
      for (const value of values) named(holder.id, claim.identityField, value.valueText, values.length === 1);
    }
  } else {
    const counterpart = draft.counterpart?.entityId && actorEndpoint(repository, memory, draft.counterpart.role,
      draft.counterpart.key, draft.counterpart.entityId);
    const direction = view?.expressedDirection, polarity = view?.polarity;
    const relationshipDirection = ['holder_to_counterpart', 'mutual_claim', 'mutual'].includes(direction);
    const namingDirection = relationshipDirection || direction === 'about_pair';
    if (counterpart && counterpart.id !== holder.id && ['affirmed', 'denied', 'conditional'].includes(polarity)) {
      if (naming) {
        if (polarity !== 'affirmed' || !namingDirection) return [];
        if (view.namingType === 'counterpart_name') named(counterpart.id, 'counterpart_name', view.valueText, true);
        const other = personEntity(repository, memory.agent_id, draft.samePerson?.entityId, memory);
        if (other && other.id !== counterpart.id && other.id !== holder.id) {
          const witnesses = evidence.filter(source => equivalenceEvidence(repository, memory, draft, holder, counterpart, other, source, publishWitness));
          if (witnesses.length) add('same_person', counterpart.id, other.id, 'naming', { basis: witnesses });
        }
      } else if (relationshipDirection) {
        if (view.relationType === 'role') {
          if (view.roleCode && personRoleCode(view.roleCode) === view.roleCode) {
            add('relationship', holder.id, counterpart.id, 'role', { roleCode: view.roleCode, direction, polarity });
          }
        } else if (view.relationType && view.relationType !== 'unknown') {
          add('relationship', holder.id, counterpart.id, view.relationType, { direction, polarity });
        }
      }
    }
  }
  return [...rows.values()].sort((a, b) => a.fact_key.localeCompare(b.fact_key));
}

const factColumns = `fact_key, fact_kind, holder_entity_id, counterpart_entity_id, world_scope, dimension,
  role_code, name_key, name_text, direction, polarity, evidence_version`;

/** Return the affected endpoints to the transaction's projection coordinator. */
export function syncPersonFactIndex(repository, { memoryIds = [], entityChanges = new Map() } = {}) {
  const database = repository.database;
  const affected = new Map();
  const add = (agentId, id, worldScope) => {
    if (!id) return;
    if (!affected.has(agentId)) affected.set(agentId, new Map());
    const worlds = affected.get(agentId);
    if (!worlds.has(worldScope)) worlds.set(worldScope, new Set());
    worlds.get(worldScope).add(id);
  };
  const collect = (agentId, rows) => {
    for (const row of rows) {
      add(agentId, row.holder_entity_id, row.world_scope);
      add(agentId, row.counterpart_entity_id, row.world_scope);
    }
  };
  for (const [agentId, ids] of entityChanges) for (const id of ids) {
    const entity = personEntity(repository, agentId, id);
    if (entity) add(agentId, id, personWorldKey(entity.metadata?.world || {}));
  }
  if (memoryIds.length) {
    const select = database.prepare(`SELECT agent_id, ${factColumns} FROM person_fact_index WHERE source_memory_id=?`);
    const insert = database.prepare(`INSERT INTO person_fact_index (agent_id, source_memory_id, ${factColumns})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const remove = database.prepare('DELETE FROM person_fact_index WHERE agent_id=? AND source_memory_id=?');
    const memories = memoryIds.map(id => [id, repository.getMemory(id)]);
    const naming = ([, memory]) => Boolean(memory?.metadata?.reportedStateDraft?.samePerson);
    // Resolve any role changes in this transaction before certifying role-based anchors.
    for (const [id, memory] of [...memories.filter(item => !naming(item)), ...memories.filter(naming)]) {
      const old = select.all(id);
      const next = projectPersonFacts(repository, memory, { publishWitness: true });
      const previous = old.map(({ agent_id, ...row }) => ({ ...row })).sort((a, b) => a.fact_key.localeCompare(b.fact_key));
      if (isDeepStrictEqual(previous, next)) continue;
      const agentId = memory?.agent_id || old[0].agent_id;
      collect(agentId, previous);
      collect(agentId, next);
      if (old.length) remove.run(agentId, id);
      for (const row of next) insert.run(agentId, id, ...Object.values(row));
    }
  }
  return affected;
}

export function listPersonFacts(repository, agentId, { entityIds, holderEntityId, dimension, roleCode, name, names,
  world, worldScope = world && personWorldKey(world), sourceView = executionEventSourceView(repository, agentId), at } = {}) {
  if (!repository.personStorageEnabled()) return [];
  const clauses = ['fact.agent_id=?'];
  const args = [agentId];
  const nameKey = name && entityNameKey(name);
  const facet = dimension || (roleCode ? 'role' : '');
  const index = nameKey || names ? ' INDEXED BY person_fact_name' : holderEntityId
    ? (facet && roleCode ? ' INDEXED BY person_fact_role' : ' INDEXED BY person_fact_holder') : '';
  let from = `person_fact_index AS fact${index}`;
  let lookup = '';
  if (entityIds) {
    const ids = [...entityIds];
    if (!ids.length) return [];
    lookup = `WITH requested AS (SELECT value FROM json_each(?)), matching AS (
      SELECT fact.rowid FROM requested CROSS JOIN person_fact_index AS fact INDEXED BY person_fact_holder
        ON fact.agent_id=? AND fact.holder_entity_id=requested.value ${worldScope ? 'AND fact.world_scope=?' : ''}
      UNION SELECT fact.rowid FROM requested CROSS JOIN person_fact_index AS fact INDEXED BY person_fact_counterpart
        ON fact.agent_id=? AND fact.counterpart_entity_id=requested.value ${worldScope ? 'AND fact.world_scope=?' : ''}
    )`;
    const scope = worldScope ? [agentId, worldScope] : [agentId];
    args.unshift(JSON.stringify(ids), ...scope, ...scope);
    from = 'matching CROSS JOIN person_fact_index AS fact ON fact.rowid=matching.rowid';
  }
  if (names) {
    const keys = [...new Set(names.map(entityNameKey).filter(Boolean))];
    if (!keys.length) return [];
    clauses.push('fact.name_key IN (SELECT value FROM json_each(?))');
    args.push(JSON.stringify(keys));
  }
  for (const [key, value] of [['world_scope', worldScope], ['holder_entity_id', holderEntityId], ['dimension', facet],
    ['role_code', roleCode], ['name_key', nameKey]]) {
    if (value) { clauses.push(`fact.${key}=?`); args.push(value); }
  }
  if (roleCode) clauses.push("fact.direction='holder_to_counterpart' AND fact.polarity='affirmed'");
  if (at) {
    const time = new Date(at).toISOString();
    clauses.push("node.status IN ('active','superseded') AND COALESCE(node.valid_from,node.known_at,node.recorded_at)<=? AND (node.valid_to IS NULL OR node.valid_to>?)");
    args.push(time, time);
  } else clauses.push("node.status='active' AND node.valid_to IS NULL AND node.temporal_state IN ('current','timeless')");
  const rows = repository.database.prepare(`${lookup} SELECT fact.* FROM ${from} CROSS JOIN memory_nodes node
    ON node.id=fact.source_memory_id AND node.agent_id=fact.agent_id WHERE ${clauses.join(' AND ')}
    ORDER BY fact.source_memory_id, fact.fact_key`).all(...args);
  if (!sourceView && !at) return rows;
  const eligible = new Map();
  return rows.flatMap(row => {
    if (!eligible.has(row.source_memory_id)) {
      const memory = repository.getMemory(row.source_memory_id);
      const facts = !sourceView || sourceView.allows(memory) ? projectPersonFacts(repository, memory, { sourceView,
        evidenceFilter: source => !at || Date.parse(source.known_at || source.occurred_at) <= new Date(at).getTime() }) : [];
      eligible.set(memory.id, new Map(facts.map(fact => [fact.fact_key, fact.evidence_version])));
    }
    const version = eligible.get(row.source_memory_id).get(row.fact_key);
    return version ? [{ ...row, evidence_version: version }] : [];
  });
}

export function expandPersonFacts(repository, agentId, ids, options) {
  const entityIds = new Set(ids), rows = new Map();
  let frontier = [...entityIds];
  while (frontier.length) {
    const next = [];
    for (const fact of listPersonFacts(repository, agentId, { ...options, entityIds: frontier })) {
      rows.set(fact.source_memory_id + '\x1f' + fact.fact_key, fact);
      if (fact.fact_kind !== 'same_person') continue;
      for (const id of [fact.holder_entity_id, fact.counterpart_entity_id]) if (!entityIds.has(id)) {
        entityIds.add(id);
        next.push(id);
      }
    }
    frontier = next;
  }
  return { entityIds, facts: [...rows.values()] };
}
