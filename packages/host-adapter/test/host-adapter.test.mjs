import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MemoryRepository, openMemoryDatabase } from "@suzu-memory/core";
import { createMemoryService } from "@suzu-memory/service";

import {
  buildConversationTurnEvents,
  createChatHostMemoryAdapter,
  createMemoryInterventionPolicy,
  executeChatTurn,
  MEMORY_INTERVENTION_SCHEMA,
} from "../src/index.mjs";

const IDENTITY = Object.freeze({
  spaceId: "companion-test",
  primaryUserId: "user-test",
  primaryUserName: "User",
  companionId: "companion-test",
  companionName: "Companion",
  defaultWorldId: "relationship",
  defaultWorldFrame: "relational",
});

test('English intervention uses history, current-time and conversational acknowledgement semantics', async () => {
  let calls = 0;
  const decide = createMemoryInterventionPolicy({ generator: async () => {
    calls += 1;
    throw new Error('These explicit cases should not require a model.');
  } });
  for (const userText of ['Do you remember my cat?', 'When did Caroline visit the museum?', 'What did I say last time?']) {
    const decision = await decide({ userText });
    assert.equal(decision.action, 'recall');
    assert.equal(decision.source, 'deterministic-history-cue');
    assert.equal(decision.query, userText);
  }
  for (const userText of ["What's the time?", 'What’s the time?', 'What day is it?', 'What is today\'s date?']) {
    assert.equal((await decide({ userText })).action, 'skip');
  }
  for (const userText of ['Not yet.', 'Sounds good!', 'Got it', 'No']) {
    const decision = await decide({ userText, recentMessages: [{ role: 'assistant', content: 'Have you finished?' }] });
    assert.equal(decision.source, 'deterministic-short-reply');
  }
  assert.equal(calls, 0);
  assert.equal((await createMemoryInterventionPolicy()({ userText: 'Not yet.' })).action, 'recall',
    'Without live context an acknowledgement may need its missing antecedent.');
});

function temporaryDirectory() {
  return createTestDirectory(path.join(os.tmpdir(), "suzu-memory-host-adapter-"));
}

function fakeMemory() {
  const calls = [];
  return {
    calls,
    async bindRewardObservation(options) {
      calls.push(["follow-up", options]);
      return { id: "reward-observation-1" };
    },
    async search(query, options) {
      calls.push(["search", query, options]);
      return {
        status: "ready",
        context: "用户之前去过科技馆。",
        fragments: [{ memoryId: "memory-museum" }],
        trace: { id: "trace-1", persisted: true, selectedIds: ["memory-museum"] },
      };
    },
    async setRetrievalSessionHead(options) {
      calls.push(["head", options]);
      return options.traceId ? { trace_id: options.traceId } : null;
    },
    async appendEvents(events) {
      calls.push(["append", events]);
      return { accepted: events.length, inserted: events.length, reused: 0 };
    },
    async listInputEvents(options = {}) {
      calls.push(["list-events", options]);
      return { items: [], total: 0 };
    },
    async recoverProcessingEvents(options = {}) {
      calls.push(["recover-events", options]);
      return { recovered: 0, batches: [] };
    },
    async bindRetrievalUsageResponse(options) {
      calls.push(["response", options]);
      return { id: "usage-request-1" };
    },
    recordRetrievalFeedback(options) {
      calls.push(["feedback", options]);
      return { id: "feedback-1" };
    },
    async runMaintenance(options) {
      calls.push(["maintenance", options]);
      return { status: "completed", lane: options.lane || "all" };
    },
  };
}

test("read-only recall leaves feedback and session bindings untouched, including failure and skip", async () => {
  const memory = fakeMemory();
  const adapter = createChatHostMemoryAdapter({ memory, hostId: "test", identity: IDENTITY });
  const time = { date: "2026-08-01", through: { date: "2026-08-03" }, topic: "去了哪里" };
  const request = { sessionId: "readonly", turnId: "q1", userText: "之前去过哪里？", recall: { enabled: true, readOnly: true, time } };
  const result = await adapter.beforeReply(request);
  assert.equal(result.memoryContext.content, "用户之前去过科技馆。");
  assert.deepEqual(memory.calls.map(call => call[0]), ["search"]);
  assert.equal(memory.calls[0][2].persistTrace, false);
  assert.deepEqual(memory.calls[0][2].time, time);
  assert.equal(memory.calls[0][2].reactivate, false);
  memory.calls.length = 0;
  memory.search = async () => { throw new Error("unavailable"); };
  assert.equal((await adapter.beforeReply(request)).status, "degraded");
  assert.deepEqual(memory.calls, []);
  assert.equal((await adapter.beforeReply({ ...request, recall: { enabled: false, readOnly: true } })).status, "skipped");
  assert.deepEqual(memory.calls, []);
});

test('session end flushes through maintenance without a direct event processor', async () => {
  const memory = fakeMemory();
  const adapter = createChatHostMemoryAdapter({ memory, hostId: 'test', identity: IDENTITY });
  const flushed = await adapter.onSessionEnd({ sessionId: 'one', lane: 'semantic' });
  assert.equal(flushed.status, 'completed');
  const [, { lane, processInputEvents, chunkPolicy: { hostId, sessionId, flush } }] =
    memory.calls.find(([name]) => name === 'maintenance');
  assert.deepEqual({ lane, processInputEvents, hostId, sessionId, flush },
    { lane: 'semantic', processInputEvents: true, hostId: 'test', sessionId: 'one', flush: true });
});

