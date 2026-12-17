import { createExtractionEntityHintReader } from './extraction-entity-hints.mjs';
import { reviewStagedRepairBatch } from './name-address-review.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { LONG_TERM_EXTRACTION_REPAIR_SCHEMA,
  inspectDecodedLongTermExtraction, decodeLongTermExtractionOutput, extractionEntityScope, extractionEntityDeclarationsFor, resolveExtractionSpeaker,
  extractionRepairModelSchema, readExtractionRepairResponse, decodeExtractionRepairOutput,
  parseExtractionRepairResultEnvelope, parseExtractionEntities, extractionOutputLanguage,
  extractionContextLanguage, createExtractionPersonModel, collectExtractionActors, mapExtractionDraft,
  formatExtractionEvidence } from '@suzu-memory/extraction';
import { assertEventSourceExecutionCurrent, DEFAULT_MEMORY_TIME_ZONE, sourceCalendarTimeKnown, sourceCalendarTimePrecision,
  calendarWeekdayLabel, formatCalendarTimestamp, isValidCalendarDate, UNKNOWN_CALENDAR_TIME,
  countModelTokens, modelRequestTokenBudget, runModelRequestBatches, modelRequestFailureKind, resolveModelOutput, truncatedModelReceipt, personModelTable, personModelTextInstruction } from '@suzu-memory/core';

const MAXIMUM_REPAIR_ATTEMPTS = 3;
const clean = value => String(value ?? '').trim();

export async function requestExtractionOutput(generator, request) {
  try {
    const receipt = await generator(request);
    // The task reader parses or recovers text before decoding its fields.
    const output = typeof receipt?.output === 'string' ? receipt.output : resolveModelOutput(request, receipt);
    return { generation: { ...receipt, output } };
  } catch (error) {
    if (!['MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT', 'MEMORY_OUTPUT_INVALID'].includes(error?.code)
      || !Object.hasOwn(error, 'rawOutput')) throw error;
    const { rawOutput, model, requestId, usage, durationMs, metadata } = error;
    return { generation: { output: rawOutput, model, requestId, usage, durationMs, metadata }, decodeError: error };
  }
}

function memoryDraft(memories, entities) {
  if (entities === undefined || (Array.isArray(entities) && !entities.length)) return { memories };
  return { memories, entities };
}

function restoreSavedCalendarPoint(point) {
  if (!Number.isInteger(point?.offset) || !['day', 'week', 'month', 'year'].includes(point.unit)) return point;
  const { unit, offset, ...fields } = point;
  return { ...fields, offset: `${offset}${unit}` };
}

function restoreSavedCalendarTime(memory) {
  const time = restoreSavedCalendarPoint(memory?.time);
  const through = restoreSavedCalendarPoint(time?.through);
  if (time === memory?.time && through === time?.through) return memory;
  return { ...memory, time: { ...time, ...(through && { through }) } };
}

// Older saved tasks put the candidate directly on the task item.
function repairCandidate(item, resumeSavedDrafts) {
  const evidenceSourceRefs = item.evidenceSourceRefs ?? item.candidate?.sourceRefs;
  const stored = item.draft ?? (Object.hasOwn(item, 'rawOutput')
    ? { rebuildFromEvidence: true }
    : memoryDraft([item.candidate], item.entities));
  const { rawOutput, partial, ...draft } = stored;
  if (resumeSavedDrafts && Array.isArray(draft.memories)) draft.memories = draft.memories.map(restoreSavedCalendarTime);
  return {
    index: item.index,
    evidenceSourceRefs: Array.isArray(evidenceSourceRefs) ? evidenceSourceRefs : [],
    draft: Object.hasOwn(stored, 'rawOutput') ? { ...draft, rebuildFromEvidence: true } : draft,
    reason: item.reason,
    ...(item.repairField ? { repairField: item.repairField } : {}),
    ...(item.responseFeedback ? { responseFeedback: item.responseFeedback } : {}),
    ...(item.repairStatus === 'pending' ? { repairStatus: 'pending' } : {}),
    ...(item.acceptedMemories?.length ? { acceptedMemories: item.acceptedMemories } : {}),
  };
}

function acceptedMemory(memory) {
  const { title, confidence, importance, canonicalKey, stateLabel, actorRoles, entityMentions, entityScope, sourceRefs, ...claim } = memory;
  const roles = actorRoles.map(({ confidence, ...role }) => JSON.stringify(role)).sort();
  const entities = (entityMentions || []).map(({ ref, kind, name }) => [ref, kind, name]).sort();
  const fingerprint = createHash('sha256').update(JSON.stringify([claim, roles, entities, [...sourceRefs].sort()])).digest('hex');
  return { fingerprint, content: memory.content, sourceRefs };
}

function acceptedInScope({ sourceRefs }, references) {
  return Array.isArray(sourceRefs) && sourceRefs.length > 0 && sourceRefs.every(ref => references.has(ref));
}

