import { resolveCalendarArguments, calendarDateKey, decodePersonText, personTextEntityIds, slicePersonText, createPersonTextAccessor,
  executionEventSourceView, personModelTextInstruction, isPersonReference } from '@suzu-memory/core';
import { DEFAULT_RETRIEVAL_OPTIONS, fitRecallRecords, recallRecordLabel, createRecallPersonProjection, remapRecallRecordLinks } from '@suzu-memory/retriever';

const wording = language => (zh, en) => language === 'en' ? en : zh;
const invalid = message => Object.assign(new RangeError(message), { code: 'INVALID_MEMORY_QUERY' });

/** Each answer owns its searches, delivery positions and optional call limit. */
function memorySearchTool(language) {
  const say = wording(language);
  return Object.freeze({
    name: 'suzu_memory_search',
    description: say('检索此前对话中的人物、事件或原话。用 ⟦P1⟧ 引用人物。关系按持有人、关系、对端排列。有续文时沿用原参数。',
      'Search past conversations for people, events, or quotes. Cite people as ⟦P1⟧. Relationships list holder, relation, and counterpart. Repeat for a continuation.'),
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        query: { type: 'string', description: say('检索问题，保留原有时间措辞。', 'Search question, keeping its original time wording.') },
        date: { type: 'string', description: say('限定日历范围，如 2023、2023-05、2023-05-12 或 2023-05..2023-07。',
          'Filter by date or inclusive range, e.g. 2023, 2023-05, 2023-05-12, or 2023-05..2023-07.') },
        offset: { type: 'string', description: say('与 date 二选一。相对周期，如 -1day、0week、-1month 或 1year。',
          'Instead of date, use e.g. -1day, 0week, -1month, or 1year.') },
        order: { type: 'string', enum: ['latest', 'recent'], description: say('无日期范围时，用于查上次或最近。',
          'Last occurrence or recent activity without a date filter.') },
        topic: { type: 'string', description: say('指定日期范围内的检索主题。空字符串表示只查日期。',
          'Topic within the date range. Use an empty string to browse by date.') },
        limit: { type: 'integer', minimum: 1, maximum: 10,
          description: say('返回条数。', 'Number of records.') },
        personRefs: { type: 'array', items: { type: 'string' },
          description: say('首次检索省略。后续仅填本次回答已返回的 people 表编号，如 P1。',
            'Omit on the first search. Then use only IDs from people returned in this answer, e.g. P1.') },
        anchors: { type: 'array', maxItems: 3, items: { type: 'string' },
          description: say('沿返回的记忆编号查关联，如 m1。', 'Follow returned memory references, e.g. m1.') },
      }, required: ['query'],
    },
  });
}
export const MEMORY_SEARCH_TOOL = memorySearchTool('zh');
const ENGLISH_MEMORY_SEARCH_TOOL = memorySearchTool('en');

// Translate model input into the service's structured time format. Keep the legacy
// calendar selectors available to callers without advertising them to every reader.
function calendarPoint({ date, offset, weekday, month, day, boundary } = {}) {
  const point = typeof date === 'string' && date.trim() ? { date: date.trim().replace(/\s*\.\.\s*/u, '..') }
    : typeof offset === 'string' && offset.trim() ? { offset: offset.trim().toLowerCase() } : null;
  if (!point) return null;
  const selectors = point.date ? {} : { weekday, month, day };
  for (const [key, value] of Object.entries(selectors)) {
    if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/u.test(value.trim()))) point[key] = Number(value);
  }
  if (boundary === 'start' || boundary === 'end') point.boundary = boundary;
  return point;
}

function validateTopic(value, say) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw invalid(say('topic 应为字符串。', 'topic must be a string.'));
  }
  if (value.length > 2000) {
    throw invalid(say('topic 不能超过 2000 字符。', 'topic must have at most 2,000 characters.'));
  }
  return value.trim();
}

