import fs from "node:fs";
import path from "node:path";

import { reconcileInferredPreferences } from "@suzu-memory/analysis";
import {
  databaseInfo,
  MODEL_TOKEN_BUDGETS,
  assertEventSourceScope,
  eventSourceState,
  getEventSourceCleanup,
  withEventSourceExecution,
  ensureCompanionRelationshipStructure,
  enqueueMemoryMaintenanceTasks,
  materializePendingMemoryStructureProposals,
  materializePendingMemoryRelationProposals,
  materializePendingReportedStateProposals,
  recoverAutomaticallyReviewedStates,
  recoverPendingAutomaticReportedStates,
  reconcileReportedStateEvidence,
  MemoryRepository,
  openMemoryDatabase,
} from "@suzu-memory/core";
import { archiveChunkPolicyDefaults } from "@suzu-memory/ingestion";
import {
  inspectMaintenance,
  maintenanceWorkStatus,
  MAINTENANCE_TASK_TYPES,
} from "@suzu-memory/maintenance";
import { closeRetrievalWorker } from "@suzu-memory/retriever";
import {
  resolveAgentDataRoot,
  resolveMemoryDataRoot,
  stableAgentId,
} from "@suzu-memory/runtime";
import { createBrainSnapshot } from "@suzu-memory/visualization";
import {
  createDatabaseBackup,
  importDatabaseAsAgent,
  inspectDatabaseBackup,
  restoreDatabaseBackup,
} from "./database-backup.mjs";
import { appendMemoryEventSources } from "./event-source-ingestion.mjs";
import { adoptLegacySourceEvidence, adoptExperienceSourceEvidence } from "./legacy-source-import.mjs";
import { eraseMemoryEventSources, recoverMemoryEventSourceCleanups } from "./event-source-cleanup.mjs";
import {
  HIGH_LEVEL_PROPOSAL_TYPES,
  REVOCABLE_HIGH_LEVEL_PROPOSAL_TYPES,
  normalizeHighLevelProposalType,
  highLevelProposalMethods,
} from "./high-level-proposals.mjs";
import { maintenanceMethods } from "./maintenance-operations.mjs";
import { memoryRetrievalMethods } from "./memory-retrieval-operations.mjs";
import { clean, validDate } from "./service-helpers.mjs";

export { createMemorySearchSession, createMemoryAnswerProjection, MEMORY_SEARCH_TOOL } from "./search-session.mjs";
export { validateMemoryExtractionOutput } from "./event-source-ingestion.mjs";
export { assertMemoryTaskRequest, validateMemoryTaskOutput, isMemoryStateAnalysisRequest } from "./model-task-validation.mjs";
export {
  HIGH_LEVEL_PROPOSAL_TYPES,
  REVOCABLE_HIGH_LEVEL_PROPOSAL_TYPES,
  normalizeHighLevelProposalType,
};

const PRODUCT_NATURAL_DECAY = Object.freeze({
  enabled: true,
  configurationVersion: "companion-natural-decay-v3",
  floor: 0.88,
  scaleDays: 30,
  decayExponent: 0.5,
  maximumScoreReduction: 0.04,
});

const PRODUCT_RECALL_REACTIVATION = Object.freeze({
  enabled: true,
  configurationVersion: "companion-recall-reactivation-v2",
  activationGain: 0.025,
  maximumActivation: 0.35,
  scaleDays: 10,
  decayExponent: 0.5,
  maximumScoreAdjustment: 0.03,
});

function productRetrievalOptions(value) {
  const retrieval = value && typeof value === "object" && !Array.isArray(value)
    ? { ...value }
    : {};
  if (!Object.hasOwn(retrieval, "naturalDecay")) {
    retrieval.naturalDecay = PRODUCT_NATURAL_DECAY;
  }
  if (!Object.hasOwn(retrieval, "recallReactivation")) {
    retrieval.recallReactivation = PRODUCT_RECALL_REACTIVATION;
  }
  return retrieval;
}

