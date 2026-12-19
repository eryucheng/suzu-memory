import { MEMORY_EXPLANATORY_RELATIONS, normalizePersonText } from '@suzu-memory/core';

export function minimumRelationStrength(options) {
  const value = Number(options.minimumActivationContribution ?? 0.12);
  return Number.isFinite(value) ? Math.max(0, value) : 0.12;
}

// Traversal and rendered explanations read the same applied edge version.
export const APPLIED_RELATION_JOIN = `LEFT JOIN memory_relation_proposals AS proposal
  ON proposal.agent_id = edge.agent_id AND proposal.result_edge_id = edge.id
  AND proposal.id = json_extract(edge.metadata_json, '$.relationProposalId')
  AND proposal.result_edge_updated_at = edge.updated_at
  AND proposal.weight = edge.weight AND proposal.confidence = edge.confidence
  AND proposal.from_memory_id = edge.from_memory_id AND proposal.to_memory_id = edge.to_memory_id
  AND proposal.relation = edge.relation AND proposal.direction = edge.direction
  AND edge.provenance IN ('memory-relation-proposal-v1', 'accepted-relation-proposal-v1')
  AND proposal.rationale = json_extract(edge.metadata_json, '$.rationale')
  AND COALESCE(json_extract(proposal.metadata_json, '$.scope'), '') = COALESCE(json_extract(edge.metadata_json, '$.scope'), '')
  AND json_type(edge.metadata_json, '$.evidenceSourceIds') = 'array'
  AND NOT EXISTS (SELECT source_id FROM memory_relation_proposal_evidence WHERE proposal_id = proposal.id
    EXCEPT SELECT value FROM json_each(edge.metadata_json, '$.evidenceSourceIds'))
  AND NOT EXISTS (SELECT value FROM json_each(edge.metadata_json, '$.evidenceSourceIds')
    EXCEPT SELECT source_id FROM memory_relation_proposal_evidence WHERE proposal_id = proposal.id)
  AND NOT EXISTS (SELECT 1 FROM memory_relation_proposal_evidence evidence
    JOIN source_records source ON source.id = evidence.source_id
    WHERE evidence.proposal_id = proposal.id AND source.lifecycle <> 'active')`;

function resolveRelationLimit(options) {
  const raw = options?.maximumExplanatoryRelations;
  if (raw == null || raw === Infinity) return Infinity;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new RangeError('maximumExplanatoryRelations must be a non-negative integer.');
  }
  return raw;
}

function attachOmittedRelations(relations, omittedByMemoryId, omittedCount) {
  return Object.defineProperties(relations, {
    omittedByMemoryId: { value: omittedByMemoryId },
    omittedCount: { value: omittedCount },
  });
}

/** A record's explanation stays stable when other returned records or graph paths change. */
export function readRelationContext({ database, agentId, nodes, eligibleMemoryIds, options = {} }) {
  const limit = resolveRelationLimit(options);
  const omittedByMemoryId = new Map();
  let omittedCount = 0;
  if (!nodes.length) return attachOmittedRelations([], omittedByMemoryId, 0);
  const types = Object.keys(MEMORY_EXPLANATORY_RELATIONS);
  const query = database.prepare(`SELECT edge.*, json_extract(proposal.metadata_json, '$.personSpans') AS person_spans
    FROM memory_edges edge
    ${APPLIED_RELATION_JOIN}
    WHERE edge.agent_id = ? AND edge.to_memory_id = ? AND edge.relation IN (${types.map(() => '?').join(',')})
      AND proposal.review_state IN ('pending', 'accepted') AND edge.weight * edge.confidence >= ?
    ORDER BY edge.weight * edge.confidence DESC, edge.id`);
  const minimum = minimumRelationStrength(options);
  const visible = id => {
    const args = [agentId, id, ...types, minimum];
    const edges = [];
    let omitted = 0;
    for (const edge of query.iterate?.(...args) ?? query.all(...args)) {
      if (!eligibleMemoryIds.has(edge.from_memory_id)) continue;
      if (edges.length < limit) edges.push(edge);
      else omitted++;
    }
    if (omitted > 0) {
      omittedByMemoryId.set(id, omitted);
      omittedCount += omitted;
    }
    return edges;
  };
  const relations = nodes.filter(node => eligibleMemoryIds.has(node.id)).flatMap(node => visible(node.id)
    .map(edge => {
      const metadata = JSON.parse(edge.metadata_json);
      const spans = JSON.parse(edge.person_spans);
      const fullText = (field) => normalizePersonText({ text: String(metadata[field] || ''), personSpans: spans?.[field] });
      const scope = fullText('scope');
      const rationaleValue = fullText('rationale');
      return { edgeId: edge.id, relation: edge.relation, fromMemoryId: edge.from_memory_id, toMemoryId: edge.to_memory_id,
        rationale: rationaleValue.text,
        scope: scope.text, personSpans: { rationale: rationaleValue.personSpans, scope: scope.personSpans },
        evidenceSourceIds: metadata.evidenceSourceIds };
    }));
  return attachOmittedRelations(relations, omittedByMemoryId, omittedCount);
}
