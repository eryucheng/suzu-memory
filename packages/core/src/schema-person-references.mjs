import { entityLabelKey, entityLabelMatches, entityLabelOccurs, entityNameKey } from './entity-identity.mjs';
import { withEventSourceExecution } from './event-source-execution.mjs';
import { readOrganizationInput, readOrganizationWorkInput } from './organization-input.mjs';
import { normalizePersonStateDraft, ownsPersonFacts, personRoleCode, syncPersonFactIndex } from './person-facts.mjs';
import { ensureMemorySearchTables } from './search-database.mjs';
import { normalizePersonText } from './person-text.mjs';
import { CREATE_REPORTED_COUNTERPART_INDEX, PERSON_FACT_AFFIRMATION_KEY, personEntity, personFactSourceVersion, personWorldCompatible,
  writeMemoryPersonSpans } from './person-storage.mjs';
import { currentRelationInput } from './relation-policy.mjs';
import { readReportedStateDraft, reportedStateSourceFingerprint } from './reported-state-policy.mjs';
import { MemoryRepository } from './repository.mjs';
import { structureSummaryMembersMatch, readStructureSummaryMaterial } from './structure-provenance.mjs';

const schema = `
  CREATE TABLE memory_person_spans (
    memory_id TEXT NOT NULL, agent_id TEXT NOT NULL, field TEXT NOT NULL CHECK(field IN ('title','content')),
    start_utf16 INTEGER NOT NULL CHECK(start_utf16>=0), end_utf16 INTEGER NOT NULL CHECK(end_utf16>start_utf16),
    entity_id TEXT NOT NULL,
    PRIMARY KEY(memory_id, field, start_utf16),
    FOREIGN KEY(memory_id, agent_id) REFERENCES memory_nodes(id, agent_id) ON DELETE CASCADE,
    FOREIGN KEY(entity_id, agent_id) REFERENCES entities(id, agent_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX memory_person_spans_entity ON memory_person_spans(agent_id, entity_id, memory_id);

  CREATE TABLE person_fact_index (
    agent_id TEXT NOT NULL, source_memory_id TEXT NOT NULL, fact_key TEXT NOT NULL,
    fact_kind TEXT NOT NULL CHECK(fact_kind IN ('name','relationship','same_person')),
    holder_entity_id TEXT NOT NULL, counterpart_entity_id TEXT,
    world_scope TEXT NOT NULL, dimension TEXT NOT NULL, role_code TEXT NOT NULL,
    name_key TEXT NOT NULL, name_text TEXT NOT NULL, direction TEXT NOT NULL, polarity TEXT NOT NULL, evidence_version TEXT NOT NULL,
    PRIMARY KEY(agent_id, source_memory_id, fact_key),
    CHECK ((fact_kind='name' AND counterpart_entity_id IS NULL AND name_key<>'') OR
      (fact_kind<>'name' AND counterpart_entity_id IS NOT NULL AND counterpart_entity_id<>holder_entity_id AND name_key='')),
    FOREIGN KEY(source_memory_id, agent_id) REFERENCES memory_nodes(id, agent_id) ON DELETE CASCADE,
    FOREIGN KEY(holder_entity_id, agent_id) REFERENCES entities(id, agent_id) ON DELETE CASCADE,
    FOREIGN KEY(counterpart_entity_id, agent_id) REFERENCES entities(id, agent_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX person_fact_role ON person_fact_index(agent_id, holder_entity_id, dimension, role_code, world_scope);
  CREATE INDEX person_fact_holder ON person_fact_index(agent_id, holder_entity_id, world_scope);
  CREATE INDEX person_fact_counterpart ON person_fact_index(agent_id, counterpart_entity_id, world_scope);
  CREATE INDEX person_fact_name ON person_fact_index(agent_id, name_key, world_scope);
  CREATE INDEX person_fact_source ON person_fact_index(source_memory_id);
  ${CREATE_REPORTED_COUNTERPART_INDEX};
`;

// v66 generated bare ASCII participant numbers. Keep this parser in the migration.
const oldReference = /(?<!\w[-\u2010\u2011])\bP[1-9]\d*\b(?![-\u2010\u2011]\w)/gu;
const legacyReferences = text => [...text.matchAll(oldReference)].map(({ 0: ref, index: start }) => ({ ref, start, end: start + ref.length }));
const literalReferenceKeys = sources => new Set(sources.flatMap(source => legacyReferences(source.content.normalize('NFKC').toUpperCase())
  .map(span => span.ref)));

