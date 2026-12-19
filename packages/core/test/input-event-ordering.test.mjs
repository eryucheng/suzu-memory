import assert from "node:assert/strict";
import test from "node:test";
import { closeAfterTests } from "../../../test/support/suite-resources.mjs";
import { countInputEventTokens, MemoryRepository, openMemoryDatabase } from "../src/index.mjs";

const AGENT_ID = "input-ordering-agent";
const SAME_TIME = "2026-08-10T12:00:00.000Z";

function createRepository(t) {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  t.after(() => database.close());
  return { database, repository: new MemoryRepository(database) };
}

function appendTurnEvent(repository, {
  externalId,
  actorRole,
  text,
  occurredAt = SAME_TIME,
  turnId = "",
  unitId = "",
  metadata = {},
}) {
  const turnMetadata = {
    ...(turnId ? { host: { id: "chat-host", sessionId: "session-1", turnId, role: actorRole } } : {}),
    ...(unitId ? { memoryWindow: { id: "window-1", unitId } } : {}),
    ...metadata,
  };
  return repository.appendInputEvent({
    agentId: AGENT_ID,
    externalId,
    eventType: "conversation.turn",
    actorRole,
    actorKey: actorRole === "user" ? "user-1" : "companion-1",
    occurredAt,
    content: { text },
    metadata: turnMetadata,
  }).event;
}

function forceSameCreatedAt(database, ids, timestamp = SAME_TIME) {
  const stmt = database.prepare("UPDATE memory_input_events SET created_at = ?, updated_at = ? WHERE agent_id = ? AND id = ?");
  for (const id of ids) stmt.run(timestamp, timestamp, AGENT_ID, id);
}

test("same-timestamp events preserve insertion order even when companion external_id sorts before user", (t) => {
  const { database, repository } = createRepository(t);
  const user = appendTurnEvent(repository, {
    externalId: "host-turn-ffff0001",
    actorRole: "user",
    text: "User question first.",
    turnId: "turn-1",
    unitId: "unit-1",
  });
  const companion = appendTurnEvent(repository, {
    externalId: "host-turn-00000001",
    actorRole: "companion",
    text: "Companion reply second.",
    turnId: "turn-1",
    unitId: "unit-1",
  });
  assert.ok(companion.external_id < user.external_id);
  forceSameCreatedAt(database, [user.id, companion.id]);

  const ascending = repository.listInputEvents(AGENT_ID, { statuses: ["pending"] }).items;
  assert.deepEqual(ascending.map((event) => event.id), [user.id, companion.id]);

  const descendingReversed = repository.listInputEvents(AGENT_ID, {
    statuses: ["pending"],
    descending: true,
  }).items.reverse();
  assert.deepEqual(descendingReversed.map((event) => event.id), [user.id, companion.id]);

  const claimed = repository.claimPendingInputEvents(AGENT_ID, {
    workerId: "worker-order",
    maximumEvents: 10,
  });
  assert.deepEqual(claimed.events.map((event) => event.id), [user.id, companion.id]);

  const failure = repository.recordInputBatchProcessingFailure(AGENT_ID, claimed.batch.id, {
    leaseOwner: "worker-order",
    failure: { stage: "extraction", message: "transient error" },
    failedAt: "2026-08-10T12:01:00.000Z",
  });
  assert.deepEqual(failure.events.map((event) => event.id), [user.id, companion.id]);

  repository.completeInputBatch(AGENT_ID, claimed.batch.id, {
    success: true,
    leaseOwner: "worker-order",
    output: { degraded: true },
    completedAt: "2026-08-10T12:02:00.000Z",
  });
  const reviewTask = repository.recordExhaustedMaintenanceFailure({
    agentId: AGENT_ID,
    lane: "semantic",
    taskType: "long-term-extraction",
    payload: { batchId: claimed.batch.id, eventIds: [user.id, companion.id] },
    result: { status: "manual-review-required" },
    errorMessage: "extraction review",
    failedAt: "2026-08-10T12:02:01.000Z",
  });
  repository.requeueArchivedInputEventsForHumanRetry({
    agentId: AGENT_ID,
    eventIds: [companion.id, user.id],
    retryTaskId: reviewTask.id,
    originalBatchId: claimed.batch.id,
    retriedAt: "2026-08-10T12:03:00.000Z",
  });
  const requeued = repository.listInputEvents(AGENT_ID, { statuses: ["pending"] }).items;
  assert.deepEqual(requeued.map((event) => event.id), [user.id, companion.id]);

  // Also verify inspectInputPipeline blockedEvents keeps insertion order on tied updated_at/occurred_at.
  database.prepare("UPDATE memory_input_events SET last_error = 'blocked', updated_at = ? WHERE agent_id = ?")
    .run("2026-08-10T12:04:00.000Z", AGENT_ID);
  const pipeline = repository.inspectInputPipeline(AGENT_ID, { now: "2026-08-10T12:04:00.000Z" });
  assert.deepEqual(pipeline.blockedEvents.items.map((event) => event.id), [user.id, companion.id]);
});

