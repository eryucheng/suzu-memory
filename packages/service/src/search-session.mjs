import { calendarArgumentFields, resolveCalendarArguments, dateKeyInTimeZone, decodePersonText, personTextEntityIds, slicePersonText, createPersonTextAccessor,
  executionEventSourceView, personModelTextInstruction } from '@suzu-memory/core';
import { DEFAULT_RETRIEVAL_OPTIONS, fitRecallRecords, recallRecordLabel, createRecallPersonProjection } from '@suzu-memory/retriever';

const wording = language => (zh, en) => language === 'en' ? en : zh;
const invalid = message => Object.assign(new RangeError(message), { code: 'INVALID_MEMORY_QUERY' });

/** Each answer owns its searches, delivery positions and optional call limit. */
function memorySearchTool(language) {
  const say = wording(language);
  return Object.freeze({
    name: 'suzu_memory_search',
    description: say('检索此前交流中的人物、事情或原话。people 提供人物对照，relationships 按持有人、关系、对端排列。回答可用 ⟦编号⟧ 引用已返回的人物。事件日期是事发日，获知时间是消息提供信息的时间。把日期参数、order 和 topic 放在 time 内。证据不足时改写查询或用 anchors 查关联。继续读取用相同参数。',
      'Search previous conversations for people, events, or quotations. The people table maps references to people; relationships list holder, relation, and counterpart. In your answer, enclose a returned people reference in ⟦ ⟧. Event date is when the event happened. Reported at is when the information was shared. Put calendar fields, order, and topic inside time. Rephrase the query or use anchors to find more evidence. Repeat the same arguments to continue an unfinished record.'),
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 2000,
          description: say('完整的检索问题，保留时间原意。', 'The complete search question, preserving its original timing.') },
        time: {
          type: 'object', additionalProperties: false,
          description: say('明确日期或区间用 date，例如 2023-05..2023-07。相对自然周期用 offset。相对区间用 through 填结束，例如下周三到周五填 {"offset":"1week","weekday":3,"through":{"offset":"1week","weekday":5},"topic":""}。距今多久（如两个月前）保留在 query 中，省略 time。',
            'Use date for a stated period or range, such as 2023-05..2023-07. Use offset for relative calendar periods. For a relative range, set through to its end. For next Wednesday through Friday, use {"offset":"1week","weekday":3,"through":{"offset":"1week","weekday":5},"topic":""}. Keep elapsed-time expressions like two months ago in query and omit time.'),
          properties: {
            ...calendarArgumentFields(say('查询日', 'query date'), language),
            order: { type: 'string', enum: ['latest', 'recent'], description: say('time.order 取 latest 查询上次，取 recent 查询最近。使用时省略日历参数。',
              'Set time.order to latest for the last occurrence or recent for recent occurrences. Omit calendar fields when using this field.') },
            topic: { type: 'string', maxLength: 2000, description: say('省略时沿用 query。只按日期查时填空字符串。',
              'Defaults to query. Use an empty string for a date-only search.') },
          },
        },
        limit: { type: 'integer', minimum: 1, maximum: 10,
          description: say('本次返回条数，省略时沿用检索配置。', 'Number of records to return. Omit to use the retrieval default.') },
        personRefs: { type: 'array', items: { type: 'string' },
          description: say('已经返回的 people 表中的人物编号。', 'Person references from a people table already returned in this answer.') },
        anchors: { type: 'array', maxItems: 3, items: { type: 'string' },
          description: say('此前返回的记忆编号，如 m1。', 'Memory references already returned, such as m1.') },
      }, required: ['query'],
    },
  });
}
export const MEMORY_SEARCH_TOOL = memorySearchTool('zh');
const ENGLISH_MEMORY_SEARCH_TOOL = memorySearchTool('en');

