import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { proposePreferenceState } from "@suzu-memory/core";
import { createMemoryService, HIGH_LEVEL_PROPOSAL_TYPES } from "@suzu-memory/service";
import { createTestDirectory, closeAfterTests } from "../../../test/support/suite-resources.mjs";
import { createMemoryHttpServer } from "../src/index.mjs";

function temporaryDirectory() {
  return createTestDirectory(path.join(os.tmpdir(), "suzu-memory-server-"));
}

async function json(response) {
  const body = await response.json();
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  return body;
}

test("HTTP /revoke supports preference-state (with normalization), rejects unsupported types, and aligns console/service enums", async (t) => {
  const service = closeAfterTests(createMemoryService({ dataRoot: temporaryDirectory(), agentId: "proposal-revoke-http" }));
  service.initialize();
  const agentId = service.agentId;

  const createPreferenceProposal = (repository, suffix, objectLabel, proposedLevel, prevEvidence = null) => {
    const evidence = prevEvidence || [1, 2, 3].map((index) => {
      const id = `pref-ev-${suffix}-${index}`;
      const source = repository.upsertSource({
        agentId,
        sourceKind: "conversation",
        externalId: `src-${id}`,
        occurredAt: `2026-07-0${index}T12:00:00.000Z`,
        speaker: "User",
        content: `我又选了${objectLabel}。`,
      });
      repository.upsertMemory({
        id,
        agentId,
        kind: "event",
        layer: "episodic",
        content: `用户主动选择了${objectLabel}。`,
        subjectRole: "user",
        subjectKey: "user",
        reality: "real",
        evidenceMode: "observed",
        recordedAt: `2026-07-0${index}T12:00:00.000Z`,
        status: "active",
      });
      repository.linkSource(id, source.id, "evidence", {
        authority: "subject_firsthand",
        sourceTrust: 0.95,
        evidenceStrength: 1,
        provenance: "test",
      });
      return {
        memoryId: id,
        evidenceGroupId: `group-${id}`,
        contextId: `ctx-${id}`,
        sourceIds: [source.id],
        signal: "active_choice",
        direction: "support",
        confidence: 0.9,
      };
    });
    return proposePreferenceState(repository, {
      agentId,
      subjectRole: "user",
      subjectKey: "user",
      canonicalKey: `user:preference:${suffix}`,
      subjectLabel: "用户",
      objectLabel,
      proposedLevel,
      policyVersion: "proposal-revoke-test-v1",
      previewStatus: proposedLevel === "selection_tendency" ? "selection-tendency" : "stable-preference-review",
      evidenceReviewMode: "full_canonical",
      evidence,
      metadata: { accumulatedPreference: true },
    });
  };

  let firstProposalId = "";
  let firstMemoryId = "";
  let secondProposalId = "";
  let secondMemoryId = "";
  let continuityTaskId = "";
  let maintenanceTaskId = "";
  service.withRepository((repository) => {
    const first = createPreferenceProposal(repository, "matcha", "抹茶", "stable_preference");
    firstProposalId = first.id;
    firstMemoryId = first.resultMemoryId;

    const second = createPreferenceProposal(repository, "oolong", "乌龙茶", "stable_preference");
    secondProposalId = second.id;
    secondMemoryId = second.resultMemoryId;

    continuityTaskId = repository.enqueueMaintenanceTask({
      agentId,
      batchId: "proposal-revoke-continuity",
      taskType: "event-continuity-review",
      lane: "semantic",
      payload: { memoryId: "m-1", candidates: [] },
    }).id;
    maintenanceTaskId = repository.enqueueMaintenanceTask({
      agentId,
      batchId: "proposal-revoke-maintenance",
      taskType: "memory-embedding",
      lane: "embedding",
      payload: { memoryIds: ["m-1"] },
    }).id;
  });

  // Confirm getHighLevelProposal separates event-continuity and maintenance-failure cleanly.
  assert.equal(service.getHighLevelProposal("event-continuity", continuityTaskId)?.id, continuityTaskId);
  assert.equal(service.getHighLevelProposal("maintenance-failure", continuityTaskId), null);
  assert.equal(service.getHighLevelProposal("maintenance-failure", maintenanceTaskId)?.id, maintenanceTaskId);
  assert.equal(service.getHighLevelProposal("event-continuity", maintenanceTaskId), null);

  service.resolveHighLevelProposal("preference-state", firstProposalId, { action: "accept", actor: "tester", reason: "confirm" });
  service.resolveHighLevelProposal("preference-state", secondProposalId, { action: "accept", actor: "tester", reason: "confirm" });

  const server = createMemoryHttpServer({ service });
  t.after(() => server.close());
  const { baseUrl } = await server.listen({ port: 0 });

  // 1) Hyphenated preference-state revocation succeeds with HTTP 200 and rolls back memory.
  const revoked1 = await fetch(`${baseUrl}/v1/high-level-proposals/preference-state/${encodeURIComponent(firstProposalId)}/revoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ actor: "memory-console", reason: "误判撤回" }),
  });
  assert.equal(revoked1.status, 200);
  const body1 = await json(revoked1);
  assert.equal(body1.data.type, "preference-state");
  assert.equal(service.getHighLevelProposal("preference-state", firstProposalId).reviewState, "dismissed");
  assert.equal(service.getMemory(firstMemoryId).memory.status, "deleted");

  // Re-revoking an already dismissed preference-state returns HTTP 400 UNSUPPORTED_REVOCATION.
  const repeat = await fetch(`${baseUrl}/v1/high-level-proposals/preference-state/${encodeURIComponent(firstProposalId)}/revoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ actor: "memory-console", reason: "重复撤回" }),
  });
  assert.equal(repeat.status, 400);
  assert.equal((await json(repeat)).error.code, "UNSUPPORTED_REVOCATION");

  // 2) Underscore form preference_state is normalized to preference-state and returns HTTP 200.
  const revoked2 = await fetch(`${baseUrl}/v1/high-level-proposals/preference_state/${encodeURIComponent(secondProposalId)}/revoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ actor: "memory-console", reason: "下划线路径撤回" }),
  });
  assert.equal(revoked2.status, 200);
  assert.equal(service.getHighLevelProposal("preference-state", secondProposalId).reviewState, "dismissed");
  assert.equal(service.getMemory(secondMemoryId).memory.status, "deleted");

  // 3) Unsupported proposal types still return HTTP 400 UNSUPPORTED_REVOCATION.
  for (const unsupportedType of ["ingestion", "event-continuity", "maintenance-failure"]) {
    const res = await fetch(`${baseUrl}/v1/high-level-proposals/${unsupportedType}/any-id/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor: "memory-console", reason: "unsupported" }),
    });
    assert.equal(res.status, 400);
    assert.equal((await json(res)).error.code, "UNSUPPORTED_REVOCATION");
  }

  // 4) Console HTML #type-filter and app.js TYPE_LABELS match HIGH_LEVEL_PROPOSAL_TYPES 1:1.
  const consoleHtml = await (await fetch(`${baseUrl}/console/`)).text();
  const selectMatch = consoleHtml.match(/<select id="type-filter"[^>]*>([\s\S]*?)<\/select>/u);
  assert.ok(selectMatch);
  const filterTypes = [...selectMatch[1].matchAll(/<option value="([^"]*)">/gu)]
    .map((match) => match[1])
    .filter(Boolean);
  assert.deepEqual(filterTypes, [...HIGH_LEVEL_PROPOSAL_TYPES]);

  const appJs = await (await fetch(`${baseUrl}/console/app.js`)).text();
  const labelsBlock = appJs.match(/const TYPE_LABELS = \{([\s\S]*?)\};/u);
  assert.ok(labelsBlock);
  const labelTypes = [...labelsBlock[1].matchAll(/(?:"([^"]+)"|([a-z-]+))\s*:/gu)]
    .map((match) => match[1] || match[2]);
  assert.deepEqual(labelTypes, [...HIGH_LEVEL_PROPOSAL_TYPES]);
});
