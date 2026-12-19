import {
  readStateAnalysisSemanticMemory,
  reportedStateSourceFingerprint,
  reportedStateEvidenceMemoryFingerprint,
  resolveReportedStateProposal,
  isVersionedReportedGoalProgress,
  withdrawableReportedStateMemory,
} from "./reported-state-policy.mjs";
import { reconcileReportedStateEvidence } from './reported-state-evidence.mjs';
import { stateExtractionFields } from './state-extraction-fields.mjs';
import { appliedPreferenceStateMemory, invalidatePreferenceStateEvidence } from './preference-state-policy.mjs';
import { invalidateStateEvidenceMemories } from './state-evidence-memory.mjs';
import { createHash, randomUUID } from "node:crypto";
import { STATE_REPRESENTATION_LAYERS } from './state-read.mjs';
import { withEmbeddingInputMutation } from './embedding-invalidation.mjs';
import { finishOrganizationInputMutation } from './organization-invalidation.mjs';
import { readOrganizationInput } from './organization-input.mjs';
import {
  currentDisputeAnchorSql,
  isCurrentDisputeAnchor,
  isCurrentStateVersion,
  refreshMemoryDisputes,
} from './memory-disputes.mjs';
import { executionEventSourceView, assertEventSourceExecutionCurrent } from './event-source-execution.mjs';
import { storedPersonText, observedPersonSourceVersion, personFactSourceVersion } from './person-storage.mjs';
import { ownsPersonFacts } from './person-facts.mjs';
import {
  MEMORY_STATE_FAMILIES,
  MEMORY_STATE_FAMILY_STORAGE_VALUES,
  MEMORY_STATE_PHASES,
  REPRESENTATION_LAYERS,
  REPORTED_STATE_PROPOSAL_ACTIONS,
  SUBJECT_ROLES,
  TEMPORAL_STATES,
  memoryWorldsCompatible,
  memoryWorldScope,
  extractedMemoryWorld,
  isMemoryKindAllowedForStateFamily,
  isReportedStateActionAllowedForFamily,
} from "./ontology.mjs";
import {
  NON_STATE_SCOPE_KEY,
  ROOT_STATE_SCOPE_KEY,
  isValidStateScopeKey,
  reportedStateScopeKeyFromDraft,
} from "./state-scope.mjs";
import { isValidCalendarDate } from "./calendar-time.mjs";
import { normalizeStateAnalysisTargetSpec } from "./state-analysis-target.mjs";
import {
  clean,
  nowIso,
  json,
  canonicalJsonValue,
  canonicalJson,
  canonicalHash,
  parseJson,
  unitInterval,
  cleanStringList,
  stableId,
  normalizeNode,
  validTimestamp,
} from './repository-shared.mjs';

function normalizeStateAnalysisRequest(row, memoryIds = [], sourceIds = []) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseJson(row.metadata_json, {}),
    targetSpec: parseJson(row.target_spec_json, {}),
    memoryIds,
    sourceIds,
  };
}

export function normalizePreferenceStateProposal(row, evidence = []) {
  if (!row) return null;
  return {
    ...row,
    previousMemoryId: clean(row.previous_memory_id),
    resultMemoryId: clean(row.result_memory_id),
    representationLayer: clean(row.representation_layer) || "inferred",
    stateScopeKey: clean(row.state_scope_key) || ROOT_STATE_SCOPE_KEY,
    scope: parseJson(row.scope_json, {}),
    confidence: Number(row.confidence),
    metrics: parseJson(row.metrics_json, {}),
    metadata: parseJson(row.metadata_json, {}),
    evidence: evidence.map((item) => ({
      memoryId: item.memory_id,
      evidenceGroupId: item.evidence_group_id,
      contextId: item.context_id,
      signal: item.signal,
      direction: item.direction,
      confidence: Number(item.confidence),
      sourceIds: parseJson(item.source_ids_json, []),
      evidenceSnapshotHash: clean(item.evidence_snapshot_hash),
      label: parseJson(item.label_json, {}),
      createdAt: item.created_at,
    })),
  };
}

export function normalizeStatePromotionProposal(row) {
  if (!row) return null;
  return {
    ...row,
    sourceMemoryId: clean(row.source_memory_id),
    resultMemoryId: clean(row.result_memory_id),
    stateScopeKey: clean(row.state_scope_key) || ROOT_STATE_SCOPE_KEY,
    confidence: Number(row.confidence),
    metadata: parseJson(row.metadata_json, {}),
  };
}

function normalizeStateAnalysisRun(row, memoryIds = [], sourceIds = []) {
  if (!row) return null;
  return {
    ...row,
    memoryIds,
    sourceIds,
    output: parseJson(row.output_json, {}),
    rejected: parseJson(row.rejected_json, []),
    usage: parseJson(row.usage_json, {}),
    costAmount: Number(row.cost_amount),
    durationMs: Number(row.duration_ms),
    metadata: parseJson(row.metadata_json, {}),
  };
}

function stateEvidenceWorldRows({ availableOnly = false } = {}) {
  const inferredWorld = `CASE WHEN observation.state_family='preference'
    AND json_extract(observation.scope_json, '$.currentRepresentationLayer')='inferred'
    THEN json_extract(observation.scope_json, '$.world') END`;
  return `SELECT observation.*, evidence.status AS evidence_memory_status,
    evidence.recorded_at AS evidence_memory_recorded_at,
    (SELECT json_group_array(source_id ORDER BY source_id) FROM memory_state_observation_sources
      WHERE agent_id = observation.agent_id AND observation_id = observation.id) AS source_ids_json,
    (SELECT json_group_array(analysis_run_id ORDER BY analysis_run_id) FROM memory_state_observation_runs
      WHERE agent_id = observation.agent_id AND observation_id = observation.id) AS analysis_run_ids_json,
    COALESCE(json_extract(${inferredWorld}, '$.reality'), semantic.reality, evidence.reality) AS evidence_world_reality,
    COALESCE(json_extract(${inferredWorld}, '$.worldId'), semantic.world_id, evidence.world_id) AS evidence_world_id,
    COALESCE(json_extract(${inferredWorld}, '$.worldFrame'), semantic.world_frame, evidence.world_frame) AS evidence_world_frame
  FROM memory_state_evidence_observations observation
  JOIN memory_nodes evidence ON evidence.agent_id = observation.agent_id AND evidence.id = observation.memory_id
  LEFT JOIN memory_state_analysis_requests request
    ON request.agent_id = observation.agent_id AND request.id = COALESCE(
      NULLIF(json_extract(observation.payload_json, '$.analysisRequest.id'), ''),
      (SELECT CASE WHEN COUNT(DISTINCT json_extract(run.metadata_json, '$.stateAnalysisRequestId')) = 1
        THEN MIN(json_extract(run.metadata_json, '$.stateAnalysisRequestId')) END
       FROM memory_state_observation_runs link JOIN memory_state_analysis_runs run
         ON run.agent_id = link.agent_id AND run.id = link.analysis_run_id
       WHERE link.observation_id = observation.id
         AND COALESCE(json_extract(run.metadata_json, '$.stateAnalysisRequestId'), '') <> ''))
    AND request.state_family = observation.state_family AND request.subject_role = observation.subject_role
    AND request.subject_key = observation.subject_key AND request.canonical_key = observation.canonical_key
    AND EXISTS (SELECT 1 FROM memory_state_analysis_request_memories member
      WHERE member.agent_id = request.agent_id AND member.request_id = request.id AND member.memory_id = observation.memory_id)
  LEFT JOIN memory_nodes semantic
    ON semantic.agent_id = request.agent_id AND semantic.id = json_extract(request.metadata_json, '$.semanticMemoryId')
    AND state_analysis_semantic_matches(semantic.agent_id, semantic.status, semantic.metadata_json, request.agent_id, request.id)
  ${availableOnly ? "WHERE observation.lifecycle <> 'current' OR evidence.status <> 'deleted'" : ""}`;
}

function normalizeStateEvidenceObservation(row) {
  if (!row) return null;
  const { evidence_world_reality, evidence_world_id, evidence_world_frame, source_ids_json, analysis_run_ids_json,
    evidence_memory_status, evidence_memory_recorded_at, ...stored } = row;
  return {
    ...stored,
    world: { reality: evidence_world_reality, worldId: evidence_world_id, worldFrame: evidence_world_frame },
    sourceIds: parseJson(source_ids_json, []),
    analysisRunIds: parseJson(analysis_run_ids_json, []),
    supersedesObservationId: clean(row.supersedes_observation_id),
    confidence: Number(row.confidence),
    scope: parseJson(row.scope_json, {}),
    payload: parseJson(row.payload_json, {}),
  };
}

export function normalizeReportedStateProposal(row, observations = []) {
  if (!row) return null;
  return {
    ...row,
    previousMemoryId: clean(row.previous_memory_id),
    resultMemoryId: clean(row.result_memory_id),
    targetScopeKey: clean(row.target_scope_key) || ROOT_STATE_SCOPE_KEY,
    proposedScopeKey: clean(row.proposed_scope_key) || ROOT_STATE_SCOPE_KEY,
    draft: parseJson(row.draft_json, {}),
    metadata: parseJson(row.metadata_json, {}),
    selectedObservationId: observations.find((item) => item.evidence_role === "selected")
      ?.observation_id || "",
    consideredObservationIds: [...observations]
      .sort((left, right) => left.ordinal - right.ordinal)
      .map((item) => item.observation_id),
  };
}

