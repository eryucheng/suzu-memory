import { isDeepStrictEqual } from 'node:util';
import {
  assertEventSourceExecutionCurrent, entityLabelKey, entityLabelOccurs, memoryWorldScope, personWorldKey,
} from '@suzu-memory/core';
import {
  createSourceMessageTable, detectExtractionPersonReviewClues, extractionEntityReferences,
  inspectDecodedLongTermExtraction, invalidNameAddressReview, resolveEntityEvidence,
  resolveExtractionSpeaker, runNameAddressBatchReview,
} from '@suzu-memory/extraction';
import { replaceDraftName } from './name-replacement.mjs';

const clean = value => String(value ?? '').trim();
const PERSONAL_ENTITY_KINDS = new Set(['person', 'agent']);
const WIRE_PERSON_TOKEN = /⟦[PE][0-9]+⟧/u;
const MAX_FULL_WINDOW_MESSAGES = 20;
const NEIGHBOR_CONTEXT_RADIUS = 3;

const hasWirePersonToken = value => typeof value === 'string' && WIRE_PERSON_TOKEN.test(value);

function buildWindowIndex(messages, archiveWindows = [], contextWindows = []) {
  const previousByWindow = new Map(), coreByWindow = new Map(), windowOrder = [];
  const register = id => {
    const key = clean(id);
    if (!previousByWindow.has(key)) { previousByWindow.set(key, []); windowOrder.push(key); }
    return key;
  };
  for (const window of archiveWindows || []) {
    const key = register(window?.id);
    if (Array.isArray(window?.previousContextMessages)) previousByWindow.get(key).push(...window.previousContextMessages);
  }
  for (const window of contextWindows || []) {
    const key = register(window?.id);
    if (Array.isArray(window?.previousContextMessages) && !previousByWindow.get(key).length) {
      previousByWindow.get(key).push(...window.previousContextMessages);
    }
  }
  for (const message of messages || []) {
    const key = register(message?.archiveWindowId);
    if (!coreByWindow.has(key)) coreByWindow.set(key, []);
    coreByWindow.get(key).push(message);
  }
  return { windowOrder, previousByWindow, coreByWindow };
}

function timelineForCandidate(candidate, windowIndex, messagesByRef) {
  const anchorRef = candidate.mention.evidence?.sourceRef || [...candidate.directSourceRefs][0];
  const anchorMessage = anchorRef ? messagesByRef.get(anchorRef) : null;
  if (!anchorMessage) {
    return [...candidate.directSourceRefs].map(ref => messagesByRef.get(ref)).filter(Boolean)
      .map(message => ({ kind: 'core', key: `core:${message.memoryRef}`, ref: message.memoryRef, windowId: clean(message.archiveWindowId), message }));
  }
  const windowId = clean(anchorMessage.archiveWindowId);
  const worldKey = personWorldKey(anchorMessage);
  const anchorWorld = memoryWorldScope(anchorMessage);
  const previous = (windowIndex.previousByWindow.get(windowId) || [])
    .map((message, index) => ({ kind: 'context', key: `ctx:${windowId}:${index}`, windowId, index, message }))
    .filter(({ message }) => personWorldKey(message) === worldKey
      || (!clean(message.worldId) && !clean(message.worldFrame) && anchorWorld.reality === 'real'));
  const coreAll = (windowIndex.coreByWindow.get(windowId) || []).filter(message => personWorldKey(message) === worldKey);
  let latestDirectIndex = -1;
  for (let i = 0; i < coreAll.length; i++) if (candidate.directSourceRefs.has(coreAll[i].memoryRef)) latestDirectIndex = i;
  const core = (latestDirectIndex >= 0 ? coreAll.slice(0, latestDirectIndex + 1) : coreAll)
    .map(message => ({ kind: 'core', key: `core:${message.memoryRef}`, ref: message.memoryRef, windowId, message }));

  let timeline = [...previous, ...core];
  const presentRefs = new Set(core.map(entry => entry.ref));
  for (const ref of candidate.directSourceRefs) {
    if (presentRefs.has(ref)) continue;
    const extra = messagesByRef.get(ref);
    if (extra) timeline.push({ kind: 'core', key: `core:${extra.memoryRef}`, ref: extra.memoryRef, windowId: clean(extra.archiveWindowId), message: extra });
  }
  if (timeline.length > MAX_FULL_WINDOW_MESSAGES) {
    const labels = [candidate.rawName, ...candidate.rawAliases].filter(Boolean).map(entityLabelKey);
    const keep = new Set();
    for (let i = 0; i < timeline.length; i++) {
      const entry = timeline[i];
      if (entry.kind === 'core' && candidate.directSourceRefs.has(entry.ref)) {
        for (let p = Math.max(0, i - NEIGHBOR_CONTEXT_RADIUS); p <= Math.min(timeline.length - 1, i + NEIGHBOR_CONTEXT_RADIUS); p++) keep.add(p);
      }
      const textKey = entityLabelKey(entry.message?.text);
      if (labels.some(labelKey => labelKey && entityLabelOccurs(textKey, labelKey))) keep.add(i);
    }
    timeline = timeline.filter((_, index) => keep.has(index));
  }
  return timeline;
}

