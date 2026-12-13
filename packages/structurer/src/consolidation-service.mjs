import { randomUUID } from "node:crypto";
import { assertEventSourceExecutionCurrent, organizationInputIsCurrent, assertOrganizationInputCurrent, organizationInputMatchesEarlierLinks,
  DIRECT_INGESTION_MEMORY_KINDS, readOrganizationInput, readOrganizationWorkInput, prepareModelRequest,
  updateAssociationGraph, resolveModelOutput, markDecodedModelOutput, truncatedModelReceipt } from '@suzu-memory/core';
import { applyEventContinuity, findOrganizationHistoryCandidates, syncOrganizationCandidateEmbeddings } from '@suzu-memory/analysis';

import { proposeRelationsForBatch, prepareRelationGeneration } from "./relation-service.mjs";
import { proposeStructuresForBatch, prepareStructureGeneration, recordUsage } from "./service.mjs";
import { createConsolidationGenerationBatch, prepareConsolidationGeneration } from "./consolidation-generation-batch.mjs";

import { runBudgetedMemoryParts, blockedMemoryPartsError, memoryBudgetError } from "./budgeted-parts.mjs";
import { consolidationProgress, structureContextForPart, partitionConsolidationPart, sharesAnchorPrefix } from './consolidation-parts.mjs';
import { planMemoryConsolidation, selectConsolidationContext } from './consolidation-planner.mjs';
import { prepareStructureMemberships, stageStructureMemberships, finalizeStructurePlans } from './structure-plans.mjs';
import { ORGANIZATION_PLAN_VERSION, organizationBudget, planNewMemoryGroups, newOrganizationPart,
  partitionOrganizationPart, prepareOrganizationPart, resolveOrganizationHistoryPrefix } from './organization-token-budget.mjs';

const NON_RETRYABLE_CONSOLIDATION_ERROR_CODES = new Set([
  "MEMORY_STRUCTURE_INPUT_TOO_LARGE",
  "MEMORY_STATE_ANALYSIS_INPUT_TOO_LARGE",
  "INPUT_EVENT_CHUNK_LIMIT",
  "MEMORY_STRUCTURE_OUTPUT_FULL",
  "MEMORY_OUTPUT_LIMIT",
  "MAX_TOKENS",
]);

function clean(value) {
  return String(value ?? "").trim();
}

function isRetryableConsolidationErrorCode(code) {
  const normalized = clean(code);
  return Boolean(normalized) && !NON_RETRYABLE_CONSOLIDATION_ERROR_CODES.has(normalized);
}

function isRetryableStructurePlanFailure(group) {
  return Boolean(group && !group.proposalId && group.failure
    && group.failure.category === "execution-failure"
    && isRetryableConsolidationErrorCode(group.failure.code));
}

function hasRetryableStaleOutput(report) {
  if (report?.status !== "partial-failure") return false;
  return Boolean(
    report.rejected?.some(item => item.category === "stale-input" && item.retryable)
    || report.expiredMemoryIds?.length > 0,
  );
}

function retryableStaleOutputs(part) {
  if (part.status !== "completed" || part.result?.status !== "partial-failure") return [];
  const covered = new Set([...(part.coveredOutputs || []), ...(part.completedOutputs || [])]);
  return ["structure", "relations", "continuity"].filter(key =>
    !covered.has(key) && hasRetryableStaleOutput(part[key]));
}

function stalePartialAnchorIds(part, triggerIds) {
  const anchors = part.relationContext?.anchorMemoryIds || [];
  const anchorSet = new Set(anchors.length ? anchors : triggerIds);
  const affected = [];
  for (const key of retryableStaleOutputs(part)) {
    const report = part[key];
    if (key === "continuity") {
      for (const id of report?.expiredMemoryIds || []) {
        if (anchorSet.has(id)) affected.push(id);
      }
      continue;
    }
    for (const item of report?.rejected || []) {
      if (item.category !== "stale-input" || !item.retryable) continue;
      const candidate = item.candidate;
      const candidateIds = candidate && typeof candidate === "object"
        ? [
          ...(Array.isArray(candidate.memberIds) ? candidate.memberIds : []),
          ...(candidate.fromMemoryId ? [candidate.fromMemoryId] : []),
          ...(candidate.toMemoryId ? [candidate.toMemoryId] : []),
        ].filter(id => anchorSet.has(id))
        : [];
      if (candidateIds.length) affected.push(...candidateIds);
      else affected.push(...anchors);
    }
  }
  return affected;
}