const productLabels = /(?:型号|编号|版本|产品码|序列号|model|serial|version)\s*(?:为|是|[:=])?\s*$/iu;
const productSuffix = /^\s*(?:型号|型芯片|款产品|版本|系列)/u;
const literalPosition = (text, start, end) => text[start - 1] === '⟦' || text[end] === '⟧'
  || productLabels.test(text.slice(Math.max(0, start - 24), start).normalize('NFKC'))
  || productSuffix.test(text.slice(end).normalize('NFKC'));

function rejectSpan(stats, reason) {
  stats.unbound++;
  stats.unboundByReason[reason] = (stats.unboundByReason[reason] || 0) + 1;
}

function legacySourceUnchanged(repository, source, capturedAt) {
  return source.lifecycle === 'active' && !source.metadata?.personSourceRevised && !source.revision_id
    && Boolean(capturedAt && source.created_at <= capturedAt && source.recorded_at <= capturedAt
      && source.recorded_at <= source.created_at)
    && repository.isCurrentReviewSource(source.agent_id, source.id);
}

function sourceHasArchivedWords(repository, source, capturedAt) {
  return Boolean(repository.database.prepare(`SELECT 1 FROM memory_sources link JOIN memory_nodes words ON words.id=link.memory_id
    WHERE link.source_id=? AND link.relation='verbatim' AND words.agent_id=? AND words.kind='utterance'
      AND words.status='active' AND words.content=? AND words.updated_at<=? LIMIT 1`)
    .get(source.id, source.agent_id, source.content, capturedAt));
}

function trustedPersonLink(repository, memory, source) {
  if (source.lifecycle !== 'active' || !personWorldCompatible(memory, source)) return false;
  const metadata = source.evidenceMetadata;
  const owner = metadata?.reportedStateProposalId && repository.getReportedStateProposal(memory.agent_id, metadata.reportedStateProposalId);
  const saved = owner?.metadata.reportedStateEvidenceSnapshot?.observations?.find(item => item.observationId === metadata.observationId)
    ?.sourceFingerprints?.find(item => item.id === source.id);
  if (saved) return saved.fingerprint === reportedStateSourceFingerprint(source);
  return !metadata?.reportedStateProposalId && legacySourceUnchanged(repository, source, source.evidence_created_at)
    && (source.content === memory.content || sourceHasArchivedWords(repository, source, source.evidence_created_at));
}

function snapshotPersonSourceLinks(repository, memory) {
  const update = repository.database.prepare(`UPDATE memory_sources SET metadata_json=json_set(metadata_json,'$.personFactSourceVersion',?)
    WHERE memory_id=? AND source_id=? AND relation=?`);
  for (const source of repository.listMemorySources(memory.id)) {
    if (trustedPersonLink(repository, memory, source)) update.run(personFactSourceVersion(source), memory.id, source.id, source.relation);
  }
}

function legacyRoleCode({ memory, holder, counterpart, view }) {
  const labels = ['我', '我的', '主体的', 'my ', `${holder.canonical_name}的`,
    memory.subject_role === 'agent' ? '助手的' : '用户的'];
  const role = value => personRoleCode(value) || labels.map(label => value.startsWith(label)
    ? personRoleCode(value.slice(label.length)) : '').find(Boolean);
  const possible = new Set();
  const add = value => { const code = role(value.trim()); if (code) possible.add(code); };
  add(counterpart.label || '');
  for (const clause of [view.label, memory.title].filter(Boolean).flatMap(text => text.split(/[，,；;。]/u))) {
    add(clause);
    const prefix = `${counterpart.label}是`;
    if (counterpart.label && clause.trim().startsWith(prefix)) add(clause.trim().slice(prefix.length));
  }
  return possible.size === 1 ? [...possible][0] : '';
}

function actorId(repository, memory, actor) {
  if (!actor?.actorRole || !actor.actorKey) return null;
  const id = actor.entityId || repository.getActorEntityBinding({ agentId: memory.agent_id,
    actorRole: actor.actorRole, actorKey: actor.actorKey })?.entity_id;
  return personEntity(repository, memory.agent_id, id, memory)?.id;
}