test("beforeSourceEvent cursor respects rowid insertion order on tied timestamps", (t) => {
  const { database, repository } = createRepository(t);
  const t1User = appendTurnEvent(repository, {
    externalId: "host-turn-eee1",
    actorRole: "user",
    text: "Turn 1 user.",
    turnId: "turn-1",
    unitId: "unit-1",
  });
  const t1Companion = appendTurnEvent(repository, {
    externalId: "host-turn-1111",
    actorRole: "companion",
    text: "Turn 1 companion.",
    turnId: "turn-1",
    unitId: "unit-1",
  });
  const t2User = appendTurnEvent(repository, {
    externalId: "host-turn-ffff",
    actorRole: "user",
    text: "Turn 2 user.",
    turnId: "turn-2",
    unitId: "unit-2",
  });
  const t2Companion = appendTurnEvent(repository, {
    externalId: "host-turn-0000",
    actorRole: "companion",
    text: "Turn 2 companion.",
    turnId: "turn-2",
    unitId: "unit-2",
  });
  assert.ok(t2Companion.external_id < t2User.external_id);
  forceSameCreatedAt(database, [t1User.id, t1Companion.id, t2User.id, t2Companion.id]);

  // Archive turn 1 and put turn 2 user in processing while turn 2 companion remains pending.
  const firstBatch = repository.claimPendingInputEvents(AGENT_ID, {
    workerId: "worker-1",
    candidateEventIds: [t1User.id, t1Companion.id],
  });
  repository.completeInputBatch(AGENT_ID, firstBatch.batch.id, {
    success: true,
    leaseOwner: "worker-1",
  });
  const userBatch = repository.claimPendingInputEvents(AGENT_ID, {
    workerId: "worker-2",
    candidateEventIds: [t2User.id],
  });
  assert.deepEqual(userBatch.events.map((event) => event.id), [t2User.id]);

  // Processing check: t2User precedes t2Companion despite external_id order.
  const precedingById = repository.listInputEvents(AGENT_ID, {
    statuses: ["processing"],
    beforeSourceEvent: t2Companion,
  }).items;
  assert.deepEqual(precedingById.map((event) => event.id), [t2User.id]);

  // Cursor lookup via external_id when id is omitted.
  const precedingByExternalId = repository.listInputEvents(AGENT_ID, {
    statuses: ["processing"],
    beforeSourceEvent: { external_id: t2Companion.external_id, occurred_at: t2Companion.occurred_at },
  }).items;
  assert.deepEqual(precedingByExternalId.map((event) => event.id), [t2User.id]);

  // Reverse direction must not treat t2Companion as preceding t2User.
  const afterUser = repository.listInputEvents(AGENT_ID, {
    statuses: ["pending"],
    beforeSourceEvent: t2User,
  }).items;
  assert.deepEqual(afterUser, []);

  // Archive t2User and verify descending previous-context query returns [t1User, t1Companion, t2User].
  repository.completeInputBatch(AGENT_ID, userBatch.batch.id, {
    success: true,
    leaseOwner: "worker-2",
  });
  const archivedBeforeCompanion = repository.listInputEvents(AGENT_ID, {
    statuses: ["archived"],
    descending: true,
    beforeSourceEvent: t2Companion,
  }).items.reverse();
  assert.deepEqual(archivedBeforeCompanion.map((event) => event.id), [t1User.id, t1Companion.id, t2User.id]);
});

