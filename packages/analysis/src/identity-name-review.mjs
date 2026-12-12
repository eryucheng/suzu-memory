import {
  boundActorEntity,
  createPersonModelCodec,
  mergeEventSourceMaterials,
  mergePersonModelTables,
  personEntity,
  personTextEntityIds,
  storedPersonText,
} from '@suzu-memory/core';
import {
  NAME_ADDRESS_REVIEW_SCHEMA_NAME,
  NAME_ADDRESS_REVIEW_STAGES,
  NAME_ADDRESS_REVIEW_DECISIONS,
  NAME_ADDRESS_REVIEW_SCHEMA,
  nameAddressReviewSchema,
  nameAddressReviewPrompt,
  parseNameAddressReview,
  invalidNameAddressReview,
  detectIdentityValueReviewClues,
  createSourceMessageTable,
  runNameAddressBatchReview,
} from '@suzu-memory/extraction';
import { appendUsageEvent } from '@suzu-memory/usage-ledger';
import { comparable, ongoingSetting } from './state-judgment-binding.mjs';
import { bindStateJudgment } from './state-judgment-engine.mjs';

export {
  NAME_ADDRESS_REVIEW_SCHEMA_NAME,
  NAME_ADDRESS_REVIEW_STAGES,
  NAME_ADDRESS_REVIEW_DECISIONS,
  NAME_ADDRESS_REVIEW_SCHEMA,
  nameAddressReviewSchema,
  nameAddressReviewPrompt,
  parseNameAddressReview,
  detectIdentityValueReviewClues,
};

const clean = value => String(value ?? '').trim();
const personReference = /(?<![\p{Script=Latin}\p{N}_])P[1-9]\d*(?![\p{Script=Latin}\p{N}_])/gu;

function isReportableIdentityNameRow(row) {
  if (row.verdict !== 'assertion' || !row.direct || !comparable.has(row.targetMatch)) return false;
  if (['unknown', 'restricted', 'credential'].includes(row.sensitivity)) return false;
  return ['current', 'timeless'].includes(row.time)
    || ongoingSetting('identity', row)
    || (row.time === 'past' && row.change === 'update');
}

function isReportableCounterpartNameRow(row) {
  if (row.verdict !== 'assertion' || !row.direct || !comparable.has(row.targetMatch)) return false;
  if (row.relationType !== 'naming' || row.namingType !== 'counterpart_name') return false;
  if (['counterpart_to_holder', 'unknown'].includes(row.direction)) return false;
  if (row.stance !== 'affirm') return false;
  return ['current', 'timeless'].includes(row.time)
    || ongoingSetting('relationship', row)
    || (row.time === 'past' && row.change === 'update');
}

function collectEntryCandidates(entryIndex, job, judgment) {
  const { request, snapshot } = job;
  if (request.state_family === 'relationship') {
    const sourceById = new Map((snapshot.sourceRecords || []).map(source => [source.id, source]));
    const candidates = [];
    for (const [rowIndex, row] of (judgment.observations || []).entries()) {
      if (!isReportableCounterpartNameRow(row)) continue;
      const value = clean(row.value);
      if (!value) continue;
      const sourceIds = row.sourceIds || [];
      const citedSources = sourceIds.map(id => sourceById.get(id)).filter(Boolean);
      const clues = detectIdentityValueReviewClues(value, citedSources);
      if (!clues.length) continue;
      candidates.push({
        entryIndex,
        kind: 'single',
        rowIndex,
        identityField: 'counterpart_name',
        value,
        scope: row.scope || '',
        scopePersonSpans: row.scopePersonSpans,
        sourceIds,
        citedSources,
        basis: row.basis,
        clues,
        counterpartEntityId: row.counterpartEntityId || snapshot.target?.counterpartEntityId || '',
      });
    }
    return candidates;
  }
  if (request.state_family !== 'identity' || !['name', 'alias'].includes(snapshot.target?.identityField)) return [];
  const sourceById = new Map((snapshot.sourceRecords || []).map(source => [source.id, source]));
  const multiItem = snapshot.target.fieldCardinality === 'multi_item';
  const candidates = [];
  for (const [rowIndex, row] of (judgment.observations || []).entries()) {
    if (!isReportableIdentityNameRow(row)) continue;
    if (multiItem) {
      for (const [valueIndex, item] of (row.values || []).entries()) {
        if (item.stance !== 'affirm' || !['add', 'replace', 'keep'].includes(item.change)) continue;
        const value = clean(item.value);
        if (!value) continue;
        const sourceIds = item.sourceIds?.length ? item.sourceIds : row.sourceIds || [];
        const citedSources = sourceIds.map(id => sourceById.get(id)).filter(Boolean);
        const clues = detectIdentityValueReviewClues(value, citedSources);
        if (!clues.length) continue;
        candidates.push({
          entryIndex,
          kind: 'multi',
          rowIndex,
          valueIndex,
          identityField: snapshot.target.identityField,
          value,
          scope: item.scope || '',
          scopePersonSpans: item.scopePersonSpans,
          sourceIds,
          citedSources,
          basis: row.basis,
          clues,
        });
      }
    } else if (row.stance === 'affirm') {
      const value = clean(row.value);
      if (!value) continue;
      const sourceIds = row.sourceIds || [];
      const citedSources = sourceIds.map(id => sourceById.get(id)).filter(Boolean);
      const clues = detectIdentityValueReviewClues(value, citedSources);
      if (!clues.length) continue;
      candidates.push({
        entryIndex,
        kind: 'single',
        rowIndex,
        identityField: snapshot.target.identityField,
        value,
        scope: row.scope || '',
        scopePersonSpans: row.scopePersonSpans,
        sourceIds,
        citedSources,
        basis: row.basis,
        clues,
      });
    }
  }
  return candidates;
}