function legacySpans(repository, memory, field, material, literalRefs, stats, { groups = [], changedRefs = new Set() } = {}) {
  const text = memory[field];
  const spans = [];
  const add = (start, end, id) => {
    if (!id) return rejectSpan(stats, 'missingEvidence');
    if (spans.some(span => span.start_utf16 < end && span.end_utf16 > start)) return rejectSpan(stats, 'overlappingRange');
    const span = { start_utf16: start, end_utf16: end, entity_id: id };
    try { normalizePersonText({ text, personSpans: [span] }); }
    catch (error) { if (!(error instanceof RangeError)) throw error; return rejectSpan(stats, 'graphemeBoundary'); }
    spans.push(span);
  };
  for (const { ref, start, end } of legacyReferences(text)) {
    if (literalRefs.has(ref) || literalPosition(text, start, end)) { rejectSpan(stats, 'literalConflict'); continue; }
    if (changedRefs.has(ref)) { rejectSpan(stats, 'sourceVersionChanged'); continue; }
    const known = material?.participantBindings ? [material.participantBindings[ref]]
      : groups.map(group => group.find(actor => actor.ref === ref));
    const ids = known.map(actor => actorId(repository, memory, actor));
    if (new Set(ids.filter(Boolean)).size > 1) rejectSpan(stats, 'ambiguousEntity');
    else add(start, end, ids.length && ids.every(id => id === ids[0]) ? ids[0] : null);
  }
  const names = new Map();
  for (const label of material?.participantNameInput?.labels || []) {
    if (!names.has(label.name)) names.set(label.name, new Set());
    const basis = repository.getMemory(label.memoryId);
    const claim = readReportedStateDraft(basis).identityClaim;
    if (basis?.agent_id !== memory.agent_id || basis.state_family !== 'identity' || basis.representation_layer !== 'reported'
      || !['name', 'alias'].includes(claim?.identityField) || ['restricted', 'credential'].includes(claim.sensitivity)
      || !(claim.values || [claim]).some(value => entityNameKey(value.valueText) === entityNameKey(label.name))
      || !repository.listMemorySources(basis.id).some(source => trustedPersonLink(repository, basis, source)
        && entityLabelOccurs(entityLabelKey(source.content), entityLabelKey(label.name)))) continue;
    const entity = actorId(repository, memory, { actorRole: basis.subject_role, actorKey: basis.subject_key });
    if (!entity) continue;
    names.get(label.name).add(entity);
  }
  for (const [name, ids] of [...names].sort(([a], [b]) => b.length - a.length || a.localeCompare(b))) {
    for (const { start, end } of entityLabelMatches(text, name)) {
      if (ids.size > 1) rejectSpan(stats, 'ambiguousEntity');
      else add(start, end, ids.values().next().value);
    }
  }
  return spans.sort((a, b) => a.start_utf16 - b.start_utf16);
}

const plainObject = value => value && Object.keys(value).length;

function storedCandidates(repository, memory) {
  const { agent_id: agentId, id, metadata } = memory;
  const batch = metadata.extractionBatchId;
  const repositoryDecisions = batch ? repository.database.prepare(`SELECT candidate_json, resolved_candidate_json, source_ids_json, created_at
    FROM memory_ingestion_decisions WHERE agent_id=? AND batch_id=? AND (memory_id=? OR provisional_memory_id=?)`)
    .all(agentId, batch, id, id).map(row => ({ candidate: JSON.parse(row.candidate_json),
      resolvedCandidate: JSON.parse(row.resolved_candidate_json || '{}'), sourceIds: JSON.parse(row.source_ids_json), created_at: row.created_at })) : [];
  const stateOwner = metadata.reportedStateProposalId && repository.getReportedStateProposal(agentId, metadata.reportedStateProposalId);
  const requestId = metadata.stateAnalysisRequestId || stateOwner?.metadata?.stateAnalysisRequestId;
  const request = requestId && repository.getStateAnalysisRequest(agentId, requestId);
  if (request && (metadata.stateAnalysisDraft || stateOwner?.resultMemoryId === id)) {
    const decision = repository.getIngestionDecisionByBatchCandidate(agentId, request.batch_id, request.candidate_index);
    if (decision) repositoryDecisions.push(decision);
  }
  return repositoryDecisions.map(row => ({ candidate: plainObject(row.resolvedCandidate) ? row.resolvedCandidate : row.candidate,
    sourceIds: row.sourceIds, capturedAt: row.created_at }));
}