function repairSourceWindows(candidates, messages) {
  const windowByRef = new Map(messages.map(message => [message.memoryRef, clean(message.archiveWindowId)]));
  const allWindows = [...new Set(windowByRef.values())];
  return new Map(candidates.map(item => {
    const windows = [...new Set(item.evidenceSourceRefs.filter(ref => windowByRef.has(ref)).map(ref => windowByRef.get(ref)))];
    // The initial references set the boundary. A draft can change across attempts.
    return [item.index, windows.length ? windows : allWindows];
  }));
}

function nextRepairDraft(item, memories, suppliedEntities, inputEntities) {
  const updates = extractionEntityDeclarationsFor(memories, suppliedEntities);
  if (!Array.isArray(updates)) return memoryDraft(memories, updates);
  const previous = extractionEntityDeclarationsFor(memories, item.draft.entities, inputEntities);
  if (!Array.isArray(previous)) return memoryDraft(memories, updates.length ? updates : previous);
  const suppliedRefs = new Set(updates.map(entity => entity.ref));
  return memoryDraft(memories, [
    ...previous.filter(entity => !suppliedRefs.has(entity.ref)),
    ...updates,
  ]);
}

function repairsEvidenceOnly(item) {
  return item.repairField === 'sourceRefs' && item.draft.memories?.length === 1 && !item.draft.rebuildFromEvidence;
}

function repairDraftForModel(item) {
  if (!repairsEvidenceOnly(item)) return item.draft;
  const memory = item.draft.memories[0];
  const category = memory.category ?? memory.classification?.category;
  const target = Object.hasOwn(memory, 'target') ? memory.target : memory.classification?.target;
  const { content, subject, actors, reality, evidenceMode, temporalState, time } = memory;
  return memoryDraft([{ category, ...(target !== undefined && { target }), content, subject, actors, reality, evidenceMode, temporalState, time }],
    item.draft.entities);
}

export function selectCurrentRepairCandidates(state, { evidence, scoped }) {
  const originalRefs = new Set(state.messages.map(message => message.memoryRef));
  const available = [], deferred = [], rejected = [];
  for (const value of state.candidates) {
    const item = repairCandidate(value);
    const original = item.evidenceSourceRefs.filter(ref => originalRefs.has(ref));
    let outsideScope = false;
    const keep = refs => {
      const known = (Array.isArray(refs) ? refs : []).filter(ref => originalRefs.has(ref));
      const required = known.length ? known : original.length ? original : [...originalRefs];
      if (!required.length || required.some(ref => !evidence.has(ref))) return false;
      outsideScope ||= required.some(ref => !scoped.has(ref));
      return true;
    };
    if (Array.isArray(item.draft.memories)) {
      const memories = item.draft.memories.filter(memory => keep(memory?.sourceRefs));
      const rebuild = item.draft.rebuildFromEvidence && keep(original);
      if (memories.length !== item.draft.memories.length || item.draft.rebuildFromEvidence && !rebuild) {
        rejected.push({ index: item.index, reason: 'Original source changed or was withdrawn.' });
        item.draft = {
          ...(memories.length ? memoryDraft(memories, extractionEntityDeclarationsFor(memories, item.draft.entities)) : {}),
          ...(rebuild && { rebuildFromEvidence: true }),
        };
      }
      if (!memories.length && !rebuild) continue;
    } else if (!keep(original)) {
      rejected.push({ index: item.index, reason: 'Original source changed or was withdrawn.' });
      continue;
    }
    item.evidenceSourceRefs = original.filter(ref => evidence.has(ref));
    if (!item.evidenceSourceRefs.length && item.draft.memories) {
      item.evidenceSourceRefs = [...new Set(item.draft.memories.flatMap(memory => memory?.sourceRefs || []))].filter(ref => evidence.has(ref));
    }
    if (item.acceptedMemories) {
      item.acceptedMemories = item.acceptedMemories.filter(memory => acceptedInScope(memory, evidence))
        .map(memory => outsideScope || acceptedInScope(memory, scoped) ? memory : { fingerprint: memory.fingerprint, sourceRefs: memory.sourceRefs });
    }
    (outsideScope ? deferred : available).push(item);
  }
  return { available, deferred, rejected };
}

