import {
  processPendingStateAnalysisRequests,
  DEFAULT_MAXIMUM_STATE_REQUESTS,
} from "@suzu-memory/analysis";
import {
  assertEventSourceExecutionCurrent,
  executionEventSourceView,
  rebuildAssociationGraph,
} from "@suzu-memory/core";
import { syncMemoryEmbeddings } from "@suzu-memory/embedding-indexer";
import {
  appendCompanionEvents,
  processPendingCompanionEvents,
  retryCompanionExtractionRepair,
  reviseCompanionEvent,
} from "@suzu-memory/ingestion";
import {
  runEmbeddingMaintenance,
  runSemanticMemoryMaintenance,
} from "@suzu-memory/maintenance";
import { processPlannedConsolidationRuns } from "@suzu-memory/structurer";
import {
  clean,
  maintenanceFailure,
  requireMaintenanceScope,
  validDate,
} from "./service-helpers.mjs";

const RETRYABLE_CLIENT_HTTP_STATUSES = new Set([408, 425, 429]);

function isNonRetryableExtractionError(error) {
  if (!error) return false;
  if (error.name === "AbortError" || error.code === "ABORT_ERR") return true;
  if (error.code === "INPUT_BATCH_LEASE_LOST") return true;
  const status = Number(error.status ?? error.statusCode ?? error.httpStatus ?? error.diagnostics?.status);
  return Number.isInteger(status) && status >= 400 && status < 500 && !RETRYABLE_CLIENT_HTTP_STATUSES.has(status);
}