export function hasNameAddressReviewCandidates(job, judgment) {
  return collectEntryCandidates(0, job, judgment).length > 0;
}

function collectCleanPredecessorValues(job, judgment) {
  const { request, snapshot } = job;
  if (request.state_family === 'relationship') {
    const sourceById = new Map((snapshot.sourceRecords || []).map(source => [source.id, source]));
    const values = [];
    for (const row of judgment.observations || []) {
      if (!isReportableCounterpartNameRow(row)) continue;
      const value = clean(row.value);
      if (!value) continue;
      const sourceIds = row.sourceIds || [];
      const citedSources = sourceIds.map(id => sourceById.get(id)).filter(Boolean);
      if (!detectIdentityValueReviewClues(value, citedSources).length) values.push(value);
    }
    return values;
  }
  if (request.state_family !== 'identity' || !['name', 'alias'].includes(snapshot.target?.identityField)) return [];
  const sourceById = new Map((snapshot.sourceRecords || []).map(source => [source.id, source]));
  const multiItem = snapshot.target.fieldCardinality === 'multi_item';
  const values = [];
  for (const row of judgment.observations || []) {
    if (!isReportableIdentityNameRow(row)) continue;
    if (multiItem) {
      for (const item of row.values || []) {
        if (item.stance !== 'affirm' || !['add', 'replace', 'keep'].includes(item.change)) continue;
        const value = clean(item.value);
        if (!value) continue;
        const sourceIds = item.sourceIds?.length ? item.sourceIds : row.sourceIds || [];
        const citedSources = sourceIds.map(id => sourceById.get(id)).filter(Boolean);
        if (!detectIdentityValueReviewClues(value, citedSources).length) values.push(value);
      }
    } else if (row.stance === 'affirm') {
      const value = clean(row.value);
      if (!value) continue;
      const sourceIds = row.sourceIds || [];
      const citedSources = sourceIds.map(id => sourceById.get(id)).filter(Boolean);
      if (!detectIdentityValueReviewClues(value, citedSources).length) values.push(value);
    }
  }
  return values;
}

function decodeScope(reviewCodec, rawScope, citedSources, basis) {
  const wire = clean(rawScope);
  if (!wire) return { text: '', personSpans: [] };
  let literals;
  const markPerson = (reference, index, text) => {
    if (text[index - 1] === '⟦' || text[index - 1] === '\\' || text[index + reference.length] === '⟧'
      || !Object.hasOwn(reviewCodec.people, reference)) return reference;
    literals ??= new Set(citedSources.flatMap(source => source.content?.match(personReference) || []));
    return literals.has(reference) ? reference : `⟦${reference}⟧`;
  };
  const prepared = basis !== 'quotation' ? wire.replace(personReference, markPerson) : wire;
  return reviewCodec.decodeText(prepared);
}

