import { createHash } from "node:crypto";
import { createMemoryPersonModel, resolveModelOutput } from '@suzu-memory/core';
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { appendUsageEvent } from "@suzu-memory/usage-ledger";
import { proposeMemoryRelation, readOrganizationInput, selectOrganizationInput, assertOrganizationInputCurrent,
  organizationInputIsCurrent, OrganizationInputChangedError, OrganizationCandidateError } from "@suzu-memory/core";
import { organizationRejection } from './rejection.mjs';

import { enforceRelationCandidatePolicy, relationPairScope } from "./relation-candidate-policy.mjs";
import {
  buildRelationGenerationInput,
  relationOutputSchema,
  parseRelationGeneration,
} from "./relation-prompt.mjs";
import { buildRelationSnapshot } from "./relation-snapshot.mjs";
import { DEFAULT_MAXIMUM_PROPOSALS, proposalCountLimit } from './prompt.mjs';
import { measureModelInputTokens } from '@suzu-memory/core';
import { withGenerationReferences, prepareGenerationRequest, decodeGenerationText } from './generation-input.mjs';
import { organizationLanguage, organizationPromptResource, sharedOrganizationMaterialInstruction } from './organization-language.mjs';
import { memoryBudgetError } from './budgeted-parts.mjs';

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_PROMPT_PATH = path.join(PACKAGE_ROOT, "resources", "relation-system-prompt.md");
const defaultPrompt = organizationPromptResource('relation-system-prompt');

function clean(value) {
  return String(value ?? "").trim();
}

function stableBatchId(agentId, memoryIds) {
  const hash = createHash("sha256")
    .update(`${clean(agentId)}\u001f${[...new Set(memoryIds.map(clean).filter(Boolean))].sort().join("\u001f")}`)
    .digest("hex")
    .slice(0, 24);
  return `relation-batch-${hash}`;
}

