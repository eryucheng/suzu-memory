import { attachRollbackError, rollbackSqliteBoundary, sqliteTransactionActive } from './sqlite-transaction.mjs';
import { assertEventSourceScope } from './event-source-state.mjs';
import { eventSourceEligible, eventSourceInputEligible } from './event-source-contract.mjs';
import { readStructureDependencies } from './structure-provenance.mjs';
import { reportedStateEvidenceAvailable } from './evidence-source-helpers.mjs';

const parse = value => { try { return JSON.parse(value); } catch { return {}; } };
const uniqueEvents = events => [...new Map(events.map(event => [`${event.owner}:${event.eventId}`, event])).values()];

/** Resolve provenance from stored input -> source -> memory links. No text or
 * guessed session identifiers can establish eligibility. Mixed material needs
 * every source; independently supported memories keep their normal RAG routes. */
export function createEventSourceView(repository, value, agentId) {
  const { database } = repository;
  if (sqliteTransactionActive(database)) return readView(repository, value, agentId);
  // Standalone readers (including answer projection) need the same snapshot
  // across scope validation, provenance and all observation dependencies.
  database.exec('BEGIN');
  try {
    const view = readView(repository, value, agentId);
    database.exec('COMMIT');
    return view;
  } catch (error) {
    try { rollbackSqliteBoundary(database); }
    catch (rollbackError) { attachRollbackError(error, rollbackError); }
    throw error;
  }
}

