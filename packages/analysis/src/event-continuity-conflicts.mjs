function normalizeReciprocalContradictions(accepted, itemById, order, makeDecision, lockedIds = null) {
  const handled = new Set();
  for (const [id, entry] of accepted) {
    if (handled.has(id) || entry.resolution !== 'matched' || entry.relation !== 'contradicts') continue;
    const peer = accepted.get(entry.candidateId);
    if (!peer || peer.resolution !== 'matched' || peer.relation !== 'contradicts' || peer.candidateId !== id) continue;
    handled.add(id);
    handled.add(peer.memoryId);
    const anchorId = lockedIds && lockedIds.has(id) !== lockedIds.has(peer.memoryId)
      ? (lockedIds.has(id) ? peer.memoryId : id)
      : (order.get(id) < order.get(peer.memoryId) ? id : peer.memoryId);
    accepted.set(anchorId, makeDecision(itemById.get(anchorId), { resolution: 'new', candidateId: '', relation: '', rationale: '' }));
  }
}

function findBatchContradictionConflicts(accepted, lockedIds = null) {
  const disputeSides = new Set([...accepted.values()]
    .filter(entry => entry.resolution === 'matched' && entry.relation === 'contradicts')
    .map(entry => entry.memoryId));
  if (!disputeSides.size) return [];
  const conflicts = new Map();
  for (const entry of accepted.values()) {
    if (entry.resolution !== 'matched' || !disputeSides.has(entry.candidateId)) continue;
    const problem = entry.relation === 'contradicts'
      ? 'event-contradiction-chain-conflict'
      : 'event-target-is-dispute-side';
    if (lockedIds && lockedIds.has(entry.memoryId) && !lockedIds.has(entry.candidateId)) {
      conflicts.set(entry.candidateId, 'event-contradiction-chain-conflict');
    } else {
      conflicts.set(entry.memoryId, problem);
    }
  }
  return [...conflicts.entries()];
}

export function extractBatchContradictionConflicts({ accepted, itemById, order, makeDecision }) {
  normalizeReciprocalContradictions(accepted, itemById, order, makeDecision);
  const extracted = [];
  for (const [conflictId, problem] of findBatchContradictionConflicts(accepted)) {
    const match = accepted.get(conflictId);
    accepted.delete(conflictId);
    extracted.push({ item: itemById.get(conflictId), match, problems: [problem] });
  }
  return extracted;
}

export function resolveRepairedContradictionConflicts({
  accepted, itemById, order, lockedIds, repairedEntries, repairErrors, reviews, makeDecision,
}) {
  normalizeReciprocalContradictions(accepted, itemById, order, makeDecision, lockedIds);
  for (let conflicts = findBatchContradictionConflicts(accepted, lockedIds); conflicts.length;
    conflicts = findBatchContradictionConflicts(accepted, lockedIds)) {
    for (const [conflictId, problem] of conflicts) {
      const info = repairedEntries.get(conflictId);
      const item = itemById.get(conflictId);
      const rationale = '自动事件关联存在同批矛盾冲突，已停止重试并转人工审核。';
      accepted.set(conflictId, makeDecision(item, { resolution: 'ambiguous', rationale }));
      reviews.set(conflictId, {
        origin: 'validation',
        originalDecision: info?.entry.match && {
          resolution: info.entry.match.resolution,
          candidateId: info.entry.match.candidateId,
          relation: info.entry.match.relation,
        },
        originalProblems: info?.entry.problems || [],
        repairDecision: info?.match && {
          resolution: info.match.resolution,
          candidateId: info.match.candidateId,
          relation: info.match.relation,
        },
        repairProblems: [problem],
        repairError: repairErrors.get(conflictId) || '',
      });
    }
  }
}

export function orderEventContinuityDecisions(decisions) {
  return [
    ...decisions.filter(decision => decision.relation !== 'contradicts'),
    ...decisions.filter(decision => decision.relation === 'contradicts'),
  ];
}
