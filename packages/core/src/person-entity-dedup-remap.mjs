import { entityNameKeys } from './entity-identity.mjs';
import { ownsPersonFacts } from './person-facts.mjs';
import { nowIso, parseJson } from './repository-shared.mjs';
import { collectAffectedClosure } from './person-entity-dedup-closure.mjs';
import { remapActorKey, remapSharesEntityMetadata, remapStructuredEntityRefs } from './person-entity-dedup-refs.mjs';
import { applyCapturedSnapshots, capturePreMigrationSnapshots } from './person-entity-dedup-snapshots.mjs';

function remapObservationsSafely(database, agentId, affectedObservationIds, loserToKeeper) {
  if (!affectedObservationIds.size) return;
  const rows = database.prepare(`
    WITH oids AS (SELECT value AS id FROM json_each(?))
    SELECT obs.id, obs.state_family, obs.subject_role, obs.subject_key, obs.canonical_key,
      obs.memory_id, obs.lifecycle, obs.observed_at, obs.created_at, obs.payload_json, obs.scope_json
    FROM oids
    CROSS JOIN memory_state_evidence_observations AS obs INDEXED BY memory_state_evidence_observations_id_agent
      ON obs.id = oids.id AND obs.agent_id = ?
  `).all(JSON.stringify([...affectedObservationIds]), agentId);

  const targetGroups = new Map();
  const updates = [];
  for (const row of rows) {
    const nextSubjectKey = remapActorKey(row.subject_key, loserToKeeper);
    const nextPayload = remapStructuredEntityRefs(parseJson(row.payload_json, {}), loserToKeeper);
    const nextScope = remapStructuredEntityRefs(parseJson(row.scope_json, {}), loserToKeeper);
    const subjectChanged = nextSubjectKey !== row.subject_key;
    if (!subjectChanged && !nextPayload.changed && !nextScope.changed) continue;
    updates.push({
      row,
      nextSubjectKey,
      nextPayloadJson: nextPayload.changed ? JSON.stringify(nextPayload.value) : row.payload_json,
      nextScopeJson: nextScope.changed ? JSON.stringify(nextScope.value) : row.scope_json,
    });
    if (subjectChanged && row.lifecycle === 'current') {
      const key = JSON.stringify([row.state_family, row.subject_role, nextSubjectKey, row.canonical_key, row.memory_id]);
      const list = targetGroups.get(key) || [];
      list.push({
        id: row.id, state_family: row.state_family, subject_role: row.subject_role,
        nextSubjectKey, canonical_key: row.canonical_key, memory_id: row.memory_id,
        observed_at: row.observed_at, created_at: row.created_at,
      });
      targetGroups.set(key, list);
    }
  }

  const findExistingCurrent = database.prepare(`
    SELECT id, observed_at, created_at
    FROM memory_state_evidence_observations INDEXED BY memory_state_evidence_observations_current_target
    WHERE agent_id = ? AND state_family = ? AND subject_role = ? AND subject_key = ?
      AND canonical_key = ? AND memory_id = ? AND lifecycle = 'current'
  `);
  const checkActiveProposalRef = database.prepare(`
    SELECT 1
    FROM memory_reported_state_proposal_observations AS link INDEXED BY memory_reported_state_proposal_observations_observation
    JOIN memory_reported_state_proposals AS proposal INDEXED BY memory_reported_state_proposals_id_agent
      ON proposal.id = link.proposal_id AND proposal.agent_id = link.agent_id
    WHERE link.agent_id = ? AND link.observation_id = ? AND proposal.review_state IN ('pending', 'accepted')
    LIMIT 1
  `);
  const demote = database.prepare("UPDATE memory_state_evidence_observations SET lifecycle = 'superseded' WHERE agent_id = ? AND id = ?");

  for (const candidates of targetGroups.values()) {
    const sample = candidates[0];
    const existing = findExistingCurrent.get(
      agentId, sample.state_family, sample.subject_role, sample.nextSubjectKey, sample.canonical_key, sample.memory_id,
    );
    const pool = existing ? [existing, ...candidates] : [...candidates];
    if (pool.length < 2) continue;
    const ranked = pool.map(item => ({
      ...item,
      referenced: Boolean(checkActiveProposalRef.get(agentId, item.id)),
    })).sort((a, b) => {
      if (a.referenced !== b.referenced) return Number(b.referenced) - Number(a.referenced);
      return String(b.observed_at || '').localeCompare(String(a.observed_at || ''))
        || String(b.created_at || '').localeCompare(String(a.created_at || ''))
        || String(b.id).localeCompare(String(a.id));
    });
    for (const loserObs of ranked.slice(1)) demote.run(agentId, loserObs.id);
  }

  const updateObs = database.prepare(`
    UPDATE memory_state_evidence_observations
    SET subject_key = ?, payload_json = ?, scope_json = ?
    WHERE agent_id = ? AND id = ?
  `);
  for (const item of updates) {
    updateObs.run(item.nextSubjectKey, item.nextPayloadJson, item.nextScopeJson, agentId, item.row.id);
  }
}