function readView(repository, value, agentId) {
  const scope = assertEventSourceScope(repository, value, agentId);
  const database = repository.database;
  const selectInputs = `SELECT id, event_type, actor_key, metadata_json
    FROM memory_input_events WHERE agent_id=? AND protocol_version=2 AND lifecycle='active'`;
  // Apply the indexed experience range before checking Event and observation eligibility.
  const inputRows = scope.version === 2
    ? database.prepare(`${selectInputs}
      AND json_extract(metadata_json,'$.eventSource.owner')=?
      AND json_extract(metadata_json,'$.eventSource.experienceRef.experienceSequence')>?
      AND json_extract(metadata_json,'$.eventSource.experienceRef.experienceSequence')<=?`)
      .all(agentId, scope.owner, scope.clearedThroughExperienceSequence, scope.experienceUpperBound)
    : database.prepare(selectInputs).all(agentId);
  const inputEvents = new Map();
  for (const row of inputRows) {
    const metadata = parse(row.metadata_json), { eventSource } = metadata;
    if (!eventSourceInputEligible({ ...row, protocol_version: 2, lifecycle: 'active', metadata }, scope)) continue;
    inputEvents.set(row.id, eventSource);
  }
  const sourceEvents = new Map();
  // Find a source by its first fragment, then require all of its fragments.
  const sources = database.prepare(`SELECT id, json_extract(metadata_json,'$.inputEventIds') AS input_ids FROM source_records
    WHERE agent_id=? AND lifecycle='active' AND COALESCE(json_extract(metadata_json,'$.eventSourceErased'),0)=0
      AND json_extract(metadata_json,'$.inputEventIds[0]') IN (SELECT value FROM json_each(?))`)
    .iterate(agentId, JSON.stringify([...inputEvents.keys()]));
  for (const { id, input_ids } of sources) {
    const events = JSON.parse(input_ids).map(inputId => inputEvents.get(inputId));
    if (events.every(Boolean)) sourceEvents.set(id, events);
  }
  const selectedSources = JSON.stringify([...sourceEvents.keys()]);
  const structures = readStructureDependencies(repository, agentId);
  const summaries = [...structures.values()].filter(({ memory, material }) =>
    memory.status !== 'deleted' && material?.memoryIds.length);
  const memorySources = Map.groupBy(database.prepare(`SELECT link.memory_id, link.source_id, node.status,
      json_extract(node.metadata_json, '$.reportedStateProposalId') AS stateOwner,
      json_extract(link.metadata_json, '$.reportedStateProposalId') AS linkOwner,
      CASE WHEN node.state_family='relationship' AND node.representation_layer='reported'
        AND link.relation='reported_state_reinforce' AND json_extract(link.metadata_json, '$.sameStateConfirmation')=1
        THEN json_extract(link.metadata_json, '$.observationId') END AS confirmation
    FROM memory_sources link CROSS JOIN memory_nodes node ON node.id=link.memory_id AND node.agent_id=?
    WHERE ${reportedStateEvidenceAvailable('link')} AND link.memory_id IN (
      SELECT evidence.memory_id FROM json_each(?) source CROSS JOIN memory_sources evidence ON evidence.source_id=source.value
      UNION ALL SELECT value FROM json_each(?)
    )`).all(agentId, selectedSources, JSON.stringify(summaries.map(({ memory }) => memory.id))), row => row.memory_id);
  const confirmationIds = [...new Set([...memorySources.values()].flatMap(links => links.map(link => link.confirmation).filter(Boolean)))];
  const confirmationSources = confirmationIds.length ? Map.groupBy(database.prepare(`SELECT link.observation_id, link.source_id
    FROM memory_state_observation_sources link JOIN memory_state_evidence_observations observation ON observation.id=link.observation_id
    WHERE link.agent_id=? AND observation.lifecycle='current' AND observation.qualification='qualified'
      AND link.observation_id IN (SELECT value FROM json_each(?))`).all(agentId, JSON.stringify(confirmationIds)), row => row.observation_id) : new Map();
  const withinScope = links => links.every(link => sourceEvents.has(link.source_id));
  const provenance = new Map(), relationshipSources = new Map();
  const retired = new Set();
  for (const [id, links] of memorySources) {
    if (structures.get(id)?.material) continue;
    let visible = links;
    if (links.some(link => link.confirmation)) {
      const original = links.filter(link => !link.confirmation && link.linkOwner === link.stateOwner);
      const required = links.filter(link => !link.confirmation && link.linkOwner !== link.stateOwner);
      if (!withinScope(required)) continue;
      const proof = original.length > 0 && withinScope(original) ? original : [];
      for (const confirmation of new Set(links.map(link => link.confirmation).filter(Boolean))) {
        const sources = confirmationSources.get(confirmation);
        if (sources?.length && withinScope(sources)) proof.push(...sources);
      }
      if (!proof.length) continue;
      visible = [...required, ...proof];
      relationshipSources.set(id, new Set(visible.map(link => link.source_id)));
    } else if (!withinScope(links)) continue;
    if (links[0].status === 'deleted') { retired.add(id); continue; }
    provenance.set(id, uniqueEvents(visible.flatMap(link => sourceEvents.get(link.source_id))));
  }
  // A summary is eligible only when its complete recorded material and current
  // typed membership are eligible. Unknown members, mixed scopes and cycles fail closed.
  for (let changed = true; changed;) {
    changed = false;
    for (const { memory: { id }, dependencyIds } of summaries) {
      const links = memorySources.get(id) || [];
      if (provenance.has(id) || !dependencyIds.every(member => provenance.has(member))
        || !links.every(link => sourceEvents.has(link.source_id))) continue;
      provenance.set(id, uniqueEvents([...dependencyIds.flatMap(member => provenance.get(member)),
        ...links.flatMap(link => sourceEvents.get(link.source_id))]));
      changed = true;
    }
  }
  // Regeneration reads current members, never the stale summary. It must remain
  // possible even when the old summary itself is no longer eligible for retrieval.
  const summaryMemoryIds = new Set([...structures].filter(([, item]) => item.memory.status === 'active'
    && item.memberIds.length && item.memberIds.every(id => provenance.has(id))).map(([id]) => id));
  const memoryIds = new Set(provenance.keys());
  const observationIds = eligibleObservations(database, scope, memoryIds, sourceEvents, selectedSources);
  // Work with a retired member can settle or replan within its original scope.
  // Its retired evidence remains unavailable to retrieval and model material.
  const maintenanceMemoryIds = retired.size ? new Set([...memoryIds, ...retired]) : memoryIds;
  return { scope, memoryIds, maintenanceMemoryIds, sourceIds: new Set(sourceEvents.keys()), inputIds: new Set(inputEvents.keys()),
    observationIds, summaryMemoryIds,
    structureMaterials: new Map([...structures].map(([id, item]) => [id, item.material])),
    allows: node => Boolean(node && provenance.has(node.id) && !node.metadata?.eventSourceErased),
    allowsSource: (memoryId, sourceId) => relationshipSources.get(memoryId)?.has(sourceId) ?? sourceEvents.has(sourceId),
    sourcesFor: ids => uniqueEvents(ids.flatMap(id => provenance.get(id) || [])),
    sourcesForSourceIds: ids => uniqueEvents(ids.flatMap(id => sourceEvents.get(id) || [])),
    sourcesForInputIds: ids => uniqueEvents(ids.map(id => inputEvents.get(id)).filter(Boolean)),
    assertCurrent: () => { repository.sourceEpoch.assert(); assertEventSourceScope(repository, scope, agentId); },
  };
}

