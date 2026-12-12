import { lexicalCoverage, lexicalScore, prepareLexicalQuery } from "./query.mjs";
import { utteranceStatements } from './query-text.mjs';
import { buildMemorySearchDocument, expectedCalendarDate, expectedCalendarRange, isProvisionalMemory, memoryIdentitySearchLabels } from '@suzu-memory/core';
import { naturalDecayAdjustment } from "./natural-decay.mjs";

function clean(value) {
  return String(value ?? "").trim();
}

function unit(value) {
  return Math.max(0, Math.min(1, Number(value) || 0));
}

export function lexicalRoute(lexical, options, indexedMatches = false) {
  // Indexed matches own text ranking. Keep a bounded coverage fallback for
  // unsupported short terms, or for a query with no usable index matches.
  const normalizedScore = indexedMatches ? unit(lexical.shortCoverage) : lexicalCoverage(lexical);
  const contribution = normalizedScore * unit(options.bm25ContributionWeight);
  const independentlyAdmissible = lexical.exactPhrase || lexical.exactIdentityTopic || (
    (lexical.admissionScore ?? lexical.score) >= Number(options.strongLexicalScore)
    && (lexical.admissionOverlap ?? lexical.overlap) >= 2
  );
  if (!lexical.overlap && !lexical.exactPhrase) return null;
  return {
    route: "lexical",
    strength: lexical.exactPhrase || lexical.exactIdentityTopic
      ? "exact"
      : independentlyAdmissible ? "strong" : "supporting",
    independentlyAdmissible,
    rawScore: lexical.score,
    normalizedScore,
    contribution,
    overlap: lexical.overlap,
    exactPhrase: lexical.exactPhrase,
    matchedTerms: lexical.matchedTerms || [],
  };
}

function vectorRoute(similarity, options) {
  if (!Number.isFinite(similarity) || similarity < Number(options.minimumVectorSimilarity)) {
    return null;
  }
  const contribution = unit((similarity - 0.25) / 0.55) * 0.4;
  const independentlyAdmissible = similarity >= Number(options.strongVectorSimilarity);
  return {
    route: "vector",
    strength: independentlyAdmissible ? "strong" : "supporting",
    independentlyAdmissible,
    rawScore: similarity,
    normalizedScore: unit(contribution / 0.4),
    contribution,
  };
}

// Measure how much this candidate adds over the other embeddings in a pool.
// A flat cluster or a difference within ordinary variation adds no support.
function vectorBackground() {
  let count = 0, sum = 0, squares = 0;
  return {
    add(score) { count++; sum += score; squares += score * score; },
    lift(score) {
      if (count < 2) return 0;
      const peers = count - 1;
      const mean = (sum - score) / peers;
      const deviation = Math.sqrt(Math.max(0, (squares - score * score) / peers - mean * mean));
      return score > mean + 2 * deviation ? score - mean : 0;
    },
  };
}

function semanticBackground(vectors, indexed, minimumSimilarity) {
  const corpus = vectorBackground(), byTerm = new Map();
  // Scores below the route's own minimum cannot make an otherwise marginal
  // corpus match stand out merely by lowering the average.
  for (const score of vectors.values()) corpus.add(Math.max(score, minimumSimilarity));
  // Once a word is known to match, compare its hits to one another as well.
  // The vector can distinguish the relevant passage among similar wording.
  for (const [id, match] of indexed) {
    if (!vectors.has(id)) continue;
    for (const hit of match.hits || []) {
      if (!byTerm.has(hit.query)) byTerm.set(hit.query, vectorBackground());
      byTerm.get(hit.query).add(vectors.get(id));
    }
  }
  return { corpus, byTerm };
}

function shortTextSupported(lexical) {
  return lexical.exactPhrase || lexical.overlap >= 2 && lexicalCoverage(lexical) >= 0.65;
}