for (const keyMode of ["memoryWindow", "hostTurnId"]) {
  test(`claimPendingInputEvents never splits a trailing turn across batch boundaries (${keyMode})`, (t) => {
    const seedTwoTurns = (repository, database) => {
      const turnMeta = (turnNumber) => (keyMode === "memoryWindow"
        ? { unitId: `unit-${turnNumber}` }
        : { turnId: `turn-${turnNumber}` });
      const t1u = appendTurnEvent(repository, {
        externalId: "host-turn-ff01",
        actorRole: "user",
        text: "Turn one user message.",
        ...turnMeta(1),
      });
      const t1a = appendTurnEvent(repository, {
        externalId: "host-turn-0001",
        actorRole: "companion",
        text: "Turn one reply message.",
        ...turnMeta(1),
      });
      const t2u = appendTurnEvent(repository, {
        externalId: "host-turn-ff02",
        actorRole: "user",
        text: "Turn two user message.",
        ...turnMeta(2),
      });
      const t2a = appendTurnEvent(repository, {
        externalId: "host-turn-0002",
        actorRole: "companion",
        text: "Turn two reply message.",
        ...turnMeta(2),
      });
      forceSameCreatedAt(database, [t1u.id, t1a.id, t2u.id, t2a.id]);
      return { t1u, t1a, t2u, t2a };
    };

    const assertAtomicSplit = (claimOptionsFactory) => {
      const { database, repository } = createRepository(t);
      const { t1u, t1a, t2u, t2a } = seedTwoTurns(repository, database);
      const options = claimOptionsFactory({ t1u, t1a, t2u, t2a });

      const first = repository.claimPendingInputEvents(AGENT_ID, { workerId: "w-1", ...options });
      assert.deepEqual(first.events.map((event) => event.id), [t1u.id, t1a.id]);
      assert.equal(first.batch.input_character_count, t1u.content.text.length + t1a.content.text.length);
      assert.deepEqual(
        repository.listInputEvents(AGENT_ID, { statuses: ["pending"] }).items.map((event) => event.id),
        [t2u.id, t2a.id],
      );

      const second = repository.claimPendingInputEvents(AGENT_ID, { workerId: "w-2", ...options });
      assert.deepEqual(second.events.map((event) => event.id), [t2u.id, t2a.id]);
      assert.equal(second.batch.input_character_count, t2u.content.text.length + t2a.content.text.length);
    };

    // 1. maximumEvents boundary (3 messages)
    assertAtomicSplit(() => ({ maximumEvents: 3 }));

    // 2. maximumContentCharacters boundary (fits 3 messages, overflows on 4th)
    assertAtomicSplit(({ t1u, t1a, t2u }) => ({
      maximumEvents: 10,
      maximumContentCharacters: t1u.content.text.length + t1a.content.text.length + t2u.content.text.length,
    }));

    // 3. maximumContentTokens boundary (fits 3 messages, overflows on 4th)
    assertAtomicSplit(({ t1u, t1a, t2u }) => ({
      maximumEvents: 10,
      maximumContentTokens: countInputEventTokens([t1u]) + countInputEventTokens([t1a]) + countInputEventTokens([t2u]),
    }));

    // 4. measureBatchRequest / fittingPrefix boundary (fits 3 messages, overflows on 4th)
    assertAtomicSplit(() => ({
      maximumEvents: 10,
      measureBatchRequest: (events) => ({
        budgetFailure: "",
        budgetOverflow: events.length > 3,
      }),
    }));
  });
}

