import {
  createExtractionEntityBinder,
  resolveExtractedCandidateStateTarget,
} from "@suzu-memory/extraction";
import {
  isStatefulMemoryKind,
  appliedReportedStateMemory,
  resolveMemoryIngestionReview,
  resolveEventContinuityReview,
  resolveMemoryRelationProposal,
  resolveMemoryStructureProposal,
  resolveReportedStateProposal,
  resolvePreferenceStateProposal,
  resolveStatePromotionProposal,
  revokeStatePromotionProposal,
  revokeMemoryRelationProposal,
} from "@suzu-memory/core";
import {
  inspectMaintenance,
  MAINTENANCE_TASK_TYPES,
  runImmediateMemoryMaintenance,
} from "@suzu-memory/maintenance";
import {
  buildReviewProposalDetail,
  consolidationFailureReviewEnvelope,
  inspectReviewConsoleStorage,
  reviewProposalSummary,
  resolveIngestionReviewInput,
} from "./review-console.mjs";
import { clean, validDate } from "./service-helpers.mjs";

export const HIGH_LEVEL_PROPOSAL_TYPES = Object.freeze([
  "ingestion",
  "reported-state",
  "preference-state",
  "state-promotion",
  "structure",
  "relation",
  "event-continuity",
  "maintenance-failure",
]);

export const REVOCABLE_HIGH_LEVEL_PROPOSAL_TYPES = Object.freeze([
  "reported-state",
  "preference-state",
  "state-promotion",
  "structure",
  "relation",
]);

export function normalizeHighLevelProposalType(value) {
  return clean(value).toLowerCase().replaceAll("_", "-");
}

function highLevelProposalType(value) {
  const normalized = normalizeHighLevelProposalType(value);
  if (!HIGH_LEVEL_PROPOSAL_TYPES.includes(normalized)) {
    throw new Error(`Unknown high-level proposal type: ${normalized || "(empty)"}.`);
  }
  return normalized;
}

function highLevelProposalEnvelope(type, proposal) {
  if (!proposal) return null;
  return {
    type,
    id: proposal.id,
    reviewState: proposal.review_state,
    createdAt: proposal.created_at,
    updatedAt: proposal.updated_at,
    proposal,
  };
}

function proposalReviewStates(value) {
  const states = [...new Set(
    (Array.isArray(value) ? value : [value]).map(clean).filter(Boolean),
  )];
  const normalized = states.length ? states : ["pending"];
  if (normalized.some((state) => !["pending", "accepted", "dismissed", "revoked"].includes(state))) {
    throw new Error("Unknown high-level proposal review state.");
  }
  return normalized;
}

function readHighLevelProposal(repository, agentId, normalizedType, id) {
  if (normalizedType === "ingestion") return repository.getIngestionDecision(agentId, id);
  if (normalizedType === "reported-state") return repository.getReportedStateProposal(agentId, id);
  if (normalizedType === "structure") return repository.getStructureProposal(agentId, id);
  if (normalizedType === "preference-state") return repository.getPreferenceStateProposal(agentId, id);
  if (normalizedType === "state-promotion") return repository.getStatePromotionProposal(agentId, id);
  if (normalizedType === "relation") return repository.getRelationProposal(agentId, id);
  if (normalizedType === "event-continuity") {
    const task = repository.getMaintenanceTask(agentId, id);
    return task?.task_type === "event-continuity-review" ? task : null;
  }
  const task = repository.getMaintenanceTask(agentId, id);
  return (task && task.task_type !== "event-continuity-review" ? task : null)
    || consolidationFailureReviewEnvelope(repository.getConsolidationRun(agentId, id));
}