test('length maintenance releases drained sessions instead of repeating a pass for each old session', async () => {
  const memory = fakeMemory();
  memory.maintenanceStatus = async () => ({ work: { pending: { tasks: 0, stateRequests: 0, consolidation: 0 }, total: 0, completed: {}, failures: 0, deferred: { tasks: 0 } } });
  const adapter = createChatHostMemoryAdapter({ memory, hostId: 'test', identity: IDENTITY });
  for (const sessionId of ['one', 'two']) await adapter.afterReply({ sessionId, turnId: '1',
    userMessage: { text: '消息' }, assistantMessage: { text: '回复' } });
  await adapter.onSessionEnd();
  memory.calls.length = 0;
  await adapter.onSessionEnd();
  assert.equal(memory.calls.filter(call => call[0] === 'maintenance').length, 1);
});

test('the host adapter rejects a client without runMaintenance', () => {
  const memory = fakeMemory();
  delete memory.runMaintenance;
  assert.throws(() => createChatHostMemoryAdapter({ memory, hostId: 'test', identity: IDENTITY }), /runMaintenance/);
});

test('length maintenance retains failures from an earlier session when the last session succeeds', async () => {
  const memory = fakeMemory();
  memory.maintenanceStatus = async () => ({ work: { pending: { tasks: 0, stateRequests: 0, consolidation: 0 }, total: 0, completed: {}, failures: 0, deferred: { tasks: 0 } } });
  memory.runMaintenance = async options => options.chunkPolicy.sessionId === 'one'
    ? { status: 'completed-with-failures', failures: [], semantic: { status: 'completed-with-failures', error: 'materialization failed' } }
    : { status: 'completed', failures: [] };
  const adapter = createChatHostMemoryAdapter({ memory, hostId: 'test', identity: IDENTITY });
  for (const sessionId of ['one', 'two']) await adapter.afterReply({ sessionId, turnId: '1', assistantMessage: { text: '回复' } });
  const result = await adapter.onSessionEnd();
  assert.equal(result.maintenance.status, 'completed');
  assert.equal(result.progress.total, 0);
  assert.equal(result.status, 'completed-with-failures');
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].sessionId, 'one');
  assert.equal(result.failures[0].result.semantic.error, 'materialization failed');
});

test("single-sided host messages preserve their real role without synthesizing a partner", async () => {
  const memory = fakeMemory();
  const adapter = createChatHostMemoryAdapter({ memory, hostId: "test", identity: IDENTITY });
  const assistant = await adapter.afterReply({ sessionId: "odd", turnId: "0", assistantMessage: { id: "a0", text: "先开口。" } });
  const user = await adapter.afterReply({ sessionId: "odd", turnId: "1", userMessage: { id: "u0", text: "最后一句。" } });
  assert.deepEqual(assistant.events.map(event => event.actor.role), ["companion"]);
  assert.deepEqual(user.events.map(event => event.actor.role), ["user"]);
  assert.equal(memory.calls.filter(call => call[0] === "response").length, 1);
});

test("adapter exposes one host-neutral before/after reply lifecycle", async () => {
  const memory = fakeMemory();
  const adapter = createChatHostMemoryAdapter({
    memory,
    hostId: "agent-host",
    identity: IDENTITY,
  });
  const prepared = await adapter.beforeReply({
    sessionId: "session-1",
    turnId: "turn-1",
    userText: "还记得科技馆吗？",
    userOccurredAt: "2026-08-05T01:00:00.000Z",
  });
  assert.equal(prepared.memoryContext.content, "用户之前去过科技馆。");
  assert.equal(prepared.memoryContext.traceId, "trace-1");
  assert.match(prepared.runtimeSessionId, /^host-session-[0-9a-f]{64}$/u);
  assert.deepEqual(memory.calls.slice(0, 3).map((item) => item[0]), [
    "follow-up", "search", "head",
  ]);
  const search = memory.calls.find((item) => item[0] === "search");
  assert.deepEqual(search[2].world, {
    id: IDENTITY.defaultWorldId,
    frame: IDENTITY.defaultWorldFrame,
  });
  assert.equal(search[2].allowCrossWorld, false);
  assert.deepEqual(search[2].queryPerspective.speakerNames, [IDENTITY.primaryUserName]);
  assert.deepEqual(search[2].queryPerspective.addresseeNames, [IDENTITY.companionName]);

  const completed = await adapter.afterReply({
    sessionId: "session-1",
    turnId: "turn-1",
    retrievalTraceId: prepared.memoryContext.traceId,
    userMessage: {
      id: "user-message-1",
      text: "还记得科技馆吗？",
      occurredAt: "2026-08-05T01:00:00.000Z",
    },
    assistantMessage: {
      id: "assistant-message-1",
      text: "记得，你之前去过科技馆。",
      occurredAt: "2026-08-05T01:00:02.000Z",
    },
    recordedAt: "2026-08-05T01:00:03.000Z",
  });
  assert.equal(completed.events.length, 2);
  assert.deepEqual(completed.events.map((event) => event.actor.role), ["user", "companion"]);
  assert.ok(completed.events.every((event) => (
    event.world.id === IDENTITY.defaultWorldId
    && event.world.frame === IDENTITY.defaultWorldFrame
  )));
  assert.equal(completed.events[1].metadata.retrievalTraceId, "trace-1");
  assert.deepEqual(memory.calls.slice(3, 5).map((item) => item[0]), ["append", "response"]);
  assert.equal(
    memory.calls.find((item) => item[0] === "follow-up")[1].sessionId,
    memory.calls.find((item) => item[0] === "response")[1].sessionId,
  );
});