function readLegacySummaryMaterial(repository, memory) {
  const material = readStructureSummaryMaterial(repository, memory);
  if (!material || material.participantBindings || material.participantNameInput) return material;
  const id = memory.metadata?.structureSummaryProposalId || memory.metadata?.structureProposalId;
  const owner = id && repository.getStructureProposal(memory.agent_id, id);
  if (owner?.title !== memory.title || owner.content !== memory.content) return material;
  return { ...material, participantBindings: owner.metadata.participantBindings,
    participantNameInput: owner.metadata.participantNameInput };
}

function preservePersonErasureDependencies(material) {
  const ids = material?.participantNameInput?.memories?.map(item => item.id).filter(Boolean);
  if (ids?.length) material.erasurePersonMemoryIds = [...new Set(ids)].sort();
}

/** Older name withdrawals queued the same refresh task as a member change. */
function isLegacyParticipantNameRefresh(repository, memory, batchId) {
  if (!memory || !batchId?.startsWith('organization-members:')) return false;
  const material = readLegacySummaryMaterial(repository, memory);
  if (!material?.participantNameInput) return false;
  const members = repository.listContainerMembers({ agentId: memory.agent_id, containerId: memory.id, containerKind: memory.kind,
    relation: memory.kind === 'topic' ? 'supports_topic' : 'part_of_episode',
    statuses: ['active', 'superseded', 'disputed', 'archived'] }).map(member => member.id);
  const memberIds = material.topicScope ? members.filter(id => material.memoryIds.includes(id)) : members;
  return structureSummaryMembersMatch(material, memory.id, memberIds, readOrganizationInput(repository, memory.agent_id, memberIds,
    { version: material.inputVersion?.version }));
}

function backfillPersonEvidence(repository, stats) {
  const database = repository.database;
  const update = database.prepare('UPDATE memory_nodes SET metadata_json=? WHERE id=?');
  const stateIds = [];
  for (const { id } of database.prepare(`SELECT id FROM memory_nodes WHERE status<>'deleted' AND kind<>'utterance'
    ORDER BY agent_id, id`).all()) {
    const memory = repository.getMemory(id);
    const metadata = { ...memory.metadata };
    if (ownsPersonFacts(memory)) {
      stateIds.push(id);
      snapshotPersonSourceLinks(repository, memory);
      const draft = readReportedStateDraft(memory);
      const normalized = normalizePersonStateDraft(repository, memory, draft, { legacyRoleCode });
      if (JSON.stringify(draft) !== JSON.stringify(normalized)) {
        metadata.reportedStateDraft = normalized;
        update.run(JSON.stringify(metadata), id);
      }
    }
    if (metadata.manuallyEdited) continue;
    const material = ['topic', 'episode'].includes(memory.kind) ? readLegacySummaryMaterial(repository, memory) : null;
    if (material?.participantNameInput) {
      preservePersonErasureDependencies(material);
      metadata.structureSummaryMaterial = material;
      update.run(JSON.stringify(metadata), id);
    }
    if (!material?.participantBindings && !material?.participantNameInput && !legacyReferences(memory.title + '\n' + memory.content).length) continue;
    const linked = repository.listMemorySources(id).filter(source => source.lifecycle === 'active');
    const literalSources = material ? [...linked, ...material.memoryIds.flatMap(id => repository.listMemorySources(id))] : linked;
    const literals = literalReferenceKeys(literalSources);
    const available = new Map(linked.map(source => [source.id, source]));
    const decisions = material ? [] : storedCandidates(repository, memory);
    const direct = metadata.actorIdentity?.participants;
    const fields = Object.fromEntries(['title', 'content'].map(field => {
      const groups = [];
      const changedRefs = new Set();
      const addGroup = (actors, sources, capturedAt) => {
        if (!sources.length || sources.some(source => !source)) return;
        if (!sources.every(source => legacySourceUnchanged(repository, source, capturedAt))) {
          for (const actor of actors) changedRefs.add(actor.ref);
        } else if (sources.every(source => sourceHasArchivedWords(repository, source, capturedAt))) groups.push(actors);
      };
      if (!material && direct?.length) addGroup(direct, linked, memory.created_at);
      for (const { candidate, sourceIds, capturedAt } of decisions) {
        if (typeof candidate[field] !== 'string' || (field === 'title' ? candidate.title.trim() : candidate.content) !== memory[field]) continue;
        const actors = candidate.metadata?.actorIdentity?.participants;
        if (!actors?.length || !sourceIds.length) continue;
        addGroup(actors, sourceIds.map(id => available.get(id)), capturedAt);
      }
      return [field, legacySpans(repository, memory, field, material, literals, stats, { groups, changedRefs })];
    }));
    if (fields.title.length || fields.content.length) {
      writeMemoryPersonSpans(repository, memory, fields);
      stats.spans += fields.title.length + fields.content.length;
    }
  }
  return stateIds;
}

