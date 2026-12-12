import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES, executionEventSourceView, eventSourceMaterial, eventSourceCalendarDate, modelCalendarFields,
  readOrganizationInput, OrganizationInputChangedError, OrganizationCandidateError,
  expectedStructureSummary, structureSummaryMatches, structureSummaryNeedsRefresh, readStructureSummaryMaterial,
  MAX_SUMMARY_SCOPE_MEMBERS, selectBoundedSummaryMemberIds,
  prepareModelRequest, modelRequestTokenBudget, runModelRequestBatches, withModelReferences, updateAssociationGraph,
  createMemoryPersonModel, personModelTable, storedPersonText, resolveModelOutput, truncatedModelReceipt, memoryTextLanguage } from '@suzu-memory/core';
import { structureSummaryInstructions, MEMORY_STRUCTURE_SUMMARY_SCHEMA, structureSummaryModelSchema, parseStructureSummary } from './prompt.mjs';
import { memoryBudgetError } from './budgeted-parts.mjs';

const SUMMARY_OUTPUT_RESERVE = 384;

export { structureSummaryNeedsRefresh };

function summarySnapshot(repository, agentId, memoryId, extraMemberIds = [], kind = '') {
  const container = memoryId ? repository.getMemory(memoryId) : { kind };
  if (!container || (memoryId && (container.agent_id !== agentId || container.status !== 'active'))
    || !['topic', 'episode'].includes(container.kind)) throw new Error('Summary requires an active structure container.');
  const view = executionEventSourceView(repository, agentId);
  const existingIds = memoryId
    ? selectBoundedSummaryMemberIds(repository, agentId, container, { limit: MAX_SUMMARY_SCOPE_MEMBERS, sourceView: view })
    : [];
  const extras = [...new Set((Array.isArray(extraMemberIds) ? extraMemberIds : []).filter(Boolean))];
  const selectedIds = [];
  for (const id of [...extras, ...existingIds]) {
    if (selectedIds.includes(id)) continue;
    selectedIds.push(id);
    if (memoryId && selectedIds.length >= MAX_SUMMARY_SCOPE_MEMBERS) break;
  }
  const all = selectedIds.map(id => {
    const memory = repository.getMemory(id);
    if (!memory || memory.agent_id !== agentId) throw new Error('Summary member must belong to the same Agent.');
    return memory;
  });
  if (!all.length) throw new OrganizationCandidateError('No surviving evidence remains for this structure summary; human review is required.');
  if (all.some(memory => ['topic', 'episode'].includes(memory.kind)
    && structureSummaryNeedsRefresh(repository, agentId, memory.id))) {
    throw Object.assign(new Error('A member summary is awaiting refresh or review; do not summarize its outdated text.'),
      { code: 'MEMORY_STRUCTURE_DEPENDENCY_PENDING', category: 'dependency-pending' });
  }
  if (view && all.some(memory => !view.allows(memory))) throw new Error('Complete summary members are outside the current source scope.');
  return { container, members: all, existingMemberIds: existingIds,
    inputVersion: readOrganizationInput(repository, agentId, [container.id, ...all.map(memory => memory.id)].filter(Boolean)) };
}

function prepareSummary(repository, agentId, memoryId, extraMemberIds, kind) {
  const snapshot = summarySnapshot(repository, agentId, memoryId, extraMemberIds, kind);
  const { container, members, existingMemberIds, inputVersion } = snapshot;
  const language = memoryTextLanguage(members);
  const existing = new Set(existingMemberIds);
  const expectedTarget = memoryId ? expectedStructureSummary(container) : undefined;
  return { kind: container.kind, language, expectedTarget, members,
    recordIds: members.map(memory => memory.id),
    dependencyIds: members.map(memory => memory.id),
    assertCurrent() {
      const current = summarySnapshot(repository, agentId, memoryId, extraMemberIds, kind);
      if (current.inputVersion.hash !== inputVersion.hash
        || (expectedTarget
        && (!structureSummaryMatches(current.container, expectedTarget) || current.existingMemberIds.length !== existing.size
          || current.existingMemberIds.some(id => !existing.has(id))))) {
        throw new OrganizationInputChangedError('Structure membership or summary changed during summary generation.');
      }
    },
  };
}