function remapJsonColumnsByIds(database, agentId, ids, { table, idIndex = '', subjectKey = false, jsonCols }) {
  if (!ids.size) return;
  const cols = [...(subjectKey ? ['subject_key'] : []), ...jsonCols.map(c => c.name)];
  const selectCols = cols.map(col => `t.${col}`).join(', ');
  const indexClause = idIndex ? ` INDEXED BY ${idIndex}` : '';
  const rows = database.prepare(`
    WITH rids AS (SELECT value AS id FROM json_each(?))
    SELECT t.id, ${selectCols}
    FROM rids
    CROSS JOIN ${table} AS t${indexClause} ON t.id = rids.id AND t.agent_id = ?
  `).all(JSON.stringify([...ids]), agentId);
  const update = database.prepare(`UPDATE ${table} SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE agent_id = ? AND id = ?`);
  return { rows, update };
}

function applyJsonTableRemap(database, agentId, ids, loserToKeeper, spec) {
  const loaded = remapJsonColumnsByIds(database, agentId, ids, spec);
  if (!loaded) return;
  for (const row of loaded.rows) {
    let changed = false;
    const values = [];
    if (spec.subjectKey) {
      const nextKey = remapActorKey(row.subject_key, loserToKeeper);
      if (nextKey !== row.subject_key) changed = true;
      values.push(nextKey);
    }
    for (const col of spec.jsonCols) {
      const parsed = parseJson(row[col.name], col.fallback ?? {});
      const mapped = remapStructuredEntityRefs(parsed, loserToKeeper, col.parentKey || '');
      if (mapped.changed) changed = true;
      values.push(mapped.changed ? JSON.stringify(mapped.value) : row[col.name]);
    }
    if (changed) loaded.update.run(...values, agentId, row.id);
  }
}

