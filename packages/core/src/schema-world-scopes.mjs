import { extractedMemoryWorld, REAL_WORLD_COMPATIBLE_FRAMES } from './ontology.mjs';
import { readOrganizationInput, readOrganizationWorkInput } from './organization-input.mjs';
import { currentRelationInput } from './relation-policy.mjs';
import { updateStructureAssociations } from './association-graph.mjs';
import { preferenceVersion } from './preference-state-policy.mjs';
import { readReportedStateTransition, reportedStateVersion } from './reported-state-policy.mjs';

function refreshWorldField(database, table, column, path) {
  const select = database.prepare(`SELECT id, json_extract(${column}, ?) AS world FROM ${table}
    WHERE json_type(${column}, ?) = 'object'`);
  const update = database.prepare(`UPDATE ${table} SET ${column} = json_set(${column}, ?, ?) WHERE id = ?`);
  for (const row of select.all(path, path)) {
    const world = JSON.parse(row.world);
    const key = Object.hasOwn(world, 'world_frame') ? 'world_frame' : 'worldFrame';
    if (!REAL_WORLD_COMPATIBLE_FRAMES.includes(world[key])) continue;
    const { worldFrame } = extractedMemoryWorld(world, world);
    if (worldFrame !== world[key]) update.run(`${path}.${key}`, worldFrame, row.id);
  }
}

function captureOrganizationVersions(repository, changedIds) {
  const refresh = [];
  const capture = (table, row, path, previous, read) => {
    if (![1, 2].includes(previous?.version) || !previous.memories?.some(item => changedIds.has(item.id))) return;
    if (read().hash === previous.hash) refresh.push({ table, id: row.id, path, read });
  };
  const captureOrganization = (table, row, path, previous) => {
    capture(table, row, path, previous, () => {
      const read = previous.includesEventContinuityRevision ? readOrganizationWorkInput : readOrganizationInput;
      return read(repository, row.agent_id, previous.memories.map(item => item.id), { version: previous.version });
    });
  };
  const database = repository.database;
  for (const table of ['memory_structure_proposals', 'memory_relation_proposals']) {
    const rows = database.prepare(`SELECT id, agent_id, metadata_json FROM ${table} WHERE review_state IN ('pending', 'accepted')`).all();
    for (const row of rows) {
      const metadata = JSON.parse(row.metadata_json);
      captureOrganization(table, row, '$.organizationInput', metadata.organizationInput);
      if (table === 'memory_structure_proposals') {
        captureOrganization(table, row, '$.structureSummaryBefore.material.inputVersion', metadata.structureSummaryBefore?.material?.inputVersion);
      } else {
        capture(table, row, '$.relationInput', metadata.relationInput,
          () => currentRelationInput(repository, repository.getRelationProposal(row.agent_id, row.id), { version: metadata.relationInput.version }));
      }
    }
  }
  const summaries = database.prepare(`SELECT id, agent_id, metadata_json FROM memory_nodes WHERE kind IN ('episode', 'topic')
    AND status <> 'deleted' AND json_type(metadata_json, '$.structureSummaryMaterial.inputVersion') = 'object'`).all();
  for (const row of summaries) {
    captureOrganization('memory_nodes', row, '$.structureSummaryMaterial.inputVersion',
      JSON.parse(row.metadata_json).structureSummaryMaterial.inputVersion);
  }
  return refresh;
}

