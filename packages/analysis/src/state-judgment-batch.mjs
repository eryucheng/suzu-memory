import { readFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { aggregateComparableSourceOrder, compareSourceOrders, runModelRequestBatches, modelRequestTokenBudget, mergeEventSourceMaterials,
  memoryWorldScope, memoryWorldsCompatible, timestampInTimeZone, personModelTextInstruction,
  createPersonModelCodec, mergePersonModelTables, personModelTable, boundActorEntity, memoryPersonText, personEntity,
  storedPersonText, truncatedModelReceipt } from '@suzu-memory/core';
import { detectExtractionLanguage, extractionContextLanguage, extractionOutputLanguage } from '@suzu-memory/extraction';
import { appendUsageEvent } from '@suzu-memory/usage-ledger';
import { GENERAL_STATE_JUDGMENT_LANE, STATE_JUDGMENT_SCHEMA_NAME, isGeneralStateJudgmentFamily,
  STATE_JUDGMENT_CONTAINER_FAILURE, stateJudgmentSchema, inspectStateJudgmentResults } from './state-judgment-contract.mjs';
import { previousIdentityValues } from './state-judgment-storage.mjs';
import { analysisEvidenceOutputLanguage, SOURCE_RECORD_ORDER, STATE_ANALYSIS_TIME_ZONE } from './source-material.mjs';
import { stateTargetsCompatible } from './state-memory-candidates.mjs';
import { stateJudgmentLayer } from './state-family-policy.mjs';
import { stateAnalysisBudgetError } from './request-budget.mjs';
import { finalizeBatchJudgments } from './identity-name-review.mjs';

const resource = name => readFileSync(new URL('../resources/'+name, import.meta.url), 'utf8').trim();
const common = resource('state-judgment-system-prompt.md');
const guidance = JSON.parse(resource('state-judgment-family-guidance.json'));
const englishCommon = resource('state-judgment-system-prompt.en.md');
const englishGuidance = JSON.parse(resource('state-judgment-family-guidance.en.json'));
const generalGuidance = resource('state-judgment-general-guidance.md');
const englishGeneralGuidance = resource('state-judgment-general-guidance.en.md');
const times = ['occurredAt', 'knownAt', 'recordedAt', 'eventStart', 'eventEnd', 'validFrom', 'validTo'];
const currencyFields = ['requestId', 'model', 'metadata', 'usage', 'durationMs', 'costAmount', 'costCurrency'];
const calendarKnown = job => job.snapshot.memories.map(memory => memory.knownAt).filter(Boolean).sort().at(-1) || '';
const known = job => calendarKnown(job) || job.request.created_at;

function jobSourceOrder(job) {
  const rawSources = (job.snapshot?.sourceRecords || [])
    .map(source => source?.[SOURCE_RECORD_ORDER] || (job.repository?.getSource ? job.repository.getSource(source.id) : null))
    .filter(Boolean);
  return aggregateComparableSourceOrder(rawSources);
}

function compareStateJudgmentJobs(left, right) {
  const leftKnown = calendarKnown(left);
  const rightKnown = calendarKnown(right);
  if (leftKnown && rightKnown) {
    return leftKnown.localeCompare(rightKnown);
  }
  if (!leftKnown && !rightKnown) {
    const order = compareSourceOrders(jobSourceOrder(left), jobSourceOrder(right));
    if (order === -1 || order === 1) return order;
    return 0;
  }
  return known(left).localeCompare(known(right));
}

export function stateJudgmentLanguage(snapshot, family) {
  const language = family === 'preference' ? detectExtractionLanguage(snapshot.sourceRecords.map(source => source.content).join('\n'))
    : extractionContextLanguage(snapshot.sourceRecords, source => source.content, analysisEvidenceOutputLanguage);
  return ['zh', 'en'].includes(language) ? language : 'mixed';
}

export function stateJudgmentPrompt(family, language) {
  const general = family === GENERAL_STATE_JUDGMENT_LANE;
  return (language === 'en'
    ? [englishCommon, general ? englishGeneralGuidance : englishGuidance[family], personModelTextInstruction(language)]
    : ['【输出语言：'+extractionOutputLanguage(language)+'】', common, general ? generalGuidance : guidance[family],
      personModelTextInstruction(language)]).join('\n\n');
}

function localTimes(value, timeZone) {
  const result = { ...value };
  for (const key of times) if (typeof value[key] === 'string' && value[key].includes('T')) {
    result[key] = timestampInTimeZone(value[key], timeZone) || value[key];
  }
  return result;
}

const stateJudgmentLane = family => isGeneralStateJudgmentFamily(family) ? GENERAL_STATE_JUDGMENT_LANE : family;

export function stateJudgmentBatchKey(job) {
  const { request, snapshot } = job;
  return JSON.stringify([
    stateJudgmentLane(request.state_family),
    stateJudgmentLayer(request),
    memoryWorldScope(snapshot.world),
    job.language,
    snapshot[STATE_ANALYSIS_TIME_ZONE],
  ]);
}

function stateJudgmentIsolationKey({ request, snapshot }) {
  const world = memoryWorldsCompatible(snapshot.world, { reality: 'real', worldFrame: 'physical' }, { allowRealSpaces: true })
    ? 'real' : snapshot.world;
  return JSON.stringify([request.state_family, request.subject_role, request.subject_key, world]);
}

export function isStateJudgmentPredecessor(job, previous) {
  const current = job.request;
  const prior = previous.request;
  if (current.metadata?.stateJudgmentRecovery
    || current.metadata?.eventGoalEvidence
    || stateJudgmentBatchKey(job) !== stateJudgmentBatchKey(previous)
    || stateJudgmentIsolationKey(job) !== stateJudgmentIsolationKey(previous)
    || stateJudgmentLayer(current) !== stateJudgmentLayer(prior)
    || !stateTargetsCompatible(current, prior.targetSpec)) {
    return false;
  }
  const currentKnown = calendarKnown(job);
  const priorKnown = calendarKnown(previous);
  if (currentKnown && priorKnown) return priorKnown <= currentKnown;
  if (!currentKnown && !priorKnown) {
    const order = compareSourceOrders(jobSourceOrder(previous), jobSourceOrder(job));
    return order === -1 || order === 0;
  }
  return known(previous) <= known(job);
}

function statePersonMaterial(job, id) {
  const { snapshot, context, repository, request } = job;
  const { world, target } = snapshot;
  const entityIds = new Set();
  const actor = (role, key, id) => {
    const person = personEntity(repository, request.agent_id, id, world)
      || boundActorEntity(repository, request.agent_id, role, key, world);
    if (person) entityIds.add(person.id);
    return person?.id;
  };
  const endpoint = (value, prefix) => actor(value[prefix + 'Role'], value[prefix + 'Key'], value[prefix + 'EntityId']);
  const targetPeople = { holder: actor(request.subject_role, request.subject_key),
    counterpart: endpoint(target, 'counterpart'), object: endpoint(target, 'object'), trigger: endpoint(target, 'trigger') };
  const sources = new Map(snapshot.sourceRecords.map(source => [source.id,
    actor(source.speakerIdentity?.actorRole, source.speakerIdentity?.actorKey)]));
  const rows = [...snapshot.memories, ...(snapshot.comparisonMemories || []),
    ...context.candidates.flatMap(candidate => [candidate.anchor, candidate.current].filter(Boolean)),
    ...(context.draft ? [context.draft] : [])];
  const text = row => Object.fromEntries(['title', 'content'].filter(field => row[field] != null)
    .map(field => [field, memoryPersonText(repository, row, field)]));
  const preferenceScope = row => {
    const scope = row.preferenceClaim?.scope;
    return scope && { label: storedPersonText(scope.label, scope.labelPersonSpans),
      context: storedPersonText(scope.context, scope.contextPersonSpans) };
  };
  const material = new Map(rows.map(row => [row, { text: text(row),
    preferenceScope: preferenceScope(row),
    subject: actor(row.subjectRole ?? row.subject_role, row.subjectKey ?? row.subject_key),
    actors: (row.actorRoles || row.roles || []).map(item => actor(item.actorRole, item.actorKey)),
    counterpart: endpoint(row.targetSpec || {}, 'counterpart') }]));
  const identityValues = new Map();
  if (request.state_family === 'identity' && target.fieldCardinality === 'multi_item') {
    for (const { current } of context.candidates) {
      if (!current || identityValues.has(current.id)) continue;
      const entries = previousIdentityValues(repository.getMemory(current.id));
      if (!entries.length) continue;
      identityValues.set(current.id, entries.map(item => ({
        value: storedPersonText(item.valueText, item.valuePersonSpans),
        scope: storedPersonText(item.valueScope || '', item.scopePersonSpans),
      })));
    }
  }
  return { group: { id, world, entityIds, texts: [...material.values()].flatMap(item =>
    [...Object.values(item.text), ...Object.values(item.preferenceScope || {})])
    .concat([...identityValues.values()].flatMap(entries => entries.flatMap(({ value, scope }) => [value, scope]))) },
    targetPeople, sources, material, identityValues };
}

export function buildStateJudgmentBatch(jobs) {
  return buildBatch(jobs, stateJudgmentLane(jobs[0].request.state_family));
}

// Checkpoints store bound domain judgments. Keep the original single-task
// fingerprint so a paid judgment can still be replayed after an upgrade.
export function buildStateJudgmentCheckpointRequest(job) {
  return buildBatch([job], job.request.state_family).request;
}

function buildBatch(jobs, lane) {
  const first = jobs[0];
  const general = lane === GENERAL_STATE_JUDGMENT_LANE;
  const language = first.language;
  const zone = first.snapshot[STATE_ANALYSIS_TIME_ZONE];
  const pools = { source: new Map(), memory: new Map(), candidate: new Map(), value: new Map() };
  const rows = [];
  const scopes = [];
  const materialSources = jobs.map(job => job.material).filter(Boolean);
  const material = jobs.map((job, index) => statePersonMaterial(job, 't' + (index + 1)));
  const personModel = createPersonModelCodec({ repository: first.repository, agentId: first.request.agent_id,
    groups: material.map(item => item.group), language });
  const sharedPeople = general && mergePersonModelTables(material.map(({ group }) => personModel.forGroup(group.id))).people;
  const sharedRelationships = new Set(personModel.relationships.map(row => JSON.stringify(row)));
  function reference(pool, prefix, id, value) {
    const key = JSON.stringify([id, value]);
    if (!pool.has(key)) pool.set(key, { id: prefix+(pool.size+1), ...value });
    return pool.get(key).id;
  }

  for (const [index, job] of jobs.entries()) {
    const { request, snapshot, context } = job;
    const taskId = 't'+(index+1);
    const codec = personModel.forGroup(taskId);
    const personMaterial = material[index];
    const encode = id => id && codec.encodeEntity(id);
    const encodedPeople = value => Object.fromEntries(Object.entries(value).filter(([, id]) => id).map(([key, id]) => [key, encode(id)]));
    const personRow = (row, value) => {
      const { text, subject, actors, counterpart, preferenceScope } = personMaterial.material.get(row);
      const { subjectKey, storedSubjectKey, actorRoles, roles, targetSpec, preferenceClaim, ...rest } = value;
      const target = targetSpec && { ...targetSpec };
      if (target && counterpart) {
        delete target.counterpartEntityId;
        delete target.counterpartKey;
        delete target.counterpartLabel;
        target.counterpart = encode(counterpart);
      }
      return { ...rest, ...Object.fromEntries(Object.entries(text).map(([key, value]) => [key, codec.encodeText(value)])),
        ...(preferenceClaim && { preferenceClaim: { ...preferenceClaim, scope: { kind: preferenceClaim.scope.kind,
          label: codec.encodeText(preferenceScope.label), context: codec.encodeText(preferenceScope.context) } } }),
        ...(subject ? { subject: encode(subject) } : subjectKey ? { subjectKey } : {}),
        ...(target && { targetSpec: target }),
        ...((actorRoles || roles) && { actorRoles: (actorRoles || roles).map((item, i) => actors[i]
          ? { role: item.role, person: encode(actors[i]) } : item) }) };
    };
    const sourceIds = new Map(snapshot.sourceRecords.map(({ id, speakerIdentity, spaceKind, ...source }) => {
      const speaker = encode(personMaterial.sources.get(id));
      return [id, reference(pools.source, 's', id, localTimes(speaker ? { ...source, speaker } : source, zone))];
    }));
    const sourceToReal = new Map([...sourceIds].map(([real, short]) => [short, real]));
    const memoryToReal = new Map();
    const currentMemories = new Map();
    const comparisons = new Map();
    function encodeMemory(memory, into) {
      const { id, content, sourceIds: sourceList, storedSubjectKey, storedSubjectRole,
        storedEvidenceMode, contextBasis, contextId, evidenceGroupId, episodeIds, ...rest } = memory;
      const sameText = !personMaterial.material.get(memory).text.content?.personSpans.length && sourceList?.find(source => snapshot.sourceRecords.find(row => row.id === source)?.content === content);
      const { content: wireContent, ...wording } = personRow(memory, localTimes(rest, zone));
      const value = { ...wording, sourceIds: (sourceList || []).map(id => sourceIds.get(id)).filter(Boolean),
        ...(sameText ? { contentSourceId: sourceIds.get(sameText) } : { content: wireContent }) };
      const short = reference(pools.memory, 'm', id, value);
      memoryToReal.set(short, id);
      into.set(short, memory);
      return short;
    }
    const memoryIds = snapshot.memories.map(memory => encodeMemory(memory, currentMemories));
    const comparisonMemoryIds = (snapshot.comparisonMemories || []).map(memory => encodeMemory(memory, comparisons));
    const candidates = new Map();
    const valueToReal = new Map();
    function stateView(state) {
      if (!state) return null;
      const { id, canonicalKey, sourceIds: ids, ...data } = state;
      return { ...personRow(state, localTimes(data, zone)), sourceIds: ids.map(id => sourceIds.get(id)).filter(Boolean) };
    }
    for (const candidate of context.candidates) {
      const anchor = stateView(candidate.anchor);
      const current = stateView(candidate.current);
      const entries = current && personMaterial.identityValues.get(candidate.current.id);
      if (entries) {
        current.values = entries.map(({ value, scope }, i) => {
          const wire = { value: codec.encodeText(value), scope: codec.encodeText(scope) };
          const id = reference(pools.value, 'v', candidate.current.id+':'+i, wire);
          valueToReal.set(id, { memoryId: candidate.current.id, index: i });
          return { id, ...wire };
        });
      }
      // Target annotations guide anchor matching independently of the stored state version.
      const { targetSpec, preferenceClaim, ...anchorState } = anchor;
      const sameVersion = candidate.current?.id === candidate.anchor.id && isDeepStrictEqual(anchorState, current);
      const short = reference(pools.candidate, 'c', candidate.anchor.id, sameVersion ? { anchor } : { anchor, current });
      candidates.set(short, candidate);
    }
    const earlier = new Map();
    const earlierMemories = new Map();
    for (let i = 0; i < index; i++) {
      if (!isStateJudgmentPredecessor(job, jobs[i])) continue;
      earlier.set('t'+(i+1), jobs[i].request.id);
      if (request.state_family === 'preference') {
        for (const [short, memory] of scopes[i].currentMemories) earlierMemories.set(short, memory.id);
      }
    }
    const { canonicalKey, ...rawTarget } = snapshot.target;
    const target = { ...rawTarget, ...encodedPeople(personMaterial.targetPeople) };
    for (const prefix of ['counterpart', 'object', 'trigger']) if (target[prefix]) {
      delete target[prefix + 'EntityId'];
      delete target[prefix + 'Key'];
      delete target[prefix + 'Label'];
    }
    if (target.holder) { delete target.subjectKey; delete target.holderEntityId; }
    const draft = context.draft && personRow(context.draft, {});
    const personTable = general ? {
      personIds: Object.keys(codec.people),
      people: Object.fromEntries(Object.entries(codec.people).filter(([id, fields]) =>
        !isDeepStrictEqual(fields, sharedPeople[id]))),
      relationships: codec.relationships.filter(row => !sharedRelationships.has(JSON.stringify(row))),
    } : personModelTable(codec);
    rows.push({ taskId, ...(general && { family: request.state_family }),
      target, representationLayer: stateJudgmentLayer(request), evidenceMode: request.evidence_mode,
      memoryIds, sourceIds: [...sourceToReal.keys()], comparisonMemoryIds, candidateIds: [...candidates.keys()],
      earlierTaskIds: [...earlier.keys()],
      ...(request.metadata.eventGoalEvidence && { eventRelation: request.metadata.eventGoalEvidence.relation }),
      ...(draft && { stateDescription: { title: draft.title, content: draft.content } }),
      ...personTable });
    scopes.push({ taskId, sourceToReal, memoryToReal, earlierMemories, currentMemories, comparisons, candidates, earlier, valueToReal, codec, targetPeople: personMaterial.targetPeople });
  }
  const request = {
    schemaName: STATE_JUDGMENT_SCHEMA_NAME, schema: stateJudgmentSchema(lane), stateFamily: lane,
    modelSchema: stateJudgmentSchema(lane, language),
    stateAnalysisTasks: jobs.map((job, index) => ({ taskId: rows[index].taskId, stateAnalysisRequestId: job.request.id,
      ...(general && { family: job.request.state_family }) })),
    systemPrompt: stateJudgmentPrompt(lane, language), promptLanguage: language,
    input: JSON.stringify({ world: first.snapshot.world,
      ...(general && { people: sharedPeople, relationships: personModel.relationships }), sourceRecords: [...pools.source.values()],
      memories: [...pools.memory.values()], candidates: [...pools.candidate.values()], tasks: rows }),
    ...(materialSources.length && { sourceMaterial: mergeEventSourceMaterials(materialSources) }),
  };
  return { request, scopes, estimatedOutputTokens: 8_192 };
}

function usagePortion(receipt, index) {
  return Object.fromEntries(currencyFields.filter(key => receipt?.[key] !== undefined).map(key => [
    key, index > 0 && ['usage', 'costAmount'].includes(key) ? null : receipt[key],
  ]));
}

export function createStateJudgmentBatch({ generator, requestIds, agentId, usageLedgerPath, concurrency = 4, ...budgetOptions }) {
  const runInBatchScope = AsyncLocalStorage.snapshot();
  const budget = modelRequestTokenBudget(generator, budgetOptions);
  const maximumConcurrent = Number.isSafeInteger(concurrency) && concurrency > 0 ? concurrency : 4;
  const waiting = new Set(requestIds);
  const ready = new Map();
  const blockers = new Map();
  let lanes = [];
  let started = false;

  // First-pass attempts always settle, including those waiting for a retry.
  // The same ordered lanes are then used for recovery under the group lease.
  async function settle(job, { response, error } = {}) {
    if (job.settled) return;
    job.settled = true;
    const lane = job.isolationLane;
    const predecessorId = blockers.get(lane);
    if (predecessorId) job.resolve({ predecessorId, staged: response?.result ? response : null });
    else if (error) job.reject(error);
    else job.resolve(response);
    const outcome = await job.finished;
    if (!predecessorId && outcome && (!outcome.request || outcome.request.status === 'pending')) {
      blockers.set(lane, job.request.id);
    }
  }

  const byLane = (items, callback) => Promise.all([...Map.groupBy(items, job => job.isolationLane).values()]
    .map(async lane => { for (const job of lane) await callback(job); }));

  async function account(receipt, jobs) {
    if (!usageLedgerPath || !receipt?.model || !receipt?.usage) return null;
    try {
      await appendUsageEvent(usageLedgerPath, { agentId, model: receipt.model,
        provider: receipt.metadata?.provider || '', source: 'memory-evaluation', feature: 'memory-state-first-stage',
        requestId: receipt.requestId || '', usage: receipt.usage,
        metadata: { ...receipt.metadata, stateAnalysisRequestIds: jobs.map(job => job.request.id),
          durationMs: Number(receipt.durationMs || 0) } });
      return null;
    } catch (error) { return '费用流水写入失败：'+error.message; }
  }

  function send(jobs, preceded) {
    return runModelRequestBatches(jobs, { budget,
      prepare: items => ({ ...buildStateJudgmentBatch(items), estimatedOutputTokens: budget.maximumReservedOutputTokens }),
      async refresh(items, dispatched) {
        const valid = new Set(), deferred = new Set();
        const laneStates = new Map();
        await byLane(items, async job => {
          const lane = job.isolationLane;
          const state = laneStates.get(lane);
          if (blockers.has(lane)) return settle(job);
          if (state === 'paused') { deferred.add(job); return; }
          try {
            if (job.refreshError) throw job.refreshError;
            if (dispatched || preceded.has(job) || state === 'replayed') {
              const fresh = await job.refresh();
              if (fresh.problem) throw Object.assign(new Error(fresh.problem), { code: 'STATE_ANALYSIS_INPUT_CHANGED' });
              Object.assign(job, fresh);
            }
            if (!job.checkpoint.generation) {
              job.execution.assertCurrent();
              laneStates.set(lane, 'unsent');
              valid.add(job);
            } else if (state === 'unsent') {
              // Recheck this checkpoint after the unsent predecessor settles.
              laneStates.set(lane, 'paused');
              deferred.add(job);
            } else {
              if (!job.checkpoint.generation.metadata?.nameAddressReviewPending) {
                job.execution.finishAnalysis();
              }
              await settle(job, { response: { generation: job.checkpoint.generation, job } });
              laneStates.set(lane, 'replayed');
            }
          } catch (error) {
            if (state === 'unsent') {
              job.refreshError = error;
              laneStates.set(lane, 'paused');
              deferred.add(job);
            } else await settle(job, { error });
          }
        });
        return { items: items.filter(job => valid.has(job)), deferred: items.filter(job => deferred.has(job)) };
      },
      send: dispatch,
      async onFailure(items, failure) {
        const error = typeof failure === 'string' ? stateAnalysisBudgetError(failure) : failure;
        const portions = new Map(items.map((job, index) => [job, usagePortion(error, index)]));
        await byLane(items, job => settle(job, { error: Object.assign(new Error(error.message, { cause: error }),
          error, portions.get(job)) }));
      },
    });
  }

  async function dispatch({ items, request, scopes, inputTokens }, depth, { reason, budgetSplit }) {
    const batchMetadata = {
      lane: request.stateFamily, taskCount: items.length, estimatedInputTokens: inputTokens,
      dispatchReason: reason, retryDepth: depth, ...(budgetSplit && { splitReason: 'request-budget' }),
      tasks: items.map((job, index) => {
        const lastFailure = job.request.metadata.lastFailure;
        return { ...request.stateAnalysisTasks[index], family: job.request.state_family,
          sourceCount: job.snapshot.sourceRecords.length, comparisonCount: scopes[index].candidates.size,
          ...(lastFailure?.details && { attemptsBeforeDispatch: lastFailure.attempt,
            previousFailure: lastFailure.details.retryReason || lastFailure.details.errorCode || lastFailure.details.stage }) };
      }),
    };
    const metadata = (receipt, details) => ({ ...receipt.metadata, stateJudgmentBatch: { ...batchMetadata, ...details } });
    const declarations = request.stateFamily === GENERAL_STATE_JUDGMENT_LANE
      ? request.stateAnalysisTasks : scopes.map(scope => scope.taskId);
    let receipt, inspection;
    try {
      generator.assertRequestBudget?.(request);
      receipt = await generator(request);
      inspection = inspectStateJudgmentResults(request.stateFamily, receipt?.output, declarations);
    } catch (error) {
      if (error.code === 'MAX_TOKENS') {
        receipt = truncatedModelReceipt(request, error);
        if (!receipt) {
          error.retryReason ??= 'output-truncated';
          error.metadata = metadata(error, { failureReason: 'output-truncated', outputTruncated: true });
          const warning = await account(error, items);
          if (warning) error.metadata.usageWarnings = [warning];
          return { committed: 0, remaining: items, reason: 'output-truncated', error };
        }
        inspection = inspectStateJudgmentResults(request.stateFamily, receipt.output, declarations);
      } else if (error.code === 'MEMORY_TASK_SCHEMA_INVALID' && error.retryReason === STATE_JUDGMENT_CONTAINER_FAILURE) {
        receipt = error;
        inspection = inspectStateJudgmentResults(request.stateFamily, null, declarations);
      } else {
        error.metadata = metadata(error, { failureReason: error.code || 'provider-error' });
        const warning = await account(error, items);
        if (warning) error.metadata.usageWarnings = [warning];
        throw error;
      }
    }

    const { results, malformedContainer, ...taskIds } = inspection;
    if (malformedContainer) {
      const truncated = receipt?.metadata?.outputTruncated;
      const retryReason = truncated ? 'output-truncated' : STATE_JUDGMENT_CONTAINER_FAILURE;
      const error = Object.assign(new Error('State judgment requires an object with a results array.',
        { cause: receipt instanceof Error ? receipt : undefined }), usagePortion(receipt, 0), {
        code: truncated ? 'MAX_TOKENS' : 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT', retryReason,
        diagnostics: receipt?.diagnostics,
        metadata: metadata(receipt || {}, { ...taskIds, malformedContainer, failureReason: retryReason }),
      });
      const warning = await account(error, items);
      if (warning) error.metadata.usageWarnings = [warning];
      return { committed: 0, remaining: items, reason: retryReason, error };
    }

    const lanes = [...Map.groupBy(items.keys(), index => items[index].isolationLane).values()];
    const remaining = new Map();
    const retryReasons = {};
    for (const [key, reason] of [['missingTaskIds', 'missing-task-id'], ['invalidTaskIds', 'invalid-task-result'],
      ['duplicateTaskIds', 'duplicate-task-id']]) {
      for (const taskId of taskIds[key]) retryReasons[taskId] = reason;
    }
    for (const lane of lanes) {
      let deferred = false;
      for (const index of lane) {
        const taskId = scopes[index].taskId;
        // On truncation, retry the missing task before applying its successors.
        deferred ||= receipt.metadata?.outputTruncated && !results.has(taskId);
        if (deferred) {
          remaining.set(items[index], taskId);
          retryReasons[taskId] ??= 'truncated-predecessor';
        }
      }
    }
    const physicalMetadata = metadata(receipt, { ...taskIds, retryReasons,
      deferredTaskIds: [...remaining.values()],
      ...(receipt.metadata?.outputTruncated && { outputTruncated: true }),
    });
    const warning = await account({ ...receipt, metadata: physicalMetadata }, items);
    const outcomes = await finalizeBatchJudgments({
      items, scopes, results, remaining, retryReasons, receipt, warning, usagePortion,
      agentId, language: request.promptLanguage, generator, usageLedgerPath,
    });
    await Promise.all(lanes.map(async lane => {
      for (const index of lane) {
        const job = items[index];
        if (remaining.has(job)) break;
        await settle(job, outcomes.get(job));
      }
    }));
    const unresolved = items.filter(job => remaining.has(job));
    return {
      committed: items.length - unresolved.length,
      remaining: unresolved,
      reason: 'output-truncated',
      error: Object.assign(new Error('State judgment output was truncated.'), usagePortion(receipt, 0), {
        code: 'MAX_TOKENS', retryReason: 'output-truncated', requestId: receipt.requestId,
        ...(receipt.diagnostics && { diagnostics: receipt.diagnostics }),
      }),
    };
  }

  async function consumeGroup(group, preceded) {
    try { await send(group, preceded); }
    catch (error) { await byLane(group, job => settle(job, { error })); }
  }

  async function drain(take) {
    const active = new Set();
    let failure;
    while (!failure) {
      while (active.size < maximumConcurrent) {
        const start = take();
        if (!start) break;
        const run = Promise.resolve().then(start).catch(error => { failure ??= { error }; })
          .finally(() => active.delete(run));
        active.add(run);
      }
      if (!active.size) return;
      await Promise.race(active);
    }
    await Promise.all(active);
    throw failure.error;
  }

  async function runReadyJobs(jobs) {
    jobs.sort(compareStateJudgmentJobs);
    for (const [index, job] of jobs.entries()) {
      job.order = index;
      job.isolationLane = stateJudgmentIsolationKey(job);
    }
    lanes = [...Map.groupBy(jobs, job => job.isolationLane).values()];
    let available = [];
    function queueGroup(lane, start = 0) {
      if (start === lane.length) return;
      const head = lane[start];
      if (blockers.has(head.isolationLane)) {
        available.push({ lane, end: lane.length, local: () => byLane(lane.slice(start), job => settle(job)) });
        return;
      }
      try {
        if (head.local) {
          available.push({ lane, end: start + 1, local: () => settle(head,
            { response: { job: head }, error: head.error }) });
          return;
        }
        const key = stateJudgmentBatchKey(head);
        const replay = Boolean(head.checkpoint.generation);
        let end = start + 1;
        while (!replay && end < lane.length && !lane[end].local && !lane[end].checkpoint.generation
          && stateJudgmentBatchKey(lane[end]) === key) end++;
        available.push({ lane, start, end, key, replay, jobs: lane.slice(start, end) });
      } catch (error) {
        available.push({ lane, end: lane.length, local: () => byLane(lane.slice(start), job => settle(job, { error })) });
      }
    }

    for (const lane of lanes) queueGroup(lane);
    await drain(() => {
      const first = available[0];
      if (!first) return;
      const selected = new Set(first.local || first.replay ? [first]
        : available.filter(group => !group.local && !group.replay && group.key === first.key));
      available = available.filter(group => !selected.has(group));
      const groups = [...selected];
      const preceded = new Set(groups.filter(group => group.start > 0).flatMap(group => group.jobs));
      const batchJobs = first.local ? null : groups.flatMap(group => group.jobs).sort((a, b) => a.order - b.order);
      return () => (first.local ? first.local() : consumeGroup(batchJobs, preceded)).finally(() => {
        for (const { lane, end } of groups) queueGroup(lane, end);
      });
    });
  }

  function run() {
    if (started || waiting.size) return;
    started = true;
    const jobs = requestIds.map(id => ready.get(id)).filter(Boolean);
    void runInBatchScope(() => runReadyJobs(jobs)).catch(error => jobs.forEach(job => job.reject(error)));
  }
  return {
    orderedRequestLanes: () => lanes.map(lane => lane.map(job => job.request.id)),
    recoverLanes(ordered, resume) {
      const iterator = ordered.values();
      return drain(() => {
        const { done, value } = iterator.next();
        return done ? null : () => resume(value);
      });
    },
    submit(job) {
      return new Promise((resolve, reject) => {
        ready.set(job.request.id, { ...job, resolve, reject });
        waiting.delete(job.request.id);
        run();
      });
    },
    complete(requestId) {
      waiting.delete(requestId);
      run();
    },
  };
}