test("first turn exceeding batch limits falls back cleanly without deadlock or false quarantine", (t) => {
  const seedSingleTurn = (repository, database) => {
    const t1u = appendTurnEvent(repository, {
      externalId: "host-turn-ff10",
      actorRole: "user",
      text: "A".repeat(40),
      turnId: "turn-1",
      unitId: "unit-1",
    });
    const t1a = appendTurnEvent(repository, {
      externalId: "host-turn-0010",
      actorRole: "companion",
      text: "B".repeat(40),
      turnId: "turn-1",
      unitId: "unit-1",
    });
    forceSameCreatedAt(database, [t1u.id, t1a.id]);
    return { t1u, t1a };
  };

  for (const [label, options] of [
    ["maximumEvents=1", { maximumEvents: 1 }],
    ["maximumContentCharacters", { maximumEvents: 10, maximumContentCharacters: 50 }],
    ["measureBatchRequest", {
      maximumEvents: 10,
      measureBatchRequest: (events) => ({ budgetFailure: "", budgetOverflow: events.length > 1 }),
    }],
  ]) {
    const { database, repository } = createRepository(t);
    const { t1u, t1a } = seedSingleTurn(repository, database);
    const first = repository.claimPendingInputEvents(AGENT_ID, { workerId: "w-1", ...options });
    assert.deepEqual(first.events.map((event) => event.id), [t1u.id], `${label}: first claim should advance with user`);
    assert.deepEqual(first.quarantined, [], `${label}: healthy messages must not be quarantined`);

    const second = repository.claimPendingInputEvents(AGENT_ID, { workerId: "w-2", ...options });
    assert.deepEqual(second.events.map((event) => event.id), [t1a.id], `${label}: second claim should advance with companion`);
    assert.deepEqual(second.quarantined, [], `${label}: healthy companion must not be quarantined`);
  }

  // A single indivisible fragment group exceeding maximumEvents is still quarantined.
  {
    const { repository } = createRepository(t);
    const parentId = "frag-oversized";
    for (let index = 1; index <= 2; index += 1) {
      appendTurnEvent(repository, {
        externalId: `${parentId}#suzu-memory-fragment=${index}-of-2`,
        actorRole: "user",
        text: "12345",
        metadata: {
          suzuMemoryFragment: {
            parentEventId: parentId,
            index,
            count: 2,
            originalCharacters: 10,
            startCharacter: (index - 1) * 5,
            endCharacter: index * 5,
          },
        },
      });
    }
    const result = repository.claimPendingInputEvents(AGENT_ID, { workerId: "w-frag", maximumEvents: 1 });
    assert.equal(result.batch, null);
    assert.equal(result.quarantined.length, 1);
    assert.equal(result.quarantined[0].code, "INPUT_EVENT_FRAGMENT_GROUP_TOO_LARGE");
  }

  // If one message in a turn is quarantined by validation, the healthy sibling is still claimed.
  {
    const { database, repository } = createRepository(t);
    const { t1u, t1a } = seedSingleTurn(repository, database);
    const claimed = repository.claimPendingInputEvents(AGENT_ID, {
      workerId: "w-val",
      maximumEvents: 10,
      validateLogicalEvent: (events) => (events[0].id === t1a.id
        ? { code: "INVALID_EVENT", message: "corrupted companion payload" }
        : null),
    });
    assert.deepEqual(claimed.events.map((event) => event.id), [t1u.id]);
    assert.equal(claimed.quarantined.length, 1);
    assert.equal(claimed.quarantined[0].code, "INVALID_EVENT");
  }
});

test("failureHistory and humanRetries retain complete histories without silent truncation", (t) => {
  const { repository } = createRepository(t);
  const event = appendTurnEvent(repository, {
    externalId: "chengyan-retry-history-1",
    actorRole: "user",
    text: "程砚和铃音在青港复盘北极星项目排期。",
    turnId: "turn-history-1",
  });

  const claimed = repository.claimPendingInputEvents(AGENT_ID, {
    workerId: "worker-history",
    candidateEventIds: [event.id],
  });
  for (let attempt = 1; attempt <= 7; attempt += 1) {
    repository.recordInputBatchProcessingFailure(AGENT_ID, claimed.batch.id, {
      leaseOwner: "worker-history",
      maximumAttempts: 10,
      failure: { stage: "extraction", code: `ERR_${attempt}`, message: `第 ${attempt} 次提取超时` },
      failedAt: `2026-08-10T12:0${attempt}:00.000Z`,
    });
  }
  const afterFailures = repository.getInputEvent(AGENT_ID, event.id);
  const failureHistory = afterFailures.metadata.suzuMemoryProcessing.failureHistory;
  assert.equal(failureHistory.length, 7);
  assert.deepEqual(
    failureHistory.map((item) => item.errorCode),
    ["ERR_1", "ERR_2", "ERR_3", "ERR_4", "ERR_5", "ERR_6", "ERR_7"],
  );

  let currentBatchId = claimed.batch.id;
  for (let retry = 1; retry <= 12; retry += 1) {
    const minute = String(retry).padStart(2, "0");
    repository.completeInputBatch(AGENT_ID, currentBatchId, {
      success: true,
      leaseOwner: "worker-history",
      output: { degraded: true },
      completedAt: `2026-08-10T13:${minute}:00.000Z`,
    });
    const reviewTask = repository.recordExhaustedMaintenanceFailure({
      agentId: AGENT_ID,
      lane: "semantic",
      taskType: "long-term-extraction",
      payload: { batchId: currentBatchId, eventIds: [event.id], retry },
      result: { status: "manual-review-required" },
      errorMessage: `需要第 ${retry} 次人工重试`,
      failedAt: `2026-08-10T13:${minute}:01.000Z`,
    });
    repository.requeueArchivedInputEventsForHumanRetry({
      agentId: AGENT_ID,
      eventIds: [event.id],
      retryTaskId: reviewTask.id,
      originalBatchId: currentBatchId,
      reviewedBy: "程砚",
      reason: `第 ${retry} 次重试北极星记录`,
      retriedAt: `2026-08-10T13:${minute}:05.000Z`,
    });
    if (retry < 12) {
      const nextClaim = repository.claimPendingInputEvents(AGENT_ID, {
        workerId: "worker-history",
        candidateEventIds: [event.id],
      });
      currentBatchId = nextClaim.batch.id;
    }
  }
  const afterRetries = repository.getInputEvent(AGENT_ID, event.id);
  const humanRetries = afterRetries.metadata.suzuMemoryProcessing.humanRetries;
  assert.equal(humanRetries.length, 12);
  assert.equal(humanRetries[0].reason, "第 1 次重试北极星记录");
  assert.equal(humanRetries[11].reason, "第 12 次重试北极星记录");
});

