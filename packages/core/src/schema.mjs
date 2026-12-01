import { EVENT_SOURCE_MIGRATION } from './schema-event-sources.mjs';
import { backfillSearchRows, backfillConceptSearchRows } from './search-index.mjs';
import { memoryWorldsCompatible } from './ontology.mjs';
import { entityLabelKey, entityLabelOccurs, entityNameKeys } from './entity-identity.mjs';
import { restoreEventContinuityEdges } from './event-continuity-policy.mjs';
import { retireRedundantEventAssociations } from './association-graph.mjs';
import { MemoryRepository } from './repository.mjs';
import { structureKnownAt } from './structure-provenance.mjs';
import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES } from './maintenance-tasks.mjs';
import { prepareMemoryEmbeddingDocument, prepareSchema59MemoryEmbeddingDocument } from './retrieval-context.mjs';
import { migrateExtractedWorlds } from './schema-world-scopes.mjs';
import { installAssociationChangeTracking } from './association-graph-changes.mjs';
import { PERSON_REFERENCE_MIGRATION } from './schema-person-references.mjs';
import { projectIndexedParticipantText, writeMemoryPersonSpans } from './person-storage.mjs';
import { joinPersonText, slicePersonText } from './person-text.mjs';
import { enqueueMemoryEmbeddingRefresh, withEmbeddingInputMutation } from './embedding-invalidation.mjs';

export const SCHEMA_VERSION = 74;