test("runtime session heads are isolated when different hosts reuse the same session id", async () => {
  const firstMemory = fakeMemory();
  const secondMemory = fakeMemory();
  const first = createChatHostMemoryAdapter({
    memory: firstMemory,
    hostId: "codex:desktop-a",
    identity: IDENTITY,
  });
  const second = createChatHostMemoryAdapter({
    memory: secondMemory,
    hostId: "agent-host:desktop-a",
    identity: IDENTITY,
  });
  const [firstPrepared, secondPrepared] = await Promise.all([
    first.beforeReply({ sessionId: "session-1", turnId: "turn-1", userText: "第一边" }),
    second.beforeReply({ sessionId: "session-1", turnId: "turn-1", userText: "第二边" }),
  ]);
  assert.equal(firstPrepared.sessionId, "session-1");
  assert.equal(secondPrepared.sessionId, "session-1");
  assert.notEqual(firstPrepared.runtimeSessionId, secondPrepared.runtimeSessionId);
  assert.equal(
    firstMemory.calls.find((item) => item[0] === "head")[1].sessionId,
    firstPrepared.runtimeSessionId,
  );
  assert.equal(
    secondMemory.calls.find((item) => item[0] === "head")[1].sessionId,
    secondPrepared.runtimeSessionId,
  );
});

test("turn event ids are deterministic and host-scoped", () => {
  const input = {
    identity: IDENTITY,
    hostId: "codex",
    sessionId: "session-2",
    turnId: "turn-9",
    userMessage: { text: "第一句话", occurredAt: "2026-08-05T02:00:00.000Z" },
    assistantMessage: { text: "第二句话", occurredAt: "2026-08-05T02:00:01.000Z" },
    recordedAt: "2026-08-05T02:00:02.000Z",
  };
  const first = buildConversationTurnEvents(input);
  const replay = buildConversationTurnEvents(input);
  assert.deepEqual(first.map((event) => event.eventId), replay.map((event) => event.eventId));
  assert.notEqual(first[0].eventId, first[1].eventId);
  assert.equal(first[0].metadata.host.id, "codex");
  assert.match(first[0].source.locator, /^host:\/\/codex\/sessions\//u);
  assert.equal(first[0].metadata.memoryWindow.id, first[1].metadata.memoryWindow.id);
  assert.equal(first[0].metadata.memoryWindow.unitId, first[1].metadata.memoryWindow.unitId);
});

test("nested source locators are preserved while legacy sourceLocator remains the explicit override", () => {
  const common = {
    identity: IDENTITY,
    hostId: "codex",
    sessionId: "source-session",
    turnId: "source-turn",
    userMessage: {
      text: "用户消息",
      source: { kind: "wechat", locator: "wechat://message/user-1" },
    },
    assistantMessage: {
      text: "助手消息",
      source: { kind: "wechat", locator: "wechat://message/assistant-1" },
    },
  };
  const nested = buildConversationTurnEvents(common);
  assert.equal(nested[0].source.locator, "wechat://message/user-1");
  assert.equal(nested[1].source.locator, "wechat://message/assistant-1");

  const overridden = buildConversationTurnEvents({
    ...common,
    userMessage: {
      ...common.userMessage,
      sourceLocator: "host://explicit-user-locator",
    },
  });
  assert.equal(overridden[0].source.locator, "host://explicit-user-locator");
});

test("host can explicitly skip recall without leaving a stale response binding", async () => {
  const memory = fakeMemory();
  const adapter = createChatHostMemoryAdapter({ memory, hostId: "codex", identity: IDENTITY });
  const prepared = await adapter.beforeReply({
    sessionId: "session-short",
    turnId: "turn-short",
    userText: "吃了",
    recall: { enabled: false, reason: "current-context-is-sufficient" },
  });
  assert.equal(prepared.status, "skipped");
  assert.equal(prepared.memoryContext.reason, "current-context-is-sufficient");
  assert.equal(memory.calls.some((item) => item[0] === "search"), false);
  assert.equal(memory.calls.find((item) => item[0] === "head")[1].traceId, "");
});

test("intervention policy skips a short reply when live context is sufficient", async () => {
  const decide = createMemoryInterventionPolicy();
  const result = await decide({
    userText: "吃了",
    recentMessages: [{ role: "assistant", content: "吃饭了吗？" }],
  });
  assert.equal(result.action, "skip");
  assert.equal(result.source, "deterministic-short-reply");
  assert.equal(result.query, "");
});

test("intervention policy recalls explicit history without calling a model", async () => {
  let calls = 0;
  const decide = createMemoryInterventionPolicy({
    generator: async () => {
      calls += 1;
      throw new Error("must not run");
    },
  });
  const result = await decide({ userText: "你还记得我上次去科技馆吗？" });
  assert.equal(result.action, "recall");
  assert.equal(result.source, "deterministic-history-cue");
  assert.equal(calls, 0);
});

test("intervention policy uses a structured LLM only for an ambiguous turn", async () => {
  let request = null;
  const decide = createMemoryInterventionPolicy({
    generator: async (value) => {
      request = value;
      return {
        output: {
          action: "recall",
          reasonCode: "unresolved-reference",
          query: "用户提到的那家店是什么店",
          confidence: 0.87,
        },
        model: "small-policy-model",
        requestId: "policy-request-1",
        durationMs: 12,
        usage: { prompt_tokens: 40, completion_tokens: 18 },
      };
    },
  });
  const result = await decide({
    userText: "那家店怎么样？",
    recentMessages: [{ role: "assistant", content: "你想继续聊哪个事情？" }],
  });
  assert.equal(request.schemaName, "memory-intervention-decision-v1");
  const reasons = request.modelSchema.properties.reasonCode;
  for (const reason of request.schema.properties.reasonCode.enum) assert.ok(reasons.description.includes(`${reason}=`));
  assert.match(request.input, /那家店怎么样/u);
  assert.equal(result.action, "recall");
  assert.equal(result.query, "用户提到的那家店是什么店");
  assert.equal(result.source, "structured-llm");
  assert.deepEqual(result.usage, { prompt_tokens: 40, completion_tokens: 18 });
});

test("context-dependent follow-ups are not forced into recall before the model sees live context", async () => {
  let calls = 0;
  const decide = createMemoryInterventionPolicy({
    generator: async () => {
      calls += 1;
      return {
        output: {
          action: "skip",
          reasonCode: "current-context-sufficient",
          query: "",
          confidence: 0.96,
        },
      };
    },
  });
  const result = await decide({
    userText: "后来呢？",
    recentMessages: [
      { role: "user", content: "我刚刚在讲今天开会的事。" },
      { role: "assistant", content: "会议开始时发生了什么？" },
    ],
  });
  assert.equal(calls, 1);
  assert.equal(result.action, "skip");
  assert.equal(result.source, "structured-llm");
});

test("auto recall mode applies the intervention decision and preserves explicit overrides", async () => {
  const memory = fakeMemory();
  const adapter = createChatHostMemoryAdapter({
    memory,
    hostId: "codex",
    identity: IDENTITY,
    interventionPolicy: createMemoryInterventionPolicy(),
  });
  const skipped = await adapter.beforeReply({
    sessionId: "auto-session",
    turnId: "auto-turn-1",
    userText: "吃了",
    recentMessages: [{ role: "assistant", content: "吃饭了吗？" }],
    recall: { mode: "auto" },
  });
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.interventionDecision.action, "skip");
  assert.equal(memory.calls.some((item) => item[0] === "search"), false);

  const recalled = await adapter.beforeReply({
    sessionId: "auto-session",
    turnId: "auto-turn-2",
    userText: "吃了",
    recentMessages: [{ role: "assistant", content: "吃饭了吗？" }],
    recall: { mode: "auto", enabled: true, query: "过去的饮食记录" },
  });
  assert.equal(recalled.status, "ready");
  assert.equal(recalled.interventionDecision, null);
  assert.equal(memory.calls.find((item) => item[0] === "search")[1], "过去的饮食记录");
});

