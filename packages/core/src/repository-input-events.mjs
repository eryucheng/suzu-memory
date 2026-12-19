import { retirePendingMemoryMaintenanceTasks } from './maintenance-tasks.mjs';
import { reportedStateSourceFingerprint, invalidateReportedPreferenceEvidence } from "./reported-state-policy.mjs";
import { reconcileReportedStateEvidence } from './reported-state-evidence.mjs';
import { invalidateStateEvidenceMemories, stateEvidenceSourceVersion } from './state-evidence-memory.mjs';
import { createHash, randomUUID } from "node:crypto";
import { withEmbeddingInputMutation } from './embedding-invalidation.mjs';
import {
  invalidateEventContinuity,
  queueEventGoalEvaluations,
  revalidateEventGoalEvaluations,
  bindEventContradictionRationale,
} from './event-continuity-policy.mjs';
import { finishOrganizationInputMutation } from './organization-invalidation.mjs';
import { readOrganizationInput } from './organization-input.mjs';
import { MODEL_TOKEN_BUDGETS, countInputEventTokens, fittingPrefix } from './model-token-budget.mjs';
import { retireRedundantEventAssociations } from './association-graph.mjs';
import { isCurrentDisputeAnchor, recordMemoryDispute, refreshMemoryDisputes } from './memory-disputes.mjs';
import { advanceEventSourceEpoch } from './event-source-state.mjs';
import {
  currentEventSourceExecution,
  executionEventSourceView,
  assertEventSourceExecutionCurrent,
} from './event-source-execution.mjs';
import { observedPersonSourceVersion, personFactSourceVersion } from './person-storage.mjs';
import { listNonHostPersonEntityIdsForMemories, queueNonHostPersonEntitiesForMemories } from './person-projection.mjs';
import {
  isValidZonedTimestamp,
  normalizeCalendarTimeValue,
  sourceCalendarTimeKnown,
  UNKNOWN_CALENDAR_TIME,
} from './calendar-time.mjs';
import {
  compareEventSourceCoordinates,
  eventSourceCoordinate,
} from './event-source-contract.mjs';
import { SOURCE_AUTHORITIES, WORLD_FRAMES, memoryWorldsCompatible } from "./ontology.mjs";
import {
  clean,
  nowIso,
  json,
  canonicalJsonValue,
  canonicalJson,
  canonicalHash,
  parseJson,
  bounded,
  cleanStringList,
  stableId,
  normalizeNode,
  normalizeSource,
  normalizeInputEvent,
  normalizeInputEventRevision,
} from './repository-shared.mjs';
import { normalizeEntity } from './repository-people.mjs';

const currentReviewSource = `source.lifecycle = 'active' AND (
  NOT EXISTS (SELECT 1 FROM memory_sources original WHERE original.source_id = source.id AND original.relation = 'verbatim')
  OR EXISTS (SELECT 1 FROM memory_sources original JOIN memory_nodes utterance ON utterance.id = original.memory_id
    WHERE original.source_id = source.id AND original.relation = 'verbatim'
      AND utterance.status = 'active' AND utterance.content = source.content)
)`;

function diagnosticWarningKey(warning) {
  if (!warning || typeof warning !== 'object') return '';
  return JSON.stringify([
    clean(warning.code),
    clean(warning.eventId),
    clean(warning.participantKind),
    clean(warning.participantId),
    clean(warning.reason),
  ]);
}

function mergeEventSourceDiagnostics(existingMetadata, incomingMetadata) {
  const incomingWarnings = Array.isArray(incomingMetadata?.eventSourceDiagnostics?.warnings)
    ? incomingMetadata.eventSourceDiagnostics.warnings
    : [];
  if (!incomingWarnings.length) return null;
  const existingWarnings = Array.isArray(existingMetadata?.eventSourceDiagnostics?.warnings)
    ? existingMetadata.eventSourceDiagnostics.warnings
    : [];
  const merged = [...existingWarnings];
  const seen = new Set(existingWarnings.map(diagnosticWarningKey).filter(Boolean));
  let added = false;
  for (const warning of incomingWarnings) {
    const key = diagnosticWarningKey(warning);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(warning);
    added = true;
  }
  if (!added) return null;
  return {
    ...(existingMetadata || {}),
    eventSourceDiagnostics: {
      ...(existingMetadata?.eventSourceDiagnostics && typeof existingMetadata.eventSourceDiagnostics === 'object'
        ? existingMetadata.eventSourceDiagnostics
        : {}),
      warnings: merged,
    },
  };
}

function normalizeInputEventHashMetadata(occurredAt, rawMetadata) {
  const {
    suzuMemoryProcessing: _processing,
    eventSourceMigration: _migration,
    eventSourceDiagnostics: _diagnostics,
    ...metadata
  } = rawMetadata || {};
  const defaultTimestampTime = isValidZonedTimestamp(occurredAt)
    && (metadata.sourceTimeKnown === undefined || metadata.sourceTimeKnown === true)
    && (metadata.sourceTimePrecision === undefined || metadata.sourceTimePrecision === 'timestamp')
    && metadata.timelineOrder !== 'synthetic-only';
  if (defaultTimestampTime) {
    delete metadata.sourceTimeKnown;
    delete metadata.sourceTimePrecision;
  }
  return metadata;
}

export function inputEventContentHash(event) {
  const metadata = normalizeInputEventHashMetadata(event.occurred_at, event.metadata);
  return canonicalHash({ protocolVersion: Number(event.protocol_version), eventType: event.event_type,
    actor: { role: event.actor_role, key: event.actor_key }, participants: event.participants,
    world: { id: event.world_id, frame: event.world_frame }, occurredAt: event.occurred_at,
    knownAt: event.known_at, content: event.content, source: event.source, metadata });
}

const V2_SOURCE_ORDER_EXPRESSIONS = Object.freeze([
  "json_extract(metadata_json, '$.eventSource.experienceRef.experienceSequence')",
  "json_extract(metadata_json, '$.eventSource.experienceRef.itemIndex')",
  "json_extract(metadata_json, '$.eventSource.commitSequence')",
  "COALESCE(json_extract(metadata_json, '$.suzuMemoryFragment.index'), 0)",
  'external_id',
]);

const V1_SOURCE_ORDER_EXPRESSIONS = Object.freeze([
  "COALESCE(json_extract(metadata_json, '$.eventSource.observation.commitSequence'), json_extract(metadata_json, '$.eventSource.commitSequence'))",
  "json_extract(metadata_json, '$.eventSource.commitSequence')",
  "COALESCE(json_extract(metadata_json, '$.suzuMemoryFragment.index'), 0)",
  'external_id',
]);

function sourceCursorTuple(event, version) {
  const coord = eventSourceCoordinate(event);
  if (!coord) return null;
  if (version === 2) {
    return [coord.experienceSequence, coord.itemIndex, coord.commitSequence, coord.fragmentIndex, coord.externalId];
  }
  return [coord.effectiveCommitSequence, coord.commitSequence, coord.fragmentIndex, coord.externalId];
}

function appendScopedSourceOrderClauses(clauses, parameters, { sourceScope, beforeSourceEvent = null, afterSourceEvent = null }) {
  if (!sourceScope) return null;
  const isV2 = sourceScope.version === 2;
  const expressions = isV2 ? V2_SOURCE_ORDER_EXPRESSIONS : V1_SOURCE_ORDER_EXPRESSIONS;
  clauses.push("lifecycle = 'active'", 'protocol_version = 2');
  if (isV2) {
    clauses.push(
      "json_extract(metadata_json, '$.eventSource.version') = 2",
      "json_extract(metadata_json, '$.eventSource.owner') = ?",
      "json_extract(metadata_json, '$.eventSource.agentGeneration') = ?",
    );
    parameters.push(sourceScope.owner, sourceScope.agentGeneration);
    const beforeTuple = beforeSourceEvent ? sourceCursorTuple(beforeSourceEvent, 2) : null;
    const afterTuple = afterSourceEvent ? sourceCursorTuple(afterSourceEvent, 2) : null;
    if (afterTuple && afterTuple[0] > sourceScope.clearedThroughExperienceSequence) {
      clauses.push(`${expressions[0]} >= ?`);
      parameters.push(afterTuple[0]);
    } else {
      clauses.push(`${expressions[0]} > ?`);
      parameters.push(sourceScope.clearedThroughExperienceSequence);
    }
    const upperBound = beforeTuple
      ? Math.min(sourceScope.experienceUpperBound, beforeTuple[0])
      : sourceScope.experienceUpperBound;
    clauses.push(`${expressions[0]} <= ?`);
    parameters.push(upperBound);
    if (beforeTuple) {
      clauses.push(`(${expressions.join(', ')}) < (?, ?, ?, ?, ?)`);
      parameters.push(...beforeTuple);
    }
    if (afterTuple) {
      clauses.push(`(${expressions.join(', ')}) > (?, ?, ?, ?, ?)`);
      parameters.push(...afterTuple);
    }
  } else {
    clauses.push(
      "json_extract(metadata_json, '$.eventSource.version') = 1",
      "json_extract(metadata_json, '$.eventSource.owner') = ?",
    );
    parameters.push(sourceScope.owner);
    const beforeTuple = beforeSourceEvent ? sourceCursorTuple(beforeSourceEvent, 1) : null;
    const afterTuple = afterSourceEvent ? sourceCursorTuple(afterSourceEvent, 1) : null;
    if (afterTuple) {
      clauses.push(`${expressions[0]} >= ?`);
      parameters.push(afterTuple[0]);
    }
    const upperBound = beforeTuple
      ? Math.min(sourceScope.eventUpperBound, beforeTuple[0])
      : sourceScope.eventUpperBound;
    clauses.push(`${expressions[0]} <= ?`);
    parameters.push(upperBound);
    if (beforeTuple) {
      clauses.push(`(${expressions.join(', ')}) < (?, ?, ?, ?)`);
      parameters.push(...beforeTuple);
    }
    if (afterTuple) {
      clauses.push(`(${expressions.join(', ')}) > (?, ?, ?, ?)`);
      parameters.push(...afterTuple);
    }
  }
  clauses.push('memory_input_source_eligible(protocol_version, lifecycle, event_type, actor_key, metadata_json, ?)');
  parameters.push(JSON.stringify(sourceScope));
  return expressions;
}

function inputEventFragment(event) {
  const raw = event?.metadata?.suzuMemoryFragment;
  if (raw === undefined || raw === null) return null;
  const descriptor = {
    parentEventId: clean(raw.parentEventId),
    index: Number(raw.index),
    count: Number(raw.count),
    originalCharacters: Number(raw.originalCharacters),
    startCharacter: Number(raw.startCharacter),
    endCharacter: Number(raw.endCharacter),
  };
  const contentCharacters = String(event?.content?.text ?? "").length;
  const valid = descriptor.parentEventId
    && Number.isInteger(descriptor.index)
    && Number.isInteger(descriptor.count)
    && descriptor.index >= 1
    && descriptor.count >= 2
    && descriptor.index <= descriptor.count
    && Number.isInteger(descriptor.originalCharacters)
    && descriptor.originalCharacters > 0
    && Number.isInteger(descriptor.startCharacter)
    && descriptor.startCharacter >= 0
    && Number.isInteger(descriptor.endCharacter)
    && descriptor.endCharacter > descriptor.startCharacter
    && descriptor.endCharacter <= descriptor.originalCharacters
    && descriptor.endCharacter - descriptor.startCharacter === contentCharacters;
  return { ...descriptor, valid: Boolean(valid) };
}

const plainObject = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});

function inputEventTurnKey(event) {
  const unitId = clean(event?.metadata?.memoryWindow?.unitId);
  if (unitId) return `unit:${unitId}`;
  const host = event?.metadata?.host;
  return clean(host?.turnId) ? `host:${clean(host?.id)}:${clean(host?.sessionId)}:${clean(host?.turnId)}` : null;
}

function trimTrailingSplitTurn(groups, remainingTurnKeys) {
  const tailTurnKey = groups.length > 1 && remainingTurnKeys.size ? groups.at(-1)?.turnKey : null;
  if (!tailTurnKey || !remainingTurnKeys.has(tailTurnKey)) return groups;
  let end = groups.length;
  while (end > 0 && groups[end - 1].turnKey === tailTurnKey) end -= 1;
  return end > 0 ? groups.slice(0, end) : groups;
}

function normalizeInputBatch(row) {
  if (!row) return null;
  return {
    ...row,
    event_count: Number(row.event_count),
    input_character_count: Number(row.input_character_count || 0),
    eventIds: parseJson(row.event_ids_json, []),
    output: parseJson(row.output_json, {}),
  };
}

export function normalizeIngestionDecision(row) {
  if (!row) return null;
  return {
    ...row,
    reasonCodes: parseJson(row.reason_codes_json, []),
    candidate: parseJson(row.candidate_json, {}),
    sourceRefs: parseJson(row.source_refs_json, []),
    sourceIds: parseJson(row.source_ids_json, []),
    resolvedCandidate: parseJson(row.resolved_candidate_json, {}),
  };
}

function clearExtractionLimitMetadata(metadata) {
  const processing = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata.suzuMemoryProcessing : null;
  if (!processing || typeof processing !== 'object' || Array.isArray(processing)
    || !Object.hasOwn(processing, 'extractionMaximumMessages')) {
    return null;
  }
  const { extractionMaximumMessages: _limit, ...restProcessing } = processing;
  if (Object.keys(restProcessing).length) return { ...metadata, suzuMemoryProcessing: restProcessing };
  const { suzuMemoryProcessing: _removed, ...restMetadata } = metadata;
  return restMetadata;
}

