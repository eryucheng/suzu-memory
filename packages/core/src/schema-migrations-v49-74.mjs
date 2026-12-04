import { backfillConceptSearchRows } from './search-index.mjs';
import { entityLabelKey, entityLabelOccurs, entityNameKeys } from './entity-identity.mjs';
import { restoreEventContinuityEdges } from './event-continuity-policy.mjs';
import { retireRedundantEventAssociations } from './association-graph.mjs';
import { MemoryRepository } from './repository.mjs';
import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES } from './maintenance-tasks.mjs';
import { prepareMemoryEmbeddingDocument, prepareSchema59MemoryEmbeddingDocument } from './retrieval-context.mjs';
import { migrateExtractedWorlds } from './schema-world-scopes.mjs';
import { installAssociationChangeTracking } from './association-graph-changes.mjs';
import { PERSON_REFERENCE_MIGRATION } from './schema-person-references.mjs';
import { projectIndexedParticipantText, writeMemoryPersonSpans } from './person-storage.mjs';
import { joinPersonText, slicePersonText } from './person-text.mjs';
import { enqueueMemoryEmbeddingRefresh, withEmbeddingInputMutation } from './embedding-invalidation.mjs';

export const MIGRATIONS_V49_74 = [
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
];