test("executeChatTurn gives raw memory context to the host and archives the final reply", async () => {
  const memory = fakeMemory();
  const adapter = createChatHostMemoryAdapter({ memory, hostId: "custom-runtime", identity: IDENTITY });
  const result = await executeChatTurn({
    adapter,
    sessionId: "wrapped-session",
    turnId: "wrapped-turn",
    userMessage: {
      id: "wrapped-user",
      text: "科技馆那次呢？",
      occurredAt: "2026-08-05T02:30:00.000Z",
    },
    generateReply: ({ memoryContext }) => {
      assert.equal(memoryContext.content, "用户之前去过科技馆。");
      return {
        id: "wrapped-agent",
        text: "记得那次科技馆。",
        occurredAt: "2026-08-05T02:30:01.000Z",
      };
    },
  });
  assert.equal(result.assistantMessage.text, "记得那次科技馆。");
  assert.deepEqual(memory.calls.map((item) => item[0]), [
    "follow-up", "search", "head", "append", "response",
  ]);
});

test("executeChatTurn forwards world, participants, metadata, and recorded time through both lifecycle sides", async () => {
  const memory = fakeMemory();
  const adapter = createChatHostMemoryAdapter({ memory, hostId: "custom-runtime", identity: IDENTITY });
  await executeChatTurn({
    adapter,
    sessionId: "rich-turn-session",
    turnId: "rich-turn",
    userMessage: {
      text: "我们在设定里讨论这座虚构城市。",
      source: { kind: "chat", locator: "chat://turn/user" },
    },
    participants: [{ id: "friend-1", role: "other", name: "Friend" }],
    world: { id: "novel-city", frame: "fictional" },
    metadata: { scene: "chapter-one", feedback: { channel: "test" } },
    recordedAt: "2026-08-05T03:30:00.000Z",
    generateReply: () => ({
      text: "那座城市的雨一直没有停。",
      source: { kind: "chat", locator: "chat://turn/assistant" },
    }),
  });
  const search = memory.calls.find((item) => item[0] === "search");
  assert.deepEqual(search[2].world, { id: "novel-city", frame: "fictional" });
  assert.equal(search[2].allowCrossWorld, false);
  const events = memory.calls.find((item) => item[0] === "append")[1];
  assert.equal(events[0].world.id, "novel-city");
  assert.equal(events[0].world.frame, "fictional");
  assert.equal(events[0].metadata.scene, "chapter-one");
  assert.equal(events[0].recordedAt, "2026-08-05T03:30:00.000Z");
  assert.equal(events[0].participants.at(-1).id, "friend-1");
  assert.equal(events[0].source.locator, "chat://turn/user");
  assert.equal(events[1].source.locator, "chat://turn/assistant");
});

test("executeChatTurn clears the session head when host generation fails", async () => {
  const memory = fakeMemory();
  const adapter = createChatHostMemoryAdapter({ memory, hostId: "custom-runtime", identity: IDENTITY });
  await assert.rejects(executeChatTurn({
    adapter,
    sessionId: "failed-session",
    turnId: "failed-turn",
    userMessage: { text: "失败测试" },
    generateReply: async () => {
      throw new Error("host generation failed");
    },
  }), /host generation failed/u);
  assert.equal(memory.calls.at(-1)[0], "head");
  assert.equal(memory.calls.at(-1)[1].traceId, "");
  assert.equal(memory.calls.some((item) => item[0] === "append"), false);
});

