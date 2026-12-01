import { selectConvergedSeeds, followMemoryChain, createRevisionEvidenceFilter } from './memory-chain.mjs';
import { fuseCandidateLanes, normalizedEvidenceLimit } from './candidate-selection.mjs';
import { selectRankedContext } from './ranked-context.mjs';
import { isProvisionalMemory, isStructuredStateMemory } from '@suzu-memory/core';
import { readRelationContext } from './relation-context.mjs';

/** All searches use the same evidence selection, including anchored follow-ups. */
export function selectRetrievalContext({ database, agentId, primaryCandidate, candidates,
  convergenceCandidates, traversalCandidates, graphMemoryIds, eligibleMemoryIds, plasticityPolicy, preparedQuery, scoreLexical,
  embeddingVectors, stateView, preferredMemoryId, disputes, nodeById, eligibleSourceIds, allowsSource, cutoffDate, calendarWindow, options }) {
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
  const selection = selectRankedContext({ database, agentId, preparedQuery, scoreLexical,
    candidates: fuseCandidateLanes([...admitted, ...candidates, ...seeds.candidates, ...relatedStates],
      discovered.candidates || [], Number.MAX_SAFE_INTEGER),
    eligibleMemoryIds: readAnchorQuotation ? { has: id => eligibleMemoryIds.has(id) || reached.has(id) } : eligibleMemoryIds,
    embeddingVectors, preferredMemoryId,
    revisions: discovered.revisions, disputes, nodeById, allowsSource,
    maximum: Math.max(1, normalizedEvidenceLimit(options.maximumContextMemories, 5)), stateView, options });
  const selected = new Set(selection.nodes.map(node => node.id));
  const scopedExceptionIds = new Set(selection.nodes.filter(node => node.state_scope_key?.startsWith('scope:')
    && stateView?.scopes(node)?.mode === 'exception-with-root').map(node => node.id));
  return { nodes: selection.nodes, paths: discovered.paths.filter(path => selected.has(path.memoryId)),
    relations: readRelationContext({ database, agentId, nodes: selection.nodes, eligibleMemoryIds, options }),
    scopedExceptionIds, activation: discovered.activation, selection: selection.audit, seeds };
}