function updateProcessingInputEvent(database, { agentId, batchId, id = null, status, nextBatchId = batchId,
  lastError = '', disposition, metadata = null, updatedAt }) {
  const params = [status, nextBatchId, lastError, disposition, metadata ? canonicalJson(metadata, {}) : null, updatedAt, agentId, batchId];
  if (id) params.push(id);
  database.prepare(`UPDATE memory_input_events
    SET status = ?, batch_id = ?, last_error = ?, processing_disposition = ?,
        metadata_json = COALESCE(?, metadata_json), updated_at = ?
    WHERE agent_id = ? AND batch_id = ? AND status = 'processing'${id ? ' AND id = ?' : ''}`).run(...params);
}

export const inputEventMethods = {
  upsertSource({
    id = "",
    agentId,
    sourceKind,
    sourceLocator = "",
    externalId,
    occurredAt = null,
    knownAt = occurredAt,
    recordedAt = nowIso(),
    speaker = "",
    worldId = "primary",
    worldFrame = "unknown",
    content,
    metadata = {},
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedKind = clean(sourceKind);
    const normalizedExternalId = clean(externalId);
    const normalizedWorldId = clean(worldId) || "primary";
    const normalizedWorldFrame = clean(worldFrame) || "unknown";
    const normalizedContent = String(content ?? "");
    if (!normalizedAgentId || !normalizedKind || !normalizedExternalId) {
      throw new Error("Source requires agentId, sourceKind, and externalId.");
    }
    if (!normalizedContent.trim()) throw new Error("Source content cannot be empty.");
    if (!WORLD_FRAMES.includes(normalizedWorldFrame)) {
      throw new Error("Source worldFrame is invalid.");
    }

    const sourceId = clean(id) || stableId(
      "src",
      normalizedAgentId,
      normalizedKind,
      normalizedExternalId,
    );
    return this.transaction(() => {
      const previous = this.getSourceByExternalId(normalizedAgentId, normalizedKind, normalizedExternalId);
      const memoryIds = previous ? this.database.prepare('SELECT DISTINCT memory_id FROM memory_sources WHERE source_id = ?')
        .all(previous.id).map(row => row.memory_id) : [];
      const organizationBefore = memoryIds.length ? readOrganizationInput(this, normalizedAgentId, memoryIds) : null;
      const createdAt = nowIso();
      const contentHash = createHash("sha256").update(normalizedContent).digest("hex");
      const sourceTimeKnown = sourceCalendarTimeKnown({ metadata });
      const storedOccurredAt = sourceTimeKnown ? (occurredAt || null) : null;
      const storedKnownAt = sourceTimeKnown ? (knownAt || occurredAt || recordedAt) : null;
      const nextSource = { ...previous, content_hash: contentHash, occurred_at: storedOccurredAt,
        known_at: storedKnownAt, speaker: clean(speaker),
        world_id: normalizedWorldId, world_frame: normalizedWorldFrame, metadata };
      const versionChanged = previous && personFactSourceVersion(previous) !== personFactSourceVersion(nextSource);
      const sourceMetadata = versionChanged || previous?.metadata.personSourceRevised
        ? { ...metadata, personSourceRevised: true } : metadata;
      this.database.prepare(`
        INSERT INTO source_records (
          id, agent_id, source_kind, source_locator, external_id,
          occurred_at, known_at, recorded_at, speaker, world_id, world_frame, content, content_hash,
          metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id, source_kind, external_id) DO UPDATE SET
          source_locator = excluded.source_locator,
          occurred_at = excluded.occurred_at,
          known_at = excluded.known_at,
          recorded_at = excluded.recorded_at,
          speaker = excluded.speaker,
          world_id = excluded.world_id,
          world_frame = excluded.world_frame,
          content = excluded.content,
          content_hash = excluded.content_hash,
          metadata_json = excluded.metadata_json
      `).run(
        sourceId,
        normalizedAgentId,
        normalizedKind,
        clean(sourceLocator),
        normalizedExternalId,
        storedOccurredAt,
        storedKnownAt,
        recordedAt,
        clean(speaker),
        normalizedWorldId,
        normalizedWorldFrame,
        normalizedContent,
        contentHash,
        json(sourceMetadata, {}),
        createdAt,
      );
      const source = this.getSourceByExternalId(
        normalizedAgentId,
        normalizedKind,
        normalizedExternalId,
      );
      let continuityMemoryIds = [];
      if (memoryIds.length && reportedStateSourceFingerprint(previous) !== reportedStateSourceFingerprint(source)) {
        invalidateReportedPreferenceEvidence(this, { agentId: normalizedAgentId, memoryIds, sourceId: source.id });
        continuityMemoryIds = this.invalidateSourceDerivatives(normalizedAgentId, [source.id], memoryIds);
      } else if (memoryIds.length) {
        if (versionChanged) reconcileReportedStateEvidence(this, { agentId: normalizedAgentId, sourceIds: [source.id] });
        if (canonicalJson(stateEvidenceSourceVersion(previous)) !== canonicalJson(stateEvidenceSourceVersion(source))) {
          invalidateStateEvidenceMemories(this, { agentId: normalizedAgentId, sourceIds: [source.id] });
        }
        if (versionChanged || previous?.lifecycle !== source.lifecycle || previous?.content !== source.content) {
          queueNonHostPersonEntitiesForMemories(this, normalizedAgentId, memoryIds);
        }
      }
      if (organizationBefore) finishOrganizationInputMutation(this, { agentId: normalizedAgentId, before: organizationBefore,
        enqueue: true, continuityMemoryIds });
      return source;
    });
  },

  getSource(id) {
    return normalizeSource(
      this.database.prepare("SELECT * FROM source_records WHERE id = ?").get(id),
    );
  },

  isCurrentReviewSource(agentId, sourceId) {
    return Boolean(this.database.prepare(`SELECT 1 FROM source_records source
      WHERE source.agent_id = ? AND source.id = ? AND (${currentReviewSource})`).get(clean(agentId), clean(sourceId)));
  },

  /** Called in the source mutation's transaction. The ordinary memory may
   * still have independent evidence after these particular sources change. */
  invalidateSourceDerivatives(agentId, sourceIds, memoryIds) {
    reconcileReportedStateEvidence(this, { agentId, sourceIds });
    invalidateStateEvidenceMemories(this, { agentId, sourceIds });
    if (memoryIds.length) queueNonHostPersonEntitiesForMemories(this, agentId, memoryIds);
    refreshMemoryDisputes(this, agentId);
    const continuities = new Set();
    const changedSources = new Set(sourceIds);
    for (const id of memoryIds) {
      const memory = this.getMemory(id);
      if (memory && memory.status !== 'deleted' && changedSources.has(memory.metadata?.eventTimeSourceId)) {
        withEmbeddingInputMutation(this, [id], () => this.database.prepare(`
          UPDATE memory_nodes SET event_date = NULL, event_start = NULL, event_end = NULL,
            metadata_json = json_remove(metadata_json, '$.eventTimeSourceId', '$.eventTimeRange', '$.expectedDate', '$.expectedStart', '$.expectedEnd', '$.expectedTimeRange'), updated_at = ?
          WHERE id = ? AND agent_id = ?
        `).run(nowIso(), id, agentId), { utteranceNeighbors: true });
        this.syncSearch(id);
      }
      if (memory?.kind === 'event') {
        for (const affected of invalidateEventContinuity(this, { agentId, memoryId: id, sourceIds })) continuities.add(affected);
      } else if (memory?.layer === 'provisional' && memory.metadata?.ingestionDecisionId && memory.status !== 'deleted') {
        this.updateMemoryStatus(id, 'deleted');
        retirePendingMemoryMaintenanceTasks(this, { agentId, memoryId: id });
      }
    }
    const requests = this.database.prepare(`SELECT DISTINCT request.id FROM memory_state_analysis_requests request
      JOIN memory_state_analysis_request_sources link ON link.request_id = request.id AND link.agent_id = request.agent_id
      JOIN source_records source ON source.id = link.source_id AND source.lifecycle <> 'active'
      WHERE request.agent_id = ? AND request.status = 'pending' AND link.source_id IN (SELECT value FROM json_each(?))`)
      .all(agentId, JSON.stringify(sourceIds));
    for (const { id } of requests) this.resolveStateAnalysisRequest({ agentId, requestId: id, status: 'cancelled',
      errorMessage: 'State analysis source changed.', metadata: { outcome: 'source-invalidated' } });
    return [...continuities];
  },

  recoverInvalidatedSourceDerivatives(agentId) {
    return this.transaction(() => {
      const stale = this.database.prepare(`WITH invalid_sources AS (
          SELECT id FROM source_records WHERE agent_id = ? AND lifecycle <> 'active'
        )
        SELECT ref.value AS sourceId, edge.from_memory_id AS memoryId FROM memory_edges edge
        JOIN json_each(edge.metadata_json, '$.evidenceSourceIds') ref ON ref.value IN invalid_sources
        WHERE edge.agent_id = ? AND edge.provenance IN ('event-continuity-v1', 'event-continuity-human-v1')
        UNION
        SELECT link.source_id, memory.id FROM memory_sources link JOIN memory_nodes memory ON memory.id = link.memory_id
        WHERE memory.agent_id = ? AND link.source_id IN invalid_sources AND (
          (memory.status <> 'deleted' AND memory.layer = 'provisional' AND json_type(memory.metadata_json, '$.ingestionDecisionId') = 'text')
          OR (memory.status = 'active' AND memory.layer = 'evidence'
            AND link.provenance IN ('state-evidence-v1', 'preference-evidence-v1')))
        UNION
        SELECT link.source_id, NULL FROM memory_state_analysis_request_sources link
        JOIN memory_state_analysis_requests request ON request.id = link.request_id AND request.agent_id = link.agent_id
        WHERE request.agent_id = ? AND request.status = 'pending' AND link.source_id IN invalid_sources`)
        .all(agentId, agentId, agentId, agentId);
      if (stale.length) {
        const continuityMemoryIds = this.invalidateSourceDerivatives(agentId, cleanStringList(stale.map(item => item.sourceId)),
          cleanStringList(stale.map(item => item.memoryId)));
        finishOrganizationInputMutation(this, { agentId, enqueue: true, continuityMemoryIds });
      }
    });
  },

  getSourceByExternalId(agentId, sourceKind, externalId) {
    return normalizeSource(this.database.prepare(`
      SELECT * FROM source_records
      WHERE agent_id = ? AND source_kind = ? AND external_id = ?
    `).get(agentId, sourceKind, externalId));
  },

  appendInputEvent({
    id = "",
    agentId,
    externalId,
    protocolVersion = 1,
    eventType,
    actorRole,
    actorKey,
    participants = [],
    worldId = "relationship",
    worldFrame = "relational",
    occurredAt,
    knownAt = occurredAt,
    recordedAt = nowIso(),
    content,
    source = {},
    metadata = {},
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedExternalId = clean(externalId);
    const normalizedEventType = clean(eventType);
    const normalizedActorRole = clean(actorRole);
    const normalizedActorKey = clean(actorKey);
    const normalizedWorldId = clean(worldId) || "relationship";
    const normalizedWorldFrame = clean(worldFrame) || "relational";
    const normalizedContent = content && typeof content === "object" && !Array.isArray(content)
      ? canonicalJsonValue(content)
      : null;
    const normalizedSource = source && typeof source === "object" && !Array.isArray(source)
      ? canonicalJsonValue(source)
      : {};
    const normalizedMetadata = metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? canonicalJsonValue(metadata)
      : {};
    const normalizedParticipants = Array.isArray(participants)
      ? participants.map(canonicalJsonValue)
      : null;
    if (!normalizedAgentId || !normalizedExternalId || !normalizedEventType
      || !normalizedActorRole || !normalizedActorKey) {
      throw new Error("Input event requires agentId, externalId, eventType, actorRole, and actorKey.");
    }
    if (![1, 2].includes(Number(protocolVersion))) throw new Error("Input event protocolVersion must be 1 or 2.");
    if (!(Number(protocolVersion) === 2 ? ["user", "companion", "other", "system", "world", "unknown"] : ["user", "companion"]).includes(normalizedActorRole)) {
      throw new Error("Input event actorRole must be user or companion.");
    }
    if (!WORLD_FRAMES.includes(normalizedWorldFrame)) {
      throw new Error("Input event worldFrame is invalid.");
    }
    if (!normalizedParticipants) throw new Error("Input event participants must be an array.");
    if (!normalizedContent || !clean(normalizedContent.text)) {
      throw new Error("Input event content.text is required.");
    }
    const normalizedRecordedAt = new Date(clean(recordedAt));
    if (!Number.isFinite(normalizedRecordedAt.getTime())) {
      throw new Error("Input event timestamps are invalid.");
    }
    const rawOccurredAt = clean(occurredAt);
    const rawKnownAt = clean(knownAt);
    const timelessInput = rawOccurredAt === UNKNOWN_CALENDAR_TIME
      || (!rawOccurredAt && (normalizedMetadata.sourceTimeKnown === false || normalizedMetadata.sourceTimePrecision === 'none'));
    let storedOccurredAt;
    let storedKnownAt;
    if (timelessInput) {
      if (rawKnownAt && rawKnownAt !== UNKNOWN_CALENDAR_TIME) {
        throw new Error("Input event timestamps are invalid.");
      }
      storedOccurredAt = UNKNOWN_CALENDAR_TIME;
      storedKnownAt = UNKNOWN_CALENDAR_TIME;
    } else {
      const parsedOccurredAt = normalizeCalendarTimeValue(occurredAt, { allowDate: true, allowNone: false, requireZone: false });
      const parsedKnownAt = rawKnownAt
        ? normalizeCalendarTimeValue(knownAt, { allowDate: true, allowNone: false, requireZone: false })
        : parsedOccurredAt;
      if (!parsedOccurredAt || !parsedKnownAt) {
        throw new Error("Input event timestamps are invalid.");
      }
      storedOccurredAt = parsedOccurredAt.value;
      storedKnownAt = parsedKnownAt.value;
    }
    const inputHash = inputEventContentHash({ protocol_version: protocolVersion, event_type: normalizedEventType,
      actor_role: normalizedActorRole, actor_key: normalizedActorKey, participants: normalizedParticipants,
      world_id: normalizedWorldId, world_frame: normalizedWorldFrame, occurred_at: storedOccurredAt,
      known_at: storedKnownAt, content: normalizedContent, source: normalizedSource, metadata: normalizedMetadata });
    const persistReplayDiagnostics = storedRow => {
      const mergedMetadata = mergeEventSourceDiagnostics(storedRow.metadata, normalizedMetadata);
      if (!mergedMetadata) return storedRow;
      this.database.prepare(`
        UPDATE memory_input_events
        SET metadata_json = ?
        WHERE id = ? AND agent_id = ?
      `).run(canonicalJson(mergedMetadata, {}), storedRow.id, normalizedAgentId);
      return this.getInputEventByExternalId(normalizedAgentId, normalizedExternalId) || storedRow;
    };
    const existing = this.getInputEventByExternalId(normalizedAgentId, normalizedExternalId);
    if (existing) {
      if (existing.input_hash !== inputHash) {
        const error = new Error("Input event id was replayed with different content.");
        error.code = "INPUT_EVENT_CONFLICT";
        throw error;
      }
      return { event: persistReplayDiagnostics(existing), wasInserted: false };
    }
    const eventId = clean(id) || stableId("input", normalizedAgentId, normalizedExternalId);
    const timestamp = nowIso();
    const insertion = this.database.prepare(`
      INSERT INTO memory_input_events (
        id, agent_id, external_id, protocol_version, event_type,
        actor_role, actor_key, participants_json, world_id, world_frame,
        occurred_at, known_at, recorded_at, content_json, source_json,
        metadata_json, input_hash, status, batch_id, last_error,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', '', ?, ?)
      ON CONFLICT(agent_id, external_id) DO NOTHING
    `).run(
      eventId,
      normalizedAgentId,
      normalizedExternalId,
      Number(protocolVersion),
      normalizedEventType,
      normalizedActorRole,
      normalizedActorKey,
      canonicalJson(normalizedParticipants, []),
      normalizedWorldId,
      normalizedWorldFrame,
      storedOccurredAt,
      storedKnownAt,
      normalizedRecordedAt.toISOString(),
      canonicalJson(normalizedContent, {}),
      canonicalJson(normalizedSource, {}),
      canonicalJson(normalizedMetadata, {}),
      inputHash,
      timestamp,
      timestamp,
    );
    const stored = this.getInputEventByExternalId(normalizedAgentId, normalizedExternalId);
    if (!stored) throw new Error("Input event could not be stored.");
    if (stored.input_hash !== inputHash) {
      const error = new Error("Input event id was replayed with different content.");
      error.code = "INPUT_EVENT_CONFLICT";
      throw error;
    }
    const wasInserted = Number(insertion.changes || 0) === 1;
    return { event: wasInserted ? stored : persistReplayDiagnostics(stored), wasInserted };
  },

  getInputEvent(agentId, eventId) {
    return normalizeInputEvent(this.database.prepare(`
      SELECT * FROM memory_input_events WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(eventId)));
  },

  listEventSourceInputs(agentId, { owner, spaceId, commitSequence, offset = 0, limit = 100 } = {}) {
    const id = clean(agentId), sourceOwner = clean(owner), space = clean(spaceId);
    if (!id || !sourceOwner || !space || !Number.isSafeInteger(commitSequence) || commitSequence < 1
      || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new Error('Event source inputs require an Agent, source location and bounded page.');
    }
    const where = `agent_id = ? AND json_extract(metadata_json, '$.eventSource.owner') = ?
      AND json_extract(metadata_json, '$.eventSource.spaceId') = ?
      AND json_extract(metadata_json, '$.eventSource.commitSequence') = ?`;
    const parameters = [id, sourceOwner, space, commitSequence];
    const items = this.database.prepare(`SELECT * FROM memory_input_events INDEXED BY memory_input_events_product_source WHERE ${where}
      ORDER BY external_id LIMIT ? OFFSET ?`).all(...parameters, limit, offset).map(normalizeInputEvent);
    const total = Number(this.database.prepare(`SELECT COUNT(*) AS count FROM memory_input_events WHERE ${where}`).get(...parameters).count);
    return { items, total, offset, limit };
  },

  getInputEventByExternalId(agentId, externalId) {
    return normalizeInputEvent(this.database.prepare(`
      SELECT * FROM memory_input_events WHERE agent_id = ? AND external_id = ?
    `).get(clean(agentId), clean(externalId)));
  },

  reviseInputEvent({
    id = "",
    agentId,
    targetExternalId,
    action,
    replacementExternalId = "",
    reason = "",
    metadata = {},
    createdAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedTargetExternalId = clean(targetExternalId);
    const normalizedAction = clean(action).toLowerCase();
    const normalizedReplacementExternalId = clean(replacementExternalId);
    const normalizedMetadata = metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? metadata
      : null;
    const recordedAt = new Date(clean(createdAt));
    if (!normalizedAgentId || !normalizedTargetExternalId
      || !["amend", "supersede", "retract"].includes(normalizedAction)) {
      throw new Error("Input event revision requires agentId, targetExternalId, and a valid action.");
    }
    if (!Number.isFinite(recordedAt.getTime())) {
      throw new Error("Input event revision createdAt is invalid.");
    }
    if (!normalizedMetadata) {
      throw new Error("Input event revision metadata must be an object.");
    }
    if (normalizedAction === "retract" && normalizedReplacementExternalId) {
      throw new Error("A retraction cannot reference a replacement event.");
    }
    if (normalizedAction !== "retract" && !normalizedReplacementExternalId) {
      throw new Error("An amendment or supersession requires a replacement event.");
    }
    const target = this.getInputEventByExternalId(
      normalizedAgentId,
      normalizedTargetExternalId,
    );
    if (!target) throw new Error("The target input event does not exist for this Agent.");
    const replacement = normalizedReplacementExternalId
      ? this.getInputEventByExternalId(normalizedAgentId, normalizedReplacementExternalId)
      : null;
    if (normalizedReplacementExternalId && !replacement) {
      throw new Error("The replacement input event does not exist for this Agent.");
    }
    if (replacement && replacement.lifecycle !== "active") {
      throw new Error("The replacement input event must still be active.");
    }
    if (replacement?.id === target.id) {
      throw new Error("An input event cannot replace itself.");
    }
    const targetFragment = inputEventFragment(target);
    const logicalTargetId = targetFragment?.parentEventId || target.external_id;
    const revisionId = clean(id) || stableId(
      "input-revision",
      normalizedAgentId,
      logicalTargetId,
      normalizedAction,
      normalizedReplacementExternalId,
      canonicalHash({ reason: clean(reason), metadata: canonicalJsonValue(normalizedMetadata) }),
    );
    const timestamp = recordedAt.toISOString();
    return this.transaction(() => {
      const existing = this.database.prepare(`
        SELECT * FROM memory_input_event_revisions WHERE agent_id = ? AND id = ?
      `).get(normalizedAgentId, revisionId);
      if (existing) {
        return { revision: normalizeInputEventRevision(existing), wasInserted: false };
      }
      const targetEvents = this.database.prepare(`
        SELECT * FROM memory_input_events
        WHERE agent_id = ? AND (
          external_id = ?
          OR json_extract(metadata_json, '$.suzuMemoryFragment.parentEventId') = ?
        )
        ORDER BY external_id ASC
      `).all(normalizedAgentId, logicalTargetId, logicalTargetId).map(normalizeInputEvent);
      if (targetEvents.some((event) => event.status === "processing")) {
        const error = new Error("An input event cannot be revised while its batch is processing.");
        error.code = "INPUT_EVENT_REVISION_RACE";
        throw error;
      }
      if (targetEvents.some((event) => event.lifecycle !== "active")) {
        throw new Error("The target input event is already inactive.");
      }
      const currentReplacement = replacement
        ? this.getInputEvent(normalizedAgentId, replacement.id)
        : null;
      if (replacement && currentReplacement?.lifecycle !== "active") {
        throw new Error("The replacement input event must still be active.");
      }
      if (target.protocol_version === 2) advanceEventSourceEpoch(this);
      this.database.prepare(`
        INSERT INTO memory_input_event_revisions (
          id, agent_id, action, target_event_id, replacement_event_id,
          reason, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        revisionId,
        normalizedAgentId,
        normalizedAction,
        target.id,
        currentReplacement?.id || null,
        clean(reason),
        canonicalJson(normalizedMetadata, {}),
        timestamp,
      );
      const lifecycle = normalizedAction === "retract" ? "retracted" : "superseded";
      const targetIds = targetEvents.map((event) => event.id);
      const placeholders = targetIds.map(() => "?").join(", ");
      this.database.prepare(`
        UPDATE memory_input_events
        SET lifecycle = ?, superseded_by_event_id = ?, revision_id = ?,
            invalidated_at = ?, last_error = '', updated_at = ?
        WHERE agent_id = ? AND id IN (${placeholders}) AND lifecycle = 'active'
      `).run(
        lifecycle,
        currentReplacement?.id || null,
        revisionId,
        timestamp,
        timestamp,
        normalizedAgentId,
        ...targetIds,
      );
      const sourceRows = this.database.prepare(`
        SELECT DISTINCT source.*
        FROM source_records AS source
        JOIN json_each(source.metadata_json, '$.inputEventIds') AS input_event
        WHERE source.agent_id = ?
          AND CAST(input_event.value AS TEXT) IN (${placeholders})
      `).all(normalizedAgentId, ...targetIds).map(normalizeSource);
      const organizationMemoryIds = this.database.prepare(`SELECT DISTINCT memory_id AS id FROM memory_sources
        WHERE source_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(sourceRows.map(source => source.id))).map(row => row.id);
      const organizationBefore = readOrganizationInput(this, normalizedAgentId, organizationMemoryIds);
      for (const source of sourceRows) {
        this.database.prepare(`
          UPDATE source_records
          SET lifecycle = ?, invalidated_at = ?, revision_id = ?
          WHERE agent_id = ? AND id = ? AND lifecycle = 'active'
        `).run(lifecycle, timestamp, revisionId, normalizedAgentId, source.id);
        const memories = this.database.prepare(`
          SELECT DISTINCT memory.*
          FROM memory_nodes AS memory
          JOIN memory_sources AS link ON link.memory_id = memory.id
          WHERE memory.agent_id = ? AND link.source_id = ?
        `).all(normalizedAgentId, source.id).map(normalizeNode);
        for (const memory of memories) {
          const activeSourceCount = Number(this.database.prepare(`
            SELECT COUNT(DISTINCT link.source_id) AS count
            FROM memory_sources AS link
            JOIN source_records AS supporting ON supporting.id = link.source_id
            WHERE link.memory_id = ? AND supporting.agent_id = ?
              AND supporting.lifecycle = 'active'
          `).get(memory.id, normalizedAgentId).count || 0);
          let after = memory;
          if (memory.status === "active" && activeSourceCount === 0) {
            after = this.updateMemoryStatus(memory.id, "deleted");
            this.recordMutation({
              agentId: normalizedAgentId,
              memoryId: memory.id,
              action: "delete",
              actor: "input-event-revision",
              reason: clean(reason) || `Source event was ${lifecycle}.`,
              before: memory,
              after,
            });
          }
          this.database.prepare(`
            INSERT INTO memory_input_event_revision_effects (
              revision_id, agent_id, source_id, memory_id,
              previous_memory_status, resulting_memory_status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(
            revisionId,
            normalizedAgentId,
            source.id,
            memory.id,
            memory.status,
            after.status,
            timestamp,
          );
        }
      }
      const continuityMemoryIds = sourceRows.length
        ? this.invalidateSourceDerivatives(normalizedAgentId, sourceRows.map(source => source.id), organizationMemoryIds) : [];
      finishOrganizationInputMutation(this, { agentId: normalizedAgentId, before: organizationBefore, enqueue: true, continuityMemoryIds });
      const retryIds = cleanStringList(targetEvents.map(event => event.metadata?.suzuMemoryProcessing?.retryRequestedBy));
      for (const id of retryIds) this.settleInputExtractionRetry(normalizedAgentId, id, timestamp);
      const revision = normalizeInputEventRevision(this.database.prepare(`
        SELECT * FROM memory_input_event_revisions WHERE agent_id = ? AND id = ?
      `).get(normalizedAgentId, revisionId));
      return {
        revision,
        wasInserted: true,
        targetEvents: targetIds.length,
        invalidatedSources: sourceRows.length,
        affectedMemories: Number(this.database.prepare(`
          SELECT COUNT(*) AS count FROM memory_input_event_revision_effects
          WHERE agent_id = ? AND revision_id = ?
        `).get(normalizedAgentId, revisionId).count || 0),
      };
    });
  },

  listInputEvents(agentId, {
    statuses = ["pending"],
    eventTypes = [],
    lifecycles = ["active"],
    hostId = "",
    sessionId = "",
    limit = 100,
    offset = 0,
    sourceOrder = false,
    descending = false,
    beforeSourceEvent = null,
    includeTotal = true,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listInputEvents requires agentId.");
    const selectedStatuses = cleanStringList(statuses);
    const selectedTypes = cleanStringList(eventTypes);
    const selectedLifecycles = cleanStringList(lifecycles);
    const normalizedHostId = clean(hostId);
    const normalizedSessionId = clean(sessionId);
    if (selectedLifecycles.some((value) => !["active", "superseded", "retracted"].includes(value))) {
      throw new Error("Unknown input event lifecycle.");
    }
    const clauses = ["agent_id = ?"];
    const parameters = [normalizedAgentId];
    assertEventSourceExecutionCurrent(normalizedAgentId);
    const sourceScope = currentEventSourceExecution()?.sourceScope;
    if (selectedStatuses.length === 1) {
      clauses.push('status = ?');
      parameters.push(selectedStatuses[0]);
    } else if (selectedStatuses.length) {
      clauses.push(`status IN (${selectedStatuses.map(() => "?").join(", ")})`);
      parameters.push(...selectedStatuses);
    }
    const activeOnly = selectedLifecycles.length === 1 && selectedLifecycles[0] === 'active';
    const scopedExpressions = sourceScope && activeOnly
      ? appendScopedSourceOrderClauses(clauses, parameters, { sourceScope, beforeSourceEvent })
      : null;
    if (!scopedExpressions) {
      if (sourceScope) {
        clauses.push('memory_input_source_eligible(protocol_version, lifecycle, event_type, actor_key, metadata_json, ?)');
        parameters.push(JSON.stringify(sourceScope));
      }
      if (beforeSourceEvent !== null) {
        const coord = eventSourceCoordinate(beforeSourceEvent);
        if (!coord) {
          const cursorKey = clean(beforeSourceEvent.id) ? ['id', clean(beforeSourceEvent.id)]
            : clean(beforeSourceEvent.external_id) ? ['external_id', clean(beforeSourceEvent.external_id)] : null;
          const cursor = cursorKey && this.database.prepare(
            `SELECT occurred_at, created_at, rowid FROM memory_input_events WHERE agent_id = ? AND ${cursorKey[0]} = ?`,
          ).get(normalizedAgentId, cursorKey[1]);
          const cursorOccurred = cursor ? cursor.occurred_at : beforeSourceEvent.occurred_at;
          if (cursorOccurred === UNKNOWN_CALENDAR_TIME && cursor) {
            clauses.push(`(CASE WHEN occurred_at = 'unknown' THEN 1 ELSE 0 END, CASE WHEN occurred_at = 'unknown' THEN '' ELSE occurred_at END, CASE WHEN occurred_at = 'unknown' THEN '' ELSE created_at END, rowid) < (1, '', '', ?)`);
            parameters.push(cursor.rowid);
          } else {
            clauses.push(cursor ? '(occurred_at, created_at, rowid) < (?, ?, ?)' : '(occurred_at, created_at, external_id) < (?, ?, ?)');
            parameters.push(...(cursor
              ? [cursor.occurred_at, cursor.created_at, cursor.rowid]
              : [beforeSourceEvent.occurred_at, beforeSourceEvent.created_at || '', beforeSourceEvent.external_id || '']));
          }
        } else if (coord.version === 2) {
          clauses.push(`(${V2_SOURCE_ORDER_EXPRESSIONS.join(', ')}) < (?, ?, ?, ?, ?)`);
          parameters.push(coord.experienceSequence, coord.itemIndex, coord.commitSequence, coord.fragmentIndex, coord.externalId);
        } else {
          clauses.push(`(${V1_SOURCE_ORDER_EXPRESSIONS.join(', ')}) < (?, ?, ?, ?)`);
          parameters.push(coord.effectiveCommitSequence, coord.commitSequence, coord.fragmentIndex, coord.externalId);
        }
      }
      if (selectedLifecycles.length === 1) {
        clauses.push('lifecycle = ?');
        parameters.push(selectedLifecycles[0]);
      } else if (selectedLifecycles.length) {
        clauses.push(`lifecycle IN (${selectedLifecycles.map(() => "?").join(", ")})`);
        parameters.push(...selectedLifecycles);
      }
    }
    if (selectedTypes.length) {
      clauses.push(`event_type IN (${selectedTypes.map(() => "?").join(", ")})`);
      parameters.push(...selectedTypes);
    }
    if (normalizedHostId) {
      clauses.push("json_extract(metadata_json, '$.host.id') = ?");
      parameters.push(normalizedHostId);
    }
    if (normalizedSessionId) {
      clauses.push("json_extract(metadata_json, '$.host.sessionId') = ?");
      parameters.push(normalizedSessionId);
    }
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    const skip = Math.max(0, Math.trunc(Number(offset) || 0));
    const where = clauses.join(" AND ");
    const direction = descending ? 'DESC' : 'ASC';
    const order = scopedExpressions
      ? scopedExpressions.map(expr => `${expr} ${direction}`).join(', ')
      : sourceOrder
        ? (beforeSourceEvent?.metadata?.eventSource?.version === 2 ? V2_SOURCE_ORDER_EXPRESSIONS : V1_SOURCE_ORDER_EXPRESSIONS)
          .map(expr => `${expr} ${direction}`).join(', ')
        : `CASE WHEN occurred_at = 'unknown' THEN 1 ELSE 0 END ${direction}, CASE WHEN occurred_at = 'unknown' THEN '' ELSE occurred_at END ${direction}, CASE WHEN occurred_at = 'unknown' THEN '' ELSE created_at END ${direction}, rowid ${direction}`;
    if (!includeTotal) {
      const rows = this.database.prepare(`
        SELECT * FROM memory_input_events
        WHERE ${where}
        ORDER BY ${order}
        LIMIT ? OFFSET ?
      `).all(...parameters, maximum + 1, skip);
      const hasMore = rows.length > maximum;
      const items = rows.slice(0, maximum).map(normalizeInputEvent);
      return { items, hasMore, limit: maximum, offset: skip };
    }
    const items = this.database.prepare(`
      SELECT * FROM memory_input_events
      WHERE ${where}
      ORDER BY ${order}
      LIMIT ? OFFSET ?
    `).all(...parameters, maximum, skip).map(normalizeInputEvent);
    const total = Number(this.database.prepare(`
      SELECT COUNT(*) AS count FROM memory_input_events WHERE ${where}
    `).get(...parameters).count || 0);
    return { items, total, hasMore: skip + items.length < total, limit: maximum, offset: skip };
  },

  inspectInputPipeline(agentId, {
    now = nowIso(),
    limit = 50,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const inspectedAt = new Date(clean(now));
    if (!normalizedAgentId || !Number.isFinite(inspectedAt.getTime())) {
      throw new Error("inspectInputPipeline requires agentId and a valid time.");
    }
    const timestamp = inspectedAt.toISOString();
    const maximum = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 50)));
    const eventCounts = Object.fromEntries(this.database.prepare(`
      SELECT status, COUNT(*) AS count
      FROM memory_input_events
      WHERE agent_id = ? AND lifecycle = 'active'
      GROUP BY status
    `).all(normalizedAgentId).map((row) => [row.status, Number(row.count || 0)]));
    const lifecycleCounts = Object.fromEntries(this.database.prepare(`
      SELECT lifecycle, COUNT(*) AS count
      FROM memory_input_events
      WHERE agent_id = ?
      GROUP BY lifecycle
    `).all(normalizedAgentId).map((row) => [row.lifecycle, Number(row.count || 0)]));
    const batchCounts = Object.fromEntries(this.database.prepare(`
      SELECT status, COUNT(*) AS count
      FROM memory_input_batches
      WHERE agent_id = ?
      GROUP BY status
    `).all(normalizedAgentId).map((row) => [row.status, Number(row.count || 0)]));
    const blockedEvents = this.database.prepare(`
      SELECT * FROM memory_input_events
      WHERE agent_id = ? AND lifecycle = 'active'
        AND (
          (status = 'pending' AND last_error <> '')
          OR processing_disposition = 'quarantined'
        )
      ORDER BY updated_at DESC, occurred_at ASC, created_at ASC, rowid ASC
      LIMIT ?
    `).all(normalizedAgentId, maximum).map(normalizeInputEvent);
    const blockedTotal = Number(this.database.prepare(`
      SELECT COUNT(*) AS count FROM memory_input_events
      WHERE agent_id = ? AND lifecycle = 'active'
        AND (
          (status = 'pending' AND last_error <> '')
          OR processing_disposition = 'quarantined'
        )
    `).get(normalizedAgentId).count || 0);
    const activeBatches = this.database.prepare(`
      SELECT * FROM memory_input_batches
      WHERE agent_id = ? AND status = 'processing'
      ORDER BY created_at ASC, id ASC
      LIMIT ?
    `).all(normalizedAgentId, maximum).map(normalizeInputBatch).map((batch) => ({
      ...batch,
      leaseExpired: !batch.lease_expires_at || batch.lease_expires_at <= timestamp,
    }));
    const expiredBatchCount = Number(this.database.prepare(`
      SELECT COUNT(*) AS count FROM memory_input_batches
      WHERE agent_id = ? AND status = 'processing'
        AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
    `).get(normalizedAgentId, timestamp).count || 0);
    const failedBatches = this.database.prepare(`
      SELECT * FROM memory_input_batches
      WHERE agent_id = ? AND status = 'failed'
      ORDER BY updated_at DESC, id DESC
      LIMIT ?
    `).all(normalizedAgentId, maximum).map(normalizeInputBatch);
    const activeBatchesTotal = batchCounts.processing || 0;
    const failedBatchesTotal = batchCounts.failed || 0;
    const blockedTruncated = blockedEvents.length < blockedTotal;
    const activeBatchesTruncated = activeBatches.length < activeBatchesTotal;
    const failedBatchesTruncated = failedBatches.length < failedBatchesTotal;
    return {
      inspectedAt: timestamp,
      eventCounts: {
        pending: eventCounts.pending || 0,
        processing: eventCounts.processing || 0,
        archived: eventCounts.archived || 0,
      },
      quarantinedEvents: Number(this.database.prepare(`
        SELECT COUNT(*) AS count FROM memory_input_events
        WHERE agent_id = ? AND lifecycle = 'active'
          AND processing_disposition = 'quarantined'
      `).get(normalizedAgentId).count || 0),
      lifecycleCounts: {
        active: lifecycleCounts.active || 0,
        superseded: lifecycleCounts.superseded || 0,
        retracted: lifecycleCounts.retracted || 0,
      },
      batchCounts: {
        processing: activeBatchesTotal,
        completed: batchCounts.completed || 0,
        failed: failedBatchesTotal,
      },
      blockedEvents: {
        total: blockedTotal,
        hasMore: blockedTruncated,
        truncated: blockedTruncated,
        items: blockedEvents,
      },
      activeBatches,
      activeBatchesTotal,
      activeBatchesHasMore: activeBatchesTruncated,
      activeBatchesTruncated,
      expiredBatchCount,
      failedBatches,
      failedBatchesTotal,
      failedBatchesHasMore: failedBatchesTruncated,
      failedBatchesTruncated,
    };
  },

  recoverProcessingInputBatches(agentId, {
    batchId = "",
    force = false,
    recoveredAt = nowIso(),
    errorMessage = "Input batch lease expired before completion.",
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedBatchId = clean(batchId);
    const timestamp = new Date(clean(recoveredAt));
    if (!normalizedAgentId || !Number.isFinite(timestamp.getTime())) {
      throw new Error("Recovering input batches requires agentId and valid time.");
    }
    const recoveredIso = timestamp.toISOString();
    return this.transaction(() => {
      const clauses = ["agent_id = ?", "status = 'processing'"];
      const parameters = [normalizedAgentId];
      if (normalizedBatchId) {
        clauses.push("id = ?");
        parameters.push(normalizedBatchId);
      }
      if (!force) {
        clauses.push("(lease_expires_at IS NULL OR lease_expires_at <= ?)");
        parameters.push(recoveredIso);
      }
      const batches = this.database.prepare(`
        SELECT id FROM memory_input_batches
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at ASC, id ASC
      `).all(...parameters);
      const recovered = [];
      for (const batch of batches) {
        const message = clean(errorMessage) || "Input batch was recovered before completion.";
        const update = this.database.prepare(`
          UPDATE memory_input_batches
          SET status = 'failed', error_message = ?, lease_owner = '',
              lease_expires_at = NULL, completed_at = ?, updated_at = ?
          WHERE agent_id = ? AND id = ? AND status = 'processing'
        `).run(message, recoveredIso, recoveredIso, normalizedAgentId, batch.id);
        if (Number(update.changes || 0) !== 1) continue;
        this.database.prepare(`
          UPDATE memory_input_events
          SET status = 'pending', batch_id = '', last_error = ?,
              processing_disposition = 'pending', updated_at = ?
          WHERE agent_id = ? AND batch_id = ? AND status = 'processing'
        `).run(message, recoveredIso, normalizedAgentId, batch.id);
        recovered.push(this.getInputBatch(normalizedAgentId, batch.id));
      }
      return { recovered: recovered.length, batches: recovered };
    });
  },

  claimPendingInputEvents(agentId, {
    maximumEvents = 100,
    maximumContentCharacters,
    maximumContentTokens,
    measureBatchRequest,
    candidateEventIds = [],
    validateLogicalEvent = null,
    workerId = randomUUID(),
    leaseSeconds = 1800,
    createdAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedWorkerId = clean(workerId);
    if (!normalizedAgentId || !normalizedWorkerId) {
      throw new Error("claimPendingInputEvents requires agentId and workerId.");
    }
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(maximumEvents) || 100)));
    const scopedCandidateIds = cleanStringList(candidateEventIds);
    if (scopedCandidateIds.length > 500) {
      throw new Error("claimPendingInputEvents candidateEventIds cannot exceed 500 events.");
    }
    const useCharacters = maximumContentTokens == null && maximumContentCharacters != null;
    const budgetField = useCharacters ? 'maximumContentCharacters' : 'maximumContentTokens';
    const unit = useCharacters ? 'character' : 'token';
    const contentBudget = maximumContentTokens === Infinity ? Infinity : Math.min(10_000_000,
      Math.max(1, Math.trunc(Number(maximumContentTokens ?? maximumContentCharacters) || MODEL_TOKEN_BUDGETS.archive.coreTokens)));
    const leaseDuration = Math.min(86_400, Math.max(60, Math.trunc(Number(leaseSeconds) || 1800)));
    const claimedAt = new Date(clean(createdAt));
    if (!Number.isFinite(claimedAt.getTime())) throw new Error("Input batch createdAt is invalid.");
    return this.transaction(() => {
      const timestamp = claimedAt.toISOString();
      this.recoverProcessingInputBatches(normalizedAgentId, { recoveredAt: timestamp });
      assertEventSourceExecutionCurrent(normalizedAgentId);
      const sourceScope = currentEventSourceExecution()?.sourceScope;
      const readCandidateBatch = (afterSourceEvent = null) => {
        if (scopedCandidateIds.length) {
          const rows = this.database.prepare(`
            SELECT * FROM memory_input_events
            WHERE agent_id = ? AND status = 'pending' AND lifecycle = 'active'
              AND id IN (${scopedCandidateIds.map(() => "?").join(", ")})
              ${sourceScope ? 'AND memory_input_source_eligible(protocol_version, lifecycle, event_type, actor_key, metadata_json, ?)' : ''}
            ORDER BY CASE WHEN occurred_at = 'unknown' THEN 1 ELSE 0 END ASC,
              CASE WHEN occurred_at = 'unknown' THEN '' ELSE occurred_at END ASC,
              CASE WHEN occurred_at = 'unknown' THEN '' ELSE created_at END ASC,
              rowid ASC
          `).all(
            normalizedAgentId,
            ...scopedCandidateIds,
            ...(sourceScope ? [JSON.stringify(sourceScope)] : []),
          ).map(normalizeInputEvent);
          if (sourceScope) {
            rows.sort((left, right) => compareEventSourceCoordinates(eventSourceCoordinate(left), eventSourceCoordinate(right)));
          }
          return rows;
        }
        if (sourceScope) {
          const clauses = ["agent_id = ?", "status = 'pending'"];
          const parameters = [normalizedAgentId];
          const expressions = appendScopedSourceOrderClauses(clauses, parameters, { sourceScope, afterSourceEvent });
          const pageSize = Math.min(501, Math.max(maximum + 1, 64));
          return this.database.prepare(`
            SELECT * FROM memory_input_events
            WHERE ${clauses.join(' AND ')}
            ORDER BY ${expressions.map(expr => `${expr} ASC`).join(', ')}
            LIMIT ?
          `).all(...parameters, pageSize).map(normalizeInputEvent);
        }
        return this.database.prepare(`
          SELECT * FROM memory_input_events
          WHERE agent_id = ? AND status = 'pending' AND lifecycle = 'active'
          ORDER BY CASE WHEN occurred_at = 'unknown' THEN 1 ELSE 0 END ASC,
            CASE WHEN occurred_at = 'unknown' THEN '' ELSE occurred_at END ASC,
            CASE WHEN occurred_at = 'unknown' THEN '' ELSE created_at END ASC,
            rowid ASC
          LIMIT 501
        `).all(normalizedAgentId).map(normalizeInputEvent);
      };
      let events = [];
      const selectedGroups = [];
      const selectedLogicalEvents = new Set();
      const quarantined = [];
      let inputCharacterCount = 0;
      let inputSize = 0;
      const quarantineGroup = (group, code, message, details = {}) => {
        const ids = [...new Set(group.events.map((event) => clean(event.id)).filter(Boolean))];
        if (!ids.length) return null;
        const quarantine = { code, message, details, quarantinedAt: timestamp };
        for (const event of group.events) {
          const metadata = plainObject(event.metadata);
          const processing = plainObject(metadata.suzuMemoryProcessing);
          this.database.prepare(`
            UPDATE memory_input_events
            SET status = 'archived', batch_id = '', last_error = ?,
                processing_disposition = 'quarantined', metadata_json = ?, updated_at = ?
            WHERE agent_id = ? AND id = ? AND status = 'pending'
          `).run(
            message,
            canonicalJson({ ...metadata, suzuMemoryProcessing: { ...processing, quarantine } }, {}),
            timestamp, normalizedAgentId, event.id,
          );
        }
        const task = this.recordExhaustedMaintenanceFailure({
          agentId: normalizedAgentId, lane: "semantic", taskType: "input-event-quarantine",
          payload: { inputEventIds: ids, externalId: group.logicalEventId, code, details, stage: "input-validation" },
          result: {
            status: "manual-review-required",
            failures: [{ stage: "input-validation", inputEventIds: ids, externalId: group.logicalEventId, code, error: message, details }],
          },
          errorMessage: message, errorDetails: { code, stage: "input-validation", ...details }, attempts: 1, failedAt: timestamp,
        });
        const record = { code, eventIds: ids, externalId: group.logicalEventId, message, details, reviewTaskId: clean(task?.id) };
        quarantined.push(record);
        return record;
      };
      const fragmentGroup = (event) => {
        const descriptor = inputEventFragment(event);
        if (!descriptor) return { logicalEventId: event.external_id, events: [event], descriptor: null };
        if (!descriptor.valid) return { logicalEventId: descriptor.parentEventId || event.external_id, events: [event], descriptor, invalid: true };
        const prefix = `${descriptor.parentEventId}#suzu-memory-fragment=`;
        const matching = this.database.prepare(`
          SELECT * FROM memory_input_events
          WHERE agent_id = ? AND status = 'pending' AND lifecycle = 'active'
            AND (external_id = ? OR substr(external_id, 1, ?) = ?)
          ORDER BY external_id ASC
        `).all(normalizedAgentId, descriptor.parentEventId, prefix.length, prefix)
          .map(normalizeInputEvent)
          .map((item) => ({ event: item, fragment: inputEventFragment(item) }))
          .filter(({ fragment }) => fragment?.parentEventId === descriptor.parentEventId)
          .sort((left, right) => left.fragment.index - right.fragment.index);
        const complete = matching.length === descriptor.count
          && matching.every(({ fragment }, index) => (
            fragment.valid && fragment.count === descriptor.count
            && fragment.originalCharacters === descriptor.originalCharacters
            && fragment.index === index + 1
            && (index === 0 ? fragment.startCharacter === 0 : fragment.startCharacter === matching[index - 1].fragment.endCharacter)
          ))
          && matching.at(-1)?.fragment.endCharacter === descriptor.originalCharacters;
        return { logicalEventId: descriptor.parentEventId, events: matching.map(({ event: item }) => item), descriptor, invalid: !complete };
      };
      let overflowCandidates = [];
      let cursor = null;
      const scopedPageSize = Math.min(501, Math.max(maximum + 1, 64));
      for (;;) {
        const candidates = readCandidateBatch(cursor);
        if (!candidates.length) break;
        let overflowIndex = candidates.length;
        for (let index = 0; index < candidates.length; index += 1) {
          const event = candidates[index];
          const group = fragmentGroup(event);
          if (selectedLogicalEvents.has(group.logicalEventId)) continue;
          selectedLogicalEvents.add(group.logicalEventId);
          if (group.invalid) {
            const message = `Input event fragment group ${group.logicalEventId} is incomplete or inconsistent and cannot be sent to the extraction model.`;
            quarantineGroup(group, "INPUT_EVENT_FRAGMENT_GROUP_INCOMPLETE", message, {
              expectedFragments: group.descriptor?.count || 0,
              availableFragments: group.events.length,
            });
            continue;
          }
          const validation = validateLogicalEvent?.(group.events);
          if (validation) {
            quarantineGroup(group, validation.code, validation.message, validation.details || {});
            continue;
          }
          const characterCount = group.events.reduce(
            (total, item) => total + String(item.content?.text ?? "").length,
            0,
          );
          const size = useCharacters || contentBudget === Infinity ? characterCount : countInputEventTokens(group.events);
          if (group.events.length > maximum) {
            const message = `Logical input event ${group.logicalEventId} contains ${group.events.length} fragments, exceeding the ${maximum}-event batch limit.`;
            quarantineGroup(group, "INPUT_EVENT_FRAGMENT_GROUP_TOO_LARGE", message, {
              fragmentCount: group.events.length,
              maximumEvents: maximum,
              characterCount,
              [budgetField]: contentBudget,
            });
            continue;
          }
          if (size > contentBudget && !measureBatchRequest) {
            const fragmented = Boolean(group.descriptor);
            const message = `Logical input event ${group.logicalEventId} uses ${size} ${unit}s, exceeding the ${contentBudget}-${unit} batch budget.`;
            quarantineGroup(
              group,
              fragmented ? "INPUT_EVENT_FRAGMENT_GROUP_TOO_LARGE" : "INPUT_EVENT_TOO_LARGE",
              message,
              {
                characterCount,
                ...(useCharacters ? {} : { tokenCount: size }),
                [budgetField]: contentBudget,
                ...(fragmented ? { fragmentCount: group.events.length } : {}),
              },
            );
            continue;
          }
          if (events.length && (
            events.length + group.events.length > maximum
            || inputSize + size > contentBudget
          )) { overflowIndex = index; break; }
          events.push(...group.events);
          selectedGroups.push({ ...group, characterCount, turnKey: inputEventTurnKey(group.events[0]) });
          inputCharacterCount += characterCount;
          inputSize += size;
        }
        if (overflowIndex < candidates.length) {
          overflowCandidates = candidates.slice(overflowIndex);
          break;
        }
        if (!sourceScope || scopedCandidateIds.length || candidates.length < scopedPageSize) break;
        cursor = candidates.at(-1);
      }
      if (overflowCandidates.length && selectedGroups.length > 1) {
        const selectedIds = new Set(events.map((item) => item.id));
        const remainingTurnKeys = new Set(overflowCandidates
          .filter((item) => !selectedIds.has(item.id)).map(inputEventTurnKey).filter(Boolean));
        const trimmed = trimTrailingSplitTurn(selectedGroups, remainingTurnKeys);
        if (trimmed.length < selectedGroups.length) {
          selectedGroups.length = trimmed.length;
          events = selectedGroups.flatMap((group) => group.events);
          inputCharacterCount = selectedGroups.reduce((total, group) => total + group.characterCount, 0);
        }
      }
      if (measureBatchRequest) {
        let single;
        const measure = groups => {
          const packet = measureBatchRequest(groups.flatMap(group => group.events));
          if (groups.length === 1) single = packet;
          return !packet.budgetFailure && !packet.budgetOverflow;
        };
        while (selectedGroups.length) {
          const prefix = fittingPrefix(selectedGroups, measure);
          if (prefix.length || !single.budgetFailure) {
            let claimed = prefix.length ? prefix : selectedGroups.slice(0, 1);
            if (claimed.length < selectedGroups.length) {
              const remainingTurnKeys = new Set(selectedGroups.slice(claimed.length).map((group) => group.turnKey).filter(Boolean));
              claimed = trimTrailingSplitTurn(claimed, remainingTurnKeys);
            }
            events = claimed.flatMap(group => group.events);
            inputCharacterCount = claimed.reduce((total, group) => total + group.characterCount, 0);
            break;
          }
          const group = selectedGroups.shift();
          quarantineGroup(group, 'INPUT_EVENT_CHUNK_LIMIT', single.budgetFailure,
            { estimatedRequestTokens: single.totalTokens, maximumRequestTokens: single.maximumRequestTokens });
          events = [];
        }
      }
      if (!events.length) return { batch: null, events: [], quarantined };
      const batchId = `input-batch-${randomUUID()}`;
      const eventIds = events.map((event) => event.id);
      const inputHash = canonicalHash(events.map((event) => ({
        id: event.id,
        inputHash: event.input_hash,
      })));
      const leaseExpiresAt = new Date(claimedAt.getTime() + leaseDuration * 1000).toISOString();
      this.database.prepare(`
        INSERT INTO memory_input_batches (
          id, agent_id, status, input_hash, event_count, event_ids_json,
          output_json, error_message, created_at, completed_at,
          lease_owner, lease_expires_at, updated_at, input_character_count
        ) VALUES (?, ?, 'processing', ?, ?, ?, '{}', '', ?, NULL, ?, ?, ?, ?)
      `).run(batchId, normalizedAgentId, inputHash, eventIds.length, canonicalJson(eventIds, []),
        timestamp, normalizedWorkerId, leaseExpiresAt, timestamp, inputCharacterCount);
      const placeholders = eventIds.map(() => "?").join(", ");
      const changed = this.database.prepare(`
        UPDATE memory_input_events
        SET status = 'processing', batch_id = ?, last_error = '', updated_at = ?
        WHERE agent_id = ? AND status = 'pending' AND lifecycle = 'active'
          AND id IN (${placeholders})
      `).run(batchId, timestamp, normalizedAgentId, ...eventIds);
      if (Number(changed.changes) !== eventIds.length) {
        throw new Error("Input events changed while claiming the batch.");
      }
      return {
        batch: this.getInputBatch(normalizedAgentId, batchId),
        events: eventIds.map((eventId) => this.getInputEvent(normalizedAgentId, eventId)),
        quarantined,
      };
    });
  },

  getInputBatch(agentId, batchId) {
    return normalizeInputBatch(this.database.prepare(`
      SELECT * FROM memory_input_batches WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(batchId)));
  },

  assertInputBatchLease(agentId, batchId, leaseOwner) {
    const batch = this.getInputBatch(agentId, batchId);
    if (!batch || batch.status !== "processing" || batch.lease_owner !== clean(leaseOwner)) {
      const error = new Error("Input batch changed or its lease is owned by another worker.");
      error.code = "INPUT_BATCH_LEASE_LOST";
      throw error;
    }
    return batch;
  },

  recordInputBatchProcessingFailure(agentId, batchId, {
    leaseOwner,
    failure = {},
    maximumAttempts = 3,
    attemptIncrement = 1,
    failedAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedBatchId = clean(batchId);
    const normalizedLeaseOwner = clean(leaseOwner);
    const timestamp = new Date(clean(failedAt));
    if (!normalizedAgentId || !normalizedBatchId || !normalizedLeaseOwner
      || !Number.isFinite(timestamp.getTime())) {
      throw new Error("recordInputBatchProcessingFailure requires agentId, batchId, leaseOwner, and valid failedAt.");
    }
    const maximum = Math.min(20, Math.max(1, Math.trunc(Number(maximumAttempts) || 3)));
    const increment = Math.min(maximum, Math.max(1, Math.trunc(Number(attemptIncrement) || 1)));
    const diagnostic = {
      stage: clean(failure?.stage) || "processing",
      errorCode: clean(failure?.errorCode || failure?.code),
      errorName: clean(failure?.errorName || failure?.name) || "Error",
      errorMessage: clean(failure?.errorMessage || failure?.message) || "Unknown input processing failure.",
      failedAt: timestamp.toISOString(),
    };
    return this.transaction(() => {
      this.assertInputBatchLease(normalizedAgentId, normalizedBatchId, normalizedLeaseOwner);
      const events = this.database.prepare(`
        SELECT * FROM memory_input_events
        WHERE agent_id = ? AND batch_id = ? AND status = 'processing'
        ORDER BY occurred_at ASC, created_at ASC, rowid ASC
      `).all(normalizedAgentId, normalizedBatchId).map(normalizeInputEvent);
      const updated = [];
      for (const event of events) {
        const metadata = plainObject(event.metadata);
        const prior = plainObject(metadata.suzuMemoryProcessing);
        const priorAttempts = Math.max(0, Math.trunc(Number(prior.attemptCount) || 0));
        const attemptCount = Math.min(maximum, priorAttempts + increment);
        const failureHistory = Array.isArray(prior.failureHistory) ? [...prior.failureHistory] : [];
        failureHistory.push({ ...diagnostic, attempt: attemptCount });
        const nextMetadata = {
          ...metadata,
          suzuMemoryProcessing: {
            ...prior, attemptCount, maximumAttempts: maximum,
            lastFailure: { ...diagnostic, attempt: attemptCount }, failureHistory,
          },
        };
        this.database.prepare(`
          UPDATE memory_input_events
          SET metadata_json = ?, last_error = ?, updated_at = ?
          WHERE agent_id = ? AND id = ? AND batch_id = ? AND status = 'processing'
        `).run(canonicalJson(nextMetadata, {}), diagnostic.errorMessage, timestamp.toISOString(),
          normalizedAgentId, event.id, normalizedBatchId);
        updated.push(this.getInputEvent(normalizedAgentId, event.id));
      }
      const attempts = updated.length
        ? Math.max(...updated.map((event) => (
          Math.max(0, Math.trunc(Number(event.metadata?.suzuMemoryProcessing?.attemptCount) || 0))
        )))
        : 0;
      return {
        batch: this.getInputBatch(normalizedAgentId, normalizedBatchId),
        events: updated,
        attempts,
        maximumAttempts: maximum,
        exhausted: Boolean(updated.length) && updated.every((event) => (
          Number(event.metadata?.suzuMemoryProcessing?.attemptCount || 0) >= maximum
        )),
        diagnostic,
      };
    });
  },

  releaseInputBatchForSplit(agentId, batchId, { leaseOwner, maximumCoreMessages, recordLimit = true,
    errorMessage = "Extraction requires a smaller batch after reaching its output limit.", completedAt = nowIso() } = {}) {
    if (!Number.isSafeInteger(maximumCoreMessages) || maximumCoreMessages < 1 || maximumCoreMessages > 500) {
      throw new Error("Splitting an input batch requires a positive bounded message limit.");
    }
    agentId = clean(agentId);
    batchId = clean(batchId);
    leaseOwner = clean(leaseOwner);
    return this.transaction(() => {
      this.assertInputBatchLease(agentId, batchId, leaseOwner);
      const events = recordLimit ? this.database.prepare(`SELECT id, metadata_json FROM memory_input_events
        WHERE agent_id = ? AND batch_id = ? AND status = 'processing'`).all(agentId, batchId) : [];
      for (const event of events) {
        const metadata = parseJson(event.metadata_json, {});
        const prior = metadata.suzuMemoryProcessing;
        const processing = prior && typeof prior === 'object' && !Array.isArray(prior) ? prior : {};
        const priorLimit = processing.extractionMaximumMessages;
        this.database.prepare(`UPDATE memory_input_events SET metadata_json = ?
          WHERE agent_id = ? AND id = ? AND batch_id = ? AND status = 'processing'`).run(
          canonicalJson({ ...metadata, suzuMemoryProcessing: { ...processing,
            extractionMaximumMessages: Math.min(maximumCoreMessages,
              Number.isSafeInteger(priorLimit) && priorLimit > 0 ? priorLimit : maximumCoreMessages) } }, {}),
          agentId, event.id, batchId,
        );
      }
      return this.completeInputBatch(agentId, batchId, { success: false, leaseOwner,
        output: { status: 'split', maximumCoreMessages }, errorMessage, completedAt });
    });
  },

  completeInputBatch(agentId, batchId, { success, leaseOwner, output = {}, errorMessage = "", completedAt = nowIso() } = {}) {
    const normalizedAgentId = clean(agentId), normalizedBatchId = clean(batchId), normalizedLeaseOwner = clean(leaseOwner);
    if (!normalizedAgentId || !normalizedBatchId || !normalizedLeaseOwner || typeof success !== "boolean") {
      throw new Error("completeInputBatch requires agentId, batchId, leaseOwner, and success.");
    }
    const timestamp = new Date(clean(completedAt));
    if (!Number.isFinite(timestamp.getTime())) throw new Error("Input batch completedAt is invalid.");
    const finishedAt = timestamp.toISOString();
    const status = success ? "completed" : "failed";
    return this.transaction(() => {
      const batch = this.getInputBatch(normalizedAgentId, normalizedBatchId);
      if (!batch) throw new Error("Input batch was not found.");
      if (batch.status !== "processing") {
        if (status === "completed" && batch.status === "completed") return batch;
        throw Object.assign(new Error("Input batch is not processing."), { code: "INPUT_BATCH_LEASE_LOST" });
      }
      this.assertInputBatchLease(normalizedAgentId, normalizedBatchId, normalizedLeaseOwner);
      const batchUpdate = this.database.prepare(`
        UPDATE memory_input_batches
        SET status = ?, output_json = ?, error_message = ?, completed_at = ?,
            lease_owner = '', lease_expires_at = NULL, updated_at = ?
        WHERE agent_id = ? AND id = ? AND status = 'processing' AND lease_owner = ?
      `).run(status, canonicalJson(output, {}), status === "completed" ? "" : clean(errorMessage),
        finishedAt, finishedAt, normalizedAgentId, normalizedBatchId, normalizedLeaseOwner);
      if (Number(batchUpdate.changes || 0) !== 1) {
        throw Object.assign(new Error("Input batch changed or its lease is owned by another worker."), { code: "INPUT_BATCH_LEASE_LOST" });
      }
      if (!success) {
        updateProcessingInputEvent(this.database, {
          agentId: normalizedAgentId, batchId: normalizedBatchId, status: 'pending', nextBatchId: '',
          lastError: clean(errorMessage), disposition: 'pending', updatedAt: finishedAt,
        });
      } else {
        const rows = this.database.prepare(`SELECT id, metadata_json FROM memory_input_events
          WHERE agent_id = ? AND batch_id = ? AND status = 'processing'`).all(normalizedAgentId, normalizedBatchId);
        const retryTasks = new Set();
        for (const row of rows) {
          const metadata = parseJson(row.metadata_json, {});
          const retryId = clean(metadata?.suzuMemoryProcessing?.retryRequestedBy);
          if (retryId) retryTasks.add(retryId);
          const cleared = clearExtractionLimitMetadata(metadata);
          if (cleared) {
            updateProcessingInputEvent(this.database, {
              agentId: normalizedAgentId, batchId: normalizedBatchId, id: row.id, status: 'archived',
              disposition: 'processed', metadata: cleared, updatedAt: finishedAt,
            });
          }
        }
        updateProcessingInputEvent(this.database, {
          agentId: normalizedAgentId, batchId: normalizedBatchId, status: 'archived',
          disposition: 'processed', updatedAt: finishedAt,
        });
        for (const id of retryTasks) this.settleInputExtractionRetry(normalizedAgentId, id, finishedAt);
      }
      return this.getInputBatch(normalizedAgentId, normalizedBatchId);
    });
  },

  requeueArchivedInputEventsForHumanRetry({
    agentId,
    eventIds = [],
    retryTaskId = "",
    originalBatchId = "",
    reviewedBy = "human",
    reason = "",
    retriedAt = nowIso(),
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedEventIds = cleanStringList(eventIds);
    const normalizedTaskId = clean(retryTaskId);
    const timestamp = new Date(clean(retriedAt));
    if (!normalizedAgentId || !normalizedEventIds.length || !normalizedTaskId || !clean(originalBatchId)
      || !Number.isFinite(timestamp.getTime())) {
      throw new Error("Requeueing archived input events requires Agent, event ids, review task, and valid time.");
    }
    return this.transaction(() => {
      const placeholders = normalizedEventIds.map(() => "?").join(", ");
      const events = this.database.prepare(`
        SELECT * FROM memory_input_events
        WHERE agent_id = ? AND id IN (${placeholders})
        ORDER BY occurred_at ASC, created_at ASC, rowid ASC
      `).all(normalizedAgentId, ...normalizedEventIds).map(normalizeInputEvent);
      const retriedIso = timestamp.toISOString();
      for (const event of events) {
        // A re-opened review keeps receipts from completed segments and leases
        // of segments already running. Only the original archive is requeued.
        if (event.lifecycle !== 'active' || event.status !== 'archived' || event.batch_id !== originalBatchId) continue;
        const metadata = plainObject(event.metadata);
        const processing = plainObject(metadata.suzuMemoryProcessing);
        const {
          attemptCount: _attemptCount, maximumAttempts: _maximumAttempts,
          lastFailure: _lastFailure, failureHistory: _failureHistory, ...retryableProcessing
        } = processing;
        const humanRetries = Array.isArray(processing.humanRetries) ? [...processing.humanRetries] : [];
        humanRetries.push({
          taskId: normalizedTaskId, retriedAt: retriedIso,
          reviewedBy: clean(reviewedBy) || 'human', reason: clean(reason),
        });
        this.database.prepare(`
          UPDATE memory_input_events
          SET status = 'pending', batch_id = '', last_error = '',
              processing_disposition = 'pending', metadata_json = ?, updated_at = ?
          WHERE agent_id = ? AND id = ? AND status = 'archived' AND lifecycle = 'active'
        `).run(
          canonicalJson({
            ...metadata,
            suzuMemoryProcessing: { ...retryableProcessing, attemptCount: 0, humanRetries, retryRequestedBy: normalizedTaskId },
          }, {}),
          retriedIso, normalizedAgentId, event.id,
        );
      }
      return this.settleInputExtractionRetry(normalizedAgentId, normalizedTaskId, retriedIso);
    });
  },

  settleInputExtractionRetry(agentId, taskId, timestamp = nowIso()) {
    const task = this.getMaintenanceTask(agentId, taskId);
    if (task?.task_type !== 'long-term-extraction' || task.payload.extractionRepair) return { task, progress: null };
    const ids = cleanStringList(task.payload.eventIds);
    const rows = this.database.prepare(`SELECT event.id, event.lifecycle, event.status,
      event.processing_disposition, event.batch_id, batch.status AS batchStatus, batch.output_json,
      json_extract(event.metadata_json, '$.suzuMemoryProcessing.humanRetries[#-1]') AS retry
      FROM memory_input_events event LEFT JOIN memory_input_batches batch ON batch.id=event.batch_id
      WHERE event.agent_id=? AND event.id IN (SELECT value FROM json_each(?))`)
      .all(agentId, JSON.stringify(ids));
    const progress = { total: ids.length, completed: 0, withdrawn: ids.length - rows.length,
      remainingEventIds: [], failureReviewTaskIds: [], quarantined: 0 };
    const childReviews = new Set();
    let reviewRequest;
    for (const row of rows) {
      if (row.lifecycle !== 'active') { progress.withdrawn++; continue; }
      const retry = parseJson(row.retry, null);
      if (retry?.taskId === taskId) reviewRequest ||= retry;
      if (row.processing_disposition === 'quarantined') {
        progress.quarantined++;
        continue;
      }
      if (row.status !== 'archived' || row.batchStatus !== 'completed' || row.batch_id === task.payload.batchId) {
        progress.remainingEventIds.push(row.id);
        continue;
      }
      const output = parseJson(row.output_json, {});
      if (output.retryWithdrawnEventIds?.includes(row.id)) progress.withdrawn++;
      else if (!output.degraded) progress.completed++;
      else if (output.failureReviewTaskId && output.failureReviewTaskId !== taskId) childReviews.add(output.failureReviewTaskId);
      else progress.remainingEventIds.push(row.id);
    }
    progress.failureReviewTaskIds = [...childReviews];
    if (task.status !== 'failed' || task.review_state !== 'pending' || progress.remainingEventIds.length
      || progress.quarantined || !progress.total || (!reviewRequest && progress.withdrawn !== progress.total)) {
      return { task, progress };
    }
    const complete = progress.completed > 0 && !childReviews.size;
    const note = complete ? (reviewRequest?.reason || 'All remaining extraction sources were retried.')
      : childReviews.size ? `Remaining extraction failures are recorded in: ${[...childReviews].join(', ')}.`
        : 'Original extraction sources were withdrawn.';
    return { progress, task: this.reviewMaintenanceTaskFailure({
      agentId, taskId, action: complete ? 'accept' : 'dismiss',
      reviewedBy: reviewRequest?.reviewedBy || 'human', note, reviewedAt: timestamp,
    }) };
  },

  recoverInputExtractionRetries(agentId) {
    return this.transaction(() => {
      const tasks = this.database.prepare(`SELECT DISTINCT task.id FROM memory_input_events event
        JOIN memory_maintenance_tasks task ON task.id=json_extract(event.metadata_json, '$.suzuMemoryProcessing.retryRequestedBy')
          AND task.agent_id=event.agent_id
        WHERE event.agent_id=? AND task.task_type='long-term-extraction'
          AND task.status='failed' AND task.review_state='pending' AND event.lifecycle<>'active'`).all(agentId);
      for (const { id } of tasks) this.settleInputExtractionRetry(agentId, id);
    });
  },

  listInputBatches(agentId, { limit = 100, offset = 0 } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) throw new Error("listInputBatches requires agentId.");
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    const skip = Math.max(0, Math.trunc(Number(offset) || 0));
    return this.database.prepare(`
      SELECT * FROM memory_input_batches
      WHERE agent_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(normalizedAgentId, maximum, skip).map(normalizeInputBatch);
  },
};

export const ingestionDecisionMethods = {
  recordIngestionDecision({
    id = "",
    agentId,
    batchId,
    candidateIndex,
    decision,
    resultStatus,
    reasonCodes = [],
    candidate = {},
    sourceRefs = [],
    sourceIds = [],
    knownAt = null,
    memoryId = null,
    provisionalMemoryId = null,
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedBatchId = clean(batchId);
    const normalizedDecision = clean(decision);
    const normalizedResultStatus = clean(resultStatus);
    const index = Number(candidateIndex);
    if (!normalizedAgentId || !normalizedBatchId || !Number.isInteger(index) || index < 0) {
      throw new Error("Ingestion decision requires agentId, batchId, and candidateIndex.");
    }
    if (!["store", "review", "reject"].includes(normalizedDecision)) {
      throw new Error(`Unknown ingestion decision: ${normalizedDecision || "(empty)"}.`);
    }
    if (!normalizedResultStatus) throw new Error("Ingestion decision requires resultStatus.");
    const normalizedMemoryId = clean(memoryId) || null;
    if (normalizedMemoryId) {
      const memory = this.getMemory(normalizedMemoryId);
      if (!memory || memory.agent_id !== normalizedAgentId) {
        throw new Error("Ingestion decision memory must belong to the same Agent.");
      }
    }
    const normalizedProvisionalMemoryId = clean(provisionalMemoryId) || null;
    if (normalizedProvisionalMemoryId) {
      const provisional = this.getMemory(normalizedProvisionalMemoryId);
      if (!provisional
        || provisional.agent_id !== normalizedAgentId
        || provisional.layer !== "provisional") {
        throw new Error("Ingestion decision provisional memory must belong to the same Agent and use the provisional layer.");
      }
      if (normalizedDecision !== "review") {
        throw new Error("Only review decisions can link provisional memory.");
      }
    }
    const decisionId = clean(id) || stableId(
      "ingest",
      normalizedAgentId,
      normalizedBatchId,
      index,
    );
    const timestamp = nowIso();
    this.database.prepare(`
      INSERT INTO memory_ingestion_decisions (
        id, agent_id, batch_id, candidate_index, decision,
        result_status, review_state, reason_codes_json,
        candidate_json, source_refs_json, source_ids_json,
        known_at, memory_id, provisional_memory_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, batch_id, candidate_index) DO NOTHING
    `).run(
      decisionId,
      normalizedAgentId,
      normalizedBatchId,
      index,
      normalizedDecision,
      normalizedResultStatus,
      normalizedDecision === "review" ? "pending" : "not_applicable",
      json(Array.isArray(reasonCodes) ? reasonCodes.map(clean).filter(Boolean) : [], []),
      json(candidate && typeof candidate === "object" ? candidate : {}, {}),
      json(Array.isArray(sourceRefs) ? sourceRefs.map(clean).filter(Boolean) : [], []),
      json(Array.isArray(sourceIds) ? sourceIds.map(clean).filter(Boolean) : [], []),
      clean(knownAt) || null,
      normalizedMemoryId,
      normalizedProvisionalMemoryId,
      timestamp,
      timestamp,
    );
    return normalizeIngestionDecision(this.database.prepare(`
      SELECT * FROM memory_ingestion_decisions
      WHERE agent_id = ? AND batch_id = ? AND candidate_index = ?
    `).get(normalizedAgentId, normalizedBatchId, index));
  },

  getNextIngestionCandidateIndex(agentId, batchId) {
    const normalizedAgentId = clean(agentId), normalizedBatchId = clean(batchId);
    if (!normalizedAgentId || !normalizedBatchId) throw new Error('Reading the next ingestion index requires agentId and batchId.');
    const row = this.database.prepare(`
      SELECT candidate_index FROM memory_ingestion_decisions
      WHERE agent_id = ? AND batch_id = ? ORDER BY candidate_index DESC LIMIT 1
    `).get(normalizedAgentId, normalizedBatchId);
    return row ? Number(row.candidate_index) + 1 : 0;
  },

  listIngestionEntityBindings({ agentId, batchId, entityScopes }) {
    const scopes = cleanStringList(entityScopes);
    if (!clean(batchId) || !scopes.length) return [];
    return this.database.prepare(`WITH scoped AS (
      SELECT CASE WHEN json_type(resolved_candidate_json, '$.entityBindings') = 'object'
        THEN resolved_candidate_json ELSE candidate_json END AS candidate
      FROM memory_ingestion_decisions WHERE agent_id = ? AND batch_id = ?
    ) SELECT DISTINCT entity.*, json_extract(scoped.candidate, '$.entityBindingScope') AS binding_scope,
        reference.key AS binding_ref
      FROM scoped JOIN json_each(scoped.candidate, '$.entityBindings') reference
      JOIN entities entity ON entity.id = reference.value AND entity.agent_id = ?
      WHERE entity.kind NOT IN ('person', 'agent') AND json_extract(scoped.candidate, '$.entityScope') IN (SELECT value FROM json_each(?))
      ORDER BY binding_scope, binding_ref, entity.id`).all(clean(agentId), clean(batchId), clean(agentId), JSON.stringify(scopes))
      .map(row => ({ scope: row.binding_scope, ref: row.binding_ref, entity: normalizeEntity(row) }));
  },

  listIngestionDecisions(agentId, {
    batchId = "",
    reviewState = "",
    limit = 100,
  } = {}) {
    const clauses = ["agent_id = ?"];
    const parameters = [clean(agentId)];
    if (!parameters[0]) throw new Error("listIngestionDecisions requires agentId.");
    if (clean(batchId)) {
      clauses.push("batch_id = ?");
      parameters.push(clean(batchId));
    }
    if (clean(reviewState)) {
      clauses.push("review_state = ?");
      parameters.push(clean(reviewState));
    }
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    return this.database.prepare(`
      SELECT * FROM memory_ingestion_decisions
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC, candidate_index ASC
      LIMIT ?
    `).all(...parameters, maximum).map(normalizeIngestionDecision);
  },

  getIngestionDecision(agentId, decisionId) {
    return normalizeIngestionDecision(this.database.prepare(`
      SELECT * FROM memory_ingestion_decisions
      WHERE agent_id = ? AND id = ?
    `).get(clean(agentId), clean(decisionId)));
  },

  getIngestionDecisionByBatchCandidate(agentId, batchId, candidateIndex) {
    const normalizedAgentId = clean(agentId);
    const normalizedBatchId = clean(batchId);
    const index = Number(candidateIndex);
    if (!normalizedAgentId || !normalizedBatchId || !Number.isInteger(index) || index < 0) {
      throw new Error("Reading an ingestion decision requires agentId, batchId, and candidateIndex.");
    }
    return normalizeIngestionDecision(this.database.prepare(`
      SELECT * FROM memory_ingestion_decisions
      WHERE agent_id = ? AND batch_id = ? AND candidate_index = ?
    `).get(normalizedAgentId, normalizedBatchId, index));
  },

  deferIngestionDecisionForReview({
    agentId,
    decisionId,
    reasonCodes = [],
    provisionalMemoryId,
  } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedDecisionId = clean(decisionId);
    const normalizedProvisionalMemoryId = clean(provisionalMemoryId);
    if (!normalizedAgentId || !normalizedDecisionId || !normalizedProvisionalMemoryId) {
      throw new Error("Deferring an ingestion decision requires agentId, decisionId, and provisionalMemoryId.");
    }
    const existing = this.getIngestionDecision(normalizedAgentId, normalizedDecisionId);
    if (!existing) throw new Error("Ingestion decision does not exist for this Agent.");
    if (!["not_applicable", "pending"].includes(existing.review_state)) {
      throw new Error(`Ingestion decision is already ${existing.review_state}.`);
    }
    const provisional = this.getMemory(normalizedProvisionalMemoryId);
    if (!provisional
      || provisional.agent_id !== normalizedAgentId
      || provisional.layer !== "provisional") {
      throw new Error("Deferred review memory must belong to the same Agent and use the provisional layer.");
    }
    const normalizedReasons = Array.isArray(reasonCodes)
      ? reasonCodes.map(clean).filter(Boolean)
      : [];
    this.database.prepare(`
      UPDATE memory_ingestion_decisions
      SET decision = 'review',
          result_status = 'review',
          review_state = 'pending',
          reason_codes_json = ?,
          provisional_memory_id = ?,
          updated_at = ?
      WHERE agent_id = ? AND id = ?
    `).run(
      json(normalizedReasons, []),
      normalizedProvisionalMemoryId,
      nowIso(),
      normalizedAgentId,
      normalizedDecisionId,
    );
    return this.getIngestionDecision(normalizedAgentId, normalizedDecisionId);
  },

  listPendingProvisionalMemories(agentId, { limit = 500, offset = 0, memoryIds = null, idsOnly = false } = {}) {
    const normalizedAgentId = clean(agentId);
    if (!normalizedAgentId) {
      throw new Error("listPendingProvisionalMemories requires agentId.");
    }
    const sqlLimit = limit === Infinity ? -1 : Math.max(1, Math.trunc(Number(limit) || 500));
    const skip = Math.max(0, Math.trunc(Number(offset) || 0));
    const selected = memoryIds == null ? null : [...new Set(memoryIds.map(clean).filter(Boolean))];
    if (selected?.length === 0) return [];
    const memories = selected ? 'json_each(?) AS selected CROSS JOIN memory_nodes AS memory ON memory.id = selected.value'
      : 'memory_nodes AS memory';
    const join = selected ? 'CROSS JOIN' : 'JOIN';
    const projection = idsOnly ? 'memory.id' : 'memory.*';
    return this.database.prepare(`
      WITH eligible AS (
        SELECT ${idsOnly ? 'memory.id, memory.agent_id, memory.metadata_json' : 'memory.*'} FROM ${memories}
        WHERE memory.agent_id = ? AND memory.layer = 'provisional' AND memory.status <> 'deleted'
          AND NOT EXISTS (
            SELECT 1 FROM memory_sources link JOIN source_records source ON source.id = link.source_id
            WHERE link.memory_id = memory.id AND NOT (${currentReviewSource})
          )
      )
      SELECT * FROM (
        SELECT ${projection},
               decision.id AS provisional_decision_id,
               decision.reason_codes_json AS provisional_reason_codes_json,
               decision.created_at AS provisional_created_at
        FROM eligible AS memory
        ${join} memory_ingestion_decisions AS decision
          ON decision.provisional_memory_id = memory.id
         AND memory.agent_id = decision.agent_id
        WHERE decision.agent_id = ?
          AND decision.decision = 'review'
          AND decision.review_state = 'pending'
        UNION ALL
        SELECT ${projection}, proposal.id AS provisional_decision_id,
               '[]' AS provisional_reason_codes_json, proposal.created_at AS provisional_created_at
        FROM eligible AS memory
        ${join} memory_reported_state_proposals AS proposal ON proposal.agent_id = memory.agent_id
          AND json_extract(memory.metadata_json, '$.reportedStateProposalId') = proposal.id
        WHERE proposal.agent_id = ? AND proposal.review_state = 'pending'
        UNION ALL
        SELECT ${projection}, proposal.id AS provisional_decision_id,
               '[]' AS provisional_reason_codes_json, proposal.created_at AS provisional_created_at
        FROM eligible AS memory
        ${join} memory_preference_state_proposals AS proposal ON proposal.agent_id = memory.agent_id
          AND json_extract(memory.metadata_json, '$.preferenceProposalId') = proposal.id
        WHERE proposal.agent_id = ? AND proposal.review_state = 'pending'
      )
      ORDER BY provisional_created_at DESC, provisional_decision_id ASC, id ASC
      LIMIT ? OFFSET ?
    `).all(...(selected ? [JSON.stringify(selected)] : []), normalizedAgentId,
      normalizedAgentId, normalizedAgentId, normalizedAgentId, sqlLimit, skip).map((row) => idsOnly ? row.id : ({
      ...normalizeNode(row),
      provisionalDecisionId: clean(row.provisional_decision_id),
      provisionalReasonCodes: parseJson(row.provisional_reason_codes_json, []),
      provisionalCreatedAt: clean(row.provisional_created_at),
    }));
  },

  resolveIngestionDecision({
    agentId,
    decisionId,
    resolution,
    memoryId = null,
    resolvedCandidate = {},
    note = "",
    resolvedBy = "human",
  }) {
    const normalizedAgentId = clean(agentId);
    const normalizedDecisionId = clean(decisionId);
    const normalizedResolution = clean(resolution);
    if (!normalizedAgentId || !normalizedDecisionId) {
      throw new Error("Resolving an ingestion decision requires agentId and decisionId.");
    }
    if (!["accepted", "dismissed"].includes(normalizedResolution)) {
      throw new Error(`Unknown ingestion resolution: ${normalizedResolution || "(empty)"}.`);
    }
    const existing = this.getIngestionDecision(normalizedAgentId, normalizedDecisionId);
    if (!existing) throw new Error("Ingestion decision does not exist for this Agent.");
    if (existing.review_state !== "pending") {
      throw new Error(`Ingestion decision is already ${existing.review_state}.`);
    }
    const normalizedMemoryId = clean(memoryId) || null;
    if (normalizedResolution === "accepted") {
      if (!normalizedMemoryId) throw new Error("Accepted ingestion decision requires memoryId.");
      const memory = this.getMemory(normalizedMemoryId);
      if (!memory || memory.agent_id !== normalizedAgentId) {
        throw new Error("Accepted memory must belong to the same Agent.");
      }
    } else if (normalizedMemoryId) {
      throw new Error("Dismissed ingestion decision cannot link a memory.");
    }
    const timestamp = nowIso();
    const result = this.database.prepare(`
      UPDATE memory_ingestion_decisions
      SET review_state = ?, memory_id = ?, resolved_candidate_json = ?,
          resolution_note = ?, resolved_by = ?, resolved_at = ?, updated_at = ?
      WHERE agent_id = ? AND id = ? AND review_state = 'pending'
    `).run(
      normalizedResolution,
      normalizedMemoryId,
      json(resolvedCandidate && typeof resolvedCandidate === "object" ? resolvedCandidate : {}, {}),
      clean(note),
      clean(resolvedBy) || "human",
      timestamp,
      timestamp,
      normalizedAgentId,
      normalizedDecisionId,
    );
    if (Number(result.changes) !== 1) {
      throw new Error("Ingestion decision changed before it could be resolved.");
    }
    return this.getIngestionDecision(normalizedAgentId, normalizedDecisionId);
  },
};

export const eventContinuityMethods = {
  bindEventContinuity({ agentId, memoryId, resolution, candidateId = '', relation = '', contentHash, rationale, sourceQuotes, candidateIds = [], evidenceSourceIds = [], provenance = 'event-continuity-v1' }) {
    const memory = this.getMemory(memoryId);
    const target = resolution === 'matched' ? this.getMemory(candidateId) : null;
    for (const item of [memory, ...(target ? [target] : [])]) {
      if (!item || item.agent_id !== agentId || item.kind !== 'event'
        || !(['active', 'superseded'].includes(item.status) || isCurrentDisputeAnchor(item))
        || item.layer === 'provisional') throw new Error('Event continuity requires stored events from the same Agent.');
    }
    if (!['new', 'ambiguous', 'matched'].includes(resolution) || (resolution === 'matched' && (!target || target.id === memory.id
      || !memoryWorldsCompatible(memory, target, { allowRealSpaces: true })))) throw new Error('Invalid event continuity target.');
    if ((target && !['same_thread', 'completes', 'cancels', 'corrects', 'contradicts'].includes(relation))
      || (!target && (candidateId || relation))) throw new Error('Invalid event continuity relation.');
    const disputing = relation === 'contradicts';
    if (disputing) {
      if (target.status !== 'active' && !isCurrentDisputeAnchor(target)) {
        throw new Error('Event dispute requires a live earlier event.');
      }
      const view = executionEventSourceView(this, agentId);
      const cited = new Set(evidenceSourceIds);
      const sources = node => this.listMemorySources(node.id).filter(source => source.lifecycle === 'active'
        && cited.has(source.id) && (!view || view.sourceIds.has(source.id)));
      const evidence = node => sourceQuotes && node.evidence_mode === 'manual'
        ? { ...node, content: this.readMemoryPersonText(node.id, 'content') } : node;
      rationale = bindEventContradictionRationale(rationale, evidence(memory), evidence(target), sources(memory), sources(target),
        undefined, undefined, sourceQuotes);
      if (!rationale) {
        throw new Error('Event dispute requires verbatim evidence from both events.');
      }
    }
    const identityOwner = target || memory;
    const canonicalKey = identityOwner.metadata?.eventIdentityKey || stableId('event', agentId, identityOwner.id);
    return this.transaction(() => {
      const write = (node, metadata) => {
        withEmbeddingInputMutation(this, [node.id], () => this.database.prepare(
          'UPDATE memory_nodes SET canonical_key = ?, metadata_json = ?, updated_at = ? WHERE agent_id = ? AND id = ?')
          .run(canonicalKey, json({ ...node.metadata, ...metadata, eventIdentityKey: canonicalKey }, {}), nowIso(), agentId, node.id));
        this.syncSearch(node.id);
      };
      // A retried older record may already have newer descendants. Move its
      // entire identity group when its own earlier continuation is resolved.
      const previousIdentity = memory.metadata?.eventIdentityKey;
      if (target && previousIdentity && previousIdentity !== canonicalKey) {
        const descendants = this.database.prepare(`SELECT id FROM memory_nodes WHERE agent_id = ? AND kind = 'event'
          AND status <> 'deleted' AND json_extract(metadata_json, '$.eventIdentityKey') = ?`).all(agentId, previousIdentity);
        const sourceView = executionEventSourceView(this, agentId);
        for (const { id } of descendants) {
          const node = this.getMemory(id);
          if (sourceView && !sourceView.allows(node)) throw Object.assign(new Error('Event identity group awaits an eligible source scope.'), { code: 'EVENT_SOURCE_TASK_DEFERRED' });
          if (!memoryWorldsCompatible(memory, node, { allowRealSpaces: true })) throw new Error('Event identity group crosses incompatible worlds.');
          write(node, {});
        }
      }
      if (target && target.metadata?.eventIdentityKey !== canonicalKey) write(target, {});
      write(memory, { eventContinuity: { resolution, targetMemoryId: target?.id || '', relation,
        contentHash, rationale: rationale?.text ?? rationale,
        ...(rationale?.personSpans?.length && { personSpans: { rationale: rationale.personSpans } }),
        candidateIds, evidenceSourceIds }, ...(disputing && { memoryDisputeSide: true }) });
      if (target) for (const edgeRelation of new Set(['same_thread', ...(disputing ? [] : [relation])])) this.upsertEdge({
        agentId, fromMemoryId: memory.id, toMemoryId: target.id, relation: edgeRelation,
        direction: 'directed', weight: 1, confidence: 1, provenance,
        metadata: { evidenceSourceIds, rationale: rationale?.text ?? rationale,
          ...(rationale?.personSpans?.length && { personSpans: { rationale: rationale.personSpans } }) },
      });
      if (target) retireRedundantEventAssociations(this.database, agentId, memory.id, target.id);
      if (disputing) {
        recordMemoryDispute(this, { anchor: this.getMemory(target.id), side: this.getMemory(memory.id), confidence: memory.confidence });
        refreshMemoryDisputes(this, agentId, [memory.id]);
      }
      const stored = this.getMemory(memory.id);
      const prior = memory.metadata.eventContinuity;
      if (['completes', 'cancels'].includes(prior?.relation)
        && (prior.relation !== relation || prior.targetMemoryId !== target?.id
          || (prior.evidenceSourceIds || []).some(id => !evidenceSourceIds.includes(id)))) {
        revalidateEventGoalEvaluations(this, agentId, [memory.id]);
      }
      queueEventGoalEvaluations(this, agentId, stored, target, relation, evidenceSourceIds);
      return stored;
    });
  },
};

export const sourceLinkMethods = {
  linkSource(memoryId, sourceId, relation = "evidence", {
    authority = "unknown",
    sourceTrust = 0.5,
    evidenceStrength = 1,
    provenance = "",
    metadata = {},
  } = {}) {
    const normalizedAuthority = clean(authority) || "unknown";
    if (!SOURCE_AUTHORITIES.includes(normalizedAuthority)) {
      throw new Error(`Unknown source authority: ${normalizedAuthority}.`);
    }
    const memory = this.personStorageEnabled() ? this.getMemory(memoryId) : null;
    const updatesFacts = Boolean(memory && memory.representation_layer === 'reported'
      && ['identity', 'relationship'].includes(memory.state_family));
    const nonHostEntityIds = memory ? listNonHostPersonEntityIdsForMemories(this, memory.agent_id, [memoryId]) : [];
    const write = () => {
      const source = updatesFacts && this.getSource(sourceId);
      const linkMetadata = { ...metadata };
      delete linkMetadata.personFactSamePersonWitness;
      if (source) {
        const observation = linkMetadata.observationId && this.getStateEvidenceObservation(source.agent_id, linkMetadata.observationId);
        linkMetadata.personFactSourceVersion = observedPersonSourceVersion(observation, sourceId) || personFactSourceVersion(source);
      }
      const timestamp = nowIso();
      this.database.prepare(`
        INSERT INTO memory_sources (
          memory_id, source_id, relation, authority,
          source_trust, evidence_strength, provenance,
          metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(memory_id, source_id, relation) DO UPDATE SET
          authority = excluded.authority,
          source_trust = excluded.source_trust,
          evidence_strength = excluded.evidence_strength,
          provenance = excluded.provenance,
          metadata_json = CASE WHEN
            json_extract(memory_sources.metadata_json,'$.personFactSourceVersion') =
              json_extract(excluded.metadata_json,'$.personFactSourceVersion')
            AND json_extract(memory_sources.metadata_json,'$.observationId') =
              json_extract(excluded.metadata_json,'$.observationId')
            AND json_type(memory_sources.metadata_json,'$.personFactSamePersonWitness')='text'
            THEN json_set(excluded.metadata_json,'$.personFactSamePersonWitness',
              json_extract(memory_sources.metadata_json,'$.personFactSamePersonWitness'))
            ELSE excluded.metadata_json END,
          updated_at = excluded.updated_at
      `).run(
        memoryId,
        sourceId,
        clean(relation) || "evidence",
        normalizedAuthority,
        bounded(sourceTrust, 0.5),
        bounded(evidenceStrength, 1),
        clean(provenance),
        json(linkMetadata, {}),
        timestamp,
        timestamp,
      );
      // Adding support to an indexed relationship leaves the projected fact intact.
      if (updatesFacts && !(linkMetadata.sameStateConfirmation && this.database.prepare(`
        SELECT 1 FROM person_fact_index WHERE source_memory_id=? AND fact_kind='relationship' LIMIT 1
      `).get(memoryId))) this.queuePersonProjection({ factId: memoryId });
      for (const entityId of nonHostEntityIds) {
        this.queuePersonProjection({ agentId: memory.agent_id, entityId });
      }
    };
    if ((updatesFacts || nonHostEntityIds.length) && !this.transactionDepth) this.transaction(write, { savepoint: true });
    else write();
  },
};