function bm25Route(match, options, lexical, supportingSpecificity) {
  if (!match || !(Number(match.normalizedScore) > 0)) return null;
  // A supported rare term has the same IDF in every document containing it.
  // Its position in the capped list still controls independent BM25 admission.
  const normalizedScore = Math.max(unit(match.normalizedScore), supportingSpecificity);
  const contribution = normalizedScore * unit(options.bm25ContributionWeight);
  const independentlyAdmissible = match.normalizedScore >= Number(options.strongBm25Score)
    && (!match.shortOnly || shortTextSupported(lexical));
  return {
    route: "bm25",
    strength: independentlyAdmissible ? "strong" : "supporting",
    independentlyAdmissible,
    rawScore: Number(match.bestSearchRank),
    normalizedScore,
    contribution,
    coverage: Number(match.coverage),
    matchedQueryCount: Number(match.matchedQueryCount),
    queryCount: Number(match.queryCount),
    bestRank: Number(match.bestRank),
    matchedQueries: [...(match.matchedQueries || [])],
  };
}

function entityRoute(score, rankingScore, independent) {
  if (!(Number(score) > 0)) return null;
  const contribution = unit(rankingScore) * 0.35;
  return {
    route: "entity",
    strength: independent ? "exact" : "supporting",
    independentlyAdmissible: independent,
    rawScore: Number(score),
    normalizedScore: unit(score),
    contribution,
  };
}

function priorContribution(node) {
  const currentEvidence = isProvisionalMemory(node)
    ? ['reported_state', 'source_record'].includes(node.metadata?.epistemicStatus)
    : node.status === 'active';
  return Math.min(0.05, Math.max(0, Number(node.importance)) * 0.05) + (currentEvidence ? 0.08 : 0);
}

// Share base lexical scores only within one query and node snapshot. Route
// admission, priors and adjustments are still calculated by each caller.
export function createSeedLexicalScorer(preparedQuery, { includeQuestions = false, conceptLabels = new Map(), participantText } = {}) {
  const scores = new WeakMap();
  const exactShortTopics = new Set(preparedQuery.exactShortTopics);
  const prepare = node => {
    let entry = scores.get(node);
    if (!entry) {
      const text = participantText?.get(node.id);
      const content = text?.content ?? node.content;
      const statements = node.kind === 'utterance' ? utteranceStatements(content) : null;
      const document = buildMemorySearchDocument(text ? { ...node, ...text } : node, {
        content: statements && !includeQuestions ? statements.text : content, conceptLabels: conceptLabels.get(node.id),
      });
      const expectedDate = expectedCalendarDate(node);
      const expectedRange = expectedCalendarRange(node);
      const lexical = lexicalScore(preparedQuery, [
        node.event_date, expectedDate, expectedRange?.startDate, expectedRange?.endDate, document.title, document.content,
      ].filter(Boolean).join('\n'));
      // A separately requested identity field has to agree with the stored
      // field. Incidental short phrases in other clauses get no extra credit.
      if (exactShortTopics.size && node.state_family === 'identity') {
        lexical.exactIdentityTopic = memoryIdentitySearchLabels(node)
          .some(label => exactShortTopics.has(label) && lexical.matchedTerms.includes(label));
      }
      entry = { lexical, statements };
      scores.set(node, entry);
    }
    return entry;
  };
  return Object.assign(node => prepare(node).lexical, {
    dialogue(node) {
      const entry = prepare(node);
      if (!entry.statements?.hasQuestion) return { hasQuestion: false };
      entry.statementLexical ??= lexicalScore(preparedQuery,
        [node.event_date || '', node.title || '', entry.statements.text].filter(Boolean).join('\n'));
      entry.questionLexical ??= lexicalScore(preparedQuery, entry.statements.questions);
      return { ...entry.statements, statementRelevance: lexicalCoverage(entry.statementLexical),
        questionRelevance: lexicalCoverage(entry.questionLexical) };
    },
  });
}

