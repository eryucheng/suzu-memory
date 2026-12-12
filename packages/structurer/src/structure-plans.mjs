import { createHash } from 'node:crypto';
import { readOrganizationInput, selectOrganizationInput, assertOrganizationInputCurrent, proposeMemoryStructure,
  OrganizationCandidateError, eventSourceMaterial,
  validateStructureMembership, modelRequestFailureKind, readOrganizationWorkInput, enqueueMemoryMaintenanceTasks,
  MAINTENANCE_TASK_TYPES, DIRECT_INGESTION_MEMORY_KINDS, createMemoryPersonModel, resolveModelOutput } from '@suzu-memory/core';
import { buildStructureSnapshot } from './snapshot.mjs';
import { canProposeStructure, enforceStructureCandidatePolicy, deriveEpisodeBoundary } from './policy.mjs';
import { MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA, parseStructureGeneration, proposalSchemaForLimit,
  withStructureModelOutput, buildStructureGenerationInput } from './prompt.mjs';
import { withGenerationReferences, prepareGenerationRequest, decodeGenerationText } from './generation-input.mjs';
import { organizationLanguage, organizationPromptResource, sharedOrganizationMaterialInstruction } from './organization-language.mjs';
import { organizationRejection } from './rejection.mjs';
import { recordUsage } from './service.mjs';
import { generatePlannedStructureSummaries } from './summary-service.mjs';

const unique = values => [...new Set(values.filter(Boolean))];
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
const prompt = organizationPromptResource('membership-system-prompt');

function plannedContainer(repository, group) {
  const memory = repository.getMemory(group.memberIds[0]);
  return { id: group.id, kind: group.kind, title: group.summary?.title || group.title, content: group.summary?.content || (group.rationalePersonSpans
      ? { text: group.rationale, personSpans: group.rationalePersonSpans } : (group.rationale || '')),
    subjectRole: group.subjectRole, subjectKey: group.subjectKey, actorRoles: group.actorRoles,
    reality: memory.reality, worldId: memory.world_id, worldFrame: memory.world_frame,
    eventDate: group.eventDate, eventStart: group.eventStart, eventEnd: group.eventEnd,
    layer: 'provisional', planned: true, memberIds: group.memberIds, memberCount: group.memberIds.length };
}

export function prepareStructureMemberships({ repository, agentId, memoryIds, batchId, structurePlans,
  nearbyContainerIds = [], snapshotOptions = {}, generator, maximumProposals, sharedNewFirst = false, historicalOrder,
  maximumRequestCharacters, promptLanguage }) {
  const snapshot = buildStructureSnapshot({ repository, agentId, memoryIds, batchId, nearbyContainerIds,
    maxSnapshotChars: Infinity, ...snapshotOptions });
  const originals = snapshot.candidateContainers;
  const plans = structurePlans.filter(group => !group.proposalId);
  for (const group of plans) assertOrganizationInputCurrent(repository, agentId, group.inputVersion);
  const virtual = plans.filter(group => !group.targetMemoryId).map(group => plannedContainer(repository, group));
  const expanded = originals.map(container => {
    const group = plans.find(group => group.targetMemoryId === container.id);
    if (!group) return container;
    const memberIds = unique([...container.memberIds, ...group.memberIds]);
    return { ...container, memberIds, memberCount: memberIds.length };
  });
  // Later parts can match a new container against its scope before it is published.
  snapshot.candidateContainers = [...virtual, ...expanded];
  const dependencies = unique([...snapshot.currentMemories.map(memory => memory.id),
    ...originals.map(container => container.id), ...plans.flatMap(group => group.memberIds)]);
  const inputVersion = readOrganizationInput(repository, agentId, dependencies);
  snapshot.sourceMaterial = eventSourceMaterial(repository, agentId, dependencies);
  const schema = maximumProposals === undefined ? MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA
    : proposalSchemaForLimit(MEMORY_STRUCTURE_MEMBERSHIP_SCHEMA, maximumProposals);
  if (maximumProposals === 0 || !canProposeStructure(snapshot)) return { snapshot, inputVersion, request: null };
  const historicalPrefix = Boolean(snapshot.retrospectiveContext);
  promptLanguage ??= organizationLanguage(snapshot.currentMemories, snapshot.retrospectiveContext);
  const systemPrompt = [...(historicalPrefix ? [sharedOrganizationMaterialInstruction(promptLanguage)] : []),
    prompt(promptLanguage)].join('\n\n');
  const request = withGenerationReferences(withStructureModelOutput({ schemaName: 'memory-structure-memberships-v1',
    schema, systemPrompt, promptLanguage,
    buildPersonModel: (records, sourceRows, language, options) => createMemoryPersonModel(repository, agentId, records, { sourceRows, language, ...options }),
    input: buildStructureGenerationInput(snapshot), ...(snapshot.sourceMaterial ? { sourceMaterial: snapshot.sourceMaterial } : {}) }),
    { historicalPrefix, sharedNewFirst, historicalOrder });
  return { snapshot, inputVersion, ...prepareGenerationRequest(request, maximumRequestCharacters, generator) };
}