export const highLevelProposalMethods = {
  listHighLevelProposals({
    types = HIGH_LEVEL_PROPOSAL_TYPES,
    reviewStates = ["pending"],
    limit = 100,
  } = {}) {
    const selectedTypes = [...new Set(
      (Array.isArray(types) ? types : [types]).map(highLevelProposalType),
    )];
    const states = proposalReviewStates(reviewStates);
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    return this.withRepository((repository) => {
      const items = [];
      for (const type of selectedTypes) {
        const supportedStates = ["relation", "state-promotion"].includes(type)
          ? states
          : states.filter((state) => state !== "revoked");
        if (!supportedStates.length) continue;
        const proposals = type === "event-continuity"
          ? repository.listMaintenanceTasks(this.agentId, { taskTypes: ["event-continuity-review"], reviewStates: supportedStates, limit: maximum, order: "desc" })
          : type === "ingestion"
          ? supportedStates.flatMap((reviewState) => repository.listIngestionDecisions(
            this.agentId,
            { reviewState, limit: maximum },
          ))
          : type === "reported-state"
          ? repository.listReportedStateProposals(this.agentId, {
            reviewStates: supportedStates,
            limit: maximum,
          })
          : type === "structure"
            ? repository.listStructureProposals(this.agentId, {
              reviewStates: supportedStates,
              limit: maximum,
              actionableOnly: true,
            })
            : type === "preference-state"
            ? repository.listPreferenceStateProposals(this.agentId, {
              reviewStates: supportedStates,
              limit: maximum,
            })
            : type === "state-promotion"
            ? repository.listStatePromotionProposals(this.agentId, { reviewStates: supportedStates, limit: maximum })
            : type === "relation"
              ? repository.listRelationProposals(this.agentId, {
                reviewStates: supportedStates,
                limit: maximum,
              })
              : [
                ...repository.listMaintenanceTasks(this.agentId, {
                  reviewStates: supportedStates,
                  limit: maximum,
                  order: "desc",
                }).filter((task) => task.task_type !== "event-continuity-review"),
                ...repository.listConsolidationRuns(this.agentId, {
                  statuses: ["failed", "completed", "cancelled"],
                  limit: maximum,
                }).filter((run) => supportedStates.includes(run.review_state))
                  .map(consolidationFailureReviewEnvelope),
              ];
        items.push(...proposals.map((proposal) => highLevelProposalEnvelope(type, proposal)));
      }
      items.sort((left, right) => (
        String(right.createdAt).localeCompare(String(left.createdAt))
        || right.id.localeCompare(left.id)
      ));
      return {
        total: items.length,
        items: items.slice(0, maximum),
      };
    }, { readOnly: true });
  },

  getHighLevelProposal(type, proposalId) {
    const normalizedType = highLevelProposalType(type);
    const id = clean(proposalId);
    if (!id) throw new Error("getHighLevelProposal requires proposalId.");
    return this.withRepository((repository) => (
      highLevelProposalEnvelope(normalizedType, readHighLevelProposal(repository, this.agentId, normalizedType, id))
    ), { readOnly: true });
  },

  reviewConsoleOverview({
    types = HIGH_LEVEL_PROPOSAL_TYPES,
    reviewStates = ["pending"],
    limit = 100,
    now = new Date(),
  } = {}) {
    const inspectedAt = validDate(now, "review console now");
    const maximum = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    const reviews = this.listHighLevelProposals({ types, reviewStates, limit: maximum });
    return this.withRepository((repository, database) => {
      const pipeline = repository.inspectInputPipeline(this.agentId, {
        now: inspectedAt.toISOString(),
        limit: Math.min(200, maximum),
      });
      const maintenance = inspectMaintenance({
        repository,
        agentId: this.agentId,
        limit: Math.min(500, maximum),
      });
      const storage = inspectReviewConsoleStorage({
        database,
        databasePath: this.paths.databasePath,
        backupDirectory: this.paths.backupDirectory,
        agentId: this.agentId,
      });
      const pendingMaintenance = maintenance.tasks.filter((task) => task.status === "pending").length;
      const failedMaintenance = maintenance.tasks.filter((task) => task.status === "failed").length
        + maintenance.consolidationRuns.failed + maintenance.consolidationRuns.incomplete;
      return {
        status: "ready",
        agentId: this.agentId,
        generatedAt: inspectedAt.toISOString(),
        counts: {
          reviews: reviews.total,
          blockedEvents: pipeline.blockedEvents.total,
          activeBatches: pipeline.activeBatches.length,
          expiredBatches: pipeline.expiredBatchCount,
          failedBatches: pipeline.batchCounts.failed,
          pendingMaintenance,
          failedMaintenance,
        },
        reviews: {
          total: reviews.total,
          items: reviews.items.map(reviewProposalSummary),
        },
        pipeline,
        maintenance,
        storage,
      };
    }, { readOnly: true });
  },

  getReviewConsoleProposal(type, proposalId) {
    const envelope = this.getHighLevelProposal(type, proposalId);
    if (!envelope) return null;
    return this.withRepository((repository) => buildReviewProposalDetail({
      repository,
      agentId: this.agentId,
      envelope,
    }), { readOnly: true });
  },

  resolveHighLevelProposal(type, proposalId, {
    action,
    candidateMemoryId = "",
    identityBindings = {},
    actor = "human",
    reason = "",
  } = {}) {
    const normalizedType = highLevelProposalType(type);
    const id = clean(proposalId);
    const normalizedAction = clean(action).toLowerCase();
    if (!id) throw new Error("resolveHighLevelProposal requires proposalId.");
    if (!["accept", "dismiss"].includes(normalizedAction) && !(normalizedType === "state-promotion" && normalizedAction === "revoke")) {
      throw new Error("High-level proposal action must be accept or dismiss.");
    }
    return this.withRepository((repository) => repository.transaction(() => {
      if (normalizedType === "state-promotion") {
        const common = { agentId: this.agentId, proposalId: id, note: clean(reason) };
        const resolution = normalizedAction === "revoke"
          ? revokeStatePromotionProposal(repository, { ...common, revokedBy: clean(actor) || "human" })
          : resolveStatePromotionProposal(repository, { ...common, action: normalizedAction, resolvedBy: clean(actor) || "human" });
        return { type: normalizedType, id, action: normalizedAction, resolution };
      }
      if (normalizedType === "event-continuity") {
        const resolution = resolveEventContinuityReview(repository, { agentId: this.agentId, taskId: id,
          action: normalizedAction, candidateMemoryId: clean(candidateMemoryId), actor: clean(actor) || "human", reason: clean(reason) });
        return { type: normalizedType, id, action: normalizedAction, resolution };
      }
      if (normalizedType === "ingestion") {
        const current = repository.getIngestionDecision(this.agentId, id);
        if (!current) throw new Error("Memory ingestion review was not found.");
        const input = normalizedAction === "accept"
          ? resolveIngestionReviewInput(repository, this.agentId, current, identityBindings) : null;
        if (current.review_state === "pending" && input?.identityChoices.some((choice) => !identityBindings?.[choice.key])) {
          return { type: normalizedType, id, action: normalizedAction,
            resolution: { status: "needs-correction", decision: current, memory: null, reasons: ["ambiguous-participant-identity"] } };
        }
        if (current.review_state === "pending" && input?.sourceWorlds.length > 1) {
          return { type: normalizedType, id, action: normalizedAction,
            resolution: { status: "needs-correction", decision: current, memory: null, reasons: ["mixed-world-evidence-needs-resolution"] } };
        }
        if (input?.candidate.entityMentions?.length && !Array.isArray(input.candidate.entityIds)) {
          input.candidate = createExtractionEntityBinder(repository, this.agentId, [input.candidate],
            input.candidate.metadata?.actorIdentity?.participants, current.batch_id)(input.candidate, {
              reality: input.candidate.reality, world_id: input.candidate.worldId || "primary",
              world_frame: input.candidate.worldFrame || "unknown",
            });
        }
        if (input && isStatefulMemoryKind(input.candidate.kind)) {
          input.candidate.metadata = { ...input.candidate.metadata,
            stateTarget: resolveExtractedCandidateStateTarget(input.candidate, this.agentId, input.candidate.metadata?.actorIdentity || {}) };
        }
        const resolution = resolveMemoryIngestionReview(repository, {
          agentId: this.agentId,
          decisionId: id,
          action: normalizedAction,
          candidate: input?.candidate || null,
          note: clean(reason),
          resolvedBy: clean(actor) || "human",
        });
        const maintenance = normalizedAction === "accept" && resolution.memory?.id
          ? runImmediateMemoryMaintenance({
            repository,
            agentId: this.agentId,
            batchId: `ingestion-review:${id}`,
            memoryIds: [resolution.memory.id],
            requiredFollowUpEnqueue: true,
          })
          : {
            status: "not-required",
            reason: normalizedAction === "dismiss"
              ? "ingestion-review-dismissed"
              : "ingestion-review-needs-correction",
          };
        return {
          type: normalizedType,
          id,
          action: normalizedAction,
          resolution,
          maintenance,
        };
      }
      if (normalizedType === "maintenance-failure") {
        const current = repository.getMaintenanceTask(this.agentId, id);
        const consolidation = current ? null : repository.getConsolidationRun(this.agentId, id);
        if (consolidation) {
          const resolution = repository.reviewConsolidationFailure({
            agentId: this.agentId,
            runId: id,
            action: normalizedAction,
            reviewedBy: clean(actor) || "human",
            note: clean(reason),
          });
          return {
            type: normalizedType,
            id,
            action: normalizedAction,
            resolution: { run: resolution },
            maintenance: {
              status: "completed-by-human",
              reason: normalizedAction === "accept"
                ? "partial-consolidation-proposals-retained-for-separate-review"
                : "consolidation-failure-dismissed",
            },
          };
        }
        if (!current) throw new Error("Maintenance failure was not found.");
        if (current.task_type === "input-event-quarantine") {
          const task = repository.reviewMaintenanceTaskFailure({
            agentId: this.agentId,
            taskId: id,
            action: normalizedAction,
            reviewedBy: clean(actor) || "human",
            note: clean(reason),
          });
          return {
            type: normalizedType,
            id,
            action: normalizedAction,
            resolution: { task },
            maintenance: {
              status: "completed-by-human",
              reason: normalizedAction === "accept"
                ? "input-event-quarantine-confirmed"
                : "input-event-quarantine-dismissed",
            },
          };
        }
        const applicableFailures = (Array.isArray(current.result?.failures)
          ? current.result.failures
          : []).filter((failure) => (
          clean(failure?.memoryIds?.[0])
          && clean(failure?.sourceHash)
          && clean(failure?.candidate?.context)
        ));
        if (normalizedAction === "accept" && current.task_type !== MAINTENANCE_TASK_TYPES.retrievalContext) {
          throw new Error("This maintenance failure has no human-reviewable semantic candidate.");
        }
        if (normalizedAction === "accept" && !applicableFailures.length) {
          throw new Error("This maintenance failure has no completed candidate to accept.");
        }
        const resolution = repository.transaction(() => {
          const applied = normalizedAction === "accept"
            ? applicableFailures.map((failure) => repository.upsertMemoryRetrievalContext({
              agentId: this.agentId,
              memoryId: clean(failure.memoryIds[0]),
              policyVersion: clean(current.result?.policyVersion) || "retrieval-context-v1",
              sourceHash: clean(failure.sourceHash),
              contextText: clean(failure.candidate.context),
              queryTerms: Array.isArray(failure.candidate.queryTerms)
                ? failure.candidate.queryTerms
                : [],
              provider: "human-review",
              model: clean(failure.candidate.model),
              promptVersion: "manual-maintenance-review-v1",
              proposalRequestId: clean(failure.candidate.requestId),
              metadata: {
                approvedBy: clean(actor) || "human",
                approvalReason: clean(reason),
                originalProvider: clean(failure.candidate.provider),
                failedTaskId: id,
              },
            }))
            : [];
          const task = repository.reviewMaintenanceTaskFailure({
            agentId: this.agentId,
            taskId: id,
            action: normalizedAction,
            reviewedBy: clean(actor) || "human",
            note: clean(reason),
          });
          return { applied, task };
        });
        const acceptedMemoryIds = normalizedAction === "accept"
          ? [...new Set(applicableFailures.map((failure) => clean(failure.memoryIds[0])))]
          : [];
        const followUp = acceptedMemoryIds.length
          ? runImmediateMemoryMaintenance({
            repository,
            agentId: this.agentId,
            batchId: `maintenance-human-review:${id}`,
            memoryIds: [],
            embeddingMemoryIds: acceptedMemoryIds,
            followUpTaskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding],
            planConsolidation: false,
          })
          : { status: "not-required", queued: [] };
        return {
          type: normalizedType,
          id,
          action: normalizedAction,
          resolution,
          maintenance: normalizedAction === "accept"
            ? { status: "completed-by-human", followUp }
            : { status: "completed-by-human", reason: "maintenance-failure-dismissed" },
        };
      }
      const common = {
        agentId: this.agentId,
        proposalId: id,
        action: normalizedAction,
        resolvedBy: clean(actor) || "human",
        note: clean(reason),
      };
      const priorReported = normalizedType === "reported-state" ? repository.getReportedStateProposal(this.agentId, id) : null;
      const confirmedExistingReported = normalizedAction === "accept" && priorReported && appliedReportedStateMemory(repository, priorReported);
      const resolution = normalizedType === "reported-state"
        ? resolveReportedStateProposal(repository, common)
        : normalizedType === "preference-state"
          ? resolvePreferenceStateProposal(repository, common)
        : normalizedType === "structure"
          ? resolveMemoryStructureProposal(repository, common)
          : resolveMemoryRelationProposal(repository, common);
      const confirmedPreference = normalizedAction === "accept" && (normalizedType === "preference-state"
        || normalizedType === "reported-state" && resolution.proposal.state_family === "preference");
      const confirmedStructure = normalizedAction === "accept" && normalizedType === "structure";
      let maintenance = {
        status: "not-required",
        queued: [],
        reason: normalizedAction === "dismiss"
          ? "proposal-dismissed"
          : confirmedPreference ? "reported-preference-already-applied"
            : confirmedStructure ? "structure-already-applied"
              : confirmedExistingReported ? "reported-state-already-applied" : "relation-edge-is-immediately-queryable",
      };
      if (normalizedAction === "accept" && resolution.memory?.id && !confirmedPreference && !confirmedStructure && !confirmedExistingReported) {
        maintenance = runImmediateMemoryMaintenance({
          repository,
          agentId: this.agentId,
          batchId: `high-level-resolution:${normalizedType}:${id}`,
          memoryIds: [resolution.memory.id],
          followUpTaskTypes: [
            MAINTENANCE_TASK_TYPES.memoryEmbedding,
          ],
          planConsolidation: normalizedType === "reported-state",
        });
      }
      return {
        type: normalizedType,
        id,
        action: normalizedAction,
        resolution,
        maintenance,
      };
    }, { rollbackWhen: (result) => result.type === "ingestion" && result.resolution.status === "needs-correction" }));
  },

  revokeHighLevelRelation(proposalId, {
    actor = "human",
    reason = "",
  } = {}) {
    const id = clean(proposalId);
    if (!id) throw new Error("revokeHighLevelRelation requires proposalId.");
    return this.withRepository((repository) => ({
      type: "relation",
      id,
      proposal: revokeMemoryRelationProposal(repository, {
        agentId: this.agentId,
        proposalId: id,
        revokedBy: clean(actor) || "human",
        note: clean(reason),
      }),
    }));
  },
};