function searchToolTime(value, schema, anchor, say) {
  const checkFields = (fields, properties, path) => {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
      throw invalid(say(`${path} 应为对象。`, `${path} must be an object.`));
    }
    const unknown = Object.keys(fields).find(key => !Object.hasOwn(properties, key));
    if (unknown !== undefined) throw invalid(say(`${path}.${unknown} 不是有效字段。明确时间填 date（如 2023-05），相对时间填 offset（如 -1month）。`,
      `${path}.${unknown} is not supported. Use date for a stated period (e.g. 2023-05) or offset for relative time (e.g. -1month).`));
    for (const [key, field] of Object.entries(fields)) {
      const { type, minimum, maximum } = properties[key];
      if (type === 'integer' && (!Number.isInteger(field) || field < minimum || field > maximum)) {
        throw invalid(say(`${path}.${key} 应为 ${minimum} 至 ${maximum} 的整数。`,
          `${path}.${key} must be an integer from ${minimum} to ${maximum}.`));
      }
    }
  };
  checkFields(value, schema.properties, 'time');
  const { topic, order, ...calendar } = value;
  if (topic !== undefined && (typeof topic !== 'string' || topic.length > 2000)) {
    throw invalid(say('time.topic 应为最多 2000 字符的字符串，只按日期查时填空字符串。',
      'Use a string of up to 2,000 characters for time.topic. Use an empty string for a date-only search.'));
  }
  if (order !== undefined) {
    if (!schema.properties.order.enum.includes(order) || Object.keys(calendar).length) {
      throw invalid(say('time.order 请选择 latest 或 recent，并只搭配 topic。', 'Use latest or recent for time.order, with topic only.'));
    }
    return { topic, order };
  }
  if (Object.hasOwn(calendar, 'through')) checkFields(calendar.through, schema.properties.through.properties, 'time.through');
  const range = resolveCalendarArguments(anchor, calendar, { compact: true });
  if (!range) throw invalid(say('无法解析 time。请填写有效的 date（如 2023-05）或 offset（如 -1month）。through 的结束不得早于起点。',
    'Could not read time. Provide a valid date (e.g. 2023-05) or offset (e.g. -1month). The end in through must be on or after the start.'));
  return { topic, date: range.startDate, ...(range.endDate !== range.startDate && { through: { date: range.endDate } }) };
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
    if (!repository) return fitRecallRecords(records, maximum, undefined, language, unfolded);
    assertCurrent(repository, sourceView);
    const fitted = fitRecallRecords(records, maximum,
      createRecallPersonProjection(repository, memory.agentId, { sourceView, at, references, speakerEntityId, language }), language, unfolded);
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
  return { project, resolvePerson, instruction: personModelTextInstruction(language),
    decode(text) {
      if (!used) return text;
      const value = decodePersonText(text, resolvePerson);
      return read((repository, sourceView) => {
        assertCurrent(repository, sourceView);
        const typed = createPersonTextAccessor(value);
        const views = new Map(sent.flatMap(({ at, speakerEntityId, material }) => material.flatMap(({ record, value }) =>
          personTextEntityIds(value).map(id => [id, { world: record.world, at, speakerEntityId }]))));
        const parts = [];
        let offset = 0;
        for (const span of value.personSpans) {
          parts.push(value.text.slice(offset, span.start_utf16));
          const { world, at, speakerEntityId } = views.get(span.entity_id);
          const scoped = createRecallPersonProjection(repository, memory.agentId, { sourceView, at, speakerEntityId, language });
          parts.push(scoped([{ record: { world }, value: typed.slice(span.start_utf16, span.end_utf16) }]).texts[0]);
          offset = span.end_utf16;
        }
        return parts.join('') + value.text.slice(offset);
      });
    },
    close() { sent.length = 0; references.clear(); used = false; },
  };
}