export const maintenanceMethods = {
  appendEvents(events) {
    return this.withRepository((repository) => appendCompanionEvents({
      repository,
      agentId: this.agentId,
      identity: this.companionIdentity(),
      events,
      maximumEventCharacters: this.defaults.ingestion.maximumEventCharacters,
    }));
  },

  appendEvent(event) {
    return this.appendEvents([event]);
  },

  reviseEvent(targetEventId, {
    action,
    replacementEvent = null,
    revisionId = "",
    reason = "",
    metadata = {},
    now = new Date(),
  } = {}) {
    return this.withRepository((repository) => reviseCompanionEvent({
      repository,
      agentId: this.agentId,
      targetEventId,
      action,
      replacementEvent,
      revisionId,
      reason,
      metadata,
      identity: this.companionIdentity(),
      maximumEventCharacters: this.defaults.ingestion.maximumEventCharacters,
      createdAt: validDate(now, "event revision now"),
    }));
  },

  listEventSourceInputs(options = {}) {
    return this.withRepository((repository) => repository.listEventSourceInputs(this.agentId, options), { readOnly: true });
  },

  listInputEvents(options = {}) {
    return this.withRepository(
      (repository) => repository.listInputEvents(this.agentId, options),
      { readOnly: true },
    );
  },

  listInputBatches(options = {}) {
    return this.withRepository(
      (repository) => repository.listInputBatches(this.agentId, options),
      { readOnly: true },
    );
  },

  recoverProcessingEvents({
    batchId = "",
    force = false,
    now = new Date(),
  } = {}) {
    return this.withRepository((repository) => repository.recoverProcessingInputBatches(
      this.agentId,
      {
        batchId,
        force: Boolean(force),
        recoveredAt: validDate(now, "event recovery now").toISOString(),
        errorMessage: force
          ? "Input batch was explicitly recovered before completion."
          : "Input batch lease expired before completion.",
      },
    ));
  },

  recoverRunningMaintenance({
    force = false,
    now = new Date(),
  } = {}) {
    const recoveredAt = validDate(now, "maintenance recovery now").toISOString();
    return this.withRepository((repository) => ({
      tasks: repository.recoverRunningMaintenanceTasks(this.agentId, {
        force: Boolean(force),
        recoveredAt,
      }),
      consolidations: repository.recoverRunningConsolidationRuns(this.agentId, {
        force: Boolean(force),
        recoveredAt,
      }),
      stateAnalysis: repository.recoverStateAnalysisRequests(this.agentId, { force: Boolean(force), recoveredAt }),
    }));
  },

  async retryLongTermExtractionFailure(taskId, {
    actor = "human",
    reason = "",
    generator = this.providers.generator,
    now = new Date(),
  } = {}) {
    const normalizedTaskId = clean(taskId);
    if (!normalizedTaskId) throw new Error("Retrying long-term extraction requires a review task id.");
    if (typeof generator !== "function") {
      throw new Error("Long-term extraction retry requires a generation provider.");
    }
    const executionTime = validDate(now, "long-term extraction retry now");
    const { task, progress: initialProgress } = this.withRepository((repository) => repository.transaction(() => {
      const current = repository.getMaintenanceTask(this.agentId, normalizedTaskId);
      if (!current || current.task_type !== "long-term-extraction"
        || current.status !== "failed" || current.review_state !== "pending") {
        throw new Error("Long-term extraction failure is not awaiting human retry.");
      }
      const eventIds = [...new Set(
        (Array.isArray(current.payload?.eventIds) ? current.payload.eventIds : [])
          .map(clean)
          .filter(Boolean),
      )];
      const view = executionEventSourceView(repository, this.agentId);
      if (view && !current.payload.extractionRepair && eventIds.some((id) => (
        repository.getInputEvent(this.agentId, id)?.lifecycle === "active" && !view.inputIds.has(id)
      ))) {
        throw Object.assign(new Error("Extraction review sources await an eligible scope."), { code: "EVENT_SOURCE_TASK_DEFERRED" });
      }
      if (!eventIds.length) {
        throw new Error("Long-term extraction failure has no recoverable source events.");
      }
      if (current.payload.extractionRepair) return { task: current };
      return repository.requeueArchivedInputEventsForHumanRetry({
        agentId: this.agentId,
        eventIds,
        retryTaskId: current.id,
        originalBatchId: current.payload.batchId,
        reviewedBy: actor,
        reason: clean(reason),
        retriedAt: executionTime.toISOString(),
      });
    }));
    if (task.payload.extractionRepair) {
      const result = await this.withRepository((repository) => retryCompanionExtractionRepair({
        repository, agentId: this.agentId, task, generator, identity: this.companionIdentity(),
        completedAt: executionTime.toISOString(), usageLedgerPath: this.paths.usageLedgerPath,
        reviewedBy: clean(actor) || "human", reviewNote: reason,
      }));
      const remaining = result.failureReviewTask;
      return {
        status: remaining ? "retry-degraded" : result.status === "source-invalidated" ? "source-invalidated" : "retried",
        result,
        reviewTask: remaining || this.withRepository((repository) => repository.getMaintenanceTask(this.agentId, task.id), { readOnly: true }),
      };
    }
    let result = null;
    let latestError = null;
    const candidateEventIds = initialProgress.remainingEventIds;
    for (let attempt = 0; candidateEventIds.length && attempt < 3; attempt += 1) {
      try {
        result = await this.processPendingEvents({
          candidateEventIds,
          generator,
          now: executionTime,
        });
        break;
      } catch (error) {
        assertEventSourceExecutionCurrent();
        if (isNonRetryableExtractionError(error)) throw error;
        latestError = error;
      }
    }
    if (!result && latestError) throw latestError;
    return this.withRepository((repository) => repository.transaction(() => {
      const { task: reviewTask, progress } = repository.settleInputExtractionRetry(
        this.agentId, normalizedTaskId, executionTime.toISOString(),
      );
      const status = reviewTask?.review_state === "accepted" ? "retried"
        : !progress || progress.withdrawn === progress.total ? "source-invalidated"
          : progress.remainingEventIds.length ? "retry-partial" : "retry-degraded";
      return { status, result, reviewTask, progress };
    }));
  },

  processPendingEvents({
    chunkPolicy = null,
    maximumEvents = 100,
    maximumContentCharacters,
    maximumContentTokens,
    candidateEventIds = [],
    leaseSeconds = this.defaults.ingestion.leaseSeconds,
    generator = this.providers.generator,
    previousContextEvents = [],
    continuationGuidanceEvents = [],
    archiveWindows = [],
    systemPrompt = "",
    now = new Date(),
    memoriesOverride = null,
    sourceScope = null,
    signal = null,
  } = {}) {
    return this.withRepository((repository) => processPendingCompanionEvents({
      repository,
      agentId: this.agentId,
      identity: this.companionIdentity(),
      chunkPolicy,
      maximumEvents,
      maximumContentCharacters: maximumContentCharacters ?? this.defaults.ingestion.maximumBatchCharacters,
      maximumContentTokens: maximumContentTokens ?? (maximumContentCharacters == null ? this.defaults.ingestion.maximumBatchTokens : undefined),
      maximumRequestTokens: this.defaults.ingestion.maximumRequestTokens,
      candidateEventIds,
      leaseSeconds,
      generator,
      previousContextEvents,
      continuationGuidanceEvents,
      archiveWindows,
      usageLedgerPath: this.paths.usageLedgerPath,
      systemPrompt,
      timeZone: this.defaults.retrieval.timeZone,
      now: validDate(now, "event processing now"),
      memoriesOverride,
    }), { sourceScope, signal });
  },

  managementStatus() {
    return this.withRepository((repository, database) => ({
      status: "ready", agentId: this.agentId, databasePath: this.paths.databasePath,
      memories: repository.listMemories(this.agentId, { statuses: ["active"], limit: 1 }).total,
      edges: Number(database.prepare("SELECT COUNT(*) AS count FROM memory_edges WHERE agent_id=?").get(this.agentId).count),
      embeddings: Number(database.prepare(`SELECT COUNT(*) AS count FROM memory_embeddings embedding
        JOIN memory_nodes memory ON memory.id=embedding.memory_id WHERE memory.agent_id=? AND memory.status='active'`).get(this.agentId).count),
    }), { readOnly: true });
  },

  runEmbeddingMaintenance({
    maximumTasks = 50,
    batchSize = 10,
    embeddingConcurrency,
    embeddingProvider = this.providers.embedding,
    structureGenerator = this.providers.structureGenerator,
    sourceScope = null,
    signal = null,
  } = {}) {
    return this.withRepository((repository) => {
      requireMaintenanceScope();
      return runEmbeddingMaintenance({
        repository,
        agentId: this.agentId,
        embeddingProvider,
        usageLedgerPath: this.paths.usageLedgerPath,
        maximumTasks,
        batchSize,
        embeddingConcurrency,
        deferAssociations: typeof structureGenerator === "function",
      });
    }, { sourceScope, signal });
  },

  async runSemanticMaintenance({
    embeddingProvider = this.providers.embedding,
    chunkPolicy = null,
    processInputEvents = true,
    maximumInputBatches = 1,
    maximumEvents = 100,
    maximumContentCharacters,
    maximumContentTokens,
    leaseSeconds = this.defaults.ingestion.leaseSeconds,
    maximumTasks = 10,
    flushStructure = false,
    maximumStateRequests = DEFAULT_MAXIMUM_STATE_REQUESTS,
    firstStageBatchOptions,
    maximumConsolidationRuns = 3,
    generator = this.providers.generator,
    structureGenerator = this.providers.structureGenerator,
    retrievalContextGenerator = this.providers.retrievalContextGenerator,
    now = new Date(),
    sourceScope = null,
    signal = null,
  } = {}) {
    return this.withRepository(async () => {
      requireMaintenanceScope();
      const inputBatches = [];
      const failures = [];
      const maximumBatches = Math.min(20, Math.max(1, Math.trunc(Number(maximumInputBatches) || 1)));
      if (processInputEvents && typeof generator === "function") {
        for (let index = 0; index < maximumBatches; index += 1) {
          let result;
          try {
            result = await this.processPendingEvents({
              chunkPolicy,
              maximumEvents,
              maximumContentCharacters,
              maximumContentTokens,
              leaseSeconds,
              generator,
              now,
            });
          } catch (error) {
            signal?.throwIfAborted();
            assertEventSourceExecutionCurrent();
            const failure = maintenanceFailure("input-events", error);
            inputBatches.push(failure);
            failures.push(failure);
            break;
          }
          inputBatches.push(result);
          if (!["processed", "quarantined"].includes(result.status)) break;
        }
      }
      const inputWaiting = chunkPolicy && inputBatches.at(-1)?.status === "waiting"
        && !inputBatches.some((batch) => ["processed", "quarantined"].includes(batch.status));
      let semantic;
      try {
        semantic = await this.withRepository((repository) => runSemanticMemoryMaintenance({
          repository,
          embeddingProvider,
          agentId: this.agentId,
          generator,
          structureGenerator,
          retrievalContextGenerator,
          usageLedgerPath: this.paths.usageLedgerPath,
          maximumTasks,
          flushStructure: flushStructure && (inputBatches.length < maximumBatches
            || !["processed", "quarantined"].includes(inputBatches.at(-1)?.status)
            || !repository.listInputEvents(this.agentId, { statuses: ["pending"], limit: 1 }).total),
          maximumStateRequests,
          firstStageBatchOptions,
          maximumConsolidationRuns,
        }));
      } catch (error) {
        signal?.throwIfAborted();
        assertEventSourceExecutionCurrent();
        semantic = maintenanceFailure("semantic-tasks", error);
        failures.push(semantic);
      }
      return {
        ...semantic,
        inputBatches: processInputEvents && typeof generator !== "function"
          ? [{ status: "disabled", reason: "generation-provider-not-configured" }]
          : inputBatches,
        failures,
        status: failures.length || semantic.status === "failed"
          ? "completed-with-failures"
          : inputWaiting && semantic.status === "completed" ? "waiting" : semantic.status || "completed",
      };
    }, { sourceScope, signal });
  },

  async runMaintenance({ lane = "all", ...options } = {}) {
    const selected = clean(lane).toLowerCase() || "all";
    if (!["embedding", "semantic", "all"].includes(selected)) {
      throw new Error("Maintenance lane must be embedding, semantic, or all.");
    }
    const result = { status: "completed", lane: selected, failures: [] };
    if (["semantic", "all"].includes(selected)) {
      try {
        result.semantic = await this.runSemanticMaintenance(options);
      } catch (error) {
        if (error.code?.startsWith("EVENT_SOURCE_")) throw error;
        options.signal?.throwIfAborted();
        assertEventSourceExecutionCurrent();
        result.semantic = maintenanceFailure("semantic", error);
        result.failures.push(result.semantic);
      }
    }
    if (["embedding", "all"].includes(selected)) {
      try {
        result.embedding = await this.runEmbeddingMaintenance(options);
      } catch (error) {
        if (error.code?.startsWith("EVENT_SOURCE_")) throw error;
        options.signal?.throwIfAborted();
        assertEventSourceExecutionCurrent();
        result.embedding = maintenanceFailure("embedding", error);
        result.failures.push(result.embedding);
      }
    }
    if (result.failures.length || [result.semantic, result.embedding].some((item) => (
      item?.status === "failed" || item?.status === "completed-with-failures"
    ))) result.status = "completed-with-failures";
    return result;
  },

  syncEmbeddings(options = {}) {
    const embeddingProvider = options.embeddingProvider || this.providers.embedding;
    return this.withRepository((repository) => syncMemoryEmbeddings({
      ...options,
      repository,
      agentId: this.agentId,
      embeddingProvider,
      ledgerPath: clean(options.ledgerPath) || this.paths.usageLedgerPath,
    }), { sourceScope: options.sourceScope, signal: options.signal });
  },

  analyzePendingState({
    maxRequests = DEFAULT_MAXIMUM_STATE_REQUESTS,
    generator = this.providers.generator,
    embeddingProvider = this.providers.embedding,
    snapshotOptions = {},
    reviewVersion = "",
    preferencePolicy,
    firstStageBatchOptions,
    sourceScope = null,
    signal = null,
  } = {}) {
    return this.withRepository((repository) => processPendingStateAnalysisRequests({
      repository,
      agentId: this.agentId,
      generator,
      embeddingProvider,
      maxRequests,
      usageLedgerPath: this.paths.usageLedgerPath,
      snapshotOptions,
      reviewVersion,
      preferencePolicy,
      firstStageBatchOptions,
    }), { sourceScope, signal });
  },

  processConsolidation({
    maximumRuns = 3,
    generator = this.providers.structureGenerator,
    sourceScope = null,
    signal = null,
  } = {}) {
    return this.withRepository((repository) => processPlannedConsolidationRuns({
      repository,
      agentId: this.agentId,
      generator,
      embeddingProvider: this.providers.embedding,
      maximumRuns,
      usageLedgerPath: this.paths.usageLedgerPath,
    }), { sourceScope, signal });
  },

  rebuildAssociationGraph(options = {}) {
    return this.withRepository((repository) => rebuildAssociationGraph({
      repository,
      agentId: this.agentId,
      options,
    }));
  },
};
