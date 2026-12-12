import { answerWithMemoryTools } from './memory-tool-dialogue.mjs';

/** Collect memory evidence for a separate answer model. The host supplies the visible history and current message. */
export async function collectConversationEvidence({ messages, complete, searchSession, language = 'zh', signal }) {
  const english = language === 'en';
  const instruction = english
    ? 'Prepare memory evidence for the current message. Search to resolve past facts or references when needed. Refine the query when evidence is incomplete. When ready, reply Done.'
    : '为当前消息准备需要的历史证据。需要查清过去的事实或指代时调用记忆检索，证据不足时可以换条件继续查。当前上下文足够时结束检索，回复「完成」。';
  const finalInstruction = english ? 'Reply Done when the search is complete.' : '检索结束后回复「完成」。';
  const searches = [], contexts = [], evidenceSources = [];
  const retrievalMode = 'on-demand';
  await answerWithMemoryTools({
    messages: [{ role: 'system', content: instruction }, ...messages], complete, searchSession, signal, language,
    answerSystemPrompt: finalInstruction,
    onSearch(query, page) {
      const { records, result } = page;
      searches.push({ query, status: page.status ?? (records.length ? 'ready' : 'no-match'),
        delivered: records.length, searchedMemories: result?.searchedMemories ?? null });
      if (!records.length) return;
      // Keep the projected references and their lookup tables together, without tool controls.
      contexts.push(page.evidenceText ?? records.map(record => searchSession.decodeReply?.(record.text) ?? record.text).join('\n\n'));
      for (const memoryId of page.personMemoryIds ?? []) evidenceSources.push({ kind: 'person', memoryId });
      for (const record of records) {
        evidenceSources.push(...(record.evidenceSources ?? [
          { kind: 'primary', memoryId: record.memoryId },
          ...(record.contextNeighborMemoryIds ?? []).map(memoryId => ({ kind: 'neighbor', memoryId })),
          ...(record.laterReportMemoryId ? [{ kind: 'later-report', memoryId: record.laterReportMemoryId }] : []),
        ]));
      }
    },
    onSearchError(query, error) {
      searches.push({ query, status: 'failed', delivered: 0, code: error.code, error: error.message });
    },
  });
  const status = contexts.length ? 'ready' : !searches.length ? 'not-queried'
    : searches.at(-1).status === 'failed' ? 'failed' : 'no-match';
  return { context: contexts.join('\n\n'), evidenceSources,
    memoryIds: [...new Set(evidenceSources.map(source => source.memoryId))],
    searches, status, retrievalMode, searchedMemories: searches.length === 1 ? searches[0].searchedMemories ?? null : null };
}
