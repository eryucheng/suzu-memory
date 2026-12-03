import { fuseCandidateLanes } from './candidate-selection.mjs';
import { lexicalTerms } from './query.mjs';
import { utteranceStatements } from './query-text.mjs';
import { createSeedLexicalScorer } from './seed-routes.mjs';
import { closedStateLabel, goalCalendarLabel, stateStatusLabel } from './context-renderer.mjs';
import { hasLeadingDialogueReference, memoryWorldsCompatible, reportedStateEvidenceAvailable } from '@suzu-memory/core';

const normalize = value => String(value || '').normalize('NFKC').toLowerCase();
const clean = value => normalize(value).trim();
const occurrenceKey = node => [node.world_id, node.world_frame, node.subject_role, node.subject_key,
  node.kind === 'utterance' ? node.metadata?.speaker : '', node.event_date, node.event_start,
  node.valid_from, node.valid_to, node.evidence_mode, node.representation_layer, node.temporal_state,
  node.state_family, node.state_phase].join('\u001f');

function carriesStateFrame(state, stateView, options) {
  const closed = closedStateLabel(stateView ? stateView.closurePhase(state) : state.state_phase);
  const showsHistory = state.status !== 'superseded' || (options.historicalStatusVisible?.(state) ?? true);
  return Boolean(closed || stateStatusLabel(state, showsHistory)
    || state.state_scope_key?.startsWith('scope:') || goalCalendarLabel(state, options));
}

function verbatimReportRepresentatives(candidates, nodeById, selectable, stateView, options) {
  const originals = new Map(candidates.map(({ node }) => [node.id, node]));
  const copies = new Map(), reports = new Map();
  for (const candidate of candidates) {
    const node = nodeById?.get(candidate.node.id) || candidate.node;
    const evidence = node.metadata?.stateEvidence || node.metadata?.preferenceEvidence;
    if (evidence?.kind !== 'report' || !selectable(node)) continue;
    const quoted = nodeById?.get(evidence.memoryId) || originals.get(evidence.memoryId);
    if (quoted?.kind !== 'utterance' || !selectable(quoted) || !memoryWorldsCompatible(quoted, node)) continue;
    const body = clean(node.content), text = clean(quoted.content);
    const speaker = clean(quoted.metadata?.speaker) || '原话';
    if (!text || (body !== text && body !== `${speaker}:${text}`)) continue;

    const sameHolder = node.subject_role !== 'unknown' && node.subject_key
      && node.subject_role === quoted.subject_role && node.subject_key === quoted.subject_key;
    if (sameHolder && !carriesStateFrame(node, stateView, options)) {
      copies.set(node.id, quoted);
    } else {
      const best = reports.get(quoted.id);
      if (!best || candidate.score > best.score) reports.set(quoted.id, { node, score: candidate.score });
    }
  }
  return { copies, reports };
}

