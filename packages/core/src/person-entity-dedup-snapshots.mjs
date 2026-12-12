import { createHash } from 'node:crypto';
import { eventContinuityFingerprint } from './event-continuity-policy.mjs';
import { disputeMemoryVersion, MEMORY_DISPUTE_PROVENANCE } from './memory-disputes.mjs';
import { readOrganizationInput, readOrganizationWorkInput } from './organization-input.mjs';
import { preferenceEvidenceSnapshot, preferenceVersion } from './preference-state-policy.mjs';
import { currentRelationInput } from './relation-policy.mjs';
import {
  readReportedStateTransition,
  reportedStateEvidenceMemoryFingerprint,
  reportedStateVersion,
} from './reported-state-policy.mjs';
import { parseJson } from './repository-shared.mjs';
import { memoryRetrievalContextSourceHash } from './retrieval-context.mjs';
import { preferencePromotionSourceSnapshotHash } from './state-promotion-policy.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function goalEvidenceHash(repository, agentId, memoryId, targetMemoryId) {
  return hash([
    eventContinuityFingerprint(repository, agentId, memoryId),
    eventContinuityFingerprint(repository, agentId, targetMemoryId),
  ]);
}

export function capturePreMigrationSnapshots(repository, agentId, closure) {
  const database = repository.database;
  const plan = {
    h1ReportedEvidence: [],
    h2PrefEvidence: [],
    h3Promotions: [],
    h4Disputes: [],
    h5Organization: [],
    h6StateVersions: [],
    retrievalContexts: [],
    goalEvidenceRequests: [],
    goalEvidenceProposals: [],
  };

  if (closure.affectedMemoryIds.size) {
    const ctxRows = database.prepare(`
      WITH mids AS (SELECT value AS memory_id FROM json_each(?))
      SELECT ctx.id, ctx.memory_id, ctx.policy_version, ctx.source_hash
      FROM mids
      CROSS JOIN memory_retrieval_contexts AS ctx INDEXED BY memory_retrieval_contexts_memory
        ON ctx.agent_id = ? AND ctx.memory_id = mids.memory_id
      CROSS JOIN memory_nodes AS node INDEXED BY memory_nodes_id_agent
        ON node.id = ctx.memory_id AND node.agent_id = ctx.agent_id
      WHERE json_extract(node.metadata_json, '$.eventSourceErased') IS NOT 1
    `).all(JSON.stringify([...closure.affectedMemoryIds]), agentId);
    const beforeMemCache = new Map();
    for (const row of ctxRows) {
      if (!beforeMemCache.has(row.memory_id)) beforeMemCache.set(row.memory_id, repository.getMemory(row.memory_id));
      const memory = beforeMemCache.get(row.memory_id);
      if (memory && memoryRetrievalContextSourceHash(memory) === row.source_hash) {
        plan.retrievalContexts.push(row);
      }
    }
  }

  if (closure.affectedRequestIds.size) {
    const reqRows = database.prepare(`
      WITH rids AS (SELECT value AS id FROM json_each(?))
      SELECT req.id, req.metadata_json
      FROM rids
      CROSS JOIN memory_state_analysis_requests AS req INDEXED BY memory_state_analysis_requests_id_agent
        ON req.id = rids.id AND req.agent_id = ?
      WHERE json_type(req.metadata_json, '$.eventGoalEvidence') = 'object'
    `).all(JSON.stringify([...closure.affectedRequestIds]), agentId);
    for (const row of reqRows) {
      const ev = parseJson(row.metadata_json, {})?.eventGoalEvidence;
      if (!ev?.memoryId || !ev?.targetMemoryId || !ev?.evidenceHash) continue;
      if (!closure.affectedMemoryIds.has(ev.memoryId) && !closure.affectedMemoryIds.has(ev.targetMemoryId)) continue;
      if (goalEvidenceHash(repository, agentId, ev.memoryId, ev.targetMemoryId) === ev.evidenceHash) {
        plan.goalEvidenceRequests.push({ id: row.id, memoryId: ev.memoryId, targetMemoryId: ev.targetMemoryId });
      }
    }
  }

  if (closure.affectedReportedProposalIds.size) {
    const rows = database.prepare(`
      WITH pids AS (SELECT value AS id FROM json_each(?))
      SELECT p.id, p.agent_id, p.review_state, p.result_memory_id, p.metadata_json
      FROM pids
      CROSS JOIN memory_reported_state_proposals AS p INDEXED BY memory_reported_state_proposals_id_agent
        ON p.id = pids.id AND p.agent_id = ?
      WHERE p.review_state IN ('pending', 'accepted')
    `).all(JSON.stringify([...closure.affectedReportedProposalIds]), agentId);

    const captureState = (row, path, memoryId, previous, versionFn, verifyOwner) => {
      if (!previous || !memoryId || !closure.affectedMemoryIds.has(memoryId)) return;
      const memory = repository.getMemory(memoryId);
      if (!memory || memory.agent_id !== agentId || (verifyOwner && !verifyOwner(memory))) return;
      if (versionFn(memory) === previous) {
        plan.h6StateVersions.push({ table: 'memory_reported_state_proposals', id: row.id, path, memoryId, versionFn });
      }
    };
    const captureOptions = (row, basePath, options) => {
      if (!Array.isArray(options)) return;
      options.forEach((item, index) => {
        captureState(row, `${basePath}[${index}].previousVersion`, item?.transition?.memoryId,
          item?.previousVersion, reportedStateVersion);
      });
    };

    for (const row of rows) {
      const metadata = parseJson(row.metadata_json, {});
      const observations = metadata.reportedStateEvidenceSnapshot?.observations;
      if (Array.isArray(observations)) {
        observations.forEach((item, index) => {
          if (!item?.memoryId || !item?.memoryFingerprint || !closure.affectedMemoryIds.has(item.memoryId)) return;
          const detail = repository.getMemoryDetail(agentId, item.memoryId);
          if (detail?.memory && reportedStateEvidenceMemoryFingerprint(detail) === item.memoryFingerprint) {
            plan.h1ReportedEvidence.push({ proposalId: row.id, index, observationId: item.observationId, memoryId: item.memoryId });
          }
        });
      }
      const ev = metadata.eventGoalEvidence;
      if (ev?.memoryId && ev?.targetMemoryId && ev?.evidenceHash
        && (closure.affectedMemoryIds.has(ev.memoryId) || closure.affectedMemoryIds.has(ev.targetMemoryId))) {
        if (goalEvidenceHash(repository, agentId, ev.memoryId, ev.targetMemoryId) === ev.evidenceHash) {
          plan.goalEvidenceProposals.push({ id: row.id, memoryId: ev.memoryId, targetMemoryId: ev.targetMemoryId });
        }
      }
      const { reportedStateApplication, reportedPreferenceApplication, reportedStateTransitionSuspended: suspension } = metadata;
      const ownsVersion = memory => memory.metadata?.reportedStateProposalId === row.id && !memory.metadata?.manuallyEdited;
      captureState(row, '$.reportedStateApplication.version', row.result_memory_id,
        reportedStateApplication?.version, reportedStateVersion, ownsVersion);
      captureState(row, '$.reportedPreferenceApplication.version',
        row.result_memory_id || reportedPreferenceApplication?.suspendedMemoryId,
        reportedPreferenceApplication?.version, reportedStateVersion, ownsVersion);
      if (suspension?.previousVersion) {
        const transition = readReportedStateTransition(repository, { ...row, metadata });
        captureState(row, '$.reportedStateTransitionSuspended.previousVersion', transition?.memoryId,
          suspension.previousVersion, reportedStateVersion);
      }
      captureOptions(row, '$.reportedStateTransitionSuspended.options', suspension?.options);
      captureOptions(row, '$.reportedStateApplication.transition.alternatives', reportedStateApplication?.transition?.alternatives);
    }
  }

  if (closure.affectedMemoryIds.size) {
    const nodeRows = database.prepare(`
      WITH mids AS (SELECT value AS id FROM json_each(?))
      SELECT node.id, node.metadata_json
      FROM mids
      CROSS JOIN memory_nodes AS node INDEXED BY memory_nodes_id_agent
        ON node.id = mids.id AND node.agent_id = ?
      JOIN memory_reported_state_proposals AS proposal INDEXED BY memory_reported_state_proposals_id_agent
        ON proposal.id = json_extract(node.metadata_json, '$.reportedStateProposalId')
       AND proposal.agent_id = node.agent_id
      WHERE proposal.review_state IN ('pending', 'accepted')
        AND json_extract(node.metadata_json, '$.eventSourceErased') IS NOT 1
        AND json_type(node.metadata_json, '$.reportedStateTransition.alternatives') = 'array'
    `).all(JSON.stringify([...closure.affectedMemoryIds]), agentId);
    for (const row of nodeRows) {
      const alts = parseJson(row.metadata_json, {})?.reportedStateTransition?.alternatives;
      if (!Array.isArray(alts)) continue;
      alts.forEach((item, index) => {
        const memId = item?.transition?.memoryId;
        if (!item?.previousVersion || !memId || !closure.affectedMemoryIds.has(memId)) return;
        const memory = repository.getMemory(memId);
        if (memory?.agent_id === agentId && reportedStateVersion(memory) === item.previousVersion) {
          plan.h6StateVersions.push({
            table: 'memory_nodes', id: row.id,
            path: `$.reportedStateTransition.alternatives[${index}].previousVersion`,
            memoryId: memId, versionFn: reportedStateVersion,
          });
        }
      });
    }
  }

  if (closure.affectedPrefProposalIds.size) {
    const prefRows = database.prepare(`
      WITH pids AS (SELECT value AS id FROM json_each(?))
      SELECT p.id, p.result_memory_id, p.metadata_json
      FROM pids
      CROSS JOIN memory_preference_state_proposals AS p INDEXED BY memory_preference_state_proposals_id_agent
        ON p.id = pids.id AND p.agent_id = ?
      WHERE p.review_state IN ('pending', 'accepted')
    `).all(JSON.stringify([...closure.affectedPrefProposalIds]), agentId);
    const livePrefIds = [];
    for (const row of prefRows) {
      livePrefIds.push(row.id);
      const version = parseJson(row.metadata_json, {})?.preferenceApplication?.version;
      if (version && row.result_memory_id && closure.affectedMemoryIds.has(row.result_memory_id)) {
        const memory = repository.getMemory(row.result_memory_id);
        if (memory?.agent_id === agentId && !memory.metadata?.manuallyEdited && preferenceVersion(memory) === version) {
          plan.h6StateVersions.push({
            table: 'memory_preference_state_proposals', id: row.id,
            path: '$.preferenceApplication.version', memoryId: row.result_memory_id, versionFn: preferenceVersion,
          });
        }
      }
    }
    if (livePrefIds.length) {
      const evRows = database.prepare(`
        WITH pids AS (SELECT value AS proposal_id FROM json_each(?))
        SELECT ev.proposal_id, ev.memory_id, ev.source_ids_json, ev.evidence_snapshot_hash
        FROM pids
        CROSS JOIN memory_preference_proposal_evidence AS ev
          ON ev.proposal_id = pids.proposal_id AND ev.agent_id = ?
      `).all(JSON.stringify(livePrefIds), agentId);
      for (const row of evRows) {
        if (!closure.affectedMemoryIds.has(row.memory_id) || !row.evidence_snapshot_hash) continue;
        const sourceIds = parseJson(row.source_ids_json, []);
        try {
          const detail = repository.getMemoryDetail(agentId, row.memory_id);
          if (preferenceEvidenceSnapshot(detail, { memoryId: row.memory_id, sourceIds }) === row.evidence_snapshot_hash) {
            plan.h2PrefEvidence.push({ proposalId: row.proposal_id, memoryId: row.memory_id, sourceIds });
          }
        } catch {
          // Stale or incomplete evidence stays untouched.
        }
      }
    }
  }

  if (closure.affectedPromoProposalIds.size) {
    const promoRows = database.prepare(`
      WITH pids AS (SELECT value AS id FROM json_each(?))
      SELECT p.id, p.source_memory_id, p.source_snapshot_hash
      FROM pids
      CROSS JOIN memory_state_promotion_proposals AS p INDEXED BY memory_state_promotion_proposals_id_agent
        ON p.id = pids.id AND p.agent_id = ?
      WHERE p.review_state = 'pending'
    `).all(JSON.stringify([...closure.affectedPromoProposalIds]), agentId);
    for (const row of promoRows) {
      const source = repository.getMemory(row.source_memory_id);
      if (!source || source.agent_id !== agentId) continue;
      let touchesAffected = closure.affectedMemoryIds.has(source.id);
      if (!touchesAffected) {
        const edgeRows = database.prepare(`
          SELECT to_memory_id FROM memory_edges INDEXED BY memory_edges_from
          WHERE agent_id = ? AND from_memory_id = ? AND relation IN ('supported_by', 'challenged_by')
        `).all(agentId, source.id);
        touchesAffected = edgeRows.some(e => closure.affectedMemoryIds.has(e.to_memory_id));
      }
      if (!touchesAffected) continue;
      try {
        if (preferencePromotionSourceSnapshotHash(repository, source) === row.source_snapshot_hash) {
          plan.h3Promotions.push({ proposalId: row.id, sourceMemoryId: row.source_memory_id });
        }
      } catch {
        // Stale or invalid source snapshot stays untouched.
      }
    }
  }

  for (const edge of closure.affectedEdges.values()) {
    if (edge.relation !== 'contradicts' || edge.provenance !== MEMORY_DISPUTE_PROVENANCE) continue;
    const proof = parseJson(edge.metadata_json, {});
    const refreshAnchor = closure.affectedMemoryIds.has(edge.to_memory_id)
      && Boolean(proof.anchorVersion)
      && disputeMemoryVersion(repository.getMemory(edge.to_memory_id)) === proof.anchorVersion;
    const refreshSide = closure.affectedMemoryIds.has(edge.from_memory_id)
      && Boolean(proof.sideVersion)
      && disputeMemoryVersion(repository.getMemory(edge.from_memory_id)) === proof.sideVersion;
    if (refreshAnchor || refreshSide) {
      plan.h4Disputes.push({
        edgeId: edge.id, fromMemoryId: edge.from_memory_id, toMemoryId: edge.to_memory_id,
        refreshAnchor, refreshSide,
      });
    }
  }

  const captureOrg = (table, id, path, previous, read) => {
    if (![1, 2].includes(previous?.version) || !Array.isArray(previous.memories)) return;
    if (!previous.memories.some(item => closure.affectedMemoryIds.has(item?.id))) return;
    if (read().hash === previous.hash) plan.h5Organization.push({ table, id, path, read });
  };
  const captureOrgInput = (table, id, path, previous) => {
    captureOrg(table, id, path, previous, () => {
      const readFn = previous.includesEventContinuityRevision ? readOrganizationWorkInput : readOrganizationInput;
      return readFn(repository, agentId, previous.memories.map(item => item.id), { version: previous.version });
    });
  };

  if (closure.affectedContainerIds.size) {
    const rows = database.prepare(`
      WITH cids AS (SELECT value AS id FROM json_each(?))
      SELECT node.id, node.metadata_json
      FROM cids
      CROSS JOIN memory_nodes AS node INDEXED BY memory_nodes_id_agent
        ON node.id = cids.id AND node.agent_id = ?
      WHERE json_extract(node.metadata_json, '$.eventSourceErased') IS NOT 1
        AND json_type(node.metadata_json, '$.structureSummaryMaterial.inputVersion') = 'object'
    `).all(JSON.stringify([...closure.affectedContainerIds]), agentId);
    for (const row of rows) {
      captureOrgInput('memory_nodes', row.id, '$.structureSummaryMaterial.inputVersion',
        parseJson(row.metadata_json, {})?.structureSummaryMaterial?.inputVersion);
    }
  }
  if (closure.affectedStructureProposalIds.size) {
    const rows = database.prepare(`
      WITH pids AS (SELECT value AS id FROM json_each(?))
      SELECT p.id, p.metadata_json
      FROM pids
      CROSS JOIN memory_structure_proposals AS p ON p.id = pids.id AND p.agent_id = ?
      WHERE p.review_state IN ('pending', 'accepted')
    `).all(JSON.stringify([...closure.affectedStructureProposalIds]), agentId);
    for (const row of rows) {
      const metadata = parseJson(row.metadata_json, {});
      captureOrgInput('memory_structure_proposals', row.id, '$.organizationInput', metadata.organizationInput);
      captureOrgInput('memory_structure_proposals', row.id, '$.structureSummaryBefore.material.inputVersion',
        metadata.structureSummaryBefore?.material?.inputVersion);
    }
  }
  if (closure.affectedRelationProposalIds.size) {
    const rows = database.prepare(`
      WITH pids AS (SELECT value AS id FROM json_each(?))
      SELECT p.id, p.metadata_json
      FROM pids
      CROSS JOIN memory_relation_proposals AS p INDEXED BY memory_relation_proposals_id_agent
        ON p.id = pids.id AND p.agent_id = ?
      WHERE p.review_state IN ('pending', 'accepted')
    `).all(JSON.stringify([...closure.affectedRelationProposalIds]), agentId);
    for (const row of rows) {
      const metadata = parseJson(row.metadata_json, {});
      captureOrgInput('memory_relation_proposals', row.id, '$.organizationInput', metadata.organizationInput);
      if (metadata.relationInput) {
        captureOrg('memory_relation_proposals', row.id, '$.relationInput', metadata.relationInput,
          () => currentRelationInput(repository, repository.getRelationProposal(agentId, row.id),
            { version: metadata.relationInput.version }));
      }
    }
  }

  return plan;
}

