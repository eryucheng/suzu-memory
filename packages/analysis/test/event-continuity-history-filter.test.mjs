import assert from 'node:assert/strict';
import test from 'node:test';
import { closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import {
  MAXIMUM_HISTORY_MEMORIES,
  MINIMUM_HISTORY_SIMILARITY,
  filterHistoryCandidatesBySimilarity,
  findOrganizationHistoryCandidates,
  rankEventContinuityCandidates,
} from '../src/event-continuity.mjs';

function cosineVector(similarity) {
  return [similarity, Math.sqrt(Math.max(0, 1 - similarity * similarity))];
}

function createFixture(agentId = 'owner') {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const seed = ({ id, title = id, content, knownAt, kind = 'event', vector, model = 'test-embed' }) => {
    const source = repository.upsertSource({
      agentId,
      sourceKind: 'conversation',
      externalId: `src-${id}`,
      content,
      occurredAt: knownAt,
      knownAt,
    });
    repository.upsertMemory({
      id,
      agentId,
      kind,
      layer: kind === 'event' ? 'episodic' : 'semantic',
      title,
      content,
      knownAt,
      ...(kind === 'event' ? { eventStart: knownAt } : {}),
      subjectRole: 'user',
      subjectKey: 'lin',
      reality: 'real',
      worldId: 'primary',
      worldFrame: 'physical',
    });
    repository.linkSource(id, source.id);
    if (vector) {
      repository.upsertEmbedding({ memoryId: id, model, vector, contentHash: id });
    }
    return source;
  };
  return { repository, agentId, seed };
}

test('findOrganizationHistoryCandidates enforces >= 0.50 cosine similarity for vector and BM25 recall while preserving direct links and no-vector fallbacks', () => {
  assert.equal(MINIMUM_HISTORY_SIMILARITY, 0.5);
  assert.equal(MAXIMUM_HISTORY_MEMORIES, 24);
  const { repository, agentId, seed } = createFixture();
  const model = 'test-embed';

  // Vector-only candidates around the 0.50 boundary (distinct wording so BM25 does not match)
  seed({ id: 'vec-low-47', content: 'Alpine glacier survey notes from winter expedition.', knownAt: '2026-01-01T08:00:00Z', vector: cosineVector(0.47), model });
  seed({ id: 'vec-low-49', content: 'Copper kettle polishing routine in attic workshop.', knownAt: '2026-01-02T08:00:00Z', vector: cosineVector(0.49), model });
  seed({ id: 'vec-exact-50', content: 'Velvet curtains hung near the northern balcony.', knownAt: '2026-01-03T08:00:00Z', vector: cosineVector(0.5), model });
  seed({ id: 'vec-high-72', content: 'Silver compass packed inside the cedar drawer.', knownAt: '2026-01-04T08:00:00Z', vector: cosineVector(0.72), model });

  // BM25-matching candidates (share rare keyword "quartz-chronometer")
  seed({ id: 'bm25-low', content: 'Repaired the antique quartz-chronometer casing yesterday.', knownAt: '2026-01-05T08:00:00Z', vector: cosineVector(0.35), model });
  seed({ id: 'bm25-high', content: 'Calibrated the antique quartz-chronometer spring tension.', knownAt: '2026-01-06T08:00:00Z', vector: cosineVector(0.62), model });
  seed({ id: 'bm25-no-vector', content: 'Ordered replacement glass for the quartz-chronometer dial.', knownAt: '2026-01-07T08:00:00Z' });
  seed({ id: 'bm25-same-thread', content: 'Checked quartz-chronometer receipt at the pawnshop.', knownAt: '2026-01-08T08:00:00Z', vector: cosineVector(0.15), model });
  const sharedSource = seed({ id: 'bm25-shared-source', content: 'Wrapped the quartz-chronometer box in linen cloth.', knownAt: '2026-01-09T08:00:00Z', vector: cosineVector(0.1), model });

  // New anchor memory
  seed({ id: 'new-anchor', content: 'Delivered the quartz-chronometer to the harbor watchmaker.', knownAt: '2026-02-01T08:00:00Z', vector: [1, 0], model });
  repository.upsertEdge({ agentId, fromMemoryId: 'new-anchor', toMemoryId: 'bm25-same-thread', relation: 'same_thread', weight: 1, confidence: 1 });
  repository.linkSource('new-anchor', sharedSource.id);

  const withVectors = findOrganizationHistoryCandidates({
    repository,
    agentId,
    memoryIds: ['new-anchor'],
    includeContinuity: true,
    embeddingModel: model,
  });
  const ids = new Set(withVectors.candidateIds);
  assert.ok(!ids.has('vec-low-47'), '< 0.50 vector candidate (0.47) must be filtered out.');
  assert.ok(!ids.has('vec-low-49'), '< 0.50 vector candidate (0.49) must be filtered out.');
  assert.ok(ids.has('vec-exact-50'), 'Exact 0.50 cosine candidate must be retained.');
  assert.ok(ids.has('vec-high-72'), '>= 0.50 vector candidate must be retained.');
  assert.ok(!ids.has('bm25-low'), 'BM25 candidate with < 0.50 cosine similarity must be filtered out.');
  assert.ok(ids.has('bm25-high'), 'BM25 candidate with >= 0.50 cosine similarity must be retained.');
  assert.ok(ids.has('bm25-no-vector'), 'BM25 candidate without a vector must be retained as fallback.');
  assert.ok(ids.has('bm25-same-thread'), 'Direct same_thread candidate must be retained despite < 0.50 cosine.');
  assert.ok(ids.has('bm25-shared-source'), 'Direct shared_source candidate must be retained despite < 0.50 cosine.');

  // Without embeddingModel, BM25 fallback keeps bm25-low as well.
  const withoutModel = findOrganizationHistoryCandidates({
    repository,
    agentId,
    memoryIds: ['new-anchor'],
    includeContinuity: true,
  });
  assert.ok(withoutModel.candidateIds.includes('bm25-low'));
  assert.ok(withoutModel.candidateIds.includes('bm25-no-vector'));
});

test('filterHistoryCandidatesBySimilarity filters with valid anchor subset when some anchors lack vectors and skips only when no anchor has a vector', () => {
  const { repository, agentId, seed } = createFixture();
  const model = 'test-embed';

  seed({ id: 'cand-match-a', content: 'Candidate aligned with anchor A.', knownAt: '2026-01-01T08:00:00Z', vector: [0.9, 0.4359], model });
  seed({ id: 'cand-match-b', content: 'Candidate aligned with anchor B.', knownAt: '2026-01-02T08:00:00Z', vector: [0.1, 0.995], model });
  seed({ id: 'cand-low-both', content: 'Candidate dissimilar to both anchors.', knownAt: '2026-01-03T08:00:00Z', vector: [-0.8, -0.6], model });
  seed({ id: 'cand-no-vec', content: 'Candidate with no embedding.', knownAt: '2026-01-04T08:00:00Z' });
  seed({ id: 'cand-direct-link', content: 'Direct thread candidate with low vector.', knownAt: '2026-01-05T08:00:00Z', vector: [-0.9, -0.4359], model });
  seed({ id: 'cand-protected', content: 'Protected candidate with low vector.', knownAt: '2026-01-06T08:00:00Z', vector: [-0.9, -0.4359], model });
  seed({ id: 'new-a', content: 'Anchor A.', knownAt: '2026-02-01T08:00:00Z', vector: [1, 0], model });
  seed({ id: 'new-b', content: 'Anchor B.', knownAt: '2026-02-02T08:00:00Z', vector: [0, 1], model });
  seed({ id: 'new-no-vec', content: 'Anchor without embedding.', knownAt: '2026-02-03T08:00:00Z' });
  repository.upsertEdge({ agentId, fromMemoryId: 'new-no-vec', toMemoryId: 'cand-direct-link', relation: 'same_thread', weight: 1, confidence: 1 });

  const allCandidates = ['cand-match-a', 'cand-match-b', 'cand-low-both', 'cand-no-vec', 'cand-direct-link', 'cand-protected'];
  const filtered = filterHistoryCandidatesBySimilarity({
    repository,
    agentId,
    anchorMemoryIds: ['new-a', 'new-b'],
    candidateIds: allCandidates,
    embeddingModel: model,
    protectedIds: new Set(['cand-protected']),
  });
  assert.deepEqual(filtered, ['cand-match-a', 'cand-match-b', 'cand-no-vec', 'cand-protected']);

  // Partial missing anchor vectors: still filters against validAnchorVectors (['new-a']) while keeping protectedIds and direct links.
  const withPartialAnchorVectors = filterHistoryCandidatesBySimilarity({
    repository,
    agentId,
    anchorMemoryIds: ['new-a', 'new-no-vec'],
    candidateIds: allCandidates,
    embeddingModel: model,
    protectedIds: new Set(['cand-protected']),
  });
  assert.deepEqual(withPartialAnchorVectors, ['cand-match-a', 'cand-no-vec', 'cand-direct-link', 'cand-protected']);

  // No valid anchor vectors at all: skips similarity filtering.
  const withNoAnchorVectors = filterHistoryCandidatesBySimilarity({
    repository,
    agentId,
    anchorMemoryIds: ['new-no-vec'],
    candidateIds: allCandidates,
    embeddingModel: model,
  });
  assert.deepEqual(withNoAnchorVectors, allCandidates);
});

test('rankEventContinuityCandidates excludes < 0.50 recent events when vectors exist while keeping >= 0.50 and direct links', () => {
  const { repository, agentId, seed } = createFixture();
  const model = 'test-embed';

  seed({ id: 'old-relevant', content: 'Reserved coastal ferry tickets.', knownAt: '2026-01-01T08:00:00Z', vector: cosineVector(0.75), model });
  seed({ id: 'old-direct', content: 'Confirmed berth number with clerk.', knownAt: '2026-01-02T08:00:00Z', vector: cosineVector(0.1), model });
  seed({ id: 'old-unrelated-recent', content: 'Bought green tea leaves at the market.', knownAt: '2026-01-03T08:00:00Z', vector: cosineVector(0.25), model });
  seed({ id: 'new-event', content: 'Boarded the coastal ferry at dawn.', knownAt: '2026-02-01T08:00:00Z', vector: [1, 0], model });
  repository.upsertEdge({ agentId, fromMemoryId: 'new-event', toMemoryId: 'old-direct', relation: 'same_thread', weight: 1, confidence: 1 });

  const ranked = rankEventContinuityCandidates({
    repository,
    agentId,
    memoryIds: ['new-event'],
    embeddingModel: model,
  });
  assert.ok(ranked.candidateIds.includes('old-relevant'));
  assert.ok(ranked.candidateIds.includes('old-direct'));
  assert.ok(!ranked.candidateIds.includes('old-unrelated-recent'), 'Recent unrelated event with < 0.50 cosine must not leak back in.');
});
