import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { runModelRequestBatches, modelRequestTokenBudget, mergeEventSourceMaterials,
  memoryWorldsCompatible, timestampInTimeZone, personModelTextInstruction,
  createPersonModelCodec, mergePersonModelTables, personModelTable, boundActorEntity, memoryPersonText, personEntity,
  storedPersonText } from '@suzu-memory/core';
import { detectExtractionLanguage, extractionContextLanguage, extractionOutputLanguage } from '@suzu-memory/extraction';
import { appendUsageEvent } from '@suzu-memory/usage-ledger';
import { GENERAL_STATE_JUDGMENT_LANE, STATE_JUDGMENT_SCHEMA_NAME, isGeneralStateJudgmentFamily,
  stateJudgmentSchema, inspectStateJudgmentResults } from './state-judgment-contract.mjs';
import { previousIdentityValues } from './state-judgment-storage.mjs';
import { analysisEvidenceOutputLanguage, STATE_ANALYSIS_TIME_ZONE } from './source-material.mjs';
import { stateTargetsCompatible } from './state-memory-candidates.mjs';
import { stateJudgmentLayer } from './state-family-policy.mjs';
import { stateAnalysisBudgetError } from './request-budget.mjs';

const resource = name => readFileSync(new URL('../resources/'+name, import.meta.url), 'utf8').trim();
const common = resource('state-judgment-system-prompt.md');
const guidance = JSON.parse(resource('state-judgment-family-guidance.json'));
const englishCommon = resource('state-judgment-system-prompt.en.md');
const englishGuidance = JSON.parse(resource('state-judgment-family-guidance.en.json'));
const generalGuidance = resource('state-judgment-general-guidance.md');
const englishGeneralGuidance = resource('state-judgment-general-guidance.en.md');
const times = ['occurredAt', 'knownAt', 'recordedAt', 'eventStart', 'eventEnd', 'validFrom', 'validTo'];
const currencyFields = ['requestId', 'model', 'metadata', 'usage', 'durationMs', 'costAmount', 'costCurrency'];
const known = job => job.snapshot.memories.map(memory => memory.knownAt).filter(Boolean).sort().at(-1) || job.request.created_at;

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
  return JSON.stringify([request.batch_id, stateJudgmentLane(request.state_family),
    snapshot.world, job.language, snapshot[STATE_ANALYSIS_TIME_ZONE]]);
}

function stateJudgmentIsolationKey({ request, snapshot }) {
  const world = memoryWorldsCompatible(snapshot.world, { reality: 'real', worldFrame: 'physical' }, { allowRealSpaces: true })
    ? 'real' : snapshot.world;
  return JSON.stringify([request.state_family, request.subject_role, request.subject_key, world]);
}

