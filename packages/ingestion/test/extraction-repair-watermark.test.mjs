import assert from 'node:assert/strict';
import test from 'node:test';

import { buildLongTermExtractionInput, mapExtractionDraft } from '@suzu-memory/extraction';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { repairExtractionCandidates } from '../src/extraction-repair.mjs';

const AGENT_ID = 'repair-watermark-agent';
const IDENTITY = Object.freeze({
  agentId: AGENT_ID,
  spaceId: AGENT_ID,
  companionId: AGENT_ID,
  companionName: 'Suzu',
  primaryUserId: 'user-lin',
  primaryUserName: 'Lin',
});

function buildFixtureState(count) {
  const texts = Array.from({ length: count }, (_, i) => `Lin finished milestone ${i + 1} on schedule.`);
  const built = buildLongTermExtractionInput({
    identity: IDENTITY,
    messages: texts.map((text, i) => ({
      id: `msg-${i + 1}`,
      role: 'user',
      speaker: 'Lin',
      text,
      timestamp: `2026-08-10T0${i + 1}:00:00Z`,
    })),
  });
  const makeWireMemory = i => ({
    category: 'event',
    title: `Milestone ${i + 1}`,
    content: `⟦P2⟧ finished milestone ${i + 1} on schedule.`,
    subject: { ref: 'P2' },
    actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
    reality: 'real',
    evidenceMode: 'explicit',
    temporalState: 'completed',
    confidence: 0.9,
    importance: 0.6,
    evidence: [`M000${i + 1}`],
  });
  const makeBrokenDraft = i => mapExtractionDraft({
    memories: [{
      category: 'event',
      title: `Milestone ${i + 1}`,
      content: `⟦P2⟧ finished milestone ${i + 1} on schedule.`,
      subject: { ref: 'P2' },
      actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
      reality: 'real',
      evidenceMode: 'explicit',
      temporalState: 'completed',
      confidence: -1,
      importance: 0.6,
      sourceRefs: [`M000${i + 1}`],
    }],
  }, built.personModel);

  const state = {
    agentId: AGENT_ID,
    messages: built.messages,
    participants: built.participants,
    timeZone: built.timeZone,
    candidates: Array.from({ length: count }, (_, i) => ({
      index: i,
      evidenceSourceRefs: [`M000${i + 1}`],
      draft: makeBrokenDraft(i),
      reason: 'confidence must be within [0, 1].',
    })),
  };
  return { state, makeWireMemory };
}

test('extraction-repair salvages completed prefix from MAX_TOKENS partialOutput, repacks omitted items with queued tail, and preserves retry quota', async () => {
  const { state, makeWireMemory } = buildFixtureState(6);
  const seenBatches = [];
  let candidate2PendingCalls = 0;

  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      const wire = JSON.parse(payload.messages[1].content);
      const indices = wire.candidates.map(item => item.candidateIndex);
      seenBatches.push(indices);

      if (seenBatches.length === 1) {
        // Close candidate 0 (repaired) and candidate 1 (rejected), truncate mid-JSON on candidate 2.
        const r0 = { candidateIndex: 0, status: 'repaired', memories: [makeWireMemory(0)] };
        const r1 = { candidateIndex: 1, status: 'rejected', reason: 'Unsupported duplicate.' };
        const truncated = `{"results":[${JSON.stringify(r0)},${JSON.stringify(r1)},{"candidateIndex":2,"status":"repaired","memories":[{"title":"cut`;
        return Response.json({
          id: 'rep-trunc-1',
          model: 'fixture',
          usage: { prompt_tokens: 120, completion_tokens: 200 },
          choices: [{ finish_reason: 'length', message: { content: truncated } }],
        });
      }

      const results = indices.map(idx => {
        if (idx === 2 && ++candidate2PendingCalls < 3) {
          return { candidateIndex: 2, status: 'pending', reason: `Need attempt ${candidate2PendingCalls}.` };
        }
        return { candidateIndex: idx, status: 'repaired', memories: [makeWireMemory(idx)] };
      });
      return Response.json({
        id: `rep-ok-${seenBatches.length}`,
        model: 'fixture',
        usage: { prompt_tokens: 100, completion_tokens: 160 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ results }) } }],
      });
    },
  });

  // Allow at most 4 candidates per batch so [4, 5] stay queued during Call 1.
  const generator = Object.assign(request => native(request), {
    measureInputTokens: request => JSON.parse(request.input).candidates.length * 4_500,
    outputTokenLimit: 4_096,
  });

  const result = await repairExtractionCandidates({ state, generator });

  // Call 1: [0, 1, 2, 3] truncates after 0 (repaired) & 1 (rejected).
  // Call 2: omitted [2, 3] return to queue head and repack with queued [4, 5] -> [2, 3, 4, 5].
  // Candidate 2 was NOT penalized for Call 1 truncation, so it still gets all 3 repair attempts (pending x2, repaired on 3rd).
  assert.deepEqual(seenBatches, [
    [0, 1, 2, 3],
    [2, 3, 4, 5],
    [2],
    [2],
  ]);
  assert.equal(result.state, null);
  assert.equal(result.recoveredCount, 5);
  assert.equal(result.memories.length, 5);
  assert.deepEqual(result.rejected, [{ index: 1, reason: 'Unsupported duplicate.' }]);
  assert.deepEqual(result.generations.map(g => g.requestId), ['rep-trunc-1', 'rep-ok-2', 'rep-ok-3', 'rep-ok-4']);
});