test("executeChatTurn still generates a reply when long-term retrieval is unavailable", async () => {
  const memory = fakeMemory();
  memory.search = async () => {
    throw Object.assign(new Error("retriever offline"), { code: "RETRIEVER_OFFLINE" });
  };
  const adapter = createChatHostMemoryAdapter({ memory, hostId: "custom-runtime", identity: IDENTITY });
  let receivedContext = null;
  const result = await executeChatTurn({
    adapter,
    sessionId: "degraded-retrieval-session",
    turnId: "degraded-retrieval-turn",
    userMessage: { text: "还记得那件事吗？" },
    generateReply: async ({ memoryContext }) => {
      receivedContext = memoryContext;
      return "即使记忆暂时不可用，我也会继续回答。";
    },
  });
  assert.equal(result.prepared.status, "degraded");
  assert.equal(result.prepared.memoryDiagnostics.stage, "retrieval");
  assert.equal(receivedContext.status, "degraded");
  assert.equal(receivedContext.content, "");
  assert.equal(result.assistantMessage.text, "即使记忆暂时不可用，我也会继续回答。");
});

test("executeChatTurn keeps a completed reply when archival fails", async () => {
  const memory = fakeMemory();
  memory.appendEvents = async () => {
    throw Object.assign(new Error("archive unavailable"), { code: "ARCHIVE_OFFLINE" });
  };
  const adapter = createChatHostMemoryAdapter({ memory, hostId: "custom-runtime", identity: IDENTITY });
  const result = await executeChatTurn({
    adapter,
    sessionId: "degraded-archive-session",
    turnId: "degraded-archive-turn",
    userMessage: { text: "存档失败测试" },
    generateReply: async () => "这条回复仍会送达用户。",
  });
  assert.equal(result.assistantMessage.text, "这条回复仍会送达用户。");
  assert.equal(result.archived.status, "degraded");
  assert.equal(result.archived.memoryDiagnostics.code, "ARCHIVE_OFFLINE");
});

test("adapter lifecycle persists events, response use, and next-message feedback in the real Service", async () => {
  const dataRoot = temporaryDirectory();
  const service = closeAfterTests(createMemoryService({
    dataRoot,
    agentId: IDENTITY.spaceId,
    defaults: {
      primaryUserId: IDENTITY.primaryUserId,
      userName: IDENTITY.primaryUserName,
      companionId: IDENTITY.companionId,
      memoryOwner: IDENTITY.companionName,
    },
  }));
  service.initialize();
  service.withRepository((repository) => repository.upsertMemory({
    id: "museum-memory",
    agentId: service.agentId,
    kind: "event",
    layer: "episodic",
    title: "科技馆之行",
    content: "用户上周六去了科技馆，并参观了机器人展。",
    subjectRole: "user",
    subjectKey: IDENTITY.primaryUserId,
    worldId: IDENTITY.defaultWorldId,
    worldFrame: IDENTITY.defaultWorldFrame,
    eventDate: "2026-08-01",
    status: "active",
  }));
  const adapter = createChatHostMemoryAdapter({
    memory: service,
    hostId: "codex",
    identity: IDENTITY,
  });
  const prepared = await adapter.beforeReply({
    sessionId: "real-session",
    turnId: "real-turn-1",
    userText: "记得我上周六去科技馆吗？",
    userOccurredAt: "2026-08-05T03:00:00.000Z",
  });
  assert.equal(prepared.memoryContext.status, "ready");
  assert.ok(prepared.memoryContext.traceId);
  await adapter.afterReply({
    sessionId: "real-session",
    turnId: "real-turn-1",
    retrievalTraceId: prepared.memoryContext.traceId,
    userMessage: { text: "记得我上周六去科技馆吗？", occurredAt: "2026-08-05T03:00:00.000Z" },
    assistantMessage: { text: "记得，你参观了机器人展。", occurredAt: "2026-08-05T03:00:02.000Z" },
    recordedAt: "2026-08-05T03:00:03.000Z",
  });
  const afterTurn = service.withRepository((repository) => ({
    events: repository.listInputEvents(service.agentId, { statuses: ["pending"] }),
    usage: repository.listRetrievalUsageRequests(service.agentId, { statuses: ["pending"] }),
  }), { readOnly: true });
  assert.equal(afterTurn.events.total, 2);
  assert.equal(afterTurn.usage.length, 1);

  await adapter.beforeReply({
    sessionId: "real-session",
    turnId: "real-turn-2",
    userText: "对，就是那个机器人展。",
    userOccurredAt: "2026-08-05T03:01:00.000Z",
    recall: { enabled: false },
  });
  const observations = service.withRepository(
    (repository) => repository.listRewardObservations(service.agentId, { statuses: ["pending"] }),
    { readOnly: true },
  );
  assert.equal(observations.length, 1);
  assert.equal(observations[0].feedback_text, "对，就是那个机器人展。");

  const database = closeAfterTests(openMemoryDatabase(service.paths.databasePath, { readOnly: true }));
  try {
    const repository = new MemoryRepository(database);
    assert.equal(repository.getMemory("museum-memory").importance, 0.5);
  } finally {
    database.close();
  }
});

