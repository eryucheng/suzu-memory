import { reconcileInferredPreferences } from "@suzu-memory/analysis";
import {
  assertEventSourceExecutionCurrent,
  currentEventSourceExecution,
  executionEventSourceView,
  personModelTable,
  personModelTextInstruction,
  resolveSearchReferenceTime,
} from "@suzu-memory/core";
import {
  collectExtractionActors,
  createExtractionPersonModel,
  detectExtractionLanguage,
  resolveExtractionSpeaker,
} from "@suzu-memory/extraction";
import { runImmediateMemoryMaintenance } from "@suzu-memory/maintenance";
import {
  normalizeRecallReactivationOptions,
  retrieveMemories,
} from "@suzu-memory/retriever";
import { createMemoryAnswerProjection } from "./search-session.mjs";
import { clean, validDate } from "./service-helpers.mjs";

export const memoryRetrievalMethods = {
  listMemories(options = {}) {
    return this.withRepository(
      (repository) => repository.listMemories(this.agentId, options),
      { readOnly: true },
    );
  },

  getMemory(memoryId) {
    const id = clean(memoryId);
    if (!id) throw new Error("getMemory requires memoryId.");
    return this.withRepository(
      (repository) => repository.getMemoryDetail(this.agentId, id),
      { readOnly: true },
    );
  },

  editMemory(memoryId, patch, { actor = "human", reason = "" } = {}) {
    const id = clean(memoryId);
    if (!id) throw new Error("editMemory requires memoryId.");
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("editMemory requires a patch object.");
    }
    return this.withRepository((repository) => repository.transaction(() => {
      const preferenceTargets = repository.getInferredPreferenceTargets({ agentId: this.agentId, memoryIds: [id], includeReported: true });
      const edited = repository.editMemoryManually({
        agentId: this.agentId,
        memoryId: id,
        patch,
        actor: clean(actor) || "human",
        reason: clean(reason),
      });
      const results = reconcileInferredPreferences({ repository, agentId: this.agentId, targets: preferenceTargets });
      const failed = results.flatMap((result) => result.failure ? [result.failure] : []);
      return {
        ...edited,
        ...(failed.length && { inferredPreferenceReconciliation: { failed } }),
        maintenance: runImmediateMemoryMaintenance({
          repository,
          agentId: this.agentId,
          batchId: `manual-edit:${edited.id}:${edited.updated_at}`,
          memoryIds: [...new Set([id, ...(edited.eventContinuityInvalidatedMemoryIds || [])])],
          requiredFollowUpEnqueue: true,
        }),
      };
    }));
  },

  setMemoryDeleted(memoryId, deleted, { actor = "human", reason = "" } = {}) {
    const id = clean(memoryId);
    if (!id) throw new Error("setMemoryDeleted requires memoryId.");
    return this.withRepository((repository) => repository.transaction(() => {
      const preferenceTargets = repository.getInferredPreferenceTargets({ agentId: this.agentId, memoryIds: [id], includeReported: true });
      const changed = repository.setMemoryDeleted({
        agentId: this.agentId,
        memoryId: id,
        deleted: Boolean(deleted),
        actor: clean(actor) || "human",
        reason: clean(reason),
      });
      const results = reconcileInferredPreferences({ repository, agentId: this.agentId, targets: preferenceTargets });
      const failed = results.flatMap((result) => result.failure ? [result.failure] : []);
      return {
        ...changed,
        ...(failed.length && { inferredPreferenceReconciliation: { failed } }),
        maintenance: runImmediateMemoryMaintenance({
          repository,
          agentId: this.agentId,
          batchId: `manual-${deleted ? "delete" : "restore"}:${changed.id}:${changed.updated_at}`,
          memoryIds: [...new Set([id, ...(changed.eventContinuityInvalidatedMemoryIds || [])])],
          ...(deleted ? { embeddingMemoryIds: [], followUpTaskTypes: ["structure-proposal"], planConsolidation: false } : {}),
          requiredFollowUpEnqueue: true,
        }),
      };
    }));
  },

  deleteMemory(memoryId, options = {}) {
    return this.setMemoryDeleted(memoryId, true, options);
  },

  restoreMemory(memoryId, options = {}) {
    return this.setMemoryDeleted(memoryId, false, options);
  },

  listRetrievalTraces(options = {}) {
    return this.withRepository(
      (repository) => repository.listRetrievalTraces(this.agentId, options),
      { readOnly: true },
    );
  },

  recordRetrievalFeedback({ traceId, signal, targetMemoryIds = [], note = "", metadata = {} } = {}) {
    return this.withRepository((repository) => repository.recordRetrievalFeedback({
      agentId: this.agentId,
      traceId: clean(traceId),
      signal: clean(signal),
      targetMemoryIds,
      note: clean(note),
      metadata,
    }));
  },

  setRetrievalSessionHead({
    sessionId,
    traceId = "",
    now = new Date(),
  } = {}) {
    return this.withRepository((repository) => repository.setRetrievalSessionHead({
      agentId: this.agentId,
      sessionId: clean(sessionId),
      traceId: clean(traceId),
      updatedAt: validDate(now, "retrieval session head now").toISOString(),
    }));
  },

  bindRetrievalUsageResponse({
    sessionId,
    responseText,
    metadata = {},
    now = new Date(),
  } = {}) {
    return this.withRepository((repository) => repository.bindRetrievalUsageResponse({
      agentId: this.agentId,
      sessionId: clean(sessionId),
      responseText: clean(responseText),
      metadata,
      createdAt: validDate(now, "retrieval response now").toISOString(),
    }));
  },

  bindRewardObservation({
    sessionId,
    feedbackText,
    metadata = {},
    now = new Date(),
  } = {}) {
    return this.withRepository((repository) => repository.bindRewardObservation({
      agentId: this.agentId,
      sessionId: clean(sessionId),
      feedbackText: clean(feedbackText),
      metadata,
      observedAt: validDate(now, "reward observation now").toISOString(),
    }));
  },

  prepareModelIntervention(userText, recentConversation, { sourceScope, signal } = {}) {
    const language = detectExtractionLanguage(userText);
    const prepare = (query) => this.withRepository((repository) => {
      const messages = [...recentConversation, { role: "user", content: userText }]
        .map((message) => ({ ...message, text: message.content }));
      const participants = collectExtractionActors(messages, this.companionIdentity());
      const model = createExtractionPersonModel(repository, this.agentId, messages, participants, undefined, language);
      const speaker = (message) => model.reference(resolveExtractionSpeaker(message, participants));
      const codec = model.scope({ reality: "real" }, messages);
      return {
        material: {
          currentUserMessage: userText,
          currentSpeaker: speaker(messages.at(-1)),
          recentConversation: recentConversation.map((message, index) => ({ ...message, speaker: speaker(messages[index]) })),
          ...personModelTable(model),
        },
        instruction: personModelTextInstruction(language),
        decoded: query === undefined ? undefined : codec.decodeReadableText(query).text,
      };
    }, { readOnly: true, sourceScope, signal });
    const prepared = prepare();
    return {
      material: prepared.material,
      instruction: prepared.instruction,
      decode(query) {
        const current = prepare(query);
        if (JSON.stringify(current.material) !== JSON.stringify(prepared.material)) throw new Error("Intervention person evidence changed.");
        return current.decoded;
      },
    };
  },

  prepareModelReply(retrieval, { sourceScope, signal } = {}) {
    const projection = createMemoryAnswerProjection({ memory: this, sourceScope, signal, language: retrieval.language });
    const maximum = retrieval.outputBudget?.maximumContextChars ?? this.defaults.retrieval.maximumContextChars;
    const formatted = projection.project(
      retrieval.records || [],
      Math.max(0, maximum - (retrieval.guidance?.length || 0) - 2),
      retrieval.personAt,
      retrieval.speakerEntityId,
      retrieval.unfoldedRecords,
    );
    const context = formatted.text ? [retrieval.guidance, formatted.text].filter(Boolean).join("\n\n") : retrieval.context || "";
    return {
      context,
      instruction: Object.keys(formatted.people || {}).length ? projection.instruction : "",
      decode: projection.decode,
      close: projection.close,
    };
  },

  async search(query, {
    now = new Date(),
    time,
    anchors = [],
    personEntityIds = [],
    queryPerspective = {},
    world = null,
    allowCrossWorld = false,
    options = {},
    embeddingProvider = this.providers.embedding,
    persistTrace = true,
    reactivate = false,
    activationId = "",
    sourceScope = null,
    signal = null,
  } = {}) {
    if (this.readOnly && (persistTrace || reactivate)) {
      throw new Error("Read-only memory service requires trace persistence and reactivation to be disabled.");
    }
    return this.withRepository(async () => {
      const text = clean(query);
      if (!text) throw new Error("search requires query.");
      if (reactivate && !persistTrace && !clean(activationId)) {
        throw new Error("Trace-free reactivation requires a stable activationId.");
      }
      const searchTime = resolveSearchReferenceTime(now, "search now");
      const executionTime = searchTime.value;
      const retrievalOptions = {
        ...this.defaults.retrieval,
        ...(options && typeof options === "object" ? options : {}),
      };
      retrievalOptions.language ??= detectExtractionLanguage(text);
      const requestedWorld = world && typeof world === "object" && !Array.isArray(world)
        ? world
        : {};
      const requestedWorldId = clean(requestedWorld.id || requestedWorld.worldId);
      const requestedWorldFrame = clean(requestedWorld.frame || requestedWorld.worldFrame);
      const hasRequestedWorld = Boolean(requestedWorldId || requestedWorldFrame || clean(requestedWorld.reality));
      const worldScope = hasRequestedWorld
        ? {
          id: requestedWorldId || this.defaults.defaultWorldId,
          frame: requestedWorldFrame || this.defaults.defaultWorldFrame,
          ...(clean(requestedWorld.reality) ? { reality: clean(requestedWorld.reality) } : {}),
        }
        : {};
      const providedQueryPerspective = queryPerspective && typeof queryPerspective === "object"
        && !Array.isArray(queryPerspective)
        ? queryPerspective
        : {};
      const resolvedQueryPerspective = {
        speakerRole: "user",
        speakerKey: this.defaults.primaryUserId,
        addresseeRole: "agent",
        addresseeKey: this.defaults.companionId,
        ...providedQueryPerspective,
      };
      for (const owner of ["speaker", "addressee"]) {
        const role = resolvedQueryPerspective[owner + "Role"];
        const key = resolvedQueryPerspective[owner + "Key"];
        resolvedQueryPerspective[owner + "Names"] ??= role === "user" && key === this.defaults.primaryUserId
          ? [this.defaults.userName] : role === "agent" && key === this.defaults.companionId ? [this.defaults.memoryOwner] : [];
      }
      const recallReactivationPolicy = normalizeRecallReactivationOptions(
        retrievalOptions.recallReactivation,
      );
      const result = await retrieveMemories({
        databasePath: this.paths.databasePath,
        agentId: this.agentId,
        query: text,
        time,
        anchorMemoryIds: anchors,
        personEntityIds,
        now: executionTime,
        embeddingProvider,
        usageLedgerPath: this.paths.usageLedgerPath,
        queryPerspective: resolvedQueryPerspective,
        world: worldScope,
        allowCrossWorld: Boolean(allowCrossWorld || requestedWorld.allowCrossWorld),
        options: retrievalOptions,
        sourceScope: sourceScope && currentEventSourceExecution().sourceScope,
        signal,
      });
      assertEventSourceExecutionCurrent();
      if ((!persistTrace && !reactivate) || !result.trace) return result;
      const persisted = this.withRepository((repository) => repository.transaction(() => {
        const storedTrace = persistTrace ? repository.recordRetrievalTrace(result.trace) : null;
        const reactivation = reactivate ? repository.applyRecallReactivation({
          agentId: this.agentId,
          traceId: storedTrace?.id || "",
          activationId: clean(activationId),
          memoryIds: result.status === "ready" ? [...new Set([
            ...result.trace.selectedIds, ...(result.trace.metadata?.recalledMemoryIds || []),
          ])] : [],
          activatedAt: (searchTime.date || new Date()).toISOString(),
          policy: recallReactivationPolicy,
        }) : { status: "disabled", applied: 0, states: [] };
        return { storedTrace, reactivation };
      }));
      return {
        ...result,
        trace: {
          ...result.trace,
          ...(persisted.storedTrace ? { id: persisted.storedTrace.id } : {}),
          persisted: Boolean(persisted.storedTrace),
          reactivation: persisted.reactivation,
        },
      };
    }, { sourceScope, signal, readOnly: !persistTrace && !reactivate });
  },

  reactivateRecall({ activationId, memoryIds = [], options = {}, now = new Date(), sourceScope = null, signal = null } = {}) {
    const key = clean(activationId);
    if (!key) throw new Error("reactivateRecall requires a stable activationId.");
    const retrieval = { ...this.defaults.retrieval, ...options };
    const policy = normalizeRecallReactivationOptions(retrieval.recallReactivation);
    return this.withRepository((repository) => {
      const view = executionEventSourceView(repository, this.agentId);
      const selectedIds = [...new Set(memoryIds.map(clean).filter(Boolean))].filter((id) => {
        const node = repository.getMemory(id);
        return node?.agent_id === this.agentId && node.status === "active" && (!view || view.allows(node));
      });
      return repository.applyRecallReactivation({
        agentId: this.agentId,
        activationId: key,
        memoryIds: selectedIds,
        activatedAt: validDate(now, "recall activation now").toISOString(),
        policy,
      });
    }, { sourceScope, signal });
  },
};