export function buildOrdinarySeedCandidates({
  nodes,
  query,
  bm25Scores = new Map(),
  vectorScores = new Map(),
  entityScores = new Map(),
  entityRankingScores = entityScores,
  subjectOnlyEntityMemoryIds = new Set(),
  sparsePersonMemoryIds = new Set(),
  namedSpeakerMemoryIds = new Set(),
  options,
  includeWeakLexical = false,
  accessibilityAdjustments = new Map(),
  recallReactivationAdjustments = new Map(),
  naturalDecayPolicy,
  now,
  naturalDecaySpecificityByMemory = new Map(),
  affectiveAdjustments = new Map(),
  preparedQuery = prepareLexicalQuery(query),
  scoreLexical = createSeedLexicalScorer(preparedQuery, { includeQuestions: true }),
}) {
  const values = [];
  const { corpus, byTerm } = semanticBackground(vectorScores, bm25Scores, options.minimumVectorSimilarity);
  const supportBand = options.strongVectorSimilarity - options.minimumVectorSimilarity;
  const topicTerms = new Set(preparedQuery.topicTerms);
  for (const node of nodes) {
    const lexical = scoreLexical(node);
    const bm25 = bm25Scores.get(node.id) || null;
    const similarity = vectorScores.get(node.id) ?? Number.NEGATIVE_INFINITY;
    const entityScore = entityScores.get(node.id) || 0;
    const lexicalMatch = lexicalRoute(lexical, options, bm25Scores.size > 0);
    const vector = vectorRoute(similarity, options);
    const subjectWithTopic = !preparedQuery.subjectOnly && topicTerms.size > 0 && subjectOnlyEntityMemoryIds.has(node.id);
    const personRank = entityRankingScores.get(node.id) || 0;
    const sparsePerson = subjectWithTopic && sparsePersonMemoryIds.has(node.id);
    // Normalized IDF of 0.5 corresponds to at most sqrt(N + 1) documents.
    const topicHits = bm25?.hits?.filter(hit => topicTerms.has(hit.query)) || [];
    const shortSpecificity = Math.max(0, ...topicHits.map(hit => Number(hit.specificity) || 0));
    const specificShort = shortSpecificity >= 0.5;
    const corpusLift = vector ? corpus.lift(similarity) : 0;
    const topicLift = vector ? Math.max(0, ...topicHits.map(hit => byTerm.get(hit.query)?.lift(similarity) || 0)) : 0;
    const semanticSupport = Math.max(corpusLift, topicLift) > supportBand / 4;
    // With no peers, the indexed short word must occur in the record itself.
    // An expanded field label alone cannot bind a question to its subject.
    const singletonText = vectorScores.size === 1 && topicHits.some(hit =>
      [node.title, node.content].some(text => text?.includes(hit.query)));
    const topicHit = specificShort || topicHits.some(hit => hit.source !== 'short-term');
    const indexed = bm25Route(bm25, options, lexical, specificShort && (semanticSupport || sparsePerson) ? shortSpecificity : 0);
    const entity = entityRoute(entityScore, subjectWithTopic ? personRank * 0.8 : personRank, !subjectWithTopic);
    // Indexed and direct lexical evidence describe the same text.
    if (indexed && lexicalMatch) lexicalMatch.contribution = 0;
    const routeMatches = [lexicalMatch, indexed, vector, entity].filter(Boolean);
    const independent = routeMatches.some(route => route.independentlyAdmissible);
    const indexedSupport = bm25 && bm25.normalizedScore >= options.minimumBm25CorroborationScore;
    const strongSupport = corpusLift > supportBand / 4 && similarity >= options.minimumVectorSimilarity + supportBand / 2;
    const textWithVector = vector && (lexicalMatch && lexical.score >= options.minimumLexicalScore
      || indexedSupport && (!bm25.shortOnly || semanticSupport || singletonText)
      || specificShort && (strongSupport || topicLift > supportBand / 2));
    const personWithSupport = subjectWithTopic && personRank > 0 && (sparsePerson && topicHit || strongSupport);
    const speakerWithTopic = subjectWithTopic && namedSpeakerMemoryIds.has(node.id) && topicHit;
    const admission = independent ? 'independent'
      : textWithVector || personWithSupport || speakerWithTopic ? 'corroborated' : 'convergence-only';
    if (admission === 'convergence-only' && !(includeWeakLexical && lexical.overlap)) continue;
    const prior = priorContribution(node);
    const relevance = routeMatches.reduce((sum, route) => sum + route.contribution, 0);
    const baseScore = relevance + prior;
    const accessibility = accessibilityAdjustments.get(node.id) || null;
    const accessibilityAdjustment = Number(accessibility?.scoreAdjustment || 0);
    const naturalDecay = naturalDecayAdjustment(
      node, now, naturalDecayPolicy, relevance, naturalDecaySpecificityByMemory.get(node.id),
    );
    const naturalDecayScore = naturalDecay?.scoreAdjustment ?? 0;
    const recallReactivation = recallReactivationAdjustments.get(node.id) || null;
    const recallReactivationAdjustment = Number(recallReactivation?.scoreAdjustment || 0);
    const affectiveBias = affectiveAdjustments.get(node.id) || null;
    const affectiveAdjustment = Number(affectiveBias?.scoreAdjustment || 0);
    const score = Math.max(
      0,
      baseScore
        + accessibilityAdjustment
        + recallReactivationAdjustment
        + naturalDecayScore
        + affectiveAdjustment,
    );
    values.push({
      node,
      lexical,
      bm25,
      similarity,
      entityScore,
      score,
      baseScore,
      accessibility,
      recallReactivation,
      naturalDecay,
      affectiveBias,
      admission,
      routeMatches,
      routeContributions: Object.fromEntries([
        ...routeMatches.map((route) => [route.route, route.contribution]),
        ["prior", prior],
        ["accessibility", accessibilityAdjustment],
        ["recall-reactivation", recallReactivationAdjustment],
        ["natural-decay", naturalDecayScore],
        ["affective", affectiveAdjustment],
      ]),
    });
  }
  return values.filter(item => includeWeakLexical || item.admission !== 'convergence-only').sort((left, right) => (
    right.score - left.score
    || right.node.importance - left.node.importance
    || Date.parse(right.node.recorded_at || "") - Date.parse(left.node.recorded_at || "")
  ));
}