export function createMemorySearchSession({ memory, searchOptions = {}, maximumSearches = 6, answerProjection, language = 'zh',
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
  const requests = new Map(), seen = new Set(), positions = new Map();
  const memoryIdsByReference = new Map(), referencesByMemoryId = new Map();
  const say = wording(language);
  const tool = language === 'en' ? ENGLISH_MEMORY_SEARCH_TOOL : MEMORY_SEARCH_TOOL;
  const projection = answerProjection || createMemoryAnswerProjection({ memory, sourceScope: searchOptions.sourceScope, signal: ownerSignal, language });
  let closedReason;
  const stats = { calls: 0, searches: 0, duplicateQueries: 0, duplicateRecords: 0,
    emittedRecords: 0, emittedChars: 0 };
  const remaining = () => ({ searches: Math.max(0, maximumCalls - stats.calls) });
  const notice = (status, value) => {
    const text = value.slice(0, maximumChars);
    stats.emittedChars += text.length;
    return { status, text, memoryIds: [], records: [], remaining: remaining() };
  };
  const close = (reason = new DOMException('Memory search session closed.', 'AbortError')) => {
    if (closedReason) return;
    closedReason = reason;
    for (const request of requests.values()) request.controller.abort(reason);
    requests.clear();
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
      if (!args || typeof args !== 'object' || Array.isArray(args)
        || Object.keys(args).some(key => !Object.hasOwn(tool.parameters.properties, key))) {
        throw invalid(say('工具参数只接受 query、time、limit、anchors 和 personRefs。order 和 topic 填在 time 内。',
          'Use query, time, limit, anchors, or personRefs at the top level. Put order and topic inside time.'));
      }
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (!query || query.length > 2000) throw invalid(say('query 应为 1—2000 字符。', 'query must have 1 to 2,000 characters.'));
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 10)) {
        throw invalid(say('limit 应为 1—10 的整数。', 'limit must be an integer from 1 to 10.'));
      }
      const anchors = args.anchors ?? [];
      if (!Array.isArray(anchors) || anchors.length > 3 || anchors.some(id => typeof id !== 'string' || !id.trim())) {
        throw invalid(say('anchors 应为最多三个记忆编号。', 'Use up to three memory references in anchors.'));
      }
      if (anchors.some(reference => !memoryIdsByReference.has(reference.trim()))) {
        throw invalid(say('anchors 只能使用本次回答已返回的记忆编号，例如 m1。', 'Use references already returned in this answer, such as m1, in anchors.'));
      }
      const personRefs = args.personRefs ?? [];
      if (!Array.isArray(personRefs) || personRefs.some(ref => typeof ref !== 'string' || !projection.resolvePerson(ref))) {
        throw invalid(say('personRefs 只能使用本次回答已经列出的 people 编号。', 'Use personRefs from the people table already returned in this answer.'));
      }
      const personEntityIds = [...new Set(personRefs.map(projection.resolvePerson))].sort();
      const { time: requestedTime = searchOptions.time } = args;
      const now = searchOptions.now ?? new Date();
      const requestDay = requestedTime == null ? null : dateKeyInTimeZone(now,
        searchOptions.options?.timeZone ?? memory.defaults?.retrieval?.timeZone);
      const time = args.time == null ? requestedTime ?? undefined : searchToolTime(args.time, tool.parameters.properties.time, requestDay, say);
      if (stats.calls >= maximumCalls) {
        return notice('budget-exhausted', say('本次检索次数已用完。', 'Search limit reached.'));
      }
      stats.calls++;
      const limit = Math.min(args.limit ?? maximumRecords, maximumRecords);
      const normalizedAnchors = [...new Set(anchors.map(reference => memoryIdsByReference.get(reference.trim())))].sort();
      const excludedMemoryIds = [...new Set([
        ...(Array.isArray(searchOptions.options?.excludedMemoryIds) ? searchOptions.options.excludedMemoryIds : []), ...seen,
      ])].sort();
      const recordOffsets = Object.fromEntries(positions);
      const timeKey = JSON.stringify(time, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
      const key = JSON.stringify([query.normalize('NFKC').replace(/\s+/gu, ' '), args.limit ?? null,
        normalizedAnchors, personEntityIds, excludedMemoryIds, recordOffsets, requestDay, timeKey, args.time != null]);
      let pending = requests.get(key);
      if (pending?.controller.signal.aborted) { requests.delete(key); pending = null; }
      if (pending) stats.duplicateQueries++;
      else {
        stats.searches++;
        pending = { controller: new AbortController(), users: 0, settled: false };
        const request = pending;
        request.promise = Promise.resolve().then(() => memory.search(query, { ...searchOptions, anchors: normalizedAnchors,
          time, now, personEntityIds,
          persistTrace: false, reactivate: false, signal: request.controller.signal,
          options: { ...searchOptions.options, strictCalendar: args.time != null, maximumReturnedCandidates: limit,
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
      function numberPage(records) {
        const numbered = [], originals = new Map(), selectedIds = new Set();
        let newReferences = 0, duplicates = 0;
        for (const record of records) {
          if (seen.has(record.memoryId) || selectedIds.has(record.memoryId)) { duplicates++; continue; }
          if (numbered.length >= limit) break;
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
          if (!existingReference) newReferences++;
          numbered.push({ ...record, document: record.document, memoryId: reference, textOffset: start,
            text: recallRecordLabel(reference, language) + text.slice(start - offset, end - offset) });
        }
        return { numbered, originals, duplicates, records };
      }
      let page = numberPage(result.records || []);
      let unfolded = result.unfoldedRecords && numberPage(result.unfoldedRecords);
      if (unfolded && (page.numbered.length !== page.records.length || page.numbered.some(record => record.textOffset))) {
        page = unfolded;
        unfolded = undefined;
      }
      const guidance = !stats.emittedRecords && result.guidance ? result.guidance + '\n\n' : '';
      const prefix = guidance;
      const footer = Number.isFinite(maximumCalls)
        ? say(`\n剩余检索次数：${maximumCalls - stats.calls}。`, `\nSearches remaining: ${maximumCalls - stats.calls}.`) : '';
      const fitted = projection.project(page.numbered, maximumChars - prefix.length - footer.length,
        result.personAt, result.speakerEntityId, unfolded?.numbered);
      if (fitted.usedUnfolded) page = unfolded;
      stats.duplicateRecords += page.duplicates;
      const records = fitted.records.map(delivered => {
        const record = page.originals.get(delivered.memoryId);
        return record.document ? { ...record, text: delivered.text, nextOffset: delivered.nextOffset, textOffset: delivered.textOffset } : record;
      });
      const memoryIds = records.map(record => record.memoryId);
      const text = prefix + fitted.text + footer;
      if (!records.length) {
        if (page.records.some(record => !seen.has(record.memoryId))) {
          return notice(result.status, say('匹配记录超出本次返回长度。', 'The matching records exceed the response budget.'));
        }
        return notice(result.status === 'ready' ? 'already-seen' : result.status,
          result.status === 'ready' ? say('本次检索没有新增记录。', 'No new records from this search.')
            : say('未找到匹配记录。', 'No matching records found.'));
      }
      for (const [index, id] of memoryIds.entries()) {
        const delivered = fitted.records[index];
        if (delivered.nextOffset == null) { seen.add(id); positions.delete(id); }
        else positions.set(id, { offset: delivered.nextOffset, textVersion: delivered.textVersion });
        memoryIdsByReference.set(delivered.memoryId, id);
        referencesByMemoryId.set(id, delivered.memoryId);
      }
      stats.emittedRecords += records.length;
      stats.emittedChars += text.length;
      return { status: result.status, text, memoryIds, records, result, remaining: remaining() };
    },
  };
}
