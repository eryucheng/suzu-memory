import { detectTextLanguage } from '@suzu-memory/core';

const REASON_DESCRIPTIONS = {
  'current-context-sufficient': ['当前上下文足以回答，或召回只会增加无关的个性化。', 'The current conversation is sufficient, or recall would only add incidental personalization.'],
  'long-term-history-required': ['回答需要当前上下文缺少的历史事实、原话或经过。', 'The answer needs a past fact, quotation, or outcome missing from the current conversation.'],
  'historical-reference': ['消息明确指向当前上下文之外的某次旧事或约定。', 'The message refers to a particular past event or agreement outside the current conversation.'],
  'unresolved-reference': ['需查历史才能确定此处的人、地点或事项指什么。', 'Resolving the person, place, or matter being referred to requires history.'],
  'cross-turn-comparison': ['需要比较多个过去时点或还原变化经过。', 'The answer compares past points in time or reconstructs how something changed.'],
  uncertain: ['现有材料无法明确判断回答需要哪段历史。', 'The available material leaves the need for history unclear.'],
};

const MAXIMUM_QUERY_LENGTH = 2_000;

const POLICY_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["action", "reasonCode", "query", "confidence"],
  properties: {
    action: { type: "string", enum: ["skip", "recall"] },
    reasonCode: {
      type: "string",
      enum: Object.keys(REASON_DESCRIPTIONS),
    },
    query: { type: "string", maxLength: MAXIMUM_QUERY_LENGTH },
    confidence: { type: "number", minimum: 0, maximum: 1 },
  },
});

const modelSchemas = Object.fromEntries(['zh', 'en'].map((language, index) => [language, { ...POLICY_SCHEMA,
  properties: { ...POLICY_SCHEMA.properties, reasonCode: { ...POLICY_SCHEMA.properties.reasonCode,
    description: Object.entries(REASON_DESCRIPTIONS).map(([code, notes]) => `${code}=${notes[index]}`).join(' '),
  } },
}]));

const SYSTEM_PROMPT = `判断回答这条消息是否需要查询长期记忆。当前会话足以回答时用 skip，包括简短答复、问候、当下的陈述和信息齐全的指令。答案依赖会话外的过去事实、指代或比较时用 recall。旧指令作为历史证据，眼下要做的事以当前消息为准。

reasonCode 填影响判断的主要原因。recall 的 query 用当前上下文已有的信息写成独立的简短查询，沿用原语言和专名。skip 的 query 留空。`;
const ENGLISH_SYSTEM_PROMPT = `Decide whether answering the current message requires long-term memory. Use skip when the conversation suffices, including short replies, greetings, present statements, and self-contained instructions. Use recall when the answer relies on past facts, references, or comparisons outside the conversation. Treat past instructions as evidence and take the requested action from the current message.

Give the main reason in reasonCode. For recall, build a short self-contained query from facts in the conversation and preserve the language and names. For skip, leave query empty.`;

const EXPLICIT_HISTORY = /(?:还?记得|回忆|以前|过去|曾经|上次|那次|小时候|哪天|几号|什么时候|多久以前|前几天|上周|上个月|去年|前年|原话|当时怎么说|我们.{0,8}(?:发生|经历|做过|去过)|\b(?:do|can|could) you (?:still )?(?:remember|recall)\b|\b(?:what|when|where|why|how|who) (?:did|was|were|had)\b|\b(?:last (?:time|week|month|year)|used to|previously|in the past|exact words|\d+ (?:days?|weeks?|months?|years?) ago)\b)/iu;
const CURRENT_TIME_ONLY = /^(?:(?:现在)?(?:几点|几点了|几月几日|今天星期几|今天周几)|what(?:'s| is) (?:the (?:current )?time|today's date|the date today)|what (?:day|date) is (?:it|today))(?:\s+now)?[？?。！!]*$/iu;
const SHORT_CONTEXT_REPLIES = /^(?:嗯+|哦+|好+|好的|好吧|行|可以|不行|知道了|算了|对|不对|是|不是|要|不要|有|没有|没|吃了|没吃|还没|睡了|醒了|到了|在|不在|谢谢|哈哈+|嘿嘿+|yes|no|yep|nope|yeah|okay|ok|sure|right|thanks|thank you|got it|not yet|sounds good)[呀啊呢吧嘛吗么啦了～~！!。.?？]*$/iu;

function clean(value) {
  return String(value ?? "").trim();
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : fallback;
}

function boundedNumber(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : fallback;
}

function normalizedMessages(values, maximumMessages, maximumCharacters) {
  const all = (Array.isArray(values) ? values : [])
    .map((item) => ({
      role: ["user", "assistant", "system", "tool"].includes(clean(item?.role))
        ? clean(item.role)
        : "unknown",
      content: clean(item?.content ?? item?.text),
    }))
    .filter((item) => item.content);
  const window = all.slice(-maximumMessages);
  const droppedByMessageLimit = all.length - window.length;
  const selected = [];
  let used = 0;
  let omittedByBudget = 0;
  let oversizedOmittedCount = 0;
  let stopAddingEarlier = false;
  for (let index = window.length - 1; index >= 0; index -= 1) {
    const message = window[index];
    const remaining = maximumCharacters - used;
    if (stopAddingEarlier || message.content.length > remaining) {
      omittedByBudget += 1;
      if (message.content.length > maximumCharacters) oversizedOmittedCount += 1;
      stopAddingEarlier = true;
      continue;
    }
    selected.unshift(message);
    used += message.content.length;
  }
  return {
    messages: selected,
    totalMessages: all.length,
    omittedEarlierMessages: droppedByMessageLimit + omittedByBudget,
    omittedByBudget,
    oversizedOmittedCount,
    hasLiveConversation: all.length > 0,
  };
}