export function resolveMemoryServicePaths({
  dataRoot = "",
  projectRoot = "",
  agentId = "",
  agentRoot = "",
  databasePath = "",
  usageLedgerPath = "",
} = {}) {
  const resolvedDataRoot = resolveMemoryDataRoot({ configuredRoot: dataRoot });
  const resolvedAgentId = clean(agentId) || stableAgentId(projectRoot);
  if (!resolvedAgentId) {
    throw new Error("Suzu Memory requires agentId or projectRoot.");
  }
  const resolvedAgentRoot = clean(agentRoot) ? path.resolve(agentRoot) : resolveAgentDataRoot({
    dataRoot: resolvedDataRoot,
    agentId: resolvedAgentId,
  });
  const relative = path.relative(resolvedDataRoot, resolvedAgentRoot);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Memory Agent storage must belong to its configured data root.");
  const memoryRoot = path.join(resolvedAgentRoot, "memory");
  return Object.freeze({
    dataRoot: resolvedDataRoot,
    agentId: resolvedAgentId,
    agentRoot: resolvedAgentRoot,
    memoryRoot,
    databasePath: clean(databasePath)
      ? path.resolve(databasePath)
      : path.join(memoryRoot, "memory.db"),
    usageLedgerPath: clean(usageLedgerPath)
      ? path.resolve(usageLedgerPath)
      : path.join(resolvedAgentRoot, "usage", "events.jsonl"),
    visualizationCachePath: path.join(memoryRoot, "visualization", "brain-layout.json"),
    backupDirectory: path.join(memoryRoot, "backups"),
  });
}

function closeDatabase(database) {
  try {
    database.close();
  } catch {
    // The operation result is more important than a redundant close failure.
  }
}

export class MemoryService {
  #structurePlanObserver;

  constructor({
    dataRoot = "",
    projectRoot = "",
    agentId = "",
    agentRoot = "",
    databasePath = "",
    usageLedgerPath = "",
    providers = {},
    defaults = {},
    readOnly = false,
  } = {}) {
    this.paths = resolveMemoryServicePaths({
      dataRoot,
      projectRoot,
      agentId,
      agentRoot,
      databasePath,
      usageLedgerPath,
    });
    this.initialized = false;
    this.readOnly = Boolean(readOnly);
    this.providers = Object.freeze({
      generator: providers.generator || null,
      structureGenerator: providers.structureGenerator || providers.generator || null,
      retrievalContextGenerator: providers.retrievalContextGenerator || null,
      embedding: providers.embedding || null,
    });
    const maximumBatchCharacters = defaults.ingestion?.maximumBatchCharacters == null ? undefined : Math.max(
      1,
      Math.trunc(Number(defaults.ingestion.maximumBatchCharacters) || 1),
    );
    const maximumBatchTokens = defaults.ingestion?.maximumBatchTokens ?? (maximumBatchCharacters === undefined ? MODEL_TOKEN_BUDGETS.archive.coreTokens : undefined);
    const maximumEventCharacters = Math.max(
      1,
      Math.trunc(Number(defaults.ingestion?.maximumEventCharacters) || 12_000),
    );
    if (maximumEventCharacters > maximumBatchCharacters) {
      throw new Error("maximumEventCharacters cannot exceed maximumBatchCharacters.");
    }
    this.defaults = Object.freeze({
      memoryOwner: clean(defaults.memoryOwner) || "记忆拥有者",
      userName: clean(defaults.userName) || (defaults.createPrimaryRelationship === false ? "" : "对方"),
      primaryUserId: clean(defaults.primaryUserId) || (defaults.createPrimaryRelationship === false ? "" : "user"),
      companionId: clean(defaults.companionId) || this.paths.agentId,
      relationshipLabel: clean(defaults.relationshipLabel) || "关系",
      createPrimaryRelationship: defaults.createPrimaryRelationship !== false,
      defaultWorldId: clean(defaults.defaultWorldId) || "relationship",
      defaultWorldFrame: clean(defaults.defaultWorldFrame) || "relational",
      ingestion: Object.freeze({
        ...Object.fromEntries(Object.entries(archiveChunkPolicyDefaults(defaults.ingestion)).map(([key, fallback]) => [key, defaults.ingestion?.[key] ?? fallback])),
        maximumEventCharacters,
        ...(maximumBatchCharacters === undefined ? {} : { maximumBatchCharacters }),
        ...(maximumBatchTokens === undefined ? {} : { maximumBatchTokens }),
        ...(defaults.ingestion?.maximumRequestTokens == null ? {} : { maximumRequestTokens: defaults.ingestion.maximumRequestTokens }),
        leaseSeconds: Math.min(
          86_400,
          Math.max(60, Math.trunc(Number(defaults.ingestion?.leaseSeconds) || 1800)),
        ),
      }),
      retrieval: productRetrievalOptions(defaults.retrieval),
    });
  }