export async function stageStructureMemberships({ repository, agentId, batchId, generator, preparedGeneration,
  structurePlans, candidatePolicy, checkpoint, usageLedgerPath = '', settlePartial = false }) {
  const { snapshot, request, inputVersion } = preparedGeneration;
  const warnings = [], rejected = [], plannedIds = [];
  if (!request) return { status: 'skipped', plannedIds, proposed: [], duplicates: [], rejected, warnings };
  if (!settlePartial) assertOrganizationInputCurrent(repository, agentId, inputVersion);
  const account = generation => recordUsage({ generation, usageLedgerPath, agentId, batchId, warnings, feature: 'memory-organization-membership' });
  let generation;
  try { generation = await generator(request); } catch (error) { await account(error); throw error; }
  const usageRecorded = await account(generation);
  if (!settlePartial) assertOrganizationInputCurrent(repository, agentId, inputVersion);
  const model = generation.personModel || request.personModel;
  const parsed = parseStructureGeneration(resolveModelOutput(request, generation), { schema: request.schema, onRejected: ({ index, error }) => {
    rejected.push(organizationRejection(error instanceof OrganizationCandidateError ? error : new OrganizationCandidateError(error.message),
      { index, inputVersion, generation }));
  } });
  const returnedCount = parsed.proposals.length + rejected.length;
  for (const [index, item] of parsed.proposals.entries()) {
    try {
      const candidate = enforceStructureCandidatePolicy(item, snapshot, { timeZone: repository.timeZone,
        ...candidatePolicy, requireSummary: false });
      if (settlePartial) {
        const target = snapshot.candidateContainers.find(container => container.id === candidate.targetMemoryId);
        const dependencies = unique([...candidate.memberIds, ...(target && !target.planned ? [target.id] : [])]);
        assertOrganizationInputCurrent(repository, agentId, selectOrganizationInput(inputVersion, dependencies));
      }
      let group = candidate.operation === 'attach'
        ? structurePlans.find(group => group.id === candidate.targetMemoryId || group.targetMemoryId === candidate.targetMemoryId) : null;
      const ids = [candidate.targetMemoryId, ...candidate.memberIds];
      const rationale = decodeGenerationText(model, ids, candidate.rationale || '');
      candidate.rationale = rationale.text ?? rationale;
      if (rationale.personSpans?.length) candidate.rationalePersonSpans = rationale.personSpans;
      if (candidate.operation === 'create') {
        candidate.title = decodeGenerationText(model, ids, candidate.title);
        candidate.content = candidate.content ? decodeGenerationText(model, ids, candidate.content) : '';
        if (!candidate.title) throw new OrganizationCandidateError('A new membership group requires a descriptive title.');
        const contentText = typeof candidate.content === 'string' ? candidate.content : candidate.content?.text;
        if (!contentText) throw new OrganizationCandidateError('A new membership group requires a fixed-scope content description.');
        const id = `planned-structure-${fingerprint([batchId, candidate.kind, candidate.title, candidate.subjectRole,
          candidate.subjectKey, [...candidate.memberIds].sort()])}`;
        const episodeMembers = candidate.kind === 'episode' ? new Set(candidate.memberIds) : null;
        group = structurePlans.find(group => group.id === id || (episodeMembers && !group.targetMemoryId
          && group.kind === 'episode' && group.subjectRole === candidate.subjectRole && group.subjectKey === candidate.subjectKey
          && group.memberIds.length === episodeMembers.size && group.memberIds.every(id => episodeMembers.has(id))));
        if (!group) {
          group = { ...candidate, id, targetMemoryId: '', memberIds: [], contributionIds: [] };
          group.summary = { title: candidate.title, content: candidate.content, sourceMemoryIds: candidate.memberIds };
        }
      } else if (!group) {
        const target = snapshot.candidateContainers.find(container => container.id === candidate.targetMemoryId);
        group = { ...candidate, id: target.id, title: target.title, kind: target.kind,
          subjectRole: target.subjectRole, subjectKey: target.subjectKey, actorRoles: target.actorRoles,
          memberIds: [], contributionIds: [] };
      }
      const next = unique([...group.memberIds, ...candidate.memberIds]);
      const times = group.operation === 'create' && group.kind === 'episode'
        ? deriveEpisodeBoundary(next.map(id => repository.getMemory(id)), repository.timeZone) : {};
      validateStructureMembership(repository, { ...group, ...times, agentId, memberIds: next,
        ...(group.operation === 'attach' ? { linkOnly: true, title: '', content: '', expectedTarget: undefined } : {}) });
      if (!structurePlans.includes(group)) structurePlans.push(group);
      Object.assign(group, times);
      if (next.length !== group.memberIds.length && !group.summary?.sourceMemoryIds) delete group.summary;
      group.memberIds = next;
      group.confidence = Math.min(Number(group.confidence ?? 0.5), Number(candidate.confidence ?? 0.5));
      group.contributionIds = unique([...group.contributionIds, batchId]);
      const target = group.targetMemoryId ? repository.getMemory(group.targetMemoryId) : null;
      group.inputVersion = readOrganizationInput(repository, agentId, unique([target?.id, ...next]));
      group.generatorModel = generation.model || '';
      group.generatorRequestId = generation.requestId || '';
      plannedIds.push(group.id);
    } catch (error) { rejected.push(organizationRejection(error, { index, candidate: item, inputVersion, generation })); }
  }
  checkpoint();
  return { status: rejected.some(item => item.retryable) ? 'partial-failure'
    : returnedCount === request.schema.properties.proposals.maxItems ? 'capacity-reached' : 'planned',
    plannedIds: unique(plannedIds), proposed: [], duplicates: [], rejected, warnings, usageRecorded };
}

