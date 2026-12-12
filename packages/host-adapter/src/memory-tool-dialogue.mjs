// Some providers return their tool-call envelope as assistant text.
const toolCallText = /^<[｜|]{2}DSML[｜|]{2} calls>\s*<[｜|]{2}DSML[｜|]{2} invoke\b/u;

/** Drive a host model's memory tool calls. */
export async function answerWithMemoryTools({ messages, complete, searchSession, signal, requireSearch = false,
  language = 'en', answerSystemPrompt, onSearch, onSearchError }) {
  const history = structuredClone(messages), steps = [];
  const finalInstruction = language === 'zh' ? '根据已经获得的证据回答用户的问题。'
    : 'Answer the question using the evidence available so far.';
  async function read(options) {
    signal?.throwIfAborted();
    const requestMessages = options.finalInstruction && answerSystemPrompt
      ? [{ role: 'system', content: answerSystemPrompt }, ...(history[0]?.role === 'system' ? history.slice(1) : history)]
      : history;
    const response = await complete(requestMessages, { signal, ...options });
    const message = response.message;
    if (message?.role !== 'assistant') throw new Error('Missing assistant message.');
    steps.push({ ...response, message: structuredClone(message) });
    return message;
  }
  for (let step = 0; step <= searchSession.limits.maximumSearches; step++) {
    const remaining = searchSession.remaining();
    const canSearch = remaining.searches > 0 && step < searchSession.limits.maximumSearches;
    const mustSearch = requireSearch && searchSession.stats.searches === 0;
    let message = await read({
      tools: canSearch ? [{ type: 'function', function: searchSession.tool }] : undefined,
      ...(canSearch ? {} : { finalInstruction }),
      ...(canSearch && mustSearch ? { toolChoice: { type: 'function', function: { name: searchSession.tool.name } } } : {}) });
    if ((!canSearch && message.tool_calls?.length) || toolCallText.test(message.content?.trim())) {
      if (mustSearch) throw Object.assign(new Error('The memory answer requires a search before a final answer.'), { code: 'MEMORY_SEARCH_REQUIRED' });
      const recoveryInstruction = language === 'zh' ? '根据已经获得的证据，直接用自然语言给出最终答案。'
        : 'Give the final answer directly in plain language, using the evidence already retrieved.';
      message = await read({ finalInstruction: recoveryInstruction });
      if (message.tool_calls?.length || toolCallText.test(message.content?.trim())) {
        throw Object.assign(new Error('Reader returned a tool call in place of a final answer.'), { code: 'MEMORY_FINAL_ANSWER_INVALID' });
      }
    }
    history.push(message);
    const calls = message.tool_calls || [];
    if (!calls.length) {
      if (mustSearch) throw Object.assign(new Error('The memory answer requires a search before a final answer.'), { code: 'MEMORY_SEARCH_REQUIRED' });
      if (!message.content?.trim()) throw new Error('Missing final answer.');
      const answer = searchSession.decodeReply?.(message.content.trim()) ?? message.content.trim();
      const final = { ...message, content: answer };
      steps[steps.length - 1].message = structuredClone(final);
      history[history.length - 1] = final;
      return { answer, steps, messages: history, search: { ...searchSession.stats } };
    }
    // Stable tool-result order also keeps the next model request's prefix stable.
    for (const call of calls) {
      signal?.throwIfAborted();
      let text, args;
      try {
        if (call.type !== 'function' || call.function?.name !== searchSession.tool.name) {
          throw Object.assign(new Error('Unknown tool.'), { code: 'UNKNOWN_TOOL' });
        }
        try { args = JSON.parse(call.function.arguments); }
        catch (error) { throw Object.assign(error, { code: 'INVALID_MEMORY_QUERY' }); }
        const result = await searchSession.execute(args, { signal });
        onSearch?.(args.query, result);
        text = result.text;
      } catch (error) {
        signal?.throwIfAborted();
        onSearchError?.(args?.query, error);
        // Query validation is recoverable; transport/search failures retain their
        // identity so the runner can apply the established retry/failure policy.
        if (!['INVALID_MEMORY_QUERY', 'UNKNOWN_TOOL'].includes(error.code)) throw error;
        text = searchSession.formatToolError?.(error.message) ?? `工具参数无效：${error.message}`;
      }
      history.push({ role: 'tool', tool_call_id: call.id, content: text });
    }
  }
  throw new Error('Reader did not finish within its tool budget.');
}