  get agentId() {
    return this.paths.agentId;
  }

  #closeStructurePlanObserver() {
    if (!this.#structurePlanObserver) return;
    closeDatabase(this.#structurePlanObserver);
    this.#structurePlanObserver = undefined;
  }

  close() {
    this.#closeStructurePlanObserver();
    return closeRetrievalWorker(this.paths.databasePath);
  }

  initialize() {
    if (!this.readOnly) fs.mkdirSync(this.paths.memoryRoot, { recursive: true });
    const database = openMemoryDatabase(this.paths.databasePath, { readOnly: this.readOnly });
    try {
      const repository = new MemoryRepository(database, { timeZone: this.defaults.retrieval.timeZone });
      if (!this.readOnly) recoverMemoryEventSourceCleanups(this, repository);
      const identityStructure = this.readOnly ? null : ensureCompanionRelationshipStructure({
        createPrimaryRelationship: this.defaults.createPrimaryRelationship,
        repository,
        agentId: this.agentId,
        primaryUserId: this.defaults.primaryUserId,
        primaryUserName: this.defaults.userName,
        companionId: this.defaults.companionId,
        companionName: this.defaults.memoryOwner,
        relationshipLabel: this.defaults.relationshipLabel,
        worldId: this.defaults.defaultWorldId,
        worldFrame: this.defaults.defaultWorldFrame,
      });
      const pendingReportedPreferences = this.readOnly || this.initialized ? null
        : materializePendingReportedStateProposals(repository, { agentId: this.agentId, stateFamily: "preference" });
      let inferredPreferenceReconciliation = null;
      if (!this.readOnly && !this.initialized) {
        materializePendingReportedStateProposals(repository, { agentId: this.agentId, action: "dispute" });
        repository.recoverInvalidatedSourceDerivatives(this.agentId);
        repository.recoverInputExtractionRetries(this.agentId);
        recoverAutomaticallyReviewedStates(repository, this.agentId);
        repository.transaction(() => reconcileReportedStateEvidence(repository, { agentId: this.agentId, recover: true }));
        recoverPendingAutomaticReportedStates(repository, this.agentId);
        repository.normalizePreferenceAnalysisSources(this.agentId);
        const results = reconcileInferredPreferences({ repository, agentId: this.agentId });
        const failed = results.flatMap((result) => result.failure ? [result.failure] : []);
        inferredPreferenceReconciliation = { failed };
      }
      if (!this.readOnly && !this.initialized) {
        const pending = repository.listPendingProvisionalMemories(this.agentId, { limit: Infinity })
          .filter((memory) => memory.metadata?.reportedStateProposalId || memory.metadata?.preferenceProposalId);
        for (const memory of pending) enqueueMemoryMaintenanceTasks({
          repository,
          agentId: this.agentId,
          batchId: "pending-reported-state:" + memory.id,
          memoryIds: [memory.id],
          taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding],
        });
      }
      const pendingStructureMaterialization = this.readOnly ? null : materializePendingMemoryStructureProposals(
        repository,
        { agentId: this.agentId },
      );
      const pendingRelationMaterialization = this.readOnly || this.initialized ? null
        : materializePendingMemoryRelationProposals(repository, { agentId: this.agentId });
      const memories = repository.listMemories(this.agentId, {
        statuses: [],
        limit: 1,
      });
      const result = {
        status: "ready",
        agentId: this.agentId,
        dataRoot: this.paths.dataRoot,
        databasePath: this.paths.databasePath,
        usageLedgerPath: this.paths.usageLedgerPath,
        memoryCount: memories.total,
        inferredPreferenceReconciliation,
        pendingReportedPreferences: pendingReportedPreferences && {
          materialized: pendingReportedPreferences.materialized.length,
          failed: pendingReportedPreferences.failed,
        },
        pendingRelationMaterialization: pendingRelationMaterialization && {
          materialized: pendingRelationMaterialization.materialized.length,
          covered: pendingRelationMaterialization.covered.length,
          requeued: pendingRelationMaterialization.requeued.length,
          retired: pendingRelationMaterialization.retired.length,
          failed: pendingRelationMaterialization.failed,
        },
        pendingStructureMaterialization: pendingStructureMaterialization && {
          materialized: pendingStructureMaterialization.materialized.length,
          alreadyMaterialized: pendingStructureMaterialization.skipped.length,
          retired: pendingStructureMaterialization.retired.length,
          failed: pendingStructureMaterialization.failed,
        },
        identityStructure: identityStructure && {
          userEntityId: identityStructure.user?.id || "",
          companionEntityId: identityStructure.companion.id,
          relationshipId: identityStructure.relationship?.id || "",
          relationshipLabel: identityStructure.relationship?.label || "",
        },
        database: databaseInfo(database),
      };
      this.initialized = true;
      return result;
    } finally {
      closeDatabase(database);
    }
  }