function speakerLabel(message, windowId, personModel, participants) {
  if (!message) return '';
  const scoped = message.archiveWindowId === undefined ? { ...message, archiveWindowId: windowId } : message;
  const resolved = personModel && participants?.length ? personModel.reference(resolveExtractionSpeaker(scoped, participants), scoped) : '';
  return clean(resolved || message.speaker);
}

function validateEvidenceUpdate(rawSourceRef, rawQuote, originalEvidence, { anchorMessage, findMessage, messages, english, receipt }) {
  const suppliedSourceRef = clean(rawSourceRef);
  if (suppliedSourceRef && /^C[0-9]{4}$/u.test(suppliedSourceRef.split('.')[0])) {
    const origRef = clean(originalEvidence?.sourceRef);
    const origQuote = clean(originalEvidence?.quote);
    if (origRef && /^M[0-9]{4}$/u.test(origRef.split('.')[0]) && origQuote) {
      return { sourceRef: origRef, quote: origQuote };
    }
  }
  const sourceRef = suppliedSourceRef || originalEvidence?.sourceRef || '';
  const quote = clean(rawQuote) || originalEvidence?.quote || '';
  if (!sourceRef || !quote) throw invalidNameAddressReview('Name and address review evidence requires a valid sourceRef and quote.', receipt);
  const baseRef = sourceRef.split('.')[0];
  if (!/^M[0-9]{4}$/u.test(baseRef)) throw invalidNameAddressReview(`Name and address review sourceRef ${sourceRef} must cite a core message.`, receipt);
  const targetMessage = findMessage(baseRef);
  if (!targetMessage) throw invalidNameAddressReview(`Name and address review sourceRef ${sourceRef} does not exist in this batch.`, receipt);
  if (anchorMessage && (clean(targetMessage.archiveWindowId) !== clean(anchorMessage.archiveWindowId) || personWorldKey(targetMessage) !== personWorldKey(anchorMessage))) {
    throw invalidNameAddressReview(`Name and address review sourceRef ${sourceRef} crosses archive window or world boundaries.`, receipt);
  }
  try {
    const resolved = resolveEntityEvidence({ sourceRef, quote }, { isPerson: true, findMessage, messages, english });
    if (!resolved?.evidence) throw new Error('Could not locate entity evidence.');
    return resolved.evidence;
  } catch (error) {
    throw invalidNameAddressReview(error.message || `Name and address review quote could not be located in ${sourceRef}.`, receipt);
  }
}

