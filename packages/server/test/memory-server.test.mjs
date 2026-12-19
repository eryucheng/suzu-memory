import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MemoryRepository,
  openMemoryDatabase,
  proposeMemoryStructure,
} from "@suzu-memory/core";
import { createMemoryServiceFromConfig, loadMemoryConfig } from "@suzu-memory/config";
import { createMemoryService } from "@suzu-memory/service";

import { createMemoryHttpServer } from "../src/index.mjs";

function temporaryDirectory() {
  return createTestDirectory(path.join(os.tmpdir(), "suzu-memory-server-"));
}

async function json(response) {
  const body = await response.json();
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  return body;
}

test("local HTTP product surface reuses Service status, retrieval and editing", async (context) => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "companion-test" }));
  service.initialize();
  let proposalId = "";
  const database = closeAfterTests(openMemoryDatabase(service.paths.databasePath));
  try {
    const repository = new MemoryRepository(database);
    repository.upsertMemory({
      id: "event-dinner",
      agentId: service.agentId,
      kind: "event",
      layer: "long_term",
      title: "一起吃晚饭",
      content: "用户和陪伴者周六一起吃了晚饭。",
      subjectRole: "shared",
      subjectKey: "relationship:test",
      reality: "real",
      evidenceMode: "explicit",
      eventDate: "2026-08-01",
      recordedAt: "2026-08-01T12:00:00.000Z",
      status: "active",
    });
    repository.upsertMemory({
      id: "event-walk",
      agentId: service.agentId,
      kind: "event",
      layer: "long_term",
      title: "饭后散步",
      content: "用户和陪伴者吃完饭后一起散步。",
      subjectRole: "shared",
      subjectKey: "relationship:test",
      reality: "real",
      evidenceMode: "explicit",
      eventDate: "2026-08-01",
      recordedAt: "2026-08-01T13:00:00.000Z",
      status: "active",
    });
    proposalId = proposeMemoryStructure(repository, {
      agentId: service.agentId,
      kind: "episode",
      content: "同一次周六晚间相处。",
      subjectRole: "shared",
      subjectKey: "relationship:test",
      eventDate: "2026-08-01",
      memberIds: ["event-dinner", "event-walk"],
    }).id;
  } finally {
    database.close();
  }
  const controller = closeAfterTests(createMemoryHttpServer({ service, apiKey: "test-key" }));
  context.after(() => controller.close());
  const address = await controller.listen({ port: 0 });

  const consolePage = await fetch(`${address.baseUrl}/console/`);
  assert.equal(consolePage.status, 200);
  assert.equal(consolePage.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(await consolePage.text(), /记忆审核台/u);
  assert.match(consolePage.headers.get("content-security-policy"), /default-src 'self'/u);
  const health = await json(await fetch(`${address.baseUrl}/v1/health`));
  assert.equal(health.data.service, "suzu-memory");
  const unauthorized = await fetch(`${address.baseUrl}/v1/status`);
  assert.equal(unauthorized.status, 401);
  const headers = { authorization: "Bearer test-key", "content-type": "application/json" };
  const status = await json(await fetch(`${address.baseUrl}/v1/status`, { headers }));
  assert.equal(status.data.memoryCount, 3);

  const search = await json(await fetch(`${address.baseUrl}/v1/search`, {
    method: "POST",
    headers,
    body: JSON.stringify({ query: "记得周六一起吃晚饭吗", now: "2026-08-04T12:00:00.000Z", anchorSelection: { legacy: true } }),
  }));
  assert.equal(search.data.fragments[0].memoryId, "event-dinner");
  assert.equal(search.data.trace.persisted, true);
  const calendarSearch = await json(await fetch(`${address.baseUrl}/v1/search`, {
    method: "POST",
    headers,
    body: JSON.stringify({ query: "那几天做了什么", time: { date: "2026-08-01", through: { date: "2026-08-02" }, topic: "" },
      now: "2026-08-04T12:00:00.000Z", persistTrace: false }),
  }));
  assert.deepEqual(calendarSearch.data.temporal.coreWindow, { startDate: "2026-08-01", endDate: "2026-08-02" });
  assert.ok(calendarSearch.data.records.some(record => record.memoryId === "event-dinner"));
  const sessionId = "server-host-session";
  const retrievalHead = await json(await fetch(
    `${address.baseUrl}/v1/runtime-sessions/${sessionId}/retrieval-head`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ traceId: search.data.trace.id, now: "2026-08-04T12:00:01.000Z" }),
    },
  ));
  assert.equal(retrievalHead.data.trace_id, search.data.trace.id);
  const usage = await json(await fetch(
    `${address.baseUrl}/v1/runtime-sessions/${sessionId}/response`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        responseText: "记得，我们周六一起吃了晚饭。",
        now: "2026-08-04T12:00:02.000Z",
      }),
    },
  ));
  assert.equal(usage.data.status, "pending");
  const followUp = await json(await fetch(
    `${address.baseUrl}/v1/runtime-sessions/${sessionId}/follow-up`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        feedbackText: "对，就是那次晚饭。",
        now: "2026-08-04T12:00:03.000Z",
      }),
    },
  ));
  assert.equal(followUp.data.status, "pending");

  const edited = await json(await fetch(`${address.baseUrl}/v1/memories/event-dinner`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ patch: { title: "周六的晚饭" }, reason: "测试" }),
  }));
  assert.equal(edited.data.title, "周六的晚饭");

  const staleReviews = await json(await fetch(`${address.baseUrl}/v1/high-level-proposals`, { headers }));
  assert.equal(staleReviews.data.items.some(item => item.id === proposalId), false);
  const staleReview = await json(await fetch(
    `${address.baseUrl}/v1/review-console/proposals/structure/${encodeURIComponent(proposalId)}`, { headers }));
  assert.equal(staleReview.data.permissions.canAccept, false);
  const staleAccept = await fetch(`${address.baseUrl}/v1/high-level-proposals/structure/${encodeURIComponent(proposalId)}/resolve`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'accept' }),
  });
  assert.equal(staleAccept.ok, false);
  const previousProposalId = proposalId;
  proposalId = service.withRepository(repository => proposeMemoryStructure(repository, {
    agentId: service.agentId, kind: 'episode', content: '根据修订后的记录概括周六晚间相处。',
    subjectRole: 'shared', subjectKey: 'relationship:test', eventDate: '2026-08-01', memberIds: ['event-dinner', 'event-walk'],
  }).id);
  assert.notEqual(proposalId, previousProposalId);

  const reviews = await json(await fetch(`${address.baseUrl}/v1/high-level-proposals`, { headers }));
  assert.equal(reviews.data.items[0].id, proposalId);
  const consoleOverview = await json(await fetch(`${address.baseUrl}/v1/review-console`, { headers }));
  assert.equal(consoleOverview.data.reviews.items[0].id, proposalId);
  assert.equal(consoleOverview.data.storage.activeDatabase.status, "valid");
  const consoleReview = await json(await fetch(
    `${address.baseUrl}/v1/review-console/proposals/structure/${encodeURIComponent(proposalId)}`,
    { headers },
  ));
  assert.equal(consoleReview.data.members.length, 2);
  assert.equal(consoleReview.data.permissions.canAccept, true);
  const review = await json(await fetch(
    `${address.baseUrl}/v1/high-level-proposals/structure/${encodeURIComponent(proposalId)}`,
    { headers },
  ));
  assert.equal(review.data.type, "structure");
  const resolved = await json(await fetch(
    `${address.baseUrl}/v1/high-level-proposals/structure/${encodeURIComponent(proposalId)}/resolve`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "accept", actor: "human:test" }),
    },
  ));
  assert.equal(resolved.data.resolution.status, "accepted");
  const revoked = await fetch(`${address.baseUrl}/v1/high-level-proposals/structure/${encodeURIComponent(proposalId)}/revoke`, {
    method: 'POST', headers, body: JSON.stringify({ actor: 'human:test', reason: 'Withdraw my confirmation.' }),
  });
  const withdrawal = await json(revoked);
  assert.equal(revoked.status, 200, JSON.stringify(withdrawal));
  assert.equal(withdrawal.data.resolution.proposal.review_state, 'dismissed');
  assert.equal(service.getMemory(resolved.data.resolution.memory.id).memory.status, 'deleted');
});