export function applyAgentMerges(repository, agentId, merges, personStorageReady) {
  const database = repository.database;
  const timestamp = nowIso();
  const loserToKeeper = new Map();
  const keeperById = new Map();
  for (const merge of merges) {
    keeperById.set(merge.keeper.id, merge);
    for (const loser of merge.losers) loserToKeeper.set(loser.id, merge.keeper.id);
  }
  const loserIds = [...loserToKeeper.keys()];
  const closure = collectAffectedClosure(database, agentId, loserIds, personStorageReady);
  const snapshots = capturePreMigrationSnapshots(repository, agentId, closure);

  const ensureKeeperBinding = database.prepare(`
    INSERT OR IGNORE INTO actor_entity_bindings (
      agent_id, actor_role, actor_key, entity_id, display_name,
      provenance, metadata_json, created_at, updated_at
    ) VALUES (?, 'other', ?, ?, ?, ?, ?, ?, ?)
  `);
  const deleteLoserBinding = database.prepare('DELETE FROM actor_entity_bindings WHERE agent_id = ? AND actor_role = ? AND actor_key = ?');
  const updateLoserBinding = database.prepare(`
    UPDATE actor_entity_bindings SET entity_id = ?, display_name = ?, updated_at = ?
    WHERE agent_id = ? AND actor_role = ? AND actor_key = ?
  `);
  for (const binding of closure.loserBindings) {
    const keeperId = loserToKeeper.get(binding.entity_id);
    if (!keeperId) continue;
    const keeper = keeperById.get(keeperId).keeper;
    if (binding.actor_role === 'other' && binding.actor_key === `entity:${binding.entity_id}`) {
      ensureKeeperBinding.run(
        agentId, `entity:${keeperId}`, keeperId, keeper.canonical_name,
        binding.provenance, binding.metadata_json, binding.created_at, timestamp,
      );
      deleteLoserBinding.run(agentId, binding.actor_role, binding.actor_key);
    } else {
      updateLoserBinding.run(keeperId, keeper.canonical_name, timestamp, agentId, binding.actor_role, binding.actor_key);
    }
  }

  const insertRelMember = database.prepare(`
    INSERT OR IGNORE INTO relationship_members (
      relationship_id, agent_id, entity_id, member_role, provenance, metadata_json, created_at, updated_at
    )
    SELECT relationship_id, agent_id, ?, member_role, provenance, metadata_json, created_at, updated_at
    FROM relationship_members INDEXED BY relationship_members_entity
    WHERE agent_id = ? AND entity_id = ?
  `);
  const deleteRelMember = database.prepare('DELETE FROM relationship_members WHERE agent_id = ? AND entity_id = ?');
  const insertMemEntity = database.prepare(`
    INSERT OR IGNORE INTO memory_entities (memory_id, entity_id, role, created_at)
    SELECT memory_id, ?, role, created_at
    FROM memory_entities INDEXED BY memory_entities_entity
    WHERE entity_id = ?
  `);
  const deleteMemEntity = database.prepare('DELETE FROM memory_entities WHERE entity_id = ?');
  const updateSpan = personStorageReady
    ? database.prepare('UPDATE memory_person_spans SET entity_id = ? WHERE agent_id = ? AND entity_id = ?')
    : null;
  for (const [loserId, keeperId] of loserToKeeper) {
    insertRelMember.run(keeperId, agentId, loserId);
    deleteRelMember.run(agentId, loserId);
    insertMemEntity.run(keeperId, loserId);
    deleteMemEntity.run(loserId);
    if (updateSpan) updateSpan.run(keeperId, agentId, loserId);
  }

  const roleRowsByKey = new Map();
  const addRoleRow = row => roleRowsByKey.set(`${row.memory_id}\u001f${row.role}\u001f${row.actor_role}\u001f${row.actor_key}`, row);
  for (const row of database.prepare(`
    WITH keys AS (SELECT value AS actor_key FROM json_each(?))
    SELECT role.memory_id, role.role, role.actor_role, role.actor_key, role.is_primary
    FROM keys
    CROSS JOIN memory_actor_roles AS role INDEXED BY memory_actor_roles_actor
      ON role.agent_id = ? AND role.actor_role = 'other' AND role.actor_key = keys.actor_key
  `).all(JSON.stringify([...closure.loserSubjectKeys]), agentId)) addRoleRow(row);
  if (closure.affectedMemoryIds.size) {
    for (const row of database.prepare(`
      WITH mids AS (SELECT value AS memory_id FROM json_each(?))
      SELECT role.memory_id, role.role, role.actor_role, role.actor_key, role.is_primary
      FROM mids
      CROSS JOIN memory_actor_roles AS role ON role.memory_id = mids.memory_id
      WHERE role.agent_id = ? AND role.actor_role = 'shared' AND role.actor_key LIKE 'shared:%'
    `).all(JSON.stringify([...closure.affectedMemoryIds]), agentId)) addRoleRow(row);
  }
  const getRoleRow = database.prepare('SELECT is_primary FROM memory_actor_roles WHERE memory_id = ? AND role = ? AND actor_role = ? AND actor_key = ?');
  const updateRoleKey = database.prepare('UPDATE memory_actor_roles SET actor_key = ? WHERE memory_id = ? AND role = ? AND actor_role = ? AND actor_key = ?');
  const deleteRoleRow = database.prepare('DELETE FROM memory_actor_roles WHERE memory_id = ? AND role = ? AND actor_role = ? AND actor_key = ?');
  const promoteRolePrimary = database.prepare('UPDATE memory_actor_roles SET is_primary = 1 WHERE memory_id = ? AND role = ? AND actor_role = ? AND actor_key = ?');
  for (const row of roleRowsByKey.values()) {
    const nextKey = remapActorKey(row.actor_key, loserToKeeper);
    if (nextKey === row.actor_key) continue;
    const existing = getRoleRow.get(row.memory_id, row.role, row.actor_role, nextKey);
    if (!existing) {
      updateRoleKey.run(nextKey, row.memory_id, row.role, row.actor_role, row.actor_key);
    } else {
      deleteRoleRow.run(row.memory_id, row.role, row.actor_role, row.actor_key);
      if (row.is_primary && !existing.is_primary) {
        promoteRolePrimary.run(row.memory_id, row.role, row.actor_role, nextKey);
      }
    }
  }

  const samePersonRemappedMemoryIds = new Set();
  const affectedFactMemoryIds = new Set(closure.factSourceMemoryIds);
  const nonDeletedAffectedMemoryIds = new Set();
  if (closure.affectedMemoryIds.size) {
    const nodes = database.prepare(`
      WITH mids AS (SELECT value AS id FROM json_each(?))
      SELECT node.id, node.status, node.representation_layer, node.state_family,
        node.subject_key, node.metadata_json
      FROM mids
      CROSS JOIN memory_nodes AS node INDEXED BY memory_nodes_id_agent
        ON node.id = mids.id AND node.agent_id = ?
    `).all(JSON.stringify([...closure.affectedMemoryIds]), agentId);
    const updateNode = database.prepare('UPDATE memory_nodes SET subject_key = ?, metadata_json = ? WHERE id = ?');
    for (const node of nodes) {
      if (node.status !== 'deleted') nonDeletedAffectedMemoryIds.add(node.id);
      const metadata = parseJson(node.metadata_json, {});
      if (metadata.eventSourceErased === true || metadata.eventSourceErased === 1) continue;
      if (ownsPersonFacts(node)) affectedFactMemoryIds.add(node.id);
      const prevSamePerson = JSON.stringify(metadata.reportedStateDraft?.samePerson || null);
      const nextSubjectKey = remapActorKey(node.subject_key, loserToKeeper);
      const nextMeta = remapStructuredEntityRefs(metadata, loserToKeeper);
      if (nextSubjectKey !== node.subject_key || nextMeta.changed) {
        updateNode.run(nextSubjectKey, nextMeta.changed ? JSON.stringify(nextMeta.value) : node.metadata_json, node.id);
        const nextSamePerson = JSON.stringify((nextMeta.changed ? nextMeta.value : metadata).reportedStateDraft?.samePerson || null);
        if (nextSamePerson !== prevSamePerson || (nextMeta.changed && metadata.reportedStateDraft?.samePerson)) {
          samePersonRemappedMemoryIds.add(node.id);
          affectedFactMemoryIds.add(node.id);
        }
      }
    }
  }

  if (samePersonRemappedMemoryIds.size) {
    const clearWitness = database.prepare(`
      UPDATE memory_sources
      SET metadata_json = json_remove(metadata_json, '$.personFactSamePersonWitness')
      WHERE memory_id = ? AND json_type(metadata_json, '$.personFactSamePersonWitness') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM source_records AS sr
          WHERE sr.id = memory_sources.source_id AND json_extract(sr.metadata_json, '$.eventSourceErased') = 1
        )
    `);
    for (const memoryId of samePersonRemappedMemoryIds) clearWitness.run(memoryId);
  }

  if (closure.affectedEdges.size) {
    const updateEdge = database.prepare('UPDATE memory_edges SET metadata_json = ? WHERE id = ?');
    for (const edge of closure.affectedEdges.values()) {
      const metadata = parseJson(edge.metadata_json, {});
      if (edge.relation === 'shares_entity') {
        const mapped = remapSharesEntityMetadata(metadata, loserToKeeper);
        if (mapped.changed) updateEdge.run(JSON.stringify(mapped.metadata), edge.id);
      } else {
        const mapped = remapStructuredEntityRefs(metadata, loserToKeeper);
        if (mapped.changed) updateEdge.run(JSON.stringify(mapped.value), edge.id);
      }
    }
  }

  if (closure.affectedMemoryIds.size) {
    const ctxRows = database.prepare(`
      WITH mids AS (SELECT value AS memory_id FROM json_each(?))
      SELECT ctx.id, ctx.metadata_json
      FROM mids
      CROSS JOIN memory_retrieval_contexts AS ctx INDEXED BY memory_retrieval_contexts_memory
        ON ctx.agent_id = ? AND ctx.memory_id = mids.memory_id
      CROSS JOIN memory_nodes AS node INDEXED BY memory_nodes_id_agent
        ON node.id = ctx.memory_id AND node.agent_id = ctx.agent_id
      WHERE json_extract(node.metadata_json, '$.eventSourceErased') IS NOT 1
    `).all(JSON.stringify([...closure.affectedMemoryIds]), agentId);
    const updateCtx = database.prepare('UPDATE memory_retrieval_contexts SET metadata_json = ? WHERE id = ?');
    for (const row of ctxRows) {
      const mapped = remapStructuredEntityRefs(parseJson(row.metadata_json, {}), loserToKeeper);
      if (mapped.changed) updateCtx.run(JSON.stringify(mapped.value), row.id);
    }
  }

  applyJsonTableRemap(database, agentId, closure.affectedRequestIds, loserToKeeper, {
    table: 'memory_state_analysis_requests', idIndex: 'memory_state_analysis_requests_id_agent', subjectKey: true,
    jsonCols: [{ name: 'target_spec_json' }, { name: 'metadata_json' }],
  });
  applyJsonTableRemap(database, agentId, closure.affectedRunIds, loserToKeeper, {
    table: 'memory_state_analysis_runs', idIndex: 'memory_state_analysis_runs_id_agent', subjectKey: true,
    jsonCols: [{ name: 'output_json' }, { name: 'metadata_json' }],
  });
  remapObservationsSafely(database, agentId, closure.affectedObservationIds, loserToKeeper);
  applyJsonTableRemap(database, agentId, closure.affectedReportedProposalIds, loserToKeeper, {
    table: 'memory_reported_state_proposals', idIndex: 'memory_reported_state_proposals_id_agent', subjectKey: true,
    jsonCols: [{ name: 'draft_json' }, { name: 'metadata_json' }],
  });
  applyJsonTableRemap(database, agentId, closure.affectedPrefProposalIds, loserToKeeper, {
    table: 'memory_preference_state_proposals', idIndex: 'memory_preference_state_proposals_id_agent', subjectKey: true,
    jsonCols: [{ name: 'scope_json' }, { name: 'metadata_json' }],
  });
  applyJsonTableRemap(database, agentId, closure.affectedPromoProposalIds, loserToKeeper, {
    table: 'memory_state_promotion_proposals', idIndex: 'memory_state_promotion_proposals_id_agent', subjectKey: true,
    jsonCols: [{ name: 'metadata_json' }],
  });
  applyJsonTableRemap(database, agentId, closure.affectedDecisionIds, loserToKeeper, {
    table: 'memory_ingestion_decisions', subjectKey: false,
    jsonCols: [{ name: 'candidate_json' }, { name: 'resolved_candidate_json' }],
  });
  applyJsonTableRemap(database, agentId, closure.affectedStructureProposalIds, loserToKeeper, {
    table: 'memory_structure_proposals', subjectKey: true,
    jsonCols: [{ name: 'actor_roles_json', fallback: [], parentKey: 'actorRoles' }, { name: 'metadata_json' }],
  });
  applyJsonTableRemap(database, agentId, closure.affectedRelationProposalIds, loserToKeeper, {
    table: 'memory_relation_proposals', idIndex: 'memory_relation_proposals_id_agent', subjectKey: false,
    jsonCols: [{ name: 'metadata_json' }],
  });
  applyJsonTableRemap(database, agentId, closure.affectedConsolidationRunIds, loserToKeeper, {
    table: 'memory_consolidation_runs', subjectKey: false,
    jsonCols: [{ name: 'metadata_json' }],
  });

  const updateEntity = database.prepare('UPDATE entities SET aliases_json = ?, metadata_json = ?, updated_at = ? WHERE agent_id = ? AND id = ?');
  const deleteEntityNames = database.prepare('DELETE FROM entity_names WHERE entity_id = ?');
  const insertEntityName = database.prepare('INSERT INTO entity_names (entity_id, agent_id, kind, name_key) VALUES (?, ?, ?, ?)');
  for (const { keeper, mergedAliases, mergedMetadata } of merges) {
    const nextAliasesJson = JSON.stringify(mergedAliases);
    const nextMetadataJson = JSON.stringify(mergedMetadata);
    if (nextAliasesJson !== keeper.aliases_json || nextMetadataJson !== keeper.metadata_json) {
      updateEntity.run(nextAliasesJson, nextMetadataJson, timestamp, agentId, keeper.id);
    }
    deleteEntityNames.run(keeper.id);
    for (const key of entityNameKeys({ canonicalName: keeper.canonical_name, aliases: mergedAliases })) {
      insertEntityName.run(keeper.id, agentId, keeper.kind, key);
    }
  }

  if (personStorageReady) {
    const deleteFactByHolder = database.prepare('DELETE FROM person_fact_index WHERE agent_id = ? AND holder_entity_id = ?');
    const deleteFactByCounterpart = database.prepare('DELETE FROM person_fact_index WHERE agent_id = ? AND counterpart_entity_id = ?');
    for (const loserId of loserIds) {
      deleteFactByHolder.run(agentId, loserId);
      deleteFactByCounterpart.run(agentId, loserId);
    }
  }
  const deleteEntity = database.prepare('DELETE FROM entities WHERE agent_id = ? AND id = ?');
  for (const loserId of loserIds) deleteEntity.run(agentId, loserId);

  applyCapturedSnapshots(repository, agentId, snapshots);

  if (personStorageReady) {
    for (const factId of affectedFactMemoryIds) repository.queuePersonProjection({ factId });
    for (const searchId of nonDeletedAffectedMemoryIds) repository.queuePersonProjection({ searchId });
    for (const { keeper } of merges) repository.queuePersonProjection({ agentId, entityId: keeper.id });
  }
}