test("host flush uses the shared length planner and preserves the two batch boundaries", async () => {
  const dataRoot = temporaryDirectory();
  const service = closeAfterTests(createMemoryService({
    dataRoot,
    agentId: IDENTITY.spaceId,
    defaults: {
      primaryUserId: IDENTITY.primaryUserId,
      userName: IDENTITY.primaryUserName,
      companionId: IDENTITY.companionId,
      memoryOwner: IDENTITY.companionName,
      ingestion: { maximumCoreMessages: 2 },
    },
  }));
  service.initialize();
  const adapter = createChatHostMemoryAdapter({ memory: service, hostId: "codex", identity: IDENTITY });
  await adapter.afterReply({
    sessionId: "windowed-real-session",
    turnId: "turn-1",
    userMessage: { text: "我去科技馆了", occurredAt: "2026-08-05T01:00:00.000Z" },
    assistantMessage: { text: "玩得怎么样？", occurredAt: "2026-08-05T01:00:01.000Z" },
  });
  await adapter.afterReply({
    sessionId: "windowed-real-session",
    turnId: "turn-2",
    userMessage: { text: "看了机器人展", occurredAt: "2026-08-05T01:01:00.000Z" },
    assistantMessage: { text: "听起来很有意思", occurredAt: "2026-08-05T01:01:01.000Z" },
  });
  const completed = await adapter.onSessionEnd({
    sessionId: "windowed-real-session",
    maximumInputBatches: 2,
    generator: async () => ({ output: { memories: [] } }), structureGenerator: null,
  });
  assert.equal(completed.input[0].batches.length, 2);
  const pending = service.listInputEvents({
    statuses: ["pending"], hostId: "codex", sessionId: "windowed-real-session",
  });
  assert.equal(pending.total, 0);
  const archived = service.listInputEvents({
    statuses: ["archived"], hostId: "codex", sessionId: "windowed-real-session",
  });
  assert.equal(archived.total, 4);
  assert.ok(completed.input[0].batches.every(batch => batch.chunk.coreMessages === 2));
});

test("a later host turn can be archived after earlier turns are already archived", async () => {
  const dataRoot = temporaryDirectory();
  const service = closeAfterTests(createMemoryService({
    dataRoot,
    agentId: IDENTITY.spaceId,
    defaults: {
      primaryUserId: IDENTITY.primaryUserId,
      userName: IDENTITY.primaryUserName,
      companionId: IDENTITY.companionId,
      memoryOwner: IDENTITY.companionName,
    },
  }));
  service.initialize();
  const adapter = createChatHostMemoryAdapter({ memory: service, hostId: "codex", identity: IDENTITY });
  await adapter.afterReply({
    sessionId: "continued-real-session",
    turnId: "turn-1",
    userMessage: { text: "第一轮已经归档。", occurredAt: "2026-08-05T01:00:00.000Z" },
    assistantMessage: { text: "第一轮回复。", occurredAt: "2026-08-05T01:00:01.000Z" },
  });
  const first = await adapter.onSessionEnd({
    sessionId: "continued-real-session",

    generator: async () => ({ output: { memories: [] } }), structureGenerator: null,
  });
  assert.equal(first.status, "completed");

  await adapter.afterReply({
    sessionId: "continued-real-session",
    turnId: "turn-2",
    userMessage: { text: "第二轮应该不会被第一轮阻塞。", occurredAt: "2026-08-05T01:02:00.000Z" },
    assistantMessage: { text: "第二轮回复。", occurredAt: "2026-08-05T01:02:01.000Z" },
  });
  const second = await adapter.onSessionEnd({
    sessionId: "continued-real-session",

    generator: async () => ({ output: { memories: [] } }), structureGenerator: null,
  });
  assert.equal(second.status, "completed");
  assert.equal(second.input[0].batches.length, 1);
  const pending = service.listInputEvents({
    statuses: ["pending"], hostId: "codex", sessionId: "continued-real-session",
  });
  const archived = service.listInputEvents({
    statuses: ["archived"], hostId: "codex", sessionId: "continued-real-session",
  });
  assert.equal(pending.total, 0);
  assert.equal(archived.total, 4);
});

test("a fresh adapter discovers persisted pending host sessions after restart", async () => {
  const dataRoot = temporaryDirectory();
  const service = closeAfterTests(createMemoryService({
    dataRoot,
    agentId: IDENTITY.spaceId,
    defaults: {
      primaryUserId: IDENTITY.primaryUserId,
      userName: IDENTITY.primaryUserName,
      companionId: IDENTITY.companionId,
      memoryOwner: IDENTITY.companionName,
    },
  }));
  const firstProcess = createChatHostMemoryAdapter({ memory: service, hostId: "codex", identity: IDENTITY });
  await firstProcess.afterReply({
    sessionId: "recover-after-restart",
    turnId: "turn-1",
    userMessage: { text: "这批事件来自重启前。", occurredAt: "2026-08-05T04:00:00.000Z" },
    assistantMessage: { text: "我会在空闲时整理它。", occurredAt: "2026-08-05T04:00:01.000Z" },
  });
  service.withRepository((repository) => repository.claimPendingInputEvents(service.agentId, {
    workerId: "stopped-host-worker",
    leaseSeconds: 60,
    createdAt: "2026-08-05T04:01:00.000Z",
  }));
  const restarted = createChatHostMemoryAdapter({ memory: service, hostId: "codex", identity: IDENTITY });
  const completed = await restarted.onSessionEnd({

    now: "2026-08-05T04:03:00.000Z",
    maximumEvents: 10,
    maximumContentCharacters: 10_000,
    generator: async () => ({ output: { memories: [] } }), structureGenerator: null,
  });
  assert.equal(completed.recovered.recovered, 1);
  assert.equal(completed.input.length, 1);
  assert.equal(completed.input[0].sessionId, "recover-after-restart");
  const pending = service.listInputEvents({
    statuses: ["pending"], hostId: "codex", sessionId: "recover-after-restart",
  });
  assert.equal(pending.total, 0);
});