function searchToolTime({ time, date, offset, order, topic }, anchor, say) {
  const legacy = typeof time === 'string' ? { date: time } : time;
  const legacyTopic = legacy && typeof legacy === 'object' ? validateTopic(legacy.topic, say) : undefined;
  const topTopic = validateTopic(topic, say);
  const searchTopic = topic !== undefined ? topTopic : legacyTopic;
  const input = { ...legacy, ...(date != null && { date }), ...(offset != null && { offset }) };
  const point = calendarPoint(input);
  if (point?.date && calendarPoint({ offset: input.offset })) {
    throw invalid(say('date 与 offset 只能填写一个，请移除其中一个。', 'Choose either date or offset; remove the other.'));
  }
  const through = legacy?.through && calendarPoint(legacy.through);
  const range = point && resolveCalendarArguments(anchor, through ? { ...point, through } : point, { compact: true });
  if ((point && !range) || (legacy?.through != null && !through)) {
    throw invalid(say('请输入有效的日期、日期区间或偏移量，例如 2023-05..2023-07 或 -1month。',
      'Provide a valid date, range, or offset, such as 2023-05..2023-07 or -1month.'));
  }
  if (range) return { topic: searchTopic, date: range.startDate,
    ...(range.endDate !== range.startDate && { through: { date: range.endDate } }) };
  const ordering = order ?? legacy?.order;
  if (ordering === 'latest' || ordering === 'recent') {
    if (!anchor) {
      throw invalid(say('当前检索无日历基准，无法按相对时间范围或顺序筛选。',
        'Relative calendar ordering is unavailable without a calendar reference date.'));
    }
    return { topic: searchTopic, order: ordering };
  }
  return undefined;
}

const positive = (value, fallback, label) => {
  const number = Number(value ?? fallback);
  if (!Number.isSafeInteger(number) || number < 1) throw new RangeError(`${label} must be a positive integer.`);
  return number;
};

export function createMemoryAnswerProjection({ memory, sourceScope, signal, language = 'zh' } = {}) {
  const say = wording(language);
  let references = new Map();
  const sent = [];
  const quotations = new Map();
  let used = false;
  const read = callback => typeof memory?.withRepository === 'function' && memory.agentId
    ? memory.withRepository(repository => callback(repository, executionEventSourceView(repository, memory.agentId)),
      { readOnly: true, sourceScope, signal }) : callback(null, null);
  const assertCurrent = (repository, sourceView) => {
    for (const page of sent) {
      const replay = createRecallPersonProjection(repository, memory.agentId,
        { sourceView, at: page.at, references, speakerEntityId: page.speakerEntityId, language })(page.material);
      if (JSON.stringify(replay.people) !== page.people || JSON.stringify(replay.relationships) !== page.relationships) {
        throw Object.assign(new Error(say('回答使用的人物依据已更新。', 'The person information used in this answer has changed.')),
          { code: 'MEMORY_PERSON_VIEW_CHANGED' });
      }
    }
  };
  const project = (records, maximum, at, speakerEntityId, unfolded) => read((repository, sourceView) => {
    if (repository) assertCurrent(repository, sourceView);
    const render = repository ? createRecallPersonProjection(repository, memory.agentId,
      { sourceView, at, references, speakerEntityId, language }) : undefined;
    const fitted = fitRecallRecords(records, maximum, render, language, unfolded, quotations);
    for (const [key, runs] of fitted.newQuotations || []) quotations.set(key, runs);
    if (!repository) return fitted;
    if (fitted.references) references = fitted.references;
    if (fitted.records.length) used = true;
    const material = fitted.records.filter(record => record.document)
      .map(record => ({ record, value: slicePersonText(record.document, record.textOffset, record.nextOffset ?? record.document.text.length) }))
      .filter(part => part.value.personSpans.length);
    if (material.length) sent.push({ at, material, speakerEntityId,
      people: JSON.stringify(fitted.people), relationships: JSON.stringify(fitted.relationships) });
    return fitted;
  });
  const resolvePerson = ref => [...references].find(([, reference]) => reference === ref)?.[0];
  return { project, resolvePerson, get hasPersonRefs() { return references.size > 0; }, instruction: personModelTextInstruction(language),
    decode(text) {
      if (!used) return text;
      const value = decodePersonText(text, resolvePerson);
      return read((repository, sourceView) => {
        assertCurrent(repository, sourceView);
        if (!value.personSpans.length) return value.text;
        const typed = createPersonTextAccessor(value);
        const views = new Map(sent.flatMap(({ at, speakerEntityId, material }) => material.flatMap(({ record, value }) =>
          personTextEntityIds(value).map(id => [id, { world: record.world, at, speakerEntityId }]))));
        const parts = [];
        let offset = 0;
        for (const span of value.personSpans) {
          parts.push(value.text.slice(offset, span.start_utf16));
          const { world, at, speakerEntityId } = views.get(span.entity_id);
          const scoped = createRecallPersonProjection(repository, memory.agentId, { sourceView, at, speakerEntityId, language, bindUserRole: false });
          parts.push(scoped([{ record: { world }, value: typed.slice(span.start_utf16, span.end_utf16) }]).texts[0]);
          offset = span.end_utf16;
        }
        return parts.join('') + value.text.slice(offset);
      });
    },
    close() { sent.length = 0; references.clear(); quotations.clear(); used = false; },
  };
}

