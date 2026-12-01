/** Drive the reader's normal tool calls; the memory service never calls a planner model. */
export async function answerWithMemoryTools({ messages, complete, searchSession, signal, requireSearch = false, onSearch }) {
  const history = structuredClone(messages), steps = [];
  for (let step = 0; step <= searchSession.limits.maximumSearches; step++) {
    signal?.throwIfAborted();
    const remaining = searchSession.remaining();
    const canSearch = remaining.searches > 0 && step < searchSession.limits.maximumSearches;
    const mustSearch = requireSearch && searchSession.stats.searches === 0;
    const response = await complete(history, { signal,
      tools: canSearch ? [{ type: 'function', function: searchSession.tool }] : undefined,
      ...(canSearch && mustSearch ? { toolChoice: { type: 'function', function: { name: searchSession.tool.name } } } : {}) });
    const message = response.message;
    if (!message || message.role !== 'assistant') throw new Error('Missing assistant message.');
    steps.push({ ...response, message: structuredClone(message) });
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
    if (!canSearch) throw new Error('Reader requested tools after the tool-call limit was reached.');
    // Stable tool-result order also keeps the next model request's prefix stable.
    for (const call of calls) {
      signal?.throwIfAborted();
      let text;
      try {
        if (call.type !== 'function' || call.function?.name !== searchSession.tool.name) {
          throw Object.assign(new Error('Unknown tool.'), { code: 'UNKNOWN_TOOL' });
        }
        let args;
        try { args = JSON.parse(call.function.arguments); }
        catch (error) { throw Object.assign(error, { code: 'INVALID_MEMORY_QUERY' }); }
        const result = await searchSession.execute(args, { signal });
        onSearch?.(args.query, result);
        text = result.text;
      } catch (error) {
        signal?.throwIfAborted();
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