test('extraction-repair halves window on zero-progress MAX_TOKENS and isolates unfinishable single candidate without blocking siblings', async () => {
  const { state, makeWireMemory } = buildFixtureState(4);
  const seenBatches = [];

  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      const wire = JSON.parse(payload.messages[1].content);
      const indices = wire.candidates.map(item => item.candidateIndex);
      seenBatches.push(indices);

      if (indices.includes(0)) {
        // Unclosed JSON prefix -> partialOutput === null (0 progress).
        return Response.json({
          id: `rep-zero-${seenBatches.length}`,
          model: 'fixture',
          usage: { prompt_tokens: 90, completion_tokens: 300 },
          choices: [{ finish_reason: 'length', message: { content: '{"results":[' } }],
        });
      }

      return Response.json({
        id: `rep-ok-${seenBatches.length}`,
        model: 'fixture',
        usage: { prompt_tokens: 90, completion_tokens: 150 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
          results: indices.map(idx => ({ candidateIndex: idx, status: 'repaired', memories: [makeWireMemory(idx)] })),
        }) } }],
      });
    },
  });

  const result = await repairExtractionCandidates({ state, generator: native });

  // Defense 1 halves [0,1,2,3] -> [0,1] -> [0]; Defense 2 isolates [0] and restores full window for [1,2,3].
  assert.deepEqual(seenBatches, [
    [0, 1, 2, 3],
    [0, 1],
    [0],
    [1, 2, 3],
  ]);
  assert.equal(result.recoveredCount, 3);
  assert.equal(result.memories.length, 3);
  assert.ok(result.state);
  assert.deepEqual(result.state.candidates.map(item => item.index), [0]);
  assert.equal(result.state.requestFailures.length, 1);
  assert.deepEqual(result.state.requestFailures[0].candidateIndices, [0]);
  assert.match(result.state.requestFailures[0].reason, /token limit/i);
});

test('extraction-repair defense 3b isolates a repeatedly omitted head candidate even across sourceIsCurrent refreshes', async () => {
  const { state, makeWireMemory } = buildFixtureState(6);
  const seenBatches = [];

  const generator = Object.assign(async request => {
    const indices = JSON.parse(request.input).candidates.map(item => item.candidateIndex);
    seenBatches.push(indices);
    if (indices.includes(0)) {
      if (indices.length === 1) {
        throw Object.assign(new Error('Candidate 0 exceeded output limit.'), {
          code: 'MAX_TOKENS',
          partialOutput: { results: [] },
          model: 'fixture',
          requestId: `stall-${seenBatches.length}`,
        });
      }
      // Out-of-order partial commit of one sibling while candidate 0 stays at queue head.
      const sibling = indices[1];
      throw Object.assign(new Error('Truncated before candidate 0.'), {
        code: 'MAX_TOKENS',
        partialOutput: { results: [{ candidateIndex: sibling, status: 'repaired', memories: [makeWireMemory(sibling)] }] },
        model: 'fixture',
        requestId: `stall-${seenBatches.length}`,
      });
    }
    return {
      model: 'fixture',
      requestId: `ok-${seenBatches.length}`,
      output: { results: indices.map(idx => ({ candidateIndex: idx, status: 'repaired', memories: [makeWireMemory(idx)] })) },
    };
  }, {
    measureInputTokens: request => JSON.parse(request.input).candidates.length * 4_500,
    outputTokenLimit: 4_096,
  });

  const result = await repairExtractionCandidates({
    state,
    generator,
    // Forces selectCurrentRepairCandidates to allocate fresh candidate objects on every batch refresh.
    sourceIsCurrent: () => true,
  });

  // [0,1,2,3] -> commits 1 (stall=1)
  // [0,2,3,4] -> commits 2 (stall=2, cap=2)
  // [0,3]     -> commits 3 (stall=3 > 2 -> fuse cap=1)
  // [0]       -> 0 progress -> Defense 2 isolates [0] and restores full window
  // [4,5]     -> completes cleanly
  assert.deepEqual(seenBatches, [
    [0, 1, 2, 3],
    [0, 2, 3, 4],
    [0, 3],
    [0],
    [4, 5],
  ]);
  assert.equal(result.recoveredCount, 5);
  assert.deepEqual(result.state.candidates.map(item => item.index), [0]);
  assert.deepEqual(result.state.requestFailures.map(f => f.candidateIndices), [[0]]);
});