function createEvidenceCoverage(database, agentId, eligibleMemoryIds, allowsSource, options) {
  const depthLimit = Math.max(1, Math.trunc(Number(options.maximumChainDepth) || 3));
  const children = new Map(), direct = new Map(), resolved = new Map();
  const stats = { queries: 0, edgeRows: 0, sourceRows: 0 };
  let read;
  function load(ids, withChildren) {
    const sourceIds = ids.filter(id => !direct.has(id));
    const edgeIds = withChildren ? ids.filter(id => !children.has(id)) : [];
    if (!sourceIds.length && !edgeIds.length) return;
    read ||= database.prepare(`
      SELECT memory_id AS parent, source_id AS target, 0 AS is_edge FROM memory_sources link
        WHERE memory_id IN (SELECT value FROM json_each(?)) AND ${reportedStateEvidenceAvailable('link')}
      UNION ALL
      SELECT from_memory_id, to_memory_id, 1 FROM memory_edges edge INDEXED BY memory_edges_from
        WHERE agent_id = ? AND from_memory_id IN (SELECT value FROM json_each(?)) AND relation = 'supported_by'
          AND ${reportedStateEvidenceAvailable('edge')}
      UNION ALL
      SELECT to_memory_id, from_memory_id, 1 FROM memory_edges INDEXED BY memory_edges_to
        WHERE agent_id = ? AND to_memory_id IN (SELECT value FROM json_each(?)) AND relation IN ('supports_topic', 'part_of_episode')
    `);
    const edges = JSON.stringify(edgeIds);
    const rows = read.all(JSON.stringify(sourceIds), agentId, edges, agentId, edges);
    stats.queries++;
    for (const id of sourceIds) direct.set(id, new Set());
    for (const id of edgeIds) children.set(id, new Set());
    for (const row of rows) {
      if (!row.is_edge) {
        stats.sourceRows++;
        if (!allowsSource || allowsSource(row.parent, row.target)) direct.get(row.parent).add(row.target);
      } else {
        stats.edgeRows++;
        if (eligibleMemoryIds.has(row.target)) children.get(row.parent).add(row.target);
      }
    }
  }
  return { stats, direct, resolved,
    sourcesFor(ids) {
      const pending = [...new Set(ids)].filter(id => eligibleMemoryIds.has(id) && !resolved.has(id))
        .map(id => ({ id, frontier: [id], seen: new Set([id]), sources: new Set() }));
      // Resolve each root to the same depth, independent of other candidates
      // or cache warm-up order. Shared rows are read only once per selection.
      for (let depth = 0; depth <= depthLimit && pending.some(item => item.frontier.length); depth++) {
        const frontier = [...new Set(pending.flatMap(item => item.frontier))];
        load(frontier, depth < depthLimit);
        for (const item of pending) {
          const next = [];
          for (const id of item.frontier) {
            for (const source of direct.get(id)) item.sources.add(source);
            if (depth === depthLimit) continue;
            for (const child of children.get(id)) {
              if (item.seen.has(child)) continue;
              item.seen.add(child);
              next.push(child);
            }
          }
          item.frontier = next;
        }
      }
      for (const item of pending) resolved.set(item.id, item.sources);
      return ids.map(id => resolved.get(id) || new Set());
    }
  };
}

function overlap(left, right, denominator = Math.max) {
  if (!left.size || !right.size) return 0;
  let common = 0;
  for (const term of left) if (right.has(term)) common++;
  return common / denominator(left.size, right.size);
}

function cosine(left, right) {
  if (!left?.length || left.length !== right?.length) return 0;
  let dot = 0, leftNorm = 0, rightNorm = 0;
  for (let index = 0; index < left.length; index++) {
    dot += left[index] * right[index];
    leftNorm += left[index] ** 2;
    rightNorm += right[index] ** 2;
  }
  return leftNorm && rightNorm ? Math.max(0, dot / Math.sqrt(leftNorm * rightNorm)) : 0;
}

/** Choose complete evidence units after discovery. Record limits apply here,
 * not to graph seeds; neighboring dialogue never bypasses this selection. */
