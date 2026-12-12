import { createTestDirectory } from '../../../test/support/suite-resources.mjs';
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  appendUsageEvent,
  calculateCost,
  readUsageEvents,
  resolvePriceRevision,
} from "../src/index.mjs";

test("calculates DeepSeek default price from normalized usage", () => {
  const result = calculateCost({
    model: "deepseek-v4-pro",
    timestamp: "2026-07-30T00:00:00.000Z",
    usage: {
      input_tokens: 1_000_000,
      cache_read_input_tokens: 1_000_000,
      output_tokens: 1_000_000,
    },
  });
  assert.equal(result.status, "estimated");
  assert.ok(Math.abs(result.amountCny - 9.025) < 0.000001);
});

test("uses DeepSeek native cache hit and miss fields when present", () => {
  const result = calculateCost({
    model: "deepseek-v4-pro",
    timestamp: "2026-07-30T00:00:00.000Z",
    usage: {
      prompt_tokens: 3_000_000,
      prompt_cache_miss_tokens: 2_000_000,
      prompt_cache_hit_tokens: 1_000_000,
      completion_tokens: 3_000_000,
    },
  });
  assert.equal(result.status, "estimated");
  assert.ok(Math.abs(result.amountCny - 24.025) < 0.000001);
  assert.equal(result.units.inputUncachedTokens, 2_000_000);
  assert.equal(result.units.inputCachedTokens, 1_000_000);
});

test("falls back to raw usage when a compatibility event has empty units", () => {
  const result = calculateCost({
    model: "text-embedding-v4",
    timestamp: "2026-07-30T00:00:00.000Z",
    usage: {
      prompt_tokens: 1_000_000,
      total_tokens: 1_000_000,
    },
    units: {},
  });
  assert.equal(result.status, "estimated");
  assert.ok(Math.abs(result.amountCny - 0.5) < 0.000001);
  assert.equal(result.units.inputTokens, 1_000_000);
});

test("matches custom prices by event timestamp without changing older events", () => {
  const customRevisions = [
    {
      modelId: "deepseek-v4-pro",
      effectiveFrom: "2026-08-01T00:00:00.000Z",
      rates: {
        inputUncachedTokens: 4,
        inputCachedTokens: 0.04,
        outputTextTokens: 8,
      },
    },
  ];
  const usage = {
    input_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  };
  const before = calculateCost({
    customRevisions,
    model: "deepseek-v4-pro",
    timestamp: "2026-07-31T23:59:59.000Z",
    usage,
  });
  const after = calculateCost({
    customRevisions,
    model: "deepseek-v4-pro",
    timestamp: "2026-08-01T00:00:00.000Z",
    usage,
  });
  assert.ok(Math.abs(before.amountCny - 9.025) < 0.000001);
  assert.ok(Math.abs(after.amountCny - 12.04) < 0.000001);
});

test("appends and reads a raw usage event without storing a price snapshot", async () => {
  const root = createTestDirectory(path.join(os.tmpdir(), "suzu-ledger-"));
  const ledgerPath = path.join(root, "events.jsonl");
  await appendUsageEvent(ledgerPath, {
    agentId: "agent-test",
    model: "text-embedding-v4",
    source: "RAG",
    feature: "rag-embedding",
    requestId: "request-1",
    usage: {
      prompt_tokens: 184,
      total_tokens: 184,
    },
  });
  const stored = await readUsageEvents(ledgerPath);
  assert.equal(stored.status, "ready");
  assert.equal(stored.events.length, 1);
  assert.equal(stored.events[0].units.inputTokens, 184);
  assert.equal(Object.hasOwn(stored.events[0], "price"), false);
  assert.equal(Object.hasOwn(stored.events[0], "amountCny"), false);
});

test("DeepSeek standard and partial cache usage retain every input token in cost units", () => {
  for (const [label, usage, uncached, cached, amount] of [
    ["standard OpenAI", { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 }, 1_000_000, 0, 9],
    ["OpenAI cached details", { prompt_tokens: 3_000_000, prompt_tokens_details: { cached_tokens: 1_000_000 }, completion_tokens: 3_000_000 }, 2_000_000, 1_000_000, 24.025],
    ["native hit without miss", { prompt_tokens: 3_000_000, prompt_cache_hit_tokens: 1_000_000, completion_tokens: 3_000_000 }, 2_000_000, 1_000_000, 24.025],
    ["native miss without hit", { prompt_tokens: 3_000_000, prompt_cache_miss_tokens: 2_000_000, completion_tokens: 3_000_000 }, 2_000_000, 1_000_000, 24.025],
  ]) {
    const result = calculateCost({ model: "deepseek-v4-pro", timestamp: "2026-07-30T00:00:00.000Z", usage });
    assert.equal(result.units.inputUncachedTokens, uncached, label);
    assert.equal(result.units.inputCachedTokens, cached, label);
    assert.ok(Math.abs(result.amountCny - amount) < 0.000001, label);
  }
});

test("resolvePriceRevision and calculateCost honor custom revisions for custom catalog models", () => {
  const customCatalog = {
    schemaVersion: 1,
    updatedAt: "2026-08-01T00:00:00.000Z",
    models: {
      "acme-custom-chat": {
        label: "Acme Custom Chat",
        provider: "acme",
        currency: "CNY",
        sourceUrl: "https://acme.example/pricing",
        rateDefinitions: {
          inputUncachedTokens: { label: "Input", per: 1_000_000 },
          outputTextTokens: { label: "Output", per: 1_000_000 },
        },
        revisions: [
          {
            id: "default:acme:2026-01-01",
            label: "Default price",
            effectiveFrom: "2026-01-01T00:00:00.000Z",
            rates: { inputUncachedTokens: 2, outputTextTokens: 6 },
          },
        ],
      },
    },
  };
  const customRevisions = [
    {
      modelId: "acme-custom-chat",
      effectiveFrom: "2026-08-15T00:00:00.000Z",
      rates: { inputUncachedTokens: 5, outputTextTokens: 15 },
    },
  ];
  const resolved = resolvePriceRevision({
    catalog: customCatalog,
    customRevisions,
    model: "acme-custom-chat",
    timestamp: "2026-08-20T00:00:00.000Z",
  });
  assert.equal(resolved.origin, "custom");
  assert.deepEqual(resolved.rates, { inputUncachedTokens: 5, outputTextTokens: 15 });

  const cost = calculateCost({
    catalog: customCatalog,
    customRevisions,
    model: "acme-custom-chat",
    timestamp: "2026-08-20T00:00:00.000Z",
    usage: { inputUncachedTokens: 1_000_000, outputTextTokens: 1_000_000 },
  });
  assert.equal(cost.status, "estimated");
  assert.ok(Math.abs(cost.amountCny - 20) < 0.000001);
});
