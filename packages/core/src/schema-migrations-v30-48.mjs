import { EVENT_SOURCE_MIGRATION } from './schema-event-sources.mjs';
import { backfillSearchRows } from './search-index.mjs';
import { memoryWorldsCompatible } from './ontology.mjs';
import { structureKnownAt } from './structure-provenance.mjs';

export const MIGRATIONS_V30_48 = [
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
];