function backfillSummarySnapshot(repository, { agentId, targetId, text, material, memberIds }, stats) {
  if (!material?.participantBindings && !material?.participantNameInput) return;
  const members = memberIds.map(id => repository.getMemory(id));
  const basis = repository.getMemory(targetId || '') || members[0];
  if (!basis || basis.agent_id !== agentId || members.some(member => member?.agent_id !== agentId
    || !personWorldCompatible(basis, member))) return;
  const memory = { ...basis, title: text.title, content: text.content };
  if (typeof memory.title !== 'string' || typeof memory.content !== 'string') return;
  const literals = literalReferenceKeys(memberIds.flatMap(id => repository.listMemorySources(id)));
  const personSpans = Object.fromEntries(['title', 'content'].map(field =>
    [field, legacySpans(repository, memory, field, material, literals, stats)]));
  if (personSpans.title.length || personSpans.content.length) {
    stats.snapshotSpans += personSpans.title.length + personSpans.content.length;
    return personSpans;
  }
}

function backfillStructureVersions(repository, stats) {
  const database = repository.database;
  const proposals = database.prepare(`SELECT id, agent_id, target_memory_id, title, content, member_ids_json, metadata_json
    FROM memory_structure_proposals WHERE json_type(metadata_json,'$.participantBindings')='object'
      OR json_type(metadata_json,'$.participantNameInput.labels')='array'
      OR json_type(metadata_json,'$.structureSummaryBefore.material')='object'`).all();
  const update = database.prepare('UPDATE memory_structure_proposals SET metadata_json=? WHERE id=?');
  for (const row of proposals) {
    const metadata = JSON.parse(row.metadata_json);
    const scope = { agentId: row.agent_id, targetId: row.target_memory_id };
    const personSpans = backfillSummarySnapshot(repository, { ...scope, text: row, material: metadata,
      memberIds: metadata.organizationInput?.memories?.map(item => item.id) || JSON.parse(row.member_ids_json) }, stats);
    if (personSpans) metadata.personSpans = personSpans;
    preservePersonErasureDependencies(metadata);
    const before = metadata.structureSummaryBefore;
    if (before?.material?.memoryIds) {
      const personSpans = backfillSummarySnapshot(repository, { ...scope, text: before, material: before.material,
        memberIds: before.material.memoryIds }, stats);
      if (personSpans) before.personSpans = personSpans;
      preservePersonErasureDependencies(before.material);
    }
    const next = JSON.stringify(metadata);
    if (next !== row.metadata_json) update.run(next, row.id);
  }
  const checkpoints = database.prepare(`SELECT id, agent_id, metadata_json FROM memory_consolidation_runs
    WHERE status IN ('planned','running','failed') AND json_type(metadata_json,'$.organizationProgress.structurePlans')='array'`).all();
  const updateCheckpoint = database.prepare('UPDATE memory_consolidation_runs SET metadata_json=? WHERE id=?');
  for (const row of checkpoints) {
    const metadata = JSON.parse(row.metadata_json);
    for (const plan of metadata.organizationProgress.structurePlans) {
      if (!plan.summary || plan.proposalId || !Array.isArray(plan.memberIds)) continue;
      const personSpans = backfillSummarySnapshot(repository, { agentId: row.agent_id, targetId: plan.targetMemoryId,
        text: plan.summary, material: plan.summary, memberIds: plan.memberIds }, stats);
      if (personSpans) plan.summary.personSpans = personSpans;
    }
    const next = JSON.stringify(metadata);
    if (next !== row.metadata_json) updateCheckpoint.run(next, row.id);
  }
}