function entityUnchangedInBindings(ref, rawDecl, mention, skipBindings) {
  const prior = skipBindings?.get(ref);
  if (!prior) return false;
  const rawName = entityLabelKey(rawDecl?.name ?? mention.name);
  const priorName = entityLabelKey(prior.name);
  if (!rawName || priorName !== rawName) return false;
  const rawAliases = [...new Set((Array.isArray(rawDecl?.aliases) ? rawDecl.aliases : (mention.aliases || [])).map(entityLabelKey).filter(Boolean))].sort();
  const priorAliases = [...new Set((Array.isArray(prior.aliases) ? prior.aliases : []).map(entityLabelKey).filter(Boolean))].sort();
  if (!isDeepStrictEqual(priorAliases, rawAliases)) return false;
  const currentQuote = clean(mention.evidence?.quote ?? rawDecl?.evidence?.quote);
  const currentRef = clean(mention.evidence?.fragmentRef || mention.evidence?.sourceRef || rawDecl?.evidence?.sourceRef);
  const priorQuote = clean(prior.evidence?.quote);
  const priorRef = clean(prior.evidence?.sourceRef);
  return priorQuote === currentQuote && (priorRef === currentRef || priorRef.split('.')[0] === currentRef.split('.')[0]);
}

function buildContextSummary(entryMemories, language) {
  const joined = [...new Set(entryMemories.map(m => clean(m?.content || m?.title)).filter(Boolean))].join(language === 'en' ? '; ' : '；');
  const chars = Array.from(joined);
  return chars.length > 240 ? chars.slice(0, 237).join('') + '...' : joined;
}

function validateAliases(aliases, receipt, itemId) {
  const cleaned = [];
  for (const alias of aliases) {
    if (alias == null) continue;
    const value = clean(alias);
    if (!value) continue;
    if (hasWirePersonToken(value)) {
      throw invalidNameAddressReview(`Name and address review aliases for ${itemId} must not contain person tokens.`, receipt);
    }
    if (!cleaned.includes(value)) cleaned.push(value);
  }
  return cleaned;
}

function hasOtherEntityWithName(entities, personModel, excludeRef, oldName) {
  const targetKey = entityLabelKey(oldName);
  if (!targetKey) return true;
  if (entities.some(entity => entity && entity.ref !== excludeRef && entityLabelKey(entity.name) === targetKey)) return true;
  return Boolean(personModel?.people && Object.values(personModel.people).some(labels =>
    Array.isArray(labels) && labels.some(label => entityLabelKey(label) === targetKey)));
}

function collectTriggeredCandidates(groups, messagesByRef, skipBindings) {
  const candidatesByRef = new Map();
  for (const [groupIndex, group] of groups.entries()) {
    const rawByRef = new Map((Array.isArray(group.rawEntities) ? group.rawEntities : []).filter(e => e?.ref).map(e => [e.ref, e]));
    for (const [memIndex, memory] of (group.memories || []).entries()) {
      for (const mention of memory.entityMentions || []) {
        if (!PERSONAL_ENTITY_KINDS.has(mention.kind) || mention.temporary) continue;
        const ref = mention.ref, rawDecl = rawByRef.get(ref);
        if (!candidatesByRef.has(ref)) {
          const rawName = clean(rawDecl?.name ?? mention.name);
          const rawAliases = (Array.isArray(rawDecl?.aliases) ? rawDecl.aliases : (mention.aliases || [])).map(clean).filter(Boolean);
          const originalEvidence = mention.evidence
            ? { sourceRef: mention.evidence.fragmentRef || mention.evidence.sourceRef, quote: mention.evidence.quote }
            : (rawDecl?.evidence ? { ...rawDecl.evidence } : undefined);
          candidatesByRef.set(ref, {
            ref, kind: mention.kind, rawName, rawAliases, mention, rawDecl, originalEvidence,
            directSourceRefs: new Set(), memories: [], groupIndices: new Set(), memoryRefs: [],
          });
        }
        const entry = candidatesByRef.get(ref);
        entry.groupIndices.add(groupIndex);
        entry.memories.push(memory);
        entry.memoryRefs.push({ groupIndex, memIndex });
        if (mention.evidence?.sourceRef) entry.directSourceRefs.add(mention.evidence.sourceRef);
        for (const sourceRef of memory.sourceRefs || []) entry.directSourceRefs.add(sourceRef);
      }
    }
  }
  const triggered = [];
  for (const candidate of candidatesByRef.values()) {
    if (skipBindings && entityUnchangedInBindings(candidate.ref, candidate.rawDecl, candidate.mention, skipBindings)) continue;
    const citedSources = [...candidate.directSourceRefs].map(ref => messagesByRef.get(ref)).filter(Boolean);
    const clues = detectExtractionPersonReviewClues({ name: candidate.rawName, aliases: candidate.rawAliases, evidence: candidate.originalEvidence }, citedSources);
    if (clues.length) triggered.push({ ...candidate, clues });
  }
  return triggered;
}