test("server refuses an unauthenticated non-loopback binding", async () => {
  const controller = closeAfterTests(createMemoryHttpServer({
    serviceOptions: { dataRoot: temporaryDirectory(), agentId: "companion-test" },
  }));
  await assert.rejects(
    controller.listen({ host: "0.0.0.0", port: 0 }),
    /requires an API key/u,
  );
});

test("HTTP hides unexpected internal errors behind a stable server failure", async (context) => {
  const controller = closeAfterTests(createMemoryHttpServer({
    service: {
      agentId: "companion-test",
      initialize() { return { status: "ready" }; },
      info() {
        throw new Error("sqlite failed while opening C:/private/path/memory.db");
      },
    },
  }));
  context.after(() => controller.close());
  const address = await controller.listen({ port: 0 });
  const response = await fetch(`${address.baseUrl}/v1/status`);
  const body = await json(response);
  assert.equal(response.status, 500);
  assert.deepEqual(body, {
    status: "error",
    error: {
      code: "INTERNAL_ERROR",
      message: "The server could not complete the request.",
    },
  });
  assert.doesNotMatch(JSON.stringify(body), /private\/path|sqlite failed/u);
});

test("server accepts the same portable config used by CLI and SDK", async (context) => {
  const directory = temporaryDirectory();
  const configPath = path.join(directory, "suzu-memory.json");
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    dataRoot: "./portable-data",
    agentId: "configured-companion",
    defaults: {
      ingestion: {
        maximumEventCharacters: 400_000,
        maximumBatchCharacters: 400_000,
      },
    },
    server: { host: "127.0.0.1", port: 0, maxBodyBytes: 2_000_000 },
  }), "utf8");
  const config = loadMemoryConfig(configPath);
  const controller = closeAfterTests(createMemoryHttpServer({
    service: closeAfterTests(createMemoryServiceFromConfig(config)),
    maxBodyBytes: config.server.maxBodyBytes,
  }));
  context.after(() => controller.close());
  const address = await controller.listen(config.server);
  const status = await json(await fetch(`${address.baseUrl}/v1/status`));
  assert.equal(status.data.agentId, "configured-companion");
  assert.equal(status.data.dataRoot, path.join(directory, "portable-data"));
  const largeEvent = {
    protocolVersion: 1,
    eventId: "configured-large-event",
    eventType: "conversation.turn",
    occurredAt: "2026-08-09T04:00:00.000Z",
    actor: { role: "user", id: "user" },
    content: { text: "中".repeat(400_000) },
  };
  const body = JSON.stringify({ event: largeEvent });
  assert.ok(Buffer.byteLength(body) > (1024 * 1024));
  const inserted = await json(await fetch(`${address.baseUrl}/v1/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  }));
  assert.equal(inserted.data.inserted, 1);
});

test("HTTP search forwards an explicit world scope without forcing one for callers", async (context) => {
  const calls = [];
  const controller = closeAfterTests(createMemoryHttpServer({
    apiKey: "test-key",
    service: {
      agentId: "companion-test",
      initialize() { return { status: "ready" }; },
      async search(query, options) {
        calls.push({ query, options });
        return { status: "ready", candidates: [], fragments: [], context: "" };
      },
    },
  }));
  context.after(() => controller.close());
  const address = await controller.listen({ port: 0 });
  const response = await json(await fetch(`${address.baseUrl}/v1/search`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-key",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: "科技馆里的机器人展",
      world: { id: "daily-life", frame: "physical" },
      allowCrossWorld: true,
      persistTrace: false,
      reactivate: true,
      activationId: "http-world-recall",
    }),
  }));
  assert.equal(response.data.status, "ready");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query, "科技馆里的机器人展");
  assert.deepEqual(calls[0].options.world, { id: "daily-life", frame: "physical" });
  assert.equal(calls[0].options.allowCrossWorld, true);
  assert.equal(calls[0].options.persistTrace, false);
  assert.equal(calls[0].options.reactivate, true);
  assert.equal(calls[0].options.activationId, "http-world-recall");
  assert.equal(typeof calls[0].options.signal?.throwIfAborted, "function");
  await json(await fetch(address.baseUrl + "/v1/search", {
    method: "POST", headers: { authorization: "Bearer test-key", "content-type": "application/json" },
    body: JSON.stringify({ query: "普通查询" }),
  }));
  assert.equal(calls[1].options.world, undefined, "An omitted world is left for the service to resolve.");
  assert.equal(calls[1].options.personEntityIds, undefined);

  const withPeople = await json(await fetch(address.baseUrl + "/v1/search", {
    method: "POST", headers: { authorization: "Bearer test-key", "content-type": "application/json" },
    body: JSON.stringify({ query: "防潮箱", personEntityIds: [" entity-1 ", "entity-2"] }),
  }));
  assert.equal(withPeople.status, "success");
  assert.deepEqual(calls[2].options.personEntityIds, ["entity-1", "entity-2"]);

  for (const invalid of ["entity-1", [123], [""], ["  "]]) {
    const rejected = await fetch(address.baseUrl + "/v1/search", {
      method: "POST", headers: { authorization: "Bearer test-key", "content-type": "application/json" },
      body: JSON.stringify({ query: "防潮箱", personEntityIds: invalid }),
    });
    assert.equal(rejected.status, 400);
    const body = await rejected.json();
    assert.equal(body.error.code, "INVALID_PERSON_ENTITY_IDS");
  }
});

test("HTTP event endpoint is idempotent and exposes pending input without running a model", async (context) => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "companion-test" }));
  const controller = closeAfterTests(createMemoryHttpServer({ service }));
  context.after(() => controller.close());
  const address = await controller.listen({ port: 0 });
  const event = {
    protocolVersion: 1,
    eventId: "http-event-1",
    eventType: "conversation.turn",
    occurredAt: "2026-08-04T04:00:00.000Z",
    actor: { role: "user", id: "user" },
    content: { text: "HTTP 入口只负责可靠写入。" },
  };
  const first = await json(await fetch(`${address.baseUrl}/v1/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event }),
  }));
  assert.equal(first.data.inserted, 1);
  const replay = await json(await fetch(`${address.baseUrl}/v1/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ events: [event] }),
  }));
  assert.equal(replay.data.reused, 1);
  const pending = await json(await fetch(`${address.baseUrl}/v1/events?status=pending`));
  assert.equal(pending.data.total, 1);
  const maintenance = await json(await fetch(`${address.baseUrl}/v1/maintenance`));
  assert.equal(maintenance.data.pendingInputEvents, 1);
  const flushed = await json(await fetch(`${address.baseUrl}/v1/maintenance/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ lane: "semantic" }),
  }));
  assert.equal(flushed.data.semantic.inputBatches[0].status, "disabled");

  const backup = await json(await fetch(`${address.baseUrl}/v1/database/backups`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ now: "2026-08-05T04:20:00.000Z" }),
  }));
  assert.equal(backup.data.status, "valid");
  assert.ok(fs.existsSync(backup.data.databasePath));

  const revised = await json(await fetch(
    `${address.baseUrl}/v1/events/${encodeURIComponent(event.eventId)}/revision`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "retract", reason: "HTTP revision test" }),
    },
  ));
  assert.equal(revised.data.revision.action, "retract");
  const retracted = await json(await fetch(
    `${address.baseUrl}/v1/events?status=pending&lifecycle=retracted`,
  ));
  assert.equal(retracted.data.total, 1);
});