export function isStateJudgmentPredecessor(job, previous) {
  const current = job.request;
  const prior = previous.request;
  return stateJudgmentBatchKey(job) === stateJudgmentBatchKey(previous)
    && stateJudgmentIsolationKey(job) === stateJudgmentIsolationKey(previous)
    && stateJudgmentLayer(current) === stateJudgmentLayer(prior)
    && known(previous) <= known(job) && stateTargetsCompatible(current, prior.targetSpec);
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
    const sourceIds = new Map(snapshot.sourceRecords.map(({ id, speakerIdentity, ...source }) => {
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
    const earlier = new Map(jobs.slice(0,index).flatMap((other, i) =>
      isStateJudgmentPredecessor(job, other) ? [['t'+(i+1), other.request.id]] : []));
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
    scopes.push({ taskId, sourceToReal, memoryToReal, currentMemories, comparisons, candidates, earlier, valueToReal, codec, targetPeople: personMaterial.targetPeople });
  }
  const request = {
    schemaName: STATE_JUDGMENT_SCHEMA_NAME, schema: stateJudgmentSchema(lane), stateFamily: lane, allowPartialOutput: true,
    ...(language === 'en' && { modelSchema: stateJudgmentSchema(lane, language) }),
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
  const budget = modelRequestTokenBudget(generator, budgetOptions);
  const maximumConcurrent = Number.isSafeInteger(concurrency) && concurrency > 0 ? concurrency : 4;
  const waiting = new Set(requestIds);
  const ready = new Map();
  let started = false;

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
        const valid = [], deferred = [];
        const laneStates = new Map();
        for (const job of items) {
          const lane = stateJudgmentIsolationKey(job);
          const state = laneStates.get(lane);
          if (state === 'paused') {
            deferred.push(job);
            continue;
          }
          try {
            if (dispatched || preceded.has(job) || state === 'replayed') {
              const fresh = await job.refresh();
              if (fresh.problem) throw Object.assign(new Error(fresh.problem), { code: 'STATE_ANALYSIS_INPUT_CHANGED' });
              Object.assign(job, fresh);
            }
            if (!job.checkpoint.generation) {
              job.execution.assertCurrent();
              laneStates.set(lane, 'pending');
              valid.push(job);
            } else if (state === 'pending') {
              // Recheck this checkpoint after the unsent predecessor settles.
              laneStates.set(lane, 'paused');
              deferred.push(job);
            } else {
              job.execution.finishAnalysis();
              job.resolve({ generation: job.checkpoint.generation, job });
              await job.finished;
              laneStates.set(lane, 'replayed');
            }
          } catch (error) { job.reject(error); }
        }
        return { items: valid, deferred };
      },
      send: dispatch,
      async onFailure(items, failure) {
        const error = typeof failure === 'string' ? stateAnalysisBudgetError(failure) : failure;
        items.forEach((job, index) => job.reject(Object.assign(new Error(error.message, { cause: error }),
          error, usagePortion(error, index))));
        await Promise.all(items.map(job => job.finished));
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
    let receipt;
    try {
      generator.assertRequestBudget?.(request);
      receipt = await generator(request);
    } catch (error) {
      error.metadata = metadata(error, { failureReason: error.code || 'provider-error' });
      await account(error, items);
      throw error;
    }

    const declarations = request.stateFamily === GENERAL_STATE_JUDGMENT_LANE
      ? request.stateAnalysisTasks : scopes.map(scope => scope.taskId);
    const { results, ...taskIds } = inspectStateJudgmentResults(request.stateFamily, receipt.output, declarations);
    const lanes = [...Map.groupBy(items.keys(), index => stateJudgmentIsolationKey(items[index])).values()];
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
    const live = new Set();
    for (const [index, job] of items.entries()) {
      if (!remaining.has(job)) {
        try {
          if (!scopes[index].codec.isCurrent()) throw Object.assign(new Error('Person evidence changed during state judgment.'),
            { code: 'STATE_ANALYSIS_INPUT_CHANGED' });
          job.execution.finishAnalysis();
          live.add(job);
        }
        catch (error) { job.reject(error); }
      }
    }
    await Promise.all(lanes.map(async lane => {
      for (const index of lane) {
        const job = items[index];
        if (remaining.has(job)) break;
        if (live.has(job)) {
          const scope = scopes[index];
          const result = results.get(scope.taskId);
          const info = usagePortion(receipt, index);
          info.metadata = { ...info.metadata, ...(warning ? { usageWarnings: [warning] } : {}) };
          if (result) job.resolve({ result, scope, generation: info, job });
          else job.reject(Object.assign(new Error('State judgment requires one valid result for '+scope.taskId+'.'),
            { code: 'STATE_JUDGMENT_RESULT_INVALID', retryReason: retryReasons[scope.taskId], ...info }));
        }
        // A later task in this lane may refer to a version committed by this one.
        await job.finished;
      }
    }));
    return { remaining: items.filter(job => remaining.has(job)),
      reason: 'output-truncated',
      error: Object.assign(new Error('State judgment output was truncated.'), {
        code: 'MAX_TOKENS', retryReason: 'output-truncated', requestId: receipt.requestId,
      }) };
  }

  async function consumeGroup(group, preceded) {
    try { await send(group, preceded); }
    catch (error) {
      group.forEach(job => job.reject(error));
    }
    await Promise.all(group.map(job => job.finished));
  }

  async function runReadyJobs(jobs) {
    jobs.sort((a, b) => known(a).localeCompare(known(b)));
    let available = [];
    function queueGroup(lane, start = 0) {
      if (start === lane.length) return;
      try {
        const head = lane[start];
        const key = stateJudgmentBatchKey(head);
        const replay = Boolean(head.checkpoint.generation);
        let end = start + 1;
        while (!replay && end < lane.length && !lane[end].checkpoint.generation
          && stateJudgmentBatchKey(lane[end]) === key) end++;
        available.push({ lane, start, end, key, replay, jobs: lane.slice(start, end) });
      } catch (error) {
        lane.slice(start).forEach(job => job.reject(error));
      }
    }

    for (const lane of Map.groupBy(jobs, stateJudgmentIsolationKey).values()) queueGroup(lane);
    const active = new Set();
    while (available.length || active.size) {
      while (available.length && active.size < maximumConcurrent) {
        const first = available[0];
        const selected = new Set(first.replay ? [first] : available.filter(group => !group.replay && group.key === first.key));
        available = available.filter(group => !selected.has(group));
        const groups = [...selected];
        const preceded = new Set(groups.filter(group => group.start > 0).flatMap(group => group.jobs));
        const run = consumeGroup(groups.flatMap(group => group.jobs), preceded).finally(() => {
          for (const { lane, end } of groups) queueGroup(lane, end);
          active.delete(run);
        });
        active.add(run);
      }
      if (active.size) await Promise.race(active);
    }
  }

  function run() {
    if (started || waiting.size) return;
    started = true;
    const jobs = requestIds.map(id => ready.get(id)).filter(Boolean);
    void runReadyJobs(jobs).catch(error => jobs.forEach(job => job.reject(error)));
  }
  return {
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