  ensureInitialized() {
    if (!this.initialized) this.initialize();
  }

  withRepository(callback, { readOnly = false, sourceScope = null, signal = null } = {}) {
    if (typeof callback !== "function") throw new Error("withRepository requires a callback.");
    this.ensureInitialized();
    const database = openMemoryDatabase(this.paths.databasePath, { readOnly: this.readOnly || readOnly });
    try {
      const repository = new MemoryRepository(database, { timeZone: this.defaults.retrieval.timeZone });
      const result = withEventSourceExecution(repository, () => callback(repository, database), { sourceScope, signal });
      if (result && typeof result.then === "function") {
        return Promise.resolve(result).finally(() => closeDatabase(database));
      }
      closeDatabase(database);
      return result;
    } catch (error) {
      closeDatabase(database);
      throw error;
    }
  }

  info() {
    return this.initialize();
  }

  eraseEventSources(input) { this.ensureInitialized(); return eraseMemoryEventSources(this, input); }
  getEventSourceCleanup(id) { return this.withRepository((repository) => getEventSourceCleanup(repository, this.agentId, id), { readOnly: true }); }

  getEventSourceProgress({ scope } = {}) {
    return this.withRepository((repository) => eventSourceState(repository,
      assertEventSourceScope(repository, scope, this.agentId)), { readOnly: true });
  }

  recoverEventSourceCleanups() {
    this.ensureInitialized();
    return this.withRepository((repository) => recoverMemoryEventSourceCleanups(this, repository));
  }

  backupDatabase({ destinationPath = "", overwrite = false, now = new Date() } = {}) {
    if (this.readOnly) throw new Error("Read-only memory service cannot create database backups.");
    this.ensureInitialized();
    const timestamp = validDate(now, "database backup now");
    const selectedPath = clean(destinationPath)
      ? path.resolve(destinationPath)
      : path.join(
        this.paths.backupDirectory,
        `memory-${timestamp.toISOString().replaceAll(":", "-").replaceAll(".", "-")}.db`,
      );
    return createDatabaseBackup({
      databasePath: this.paths.databasePath,
      destinationPath: selectedPath,
      agentId: this.agentId,
      overwrite,
      now: timestamp,
    });
  }

  inspectDatabaseBackup(sourcePath) {
    return inspectDatabaseBackup(sourcePath);
  }

  inspectDatabaseImport(sourcePath) {
    // An import accepts a raw runtime database, not only an exported backup.
    // Ignore a neighbouring manifest because it may belong to an older copy.
    return inspectDatabaseBackup(sourcePath, { verifyManifest: false });
  }