function eligibleObservations(database, scope, memoryIds, sourceEvents, selectedSources) {
  const candidates = new Set(database.prepare(`SELECT observation.id
    FROM json_each(?) ids CROSS JOIN memory_state_evidence_observations observation
      INDEXED BY memory_state_evidence_observations_memory
      ON observation.memory_id=ids.value AND observation.agent_id=?
    WHERE NOT EXISTS (SELECT 1 FROM memory_state_observation_sources link
      WHERE link.observation_id=observation.id AND link.source_id NOT IN (SELECT value FROM json_each(?)))`)
    .all(JSON.stringify([...memoryIds]), scope.agentId, selectedSources).map(row => row.id));
  if (!candidates.size) return candidates;

  const references = database.prepare(`SELECT link.observation_id, link.analysis_run_id
    FROM json_each(?) ids CROSS JOIN memory_state_observation_runs link ON link.observation_id=ids.value`)
    .all(JSON.stringify([...candidates]));
  if (!references.length) return candidates;

  const runIds = new Set(references.map(link => link.analysis_run_id));
  const eligible = eligibleRuns(database, scope, runIds, memoryIds, sourceEvents);
  for (const link of references) {
    if (!eligible.has(link.analysis_run_id)) candidates.delete(link.observation_id);
  }
  return candidates;
}

// SQLite paths take the first duplicate key; JSON.parse takes the last.
// Check the type after choosing the member, so a bad final value masks
// earlier matches (including JSON true, whose SQLite value is also 1).
const lastMember = (json, key, types) => `(SELECT CASE WHEN type IN (${types}) THEN value END
  FROM json_each(${json}) WHERE key='${key}' ORDER BY id DESC LIMIT 1)`;
const runMaterial = lastMember('run.metadata_json', 'eventSourceMaterial', "'object'");
const materialVersion = lastMember(runMaterial, 'version', "'integer','real'");
const materialScope = lastMember(runMaterial, 'sourceScope', "'object'");
const materialAgent = lastMember(materialScope, 'agentId', "'text'");

function eligibleRuns(database, scope, runIds, memoryIds, sourceEvents) {
  const rows = database.prepare(`SELECT run.id,
      CASE WHEN run.state_family='preference' AND run.analyzer_role IN
        ('object-grounding','explicit-expression','behavior-conditions','sharing-affect','time-scope')
        THEN NULL ELSE ${runMaterial} END AS material
    FROM json_each(?) ids CROSS JOIN memory_state_analysis_runs run INDEXED BY memory_state_analysis_runs_id_agent
      ON run.id=ids.value AND run.agent_id=?
    WHERE CASE WHEN json_valid(run.metadata_json) THEN
      ${materialVersion}=1 AND ${materialAgent}=run.agent_id END`)
    .iterate(JSON.stringify([...runIds]), scope.agentId);
  const eligible = new Set(), preference = [];
  for (const row of rows) {
    if (row.material === null) {
      preference.push(row.id);
      continue;
    }
    const material = parse(row.material);
    if (Array.isArray(material.memoryIds) && material.memoryIds.every(id => memoryIds.has(id))
      && Array.isArray(material.sourceIds) && material.sourceIds.every(id => sourceEvents.has(id))
      && Array.isArray(material.eventSources) && material.eventSources.every(source => eventSourceEligible(source, scope))) {
      eligible.add(row.id);
    }
  }
  if (!preference.length) return eligible;

  const ids = JSON.stringify(preference);
  const memories = Map.groupBy(database.prepare(`SELECT link.analysis_run_id, link.memory_id
    FROM json_each(?) ids CROSS JOIN memory_state_analysis_run_memories link ON link.analysis_run_id=ids.value`)
    .iterate(ids), link => link.analysis_run_id);
  const sources = Map.groupBy(database.prepare(`SELECT link.analysis_run_id, link.source_id
    FROM json_each(?) ids CROSS JOIN memory_state_analysis_run_sources link ON link.analysis_run_id=ids.value`)
    .iterate(ids), link => link.analysis_run_id);
  for (const id of preference) {
    if (memories.get(id)?.every(link => memoryIds.has(link.memory_id))
      && sources.get(id)?.every(link => sourceEvents.has(link.source_id))) eligible.add(id);
  }
  return eligible;
}
