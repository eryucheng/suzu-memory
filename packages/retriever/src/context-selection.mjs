import { selectConvergedSeeds, followMemoryChain, createRevisionEvidenceFilter } from './memory-chain.mjs';
import { fuseCandidateLanes, normalizedEvidenceLimit } from './candidate-selection.mjs';
import { selectRankedContext } from './ranked-context.mjs';
import { createSeedLexicalScorer } from './seed-routes.mjs';
import { isProvisionalMemory, isStructuredStateMemory } from '@suzu-memory/core';
import { readRelationContext } from './relation-context.mjs';
import { createEvidencePacker, EVIDENCE_FOLD_WINDOW } from './evidence-folding.mjs';

/** All searches use the same evidence selection, including anchored follow-ups. */
export function selectRetrievalContext({ database, repository, agentId, primaryCandidate, candidates,
  convergenceCandidates, traversalCandidates, graphMemoryIds, eligibleMemoryIds, plasticityPolicy, preparedQuery, scoreLexical,
  embeddingVectors, stateView, preferredMemoryId, disputes, nodeById, eligibleSourceIds, allowsSource, cutoffDate, calendarWindow,
  requestedPeople, speakerEntity, actorNames, options }) {
  const revisionEvidenceAvailable = createRevisionEvidenceFilter({ database, agentId, eligibleSourceIds, cutoffDate, timeZone: options.timeZone });
  const seeds = selectConvergedSeeds({ database, agentId, candidates: traversalCandidates, eligibleMemoryIds: graphMemoryIds,
    revisionEvidenceAvailable, options });
  const graphPrimary = seeds.candidates.find(candidate => !isProvisionalMemory(candidate.node));
  // The event date scopes discovery. An explicitly followed event can be
  // supported by a quotation recorded on a different date.
  const readAnchorQuotation = calendarWindow && seeds.candidates.some(candidate => candidate.continuationAnchor)
    ? (id, anchor) => {
      const quote = nodeById.get(id);
      return quote?.kind === 'utterance' && quote.world_id === anchor.world_id ? quote : null;
    } : null;
  const discovered = graphPrimary
    ? followMemoryChain({ database, agentId, primary: graphPrimary.node,
      seedCandidates: seeds.candidates, eligibleMemoryIds: graphMemoryIds, revisionEvidenceAvailable,
      readAnchorQuotation, plasticityPolicy, options })
    : { nodes: [], paths: [], candidates: [], activation: null };
  // A valid path supplies the missing support for a weak match. Reuse its
  // measured query relevance when the result pool ranks that match.
  const reached = new Set(discovered.paths.map(path => path.memoryId));
  const admitted = convergenceCandidates.filter(candidate => candidate.admission !== 'convergence-only'
    || reached.has(candidate.node.id));
  const focus = primaryCandidate || seeds.candidates[0];
  const primary = focus?.node;
  const relatedStates = stateView && isStructuredStateMemory(primary) && !isProvisionalMemory(primary)
    ? [...(stateView.scopes(primary)?.nodes || []),
      ...(stateView.representations(primary)?.nodes || [])].filter(node => node && node.id !== primary.id)
      .map(node => ({ node, score: focus.score * 0.9, admission: 'state-linked' })) : [];
  const maximum = Math.max(1, normalizedEvidenceLimit(options.maximumContextMemories, 5));
  const selection = selectRankedContext({ database, repository, agentId, preparedQuery, scoreLexical,
    candidates: fuseCandidateLanes([...admitted, ...candidates, ...seeds.candidates, ...relatedStates],
      discovered.candidates || [], Number.MAX_SAFE_INTEGER),
    eligibleMemoryIds: readAnchorQuotation ? { has: id => eligibleMemoryIds.has(id) || reached.has(id) } : eligibleMemoryIds,
    embeddingVectors, preferredMemoryId,
    revisions: discovered.revisions, disputes, nodeById, allowsSource,
    maximum, stateView, options });
  const relationsByTarget = new Map();
  function relationsFor(nodes) {
    const unread = nodes.filter(node => !relationsByTarget.has(node.id));
    for (const node of unread) relationsByTarget.set(node.id, []);
    for (const relation of readRelationContext({ database, agentId, nodes: unread, eligibleMemoryIds, options })) {
      relationsByTarget.get(relation.toMemoryId).push(relation);
    }
    return nodes.flatMap(node => relationsByTarget.get(node.id));
  }
  let nodes = selection.nodes, folded = [], audit = selection.audit;
  // Keep the same documents and offsets for a page already in progress.
  if (nodes.length > 1 && !Object.keys(options.recordOffsets || {}).length) {
    const protectedIds = new Set([...traversalCandidates.filter(candidate => candidate.continuationAnchor)
      .map(candidate => candidate.node.id), preferredMemoryId]);
    for (const [id, revision] of discovered.revisions || []) {
      protectedIds.add(id);
      protectedIds.add(revision.node.id);
    }
    const pack = createEvidencePacker({ repository, database, agentId, eligibleMemoryIds, allowsSource,
      relationsFor, protectedIds, maximum, requestedPeople, speakerEntity, actorNames, preparedQuery,
      scoreLexical: scoreLexical || createSeedLexicalScorer(preparedQuery) });
    ({ nodes, folded } = pack(selection.nodes));
    if (folded.length && selection.nodes.length === maximum && maximum < EVIDENCE_FOLD_WINDOW) {
      const extended = selection.rankUntil(EVIDENCE_FOLD_WINDOW);
      ({ nodes, folded } = pack(extended.nodes));
      if (folded.length) audit = extended.audit;
    }
    if (folded.length) {
      const packedIds = new Set([...nodes.map(node => node.id), ...folded.map(({ node }) => node.id)]);
      audit = { ...audit, selectedRecordCount: nodes.length,
        decisions: audit.decisions.filter(decision => decision.memoryIds.some(id => packedIds.has(id))),
        evidenceFolds: folded.map(({ node, recipientId }) => ({ memoryId: node.id, recipientId })) };
    }
  }
  const material = [...new Map([...nodes, ...selection.nodes, ...folded.map(({ node }) => node)]
    .map(node => [node.id, node])).values()];
  const selected = new Set(material.map(node => node.id));
  const scopedExceptionIds = new Set(material.filter(node => node.state_scope_key?.startsWith('scope:')
    && stateView?.scopes(node)?.mode === 'exception-with-root').map(node => node.id));
  return { nodes, paths: discovered.paths.filter(path => selected.has(path.memoryId)),
    relations: relationsFor(material),
    scopedExceptionIds, activation: discovered.activation, selection: audit, seeds,
    ...(folded.length && { folded, unfoldedNodes: selection.nodes, unfoldedSelection: selection.audit }) };
}