test('idle success preserves historical failures in progress', async () => {
  const memory = fakeMemory();
  memory.runMaintenance = async () => ({ status: 'completed' });
  memory.maintenanceStatus = async () => ({ work: { pending: {}, total: 0, failures: 2 } });
  const adapter = createChatHostMemoryAdapter({ memory, hostId: 'codex', identity: IDENTITY });
  const result = await adapter.onIdle({ processInputEvents: false });
  assert.equal(result.status, 'completed');
  assert.equal(result.progress.failures, 2);
  assert.deepEqual(result.failures, []);
});

test("idle reports a rejected maintenance call and forwards the lane to later sessions", async () => {
  const memory = fakeMemory();
  const adapter = createChatHostMemoryAdapter({ memory, hostId: "codex", identity: IDENTITY });
  for (const sessionId of ["temporarily-failing-session", "healthy-session"]) {
    await adapter.afterReply({ sessionId, turnId: "turn-1", userMessage: { text: "A host message." } });
  }
  const attempts = [];
  memory.runMaintenance = async ({ lane, chunkPolicy: { sessionId } }) => {
    attempts.push([lane, sessionId]);
    if (sessionId === "temporarily-failing-session") {
      throw Object.assign(new Error("Temporary maintenance failure."), { code: "TEMPORARY_MAINTENANCE_FAILURE" });
    }
    return { status: "completed" };
  };

  const completed = await adapter.onIdle({ lane: "embedding" });

  assert.equal(completed.status, "completed-with-failures");
  assert.equal(completed.input.length, 2);
  assert.equal(completed.input[0].status, "failed");
  assert.equal(completed.input[0].sessionId, "temporarily-failing-session");
  assert.equal(completed.input[0].error.code, "TEMPORARY_MAINTENANCE_FAILURE");
  assert.equal(completed.input[1].status, "completed");
  assert.equal(completed.input[1].sessionId, "healthy-session");
  assert.deepEqual(completed.failures.map((item) => item.sessionId), ["temporarily-failing-session"]);
  assert.deepEqual(attempts, [["embedding", "temporarily-failing-session"], ["embedding", "healthy-session"]]);
});

test("B06: overlapping onIdle and onSessionEnd serialize in-process without skipping processing chunks or losing prior context", async () => {
  const dataRoot = temporaryDirectory();
  const service = closeAfterTests(createMemoryService({
    dataRoot,
    agentId: IDENTITY.spaceId,
    defaults: {
      primaryUserId: IDENTITY.primaryUserId,
      userName: IDENTITY.primaryUserName,
      companionId: IDENTITY.companionId,
      memoryOwner: IDENTITY.companionName,
      ingestion: { maximumCoreMessages: 2 },
    },
  }));
  service.initialize();
  const adapter = createChatHostMemoryAdapter({ memory: service, hostId: "codex", identity: IDENTITY });
  const sessionId = "serialized-session";

  await adapter.afterReply({
    sessionId,
    turnId: "turn-1",
    userMessage: { text: "我买了去杭州的火车票。", occurredAt: "2026-08-05T01:00:00.000Z" },
    assistantMessage: { text: "周几出发呀？", occurredAt: "2026-08-05T01:00:01.000Z" },
  });
  await adapter.afterReply({
    sessionId,
    turnId: "turn-2",
    userMessage: { text: "这周五上午九点出发。", occurredAt: "2026-08-05T01:01:00.000Z" },
    assistantMessage: { text: "记下来了。", occurredAt: "2026-08-05T01:01:01.000Z" },
  });

  let releaseFirstChunk;
  let firstChunkStarted;
  const firstStartedPromise = new Promise(resolve => { firstChunkStarted = resolve; });
  const firstGate = new Promise(resolve => { releaseFirstChunk = resolve; });

  let inFlight = 0;
  let maxInFlight = 0;
  const seenInputs = [];
  const generator = async request => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    seenInputs.push(request.input);
    if (seenInputs.length === 1) {
      firstChunkStarted();
      await firstGate;
    }
    inFlight -= 1;
    return { output: { memories: [] } };
  };

  // Start idle archival (processes turn-1 while leaving turn-2 pending due to maximumInputBatches=1).
  const idlePromise = adapter.onIdle({
    sessionId,
    maximumInputBatches: 1,
    generator,
    structureGenerator: null,
  });
  await firstStartedPromise;

  // While turn-1 is still processing, turn-3 arrives and onSessionEnd() is invoked concurrently.
  await adapter.afterReply({
    sessionId,
    turnId: "turn-3",
    userMessage: { text: "到了那边准备先去西湖边走走。", occurredAt: "2026-08-05T01:02:00.000Z" },
    assistantMessage: { text: "西湖清晨很舒服。", occurredAt: "2026-08-05T01:02:01.000Z" },
  });
  const sessionEndPromise = adapter.onSessionEnd({
    sessionId,
    maximumInputBatches: 5,
    generator,
    structureGenerator: null,
  });

  // Give queued microtasks a chance to run; onSessionEnd must wait instead of running concurrently.
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(seenInputs.length, 1);
  assert.equal(maxInFlight, 1);

  releaseFirstChunk();
  const [idleResult, endResult] = await Promise.all([idlePromise, sessionEndPromise]);

  assert.equal(idleResult.status, "completed");
  assert.equal(endResult.status, "completed");
  assert.equal(maxInFlight, 1);
  assert.equal(seenInputs.length, 3);
  assert.match(seenInputs[0], /去杭州的火车票/u);
  assert.match(seenInputs[1], /【只读的前文衔接】[\s\S]*去杭州的火车票[\s\S]*【待提取记忆的对话正文】[\s\S]*周五上午九点/u);
  assert.match(seenInputs[2], /【只读的前文衔接】[\s\S]*周五上午九点[\s\S]*【待提取记忆的对话正文】[\s\S]*西湖边走走/u);

  const pending = service.listInputEvents({ statuses: ["pending"], hostId: "codex", sessionId });
  const archived = service.listInputEvents({ statuses: ["archived"], hostId: "codex", sessionId });
  assert.equal(pending.total, 0);
  assert.equal(archived.total, 6);
});