function buildReviewPayload(triggered, { messages, archiveWindows, contextWindows, messagesByRef, personModel, participants, language }) {
  const windowIndex = buildWindowIndex(messages, archiveWindows, contextWindows);
  const candidateTimelines = triggered.map(candidate => timelineForCandidate(candidate, windowIndex, messagesByRef));
  const neededKeys = new Set(candidateTimelines.flatMap(entries => entries.map(entry => entry.key)));
  const sourceTable = createSourceMessageTable({ prefix: 'C', padLength: 4 });
  for (const windowId of windowIndex.windowOrder) {
    for (const [idx, msg] of (windowIndex.previousByWindow.get(windowId) || []).entries()) {
      const key = `ctx:${windowId}:${idx}`;
      if (neededKeys.has(key)) sourceTable.add(key, { speaker: speakerLabel(msg, windowId, personModel, participants), content: msg.text });
    }
    for (const msg of windowIndex.coreByWindow.get(windowId) || []) {
      const key = `core:${msg.memoryRef}`;
      if (neededKeys.has(key)) sourceTable.add(key, { ref: msg.memoryRef, speaker: speakerLabel(msg, windowId, personModel, participants), content: msg.text });
    }
  }
  for (const entries of candidateTimelines) for (const entry of entries) {
    if (!sourceTable.has(entry.key)) {
      sourceTable.add(entry.key, { ...(entry.ref && { ref: entry.ref }), speaker: speakerLabel(entry.message, entry.windowId, personModel, participants), content: entry.message.text });
    }
  }
  const items = triggered.map((candidate, index) => {
    const relatedSourceRefs = [...new Set(candidateTimelines[index].map(entry => sourceTable.refFor(entry.key)).filter(Boolean))];
    return {
      itemId: `r${index + 1}`, ref: candidate.ref, name: candidate.rawName, aliases: candidate.rawAliases,
      evidence: { sourceRef: candidate.originalEvidence?.sourceRef || '', quote: candidate.originalEvidence?.quote || '' },
      relatedSourceRefs, contextSummary: buildContextSummary(candidate.memories, language), clues: candidate.clues,
    };
  });
  return { items, sourceMessages: sourceTable.entries() };
}