export async function finalizeStructurePlans({ repository, agentId, runId, structurePlans, generator,
  checkpoint, usageLedgerPath = '', summaryTokenBudget, settlePartial = false }) {
  const warnings = [], rejected = [], proposed = [], duplicates = [];
  const pending = [];
  let retryableFailure;
  const isContainerAttachment = group => group.operation === 'attach';
  const recordFailure = (group, error) => {
    const failure = organizationRejection(error, { candidate: group, inputVersion: group.inputVersion });
    rejected.push(failure);
    if (settlePartial && (['invalid-candidate', 'stale-input', 'dependency-pending'].includes(error.category)
      || modelRequestFailureKind(error))) {
      repository.transaction(() => {
        group.failure = failure;
        checkpoint();
        if (error.category !== 'stale-input') return;
        const members = group.memberIds.filter(id => {
          const memory = repository.getMemory(id);
          return memory?.status === 'active' && DIRECT_INGESTION_MEMORY_KINDS.includes(memory.kind);
        });
        if (members.length) enqueueMemoryMaintenanceTasks({ repository, agentId, memoryIds: members,
          batchId: `organization-input:${readOrganizationWorkInput(repository, agentId, members).hash}`,
          taskTypes: [MAINTENANCE_TASK_TYPES.structureProposal] });
      });
    } else retryableFailure ||= error;
  };
  for (const group of structurePlans.filter(group => !group.proposalId && !group.failure)) {
    try {
      assertOrganizationInputCurrent(repository, agentId, group.inputVersion);
      validateStructureMembership(repository, { ...group, agentId, memberIds: group.summary?.sourceMemoryIds || group.memberIds,
        ...(isContainerAttachment(group) ? { linkOnly: true, title: '', content: '', expectedTarget: undefined } : {}) });
      pending.push(group);
    } catch (error) {
      if (!settlePartial) throw error;
      recordFailure(group, error);
    }
  }
  await generatePlannedStructureSummaries({ repository, agentId,
      groups: pending.filter(group => !group.summary && !isContainerAttachment(group)), generator, tokenBudget: summaryTokenBudget,
      onGeneration: generation => recordUsage({ generation, usageLedgerPath, agentId, batchId: `${runId}:summaries`, warnings,
        feature: 'memory-structure-summary' }),
      onSummary(group, summary, expectedTarget) {
        assertOrganizationInputCurrent(repository, agentId, group.inputVersion);
        group.summary = { ...summary, sourceMemoryIds: group.memberIds };
        if (expectedTarget) group.expectedTarget = expectedTarget;
        checkpoint();
      },
      onFailure(group, error) {
        recordFailure(group, error);
      },
    });
  // A successful summary can be committed even if another summary needs retry.
  for (const group of pending.filter(group => group.summary || isContainerAttachment(group))) {
    try {
      assertOrganizationInputCurrent(repository, agentId, group.inputVersion);
      const results = repository.transaction(() => {
        const linkOnly = isContainerAttachment(group);
        const scopeMembers = group.operation === 'create' ? (group.summary?.sourceMemoryIds || group.memberIds) : null;
        const createTimes = group.operation === 'create' && group.kind === 'episode'
          ? deriveEpisodeBoundary(scopeMembers.map(id => repository.getMemory(id)), repository.timeZone) : {};
        const common = { agentId, batchId: `${runId}:final`, provenance: 'memory-structurer-v1',
          metadata: { organizationPlanId: runId, groupingPlanId: group.id,
            generatorModel: group.generatorModel, generatorRequestId: group.generatorRequestId,
            ...(group.rationalePersonSpans?.length && { rationalePersonSpans: group.rationalePersonSpans }) } };
        const result = proposeMemoryStructure(repository, { ...group, ...createTimes, ...group.summary, ...common,
          ...(linkOnly ? { linkOnly: true, title: '', content: '', expectedTarget: undefined } : {}),
          memberIds: scopeMembers || group.memberIds,
          fixedScope: group.operation === 'create',
          topicScope: group.kind === 'topic' && group.operation === 'create',
          id: `structure-proposal-${fingerprint([runId, group.id])}`, expectedInput: group.inputVersion });
        group.proposalId = result.id;
        group.resultMemoryId = result.result_memory_id;
        const proposals = [result];
        // Later additions belong to their own proposal, with independent evidence and withdrawal.
        const additions = scopeMembers ? group.memberIds.filter(id => !scopeMembers.includes(id)) : [];
        if (additions.length && result.result_memory_id && result.review_state !== 'dismissed') {
          const attachment = proposeMemoryStructure(repository, { ...common, kind: group.kind, operation: 'attach',
            linkOnly: true,
            id: `structure-proposal-${fingerprint([runId, group.id, 'attach'])}`,
            targetMemoryId: result.result_memory_id, memberIds: additions,
            confidence: group.confidence, rationale: group.rationale,
            expectedInput: selectOrganizationInput(group.inputVersion, additions) });
          group.attachmentProposalId = attachment.id;
          proposals.push(attachment);
        }
        checkpoint();
        return proposals;
      });
      for (const proposal of results) (proposal.wasInserted ? proposed : duplicates).push(proposal);
    } catch (error) {
      delete group.proposalId;
      delete group.resultMemoryId;
      delete group.attachmentProposalId;
      if (!settlePartial) throw error;
      recordFailure(group, error);
    }
  }
  if (retryableFailure) throw retryableFailure;
  return { status: proposed.length ? 'proposed' : 'no-valid-proposals', proposed, duplicates, rejected, warnings };
}