test("B06: a failed onIdle pass rejects its caller without poisoning queued onSessionEnd calls", async () => {
  const memory = fakeMemory();
  let calls = 0;
  memory.recoverProcessingEvents = async () => {
    calls += 1;
    if (calls === 1) throw new Error("transient recover failure");
    return { recovered: 0, batches: [] };
  };
  const adapter = createChatHostMemoryAdapter({ memory, hostId: "codex", identity: IDENTITY });
  const first = adapter.onIdle({ sessionId: "s1" });
  const second = adapter.onSessionEnd({ sessionId: "s1" });
  await assert.rejects(first, /transient recover failure/u);
  const completed = await second;
  assert.equal(completed.status, "completed");
  assert.equal(calls, 2);
});

test("intervention policy preserves complete message boundaries with explicit omission markers and enforces the 2000-char query contract", async () => {
  assert.equal(MEMORY_INTERVENTION_SCHEMA.properties.query.maxLength, 2_000);

  const payloads = [];
  let nextQuery = "查询程砚与顾言在青港讨论北极星方案的记录";
  const decide = createMemoryInterventionPolicy({
    maximumContextMessages: 8,
    maximumContextCharacters: 500,
    generator: async (request) => {
      payloads.push(JSON.parse(request.input));
      return {
        output: {
          action: "recall",
          reasonCode: "unresolved-reference",
          query: nextQuery,
          confidence: 0.9,
        },
        model: "policy-model",
      };
    },
  });

  // 1. All messages fit -> no omission fields in model payload.
  await decide({
    userText: "那个方案怎么样？",
    recentMessages: [
      { role: "user", content: "程砚今天整理了北极星文档。" },
      { role: "assistant", content: "铃音收到了，看起来很清楚。" },
    ],
  });
  assert.equal(payloads.at(-1).recentConversation.length, 2);
  assert.equal(Object.hasOwn(payloads.at(-1), "recentConversationTruncated"), false);
  assert.equal(Object.hasOwn(payloads.at(-1), "omittedEarlierMessageCount"), false);

  // 2. Older message exceeds remaining budget -> omitted completely rather than head-sliced.
  const older = `前提说明：${"青港北极星背景".repeat(50)}`;
  const middle = `中间结论：${"顾言确认接口保持不变".repeat(16)}`;
  const latest = "铃音，这个结论够用吗？";
  assert.ok(older.length <= 500);
  assert.ok(middle.length + latest.length <= 500);
  assert.ok(older.length + middle.length + latest.length > 500);
  await decide({
    userText: "那我们按这个推进？",
    recentMessages: [
      { role: "user", content: older },
      { role: "assistant", content: middle },
      { role: "user", content: latest },
    ],
    preparePeople: (text, messages) => ({
      material: { currentUserMessage: text, recentConversation: messages, people: { P1: ["用户", "程砚"] } },
      instruction: "",
      decode: (query) => query,
    }),
  });
  assert.deepEqual(payloads.at(-1).recentConversation, [
    { role: "assistant", content: middle },
    { role: "user", content: latest },
  ]);
  assert.deepEqual(payloads.at(-1).people, { P1: ["用户", "程砚"] });
  assert.equal(payloads.at(-1).recentConversationTruncated, true);
  assert.equal(payloads.at(-1).omittedEarlierMessageCount, 1);
  assert.equal(Object.hasOwn(payloads.at(-1), "oversizedMessageOmitted"), false);

  // 3. Single latest message exceeds total budget -> omitted completely with oversized marker, never jumps to older turn.
  const oversized = `超长前文：${"程砚在青港整理的完整会议纪要".repeat(45)}`;
  assert.ok(oversized.length > 500);
  await decide({
    userText: "这部分还要补吗？",
    recentMessages: [
      { role: "user", content: "沈柚发来了一条简短提醒。" },
      { role: "assistant", content: oversized },
    ],
  });
  assert.deepEqual(payloads.at(-1).recentConversation, []);
  assert.equal(payloads.at(-1).recentConversationTruncated, true);
  assert.equal(payloads.at(-1).omittedEarlierMessageCount, 2);
  assert.equal(payloads.at(-1).oversizedMessageOmitted, true);

  // 4. Query between 501 and 2000 chars is preserved intact; >2000 chars falls back conservatively.
  nextQuery = "北极星青港记录".repeat(180);
  assert.ok(nextQuery.length > 500 && nextQuery.length <= 2_000);
  const longValid = await decide({
    userText: "那件事后来怎么样？",
    recentMessages: [{ role: "assistant", content: "你想查哪一段进展？" }],
  });
  assert.equal(longValid.source, "structured-llm");
  assert.equal(longValid.action, "recall");
  assert.equal(longValid.query, nextQuery);

  nextQuery = "超".repeat(2_001);
  const oversizedQuery = await decide({
    userText: "那件事后来怎么样？",
    recentMessages: [{ role: "assistant", content: "你想查哪一段进展？" }],
  });
  assert.equal(oversizedQuery.source, "conservative-model-error-fallback");
  assert.equal(oversizedQuery.action, "recall");
  assert.equal(oversizedQuery.reasonCode, "uncertain");
  assert.equal(oversizedQuery.query, "那件事后来怎么样？");
  assert.match(oversizedQuery.warning, /2000/u);
});