function applyScope(target, decodedScope) {
  target.scope = decodedScope.text;
  if (decodedScope.personSpans.length) target.scopePersonSpans = decodedScope.personSpans;
  else delete target.scopePersonSpans;
}

export async function reviewStateIdentityBatch({
  entries = [],
  repository,
  agentId,
  language = 'zh',
  generator,
  usageLedgerPath = '',
}) {
  const candidates = [];
  for (const [entryIndex, entry] of entries.entries()) {
    candidates.push(...collectEntryCandidates(entryIndex, entry.job, entry.judgment));
  }
  if (!candidates.length) {
    return {
      reviewed: false,
      results: entries.map(entry => ({ judgment: entry.judgment, error: null })),
      receipts: [],
    };
  }
  if (typeof generator !== 'function') {
    throw new Error('Name and address review requires a generator.');
  }

  const triggeredIndices = new Set(candidates.map(candidate => candidate.entryIndex));
  const triggeredEntries = [...triggeredIndices].sort((left, right) => left - right);
  const resolvedAgentId = agentId || entries[triggeredEntries[0]].job.request.agent_id;

  const entityIdsByEntry = new Map(triggeredEntries.map(index => [index, new Set()]));
  const resolveEntity = (entryWorld, role, key, id) => {
    const person = personEntity(repository, resolvedAgentId, id, entryWorld)
      || boundActorEntity(repository, resolvedAgentId, role, key, entryWorld);
    return person?.id || '';
  };

  // Register holder, counterpart, speakers, and scope entities per triggered task (and same-lane predecessors).
  const triggeredLanes = new Set(
    triggeredEntries.map(index => entries[index].job.isolationLane).filter(Boolean),
  );
  const holderEntityByEntry = new Map();
  const counterpartEntityByEntry = new Map();
  const sourceSpeakerByEntry = new Map(triggeredEntries.map(index => [index, new Map()]));
  for (const [entryIndex, entry] of entries.entries()) {
    const { request, snapshot, isolationLane } = entry.job;
    const isTriggered = triggeredIndices.has(entryIndex);
    const isNameFamily = (request.state_family === 'identity' && ['name', 'alias'].includes(snapshot.target?.identityField))
      || request.state_family === 'relationship';
    const laneSuccessors = !isTriggered && isolationLane && triggeredLanes.has(isolationLane) && isNameFamily
      ? triggeredEntries.filter(targetIndex => targetIndex > entryIndex && entries[targetIndex].job.isolationLane === isolationLane)
      : [];
    if (!isTriggered && !laneSuccessors.length) continue;
    const targetGroups = isTriggered ? [entryIndex] : laneSuccessors;
    const addToGroups = id => {
      if (!id) return;
      for (const groupIndex of targetGroups) entityIdsByEntry.get(groupIndex).add(id);
    };
    const holderId = resolveEntity(snapshot.world, request.subject_role, request.subject_key, snapshot.target?.holderEntityId);
    if (holderId) {
      holderEntityByEntry.set(entryIndex, holderId);
      addToGroups(holderId);
    }
    if (request.state_family === 'relationship') {
      const observedCounterpartId = (entry.judgment?.observations || []).find(row => row.counterpartEntityId)?.counterpartEntityId;
      const counterpartId = resolveEntity(
        snapshot.world,
        snapshot.target?.counterpartRole,
        snapshot.target?.counterpartKey,
        observedCounterpartId || snapshot.target?.counterpartEntityId,
      );
      if (counterpartId) {
        counterpartEntityByEntry.set(entryIndex, counterpartId);
        addToGroups(counterpartId);
      }
    }
    if (!isTriggered) continue;
    const speakerMap = sourceSpeakerByEntry.get(entryIndex);
    for (const source of snapshot.sourceRecords || []) {
      const speakerId = resolveEntity(snapshot.world, source.speakerIdentity?.actorRole, source.speakerIdentity?.actorKey);
      if (speakerId) {
        speakerMap.set(source.id, speakerId);
        entityIdsByEntry.get(entryIndex).add(speakerId);
      }
    }
  }
  for (const candidate of candidates) {
    const entryWorld = entries[candidate.entryIndex].job.snapshot.world;
    const groupIds = entityIdsByEntry.get(candidate.entryIndex);
    if (candidate.counterpartEntityId) {
      const id = resolveEntity(entryWorld, null, null, candidate.counterpartEntityId);
      if (id) groupIds.add(id);
    }
    const scopeText = storedPersonText(candidate.scope, candidate.scopePersonSpans);
    for (const id of personTextEntityIds(scopeText)) {
      const resolved = resolveEntity(entryWorld, null, null, id);
      if (resolved) groupIds.add(resolved);
    }
  }

  const reviewModel = createPersonModelCodec({
    repository,
    agentId: resolvedAgentId,
    groups: triggeredEntries.map(entryIndex => ({
      id: `e${entryIndex}`,
      world: entries[entryIndex].job.snapshot.world,
      entityIds: [...entityIdsByEntry.get(entryIndex)],
    })),
    language,
  });
  const codecByEntry = new Map(triggeredEntries.map(entryIndex => [entryIndex, reviewModel.forGroup(`e${entryIndex}`)]));

  // Merge in-memory predecessor names from earlier tasks in the same isolation lane so review sees them immediately.
  const mergedPeople = mergePersonModelTables([...codecByEntry.values()]).people;
  const reviewPeople = Object.fromEntries(
    Object.entries(mergedPeople).map(([ref, labels]) => [ref, [...labels]]),
  );
  for (const [entryIndex, entry] of entries.entries()) {
    const lane = entry.job.isolationLane;
    if (!lane || !triggeredLanes.has(lane)) continue;
    const successorIndex = triggeredEntries.find(targetIndex => targetIndex > entryIndex && entries[targetIndex].job.isolationLane === lane);
    if (successorIndex === undefined) continue;
    const targetEntityId = entry.job.request.state_family === 'relationship'
      ? counterpartEntityByEntry.get(entryIndex)
      : holderEntityByEntry.get(entryIndex);
    const carrierCodec = codecByEntry.get(entryIndex) || codecByEntry.get(successorIndex);
    const targetRef = targetEntityId ? carrierCodec.encodeEntity(targetEntityId) : '';
    if (!targetRef || !reviewPeople[targetRef]) continue;
    for (const value of collectCleanPredecessorValues(entry.job, entry.judgment)) {
      if (!reviewPeople[targetRef].includes(value)) reviewPeople[targetRef].push(value);
    }
  }

  const sourceTable = createSourceMessageTable({ prefix: 'S' });
  for (const entryIndex of triggeredEntries) {
    const { snapshot } = entries[entryIndex].job;
    const entryCodec = codecByEntry.get(entryIndex);
    const speakerMap = sourceSpeakerByEntry.get(entryIndex);
    for (const source of snapshot.sourceRecords || []) {
      const speakerId = speakerMap.get(source.id);
      const speaker = speakerId ? entryCodec.encodeEntity(speakerId) : '';
      sourceTable.add(source.id, { speaker, content: source.content });
    }
  }

  const itemToEntryIndex = new Map();
  const reviewItems = candidates.map((candidate, index) => {
    const itemId = 'r' + (index + 1);
    candidate.itemId = itemId;
    itemToEntryIndex.set(itemId, candidate.entryIndex);
    const snapshot = entries[candidate.entryIndex].job.snapshot;
    const entryCodec = codecByEntry.get(candidate.entryIndex);
    const relatedSourceIds = [];
    for (const id of candidate.sourceIds) {
      if (!relatedSourceIds.includes(id)) relatedSourceIds.push(id);
    }
    for (const source of snapshot.sourceRecords || []) {
      if (!relatedSourceIds.includes(source.id)) relatedSourceIds.push(source.id);
    }
    const relatedSourceRefs = relatedSourceIds.map(id => sourceTable.refFor(id)).filter(Boolean);
    return {
      itemId,
      identityField: candidate.identityField,
      value: candidate.value,
      scope: entryCodec.encodeText(storedPersonText(candidate.scope, candidate.scopePersonSpans)),
      relatedSourceRefs,
      clues: candidate.clues,
    };
  });

  const materials = triggeredEntries.map(index => entries[index].job.material).filter(Boolean);
  const sourceMaterial = materials.length ? mergeEventSourceMaterials(materials) : null;

  let reviewResult;
  try {
    reviewResult = await runNameAddressBatchReview({
      stage: 'state_identity',
      language,
      items: reviewItems,
      sourceMessages: sourceTable.entries(),
      people: reviewPeople,
      sourceMaterial,
      generator,
      onReceipt: async (usageReceipt, chunkItems) => {
        if (!usageLedgerPath || !usageReceipt?.model || !usageReceipt?.usage) return;
        const requestIds = [...new Set(chunkItems
          .map(item => entries[itemToEntryIndex.get(item.itemId)]?.job?.request?.id)
          .filter(Boolean))];
        try {
          await appendUsageEvent(usageLedgerPath, {
            agentId: resolvedAgentId,
            model: usageReceipt.model,
            provider: usageReceipt.metadata?.provider || '',
            source: 'memory-evaluation',
            feature: 'memory-name-address-review',
            requestId: usageReceipt.requestId || '',
            usage: usageReceipt.usage,
            metadata: {
              ...usageReceipt.metadata,
              stateAnalysisRequestIds: requestIds,
              durationMs: Number(usageReceipt.durationMs || 0),
            },
          });
        } catch {
          // Usage ledger errors do not abort state judgment commit.
        }
      },
    });
  } catch (error) {
    return {
      reviewed: true,
      results: entries.map((entry, index) => (triggeredIndices.has(index)
        ? { judgment: null, error }
        : { judgment: entry.judgment, error: null })),
      receipts: [],
    };
  }

  const results = entries.map(entry => ({ judgment: entry.judgment, error: null }));
  const lastReceipt = reviewResult.receipts.at(-1);
  const candidatesByEntry = Map.groupBy(candidates, candidate => candidate.entryIndex);

  for (const entryIndex of triggeredEntries) {
    const entry = entries[entryIndex];
    const entryCodec = codecByEntry.get(entryIndex);
    const entryCandidates = candidatesByEntry.get(entryIndex) || [];
    try {
      if (!entryCodec.isCurrent({ displayNames: false })) {
        throw Object.assign(new Error('Person evidence changed during name/address review.'), {
          code: 'STATE_ANALYSIS_INPUT_CHANGED',
        });
      }
      entry.job.execution?.assertCurrent?.();
      const nextObservations = entry.judgment.observations.map(row => ({
        ...row,
        ...(Array.isArray(row.values) && { values: row.values.map(item => ({ ...item })) }),
      }));
      const decisions = { confirm: 0, fix: 0, not_a_name: 0 };

      for (const candidate of entryCandidates) {
        const reviewError = reviewResult.errorsByItemId?.get(candidate.itemId);
        if (reviewError) throw reviewError;
        const reviewed = reviewResult.byItemId.get(candidate.itemId);
        if (!reviewed) throw invalidNameAddressReview(`Name and address review omitted ${candidate.itemId}.`, lastReceipt);
        let decodedValue = { text: '', personSpans: [] };
        if (reviewed.value !== undefined) {
          try {
            decodedValue = entryCodec.decodeText(clean(reviewed.value));
          } catch {
            throw invalidNameAddressReview(`Name and address review returned an invalid value for ${candidate.itemId}.`, lastReceipt);
          }
          if (decodedValue.personSpans.length) {
            throw invalidNameAddressReview(`Name and address review value for ${candidate.itemId} cannot contain person references.`, lastReceipt);
          }
        }

        let decodedScope = { text: '', personSpans: [] };
        if (reviewed.scope !== undefined) {
          try {
            decodedScope = decodeScope(entryCodec, reviewed.scope, candidate.citedSources, candidate.basis);
          } catch {
            throw invalidNameAddressReview(`Name and address review scope for ${candidate.itemId} contains an invalid person reference.`, lastReceipt);
          }
        }

        const row = nextObservations[candidate.rowIndex];
        const target = candidate.kind === 'multi' ? row.values[candidate.valueIndex] : row;
        decisions[reviewed.decision]++;

        if (reviewed.decision === 'confirm') {
          if (decodedScope.text) applyScope(target, decodedScope);
        } else if (reviewed.decision === 'fix') {
          if (!decodedValue.text) {
            throw invalidNameAddressReview(`Name and address review fix for ${candidate.itemId} requires a non-empty value.`, lastReceipt);
          }
          target.value = decodedValue.text;
          delete target.valuePersonSpans;
          if (reviewed.scope !== undefined) applyScope(target, decodedScope);
          if (candidate.kind === 'multi') {
            row.value = '';
            delete row.valuePersonSpans;
          }
        } else {
          if (candidate.kind === 'multi') {
            row.values[candidate.valueIndex] = {
              ...target,
              value: '',
              stance: 'uncertain',
              change: 'unknown',
            };
            delete row.values[candidate.valueIndex].valuePersonSpans;
            row.value = '';
            delete row.valuePersonSpans;
          } else {
            row.value = '';
            delete row.valuePersonSpans;
            row.verdict = 'uncertain';
          }
        }
      }

      results[entryIndex] = {
        judgment: {
          ...entry.judgment,
          observations: nextObservations,
          diagnostics: {
            ...entry.judgment.diagnostics,
            nameAddressReview: {
              reviewedCount: entryCandidates.length,
              decisions,
              ...(reviewResult.requestId && { requestId: reviewResult.requestId }),
            },
          },
        },
        error: null,
      };
    } catch (error) {
      results[entryIndex] = { judgment: null, error };
    }
  }

  return { reviewed: true, results, receipts: reviewResult.receipts };
}