export const stateMethods = {
  materializeStateAnalysisMemory(agentId, requestId) {
    const request = this.getStateAnalysisRequest(agentId, requestId);
    if (!request || request.status !== 'pending') throw new Error('State embedding requires a pending analysis request.');
    const decision = this.getIngestionDecisionByBatchCandidate(agentId, request.batch_id, request.candidate_index);
    if (!decision?.candidate?.content) return null;
    const id = stableId('state-analysis-memory', agentId, requestId);
    const existing = this.getMemory(id);
    if (existing) return existing;
    const candidate = decision.candidate;
    const extracted = stateExtractionFields(candidate, request.sourceIds);
    const evidence = this.getMemory(request.memoryIds[0]);
    const view = executionEventSourceView(this, agentId);
    if (view && request.memoryIds.some(memoryId => !view.allows(this.getMemory(memoryId)))) {
      throw Object.assign(new Error('State embedding awaits eligible evidence.'), { code: 'EVENT_SOURCE_TASK_DEFERRED' });
    }
    return this.transaction(() => {
      const memory = this.upsertMemory({
        id, agentId, kind: candidate.kind, layer: 'provisional', status: 'archived',
        title: storedPersonText(candidate.title, candidate.personSpans?.title),
        content: storedPersonText(candidate.content, candidate.personSpans?.content),
        subjectRole: request.subject_role, subjectKey: request.subject_key,
        canonicalKey: request.canonical_key, stateFamily: request.state_family,
        representationLayer: request.representation_layer, evidenceMode: request.evidence_mode,
        ...extractedMemoryWorld(candidate, evidence),
        eventDate: candidate.eventDate || null, eventStart: candidate.eventStart || null,
        eventEnd: candidate.eventEnd || null,
        knownAt: decision.known_at || evidence.known_at, recordedAt: request.created_at,
        importance: extracted.importance,
        metadata: { ...extracted.metadata, stateAnalysisDraft: true, stateAnalysisRequestId: request.id, stateTarget: request.targetSpec },
      });
      this.linkMemoryEntities({ memoryId: id, entityIds: request.metadata?.entityIds || [] });
      for (const sourceId of request.sourceIds) this.linkSource(id, sourceId, 'evidence', {
        authority: 'model_inference', provenance: 'state-analysis-semantic-memory-v1',
      });
      return memory;
    });
  },

  bindStateAnalysisTarget({ agentId, requestId, canonicalKey, metadata = {} }) {
    const request = this.getStateAnalysisRequest(agentId, requestId);
    const key = clean(canonicalKey).toLocaleLowerCase('en-US');
    if (!request || request.status !== 'pending' || !key) throw new Error('State target binding requires a pending request and key.');
    // input_hash continues to identify the immutable extraction input for retries.
    this.database.prepare(`UPDATE memory_state_analysis_requests
      SET canonical_key = ?, metadata_json = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'pending'`).run(key,
      canonicalJson({ ...request.metadata, originalCanonicalKey: request.metadata.originalCanonicalKey || request.canonical_key,
        ...metadata }, {}), nowIso(), agentId, requestId);
    return this.getStateAnalysisRequest(agentId, requestId);
  },

  recordStateAnalysisRequest({
    id = "",
    agentId,
    batchId,
    candidateIndex,
    stateFamily,
    subjectRole,
    subjectKey,
    canonicalKey,
    targetLabel,
    targetSpec = {},
    representationLayer,
    evidenceMode,
    memoryIds = [],
    sourceIds = [],
    status = "pending",
    metadata = {},
    createdAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedBatchId = clean(batchId);
    const normalizedCandidateIndex = Number(candidateIndex);
    const normalizedFamily = clean(stateFamily);
    const normalizedSubjectRole = clean(subjectRole);
    const normalizedSubjectKey = clean(subjectKey);
    const normalizedCanonicalKey = clean(canonicalKey).toLocaleLowerCase("en-US");
    const normalizedTargetLabel = clean(targetLabel);
    const normalizedTargetSpec = normalizeStateAnalysisTargetSpec(
      normalizedFamily,
      targetSpec,
      { allowEmpty: true },
    );
    const normalizedLayer = clean(representationLayer);
    const normalizedEvidenceMode = clean(evidenceMode);
    const normalizedStatus = clean(status);
    const normalizedMemoryIds = cleanStringList(memoryIds);
    const normalizedSourceIds = cleanStringList(sourceIds);
    const timestamp = clean(createdAt);
    if (!normalizedAgentId || !normalizedBatchId
      || !Number.isInteger(normalizedCandidateIndex) || normalizedCandidateIndex < 0
      || !MEMORY_STATE_FAMILIES.includes(normalizedFamily)
      || !["user", "agent", "shared", "other"].includes(normalizedSubjectRole)
      || !normalizedSubjectKey || !normalizedCanonicalKey || !normalizedTargetLabel
      || !["reported", "inferred"].includes(normalizedLayer)
      || !["explicit", "observed", "inferred"].includes(normalizedEvidenceMode)
      || !["pending", "blocked"].includes(normalizedStatus)
      || !normalizedMemoryIds.length || !normalizedSourceIds.length
      || !validTimestamp(timestamp)) {
      throw new Error("State analysis request is incomplete.");
    }
    if ((normalizedEvidenceMode === "explicit") !== (normalizedLayer === "reported")) {
      throw new Error("State analysis request representation layer does not match its evidence mode.");
    }
    for (const memoryId of normalizedMemoryIds) {
      const memory = this.getMemory(memoryId);
      if (!memory || memory.agent_id !== normalizedAgentId || memory.status === "deleted") {
        throw new Error("State analysis request memory must belong to the same Agent and be available.");
      }
    }
    const linkedSources = new Set(this.database.prepare(`
      SELECT DISTINCT source_id FROM memory_sources
      WHERE memory_id IN (${normalizedMemoryIds.map(() => "?").join(", ")})
    `).all(...normalizedMemoryIds).map((row) => row.source_id));
    if (normalizedSourceIds.some((sourceId) => !linkedSources.has(sourceId))) {
      throw new Error("State analysis request source must support one of its input memories.");
    }
    const inputHash = canonicalHash({
      agentId: normalizedAgentId,
      stateFamily: normalizedFamily,
      subjectRole: normalizedSubjectRole,
      subjectKey: normalizedSubjectKey,
      canonicalKey: normalizedCanonicalKey,
      targetLabel: normalizedTargetLabel,
      targetSpec: normalizedTargetSpec,
      representationLayer: normalizedLayer,
      evidenceMode: normalizedEvidenceMode,
      memoryIds: [...normalizedMemoryIds].sort(),
      sourceIds: [...normalizedSourceIds].sort(),
      ...(metadata.eventGoalEvidence && { eventGoalEvidence: metadata.eventGoalEvidence }),
    });
    const existingByInput = this.database.prepare(`
      SELECT id FROM memory_state_analysis_requests
      WHERE agent_id = ? AND input_hash = ?
    `).get(normalizedAgentId, inputHash);
    if (existingByInput) {
      return { ...this.getStateAnalysisRequest(normalizedAgentId, existingByInput.id), wasInserted: false };
    }
    const existingAtCandidate = this.database.prepare(`
      SELECT id, input_hash FROM memory_state_analysis_requests
      WHERE agent_id = ? AND batch_id = ? AND candidate_index = ?
    `).get(normalizedAgentId, normalizedBatchId, normalizedCandidateIndex);
    if (existingAtCandidate) {
      const existing = this.getStateAnalysisRequest(normalizedAgentId, existingAtCandidate.id);
      const sameRequest = existing
        && existing.state_family === normalizedFamily
        && existing.subject_role === normalizedSubjectRole
        && existing.subject_key === normalizedSubjectKey
        && existing.canonical_key === normalizedCanonicalKey
        && existing.target_label === normalizedTargetLabel
        && canonicalJson(existing.targetSpec, {}) === canonicalJson(normalizedTargetSpec, {})
        && existing.representation_layer === normalizedLayer
        && existing.evidence_mode === normalizedEvidenceMode
        && canonicalJson([...existing.memoryIds].sort(), [])
          === canonicalJson([...normalizedMemoryIds].sort(), [])
        && canonicalJson([...existing.sourceIds].sort(), [])
          === canonicalJson([...normalizedSourceIds].sort(), []);
      if (sameRequest) return { ...existing, wasInserted: false };
      throw new Error("State analysis request candidate already exists with different contents.");
    }
    const requestId = clean(id) || stableId(
      "state-request",
      normalizedAgentId,
      normalizedBatchId,
      normalizedCandidateIndex,
    );
    const owner = this.database.prepare(`
      SELECT agent_id FROM memory_state_analysis_requests WHERE id = ?
    `).get(requestId);
    if (owner && owner.agent_id !== normalizedAgentId) {
      throw new Error("State analysis request id already belongs to another Agent.");
    }
    return this.transaction(() => {
      this.database.prepare(`
        INSERT INTO memory_state_analysis_requests (
          id, agent_id, batch_id, candidate_index, state_family,
          subject_role, subject_key, canonical_key, target_label,
          target_spec_json,
          representation_layer, evidence_mode, status, input_hash,
          metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        requestId,
        normalizedAgentId,
        normalizedBatchId,
        normalizedCandidateIndex,
        normalizedFamily,
        normalizedSubjectRole,
        normalizedSubjectKey,
        normalizedCanonicalKey,
        normalizedTargetLabel,
        canonicalJson(normalizedTargetSpec, {}),
        normalizedLayer,
        normalizedEvidenceMode,
        normalizedStatus,
        inputHash,
        canonicalJson(metadata, {}),
        new Date(timestamp).toISOString(),
        new Date(timestamp).toISOString(),
      );
      const insertMemory = this.database.prepare(`
        INSERT INTO memory_state_analysis_request_memories (
          request_id, agent_id, memory_id, ordinal
        ) VALUES (?, ?, ?, ?)
      `);
      normalizedMemoryIds.forEach((memoryId, ordinal) => {
        insertMemory.run(requestId, normalizedAgentId, memoryId, ordinal);
      });
      const insertSource = this.database.prepare(`
        INSERT INTO memory_state_analysis_request_sources (
          request_id, agent_id, source_id, ordinal
        ) VALUES (?, ?, ?, ?)
      `);
      normalizedSourceIds.forEach((sourceId, ordinal) => {
        insertSource.run(requestId, normalizedAgentId, sourceId, ordinal);
      });
      return { ...this.getStateAnalysisRequest(normalizedAgentId, requestId), wasInserted: true };
    });
  },

  getStateAnalysisRequestSemanticMemory(agentId, requestId) {
    return normalizeNode(this.database.prepare(`SELECT semantic.* FROM memory_state_analysis_requests request
      JOIN memory_nodes semantic ON semantic.agent_id = request.agent_id
        AND semantic.id = json_extract(request.metadata_json, '$.semanticMemoryId')
      WHERE request.agent_id = ? AND request.id = ?
        AND state_analysis_semantic_matches(semantic.agent_id, semantic.status, semantic.metadata_json, request.agent_id, request.id)
    `).get(clean(agentId), clean(requestId)));
  },

  getStateAnalysisRequest(agentId, requestId) {
    const normalizedAgentId = clean(agentId);
    const normalizedRequestId = clean(requestId);
    const row = this.database.prepare(`
      SELECT * FROM memory_state_analysis_requests WHERE agent_id = ? AND id = ?
    `).get(normalizedAgentId, normalizedRequestId);
    if (!row) return null;
    const memoryIds = this.database.prepare(`
      SELECT memory_id FROM memory_state_analysis_request_memories
      WHERE agent_id = ? AND request_id = ? ORDER BY ordinal ASC
    `).all(normalizedAgentId, normalizedRequestId).map((item) => item.memory_id);
    const sourceIds = this.database.prepare(`
      SELECT source_id FROM memory_state_analysis_request_sources
      WHERE agent_id = ? AND request_id = ? ORDER BY ordinal ASC
    `).all(normalizedAgentId, normalizedRequestId).map((item) => item.source_id);
    return normalizeStateAnalysisRequest(row, memoryIds, sourceIds);
  },

  listStateAnalysisRequests(agentId, {
    statuses = [],
    stateFamily = "",
    stateFamilies = [],
    representationLayer = "",
    evidenceMode = "",
    batchId = "",
    limit = 100,
    after,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listStateAnalysisRequests requires agentId.");
    const normalizedStatuses = cleanStringList(Array.isArray(statuses) ? statuses : [statuses]);
    if (normalizedStatuses.some((item) => (
      !["pending", "completed", "blocked", "failed", "cancelled"].includes(item)
    ))) throw new Error("Unknown state analysis request status.");
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    const normalizedFamilies = cleanStringList(
      Array.isArray(stateFamilies) ? stateFamilies : [stateFamilies],
    );
    if (clean(stateFamily) && normalizedFamilies.length) {
      throw new Error("Filter state analysis requests by stateFamily or stateFamilies, not both.");
    }
    if (normalizedFamilies.some((item) => !MEMORY_STATE_FAMILIES.includes(item))) {
      throw new Error("Unknown state analysis request family.");
    }
    if (clean(stateFamily)) {
      if (!MEMORY_STATE_FAMILIES.includes(clean(stateFamily))) {
        throw new Error("Unknown state analysis request family.");
      }
      clauses.push("state_family = ?");
      parameters.push(clean(stateFamily));
    } else if (normalizedFamilies.length) {
      clauses.push(`state_family IN (${normalizedFamilies.map(() => "?").join(", ")})`);
      parameters.push(...normalizedFamilies);
    }
    if (clean(representationLayer)) {
      if (!STATE_REPRESENTATION_LAYERS.includes(clean(representationLayer))) {
        throw new Error("Unknown state analysis request representation layer.");
      }
      clauses.push("representation_layer = ?");
      parameters.push(clean(representationLayer));
    }
    if (clean(evidenceMode)) {
      if (!["explicit", "observed", "inferred"].includes(clean(evidenceMode))) {
        throw new Error("Unknown state analysis request evidence mode.");
      }
      clauses.push("evidence_mode = ?");
      parameters.push(clean(evidenceMode));
    }
    if (clean(batchId)) {
      clauses.push("batch_id = ?");
      parameters.push(clean(batchId));
    }
    if (normalizedStatuses.length) {
      clauses.push(`status IN (${normalizedStatuses.map(() => "?").join(", ")})`);
      parameters.push(...normalizedStatuses);
    }
    if (after) {
      clauses.push("(created_at, candidate_index, id) > (?, ?, ?)");
      parameters.push(after.created_at, after.candidate_index, after.id);
    }
    assertEventSourceExecutionCurrent(normalizedAgentId);
    if (!this.database.prepare(`SELECT 1 FROM memory_state_analysis_requests
      WHERE ${clauses.join(" AND ")} LIMIT 1`).get(...parameters)) return [];
    const sourceView = executionEventSourceView(this, normalizedAgentId);
    if (sourceView) {
      clauses.push(`EXISTS (SELECT 1 FROM memory_state_analysis_request_memories AS link
        WHERE link.request_id = memory_state_analysis_requests.id)
        AND NOT EXISTS (SELECT 1 FROM memory_state_analysis_request_memories AS link
          WHERE link.request_id = memory_state_analysis_requests.id
            AND link.memory_id NOT IN (SELECT value FROM json_each(?)))
        AND NOT EXISTS (SELECT 1 FROM memory_state_analysis_request_sources AS link
          WHERE link.request_id = memory_state_analysis_requests.id
            AND link.source_id NOT IN (SELECT value FROM json_each(?)))
        AND COALESCE(json_extract(metadata_json,'$.eventGoalEvidence.targetMemoryId') IN (SELECT value FROM json_each(?)), 1)`);
      parameters.push(JSON.stringify([...sourceView.memoryIds]), JSON.stringify([...sourceView.sourceIds]), JSON.stringify([...sourceView.memoryIds]));
      clauses.push(`NOT EXISTS (SELECT 1 FROM memory_nodes current
        WHERE current.agent_id=memory_state_analysis_requests.agent_id
          AND current.subject_role=memory_state_analysis_requests.subject_role
          AND current.subject_key=memory_state_analysis_requests.subject_key
          AND current.canonical_key=memory_state_analysis_requests.canonical_key
          AND current.state_family=memory_state_analysis_requests.state_family
          AND current.representation_layer=memory_state_analysis_requests.representation_layer
          AND current.state_scope_key=? AND current.status='active'
          AND current.id NOT IN (SELECT value FROM json_each(?)))`);
      parameters.push(ROOT_STATE_SCOPE_KEY, JSON.stringify([...sourceView.memoryIds]));
    }
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    const rows = this.database.prepare(`
      SELECT id FROM memory_state_analysis_requests
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at ASC, candidate_index ASC, id ASC LIMIT ?
    `).all(...parameters, maximum);
    return rows.map((row) => this.getStateAnalysisRequest(normalizedAgentId, row.id));
  },

  claimStateAnalysisRequest({ agentId, requestId, workerId = randomUUID(), leaseSeconds = 900, now = nowIso() } = {}) {
    return this.claimStateAnalysisRequests({ agentId, requestIds: [requestId], workerId, leaseSeconds, now })?.[0] || null;
  },

  claimStateAnalysisRequests({ agentId, requestIds, workerId = randomUUID(), leaseSeconds = 900, now = nowIso() } = {}) {
    const claimedAt = new Date(now);
    if (!clean(agentId) || !Array.isArray(requestIds) || !requestIds.length
      || requestIds.some(id => !clean(id)) || new Set(requestIds).size !== requestIds.length
      || !clean(workerId) || !Number.isFinite(claimedAt.getTime())
      || !Number.isFinite(leaseSeconds) || leaseSeconds <= 0) throw new Error('State analysis claim requires an Agent, request, worker and valid lease.');
    return this.transaction(() => {
      const requests = requestIds.map(id => this.getStateAnalysisRequest(agentId, id));
      if (requests.some(request => !request || request.status !== 'pending')) return null;
      const sourceView = executionEventSourceView(this, agentId);
      if (sourceView && requests.some(request => request.memoryIds.some(id => !sourceView.memoryIds.has(id))
        || request.metadata.eventGoalEvidence && !sourceView.memoryIds.has(request.metadata.eventGoalEvidence.targetMemoryId))) return null;
      // State identity matching depends on earlier requests becoming visible.
      // One worker owns the whole ready group; other workers retain Agent order.
      if (this.database.prepare(`SELECT 1 FROM memory_state_analysis_requests WHERE agent_id = ?
        AND status = 'pending' AND lease_owner <> '' AND lease_expires_at > ? LIMIT 1`).get(agentId, claimedAt.toISOString())) return null;
      this.database.prepare(`UPDATE memory_state_analysis_requests SET lease_owner = '', lease_expires_at = NULL
        WHERE agent_id = ? AND lease_owner <> '' AND (status <> 'pending' OR lease_expires_at IS NULL OR lease_expires_at <= ?)`)
        .run(agentId, claimedAt.toISOString());
      const expires = new Date(claimedAt.getTime() + leaseSeconds * 1000).toISOString();
      const claim = this.database.prepare(`UPDATE memory_state_analysis_requests SET lease_owner = ?, lease_expires_at = ?
        WHERE agent_id = ? AND id = ? AND status = 'pending'`);
      for (const requestId of requestIds) claim.run(workerId, expires, agentId, requestId);
      return requestIds.map(id => this.getStateAnalysisRequest(agentId, id));
    });
  },

  saveStateAnalysisFirstStage({ agentId, requestId, workerId, checkpoint }) {
    this.assertStateAnalysisRequestLease({ agentId, requestId, workerId });
    const request = this.getStateAnalysisRequest(agentId, requestId);
    if (request.status !== 'pending' || checkpoint?.version !== 1 || !clean(checkpoint.contractHash)) {
      throw new Error('A first-stage checkpoint requires a pending, owned analysis and a versioned contract.');
    }
    this.database.prepare('UPDATE memory_state_analysis_requests SET metadata_json = ?, updated_at = ? WHERE agent_id = ? AND id = ?')
      .run(canonicalJson({ ...request.metadata, firstStage: checkpoint }, {}), nowIso(), agentId, requestId);
  },

  assertStateAnalysisRequestLease({ agentId, requestId, workerId }) {
    const request = this.database.prepare(`SELECT status, lease_owner FROM memory_state_analysis_requests
      WHERE agent_id = ? AND id = ?`).get(agentId, requestId);
    const owns = request && request.status !== 'cancelled' && (request.lease_owner === workerId
      || (request.lease_owner === '' && this.resolvedStateAnalysisLeaseOwner(agentId, requestId) === workerId));
    if (!owns) throw Object.assign(
      new Error('State analysis request is no longer owned by this execution.'), { code: 'STATE_ANALYSIS_LEASE_LOST' });
  },

  releaseStateAnalysisRequest({ agentId, requestId, workerId }) {
    return this.runUnfencedLeaseCleanup(database =>
      database.prepare(`UPDATE memory_state_analysis_requests SET lease_owner = '', lease_expires_at = NULL
        WHERE agent_id = ? AND id = ? AND lease_owner = ?`).run(agentId, requestId, workerId).changes);
  },

  recoverStateAnalysisRequests(agentId, { force = false, recoveredAt = nowIso() } = {}) {
    if (!clean(agentId) || !validTimestamp(recoveredAt)) throw new Error('State analysis recovery requires an Agent and valid time.');
    const recovered = this.database.prepare(`UPDATE memory_state_analysis_requests SET lease_owner = '', lease_expires_at = NULL
      WHERE agent_id = ? AND lease_owner <> '' AND (? = 1 OR status <> 'pending' OR lease_expires_at IS NULL OR lease_expires_at <= ?)`)
      .run(agentId, Number(Boolean(force)), new Date(recoveredAt).toISOString()).changes;
    return { recovered };
  },

  recordStateAnalysisRequestFailure({
    agentId,
    requestId,
    errorMessage,
    errorDetails = {},
    maxAttempts = 3,
    failedAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedRequestId = clean(requestId);
    const timestamp = clean(failedAt);
    const maximum = Math.min(20, Math.max(1, Math.trunc(Number(maxAttempts) || 3)));
    if (!normalizedAgentId || !normalizedRequestId || !validTimestamp(timestamp)) {
      throw new Error("Recording a state analysis failure requires Agent, request, and valid time.");
    }
    const current = this.getStateAnalysisRequest(normalizedAgentId, normalizedRequestId);
    if (!current) throw new Error("State analysis request was not found.");
    if (current.status !== "pending") {
      throw new Error("Only a pending state analysis request can record a processing failure.");
    }
    const previousHistory = Array.isArray(current.metadata?.failureHistory)
      ? current.metadata.failureHistory
      : [];
    const previousAttempts = Math.max(
      Number(current.metadata?.attemptCount) || 0,
      previousHistory.length,
    );
    const attemptCount = previousAttempts + 1;
    const failedIso = new Date(timestamp).toISOString();
    const details = errorDetails && typeof errorDetails === "object" && !Array.isArray(errorDetails)
      ? errorDetails
      : {};
    const failure = {
      attempt: attemptCount,
      failedAt: failedIso,
      error: clean(errorMessage) || "state-analysis-request-failed",
      details,
    };
    const metadata = {
      ...current.metadata,
      attemptCount,
      maxAttempts: maximum,
      failureHistory: [...previousHistory, failure],
      lastFailure: failure,
    };
    this.database.prepare(`
      UPDATE memory_state_analysis_requests
      SET error_message = ?, metadata_json = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'pending'
    `).run(
      failure.error,
      canonicalJson(metadata, {}),
      failedIso,
      normalizedAgentId,
      normalizedRequestId,
    );
    return {
      request: this.getStateAnalysisRequest(normalizedAgentId, normalizedRequestId),
      attemptCount,
      maxAttempts: maximum,
      exhausted: attemptCount >= maximum,
      failure,
    };
  },

  resolveStateAnalysisRequest({
    agentId,
    requestId,
    status,
    analysisBatchId = "",
    errorMessage = "",
    metadata = {},
    resolvedAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedRequestId = clean(requestId);
    const normalizedStatus = clean(status);
    const timestamp = clean(resolvedAt);
    if (!normalizedAgentId || !normalizedRequestId
      || !["completed", "blocked", "failed", "cancelled"].includes(normalizedStatus)
      || !validTimestamp(timestamp)) {
      throw new Error("Resolving a state analysis request requires a final status and valid time.");
    }
    const current = this.getStateAnalysisRequest(normalizedAgentId, normalizedRequestId);
    if (!current) throw new Error("State analysis request was not found.");
    if (current.status !== "pending") {
      const same = current.status === normalizedStatus
        && current.analysis_batch_id === clean(analysisBatchId)
        && current.error_message === clean(errorMessage);
      if (same) return { ...current, wasUpdated: false };
      throw new Error("State analysis request is already resolved.");
    }
    const completedMetadata = { ...current.metadata, ...metadata };
    delete completedMetadata.firstStage;
    delete completedMetadata.stateIdentityInputHash;
    this.database.prepare(`
      UPDATE memory_state_analysis_requests
      SET status = ?, analysis_batch_id = ?, error_message = ?, metadata_json = ?,
          lease_owner = '', lease_expires_at = NULL, updated_at = ?
      WHERE agent_id = ? AND id = ? AND status = 'pending'
    `).run(
      normalizedStatus,
      clean(analysisBatchId),
      clean(errorMessage),
      canonicalJson(completedMetadata, {}),
      new Date(timestamp).toISOString(),
      normalizedAgentId,
      normalizedRequestId,
    );
    if (normalizedStatus !== "cancelled" && current.lease_owner) {
      this.recordResolvedStateAnalysisLease(normalizedAgentId, normalizedRequestId, current.lease_owner);
    }
    return { ...this.getStateAnalysisRequest(normalizedAgentId, normalizedRequestId), wasUpdated: true };
  },

  recordStateAnalysisRun({
    id = randomUUID(),
    agentId,
    batchId = "",
    stateFamily,
    analyzerRole,
    subjectRole,
    subjectKey,
    canonicalKey,
    provider = "",
    model = "",
    promptVersion,
    schemaVersion,
    inputHash,
    status,
    memoryIds = [],
    sourceIds = [],
    output = {},
    rejected = [],
    usage = {},
    costAmount = 0,
    costCurrency = "",
    requestId = "",
    durationMs = 0,
    errorMessage = "",
    metadata = {},
    sourceMaterial = null,
    createdAt = nowIso(),
  } = {}) {
    const runId = clean(id);
    const normalizedAgentId = clean(agentId);
    const normalizedFamily = clean(stateFamily);
    const normalizedRole = clean(analyzerRole);
    const normalizedSubjectRole = clean(subjectRole);
    const normalizedSubjectKey = clean(subjectKey);
    const normalizedCanonicalKey = clean(canonicalKey).toLocaleLowerCase("en-US");
    const normalizedPromptVersion = clean(promptVersion);
    const normalizedSchemaVersion = clean(schemaVersion);
    const normalizedInputHash = clean(inputHash);
    const normalizedStatus = clean(status);
    const normalizedMemoryIds = cleanStringList(memoryIds);
    const normalizedSourceIds = cleanStringList(sourceIds);
    const normalizedDurationMs = Math.trunc(Number(durationMs));
    const normalizedCostAmount = Number(costAmount);
    const timestamp = clean(createdAt);
    if (
      !runId || !normalizedAgentId || !MEMORY_STATE_FAMILIES.includes(normalizedFamily) || !normalizedRole
      || !["user", "agent", "shared", "other"].includes(normalizedSubjectRole)
      || !normalizedSubjectKey || !normalizedCanonicalKey
      || !normalizedPromptVersion || !normalizedSchemaVersion || !normalizedInputHash
      || !["completed", "abstained", "rejected", "failed"].includes(normalizedStatus)
      || !normalizedMemoryIds.length || !normalizedSourceIds.length
      || !Number.isFinite(normalizedDurationMs) || normalizedDurationMs < 0
      || !Number.isFinite(normalizedCostAmount) || normalizedCostAmount < 0
      || !validTimestamp(timestamp)
    ) {
      throw new Error("State analysis run record is incomplete.");
    }
    for (const memoryId of normalizedMemoryIds) {
      const memory = this.getMemory(memoryId);
      if (!memory || memory.agent_id !== normalizedAgentId || memory.status === "deleted") {
        throw new Error("State analysis run memory must belong to the same Agent and be available.");
      }
    }
    const linkedSources = new Set(this.database.prepare(`
      SELECT DISTINCT source_id FROM memory_sources
      WHERE memory_id IN (${normalizedMemoryIds.map(() => "?").join(", ")})
    `).all(...normalizedMemoryIds).map((row) => row.source_id));
    if (normalizedSourceIds.some((sourceId) => !linkedSources.has(sourceId))) {
      throw new Error("State analysis run source must support one of its input memories.");
    }
    const owner = this.database.prepare(`
      SELECT agent_id FROM memory_state_analysis_runs WHERE id = ?
    `).get(runId);
    if (owner && owner.agent_id !== normalizedAgentId) {
      throw new Error("State analysis run id already belongs to another Agent.");
    }
    const existing = this.getStateAnalysisRun(normalizedAgentId, runId);
    if (existing) {
      const same = existing.state_family === normalizedFamily
        && existing.analyzer_role === normalizedRole
        && existing.subject_role === normalizedSubjectRole
        && existing.subject_key === normalizedSubjectKey
        && existing.canonical_key === normalizedCanonicalKey
        && existing.prompt_version === normalizedPromptVersion
        && existing.schema_version === normalizedSchemaVersion
        && existing.input_hash === normalizedInputHash
        && existing.status === normalizedStatus
        && canonicalJson(existing.memoryIds, []) === canonicalJson(normalizedMemoryIds, [])
        && canonicalJson(existing.sourceIds, []) === canonicalJson(normalizedSourceIds, [])
        && canonicalJson(existing.output, {}) === canonicalJson(output, {})
        && canonicalJson(existing.rejected, []) === canonicalJson(rejected, []);
      if (!same) throw new Error("State analysis run id already exists with different contents.");
      return { ...existing, wasInserted: false };
    }
    return this.transaction(() => {
      this.database.prepare(`
        INSERT INTO memory_state_analysis_runs (
          id, agent_id, batch_id, state_family, analyzer_role,
          subject_role, subject_key, canonical_key, provider, model,
          prompt_version, schema_version, input_hash, status, output_json,
          rejected_json, usage_json, cost_amount, cost_currency, request_id,
          duration_ms, error_message, metadata_json, created_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
      `).run(
        runId,
        normalizedAgentId,
        clean(batchId),
        normalizedFamily,
        normalizedRole,
        normalizedSubjectRole,
        normalizedSubjectKey,
        normalizedCanonicalKey,
        clean(provider),
        clean(model),
        normalizedPromptVersion,
        normalizedSchemaVersion,
        normalizedInputHash,
        normalizedStatus,
        canonicalJson(output, {}),
        canonicalJson(rejected, []),
        canonicalJson(usage, {}),
        normalizedCostAmount,
        clean(costCurrency),
        clean(requestId),
        normalizedDurationMs,
        clean(errorMessage),
        canonicalJson({ ...metadata, ...(sourceMaterial ? { eventSourceMaterial: sourceMaterial } : {}) }, {}),
        new Date(timestamp).toISOString(),
      );
      const insertMemory = this.database.prepare(`
        INSERT INTO memory_state_analysis_run_memories (
          analysis_run_id, agent_id, memory_id, ordinal
        ) VALUES (?, ?, ?, ?)
      `);
      normalizedMemoryIds.forEach((memoryId, index) => {
        insertMemory.run(runId, normalizedAgentId, memoryId, index);
      });
      const insertSource = this.database.prepare(`
        INSERT INTO memory_state_analysis_run_sources (
          analysis_run_id, agent_id, source_id, ordinal
        ) VALUES (?, ?, ?, ?)
      `);
      normalizedSourceIds.forEach((sourceId, index) => {
        insertSource.run(runId, normalizedAgentId, sourceId, index);
      });
      return { ...this.getStateAnalysisRun(normalizedAgentId, runId), wasInserted: true };
    });
  },

  getStateAnalysisRun(agentId, analysisRunId) {
    const normalizedAgentId = clean(agentId);
    const normalizedRunId = clean(analysisRunId);
    const row = this.database.prepare(`
      SELECT * FROM memory_state_analysis_runs WHERE agent_id = ? AND id = ?
    `).get(normalizedAgentId, normalizedRunId);
    if (!row) return null;
    const memoryIds = this.database.prepare(`
      SELECT memory_id FROM memory_state_analysis_run_memories
      WHERE agent_id = ? AND analysis_run_id = ? ORDER BY ordinal ASC
    `).all(normalizedAgentId, normalizedRunId).map((item) => item.memory_id);
    const sourceIds = this.database.prepare(`
      SELECT source_id FROM memory_state_analysis_run_sources
      WHERE agent_id = ? AND analysis_run_id = ? ORDER BY ordinal ASC
    `).all(normalizedAgentId, normalizedRunId).map((item) => item.source_id);
    return normalizeStateAnalysisRun(row, memoryIds, sourceIds);
  },

  getInferredPreferenceTargets({ agentId, memoryIds = [], sourceIds = [], includeReported = false }) {
    if (!memoryIds.length && !sourceIds.length) return [];
    return this.database.prepare(`SELECT DISTINCT observation.subject_role AS subjectRole,
      observation.subject_key AS subjectKey, observation.canonical_key AS canonicalKey
      FROM memory_state_evidence_observations observation
      WHERE observation.agent_id=? AND observation.state_family='preference'
        AND (json_extract(observation.scope_json, '$.currentRepresentationLayer')='inferred'
          OR (? AND json_extract(observation.scope_json, '$.currentRepresentationLayer')='reported'))
        AND (observation.memory_id IN (SELECT value FROM json_each(?))
          OR EXISTS (SELECT 1 FROM memory_state_observation_sources source
            WHERE source.observation_id=observation.id AND source.agent_id=observation.agent_id
              AND source.source_id IN (SELECT value FROM json_each(?))))`)
      .all(agentId, Number(includeReported), JSON.stringify(memoryIds), JSON.stringify(sourceIds));
  },

  normalizePreferenceAnalysisSources(agentId) {
    const observations = this.database.prepare(`SELECT id FROM memory_state_evidence_observations
      WHERE agent_id=? AND state_family='preference' AND lifecycle='current'
        AND json_extract(scope_json, '$.currentRepresentationLayer')='inferred'
        AND json_type(scope_json, '$.world') IS NULL`).all(agentId);
    for (const { id } of observations) {
      const observation = this.getStateEvidenceObservation(agentId, id);
      this.database.prepare(`UPDATE memory_state_evidence_observations
        SET scope_json=json_set(scope_json, '$.world', json(?)) WHERE agent_id=? AND id=?`)
        .run(JSON.stringify(observation.world), agentId, id);
    }
    const rows = this.database.prepare(`SELECT id, metadata_json FROM memory_state_analysis_runs
      WHERE agent_id=? AND state_family='preference'
        AND analyzer_role IN ('object-grounding','explicit-expression','behavior-conditions','sharing-affect','time-scope')`).all(agentId);
    for (const row of rows) {
      const metadata = parseJson(row.metadata_json, {});
      const material = metadata.eventSourceMaterial;
      if (!material) continue;
      const run = this.getStateAnalysisRun(agentId, row.id);
      if (canonicalJson([...run.memoryIds].sort(), []) === canonicalJson([...(material.memoryIds || [])].sort(), [])
        && canonicalJson([...run.sourceIds].sort(), []) === canonicalJson([...(material.sourceIds || [])].sort(), [])) continue;
      const sources = run.sourceIds.map(id => this.getSource(id));
      const inputIds = [...new Set(sources.flatMap(source => source?.metadata?.inputEventIds || []))].sort();
      const events = sources.flatMap(source => {
        const sourceMetadata = source?.metadata || {};
        const direct = sourceMetadata.eventMetadata?.eventSource || sourceMetadata.eventSource;
        if (direct) return [direct];
        return (sourceMetadata.inputEventIds || []).map(id => this.getInputEvent(agentId, id)?.metadata?.eventSource).filter(Boolean);
      });
      if (!events.length) continue;
      const eventKeys = new Set(events.map(event => `${event.owner}:${event.eventId}`));
      const ownMaterial = { ...material, memoryIds: [...run.memoryIds].sort(), sourceIds: [...run.sourceIds].sort(),
        inputEventIds: inputIds, eventSources: (material.eventSources || []).filter(event => eventKeys.has(`${event.owner}:${event.eventId}`)) };
      if (canonicalJson(ownMaterial, {}) === canonicalJson(material, {})) continue;
      this.database.prepare('UPDATE memory_state_analysis_runs SET metadata_json=? WHERE agent_id=? AND id=?')
        .run(canonicalJson({ ...metadata, eventSourceMaterial: ownMaterial }, {}), agentId, row.id);
    }
  },

  listStateAnalysisRuns(agentId, {
    stateFamily = "",
    analyzerRole = "",
    canonicalKey = "",
    batchId = "",
    analysisRequestId = "",
    statuses = [],
    limit = 100,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listStateAnalysisRuns requires agentId.");
    const normalizedStatuses = cleanStringList(Array.isArray(statuses) ? statuses : [statuses]);
    if (normalizedStatuses.some((item) => !["completed", "abstained", "rejected", "failed"].includes(item))) {
      throw new Error("Unknown state analysis run status.");
    }
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    const filters = [
      ["state_family", clean(stateFamily)],
      ["analyzer_role", clean(analyzerRole)],
      ["canonical_key", clean(canonicalKey).toLocaleLowerCase("en-US")],
      ["batch_id", clean(batchId)],
      ["json_extract(metadata_json, '$.stateAnalysisRequestId')", clean(analysisRequestId)],
    ];
    for (const [column, value] of filters) {
      if (!value) continue;
      clauses.push(`${column} = ?`);
      parameters.push(value);
    }
    if (normalizedStatuses.length) {
      clauses.push(`status IN (${normalizedStatuses.map(() => "?").join(", ")})`);
      parameters.push(...normalizedStatuses);
    }
    const rows = this.database.prepare(`
      SELECT id FROM memory_state_analysis_runs
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(...parameters, Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100))));
    return rows.map((row) => this.getStateAnalysisRun(normalizedAgentId, row.id));
  },

  recordStateEvidenceObservation({
    id = randomUUID(),
    agentId,
    batchId = "",
    stateFamily,
    subjectRole,
    subjectKey,
    canonicalKey,
    memoryId,
    evidenceGroupId,
    contextId = "",
    signal,
    claimedDirection,
    effectiveDirection,
    qualification,
    confidence = 0.5,
    origin = "llm",
    scope = {},
    payloadSchemaVersion,
    payload = {},
    excludedReason = "",
    sourceIds = [],
    analysisRunIds = [],
    observedAt = "",
    createdAt = nowIso(),
  } = {}) {
    const observationId = clean(id);
    const normalizedAgentId = clean(agentId);
    const normalizedFamily = clean(stateFamily);
    const normalizedSubjectRole = clean(subjectRole);
    const normalizedSubjectKey = clean(subjectKey);
    const normalizedCanonicalKey = clean(canonicalKey).toLocaleLowerCase("en-US");
    const normalizedMemoryId = clean(memoryId);
    const normalizedGroupId = clean(evidenceGroupId);
    const normalizedSignal = clean(signal);
    const normalizedClaimedDirection = clean(claimedDirection);
    const normalizedEffectiveDirection = clean(effectiveDirection);
    const normalizedQualification = clean(qualification);
    const normalizedOrigin = clean(origin);
    const normalizedPayloadSchemaVersion = clean(payloadSchemaVersion);
    const normalizedExcludedReason = clean(excludedReason);
    const normalizedSourceIds = cleanStringList(sourceIds).sort();
    const normalizedRunIds = cleanStringList(analysisRunIds).sort();
    const timestamp = clean(createdAt);
    const memory = this.getMemory(normalizedMemoryId);
    const normalizedObservedAt = clean(observedAt)
      || memory?.known_at || memory?.event_start || memory?.recorded_at || "";
    const storedObservedAt = normalizeStateCalendarValue(normalizedObservedAt);
    if (
      !observationId || !normalizedAgentId || !MEMORY_STATE_FAMILIES.includes(normalizedFamily)
      || !["user", "agent", "shared", "other"].includes(normalizedSubjectRole)
      || !normalizedSubjectKey || !normalizedCanonicalKey || !normalizedMemoryId
      || !normalizedGroupId || !normalizedSignal
      || !["support", "opposition", "neutral"].includes(normalizedClaimedDirection)
      || !["support", "opposition", "neutral"].includes(normalizedEffectiveDirection)
      || !["qualified", "excluded", "unresolved"].includes(normalizedQualification)
      || !["llm", "deterministic", "manual", "imported"].includes(normalizedOrigin)
      || !normalizedPayloadSchemaVersion || !normalizedSourceIds.length
      || !storedObservedAt || !validTimestamp(timestamp)
    ) {
      throw new Error("State evidence observation record is incomplete.");
    }
    if (normalizedQualification !== "qualified" && normalizedEffectiveDirection !== "neutral") {
      throw new Error("Excluded or unresolved state evidence cannot affect a state direction.");
    }
    if (normalizedQualification === "excluded" && !normalizedExcludedReason) {
      throw new Error("Excluded state evidence requires a reason.");
    }
    if (normalizedQualification === "qualified" && normalizedExcludedReason) {
      throw new Error("Qualified state evidence cannot carry an exclusion reason.");
    }
    if (normalizedOrigin === "llm" && !normalizedRunIds.length) {
      throw new Error("LLM state evidence requires at least one analysis run.");
    }
    if (!memory || memory.agent_id !== normalizedAgentId || memory.status === "deleted") {
      throw new Error("State evidence memory must belong to the same Agent and be available.");
    }
    const memoryDetail = this.getMemoryDetail(normalizedAgentId, normalizedMemoryId);
    const targetIsPrimarySubject = memory.subject_role === normalizedSubjectRole
      && memory.subject_key === normalizedSubjectKey;
    const targetHasStructuredRole = memoryDetail?.roles.some((role) => (
      role.actor_role === normalizedSubjectRole && role.actor_key === normalizedSubjectKey
    ));
    const linkedSourceIds = new Set(memoryDetail?.sources.map((item) => item.id) || []);
    if (normalizedSourceIds.some((sourceId) => !linkedSourceIds.has(sourceId))) {
      throw new Error("State evidence source must already support its evidence memory.");
    }
    const requestIds = new Set();
    for (const runId of normalizedRunIds) {
      const run = this.getStateAnalysisRun(normalizedAgentId, runId);
      if (!run || run.state_family !== normalizedFamily
        || run.subject_role !== normalizedSubjectRole
        || run.subject_key !== normalizedSubjectKey
        || run.canonical_key !== normalizedCanonicalKey
        || run.status !== "completed"
        || !run.memoryIds.includes(normalizedMemoryId)
        || normalizedSourceIds.some((sourceId) => !run.sourceIds.includes(sourceId))) {
        throw new Error("State evidence analysis run does not cover the same target and sources.");
      }
      requestIds.add(clean(run.metadata?.stateAnalysisRequestId));
    }
    if (!targetIsPrimarySubject && !targetHasStructuredRole) {
      // Raw speech retains its real speaker. A pending state task can bind
      // that speech to a different analysis target without changing the archive.
      const request = memory.kind === 'utterance'
        && memory.status === 'active' && requestIds.size === 1 && !requestIds.has('')
        ? this.getStateAnalysisRequest(normalizedAgentId, [...requestIds][0]) : null;
      const verbatimIds = new Set(memoryDetail.sources.filter(source => source.relation === 'verbatim').map(source => source.id));
      if (!request || request.status !== 'pending' || request.state_family !== normalizedFamily
        || request.subject_role !== normalizedSubjectRole || request.subject_key !== normalizedSubjectKey
        || request.canonical_key !== normalizedCanonicalKey || !request.memoryIds.includes(normalizedMemoryId)
        || normalizedSourceIds.some(sourceId => !request.sourceIds.includes(sourceId) || !verbatimIds.has(sourceId))) {
        throw new Error("State evidence memory does not identify the evaluated subject.");
      }
    }
    const normalizedConfidence = unitInterval(confidence, "state evidence confidence");
    let evidenceScope = scope;
    if (normalizedFamily === 'preference' && scope.currentRepresentationLayer === 'inferred') {
      const requestId = requestIds.size === 1 ? [...requestIds][0] : '';
      const semantic = requestId ? this.getStateAnalysisRequestSemanticMemory(normalizedAgentId, requestId) : null;
      const { world: _world, ...claimScope } = scope;
      evidenceScope = claimScope;
      scope = { ...claimScope, world: memoryWorldScope(semantic || memory) };
    }
    // World ownership is derived from the validated request. Persist it so
    // retiring the request's comparison material cannot reassign old evidence.
    let observationPayload = payload;
    if (['identity', 'relationship'].includes(normalizedFamily) && this.personStorageEnabled()) {
      const sources = new Map(memoryDetail.sources.map(source => [source.id, source]));
      observationPayload = { ...payload, personSourceVersions: normalizedSourceIds.map(sourceId => ({
        sourceId, version: personFactSourceVersion(sources.get(sourceId)),
      })) };
    }
    const hash = createHash("sha256").update(canonicalJson({
      agentId: normalizedAgentId,
      stateFamily: normalizedFamily,
      subjectRole: normalizedSubjectRole,
      subjectKey: normalizedSubjectKey,
      canonicalKey: normalizedCanonicalKey,
      memoryId: normalizedMemoryId,
      evidenceGroupId: normalizedGroupId,
      contextId: clean(contextId),
      signal: normalizedSignal,
      claimedDirection: normalizedClaimedDirection,
      effectiveDirection: normalizedEffectiveDirection,
      qualification: normalizedQualification,
      confidence: normalizedConfidence,
      origin: normalizedOrigin,
      scope: evidenceScope,
      payloadSchemaVersion: normalizedPayloadSchemaVersion,
      payload: observationPayload,
      excludedReason: normalizedExcludedReason,
      sourceIds: normalizedSourceIds,
      observedAt: storedObservedAt,
    }, {})).digest("hex");
    const owner = this.database.prepare(`
      SELECT agent_id FROM memory_state_evidence_observations WHERE id = ?
    `).get(observationId);
    if (owner && owner.agent_id !== normalizedAgentId) {
      throw new Error("State evidence observation id already belongs to another Agent.");
    }
    return this.transaction(() => {
      const duplicate = this.database.prepare(`
        SELECT id FROM memory_state_evidence_observations
        WHERE agent_id = ? AND observation_hash = ?
      `).get(normalizedAgentId, hash);
      if (duplicate) {
        const linkRun = this.database.prepare(`
          INSERT OR IGNORE INTO memory_state_observation_runs (
            observation_id, analysis_run_id, agent_id, created_at
          ) VALUES (?, ?, ?, ?)
        `);
        for (const runId of normalizedRunIds) {
          linkRun.run(duplicate.id, runId, normalizedAgentId, new Date(timestamp).toISOString());
        }
        return {
          ...this.getStateEvidenceObservation(normalizedAgentId, duplicate.id),
          wasInserted: false,
        };
      }
      if (owner) {
        throw new Error("State evidence observation id already exists with different contents.");
      }
      const previous = this.database.prepare(`
        SELECT id FROM memory_state_evidence_observations
        WHERE agent_id = ? AND state_family = ? AND subject_role = ?
          AND subject_key = ? AND canonical_key = ? AND memory_id = ?
          AND lifecycle = 'current'
      `).get(
        normalizedAgentId,
        normalizedFamily,
        normalizedSubjectRole,
        normalizedSubjectKey,
        normalizedCanonicalKey,
        normalizedMemoryId,
      );
      const normalizedTimestamp = new Date(timestamp).toISOString();
      if (previous) {
        const update = this.database.prepare(`
          UPDATE memory_state_evidence_observations
          SET lifecycle = 'superseded', updated_at = ?
          WHERE agent_id = ? AND id = ? AND lifecycle = 'current'
        `).run(normalizedTimestamp, normalizedAgentId, previous.id);
        if (Number(update.changes || 0) !== 1) {
          throw new Error("State evidence observation changed while being superseded.");
        }
        invalidateStateEvidenceMemories(this, { agentId: normalizedAgentId, observationIds: [previous.id] });
        if (normalizedFamily === 'preference') invalidatePreferenceStateEvidence(this, {
          agentId: normalizedAgentId, observationIds: [previous.id],
        });
        if (['identity', 'relationship'].includes(normalizedFamily)) reconcileReportedStateEvidence(this, {
          agentId: normalizedAgentId, observationIds: [previous.id],
        });
      }
      this.database.prepare(`
        INSERT INTO memory_state_evidence_observations (
          id, agent_id, batch_id, state_family, subject_role, subject_key,
          canonical_key, memory_id, evidence_group_id, context_id, signal,
          claimed_direction, effective_direction, qualification, confidence,
          origin, scope_json, payload_schema_version, payload_json, excluded_reason,
          observation_hash, lifecycle, supersedes_observation_id, observed_at,
          created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          'current', ?, ?, ?, ?
        )
      `).run(
        observationId,
        normalizedAgentId,
        clean(batchId),
        normalizedFamily,
        normalizedSubjectRole,
        normalizedSubjectKey,
        normalizedCanonicalKey,
        normalizedMemoryId,
        normalizedGroupId,
        clean(contextId),
        normalizedSignal,
        normalizedClaimedDirection,
        normalizedEffectiveDirection,
        normalizedQualification,
        normalizedConfidence,
        normalizedOrigin,
        canonicalJson(scope, {}),
        normalizedPayloadSchemaVersion,
        canonicalJson(observationPayload, {}),
        normalizedExcludedReason,
        hash,
        previous?.id || null,
        storedObservedAt,
        normalizedTimestamp,
        normalizedTimestamp,
      );
      const insertSource = this.database.prepare(`
        INSERT INTO memory_state_observation_sources (
          observation_id, agent_id, source_id, created_at
        ) VALUES (?, ?, ?, ?)
      `);
      for (const sourceId of normalizedSourceIds) {
        insertSource.run(observationId, normalizedAgentId, sourceId, normalizedTimestamp);
      }
      const insertRun = this.database.prepare(`
        INSERT INTO memory_state_observation_runs (
          observation_id, analysis_run_id, agent_id, created_at
        ) VALUES (?, ?, ?, ?)
      `);
      for (const runId of normalizedRunIds) {
        insertRun.run(observationId, runId, normalizedAgentId, normalizedTimestamp);
      }
      return {
        ...this.getStateEvidenceObservation(normalizedAgentId, observationId),
        wasInserted: true,
      };
    });
  },

  getStateEvidenceObservation(agentId, observationId) {
    const normalizedAgentId = clean(agentId);
    const normalizedObservationId = clean(observationId);
    const row = this.database.prepare(`
      SELECT * FROM (${stateEvidenceWorldRows()}) WHERE agent_id = ? AND id = ?
    `).get(normalizedAgentId, normalizedObservationId);
    return normalizeStateEvidenceObservation(row);
  },

  listStateEvidenceObservations(agentId, {
    stateFamily = "",
    subjectRole = "",
    subjectKey = "",
    canonicalKey = "",
    memoryId = "",
    memoryIds = null,
    activeMemory = false,
    world = null,
    qualifications = [],
    lifecycles = ["current"],
    effectiveDirection = "",
    limit = 200,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listStateEvidenceObservations requires agentId.");
    const normalizedQualifications = cleanStringList(
      Array.isArray(qualifications) ? qualifications : [qualifications],
    );
    const normalizedLifecycles = cleanStringList(
      Array.isArray(lifecycles) ? lifecycles : [lifecycles],
    );
    if (normalizedQualifications.some((item) => !["qualified", "excluded", "unresolved"].includes(item))) {
      throw new Error("Unknown state evidence qualification.");
    }
    if (normalizedLifecycles.some((item) => !["current", "superseded", "withdrawn"].includes(item))) {
      throw new Error("Unknown state evidence lifecycle.");
    }
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    const filters = [
      ["state_family", clean(stateFamily)],
      ["subject_role", clean(subjectRole)],
      ["subject_key", clean(subjectKey)],
      ["canonical_key", clean(canonicalKey).toLocaleLowerCase("en-US")],
      ["memory_id", clean(memoryId)],
      ["effective_direction", clean(effectiveDirection)],
    ];
    for (const [column, value] of filters) {
      if (!value) continue;
      clauses.push(`${column} = ?`);
      parameters.push(value);
    }
    if (memoryIds !== null) {
      clauses.push('memory_id IN (SELECT value FROM json_each(?))');
      parameters.push(JSON.stringify(cleanStringList(memoryIds)));
    }
    if (activeMemory) clauses.push("evidence_memory_status = 'active'");
    if (normalizedQualifications.length) {
      clauses.push(`qualification IN (${normalizedQualifications.map(() => "?").join(", ")})`);
      parameters.push(...normalizedQualifications);
    }
    if (normalizedLifecycles.length) {
      clauses.push(`lifecycle IN (${normalizedLifecycles.map(() => "?").join(", ")})`);
      parameters.push(...normalizedLifecycles);
    }
    if (world) {
      const scope = memoryWorldScope(world);
      clauses.push('memory_worlds_compatible(evidence_world_reality, evidence_world_id, evidence_world_frame, ?, ?, ?)');
      parameters.push(scope.reality, scope.worldId, scope.worldFrame);
    }
    const sourceView = executionEventSourceView(this, normalizedAgentId);
    if (sourceView) {
      clauses.push('id IN (SELECT value FROM json_each(?))');
      parameters.push(JSON.stringify([...sourceView.observationIds]));
    }
    const rows = this.database.prepare(`
      SELECT * FROM (${stateEvidenceWorldRows({ availableOnly: true })})
      WHERE ${clauses.join(" AND ")}
      ORDER BY observed_at DESC, created_at DESC, id DESC LIMIT ?
    `).all(...parameters, limit === Infinity ? -1 : Math.min(1000, Math.max(1, Math.trunc(Number(limit) || 200))));
    return rows.map(row => ({
      ...normalizeStateEvidenceObservation(row),
      ...(activeMemory && { memoryRecordedAt: row.evidence_memory_recorded_at }),
    }));
  },

  withdrawStateEvidenceObservation({ agentId, observationId } = {}) {
    const normalizedAgentId = clean(agentId);
    const observation = this.getStateEvidenceObservation(normalizedAgentId, observationId);
    if (!observation) throw new Error("State evidence observation does not exist for this Agent.");
    if (observation.lifecycle !== "current") {
      throw new Error(`Only current state evidence can be withdrawn; it is ${observation.lifecycle}.`);
    }
    return this.transaction(() => {
      const result = this.database.prepare(`
        UPDATE memory_state_evidence_observations
        SET lifecycle = 'withdrawn', updated_at = ?
        WHERE agent_id = ? AND id = ? AND lifecycle = 'current'
      `).run(nowIso(), normalizedAgentId, observation.id);
      if (Number(result.changes || 0) !== 1) {
        throw new Error("State evidence observation changed while being withdrawn.");
      }
      const affected = { agentId: normalizedAgentId, observationIds: [observation.id] };
      invalidateStateEvidenceMemories(this, affected);
      if (observation.state_family === 'preference') invalidatePreferenceStateEvidence(this, affected);
      reconcileReportedStateEvidence(this, { ...affected, memoryIds: [observation.memory_id] });
      return this.getStateEvidenceObservation(normalizedAgentId, observation.id);
    });
  },

  hasReportedDisputeForSources(agentId, memoryId, sourceIds) {
    return Boolean(this.database.prepare(`SELECT 1 FROM memory_reported_state_proposals proposal
      JOIN memory_reported_state_proposal_observations observed ON observed.agent_id = proposal.agent_id
        AND observed.proposal_id = proposal.id AND observed.evidence_role = 'selected'
      JOIN memory_state_observation_sources source ON source.agent_id = observed.agent_id AND source.observation_id = observed.observation_id
      WHERE proposal.agent_id = ? AND proposal.previous_memory_id = ? AND proposal.action = 'dispute'
        AND source.source_id IN (SELECT value FROM json_each(?)) LIMIT 1`).get(agentId, memoryId, JSON.stringify(sourceIds)));
  },

  recordReportedStateProposal({
    id = "",
    agentId,
    batchId = "",
    stateFamily,
    subjectRole,
    subjectKey,
    canonicalKey,
    action,
    previousMemoryId = null,
    targetScopeKey = ROOT_STATE_SCOPE_KEY,
    proposedState = null,
    reviewVersion,
    inputHash,
    selectedObservationId,
    consideredObservationIds = [],
    metadata = {},
    createdAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedFamily = clean(stateFamily);
    const normalizedSubjectRole = clean(subjectRole);
    const normalizedSubjectKey = clean(subjectKey);
    const normalizedCanonicalKey = clean(canonicalKey).toLocaleLowerCase("en-US");
    const normalizedAction = clean(action);
    const normalizedPreviousMemoryId = clean(previousMemoryId) || null;
    const normalizedTargetScopeKey = clean(targetScopeKey) || ROOT_STATE_SCOPE_KEY;
    const normalizedReviewVersion = clean(reviewVersion);
    const normalizedInputHash = clean(inputHash);
    const normalizedSelectedObservationId = clean(selectedObservationId);
    const normalizedConsideredObservationIds = cleanStringList(consideredObservationIds);
    const stateDraftActions = new Set([
      "create", "reinforce", "narrow_scope", "add_scoped_exception",
      "supersede", "pause", "resume", "dispute",
    ]);
    const draft = proposedState && typeof proposedState === "object" && !Array.isArray(proposedState)
      ? canonicalJsonValue(proposedState)
      : null;
    if (!normalizedAgentId || !MEMORY_STATE_FAMILIES.includes(normalizedFamily)
      || !SUBJECT_ROLES.includes(normalizedSubjectRole) || !normalizedSubjectKey
      || !normalizedCanonicalKey || !REPORTED_STATE_PROPOSAL_ACTIONS.includes(normalizedAction)
      || !normalizedReviewVersion || !normalizedInputHash || !normalizedSelectedObservationId) {
      throw new Error("Reported state proposal is incomplete.");
    }
    if (!isValidStateScopeKey(normalizedTargetScopeKey)
      || normalizedTargetScopeKey === NON_STATE_SCOPE_KEY) {
      throw new Error("Reported state proposal target scope is invalid.");
    }
    if (!isReportedStateActionAllowedForFamily(normalizedAction, normalizedFamily)) {
      throw new Error("Reported state proposal action is invalid for its state family.");
    }
    if (!normalizedConsideredObservationIds.includes(normalizedSelectedObservationId)) {
      throw new Error("Selected reported-state observation must be included in considered observations.");
    }
    if (normalizedAction === "create" && normalizedPreviousMemoryId) {
      throw new Error("Reported state create proposal cannot reference a previous state.");
    }
    if (normalizedAction === "create" && normalizedTargetScopeKey !== ROOT_STATE_SCOPE_KEY) {
      throw new Error("Reported state create proposal must target the root scope.");
    }
    if (normalizedAction !== "create" && !normalizedPreviousMemoryId) {
      throw new Error("Reported state transition proposal requires the exact previous state.");
    }
    const progressVersion = isVersionedReportedGoalProgress({ action: normalizedAction, state_family: normalizedFamily, draft });
    const expectsDraft = stateDraftActions.has(normalizedAction) || progressVersion;
    if (expectsDraft !== Boolean(draft)) {
      throw new Error(expectsDraft
        ? `Reported state ${normalizedAction} proposal requires a normalized state draft.`
        : `Reported state ${normalizedAction} proposal must not carry a replacement state draft.`);
    }

    let proposedKind = "";
    let statePhase = "unspecified";
    let temporalState = "unknown";
    if (draft) {
      proposedKind = clean(draft.kind);
      statePhase = clean(draft.statePhase) || "unspecified";
      temporalState = clean(draft.temporalState) || "unknown";
      if (clean(draft.stateFamily) !== normalizedFamily
        || clean(draft.representationLayer) !== "reported"
        || clean(draft.subjectRole) !== normalizedSubjectRole
        || clean(draft.subjectKey) !== normalizedSubjectKey
        || clean(draft.canonicalKey).toLocaleLowerCase("en-US") !== normalizedCanonicalKey) {
        throw new Error("Reported state draft does not match the fixed proposal target.");
      }
      if (!proposedKind || !isMemoryKindAllowedForStateFamily(proposedKind, normalizedFamily)) {
        throw new Error("Reported state draft kind is invalid for its state family.");
      }
      if (!MEMORY_STATE_PHASES.includes(statePhase) || statePhase === "not_applicable") {
        throw new Error("Reported state draft has an invalid state phase.");
      }
      if (!TEMPORAL_STATES.includes(temporalState)) {
        throw new Error("Reported state draft has an invalid temporal state.");
      }
      if (draft.validFrom !== null && !normalizeStateCalendarValue(draft.validFrom)) {
        throw new Error("Reported state draft requires a valid validity start.");
      }
      if (normalizedAction === "pause" && statePhase !== "paused") {
        throw new Error("Reported state pause draft must use the paused state phase.");
      }
      if (normalizedAction === "resume" && statePhase !== "active") {
        throw new Error("Reported state resume draft must use the active state phase.");
      }
      if (progressVersion && !clean(draft.goalClaim?.text)) {
        throw new Error("Reported goal progress requires updated claim text.");
      }
    }

    const normalizedProposedScopeKey = normalizedAction === "add_scoped_exception"
      ? reportedStateScopeKeyFromDraft(normalizedFamily, draft)
      : normalizedTargetScopeKey;
    if (!isValidStateScopeKey(normalizedProposedScopeKey)
      || normalizedProposedScopeKey === NON_STATE_SCOPE_KEY) {
      throw new Error("Reported state proposal result scope is invalid.");
    }
    if (normalizedAction === "add_scoped_exception"
      && (normalizedTargetScopeKey !== ROOT_STATE_SCOPE_KEY
        || normalizedProposedScopeKey === normalizedTargetScopeKey)) {
      throw new Error("Scoped reported-state exceptions require a root target and a distinct local scope.");
    }

    let versionedWitness = false;
    const observations = normalizedConsideredObservationIds.map((observationId, ordinal) => {
      const observation = this.getStateEvidenceObservation(normalizedAgentId, observationId);
      if (!observation || observation.lifecycle !== "current"
        || observation.state_family !== normalizedFamily
        || observation.subject_role !== normalizedSubjectRole
        || observation.subject_key !== normalizedSubjectKey
        || observation.canonical_key !== normalizedCanonicalKey
        || clean(observation.scope?.currentRepresentationLayer) !== "reported") {
        throw new Error("Reported state proposal observation is outside the reviewed target or layer.");
      }
      const memoryId = clean(observation.memory_id || observation.memoryId);
      const detail = this.getMemoryDetail(normalizedAgentId, memoryId);
      if (!detail || detail.memory.status === "deleted") {
        throw new Error("Reported state proposal observation lost its evidence memory.");
      }
      const sourceById = new Map(detail.sources.map((source) => [source.id, source]));
      if (!observation.sourceIds.length
        || observation.sourceIds.some((sourceId) => !sourceById.has(sourceId))) {
        throw new Error("Reported state proposal observation lost its direct evidence source.");
      }
      const sourceFingerprints = [...observation.sourceIds].sort().map((sourceId) => {
        const source = sourceById.get(sourceId);
        if (source.lifecycle !== "active") {
          throw new Error("Reported state proposal observation source is no longer active.");
        }
        const recordedVersion = observedPersonSourceVersion(observation, sourceId);
        if (recordedVersion && recordedVersion !== personFactSourceVersion(source)) {
          throw new Error('Reported state proposal source changed since the observation.');
        }
        versionedWitness ||= Boolean(recordedVersion) && sourceId === draft?.samePerson?.sourceId
          && (observationId === normalizedSelectedObservationId || draft.evidenceObservationIds?.includes(observationId));
        return {
          id: sourceId,
          fingerprint: reportedStateSourceFingerprint(source),
        };
      });
      return {
        id: observation.id,
        evidenceRole: observation.id === normalizedSelectedObservationId ? "selected" : "considered",
        ordinal,
        snapshot: {
          observationId: observation.id,
          observationHash: clean(observation.observation_hash),
          memoryId,
          memoryFingerprint: reportedStateEvidenceMemoryFingerprint(detail),
          sourceFingerprints,
        },
      };
    });

    if ((draft?.samePerson || draft?.relationshipView?.namingType === 'same_person') && !versionedWitness) {
      throw new Error('Reported state proposal requires an observed source version for same-person evidence.');
    }
    const selected = observations.find((observation) => observation.evidenceRole === "selected");
    const selectedMemory = this.getMemory(selected?.snapshot.memoryId);
    if (!selected || !selectedMemory) {
      throw new Error("Reported state proposal cannot snapshot its selected evidence.");
    }
    const evidenceSnapshot = {
      version: "reported-state-evidence-snapshot-v1",
      selectedContent: selectedMemory.content,
      observations: observations.map((observation) => observation.snapshot),
    };
    const proposalMetadata = canonicalJsonValue({
      ...(metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {}),
      reportedStateEvidenceSnapshot: evidenceSnapshot,
    });

    const worldMemory = readStateAnalysisSemanticMemory(this, { agent_id: normalizedAgentId, metadata: proposalMetadata })
      || this.getStateEvidenceObservation(normalizedAgentId, selected.id).world;
    if (!metadata?.semanticMemoryId && observations.filter(item => item.evidenceRole === 'selected' || draft?.evidenceObservationIds?.includes(item.id))
      .some(item => !memoryWorldsCompatible(worldMemory, this.getStateEvidenceObservation(normalizedAgentId, item.id).world, { allowRealSpaces: true }))) {
      throw new Error('Reported state contributing evidence crosses incompatible worlds.');
    }
    const normalizedCreatedAt = new Date(createdAt).toISOString();
    const proposalHash = createHash("sha256").update(canonicalJson({
      agentId: normalizedAgentId,
      stateFamily: normalizedFamily,
      subjectRole: normalizedSubjectRole,
      subjectKey: normalizedSubjectKey,
      canonicalKey: normalizedCanonicalKey,
      representationLayer: "reported",
      targetScopeKey: normalizedTargetScopeKey,
      proposedScopeKey: normalizedProposedScopeKey,
      action: normalizedAction,
      previousMemoryId: normalizedPreviousMemoryId,
      proposedState: draft || {},
      reviewVersion: normalizedReviewVersion,
      inputHash: normalizedInputHash,
      observations,
      evidenceSnapshot,
    }, {})).digest("hex");
    const proposalId = clean(id) || stableId(
      "reported-state-proposal",
      normalizedAgentId,
      proposalHash,
    );
    const existingOwner = this.database.prepare(`
      SELECT agent_id FROM memory_reported_state_proposals WHERE id = ?
    `).get(proposalId);
    if (existingOwner && existingOwner.agent_id !== normalizedAgentId) {
      throw new Error("Reported state proposal id already belongs to another Agent.");
    }

    if (normalizedFamily === 'preference') {
      const existing = this.database.prepare(`SELECT id FROM memory_reported_state_proposals
        WHERE agent_id=? AND proposal_hash=?`).get(normalizedAgentId, proposalHash);
      if (existing) return { ...this.getReportedStateProposal(normalizedAgentId, existing.id), wasInserted: false };
    }

    const ownPendingState = this.database.prepare(`SELECT memory.id
      FROM memory_nodes memory JOIN memory_reported_state_proposals proposal
        ON proposal.agent_id = memory.agent_id
        AND proposal.id = json_extract(memory.metadata_json, '$.reportedStateProposalId')
      WHERE proposal.agent_id = ? AND proposal.proposal_hash = ? AND memory.layer = 'provisional'
      LIMIT 1`).get(normalizedAgentId, proposalHash);
    const currentState = this.getCurrentCanonicalMemory({
      ...memoryWorldScope(worldMemory),
      agentId: normalizedAgentId, subjectRole: normalizedSubjectRole, subjectKey: normalizedSubjectKey,
      canonicalKey: normalizedCanonicalKey, representationLayer: "reported", stateFamily: normalizedFamily,
      stateScopeKey: normalizedTargetScopeKey, includePending: true, excludeMemoryId: ownPendingState?.id,
      includeHistorical: normalizedAction !== "create", includeDisputed: true,
    });
    if ((currentState?.id || null) !== normalizedPreviousMemoryId) {
      throw new Error("Reported state changed after review; rebuild the proposal from current evidence.");
    }

    return this.transaction(() => {
      const insertion = this.database.prepare(`
        INSERT OR IGNORE INTO memory_reported_state_proposals (
          id, agent_id, batch_id, state_family, subject_role, subject_key,
          canonical_key, representation_layer, target_scope_key, proposed_scope_key,
          action, previous_memory_id,
          proposed_kind, state_phase, temporal_state, draft_json,
          review_version, input_hash, proposal_hash, review_state,
          metadata_json, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, 'reported', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          'pending', ?, ?, ?
        )
      `).run(
        proposalId,
        normalizedAgentId,
        clean(batchId),
        normalizedFamily,
        normalizedSubjectRole,
        normalizedSubjectKey,
        normalizedCanonicalKey,
        normalizedTargetScopeKey,
        normalizedProposedScopeKey,
        normalizedAction,
        normalizedPreviousMemoryId,
        proposedKind,
        statePhase,
        temporalState,
        canonicalJson(draft || {}, {}),
        normalizedReviewVersion,
        normalizedInputHash,
        proposalHash,
        canonicalJson(proposalMetadata, {}),
        normalizedCreatedAt,
        normalizedCreatedAt,
      );
      const stored = this.database.prepare(`
        SELECT id, proposal_hash FROM memory_reported_state_proposals
        WHERE agent_id = ? AND proposal_hash = ?
      `).get(normalizedAgentId, proposalHash);
      if (!stored) throw new Error("Reported state proposal could not be stored.");
      if (existingOwner && stored.id !== proposalId) {
        throw new Error("Reported state proposal id already exists with different contents.");
      }
      if (Number(insertion.changes || 0) === 1) {
        const insertObservation = this.database.prepare(`
          INSERT INTO memory_reported_state_proposal_observations (
            proposal_id, agent_id, observation_id, evidence_role, ordinal, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const observation of observations) {
          insertObservation.run(
            stored.id,
            normalizedAgentId,
            observation.id,
            observation.evidenceRole,
            observation.ordinal,
            normalizedCreatedAt,
          );
        }
      }
      return {
        ...this.getReportedStateProposal(normalizedAgentId, stored.id),
        wasInserted: Number(insertion.changes || 0) === 1,
      };
    });
  },

  getReportedStateProposal(agentId, proposalId) {
    const normalizedAgentId = clean(agentId);
    const row = this.database.prepare(`
      SELECT * FROM memory_reported_state_proposals WHERE agent_id = ? AND id = ?
    `).get(normalizedAgentId, clean(proposalId));
    if (!row) return null;
    const observations = this.database.prepare(`
      SELECT observation_id, evidence_role, ordinal
      FROM memory_reported_state_proposal_observations
      WHERE agent_id = ? AND proposal_id = ?
      ORDER BY ordinal ASC, observation_id ASC
    `).all(normalizedAgentId, row.id);
    return normalizeReportedStateProposal(row, observations);
  },

  listReportedStateProposals(agentId, {
    reviewStates = [],
    stateFamily = "",
    canonicalKey = "",
    limit = 100,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listReportedStateProposals requires agentId.");
    const states = cleanStringList(Array.isArray(reviewStates) ? reviewStates : [reviewStates]);
    if (states.some((state) => !["pending", "accepted", "dismissed"].includes(state))) {
      throw new Error("Unknown reported state proposal review state.");
    }
    const normalizedFamily = clean(stateFamily);
    if (normalizedFamily && !MEMORY_STATE_FAMILIES.includes(normalizedFamily)) {
      throw new Error("Unknown reported state proposal family.");
    }
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (states.length) {
      clauses.push(`review_state IN (${states.map(() => "?").join(", ")})`);
      parameters.push(...states);
    }
    if (normalizedFamily) {
      clauses.push("state_family = ?");
      parameters.push(normalizedFamily);
    }
    if (clean(canonicalKey)) {
      clauses.push("canonical_key = ?");
      parameters.push(clean(canonicalKey).toLocaleLowerCase("en-US"));
    }
    const rows = this.database.prepare(`
      SELECT id FROM memory_reported_state_proposals
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(...parameters, Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100))));
    return rows.map((row) => this.getReportedStateProposal(normalizedAgentId, row.id));
  },

  resolveReportedStateProposalRecord({
    agentId,
    proposalId,
    resolution,
    resultMemoryId = null,
    resolvedBy = "human",
    note = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedResolution = clean(resolution);
    const proposal = this.getReportedStateProposal(normalizedAgentId, proposalId);
    if (!proposal) throw new Error("Reported state proposal does not exist for this Agent.");
    const withdrawing = normalizedResolution === 'dismissed' && withdrawableReportedStateMemory(this, proposal);
    if (proposal.review_state !== "pending" && !(proposal.review_state === 'accepted' && withdrawing)) {
      throw new Error(`Reported state proposal is already ${proposal.review_state}.`);
    }
    if (!["accepted", "dismissed"].includes(normalizedResolution)) {
      throw new Error(`Unknown reported state proposal resolution: ${normalizedResolution || "(empty)"}.`);
    }
    const normalizedMemoryId = clean(resultMemoryId) || null;
    if (normalizedResolution === "accepted") {
      const memory = this.getMemory(normalizedMemoryId);
      if (!memory || memory.agent_id !== normalizedAgentId
        || memory.subject_role !== proposal.subject_role
        || memory.subject_key !== proposal.subject_key
        || memory.canonical_key !== proposal.canonical_key
        || memory.representation_layer !== "reported"
        || memory.state_family !== proposal.state_family
        || memory.state_scope_key !== proposal.proposed_scope_key) {
        throw new Error("Accepted reported state proposal requires its exact resulting state memory.");
      }
      const sameMemoryActions = new Set([
        "reinforce", "progress_update", "complete", "cancel", "end", "retire",
        "interrupt", "stop", "revoke", "correct_attribution",
      ]);
      const replacementActions = new Set(["narrow_scope", "supersede", "pause", "resume"]);
      const progressVersion = isVersionedReportedGoalProgress(proposal);
      if (sameMemoryActions.has(proposal.action) && !progressVersion && memory.id !== proposal.previousMemoryId) {
        throw new Error("This reported state action must resolve against the reviewed current state.");
      }
      if (proposal.action === "create" && proposal.previousMemoryId) {
        throw new Error("A reported state create proposal cannot replace a previous state.");
      }
      if ((replacementActions.has(proposal.action) || progressVersion) && memory.id === proposal.previousMemoryId) {
        throw new Error("This reported state action requires a new resulting state memory.");
      }
      if (proposal.action === "add_scoped_exception"
        && !(memory.id === proposal.resultMemoryId && (proposal.metadata?.reportedPreferenceApplication || proposal.metadata?.reportedStateApplication))) {
        const root = this.getMemory(proposal.previousMemoryId);
        const edge = root && this.findEdge({
          agentId: normalizedAgentId,
          fromMemoryId: memory.id,
          toMemoryId: root.id,
          relation: "scoped_exception_to",
        });
        if (!isCurrentStateVersion(root)
          || root.state_scope_key !== proposal.target_scope_key
          || proposal.target_scope_key !== ROOT_STATE_SCOPE_KEY
          || proposal.proposed_scope_key === ROOT_STATE_SCOPE_KEY
          || memory.id === root.id
          || !edge) {
          throw new Error("Scoped reported-state acceptance requires a current root and its explicit scope edge.");
        }
      }
    } else if (normalizedMemoryId) {
      throw new Error("Dismissed reported state proposal cannot reference a result memory.");
    }
    return this.transaction(() => {
      const resolvedAt = nowIso();
      const result = this.database.prepare(`
      UPDATE memory_reported_state_proposals
      SET review_state = ?, result_memory_id = ?, resolution_note = ?, resolved_by = ?,
          resolved_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND review_state = ? AND result_memory_id IS ?
      `).run(
        normalizedResolution,
        normalizedMemoryId,
        clean(note),
        clean(resolvedBy) || "human",
        resolvedAt,
        resolvedAt,
        normalizedAgentId,
        proposal.id,
        proposal.review_state,
        proposal.result_memory_id,
      );
      if (Number(result.changes || 0) !== 1) {
        throw new Error("Reported state proposal changed while it was being resolved.");
      }
      if (['identity', 'relationship'].includes(proposal.state_family) && (proposal.resultMemoryId || normalizedMemoryId)) {
        this.queuePersonProjection({ factId: proposal.resultMemoryId || normalizedMemoryId });
      }
      return this.getReportedStateProposal(normalizedAgentId, proposal.id);
    });
  },

  dismissReportedStateProposal({
    agentId,
    proposalId,
    resolvedBy = "human",
    note = "",
  } = {}) {
    return resolveReportedStateProposal(this, { agentId, proposalId, action: 'dismiss', resolvedBy, note }).proposal;
  },

  recordPreferenceStateProposal({
    id,
    agentId,
    batchId = "",
    subjectRole,
    subjectKey,
    canonicalKey,
    subjectLabel,
    objectLabel,
    scopeLabel = "",
    scope = {},
    representationLayer = "inferred",
    stateScopeKey = ROOT_STATE_SCOPE_KEY,
    previousMemoryId = null,
    proposedLevel,
    transition,
    proposedKind,
    title = "",
    content,
    evidenceReviewMode = "bounded",
    confidence = 0.5,
    knownAt,
    validFrom,
    policyVersion,
    previewStatus,
    metrics = {},
    rationale = "",
    provenance = "",
    proposalHash,
    evidence = [],
    metadata = {},
    createdAt = nowIso(),
  }) {
    const proposalId = clean(id);
    const normalizedAgentId = clean(agentId);
    const normalizedSubjectRole = clean(subjectRole);
    const normalizedSubjectKey = clean(subjectKey);
    const normalizedCanonicalKey = clean(canonicalKey).toLocaleLowerCase("en-US");
    const normalizedRepresentationLayer = clean(representationLayer) || "inferred";
    const normalizedStateScopeKey = clean(stateScopeKey) || ROOT_STATE_SCOPE_KEY;
    const normalizedPreviousMemoryId = clean(previousMemoryId) || null;
    const normalizedLevel = clean(proposedLevel);
    const normalizedTransition = clean(transition);
    const normalizedKind = clean(proposedKind);
    const normalizedReviewMode = clean(evidenceReviewMode) || "bounded";
    const normalizedKnownAt = clean(knownAt);
    const normalizedValidFrom = clean(validFrom);
    const normalizedPolicyVersion = clean(policyVersion);
    const normalizedPreviewStatus = clean(previewStatus);
    const normalizedContent = clean(content);
    const normalizedProposalHash = clean(proposalHash);
    if (
      !proposalId || !normalizedAgentId
      || !["user", "agent", "shared", "other"].includes(normalizedSubjectRole)
      || !normalizedSubjectKey || !normalizedCanonicalKey
      || !clean(subjectLabel) || !clean(objectLabel)
      || !STATE_REPRESENTATION_LAYERS.includes(normalizedRepresentationLayer)
      || !isValidStateScopeKey(normalizedStateScopeKey)
      || normalizedStateScopeKey === NON_STATE_SCOPE_KEY
      || ![
        "situational_tolerance", "selection_tendency", "stable_preference",
        "direct_preference", "explicit_rejection", "no_conclusion",
      ].includes(normalizedLevel)
      || ![
        "create", "reinforce", "promote", "downgrade", "narrow_scope",
        "replace_explicit", "challenge",
      ].includes(normalizedTransition)
      || !["derived_hypothesis", "preference"].includes(normalizedKind)
      || !["bounded", "full_canonical"].includes(normalizedReviewMode)
      || !normalizedKnownAt || !validTimestamp(normalizedKnownAt)
      || !normalizedValidFrom || !validTimestamp(normalizedValidFrom)
      || !normalizedPolicyVersion || !normalizedPreviewStatus
      || !normalizedContent || !normalizedProposalHash
    ) {
      throw new Error("Preference state proposal record is incomplete.");
    }
    if (["downgrade", "narrow_scope"].includes(normalizedTransition)
      && normalizedReviewMode !== "full_canonical") {
      throw new Error("Preference downgrade and scope narrowing require a full canonical evidence review.");
    }
    const expectedRepresentationLayer = ["direct_preference", "explicit_rejection"]
      .includes(normalizedLevel) ? "reported" : "inferred";
    if (normalizedRepresentationLayer !== expectedRepresentationLayer) {
      throw new Error("Preference proposal level does not match its representation layer.");
    }
    if (normalizedPreviousMemoryId) {
      const previous = this.getMemory(normalizedPreviousMemoryId);
      if (!previous || previous.agent_id !== normalizedAgentId
        || previous.subject_role !== normalizedSubjectRole
        || previous.subject_key !== normalizedSubjectKey
        || previous.canonical_key !== normalizedCanonicalKey
        || previous.representation_layer !== normalizedRepresentationLayer
        || previous.state_family !== "preference"
        || previous.state_scope_key !== normalizedStateScopeKey) {
        throw new Error("Preference state proposal previous memory must match its exact state identity.");
      }
    }
    const normalizedEvidence = (Array.isArray(evidence) ? evidence : []).map((item) => ({
      memoryId: clean(item?.memoryId ?? item?.memory_id),
      evidenceGroupId: clean(item?.evidenceGroupId ?? item?.evidence_group_id),
      contextId: clean(item?.contextId ?? item?.context_id),
      signal: clean(item?.signal),
      direction: clean(item?.direction),
      confidence: unitInterval(item?.confidence, "preference evidence confidence"),
      sourceIds: cleanStringList(item?.sourceIds ?? item?.source_ids).sort(),
      evidenceSnapshotHash: clean(
        item?.evidenceSnapshotHash ?? item?.evidence_snapshot_hash,
      ),
      label: item?.label && typeof item.label === "object" && !Array.isArray(item.label)
        ? item.label
        : {},
    }));
    if (!normalizedEvidence.length
      || normalizedEvidence.some((item) => (
        !item.memoryId || !item.evidenceGroupId || !item.signal
        || !/^[0-9a-f]{64}$/u.test(item.evidenceSnapshotHash)
        || !["support", "opposition", "neutral"].includes(item.direction)
      ))) {
      throw new Error("Preference state proposal requires normalized evidence.");
    }
    const uniqueEvidence = new Map();
    for (const item of normalizedEvidence) {
      if (uniqueEvidence.has(item.memoryId)) {
        throw new Error("Preference state proposal cannot repeat an evidence memory.");
      }
      uniqueEvidence.set(item.memoryId, item);
      const memory = this.getMemory(item.memoryId);
      if (!memory || memory.agent_id !== normalizedAgentId || memory.status === "deleted") {
        throw new Error("Preference evidence memory must belong to the same Agent and be available.");
      }
      const linkedSourceIds = new Set(
        this.getMemoryDetail(normalizedAgentId, item.memoryId)?.sources.map((source) => source.id) || [],
      );
      if (item.sourceIds.some((sourceId) => !linkedSourceIds.has(sourceId))) {
        throw new Error("Preference evidence source must already support its evidence memory.");
      }
    }
    const owner = this.database.prepare(`
      SELECT agent_id FROM memory_preference_state_proposals WHERE id = ?
    `).get(proposalId);
    if (owner && owner.agent_id !== normalizedAgentId) {
      throw new Error("Preference state proposal id already belongs to another Agent.");
    }
    const timestamp = clean(createdAt) || nowIso();
    return this.transaction(() => {
      const insertion = this.database.prepare(`
        INSERT INTO memory_preference_state_proposals (
          id, agent_id, batch_id, subject_role, subject_key, canonical_key,
          subject_label, object_label, scope_label, scope_json,
          representation_layer, state_scope_key, previous_memory_id,
          proposed_level, transition, proposed_kind, title, content,
          evidence_review_mode, confidence, known_at, valid_from, policy_version,
          preview_status, metrics_json, rationale, provenance, proposal_hash,
          review_state, metadata_json, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          'pending', ?, ?, ?
        )
        ON CONFLICT(agent_id, proposal_hash) DO NOTHING
      `).run(
        proposalId,
        normalizedAgentId,
        clean(batchId),
        normalizedSubjectRole,
        normalizedSubjectKey,
        normalizedCanonicalKey,
        clean(subjectLabel),
        clean(objectLabel),
        clean(scopeLabel),
        json(scope, {}),
        normalizedRepresentationLayer,
        normalizedStateScopeKey,
        normalizedPreviousMemoryId,
        normalizedLevel,
        normalizedTransition,
        normalizedKind,
        clean(title),
        normalizedContent,
        normalizedReviewMode,
        unitInterval(confidence, "preference proposal confidence"),
        normalizeStateCalendarValue(normalizedKnownAt),
        normalizeStateCalendarValue(normalizedValidFrom),
        normalizedPolicyVersion,
        normalizedPreviewStatus,
        json(metrics, {}),
        clean(rationale),
        clean(provenance),
        normalizedProposalHash,
        json(metadata, {}),
        timestamp,
        timestamp,
      );
      const stored = this.database.prepare(`
        SELECT id FROM memory_preference_state_proposals
        WHERE agent_id = ? AND proposal_hash = ?
      `).get(normalizedAgentId, normalizedProposalHash);
      if (Number(insertion.changes || 0) === 1) {
        const insertEvidence = this.database.prepare(`
          INSERT INTO memory_preference_proposal_evidence (
            proposal_id, agent_id, memory_id, evidence_group_id, context_id,
            signal, direction, confidence, source_ids_json, evidence_snapshot_hash,
            label_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const item of uniqueEvidence.values()) {
          insertEvidence.run(
            stored.id,
            normalizedAgentId,
            item.memoryId,
            item.evidenceGroupId,
            item.contextId,
            item.signal,
            item.direction,
            item.confidence,
            json(item.sourceIds, []),
            item.evidenceSnapshotHash,
            json(item.label, {}),
            timestamp,
          );
        }
      }
      return {
        ...this.getPreferenceStateProposal(normalizedAgentId, stored.id),
        wasInserted: Number(insertion.changes || 0) === 1,
      };
    });
  },

  getPreferenceStateProposal(agentId, proposalId) {
    const normalizedAgentId = clean(agentId);
    const row = this.database.prepare(`
      SELECT * FROM memory_preference_state_proposals WHERE agent_id = ? AND id = ?
    `).get(normalizedAgentId, clean(proposalId));
    if (!row) return null;
    const evidence = this.database.prepare(`
      SELECT * FROM memory_preference_proposal_evidence
      WHERE agent_id = ? AND proposal_id = ?
      ORDER BY direction ASC, evidence_group_id ASC, memory_id ASC
    `).all(normalizedAgentId, row.id);
    return normalizePreferenceStateProposal(row, evidence);
  },

  listPreferenceStateProposals(agentId, {
    reviewStates = [],
    canonicalKey = "",
    limit = 100,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listPreferenceStateProposals requires agentId.");
    const states = cleanStringList(Array.isArray(reviewStates) ? reviewStates : [reviewStates]);
    if (states.some((state) => !["pending", "accepted", "dismissed"].includes(state))) {
      throw new Error("Unknown preference state proposal review state.");
    }
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (states.length) {
      clauses.push(`review_state IN (${states.map(() => "?").join(", ")})`);
      parameters.push(...states);
    }
    if (clean(canonicalKey)) {
      clauses.push("canonical_key = ?");
      parameters.push(clean(canonicalKey).toLocaleLowerCase("en-US"));
    }
    const rows = this.database.prepare(`
      SELECT id FROM memory_preference_state_proposals
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(...parameters, Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100))));
    return rows.map((row) => this.getPreferenceStateProposal(normalizedAgentId, row.id));
  },

  resolvePreferenceStateProposal({
    agentId,
    proposalId,
    resolution,
    resultMemoryId = null,
    resolvedBy = "human",
    note = "",
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedResolution = clean(resolution);
    const proposal = this.getPreferenceStateProposal(normalizedAgentId, proposalId);
    if (!proposal) throw new Error("Preference state proposal does not exist for this Agent.");
    const withdrawing = normalizedResolution === 'dismissed' && appliedPreferenceStateMemory(this, proposal);
    if (proposal.review_state !== "pending" && !(proposal.review_state === 'accepted' && withdrawing)) {
      throw new Error(`Preference state proposal is already ${proposal.review_state}.`);
    }
    if (!["accepted", "dismissed"].includes(normalizedResolution)) {
      throw new Error(`Unknown preference state proposal resolution: ${normalizedResolution || "(empty)"}.`);
    }
    const normalizedMemoryId = clean(resultMemoryId) || null;
    if (normalizedResolution === "accepted") {
      const memory = this.getMemory(normalizedMemoryId);
      if (!memory || memory.agent_id !== normalizedAgentId
        || memory.subject_role !== proposal.subject_role
        || memory.subject_key !== proposal.subject_key
        || memory.canonical_key !== proposal.canonical_key
        || memory.representation_layer !== proposal.representation_layer
        || memory.state_family !== "preference"
        || memory.state_scope_key !== proposal.state_scope_key
        || clean(memory.metadata?.preferenceStateLevel) !== proposal.proposed_level) {
        throw new Error("Accepted preference state proposal requires its exact resulting state memory.");
      }
      if (["challenge", "reinforce"].includes(proposal.transition) && !proposal.metadata?.accumulatedPreference
        && memory.id !== proposal.previousMemoryId) {
        throw new Error("Accepted preference challenge or reinforcement must remain attached to the reviewed current state.");
      }
    } else if (normalizedMemoryId) {
      throw new Error("Dismissed preference state proposal cannot reference a result memory.");
    }
    const resolvedAt = nowIso();
    const result = this.database.prepare(`
      UPDATE memory_preference_state_proposals
      SET review_state = ?, result_memory_id = ?, resolution_note = ?, resolved_by = ?,
          resolved_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND review_state = ?
    `).run(
      normalizedResolution,
      normalizedMemoryId,
      clean(note),
      clean(resolvedBy) || "human",
      resolvedAt,
      resolvedAt,
      normalizedAgentId,
      proposal.id,
      proposal.review_state,
    );
    if (Number(result.changes || 0) !== 1) {
      throw new Error("Preference state proposal changed while it was being resolved.");
    }
    return this.getPreferenceStateProposal(normalizedAgentId, proposal.id);
  },

  recordStatePromotionProposal({
    id,
    agentId,
    stateFamily,
    subjectRole,
    subjectKey,
    canonicalKey,
    stateScopeKey = ROOT_STATE_SCOPE_KEY,
    sourceMemoryId,
    proposedKind,
    title = "",
    content,
    confidence = 0.5,
    knownAt,
    validFrom,
    policyVersion,
    sourceSnapshotHash,
    proposalHash,
    metadata = {},
    createdAt = nowIso(),
  } = {}) {
    const proposalId = clean(id);
    const normalizedAgentId = clean(agentId);
    const normalizedFamily = clean(stateFamily);
    const normalizedSubjectRole = clean(subjectRole);
    const normalizedSubjectKey = clean(subjectKey);
    const normalizedCanonicalKey = clean(canonicalKey).toLocaleLowerCase("en-US");
    const normalizedStateScopeKey = clean(stateScopeKey) || ROOT_STATE_SCOPE_KEY;
    const normalizedSourceMemoryId = clean(sourceMemoryId);
    const normalizedKind = clean(proposedKind);
    const normalizedContent = clean(content);
    const normalizedKnownAt = clean(knownAt);
    const normalizedValidFrom = clean(validFrom);
    const normalizedPolicyVersion = clean(policyVersion);
    const normalizedSourceSnapshotHash = clean(sourceSnapshotHash);
    const normalizedProposalHash = clean(proposalHash);
    if (!proposalId || !normalizedAgentId || !MEMORY_STATE_FAMILIES.includes(normalizedFamily)
      || !SUBJECT_ROLES.includes(normalizedSubjectRole) || !normalizedSubjectKey
      || !normalizedCanonicalKey || !isValidStateScopeKey(normalizedStateScopeKey)
      || normalizedStateScopeKey === NON_STATE_SCOPE_KEY || !normalizedSourceMemoryId
      || !normalizedKind || !isMemoryKindAllowedForStateFamily(normalizedKind, normalizedFamily)
      || !normalizedContent || !validTimestamp(normalizedKnownAt)
      || !validTimestamp(normalizedValidFrom) || !normalizedPolicyVersion
      || !/^[0-9a-f]{64}$/u.test(normalizedSourceSnapshotHash)
      || !/^[0-9a-f]{64}$/u.test(normalizedProposalHash)) {
      throw new Error("State promotion proposal record is incomplete.");
    }
    const source = this.getMemory(normalizedSourceMemoryId);
    if (!source || source.agent_id !== normalizedAgentId || source.status !== "active"
      || source.subject_role !== normalizedSubjectRole || source.subject_key !== normalizedSubjectKey
      || source.canonical_key !== normalizedCanonicalKey || source.state_family !== normalizedFamily
      || source.representation_layer !== "inferred"
      || source.state_scope_key !== normalizedStateScopeKey) {
      throw new Error("State promotion source must be the exact active inferred state.");
    }
    const established = this.getCurrentCanonicalMemory({
      ...memoryWorldScope(source),
      agentId: normalizedAgentId,
      subjectRole: normalizedSubjectRole,
      subjectKey: normalizedSubjectKey,
      canonicalKey: normalizedCanonicalKey,
      representationLayer: "established",
      stateFamily: normalizedFamily,
      stateScopeKey: normalizedStateScopeKey,
    });
    if (established) {
      throw new Error("State promotion target already has an established current state.");
    }
    const owner = this.database.prepare(`
      SELECT agent_id FROM memory_state_promotion_proposals WHERE id = ?
    `).get(proposalId);
    if (owner && owner.agent_id !== normalizedAgentId) {
      throw new Error("State promotion proposal id already belongs to another Agent.");
    }
    const timestamp = new Date(createdAt).toISOString();
    const insertion = this.database.prepare(`
      INSERT INTO memory_state_promotion_proposals (
        id, agent_id, state_family, subject_role, subject_key, canonical_key,
        state_scope_key, source_memory_id, source_representation_layer,
        target_representation_layer, proposed_kind, title, content, confidence,
        known_at, valid_from, policy_version, source_snapshot_hash, proposal_hash,
        review_state, metadata_json, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, 'inferred', 'established', ?, ?, ?, ?, ?, ?, ?, ?, ?,
        'pending', ?, ?, ?
      )
      ON CONFLICT(agent_id, proposal_hash) DO NOTHING
    `).run(
      proposalId,
      normalizedAgentId,
      normalizedFamily,
      normalizedSubjectRole,
      normalizedSubjectKey,
      normalizedCanonicalKey,
      normalizedStateScopeKey,
      normalizedSourceMemoryId,
      normalizedKind,
      clean(title),
      normalizedContent,
      unitInterval(confidence, "state promotion confidence"),
      normalizeStateCalendarValue(normalizedKnownAt),
      normalizeStateCalendarValue(normalizedValidFrom),
      normalizedPolicyVersion,
      normalizedSourceSnapshotHash,
      normalizedProposalHash,
      canonicalJson(metadata, {}),
      timestamp,
      timestamp,
    );
    const stored = this.database.prepare(`
      SELECT id FROM memory_state_promotion_proposals
      WHERE agent_id = ? AND proposal_hash = ?
    `).get(normalizedAgentId, normalizedProposalHash);
    return {
      ...this.getStatePromotionProposal(normalizedAgentId, stored.id),
      wasInserted: Number(insertion.changes || 0) === 1,
    };
  },

  getStatePromotionProposal(agentId, proposalId) {
    return normalizeStatePromotionProposal(this.database.prepare(`
      SELECT * FROM memory_state_promotion_proposals WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(proposalId)));
  },

  listStatePromotionProposals(agentId, {
    reviewStates = [],
    stateFamily = "",
    canonicalKey = "",
    limit = 100,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listStatePromotionProposals requires agentId.");
    const states = cleanStringList(Array.isArray(reviewStates) ? reviewStates : [reviewStates]);
    if (states.some((state) => !["pending", "accepted", "dismissed", "revoked"].includes(state))) {
      throw new Error("Unknown state promotion proposal review state.");
    }
    const normalizedFamily = clean(stateFamily);
    if (normalizedFamily && !MEMORY_STATE_FAMILIES.includes(normalizedFamily)) {
      throw new Error("Unknown state promotion proposal family.");
    }
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    if (states.length) {
      clauses.push(`review_state IN (${states.map(() => "?").join(", ")})`);
      parameters.push(...states);
    }
    if (normalizedFamily) {
      clauses.push("state_family = ?");
      parameters.push(normalizedFamily);
    }
    if (clean(canonicalKey)) {
      clauses.push("canonical_key = ?");
      parameters.push(clean(canonicalKey).toLocaleLowerCase("en-US"));
    }
    const rows = this.database.prepare(`
      SELECT id FROM memory_state_promotion_proposals
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(...parameters, Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100))));
    return rows.map((row) => this.getStatePromotionProposal(normalizedAgentId, row.id));
  },

  resolveStatePromotionProposalRecord({
    agentId,
    proposalId,
    resolution,
    resultMemoryId = null,
    resolvedBy = "human",
    note = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const proposal = this.getStatePromotionProposal(normalizedAgentId, proposalId);
    if (!proposal) throw new Error("State promotion proposal does not exist for this Agent.");
    if (proposal.review_state !== "pending") {
      throw new Error(`State promotion proposal is already ${proposal.review_state}.`);
    }
    const normalizedResolution = clean(resolution);
    if (!["accepted", "dismissed"].includes(normalizedResolution)) {
      throw new Error("Unknown state promotion proposal resolution.");
    }
    const normalizedResultMemoryId = clean(resultMemoryId) || null;
    if (normalizedResolution === "accepted") {
      const result = this.getMemory(normalizedResultMemoryId);
      if (!result || result.agent_id !== normalizedAgentId
        || result.subject_role !== proposal.subject_role
        || result.subject_key !== proposal.subject_key
        || result.canonical_key !== proposal.canonical_key
        || result.state_family !== proposal.state_family
        || result.state_scope_key !== proposal.state_scope_key
        || result.representation_layer !== "established"
        || result.status !== "active") {
        throw new Error("Accepted state promotion requires its exact established result.");
      }
    } else if (normalizedResultMemoryId) {
      throw new Error("Dismissed state promotion cannot reference a result memory.");
    }
    const timestamp = nowIso();
    const update = this.database.prepare(`
      UPDATE memory_state_promotion_proposals
      SET review_state = ?, result_memory_id = ?, resolution_note = ?, resolved_by = ?,
          resolved_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND review_state = 'pending'
    `).run(
      normalizedResolution,
      normalizedResultMemoryId,
      clean(note),
      clean(resolvedBy) || "human",
      timestamp,
      timestamp,
      normalizedAgentId,
      proposal.id,
    );
    if (Number(update.changes || 0) !== 1) {
      throw new Error("State promotion proposal changed while being resolved.");
    }
    return this.getStatePromotionProposal(normalizedAgentId, proposal.id);
  },

  revokeStatePromotionProposalRecord({
    agentId,
    proposalId,
    revokedBy = "human",
    note = "",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const proposal = this.getStatePromotionProposal(normalizedAgentId, proposalId);
    if (!proposal) throw new Error("State promotion proposal does not exist for this Agent.");
    if (proposal.review_state !== "accepted") {
      throw new Error(`Only an accepted state promotion can be revoked; it is ${proposal.review_state}.`);
    }
    const timestamp = nowIso();
    const update = this.database.prepare(`
      UPDATE memory_state_promotion_proposals
      SET review_state = 'revoked', revoked_by = ?, revocation_note = ?,
          revoked_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND review_state = 'accepted'
    `).run(
      clean(revokedBy) || "human",
      clean(note),
      timestamp,
      timestamp,
      normalizedAgentId,
      proposal.id,
    );
    if (Number(update.changes || 0) !== 1) {
      throw new Error("State promotion proposal changed while being revoked.");
    }
    return this.getStatePromotionProposal(normalizedAgentId, proposal.id);
  },
};

export const canonicalStateMethods = {
  getCurrentCanonicalMemory({
    agentId,
    subjectRole,
    subjectKey,
    canonicalKey,
    representationLayer = "",
    stateFamily = "",
    stateScopeKey = ROOT_STATE_SCOPE_KEY,
    reality = "",
    worldId = "",
    worldFrame = "",
    includePending = false,
    includeHistorical = false,
    includeDisputed = false,
    excludeMemoryId = "",
  }) {
    const normalizedRepresentationLayer = clean(representationLayer);
    const normalizedStateFamily = clean(stateFamily);
    const normalizedStateScopeKey = clean(stateScopeKey) || ROOT_STATE_SCOPE_KEY;
    const world = reality || worldId || worldFrame ? memoryWorldScope({ reality, worldId: worldId || undefined, worldFrame: worldFrame || undefined }) : null;
    if (normalizedRepresentationLayer && !REPRESENTATION_LAYERS.includes(normalizedRepresentationLayer)) {
      throw new Error("Current canonical memory representationLayer is invalid.");
    }
    if (normalizedStateFamily && !MEMORY_STATE_FAMILY_STORAGE_VALUES.includes(normalizedStateFamily)) {
      throw new Error("Current canonical memory stateFamily is invalid.");
    }
    if (!isValidStateScopeKey(normalizedStateScopeKey)
      || normalizedStateScopeKey === NON_STATE_SCOPE_KEY) {
      throw new Error("Current canonical memory stateScopeKey is invalid.");
    }
    const representationFilter = normalizedRepresentationLayer ? "AND representation_layer = ?" : "";
    const stateFamilyFilter = normalizedStateFamily ? "AND state_family = ?" : "";
    const worldFilter = world ? "AND memory_worlds_compatible(reality, world_id, world_frame, ?, ?, ?)" : "";
    const disputed = includeDisputed ? `OR ${currentDisputeAnchorSql()}` : '';
    const current = normalizeNode(this.database.prepare(`
      SELECT * FROM memory_nodes
      WHERE agent_id = ?
        AND subject_role = ?
        AND subject_key = ?
        AND canonical_key = ?
        ${representationFilter}
        ${stateFamilyFilter}
        ${worldFilter}
        AND state_scope_key = ?
        AND id <> ?
        AND COALESCE(json_extract(metadata_json, '$.memoryDisputeSide'), 0) = 0
        AND (status = 'active' ${disputed} ${includePending ? `OR (
          status <> 'deleted' AND representation_layer = 'reported' AND (
            (layer = 'provisional' AND json_extract(metadata_json, '$.reviewState') = 'pending'
              AND (COALESCE(json_extract(metadata_json, '$.reportedStateAction'), 'create')
                IN ('create', 'supersede', 'pause', 'resume', 'narrow_scope')
                OR (json_extract(metadata_json, '$.reportedStateAction')='progress_update' AND state_phase='in_progress')))
            OR EXISTS (SELECT 1 FROM memory_reported_state_proposals proposal
              WHERE proposal.agent_id = memory_nodes.agent_id AND proposal.review_state = 'pending'
                AND json_type(proposal.metadata_json, '$.reportedPreferenceApplication') IS NULL
                AND proposal.id = json_extract(memory_nodes.metadata_json, '$.reportedStateTransitionId'))
          ))` : ""} ${includeHistorical ? "OR (status = 'superseded' AND layer <> 'provisional')" : ""})
      ORDER BY CASE WHEN status = 'active' ${disputed} OR layer = 'provisional' THEN 0 ELSE 1 END,
        COALESCE(valid_from, known_at, event_start,
          CASE WHEN COALESCE(json_extract(metadata_json, '$.sourceTimeKnown'), 1) = 0 THEN '' ELSE recorded_at END) DESC,
        updated_at DESC
      LIMIT 1
    `).get(
      agentId,
      subjectRole,
      subjectKey,
      canonicalKey,
      ...(normalizedRepresentationLayer ? [normalizedRepresentationLayer] : []),
      ...(normalizedStateFamily ? [normalizedStateFamily] : []),
      ...(world ? [world.reality, world.worldId, world.worldFrame] : []),
      normalizedStateScopeKey,
      clean(excludeMemoryId),
    ));
    const sourceView = executionEventSourceView(this, clean(agentId));
    if (sourceView && current && !sourceView.allows(current)) {
      throw Object.assign(new Error('Current canonical state awaits an eligible source scope.'), { code: 'EVENT_SOURCE_TASK_DEFERRED' });
    }
    return current;
  },

  listCanonicalStateHistory({
    agentId,
    subjectRole,
    subjectKey,
    canonicalKey,
    reality = "",
    worldId = "",
    worldFrame = "",
    representationLayer = "",
    stateFamily = "",
    stateScopeKey = ROOT_STATE_SCOPE_KEY,
    includeDeleted = false,
  }) {
    const world = reality || worldId || worldFrame ? memoryWorldScope({ reality, worldId: worldId || undefined, worldFrame: worldFrame || undefined }) : null;
    const normalizedRepresentationLayer = clean(representationLayer);
    const normalizedStateFamily = clean(stateFamily);
    const normalizedStateScopeKey = clean(stateScopeKey) || ROOT_STATE_SCOPE_KEY;
    if (normalizedRepresentationLayer && !REPRESENTATION_LAYERS.includes(normalizedRepresentationLayer)) {
      throw new Error("Canonical history representationLayer is invalid.");
    }
    if (normalizedStateFamily && !MEMORY_STATE_FAMILY_STORAGE_VALUES.includes(normalizedStateFamily)) {
      throw new Error("Canonical history stateFamily is invalid.");
    }
    if (!isValidStateScopeKey(normalizedStateScopeKey)
      || normalizedStateScopeKey === NON_STATE_SCOPE_KEY) {
      throw new Error("Canonical history stateScopeKey is invalid.");
    }
    const statusFilter = includeDeleted ? "" : "AND status <> 'deleted'";
    const worldFilter = world ? "AND memory_worlds_compatible(reality, world_id, world_frame, ?, ?, ?)" : "";
    const representationFilter = normalizedRepresentationLayer ? "AND representation_layer = ?" : "";
    const stateFamilyFilter = normalizedStateFamily ? "AND state_family = ?" : "";
    return this.database.prepare(`
      SELECT * FROM memory_nodes
      WHERE agent_id = ?
        AND subject_role = ?
        AND subject_key = ?
        AND canonical_key = ?
        ${worldFilter}
        ${representationFilter}
        ${stateFamilyFilter}
        AND state_scope_key = ?
        ${statusFilter}
      ORDER BY COALESCE(
          valid_from,
          known_at,
          event_start,
          CASE WHEN COALESCE(json_extract(metadata_json, '$.sourceTimeKnown'), 1) = 0 THEN '' ELSE recorded_at END
        ) DESC,
        CASE WHEN COALESCE(json_extract(metadata_json, '$.sourceTimeKnown'), 1) = 0 THEN '' ELSE updated_at END DESC,
        id ASC
    `).all(
      agentId,
      subjectRole,
      subjectKey,
      canonicalKey,
      ...(world ? [world.reality, world.worldId, world.worldFrame] : []),
      ...(normalizedRepresentationLayer ? [normalizedRepresentationLayer] : []),
      ...(normalizedStateFamily ? [normalizedStateFamily] : []),
      normalizedStateScopeKey,
    ).map(normalizeNode);
  },

  listCurrentScopedExceptions({ agentId, rootMemoryId } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedRootMemoryId = clean(rootMemoryId);
    const root = this.getMemory(normalizedRootMemoryId);
    if (!root || root.agent_id !== normalizedAgentId
      || !isCurrentStateVersion(root)
      || root.state_scope_key !== ROOT_STATE_SCOPE_KEY) {
      return [];
    }
    return this.database.prepare(`
      SELECT exception.*
      FROM memory_edges AS edge
      JOIN memory_nodes AS exception
        ON exception.agent_id = edge.agent_id AND exception.id = edge.from_memory_id
      WHERE edge.agent_id = ?
        AND edge.to_memory_id = ?
        AND edge.relation = 'scoped_exception_to'
        AND (exception.status = 'active' OR ${currentDisputeAnchorSql('exception')})
        AND exception.state_scope_key LIKE 'scope:%'
        AND exception.subject_role = ?
        AND exception.subject_key = ?
        AND exception.canonical_key = ?
        AND exception.representation_layer = ?
        AND exception.state_family = ?
      ORDER BY COALESCE(
          exception.valid_from,
          exception.known_at,
          CASE WHEN COALESCE(json_extract(exception.metadata_json, '$.sourceTimeKnown'), 1) = 0 THEN '' ELSE exception.recorded_at END
        ) DESC,
        CASE WHEN COALESCE(json_extract(exception.metadata_json, '$.sourceTimeKnown'), 1) = 0 THEN '' ELSE exception.updated_at END DESC,
        exception.id ASC
    `).all(
      normalizedAgentId,
      root.id,
      root.subject_role,
      root.subject_key,
      root.canonical_key,
      root.representation_layer,
      root.state_family,
    ).map(normalizeNode).filter(memory => memoryWorldsCompatible(root, memory, { allowRealSpaces: true }));
  },
};

function normalizeStateCalendarValue(value) {
  const text = clean(value);
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/u.test(text)) return isValidCalendarDate(text) ? text : null;
  const date = new Date(text);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function calendarOrderBefore(earlier, later) {
  if (!earlier || !later) return false;
  const earlierDate = isValidCalendarDate(earlier);
  const laterDate = isValidCalendarDate(later);
  if (earlierDate && laterDate) return earlier < later;
  if (!earlierDate && !laterDate) return Date.parse(earlier) < Date.parse(later);
  return earlier.slice(0, 10) < later.slice(0, 10);
}

export const stateTransitionMethods = {
  closeCurrentMemoryState({ agentId, memoryId, validTo, allowPending = false }) {
    const normalizedAgentId = clean(agentId);
    const normalizedMemoryId = clean(memoryId);
    const normalizedValidTo = clean(validTo);
    const memory = this.getMemory(normalizedMemoryId);
    if (!memory || memory.agent_id !== normalizedAgentId) {
      throw new Error("Closing a memory state requires a memory from the same Agent.");
    }
    const pending = allowPending && memory.layer === "provisional"
      && memory.status === "archived" && memory.metadata?.reviewState === "pending";
    if (memory.status !== "active" && !isCurrentDisputeAnchor(memory) && !pending) {
      throw new Error("Only an active current memory state can be closed.");
    }
    let storedValidTo = null;
    if (validTo !== null && validTo !== undefined) {
      storedValidTo = normalizeStateCalendarValue(normalizedValidTo);
      if (!storedValidTo) {
        throw new Error("Closing a memory state requires a valid validTo timestamp.");
      }
      if (memory.valid_from && calendarOrderBefore(storedValidTo, memory.valid_from)) {
        throw new Error("A memory state cannot close before its validity begins.");
      }
    }
    return withEmbeddingInputMutation(this, [normalizedMemoryId], () => {
      const result = this.database.prepare(`
        UPDATE memory_nodes
        SET status = 'superseded', temporal_state = 'historical', valid_to = ?, updated_at = ?
        WHERE agent_id = ? AND id = ? AND status = ?
      `).run(storedValidTo, nowIso(), normalizedAgentId, normalizedMemoryId, memory.status);
      if (Number(result.changes || 0) !== 1) {
        throw new Error("Current memory state changed while it was being closed.");
      }
      this.syncSearch(normalizedMemoryId);
      if (ownsPersonFacts(memory)) this.queuePersonProjection({ factId: normalizedMemoryId });
      refreshMemoryDisputes(this, normalizedAgentId, [normalizedMemoryId]);
      return this.getMemory(normalizedMemoryId);
    });
  },

  closeReportedMemoryState({
    agentId,
    memoryId,
    stateFamily,
    statePhase,
    temporalState,
    status = "superseded",
    validTo,
    allowPending = false,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedMemoryId = clean(memoryId);
    const normalizedFamily = clean(stateFamily);
    const normalizedPhase = clean(statePhase);
    const normalizedTemporalState = clean(temporalState);
    const normalizedStatus = clean(status);
    const normalizedValidTo = clean(validTo);
    const memory = this.getMemory(normalizedMemoryId);
    if (!memory || memory.agent_id !== normalizedAgentId
      || memory.representation_layer !== "reported"
      || memory.state_family !== normalizedFamily) {
      throw new Error("Closing a reported state requires the exact reviewed memory target.");
    }
    const pending = allowPending && memory.layer === "provisional"
      && memory.status === "archived" && memory.metadata?.reviewState === "pending";
    if (memory.status !== "active" && !isCurrentDisputeAnchor(memory) && !pending) {
      throw new Error("Only an active reported state can be closed.");
    }
    if (!MEMORY_STATE_PHASES.includes(normalizedPhase)
      || ["not_applicable", "unspecified", "active", "paused"].includes(normalizedPhase)) {
      throw new Error("Closing a reported state requires a terminal state phase.");
    }
    if (!TEMPORAL_STATES.includes(normalizedTemporalState)
      || ["current", "planned", "in_progress", "timeless", "unknown"].includes(normalizedTemporalState)) {
      throw new Error("Closing a reported state requires a terminal temporal state.");
    }
    if (!["superseded", "disputed"].includes(normalizedStatus)) {
      throw new Error("Closing a reported state requires a historical or disputed status.");
    }
    let storedValidTo = null;
    if (validTo !== null && validTo !== undefined) {
      storedValidTo = normalizeStateCalendarValue(normalizedValidTo);
      if (!storedValidTo) {
        throw new Error("Closing a reported state requires a valid validity end.");
      }
      if (memory.valid_from && calendarOrderBefore(storedValidTo, memory.valid_from)) {
        throw new Error("A reported state cannot close before its validity begins.");
      }
    }
    return withEmbeddingInputMutation(this, [normalizedMemoryId], () => {
      const result = this.database.prepare(`
        UPDATE memory_nodes
        SET status = ?, temporal_state = ?, state_phase = ?, valid_to = ?, updated_at = ?
        WHERE agent_id = ? AND id = ? AND status = ?
          AND representation_layer = 'reported' AND state_family = ?
      `).run(
        normalizedStatus,
        normalizedTemporalState,
        normalizedPhase,
        storedValidTo,
        nowIso(),
        normalizedAgentId,
        normalizedMemoryId,
        memory.status,
        normalizedFamily,
      );
      if (Number(result.changes || 0) !== 1) {
        throw new Error("Reported state changed while it was being closed.");
      }
      this.syncSearch(normalizedMemoryId);
      if (ownsPersonFacts(memory)) this.queuePersonProjection({ factId: normalizedMemoryId });
      refreshMemoryDisputes(this, normalizedAgentId, [normalizedMemoryId]);
      return this.getMemory(normalizedMemoryId);
    });
  },

  restoreReportedStateTransition({ agentId, proposalId, memoryId, before, applied, reapply = false, preserveSuspension = false,
    actor = "human", reason = "" }) {
    const memory = this.getMemory(memoryId);
    if (!memory || memory.agent_id !== clean(agentId)) return null;
    const suspendedStatus = preserveSuspension && memory.status === 'deleted' && memory.metadata?.reportedStateSuspendedStatus;
    if (memory.status === 'deleted' && !suspendedStatus) return null;
    const after = { ...applied, transitionId: proposalId };
    const [expected, target] = reapply ? [before, after] : [after, before];
    const statusOf = snapshot => snapshot.layer === 'provisional' && snapshot.status === 'archived'
      && memory.layer !== 'provisional' ? 'active' : snapshot.status;
    // A later transition or manual edit owns the state now; never overwrite it.
    const lifecycleStatus = isCurrentDisputeAnchor(memory) ? 'active' : suspendedStatus || memory.status;
    if ((memory.metadata?.reportedStateTransitionId || '') !== expected.transitionId || lifecycleStatus !== statusOf(expected)
      || ["state_phase", "temporal_state", "valid_to"].some(key => memory[key] !== expected[key])) return null;
    const current = !suspendedStatus && this.getCurrentCanonicalMemory({
      ...memoryWorldScope(memory), agentId, subjectRole: memory.subject_role,
      subjectKey: memory.subject_key, canonicalKey: memory.canonical_key,
      representationLayer: memory.representation_layer, stateFamily: memory.state_family, stateScopeKey: memory.state_scope_key,
      includePending: true, includeDisputed: true, excludeMemoryId: memory.id });
    // Pending comparison can also return the historical row already closed by
    // this predecessor. That row does not occupy another current slot.
    if (current && !(current.status === 'superseded' && current.metadata?.reportedStateTransitionId
      && current.metadata.reportedStateTransitionId === memory.metadata?.reportedStateProposalId)) return null;
    const organizationBefore = readOrganizationInput(this, agentId, [memory.id]);
    const metadata = { ...memory.metadata };
    delete metadata.reportedStateTransitionId;
    if (target.transitionId) metadata.reportedStateTransitionId = target.transitionId;
    if (suspendedStatus) metadata.reportedStateSuspendedStatus = statusOf(target);
    return withEmbeddingInputMutation(this, [memory.id], () => {
      this.database.prepare(`UPDATE memory_nodes
        SET status = ?, state_phase = ?, temporal_state = ?, valid_to = ?, metadata_json = ?, updated_at = ?
        WHERE agent_id = ? AND id = ?`).run(suspendedStatus ? 'deleted' : statusOf(target), target.state_phase, target.temporal_state, target.valid_to,
          json(metadata, {}), nowIso(), clean(agentId), memory.id);
      this.syncSearch(memory.id);
      if (ownsPersonFacts(memory)) this.queuePersonProjection({ factId: memory.id });
      refreshMemoryDisputes(this, agentId, [memory.id]);
      finishOrganizationInputMutation(this, { agentId, before: organizationBefore });
      const restored = this.getMemory(memory.id);
      this.recordMutation({ agentId, memoryId: memory.id, action: "edit", actor, reason, before: memory, after: restored });
      return restored;
    });
  },
};