function applyDecisionsAndGroups(triggered, reviewResult, groups, { messages, messagesByRef, findMessage, personModel, english }) {
  const lastReceipt = reviewResult.receipts.at(-1);
  const decisions = { confirm: 0, fix: 0, not_a_name: 0 };
  const entityUpdates = new Map(), rejectedRefs = new Set(), rejectedDetails = new Map(), failedRefs = new Map();
  const nameReplacements = new Map(), renormalizeRefs = new Set();

  for (const [index, candidate] of triggered.entries()) {
    const itemId = `r${index + 1}`;
    const reviewError = reviewResult.errorsByItemId?.get(itemId);
    const reviewed = reviewResult.byItemId.get(itemId);
    if (reviewError || !reviewed) {
      failedRefs.set(candidate.ref, reviewError || invalidNameAddressReview(`Name and address review omitted ${itemId}.`, lastReceipt));
      continue;
    }
    if (reviewed.decision === 'not_a_name') {
      decisions.not_a_name++;
      rejectedRefs.add(candidate.ref);
      rejectedDetails.set(candidate.ref, { ref: candidate.ref, name: candidate.rawName, quote: candidate.originalEvidence?.quote || '' });
      continue;
    }
    try {
      const anchorMessage = candidate.mention.evidence?.sourceRef ? messagesByRef.get(candidate.mention.evidence.sourceRef) : null;
      const isFix = reviewed.decision === 'fix';
      const suppliedAliases = reviewed.aliases !== undefined ? validateAliases(reviewed.aliases, lastReceipt, itemId) : undefined;
      const aliasesUpdated = suppliedAliases !== undefined && (isFix || suppliedAliases.length > 0);
      const evidenceUpdated = reviewed.sourceRef !== undefined || reviewed.quote !== undefined;
      const fixHasUpdates = reviewed.name !== undefined || aliasesUpdated || evidenceUpdated;
      if (isFix && !fixHasUpdates) {
        throw invalidNameAddressReview(`Name and address review fix for ${itemId} requires a clean non-empty name or field update.`, lastReceipt);
      }
      const nextName = isFix && reviewed.name !== undefined ? clean(reviewed.name) : candidate.rawName;
      if (isFix && (!nextName || hasWirePersonToken(nextName))) {
        throw invalidNameAddressReview(`Name and address review fix for ${itemId} requires a clean non-empty name.`, lastReceipt);
      }
      const nextAliases = aliasesUpdated ? suppliedAliases : [...candidate.rawAliases];
      const nextEvidence = evidenceUpdated
        ? validateEvidenceUpdate(reviewed.sourceRef, reviewed.quote, candidate.originalEvidence, { anchorMessage, findMessage, messages, english, receipt: lastReceipt })
        : (candidate.originalEvidence ? { ...candidate.originalEvidence } : undefined);
      const mentionAliasesDiffer = candidate.memories.some(memory =>
        (memory.entityMentions || []).some(mention => mention.ref === candidate.ref && !isDeepStrictEqual(mention.aliases || [], nextAliases)));
      if (isFix || aliasesUpdated || evidenceUpdated || mentionAliasesDiffer) {
        renormalizeRefs.add(candidate.ref);
      }
      decisions[reviewed.decision]++;
      entityUpdates.set(candidate.ref, { ref: candidate.ref, kind: candidate.kind, name: nextName, aliases: nextAliases, ...(nextEvidence && { evidence: nextEvidence }) });
      if (isFix && nextName !== candidate.rawName) nameReplacements.set(candidate.ref, { oldName: candidate.rawName, fixedName: nextName });
    } catch (error) {
      failedRefs.set(candidate.ref, error);
    }
  }

  const groupResults = groups.map(group => {
    const rawEntities = Array.isArray(group.rawEntities) ? group.rawEntities : [];
    const updatedByRef = new Map(rawEntities.filter(entity => entity?.ref).map(entity => [entity.ref, entity]));
    for (const [ref, updated] of entityUpdates) {
      if (updatedByRef.has(ref) || (group.memories || []).some(m => (m.entityMentions || []).some(e => e.ref === ref))) updatedByRef.set(ref, updated);
    }
    for (const ref of rejectedRefs) updatedByRef.delete(ref);
    const updatedEntities = [...updatedByRef.values()];
    const keptMemories = [], keptDrafts = [], keptIndices = [], rejectedFailures = [];
    const groupRejectedRefs = new Set();
    let groupNeedsRenormalize = false;
    for (let i = 0; i < (group.memories || []).length; i++) {
      const memory = group.memories[i], draft = group.drafts?.[i], originalIndex = group.indices?.[i] ?? i;
      const mentionRefs = new Set([...(memory.entityMentions || []).map(m => m.ref), ...extractionEntityReferences(draft)]);
      const hitRejected = [...mentionRefs].filter(ref => rejectedRefs.has(ref));
      if (hitRejected.length) {
        for (const ref of hitRejected) groupRejectedRefs.add(ref);
        const details = hitRejected.map(ref => {
          const info = rejectedDetails.get(ref);
          return info?.name ? `${ref} (${info.name})` : ref;
        }).join(', ');
        rejectedFailures.push({
          index: originalIndex,
          candidate: draft,
          error: new Error(
            `Person declaration ${details} was rejected by name/address review (not a real name or form of address). Remove the invalid E declaration and rewrite without naming an unidentified person (or use {"scope":"unknown","name":""} if a supported fact remains), or return rejected if no supported memory remains.`,
          ),
        });
        continue;
      }
      const hitFailed = [...mentionRefs].find(ref => failedRefs.has(ref));
      if (hitFailed) {
        rejectedFailures.push({ index: originalIndex, candidate: draft, error: failedRefs.get(hitFailed) });
        continue;
      }
      let nextDraft = draft;
      for (const ref of mentionRefs) {
        if (renormalizeRefs.has(ref)) groupNeedsRenormalize = true;
        const replacement = nameReplacements.get(ref);
        if (replacement && nextDraft && !hasOtherEntityWithName(updatedEntities, personModel, ref, replacement.oldName)) {
          nextDraft = replaceDraftName(nextDraft, replacement.oldName, replacement.fixedName);
        }
      }
      keptMemories.push(memory); keptDrafts.push(nextDraft); keptIndices.push(originalIndex);
    }
    let finalMemories = keptMemories;
    let finalDrafts = keptDrafts;
    let finalIndices = keptIndices;
    if (groupNeedsRenormalize && keptDrafts.length) {
      const nextEntityBindings = group.entityBindings
        ? new Map([...group.entityBindings].filter(([ref]) => !entityUpdates.has(ref) && !rejectedRefs.has(ref)))
        : group.entityBindings;
      const renormalized = inspectDecodedLongTermExtraction(
        { entities: updatedEntities, memories: keptDrafts },
        group.timeContext,
        nextEntityBindings,
      );
      if (renormalized.output) {
        finalMemories = renormalized.output.memories;
        finalDrafts = renormalized.validDrafts || [];
        finalIndices = (renormalized.validIndices || []).map(idx => keptIndices[idx] ?? idx);
        for (const failure of renormalized.failures || []) {
          rejectedFailures.push({
            index: keptIndices[failure.index] ?? failure.index,
            candidate: failure.candidate,
            error: failure.error,
          });
        }
      } else {
        const renormError = renormalized.validationError
          || invalidNameAddressReview('Re-normalization failed after name/address review.', lastReceipt);
        const isolatedMemories = [], isolatedDrafts = [], isolatedIndices = [];
        for (let k = 0; k < keptMemories.length; k++) {
          const mem = keptMemories[k], d = keptDrafts[k], idx = keptIndices[k];
          const refs = new Set([...(mem.entityMentions || []).map(m => m.ref), ...extractionEntityReferences(d)]);
          if ([...refs].some(ref => renormalizeRefs.has(ref))) {
            rejectedFailures.push({ index: idx, candidate: d, error: renormError });
          } else {
            isolatedMemories.push(mem);
            isolatedDrafts.push(d);
            isolatedIndices.push(idx);
          }
        }
        finalMemories = isolatedMemories;
        finalDrafts = isolatedDrafts;
        finalIndices = isolatedIndices;
      }
    }
    return {
      memories: finalMemories,
      drafts: finalDrafts,
      indices: finalIndices,
      rejectedFailures,
      rejectedRefs: groupRejectedRefs,
      updatedEntities,
    };
  });
  return { decisions, groupResults };
}