export function applyCapturedSnapshots(repository, agentId, snapshots) {
  const database = repository.database;

  if (snapshots.h1ReportedEvidence.length) {
    const byProposal = Map.groupBy(snapshots.h1ReportedEvidence, item => item.proposalId);
    const selectProp = database.prepare('SELECT metadata_json FROM memory_reported_state_proposals WHERE agent_id = ? AND id = ?');
    const updateProp = database.prepare('UPDATE memory_reported_state_proposals SET metadata_json = ? WHERE agent_id = ? AND id = ?');
    for (const [proposalId, items] of byProposal) {
      const row = selectProp.get(agentId, proposalId);
      if (!row) continue;
      const metadata = parseJson(row.metadata_json, {});
      const obs = metadata.reportedStateEvidenceSnapshot?.observations;
      if (!Array.isArray(obs)) continue;
      let changed = false;
      for (const item of items) {
        const entry = obs[item.index]?.observationId === item.observationId
          ? obs[item.index]
          : obs.find(candidate => candidate?.observationId === item.observationId);
        if (!entry) continue;
        const detail = repository.getMemoryDetail(agentId, item.memoryId);
        if (!detail?.memory) continue;
        const nextFp = reportedStateEvidenceMemoryFingerprint(detail);
        if (nextFp !== entry.memoryFingerprint) {
          entry.memoryFingerprint = nextFp;
          changed = true;
        }
      }
      if (changed) updateProp.run(JSON.stringify(metadata), agentId, proposalId);
    }
  }

  if (snapshots.h2PrefEvidence.length) {
    const updateEv = database.prepare(`
      UPDATE memory_preference_proposal_evidence
      SET evidence_snapshot_hash = ?
      WHERE agent_id = ? AND proposal_id = ? AND memory_id = ?
    `);
    for (const item of snapshots.h2PrefEvidence) {
      const detail = repository.getMemoryDetail(agentId, item.memoryId);
      if (!detail?.memory) continue;
      const nextHash = preferenceEvidenceSnapshot(detail, { memoryId: item.memoryId, sourceIds: item.sourceIds });
      updateEv.run(nextHash, agentId, item.proposalId, item.memoryId);
    }
  }

  if (snapshots.h4Disputes.length) {
    const selectEdge = database.prepare('SELECT metadata_json FROM memory_edges WHERE agent_id = ? AND id = ?');
    const updateEdge = database.prepare('UPDATE memory_edges SET metadata_json = ? WHERE agent_id = ? AND id = ?');
    for (const item of snapshots.h4Disputes) {
      const row = selectEdge.get(agentId, item.edgeId);
      if (!row) continue;
      const metadata = parseJson(row.metadata_json, {});
      let changed = false;
      if (item.refreshAnchor) {
        const next = disputeMemoryVersion(repository.getMemory(item.toMemoryId));
        if (next && next !== metadata.anchorVersion) { metadata.anchorVersion = next; changed = true; }
      }
      if (item.refreshSide) {
        const next = disputeMemoryVersion(repository.getMemory(item.fromMemoryId));
        if (next && next !== metadata.sideVersion) { metadata.sideVersion = next; changed = true; }
      }
      if (changed) updateEdge.run(JSON.stringify(metadata), agentId, item.edgeId);
    }
  }

  for (const { table, id, path, read } of snapshots.h5Organization) {
    database.prepare(`UPDATE ${table} SET metadata_json = json_set(metadata_json, ?, json(?)) WHERE agent_id = ? AND id = ?`)
      .run(path, JSON.stringify(read()), agentId, id);
  }

  for (const { table, id, path, memoryId, versionFn } of snapshots.h6StateVersions) {
    const memory = repository.getMemory(memoryId);
    if (!memory) continue;
    database.prepare(`UPDATE ${table} SET metadata_json = json_set(metadata_json, ?, ?) WHERE agent_id = ? AND id = ?`)
      .run(path, versionFn(memory), agentId, id);
  }

  for (const item of snapshots.goalEvidenceRequests) {
    database.prepare(`
      UPDATE memory_state_analysis_requests
      SET metadata_json = json_set(metadata_json, '$.eventGoalEvidence.evidenceHash', ?)
      WHERE agent_id = ? AND id = ?
    `).run(goalEvidenceHash(repository, agentId, item.memoryId, item.targetMemoryId), agentId, item.id);
  }
  for (const item of snapshots.goalEvidenceProposals) {
    database.prepare(`
      UPDATE memory_reported_state_proposals
      SET metadata_json = json_set(metadata_json, '$.eventGoalEvidence.evidenceHash', ?)
      WHERE agent_id = ? AND id = ?
    `).run(goalEvidenceHash(repository, agentId, item.memoryId, item.targetMemoryId), agentId, item.id);
  }

  if (snapshots.retrievalContexts.length) {
    const existsHash = database.prepare(`
      SELECT 1 FROM memory_retrieval_contexts
      WHERE agent_id = ? AND memory_id = ? AND policy_version = ? AND source_hash = ? AND id <> ?
      LIMIT 1
    `);
    const updateHash = database.prepare('UPDATE memory_retrieval_contexts SET source_hash = ? WHERE agent_id = ? AND id = ?');
    for (const ctx of snapshots.retrievalContexts) {
      const memory = repository.getMemory(ctx.memory_id);
      if (!memory) continue;
      const nextHash = memoryRetrievalContextSourceHash(memory);
      if (nextHash !== ctx.source_hash && !existsHash.get(agentId, ctx.memory_id, ctx.policy_version, nextHash, ctx.id)) {
        updateHash.run(nextHash, agentId, ctx.id);
      }
    }
  }

  if (snapshots.h3Promotions.length) {
    const updatePromoHash = database.prepare(`
      UPDATE memory_state_promotion_proposals SET source_snapshot_hash = ? WHERE agent_id = ? AND id = ?
    `);
    for (const item of snapshots.h3Promotions) {
      const source = repository.getMemory(item.sourceMemoryId);
      if (!source) continue;
      updatePromoHash.run(preferencePromotionSourceSnapshotHash(repository, source), agentId, item.proposalId);
    }
  }
}