const summaryText = ({ title, content }) => ({ title, content });

function summaryMember(repository, memory) {
  const view = executionEventSourceView(repository, memory.agent_id);
  const sources = repository.listMemorySources(memory.id).filter(source => !view || view.sourceIds.has(source.id));
  const anchorId = memory.metadata?.eventTimeSourceId;
  const candidates = sources.filter(source => source.lifecycle === 'active'
    && (anchorId ? source.id === anchorId : source.relation !== 'reported_state_reinforce'));
  const dates = new Set(candidates.map(source => eventSourceCalendarDate(source, repository.timeZone)));
  const sourceDate = dates.size === 1 ? dates.values().next().value : '';
  return { kind: memory.kind,
    ...modelCalendarFields(memory, ['eventDate', 'eventStart', 'eventEnd', 'eventTimeRange', 'expectedDate', 'expectedTimeRange'], sources),
    ...(sourceDate && { sourceDate }),
    ...(memory.kind === 'event' && { temporalState: memory.temporal_state }) };
}

function summaryInput(job, project, shared = false) {
  const members = job.members.map(project);
  return { kind: job.kind, ...(shared ? { memberIds: members } : { members }) };
}

export const STRUCTURE_SUMMARY_BATCH_NAME = 'memory-structure-summary-batch-v1';
const summaryKeys = count => Array.from({ length: count }, (_, index) => `group${index + 1}`);
export function structureSummaryBatchSchema(items, promptLanguage) {
  const model = Array.isArray(items);
  const count = model ? items.length : items;
  const keys = summaryKeys(count);
  return { type: 'object', additionalProperties: false, required: keys,
    properties: Object.fromEntries(keys.map((key, index) => [key,
      model ? structureSummaryModelSchema(items[index].kind, promptLanguage) : MEMORY_STRUCTURE_SUMMARY_SCHEMA])) };
}
const batchInstructions = language => language === 'en'
  ? 'For each group, return its title and one-sentence fixed-scope description under the group’s key and use its language for the prose. Use the memories listed by memberIds. Use the member language when language is mixed or unknown.'
  : '分别为 groups 中每组生成简明标题与一句话固定范围说明，以该组的 key 作为结果字段。每组使用 memberIds 对应的记忆。';

function decodeSummary(scope, output) {
  const parsed = parseStructureSummary(output);
  if (!scope.isCurrent({ displayNames: false })) throw new OrganizationInputChangedError('Person evidence changed during summary generation.');
  try {
    return Object.fromEntries(Object.entries(parsed).map(([field, value]) => {
      const { text, personSpans } = scope.decodeText(value);
      return [field, storedPersonText(text, personSpans)];
    }));
  } catch (cause) {
    throw new OrganizationCandidateError(cause.message, 'MEMORY_STRUCTURE_SUMMARY_RESULT_INVALID');
  }
}

function singleSummaryRequest(input, sourceMaterial, promptLanguage) {
  return { schemaName: 'memory-structure-summary-v1', schema: MEMORY_STRUCTURE_SUMMARY_SCHEMA,
    modelSchema: structureSummaryModelSchema(input.kind, promptLanguage), promptLanguage,
    systemPrompt: structureSummaryInstructions(promptLanguage) + (promptLanguage === 'en' ? '\nWrite the title and content in English.' : ''),
    input: JSON.stringify(input),
    ...(sourceMaterial ? { sourceMaterial } : {}) };
}