export async function reviewExtractionBatchPeople({
  groups, messages, archiveWindows = [], contextWindows = [], participants = [], personModel,
  language = 'zh', generator, sourceMaterial = null, skipBindings = null, throwOnStalePersonModel = true, onReceipt,
}) {
  const messagesByRef = new Map((messages || []).map(message => [message.memoryRef, message]));
  const findMessage = ref => messagesByRef.get(ref);
  const triggered = collectTriggeredCandidates(groups, messagesByRef, skipBindings);
  if (!triggered.length) {
    return {
      reviewed: false, stale: false, receipts: [], usage: {}, durationMs: 0, requestId: '',
      decisions: { confirm: 0, fix: 0, not_a_name: 0 }, reviewedCount: 0, summary: null, triggeredGroupIndices: new Set(),
      groups: groups.map(g => ({ memories: g.memories || [], drafts: g.drafts || [], indices: g.indices || [],
        rejectedFailures: [], rejectedRefs: new Set(), updatedEntities: Array.isArray(g.rawEntities) ? g.rawEntities : [] })),
    };
  }
  const triggeredGroupIndices = new Set(triggered.flatMap(candidate => [...candidate.groupIndices]));
  const triggeredRefs = new Set(triggered.map(candidate => candidate.ref));
  const { items, sourceMessages } = buildReviewPayload(triggered, { messages, archiveWindows, contextWindows, messagesByRef, personModel, participants, language });
  let reviewResult;
  try {
    reviewResult = await runNameAddressBatchReview({
      stage: 'extraction_person', language, items, sourceMessages, people: personModel?.people, sourceMaterial, generator, onReceipt,
    });
  } catch (error) {
    error.triggeredGroupIndices = triggeredGroupIndices;
    error.triggeredRefs = triggeredRefs;
    throw error;
  }
  assertEventSourceExecutionCurrent();
  if (personModel && !personModel.isCurrent()) {
    if (throwOnStalePersonModel) {
      throw Object.assign(new Error('Person evidence changed during extraction name review.'), { code: 'EVENT_SOURCE_MATERIAL_INELIGIBLE' });
    }
    return {
      reviewed: true, stale: true, groups: [], receipts: reviewResult.receipts, usage: reviewResult.usage,
      durationMs: reviewResult.durationMs, requestId: reviewResult.requestId,
      decisions: { confirm: 0, fix: 0, not_a_name: 0 }, reviewedCount: triggered.length, summary: null, triggeredGroupIndices,
    };
  }
  try {
    const { decisions, groupResults } = applyDecisionsAndGroups(triggered, reviewResult, groups, {
      messages, messagesByRef, findMessage, personModel, english: language === 'en',
    });
    return {
      reviewed: true, stale: false, groups: groupResults, receipts: reviewResult.receipts, usage: reviewResult.usage,
      durationMs: reviewResult.durationMs, requestId: reviewResult.requestId, decisions, reviewedCount: triggered.length,
      summary: { reviewedCount: triggered.length, decisions, ...(reviewResult.requestId && { requestId: reviewResult.requestId }) },
      triggeredGroupIndices,
    };
  } catch (error) {
    error.triggeredGroupIndices = triggeredGroupIndices;
    error.triggeredRefs = triggeredRefs;
    throw error;
  }
}