test("listPendingProvisionalMemories supports offset pagination and uncapped limit: Infinity reads", (t) => {
  const { database, repository } = createRepository(t);
  const total = 5_005;
  const insertMemory = database.prepare(`
    INSERT INTO memory_nodes (
      id, agent_id, kind, layer, content, status, confidence, importance,
      metadata_json, recorded_at, created_at, updated_at
    ) VALUES (?, ?, 'fact', 'provisional', ?, 'active', 0.6, 0.5, '{}', ?, ?, ?)
  `);
  const insertDecision = database.prepare(`
    INSERT INTO memory_ingestion_decisions (
      id, agent_id, batch_id, candidate_index, decision, result_status, review_state,
      reason_codes_json, candidate_json, source_refs_json, source_ids_json,
      provisional_memory_id, created_at, updated_at
    ) VALUES (?, ?, 'batch-provisional', ?, 'review', 'review', 'pending',
      '["uncertain-entity"]', '{}', '[]', '[]', ?, ?, ?)
  `);
  database.exec("BEGIN");
  try {
    for (let index = 0; index < total; index += 1) {
      const padded = String(index).padStart(5, "0");
      const timestamp = `2026-08-10T${String(Math.floor(index / 3600)).padStart(2, "0")}:${String(Math.floor((index % 3600) / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`;
      const memoryId = `prov-mem-${padded}`;
      const decisionId = `ingest-prov-${padded}`;
      insertMemory.run(memoryId, AGENT_ID, `程砚在青港记录的待核验事项 ${padded}`, timestamp, timestamp, timestamp);
      insertDecision.run(decisionId, AGENT_ID, index, memoryId, timestamp, timestamp);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  const allIds = repository.listPendingProvisionalMemories(AGENT_ID, { limit: Infinity, idsOnly: true });
  assert.equal(allIds.length, total);
  assert.equal(allIds[0], "prov-mem-05004");
  assert.equal(allIds.at(-1), "prov-mem-00000");

  const explicitHighLimit = repository.listPendingProvisionalMemories(AGENT_ID, { limit: 5_003, idsOnly: true });
  assert.equal(explicitHighLimit.length, 5_003);

  const page1 = repository.listPendingProvisionalMemories(AGENT_ID, { limit: 2, offset: 0 });
  const page2 = repository.listPendingProvisionalMemories(AGENT_ID, { limit: 2, offset: 2 });
  assert.deepEqual(page1.map((item) => item.id), ["prov-mem-05004", "prov-mem-05003"]);
  assert.deepEqual(page2.map((item) => item.id), ["prov-mem-05002", "prov-mem-05001"]);

  const tailFromOffset = repository.listPendingProvisionalMemories(AGENT_ID, {
    limit: Infinity,
    offset: 5_002,
    idsOnly: true,
  });
  assert.deepEqual(tailFromOffset, ["prov-mem-00002", "prov-mem-00001", "prov-mem-00000"]);
});