export async function repairExtractionCandidates({ state, generator, repository, sourceMaterial, sourceIsCurrent, contextIsCurrent,
  resumeSavedDrafts = false, initialMemories = [] }) {
  const timeZone = state.timeZone || DEFAULT_MEMORY_TIME_ZONE;
  const windowLanguages = new Map([...Map.groupBy(state.messages, message => clean(message.archiveWindowId))]
    .map(([id, messages]) => [id, extractionContextLanguage(messages)]));
  const sources = state.messages.map(message => {
    const outputLanguage = windowLanguages.get(clean(message.archiveWindowId));
    return message.outputLanguage === outputLanguage ? message : { ...message, outputLanguage };
  });
  const participants = (state.participants || []).map(({ actorRole, actorKey, name, aliases, temporary }) =>
    ({ actorRole, actorKey, name, aliases: aliases || [], ...(temporary ? { temporary: true } : {}) }));
  const owner = participants.find(person => person.actorRole === 'agent' && !person.temporary);
  const user = participants.find(person => person.actorRole === 'user' && !person.temporary);
  const agentId = state.agentId || owner?.actorKey || 'agent';
  const preparePeople = (messages, contextWindows, language = extractionContextLanguage(messages)) => {
    const all = [...messages, ...contextWindows.flatMap(window =>
      [...window.previousContextMessages, ...window.continuationGuidanceMessages]
        .map(message => ({ ...message, archiveWindowId: window.id })))];
    const actors = collectExtractionActors(all, { agentId, companionId: owner?.actorKey, companionName: owner?.name,
      primaryUserId: user?.actorKey, primaryUserName: user?.name });
    const readEntityHints = repository && createExtractionEntityHintReader(repository, agentId);
    return { actors, personModel: createExtractionPersonModel(repository, agentId, all, actors, readEntityHints, language) };
  };
  const formatRepairTimestamp = message => {
    const known = sourceCalendarTimeKnown({ ...message, metadata: message.sourceMetadata || message.metadata });
    const precision = sourceCalendarTimePrecision({ ...message, metadata: message.sourceMetadata || message.metadata });
    if (!known || precision === 'none' || message.timestamp === UNKNOWN_CALENDAR_TIME) return UNKNOWN_CALENDAR_TIME;
    if (precision === 'date' || isValidCalendarDate(message.timestamp)) {
      const date = String(message.timestamp || message.occurredAt || '').trim();
      const weekday = calendarWeekdayLabel(date);
      return weekday ? `${date} (${weekday})` : date;
    }
    return message.timestamp;
  };
  const sourceMessage = (message, personModel, actors, { includeRef = true, includeWindow = false } = {}) => {
    const known = sourceCalendarTimeKnown({ ...message, metadata: message.sourceMetadata || message.metadata });
    const formattedKnownAt = known && message.knownAt && message.knownAt !== UNKNOWN_CALENDAR_TIME && message.knownAt !== message.occurredAt
      ? message.knownAt : '';
    return {
      ...(includeRef ? { ref: message.memoryRef } : {}),
      ...(includeWindow && message.archiveWindowLabel ? { window: message.archiveWindowLabel } : {}),
      speaker: personModel.reference(resolveExtractionSpeaker(message, actors), message) || message.speaker,
      timestamp: formatRepairTimestamp(message),
      ...(formattedKnownAt ? { knownAt: formattedKnownAt } : {}),
      ...(message.worldFrame || message.worldId ? { world: { frame: message.worldFrame || 'unknown', id: message.worldId || 'primary' } } : {}),
      text: message.text,
    };
  };
  const declarations = new Map(parseExtractionEntities(state.entities).map(entity => [entity.ref, entity]));
  const entityScope = state.entityScope || extractionEntityScope(sources);
  const alreadyValid = initialMemories.map(acceptedMemory);
  const candidates = state.candidates.map(value => {
    const item = repairCandidate(value, resumeSavedDrafts);
    return { ...item, draft: mapExtractionDraft(item.draft, null) };
  });
  const windowsByIndex = repairSourceWindows(candidates, sources);
  const windowByRef = new Map(sources.map(message => [message.memoryRef, clean(message.archiveWindowId)]));
  const acceptedFingerprints = new Set([...(state.acceptedFingerprints || []), ...alreadyValid.map(memory => memory.fingerprint)]);
  for (const item of candidates) {
    const refs = new Set(item.evidenceSourceRefs);
    const windows = new Set(windowsByIndex.get(item.index));
    const accepted = alreadyValid.filter(memory => refs.size
      ? memory.sourceRefs.some(ref => refs.has(ref)) : memory.sourceRefs.every(ref => windows.has(windowByRef.get(ref))));
    if (accepted.length) item.acceptedMemories = [...new Map([...(item.acceptedMemories || []), ...accepted]
      .map(memory => [memory.fingerprint, memory])).values()];
    for (const memory of item.acceptedMemories || []) acceptedFingerprints.add(memory.fingerprint);
  }
  const pending = new Map(candidates.map(item => [item.index, item]));
  const labels = new Map(sources.filter(message => message.archiveWindowLabel)
    .map(message => [clean(message.archiveWindowId), message.archiveWindowLabel]));
  const selectMaterial = (items, checkedMaterial) => {
    const windows = new Set(items.flatMap(item => windowsByIndex.get(item.index)));
    return {
      messages: (checkedMaterial?.messages ?? sources).filter(message => windows.has(clean(message.archiveWindowId))
        && (checkedMaterial || !sourceIsCurrent || sourceIsCurrent(message))),
      contextWindows: (checkedMaterial?.contextWindows ?? state.contextWindows ?? []).filter(window => windows.has(clean(window.id))).flatMap(window => {
        if (checkedMaterial || !contextIsCurrent) return [window];
        const previousContextMessages = window.previousContextMessages.filter(contextIsCurrent);
        const continuationGuidanceMessages = window.continuationGuidanceMessages.filter(contextIsCurrent);
        return previousContextMessages.length || continuationGuidanceMessages.length
          ? [{ ...window, previousContextMessages, continuationGuidanceMessages }] : [];
      }),
    };
  };
  const repaired = [], rejected = [], failures = [], requestFailures = [], generations = [];
  const recordCandidateFailure = (item, reason, field = 'responseFeedback') => {
    item[field] = reason;
    failures.push({ index: item.index, stage: 'repair', reason });
  };
  let returnedCount = 0, recoveredCount = 0;
  let sourceInvalidated = false;
  // Older saved drafts can still contain legacy time or evidence fields.
  const decodeSavedDraft = (draft, messages) => decodeLongTermExtractionOutput(draft, { messages, timeZone, discardLegacyTimeEvidence: true });
  const recordDeclarations = (target, memories) => {
    for (const { ref, kind, name, aliases, evidence, temporary } of memories.flatMap(memory => memory.entityMentions || [])) {
      if (temporary) continue;
      target.set(ref, { ref, kind, name, aliases, ...(evidence && { evidence: { sourceRef: evidence.fragmentRef || evidence.sourceRef, quote: evidence.quote } }) });
    }
  };
  const commitResolvedDraft = (item, { output, entities, failures, validationError, rejectedRefs }, previousDraft, { personModel }) => {
    if (!output) return validationError;
    const { memories } = output;
    const confirmedEntities = memories.flatMap(memory => memory.entityMentions || []);
    recordDeclarations(declarations, memories);
    const before = repaired.length;
    if (memories.length) {
      const accepted = new Map((item.acceptedMemories || []).map(memory => [memory.fingerprint, memory]));
      for (const memory of memories) {
        const entry = acceptedMemory(memory);
        if (acceptedFingerprints.has(entry.fingerprint)) continue;
        repaired.push(memory);
        accepted.set(entry.fingerprint, entry);
        acceptedFingerprints.add(entry.fingerprint);
      }
      item.acceptedMemories = [...accepted.values()];
    }
    if (previousDraft && memories.length && repaired.length === before && !failures.length) {
      item.draft = previousDraft;
      return Object.assign(new Error('Repair returned only memories already retained from this candidate.'),
        { code: 'MEMORY_EXTRACTION_REPAIR_ALREADY_RETAINED' });
    }
    if (failures.length) {
      if (memories.length) {
        const unresolved = failures.map(({ candidate }) => candidate);
        const confirmedRefs = new Set(confirmedEntities.map(entity => entity.ref));
        item.draft = mapExtractionDraft(memoryDraft(unresolved, extractionEntityDeclarationsFor(unresolved, entities, confirmedRefs)), personModel);
      } else if (rejectedRefs?.size && Array.isArray(item.draft?.entities)) {
        const remainingEntities = item.draft.entities.filter(entity => !rejectedRefs.has(entity?.ref));
        const { entities: _oldEntities, ...restDraft } = item.draft;
        item.draft = remainingEntities.length ? { ...restDraft, entities: remainingEntities } : restDraft;
      }
      if (failures.length !== 1 || failures[0].error.repairField !== item.repairField) delete item.repairField;
      return validationError || new Error(item.reason);
    }
    recoveredCount++;
    pending.delete(item.index);
  };
  const resolveDraft = (item, draft, previousDraft, { messages, actors, personModel }) => commitResolvedDraft(item,
    inspectDecodedLongTermExtraction(draft, { messages, timeZone, participants: actors, personModel, agentId, entityScope,
      promptLanguage: personModel.language }, declarations),
    previousDraft, { personModel });
  if (resumeSavedDrafts) {
    for (const item of candidates) {
      if (item.repairStatus === 'pending' || !item.draft.memories?.length) continue;
      const { messages, contextWindows } = selectMaterial([item]);
      const packet = preparePeople(messages, contextWindows);
      const saved = mapExtractionDraft(item.draft, packet.personModel, { toWire: true });
      const error = resolveDraft(item, decodeSavedDraft(saved, messages), undefined, { messages, ...packet });
      if (error) item.reason = clean(error.message);
    }
  }
  const prepareBatch = (current, checkedMaterial, inputEntities) => {
    const { messages, contextWindows } = selectMaterial(current, checkedMaterial);
    const language = extractionContextLanguage(messages);
    const instruction = (zh, en) => language === 'en' ? en : zh;
    const { actors, personModel } = preparePeople(messages, contextWindows, language);
    const hasTemporary = actors.some(person => person.temporary);
    const visibleRefs = new Set(messages.map(message => message.memoryRef));
    const multipleWindows = new Set(messages.map(message => clean(message.archiveWindowId))).size > 1;
    const evidenceOnly = current.every(repairsEvidenceOnly);
    const hasEvidenceRepair = evidenceOnly || current.some(repairsEvidenceOnly);
    const sameNameCandidates = evidenceOnly ? [] : personModel.sameNameCandidates(messages);
    const relationshipCandidates = evidenceOnly ? [] : [...new Map(messages.map(message => [clean(message.archiveWindowId), message.archiveWindowLabel]))]
      .flatMap(([id, window]) => [...personModel.relationshipComparisons(id).values()].map(({ display, memoryId }) => {
        personModel.hintMemoryIds.add(memoryId);
        return { ...display, ...(multipleWindows && { window }) };
      }));
    const drafts = current.map(item => {
      const sourceWindows = multipleWindows ? windowsByIndex.get(item.index).map(id => labels.get(id)).filter(Boolean) : [];
      const allowedWindows = new Set(windowsByIndex.get(item.index));
      const acceptedMemories = repairsEvidenceOnly(item) ? [] : (item.acceptedMemories || [])
        .filter(memory => typeof memory.content === 'string' && acceptedInScope(memory, visibleRefs)
          && memory.sourceRefs.every(ref => allowedWindows.has(windowByRef.get(ref))))
        .map(({ content, sourceRefs }) => ({ content, sourceRefs }));
      return { candidateIndex: item.index, draft: mapExtractionDraft(repairDraftForModel(item), personModel, { toWire: true }),
        ...(repairsEvidenceOnly(item) ? { repairField: item.repairField } : {}),
        ...(sourceWindows.length ? { sourceWindows } : {}), validationError: item.reason,
        ...(acceptedMemories.length ? { acceptedMemories } : {}),
        ...(item.responseFeedback ? { responseFeedback: item.responseFeedback } : {}) };
    });
    const sourceMessages = messages.map(message => sourceMessage(message, personModel, actors, { includeWindow: multipleWindows }));
    const input = { outputLanguage: extractionOutputLanguage(language),
      timeZone, memoryOwner: personModel.reference(actors.find(person => person.actorRole === 'agent')) || '',
      ...(inputEntities.size ? { entities: [...inputEntities.values()] } : {}),
      candidates: drafts,
      sourceMessages,
      ...(contextWindows.length ? { contextWindows: contextWindows.map(window => ({
        ...(multipleWindows ? { window: window.label } : {}),
        previousContextMessages: window.previousContextMessages.map(message => sourceMessage(message, personModel, actors, { includeRef: false })),
        continuationGuidanceMessages: window.continuationGuidanceMessages.map(message => sourceMessage(message, personModel, actors, { includeRef: false })),
      })) } : {}),
      ...personModelTable(personModel),
      ...(sameNameCandidates.length && { sameNameCandidates }),
      ...(relationshipCandidates.length && { relationshipCandidates }),
    };
    return { messages, contextWindows, actors, personModel,
      estimatedOutputTokens: 32 + drafts.reduce((total, { draft, repairField }) => total
        + (repairField ? 96 : Math.max(384, countModelTokens(JSON.stringify(draft)) + 128)), 0),
      request: {
        input: JSON.stringify(input),
        ...(!evidenceOnly && { modelInput: JSON.stringify({ ...input, sourceMessages: sourceMessages.map(message => ({
          ...message, text: formatExtractionEvidence(message.text, message.ref),
        })) }) }),
        promptLanguage: language,
        systemPrompt: (evidenceOnly ? [
          instruction('为每个 candidateIndex 从 sourceMessages 选出支持整条记忆的原话编号，返回 repaired 和 sourceRefs。只返回编号，不重写记忆或补充事实。',
            'For each candidateIndex, select sourceMessages that support the entire memory and return repaired with sourceRefs. Return references only.'),
          multipleWindows && instruction('引用候选 sourceWindows 内同一窗口的原话。',
            'Select evidence from one window listed in the candidate’s sourceWindows.'),
          instruction('缺少支持整条记忆的原话时返回 rejected 和原因。依据尚不确定时返回 pending 和原因。',
            'Return rejected with a reason if the evidence does not support the entire memory. Use pending with a reason if support remains uncertain.'),
        ] : [
          instruction('根据 validationError 和输出契约修复草稿，每个 candidateIndex 返回一项。',
            'Repair each draft using validationError and the output contract. Return one result per candidateIndex.'),
          instruction('修复成功时用 repaired 返回修好的记忆。仅在没有可保留且有原话依据的记忆时用 rejected 并说明原因。问题仍未解决时用 pending 并说明原因。',
            'Use repaired for supported memories that have been fixed, rejected with a reason when no supported memory remains, and pending with a reason when the problem is unresolved.'),
          instruction('只修改解决报错和保持相关字段一致所需的字段。保留有依据的事实、人物和日期，以及原话中的否定、不确定性和适用条件。删除缺乏依据的细节，保留有原话依据的经历。',
            'Change only the fields needed to resolve the error and keep related fields consistent. Preserve supported facts, people, dates, negation, uncertainty, and conditions. Omit unsupported details and keep experiences supported by the source.'),
          instruction('用 sourceRefs 引用 sourceMessages 中支持本条记忆的原话。',
            'Use sourceRefs for the messages in sourceMessages that support the memory.'),
          hasEvidenceRepair && instruction('候选有 repairField 时，只返回该字段和结果状态。原话需要支持整条草稿。',
            'When repairField is present, return that field and the status. The selected evidence must support the entire draft.'),
          multipleWindows && instruction('使用候选 sourceWindows 内的原话，每条记忆只引用同一窗口。',
            'Cite one window listed in the candidate’s sourceWindows per memory.'),
          instruction('事项日期、截止日和可换算的相对日期写入 time，发言当天用 0day，前一天用 -1day。正文保留「之前」「最晚」及无法结构化的频率或条件。有多个备选日期或基准不明时，time 可省略或填 null。',
            'Put event dates, deadlines, and resolvable relative dates in time. Use 0day for the message date and -1day for the day before. Keep meanings like “before” or “by” and any remaining frequency or conditions in content. Omit time or use null for alternative dates or an unknown anchor.'),
          instruction('draft.memories 是当前待修的一组记忆，draft.entities 是随附的实体声明。需要时将独立事实拆成多条记忆。返回整组修复结果，保留已有的正确字段和所有有依据的拆分条目。',
            'Use draft.memories for the input group and draft.entities for its declarations. Return the whole supported group in the result’s memories array. Split independent facts as needed and preserve correct fields.'),
          drafts.some(item => item.acceptedMemories) && instruction('acceptedMemories 是已保留的拆分记忆。返回 draft 中仍待修且尚未保留的事实。',
            'acceptedMemories lists entries already retained. Return the remaining facts from this draft that still need repair.'),
          current.some(item => item.draft.rebuildFromEvidence) && instruction(
            'draft.rebuildFromEvidence 为 true 时，从该候选的原话重新提取有依据的事项结果、实际进展和人物事实。',
            'When draft.rebuildFromEvidence is true, extract supported outcomes, concrete progress and facts about people directly from the candidate’s sourceMessages.'),
          current.some(item => item.responseFeedback) && instruction('responseFeedback 补充说明回包问题或待解决点。',
            'Use responseFeedback for remaining response issues.'),
          hasTemporary
            ? instruction(
              '正文中的已知持久（非临时）人物用 people 中的编号写成 ⟦P1⟧，人物字段填写 P1。relationships 的顺序为持有人、关系、对端。字面围栏和反斜线前加反斜线。引述原话时保留证据中的字面文字。',
              'Refer to persistent (non-temporary) people from the people table as ⟦P1⟧ in prose and P1 in structured person fields. Relationships list the holder, relation, and counterpart. Escape literal brackets and backslashes with a backslash. Preserve the wording of direct quotations.',
            )
            : personModelTextInstruction(language),
          hasTemporary && instruction(
            '人物表中标为「临时参与者」的角色仅在当前情境一次性出场。事件叙述（title、content）中需要提及该角色时直接写其字面名称，不使用 ⟦P*⟧；仅为持久人物、事件主体或世界对象建立记忆，不将临时参与者用作 subject（即使其主动发言或自报姓名）、actors、target 或 entities 中的实体声明。',
            'People labeled "Temporary participant" in the people table appear only once in this setting. Mention them by literal name in title or content when relevant without using ⟦P*⟧. Keep memory subjects (even when a temporary participant speaks or states their own name), structured actors, targets, and entities declarations for persistent people or non-temporary targets.',
          ),
          sameNameCandidates.length && instruction('按 sameNameCandidates 对应的原话和人物关系选择 P 编号。归属未明时，正文保留字面称呼，人物字段填写 name。',
            'Use the evidence and relationships for sameNameCandidates to choose a P reference. If uncertain, keep the literal name in prose and use name in the person field.'),
          instruction(
            hasTemporary
              ? 'P 编号取自主证据所在窗口及其提供的上下文，按人物所属世界使用。现实对话里的梦境、假设和故事按叙事世界记录，其中的现实来源持久人物用该窗口的 P 编号，新角色按原话声明。'
              : 'P 编号取自主证据所在窗口及其提供的上下文，按人物所属世界使用。现实对话里的梦境、假设和故事按叙事世界记录，其中的现实来源人物用该窗口的 P 编号，新角色按原话声明。',
            hasTemporary
              ? 'Use P references from the primary evidence window and its supplied context, in the world each person belongs to. Keep the world of a dream, hypothetical, or story told in real dialogue. Use that window’s P references for the persistent real people in the source and declare new characters from the quoted evidence.'
              : 'Use P references from the primary evidence window and its supplied context, in the world each person belongs to. Keep the world of a dream, hypothetical, or story told in real dialogue. Use that window’s P references for the real people in the source and declare new characters from the quoted evidence.',
          ),
          instruction(
            hasTemporary
              ? '同一窗口内沿用 entities 中的 E 编号。新持久人物的 evidence 引用姓名或称谓所在消息，quote 逐字抄写。重名或重复出现时，用 M0042.2 这样的片段编号及包含姓名或称谓的唯一短引文。正文用姓名或称谓，结构化人物字段用 E 编号。'
              : '同一窗口内沿用 entities 中的 E 编号。新人物的 evidence 引用姓名或称谓所在消息，quote 逐字抄写。重名或重复出现时，用 M0042.2 这样的片段编号及包含姓名或称谓的唯一短引文。正文用姓名或称谓，结构化人物字段用 E 编号。',
            hasTemporary
              ? 'Reuse E references from entities in the same window. Cite the source of a new persistent person’s name or form of address and quote it verbatim. For repeated names or forms of address, use a fragment such as M0042.2 with a unique short quotation containing the name. Use the name in prose and the E reference in structured person fields.'
              : 'Reuse E references from entities in the same window. Cite the source of a new person’s name or form of address and quote it verbatim. For repeated names or forms of address, use a fragment such as M0042.2 with a unique short quotation containing the name. Use the name in prose and the E reference in structured person fields.',
          ),
          contextWindows.length && instruction('使用只读的 contextWindows 理解指代。', 'Use contextWindows to resolve references.'),
        ]).filter(Boolean).join('\n'),
        schema: LONG_TERM_EXTRACTION_REPAIR_SCHEMA,
        modelSchema: extractionRepairModelSchema(evidenceOnly ? 'evidence' : hasEvidenceRepair ? 'mixed' : 'drafts', language, { hasTemporary }),
        schemaName: 'long-term-memory-extraction-repair-v5',
        timeZone,
        decodeOutput: output => decodeExtractionRepairOutput(output, { messages, timeZone, personModel }),
      },
    };
  };
  const budget = modelRequestTokenBudget(generator);
  const previousOutcomes = new Map();
  const itemAttempts = new Map();
  const recordRequestFailure = (items, reason) => {
    const failure = { stage: 'repair', candidateIndices: items.map(item => item.index), reason };
    failures.push(failure);
    requestFailures.push(failure);
  };
  let work = [...pending.values()];
  while (work.length) {
    const nextRound = [];
    const enqueueRetry = items => {
      for (const item of items) {
        const attempts = itemAttempts.get(item.index) || 0;
        const outcome = { draft: item.draft, reason: item.reason, responseFeedback: item.responseFeedback,
          acceptedMemories: (item.acceptedMemories || []).map(memory => memory.fingerprint) };
        const stalled = isDeepStrictEqual(outcome, previousOutcomes.get(item.index));
        previousOutcomes.set(item.index, outcome);
        if (stalled) {
          failures.push({ index: item.index, stage: 'repair', reason: 'Repair repeated the same draft and reason.' });
          continue;
        }
        if (attempts + 1 < MAXIMUM_REPAIR_ATTEMPTS) {
          itemAttempts.set(item.index, attempts + 1);
          nextRound.push(item);
        }
      }
    };
    let checkedMaterial, batchInputEntities;
    await runModelRequestBatches(work, {
      budget,
      itemKey: item => item.index,
      refresh(items) {
        checkedMaterial = selectMaterial(items);
        // Interpret references against the bindings supplied with this request.
        batchInputEntities = new Map(declarations);
        if (!sourceIsCurrent) return items;
        const currentRefs = new Set(checkedMaterial.messages.map(message => message.memoryRef));
        const selection = selectCurrentRepairCandidates({ ...state, candidates: items }, { evidence: currentRefs, scoped: currentRefs });
        for (const item of items) pending.delete(item.index);
        for (const item of selection.available) pending.set(item.index, item);
        if (selection.rejected.length) {
          sourceInvalidated = true;
          rejected.push(...selection.rejected);
        }
        return selection.available;
      },
      prepare: batch => ({ ...prepareBatch(batch, checkedMaterial, batchInputEntities), inputEntities: batchInputEntities }),
      async send({ items: current, request, messages, contextWindows, actors, personModel, inputEntities }) {
        const material = typeof sourceMaterial === 'function'
          ? sourceMaterial({ messages, contextWindows, memoryIds: [...personModel.hintMemoryIds] }) : sourceMaterial;
        if (material) request.sourceMaterial = material;
        let response, decodeError, truncatedError = null;
        try {
          ({ generation: response, decodeError } = await requestExtractionOutput(generator, request));
        } catch (error) {
          assertEventSourceExecutionCurrent();
          const partialReceipt = truncatedModelReceipt(request, error);
          if (partialReceipt) {
            truncatedError = error;
            response = partialReceipt;
          } else {
            generations.push({ ...(error.model ? { model: error.model, requestId: error.requestId } : {}),
              usage: error.usage, durationMs: error.durationMs, metadata: error.metadata });
            if (modelRequestFailureKind(error) === 'output') {
              return { committed: 0, remaining: current, reason: 'output-truncated', error };
            }
            recordRequestFailure(current, clean(error.message));
            return { remaining: [] };
          }
        }

        assertEventSourceExecutionCurrent();
        if (!personModel.isCurrent()) {
          recordRequestFailure(current, 'Person evidence changed during extraction repair.');
          return { remaining: [] };
        }
        generations.push(response);
        const truncated = Boolean(truncatedError || response?.metadata?.outputTruncated);
        const maxTokensFailure = message => truncatedError || Object.assign(new Error(message), {
          code: 'MAX_TOKENS', model: response.model, requestId: response.requestId,
          usage: response.usage, durationMs: response.durationMs, metadata: response.metadata,
        });
        let output;
        try {
          if (truncatedError) {
            output = readExtractionRepairResponse(resolveModelOutput(request, response));
          } else {
            output = readExtractionRepairResponse(response.output);
            if (decodeError || typeof response.output === 'string') output = resolveModelOutput(request, { ...response, output });
          }
        } catch (error) {
          if (truncated) {
            return { committed: 0, remaining: current, reason: 'output-truncated',
              error: maxTokensFailure(clean(error.message) || 'Extraction repair output was truncated.') };
          }
          const reason = clean((decodeError || error).message);
          for (const item of current) item.responseFeedback = reason;
          failures.push({ stage: 'repair', reason });
          enqueueRetry(current);
          return { remaining: [] };
        }
        returnedCount += output.results.length;
        const requested = new Map(current.map(item => [item.index, item]));
        const counts = new Map();
        for (const result of output.results) counts.set(result?.candidateIndex, (counts.get(result?.candidateIndex) || 0) + 1);
        const stagedRepairs = [];
        const stagedDeclarations = new Map(declarations);
        for (const result of output.results) {
          const item = requested.get(result?.candidateIndex);
          if (!item) {
            failures.push({ index: result?.candidateIndex, stage: 'repair', reason: 'Unrequested candidateIndex.' });
            continue;
          }
          if (counts.get(item.index) !== 1) {
            recordCandidateFailure(item, 'Duplicate candidateIndex in repair response.');
            continue;
          }
          let envelope;
          try { envelope = parseExtractionRepairResultEnvelope(result); }
          catch (error) {
            recordCandidateFailure(item, clean(error.message));
            continue;
          }
          if (envelope.status === 'pending') {
            item.repairStatus = 'pending';
            recordCandidateFailure(item, envelope.reason);
            continue;
          }
          if (envelope.status === 'rejected') {
            rejected.push({ index: item.index, reason: envelope.reason });
            pending.delete(item.index);
            continue;
          }
          const previousDraft = item.draft;
          const evidenceOnly = repairsEvidenceOnly(item);
          if (evidenceOnly) {
            const sourceRefs = envelope.sourceRefs ?? (envelope.memories?.length === 1 ? envelope.memories[0].sourceRefs : null);
            if (!sourceRefs) {
              recordCandidateFailure(item, 'Extraction evidence repair requires sourceRefs for the existing draft.');
              continue;
            }
            const { evidence: ignored, ...memory } = item.draft.memories[0];
            item.draft = mapExtractionDraft({ ...item.draft, memories: [{ ...memory, sourceRefs }] }, personModel, { toWire: true });
          } else {
            if (!envelope.memories) {
              recordCandidateFailure(item, 'This extraction repair requires a corrected memory.');
              continue;
            }
            item.draft = nextRepairDraft(item, envelope.memories, output.entities, inputEntities);
          }
          delete item.responseFeedback;
          delete item.repairStatus;
          const selected = selectMaterial([item]);
          const draft = item.draft;
          item.draft = mapExtractionDraft(draft, personModel);
          // A new citation can also supply the calendar anchor for an older saved draft.
          const decoded = evidenceOnly && resumeSavedDrafts ? decodeSavedDraft(draft, selected.messages) : draft;
          const timeContext = { messages: selected.messages, timeZone, participants: actors, personModel, agentId, entityScope,
            promptLanguage: personModel.language };
          const entityBindings = new Map(stagedDeclarations);
          const inspected = inspectDecodedLongTermExtraction(decoded, timeContext, entityBindings);
          if (!inspected.output) { recordCandidateFailure(item, clean(inspected.validationError.message), 'reason'); continue; }
          recordDeclarations(stagedDeclarations, inspected.output.memories);
          stagedRepairs.push({ item, previousDraft, decoded, selected, timeContext, entityBindings, inspected, reviewError: null });
        }
        if ((await reviewStagedRepairBatch({ stagedRepairs, messages, contextWindows, actors, personModel, generator,
          sourceMaterial: material, inputEntities, generations, current, recordRequestFailure, recordCandidateFailure, commitResolvedDraft })).stale) {
          return { remaining: [] };
        }
        if (truncated) {
          const omitted = current.filter(item => !counts.has(item.index));
          const failedReturned = current.filter(item => counts.has(item.index) && pending.has(item.index));
          const committed = current.filter(item => !pending.has(item.index)).length;
          if (failedReturned.length) enqueueRetry(failedReturned);
          if (!omitted.length) return { remaining: [] };
          return { committed, remaining: omitted, reason: 'output-truncated',
            error: maxTokensFailure('Extraction repair output was truncated.') };
        }
        for (const item of current) if (!counts.has(item.index)) {
          recordCandidateFailure(item, 'Repair response omitted this candidateIndex.');
        }
        enqueueRetry(current.filter(item => pending.has(item.index)));
        return { remaining: [] };
      },
      onFailure(items, error) {
        assertEventSourceExecutionCurrent();
        recordRequestFailure(items, clean(typeof error === 'string' ? error : error?.message));
      },
    });
    work = nextRound;
  }
  const remaining = [...pending.values()];
  const { messages: pendingMessages, contextWindows: pendingContexts } = selectMaterial(remaining);
  return { memories: repaired, recoveredCount,
    rejected, failures, returnedCount, generations, sourceInvalidated,
    state: remaining.length ? { candidates: remaining.map(item => ({ ...item, draft: mapExtractionDraft(item.draft, null) })), agentId, entityScope,
      ...(acceptedFingerprints.size ? { acceptedFingerprints: [...acceptedFingerprints] } : {}),
      ...(declarations.size ? { entities: [...declarations.values()] } : {}), messages: pendingMessages,
      ...(pendingContexts.length ? { contextWindows: pendingContexts } : {}),
      ...(requestFailures.length ? { requestFailures } : {}), participants, timeZone } : null };
}
