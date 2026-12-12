import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { appendUsageEvent } from "@suzu-memory/usage-ledger";
import { proposeMemoryStructure, readOrganizationInput, selectOrganizationInput, assertOrganizationInputCurrent,
  organizationInputIsCurrent, OrganizationInputChangedError, isFixedScopeMaterial, readStructureSummaryMaterial, createMemoryPersonModel, resolveModelOutput } from "@suzu-memory/core";
import { organizationRejection } from './rejection.mjs';

import {
  buildStructureGenerationInput,
  MEMORY_STRUCTURE_OUTPUT_SCHEMA,
  parseStructureGeneration,
  DEFAULT_MAXIMUM_PROPOSALS, proposalCountLimit, proposalSchemaForLimit,
  withStructureModelOutput,
} from "./prompt.mjs";
import { buildStructureSnapshot } from "./snapshot.mjs";
import { canProposeStructure, enforceStructureCandidatePolicy } from "./policy.mjs";
import { generateStructureSummary, structureSummaryNeedsRefresh, refreshStructureSummary as refreshSummary } from './summary-service.mjs';
import { withGenerationReferences, prepareGenerationRequest, decodeGenerationText } from './generation-input.mjs';
import { organizationLanguage, organizationPromptResource, sharedOrganizationMaterialInstruction } from './organization-language.mjs';

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_PROMPT_PATH = path.join(PACKAGE_ROOT, "resources", "system-prompt.md");
const defaultPrompt = organizationPromptResource('system-prompt');

function clean(value) {
  return String(value ?? "").trim();
}

function stableBatchId(agentId, memoryIds) {
  const hash = createHash("sha256")
    .update(`${clean(agentId)}\u001f${[...new Set(memoryIds.map(clean).filter(Boolean))].sort().join("\u001f")}`)
    .digest("hex")
    .slice(0, 24);
  return `structure-batch-${hash}`;
}

export async function recordUsage({ generation, usageLedgerPath, agentId, batchId, warnings, feature = 'memory-structure-proposal' }) {
  if (!clean(usageLedgerPath) || !generation?.model) return false;
  const usage = generation.usage && typeof generation.usage === "object" ? generation.usage : {};
  if (!Object.keys(usage).length) return false;
  try {
    await appendUsageEvent(path.resolve(usageLedgerPath), {
      agentId,
      provider: generation.metadata?.provider || "",
      model: generation.model,
      source: "memory-structurer",
      feature,
      requestId: generation.requestId || "",
      usage,
      metadata: {
        batchId,
        durationMs: Number(generation.durationMs || 0),
        ...generation.metadata,
      },
    });
    return true;
  } catch (error) {
    warnings.push(`费用流水写入失败：${error.message}`);
    return false;
  }
}

export function prepareStructureGeneration({
  repository, agentId, batchId, memoryIds, nearbyContainerIds = [],
  snapshotOptions = {}, systemPromptPath = DEFAULT_PROMPT_PATH, generator, maximumProposals = DEFAULT_MAXIMUM_PROPOSALS,
  maximumRequestCharacters,
}) {
  const limit = proposalCountLimit(maximumProposals);
  if (limit === 0) return { snapshot: null, request: null, reason: 'proposal-budget-zero' };
  const snapshot = buildStructureSnapshot({
    repository,
    agentId: agentId,
    batchId: batchId,
    memoryIds: memoryIds,
    nearbyContainerIds,
    includePendingLegacyDynamicTopics: true,
    maxSnapshotChars: Infinity, ...snapshotOptions,
  });
  if (!snapshot.currentMemories.length || !canProposeStructure(snapshot)) return { snapshot, request: null, reason: snapshot.currentMemories.length ? "no-possible-structure-operation" : "no-eligible-current-memories" };
  const historicalPrefix = Boolean(snapshot.retrospectiveContext);
  const promptLanguage = organizationLanguage(snapshot.currentMemories, snapshot.retrospectiveContext);
  const systemPrompt = [...(historicalPrefix ? [sharedOrganizationMaterialInstruction(promptLanguage)] : []),
    systemPromptPath === DEFAULT_PROMPT_PATH ? defaultPrompt(promptLanguage) : fs.readFileSync(path.resolve(systemPromptPath), 'utf8').trim()]
    .join('\n\n');
  const input = buildStructureGenerationInput(snapshot);
  const request = withGenerationReferences(withStructureModelOutput({
    input,
    systemPrompt, promptLanguage,
    buildPersonModel: (records, sourceRows, language, options) => createMemoryPersonModel(repository, agentId, records, { sourceRows, language, ...options }),
    schema: proposalSchemaForLimit(MEMORY_STRUCTURE_OUTPUT_SCHEMA, limit),
    schemaName: "memory-structure-proposals-v2",
    ...(snapshot.sourceMaterial ? { sourceMaterial: snapshot.sourceMaterial } : {}),
  }), { historicalPrefix, sharedNewFirst: false });
  return { snapshot, ...prepareGenerationRequest(request, maximumRequestCharacters, generator), inputVersion: readOrganizationInput(repository, agentId,
    [...snapshot.currentMemories.map(memory => memory.id), ...snapshot.candidateContainers.map(container => container.id)]) };
}

