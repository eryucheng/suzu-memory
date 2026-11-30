import { calendarArgumentFields, dateKeyInTimeZone, decodePersonText, personTextEntityIds, slicePersonText, createPersonTextAccessor,
  executionEventSourceView, PERSON_MODEL_TEXT_INSTRUCTION } from '@suzu-memory/core';
import { DEFAULT_RETRIEVAL_OPTIONS, fitRecallRecords, createRecallPersonProjection } from '@suzu-memory/retriever';

/** Each answer owns its searches, delivery positions and optional call limit. */
export const MEMORY_SEARCH_TOOL = Object.freeze({
  name: 'suzu_memory_search',
  description: '检索此前交流中的人物、事情或原话。people 提供人物对照，relationships 按持有人、关系、对端排列。回答中可以用 ⟦P1⟧ 引用表内人物。有时间条件时填写 time，包含 topic。证据不足时可改写查询或用记忆编号查关联。正文未完时，用相同参数继续读取。',
  parameters: {
    type: 'object', additionalProperties: false,
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 2000, description: '完整的检索问题，保留时间原意。' },
      time: {
        type: 'object', additionalProperties: false, required: ['topic'],
        description: '日期按查询日填写参数。区间填起点和 through。例如下周三到周五有哪些安排，填 {"unit":"week","offset":1,"weekday":3,"through":{"unit":"week","offset":1,"weekday":5},"topic":""}。',
        properties: {
          ...calendarArgumentFields('查询日'),
          order: { type: 'string', enum: ['latest', 'recent'], description: '上次填 latest。最近填 recent。用 order 时省略日历参数。' },
          topic: { type: 'string', maxLength: 2000, description: '去掉时间条件后要查的人或事。只查日期范围内有哪些安排时填空字符串。' },
        },
      },
      limit: { type: 'integer', minimum: 1, maximum: 10,
        description: '本次返回条数；省略时沿用当前检索配置。' },
      personRefs: { type: 'array', items: { type: 'string' }, description: '从本轮 people 表选择人物编号，如 P1。' },
      anchors: { type: 'array', maxItems: 3, items: { type: 'string' },
        description: '此前返回的记忆编号，如 m1。' },
    }, required: ['query'],
  },
});

const positive = (value, fallback, label) => {
  const number = Number(value ?? fallback);
  if (!Number.isSafeInteger(number) || number < 1) throw new RangeError(`${label} must be a positive integer.`);
  return number;
};

export function createMemoryAnswerProjection({ memory, sourceScope, signal } = {}) {
  let references = new Map();
  const sent = [];
  let used = false;
  const read = callback => typeof memory?.withRepository === 'function' && memory.agentId
    ? memory.withRepository(repository => callback(repository, executionEventSourceView(repository, memory.agentId)),
      { readOnly: true, sourceScope, signal }) : callback(null, null);
  const assertCurrent = (repository, sourceView) => {
    for (const page of sent) {
      const replay = createRecallPersonProjection(repository, memory.agentId,
        { sourceView, at: page.at, references, speakerEntityId: page.speakerEntityId })(page.material);
      if (JSON.stringify(replay.people) !== page.people || JSON.stringify(replay.relationships) !== page.relationships) {
        throw Object.assign(new Error('回答使用的人物依据已更新。'), { code: 'MEMORY_PERSON_VIEW_CHANGED' });
      }
    }
  };
  const project = (records, maximum, at, speakerEntityId) => read((repository, sourceView) => {
    if (!repository) return fitRecallRecords(records, maximum);
    assertCurrent(repository, sourceView);
    const fitted = fitRecallRecords(records, maximum,
      createRecallPersonProjection(repository, memory.agentId, { sourceView, at, references, speakerEntityId }));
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
  return { project, resolvePerson, instruction: PERSON_MODEL_TEXT_INSTRUCTION,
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
          const scoped = createRecallPersonProjection(repository, memory.agentId, { sourceView, at, speakerEntityId });
          parts.push(scoped([{ record: { world }, value: typed.slice(span.start_utf16, span.end_utf16) }]).texts[0]);
          offset = span.end_utf16;
        }
        return parts.join('') + value.text.slice(offset);
      });
    },
    close() { sent.length = 0; references.clear(); used = false; },
  };
}