export async function reviewInitialExtractionBatch({
  inspected, activeMessages, currentRefs, built, timeContext, generation, generationRequest, generator, combineUsage,
}) {
  const validMemories = [], validDrafts = [], validIndices = [];
  for (let i = 0; i < (inspected.output?.memories || []).length; i++) {
    const memory = inspected.output.memories[i];
    if (currentRefs && !memory.sourceRefs.every(ref => currentRefs.has(ref))) continue;
    validMemories.push(memory);
    validDrafts.push(inspected.validDrafts?.[i]);
    validIndices.push(inspected.validIndices?.[i] ?? i);
  }
  let review = null;
  let reviewError = null;
  if (validMemories.length) {
    try {
      review = await reviewExtractionBatchPeople({
        groups: [{ memories: validMemories, drafts: validDrafts, indices: validIndices, rawEntities: inspected.entities,
          timeContext: { ...timeContext, messages: activeMessages } }],
        messages: activeMessages, archiveWindows: built.archiveWindows, participants: built.participants,
        personModel: built.personModel, language: built.promptLanguage, generator, sourceMaterial: generationRequest.sourceMaterial,
      });
    } catch (error) {
      assertEventSourceExecutionCurrent();
      if (error?.code === 'EVENT_SOURCE_MATERIAL_INELIGIBLE' || (built.personModel && !built.personModel.isCurrent())) {
        throw error?.code === 'EVENT_SOURCE_MATERIAL_INELIGIBLE'
          ? error
          : Object.assign(new Error('Person evidence changed during extraction name review.'), { code: 'EVENT_SOURCE_MATERIAL_INELIGIBLE' });
      }
      reviewError = error;
    }
  }
  if (reviewError) {
    const affectedRefs = reviewError.triggeredRefs instanceof Set && reviewError.triggeredRefs.size
      ? reviewError.triggeredRefs : null;
    const kept = [], reviewFailures = [];
    for (let i = 0; i < validMemories.length; i++) {
      const memory = validMemories[i], draft = validDrafts[i], originalIndex = validIndices[i];
      const mentionRefs = new Set([...(memory.entityMentions || []).map(m => m.ref), ...extractionEntityReferences(draft)]);
      const isAffected = !affectedRefs || [...mentionRefs].some(ref => affectedRefs.has(ref));
      if (isAffected) reviewFailures.push({ index: originalIndex, candidate: draft, error: reviewError });
      else kept.push(memory);
    }
    return {
      valid: kept,
      failures: [...(inspected.failures || []), ...reviewFailures],
      reviewEntities: inspected.entities,
    };
  }
  const valid = review?.reviewed ? review.groups[0].memories : validMemories;
  const failures = [...(inspected.failures || []), ...(review?.reviewed ? review.groups[0].rejectedFailures : [])];
  if (review?.reviewed) {
    generation.usage = combineUsage(generation.usage, review.usage);
    generation.durationMs = Number(generation.durationMs || 0) + Number(review.durationMs || 0);
    generation.metadata = { ...(generation.metadata || {}), nameAddressReview: review.summary };
  }
  return { valid, failures, reviewEntities: review?.reviewed ? review.groups[0].updatedEntities : inspected.entities };
}