export async function proposeStructuresForBatch({
  repository,
  agentId,
  batchId = "",
  memoryIds = [],
  nearbyContainerIds = [],
  generator,
  usageLedgerPath = "",
  systemPromptPath = DEFAULT_PROMPT_PATH,
  snapshotOptions = {},
  candidatePolicy = {},
  maximumProposals = DEFAULT_MAXIMUM_PROPOSALS,
  maximumRequestCharacters,
  preparedGeneration = null,
} = {}) {
  if (!repository) throw new Error("Memory structurer requires a repository.");
  const normalizedAgentId = clean(agentId);
  if (!normalizedAgentId) throw new Error("Memory structurer requires agentId.");
  if (typeof generator !== "function") throw new Error("Memory structurer requires a generator function.");
  const normalizedMemoryIds = [...new Set(
    (Array.isArray(memoryIds) ? memoryIds : []).map(clean).filter(Boolean),
  )];
  const normalizedBatchId = clean(batchId) || stableBatchId(normalizedAgentId, normalizedMemoryIds);
  const limit = proposalCountLimit(maximumProposals);
  const prepared = (limit > 0 ? preparedGeneration : null) || prepareStructureGeneration({
    repository, agentId: normalizedAgentId, batchId: normalizedBatchId, memoryIds: normalizedMemoryIds,
    nearbyContainerIds, snapshotOptions, systemPromptPath, generator, maximumProposals: limit, maximumRequestCharacters,
  });
  const { snapshot, request, inputVersion } = prepared;
  if (!request) return { status: "skipped", reason: prepared.reason, batchId: normalizedBatchId,
    snapshot, proposed: [], duplicates: [], rejected: [], usageRecorded: false, warnings: [] };
  if (request.schema.properties.proposals.maxItems !== limit) throw new Error('Prepared structure request does not match maximumProposals.');
  assertOrganizationInputCurrent(repository, normalizedAgentId, inputVersion);
  generator.assertRequestBudget?.(request);
  const warnings = [];
  let generation;
  try { generation = await generator(request); }
  catch (error) {
    await recordUsage({ generation: error, usageLedgerPath, agentId: normalizedAgentId, batchId: normalizedBatchId, warnings });
    throw error;
  }
  const usageRecorded = await recordUsage({
    generation,
    usageLedgerPath,
    agentId: normalizedAgentId,
    batchId: normalizedBatchId,
    warnings,
  });
  const rejected = [];
  const rejectedIndices = new Set();
  const parsed = parseStructureGeneration(resolveModelOutput(request, generation), { maximumProposals,
    onRejected: ({ index, error }) => {
      rejectedIndices.add(index);
      rejected.push(organizationRejection(error, { index, inputVersion, generation }));
    } });
  const model = generation.personModel || request.personModel;
  const inputChanged = !organizationInputIsCurrent(repository, normalizedAgentId, inputVersion);
  const proposed = [];
  const duplicates = [];
  const operations = [], attachments = new Map();
  let position = 0;
  for (const candidate of parsed.proposals) {
    while (rejectedIndices.has(position)) position++;
    const index = position++;
    try {
      const target = candidate.operation === 'attach' && repository.getMemory(candidate.targetMemoryId);
      const linkOnly = Boolean(target && (target.kind === 'episode'
        || (target.kind === 'topic' && isFixedScopeMaterial(readStructureSummaryMaterial(repository, target)))));
      const guardedCandidate = enforceStructureCandidatePolicy(candidate, snapshot, {
        timeZone: repository.timeZone, ...candidatePolicy,
        ...(candidate.operation === 'attach' ? { requireSummary: false } : {}),
      });
      if (guardedCandidate.operation === 'attach') {
        let group = attachments.get(guardedCandidate.targetMemoryId);
        if (!group) { group = []; attachments.set(guardedCandidate.targetMemoryId, group); operations.push(group); }
        group.push({ index, candidate: guardedCandidate, linkOnly });
      } else operations.push([{ index, candidate: guardedCandidate }]);
    } catch (error) { rejected.push(organizationRejection(error, { index, candidate, inputVersion, generation })); }
  }
  for (const group of operations) {
    const { index, candidate, linkOnly } = group[0];
    try {
      const guardedCandidate = { ...candidate,
        memberIds: [...new Set(group.flatMap(item => item.candidate.memberIds))] };
      if (linkOnly) {
        guardedCandidate.linkOnly = true;
        guardedCandidate.title = '';
        guardedCandidate.content = '';
        guardedCandidate.expectedTarget = undefined;
      } else if (candidate.operation === 'attach' && (group.length > 1
        || !guardedCandidate.content
        || structureSummaryNeedsRefresh(repository, normalizedAgentId, candidate.targetMemoryId))) {
        const summary = await generateStructureSummary({ repository, agentId: normalizedAgentId,
          memoryId: candidate.targetMemoryId, extraMemberIds: guardedCandidate.memberIds, generator,
          onGeneration: generation => recordUsage({ generation, usageLedgerPath, agentId: normalizedAgentId,
            batchId: normalizedBatchId, warnings, feature: 'memory-structure-summary' }) });
        summary.assertCurrent();
        guardedCandidate.expectedTarget = summary.expectedTarget;
        guardedCandidate.title = summary.title;
        guardedCandidate.content = summary.content;
      } else {
        const target = model?.row(guardedCandidate.targetMemoryId);
        const ids = [guardedCandidate.targetMemoryId, ...guardedCandidate.memberIds];
        guardedCandidate.title = decodeGenerationText(model, ids, guardedCandidate.title || target?.title || '');
        guardedCandidate.content = decodeGenerationText(model, ids, guardedCandidate.content || target?.content || '');
      }
      const rationale = decodeGenerationText(model, [guardedCandidate.targetMemoryId, ...guardedCandidate.memberIds], guardedCandidate.rationale || '');
      const proposal = proposeMemoryStructure(repository, {
        ...guardedCandidate, rationale: rationale.text ?? rationale,
        ...(guardedCandidate.operation === 'create'
          ? { fixedScope: true, topicScope: guardedCandidate.kind === 'topic' } : {}),
        expectedInput: selectOrganizationInput(inputVersion,
          [...guardedCandidate.memberIds, guardedCandidate.targetMemoryId].filter(Boolean)),
        agentId: normalizedAgentId,
        batchId: normalizedBatchId,
        provenance: "memory-structurer-v1",
        metadata: {
          generatorModel: clean(generation?.model),
          generatorRequestId: clean(generation?.requestId),
          candidateIndex: index,
          ...(rationale.personSpans?.length && { rationalePersonSpans: rationale.personSpans }),
        },
      });
      (proposal.wasInserted ? proposed : duplicates).push(proposal);
    } catch (error) {
      rejected.push(organizationRejection(error, { index, indices: group.map(item => item.index),
        candidate, inputVersion, generation }));
    }
  }
  if (inputChanged && !rejected.some(item => item.category === 'stale-input')) {
    rejected.push(organizationRejection(new OrganizationInputChangedError(), { index: null, inputVersion, generation }));
  }
  return {
    status: rejected.some(item => item.retryable) ? 'partial-failure'
      : parsed.proposals.length + rejectedIndices.size === limit ? 'capacity-reached'
        : proposed.length ? "proposed" : duplicates.length ? "duplicates-only" : "no-valid-proposals",
    batchId: normalizedBatchId,
    snapshot,
    proposed,
    duplicates,
    rejected,
    usageRecorded,
    warnings,
  };
}

export async function refreshStructureSummary({ usageLedgerPath = '', batchId = '', recordUsage: account, ...options }) {
  const warnings = [];
  const result = await refreshSummary({ ...options, recordUsage: account ?? (generation => recordUsage({
    generation, usageLedgerPath, agentId: options.agentId, batchId, warnings, feature: 'memory-structure-summary',
  })) });
  return { ...result, warnings };
}