export function createMemorySearchSession({ memory, searchOptions = {}, maximumSearches = 6, answerProjection, language = 'zh',
  persistTrace = searchOptions.persistTrace ?? false,
  signal: ownerSignal = searchOptions.signal,
  maximumContextMemories = searchOptions.options?.maximumContextMemories
    ?? memory?.defaults?.retrieval?.maximumContextMemories ?? DEFAULT_RETRIEVAL_OPTIONS.maximumContextMemories,
  maximumContextChars = searchOptions.options?.maximumContextChars
    ?? memory?.defaults?.retrieval?.maximumContextChars ?? DEFAULT_RETRIEVAL_OPTIONS.maximumContextChars,
} = {}) {
  if (typeof memory?.search !== 'function') throw new TypeError('memory.search is required.');
  const maximumCalls = maximumSearches === Infinity ? Infinity : positive(maximumSearches, 6, 'maximumSearches');
  const maximumRecords = positive(maximumContextMemories, DEFAULT_RETRIEVAL_OPTIONS.maximumContextMemories, 'maximumContextMemories');
  const maximumChars = positive(maximumContextChars, DEFAULT_RETRIEVAL_OPTIONS.maximumContextChars, 'maximumContextChars');
  const requests = new Map(), deliveredQueries = new Set(), seen = new Set(), positions = new Map();
  const memoryIdsByReference = new Map(), referencesByMemoryId = new Map();
  const say = wording(language);
  const tool = language === 'en' ? ENGLISH_MEMORY_SEARCH_TOOL : MEMORY_SEARCH_TOOL;
  const projection = answerProjection || createMemoryAnswerProjection({ memory, sourceScope: searchOptions.sourceScope, signal: ownerSignal, language });
  let closedReason;
  const stats = { calls: 0, searches: 0, duplicateQueries: 0, duplicateRecords: 0,
    emittedRecords: 0, emittedChars: 0 };
  const remaining = () => ({ searches: Math.max(0, maximumCalls - stats.calls) });
  const notice = (status, value, result) => {
    const text = value.slice(0, maximumChars);
    stats.emittedChars += text.length;
    return { status, text, memoryIds: [], records: [], ...(result && { result }), remaining: remaining() };
  };
  const close = (reason = new DOMException('Memory search session closed.', 'AbortError')) => {
    if (closedReason) return;
    closedReason = reason;
    for (const request of requests.values()) request.controller.abort(reason);
    requests.clear(); deliveredQueries.clear();
    projection.close(); seen.clear(); positions.clear(); memoryIdsByReference.clear(); referencesByMemoryId.clear();
    ownerSignal?.removeEventListener('abort', onOwnerAbort);
  };
  const onOwnerAbort = () => close(ownerSignal.reason);
  if (ownerSignal?.aborted) close(ownerSignal.reason);
  else ownerSignal?.addEventListener('abort', onOwnerAbort, { once: true });
  async function waitFor(request, signal) {
    request.users++;
    let onAbort;
    try {
      signal?.throwIfAborted();
      return await (signal ? Promise.race([request.promise, new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      })]) : request.promise);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (--request.users === 0 && !request.settled) request.controller.abort(
        new DOMException('No callers remain for this search.', 'AbortError'));
    }
  }
  function parseArguments(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw invalid(say('工具参数应为包含 query 的对象。', 'Provide an object with a query field.'));
    }
    const query = typeof args?.query === 'string' ? args.query.trim() : '';
    if (!query || query.length > 2000) throw invalid(say('query 应为 1—2000 字符。', 'query must have 1 to 2,000 characters.'));
    const rawAnchors = args.anchors === undefined ? [] : Array.isArray(args.anchors) ? args.anchors : [args.anchors];
    const anchors = [...new Set(rawAnchors.map(ref => {
      const normalized = typeof ref === 'string' ? ref.trim() : '';
      if (!normalized) {
        throw invalid(say('anchors 只能使用本次回答已返回的记忆编号，例如 m1。', 'Use references already returned in this answer, such as m1, in anchors.'));
      }
      return normalized;
    }))];
    if (anchors.length > 3) {
      throw invalid(say('anchors 最多填写 3 个记忆编号。', 'anchors may contain at most 3 memory references.'));
    }
    if (anchors.some(reference => !memoryIdsByReference.has(reference))) {
      throw invalid(say('anchors 只能使用本次回答已返回的记忆编号，例如 m1。', 'Use references already returned in this answer, such as m1, in anchors.'));
    }
    const refs = args.personRefs === undefined ? [] : Array.isArray(args.personRefs) ? args.personRefs : [args.personRefs];
    const premature = stats.calls === 0 && projection.hasPersonRefs === false
      && refs.every(ref => typeof ref === 'string' && isPersonReference(ref.trim()));
    const personEntityIds = premature ? [] : [...new Set(refs.map(ref => {
      const id = typeof ref === 'string' && ref.trim() && projection.resolvePerson(ref.trim());
      if (!id) throw invalid(say('personRefs 只能使用本次回答已返回的人物编号，例如 P1。',
        'Use person references already returned in this answer, such as P1, in personRefs.'));
      return id;
    }))].sort();
    validateTopic(args.topic, say);
    const now = searchOptions.now === undefined ? new Date() : searchOptions.now;
    const modelTime = args.date != null || args.offset != null || args.order != null || args.time != null;
    const requestDay = (modelTime || searchOptions.time != null) && now !== null
      ? calendarDateKey(now, searchOptions.options?.timeZone ?? memory.defaults?.retrieval?.timeZone)
      : null;
    const toolTime = modelTime ? searchToolTime(args, requestDay, say) : undefined;
    const time = toolTime ?? searchOptions.time ?? undefined;
    let limit = maximumRecords;
    if (args.limit !== undefined) {
      const requestedLimit = typeof args.limit === 'number'
        ? args.limit
        : (typeof args.limit === 'string' && /^[+-]?\d+$/u.test(args.limit.trim()) ? Number(args.limit.trim()) : NaN);
      if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 10) {
        throw invalid(say('limit 应为 1—10 的整数。', 'limit must be an integer between 1 and 10.'));
      }
      limit = Math.min(requestedLimit, maximumRecords);
    }
    const normalizedAnchors = anchors.map(reference => memoryIdsByReference.get(reference)).sort();
    return { query, normalizedAnchors, personEntityIds, now, requestDay, time, toolTime, limit };
  }

  function fitPage(result, limit) {
    function numberPage(records) {
      const staged = [], originals = new Map(), selectedIds = new Set();
      const pageRefById = new Map(referencesByMemoryId);
      let newReferences = 0, duplicates = 0;
      for (const record of records) {
        if (seen.has(record.memoryId) || selectedIds.has(record.memoryId)) { duplicates++; continue; }
        if (staged.length >= limit) break;
        const existingReference = referencesByMemoryId.get(record.memoryId);
        const reference = existingReference || `m${memoryIdsByReference.size + newReferences + 1}`;
        const offset = record.textOffset || 0;
        const position = positions.get(record.memoryId);
        const consumed = record.textVersion && record.textVersion !== position?.textVersion ? 0 : position?.offset || 0;
        const start = Math.max(offset, consumed);
        const label = recallRecordLabel(record.memoryId, result.language);
        const text = record.text?.startsWith(label) ? record.text.slice(label.length) : record.text || '';
        const end = record.nextOffset ?? record.sourceTextLength ?? offset + text.length;
        if (start >= end) { duplicates++; continue; }
        originals.set(reference, record);
        selectedIds.add(record.memoryId);
        pageRefById.set(record.memoryId, reference);
        if (!existingReference) newReferences++;
        staged.push({ record, reference, offset, start, text, end });
      }
      const mapRef = id => pageRefById.get(id) ?? id;
      const numbered = staged.map(({ record, reference, offset, start, text, end }) => {
        const remapped = remapRecallRecordLinks(record, mapRef, language);
        const safeStart = remapped.document?.linkRangeStart != null && start > remapped.document.linkRangeStart
          ? Math.min(start, remapped.document.text.length)
          : start;
        return {
          ...remapped,
          document: remapped.document,
          memoryId: reference,
          textOffset: safeStart,
          text: recallRecordLabel(reference, language) + text.slice(safeStart - offset, end - offset),
        };
      });
      return { numbered, originals, duplicates, records };
    }
    let page = numberPage(result.records || []);
    let unfolded = result.unfoldedRecords && numberPage(result.unfoldedRecords);
    if (unfolded && (page.numbered.length !== page.records.length || page.numbered.some(record => record.textOffset))) {
      page = unfolded;
      unfolded = undefined;
    }
    const prefix = !stats.emittedRecords && result.guidance ? result.guidance + '\n\n' : '';
    const footer = Number.isFinite(maximumCalls)
      ? say(`\n剩余检索次数：${maximumCalls - stats.calls}。`, `\nSearches remaining: ${maximumCalls - stats.calls}.`) : '';
    const fitted = projection.project(page.numbered, maximumChars - prefix.length - footer.length,
      result.personAt, result.speakerEntityId, unfolded?.numbered);
    if (fitted.usedUnfolded) page = unfolded;
    return { page, fitted, text: prefix + fitted.text + footer };
  }

  function commitDelivery(queryKey, memoryIds, records, text) {
    deliveredQueries.add(queryKey);
    for (const [index, id] of memoryIds.entries()) {
      const delivered = records[index];
      if (delivered.nextOffset == null) { seen.add(id); positions.delete(id); }
      else positions.set(id, { offset: delivered.nextOffset, textVersion: delivered.textVersion });
      memoryIdsByReference.set(delivered.memoryId, id);
      referencesByMemoryId.set(id, delivered.memoryId);
    }
    stats.emittedRecords += records.length;
    stats.emittedChars += text.length;
  }

  return {
    tool,
    formatToolError: message => say('工具参数无效：', 'Invalid search arguments: ') + message,
    decodeReply: reply => projection.decode(reply),
    close,
    stats,
    limits: Object.freeze({ maximumSearches: maximumCalls, maximumContextMemories: maximumRecords, maximumContextChars: maximumChars }),
    remaining,
    async execute(args, { signal } = {}) {
      signal?.throwIfAborted();
      if (closedReason) throw closedReason;
      const { query, normalizedAnchors, personEntityIds, now, requestDay, time, toolTime, limit } = parseArguments(args);
      if (stats.calls >= maximumCalls) {
        return notice('budget-exhausted', say('本次检索次数已用完。', 'Search limit reached.'));
      }
      stats.calls++;
      const excludedMemoryIds = [...new Set([
        ...(Array.isArray(searchOptions.options?.excludedMemoryIds) ? searchOptions.options.excludedMemoryIds : []), ...seen,
      ])].sort();
      const recordOffsets = Object.fromEntries(positions);
      const timeKey = JSON.stringify(time, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
      const queryKey = JSON.stringify([query.normalize('NFKC').replace(/\s+/gu, ' '), limit,
        normalizedAnchors, personEntityIds, time ? requestDay : null, timeKey, Boolean(toolTime)]);
      const key = JSON.stringify([queryKey, excludedMemoryIds, recordOffsets]);
      let pending = requests.get(key);
      if (pending?.controller.signal.aborted) { requests.delete(key); pending = null; }
      if (pending) stats.duplicateQueries++;
      else {
        stats.searches++;
        pending = { controller: new AbortController(), users: 0, settled: false };
        const request = pending;
        request.promise = Promise.resolve().then(() => memory.search(query, { ...searchOptions, anchors: normalizedAnchors,
          time, now, personEntityIds,
          persistTrace: persistTrace === true, reactivate: false, signal: request.controller.signal,
          options: { ...searchOptions.options, strictCalendar: Boolean(toolTime), maximumReturnedCandidates: limit,
            maximumContextMemories: limit, maximumContextChars: maximumChars, excludedMemoryIds, recordOffsets, deferRecordRendering: true, language },
        })).then(result => { request.settled = true; return result; }, error => {
          request.settled = true;
          if (requests.get(key) === request) requests.delete(key);
          throw error;
        });
        requests.set(key, pending);
      }
      const result = await waitFor(pending, signal);
      signal?.throwIfAborted();
      if (closedReason) throw closedReason;
      const { page, fitted, text } = fitPage(result, limit);
      stats.duplicateRecords += page.duplicates;
      const records = fitted.records.map(({ document, ...delivered }) => ({
        ...delivered, memoryId: page.originals.get(delivered.memoryId).memoryId,
      }));
      const memoryIds = records.map(record => record.memoryId);
      if (!records.length) {
        if (page.numbered.length) {
          return notice('page-budget-insufficient', say('匹配记录超出本次返回长度。', 'The matching records exceed the response budget.'), result);
        }
        const read = result.status === 'ready' || (result.status === 'no-match' && deliveredQueries.has(queryKey));
        return notice(read ? 'already-seen' : result.status,
          read ? say('本次检索没有新增记录。', 'No new records from this search.')
            : say('未找到匹配记录。', 'No matching records found.'), result);
      }
      commitDelivery(queryKey, memoryIds, fitted.records, text);
      return { status: result.status, text, evidenceText: fitted.text, evidenceBody: fitted.evidenceBody, personMemoryIds: fitted.personMemoryIds,
        memoryIds, records, result, remaining: remaining() };
    },
  };
}