async function recordUsage({ generation, usageLedgerPath, agentId, batchId, warnings }) {
  if (!clean(usageLedgerPath) || !generation?.model) return false;
  const usage = generation.usage && typeof generation.usage === "object" ? generation.usage : {};
  if (!Object.keys(usage).length) return false;
  try {
    await appendUsageEvent(path.resolve(usageLedgerPath), {
      agentId,
      provider: generation.metadata?.provider || "",
      model: generation.model,
      source: "memory-structurer",
      feature: "memory-relation-proposal",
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

export function prepareRelationGeneration({
  repository, agentId, batchId, memoryIds,
  snapshotOptions = {}, systemPromptPath = DEFAULT_PROMPT_PATH, generator, maximumProposals = DEFAULT_MAXIMUM_PROPOSALS,
  maximumRequestCharacters, promptLanguage,
  useSourceExcerpts = true, selectionInBody = false, deferEvidenceChoice = false, sharedNewFirst = false,
}) {
  const limit = maximumProposals === null ? null : proposalCountLimit(maximumProposals);
  if (limit === 0) return { snapshot: null, request: null, reason: 'proposal-budget-zero' };
  const snapshot = buildRelationSnapshot({
    repository,
    agentId: agentId,
    batchId: batchId,
    memoryIds: memoryIds,
    maxSnapshotChars: Infinity, ...snapshotOptions,
    useSourceExcerpts,
  });
  if (snapshot.memories.length < 2 || !snapshot.sourceRecords.length) return { snapshot, request: null, reason: snapshot.memories.length < 2 ? "fewer-than-two-eligible-memories" : "no-source-evidence" };
  const scope = relationPairScope(snapshot);
  if (scope && !scope.candidateMemoryIds.length && (!scope.includeAnchorPairs || scope.anchorMemoryIds.length < 2)) {
    return { snapshot, request: null, reason: 'no-selected-relation-pairs' };
  }
  promptLanguage ??= organizationLanguage(snapshot.memories, snapshot.retrospectiveContext);
  const english = promptLanguage === 'en';
  const systemPrompt = systemPromptPath === DEFAULT_PROMPT_PATH ? defaultPrompt(promptLanguage) : fs.readFileSync(path.resolve(systemPromptPath), 'utf8').trim();
  const excerptInstruction = english ? 'Sources marked excerpt contain partial quotations. Set needsFullEvidence when the full quotation is needed.'
    : 'excerpt 标记的来源是原话摘录。需要完整原话时填写 needsFullEvidence。';
  const selectionInstruction = english ? 'Select endpoints from selectionScope.relations. One endpoint must be in currentMemoryIds. The other may be in historicalMemoryIds, or in currentMemoryIds when includeCurrentPairs is true.'
    : '从 selectionScope.relations 选择两端。至少一端在 currentMemoryIds，另一端可选 historicalMemoryIds。includeCurrentPairs 为 true 时也可连接两条本批记忆。';
  const buildRequest = excerpted => withGenerationReferences({
    input: buildRelationGenerationInput(snapshot, { excerpted }),
    buildPersonModel: (rows, sourceRows, language) => createMemoryPersonModel(repository, agentId, rows, { sourceRows, language }),
    systemPrompt: [...(sharedNewFirst ? [sharedOrganizationMaterialInstruction(promptLanguage)] : []), systemPrompt,
      ...(excerpted ? [excerptInstruction] : []), ...(selectionInBody || scope ? [selectionInstruction] : [])].join('\n\n'),
    promptLanguage, schema: relationOutputSchema(limit, { excerpted }),
    ...(english && { modelSchema: relationOutputSchema(limit, { excerpted, language: promptLanguage }) }),
    schemaName: "memory-relation-proposals-v2",
    timeZone: repository.timeZone,
    ...(snapshot.sourceMaterial ? { sourceMaterial: snapshot.sourceMaterial } : {}),
  }, { selectionInBody, historicalPrefix: sharedNewFirst, sharedNewFirst });
  const fullRequest = buildRequest(false);
  const inputVersion = readOrganizationInput(repository, agentId, snapshot.memories.map(memory => memory.id));
  if (useSourceExcerpts && snapshot.sourceExcerpts?.size) {
    const request = buildRequest(true);
    const requestSize = value => maximumRequestCharacters === undefined || maximumRequestCharacters === Infinity
      ? measureModelInputTokens(value, generator)
      : generator?.measureRequest ? generator.measureRequest(value)
        : value.modelInput.length + value.systemPrompt.length + JSON.stringify(value.schema).length;
    if (deferEvidenceChoice || requestSize(request) < requestSize(fullRequest)) {
      return { snapshot, ...prepareGenerationRequest(request, maximumRequestCharacters, generator), fullRequest, inputVersion };
    }
  }
  return { snapshot, ...prepareGenerationRequest(fullRequest, maximumRequestCharacters, generator), inputVersion };
}

export async function proposeRelationsForBatch({
  repository,
  agentId,
  batchId = "",
  memoryIds = [],
  generator,
  fullEvidenceGenerator = generator,
  usageLedgerPath = "",
  systemPromptPath = DEFAULT_PROMPT_PATH,
  snapshotOptions = {},
  candidatePolicy = {},
  maximumProposals = DEFAULT_MAXIMUM_PROPOSALS,
  maximumRequestCharacters,
  useSourceExcerpts = true,
  preparedGeneration = null,
  settlePartial = false,
} = {}) {
  if (!repository) throw new Error("Memory relation structurer requires a repository.");
  const normalizedAgentId = clean(agentId);
  if (!normalizedAgentId) throw new Error("Memory relation structurer requires agentId.");
  if (typeof generator !== "function") {
    throw new Error("Memory relation structurer requires a generator function.");
  }
  const normalizedMemoryIds = [...new Set(
    (Array.isArray(memoryIds) ? memoryIds : []).map(clean).filter(Boolean),
  )];
  const normalizedBatchId = clean(batchId) || stableBatchId(normalizedAgentId, normalizedMemoryIds);
  const limit = maximumProposals === null ? null : proposalCountLimit(maximumProposals);
  const prepared = (limit !== 0 ? preparedGeneration : null) || prepareRelationGeneration({
    repository, agentId: normalizedAgentId, batchId: normalizedBatchId, memoryIds: normalizedMemoryIds,
    snapshotOptions, systemPromptPath, generator, maximumProposals: limit, maximumRequestCharacters, useSourceExcerpts,
  });
  const { snapshot, request, fullRequest, inputVersion } = prepared;
  if (!request) return { status: "skipped", reason: prepared.reason, batchId: normalizedBatchId,
    snapshot, proposed: [], duplicates: [], rejected: [], usageRecorded: false, warnings: [] };
  if (request.schema.properties.proposals.maxItems !== (limit ?? undefined)) throw new Error('Prepared relation request does not match maximumProposals.');
  const warnings = [];
  let usageRecorded = false;
  const generate = async (provider, input) => {
    if (!settlePartial) assertOrganizationInputCurrent(repository, normalizedAgentId, inputVersion);
    provider.assertRequestBudget?.(input);
    let result;
    try { result = await provider(input); }
    catch (error) {
      await recordUsage({ generation: error, usageLedgerPath, agentId: normalizedAgentId, batchId: normalizedBatchId, warnings });
      throw error;
    }
    const recorded = await recordUsage({ generation: result, usageLedgerPath,
      agentId: normalizedAgentId, batchId: normalizedBatchId, warnings });
    usageRecorded ||= recorded;
    return result;
  };
  let activeRequest = request;
  let generation = await generate(generator, activeRequest);
  let parsed = parseRelationGeneration(resolveModelOutput(activeRequest, generation), { maximumProposals });
  if (fullRequest && parsed.needsFullEvidence !== false) {
    try {
      // Budget the evidence actually requested. A larger fallback can be split by
      // the consolidation owner without repeating its completed structure work.
      const packet = prepareGenerationRequest(fullRequest, maximumRequestCharacters, fullEvidenceGenerator);
      const scope = snapshot.relationContext;
      if (packet.budgetOverflow && scope && Math.max(scope.anchorMemoryIds.length, scope.candidateMemoryIds.length) > 1) {
        throw memoryBudgetError(packet.budgetOverflow);
      }
      activeRequest = packet.request;
      generation = await generate(fullEvidenceGenerator, activeRequest);
      parsed = parseRelationGeneration(resolveModelOutput(activeRequest, generation), { maximumProposals });
    } catch (error) {
      error.requiresFullEvidence = true;
      throw error;
    }
  }
  const proposed = [];
  const duplicates = [];
  const rejected = [];
  for (const [index, candidate] of parsed.proposals.entries()) {
    let guardedCandidate;
    try {
      if (candidate instanceof OrganizationCandidateError) throw candidate;
      guardedCandidate = enforceRelationCandidatePolicy(candidate, snapshot, candidatePolicy);
    }
    catch (error) { rejected.push(organizationRejection(error, { index, candidate, inputVersion, generation })); continue; }
    try {
      const model = generation.personModel || activeRequest.personModel;
      const ids = [guardedCandidate.fromMemoryId, guardedCandidate.toMemoryId];
      const rationale = decodeGenerationText(model, ids, guardedCandidate.rationale);
      const scope = decodeGenerationText(model, ids, guardedCandidate.scope || '');
      const proposal = proposeMemoryRelation(repository, {
        ...guardedCandidate, rationale, scope,
        expectedInput: selectOrganizationInput(inputVersion, [guardedCandidate.fromMemoryId, guardedCandidate.toMemoryId]),
        agentId: normalizedAgentId,
        batchId: normalizedBatchId,
        provenance: "memory-relation-structurer-v1",
        metadata: {
          generatorModel: clean(generation?.model),
          generatorRequestId: clean(generation?.requestId),
          candidateIndex: index,
        },
      });
      (proposal.wasInserted ? proposed : duplicates).push(proposal);
    } catch (error) {
      rejected.push(organizationRejection(error, { index, candidate, inputVersion, generation }));
    }
  }
  if (!settlePartial && !organizationInputIsCurrent(repository, normalizedAgentId, inputVersion)
    && !rejected.some(item => item.category === 'stale-input')) {
    rejected.push(organizationRejection(new OrganizationInputChangedError(), { index: null, inputVersion, generation }));
  }
  return {
    status: rejected.some(item => item.retryable) ? 'partial-failure'
      : parsed.proposals.length === limit ? 'capacity-reached'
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
