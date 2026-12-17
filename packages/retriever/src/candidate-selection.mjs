import { sourceCalendarTimeKnown } from '@suzu-memory/core';
import { lexicalCoverage } from './query.mjs';

const clean = value => String(value ?? '').trim();

function candidateRelevanceScore(candidate) {
  const value = Number(candidate?.score);
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

export function candidateTieBreakTimestamp(node) {
  if (!sourceCalendarTimeKnown(node)) return Number.NEGATIVE_INFINITY;
  const value = Date.parse(node?.recorded_at || "");
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

export function compareCandidateRank(left, right) {
  const scoreDiff = candidateRelevanceScore(right) - candidateRelevanceScore(left);
  if (scoreDiff) return scoreDiff;
  const importanceDiff = Number(right?.node?.importance || 0) - Number(left?.node?.importance || 0);
  if (importanceDiff) return importanceDiff;
  const rightTime = candidateTieBreakTimestamp(right?.node);
  const leftTime = candidateTieBreakTimestamp(left?.node);
  if (rightTime !== leftTime) return rightTime - leftTime;
  return clean(left?.node?.id).localeCompare(clean(right?.node?.id));
}

export function hasDirectSelfHit(candidate) {
  if (!candidate || typeof candidate !== 'object') return false;
  if (candidate.lexical?.overlap > 0 || candidate.lexical?.exactPhrase) return true;
  if (Number(candidate.bm25?.normalizedScore || 0) > 0) return true;
  if (Array.isArray(candidate.routeMatches)
    && candidate.routeMatches.some(match => match?.route === 'entity' && match?.independentlyAdmissible === true)) {
    return true;
  }
  return false;
}

function shouldPreserveNeighborBoosted(winner, loser) {
  return !winner.neighborBoostedUtterance
    && Boolean(loser?.neighborBoostedUtterance)
    && !winner.continuationAnchor
    && !hasDirectSelfHit(winner);
}

export function fuseCandidateLanes(structuredCandidates, episodicCandidates, maximum) {
  const limit = Math.max(0, Math.trunc(Number(maximum) || 0));
  const byMemoryId = new Map();
  const addLane = (values, retrievalLane) => {
    values.forEach((candidate, index) => {
      const normalized = {
        ...candidate,
        retrievalLane: candidate.node.kind === "utterance" ? "episodic-evidence"
          : clean(candidate.retrievalLane) || retrievalLane || "structured-memory",
        laneRank: index + 1,
      };
      const existing = byMemoryId.get(candidate.node.id);
      if (!existing || candidateRelevanceScore(normalized) > candidateRelevanceScore(existing)) {
        if (existing && normalized.admission === 'convergence-only' && existing.admission !== 'convergence-only') {
          normalized.admission = existing.admission;
        }
        if (shouldPreserveNeighborBoosted(normalized, existing)) {
          normalized.neighborBoostedUtterance = true;
        }
        byMemoryId.set(candidate.node.id, normalized);
      } else {
        const upgradeAdmission = existing.admission === 'convergence-only' && normalized.admission !== 'convergence-only';
        const preserveBoosted = shouldPreserveNeighborBoosted(existing, normalized);
        if (upgradeAdmission || preserveBoosted) {
          byMemoryId.set(candidate.node.id, {
            ...existing,
            ...(upgradeAdmission && { admission: normalized.admission }),
            ...(preserveBoosted && { neighborBoostedUtterance: true }),
          });
        }
      }
    });
  };
  addLane(structuredCandidates, "structured-memory");
  addLane(episodicCandidates, "episodic-evidence");

  // Candidate rank must express relevance, rather than alternate a structured
  // summary and raw evidence. The two lanes already use the same hybrid score
  // construction; the separate presentation formatter still decides how much
  // conclusion/evidence text reaches the model in an ordinary conversation.
  return [...byMemoryId.values()]
    .sort(compareCandidateRank)
    .slice(0, limit);
}

export function normalizedEvidenceLimit(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return Math.max(0, Math.floor(Number(fallback) || 0));
  return Math.max(0, Math.floor(numeric));
}

function optionalNonNegativeInteger(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return Math.trunc(numeric);
}

export function isRawEvidenceMemory(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.kind === 'utterance') return true;
  if (node.metadata?.stateEvidence || node.metadata?.preferenceEvidence) return true;
  const id = clean(node.id);
  return id.startsWith('state-evidence-') || id.startsWith('preference-evidence-');
}

export function isCompanionUtterance(node) {
  if (node?.kind !== 'utterance') return false;
  if (node.subject_role === 'agent') return true;
  const perspective = clean(node.perspective).toLowerCase();
  return perspective === 'assistant' || perspective === 'companion';
}

export function resolveRecallSlotQuota(maximum, options = {}) {
  const total = Math.max(1, Math.trunc(Number(maximum) || 1));
  const configuredMaxRaw = optionalNonNegativeInteger(options?.maximumRawEvidenceMemories);
  const configuredMinDistilled = optionalNonNegativeInteger(options?.minimumDistilledMemories);
  if (configuredMaxRaw !== null || configuredMinDistilled !== null) {
    const rawCap = configuredMaxRaw !== null
      ? Math.min(total, configuredMaxRaw)
      : Math.max(0, total - Math.min(total, configuredMinDistilled));
    const distilledFloor = configuredMinDistilled !== null
      ? Math.min(total, configuredMinDistilled)
      : Math.max(0, total - rawCap);
    return { maximum: total, distilledFloor, rawCap };
  }
  if (total <= 2) return { maximum: total, distilledFloor: 0, rawCap: total };
  const rawCap = Math.min(3, Math.max(1, Math.round(total * 0.3)));
  const distilledFloor = Math.max(0, total - rawCap);
  return { maximum: total, distilledFloor, rawCap };
}

export function hasExplicitScoreMultiplier(value) {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
}

function normalizeScoreMultiplier(value, fallback) {
  return hasExplicitScoreMultiplier(value)
    ? Math.max(0, Math.min(1, Number(value)))
    : fallback;
}

function isStrongExactRawLexicalMatch(lexical, options) {
  if (!lexical || typeof lexical !== 'object') return false;
  const queryTerms = Array.isArray(lexical.queryTerms) ? lexical.queryTerms : [];
  const matchedTerms = Array.isArray(lexical.matchedTerms) ? lexical.matchedTerms : [];
  if (lexical.exactPhrase === true) {
    const terms = matchedTerms.length ? matchedTerms : queryTerms;
    const hasLongTerm = terms.some(term => Array.from(clean(term)).length >= 4);
    if (queryTerms.length >= 2 || hasLongTerm) return true;
  }
  const overlap = Number(lexical.overlap || 0);
  const strongLexicalScore = Number(options?.strongLexicalScore ?? 4);
  const admissionScore = Number(lexical.admissionScore ?? lexical.score ?? 0);
  return overlap >= 3
    && lexicalCoverage({ ...lexical, queryTerms }) >= 0.85
    && admissionScore >= strongLexicalScore * 2;
}

function hasVectorRouteMatch(candidate, options) {
  if (Array.isArray(candidate?.routeMatches)
    && candidate.routeMatches.some(match => match?.route === 'vector')) {
    return true;
  }
  const minimumVectorSimilarity = Number(options?.minimumVectorSimilarity ?? 0.42);
  return Number.isFinite(candidate?.similarity) && candidate.similarity >= minimumVectorSimilarity;
}

export function isPotentialNeighborBoostedUtterance(candidate, options) {
  const node = candidate?.node;
  if (!node || node.kind !== 'utterance' || candidate.continuationAnchor) return false;
  if (!hasVectorRouteMatch(candidate, options)) return false;
  return !hasDirectSelfHit(candidate);
}

function isNeighborBoostedUtteranceCandidate(candidate, options) {
  if (!isPotentialNeighborBoostedUtterance(candidate, options)) return false;
  const neighborUtteranceIds = options?.neighborUtteranceIds;
  return Boolean(neighborUtteranceIds && typeof neighborUtteranceIds.has === 'function'
    && neighborUtteranceIds.has(candidate.node.id));
}

export function applyRawEvidencePolicy(candidates, options = {}) {
  if (!Array.isArray(candidates) || !candidates.length) return [];
  const rawMultiplier = normalizeScoreMultiplier(options?.rawEvidenceScoreMultiplier, 0.8);
  const companionExplicit = options?.companionUtteranceMultiplierExplicit !== undefined
    ? Boolean(options.companionUtteranceMultiplierExplicit)
    : hasExplicitScoreMultiplier(options?.companionUtteranceScoreMultiplier);
  const configuredCompanion = normalizeScoreMultiplier(options?.companionUtteranceScoreMultiplier, 0.65);
  const companionMultiplier = companionExplicit
    ? configuredCompanion
    : Math.min(rawMultiplier, configuredCompanion);
  const neighborMultiplier = normalizeScoreMultiplier(options?.neighborBoostedUtteranceScoreMultiplier, 0.75);

  return candidates.map((candidate) => {
    const node = candidate?.node;
    if (!isRawEvidenceMemory(node) || candidate.continuationAnchor) return candidate;
    let score = Number(candidate.score || 0);
    let changed = false;
    let neighborBoostedUtterance = Boolean(candidate.neighborBoostedUtterance);
    const routeContributions = { ...(candidate.routeContributions || {}) };

    if (isCompanionUtterance(node)) {
      if (companionMultiplier < 1) {
        const before = score;
        score = before * companionMultiplier;
        routeContributions['companion-utterance'] = score - before;
        changed = true;
      }
    } else if (!isStrongExactRawLexicalMatch(candidate.lexical, options) && rawMultiplier < 1) {
      const before = score;
      score = before * rawMultiplier;
      routeContributions['raw-evidence'] = score - before;
      changed = true;
    }

    if (isNeighborBoostedUtteranceCandidate(candidate, options)) {
      neighborBoostedUtterance = true;
      changed = true;
      if (neighborMultiplier < 1) {
        const before = score;
        score = before * neighborMultiplier;
        routeContributions['neighbor-boosted-utterance'] = score - before;
      }
    }

    if (!changed) return candidate;
    return {
      ...candidate,
      score,
      ...(neighborBoostedUtterance && { neighborBoostedUtterance: true }),
      routeContributions,
    };
  }).sort(compareCandidateRank);
}