export function createMemorySearchSession({ memory, searchOptions = {}, maximumSearches = 6, answerProjection,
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
  const projection = answerProjection || createMemoryAnswerProjection({ memory, sourceScope: searchOptions.sourceScope, signal: ownerSignal });
  let closedReason;
  const stats = { calls: 0, searches: 0, duplicateQueries: 0, duplicateRecords: 0,
    emittedRecords: 0, emittedChars: 0 };
  const remaining = () => ({ searches: Math.max(0, maximumCalls - stats.calls) });
  const notice = (status, value) => {
    const text = value.slice(0, maximumChars);
    stats.emittedChars += text.length;
    return { status, text, memoryIds: [], records: [], remaining: remaining() };
  };
  const invalid = message => Object.assign(new RangeError(message), { code: 'INVALID_MEMORY_QUERY' });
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
    tool: MEMORY_SEARCH_TOOL,
    decodeReply: reply => projection.decode(reply),
    close,
    stats,
    limits: Object.freeze({ maximumSearches: maximumCalls, maximumContextMemories: maximumRecords, maximumContextChars: maximumChars }),
    remaining,
    async execute(args, { signal } = {}) {
      signal?.throwIfAborted();
      if (closedReason) throw closedReason;
      if (!args || typeof args !== 'object' || Array.isArray(args)
        || Object.keys(args).some(key => !Object.hasOwn(MEMORY_SEARCH_TOOL.parameters.properties, key))) {
        throw invalid('工具参数只接受 query、time、limit、anchors 和 personRefs。');
      }
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (!query || query.length > 2000) throw invalid('query 应为 1—2000 字符。');
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 10)) {
        throw invalid('limit 应为 1—10 的整数。');
      }
      const anchors = args.anchors ?? [];
      if (!Array.isArray(anchors) || anchors.length > 3 || anchors.some(id => typeof id !== 'string' || !id.trim())) {
        throw invalid('anchors 应为最多三个记忆编号。');
      }
      if (anchors.some(reference => !memoryIdsByReference.has(reference.trim()))) {
        throw invalid('anchors 只能使用本次回答已返回的记忆编号，例如 m1。');
      }
      const personRefs = args.personRefs ?? [];
      if (!Array.isArray(personRefs) || personRefs.some(ref => typeof ref !== 'string' || !projection.resolvePerson(ref))) {
        throw invalid('personRefs 只能使用本次回答已经列出的 people 编号。');
      }
      const personEntityIds = [...new Set(personRefs.map(projection.resolvePerson))].sort();
      if (stats.calls >= maximumCalls) {
        return notice('budget-exhausted', '本次检索次数已用完。');
      }
      stats.calls++;
      const limit = Math.min(args.limit ?? maximumRecords, maximumRecords);
      const normalizedAnchors = [...new Set(anchors.map(reference => memoryIdsByReference.get(reference.trim())))].sort();
      const excludedMemoryIds = [...new Set([
        ...(Array.isArray(searchOptions.options?.excludedMemoryIds) ? searchOptions.options.excludedMemoryIds : []), ...seen,
      ])].sort();
      const recordOffsets = Object.fromEntries(positions);
      const { time = searchOptions.time ?? null } = args;
      const now = searchOptions.now ?? new Date();
      const requestDay = time == null ? null : dateKeyInTimeZone(now,
        searchOptions.options?.timeZone ?? memory.defaults?.retrieval?.timeZone);
      const timeKey = JSON.stringify(time, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
      const key = JSON.stringify([query.normalize('NFKC').replace(/\s+/gu, ' '), args.limit ?? null,
        normalizedAnchors, personEntityIds, excludedMemoryIds, recordOffsets, requestDay, timeKey]);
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
          options: { ...searchOptions.options, maximumReturnedCandidates: limit,
            maximumContextMemories: limit, maximumContextChars: maximumChars, excludedMemoryIds, recordOffsets, deferRecordRendering: true },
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
      const eligible = [], numbered = [], selectedIds = new Set();
      let newReferences = 0;
      for (const record of result.records || []) {
        if (seen.has(record.memoryId) || selectedIds.has(record.memoryId)) { stats.duplicateRecords++; continue; }
        if (eligible.length >= limit) break;
        const existingReference = referencesByMemoryId.get(record.memoryId);
        const reference = existingReference || `m${memoryIdsByReference.size + newReferences + 1}`;
        const offset = record.textOffset || 0;
        const position = positions.get(record.memoryId);
        const consumed = record.textVersion && record.textVersion !== position?.textVersion ? 0 : position?.offset || 0;
        const start = Math.max(offset, consumed);
        const label = '记忆编号：' + record.memoryId + '\n';
        const text = record.text?.startsWith(label) ? record.text.slice(label.length) : record.text || '';
        const end = record.nextOffset ?? record.sourceTextLength ?? offset + text.length;
        if (start >= end) { stats.duplicateRecords++; continue; }
        eligible.push(record); selectedIds.add(record.memoryId);
        if (!existingReference) newReferences++;
        numbered.push({ ...record, document: record.document, memoryId: reference, textOffset: start,
          text: '记忆编号：' + reference + '\n' + text.slice(start - offset, end - offset) });
      }
      const guidance = !stats.emittedRecords && result.guidance ? result.guidance + '\n\n' : '';
      const prefix = guidance;
      const footer = Number.isFinite(maximumCalls) ? `\n剩余检索次数：${maximumCalls - stats.calls}。` : '';
      const fitted = projection.project(numbered, maximumChars - prefix.length - footer.length,
        result.personAt, result.speakerEntityId);
      const idsByNumber = new Map(numbered.map((record, index) => [record.memoryId, eligible[index].memoryId]));
      const memoryIds = fitted.records.map(record => idsByNumber.get(record.memoryId));
      const records = memoryIds.map((id, index) => {
        const record = eligible.find(record => record.memoryId === id);
        const page = fitted.records[index];
        return record.document ? { ...record, text: page.text, nextOffset: page.nextOffset, textOffset: page.textOffset } : record;
      });
      const text = prefix + fitted.text + footer;
      if (!records.length) {
        if ((result.records || []).some(record => !seen.has(record.memoryId))) {
          return notice(result.status, '匹配记录超出本次返回长度。');
        }
        return notice(result.status === 'ready' ? 'already-seen' : result.status,
          result.status === 'ready' ? '本次检索没有新增记录。' : '未找到匹配记录。');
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