function resumeRetryablePlannedWork(progress) {
  for (const part of progress.parts || []) {
    if (part.status === "blocked" && isRetryableConsolidationErrorCode(part.errorCode)) {
      const covered = [...new Set([...(part.coveredOutputs || []), ...(part.completedOutputs || [])])];
      if (covered.length) part.coveredOutputs = covered;
      else delete part.coveredOutputs;
      const coveredSet = new Set(covered);
      for (const key of ["structure", "relations", "continuity"]) {
        if (!coveredSet.has(key) && hasRetryableStaleOutput(part[key])) delete part[key];
      }
      part.status = "pending";
      delete part.outputRetried;
      delete part.error;
      delete part.errorCode;
      delete part.providerDiagnostics;
      delete part.missingOutputs;
      delete part.decodeErrors;
      delete part.completedOutputs;
      continue;
    }
    const staleOutputs = retryableStaleOutputs(part);
    if (staleOutputs.length) {
      const covered = [...new Set([...(part.coveredOutputs || []), ...(part.completedOutputs || [])])];
      if (covered.length) part.coveredOutputs = covered;
      for (const key of staleOutputs) delete part[key];
      part.status = "pending";
      delete part.result;
      delete part.completedOutputs;
    }
  }
  for (const group of progress.structurePlans || []) {
    if (isRetryableStructurePlanFailure(group)) delete group.failure;
  }
}

function proposalIds(result) {
  return [...new Set([
    ...(result?.proposed || []).map((proposal) => proposal.id),
    ...(result?.duplicates || []).map((proposal) => proposal.id),
  ].filter(Boolean))];
}