function captureStateVersions(repository, changedIds) {
  const database = repository.database;
  const refresh = [];
  const capture = (table, row, path, memoryId, previous, version, verifyOwner) => {
    if (!previous || !changedIds.has(memoryId)) return;
    const memory = repository.getMemory(memoryId);
    if (memory?.agent_id !== row.agent_id || (verifyOwner && !verifyOwner(memory)) || version(memory) !== previous) return;
    refresh.push({ table, id: row.id, path, read: () => version(repository.getMemory(memoryId)) });
  };
  const captureOptions = (table, row, path, options) => {
    options?.forEach(({ transition, previousVersion }, index) => capture(table, row, `${path}[${index}].previousVersion`,
      transition.memoryId, previousVersion, reportedStateVersion));
  };
  const reportedTable = 'memory_reported_state_proposals';
  const liveProposals = table => database.prepare(`SELECT id, agent_id, result_memory_id, metadata_json FROM ${table}
    WHERE review_state IN ('pending', 'accepted')`).all();
  for (const row of liveProposals(reportedTable)) {
    const metadata = JSON.parse(row.metadata_json);
    const { reportedStateApplication, reportedPreferenceApplication, reportedStateTransitionSuspended: suspension } = metadata;
    const ownsVersion = memory => memory.metadata?.reportedStateProposalId === row.id && !memory.metadata.manuallyEdited;
    capture(reportedTable, row, '$.reportedStateApplication.version', row.result_memory_id,
      reportedStateApplication?.version, reportedStateVersion, ownsVersion);
    capture(reportedTable, row, '$.reportedPreferenceApplication.version', row.result_memory_id || reportedPreferenceApplication?.suspendedMemoryId,
      reportedPreferenceApplication?.version, reportedStateVersion, ownsVersion);
    if (suspension?.previousVersion) {
      const transition = readReportedStateTransition(repository, { ...row, metadata });
      capture(reportedTable, row, '$.reportedStateTransitionSuspended.previousVersion', transition?.memoryId,
        suspension.previousVersion, reportedStateVersion);
    }
    captureOptions(reportedTable, row, '$.reportedStateTransitionSuspended.options', suspension?.options);
    // Restoring one of several predecessors moves the remaining choices here.
    captureOptions(reportedTable, row, '$.reportedStateApplication.transition.alternatives', reportedStateApplication?.transition?.alternatives);
  }
  const legacyTransitions = database.prepare(`SELECT node.id, node.agent_id, node.metadata_json FROM memory_nodes node
    JOIN memory_reported_state_proposals proposal ON proposal.agent_id = node.agent_id
      AND proposal.id = json_extract(node.metadata_json, '$.reportedStateProposalId')
    WHERE proposal.review_state IN ('pending', 'accepted')
      AND json_type(node.metadata_json, '$.reportedStateTransition.alternatives') = 'array'`).all();
  for (const row of legacyTransitions) captureOptions('memory_nodes', row, '$.reportedStateTransition.alternatives',
    JSON.parse(row.metadata_json).reportedStateTransition.alternatives);

  const preferenceTable = 'memory_preference_state_proposals';
  for (const row of liveProposals(preferenceTable)) capture(preferenceTable, row, '$.preferenceApplication.version', row.result_memory_id,
    JSON.parse(row.metadata_json).preferenceApplication?.version, preferenceVersion, memory => !memory.metadata?.manuallyEdited);
  return refresh;
}

export function migrateExtractedWorlds(repository) {
  const database = repository.database;
  const rows = database.prepare(`SELECT id, reality, world_id, world_frame FROM memory_nodes
    WHERE kind <> 'utterance' AND reality IN ('fictional', 'hypothetical', 'roleplay')
      AND world_frame IN ('physical', 'relational', 'unknown')`).all();
  const changedIds = new Set(rows.map(row => row.id));
  const refresh = changedIds.size ? [...captureOrganizationVersions(repository, changedIds), ...captureStateVersions(repository, changedIds)] : [];
  const update = database.prepare('UPDATE memory_nodes SET world_frame = ? WHERE id = ?');
  for (const row of rows) update.run(extractedMemoryWorld(row, row).worldFrame, row.id);
  for (const { table, id, path, read } of refresh) database.prepare(`UPDATE ${table}
    SET metadata_json = json_set(metadata_json, ?, json(?)) WHERE id = ?`).run(path, JSON.stringify(read()), id);

  refreshWorldField(database, 'entities', 'metadata_json', '$.world');
  refreshWorldField(database, 'memory_state_evidence_observations', 'scope_json', '$.world');
  refreshWorldField(database, 'memory_state_analysis_requests', 'metadata_json', '$.stateJudgmentRecovery.world');

  const agents = database.prepare("SELECT DISTINCT agent_id FROM memory_nodes WHERE kind IN ('episode', 'topic') AND status = 'active'").all();
  for (const { agent_id: id } of agents) updateStructureAssociations(repository, id);
}
