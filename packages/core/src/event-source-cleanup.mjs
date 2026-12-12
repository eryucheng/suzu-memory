import { entityNameKey, entityNameKeys } from './entity-identity.mjs';
import { readStructureDependencies } from './structure-provenance.mjs';
import { eventSourceError } from './event-source-contract.mjs';
import { removeSearchRows } from './search-index.mjs';
import { getEventSourceCleanup, advanceEventSourceCleanup, advanceEventSourceEpoch } from './event-source-state.mjs';
import { invalidateReportedPreferenceEvidence } from './reported-state-policy.mjs';
import { reconcileReportedStateEvidence } from './reported-state-evidence.mjs';
import { refreshMemoryDisputes } from './memory-disputes.mjs';
import { withEmbeddingInputMutation } from './embedding-invalidation.mjs';
import { recoverPreferenceAfterPromotionLoss, retireErasedPreferencePromotions, retainErasedPromotionWithdrawals } from './state-promotion-policy.mjs';
import { ownsPersonFacts, personFactEvidence, projectPersonFacts } from './person-facts.mjs';
import { worldActorIdentity } from './person-storage.mjs';
import { retainIndependentPersonReports, rewriteRetainedPersonReports } from './person-erasure.mjs';

const quote = value => `"${value.replaceAll('"', '""')}"`;
const parse = (value, fallback = {}) => { try { return JSON.parse(value); } catch { return fallback; } };
// Compatibility with the already shipped Suzu Lives v1 receipt. It is useful
// only for erasure; retrieval requires the complete v2 source contract.
const inputSource = row => {
  const metadata = parse(row.metadata_json);
  if (metadata.eventSource) return metadata.eventSource;
  const legacy = metadata.suzuLives;
  if (metadata.host?.id !== 'suzu-lives-events' || legacy?.agentId !== row.agent_id) return null;
  return { version: 1, owner: metadata.host.id, recipientAgentId: row.agent_id, eventId: legacy.eventId,
    spaceId: legacy.spaceId, commitSequence: legacy.commitSequence };
};
const references = (value, ids) => typeof value === 'string' ? ids.has(value)
  : Array.isArray(value) ? value.some(item => references(item, ids))
  : value && typeof value === 'object' ? Object.values(value).some(item => references(item, ids)) : false;
const allRows = (database, table, agentId, columns) => database.prepare(`SELECT rowid AS _cleanup_rowid_, * FROM ${quote(table)}${
  columns.some(column => column.name === 'agent_id') ? ' WHERE agent_id=?' : ''}`)
  .all(...(columns.some(column => column.name === 'agent_id') ? [agentId] : []));

// SQL references use their declared FK target. JSON snapshots use the named
// references already written by repository/ingestion/retrieval contracts;
// arbitrary prose, provider request IDs and bare object IDs are not links.
function referenceTable(name, table, row) {
  const column = name.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)
    .replace(/_json$/, '').replace(/_ids$/, '_id');
  const foreignKey = table.foreignKeys.find(key => key.from === column);
  if (foreignKey) return foreignKey.table;
  if (column === 'batch_id' || column === 'extraction_batch_id') return 'memory_input_batches';
  if (column === 'input_event_id' || table.table === 'memory_input_batches' && column === 'event_id') return 'memory_input_events';
  if (/(^|_)memory_id$/.test(column) || ['member_id', 'seed_id', 'selected_id', 'candidate_id', 'trigger_id', 'node_id'].includes(column)) return 'memory_nodes';
  if (/(^|_)source_id$/.test(column)) return 'source_records';
  if (/(^|_)edge_id$/.test(column)) return 'memory_edges';
  if (/(^|_)trace_id$/.test(column)) return 'memory_retrieval_traces';
  if (column === 'feedback_id') return 'memory_retrieval_feedback';
  if (column === 'analysis_run_id') return 'memory_state_analysis_runs';
  if (column === 'structure_proposal_id') return 'memory_structure_proposals';
  if (column === 'relation_proposal_id') return 'memory_relation_proposals';
  if (column === 'state_evidence_observation_id') return 'memory_state_evidence_observations';
  if (table.table === 'memory_preference_state_proposals') {
    if (column === 'observation_id') return 'memory_state_evidence_observations';
    if (column === 'synthesis_run_id' || column === 'critic_run_id') return 'memory_state_analysis_runs';
  }
  if (column === 'target_id') {
    if (['memory', 'consolidation', 'context-utility'].includes(row.target_type)) return 'memory_nodes';
    if (['edge', 'relation-utility'].includes(row.target_type)) return 'memory_edges';
  }
  if (table.table === 'memory_reward_application_changes' && column === 'source_proposal_id') {
    return row.source_proposal_type === 'memory' ? 'memory_reward_credit_proposals' : 'memory_reward_path_credit_proposals';
  }
  if (['memory_consolidation_state', 'memory_context_utility_state', 'memory_reward_application_changes'].includes(table.table)
    && ['last_application_id', 'previous_application_id'].includes(column)) return 'memory_reward_applications';
  return '';
}