test("HTTP event processing forwards lease settings and exposes explicit recovery", async (context) => {
  const calls = [];
  const service = {
    agentId: "companion-test",
    initialize() { return { status: "ready" }; },
    async processPendingEvents(options) {
      calls.push({ method: "process", options });
      return { status: "skipped" };
    },
    recoverProcessingEvents(options) {
      calls.push({ method: "recover", options });
      return { recovered: 1, batches: [] };
    },
  };
  const controller = closeAfterTests(createMemoryHttpServer({ service }));
  context.after(() => controller.close());
  const address = await controller.listen({ port: 0 });
  const headers = { "content-type": "application/json" };

  await json(await fetch(`${address.baseUrl}/v1/input-batches/process`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      maximumEvents: 7,
      maximumContentCharacters: 32_000,
      candidateEventIds: ["input-1", "input-2"],
      leaseSeconds: 1234,
      chunkPolicy: { hostId: "http-host", sessionId: "http-session", flush: false },
      now: "2026-08-05T03:00:00.000Z",
    }),
  }));
  await json(await fetch(`${address.baseUrl}/v1/input-batches/recover`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      batchId: "input-batch-test",
      force: true,
      now: "2026-08-05T03:30:00.000Z",
    }),
  }));

  assert.equal(typeof calls[0].options.signal?.throwIfAborted, "function");
  const { signal: _signal, chunkPolicy, ...processing } = calls[0].options;
  assert.deepEqual(chunkPolicy, { hostId: "http-host", sessionId: "http-session", flush: false });
  assert.deepEqual([{ ...calls[0], options: processing }, calls[1]], [
    {
      method: "process",
      options: {
        maximumEvents: 7,
        maximumContentCharacters: 32_000,
        candidateEventIds: ["input-1", "input-2"],
        leaseSeconds: 1234,
        now: "2026-08-05T03:00:00.000Z",
      },
    },
    {
      method: "recover",
      options: {
        batchId: "input-batch-test",
        force: true,
        now: "2026-08-05T03:30:00.000Z",
      },
    },
  ]);
});