function deterministicDecision(userText, hasLiveConversation) {
  const text = clean(userText);
  const cues = text.replace(/’/gu, "'");
  if (CURRENT_TIME_ONLY.test(cues)) {
    return {
      action: "skip",
      reasonCode: "current-context-sufficient",
      query: "",
      confidence: 1,
      source: "deterministic-current-time",
    };
  }
  if (EXPLICIT_HISTORY.test(cues)) {
    return {
      action: "recall",
      reasonCode: "historical-reference",
      query: text,
      confidence: 1,
      source: "deterministic-history-cue",
    };
  }
  if (hasLiveConversation && SHORT_CONTEXT_REPLIES.test(cues)) {
    return {
      action: "skip",
      reasonCode: "current-context-sufficient",
      query: "",
      confidence: 1,
      source: "deterministic-short-reply",
    };
  }
  return null;
}

function validateModelDecision(value, fallbackQuery) {
  const input = plainObject(value);
  const action = clean(input.action);
  const allowedReasons = new Set(POLICY_SCHEMA.properties.reasonCode.enum);
  const reasonCode = clean(input.reasonCode);
  if (!["skip", "recall"].includes(action)) {
    throw new Error("记忆介入模型返回了不支持的 action。");
  }
  if (!allowedReasons.has(reasonCode)) {
    throw new Error("记忆介入模型返回了不支持的 reasonCode。");
  }
  const query = action === "recall" ? clean(input.query) : "";
  if (action === "recall" && query.length > MAXIMUM_QUERY_LENGTH) {
    throw new Error(`记忆介入模型返回的 query 超过 ${MAXIMUM_QUERY_LENGTH} 字符上限。`);
  }
  if (action === "recall" && !query) {
    return {
      action,
      reasonCode,
      query: fallbackQuery,
      confidence: boundedNumber(input.confidence, 0.5, 0, 1),
    };
  }
  return {
    action,
    reasonCode,
    query,
    confidence: boundedNumber(input.confidence, 0.5, 0, 1),
  };
}

export function createMemoryInterventionPolicy({
  generator = null,
  maximumContextMessages = 8,
  maximumContextCharacters = 4_000,
} = {}) {
  if (generator !== null && typeof generator !== "function") {
    throw new Error("generator must be a structured generation function.");
  }
  const messageLimit = boundedInteger(maximumContextMessages, 8, 1, 30);
  const characterLimit = boundedInteger(maximumContextCharacters, 4_000, 500, 20_000);

  return async function decideMemoryIntervention({
    userText,
    recentMessages = [],
    preparePeople,
    metadata = {},
  } = {}) {
    const text = clean(userText);
    if (!text) throw new Error("userText is required.");
    const context = normalizedMessages(recentMessages, messageLimit, characterLimit);
    const deterministic = deterministicDecision(text, context.hasLiveConversation);
    if (deterministic) {
      return Object.freeze({
        schemaVersion: 1,
        ...deterministic,
        model: "",
        requestId: "",
        durationMs: 0,
        usage: {},
        metadata: plainObject(metadata),
      });
    }
    if (!generator) {
      return Object.freeze({
        schemaVersion: 1,
        action: "recall",
        reasonCode: "uncertain",
        query: text,
        confidence: 0,
        source: "conservative-no-model-fallback",
        model: "",
        requestId: "",
        durationMs: 0,
        usage: {},
        warning: "未配置记忆介入模型，模糊输入已保守执行普通召回。",
        metadata: plainObject(metadata),
      });
    }

    try {
      const people = preparePeople?.(text, context.messages);
      const omission = context.omittedEarlierMessages > 0 ? {
        recentConversationTruncated: true,
        omittedEarlierMessageCount: context.omittedEarlierMessages,
        ...(context.oversizedOmittedCount > 0 ? { oversizedMessageOmitted: true } : {}),
      } : {};
      const input = JSON.stringify({
        ...(people?.material || { currentUserMessage: text, recentConversation: context.messages }),
        ...omission,
      });
      const promptLanguage = detectTextLanguage(text);
      const response = await generator({
        input,
        systemPrompt: [promptLanguage === 'en' ? ENGLISH_SYSTEM_PROMPT : SYSTEM_PROMPT, people?.instruction].filter(Boolean).join('\n\n'),
        promptLanguage,
        schema: POLICY_SCHEMA,
        modelSchema: modelSchemas[promptLanguage === 'en' ? 'en' : 'zh'],
        schemaName: "memory-intervention-decision-v1",
      });
      const output = response?.output;
      const decision = validateModelDecision(people && output?.query
        ? { ...output, query: people.decode(output.query) } : output, text);
      return Object.freeze({
        schemaVersion: 1,
        ...decision,
        source: "structured-llm",
        model: clean(response?.model),
        requestId: clean(response?.requestId),
        durationMs: Number(response?.durationMs) || 0,
        usage: plainObject(response?.usage),
        metadata: {
          ...plainObject(metadata),
          ...plainObject(response?.metadata),
        },
      });
    } catch (error) {
      return Object.freeze({
        schemaVersion: 1,
        action: "recall",
        reasonCode: "uncertain",
        query: text,
        confidence: 0,
        source: "conservative-model-error-fallback",
        model: "",
        requestId: "",
        durationMs: 0,
        usage: {},
        warning: `记忆介入模型失败，已保守执行普通召回：${clean(error?.message) || "未知错误"}`,
        metadata: plainObject(metadata),
      });
    }
  };
}

export { POLICY_SCHEMA as MEMORY_INTERVENTION_SCHEMA };