export async function finalizeBatchJudgments({
  items, scopes, results, remaining, retryReasons, receipt, warning, usagePortion,
  agentId, language, generator, usageLedgerPath,
}) {
  const outcomes = new Map();
  const firstInLane = new Set();
  const seenLanes = new Set();
  for (const job of items) {
    const lane = job.isolationLane;
    if (!lane || !seenLanes.has(lane)) {
      firstInLane.add(job);
      if (lane) seenLanes.add(lane);
    }
  }
  const boundEntries = [];
  for (const [index, job] of items.entries()) {
    if (remaining.has(job)) continue;
    const scope = scopes[index];
    const info = usagePortion(receipt, index);
    if (warning) info.metadata = { ...info.metadata, usageWarnings: [warning] };
    try {
      if (!scope.codec.isCurrent({ displayNames: false })) throw Object.assign(new Error('Person evidence changed during state judgment.'),
        { code: 'STATE_ANALYSIS_INPUT_CHANGED' });
      job.execution.assertCurrent();
      const result = results.get(scope.taskId);
      if (!result) throw Object.assign(new Error('State judgment requires one valid result for ' + scope.taskId + '.'),
        { code: 'STATE_JUDGMENT_RESULT_INVALID', retryReason: retryReasons[scope.taskId] });
      const judgment = bindStateJudgment(result, scope, job.snapshot, job.inputHash, job.request.state_family);
      boundEntries.push({ job, result, scope, judgment, info, stage1CheckpointSaved: false });
    } catch (error) { outcomes.set(job, { error: Object.assign(error, info) }); }
  }
  if (boundEntries.length) {
    const reviewEntries = [];
    for (const entry of boundEntries) {
      if (firstInLane.has(entry.job) && hasNameAddressReviewCandidates(entry.job, entry.judgment)) {
        try {
          entry.job.checkpoint.save({
            ...entry.info,
            output: entry.judgment,
            metadata: { ...entry.info.metadata, nameAddressReviewPending: true },
          });
          entry.stage1CheckpointSaved = true;
        } catch (error) {
          outcomes.set(entry.job, { error: Object.assign(error, entry.info) });
          continue;
        }
      }
      reviewEntries.push(entry);
    }
    if (reviewEntries.length) {
      const reviewed = await reviewStateIdentityBatch({
        entries: reviewEntries, repository: reviewEntries[0].job.repository,
        agentId, language, generator, usageLedgerPath,
      });
      for (const [entryIndex, entry] of reviewEntries.entries()) {
        const reviewOutcome = reviewed.results[entryIndex];
        try {
          if (reviewOutcome.error) {
            const error = Object.assign(reviewOutcome.error, entry.info);
            if (!entry.stage1CheckpointSaved && !firstInLane.has(entry.job)) {
              outcomes.set(entry.job, {
                response: {
                  reviewError: error,
                  job: entry.job,
                  stage1Checkpoint: { generation: entry.info, judgment: entry.judgment },
                },
              });
            } else {
              outcomes.set(entry.job, { error });
            }
            continue;
          }
          entry.job.execution.finishAnalysis();
          outcomes.set(entry.job, {
            response: { result: entry.result, scope: entry.scope, judgment: reviewOutcome.judgment, generation: entry.info, job: entry.job },
          });
        } catch (error) { outcomes.set(entry.job, { error: Object.assign(error, entry.info) }); }
      }
    }
  }
  return outcomes;
}