test("HTTP server closes the Memory instance it owns and leaves injected Memory to its caller", async () => {
  const owned = createMemoryHttpServer({ serviceOptions: { dataRoot: temporaryDirectory(), agentId: "owned-http" } });
  const closeOwned = owned.service.close.bind(owned.service);
  let ownedCloses = 0, borrowedCloses = 0;
  owned.service.close = async () => { ownedCloses++; await closeOwned(); };
  const borrowed = createMemoryHttpServer({ service: {
    agentId: "borrowed-http", initialize() {}, close() { borrowedCloses++; },
  } });
  await owned.close(); await borrowed.close();
  assert.equal(ownedCloses, 1);
  assert.equal(borrowedCloses, 0);
});

test("HTTP state promotion revocation requires a reason before calling the service", async (t) => {
  const calls = [];
  const controller = createMemoryHttpServer({ service: {
    initialize() {},
    getReviewConsoleProposal() { return { permissions: { canRevoke: true } }; },
    resolveHighLevelProposal(type, id, options) {
      calls.push({ type, id, ...options });
      return { status: "revoked" };
    },
  } });
  t.after(() => controller.close());
  const { baseUrl } = await controller.listen({ port: 0 });
  const post = body => fetch(`${baseUrl}/v1/high-level-proposals/state-promotion/promotion-test/revoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  for (const body of [{}, { reason: " " }]) {
    const response = await post(body);
    assert.equal(response.status, 400);
    assert.match((await json(response)).error.message, /requires a reason/u);
  }
  assert.deepEqual(calls, []);
  const valid = await post({ reason: "Withdraw the conclusion." });
  assert.equal(valid.status, 200);
  await json(valid);
  assert.deepEqual(calls.map(({ type, id, action, reason }) => ({ type, id, action, reason })), [
    { type: "state-promotion", id: "promotion-test", action: "revoke", reason: "Withdraw the conclusion." },
  ]);
});

test("HTTP high-level proposals and review console routes forward offset pagination and real totals", async (t) => {
  const controller = closeAfterTests(createMemoryHttpServer({
    serviceOptions: { dataRoot: temporaryDirectory(), agentId: "http-pagination-agent" },
  }));
  t.after(() => controller.close());
  const { baseUrl } = await controller.listen({ port: 0 });
  const { service } = controller;
  service.initialize();
  service.withRepository((repository) => {
    for (let index = 0; index < 3; index += 1) {
      repository.recordIngestionDecision({
        agentId: service.agentId,
        batchId: "http-pagination-batch",
        candidateIndex: index,
        decision: "review",
        resultStatus: "review",
        candidate: { kind: "fact", title: `沈柚笔记 ${index}`, content: `沈柚在青港记录第 ${index} 项待核验内容。` },
      });
    }
  });

  const page1 = await json(await fetch(`${baseUrl}/v1/high-level-proposals?limit=1&offset=0`));
  const page2 = await json(await fetch(`${baseUrl}/v1/high-level-proposals?limit=1&offset=1`));
  const page3 = await json(await fetch(`${baseUrl}/v1/high-level-proposals?limit=1&offset=2`));
  assert.equal(page1.data.total, 3);
  assert.equal(page1.data.hasMore, true);
  assert.equal(page1.data.truncated, true);
  assert.equal(page2.data.total, 3);
  assert.equal(page2.data.offset, 1);
  assert.equal(page2.data.hasMore, true);
  assert.equal(page3.data.total, 3);
  assert.equal(page3.data.hasMore, false);
  assert.equal(page3.data.truncated, false);
  assert.equal(new Set([page1.data.items[0].id, page2.data.items[0].id, page3.data.items[0].id]).size, 3);

  const overview = await json(await fetch(`${baseUrl}/v1/review-console?limit=1&offset=1`));
  assert.equal(overview.data.counts.reviews, 3);
  assert.equal(overview.data.reviews.total, 3);
  assert.equal(overview.data.reviews.offset, 1);
  assert.equal(overview.data.reviews.hasMore, true);
  assert.equal(overview.data.reviews.truncated, true);
  assert.equal(overview.data.reviews.items[0].id, page2.data.items[0].id);
});