export const MIGRATIONS = Object.freeze([
  {
    version: 1,
    name: "initial-memory-graph",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS source_records (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_locator TEXT NOT NULL DEFAULT '',
        external_id TEXT NOT NULL,
        occurred_at TEXT,
        recorded_at TEXT NOT NULL,
        speaker TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE (agent_id, source_kind, external_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS source_records_agent_time
        ON source_records (agent_id, occurred_at, recorded_at);

      CREATE TABLE IF NOT EXISTS memory_nodes (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        layer TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        event_date TEXT,
        event_start TEXT,
        event_end TEXT,
        recorded_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'superseded', 'disputed', 'archived', 'deleted')),
        confidence REAL NOT NULL DEFAULT 1
          CHECK (confidence >= 0 AND confidence <= 1),
        importance REAL NOT NULL DEFAULT 0.5
          CHECK (importance >= 0 AND importance <= 1),
        perspective TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_nodes_agent_kind
        ON memory_nodes (agent_id, kind, status);
      CREATE INDEX IF NOT EXISTS memory_nodes_agent_event
        ON memory_nodes (agent_id, event_date, event_start, event_end);

      CREATE TABLE IF NOT EXISTS memory_sources (
        memory_id TEXT NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES source_records(id) ON DELETE RESTRICT,
        relation TEXT NOT NULL DEFAULT 'evidence',
        created_at TEXT NOT NULL,
        PRIMARY KEY (memory_id, source_id, relation)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_sources_source
        ON memory_sources (source_id, memory_id);

      CREATE TABLE IF NOT EXISTS memory_edges (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        from_memory_id TEXT NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
        to_memory_id TEXT NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
        relation TEXT NOT NULL,
        direction TEXT NOT NULL DEFAULT 'directed'
          CHECK (direction IN ('directed', 'undirected')),
        weight REAL NOT NULL DEFAULT 0.5
          CHECK (weight >= 0 AND weight <= 1),
        confidence REAL NOT NULL DEFAULT 1
          CHECK (confidence >= 0 AND confidence <= 1),
        provenance TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, from_memory_id, to_memory_id, relation)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_edges_from
        ON memory_edges (agent_id, from_memory_id, relation, weight DESC);
      CREATE INDEX IF NOT EXISTS memory_edges_to
        ON memory_edges (agent_id, to_memory_id, relation, weight DESC);

      CREATE TABLE IF NOT EXISTS entities (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        canonical_name TEXT NOT NULL,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, kind, canonical_name)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS memory_entities (
        memory_id TEXT NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
        entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'about',
        created_at TEXT NOT NULL,
        PRIMARY KEY (memory_id, entity_id, role)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_entities_entity
        ON memory_entities (entity_id, memory_id);

      CREATE TABLE IF NOT EXISTS memory_embeddings (
        memory_id TEXT NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        dimensions INTEGER NOT NULL CHECK (dimensions > 0),
        content_hash TEXT NOT NULL,
        vector BLOB NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (memory_id, model)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS import_runs (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        importer TEXT NOT NULL,
        source_path TEXT NOT NULL,
        source_fingerprint TEXT NOT NULL,
        status TEXT NOT NULL
          CHECK (status IN ('running', 'completed', 'failed')),
        records_seen INTEGER NOT NULL DEFAULT 0,
        records_added INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        error TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}'
      ) STRICT;

      CREATE INDEX IF NOT EXISTS import_runs_source
        ON import_runs (agent_id, importer, source_path, started_at DESC);
    `,
  },
  {
    version: 2,
    name: "memory-meaning-and-lifecycle",
    sql: `
      ALTER TABLE memory_nodes ADD COLUMN subject_role TEXT NOT NULL DEFAULT 'unknown'
        CHECK (subject_role IN ('user', 'agent', 'shared', 'other', 'world', 'unknown'));
      ALTER TABLE memory_nodes ADD COLUMN subject_key TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_nodes ADD COLUMN canonical_key TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_nodes ADD COLUMN reality TEXT NOT NULL DEFAULT 'real'
        CHECK (reality IN ('real', 'hypothetical', 'fictional', 'roleplay', 'unknown'));
      ALTER TABLE memory_nodes ADD COLUMN evidence_mode TEXT NOT NULL DEFAULT 'imported'
        CHECK (evidence_mode IN ('explicit', 'observed', 'inferred', 'manual', 'imported'));
      ALTER TABLE memory_nodes ADD COLUMN temporal_state TEXT NOT NULL DEFAULT 'historical'
        CHECK (temporal_state IN (
          'current', 'historical', 'planned', 'in_progress',
          'completed', 'cancelled', 'timeless', 'unknown'
        ));
      ALTER TABLE memory_nodes ADD COLUMN revision_action TEXT NOT NULL DEFAULT 'add'
        CHECK (revision_action IN (
          'add', 'reinforce', 'update', 'correct',
          'contradict', 'complete', 'cancel'
        ));
      ALTER TABLE memory_nodes ADD COLUMN valid_from TEXT;
      ALTER TABLE memory_nodes ADD COLUMN valid_to TEXT;

      CREATE INDEX IF NOT EXISTS memory_nodes_canonical
        ON memory_nodes (
          agent_id, subject_role, subject_key, canonical_key, status, updated_at DESC
        );
    `,
  },
  {
    version: 3,
    name: "manual-memory-mutations",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_mutations (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        memory_id TEXT NOT NULL REFERENCES memory_nodes(id) ON DELETE RESTRICT,
        action TEXT NOT NULL
          CHECK (action IN ('edit', 'delete', 'restore')),
        actor TEXT NOT NULL DEFAULT 'human',
        reason TEXT NOT NULL DEFAULT '',
        before_json TEXT NOT NULL,
        after_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_mutations_memory
        ON memory_mutations (agent_id, memory_id, created_at DESC);
    `,
  },
  {
    version: 4,
    name: "memory-identity-time-and-evidence",
    sql: `
      ALTER TABLE source_records ADD COLUMN known_at TEXT;
      UPDATE source_records
      SET known_at = COALESCE(occurred_at, recorded_at)
      WHERE known_at IS NULL;

      ALTER TABLE memory_nodes ADD COLUMN known_at TEXT;
      UPDATE memory_nodes
      SET known_at = COALESCE(event_end, event_start, recorded_at)
      WHERE known_at IS NULL;

      CREATE INDEX IF NOT EXISTS memory_nodes_agent_known
        ON memory_nodes (agent_id, known_at, recorded_at);

      ALTER TABLE memory_sources ADD COLUMN authority TEXT NOT NULL DEFAULT 'legacy_unknown'
        CHECK (authority IN (
          'verbatim_record', 'subject_firsthand', 'participant_firsthand',
          'direct_observation', 'external_record', 'hearsay',
          'model_inference', 'manual', 'legacy_unknown', 'unknown'
        ));
      ALTER TABLE memory_sources ADD COLUMN source_trust REAL NOT NULL DEFAULT 0.5
        CHECK (source_trust >= 0 AND source_trust <= 1);
      ALTER TABLE memory_sources ADD COLUMN evidence_strength REAL NOT NULL DEFAULT 1
        CHECK (evidence_strength >= 0 AND evidence_strength <= 1);
      ALTER TABLE memory_sources ADD COLUMN provenance TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_sources ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE memory_sources ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
      UPDATE memory_sources SET updated_at = created_at WHERE updated_at = '';
      UPDATE memory_sources
      SET authority = 'verbatim_record', source_trust = 1
      WHERE relation = 'verbatim';

      CREATE TABLE IF NOT EXISTS memory_actor_roles (
        memory_id TEXT NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        role TEXT NOT NULL
          CHECK (role IN (
            'subject', 'experiencer', 'speaker', 'observer',
            'participant', 'belief_holder', 'preference_holder'
          )),
        actor_role TEXT NOT NULL
          CHECK (actor_role IN ('user', 'agent', 'shared', 'other', 'world', 'unknown')),
        actor_key TEXT NOT NULL DEFAULT '',
        is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
        confidence REAL NOT NULL DEFAULT 1
          CHECK (confidence >= 0 AND confidence <= 1),
        provenance TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (memory_id, role, actor_role, actor_key)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_actor_roles_actor
        ON memory_actor_roles (agent_id, actor_role, actor_key, role, memory_id);
      CREATE UNIQUE INDEX IF NOT EXISTS memory_actor_roles_primary_subject
        ON memory_actor_roles (memory_id)
        WHERE role = 'subject' AND is_primary = 1;

      INSERT OR IGNORE INTO memory_actor_roles (
        memory_id, agent_id, role, actor_role, actor_key,
        is_primary, confidence, provenance, metadata_json,
        created_at, updated_at
      )
      SELECT
        id, agent_id, 'subject', subject_role, subject_key,
        1, 1, 'schema-v4-backfill', '{}', created_at, updated_at
      FROM memory_nodes
      WHERE subject_role <> 'unknown';

      INSERT OR IGNORE INTO memory_actor_roles (
        memory_id, agent_id, role, actor_role, actor_key,
        is_primary, confidence, provenance, metadata_json,
        created_at, updated_at
      )
      SELECT
        id, agent_id, 'speaker', subject_role, subject_key,
        1, 1, 'schema-v4-utterance-backfill', '{}', created_at, updated_at
      FROM memory_nodes
      WHERE kind = 'utterance' AND subject_role <> 'unknown';
    `,
  },
  {
    version: 5,
    name: "memory-ingestion-decisions",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_ingestion_decisions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        candidate_index INTEGER NOT NULL CHECK (candidate_index >= 0),
        decision TEXT NOT NULL
          CHECK (decision IN ('store', 'review', 'reject')),
        result_status TEXT NOT NULL,
        review_state TEXT NOT NULL DEFAULT 'not_applicable'
          CHECK (review_state IN ('not_applicable', 'pending', 'accepted', 'dismissed')),
        reason_codes_json TEXT NOT NULL DEFAULT '[]',
        candidate_json TEXT NOT NULL,
        source_refs_json TEXT NOT NULL DEFAULT '[]',
        memory_id TEXT REFERENCES memory_nodes(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, batch_id, candidate_index)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_ingestion_decisions_review
        ON memory_ingestion_decisions (agent_id, review_state, created_at DESC);
      CREATE INDEX IF NOT EXISTS memory_ingestion_decisions_batch
        ON memory_ingestion_decisions (agent_id, batch_id, candidate_index);
    `,
  },
  {
    version: 6,
    name: "memory-ingestion-review-resolution",
    sql: `
      ALTER TABLE memory_ingestion_decisions
        ADD COLUMN source_ids_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE memory_ingestion_decisions
        ADD COLUMN known_at TEXT;
      ALTER TABLE memory_ingestion_decisions
        ADD COLUMN resolved_candidate_json TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE memory_ingestion_decisions
        ADD COLUMN resolution_note TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_ingestion_decisions
        ADD COLUMN resolved_by TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_ingestion_decisions
        ADD COLUMN resolved_at TEXT;
    `,
  },
  {
    version: 7,
    name: "memory-retrieval-traces",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_retrieval_traces (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        query_text TEXT NOT NULL DEFAULT '',
        query_hash TEXT NOT NULL,
        recall_intent TEXT NOT NULL DEFAULT '',
        chain_mode TEXT NOT NULL DEFAULT '',
        result_status TEXT NOT NULL,
        retrieval_mode TEXT NOT NULL DEFAULT '',
        seed_ids_json TEXT NOT NULL DEFAULT '[]',
        selected_ids_json TEXT NOT NULL DEFAULT '[]',
        paths_json TEXT NOT NULL DEFAULT '[]',
        matched_entity_ids_json TEXT NOT NULL DEFAULT '[]',
        context_chars INTEGER NOT NULL DEFAULT 0 CHECK (context_chars >= 0),
        candidate_count INTEGER NOT NULL DEFAULT 0 CHECK (candidate_count >= 0),
        vector_status TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_retrieval_traces_agent_time
        ON memory_retrieval_traces (agent_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS memory_retrieval_traces_result
        ON memory_retrieval_traces (agent_id, result_status, created_at DESC);

      CREATE TABLE IF NOT EXISTS memory_retrieval_feedback (
        id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL REFERENCES memory_retrieval_traces(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        signal TEXT NOT NULL,
        target_memory_ids_json TEXT NOT NULL DEFAULT '[]',
        note TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_retrieval_feedback_trace
        ON memory_retrieval_feedback (agent_id, trace_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS memory_retrieval_feedback_signal
        ON memory_retrieval_feedback (agent_id, signal, created_at DESC);
    `,
  },
  {
    version: 8,
    name: "memory-structure-proposals",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_structure_proposals (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        batch_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('episode', 'topic')),
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        subject_role TEXT NOT NULL DEFAULT 'unknown'
          CHECK (subject_role IN ('user', 'agent', 'shared', 'other', 'world', 'unknown')),
        subject_key TEXT NOT NULL DEFAULT '',
        event_date TEXT,
        event_start TEXT,
        event_end TEXT,
        member_ids_json TEXT NOT NULL DEFAULT '[]',
        actor_roles_json TEXT NOT NULL DEFAULT '[]',
        confidence REAL NOT NULL DEFAULT 0.5
          CHECK (confidence >= 0 AND confidence <= 1),
        rationale TEXT NOT NULL DEFAULT '',
        provenance TEXT NOT NULL DEFAULT '',
        proposal_hash TEXT NOT NULL,
        review_state TEXT NOT NULL DEFAULT 'pending'
          CHECK (review_state IN ('pending', 'accepted', 'dismissed')),
        result_memory_id TEXT REFERENCES memory_nodes(id) ON DELETE SET NULL,
        resolution_note TEXT NOT NULL DEFAULT '',
        resolved_by TEXT NOT NULL DEFAULT '',
        resolved_at TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, proposal_hash)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_structure_proposals_review
        ON memory_structure_proposals (agent_id, review_state, created_at DESC);
      CREATE INDEX IF NOT EXISTS memory_structure_proposals_batch
        ON memory_structure_proposals (agent_id, batch_id, created_at ASC);
    `,
  },
  {
    version: 9,
    name: "memory-structure-proposal-operations",
    sql: `
      ALTER TABLE memory_structure_proposals
        ADD COLUMN operation TEXT NOT NULL DEFAULT 'create'
          CHECK (operation IN ('create', 'attach'));
      ALTER TABLE memory_structure_proposals
        ADD COLUMN target_memory_id TEXT REFERENCES memory_nodes(id) ON DELETE SET NULL;

      CREATE INDEX IF NOT EXISTS memory_structure_proposals_target
        ON memory_structure_proposals (agent_id, target_memory_id, review_state, created_at DESC);
    `,
  },
  {
    version: 10,
    name: "memory-plasticity-shadow-state",
    sql: `
      CREATE UNIQUE INDEX IF NOT EXISTS memory_nodes_id_agent
        ON memory_nodes (id, agent_id);
      CREATE UNIQUE INDEX IF NOT EXISTS memory_edges_id_agent
        ON memory_edges (id, agent_id);

      CREATE TABLE IF NOT EXISTS memory_accessibility_state (
        memory_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        value REAL NOT NULL CHECK (value >= 0 AND value <= 1),
        policy_version TEXT NOT NULL,
        last_observation_window_id TEXT NOT NULL DEFAULT '',
        last_applied_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_accessibility_state_agent
        ON memory_accessibility_state (agent_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS memory_edge_relation_utility_state (
        edge_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        intent_view TEXT NOT NULL CHECK (length(trim(intent_view)) > 0),
        value REAL NOT NULL CHECK (value >= 0 AND value <= 1),
        policy_version TEXT NOT NULL,
        last_observation_window_id TEXT NOT NULL DEFAULT '',
        last_applied_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (edge_id, intent_view),
        FOREIGN KEY (edge_id, agent_id)
          REFERENCES memory_edges (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_edge_relation_utility_agent
        ON memory_edge_relation_utility_state (agent_id, intent_view, updated_at DESC);

      CREATE TABLE IF NOT EXISTS memory_plasticity_shadow_runs (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        observation_window_id TEXT NOT NULL,
        window_start TEXT NOT NULL,
        window_end TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        candidate_count INTEGER NOT NULL DEFAULT 0 CHECK (candidate_count >= 0),
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE (agent_id, policy_version, observation_window_id),
        CHECK (window_start < window_end)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_plasticity_shadow_runs_agent
        ON memory_plasticity_shadow_runs (agent_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS memory_plasticity_shadow_changes (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES memory_plasticity_shadow_runs(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        target_type TEXT NOT NULL CHECK (target_type IN ('memory', 'edge')),
        target_id TEXT NOT NULL CHECK (length(trim(target_id)) > 0),
        learning_target TEXT NOT NULL
          CHECK (learning_target IN ('accessibility', 'relation-utility', 'manual-review')),
        intent_view TEXT NOT NULL DEFAULT '',
        evidence_class TEXT NOT NULL,
        evidence_tier TEXT NOT NULL,
        candidate_direction TEXT NOT NULL CHECK (candidate_direction IN ('increase', 'decrease', 'hold')),
        current_value REAL NOT NULL CHECK (current_value >= 0 AND current_value <= 1),
        decayed_value REAL NOT NULL CHECK (decayed_value >= 0 AND decayed_value <= 1),
        positive_step REAL NOT NULL DEFAULT 0 CHECK (positive_step >= 0 AND positive_step <= 1),
        negative_step REAL NOT NULL DEFAULT 0 CHECK (negative_step >= 0 AND negative_step <= 1),
        proposed_value REAL NOT NULL CHECK (proposed_value >= 0 AND proposed_value <= 1),
        blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1)),
        block_reason TEXT NOT NULL DEFAULT '',
        evidence_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE (run_id, target_type, target_id, learning_target, intent_view),
        CHECK (
          (target_type = 'memory' AND intent_view = '')
          OR (target_type = 'edge' AND length(trim(intent_view)) > 0)
        )
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_plasticity_shadow_changes_run
        ON memory_plasticity_shadow_changes (agent_id, run_id, target_type, target_id);
    `,
  },
  {
    version: 11,
    name: "memory-plasticity-manual-application",
    sql: `
      ALTER TABLE memory_plasticity_shadow_changes
        ADD COLUMN target_policy_version TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_plasticity_shadow_changes
        ADD COLUMN base_state_exists INTEGER NOT NULL DEFAULT 0
          CHECK (base_state_exists IN (0, 1));
      ALTER TABLE memory_plasticity_shadow_changes
        ADD COLUMN base_state_value REAL
          CHECK (base_state_value IS NULL OR (base_state_value >= 0 AND base_state_value <= 1));
      ALTER TABLE memory_plasticity_shadow_changes
        ADD COLUMN base_state_policy_version TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_plasticity_shadow_changes
        ADD COLUMN base_state_observation_window_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_plasticity_shadow_changes
        ADD COLUMN base_state_applied_at TEXT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_plasticity_shadow_runs_id_agent
        ON memory_plasticity_shadow_runs (id, agent_id);

      CREATE TABLE IF NOT EXISTS memory_plasticity_applications (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('applied', 'rolled_back')),
        applied_count INTEGER NOT NULL DEFAULT 0 CHECK (applied_count >= 0),
        skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
        applied_by TEXT NOT NULL CHECK (length(trim(applied_by)) > 0),
        application_reason TEXT NOT NULL DEFAULT '',
        applied_at TEXT NOT NULL,
        rolled_back_by TEXT NOT NULL DEFAULT '',
        rollback_reason TEXT NOT NULL DEFAULT '',
        rolled_back_at TEXT,
        UNIQUE (agent_id, run_id),
        FOREIGN KEY (run_id, agent_id)
          REFERENCES memory_plasticity_shadow_runs (id, agent_id)
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_plasticity_applications_id_agent
        ON memory_plasticity_applications (id, agent_id);
      CREATE INDEX IF NOT EXISTS memory_plasticity_applications_agent
        ON memory_plasticity_applications (agent_id, applied_at DESC);

      CREATE TABLE IF NOT EXISTS memory_plasticity_application_changes (
        id TEXT PRIMARY KEY,
        application_id TEXT NOT NULL,
        shadow_change_id TEXT NOT NULL REFERENCES memory_plasticity_shadow_changes(id),
        agent_id TEXT NOT NULL,
        target_type TEXT NOT NULL CHECK (target_type IN ('memory', 'edge')),
        target_id TEXT NOT NULL CHECK (length(trim(target_id)) > 0),
        intent_view TEXT NOT NULL DEFAULT '',
        target_policy_version TEXT NOT NULL CHECK (length(trim(target_policy_version)) > 0),
        previous_exists INTEGER NOT NULL CHECK (previous_exists IN (0, 1)),
        previous_value REAL CHECK (previous_value IS NULL OR (previous_value >= 0 AND previous_value <= 1)),
        previous_policy_version TEXT NOT NULL DEFAULT '',
        previous_observation_window_id TEXT NOT NULL DEFAULT '',
        previous_applied_at TEXT,
        applied_value REAL NOT NULL CHECK (applied_value >= 0 AND applied_value <= 1),
        created_at TEXT NOT NULL,
        UNIQUE (application_id, target_type, target_id, intent_view),
        FOREIGN KEY (application_id, agent_id)
          REFERENCES memory_plasticity_applications (id, agent_id),
        CHECK (
          (target_type = 'memory' AND intent_view = '')
          OR (target_type = 'edge' AND length(trim(intent_view)) > 0)
        ),
        CHECK (
          (previous_exists = 0 AND previous_value IS NULL)
          OR (previous_exists = 1 AND previous_value IS NOT NULL)
        )
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_plasticity_application_changes_application
        ON memory_plasticity_application_changes (agent_id, application_id, target_type, target_id);
    `,
  },
  {
    version: 12,
    name: "memory-relation-proposals",
    sql: `
      CREATE UNIQUE INDEX IF NOT EXISTS source_records_id_agent
        ON source_records (id, agent_id);

      CREATE TABLE IF NOT EXISTS memory_relation_proposals (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        batch_id TEXT NOT NULL DEFAULT '',
        relation TEXT NOT NULL CHECK (relation IN ('causes')),
        from_memory_id TEXT NOT NULL,
        to_memory_id TEXT NOT NULL,
        direction TEXT NOT NULL DEFAULT 'directed' CHECK (direction = 'directed'),
        weight REAL NOT NULL DEFAULT 0.5 CHECK (weight >= 0 AND weight <= 1),
        confidence REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
        rationale TEXT NOT NULL DEFAULT '',
        provenance TEXT NOT NULL DEFAULT '',
        proposal_hash TEXT NOT NULL,
        review_state TEXT NOT NULL DEFAULT 'pending'
          CHECK (review_state IN ('pending', 'accepted', 'dismissed', 'revoked')),
        result_edge_id TEXT REFERENCES memory_edges(id) ON DELETE SET NULL,
        result_edge_updated_at TEXT,
        resolution_note TEXT NOT NULL DEFAULT '',
        resolved_by TEXT NOT NULL DEFAULT '',
        resolved_at TEXT,
        revoked_by TEXT NOT NULL DEFAULT '',
        revocation_note TEXT NOT NULL DEFAULT '',
        revoked_at TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, proposal_hash),
        CHECK (from_memory_id <> to_memory_id),
        FOREIGN KEY (from_memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (to_memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_relation_proposals_id_agent
        ON memory_relation_proposals (id, agent_id);
      CREATE INDEX IF NOT EXISTS memory_relation_proposals_review
        ON memory_relation_proposals (agent_id, review_state, created_at DESC);
      CREATE INDEX IF NOT EXISTS memory_relation_proposals_batch
        ON memory_relation_proposals (agent_id, batch_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS memory_relation_proposals_endpoints
        ON memory_relation_proposals (
          agent_id, from_memory_id, to_memory_id, relation, review_state
        );

      CREATE TABLE IF NOT EXISTS memory_relation_proposal_evidence (
        proposal_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        endpoint_coverage TEXT NOT NULL
          CHECK (endpoint_coverage IN ('from', 'to', 'both')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (proposal_id, source_id),
        FOREIGN KEY (proposal_id, agent_id)
          REFERENCES memory_relation_proposals (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (source_id, agent_id)
          REFERENCES source_records (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_relation_proposal_evidence_source
        ON memory_relation_proposal_evidence (agent_id, source_id, proposal_id);
    `,
  },
  {
    version: 13,
    name: "memory-consolidation-plans",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_consolidation_runs (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        trigger_ids_json TEXT NOT NULL DEFAULT '[]',
        candidate_ids_json TEXT NOT NULL DEFAULT '[]',
        candidate_reasons_json TEXT NOT NULL DEFAULT '{}',
        graph_edge_ids_json TEXT NOT NULL DEFAULT '[]',
        input_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'planned'
          CHECK (status IN ('planned', 'running', 'completed', 'no_proposals', 'failed', 'cancelled')),
        structure_proposal_ids_json TEXT NOT NULL DEFAULT '[]',
        relation_proposal_ids_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        UNIQUE (agent_id, policy_version, input_hash)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_consolidation_runs_agent
        ON memory_consolidation_runs (agent_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS memory_consolidation_runs_status
        ON memory_consolidation_runs (agent_id, status, created_at ASC);
    `,
  },
  {
    version: 14,
    name: "memory-preference-state-proposals",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_preference_state_proposals (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        batch_id TEXT NOT NULL DEFAULT '',
        subject_role TEXT NOT NULL
          CHECK (subject_role IN ('user', 'agent', 'shared', 'other')),
        subject_key TEXT NOT NULL CHECK (length(trim(subject_key)) > 0),
        canonical_key TEXT NOT NULL CHECK (length(trim(canonical_key)) > 0),
        subject_label TEXT NOT NULL CHECK (length(trim(subject_label)) > 0),
        object_label TEXT NOT NULL CHECK (length(trim(object_label)) > 0),
        scope_label TEXT NOT NULL DEFAULT '',
        scope_json TEXT NOT NULL DEFAULT '{}',
        previous_memory_id TEXT,
        proposed_level TEXT NOT NULL CHECK (proposed_level IN (
          'situational_tolerance', 'selection_tendency', 'stable_preference',
          'direct_preference', 'explicit_rejection', 'no_conclusion'
        )),
        transition TEXT NOT NULL CHECK (transition IN (
          'create', 'reinforce', 'promote', 'downgrade', 'narrow_scope',
          'replace_explicit', 'challenge'
        )),
        proposed_kind TEXT NOT NULL CHECK (proposed_kind IN ('derived_hypothesis', 'preference')),
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL CHECK (length(trim(content)) > 0),
        evidence_review_mode TEXT NOT NULL DEFAULT 'bounded'
          CHECK (evidence_review_mode IN ('bounded', 'full_canonical')),
        confidence REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
        known_at TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        policy_version TEXT NOT NULL CHECK (length(trim(policy_version)) > 0),
        preview_status TEXT NOT NULL CHECK (length(trim(preview_status)) > 0),
        metrics_json TEXT NOT NULL DEFAULT '{}',
        rationale TEXT NOT NULL DEFAULT '',
        provenance TEXT NOT NULL DEFAULT '',
        proposal_hash TEXT NOT NULL,
        review_state TEXT NOT NULL DEFAULT 'pending'
          CHECK (review_state IN ('pending', 'accepted', 'dismissed')),
        result_memory_id TEXT,
        resolution_note TEXT NOT NULL DEFAULT '',
        resolved_by TEXT NOT NULL DEFAULT '',
        resolved_at TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, proposal_hash),
        FOREIGN KEY (previous_memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT,
        FOREIGN KEY (result_memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_preference_state_proposals_id_agent
        ON memory_preference_state_proposals (id, agent_id);
      CREATE INDEX IF NOT EXISTS memory_preference_state_proposals_review
        ON memory_preference_state_proposals (agent_id, review_state, created_at DESC);
      CREATE INDEX IF NOT EXISTS memory_preference_state_proposals_canonical
        ON memory_preference_state_proposals (
          agent_id, subject_role, subject_key, canonical_key, review_state, created_at DESC
        );

      CREATE TABLE IF NOT EXISTS memory_preference_proposal_evidence (
        proposal_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        evidence_group_id TEXT NOT NULL CHECK (length(trim(evidence_group_id)) > 0),
        context_id TEXT NOT NULL DEFAULT '',
        signal TEXT NOT NULL CHECK (length(trim(signal)) > 0),
        direction TEXT NOT NULL CHECK (direction IN ('support', 'opposition', 'neutral')),
        confidence REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
        source_ids_json TEXT NOT NULL DEFAULT '[]',
        label_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        PRIMARY KEY (proposal_id, memory_id),
        FOREIGN KEY (proposal_id, agent_id)
          REFERENCES memory_preference_state_proposals (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_preference_proposal_evidence_memory
        ON memory_preference_proposal_evidence (agent_id, memory_id, proposal_id);
    `,
  },
  {
    version: 15,
    name: "generic-state-evidence-ledger",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_state_analysis_runs (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        batch_id TEXT NOT NULL DEFAULT '',
        state_family TEXT NOT NULL CHECK (length(trim(state_family)) > 0),
        analyzer_role TEXT NOT NULL CHECK (length(trim(analyzer_role)) > 0),
        subject_role TEXT NOT NULL
          CHECK (subject_role IN ('user', 'agent', 'shared', 'other')),
        subject_key TEXT NOT NULL CHECK (length(trim(subject_key)) > 0),
        canonical_key TEXT NOT NULL CHECK (length(trim(canonical_key)) > 0),
        provider TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        prompt_version TEXT NOT NULL CHECK (length(trim(prompt_version)) > 0),
        schema_version TEXT NOT NULL CHECK (length(trim(schema_version)) > 0),
        input_hash TEXT NOT NULL CHECK (length(trim(input_hash)) > 0),
        status TEXT NOT NULL CHECK (status IN (
          'completed', 'abstained', 'rejected', 'failed'
        )),
        output_json TEXT NOT NULL DEFAULT '{}',
        rejected_json TEXT NOT NULL DEFAULT '[]',
        usage_json TEXT NOT NULL DEFAULT '{}',
        cost_amount REAL NOT NULL DEFAULT 0 CHECK (cost_amount >= 0),
        cost_currency TEXT NOT NULL DEFAULT '',
        request_id TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
        error_message TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_state_analysis_runs_id_agent
        ON memory_state_analysis_runs (id, agent_id);
      CREATE INDEX IF NOT EXISTS memory_state_analysis_runs_target
        ON memory_state_analysis_runs (
          agent_id, state_family, subject_role, subject_key, canonical_key, created_at DESC
        );
      CREATE INDEX IF NOT EXISTS memory_state_analysis_runs_batch
        ON memory_state_analysis_runs (agent_id, batch_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS memory_state_analysis_run_memories (
        analysis_run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        PRIMARY KEY (analysis_run_id, memory_id),
        UNIQUE (analysis_run_id, ordinal),
        FOREIGN KEY (analysis_run_id, agent_id)
          REFERENCES memory_state_analysis_runs (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_state_analysis_run_memories_memory
        ON memory_state_analysis_run_memories (agent_id, memory_id, analysis_run_id);

      CREATE TABLE IF NOT EXISTS memory_state_analysis_run_sources (
        analysis_run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        PRIMARY KEY (analysis_run_id, source_id),
        UNIQUE (analysis_run_id, ordinal),
        FOREIGN KEY (analysis_run_id, agent_id)
          REFERENCES memory_state_analysis_runs (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (source_id, agent_id)
          REFERENCES source_records (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_state_analysis_run_sources_source
        ON memory_state_analysis_run_sources (agent_id, source_id, analysis_run_id);

      CREATE TABLE IF NOT EXISTS memory_state_evidence_observations (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        batch_id TEXT NOT NULL DEFAULT '',
        state_family TEXT NOT NULL CHECK (length(trim(state_family)) > 0),
        subject_role TEXT NOT NULL
          CHECK (subject_role IN ('user', 'agent', 'shared', 'other')),
        subject_key TEXT NOT NULL CHECK (length(trim(subject_key)) > 0),
        canonical_key TEXT NOT NULL CHECK (length(trim(canonical_key)) > 0),
        memory_id TEXT NOT NULL,
        evidence_group_id TEXT NOT NULL CHECK (length(trim(evidence_group_id)) > 0),
        context_id TEXT NOT NULL DEFAULT '',
        signal TEXT NOT NULL CHECK (length(trim(signal)) > 0),
        claimed_direction TEXT NOT NULL
          CHECK (claimed_direction IN ('support', 'opposition', 'neutral')),
        effective_direction TEXT NOT NULL
          CHECK (effective_direction IN ('support', 'opposition', 'neutral')),
        qualification TEXT NOT NULL
          CHECK (qualification IN ('qualified', 'excluded', 'unresolved')),
        confidence REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
        origin TEXT NOT NULL
          CHECK (origin IN ('llm', 'deterministic', 'manual', 'imported')),
        scope_json TEXT NOT NULL DEFAULT '{}',
        payload_schema_version TEXT NOT NULL CHECK (length(trim(payload_schema_version)) > 0),
        payload_json TEXT NOT NULL DEFAULT '{}',
        excluded_reason TEXT NOT NULL DEFAULT '',
        observation_hash TEXT NOT NULL CHECK (length(trim(observation_hash)) > 0),
        lifecycle TEXT NOT NULL DEFAULT 'current'
          CHECK (lifecycle IN ('current', 'superseded', 'withdrawn')),
        supersedes_observation_id TEXT,
        observed_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, observation_hash),
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT,
        FOREIGN KEY (supersedes_observation_id, agent_id)
          REFERENCES memory_state_evidence_observations (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_state_evidence_observations_id_agent
        ON memory_state_evidence_observations (id, agent_id);
      CREATE UNIQUE INDEX IF NOT EXISTS memory_state_evidence_observations_current_target
        ON memory_state_evidence_observations (
          agent_id, state_family, subject_role, subject_key, canonical_key, memory_id
        ) WHERE lifecycle = 'current';
      CREATE INDEX IF NOT EXISTS memory_state_evidence_observations_target
        ON memory_state_evidence_observations (
          agent_id, state_family, subject_role, subject_key, canonical_key,
          lifecycle, observed_at DESC
        );
      CREATE INDEX IF NOT EXISTS memory_state_evidence_observations_memory
        ON memory_state_evidence_observations (agent_id, memory_id, lifecycle);

      CREATE TABLE IF NOT EXISTS memory_state_observation_sources (
        observation_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (observation_id, source_id),
        FOREIGN KEY (observation_id, agent_id)
          REFERENCES memory_state_evidence_observations (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (source_id, agent_id)
          REFERENCES source_records (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_state_observation_sources_source
        ON memory_state_observation_sources (agent_id, source_id, observation_id);

      CREATE TABLE IF NOT EXISTS memory_state_observation_runs (
        observation_id TEXT NOT NULL,
        analysis_run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (observation_id, analysis_run_id),
        FOREIGN KEY (observation_id, agent_id)
          REFERENCES memory_state_evidence_observations (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (analysis_run_id, agent_id)
          REFERENCES memory_state_analysis_runs (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_state_observation_runs_analysis
        ON memory_state_observation_runs (agent_id, analysis_run_id, observation_id);
    `,
  },
  {
    version: 16,
    name: "memory-representation-layer",
    sql: `
      ALTER TABLE memory_nodes
        ADD COLUMN representation_layer TEXT NOT NULL DEFAULT 'unspecified'
          CHECK (representation_layer IN ('unspecified', 'reported', 'inferred', 'established'));

      CREATE INDEX IF NOT EXISTS memory_nodes_canonical_representation
        ON memory_nodes (
          agent_id, subject_role, subject_key, canonical_key,
          representation_layer, status, valid_from DESC, known_at DESC
        );
    `,
  },
  {
    version: 17,
    name: "memory-state-family-and-phase",
    sql: `
      ALTER TABLE memory_nodes
        ADD COLUMN state_family TEXT NOT NULL DEFAULT 'unspecified'
          CHECK (state_family IN (
            'not_applicable', 'unspecified',
            'identity', 'belief', 'preference', 'habit', 'disposition', 'value',
            'goal', 'capability', 'relationship', 'affective_association',
            'self_concept', 'condition'
          ));

      ALTER TABLE memory_nodes
        ADD COLUMN state_phase TEXT NOT NULL DEFAULT 'unspecified'
          CHECK (state_phase IN (
            'not_applicable', 'unspecified', 'active', 'paused', 'interrupted',
            'completed', 'cancelled', 'ended', 'retired'
          ));

      UPDATE memory_nodes
      SET state_family = 'not_applicable', state_phase = 'not_applicable'
      WHERE kind IN ('utterance', 'event', 'episode', 'topic', 'topic_or_episode', 'reflection');

      CREATE INDEX IF NOT EXISTS memory_nodes_canonical_state_family
        ON memory_nodes (
          agent_id, subject_role, subject_key, canonical_key,
          state_family, representation_layer, status,
          valid_from DESC, known_at DESC
        );
    `,
  },
  {
    version: 18,
    name: "reported-state-review-proposals",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_reported_state_proposals (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        batch_id TEXT NOT NULL DEFAULT '',
        state_family TEXT NOT NULL CHECK (state_family IN (
          'identity', 'belief', 'preference', 'habit', 'disposition', 'value',
          'goal', 'capability', 'relationship', 'affective_association',
          'self_concept', 'condition'
        )),
        subject_role TEXT NOT NULL
          CHECK (subject_role IN ('user', 'agent', 'shared', 'other')),
        subject_key TEXT NOT NULL CHECK (length(trim(subject_key)) > 0),
        canonical_key TEXT NOT NULL CHECK (length(trim(canonical_key)) > 0),
        representation_layer TEXT NOT NULL DEFAULT 'reported'
          CHECK (representation_layer = 'reported'),
        action TEXT NOT NULL CHECK (action IN (
          'create', 'reinforce', 'narrow_scope', 'add_scoped_exception',
          'supersede', 'pause', 'resume', 'progress_update', 'complete',
          'cancel', 'end', 'retire', 'interrupt', 'stop', 'revoke',
          'correct_attribution'
        )),
        previous_memory_id TEXT,
        proposed_kind TEXT NOT NULL DEFAULT '',
        state_phase TEXT NOT NULL DEFAULT 'unspecified'
          CHECK (state_phase IN (
            'unspecified', 'active', 'paused', 'interrupted',
            'completed', 'cancelled', 'ended', 'retired'
          )),
        temporal_state TEXT NOT NULL DEFAULT 'unknown'
          CHECK (temporal_state IN (
            'current', 'historical', 'planned', 'in_progress', 'completed',
            'cancelled', 'timeless', 'unknown'
          )),
        draft_json TEXT NOT NULL DEFAULT '{}',
        review_version TEXT NOT NULL CHECK (length(trim(review_version)) > 0),
        input_hash TEXT NOT NULL CHECK (length(trim(input_hash)) > 0),
        proposal_hash TEXT NOT NULL CHECK (length(trim(proposal_hash)) > 0),
        review_state TEXT NOT NULL DEFAULT 'pending'
          CHECK (review_state IN ('pending', 'accepted', 'dismissed')),
        result_memory_id TEXT,
        resolution_note TEXT NOT NULL DEFAULT '',
        resolved_by TEXT NOT NULL DEFAULT '',
        resolved_at TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, proposal_hash),
        FOREIGN KEY (previous_memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT,
        FOREIGN KEY (result_memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_reported_state_proposals_id_agent
        ON memory_reported_state_proposals (id, agent_id);
      CREATE INDEX IF NOT EXISTS memory_reported_state_proposals_review
        ON memory_reported_state_proposals (
          agent_id, review_state, created_at DESC
        );
      CREATE INDEX IF NOT EXISTS memory_reported_state_proposals_target
        ON memory_reported_state_proposals (
          agent_id, state_family, subject_role, subject_key, canonical_key,
          review_state, created_at DESC
        );

      CREATE TABLE IF NOT EXISTS memory_reported_state_proposal_observations (
        proposal_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        observation_id TEXT NOT NULL,
        evidence_role TEXT NOT NULL
          CHECK (evidence_role IN ('selected', 'considered')),
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        created_at TEXT NOT NULL,
        PRIMARY KEY (proposal_id, observation_id),
        UNIQUE (proposal_id, evidence_role, ordinal),
        FOREIGN KEY (proposal_id, agent_id)
          REFERENCES memory_reported_state_proposals (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (observation_id, agent_id)
          REFERENCES memory_state_evidence_observations (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_reported_state_proposal_observations_observation
        ON memory_reported_state_proposal_observations (
          agent_id, observation_id, proposal_id
        );
    `,
  },
  {
    version: 19,
    name: "scoped-current-state-identity",
    sql: `
      ALTER TABLE memory_nodes
        ADD COLUMN state_scope_key TEXT NOT NULL DEFAULT 'root'
          CHECK (
            state_scope_key IN ('not_applicable', 'root')
            OR (
              length(state_scope_key) = 70
              AND substr(state_scope_key, 1, 6) = 'scope:'
              AND substr(state_scope_key, 7) NOT GLOB '*[^0-9a-f]*'
            )
          );

      UPDATE memory_nodes
      SET state_scope_key = 'not_applicable'
      WHERE state_family = 'not_applicable';

      ALTER TABLE memory_reported_state_proposals
        ADD COLUMN target_scope_key TEXT NOT NULL DEFAULT 'root'
          CHECK (
            target_scope_key = 'root'
            OR (
              length(target_scope_key) = 70
              AND substr(target_scope_key, 1, 6) = 'scope:'
              AND substr(target_scope_key, 7) NOT GLOB '*[^0-9a-f]*'
            )
          );

      ALTER TABLE memory_reported_state_proposals
        ADD COLUMN proposed_scope_key TEXT NOT NULL DEFAULT 'root'
          CHECK (
            proposed_scope_key = 'root'
            OR (
              length(proposed_scope_key) = 70
              AND substr(proposed_scope_key, 1, 6) = 'scope:'
              AND substr(proposed_scope_key, 7) NOT GLOB '*[^0-9a-f]*'
            )
          );

      CREATE INDEX IF NOT EXISTS memory_nodes_canonical_state_scope
        ON memory_nodes (
          agent_id, subject_role, subject_key, canonical_key,
          state_family, representation_layer, state_scope_key, status,
          valid_from DESC, known_at DESC
        );

      CREATE INDEX IF NOT EXISTS memory_reported_state_proposals_scope
        ON memory_reported_state_proposals (
          agent_id, state_family, subject_role, subject_key, canonical_key,
          target_scope_key, proposed_scope_key, review_state, created_at DESC
        );
    `,
  },
  {
    version: 20,
    name: "preference-proposal-state-identity",
    sql: `
      ALTER TABLE memory_preference_state_proposals
        ADD COLUMN representation_layer TEXT NOT NULL DEFAULT 'inferred'
          CHECK (representation_layer IN ('reported', 'inferred', 'established'));

      UPDATE memory_preference_state_proposals
      SET representation_layer = 'reported'
      WHERE proposed_level IN ('direct_preference', 'explicit_rejection');

      ALTER TABLE memory_preference_state_proposals
        ADD COLUMN state_scope_key TEXT NOT NULL DEFAULT 'root'
          CHECK (
            state_scope_key = 'root'
            OR (
              length(state_scope_key) = 70
              AND substr(state_scope_key, 1, 6) = 'scope:'
              AND substr(state_scope_key, 7) NOT GLOB '*[^0-9a-f]*'
            )
          );

      ALTER TABLE memory_preference_proposal_evidence
        ADD COLUMN evidence_snapshot_hash TEXT NOT NULL DEFAULT '';

      CREATE INDEX IF NOT EXISTS memory_preference_state_proposals_identity
        ON memory_preference_state_proposals (
          agent_id, subject_role, subject_key, canonical_key,
          representation_layer, state_scope_key, review_state, created_at DESC
        );
    `,
  },
  {
    version: 21,
    name: "state-promotion-proposals",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_state_promotion_proposals (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        state_family TEXT NOT NULL CHECK (state_family IN (
          'identity', 'belief', 'preference', 'habit', 'disposition', 'value',
          'goal', 'capability', 'relationship', 'affective_association',
          'self_concept', 'condition'
        )),
        subject_role TEXT NOT NULL
          CHECK (subject_role IN ('user', 'agent', 'shared', 'other')),
        subject_key TEXT NOT NULL CHECK (length(trim(subject_key)) > 0),
        canonical_key TEXT NOT NULL CHECK (length(trim(canonical_key)) > 0),
        state_scope_key TEXT NOT NULL DEFAULT 'root'
          CHECK (
            state_scope_key = 'root'
            OR (
              length(state_scope_key) = 70
              AND substr(state_scope_key, 1, 6) = 'scope:'
              AND substr(state_scope_key, 7) NOT GLOB '*[^0-9a-f]*'
            )
          ),
        source_memory_id TEXT NOT NULL,
        source_representation_layer TEXT NOT NULL DEFAULT 'inferred'
          CHECK (source_representation_layer = 'inferred'),
        target_representation_layer TEXT NOT NULL DEFAULT 'established'
          CHECK (target_representation_layer = 'established'),
        proposed_kind TEXT NOT NULL CHECK (length(trim(proposed_kind)) > 0),
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL CHECK (length(trim(content)) > 0),
        confidence REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
        known_at TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        policy_version TEXT NOT NULL CHECK (length(trim(policy_version)) > 0),
        source_snapshot_hash TEXT NOT NULL CHECK (length(source_snapshot_hash) = 64),
        proposal_hash TEXT NOT NULL CHECK (length(proposal_hash) = 64),
        review_state TEXT NOT NULL DEFAULT 'pending'
          CHECK (review_state IN ('pending', 'accepted', 'dismissed', 'revoked')),
        result_memory_id TEXT,
        resolution_note TEXT NOT NULL DEFAULT '',
        resolved_by TEXT NOT NULL DEFAULT '',
        resolved_at TEXT,
        revoked_by TEXT NOT NULL DEFAULT '',
        revocation_note TEXT NOT NULL DEFAULT '',
        revoked_at TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, proposal_hash),
        FOREIGN KEY (source_memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT,
        FOREIGN KEY (result_memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_state_promotion_proposals_id_agent
        ON memory_state_promotion_proposals (id, agent_id);
      CREATE INDEX IF NOT EXISTS memory_state_promotion_proposals_review
        ON memory_state_promotion_proposals (
          agent_id, review_state, created_at DESC
        );
      CREATE INDEX IF NOT EXISTS memory_state_promotion_proposals_identity
        ON memory_state_promotion_proposals (
          agent_id, state_family, subject_role, subject_key, canonical_key,
          state_scope_key, review_state, created_at DESC
        );
    `,
  },
  {
    version: 22,
    name: "state-analysis-requests",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_state_analysis_requests (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        batch_id TEXT NOT NULL CHECK (length(trim(batch_id)) > 0),
        candidate_index INTEGER NOT NULL CHECK (candidate_index >= 0),
        state_family TEXT NOT NULL CHECK (state_family IN (
          'identity', 'belief', 'preference', 'habit', 'disposition', 'value',
          'goal', 'capability', 'relationship', 'affective_association',
          'self_concept', 'condition'
        )),
        subject_role TEXT NOT NULL
          CHECK (subject_role IN ('user', 'agent', 'shared', 'other')),
        subject_key TEXT NOT NULL CHECK (length(trim(subject_key)) > 0),
        canonical_key TEXT NOT NULL CHECK (length(trim(canonical_key)) > 0),
        target_label TEXT NOT NULL CHECK (length(trim(target_label)) > 0),
        representation_layer TEXT NOT NULL
          CHECK (representation_layer IN ('reported', 'inferred')),
        evidence_mode TEXT NOT NULL
          CHECK (evidence_mode IN ('explicit', 'observed', 'inferred')),
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'completed', 'blocked', 'failed', 'cancelled')),
        input_hash TEXT NOT NULL CHECK (length(input_hash) = 64),
        analysis_batch_id TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, batch_id, candidate_index),
        UNIQUE (agent_id, input_hash)
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_state_analysis_requests_id_agent
        ON memory_state_analysis_requests (id, agent_id);
      CREATE INDEX IF NOT EXISTS memory_state_analysis_requests_pending
        ON memory_state_analysis_requests (
          agent_id, status, state_family, created_at ASC
        );
      CREATE INDEX IF NOT EXISTS memory_state_analysis_requests_target
        ON memory_state_analysis_requests (
          agent_id, state_family, subject_role, subject_key, canonical_key,
          representation_layer, created_at DESC
        );

      CREATE TABLE IF NOT EXISTS memory_state_analysis_request_memories (
        request_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        PRIMARY KEY (request_id, memory_id),
        UNIQUE (request_id, ordinal),
        FOREIGN KEY (request_id, agent_id)
          REFERENCES memory_state_analysis_requests (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_state_analysis_request_memories_memory
        ON memory_state_analysis_request_memories (agent_id, memory_id, request_id);

      CREATE TABLE IF NOT EXISTS memory_state_analysis_request_sources (
        request_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        PRIMARY KEY (request_id, source_id),
        UNIQUE (request_id, ordinal),
        FOREIGN KEY (request_id, agent_id)
          REFERENCES memory_state_analysis_requests (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (source_id, agent_id)
          REFERENCES source_records (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_state_analysis_request_sources_source
        ON memory_state_analysis_request_sources (agent_id, source_id, request_id);
    `,
  },
  {
    version: 23,
    name: "state-analysis-target-spec",
    sql: `
      ALTER TABLE memory_state_analysis_requests
        ADD COLUMN target_spec_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(target_spec_json) AND json_type(target_spec_json) = 'object');
    `,
  },
  {
    version: 24,
    name: "retrieval-usage-analysis-requests",
    sql: `
      CREATE UNIQUE INDEX IF NOT EXISTS memory_retrieval_traces_id_agent
        ON memory_retrieval_traces (id, agent_id);

      CREATE TABLE IF NOT EXISTS memory_retrieval_session_heads (
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0),
        trace_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, session_id),
        FOREIGN KEY (trace_id, agent_id)
          REFERENCES memory_retrieval_traces (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE IF NOT EXISTS memory_retrieval_usage_requests (
        id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0),
        response_text TEXT NOT NULL CHECK (length(trim(response_text)) > 0),
        response_hash TEXT NOT NULL CHECK (length(response_hash) = 64),
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'completed', 'blocked', 'cancelled')),
        result_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(result_json) AND json_type(result_json) = 'object'),
        error_message TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        resolved_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, trace_id),
        FOREIGN KEY (trace_id, agent_id)
          REFERENCES memory_retrieval_traces (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_retrieval_usage_requests_id_agent
        ON memory_retrieval_usage_requests (id, agent_id);
      CREATE INDEX IF NOT EXISTS memory_retrieval_usage_requests_pending
        ON memory_retrieval_usage_requests (agent_id, status, created_at ASC);
      CREATE INDEX IF NOT EXISTS memory_retrieval_usage_requests_session
        ON memory_retrieval_usage_requests (agent_id, session_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS memory_retrieval_usage_analysis_runs (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        provider TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        prompt_version TEXT NOT NULL CHECK (length(trim(prompt_version)) > 0),
        schema_version TEXT NOT NULL CHECK (length(trim(schema_version)) > 0),
        input_hash TEXT NOT NULL CHECK (length(input_hash) = 64),
        status TEXT NOT NULL CHECK (status IN ('completed', 'rejected', 'failed')),
        output_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(output_json) AND json_type(output_json) = 'object'),
        usage_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(usage_json) AND json_type(usage_json) = 'object'),
        request_external_id TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
        error_message TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        created_at TEXT NOT NULL,
        FOREIGN KEY (request_id, agent_id)
          REFERENCES memory_retrieval_usage_requests (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (trace_id, agent_id)
          REFERENCES memory_retrieval_traces (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_retrieval_usage_analysis_runs_request
        ON memory_retrieval_usage_analysis_runs (agent_id, request_id, created_at ASC);
    `,
  },
  {
    version: 25,
    name: "affective-activation-decisions",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_affective_activation_decisions (
        id TEXT PRIMARY KEY,
        memory_id TEXT NOT NULL,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        policy_version TEXT NOT NULL CHECK (length(trim(policy_version)) > 0),
        actor TEXT NOT NULL CHECK (length(trim(actor)) > 0),
        reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
        created_at TEXT NOT NULL,
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_affective_activation_decisions_memory
        ON memory_affective_activation_decisions
          (agent_id, memory_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS memory_affective_activation_decisions_agent
        ON memory_affective_activation_decisions
          (agent_id, enabled, policy_version, created_at DESC);
    `,
  },
  {
    version: 26,
    name: "legacy-subject-attribution-proposals",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_subject_attribution_proposals (
        id TEXT PRIMARY KEY,
        memory_id TEXT NOT NULL,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        proposed_subject_role TEXT NOT NULL
          CHECK (proposed_subject_role IN ('user', 'agent', 'shared', 'other', 'world')),
        proposed_subject_key TEXT NOT NULL,
        actor_roles_json TEXT NOT NULL DEFAULT '[]'
          CHECK (json_valid(actor_roles_json) AND json_type(actor_roles_json) = 'array'),
        allowed_actors_json TEXT NOT NULL DEFAULT '[]'
          CHECK (json_valid(allowed_actors_json) AND json_type(allowed_actors_json) = 'array'),
        source_snapshot_hash TEXT NOT NULL CHECK (length(source_snapshot_hash) = 64),
        proposal_hash TEXT NOT NULL CHECK (length(proposal_hash) = 64),
        policy_version TEXT NOT NULL CHECK (length(trim(policy_version)) > 0),
        confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
        rationale TEXT NOT NULL CHECK (length(trim(rationale)) > 0),
        review_state TEXT NOT NULL DEFAULT 'pending'
          CHECK (review_state IN ('pending', 'accepted', 'dismissed')),
        resolved_by TEXT NOT NULL DEFAULT '',
        resolution_note TEXT NOT NULL DEFAULT '',
        resolved_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, proposal_hash),
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_subject_attribution_proposals_id_agent
        ON memory_subject_attribution_proposals (id, agent_id);
      CREATE INDEX IF NOT EXISTS memory_subject_attribution_proposals_review
        ON memory_subject_attribution_proposals
          (agent_id, review_state, created_at ASC);
      CREATE INDEX IF NOT EXISTS memory_subject_attribution_proposals_memory
        ON memory_subject_attribution_proposals
          (agent_id, memory_id, review_state, created_at DESC);

      CREATE TABLE IF NOT EXISTS memory_subject_attribution_proposal_evidence (
        proposal_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        PRIMARY KEY (proposal_id, source_id),
        UNIQUE (proposal_id, ordinal),
        FOREIGN KEY (proposal_id, agent_id)
          REFERENCES memory_subject_attribution_proposals (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (source_id, agent_id)
          REFERENCES source_records (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_subject_attribution_proposal_evidence_source
        ON memory_subject_attribution_proposal_evidence
          (agent_id, source_id, proposal_id);
    `,
  },
  {
    version: 27,
    name: "versioned-memory-retrieval-contexts",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_retrieval_contexts (
        id TEXT PRIMARY KEY,
        memory_id TEXT NOT NULL,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        policy_version TEXT NOT NULL CHECK (length(trim(policy_version)) > 0),
        source_hash TEXT NOT NULL CHECK (length(source_hash) = 64),
        context_hash TEXT NOT NULL CHECK (length(context_hash) = 64),
        context_text TEXT NOT NULL
          CHECK (length(trim(context_text)) BETWEEN 8 AND 600),
        query_terms_json TEXT NOT NULL DEFAULT '[]'
          CHECK (json_valid(query_terms_json) AND json_type(query_terms_json) = 'array'),
        provider TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        prompt_version TEXT NOT NULL CHECK (length(trim(prompt_version)) > 0),
        proposal_request_id TEXT NOT NULL DEFAULT '',
        critic_request_id TEXT NOT NULL DEFAULT '',
        usage_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(usage_json) AND json_type(usage_json) = 'object'),
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        created_at TEXT NOT NULL,
        UNIQUE (agent_id, memory_id, policy_version, source_hash),
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_retrieval_contexts_id_agent
        ON memory_retrieval_contexts (id, agent_id);
      CREATE INDEX IF NOT EXISTS memory_retrieval_contexts_memory
        ON memory_retrieval_contexts
          (agent_id, memory_id, created_at DESC, id DESC);
    `,
  },
  {
    version: 28,
    name: "retrieval-reward-credit-shadow",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_reward_session_heads (
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0),
        usage_request_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, session_id),
        FOREIGN KEY (usage_request_id, agent_id)
          REFERENCES memory_retrieval_usage_requests (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE IF NOT EXISTS memory_reward_observations (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        usage_request_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0),
        feedback_text TEXT NOT NULL CHECK (length(trim(feedback_text)) > 0),
        feedback_hash TEXT NOT NULL CHECK (length(feedback_hash) = 64),
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'analyzed', 'blocked', 'cancelled')),
        result_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(result_json) AND json_type(result_json) = 'object'),
        error_message TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        observed_at TEXT NOT NULL,
        resolved_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, usage_request_id, feedback_hash),
        FOREIGN KEY (usage_request_id, agent_id)
          REFERENCES memory_retrieval_usage_requests (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (trace_id, agent_id)
          REFERENCES memory_retrieval_traces (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_reward_observations_id_agent
        ON memory_reward_observations (id, agent_id);
      CREATE INDEX IF NOT EXISTS memory_reward_observations_pending
        ON memory_reward_observations (agent_id, status, observed_at ASC, id ASC);
      CREATE INDEX IF NOT EXISTS memory_reward_observations_usage
        ON memory_reward_observations (agent_id, usage_request_id, observed_at ASC);

      CREATE TABLE IF NOT EXISTS memory_reward_analysis_runs (
        id TEXT PRIMARY KEY,
        observation_id TEXT NOT NULL,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        analyzer_role TEXT NOT NULL
          CHECK (analyzer_role IN ('outcome', 'target', 'credit')),
        provider TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        prompt_version TEXT NOT NULL CHECK (length(trim(prompt_version)) > 0),
        schema_version TEXT NOT NULL CHECK (length(trim(schema_version)) > 0),
        input_hash TEXT NOT NULL CHECK (length(input_hash) = 64),
        status TEXT NOT NULL CHECK (status IN ('completed', 'rejected', 'failed')),
        output_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(output_json) AND json_type(output_json) = 'object'),
        usage_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(usage_json) AND json_type(usage_json) = 'object'),
        request_external_id TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
        error_message TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        created_at TEXT NOT NULL,
        FOREIGN KEY (observation_id, agent_id)
          REFERENCES memory_reward_observations (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_reward_analysis_runs_observation
        ON memory_reward_analysis_runs (agent_id, observation_id, analyzer_role, created_at ASC);

      CREATE TABLE IF NOT EXISTS memory_reward_credit_proposals (
        id TEXT PRIMARY KEY,
        observation_id TEXT NOT NULL,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        memory_id TEXT NOT NULL,
        context_key TEXT NOT NULL DEFAULT '',
        outcome_class TEXT NOT NULL,
        feedback_target TEXT NOT NULL,
        contribution_class TEXT NOT NULL
          CHECK (contribution_class IN ('direct', 'partial', 'none', 'uncertain')),
        contribution_share REAL NOT NULL CHECK (contribution_share >= 0 AND contribution_share <= 1),
        evidence_tier TEXT NOT NULL,
        reward_direction TEXT NOT NULL CHECK (reward_direction IN ('increase', 'decrease', 'hold')),
        reward_value REAL NOT NULL CHECK (reward_value >= -1 AND reward_value <= 1),
        proposed_consolidation_delta REAL NOT NULL DEFAULT 0
          CHECK (proposed_consolidation_delta >= -1 AND proposed_consolidation_delta <= 1),
        proposed_utility_delta REAL NOT NULL DEFAULT 0
          CHECK (proposed_utility_delta >= -1 AND proposed_utility_delta <= 1),
        status TEXT NOT NULL CHECK (status IN ('eligible', 'pending', 'blocked')),
        policy_version TEXT NOT NULL CHECK (length(trim(policy_version)) > 0),
        rationale TEXT NOT NULL CHECK (length(trim(rationale)) > 0),
        evidence_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(evidence_json) AND json_type(evidence_json) = 'object'),
        created_at TEXT NOT NULL,
        UNIQUE (observation_id, memory_id, context_key),
        FOREIGN KEY (observation_id, agent_id)
          REFERENCES memory_reward_observations (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_reward_credit_proposals_review
        ON memory_reward_credit_proposals (agent_id, status, created_at ASC, id ASC);
      CREATE INDEX IF NOT EXISTS memory_reward_credit_proposals_memory
        ON memory_reward_credit_proposals (agent_id, memory_id, context_key, created_at DESC);
    `,
  },
  {
    version: 29,
    name: "reward-consolidation-path-credit-and-reversible-application",
    sql: `
      CREATE UNIQUE INDEX IF NOT EXISTS memory_reward_credit_proposals_id_agent
        ON memory_reward_credit_proposals (id, agent_id);

      CREATE TABLE IF NOT EXISTS memory_consolidation_state (
        memory_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        value REAL NOT NULL CHECK (value >= 0 AND value <= 1),
        policy_version TEXT NOT NULL CHECK (length(trim(policy_version)) > 0),
        last_application_id TEXT NOT NULL DEFAULT '',
        last_applied_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_consolidation_state_agent
        ON memory_consolidation_state (agent_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS memory_context_utility_state (
        memory_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        context_key TEXT NOT NULL CHECK (length(trim(context_key)) > 0),
        value REAL NOT NULL CHECK (value >= 0 AND value <= 1),
        policy_version TEXT NOT NULL CHECK (length(trim(policy_version)) > 0),
        last_application_id TEXT NOT NULL DEFAULT '',
        last_applied_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (memory_id, context_key),
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_context_utility_state_agent
        ON memory_context_utility_state (agent_id, context_key, updated_at DESC);

      CREATE TABLE IF NOT EXISTS memory_reward_path_credit_proposals (
        id TEXT PRIMARY KEY,
        observation_id TEXT NOT NULL,
        memory_credit_proposal_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        edge_id TEXT NOT NULL,
        context_key TEXT NOT NULL CHECK (length(trim(context_key)) > 0),
        path_position INTEGER NOT NULL CHECK (path_position >= 0),
        distance_from_target INTEGER NOT NULL CHECK (distance_from_target >= 0),
        eligibility_weight REAL NOT NULL CHECK (eligibility_weight > 0 AND eligibility_weight <= 1),
        reward_direction TEXT NOT NULL CHECK (reward_direction IN ('increase', 'decrease', 'hold')),
        reward_value REAL NOT NULL CHECK (reward_value >= -1 AND reward_value <= 1),
        proposed_utility_delta REAL NOT NULL DEFAULT 0
          CHECK (proposed_utility_delta >= -1 AND proposed_utility_delta <= 1),
        status TEXT NOT NULL CHECK (status IN ('eligible', 'pending', 'blocked')),
        policy_version TEXT NOT NULL CHECK (length(trim(policy_version)) > 0),
        evidence_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(evidence_json) AND json_type(evidence_json) = 'object'),
        created_at TEXT NOT NULL,
        UNIQUE (memory_credit_proposal_id, edge_id),
        FOREIGN KEY (observation_id, agent_id)
          REFERENCES memory_reward_observations (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (memory_credit_proposal_id, agent_id)
          REFERENCES memory_reward_credit_proposals (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT,
        FOREIGN KEY (edge_id, agent_id)
          REFERENCES memory_edges (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_reward_path_credit_review
        ON memory_reward_path_credit_proposals (agent_id, status, created_at ASC, id ASC);
      CREATE INDEX IF NOT EXISTS memory_reward_path_credit_edge
        ON memory_reward_path_credit_proposals (agent_id, edge_id, context_key, created_at DESC);

      CREATE TABLE IF NOT EXISTS memory_reward_applications (
        id TEXT PRIMARY KEY,
        observation_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        input_hash TEXT NOT NULL CHECK (length(input_hash) = 64),
        policy_version TEXT NOT NULL CHECK (length(trim(policy_version)) > 0),
        status TEXT NOT NULL CHECK (status IN ('applied', 'rolled_back')),
        applied_count INTEGER NOT NULL DEFAULT 0 CHECK (applied_count >= 0),
        skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
        applied_by TEXT NOT NULL CHECK (length(trim(applied_by)) > 0),
        application_reason TEXT NOT NULL DEFAULT '',
        applied_at TEXT NOT NULL,
        rolled_back_by TEXT NOT NULL DEFAULT '',
        rollback_reason TEXT NOT NULL DEFAULT '',
        rolled_back_at TEXT,
        UNIQUE (agent_id, observation_id),
        FOREIGN KEY (observation_id, agent_id)
          REFERENCES memory_reward_observations (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS memory_reward_applications_id_agent
        ON memory_reward_applications (id, agent_id);
      CREATE INDEX IF NOT EXISTS memory_reward_applications_agent
        ON memory_reward_applications (agent_id, applied_at DESC);

      CREATE TABLE IF NOT EXISTS memory_reward_application_changes (
        id TEXT PRIMARY KEY,
        application_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        source_proposal_type TEXT NOT NULL CHECK (source_proposal_type IN ('memory', 'path')),
        source_proposal_ids_json TEXT NOT NULL DEFAULT '[]'
          CHECK (json_valid(source_proposal_ids_json) AND json_type(source_proposal_ids_json) = 'array'),
        target_type TEXT NOT NULL
          CHECK (target_type IN ('consolidation', 'context-utility', 'relation-utility')),
        target_id TEXT NOT NULL CHECK (length(trim(target_id)) > 0),
        context_key TEXT NOT NULL DEFAULT '',
        target_policy_version TEXT NOT NULL CHECK (length(trim(target_policy_version)) > 0),
        previous_exists INTEGER NOT NULL CHECK (previous_exists IN (0, 1)),
        previous_value REAL CHECK (previous_value IS NULL OR (previous_value >= 0 AND previous_value <= 1)),
        previous_policy_version TEXT NOT NULL DEFAULT '',
        previous_application_id TEXT NOT NULL DEFAULT '',
        previous_observation_window_id TEXT NOT NULL DEFAULT '',
        previous_applied_at TEXT,
        applied_value REAL NOT NULL CHECK (applied_value >= 0 AND applied_value <= 1),
        created_at TEXT NOT NULL,
        UNIQUE (application_id, target_type, target_id, context_key),
        FOREIGN KEY (application_id, agent_id)
          REFERENCES memory_reward_applications (id, agent_id),
        CHECK (
          (target_type = 'consolidation' AND context_key = '')
          OR (target_type IN ('context-utility', 'relation-utility') AND length(trim(context_key)) > 0)
        ),
        CHECK (
          (previous_exists = 0 AND previous_value IS NULL)
          OR (previous_exists = 1 AND previous_value IS NOT NULL)
        )
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_reward_application_changes_application
        ON memory_reward_application_changes (agent_id, application_id, target_type, target_id);
    `,
  },
  {
    version: 30,
    name: "companion-input-events-and-world-frames",
    sql: `
      ALTER TABLE source_records ADD COLUMN world_id TEXT NOT NULL DEFAULT 'primary'
        CHECK (length(trim(world_id)) > 0);
      ALTER TABLE source_records ADD COLUMN world_frame TEXT NOT NULL DEFAULT 'unknown'
        CHECK (world_frame IN (
          'physical', 'relational', 'fictional', 'dream', 'hypothetical', 'unknown'
        ));

      ALTER TABLE memory_nodes ADD COLUMN world_id TEXT NOT NULL DEFAULT 'primary'
        CHECK (length(trim(world_id)) > 0);
      ALTER TABLE memory_nodes ADD COLUMN world_frame TEXT NOT NULL DEFAULT 'unknown'
        CHECK (world_frame IN (
          'physical', 'relational', 'fictional', 'dream', 'hypothetical', 'unknown'
        ));

      CREATE INDEX IF NOT EXISTS source_records_agent_world
        ON source_records (agent_id, world_id, world_frame, occurred_at, recorded_at);
      CREATE INDEX IF NOT EXISTS memory_nodes_agent_world
        ON memory_nodes (agent_id, world_id, world_frame, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS memory_input_events (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        external_id TEXT NOT NULL CHECK (length(trim(external_id)) > 0),
        protocol_version INTEGER NOT NULL CHECK (protocol_version = 1),
        event_type TEXT NOT NULL
          CHECK (event_type IN (
            'conversation.turn', 'activity.observation', 'agent.action',
            'tool.observation', 'user.feedback', 'relationship.milestone'
          )),
        actor_role TEXT NOT NULL CHECK (actor_role IN ('user', 'companion')),
        actor_key TEXT NOT NULL CHECK (length(trim(actor_key)) > 0),
        participants_json TEXT NOT NULL DEFAULT '[]'
          CHECK (json_valid(participants_json) AND json_type(participants_json) = 'array'),
        world_id TEXT NOT NULL CHECK (length(trim(world_id)) > 0),
        world_frame TEXT NOT NULL
          CHECK (world_frame IN (
            'physical', 'relational', 'fictional', 'dream', 'hypothetical', 'unknown'
          )),
        occurred_at TEXT NOT NULL CHECK (length(trim(occurred_at)) > 0),
        known_at TEXT NOT NULL CHECK (length(trim(known_at)) > 0),
        recorded_at TEXT NOT NULL CHECK (length(trim(recorded_at)) > 0),
        content_json TEXT NOT NULL
          CHECK (json_valid(content_json) AND json_type(content_json) = 'object'),
        source_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(source_json) AND json_type(source_json) = 'object'),
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        input_hash TEXT NOT NULL CHECK (length(input_hash) = 64),
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'processing', 'archived')),
        batch_id TEXT NOT NULL DEFAULT '',
        last_error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, external_id),
        UNIQUE (id, agent_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_input_events_pending
        ON memory_input_events (agent_id, status, occurred_at ASC, external_id ASC);
      CREATE INDEX IF NOT EXISTS memory_input_events_batch
        ON memory_input_events (agent_id, batch_id, status);

      CREATE TABLE IF NOT EXISTS memory_input_batches (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        status TEXT NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),
        input_hash TEXT NOT NULL CHECK (length(input_hash) = 64),
        event_count INTEGER NOT NULL CHECK (event_count > 0),
        event_ids_json TEXT NOT NULL
          CHECK (json_valid(event_ids_json) AND json_type(event_ids_json) = 'array'),
        output_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(output_json) AND json_type(output_json) = 'object'),
        error_message TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        completed_at TEXT,
        UNIQUE (id, agent_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_input_batches_agent
        ON memory_input_batches (agent_id, created_at DESC, id DESC);
    `,
  },
  {
    version: 31,
    name: "memory-recall-reactivation-state",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_recall_reactivation_state (
        memory_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        value REAL NOT NULL DEFAULT 0 CHECK (value >= 0 AND value <= 1),
        activation_count INTEGER NOT NULL DEFAULT 0 CHECK (activation_count >= 0),
        policy_version TEXT NOT NULL CHECK (length(trim(policy_version)) > 0),
        last_trace_id TEXT,
        last_activated_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (last_trace_id, agent_id)
          REFERENCES memory_retrieval_traces (id, agent_id) ON DELETE SET NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_recall_reactivation_state_agent
        ON memory_recall_reactivation_state
          (agent_id, policy_version, updated_at DESC);
    `,
  },
  {
    version: 32,
    name: "actor-entities-and-relationship-contexts",
    sql: `
      CREATE UNIQUE INDEX IF NOT EXISTS entities_id_agent
        ON entities (id, agent_id);

      CREATE TABLE IF NOT EXISTS actor_entity_bindings (
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        actor_role TEXT NOT NULL CHECK (actor_role IN ('user', 'agent', 'other')),
        actor_key TEXT NOT NULL CHECK (length(trim(actor_key)) > 0),
        entity_id TEXT NOT NULL,
        display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
        provenance TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, actor_role, actor_key),
        FOREIGN KEY (entity_id, agent_id)
          REFERENCES entities (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS actor_entity_bindings_entity
        ON actor_entity_bindings (agent_id, entity_id, actor_role, actor_key);

      CREATE TABLE IF NOT EXISTS relationships (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        relationship_key TEXT NOT NULL CHECK (length(trim(relationship_key)) > 0),
        kind TEXT NOT NULL DEFAULT 'dyad' CHECK (kind IN ('dyad', 'group')),
        label TEXT NOT NULL DEFAULT '关系' CHECK (length(trim(label)) > 0),
        world_id TEXT NOT NULL DEFAULT 'relationship' CHECK (length(trim(world_id)) > 0),
        world_frame TEXT NOT NULL DEFAULT 'relational'
          CHECK (world_frame IN (
            'physical', 'relational', 'fictional', 'dream', 'hypothetical', 'unknown'
          )),
        status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'archived', 'deleted')),
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, relationship_key),
        UNIQUE (id, agent_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS relationships_agent_status
        ON relationships (agent_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS relationships_agent_world
        ON relationships (agent_id, world_id, world_frame, status);

      CREATE TABLE IF NOT EXISTS relationship_members (
        relationship_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        member_role TEXT NOT NULL DEFAULT 'member' CHECK (length(trim(member_role)) > 0),
        provenance TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (relationship_id, entity_id),
        FOREIGN KEY (relationship_id, agent_id)
          REFERENCES relationships (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (entity_id, agent_id)
          REFERENCES entities (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS relationship_members_entity
        ON relationship_members (agent_id, entity_id, relationship_id);

      CREATE TABLE IF NOT EXISTS memory_relationship_memberships (
        memory_id TEXT NOT NULL,
        relationship_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        membership_type TEXT NOT NULL
          CHECK (membership_type IN (
            'about', 'shared_experience', 'relationship_state',
            'affective_association', 'commitment', 'milestone'
          )),
        confidence REAL NOT NULL DEFAULT 1 CHECK (confidence >= 0 AND confidence <= 1),
        provenance TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (memory_id, relationship_id, membership_type),
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (relationship_id, agent_id)
          REFERENCES relationships (id, agent_id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_relationship_memberships_relationship
        ON memory_relationship_memberships
          (agent_id, relationship_id, membership_type, memory_id);
    `,
  },
  {
    version: 33,
    name: "bounded-memory-maintenance-tasks",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_maintenance_tasks (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        lane TEXT NOT NULL CHECK (lane IN ('embedding', 'semantic')),
        task_type TEXT NOT NULL CHECK (length(trim(task_type)) > 0),
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
        priority INTEGER NOT NULL DEFAULT 0,
        input_hash TEXT NOT NULL CHECK (length(input_hash) = 64),
        payload_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
        result_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(result_json) AND json_type(result_json) = 'object'),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1 AND max_attempts <= 20),
        available_at TEXT NOT NULL,
        lease_owner TEXT NOT NULL DEFAULT '',
        lease_expires_at TEXT,
        error_message TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        UNIQUE (agent_id, lane, task_type, input_hash),
        UNIQUE (id, agent_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_maintenance_tasks_pending
        ON memory_maintenance_tasks
          (agent_id, lane, status, available_at, priority DESC, created_at ASC);
      CREATE INDEX IF NOT EXISTS memory_maintenance_tasks_type
        ON memory_maintenance_tasks
          (agent_id, lane, task_type, status, created_at ASC);
    `,
  },
  {
    version: 34,
    name: "leased-memory-input-batches",
    sql: `
      ALTER TABLE memory_input_batches
        ADD COLUMN lease_owner TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_input_batches
        ADD COLUMN lease_expires_at TEXT;
      ALTER TABLE memory_input_batches
        ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';

      UPDATE memory_input_batches
      SET updated_at = COALESCE(completed_at, created_at)
      WHERE updated_at = '';

      CREATE INDEX IF NOT EXISTS memory_input_batches_lease
        ON memory_input_batches (agent_id, status, lease_expires_at, created_at);
    `,
  },
  {
    version: 35,
    name: "auditable-input-batch-character-budget",
    sql: `
      ALTER TABLE memory_input_batches
        ADD COLUMN input_character_count INTEGER NOT NULL DEFAULT 0
          CHECK (input_character_count >= 0);
    `,
  },
  {
    version: 36,
    name: "leased-memory-consolidation-runs",
    sql: `
      ALTER TABLE memory_consolidation_runs
        ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0
          CHECK (attempt_count >= 0);
      ALTER TABLE memory_consolidation_runs
        ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3
          CHECK (max_attempts >= 1 AND max_attempts <= 20);
      ALTER TABLE memory_consolidation_runs
        ADD COLUMN available_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_consolidation_runs
        ADD COLUMN lease_owner TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_consolidation_runs
        ADD COLUMN lease_expires_at TEXT;

      UPDATE memory_consolidation_runs
      SET available_at = created_at
      WHERE available_at = '';

      UPDATE memory_consolidation_runs
      SET lease_owner = 'legacy-recovery', lease_expires_at = created_at
      WHERE status = 'running' AND lease_expires_at IS NULL;

      CREATE INDEX IF NOT EXISTS memory_consolidation_runs_claimable
        ON memory_consolidation_runs
          (agent_id, status, available_at, lease_expires_at, created_at ASC);
    `,
  },
  {
    version: 37,
    name: "append-only-input-event-revisions",
    sql: `
      ALTER TABLE memory_input_events
        ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'active'
          CHECK (lifecycle IN ('active', 'superseded', 'retracted'));
      ALTER TABLE memory_input_events
        ADD COLUMN superseded_by_event_id TEXT;
      ALTER TABLE memory_input_events
        ADD COLUMN revision_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_input_events
        ADD COLUMN invalidated_at TEXT;

      ALTER TABLE source_records
        ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'active'
          CHECK (lifecycle IN ('active', 'superseded', 'retracted'));
      ALTER TABLE source_records
        ADD COLUMN invalidated_at TEXT;
      ALTER TABLE source_records
        ADD COLUMN revision_id TEXT NOT NULL DEFAULT '';

      CREATE TABLE IF NOT EXISTS memory_input_event_revisions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
        action TEXT NOT NULL CHECK (action IN ('amend', 'supersede', 'retract')),
        target_event_id TEXT NOT NULL,
        replacement_event_id TEXT,
        reason TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        created_at TEXT NOT NULL,
        UNIQUE (id, agent_id),
        FOREIGN KEY (target_event_id, agent_id)
          REFERENCES memory_input_events (id, agent_id) ON DELETE RESTRICT,
        FOREIGN KEY (replacement_event_id, agent_id)
          REFERENCES memory_input_events (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_input_event_revisions_target
        ON memory_input_event_revisions (agent_id, target_event_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS memory_input_event_revision_effects (
        revision_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        previous_memory_status TEXT NOT NULL,
        resulting_memory_status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (revision_id, source_id, memory_id),
        FOREIGN KEY (revision_id, agent_id)
          REFERENCES memory_input_event_revisions (id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (source_id, agent_id)
          REFERENCES source_records (id, agent_id) ON DELETE RESTRICT,
        FOREIGN KEY (memory_id, agent_id)
          REFERENCES memory_nodes (id, agent_id) ON DELETE RESTRICT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_input_events_lifecycle
        ON memory_input_events (agent_id, lifecycle, status, occurred_at ASC);
      CREATE INDEX IF NOT EXISTS source_records_lifecycle
        ON source_records (agent_id, lifecycle, occurred_at, recorded_at);
    `,
  },
  {
    version: 38,
    name: "provisional-memory-review-links",
    sql: `
      ALTER TABLE memory_ingestion_decisions
        ADD COLUMN provisional_memory_id TEXT
          REFERENCES memory_nodes(id) ON DELETE SET NULL;

      CREATE INDEX IF NOT EXISTS memory_ingestion_decisions_provisional
        ON memory_ingestion_decisions
          (agent_id, review_state, provisional_memory_id, created_at DESC);
    `,
  },
  {
    version: 39,
    name: "maintenance-failure-review-and-audit",
    sql: `
      ALTER TABLE memory_maintenance_tasks
        ADD COLUMN review_state TEXT NOT NULL DEFAULT 'not-required'
          CHECK (review_state IN ('not-required', 'pending', 'accepted', 'dismissed'));
      ALTER TABLE memory_maintenance_tasks
        ADD COLUMN failure_history_json TEXT NOT NULL DEFAULT '[]'
          CHECK (json_valid(failure_history_json) AND json_type(failure_history_json) = 'array');
      ALTER TABLE memory_maintenance_tasks
        ADD COLUMN reviewed_by TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_maintenance_tasks
        ADD COLUMN review_note TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_maintenance_tasks
        ADD COLUMN reviewed_at TEXT;

      UPDATE memory_maintenance_tasks
      SET review_state = 'pending'
      WHERE status = 'failed';

      CREATE INDEX IF NOT EXISTS memory_maintenance_tasks_review
        ON memory_maintenance_tasks
          (agent_id, review_state, updated_at DESC, id DESC);
    `,
  },
  {
    version: 40,
    name: "consolidation-failure-retry-and-review",
    sql: `
      ALTER TABLE memory_consolidation_runs
        ADD COLUMN failure_history_json TEXT NOT NULL DEFAULT '[]'
          CHECK (json_valid(failure_history_json) AND json_type(failure_history_json) = 'array');
      ALTER TABLE memory_consolidation_runs
        ADD COLUMN review_state TEXT NOT NULL DEFAULT 'not-required'
          CHECK (review_state IN ('not-required', 'pending', 'accepted', 'dismissed'));
      ALTER TABLE memory_consolidation_runs
        ADD COLUMN reviewed_by TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_consolidation_runs
        ADD COLUMN review_note TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_consolidation_runs
        ADD COLUMN reviewed_at TEXT;

      UPDATE memory_consolidation_runs
      SET review_state = 'pending'
      WHERE status = 'failed';

      CREATE INDEX IF NOT EXISTS memory_consolidation_runs_review
        ON memory_consolidation_runs
          (agent_id, review_state, updated_at DESC, id DESC);
    `,
  },
  {
    version: 41,
    name: "input-event-processing-disposition",
    sql: `
      ALTER TABLE memory_input_events
        ADD COLUMN processing_disposition TEXT NOT NULL DEFAULT 'pending'
          CHECK (processing_disposition IN ('pending', 'processed', 'quarantined'));

      UPDATE memory_input_events
      SET processing_disposition = 'processed'
      WHERE status = 'archived' AND processing_disposition = 'pending';

      CREATE INDEX IF NOT EXISTS memory_input_events_disposition
        ON memory_input_events
          (agent_id, processing_disposition, occurred_at ASC, external_id ASC);
    `,
  },
  EVENT_SOURCE_MIGRATION,
  { version: 43,name: 'agent-experience-source-scope',sql: `
    ALTER TABLE memory_event_source_scopes ADD COLUMN experience_scope_json TEXT CHECK(experience_scope_json IS NULL OR json_valid(experience_scope_json));
    ALTER TABLE memory_event_source_scopes ADD COLUMN consumed_through_experience_sequence INTEGER NOT NULL DEFAULT 0 CHECK(consumed_through_experience_sequence>=0);
    CREATE INDEX memory_input_events_experience_source ON memory_input_events(agent_id,json_extract(metadata_json,'$.eventSource.owner'),json_extract(metadata_json,'$.eventSource.experienceRef.experienceSequence'));
    CREATE TRIGGER memory_input_events_experience_fence_insert BEFORE INSERT ON memory_input_events
      WHEN json_extract(NEW.metadata_json,'$.eventSourceErased') IS NOT 1 AND json_extract(NEW.metadata_json,'$.eventSource.version')=2 AND EXISTS (
        SELECT 1 FROM memory_event_source_scopes scope WHERE scope.agent_id=NEW.agent_id AND scope.owner=json_extract(NEW.metadata_json,'$.eventSource.owner')
          AND (json_extract(scope.experience_scope_json,'$.agentGeneration')!=json_extract(NEW.metadata_json,'$.eventSource.agentGeneration')
            OR json_extract(NEW.metadata_json,'$.eventSource.experienceRef.experienceSequence')<=json_extract(scope.experience_scope_json,'$.clearedThroughExperienceSequence')))
      BEGIN SELECT RAISE(ABORT,'EVENT_SOURCE_CLEARED'); END;
    CREATE TRIGGER memory_input_events_experience_fence_update BEFORE UPDATE ON memory_input_events
      WHEN json_extract(NEW.metadata_json,'$.eventSourceErased') IS NOT 1 AND json_extract(NEW.metadata_json,'$.eventSource.version')=2 AND EXISTS (
        SELECT 1 FROM memory_event_source_scopes scope WHERE scope.agent_id=NEW.agent_id AND scope.owner=json_extract(NEW.metadata_json,'$.eventSource.owner')
          AND (json_extract(scope.experience_scope_json,'$.agentGeneration')!=json_extract(NEW.metadata_json,'$.eventSource.agentGeneration')
            OR json_extract(NEW.metadata_json,'$.eventSource.experienceRef.experienceSequence')<=json_extract(scope.experience_scope_json,'$.clearedThroughExperienceSequence')))
      BEGIN SELECT RAISE(ABORT,'EVENT_SOURCE_CLEARED'); END;
  ` },
  {
    version: 44,
    name: 'recall-reactivation-receipts',
    sql: `
      CREATE TABLE memory_recall_reactivation_receipts (
        activation_id TEXT NOT NULL CHECK (length(trim(activation_id)) > 0),
        agent_id TEXT NOT NULL,
        memory_ids_json TEXT NOT NULL CHECK (json_valid(memory_ids_json)),
        policy_version TEXT NOT NULL,
        trace_id TEXT REFERENCES memory_retrieval_traces(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (activation_id, agent_id)
      ) STRICT;
      CREATE INDEX memory_recall_reactivation_receipts_agent_time
        ON memory_recall_reactivation_receipts(agent_id, created_at DESC);
    `,
  },
  {
    version: 45, name: 'search-rowids-and-retrieval-revision',
    apply(database) {
      database.exec(`
        CREATE TABLE memory_fts_rows (
          fts_rowid INTEGER PRIMARY KEY,
          memory_id TEXT NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
          agent_id TEXT NOT NULL,
          lexical_text TEXT
        ) STRICT;
        CREATE INDEX memory_fts_rows_memory ON memory_fts_rows(memory_id);
        CREATE INDEX memory_fts_rows_agent ON memory_fts_rows(agent_id);
        INSERT INTO memory_meta(key,value) VALUES('retrieval-database-id',lower(hex(randomblob(16)))),('retrieval-revision','0');
        CREATE TRIGGER memory_lexical_text_invalidate AFTER UPDATE OF title,content ON memory_nodes
        BEGIN UPDATE memory_fts_rows SET lexical_text=NULL WHERE memory_id=NEW.id; END;
      `);
      for (const table of ['memory_nodes', 'memory_embeddings']) {
        for (const operation of ['INSERT', 'UPDATE', 'DELETE']) database.exec(`
          CREATE TRIGGER retrieval_revision_${table}_${operation.toLowerCase()} AFTER ${operation} ON ${table}
          BEGIN UPDATE memory_meta SET value=lower(hex(randomblob(16))) WHERE key='retrieval-revision'; END;
        `);
      }
      backfillSearchRows(database);
    },
  },
  {
    version: 46, name: 'inherit-structure-world-scope',
    apply(database) {
      // Only the default scope written by the old materializer is recoverable.
      // Repair episodes first because they can themselves be topic members.
      const containers = database.prepare(`
        SELECT node.id, node.agent_id, node.kind, proposal.member_ids_json
        FROM memory_structure_proposals proposal
        JOIN memory_nodes node ON node.id = proposal.result_memory_id
          AND node.agent_id = proposal.agent_id AND node.kind = proposal.kind
        WHERE proposal.operation = 'create' AND node.status <> 'deleted'
          AND proposal.review_state IN ('pending', 'accepted')
          AND json_extract(node.metadata_json, '$.structureProposalId') = proposal.id
          AND node.reality = 'real' AND node.world_id = 'primary' AND node.world_frame = 'unknown'
        ORDER BY CASE node.kind WHEN 'episode' THEN 0 ELSE 1 END, node.id
      `).all();
      const readMembers = database.prepare(`
        WITH ids AS (
          SELECT value AS id FROM json_each(?)
          UNION SELECT from_memory_id FROM memory_edges WHERE to_memory_id = ? AND relation = ?
        )
        SELECT node.id, node.agent_id, node.status, node.reality, node.world_id, node.world_frame
        FROM ids LEFT JOIN memory_nodes node ON node.id = ids.id
      `);
      const update = database.prepare(`
        UPDATE memory_nodes SET reality = ?, world_id = ?, world_frame = ?, updated_at = ? WHERE id = ?
      `);
      const repairedAt = new Date().toISOString();
      for (const container of containers) {
        const ids = JSON.parse(container.member_ids_json);
        if (!Array.isArray(ids) || new Set(ids).size < 2) continue;
        const members = readMembers.all(container.member_ids_json, container.id,
          container.kind === 'episode' ? 'part_of_episode' : 'supports_topic');
        const origin = members[0];
        if (!origin || members.some(member => !member.id || member.agent_id !== container.agent_id
          || member.status === 'deleted' || !memoryWorldsCompatible(origin, member))) continue;
        if (origin.reality === 'real' && origin.world_id === 'primary' && origin.world_frame === 'unknown') continue;
        update.run(origin.reality, origin.world_id, origin.world_frame, repairedAt, container.id);
      }
    },
  },
  {
    version: 47, name: 'inherit-reported-state-world-scope',
    sql: `
      UPDATE memory_nodes AS node SET reality = draft.reality
      FROM memory_reported_state_proposals AS proposal
      JOIN memory_nodes AS draft ON draft.id = json_extract(proposal.metadata_json, '$.semanticMemoryId')
        AND draft.agent_id = proposal.agent_id
        AND json_extract(draft.metadata_json, '$.stateAnalysisDraft') = 1
        AND json_extract(draft.metadata_json, '$.stateAnalysisRequestId') = json_extract(proposal.metadata_json, '$.stateAnalysisRequestId')
        AND draft.title = json_extract(proposal.metadata_json, '$.semanticMemorySnapshot.title')
        AND draft.content = json_extract(proposal.metadata_json, '$.semanticMemorySnapshot.content')
      WHERE json_extract(node.metadata_json, '$.reportedStateProposalId') = proposal.id
        AND node.agent_id = proposal.agent_id AND node.status <> 'deleted'
        AND proposal.review_state IN ('pending', 'accepted')
        AND node.reality = 'real' AND draft.reality <> 'real'
        AND node.world_id = draft.world_id AND node.world_frame = draft.world_frame;
    `,
  },
  {
    version: 48, name: 'inherit-structure-information-time',
    apply(database) {
      const containers = database.prepare(`
        SELECT node.*, proposal.member_ids_json
        FROM memory_structure_proposals proposal
        JOIN memory_nodes node ON node.id = proposal.result_memory_id
          AND node.agent_id = proposal.agent_id AND node.kind = proposal.kind
        WHERE proposal.operation = 'create' AND proposal.review_state IN ('pending', 'accepted')
          AND node.status <> 'deleted' AND node.evidence_mode = 'inferred'
          AND node.known_at = node.recorded_at
          AND node.title = proposal.title AND node.content = proposal.content
          AND json_extract(node.metadata_json, '$.structureProposalId') = proposal.id
          AND json_extract(node.metadata_json, '$.manuallyEdited') IS NOT 1
        ORDER BY CASE node.kind WHEN 'episode' THEN 0 ELSE 1 END, node.id
      `).all();
      const readMembers = database.prepare(`
        WITH ids AS (
          SELECT value AS id FROM json_each(?)
          UNION SELECT from_memory_id FROM memory_edges WHERE agent_id = ?
            AND to_memory_id = ? AND relation = ?
        )
        SELECT node.* FROM ids LEFT JOIN memory_nodes node ON node.id = ids.id
      `);
      const update = database.prepare('UPDATE memory_nodes SET known_at = ?, updated_at = ? WHERE id = ?');
      const repairedAt = new Date().toISOString();
      for (const container of containers) {
        const ids = JSON.parse(container.member_ids_json);
        if (!Array.isArray(ids) || new Set(ids).size < 2) continue;
        const members = readMembers.all(container.member_ids_json, container.agent_id, container.id,
          container.kind === 'episode' ? 'part_of_episode' : 'supports_topic');
        if (members.some(member => !member.id || member.agent_id !== container.agent_id
          || member.status === 'deleted' || !memoryWorldsCompatible(container, member))) continue;
        const knownAt = structureKnownAt(members);
        if (knownAt && Date.parse(container.known_at) !== Date.parse(knownAt)) {
          update.run(knownAt, repairedAt, container.id);
        }
      }
    },
  },
  {
    version: 49, name: 'entity-identities-and-name-candidates', foreignKeysOff: true,
    apply(database) {
      database.exec(`
        CREATE TABLE entities_by_id (
          id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, kind TEXT NOT NULL,
          canonical_name TEXT NOT NULL, aliases_json TEXT NOT NULL DEFAULT '[]',
          metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO entities_by_id SELECT * FROM entities;
        DROP TABLE entities;
        ALTER TABLE entities_by_id RENAME TO entities;
        CREATE UNIQUE INDEX entities_id_agent ON entities(id, agent_id);
        CREATE TABLE entity_names (
          entity_id TEXT NOT NULL, agent_id TEXT NOT NULL, kind TEXT NOT NULL, name_key TEXT NOT NULL,
          PRIMARY KEY(entity_id, name_key),
          FOREIGN KEY(entity_id, agent_id) REFERENCES entities(id, agent_id) ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX entity_names_lookup ON entity_names(agent_id, name_key, kind, entity_id);
      `);
      const insert = database.prepare('INSERT INTO entity_names(entity_id, agent_id, kind, name_key) VALUES (?, ?, ?, ?)');
      for (const row of database.prepare('SELECT * FROM entities').all()) {
        for (const key of entityNameKeys({ ...row, aliases: JSON.parse(row.aliases_json) })) insert.run(row.id, row.agent_id, row.kind, key);
      }
    },
  },

  {
    version: 50, name: 'embedding-content-reuse-lookup',
    apply(database) {
      database.exec('CREATE INDEX memory_embeddings_content_reuse ON memory_embeddings(model, content_hash, memory_id)');
    },
  },
  {
    version: 51, name: 'concept-label-search-text',
    apply(database) {
      backfillConceptSearchRows(database);
      for (const operation of ['INSERT', 'UPDATE', 'DELETE']) database.exec(`
        CREATE TRIGGER retrieval_revision_memory_entities_${operation.toLowerCase()} AFTER ${operation} ON memory_entities
        BEGIN UPDATE memory_meta SET value=lower(hex(randomblob(16))) WHERE key='retrieval-revision'; END;
      `);
      database.exec(`CREATE TRIGGER retrieval_revision_concept_names AFTER UPDATE OF canonical_name,aliases_json ON entities
        WHEN NEW.kind='concept' AND (OLD.canonical_name<>NEW.canonical_name OR OLD.aliases_json<>NEW.aliases_json)
        BEGIN UPDATE memory_meta SET value=lower(hex(randomblob(16))) WHERE key='retrieval-revision'; END;`);
    },
  },
  {
    version: 52, name: 'state-analysis-request-leases',
    sql: `ALTER TABLE memory_state_analysis_requests ADD COLUMN lease_owner TEXT NOT NULL DEFAULT '';
      ALTER TABLE memory_state_analysis_requests ADD COLUMN lease_expires_at TEXT;
      CREATE INDEX memory_state_analysis_request_leases ON memory_state_analysis_requests
        (agent_id, lease_expires_at) WHERE lease_owner <> '';`,
  },
  {
    version: 53, name: 'explanatory-relation-types', foreignKeysOff: true,
    apply(database) {
      const table = database.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='memory_relation_proposals'").get().sql;
      const objects = database.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name='memory_relation_proposals' AND type IN ('index','trigger') AND sql IS NOT NULL").all();
      const expanded = table.replace("relation IN ('causes')", "relation IN ('causes', 'reason_for', 'condition_for')");
      if (expanded === table) throw new Error('Explanatory relation migration requires the previous relation contract.');
      database.exec(expanded.replace('memory_relation_proposals', 'memory_relation_proposals_next'));
      database.exec(`INSERT INTO memory_relation_proposals_next SELECT * FROM memory_relation_proposals;
        DROP TABLE memory_relation_proposals;
        ALTER TABLE memory_relation_proposals_next RENAME TO memory_relation_proposals;`);
      for (const object of objects) database.exec(object.sql);
    },
  },
  {
    version: 54, name: 'utterance-entity-links-with-source-mentions',
    apply(database) {
      // Expand each recorded decision, then follow the indexed source and entity links.
      const links = database.prepare(`
        SELECT DISTINCT utterance.id AS memory_id, utterance.content, entity.id AS entity_id,
          entity.kind, entity.canonical_name, entity.aliases_json
        FROM memory_ingestion_decisions AS decision
        CROSS JOIN json_each(decision.source_ids_json) AS ref
        CROSS JOIN memory_sources AS evidence ON evidence.source_id = ref.value
          AND evidence.relation = 'verbatim' AND evidence.provenance = 'suzu-memory-extraction-v1'
        CROSS JOIN memory_nodes AS utterance ON utterance.id = evidence.memory_id
          AND utterance.agent_id = decision.agent_id AND utterance.kind = 'utterance'
        CROSS JOIN json_each(decision.candidate_json, '$.entityIds') AS candidate_entity
        CROSS JOIN memory_entities AS link ON link.memory_id = utterance.id
          AND link.entity_id = candidate_entity.value AND link.role = 'about'
        CROSS JOIN entities AS entity ON entity.id = link.entity_id AND entity.agent_id = decision.agent_id
      `).all();
      const remove = database.prepare("DELETE FROM memory_entities WHERE memory_id = ? AND entity_id = ? AND role = 'about'");
      const refresh = new Set();
      for (const link of links) {
        const text = entityLabelKey(link.content);
        const names = [link.canonical_name, ...JSON.parse(link.aliases_json)];
        if (names.some(name => entityLabelOccurs(text, entityLabelKey(name)))) continue;
        remove.run(link.memory_id, link.entity_id);
        if (link.kind === 'concept') refresh.add(link.memory_id);
      }
      if (refresh.size && database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_fts'").get()) {
        const repository = new MemoryRepository(database);
        for (const memoryId of refresh) repository.syncSearchEntry(memoryId);
      }
    },
  },
  {
    version: 55, name: 'restore-event-continuity-evidence-edges',
    apply(database) {
      restoreEventContinuityEdges(new MemoryRepository(database));
    },
  },
  {
    version: 56, name: 'move-unfinished-event-continuity-to-organization',
    apply(database) {
      const tasks = database.prepare(`SELECT id, agent_id, payload_json, result_json FROM memory_maintenance_tasks
        WHERE task_type = 'event-continuity' AND status IN ('pending', 'running')`).all();
      if (!tasks.length) return;
      const repository = new MemoryRepository(database);
      const now = new Date().toISOString();
      const markChanged = database.prepare(`UPDATE memory_nodes SET metadata_json = json_set(metadata_json,
        '$.eventContinuityRevision', COALESCE(json_extract(metadata_json, '$.eventContinuityRevision'), 0) + 1),
        updated_at = ? WHERE id = ?`);
      const retire = database.prepare(`UPDATE memory_maintenance_tasks SET status = 'completed', lease_owner = '',
        lease_expires_at = NULL, completed_at = ?, updated_at = ?, result_json = ?
        WHERE id = ?`);
      const pending = new Map();
      for (const task of tasks) {
        const ids = pending.get(task.agent_id) || new Set();
        for (const id of JSON.parse(task.payload_json).memoryIds || []) {
          const memory = repository.getMemory(id);
          if (memory?.agent_id === task.agent_id && memory.kind === 'event' && memory.status === 'active'
            && memory.layer !== 'provisional' && !memory.metadata?.eventContinuity) ids.add(id);
        }
        pending.set(task.agent_id, ids);
        retire.run(now, now, JSON.stringify({ ...JSON.parse(task.result_json), transferredTo: 'structure-proposal' }), task.id);
      }
      for (const [agentId, ids] of pending) for (const id of ids) {
        markChanged.run(now, id);
        enqueueMemoryMaintenanceTasks({ repository, agentId, batchId: 'event-continuity-organization-upgrade',
          memoryIds: [id], taskTypes: [MAINTENANCE_TASK_TYPES.structureProposal] });
      }
    },
  },
  {
    version: 57, name: 'retrieval-document-projection',
    apply(database) {
      // Earlier fallbacks kept the validated target only on the decision.
      database.exec(`UPDATE memory_nodes AS node SET metadata_json = json_set(node.metadata_json,
          '$.stateTarget', json_extract(decision.candidate_json, '$.stateTarget'))
        FROM memory_ingestion_decisions AS decision
        WHERE node.state_family = 'identity' AND node.layer = 'provisional' AND node.status = 'archived'
          AND json_type(node.metadata_json, '$.stateTarget.identityField') IS NULL
          AND decision.id = json_extract(node.metadata_json, '$.ingestionDecisionId')
          AND decision.agent_id = node.agent_id AND decision.provisional_memory_id = node.id
          AND decision.review_state = 'pending' AND json_type(decision.candidate_json, '$.stateTarget.identityField') = 'text'`);
      if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts'").get()) return;
      const repository = new MemoryRepository(database);
      const rows = database.prepare(`SELECT id FROM memory_nodes WHERE
        json_type(metadata_json, '$.stateAnalysisDraft') = 'true' OR state_family IN ('identity','goal')`).all();
      for (const { id } of rows) repository.syncSearchEntry(id);
    },
  },
  {
    version: 58, name: 'maintenance-and-state-read-indexes',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_maintenance_agent_type_status_available
        ON memory_maintenance_tasks(agent_id, task_type, status, available_at);
      CREATE INDEX IF NOT EXISTS idx_edges_agent_provenance_relation
        ON memory_edges(agent_id, provenance, relation);
      CREATE INDEX IF NOT EXISTS idx_nodes_agent_state_identity_recorded
        ON memory_nodes(agent_id, subject_role, subject_key, state_family, representation_layer, reality, recorded_at DESC, id);
    `,
  },
  {
    version: 59, name: 'stable-embedding-document-and-identity-lexicon',
    apply(database, { preserveExistingEmbeddings = false } = {}) {
      const repository = new MemoryRepository(database);
      if (database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts'").get()) {
        for (const { id } of database.prepare("SELECT id FROM memory_nodes WHERE state_family = 'identity'").all()) {
          repository.syncSearchEntry(id);
        }
      }
      if (preserveExistingEmbeddings) return;
      // Compare the actual document after upgrade. Lexical annotations alone
      // do not change the embedding, so compatible v56 rows need no work.
      const indexed = database.prepare(`SELECT node.id, node.agent_id, MIN(embedding.content_hash) AS first_hash,
          MAX(embedding.content_hash) AS last_hash
        FROM memory_embeddings embedding JOIN memory_nodes node ON node.id = embedding.memory_id
        WHERE node.status IN ('active','superseded','disputed') AND node.kind <> 'topic_or_episode'
          AND json_extract(node.metadata_json, '$.stateAnalysisDraft') IS NOT 1
        GROUP BY node.id`).all();
      const queued = new Set(database.prepare(`SELECT DISTINCT member.value AS memory_id
        FROM memory_maintenance_tasks task, json_each(task.payload_json, '$.memoryIds') member
        WHERE task.task_type = 'memory-embedding' AND task.status IN ('pending','running')`).all().map(row => row.memory_id));
      for (const row of indexed) {
        if (queued.has(row.id)) continue;
        const memory = repository.getMemory(row.id);
        if (['', 'unknown', 'unspecified', 'not_applicable'].includes(String(memory.content ?? '').trim())) continue;
        const { contentHash } = prepareSchema59MemoryEmbeddingDocument(repository, memory, { sourceView: null });
        if (row.first_hash === contentHash && row.last_hash === contentHash) continue;
        enqueueMemoryMaintenanceTasks({ repository, agentId: row.agent_id, batchId: 'stable-embedding-document-upgrade',
          memoryIds: [row.id], taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding] });
      }
    },
  },
  {
    version: 60, name: 'reported-goal-progress-phase', foreignKeysOff: true,
    apply(database) {
      database.exec('PRAGMA legacy_alter_table=ON');
      try {
        for (const table of ['memory_nodes', 'memory_reported_state_proposals']) {
          const { sql } = database.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table);
          const objects = database.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL").all(table);
          const expanded = sql.replace("'active', 'paused', 'interrupted'", "'active', 'in_progress', 'paused', 'interrupted'");
          if (expanded === sql) throw new Error('Goal progress migration requires the previous state phase constraint.');
          const columns = database.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name).join(', ');
          const next = `${table}_next`;
          database.exec(expanded.replace(table, next));
          database.exec(`INSERT INTO ${next}(rowid, ${columns}) SELECT rowid, ${columns} FROM ${table};
            DROP TABLE ${table}; ALTER TABLE ${next} RENAME TO ${table};`);
          for (const object of objects) database.exec(object.sql);
        }
      } finally {
        database.exec('PRAGMA legacy_alter_table=OFF');
      }
    },
  },
  {
    version: 61, name: 'relationship-lexical-dimensions',
    apply(database) {
      if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts'").get()) return;
      const repository = new MemoryRepository(database);
      const rows = database.prepare(`SELECT id FROM memory_nodes
        WHERE state_family='relationship' AND status<>'deleted' AND COALESCE(
          json_extract(metadata_json, '$.reportedStateDraft.relationshipView.relationType'),
          json_extract(metadata_json, '$.stateTarget.relationshipDimension')) IN ('naming','boundary')`).all();
      for (const { id } of rows) repository.syncSearchEntry(id);
    },
  },
  {
    version: 62, name: 'retire-unused-import-and-subject-attribution-tables',
    sql: `
      DROP TABLE IF EXISTS memory_subject_attribution_proposal_evidence;
      DROP TABLE IF EXISTS memory_subject_attribution_proposals;
      DROP TABLE IF EXISTS import_runs;
    `,
  },
  {
    version: 63, name: 'normalize-extracted-worlds-and-associate-structures',
    apply(database) {
      migrateExtractedWorlds(new MemoryRepository(database));
    },
  },
  {
    version: 64, name: 'reported-state-disputes', foreignKeysOff: true,
    apply(database) {
      const table = 'memory_reported_state_proposals';
      const { sql } = database.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table);
      const expanded = sql.replace("'correct_attribution'", "'correct_attribution', 'dispute'");
      if (expanded === sql) throw new Error('State dispute migration requires the previous action constraint.');
      const objects = database.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL").all(table);
      const next = `${table}_next`;
      database.exec(expanded.replace(table, next));
      database.exec(`INSERT INTO ${next} SELECT * FROM ${table}; DROP TABLE ${table}; ALTER TABLE ${next} RENAME TO ${table};`);
      for (const object of objects) database.exec(object.sql);
    },
  },
  {
    version: 65, name: 'occupation-and-education-search-labels',
    apply(database) {
      if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_fts'").get()) return;
      const repository = new MemoryRepository(database);
      const rows = database.prepare(`SELECT id FROM memory_nodes WHERE state_family='identity' AND status<>'deleted'
        AND COALESCE(json_extract(metadata_json,'$.reportedStateDraft.identityClaim.identityField'),
          json_extract(metadata_json,'$.identityClaim.identityField'), json_extract(metadata_json,'$.reportedIdentity.identityField'),
          json_extract(metadata_json,'$.stateTarget.identityField')) IN ('occupation','education')`).all();
      for (const { id } of rows) repository.syncSearchEntry(id);
    },
  },
  {
    version: 66, name: 'local-cache-revisions-and-association-changes',
    apply(database) {
      database.exec(`
        INSERT INTO memory_meta(key, value) VALUES
          ('retrieval-entity-revision', lower(hex(randomblob(16)))), ('embedding-cache-row-revisions', '1');
        ALTER TABLE memory_embeddings ADD COLUMN cache_revision TEXT NOT NULL DEFAULT '';
        DROP TRIGGER retrieval_revision_memory_embeddings_insert;
        DROP TRIGGER retrieval_revision_memory_embeddings_update;
      `);
      for (const operation of ['INSERT', 'UPDATE', 'DELETE']) database.exec(`
        CREATE TRIGGER retrieval_entity_revision_${operation.toLowerCase()} AFTER ${operation} ON entities
        BEGIN UPDATE memory_meta SET value=lower(hex(randomblob(16))) WHERE key='retrieval-entity-revision'; END;
      `);
      for (const [name, event] of [
        ['insert', 'INSERT'],
        ['update', 'UPDATE OF memory_id, model, dimensions, content_hash, vector, created_at, source_memory_ids_json'],
      ]) database.exec(`
        CREATE TRIGGER retrieval_revision_memory_embeddings_${name} AFTER ${event} ON memory_embeddings BEGIN
          UPDATE memory_meta SET value=lower(hex(randomblob(16))) WHERE key='retrieval-revision';
          UPDATE memory_embeddings SET cache_revision = (SELECT value FROM memory_meta WHERE key='retrieval-revision')
            WHERE memory_id = NEW.memory_id AND model = NEW.model;
        END;
      `);
      installAssociationChangeTracking(database);
    },
  },
  PERSON_REFERENCE_MIGRATION,
  {
    version: 68, name: 'source-records-by-input-event',
    sql: `CREATE INDEX source_records_active_input_event
      ON source_records(agent_id, json_extract(metadata_json,'$.inputEventIds[0]')) WHERE lifecycle='active';`,
  },
  {
    version: 69, name: 'remove-redundant-event-associations',
    apply(database) { retireRedundantEventAssociations(database); },
  },
  {
    version: 70, name: 'retire-automatic-participant-groups',
    sql: `
      DELETE FROM memory_relationship_memberships
      WHERE provenance = 'deterministic-relationship-membership-v1';

      DELETE FROM relationships
      WHERE relationship_key GLOB 'participants:*'
        AND status = 'active'
        AND json_extract(metadata_json, '$.scope') = 'shared-participants'
        AND json_extract(metadata_json, '$.provenance') = 'deterministic-relationship-membership-v1'
        AND created_at = updated_at
        AND NOT EXISTS (
          SELECT 1 FROM relationship_members AS member
          WHERE member.relationship_id = relationships.id
            AND member.provenance <> 'deterministic-relationship-membership-v1'
        )
        AND NOT EXISTS (
          SELECT 1 FROM memory_relationship_memberships AS membership
          WHERE membership.agent_id = relationships.agent_id
            AND membership.relationship_id = relationships.id
        );
    `,
  },
  {
    version: 71, name: 'relationship-evidence-links',
    sql: `UPDATE memory_nodes SET metadata_json = json_remove(metadata_json,
      '$.reportedStateDraft.evidenceObservationIds', '$.reportedStateDraft.evidenceMemoryIds', '$.reportedStateDraft.evidenceSourceIds')
      WHERE state_family = 'relationship' AND representation_layer = 'reported'
        AND json_type(metadata_json, '$.reportedStateProposalId') = 'text'
        AND json_type(metadata_json, '$.reportedStateDraft.evidenceObservationIds') = 'array';`,
  },
  {
    version: 72, name: 'participant-names-in-search-documents',
    apply(database) {
      const repository = new MemoryRepository(database);
      const candidates = database.prepare(`SELECT DISTINCT span.memory_id FROM memory_person_spans span
        JOIN entities person ON person.id=span.entity_id AND person.agent_id=span.agent_id
        WHERE json_extract(person.metadata_json, '$.actorRole') IN ('user','agent')
          OR EXISTS (SELECT 1 FROM actor_entity_bindings binding WHERE binding.agent_id=span.agent_id
            AND binding.entity_id=span.entity_id AND binding.actor_role IN ('user','agent'))`).all();
      const stale = database.prepare('DELETE FROM memory_embeddings WHERE memory_id=? AND content_hash=?');
      const hasEmbedding = database.prepare('SELECT 1 FROM memory_embeddings WHERE memory_id=? LIMIT 1');
      repository.transaction(() => {
        const refresh = [];
        for (const { memory_id: id } of candidates) {
          const memory = repository.getMemory(id);
          if (memory.status === 'deleted' || !projectIndexedParticipantText(repository, memory)) continue;
          repository.syncSearch(id);
          if (hasEmbedding.get(id) && stale.run(id, prepareMemoryEmbeddingDocument(repository, memory, {
            sourceView: null, includeParticipantNames: false,
          }).contentHash).changes) {
            refresh.push(memory);
          }
        }
        enqueueMemoryEmbeddingRefresh(repository, refresh);
      }, { savepoint: true });
    },
  },
  {
    version: 73, name: 'dated-recall-candidates',
    sql: `
      CREATE INDEX memory_nodes_utterance_time ON memory_nodes(agent_id, event_start, recorded_at) WHERE kind='utterance';
      CREATE INDEX memory_nodes_episode_end ON memory_nodes(agent_id, event_end, event_start) WHERE kind='episode';
      CREATE INDEX memory_nodes_calendar_range_end ON memory_nodes(agent_id, json_extract(metadata_json, '$.eventTimeRange.endDate'))
        WHERE event_date IS NULL AND event_start IS NULL AND json_extract(metadata_json, '$.eventTimeRange.endDate') IS NOT NULL;
      CREATE INDEX memory_nodes_legacy_goal_date ON memory_nodes(agent_id, COALESCE(
        json_extract(metadata_json, '$.reportedStateDraft.goalClaim.deadlineDate'), json_extract(metadata_json, '$.goalClaim.deadlineDate')))
        WHERE state_family='goal' AND event_date IS NULL AND event_start IS NULL;
    `,
  },
  {
    version: 74, name: 'identity-state-heading-person-references',
    apply(database) {
      const repository = new MemoryRepository(database);
      const rows = database.prepare(`SELECT node.id,
        json_extract(proposal.metadata_json, '$.target.subjectLabel') AS subject,
        json_extract(proposal.metadata_json, '$.target.stateLabel') AS label
        FROM memory_nodes node JOIN memory_reported_state_proposals proposal
          ON proposal.agent_id=node.agent_id AND proposal.id=json_extract(node.metadata_json, '$.reportedStateProposalId')
        WHERE node.state_family='identity' AND node.representation_layer='reported' AND node.status<>'deleted'
          AND json_type(node.metadata_json, '$.reportedStateDraft.identityClaim.values')='array'
          AND json_extract(node.metadata_json, '$.manuallyEdited') IS NOT 1`).all();
      const changes = rows.flatMap(({ id, subject, label }) => {
        const memory = repository.getMemory(id);
        const oldHeading = [subject, label].map(value => String(value ?? '').trim()).filter(Boolean).join(' · ') + '：\n';
        if (!memory.title || !memory.content.startsWith(oldHeading)) return [];
        const spans = repository.listMemoryPersonSpans(id);
        const body = slicePersonText({ text: memory.content, personSpans: spans.content }, oldHeading.length, memory.content.length);
        return [{ memory, content: joinPersonText([{ text: memory.title, personSpans: spans.title }, ':\n', body]) }];
      });
      if (!changes.length) return;
      const update = database.prepare(`UPDATE memory_nodes SET content=?, metadata_json=json_set(metadata_json, '$.personTextRevision',
        COALESCE(json_extract(metadata_json, '$.personTextRevision'),0)+1) WHERE id=?`);
      withEmbeddingInputMutation(repository, changes.map(({ memory }) => memory.id), () => {
        for (const { memory, content } of changes) {
          update.run(content.text, memory.id);
          writeMemoryPersonSpans(repository, { ...memory, content: content.text }, { content: content.personSpans });
          repository.syncSearch(memory.id);
        }
      });
    },
  },
]);