export async function reviewStagedRepairBatch({
  stagedRepairs, messages, contextWindows, actors, personModel, generator, sourceMaterial, inputEntities,
  generations, current, recordRequestFailure, recordCandidateFailure, commitResolvedDraft,
}) {
  if (!stagedRepairs.length) return { stale: false };
  let reviewOutcome = null;
  try {
    reviewOutcome = await reviewExtractionBatchPeople({
      groups: stagedRepairs.map(staged => ({
        memories: staged.inspected.output.memories, drafts: staged.inspected.validDrafts, indices: staged.inspected.validIndices,
        rawEntities: staged.inspected.entities, timeContext: staged.timeContext, entityBindings: staged.entityBindings,
      })),
      messages, contextWindows, participants: actors, personModel, language: personModel.language, generator, sourceMaterial,
      skipBindings: inputEntities, throwOnStalePersonModel: false, onReceipt: receipt => { if (receipt) generations.push(receipt); },
    });
    if (reviewOutcome.stale) {
      recordRequestFailure(current, 'Person evidence changed during extraction name review.');
      return { stale: true };
    }
  } catch (error) {
    assertEventSourceExecutionCurrent();
    if (!personModel.isCurrent()) {
      recordRequestFailure(current, 'Person evidence changed during extraction name review.');
      return { stale: true };
    }
    const affected = error.triggeredGroupIndices instanceof Set && error.triggeredGroupIndices.size
      ? error.triggeredGroupIndices : new Set(stagedRepairs.keys());
    for (const index of affected) {
      const staged = stagedRepairs[index];
      if (!staged) continue;
      staged.reviewError = error;
      recordCandidateFailure(staged.item, clean(error.message));
    }
  }
  for (const [stagedIndex, staged] of stagedRepairs.entries()) {
    if (staged.reviewError) continue;
    const reviewedGroup = reviewOutcome?.reviewed ? reviewOutcome.groups[stagedIndex] : null;
    const combinedFailures = [...(staged.inspected.failures || []), ...(reviewedGroup?.rejectedFailures || [])];
    const resolved = {
      output: { memories: reviewedGroup ? reviewedGroup.memories : staged.inspected.output.memories },
      entities: reviewedGroup ? reviewedGroup.updatedEntities : staged.inspected.entities,
      failures: combinedFailures,
      rejectedRefs: reviewedGroup?.rejectedRefs,
      validationError: staged.inspected.validationError || reviewedGroup?.rejectedFailures?.[0]?.error,
    };
    const error = commitResolvedDraft(staged.item, resolved, staged.previousDraft, { personModel });
    if (error) recordCandidateFailure(staged.item, clean(error.message),
      error.code === 'MEMORY_EXTRACTION_REPAIR_ALREADY_RETAINED' ? 'responseFeedback' : 'reason');
  }
  return { stale: false };
}