function settleNameRefreshes(repository) {
  const database = repository.database;
  const tasks = database.prepare(`SELECT id, json_extract(payload_json,'$.memoryIds[0]') AS memoryId,
    json_extract(payload_json,'$.batchId') AS batchId FROM memory_maintenance_tasks
    WHERE task_type='structure-summary' AND status IN ('pending','running','failed')
      AND json_extract(payload_json,'$.batchId') LIKE 'organization-members:%'`).all();
  const retire = database.prepare(`UPDATE memory_maintenance_tasks SET status='completed', lease_owner='', lease_expires_at=NULL,
    completed_at=updated_at, error_message='', result_json='{"status":"completed","reason":"participant-name-projection"}' WHERE id=?`);
  let settled = 0;
  for (const row of tasks) if (isLegacyParticipantNameRefresh(repository, repository.getMemory(row.memoryId), row.batchId)) {
    retire.run(row.id);
    settled++;
  }
  return settled;
}

function upgradeOrganizationSnapshots(repository, stats) {
  const database = repository.database;
  const tableFilters = [
    ['memory_nodes', "kind IN ('topic','episode') AND status<>'deleted'"],
    ['memory_structure_proposals', '1'], ['memory_relation_proposals', '1'],
    ['memory_consolidation_runs', "status IN ('planned','running','failed')"],
  ];
  for (const [table, filter] of tableFilters) {
    const update = database.prepare(`UPDATE ${table} SET metadata_json=? WHERE id=?`);
    for (const row of database.prepare(`SELECT id, agent_id, metadata_json FROM ${table} WHERE ${filter}`).all()) {
      const metadata = JSON.parse(row.metadata_json);
      const visit = (object, scope) => {
        if (!object || typeof object !== 'object') return;
        const sourceScope = object.eventSourceMaterial?.sourceScope ?? object.organizationSourceScope ?? object.sourceScope ?? scope;
        for (const [key, value] of Object.entries(object)) {
          if (key === 'participantNameInput') continue;
          if (value?.version !== 1 || !Array.isArray(value.memories) || typeof value.hash !== 'string'
            || !value.memories.every(item => typeof item?.id === 'string' && item.fingerprint)) { visit(value, sourceScope); continue; }
          const read = version => {
            if (key === 'relationInput' && table === 'memory_relation_proposals') {
              return currentRelationInput(repository, repository.getRelationProposal(row.agent_id, row.id), { version });
            }
            const organization = value.includesEventContinuityRevision ? readOrganizationWorkInput : readOrganizationInput;
            return organization(repository, row.agent_id, value.memories.map(item => item.id), { version });
          };
          const upgrade = () => read(1).hash === value.hash ? read(2) : null;
          let next;
          try { next = sourceScope ? withEventSourceExecution(repository, upgrade, { sourceScope }) : upgrade(); }
          catch (error) { if (!String(error.code || '').startsWith('EVENT_SOURCE_')) throw error; }
          if (next?.memories.every(item => item.fingerprint)) {
            object[key] = next;
            if (['organizationInput','relationInput','inputVersion'].includes(key)) object[`${key}V1`] = value;
            stats.snapshots++;
          } else stats.unverifiedSnapshots++;
        }
      };
      visit(metadata);
      const next = JSON.stringify(metadata);
      if (next !== row.metadata_json) update.run(next, row.id);
    }
  }
}

export const PERSON_REFERENCE_MIGRATION = {
  version: 67, name: 'typed-person-references-and-reported-facts',
  apply(database) {
    database.exec(schema);
    const repository = new MemoryRepository(database);
    const stats = { spans: 0, snapshotSpans: 0, unbound: 0, unboundByReason: { missingEvidence: 0, sourceVersionChanged: 0,
      literalConflict: 0, ambiguousEntity: 0, overlappingRange: 0, graphemeBoundary: 0 }, facts: 0, snapshots: 0,
      unverifiedSnapshots: 0, settledNameRefreshes: 0 };
    const memoryIds = backfillPersonEvidence(repository, stats);
    backfillStructureVersions(repository, stats);
    stats.settledNameRefreshes = settleNameRefreshes(repository);
    upgradeOrganizationSnapshots(repository, stats);
    syncPersonFactIndex(repository, { memoryIds });
    ensureMemorySearchTables(repository);
    stats.facts = database.prepare('SELECT count(*) AS count FROM person_fact_index').get().count;
    database.prepare('INSERT INTO memory_meta(key,value) VALUES (?,?)').run('person-migration-v67', JSON.stringify(stats));
    database.prepare("INSERT INTO memory_meta(key,value) VALUES (?, '1')").run(PERSON_FACT_AFFIRMATION_KEY);
  },
};