export async function runMemoryConsolidation({
  repository,
  agentId,
  runId,
  structureGenerator = null,
  relationGenerator = null,
  embeddingProvider = null,
  structureOptions = {},
  relationOptions = {},
  organizationTokenBudget,
  workerId = randomUUID(),
  leaseSeconds = 900,
} = {}) {
  if (!repository) throw new Error("Memory consolidation requires a repository.");
  const normalizedAgentId = clean(agentId), normalizedRunId = clean(runId);
  if (!normalizedAgentId || !normalizedRunId) throw new Error("Memory consolidation requires agentId and runId.");
  let run = repository.getConsolidationRun(normalizedAgentId, normalizedRunId);
  if (!run) throw new Error("Consolidation run does not exist for this Agent.");
  const unified = run.metadata.organizationMode === 'unified-v1';
  const combined = structureGenerator === relationGenerator && structureGenerator?.supportsCombinedConsolidation;
  const fixed = combined && structureGenerator.supportsPlannedOrganization;
  const planned = Boolean(unified && (run.metadata.newMemoryPlan || fixed && run.metadata.selectionPolicy?.maximumCandidates === null
      && structureOptions.maximumRequestCharacters === undefined && relationOptions.maximumRequestCharacters === undefined
      && structureOptions.maximumProposals === undefined && relationOptions.maximumProposals === undefined));
  const budget = planned ? organizationBudget(structureGenerator, organizationTokenBudget) : null;
  let progress;
  const splitInput = () => progress?.organizationInput ?? run.metadata.organizationProgress?.organizationInput;
  const inputVersion = () => splitInput() ?? run.metadata.organizationInput;
  const inputsCurrent = () => organizationInputIsCurrent(repository, normalizedAgentId, inputVersion());
  const replan = (changedIds = run.triggerIds) => repository.transaction(() => {
    const triggerMemoryIds = changedIds.filter(id => {
      const memory = repository.getMemory(id);
      return memory?.agent_id === normalizedAgentId && memory.status === 'active'
        && DIRECT_INGESTION_MEMORY_KINDS.includes(memory.kind);
    });
    let replacement = null;
    if (triggerMemoryIds.length) {
      const split = splitInput();
      const read = split?.includesEventContinuityRevision ? readOrganizationWorkInput : readOrganizationInput;
      const replannedInputHash = split ? read(repository, normalizedAgentId, split.memories.map(memory => memory.id)).hash : '';
      const savedPlan = run.metadata.newMemoryPlan;
      const newMemoryPlan = savedPlan && planNewMemoryGroups({ repository, agentId: normalizedAgentId,
        memoryIds: triggerMemoryIds, generator: structureGenerator, tokenBudget: organizationTokenBudget, embeddingModel: embeddingProvider?.model });
      replacement = planMemoryConsolidation({ repository, agentId: normalizedAgentId,
        triggerMemoryIds, ...run.metadata.selectionPolicy, excludeNewMemoryIds: run.metadata.excludeNewMemoryIds,
        metadata: { replannedFrom: run.id, ...(replannedInputHash ? { replannedInputHash } : {}),
          ...(newMemoryPlan ? { newMemoryPlan } : {}),
          ...(run.metadata.accumulatedStructureBatchId ? { accumulatedStructureBatchId: run.metadata.accumulatedStructureBatchId } : {}) } });
    }
    if (replacement?.id === run.id) throw new Error('Changed organization input must create a distinct plan.');
    const previous = run.status === 'running' ? repository.finishConsolidationRun({ agentId: normalizedAgentId,
      runId: run.id, status: 'cancelled', workerId }) : run;
    return { status: replacement ? 'replanned' : 'cancelled', run: previous, replacementRun: replacement,
      structure: null, relations: null };
  });
  if (["completed", "no_proposals", "failed", "cancelled"].includes(run.status)) {
    if (run.status !== 'cancelled' && !inputsCurrent()) return replan();
    return { status: "already-finished", run, structure: null, relations: null };
  }
  run = repository.claimConsolidationRun({
    agentId: normalizedAgentId,
    runId: normalizedRunId,
    workerId,
    leaseSeconds,
  });
  // An immutable run and its checkpoints belong to one semantic input. A new
  // input gets a new bounded plan, while unrelated runs retain their results.
  if (!inputsCurrent() && (!planned || !run.metadata.organizationProgress)) return replan();
  const noModelWork = !planned && !run.metadata.newMemoryPlan && !run.candidateIds.length
    && run.triggerIds.length < 2 && !run.metadata.nearbyContainerIds?.length;
  if (!noModelWork && typeof structureGenerator !== "function" && typeof relationGenerator !== "function") {
    const failed = repository.failConsolidationRun({
      agentId: normalizedAgentId,
      runId: run.id,
      workerId,
      errorMessage: "No consolidation generator was configured.",
      errorDetails: { stage: "provider-selection" },
    });
    return {
      status: failed.status === "planned" ? "retry-pending" : "failed",
      run: failed,
      structure: null,
      relations: null,
    };
  }

  progress = consolidationProgress(run);
  if (unified) progress.structurePlans ||= [];
  const taskBudgets = planned ? { structure: Infinity, relations: Infinity, continuity: Infinity } : {
    structure: structureOptions.maximumRequestCharacters,
    relations: relationOptions.maximumRequestCharacters,
  };
  let structure = null;
  let relations = null;
  let structureIds = [...run.structureProposalIds];
  let relationIds = [...run.relationProposalIds];
  const checkpoint = () => {
    const nextStructureIds = [...new Set([...structureIds, ...progress.parts.flatMap(part => proposalIds(part.structure)),
      ...(progress.structurePlans || []).flatMap(group => [group.proposalId, group.attachmentProposalId]).filter(Boolean)])];
    const nextRelationIds = [...new Set([...relationIds, ...progress.parts.flatMap(part => proposalIds(part.relations))])];
    repository.checkpointConsolidationRun({ agentId: normalizedAgentId, runId: run.id, workerId,
      progress, structureProposalIds: nextStructureIds, relationProposalIds: nextRelationIds });
    structureIds = nextStructureIds;
    relationIds = nextRelationIds;
  };
  const optionsFor = (part, type) => {
    const options = type === "structure" ? structureOptions : relationOptions;
    const retrospective = structureContextForPart(part, run);
    const { anchorMemoryIds } = part.relationContext;
    // Superseded events remain evidence for continuity. Only active memories
    // can be added to structures or proposed as new explanatory relations.
    const candidateMemoryIds = planned ? part.relationContext.candidateMemoryIds
      .filter(id => repository.getMemory(id)?.status === 'active') : part.relationContext.candidateMemoryIds;
    const memoryIds = [...anchorMemoryIds, ...candidateMemoryIds];
    const { requiredTriggerMemoryIds, requiredHistoricalMemoryIds, requireRetrospectiveParticipation,
      ...candidatePolicy } = options.candidatePolicy ?? {};
    const localStructure = unified && type === 'structure' && part.nearbyContainerIds !== undefined;
    return { ...options, ...(type === 'relations' && part.requiresFullRelationEvidence && { useSourceExcerpts: false }),
      ...(planned ? { historicalPrefix: true, sharedNewFirst: false,
        ...(type === 'relations' ? { useSourceExcerpts: false, maximumProposals: null } : {}) } : {}),
      repository, agentId: normalizedAgentId, batchId: `${part.id}:${type}`,
      memoryIds,
      snapshotOptions: { ...options.snapshotOptions,
        retrospective: retrospective && { ...retrospective, historicalMemoryIds: candidateMemoryIds },
        ...(localStructure ? { excludedGraphMemoryIds: new Set(run.triggerIds.filter(id => !memoryIds.includes(id))) } : {}),
        ...(planned && type === 'structure' ? { discoverContainers: false, maxContainers: Infinity } : {}),
        ...(type === 'relations' ? { relationContext: { ...part.relationContext, candidateMemoryIds },
          includeEventContinuityEvidence: planned } : {}) },
      ...(unified && type === 'structure' ? { structurePlans: progress.structurePlans, checkpoint,
        nearbyContainerIds: part.nearbyContainerIds ?? run.metadata.nearbyContainerIds ?? [] } : {}),
      candidatePolicy: type === 'relations' ? candidatePolicy : { ...candidatePolicy,
        requiredTriggerMemoryIds: anchorMemoryIds, requiredHistoricalMemoryIds: candidateMemoryIds,
        requireRetrospectiveParticipation: true,
        ...(unified && { includeTriggerPairs: part.relationContext.includeAnchorPairs }) },
    };
  };
  const aggregate = key => {
    const reports = progress.parts.map(part => part[key]).filter(Boolean);
    if (!reports.length) return null;
    return { ...reports[0], ...Object.fromEntries(["proposed", "duplicates", "rejected", "warnings"]
      .map(field => [field, reports.flatMap(report => report[field] || [])])) };
  };
  const selectHistory = (triggerMemoryIds, excludeNewMemoryIds) => selectConsolidationContext({ ...run.metadata.selectionPolicy,
    repository, agentId: normalizedAgentId, triggerMemoryIds,
    excludeNewMemoryIds: [...(run.metadata.excludeNewMemoryIds || []), ...excludeNewMemoryIds], organizeNewMemories: true });
  const partition = (part, { beforeExecution }) => {
    if (planned) return partitionOrganizationPart(part);
    // Re-select only when the program splits an unsent new group. A retry
    // or output split still owns the selected pairs of the original request.
    if (!beforeExecution || !part.selectLocalHistory) {
      return partitionConsolidationPart(part);
    }
    return repository.transaction(() => {
      assertOrganizationInputCurrent(repository, normalizedAgentId, inputVersion());
      const sequential = run.metadata.selectionPolicy?.maximumCandidates === null;
      const children = partitionConsolidationPart(part, {
        coverAllAnchorPairs: !sequential,
        compareLocalGroups: sequential && part.id === run.id,
        selectHistory: ids => selectHistory(ids, sequential ? run.triggerIds.slice(run.triggerIds.indexOf(ids[0])) : run.triggerIds),
      });
      if (children.some(child => child.selectLocalHistory)) {
        // Save the actual evidence scope with the split. The old parent can
        // contain different history and was never sent to the provider.
        const retained = progress.parts.filter(item => item !== part && item.status !== 'partitioned');
        const memoryIds = [...retained, ...children].flatMap(({ relationContext: scope }) =>
          [...scope.anchorMemoryIds, ...scope.candidateMemoryIds]);
        progress.organizationInput = readOrganizationWorkInput(repository, normalizedAgentId, memoryIds);
      }
      return children;
    });
  };
  const prepare = part => {
    const prepared = {};
    const sharedBudget = combined;
    if (structureContextForPart(part, run) && !part.coveredOutputs?.includes('structure')
      && (!part.structure || part.structure.status === 'partial-failure') && typeof structureGenerator === "function") {
      const options = optionsFor(part, 'structure');
      prepared.structure = (unified ? prepareStructureMemberships : prepareStructureGeneration)({ ...options,
        ...(sharedBudget ? { maximumRequestCharacters: Infinity } : {}), generator: sharedBudget ? null : structureGenerator });
    }
    if (!part.coveredOutputs?.includes('relations') && (!part.relations || part.relations.status === 'partial-failure') && typeof relationGenerator === "function") {
      prepared.relations = prepareRelationGeneration({ ...optionsFor(part, 'relations'),
        deferEvidenceChoice: Boolean(unified && combined && prepared.structure?.request),
        ...(sharedBudget ? { maximumRequestCharacters: Infinity } : {}), generator: sharedBudget ? null : relationGenerator });
    }
    const calls = Object.entries(prepared).filter(([, value]) => value.request)
      .map(([key, value]) => ({ key, request: value.request }));
    if (!sharedBudget || !calls.length) return { prepared, budgetOverflow: Object.values(prepared).find(work => work.budgetOverflow)?.budgetOverflow };
    const { request, budgetOverflow, fullRelationSelected } = prepareConsolidationGeneration(calls, {
      generator: structureGenerator, taskBudgets, sharedNewFirst: unified && sharesAnchorPrefix(part, progress.parts),
      fullRelationRequest: unified ? prepared.relations?.fullRequest : undefined,
    });
    if (fullRelationSelected) {
      const { fullRequest, ...relations } = prepared.relations;
      prepared.relations = { ...relations, request: fullRequest };
    }
    return { prepared, request, budgetOverflow };
  };
  try {
    if (planned && run.attempt_count > 1 && progress.planVersion === ORGANIZATION_PLAN_VERSION) {
      resumeRetryablePlannedWork(progress);
    }
    if ((unified || run.metadata.accumulatedStructureBatchId) && !progress.associations
      && progress.parts.some(part => part.status === 'pending' && !part.associations && !part.coveredOutputs?.includes('associations'))) {
      await syncOrganizationCandidateEmbeddings({ repository, agentId: normalizedAgentId, memoryIds: run.triggerIds,
        embeddingProvider, usageLedgerPath: structureOptions.usageLedgerPath });
    }
    if (!planned && (unified || run.metadata.accumulatedStructureBatchId) && !progress.associations) {
      repository.transaction(() => {
        const { candidateIds: indexed } = findOrganizationHistoryCandidates({ repository, agentId: normalizedAgentId, memoryIds: run.triggerIds,
          excludeMemoryIds: run.metadata.excludeNewMemoryIds, embeddingModel: embeddingProvider?.model });
        progress.associations = updateAssociationGraph({ repository, agentId: normalizedAgentId, memoryIds: run.triggerIds,
          candidateMemoryIds: [...run.triggerIds, ...run.candidateIds, ...indexed] });
        checkpoint();
      });
    }
    if (noModelWork) {
      return { status: 'no-proposals', run: repository.finishConsolidationRun({ agentId: normalizedAgentId,
        runId: run.id, status: 'no_proposals', workerId }), structure: null, relations: null };
    }
    if (planned && progress.planVersion !== ORGANIZATION_PLAN_VERSION) {
      if (progress.tokenBudget && progress.parts.some(part => part.structure || part.relations || part.continuity)) {
        // Preserve paid work and structure plans while reconsidering the blocked work.
        for (const part of progress.parts) if (part.status === 'blocked') part.status = 'pending';
        const attempts = run.failureHistory.map(item => item.failedAt);
        for (const group of progress.structurePlans.filter(group => !group.proposalId)) {
          if (organizationInputIsCurrent(repository, normalizedAgentId, group.inputVersion)) continue;
          if (attempts.some(at => organizationInputMatchesEarlierLinks(repository, normalizedAgentId, group.inputVersion, at))) {
            group.inputVersion = readOrganizationInput(repository, normalizedAgentId, group.inputVersion.memories.map(item => item.id));
          }
        }
      } else {
        const saved = run.metadata.newMemoryPlan;
        const plan = saved?.version === ORGANIZATION_PLAN_VERSION ? saved : planNewMemoryGroups({
          repository, agentId: normalizedAgentId, memoryIds: run.triggerIds, generator: structureGenerator,
          tokenBudget: organizationTokenBudget, embeddingModel: embeddingProvider?.model,
          excludedIds: run.metadata.excludeNewMemoryIds,
        });
        progress.parts = plan.groups.map(({ memoryIds }, index) => newOrganizationPart(`${run.id}.tokens.${index}`, memoryIds));
      }
      delete progress.tokenBudget;
      progress.planVersion = ORGANIZATION_PLAN_VERSION;
      progress.organizationInput = readOrganizationWorkInput(repository, normalizedAgentId, run.triggerIds);
    }
    checkpoint();
    await runBudgetedMemoryParts({ parts: progress.parts, checkpoint, partition, settlePartial: planned,
      prepare: part => {
        if (!planned) {
          assertOrganizationInputCurrent(repository, normalizedAgentId, inputVersion());
          return prepare(part);
        }
        const index = progress.parts.indexOf(part);
        const earlierMemoryIds = progress.parts.slice(0, index).filter(item => item.status === 'completed')
          .flatMap(item => item.relationContext.anchorMemoryIds);
        const laterIds = progress.parts.slice(index + 1).filter(item => item.status === 'pending')
          .flatMap(item => item.relationContext.anchorMemoryIds);
        const active = part.relationContext.anchorMemoryIds.filter(id => repository.getMemory(id)?.status === 'active');
        if (active.length !== part.relationContext.anchorMemoryIds.length) {
          part.expiredMemoryIds = part.relationContext.anchorMemoryIds.filter(id => !active.includes(id));
          part.relationContext.anchorMemoryIds = active;
        }
        if (!active.length) return { prepared: {} };
        const historyPrefix = resolveOrganizationHistoryPrefix({
          repository, agentId: normalizedAgentId, runId: run.id, parts: progress.parts, index,
          selectionPolicy: run.metadata.selectionPolicy, excludedIds: run.metadata.excludeNewMemoryIds || [],
          embeddingModel: embeddingProvider?.model, includeContinuity: Boolean(fixed),
        });
        const { request, prepared, budgetFailure, budgetOverflow, inputTokens, reservedOutputTokens, totalTokens,
          relationContext, historicalOrder, historicalMemoryDefaults, nearbyContainerIds, plannedStructureIds, continuitySelection, associationMemoryIds } = prepareOrganizationPart(part, {
          repository, agentId: normalizedAgentId, budget, selectionPolicy: run.metadata.selectionPolicy,
          structurePlans: progress.structurePlans, structureOptions, relationOptions, earlierMemoryIds,
          includeContinuity: Boolean(fixed), ...historyPrefix,
          excludedIds: [...(run.metadata.excludeNewMemoryIds || []), ...laterIds], embeddingModel: embeddingProvider?.model,
        });
        delete part.materialTokens;
        Object.assign(part, { relationContext, historicalOrder,
          ...(historicalMemoryDefaults ? { historicalMemoryDefaults } : {}),
          nearbyContainerIds, plannedStructureIds, continuitySelection,
          requestTokens: { input: inputTokens, output: reservedOutputTokens, total: totalTokens,
            ...(budgetOverflow && { target: budget.maximumRequestTokens }) } });
        if (budgetFailure) throw memoryBudgetError(budgetFailure);
        let overflow = budgetOverflow;
        if (!fixed) for (const [key, work] of Object.entries(prepared)) if (work.request) {
          const workBudget = key === 'relations' ? organizationBudget(relationGenerator, organizationTokenBudget) : budget;
          const packet = prepareModelRequest(work.request, workBudget);
          if (packet.budgetFailure) throw memoryBudgetError(packet.budgetFailure);
          overflow ||= packet.budgetOverflow;
          work.request = packet.request;
        }
        checkpoint();
        return { prepared, request, budgetOverflow: overflow, associationMemoryIds };
      },
      execute: async (part, { prepared, request, associationMemoryIds }) => {
        if (part.selectLocalHistory) part.selectLocalHistory = false;
        const settleAssociations = () => {
          if (!associationMemoryIds || part.associations || part.coveredOutputs?.includes('associations')) return false;
          repository.transaction(() => {
            part.associations = updateAssociationGraph({ repository, agentId: normalizedAgentId,
              memoryIds: part.relationContext.anchorMemoryIds, candidateMemoryIds: associationMemoryIds });
            part.completedOutputs = [...new Set([...(part.completedOutputs || []), 'associations'])];
            checkpoint();
          });
          return true;
        };
        let generation;
        if (planned && fixed && request?.combinedOutputs.length) {
          let receipt;
          try {
            structureGenerator.assertRequestBudget?.(request);
            generation = receipt = await structureGenerator(request);
          } catch (error) {
            receipt = error;
            generation = truncatedModelReceipt(request, error);
            if (!generation) { settleAssociations(); throw error; }
          } finally {
            if (receipt) await recordUsage({ generation: receipt, agentId: normalizedAgentId, batchId: part.id,
              usageLedgerPath: structureOptions.usageLedgerPath, warnings: [], feature: 'memory-organization-membership' });
          }
          assertEventSourceExecutionCurrent();
        }
        const batch = !planned && combined && request ? createConsolidationGenerationBatch(structureGenerator, request, taskBudgets) : null;
        const missing = [];
        const output = resolveModelOutput(request, generation);
        const decodeErrors = output?.decodeErrors;
        if (decodeErrors) part.decodeErrors = Object.fromEntries(Object.entries(decodeErrors).map(([key, error]) => [key, error.message]));
        else if (generation) delete part.decodeErrors;
        const jobs = Object.entries(prepared).flatMap(([key, preparedGeneration]) => {
          if (planned && typeof (key === 'relations' ? relationGenerator : structureGenerator) !== 'function') return [];
          const value = output?.[key];
          const list = key === 'continuity' ? value?.matches : value?.proposals;
          if (planned && fixed && preparedGeneration.request && (decodeErrors?.[key] || !Array.isArray(list))) {
            missing.push(key);
            return [];
          }
          const adapter = generation && (async task => markDecodedModelOutput(task, { ...generation, output: value, usage: null, costAmount: 0,
            personModel: request.personModel }));
          if (key === 'continuity') return [[key, applyEventContinuity({ repository, agentId: normalizedAgentId,
            prepared: preparedGeneration, generator: adapter ?? structureGenerator,
            repairGenerator: structureGenerator, usageLedgerPath: structureOptions.usageLedgerPath, settlePartial: planned })]];
          const operation = key === "structure" ? (unified ? stageStructureMemberships : proposeStructuresForBatch) : proposeRelationsForBatch;
          const generator = adapter ?? (batch ? batch[key] : key === "structure" ? structureGenerator : relationGenerator);
          return [[key, operation({ ...optionsFor(part, key), generator, preparedGeneration, settlePartial: planned,
            ...(key === 'relations' ? { fullEvidenceGenerator: relationGenerator } : {}) })]];
        });
        const results = await Promise.allSettled(jobs.map(([, promise]) => promise));
        for (const [index, result] of results.entries()) {
          const key = jobs[index][0];
          if (result.status === 'fulfilled') {
            const { snapshot, ...report } = result.value;
            part[key] = report;
            const hasStaleRejection = report.rejected?.some(item => item.category === 'stale-input' && item.retryable);
            const hasExpiredMemories = report.expiredMemoryIds?.length > 0;
            if (planned && report.status !== 'partial-failure' && !hasStaleRejection && !hasExpiredMemories) {
              part.completedOutputs = [...new Set([...(part.completedOutputs || []), key])];
            }
          } else if (planned && result.reason.category === 'stale-input') {
            part[key] = { status: 'partial-failure',
              rejected: [{ code: result.reason.code, category: result.reason.category, error: result.reason.message, retryable: true }] };
          } else if (key === 'relations' && result.reason.requiresFullEvidence) {
            part.requiresFullRelationEvidence = true;
          }
        }
        if (!settleAssociations()) checkpoint();
        const failure = results.find(result => result.status === 'rejected' && (!planned || result.reason.category !== 'stale-input'));
        if (failure) throw failure.reason;
        if (missing.length) {
          part.missingOutputs = missing;
          const details = missing.map(key => decodeErrors?.[key] ? `${key} (${decodeErrors[key].message})` : key);
          throw Object.assign(new Error(`Organization response omitted usable results for ${details.join(', ')}.`),
            { code: generation?.metadata?.outputTruncated ? 'MAX_TOKENS' : 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT' });
        }
        return { status: [part.structure, part.relations, part.continuity].some(report => report?.status === 'partial-failure') ? 'partial-failure'
          : [part.structure, part.relations].some(report => report?.status === 'capacity-reached') ? 'capacity-reached' : 'completed' };
      },
    });
    structure = aggregate("structure");
    relations = aggregate("relations");
    if (!planned) assertOrganizationInputCurrent(repository, normalizedAgentId, inputVersion());
    const blocked = blockedMemoryPartsError(progress.parts, planned ? progress.parts.find(part => part.status === 'blocked')?.error
      : 'A complete selected memory pair exceeds the organization budget; original material is retained for review.');
    if (blocked && !planned) throw blocked;
    if (unified) {
      const final = await finalizeStructurePlans({ repository, agentId: normalizedAgentId, runId: run.id,
        structurePlans: progress.structurePlans, generator: structureGenerator, checkpoint,
        usageLedgerPath: structureOptions.usageLedgerPath,
        summaryTokenBudget: structureOptions.summaryTokenBudget, settlePartial: planned });
      structure = { ...structure, ...final, rejected: [...(structure?.rejected || []), ...final.rejected],
        warnings: [...(structure?.warnings || []), ...final.warnings] };
      checkpoint();
    }
    const retryableBlockedParts = planned
      ? progress.parts.filter(part => part.status === "blocked" && isRetryableConsolidationErrorCode(part.errorCode))
      : [];
    const retryablePlanFailures = planned
      ? progress.structurePlans.filter(isRetryableStructurePlanFailure)
      : [];
    const retryablePartialParts = planned
      ? progress.parts.filter(part => retryableStaleOutputs(part).length > 0)
      : [];
    if (planned && !inputsCurrent()) {
      const before = new Map(inputVersion().memories.map(memory => [memory.id, memory.fingerprint]));
      const after = readOrganizationWorkInput(repository, normalizedAgentId, run.triggerIds);
      const changed = after.memories.filter(memory => memory.fingerprint !== before.get(memory.id)).map(memory => memory.id);
      if (changed.length) {
        const incompleteIds = [
          ...retryableBlockedParts.flatMap(part => part.relationContext?.anchorMemoryIds || []),
          ...retryablePartialParts.flatMap(part => stalePartialAnchorIds(part, run.triggerIds)),
          ...retryablePlanFailures.flatMap(group => group.memberIds || []),
        ];
        return replan([...new Set([...changed, ...incompleteIds])]);
      }
    }
    if (retryableBlockedParts.length || retryablePlanFailures.length || retryablePartialParts.length) {
      const blockedPartDetails = retryableBlockedParts.map(part => ({
        partId: part.id,
        anchorMemoryIds: part.relationContext?.anchorMemoryIds || [],
        coveredOutputs: [...new Set([...(part.coveredOutputs || []), ...(part.completedOutputs || [])])],
        missingOutputs: part.missingOutputs || [],
        errorCode: clean(part.errorCode),
        error: clean(part.error),
      }));
      const failedPlanDetails = retryablePlanFailures.map(group => ({
        planId: group.id,
        kind: group.kind,
        operation: group.operation,
        memberIds: group.memberIds || [],
        errorCode: clean(group.failure?.code),
        error: clean(group.failure?.error),
      }));
      const stalePartDetails = retryablePartialParts.map(part => ({
        partId: part.id,
        anchorMemoryIds: part.relationContext?.anchorMemoryIds || [],
        staleOutputs: retryableStaleOutputs(part),
      }));
      const primaryError = clean(retryableBlockedParts[0]?.error || retryablePlanFailures[0]?.failure?.error)
        || "Organization left incomplete retryable work; pending items remain queued for retry.";
      const primaryErrorCode = clean(retryableBlockedParts[0]?.errorCode
        || retryablePlanFailures[0]?.failure?.code
        || "MEMORY_ORGANIZATION_INCOMPLETE_WORK");
      const failed = repository.failConsolidationRun({
        agentId: normalizedAgentId,
        runId: run.id,
        structureProposalIds: structureIds,
        relationProposalIds: relationIds,
        errorMessage: primaryError,
        retry: true,
        errorDetails: {
          stage: "retrospective-consolidation",
          errorCode: primaryErrorCode,
          errorName: "Error",
          category: "incomplete-organization-work",
          ...(blockedPartDetails.length ? { blockedParts: blockedPartDetails } : {}),
          ...(failedPlanDetails.length ? { failedStructurePlans: failedPlanDetails } : {}),
          ...(stalePartDetails.length ? { staleParts: stalePartDetails } : {}),
          providerDiagnostics: retryableBlockedParts[0]?.providerDiagnostics || {},
        },
        workerId,
      });
      return {
        status: failed.status === "planned" ? "retry-pending" : "failed",
        error: primaryError,
        run: failed,
        structure,
        relations,
      };
    }
    const partial = planned && (blocked || progress.parts.some(part => part.result?.status === 'partial-failure')
      || progress.structurePlans.some(group => group.failure));
    const hasProposals = structureIds.length > 0 || relationIds.length > 0;
    const finished = repository.finishConsolidationRun({
      agentId: normalizedAgentId,
      runId: run.id,
      status: hasProposals ? "completed" : "no_proposals",
      ...(partial ? { errorMessage: "Organization completed with incomplete work. See the per-item checkpoint." } : {}),
      structureProposalIds: structureIds,
      relationProposalIds: relationIds,
      workerId,
    });
    return {
      status: partial ? "completed-with-failures" : hasProposals ? "completed" : "no-proposals",
      run: finished,
      structure,
      relations,
    };
  } catch (error) {
    assertEventSourceExecutionCurrent();
    if ((!planned && !inputsCurrent()) || (unified && error.category === 'stale-input')) return replan();
    structure = aggregate("structure");
    relations = aggregate("relations");
    const failed = repository.failConsolidationRun({
      agentId: normalizedAgentId,
      runId: run.id,
      structureProposalIds: structureIds,
      relationProposalIds: relationIds,
      errorMessage: error.message,
      retry: !NON_RETRYABLE_CONSOLIDATION_ERROR_CODES.has(error.code),
      errorDetails: {
        stage: "retrospective-consolidation",
        errorCode: clean(error.code),
        errorName: clean(error.name),
        category: error.category || 'execution-failure',
        providerDiagnostics: error.diagnostics || {},
      },
      workerId,
    });
    return {
      status: failed.status === "planned" ? "retry-pending" : "failed",
      error: error.message,
      run: failed,
      structure,
      relations,
    };
  }
}
