import { MEMORY_STATE_FAMILIES } from './ontology.mjs';
import { REPORTED_COUNTERPART_INDEX } from './person-storage.mjs';
import { parseJson } from './repository-shared.mjs';

const STATE_FAMILIES_JSON = JSON.stringify(MEMORY_STATE_FAMILIES);

export function collectAffectedClosure(database, agentId, loserIds, personStorageReady) {
  const loserIdsJson = JSON.stringify(loserIds);
  const loserSubjectKeys = new Set(loserIds.map(id => `entity:${id}`));

  const loserBindings = database.prepare(`
    WITH target AS (SELECT value AS id FROM json_each(?))
    SELECT b.actor_role, b.actor_key, b.entity_id, b.display_name, b.provenance, b.metadata_json, b.created_at
    FROM target
    CROSS JOIN actor_entity_bindings AS b INDEXED BY actor_entity_bindings_entity
      ON b.agent_id = ? AND b.entity_id = target.id
  `).all(loserIdsJson, agentId);
  const allLoserActorKeys = new Set(loserSubjectKeys);
  for (const binding of loserBindings) {
    if (binding.actor_role === 'other' && binding.actor_key) allLoserActorKeys.add(binding.actor_key);
  }
  const loserSubjectKeysJson = JSON.stringify([...loserSubjectKeys]);
  const allLoserActorKeysJson = JSON.stringify([...allLoserActorKeys]);

  const directMemoryIds = new Set();
  const factSourceMemoryIds = new Set();
  const addMemoryRows = rows => {
    for (const row of rows) {
      if (row.memory_id) directMemoryIds.add(row.memory_id);
      if (row.id) directMemoryIds.add(row.id);
    }
  };

  addMemoryRows(database.prepare(`
    WITH target AS (SELECT value AS id FROM json_each(?))
    SELECT DISTINCT link.memory_id
    FROM target
    CROSS JOIN memory_entities AS link INDEXED BY memory_entities_entity ON link.entity_id = target.id
  `).all(loserIdsJson));

  if (personStorageReady) {
    addMemoryRows(database.prepare(`
      WITH target AS (SELECT value AS id FROM json_each(?))
      SELECT DISTINCT span.memory_id
      FROM target
      CROSS JOIN memory_person_spans AS span INDEXED BY memory_person_spans_entity
        ON span.agent_id = ? AND span.entity_id = target.id
    `).all(loserIdsJson, agentId));

    const factRows = database.prepare(`
      WITH target AS (SELECT value AS id FROM json_each(?))
      SELECT fact.source_memory_id AS memory_id
      FROM target
      CROSS JOIN person_fact_index AS fact INDEXED BY person_fact_holder
        ON fact.agent_id = ? AND fact.holder_entity_id = target.id
      UNION
      SELECT fact.source_memory_id AS memory_id
      FROM target
      CROSS JOIN person_fact_index AS fact INDEXED BY person_fact_counterpart
        ON fact.agent_id = ? AND fact.counterpart_entity_id = target.id
    `).all(loserIdsJson, agentId, agentId);
    for (const row of factRows) {
      directMemoryIds.add(row.memory_id);
      factSourceMemoryIds.add(row.memory_id);
    }
  }

  addMemoryRows(database.prepare(`
    WITH keys AS (SELECT value AS actor_key FROM json_each(?))
    SELECT DISTINCT role.memory_id
    FROM keys
    CROSS JOIN memory_actor_roles AS role INDEXED BY memory_actor_roles_actor
      ON role.agent_id = ? AND role.actor_role = 'other' AND role.actor_key = keys.actor_key
  `).all(allLoserActorKeysJson, agentId));

  addMemoryRows(database.prepare(`
    WITH keys AS (SELECT value AS subject_key FROM json_each(?))
    SELECT DISTINCT node.id
    FROM keys
    CROSS JOIN memory_nodes AS node INDEXED BY memory_nodes_canonical
      ON node.agent_id = ? AND node.subject_role = 'other' AND node.subject_key = keys.subject_key
  `).all(allLoserActorKeysJson, agentId));

  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?").get(REPORTED_COUNTERPART_INDEX)) {
    addMemoryRows(database.prepare(`
      WITH keys AS (SELECT value AS subject_key FROM json_each(?))
      SELECT DISTINCT node.id
      FROM keys
      CROSS JOIN memory_nodes AS node INDEXED BY ${REPORTED_COUNTERPART_INDEX}
        ON node.agent_id = ?
       AND json_extract(node.metadata_json, '$.reportedStateDraft.counterpart.role') = 'other'
       AND json_extract(node.metadata_json, '$.reportedStateDraft.counterpart.key') = keys.subject_key
      WHERE node.representation_layer = 'reported' AND node.state_family = 'relationship'
    `).all(allLoserActorKeysJson, agentId));
  }

  const verifiedDirectMemoryIds = new Set();
  const directProposalIdsFromNodes = { reported: new Set(), pref: new Set() };
  if (directMemoryIds.size) {
    const rows = database.prepare(`
      WITH mids AS (SELECT value AS id FROM json_each(?))
      SELECT node.id,
        json_extract(node.metadata_json, '$.reportedStateProposalId') AS reported_proposal_id,
        json_extract(node.metadata_json, '$.preferenceProposalId') AS pref_proposal_id
      FROM mids
      CROSS JOIN memory_nodes AS node INDEXED BY memory_nodes_id_agent
        ON node.id = mids.id AND node.agent_id = ?
    `).all(JSON.stringify([...directMemoryIds]), agentId);
    for (const row of rows) {
      verifiedDirectMemoryIds.add(row.id);
      if (row.reported_proposal_id) directProposalIdsFromNodes.reported.add(row.reported_proposal_id);
      if (row.pref_proposal_id) directProposalIdsFromNodes.pref.add(row.pref_proposal_id);
    }
  }
  const directMemoryIdsJson = JSON.stringify([...verifiedDirectMemoryIds]);

  const queryStateTableByTarget = (table, indexName) => database.prepare(`
    WITH families AS (SELECT value AS state_family FROM json_each(?)),
         keys AS (SELECT value AS subject_key FROM json_each(?))
    SELECT t.id
    FROM families
    CROSS JOIN keys
    CROSS JOIN ${table} AS t INDEXED BY ${indexName}
      ON t.agent_id = ? AND t.state_family = families.state_family
     AND t.subject_role = 'other' AND t.subject_key = keys.subject_key
  `).all(STATE_FAMILIES_JSON, loserSubjectKeysJson, agentId);

  const affectedRequestIds = new Set();
  if (verifiedDirectMemoryIds.size) {
    for (const row of database.prepare(`
      WITH mids AS (SELECT value AS memory_id FROM json_each(?))
      SELECT DISTINCT link.request_id AS id
      FROM mids
      CROSS JOIN memory_state_analysis_request_memories AS link INDEXED BY memory_state_analysis_request_memories_memory
        ON link.agent_id = ? AND link.memory_id = mids.memory_id
    `).all(directMemoryIdsJson, agentId)) affectedRequestIds.add(row.id);
  }
  for (const row of queryStateTableByTarget('memory_state_analysis_requests', 'memory_state_analysis_requests_target')) {
    affectedRequestIds.add(row.id);
  }
  for (const row of database.prepare(`
    SELECT id FROM memory_state_analysis_requests INDEXED BY memory_state_analysis_requests_pending
    WHERE agent_id = ? AND status = 'pending'
  `).all(agentId)) affectedRequestIds.add(row.id);

  const affectedObservationIds = new Set();
  if (verifiedDirectMemoryIds.size) {
    for (const row of database.prepare(`
      WITH mids AS (SELECT value AS memory_id FROM json_each(?))
      SELECT DISTINCT obs.id
      FROM mids
      CROSS JOIN memory_state_evidence_observations AS obs INDEXED BY memory_state_evidence_observations_memory
        ON obs.agent_id = ? AND obs.memory_id = mids.memory_id
    `).all(directMemoryIdsJson, agentId)) affectedObservationIds.add(row.id);
  }
  for (const row of queryStateTableByTarget('memory_state_evidence_observations', 'memory_state_evidence_observations_target')) {
    affectedObservationIds.add(row.id);
  }

  const affectedRunIds = new Set();
  if (verifiedDirectMemoryIds.size) {
    for (const row of database.prepare(`
      WITH mids AS (SELECT value AS memory_id FROM json_each(?))
      SELECT DISTINCT link.analysis_run_id AS id
      FROM mids
      CROSS JOIN memory_state_analysis_run_memories AS link INDEXED BY memory_state_analysis_run_memories_memory
        ON link.agent_id = ? AND link.memory_id = mids.memory_id
    `).all(directMemoryIdsJson, agentId)) affectedRunIds.add(row.id);
  }
  for (const row of queryStateTableByTarget('memory_state_analysis_runs', 'memory_state_analysis_runs_target')) {
    affectedRunIds.add(row.id);
  }
  if (affectedObservationIds.size) {
    for (const row of database.prepare(`
      WITH obs AS (SELECT value AS observation_id FROM json_each(?))
      SELECT DISTINCT link.analysis_run_id AS id
      FROM obs
      CROSS JOIN memory_state_observation_runs AS link
        ON link.observation_id = obs.observation_id AND link.agent_id = ?
    `).all(JSON.stringify([...affectedObservationIds]), agentId)) affectedRunIds.add(row.id);
  }

  const affectedReportedProposalIds = new Set(directProposalIdsFromNodes.reported);
  if (affectedObservationIds.size) {
    for (const row of database.prepare(`
      WITH obs AS (SELECT value AS observation_id FROM json_each(?))
      SELECT DISTINCT link.proposal_id AS id
      FROM obs
      CROSS JOIN memory_reported_state_proposal_observations AS link INDEXED BY memory_reported_state_proposal_observations_observation
        ON link.agent_id = ? AND link.observation_id = obs.observation_id
    `).all(JSON.stringify([...affectedObservationIds]), agentId)) affectedReportedProposalIds.add(row.id);
  }
  for (const row of queryStateTableByTarget('memory_reported_state_proposals', 'memory_reported_state_proposals_target')) {
    affectedReportedProposalIds.add(row.id);
  }
  for (const row of database.prepare(`
    SELECT id FROM memory_reported_state_proposals INDEXED BY memory_reported_state_proposals_review
    WHERE agent_id = ? AND review_state = 'pending'
  `).all(agentId)) affectedReportedProposalIds.add(row.id);

  const affectedPrefProposalIds = new Set(directProposalIdsFromNodes.pref);
  if (verifiedDirectMemoryIds.size) {
    for (const row of database.prepare(`
      WITH mids AS (SELECT value AS memory_id FROM json_each(?))
      SELECT DISTINCT link.proposal_id AS id
      FROM mids
      CROSS JOIN memory_preference_proposal_evidence AS link INDEXED BY memory_preference_proposal_evidence_memory
        ON link.agent_id = ? AND link.memory_id = mids.memory_id
    `).all(directMemoryIdsJson, agentId)) affectedPrefProposalIds.add(row.id);
  }
  for (const row of database.prepare(`
    WITH keys AS (SELECT value AS subject_key FROM json_each(?))
    SELECT DISTINCT p.id
    FROM keys
    CROSS JOIN memory_preference_state_proposals AS p INDEXED BY memory_preference_state_proposals_canonical
      ON p.agent_id = ? AND p.subject_role = 'other' AND p.subject_key = keys.subject_key
  `).all(loserSubjectKeysJson, agentId)) affectedPrefProposalIds.add(row.id);
  for (const row of database.prepare(`
    SELECT id FROM memory_preference_state_proposals INDEXED BY memory_preference_state_proposals_review
    WHERE agent_id = ? AND review_state = 'pending'
  `).all(agentId)) affectedPrefProposalIds.add(row.id);

  const affectedPromoProposalIds = new Set();
  for (const row of queryStateTableByTarget('memory_state_promotion_proposals', 'memory_state_promotion_proposals_identity')) {
    affectedPromoProposalIds.add(row.id);
  }
  for (const row of database.prepare(`
    SELECT id FROM memory_state_promotion_proposals INDEXED BY memory_state_promotion_proposals_review
    WHERE agent_id = ? AND review_state = 'pending'
  `).all(agentId)) affectedPromoProposalIds.add(row.id);

  const affectedMemoryIds = new Set(verifiedDirectMemoryIds);
  const addId = value => { if (value) affectedMemoryIds.add(value); };

  if (affectedReportedProposalIds.size) {
    for (const row of database.prepare(`
      WITH pids AS (SELECT value AS id FROM json_each(?))
      SELECT p.result_memory_id, p.previous_memory_id,
        json_extract(p.metadata_json, '$.semanticMemoryId') AS semantic_memory_id,
        json_extract(p.metadata_json, '$.reportedPreferenceApplication.suspendedMemoryId') AS suspended_memory_id
      FROM pids
      CROSS JOIN memory_reported_state_proposals AS p INDEXED BY memory_reported_state_proposals_id_agent
        ON p.id = pids.id AND p.agent_id = ?
    `).all(JSON.stringify([...affectedReportedProposalIds]), agentId)) {
      addId(row.result_memory_id);
      addId(row.previous_memory_id);
      addId(row.semantic_memory_id);
      addId(row.suspended_memory_id);
    }
  }
  if (affectedPrefProposalIds.size) {
    for (const row of database.prepare(`
      WITH pids AS (SELECT value AS id FROM json_each(?))
      SELECT p.result_memory_id, p.previous_memory_id,
        json_extract(p.metadata_json, '$.canonicalReview.synthesisRunId') AS synthesis_run_id,
        json_extract(p.metadata_json, '$.canonicalReview.criticRunId') AS critic_run_id
      FROM pids
      CROSS JOIN memory_preference_state_proposals AS p INDEXED BY memory_preference_state_proposals_id_agent
        ON p.id = pids.id AND p.agent_id = ?
    `).all(JSON.stringify([...affectedPrefProposalIds]), agentId)) {
      addId(row.result_memory_id);
      addId(row.previous_memory_id);
      if (row.synthesis_run_id) affectedRunIds.add(row.synthesis_run_id);
      if (row.critic_run_id) affectedRunIds.add(row.critic_run_id);
    }
  }
  if (affectedPromoProposalIds.size) {
    for (const row of database.prepare(`
      WITH pids AS (SELECT value AS id FROM json_each(?))
      SELECT p.source_memory_id, p.result_memory_id
      FROM pids
      CROSS JOIN memory_state_promotion_proposals AS p INDEXED BY memory_state_promotion_proposals_id_agent
        ON p.id = pids.id AND p.agent_id = ?
    `).all(JSON.stringify([...affectedPromoProposalIds]), agentId)) {
      addId(row.source_memory_id);
      addId(row.result_memory_id);
    }
  }
  if (affectedMemoryIds.size) {
    for (const row of database.prepare(`
      WITH mids AS (SELECT value AS from_memory_id FROM json_each(?))
      SELECT DISTINCT edge.to_memory_id AS id
      FROM mids
      CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_from
        ON edge.agent_id = ? AND edge.from_memory_id = mids.from_memory_id
       AND edge.relation IN ('supports_topic', 'part_of_episode')
    `).all(JSON.stringify([...affectedMemoryIds]), agentId)) addId(row.id);
  }

  const affectedContainerIds = new Set();
  const batchIds = new Set();
  if (affectedMemoryIds.size) {
    for (const row of database.prepare(`
      WITH mids AS (SELECT value AS id FROM json_each(?))
      SELECT node.id, node.kind, node.status,
        json_extract(node.metadata_json, '$.extractionBatchId') AS batch_id
      FROM mids
      CROSS JOIN memory_nodes AS node INDEXED BY memory_nodes_id_agent
        ON node.id = mids.id AND node.agent_id = ?
    `).all(JSON.stringify([...affectedMemoryIds]), agentId)) {
      if (['episode', 'topic'].includes(row.kind) && row.status !== 'deleted') affectedContainerIds.add(row.id);
      if (row.batch_id) batchIds.add(row.batch_id);
    }
  }
  if (affectedRequestIds.size) {
    for (const row of database.prepare(`
      WITH rids AS (SELECT value AS id FROM json_each(?))
      SELECT req.batch_id
      FROM rids
      CROSS JOIN memory_state_analysis_requests AS req INDEXED BY memory_state_analysis_requests_id_agent
        ON req.id = rids.id AND req.agent_id = ?
    `).all(JSON.stringify([...affectedRequestIds]), agentId)) {
      if (row.batch_id) batchIds.add(row.batch_id);
    }
  }

  const affectedEdges = new Map();
  if (affectedMemoryIds.size) {
    const midsJson = JSON.stringify([...affectedMemoryIds]);
    const edgeRows = database.prepare(`
      WITH mids AS (SELECT value AS memory_id FROM json_each(?))
      SELECT edge.id, edge.from_memory_id, edge.to_memory_id, edge.relation, edge.provenance, edge.metadata_json
      FROM mids
      CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_from
        ON edge.agent_id = ? AND edge.from_memory_id = mids.memory_id
      UNION
      SELECT edge.id, edge.from_memory_id, edge.to_memory_id, edge.relation, edge.provenance, edge.metadata_json
      FROM mids
      CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_to
        ON edge.agent_id = ? AND edge.to_memory_id = mids.memory_id
    `).all(midsJson, agentId, agentId);
    for (const edge of edgeRows) affectedEdges.set(edge.id, edge);
  }

  const affectedRelationProposalIds = new Set();
  for (const row of database.prepare(`
    SELECT id FROM memory_relation_proposals INDEXED BY memory_relation_proposals_review
    WHERE agent_id = ? AND review_state = 'pending'
  `).all(agentId)) affectedRelationProposalIds.add(row.id);
  if (affectedMemoryIds.size) {
    const midsJson = JSON.stringify([...affectedMemoryIds]);
    for (const row of database.prepare(`
      WITH mids AS (SELECT value AS memory_id FROM json_each(?))
      SELECT DISTINCT p.id
      FROM mids
      CROSS JOIN memory_relation_proposals AS p INDEXED BY memory_relation_proposals_endpoints
        ON p.agent_id = ? AND p.from_memory_id = mids.memory_id
    `).all(midsJson, agentId)) affectedRelationProposalIds.add(row.id);

    for (const row of database.prepare(`
      WITH mids AS (SELECT value AS memory_id FROM json_each(?)),
           srcs AS (SELECT DISTINCT ms.source_id FROM mids CROSS JOIN memory_sources AS ms ON ms.memory_id = mids.memory_id)
      SELECT DISTINCT ev.proposal_id AS id
      FROM srcs
      CROSS JOIN memory_relation_proposal_evidence AS ev INDEXED BY memory_relation_proposal_evidence_source
        ON ev.agent_id = ? AND ev.source_id = srcs.source_id
    `).all(midsJson, agentId)) affectedRelationProposalIds.add(row.id);
  }
  for (const edge of affectedEdges.values()) {
    const proposalId = parseJson(edge.metadata_json, {})?.relationProposalId;
    if (proposalId) affectedRelationProposalIds.add(proposalId);
  }

  const affectedStructureProposalIds = new Set();
  for (const row of database.prepare(`
    SELECT id FROM memory_structure_proposals INDEXED BY memory_structure_proposals_review
    WHERE agent_id = ? AND review_state = 'pending'
  `).all(agentId)) affectedStructureProposalIds.add(row.id);
  if (affectedContainerIds.size) {
    for (const row of database.prepare(`
      WITH cids AS (SELECT value AS target_memory_id FROM json_each(?))
      SELECT DISTINCT p.id
      FROM cids
      CROSS JOIN memory_structure_proposals AS p INDEXED BY memory_structure_proposals_target
        ON p.agent_id = ? AND p.target_memory_id = cids.target_memory_id
    `).all(JSON.stringify([...affectedContainerIds]), agentId)) affectedStructureProposalIds.add(row.id);
  }

  const affectedDecisionIds = new Set();
  for (const row of database.prepare(`
    SELECT id FROM memory_ingestion_decisions INDEXED BY memory_ingestion_decisions_review
    WHERE agent_id = ? AND review_state = 'pending'
  `).all(agentId)) affectedDecisionIds.add(row.id);
  if (batchIds.size) {
    for (const row of database.prepare(`
      WITH bids AS (SELECT value AS batch_id FROM json_each(?))
      SELECT DISTINCT d.id
      FROM bids
      CROSS JOIN memory_ingestion_decisions AS d INDEXED BY memory_ingestion_decisions_batch
        ON d.agent_id = ? AND d.batch_id = bids.batch_id
    `).all(JSON.stringify([...batchIds]), agentId)) affectedDecisionIds.add(row.id);
  }

  const affectedConsolidationRunIds = new Set();
  for (const status of ['planned', 'running', 'failed']) {
    for (const row of database.prepare(`
      SELECT id FROM memory_consolidation_runs INDEXED BY memory_consolidation_runs_status
      WHERE agent_id = ? AND status = ?
    `).all(agentId, status)) affectedConsolidationRunIds.add(row.id);
  }

  return {
    loserBindings,
    loserSubjectKeys,
    allLoserActorKeys,
    factSourceMemoryIds,
    affectedMemoryIds,
    affectedContainerIds,
    affectedEdges,
    affectedRequestIds,
    affectedObservationIds,
    affectedRunIds,
    affectedReportedProposalIds,
    affectedPrefProposalIds,
    affectedPromoProposalIds,
    affectedRelationProposalIds,
    affectedStructureProposalIds,
    affectedDecisionIds,
    affectedConsolidationRunIds,
  };
}