export function seedRoutingAudit({
  plannedRoutes = [],
  executedRoutes = [],
  candidates = [],
  convergenceCandidates = [],
  fullCandidateAudit = false,
  primaryMemoryId = "",
  routeStatus = {},
  bm25Routing = {},
}) {
  const directIds = new Set(candidates.map((candidate) => candidate.node.id));
  const convergenceOnly = convergenceCandidates.filter(
    (candidate) => !directIds.has(candidate.node.id),
  );
  const auditedConvergence = fullCandidateAudit ? convergenceOnly : convergenceOnly.slice(0, 10);
  const all = new Map();
  for (const candidate of [...candidates, ...auditedConvergence]) {
    if (all.has(candidate.node.id)) continue;
    all.set(candidate.node.id, {
      memoryId: candidate.node.id,
      matchedMemoryId: clean(candidate.matchedMemoryId) || candidate.node.id,
      admission: directIds.has(candidate.node.id)
        ? candidate.admission || "independent"
        : "convergence-only",
      fusedScore: Number(candidate.score),
      ...(fullCandidateAudit ? {
        queryRoute: candidate.queryRoute || null,
        vectorSimilarity: Number.isFinite(candidate.similarity) ? candidate.similarity : null,
        bm25Score: candidate.bm25?.normalizedScore || 0,
        entityScore: candidate.entityScore || 0,
        temporalRanking: candidate.temporalRanking || null,
        routeContributions: candidate.routeContributions || {},
      } : {}),
      routes: (candidate.routeMatches || []).map((route) => ({
        route: route.route,
        strength: route.strength,
        independentlyAdmissible: Boolean(route.independentlyAdmissible),
        rawScore: Number.isFinite(route.rawScore) ? Number(route.rawScore) : null,
        normalizedScore: Number(route.normalizedScore),
        ...(route.route === "bm25" ? {
          coverage: Number(route.coverage),
          matchedQueryCount: Number(route.matchedQueryCount),
          queryCount: Number(route.queryCount),
          bestRank: Number(route.bestRank),
          matchedQueries: [...(route.matchedQueries || [])],
        } : {}),
      })),
      accessibility: candidate.accessibility ? {
        value: Number(candidate.accessibility.value),
        policyVersion: candidate.accessibility.policyVersion,
        configurationVersion: candidate.accessibility.configurationVersion,
        scoreAdjustment: Number(candidate.accessibility.scoreAdjustment),
      } : null,
      recallReactivation: candidate.recallReactivation ? {
        value: Number(candidate.recallReactivation.value),
        retention: Number(candidate.recallReactivation.retention),
        activationCount: Number(candidate.recallReactivation.activationCount),
        policyVersion: candidate.recallReactivation.policyVersion,
        configurationVersion: candidate.recallReactivation.configurationVersion,
        model: candidate.recallReactivation.model,
        scaleDays: Number(candidate.recallReactivation.scaleDays),
        decayExponent: Number(candidate.recallReactivation.decayExponent),
        equivalentHalfLifeDays: Number(candidate.recallReactivation.equivalentHalfLifeDays),
        maximumActivation: Number(candidate.recallReactivation.maximumActivation),
        scoreAdjustment: Number(candidate.recallReactivation.scoreAdjustment),
      } : null,
      naturalDecay: candidate.naturalDecay ? {
        value: Number(candidate.naturalDecay.value),
        retention: Number(candidate.naturalDecay.retention),
        ageDays: Number(candidate.naturalDecay.ageDays),
        referenceTime: candidate.naturalDecay.referenceTime,
        timeBasis: candidate.naturalDecay.timeBasis,
        model: candidate.naturalDecay.model,
        scaleDays: Number(candidate.naturalDecay.scaleDays),
        decayExponent: Number(candidate.naturalDecay.decayExponent),
        equivalentHalfLifeDays: Number(candidate.naturalDecay.equivalentHalfLifeDays),
        configurationVersion: candidate.naturalDecay.configurationVersion,
        scoreAdjustment: Number(candidate.naturalDecay.scoreAdjustment),
        bypassed: Boolean(candidate.naturalDecay.bypassed),
        bypassReason: clean(candidate.naturalDecay.bypassReason),
        specificity: candidate.naturalDecay.specificity || null,
      } : null,
      affectiveBias: candidate.affectiveBias ? {
        scoreAdjustment: Number(candidate.affectiveBias.scoreAdjustment),
        configurationVersion: candidate.affectiveBias.configurationVersion,
        activationMemoryIds: [...candidate.affectiveBias.activationMemoryIds],
        decisionIds: [...candidate.affectiveBias.decisionIds],
        entityIds: [...candidate.affectiveBias.entityIds],
      } : null,
    });
  }
  return {
    plannedRoutes: [...plannedRoutes],
    executedRoutes: [...executedRoutes],
    routeStatus: { ...routeStatus },
    bm25Routing: bm25Routing && typeof bm25Routing === "object"
      ? { ...bm25Routing }
      : {},
    directCandidateCount: candidates.length,
    convergenceCandidateCount: convergenceOnly.length,
    omittedConvergenceCandidateCount: Math.max(0, convergenceOnly.length - auditedConvergence.length),
    primaryMemoryId: clean(primaryMemoryId),
    candidates: [...all.values()],
  };
}