  restoreDatabaseBackup(sourcePath, {
    confirmAgentId = "",
    now = new Date(),
  } = {}) {
    if (this.readOnly) throw new Error("Read-only memory service cannot restore database backups.");
    if (clean(confirmAgentId) !== this.agentId) {
      const error = new Error(`Database restore requires confirmAgentId=${this.agentId}.`);
      error.code = "RESTORE_CONFIRMATION_REQUIRED";
      throw error;
    }
    this.#closeStructurePlanObserver();
    const result = restoreDatabaseBackup({
      databasePath: this.paths.databasePath,
      sourcePath,
      agentId: this.agentId,
      backupDirectory: this.paths.backupDirectory,
      now: validDate(now, "database restore now"),
    });
    this.initialized = false;
    return {
      ...result,
      service: this.initialize(),
    };
  }

  importDatabaseAsAgent(sourcePath, {
    confirmAgentId = "",
    now = new Date(),
  } = {}) {
    if (this.readOnly) throw new Error("Read-only memory service cannot import databases.");
    if (clean(confirmAgentId) !== this.agentId) {
      const error = new Error(`Database import requires confirmAgentId=${this.agentId}.`);
      error.code = "IMPORT_CONFIRMATION_REQUIRED";
      throw error;
    }
    this.#closeStructurePlanObserver();
    const result = importDatabaseAsAgent({
      databasePath: this.paths.databasePath,
      sourcePath,
      agentId: this.agentId,
      backupDirectory: this.paths.backupDirectory,
      now: validDate(now, "database import now"),
    });
    // Layout coordinates are local presentation cache, not part of a portable
    // memory DB. Rebuild them from the imported graph on the next view.
    fs.rmSync(this.paths.visualizationCachePath, { force: true });
    this.initialized = false;
    return {
      ...result,
      service: this.initialize(),
    };
  }

  companionIdentity() {
    return Object.freeze({
      spaceId: this.agentId,
      primaryUserId: this.defaults.primaryUserId,
      primaryUserName: this.defaults.userName,
      companionId: this.defaults.companionId,
      companionName: this.defaults.memoryOwner,
      relationshipLabel: this.defaults.relationshipLabel,
      defaultWorldId: this.defaults.defaultWorldId,
      defaultWorldFrame: this.defaults.defaultWorldFrame,
    });
  }

  appendEventSources(input) { return appendMemoryEventSources(this, input); }
  adoptLegacySourceEvidence(input) { return adoptLegacySourceEvidence(this, input); }
  adoptExperienceSourceEvidence(input) { return adoptExperienceSourceEvidence(this, input); }

  maintenanceStatus({ limit = 100, lane = "all", includeStructureReadiness = true } = {}) {
    return this.withRepository((repository) => {
      const maintenance = inspectMaintenance({
        repository,
        agentId: this.agentId,
        limit,
        structureGenerator: this.providers.structureGenerator,
        embeddingProvider: this.providers.embedding,
        includeStructureReadiness,
        structurePlanObserver: () => this.#structurePlanObserver ??=
          openMemoryDatabase(this.paths.databasePath, { readOnly: true }),
      });
      return {
        ...maintenance,
        work: maintenanceWorkStatus(maintenance, this.providers, { lane }),
        pendingInputEvents: repository.listInputEvents(this.agentId, {
          statuses: ["pending"],
          limit: 1,
        }).total,
      };
    }, { readOnly: true });
  }

  brainSnapshot({ cachePath = this.paths.visualizationCachePath } = {}) {
    return this.withRepository((repository) => createBrainSnapshot({
      repository,
      agentId: this.agentId,
      cachePath,
    }));
  }
}

Object.assign(
  MemoryService.prototype,
  highLevelProposalMethods,
  maintenanceMethods,
  memoryRetrievalMethods,
);

export function createMemoryService(options = {}) {
  return new MemoryService(options);
}

export {
  createDatabaseBackup,
  importDatabaseAsAgent,
  inspectDatabaseBackup,
  restoreDatabaseBackup,
};
