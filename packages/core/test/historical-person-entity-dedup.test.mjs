import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fallbackStateAnalysisToProvisionalReview } from '../../extraction/src/index.mjs';
import {
  databaseInfo,
  MEMORY_DISPUTE_PROVENANCE,
  MemoryRepository,
  memoryRetrievalContextSourceHash,
  openMemoryDatabase,
  organizationInputIsCurrent,
  proposeMemoryRelation,
  proposeMemoryStructure,
  proposePreferenceEstablishedPromotion,
  proposePreferenceState,
  readOrganizationInput,
  relationProposalOwnsEdge,
  resolveMemoryRelationProposal,
  resolvePreferenceStateProposal,
  resolveReportedStateProposal,
  resolveStatePromotionProposal,
  SCHEMA_VERSION,
  searchPersonLexical,
  updateAssociationGraph,
} from '../src/index.mjs';
import { recordMemoryDispute, refreshMemoryDisputes } from '../src/memory-disputes.mjs';
import { createDatabaseAt } from './schema-fixture.mjs';

const sha256 = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

function createWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-person-dedup-'));
  const closables = [];
  t.after(() => {
    for (const db of closables.reverse()) {
      try { db.close(); } catch { /* already closed */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { file: path.join(dir, 'legacy.db'), track(db) { closables.push(db); return db; } };
}

function assertNoResidualEntityRefs(database, loserIds, excludedTables = new Set([
  'memory_retrieval_traces', 'memory_mutations', 'memory_maintenance_tasks', 'association_graph_changes',
])) {
  const tables = database.prepare(`
    SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'memory_fts%'
    ORDER BY name
  `).all().map(r => r.name).filter(name => !excludedTables.has(name));
  for (const table of tables) {
    const columns = database.prepare('SELECT name, type FROM pragma_table_info(?)').all(table)
      .filter(col => !col.type || col.type.toUpperCase() === 'TEXT');
    if (!columns.length) continue;
    const rows = database.prepare(`SELECT ${columns.map(c => `"${c.name}"`).join(', ')} FROM "${table}"`).all();
    for (const row of rows) {
      for (const col of columns) {
        const val = row[col.name];
        if (typeof val !== 'string') continue;
        for (const loserId of loserIds) {
          assert.equal(val.includes(loserId), false, `Residual reference to ${loserId} found in ${table}.${col.name}: ${val.slice(0, 200)}`);
        }
      }
    }
  }
}

test('T1: v74 -> v75 merges historical duplicate named person across all tables and preserves valid snapshots', t => {
  const { file, track } = createWorkspace(t);
  const agentId = 'agent-t1';
  const db74 = createDatabaseAt(file, 74);
  const ids = {};
  let embeddingBefore = null;

  try {
    const repo = new MemoryRepository(db74);
    const user = repo.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user-1', displayName: '林知' }).entity;
    const zhao1 = repo.upsertEntity({ id: 'entity-zhao-1', agentId, kind: 'person', canonicalName: '赵总', aliases: ['老赵'] });
    const zhao2 = repo.upsertEntity({ id: 'entity-zhao-2', agentId, kind: 'person', canonicalName: '赵总', aliases: ['赵经理'] });
    const zhao3 = repo.upsertEntity({ id: 'entity-zhao-3', agentId, kind: 'person', canonicalName: '赵总', aliases: [] });
    db74.prepare("UPDATE entities SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 'entity-zhao-1'").run();
    db74.prepare("UPDATE entities SET created_at = '2026-01-02T00:00:00.000Z' WHERE id = 'entity-zhao-2'").run();
    db74.prepare("UPDATE entities SET created_at = '2026-01-03T00:00:00.000Z' WHERE id = 'entity-zhao-3'").run();

    repo.bindActorEntity({ agentId, actorRole: 'other', actorKey: `entity:${zhao1.id}`, entityId: zhao1.id, displayName: '赵总' });
    repo.bindActorEntity({ agentId, actorRole: 'other', actorKey: `entity:${zhao2.id}`, entityId: zhao2.id, displayName: '赵总' });
    repo.bindActorEntity({ agentId, actorRole: 'other', actorKey: 'unresolved-person-zhao-old', entityId: zhao3.id, displayName: '赵总' });

    const rel = repo.upsertRelationship({ id: 'rel-project-team', agentId, relationshipKey: 'team:project-alpha', kind: 'group', label: '项目组' });
    for (const z of [zhao1, zhao2, zhao3]) repo.addRelationshipMember({ relationshipId: rel.id, agentId, entityId: z.id, memberRole: 'member' });

    const makeSrc = (externalId, occurredAt, content) => repo.upsertSource({
      agentId, sourceKind: 'conversation', externalId, speaker: 'user', occurredAt, knownAt: occurredAt, content,
      metadata: { speakerIdentity: { actorRole: 'user', actorKey: 'user-1' } },
    });
    const src1 = makeSrc('t1-s1', '2026-02-01T10:00:00.000Z', '赵总今天上午批准了年度预算方案。');
    const src2 = makeSrc('t1-s2', '2026-02-02T10:00:00.000Z', '因为预算通过了，赵总安排团队周一启动研发。');
    const src3 = makeSrc('t1-s3', '2026-02-03T10:00:00.000Z', '赵总很看重工程代码质量，总是先看测试覆盖率。');

    const mem1 = repo.upsertMemory({
      id: 'mem-zhao-1', agentId, kind: 'event', layer: 'episodic', subjectRole: 'other', subjectKey: `entity:${zhao1.id}`,
      title: { text: '赵总批准预算', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao1.id }] },
      content: { text: '赵总今天上午批准了年度预算方案。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao1.id }] },
      knownAt: '2026-02-01T10:00:00.000Z',
      actorRoles: [{ role: 'subject', actorRole: 'other', actorKey: `entity:${zhao1.id}`, isPrimary: true }, { role: 'participant', actorRole: 'user', actorKey: 'user-1' }],
    });
    repo.linkSource(mem1.id, src1.id, 'evidence');
    repo.linkMemoryEntity({ memoryId: mem1.id, entityId: zhao1.id, role: 'about' });

    const mem2 = repo.upsertMemory({
      id: 'mem-zhao-2', agentId, kind: 'event', layer: 'episodic', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
      title: { text: '赵总启动研发', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao2.id }] },
      content: { text: '赵总安排团队周一启动研发。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao2.id }] },
      knownAt: '2026-02-02T10:00:00.000Z',
      actorRoles: [{ role: 'subject', actorRole: 'other', actorKey: `entity:${zhao2.id}`, isPrimary: true }, { role: 'participant', actorRole: 'other', actorKey: `entity:${zhao2.id}` }],
      metadata: { describedSubjectKey: `entity:${zhao2.id}`, entityIds: [zhao2.id, user.id] },
    });
    repo.linkSource(mem2.id, src2.id, 'evidence');
    repo.linkMemoryEntity({ memoryId: mem2.id, entityId: zhao2.id, role: 'about' });

    const sharedKey = `shared:${[`other:${encodeURIComponent(`entity:${zhao3.id}`)}`, 'user:user-1'].sort().join('|')}`;
    const mem3 = repo.upsertMemory({
      id: 'mem-zhao-3', agentId, kind: 'event', layer: 'episodic', subjectRole: 'shared', subjectKey: sharedKey,
      title: { text: '和赵总讨论质量', personSpans: [{ start_utf16: 1, end_utf16: 3, entity_id: zhao3.id }] },
      content: { text: '赵总强调了测试覆盖率。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao3.id }] },
      knownAt: '2026-02-03T10:00:00.000Z',
      actorRoles: [{ role: 'subject', actorRole: 'shared', actorKey: sharedKey, isPrimary: true }, { role: 'participant', actorRole: 'other', actorKey: `entity:${zhao3.id}` }],
    });
    repo.linkSource(mem3.id, src3.id, 'evidence');
    repo.linkMemoryEntity({ memoryId: mem3.id, entityId: zhao3.id, role: 'about' });

    repo.upsertMemoryRetrievalContext({
      agentId, memoryId: mem2.id, policyVersion: 'ctx-v1',
      sourceHash: memoryRetrievalContextSourceHash(repo.getMemory(mem2.id)), contextHash: sha256('ctx-mem2'),
      contextText: '赵总推动研发项目在周一启动的记录。', queryTerms: ['赵总启动研发'], promptVersion: 'p-v1',
      metadata: { personSpans: { context: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao2.id }], queryTerms: [[{ start_utf16: 0, end_utf16: 2, entity_id: zhao2.id }]] } },
    });
    repo.upsertEmbedding({ memoryId: mem2.id, model: 'test-embed-v1', vector: [0.25, 0.5, 0.75], contentHash: sha256('mem2-embed'), sourceMemoryIds: [mem2.id] });
    embeddingBefore = db74.prepare('SELECT memory_id, model, dimensions, content_hash, hex(vector) AS vec FROM memory_embeddings WHERE memory_id = ?').get(mem2.id);

    repo.upsertEdge({
      agentId, fromMemoryId: mem1.id, toMemoryId: mem2.id, relation: 'shares_entity', direction: 'undirected', weight: 0.8, confidence: 1,
      provenance: 'association-builder-v1',
      metadata: { entities: [{ entityId: zhao2.id, fromRole: 'about', toRole: 'about' }, { entityId: zhao1.id, fromRole: 'about', toRole: 'mentioned' }] },
    });
    repo.upsertEdge({
      agentId, fromMemoryId: mem2.id, toMemoryId: mem3.id, relation: 'same_thread', direction: 'directed', weight: 1, confidence: 1,
      provenance: 'event-continuity-v1',
      metadata: { evidenceSourceIds: [src2.id, src3.id], rationale: '两次均为赵总项目推进。', personSpans: [{ start_utf16: 4, end_utf16: 6, entity_id: zhao2.id }] },
    });

    const topic = repo.upsertTopic({ agentId, id: 'topic-zhao-project', title: '赵总项目进展', content: '赵总推进年度研发项目。' });
    ids.topicId = topic.id;
    repo.linkMemoryToTopic({ agentId, memoryId: mem1.id, topicId: topic.id });
    repo.linkMemoryToTopic({ agentId, memoryId: mem2.id, topicId: topic.id });
    repo.linkMemoryEntity({ memoryId: topic.id, entityId: zhao1.id, role: 'about' });
    repo.linkMemoryEntity({ memoryId: topic.id, entityId: zhao2.id, role: 'about' });
    const updatedTopic = repo.updateStructureSummary({ agentId, memoryId: topic.id, title: '赵总项目进展', content: '赵总批准预算并启动研发。' });
    const topicMeta = { ...updatedTopic.metadata, structureSummaryMaterial: { ...updatedTopic.metadata.structureSummaryMaterial, participantBindings: { P1: { actorRole: 'other', actorKey: `entity:${zhao2.id}`, entityId: zhao2.id } } } };
    db74.prepare('UPDATE memory_nodes SET metadata_json = ? WHERE id = ?').run(JSON.stringify(topicMeta), topic.id);

    ids.structureProposalId = proposeMemoryStructure(repo, {
      agentId, kind: 'episode', title: '赵总启动会', content: '赵总批预算并安排周一启动。',
      subjectRole: 'other', subjectKey: `entity:${zhao2.id}`, memberIds: [mem1.id, mem2.id],
      actorRoles: [{ role: 'subject', actorRole: 'other', actorKey: `entity:${zhao2.id}`, isPrimary: true }],
      rationale: '同属赵总启动项目的事件。',
      metadata: { personSpans: { title: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao2.id }], content: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao2.id }] } },
    }).id;

    repo.recordConsolidationRun({
      id: 'cons-run-1', agentId, policyVersion: 'consolidation-v1', inputHash: sha256('cons-run-1'),
      triggerIds: [mem2.id], candidateIds: [mem1.id],
      metadata: { organizationProgress: { structurePlans: [{ id: 'plan-1', summary: { personSpans: { title: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao2.id }] }, participantBindings: { P1: { actorRole: 'other', actorKey: `entity:${zhao2.id}`, entityId: zhao2.id } } } }] } },
    });

    const matRel = proposeMemoryRelation(repo, {
      agentId, relation: 'causes', fromMemoryId: mem1.id, toMemoryId: mem2.id, evidenceSourceIds: [src1.id, src2.id],
      rationale: { text: '赵总批准预算促使研发启动。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao2.id }] },
      scope: { text: '赵总负责的研发线', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao2.id }] },
    });
    ids.matRelPropId = matRel.id;
    ids.matRelEdgeId = matRel.result_edge_id;

    ids.pendRelPropId = repo.recordRelationProposal({
      id: 'rel-prop-pending-t1', agentId, relation: 'reason_for', fromMemoryId: mem2.id, toMemoryId: mem3.id,
      rationale: '赵总启动研发后强调测试质量。',
      evidence: [{ sourceId: src2.id, endpointCoverage: 'from' }, { sourceId: src3.id, endpointCoverage: 'to' }],
      proposalHash: sha256('rel-prop-pending-t1'),
      metadata: {
        scope: '赵总团队规范',
        personSpans: { rationale: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao2.id }], scope: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao3.id }] },
        organizationInput: readOrganizationInput(repo, agentId, [mem2.id, mem3.id]),
      },
    }).id;

    const srcReq = makeSrc('t1-s-req', '2026-02-04T10:00:00.000Z', '赵总习惯每天早上八点看站会纪要。');
    const reqUtt = repo.upsertMemory({
      id: 'utt-req-zhao2', agentId, kind: 'utterance', layer: 'evidence', subjectRole: 'user', subjectKey: 'user-1',
      content: srcReq.content, actorRoles: [{ role: 'speaker', actorRole: 'user', actorKey: 'user-1', isPrimary: true }],
    });
    repo.linkSource(reqUtt.id, srcReq.id, 'verbatim');
    repo.recordIngestionDecision({
      agentId, batchId: 'batch-req-zhao2', candidateIndex: 0, decision: 'review', resultStatus: 'deferred',
      reviewState: 'pending', sourceIds: [srcReq.id], sourceRefs: ['m-req'],
      candidate: {
        kind: 'belief_state', layer: 'semantic', stateFamily: 'habit', representationLayer: 'reported',
        title: '赵总晨会习惯', content: '赵总习惯每天早上八点看站会纪要。', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
        entityIds: [zhao2.id],
        personSpans: { title: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao2.id }], content: [{ start_utf16: 0, end_utf16: 2, entity_id: zhao2.id }] },
        actorRoles: [{ role: 'subject', actorRole: 'other', actorKey: `entity:${zhao2.id}`, isPrimary: true }],
        metadata: { actorIdentity: { primaryUserId: 'user-1', companionId: agentId } },
      },
    });
    ids.pendingRequestId = repo.recordStateAnalysisRequest({
      agentId, batchId: 'batch-req-zhao2', candidateIndex: 0, stateFamily: 'habit',
      subjectRole: 'other', subjectKey: `entity:${zhao2.id}`, canonicalKey: 'habit:morning-standup',
      targetLabel: '晨会习惯', representationLayer: 'reported', evidenceMode: 'explicit',
      memoryIds: [reqUtt.id], sourceIds: [srcReq.id], targetSpec: {}, metadata: { entityIds: [zhao2.id] },
    }).id;
    repo.recordStateAnalysisRequest({
      agentId, batchId: 'batch-req-zhao2', candidateIndex: 1, stateFamily: 'belief',
      subjectRole: 'user', subjectKey: 'user-1', canonicalKey: 'belief:about-zhao',
      targetLabel: '对赵总的评价', representationLayer: 'reported', evidenceMode: 'explicit',
      memoryIds: [reqUtt.id], sourceIds: [srcReq.id],
      targetSpec: { objectRole: 'other', objectKey: `entity:${zhao2.id}`, objectLabel: '赵总', objectEntityId: zhao2.id, objectKind: 'person' },
      metadata: { entityIds: [zhao2.id] },
    });

    const srcObs = makeSrc('t1-s-obs', '2026-02-05T10:00:00.000Z', '赵总坚持每周五做复盘。');
    const obsMem = repo.upsertMemory({
      id: 'mem-obs-zhao', agentId, kind: 'event', layer: 'episodic', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
      content: srcObs.content, knownAt: '2026-02-05T10:00:00.000Z',
      actorRoles: [{ role: 'subject', actorRole: 'other', actorKey: `entity:${zhao2.id}`, isPrimary: true }, { role: 'speaker', actorRole: 'user', actorKey: 'user-1' }],
    });
    repo.linkSource(obsMem.id, srcObs.id, 'evidence');
    repo.linkMemoryEntity({ memoryId: obsMem.id, entityId: zhao2.id, role: 'about' });
    const obsLoser = repo.recordStateEvidenceObservation({
      id: 'obs-overlap-loser', agentId, stateFamily: 'habit', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
      canonicalKey: 'habit:friday-retro', memoryId: obsMem.id, evidenceGroupId: 'grp-retro-2', signal: 'assertion',
      claimedDirection: 'support', effectiveDirection: 'support', qualification: 'qualified', origin: 'deterministic',
      scope: { currentRepresentationLayer: 'reported' }, payloadSchemaVersion: 'state-obs-v1',
      payload: { stateJudgment: { stance: 'affirm', value: '每周五复盘', userReportedOther: true, sourceIds: [srcObs.id] } },
      sourceIds: [srcObs.id], observedAt: '2026-02-05T11:00:00.000Z',
    });
    db74.prepare(`
      INSERT INTO memory_state_evidence_observations (
        id, agent_id, batch_id, state_family, subject_role, subject_key, canonical_key,
        memory_id, evidence_group_id, context_id, signal, claimed_direction, effective_direction,
        qualification, confidence, origin, scope_json, payload_schema_version, payload_json,
        excluded_reason, observation_hash, lifecycle, observed_at, created_at, updated_at
      ) VALUES (
        'obs-overlap-keeper', ?, '', 'habit', 'other', ?, 'habit:friday-retro',
        ?, 'grp-retro-1', '', 'assertion', 'support', 'support',
        'qualified', 0.8, 'deterministic', '{"currentRepresentationLayer":"reported"}', 'state-obs-v1', '{}',
        '', ?, 'current', '2026-02-05T10:00:00.000Z', '2026-02-05T10:00:00.000Z', '2026-02-05T10:00:00.000Z'
      )
    `).run(agentId, `entity:${zhao1.id}`, obsMem.id, sha256('obs-overlap-keeper'));

    ids.pendingRepPropId = repo.recordReportedStateProposal({
      agentId, stateFamily: 'habit', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
      canonicalKey: 'habit:friday-retro', action: 'create', reviewVersion: 'reported-v1', inputHash: sha256('reported-prop-zhao2'),
      selectedObservationId: obsLoser.id, consideredObservationIds: [obsLoser.id],
      proposedState: {
        kind: 'belief_state', stateFamily: 'habit', representationLayer: 'reported',
        canonicalKey: 'habit:friday-retro', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
        statePhase: 'active', temporalState: 'current', validFrom: '2026-02-05T11:00:00.000Z',
        holderEntityId: zhao2.id, title: '赵总周五复盘', content: '赵总坚持每周五做复盘。',
        habitClaim: { habitName: '每周五复盘', frequency: 'weekly' },
        evidenceObservationIds: [obsLoser.id], evidenceMemoryIds: [obsMem.id], evidenceSourceIds: [srcObs.id],
      },
    }).id;

    const srcStale = makeSrc('t1-s-stale', '2026-02-05T12:00:00.000Z', '赵总喜欢喝手冲咖啡。');
    const staleObsMem = repo.upsertMemory({
      id: 'mem-obs-stale', agentId, kind: 'event', layer: 'episodic', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
      content: srcStale.content, actorRoles: [{ role: 'subject', actorRole: 'other', actorKey: `entity:${zhao2.id}`, isPrimary: true }],
    });
    repo.linkSource(staleObsMem.id, srcStale.id, 'evidence');
    const obsStale = repo.recordStateEvidenceObservation({
      id: 'obs-stale-1', agentId, stateFamily: 'belief', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
      canonicalKey: 'belief:stale-test', memoryId: staleObsMem.id, evidenceGroupId: 'grp-stale', signal: 'assertion',
      claimedDirection: 'support', effectiveDirection: 'support', qualification: 'qualified', origin: 'deterministic',
      scope: { currentRepresentationLayer: 'reported' }, payloadSchemaVersion: 'state-obs-v1',
      payload: { stateJudgment: { stance: 'affirm', value: '手冲咖啡', userReportedOther: true, sourceIds: [srcStale.id] } },
      sourceIds: [srcStale.id], observedAt: '2026-02-05T12:00:00.000Z',
    });
    const staleProp = repo.recordReportedStateProposal({
      agentId, stateFamily: 'belief', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
      canonicalKey: 'belief:stale-test', action: 'create', reviewVersion: 'reported-v1', inputHash: sha256('reported-prop-stale'),
      selectedObservationId: obsStale.id, consideredObservationIds: [obsStale.id],
      proposedState: {
        kind: 'belief_state', stateFamily: 'belief', representationLayer: 'reported',
        canonicalKey: 'belief:stale-test', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
        statePhase: 'active', temporalState: 'current', validFrom: '2026-02-05T12:00:00.000Z',
        title: '过期提案', content: '过期提案内容',
        evidenceObservationIds: [obsStale.id], evidenceMemoryIds: [staleObsMem.id], evidenceSourceIds: [srcStale.id],
      },
    });
    const staleMeta = JSON.parse(db74.prepare('SELECT metadata_json FROM memory_reported_state_proposals WHERE id = ?').get(staleProp.id).metadata_json);
    staleMeta.reportedStateEvidenceSnapshot.observations[0].memoryFingerprint = '0'.repeat(64);
    db74.prepare('UPDATE memory_reported_state_proposals SET metadata_json = ? WHERE id = ?').run(JSON.stringify(staleMeta), staleProp.id);
    ids.staleRepPropId = staleProp.id;

    const prefEvidenceItems = [];
    const prefObsSnapshots = [];
    for (let i = 1; i <= 4; i++) {
      const day = `2026-01-1${i}T10:00:00.000Z`;
      const s = repo.upsertSource({ agentId, sourceKind: 'conversation', externalId: `t1-pref-s${i}`, speaker: 'user', occurredAt: day, knownAt: day, content: `第${i}次见到赵总选了乌龙茶。` });
      const m = repo.upsertMemory({
        id: `mem-pref-ev-${i}`, agentId, kind: 'event', layer: 'episodic', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
        content: `第${i}次见到赵总选了乌龙茶。`, knownAt: day, eventStart: day,
        actorRoles: [{ role: 'subject', actorRole: 'other', actorKey: `entity:${zhao2.id}`, isPrimary: true }],
      });
      repo.linkSource(m.id, s.id, 'evidence');
      repo.linkMemoryEntity({ memoryId: m.id, entityId: zhao2.id, role: 'about' });
      const o = repo.recordStateEvidenceObservation({
        id: `obs-pref-${i}`, agentId, stateFamily: 'preference', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
        canonicalKey: 'preference:oolong-tea', memoryId: m.id, evidenceGroupId: `grp-oolong-${i}`, contextId: `ctx-oolong-${i}`,
        signal: 'active_choice', claimedDirection: 'support', effectiveDirection: 'support', qualification: 'qualified',
        origin: 'deterministic', scope: { currentRepresentationLayer: 'inferred' }, payloadSchemaVersion: 'state-obs-v1',
        payload: {}, sourceIds: [s.id], observedAt: day,
      });
      prefObsSnapshots.push({ id: o.id, hash: o.observation_hash });
      prefEvidenceItems.push({ memoryId: m.id, evidenceGroupId: `grp-oolong-${i}`, contextId: `ctx-oolong-${i}`, signal: 'active_choice', direction: 'support', confidence: 0.85, sourceIds: [s.id] });
    }
    const mkRun = (analyzerRole, key) => repo.recordStateAnalysisRun({
      agentId, stateFamily: 'preference', analyzerRole, subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
      canonicalKey: 'preference:oolong-tea', promptVersion: 'p-v1', schemaVersion: 's-v1', inputHash: sha256(key),
      status: 'completed', memoryIds: prefEvidenceItems.map(i => i.memoryId), sourceIds: prefEvidenceItems.flatMap(i => i.sourceIds),
    });
    const synthRun = mkRun('preference-state-synthesizer', 'synth-oolong');
    const criticRun = mkRun('preference-state-critic', 'critic-oolong');

    const acceptedPref = proposePreferenceState(repo, {
      agentId, subjectRole: 'other', subjectKey: `entity:${zhao2.id}`, canonicalKey: 'preference:oolong-tea',
      subjectLabel: '赵总', objectLabel: '乌龙茶', proposedLevel: 'stable_preference', evidenceReviewMode: 'full_canonical',
      policyVersion: 'pref-v1', previewStatus: 'stable_preference', confidence: 0.85, rationale: '多次主动选择乌龙茶。',
      provenance: 'approved-canonical-preference-review-v1', evidence: prefEvidenceItems,
      metrics: { independentSupport: 4, distinctSupportDays: 4, distinctSupportContexts: 4, choiceEvidenceCount: 4, supportScore: 4, oppositionRatio: 0 },
      metadata: { canonicalReview: { batchId: 'canon-1', reviewHash: sha256('canon-1'), representationLayer: 'inferred', stateScopeKey: 'root', synthesisRunId: synthRun.id, criticRunId: criticRun.id, observationSnapshots: prefObsSnapshots, establishedPromotionAllowed: false } },
    });
    const acceptedPrefResult = resolvePreferenceStateProposal(repo, { agentId, proposalId: acceptedPref.id, action: 'accept' });
    ids.pendingPromoPropId = proposePreferenceEstablishedPromotion(repo, {
      agentId, sourceMemoryId: acceptedPrefResult.memory.id,
      policy: { version: 'behavioral-preference-established-v1', minimumConfidence: 0.6, minimumStableSupportScore: 0, minimumIndependentSupport: 4, minimumDistinctDays: 3, minimumDistinctContexts: 3, minimumChoiceEvidence: 2, maximumOppositionRatio: 0 },
    }).id;

    ids.pendingPrefPropId = proposePreferenceState(repo, {
      agentId, subjectRole: 'other', subjectKey: `entity:${zhao2.id}`, canonicalKey: 'preference:green-tea',
      subjectLabel: '赵总', objectLabel: '绿茶', proposedLevel: 'selection_tendency', evidenceReviewMode: 'bounded',
      policyVersion: 'pref-v1', previewStatus: 'selection_tendency', confidence: 0.75, rationale: '倾向绿茶。',
      evidence: [prefEvidenceItems[0]], metrics: { independentSupport: 1 },
    }).id;

    const srcAnchor = repo.upsertSource({ agentId, sourceKind: 'conversation', externalId: 't1-disp-a', speaker: 'user', content: '赵总平时不喝美式咖啡。' });
    const srcSide = repo.upsertSource({ agentId, sourceKind: 'conversation', externalId: 't1-disp-s', speaker: 'user', content: '赵总每天早上都喝冰美式。' });
    const anchor = repo.upsertMemory({
      id: 'mem-disp-anchor', agentId, kind: 'belief_state', layer: 'semantic', stateFamily: 'habit',
      representationLayer: 'reported', status: 'active', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
      canonicalKey: 'habit:americano', content: '赵总平时不喝美式咖啡。', validFrom: '2026-02-01T00:00:00.000Z',
    });
    repo.linkSource(anchor.id, srcAnchor.id, 'evidence');
    const side = repo.upsertMemory({
      id: 'mem-disp-side', agentId, kind: 'belief_state', layer: 'semantic', stateFamily: 'habit',
      representationLayer: 'reported', status: 'active', subjectRole: 'other', subjectKey: `entity:${zhao2.id}`,
      canonicalKey: 'habit:americano', content: '赵总每天早上都喝冰美式。', validFrom: '2026-02-02T00:00:00.000Z',
      metadata: { memoryDisputeSide: true },
    });
    repo.linkSource(side.id, srcSide.id, 'evidence');
    recordMemoryDispute(repo, { anchor, side, confidence: 0.9 });
    refreshMemoryDisputes(repo, agentId, [anchor.id, side.id]);
    ids.disputeAnchorId = anchor.id;
    ids.disputeEdgeId = db74.prepare("SELECT id FROM memory_edges WHERE agent_id = ? AND relation = 'contradicts' AND provenance = ?").get(agentId, MEMORY_DISPUTE_PROVENANCE).id;
  } finally {
    db74.close();
  }

  const upgraded = track(openMemoryDatabase(file));
  assert.equal(databaseInfo(upgraded).schemaVersion, SCHEMA_VERSION);
  assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(upgraded.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');

  const metaReceipt = JSON.parse(upgraded.prepare("SELECT value FROM memory_meta WHERE key = 'person-entity-dedup-v75'").get().value);
  assert.equal(metaReceipt.mergedGroups, 1);
  assert.equal(metaReceipt.mergedEntityCount, 2);

  const repo = new MemoryRepository(upgraded);
  const zhaos = repo.listEntities(agentId, { kind: 'person' }).filter(e => e.canonical_name === '赵总');
  assert.equal(zhaos.length, 1);
  assert.equal(zhaos[0].id, 'entity-zhao-1');
  assert.deepEqual(zhaos[0].aliases, ['老赵', '赵经理']);

  assertNoResidualEntityRefs(upgraded, ['entity-zhao-2', 'entity-zhao-3']);
  updateAssociationGraph({ repository: repo, agentId, memoryIds: ['mem-zhao-1'] });
  assertNoResidualEntityRefs(upgraded, ['entity-zhao-2', 'entity-zhao-3'], new Set(['memory_retrieval_traces', 'memory_mutations', 'memory_maintenance_tasks']));

  const embeddingAfter = upgraded.prepare('SELECT memory_id, model, dimensions, content_hash, hex(vector) AS vec FROM memory_embeddings WHERE memory_id = ?').get('mem-zhao-2');
  assert.deepEqual(embeddingAfter, embeddingBefore);

  const entityMemIds = new Set(repo.listEntityMemories({ agentId, entityId: 'entity-zhao-1' }).map(m => m.id));
  const actorMemIds = new Set(repo.listActorEntityMemories({ agentId, entityId: 'entity-zhao-1' }).map(m => m.id));
  for (const id of ['mem-zhao-1', 'mem-zhao-2', 'mem-zhao-3']) {
    assert.equal(entityMemIds.has(id), true);
    assert.equal(actorMemIds.has(id), true);
  }
  assert.ok(searchPersonLexical(repo, agentId, '赵经理').some(hit => hit.memoryId === 'mem-zhao-2'));

  assert.equal(repo.getStateEvidenceObservation(agentId, 'obs-overlap-keeper').lifecycle, 'superseded');
  const obsLoserAfter = repo.getStateEvidenceObservation(agentId, 'obs-overlap-loser');
  assert.equal(obsLoserAfter.lifecycle, 'current');
  assert.equal(obsLoserAfter.subject_key, 'entity:entity-zhao-1');

  const pendingReq = repo.getStateAnalysisRequest(agentId, ids.pendingRequestId);
  assert.equal(pendingReq.subject_key, 'entity:entity-zhao-1');
  assert.ok(fallbackStateAnalysisToProvisionalReview({ repository: repo, request: pendingReq }).provisional?.id);

  assert.equal(relationProposalOwnsEdge(repo.getRelationProposal(agentId, ids.matRelPropId), repo.getEdge(agentId, ids.matRelEdgeId)), true);
  const resolvedRel = resolveMemoryRelationProposal(repo, { agentId, proposalId: ids.pendRelPropId, action: 'accept' });
  assert.equal(resolvedRel.status, 'accepted');
  assert.ok(resolvedRel.edge?.id);

  const resolvedRep = resolveReportedStateProposal(repo, { agentId, proposalId: ids.pendingRepPropId, action: 'accept' });
  assert.equal(resolvedRep.proposal.review_state, 'accepted');
  assert.equal(resolvedRep.memory.subject_key, 'entity:entity-zhao-1');
  assert.throws(() => resolveReportedStateProposal(repo, { agentId, proposalId: ids.staleRepPropId, action: 'accept' }));

  const resolvedPref = resolvePreferenceStateProposal(repo, { agentId, proposalId: ids.pendingPrefPropId, action: 'accept' });
  assert.equal(resolvedPref.proposal.review_state, 'accepted');
  assert.equal(resolvedPref.memory.subject_key, 'entity:entity-zhao-1');
  const resolvedPromo = resolveStatePromotionProposal(repo, { agentId, proposalId: ids.pendingPromoPropId, action: 'accept' });
  assert.equal(resolvedPromo.status, 'established');
  assert.equal(resolvedPromo.memory.subject_key, 'entity:entity-zhao-1');

  refreshMemoryDisputes(repo, agentId, [ids.disputeAnchorId]);
  assert.equal(repo.getEdge(agentId, ids.disputeEdgeId).weight, 1);

  assert.equal(organizationInputIsCurrent(repo, agentId, repo.getMemory(ids.topicId).metadata.structureSummaryMaterial.inputVersion), true);
  assert.equal(organizationInputIsCurrent(repo, agentId, repo.getStructureProposal(agentId, ids.structureProposalId).metadata.organizationInput), true);
});
