import {
  boundedOccurrences,
  lexicalScore,
  prepareLexicalQuery,
  recallCorePhrases,
  segmentedRecallTerms,
} from "./query.mjs";
import { maskQuotedText, replaceQuotedText } from './query-text.mjs';

function clean(value) {
  return String(value ?? "").trim();
}

function unit(value) {
  return Math.max(0, Math.min(1, Number(value) || 0));
}

function characterLength(value) {
  return Array.from(clean(value)).length;
}

function trueBm25Rank(value) {
  const rank = Number(value);
  return Number.isFinite(rank) && rank < 0;
}

function preparedBm25Queries(query, prepared, { maximumQueries = 8, entityLabels = [] } = {}) {
  const text = String(query || '');
  const limit = Math.max(0, Math.trunc(Number(maximumQueries) || 0));
  const usableTerms = new Set(prepared.topicTerms || prepared.queryTerms);
  const groups = [...maskQuotedText(text).matchAll(/[^\n，。！？、,.!?；;：:]+/gu)].map(match => {
    const clause = text.slice(match.index, match.index + match[0].length);
    const normalized = clause.normalize('NFKC').toLowerCase();
    const literals = [];
    replaceQuotedText(clause, quote => { literals.push(quote.slice(1, -1).normalize('NFKC').toLowerCase().trim()); return quote; });
    const phrases = recallCorePhrases(clause);
    const phraseTerms = phrases.map(phrase => segmentedRecallTerms(phrase).filter(term =>
      usableTerms.has(term) || characterLength(term) > 4 && [...usableTerms].some(clue => term.includes(clue))));
    const terms = [];
    for (let index = 0; phraseTerms.some(terms => terms.length > index); index++) {
      for (const choices of phraseTerms) if (choices[index]) terms.push(choices[index]);
    }
    return [
      ...literals.map(term => ({ text: term, source: 'quoted-topic' })),
      ...entityLabels.filter(label => /^[\p{Script=Latin}\p{N}\s'_’.-]+$/u.test(label)
        ? boundedOccurrences(normalized, label).length : normalized.includes(label)).map(term => ({ text: term, source: 'entity-label' })),
      ...[...new Set(terms)].map(term => ({ text: term, source: 'lexical-term' })),
      ...phrases.map(phrase => ({ text: phrase, source: 'core-phrase' })),
    ];
  });
  const values = [];
  const seen = new Set();
  for (let index = 0; values.length < limit && groups.some(group => group.length > index); index++) {
    for (const group of groups) {
      if (values.length === limit) break;
      const entry = group[index];
      if (!entry || seen.has(entry.text)) continue;
      const short = /^\p{Script=Han}{2}$/u.test(entry.text);
      if (!short && characterLength(entry.text) < 3) continue;
      seen.add(entry.text);
      values.push(short ? { ...entry, source: 'short-term' } : entry);
    }
  }
  return values;
}

export function planBm25Queries(query, options = {}) {
  return preparedBm25Queries(query, prepareLexicalQuery(query), options);
}

export function collectBm25SeedScores({
  repository,
  agentId,
  query,
  maximumQueries = 8,
  maximumResultsPerQuery = 20,
  preparedQuery = null,
  entityLabels = [],
  worldId = "",
  worldFrame = "",
  eligibleMemoryIds = null,
}) {
  const prepared = preparedQuery || prepareLexicalQuery(query);
  const queries = preparedBm25Queries(query, prepared, { maximumQueries, entityLabels });
  if (!queries.length) {
    return {
      status: "not-run",
      scores: new Map(),
      audit: {
        status: "not-run",
        reason: "no-fts-compatible-query",
        queries: [],
        queryCount: 0,
        matchedMemoryCount: 0,
        ignoredLikeFallbackCount: 0,
        matches: [],
      },
    };
  }

  const topicTerms = new Set(prepared.topicTerms || prepared.queryTerms);
  const queryEnglishTerms = Object.keys(prepared.englishForms).filter(term => topicTerms.has(term));
  const byMemory = new Map();
  const lexicalMatches = new Map();
  let ignoredLikeFallbackCount = 0;
  let rejectedWordBoundaryCount = 0;
  let examinedFtsMatchCount = 0;
  const shortTerms = queries.filter(query => query.source === 'short-term').map(query => query.text);
  const eligibleSelection = eligibleMemoryIds?.where ? eligibleMemoryIds : null;
  const eligibility = eligibleSelection ? { eligibleSelection } : { eligibleMemoryIds };
  const shortMatches = shortTerms.length ? Map.groupBy(repository.searchShortLexical?.(agentId, shortTerms, {
    ...eligibility, worldId, worldFrame, limit: maximumResultsPerQuery,
  }) || [], hit => hit.term) : new Map();
  const addHit = (id, planned, hit, strength) => {
    const current = byMemory.get(id) || { memoryId: id, hits: [], matchedQueries: new Set(), bestRankEvidence: 0 };
    current.hits.push({ query: planned.text, source: planned.source, ...hit });
    current.matchedQueries.add(planned.text);
    current.bestRankEvidence = Math.max(current.bestRankEvidence, strength);
    byMemory.set(id, current);
  };
  for (const planned of queries) {
    if (planned.source === 'short-term') {
      for (const { id, documentFrequency, documentCount: corpus, rank } of shortMatches.get(planned.text) || []) {
        const specificity = corpus > 1 ? Math.log((corpus + 1) / documentFrequency) / Math.log(corpus + 1) : 1;
        addHit(id, planned, { rank, resultCount: documentFrequency, searchRank: 0, specificity },
          specificity / Math.sqrt(rank));
      }
      continue;
    }
    const englishTerms = queryEnglishTerms.filter(term => boundedOccurrences(
      planned.text.normalize('NFKC').toLowerCase(), term).length);
    const matches = repository.search(agentId, planned.text, {
      includeArchived: true, limit: maximumResultsPerQuery, worldId, worldFrame, ...eligibility, rankOnly: true,
      acceptMatch(memory, document) {
        if (eligibleMemoryIds ? !eligibleMemoryIds.has(memory.id) : memory.status === 'archived') return false;
        if (trueBm25Rank(memory.search_rank)) examinedFtsMatchCount++;
        if (!englishTerms.length) return true;
        if (!lexicalMatches.has(memory.id)) lexicalMatches.set(memory.id, new Set(lexicalScore(prepared,
          document).matchedTerms));
        const accepted = englishTerms.every(term => lexicalMatches.get(memory.id).has(term));
        if (!accepted && trueBm25Rank(memory.search_rank)) rejectedWordBoundaryCount++;
        return accepted;
      },
    });
    const ranked = matches.filter(memory => trueBm25Rank(memory.search_rank)
      && (eligibleMemoryIds ? eligibleMemoryIds.has(memory.id) : memory.status !== 'archived'));
    ignoredLikeFallbackCount += matches.length - ranked.length;
    const resultCount = ranked.length;
    let rank = 0;
    for (let index = 0; index < ranked.length; index += 1) {
      const memory = ranked[index];
      if (index === 0 || Number(memory.search_rank) !== Number(ranked[index - 1].search_rank)) rank = index + 1;
      const selectivity = 1 / Math.sqrt(Math.max(1, resultCount));
      const rankEvidence = (1 / rank) * selectivity;
      addHit(memory.id, planned, {
        rank,
        resultCount,
        searchRank: Number(memory.search_rank),
      }, rankEvidence);
    }
  }

  const scores = new Map();
  for (const match of byMemory.values()) {
    const coverage = match.matchedQueries.size / Math.max(1, queries.length);
    const normalizedScore = unit(match.bestRankEvidence * 0.7 + coverage * 0.3);
    scores.set(match.memoryId, {
      normalizedScore,
      coverage,
      matchedQueryCount: match.matchedQueries.size,
      queryCount: queries.length,
      bestRank: Math.min(...match.hits.map((hit) => hit.rank)),
      bestSearchRank: Math.min(...match.hits.map((hit) => hit.searchRank)),
      matchedQueries: [...match.matchedQueries],
      shortOnly: match.hits.every(hit => hit.source === 'short-term'),
      hits: match.hits,
    });
  }

  const auditMatches = [...scores.entries()]
    .map(([memoryId, score]) => ({ memoryId, ...score }))
    .sort((left, right) => right.normalizedScore - left.normalizedScore)
    .slice(0, 20);
  return {
    status: "ready",
    scores,
    audit: {
      status: "ready",
      queries,
      queryCount: queries.length,
      matchedMemoryCount: scores.size,
      ignoredLikeFallbackCount,
      rejectedWordBoundaryCount,
      examinedFtsMatchCount,
      matches: auditMatches,
    },
  };
}