export function selectRankedContext({
  database, repository, agentId, candidates, eligibleMemoryIds,
  preparedQuery, scoreLexical = createSeedLexicalScorer(preparedQuery), embeddingVectors = new Map(), maximum,
  stateView = null, preferredMemoryId, revisions, disputes, nodeById, allowsSource, options = {},
}) {
  const excluded = new Set(Array.isArray(options.excludedMemoryIds) ? options.excludedMemoryIds : []);
  const allowed = node => node && eligibleMemoryIds.has(node.id);
  const { copies, reports } = verbatimReportRepresentatives(candidates, nodeById,
    node => allowed(node) && !excluded.has(node.id), stateView, options);
  // A same-holder copy can contribute its match to the original utterance.
  const pool = fuseCandidateLanes(candidates.map(candidate => {
    const quote = copies.get(candidate.node.id);
    return quote ? { ...candidate, node: quote } : candidate;
  }), [], Number.MAX_SAFE_INTEGER);
  const byId = new Map(pool.map(candidate => [candidate.node.id, candidate]));
  const representativeId = id => reports.get(id)?.node.id || id;
  const relevanceById = new Map();
  for (const { node, score } of pool) {
    const id = representativeId(node.id);
    if (!relevanceById.has(id)) relevanceById.set(id, score);
  }
  const coverage = createEvidenceCoverage(database, agentId, eligibleMemoryIds, allowsSource, options);
  const relationshipQuotes = new Map();
  let relationshipQuote;
  function quotedByState(utterance, state) {
    if (utterance.kind !== 'utterance') return false;
    if (state.metadata?.reportedStateDraft?.evidenceMemoryIds?.includes(utterance.id)) return true;
    if (state.state_family !== 'relationship') return false;
    const key = state.id + '\u001f' + utterance.id;
    if (!relationshipQuotes.has(key)) {
      relationshipQuote ||= database.prepare(`SELECT 1 FROM memory_edges AS edge
        WHERE agent_id = ? AND from_memory_id = ? AND to_memory_id = ? AND relation = 'supported_by'
          AND ${reportedStateEvidenceAvailable('edge')} LIMIT 1`);
      relationshipQuotes.set(key, Boolean(relationshipQuote.get(agentId, state.id, utterance.id)));
    }
    return relationshipQuotes.get(key);
  }
  const disputeSides = id => (disputes?.get(id) || []).map(side => nodeById?.get(side)).filter(allowed);
  const features = new Map();
  const describe = node => {
    if (!features.has(node.id)) {
      const text = clean(node.kind === 'utterance' ? utteranceStatements(node.content).text : node.content);
      features.set(node.id, { key: occurrenceKey(node), text,
        identityKnown: Boolean((node.subject_role && node.subject_role !== 'unknown' && node.subject_key)
          || (node.kind === 'utterance' && node.metadata?.speaker)),
        world: [node.world_id, node.world_frame].join('\u001f'),
        terms: new Set(lexicalTerms(text)), vector: embeddingVectors.get(node.id) });
    }
    return features.get(node.id);
  };
  const contentPeople = new Map();
  function contentPeopleKey(node) {
    if (!contentPeople.has(node.id)) {
      const { content } = repository.listMemoryPersonSpans(node.id);
      if (!content.length) {
        contentPeople.set(node.id, '[]');
      } else {
        const normalized = normalize(node.content);
        const leading = normalized.length - normalized.trimStart().length;
        const end = normalized.trimEnd().length;
        const position = offset => Math.max(0, Math.min(end, normalize(node.content.slice(0, offset)).length) - leading);
        contentPeople.set(node.id, JSON.stringify(content.map(span =>
          [position(span.start_utf16), position(span.end_utf16), span.entity_id])));
      }
    }
    return contentPeople.get(node.id);
  }
  const sameBody = (node, other, left, right) => left.text && left.text === right.text
    && contentPeopleKey(node) === contentPeopleKey(other);
  const pairedUtterance = (from, to, timeOrder) => database.prepare(`
    SELECT node.* FROM memory_edges AS edge
    JOIN memory_nodes AS node ON node.id = edge.${to} AND node.agent_id = edge.agent_id
    WHERE edge.agent_id = ? AND edge.${from} = ? AND edge.relation = 'followed_by'
      AND edge.weight >= 0.65 AND node.kind = 'utterance' AND node.status = 'active'
    ORDER BY edge.weight DESC, node.event_start ${timeOrder}, node.id LIMIT 20
  `);
  const nextReply = pairedUtterance('from_memory_id', 'to_memory_id', 'ASC');
  const previousTurn = pairedUtterance('to_memory_id', 'from_memory_id', 'DESC');
  const units = [], replyReads = new Set();
  let replyRows = 0;
  for (const candidate of pool) {
    const node = nodeById?.get(candidate.node.id) || candidate.node;
    if (!allowed(node)) continue;
    if (node.kind !== 'utterance') {
      const counterparts = disputeSides(node.id);
      if (counterparts.length) {
        units.push({ nodes: [node, ...counterparts].slice(0, maximum), focusId: node.id, relevance: candidate.score });
        continue;
      }
      const revision = revisions?.get(node.id);
      const resolved = revision?.node || stateView?.current(node, { includeClosed: true });
      const current = resolved && (nodeById?.get(resolved.id) || resolved);
      const hasCurrent = current && current.id !== node.id && allowed(current);
      const promoted = hasCurrent && current.metadata?.automaticPreferencePromotionHash
        && node.representation_layer === 'inferred' && current.representation_layer === 'established';
      const versions = hasCurrent
        ? [...new Map([current, ...disputeSides(current.id), ...(promoted ? [] : [node])].map(item => [item.id, item])).values()].slice(0, maximum)
        : [node];
      units.push({ nodes: versions,
        focusId: hasCurrent ? current.id : node.id, relevance: candidate.score,
        ...(revision && hasCurrent && { revision, anchorId: node.id }) });
      continue;
    }
    const parts = scoreLexical.dialogue(node);
    const needsReply = parts.hasQuestion && (!parts.text.trim()
      || parts.questionRelevance > parts.statementRelevance);
    const needsPredecessor = !needsReply && maximum > 1
      && (node.subject_role === 'agent' || hasLeadingDialogueReference(node.content));
    if (!needsReply && !needsPredecessor) {
      units.push({ nodes: [node], focusId: node.id, relevance: candidate.score });
      continue;
    }
    replyReads.add(node.id);
    const rows = (needsPredecessor ? previousTurn : nextReply).all(agentId, node.id);
    replyRows += rows.length;
    const reply = rows.find(row => allowed(row)
      && row.world_id === node.world_id && row.world_frame === node.world_frame
      && row.reality === node.reality
      && (row.subject_role !== node.subject_role || row.subject_key !== node.subject_key));
    if (!reply) {
      // Original wording can itself be requested. Preserve speaker and
      // punctuation so the reader can interpret the utterance.
      units.push({ nodes: [node], focusId: node.id, relevance: candidate.score });
      continue;
    }
    const parsed = byId.get(reply.id)?.node || { ...reply, metadata: JSON.parse(reply.metadata_json || '{}') };
    // With a one-record budget, retain the available answer rather than
    // spending the only slot on the question we already have in the query.
    units.push({ nodes: maximum === 1 ? [parsed] : needsPredecessor ? [parsed, node] : [node, parsed],
      focusId: needsPredecessor ? node.id : parsed.id, relevance: candidate.score, predecessor: needsPredecessor });
  }
  // Resolve the displayed record after forming dialogue units so paired turns
  // and standalone matches spend the same slot for a verbatim report.
  const remaining = new Set(units.map(unit => ({ ...unit,
    nodes: unit.nodes.map(node => reports.get(node.id)?.node || node),
    focusId: representativeId(unit.focusId),
    versionPair: unit.nodes.length > 1 && unit.nodes[0].kind !== 'utterance',
  })));
  const selected = new Map(), decisions = [], similarities = new Map();
  let prunedComparisons = 0;
  const sourceUse = new Map();
  let counted = 0;
  function sourcePressure(nodes) {
    if (!selected.size) return 1;
    const added = [...selected.values()].slice(counted);
    const sources = coverage.sourcesFor([...added, ...nodes].map(node => node.id));
    for (const ids of sources.slice(0, added.length)) {
      for (const id of ids) sourceUse.set(id, (sourceUse.get(id) || 0) + 1);
    }
    counted = selected.size;
    // A unit drawing on fresh material keeps its place. After two uses of
    // every underlying source, additional versions compete for remaining space.
    let uses = Infinity;
    for (const ids of sources.slice(added.length)) {
      if (!ids.size) return 1;
      for (const id of ids) uses = Math.min(uses, sourceUse.get(id) || 0);
    }
    return uses < 2 ? 1 : 1 / (1 + uses) ** 2;
  }
  const similarity = (node, other) => {
    const key = node.id + '\u001f' + other.id;
    if (similarities.has(key)) return similarities.get(key);
    const left = describe(node), right = describe(other);
    if (left.world !== right.world) return 0;
    if (left.identityKnown && left.key === right.key && sameBody(node, other, left, right)) return 1;
    // Related subject matter is not duplicate information. A shared source
    // is required before semantic similarity lowers a distinct fact's rank.
    const containment = Math.min(left.terms.size, right.terms.size) >= 2 ? overlap(left.terms, right.terms, Math.min) : 0;
    // A state extracted from this utterance may summarize only one of its facts.
    // Count the actual wording it covers when considering the original as evidence.
    const semantic = quotedByState(node, other) ? 0 : cosine(left.vector, right.vector);
    const contentSimilarity = Math.max(containment >= 0.65 ? containment : 0, semantic >= 0.8 ? semantic : 0);
    const sharedEvidence = contentSimilarity ? overlap(...coverage.sourcesFor([node.id, other.id])) : 0;
    // A shorter account covers only part of a longer account of the same turn.
    const coveredFraction = Math.min(1, right.terms.size / Math.max(1, left.terms.size));
    const value = sharedEvidence * contentSimilarity * coveredFraction;
    similarities.set(key, value);
    return value;
  };
  const preferredId = representativeId(copies.get(preferredMemoryId)?.id || preferredMemoryId);
  const preferredUnit = preferredId && !excluded.has(preferredId)
    ? [...remaining].find(unit => unit.revision ? unit.anchorId === preferredId
      : unit.predecessor ? unit.focusId === preferredId
      : unit.nodes.some(node => node.id === preferredId)) : null;
  function rankUntil(limit) {
    while (remaining.size && selected.size < limit) {
      let best = null;
      for (const unit of !selected.size && preferredUnit ? [preferredUnit] : remaining) {
        let fresh = unit.nodes.filter(node => !selected.has(node.id) && !excluded.has(node.id));
        if (selected.size + fresh.length > limit) fresh = fresh.filter(node => node.id === unit.focusId);
        if (!fresh.length || (unit.predecessor && !fresh.some(node => node.id === unit.focusId))) continue;
        const relevance = unit.predecessor || unit.revision && fresh.some(node => node.id === unit.focusId) ? unit.relevance
          : Math.max(...fresh.map(node => relevanceById.get(node.id)
            ?? (node.id === unit.focusId ? unit.relevance : -Infinity)));
        if (!Number.isFinite(relevance)) continue;
        // Redundancy only lowers nonnegative relevance. Keep equal upper
        // bounds in the comparison so the existing tie order stays intact.
        if (best && relevance >= 0 && relevance < best.utility) {
          prunedComparisons++;
          continue;
        }
        // Identical wording for the same holder/world adds no new information.
        // Other overlap only lowers priority; different facts are never deleted.
        const duplicate = !unit.versionPair && fresh.every(node => [...selected.values()].some(other => {
          const a = describe(node), b = describe(other);
          if (a.world !== b.world || !sameBody(node, other, a, b)) return false;
          const sameHolder = node.subject_role !== 'unknown' && node.subject_role === other.subject_role && node.subject_key === other.subject_key;
          if (sameHolder && quotedByState(other, node)) return !carriesStateFrame(node, stateView, options);
          return a.identityKnown && a.key === b.key || sameHolder && quotedByState(node, other)
            || (node.metadata?.stateEvidence || node.metadata?.preferenceEvidence)
            && (other.metadata?.stateEvidence || other.metadata?.preferenceEvidence)
            && overlap(...coverage.sourcesFor([node.id, other.id])) === 1;
        }));
        if (duplicate) continue;
        const redundancy = fresh.reduce((sum, node) => sum + Math.max(0,
          ...[...selected.values()].map(other => similarity(node, other))), 0) / fresh.length;
        const utility = relevance * (1 - redundancy / 2) * sourcePressure(fresh);
        if (!best || utility > best.utility) best = { unit, fresh, relevance, redundancy, utility };
      }
      if (!best) break;
      remaining.delete(best.unit);
      for (const node of best.fresh) selected.set(node.id, node);
      const { revision, anchorId } = best.unit;
      decisions.push({ memoryIds: best.fresh.map(node => node.id), relevance: best.relevance,
        redundancy: best.redundancy, utility: best.utility,
        ...(revision && best.fresh.some(node => node.id === revision.node.id) && {
          revision: { anchorMemoryId: anchorId, memoryId: revision.node.id, edges: revision.path },
        }) });
    }
    return { nodes: [...selected.values()], audit: {
      candidateCount: pool.length, unitCount: units.length, selectedRecordCount: selected.size,
      coverageQueries: coverage.stats.queries, coverageEdgeRows: coverage.stats.edgeRows, coverageSourceRows: coverage.stats.sourceRows,
      coverageMemoryCount: coverage.direct.size, coverageRootCount: coverage.resolved.size, prunedComparisons,
      replyLookupCount: replyReads.size, replyRows, decisions: [...decisions],
    } };
  }
  return { ...rankUntil(maximum), rankUntil };
}