function structuredReference(value, name, table, row, dependentIds) {
  if (Array.isArray(value)) return value.some(item => structuredReference(item, name, table, row, dependentIds));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, item]) => structuredReference(item, key, table, row, dependentIds));
  }
  return typeof value === 'string' && Boolean(dependentIds.get(referenceTable(name, table, row))?.has(value));
}

const stateJudgmentRun = (table, row) => table.table === 'memory_state_analysis_runs' && row.analyzer_role === 'state-judgment';

/** Source dependencies are read from the existing input/source/memory links,
 * auxiliary FK records and their structured snapshots. Primary evidence never
 * inherits another source's deletion merely because they shared a batch. */
export function cleanEventSourceDatabase(repository, { agentId, id }) {
  const job = getEventSourceCleanup(repository, agentId, id);
  if (!job) throw eventSourceError('EVENT_SOURCE_CLEANUP_NOT_FOUND', 'Cleanup must first establish a durable source fence.');
  if (job.phase !== 'fenced') return job;
  const database = repository.database;
  return repository.transaction(() => {
    advanceEventSourceEpoch(repository);
    const inputRows = database.prepare('SELECT * FROM memory_input_events WHERE agent_id=?').all(agentId);
    const erasedInputs = inputRows.filter(row => {
      const source = inputSource(row);
      return !parse(row.metadata_json).eventSourceErased && source?.owner === job.owner && source.recipientAgentId === agentId
        && (job.scope.version===2 ? source.version===2 && source.agentGeneration===job.scope.agentGeneration
          && source.experienceRef?.experienceSequence<=job.scope.clearedThroughExperienceSequence
          : job.scope.clears.some(clear => clear.spaceId===source.spaceId && source.commitSequence<=clear.throughSequence));
    });
    const inputIds = new Set(erasedInputs.map(row => row.id));
    const sourceRows = database.prepare('SELECT * FROM source_records WHERE agent_id=?').all(agentId);
    const erasedSources = sourceRows.filter(row => references(parse(row.metadata_json).inputEventIds, inputIds));
    const sourceIds = new Set(erasedSources.map(row => row.id));
    repository.normalizePreferenceAnalysisSources(agentId);
    const preferenceTargets = repository.getInferredPreferenceTargets({ agentId, sourceIds: [...sourceIds], includeReported: true });
    const nodes = database.prepare('SELECT * FROM memory_nodes WHERE agent_id=?').all(agentId);
    const links = database.prepare('SELECT link.* FROM memory_sources link JOIN memory_nodes node ON node.id=link.memory_id WHERE node.agent_id=?').all(agentId);
    const memoryIds = new Set(links.filter(link => sourceIds.has(link.source_id)).map(link => link.memory_id));
    for (const node of nodes) if (references(parse(node.metadata_json).inputEventIds, inputIds)) memoryIds.add(node.id);
    const affectedPersonReports = [...memoryIds];
    const retainedPersonStates = retainIndependentPersonReports(repository, agentId, memoryIds, sourceIds);
    const retainedObservations = new Set([...retainedPersonStates.values()].flatMap(({ sources }) =>
      sources.map(source => source.observation_id)));
    const promotionFallbacks = retireErasedPreferencePromotions(repository, agentId, memoryIds);
    retainErasedPromotionWithdrawals(repository, agentId, memoryIds, sourceIds);
    invalidateReportedPreferenceEvidence(repository, { agentId, memoryIds: [...memoryIds], erasing: memoryIds });
    reconcileReportedStateEvidence(repository, { agentId, sourceIds: [...sourceIds], erasing: memoryIds, retainedPersonStates });
    // Source-less topic/episode material is derived from its members. A mixed
    // container cannot retain an unverifiable old summary; its clean members
    // keep their own source records and remain eligible to the same RAG.
    const structures = readStructureDependencies(repository, agentId);
    const edges = database.prepare("SELECT * FROM memory_edges WHERE agent_id=? AND relation='followed_by'").all(agentId);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [id, structure] of structures) {
        if (memoryIds.has(id)) continue;
        if (structure.erasureDependencyIds.some(member => memoryIds.has(member) || retainedPersonStates.has(member))) {
          memoryIds.add(id); changed = true;
        }
      }
    }
    const dependentIds = new Map([
      ['memory_input_events', inputIds], ['source_records', sourceIds], ['memory_nodes', memoryIds],
      ['memory_input_batches', new Set(erasedInputs.map(row => row.batch_id).filter(Boolean))],
    ]);
    const dependants = table => {
      if (!dependentIds.has(table)) dependentIds.set(table, new Set());
      return dependentIds.get(table);
    };
    const primary = new Set(['memory_input_events', 'source_records', 'memory_nodes', 'entities', 'relationships', 'memory_meta',
      'memory_event_source_scopes', 'memory_event_source_cleanups', 'association_graph_changes', 'schema_migrations', 'person_fact_index']);
    const auxiliary = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'memory_fts%'")
      .all().map(row => row.name).filter(name => !primary.has(name)).map(table => {
        const columns = database.prepare(`PRAGMA table_info(${quote(table)})`).all();
        const foreignKeys = database.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all()
          .filter(key => key.from !== 'agent_id' && key.to === 'id');
        return { table, columns, foreignKeys, rows: allRows(database, table, agentId, columns), affected: new Set() };
      });
    // These identity links point at primary material without making it inherit
    // the entire batch/run. Auxiliary snapshots still lose their old bodies.
    const auxiliaryNames = new Set(auxiliary.map(item => item.table));
    for (const item of auxiliary) item.parents = item.foreignKeys.filter(key => auxiliaryNames.has(key.table));
    for (;;) {
      changed = false;
      for (const table of auxiliary) for (const row of table.rows) {
        if (table.affected.has(row._cleanup_rowid_)) continue;
        // A join row can discover this parent through its real FK even when
        // the parent body contains only prose and has no outgoing source IDs.
        const retainedPrivateMaterial = ['memory_mutations', 'memory_retrieval_contexts'].includes(table.table)
          && retainedPersonStates.has(row.memory_id);
        const affected = retainedPrivateMaterial || dependants(table.table).has(row.id) || table.columns.some(column => {
          if (column.name === 'id' || column.name === 'agent_id') return false;
          // A redacted withdrawal points at a scrubbed source-state identity only.
          if (column.name === 'source_memory_id' && table.table === 'memory_state_promotion_proposals'
            && parse(row.metadata_json).erasedPromotionWithdrawal) return false;
          const value = row[column.name];
          // Comparative audit references do not own the run's independent observations.
          if (column.name === 'output_json' && stateJudgmentRun(table, row)) {
            const { match, links, ...evidence } = parse(value) || {};
            return structuredReference(evidence, column.name, table, row, dependentIds);
          }
          return column.name.endsWith('_json') ? structuredReference(parse(value, null), column.name, table, row, dependentIds)
            : column.name.endsWith('_id') && dependentIds.get(referenceTable(column.name, table, row))?.has(value);
        }) || table.table === 'memory_embeddings' && !parse(row.source_memory_ids_json, []).length
          && edges.some(edge => edge.relation === 'followed_by' && edge.weight >= 0.65
            && (edge.from_memory_id === row.memory_id && memoryIds.has(edge.to_memory_id)
              || edge.to_memory_id === row.memory_id && memoryIds.has(edge.from_memory_id)));
        if (affected) {
          table.affected.add(row._cleanup_rowid_);
          if (typeof row.id === 'string') dependants(table.table).add(row.id);
          // A run/proposal can hold the full source snapshot while only its join
          // rows reference evidence. Invalidate that snapshot and its dependants.
          for (const key of table.parents) {
            const parentId = row[key.from];
            if (key.table === 'memory_state_evidence_observations' && retainedObservations.has(parentId)) continue;
            if (typeof parentId === 'string' && parentId) dependants(key.table).add(parentId);
          }
          changed = true;
        }
      }
      if (!changed) break;
    }
    database.exec('PRAGMA defer_foreign_keys = ON');
    const counts = { inputs: erasedInputs.length, sources: erasedSources.length, memories: memoryIds.size,
      pendingPreferenceTargets: preferenceTargets, auxiliary: {} };
    const entities = new Set(database.prepare(`SELECT link.* FROM memory_entities link JOIN memory_nodes node
      ON node.id=link.memory_id WHERE node.agent_id=?`).all(agentId).filter(row => memoryIds.has(row.memory_id)).map(row => row.entity_id));
    for (const row of auxiliary.find(item => item.table === 'memory_person_spans')?.rows || []) {
      if (memoryIds.has(row.memory_id)) entities.add(row.entity_id);
    }
    if (repository.personStorageEnabled() && affectedPersonReports.length) {
      for (const row of database.prepare(`SELECT holder_entity_id, counterpart_entity_id FROM person_fact_index
        WHERE agent_id=? AND source_memory_id IN (SELECT value FROM json_each(?))`).all(agentId, JSON.stringify(affectedPersonReports))) {
        entities.add(row.holder_entity_id);
        if (row.counterpart_entity_id) entities.add(row.counterpart_entity_id);
      }
    }
    // An unaffected input in the same interrupted batch must be claimable again.
    const batches = auxiliary.find(item => item.table === 'memory_input_batches');
    for (const row of batches?.rows || []) if (batches.affected.has(row._cleanup_rowid_)) {
      database.prepare(`UPDATE memory_input_events SET status='pending',batch_id='',last_error='',processing_disposition='pending'
        WHERE agent_id=? AND batch_id=? AND status='processing' AND lifecycle='active'
          AND id NOT IN (SELECT value FROM json_each(?))`).run(agentId, row.id, JSON.stringify([...inputIds]));
    }
    const erasedRows = name => {
      const table = auxiliary.find(item => item.table === name);
      return table?.rows.filter(row => table.affected.has(row._cleanup_rowid_)) || [];
    };
    const survivingContexts = new Set(erasedRows('memory_retrieval_contexts').map(row => row.memory_id)
      .filter(id => !memoryIds.has(id)));
    const embeddingOwners = [...new Set([
      ...survivingContexts,
      ...retainedPersonStates.keys(),
      ...erasedRows('memory_embeddings').map(row => row.memory_id),
      ...erasedRows('memory_edges').filter(edge => edge.relation === 'followed_by')
        .flatMap(edge => [edge.from_memory_id, edge.to_memory_id]),
    ])].filter(id => !memoryIds.has(id));
    withEmbeddingInputMutation(repository, embeddingOwners, () => {
      for (const table of auxiliary) {
        const remove = database.prepare(`DELETE FROM ${quote(table.table)} WHERE rowid=?`);
        for (const rowid of table.affected) remove.run(rowid);
        if (table.affected.size) counts.auxiliary[table.table] = table.affected.size;
      }
      rewriteRetainedPersonReports(repository, retainedPersonStates, {
        erasedProposals: dependants('memory_reported_state_proposals'),
      });
      for (const id of survivingContexts) repository.syncSearch(id);
    }, { trackRemovals: true });
    const runs = auxiliary.find(item => item.table === 'memory_state_analysis_runs');
    const updateAudit = database.prepare('UPDATE memory_state_analysis_runs SET output_json=? WHERE rowid=?');
    for (const row of runs?.rows || []) {
      if (runs.affected.has(row._cleanup_rowid_) || !stateJudgmentRun(runs, row)) continue;
      const output = parse(row.output_json);
      const losesReference = ref => ref && (structuredReference(ref, '', runs, row, dependentIds)
        || dependentIds.get('memory_state_analysis_requests')?.has(ref.predecessorId));
      const links = output.links?.filter(link => !memoryIds.has(link.from) && !losesReference(link.to));
      const match = losesReference(output.match) ? { resolution: output.match.resolution } : output.match;
      if (links?.length !== output.links?.length || match !== output.match) {
        updateAudit.run(JSON.stringify({ ...output, links, match }), row._cleanup_rowid_);
      }
    }
    for (const node of nodes.filter(node => memoryIds.has(node.id))) {
      if (ownsPersonFacts(node)) repository.queuePersonProjection({ factId: node.id });
      database.prepare(`UPDATE memory_nodes SET title='',content='',canonical_key='',perspective='',subject_key='',
        status='deleted',metadata_json='{"eventSourceErased":true}',updated_at=? WHERE id=? AND agent_id=?`).run(new Date().toISOString(), node.id, agentId);
      removeSearchRows(database, node.id);
    }
    for (const row of erasedSources) {
      database.prepare(`UPDATE source_records SET source_locator='',speaker='',content='',lifecycle='retracted',
        metadata_json=?,invalidated_at=? WHERE id=? AND agent_id=?`).run(
        JSON.stringify({ eventSourceErased: true, inputEventIds: parse(row.metadata_json).inputEventIds }), new Date().toISOString(), row.id, agentId);
    }
    for (const row of erasedInputs) {
      const metadata = parse(row.metadata_json);
      const original = inputSource(row);
      const retained = { version: original.version, owner: original.owner, eventId: original.eventId,
        spaceId: original.spaceId, commitSequence: original.commitSequence, recipientAgentId: agentId };
      database.prepare(`UPDATE memory_input_events SET content_json='{}',source_json='{}',participants_json='[]',metadata_json=?,
        lifecycle='retracted',status='archived',processing_disposition='processed',last_error='',invalidated_at=? WHERE id=? AND agent_id=?`)
        .run(JSON.stringify({ eventSource: retained, eventSourceErased: true,
          ...(metadata.suzuMemoryFragment ? { suzuMemoryFragment: metadata.suzuMemoryFragment } : {}) }), new Date().toISOString(), row.id, agentId);
    }
    // Orphan entity aliases/metadata can contain source-derived names. Shared
    // entities retain their content while any untouched memory still uses them.
    for (const entityId of entities) {
      const bindings = database.prepare('SELECT actor_key FROM actor_entity_bindings WHERE entity_id=?').all(entityId);
      if (bindings.some(binding => !/^(?:entity:|unresolved-person-)/u.test(binding.actor_key))) continue;
      const entity = database.prepare('SELECT * FROM entities WHERE id=? AND agent_id=?').get(entityId, agentId);
      if (!entity) continue;
      const metadata = parse(entity.metadata_json);
      const worldActor = worldActorIdentity({ ...entity, metadata });
      if (worldActor && !/^(?:entity:|unresolved-person-)/u.test(worldActor.key)) continue;
      const linked = repository.listEntityMemoryReferences({ agentId, entityIds: [entityId],
        statuses: ['active','superseded','disputed','archived'] });
      const survivingFactStates = repository.personStorageEnabled() ? database.prepare(`SELECT source_memory_id FROM person_fact_index
        WHERE agent_id=? AND holder_entity_id=? UNION SELECT source_memory_id FROM person_fact_index
        WHERE agent_id=? AND counterpart_entity_id=?`).all(agentId, entityId, agentId, entityId)
        .map(row => repository.getMemory(row.source_memory_id)).filter(memory => projectPersonFacts(repository, memory)
          .some(fact => fact.holder_entity_id === entityId || fact.counterpart_entity_id === entityId)) : [];
      const remaining = database.prepare(`SELECT DISTINCT source.content FROM memory_sources evidence
        JOIN source_records source ON source.id=evidence.source_id AND source.lifecycle='active'
        WHERE evidence.memory_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(linked.map(row => row.memoryId)))
        .map(row => entityNameKey(row.content));
      for (const memory of survivingFactStates) for (const source of personFactEvidence(repository, memory)) {
        remaining.push(entityNameKey(source.content));
      }
      const supported = name => remaining.some(content => content.includes(entityNameKey(name)));
      const supportedAliases = parse(entity.aliases_json, []).filter(supported);
      const canonicalName = supported(entity.canonical_name) ? entity.canonical_name : supportedAliases[0] || entity.id;
      const aliases = supportedAliases.filter(alias => entityNameKey(alias) !== entityNameKey(canonicalName));
      const nextAliasesJson = JSON.stringify(aliases);
      const conceptChanged = entity.kind === 'concept' && (entity.canonical_name !== canonicalName
        || JSON.stringify(parse(entity.aliases_json, [])) !== nextAliasesJson);
      const world = metadata.world;
      database.prepare('UPDATE entities SET canonical_name=?,aliases_json=?,metadata_json=? WHERE id=? AND agent_id=?')
        .run(canonicalName, nextAliasesJson,
          JSON.stringify((linked.length || survivingFactStates.length) && world
            ? { world, ...(worldActor ? { actorRole: worldActor.role, actorKey: worldActor.key } : {}) } : {}), entityId, agentId);
      if (bindings.length) database.prepare("UPDATE actor_entity_bindings SET display_name=?,metadata_json='{}' WHERE entity_id=?")
        .run(canonicalName, entityId);
      database.prepare('DELETE FROM entity_names WHERE entity_id=?').run(entityId);
      const names = entityNameKeys({ canonicalName, aliases });
      const indexName = database.prepare('INSERT INTO entity_names(entity_id,agent_id,kind,name_key) VALUES (?,?,?,?)');
      for (const name of names) indexName.run(entityId, agentId, entity.kind, name);
      if (conceptChanged) {
        for (const memoryId of new Set(linked.map(row => row.memoryId))) repository.syncSearch(memoryId);
      }
      if (repository.personStorageEnabled()) repository.queuePersonProjection({ agentId, entityId });
    }
    refreshMemoryDisputes(repository, agentId);
    for (const target of promotionFallbacks) recoverPreferenceAfterPromotionLoss(repository, target);
    if (database.prepare('PRAGMA foreign_key_check').all().length) throw eventSourceError('EVENT_SOURCE_CLEANUP_REFERENCES', 'Cleanup would leave dangling source dependencies.');
    return advanceEventSourceCleanup(repository, agentId, id, 'database-cleaned', counts);
  });
}