/** A group keeps its own checkpoint and can be retried without its siblings. */
export async function generatePlannedStructureSummaries({ repository, agentId, groups, generator,
  tokenBudget, onGeneration = async () => {}, onSummary, onFailure }) {
  const budget = modelRequestTokenBudget(generator, tokenBudget);
  const jobs = [];
  for (const group of groups) {
    try {
      jobs.push({ ...prepareSummary(repository, agentId, group.targetMemoryId || '', group.memberIds, group.kind), group });
    } catch (error) { await onFailure(group, error); }
  }

  const projectedMembers = new Map();
  const project = (memory, model) => {
    if (!projectedMembers.has(memory.id)) projectedMembers.set(memory.id, summaryMember(repository, memory));
    return { ...projectedMembers.get(memory.id), ...summaryText(model.row(memory.id)) };
  };
  const prepare = items => {
    const promptLanguage = items.some(job => job.language === 'en') ? 'en' : 'zh';
    const dependencyIds = [...new Set(items.flatMap(job => job.dependencyIds))];
    const members = new Map(items.flatMap(job => job.members.map(memory => [memory.id, memory])));
    const model = createMemoryPersonModel(repository, agentId, [...members.values()], { language: promptLanguage });
    const sourceMaterial = eventSourceMaterial(repository, agentId, dependencyIds);
    const scopes = items.map(job => model.scope(job.recordIds, job.language));
    const previousProblem = job => job.problem ? { previousResultProblem: job.problem } : {};
    if (items.length === 1) {
      const [job] = items;
      const request = singleSummaryRequest({ ...summaryInput(job, memory => project(memory, model)),
        ...personModelTable(scopes[0]), ...previousProblem(job) }, sourceMaterial, promptLanguage);
      return { request, scopes, estimatedOutputTokens: SUMMARY_OUTPUT_RESERVE };
    }
    const keys = summaryKeys(items.length);
    const input = {
      groups: items.map((job, i) => ({ key: keys[i], ...(promptLanguage === 'en' && { language: job.language }),
        ...summaryInput(job, memory => memory.id, true),
        ...personModelTable(scopes[i]), ...previousProblem(job) })),
      memories: [...members.values()].map(memory => ({ id: memory.id, ...project(memory, model) })),
    };
    const request = withModelReferences({ schemaName: STRUCTURE_SUMMARY_BATCH_NAME,
      schema: structureSummaryBatchSchema(items.length), modelSchema: structureSummaryBatchSchema(items, promptLanguage),
      systemPrompt: [structureSummaryInstructions(promptLanguage), batchInstructions(promptLanguage)].join('\n'),
      promptLanguage, input: JSON.stringify(input),
      ...(sourceMaterial ? { sourceMaterial } : {}),
    }, { material: input, fields: new Set(['id', 'memberIds']) });
    return { request, keys, scopes, estimatedOutputTokens: 16 + SUMMARY_OUTPUT_RESERVE * items.length };
  };

  await runModelRequestBatches(jobs, { prepare, budget,
    async refresh(items) {
      const valid = [];
      for (const item of items) {
        try { item.assertCurrent(); valid.push(item); } catch (error) { await onFailure(item.group, error); }
      }
      return valid;
    },
    async send({ items, request, keys, scopes }) {
      let receipt;
      let truncatedError = null;
      try {
        generator.assertRequestBudget?.(request);
        receipt = await generator(request);
      } catch (error) {
        await onGeneration(error);
        receipt = truncatedModelReceipt(request, error);
        if (!receipt) throw error;
        truncatedError = error;
      }
      if (!truncatedError) await onGeneration(receipt);
      const output = resolveModelOutput(request, receipt);
      const truncated = Boolean(truncatedError || receipt?.metadata?.outputTruncated);
      const remaining = [];
      let committed = 0;
      let error;
      for (const [index, item] of items.entries()) {
        const raw = keys ? output?.[keys[index]] : output;
        if (truncated && (raw === undefined || raw === null)) {
          remaining.push(item);
          continue;
        }
        let summary;
        try {
          summary = decodeSummary(scopes[index], raw);
        } catch (failure) {
          if (!(failure instanceof OrganizationCandidateError)) {
            await onFailure(item.group, failure);
            continue;
          }
          if (truncated) {
            remaining.push(item);
            continue;
          }
          error ??= failure;
          item.problem = failure.message;
          remaining.push(item);
          continue;
        }
        try {
          item.assertCurrent();
          await onSummary(item.group, summary, item.expectedTarget);
          committed += 1;
        } catch (failure) { await onFailure(item.group, failure); }
      }
      if (truncated) {
        const maxTokensError = truncatedError || Object.assign(new Error('Structure summary output was truncated.'), {
          code: 'MAX_TOKENS', requestId: receipt?.requestId, metadata: receipt?.metadata,
        });
        return { committed, remaining, reason: 'output-truncated', error: maxTokensError };
      }
      return { committed, remaining, error, retryIndividually: true };
    },
    async onFailure(items, error) {
      for (const item of items) await onFailure(item.group, typeof error === 'string' ? memoryBudgetError(error) : error);
    },
  });
}


/** The same summarizer handles combined attachments and changed membership sets. */
export async function generateStructureSummary({ repository, agentId, memoryId, extraMemberIds = [], generator,
  onGeneration = async () => {} }) {
  const summary = prepareSummary(repository, agentId, memoryId, extraMemberIds);
  const model = createMemoryPersonModel(repository, agentId, summary.members,
    { language: summary.language });
  const scope = model.scope(summary.recordIds);
  const sourceMaterial = eventSourceMaterial(repository, agentId, summary.dependencyIds);
  const request = singleSummaryRequest({ ...summaryInput(summary, memory => ({
    ...summaryMember(repository, memory), ...summaryText(model.row(memory.id)),
  })), ...personModelTable(scope) }, sourceMaterial, summary.language);
  const { budgetFailure, request: packet } = prepareModelRequest(request, modelRequestTokenBudget(generator), SUMMARY_OUTPUT_RESERVE);
  if (budgetFailure) throw memoryBudgetError(budgetFailure);
  generator.assertRequestBudget?.(packet);
  let generation;
  try { generation = await generator(packet); }
  catch (error) { await onGeneration(error); throw error; }
  await onGeneration(generation);
  const output = decodeSummary(scope, resolveModelOutput(packet, generation));
  summary.assertCurrent();
  return { ...output, assertCurrent: summary.assertCurrent,
    expectedTarget: summary.expectedTarget, sourceMemoryIds: summary.dependencyIds };
}

export async function refreshStructureSummary({ repository, agentId, memoryId, expectedSummary, generator,
  recordUsage = async () => {} }) {
  const current = repository.getMemory(memoryId);
  if (!current || current.status !== 'active') return { status: 'skipped', reason: 'container-not-active' };
  if (current.kind === 'episode') return { status: 'skipped', reason: 'episode-fixed-scope' };
  if (expectedSummary && !structureSummaryMatches(current, expectedSummary)) {
    return { status: 'skipped', reason: 'summary-already-replaced' };
  }
  const original = expectedStructureSummary(current);
  const summary = await generateStructureSummary({ repository, agentId, memoryId, generator, onGeneration: recordUsage });
  return repository.transaction(() => {
    if (!structureSummaryMatches(repository.getMemory(memoryId), original)) {
      return { status: 'skipped', reason: 'summary-already-replaced' };
    }
    summary.assertCurrent();
    const isTopicScope = current.kind === 'topic' && readStructureSummaryMaterial(repository, current)?.topicScope === true;
    const memory = repository.updateStructureSummary({ agentId, memoryId, title: summary.title,
      content: summary.content, proposalId: current.metadata.structureSummaryProposalId || '',
      sourceMemoryIds: summary.sourceMemoryIds,
      fixedScope: isTopicScope,
      topicScope: isTopicScope,
      reason: 'Refresh summary from current structure members.' });
    enqueueMemoryMaintenanceTasks({ repository, agentId, memoryIds: [memoryId],
      taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding] });
    updateAssociationGraph({ repository, agentId, memoryIds: [memoryId] });
    return { status: 'completed', memoryId: memory.id };
  });
}
