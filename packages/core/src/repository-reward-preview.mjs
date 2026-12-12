import {
  clean,
  canonicalHash,
  unitInterval,
  cleanStringList,
  sameNumericValue,
} from './repository-shared.mjs';

function normalizeRewardStatePolicySection(section, label, { allowNegative }) {
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    throw new Error(`Reward application policy requires ${label}.`);
  }
  const floor = unitInterval(section.floor, `${label}.floor`);
  const ceiling = unitInterval(section.ceiling, `${label}.ceiling`);
  const initialValue = unitInterval(section.initialValue, `${label}.initialValue`);
  const maximumPositiveStep = unitInterval(
    section.maximumPositiveStep,
    `${label}.maximumPositiveStep`,
  );
  const maximumNegativeStep = allowNegative
    ? unitInterval(section.maximumNegativeStep, `${label}.maximumNegativeStep`)
    : 0;
  if (floor >= ceiling || initialValue < floor || initialValue > ceiling) {
    throw new Error(`Reward application policy ${label} bounds are invalid.`);
  }
  return {
    floor,
    ceiling,
    initialValue,
    maximumPositiveStep,
    maximumNegativeStep,
  };
}

function normalizeRewardApplicationPolicy(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error("Reward application requires an explicit versioned policy.");
  }
  const version = clean(policy.version);
  if (!version) throw new Error("Reward application policy requires version.");
  const allowedCreditPolicyVersions = cleanStringList(policy.allowedCreditPolicyVersions);
  const allowedPathPolicyVersions = cleanStringList(policy.allowedPathPolicyVersions);
  if (!allowedCreditPolicyVersions.length || !allowedPathPolicyVersions.length) {
    throw new Error("Reward application policy must explicitly allow credit and path policy versions.");
  }
  return {
    version,
    allowedCreditPolicyVersions,
    allowedPathPolicyVersions,
    consolidation: normalizeRewardStatePolicySection(
      policy.consolidation,
      "consolidation",
      { allowNegative: false },
    ),
    contextUtility: normalizeRewardStatePolicySection(
      policy.contextUtility,
      "contextUtility",
      { allowNegative: true },
    ),
    relationUtility: normalizeRewardStatePolicySection(
      policy.relationUtility,
      "relationUtility",
      { allowNegative: true },
    ),
  };
}

function boundedRewardStateChange(currentValue, delta, policy) {
  const signed = Number(delta) || 0;
  const boundedDelta = signed >= 0
    ? Math.min(signed, policy.maximumPositiveStep)
    : Math.max(signed, -policy.maximumNegativeStep);
  return Math.min(policy.ceiling, Math.max(policy.floor, currentValue + boundedDelta));
}

export const rewardPreviewMethods = {
  previewRewardCreditApplication({ agentId, observationId, policy } = {}) {
    const normalizedAgentId = clean(agentId);
    const normalizedObservationId = clean(observationId);
    if (!normalizedAgentId || !normalizedObservationId) {
      throw new Error("Reward application preview requires agentId and observationId.");
    }
    const normalizedPolicy = normalizeRewardApplicationPolicy(policy);
    const observation = this.getRewardObservation(normalizedAgentId, normalizedObservationId);
    if (!observation || observation.status !== "analyzed") {
      throw new Error("Reward application preview requires an analyzed observation.");
    }
    const memoryProposals = this.listRewardCreditProposals(normalizedAgentId, {
      observationId: normalizedObservationId,
      statuses: ["eligible"],
      limit: 500,
    });
    const pathProposals = this.listRewardPathCreditProposals(normalizedAgentId, {
      observationId: normalizedObservationId,
      statuses: ["eligible"],
      limit: 5000,
    });
    if (!memoryProposals.length) {
      throw new Error("Reward application preview has no eligible memory credit proposals.");
    }
    if (memoryProposals.some((proposal) => (
      !normalizedPolicy.allowedCreditPolicyVersions.includes(proposal.policy_version)
    ))) {
      throw new Error("Reward application encountered a memory credit policy version that was not approved.");
    }
    if (pathProposals.some((proposal) => (
      !normalizedPolicy.allowedPathPolicyVersions.includes(proposal.policy_version)
    ))) {
      throw new Error("Reward application encountered a path policy version that was not approved.");
    }
    const targets = new Map();
    const addTarget = ({ targetType, targetId, contextKey = "", delta, sourceProposalType, sourceProposalId }) => {
      const key = `${targetType}\u001f${targetId}\u001f${contextKey}`;
      if (!targets.has(key)) {
        targets.set(key, {
          targetType,
          targetId,
          contextKey,
          delta: 0,
          sourceProposalType,
          sourceProposalIds: [],
        });
      }
      const target = targets.get(key);
      if (target.sourceProposalType !== sourceProposalType) {
        throw new Error("Reward application target mixed incompatible proposal types.");
      }
      target.delta += Number(delta) || 0;
      target.sourceProposalIds.push(sourceProposalId);
    };
    for (const proposal of memoryProposals) {
      const memory = this.getMemory(proposal.memory_id);
      if (!memory || memory.agent_id !== normalizedAgentId || memory.status !== "active") {
        throw new Error(`Reward target memory ${proposal.memory_id} is no longer active.`);
      }
      if (proposal.proposed_consolidation_delta > 0) {
        addTarget({
          targetType: "consolidation",
          targetId: proposal.memory_id,
          delta: proposal.proposed_consolidation_delta,
          sourceProposalType: "memory",
          sourceProposalId: proposal.id,
        });
      }
      if (proposal.proposed_utility_delta !== 0) {
        if (!clean(proposal.context_key)) {
          throw new Error("Reward context utility requires an explicit context key.");
        }
        addTarget({
          targetType: "context-utility",
          targetId: proposal.memory_id,
          contextKey: proposal.context_key,
          delta: proposal.proposed_utility_delta,
          sourceProposalType: "memory",
          sourceProposalId: proposal.id,
        });
      }
    }
    for (const proposal of pathProposals) {
      const edge = this.database.prepare(`
        SELECT 1 AS exists_flag FROM memory_edges WHERE agent_id = ? AND id = ?
      `).get(normalizedAgentId, proposal.edge_id);
      if (!edge) throw new Error(`Reward path edge ${proposal.edge_id} is no longer available.`);
      if (proposal.proposed_utility_delta === 0) continue;
      addTarget({
        targetType: "relation-utility",
        targetId: proposal.edge_id,
        contextKey: proposal.context_key,
        delta: proposal.proposed_utility_delta,
        sourceProposalType: "path",
        sourceProposalId: proposal.id,
      });
    }
    const changes = [...targets.values()].map((target) => {
      const section = target.targetType === "consolidation"
        ? normalizedPolicy.consolidation
        : target.targetType === "context-utility"
          ? normalizedPolicy.contextUtility
          : normalizedPolicy.relationUtility;
      const state = target.targetType === "consolidation"
        ? this.getMemoryConsolidationState(normalizedAgentId, target.targetId)
        : target.targetType === "context-utility"
          ? this.getMemoryContextUtilityState(
            normalizedAgentId,
            target.targetId,
            target.contextKey,
          )
          : this.getEdgeRelationUtilityState(
            normalizedAgentId,
            target.targetId,
            target.contextKey,
          );
      const currentValue = state?.value ?? section.initialValue;
      const appliedValue = boundedRewardStateChange(currentValue, target.delta, section);
      return {
        ...target,
        sourceProposalIds: [...new Set(target.sourceProposalIds)].sort(),
        currentValue,
        appliedValue,
        previousState: {
          exists: Boolean(state),
          value: state?.value ?? null,
          policyVersion: state?.policy_version || "",
          applicationId: state?.last_application_id || "",
          observationWindowId: state?.last_observation_window_id || "",
          appliedAt: state?.last_applied_at || null,
        },
      };
    }).filter((change) => !sameNumericValue(change.currentValue, change.appliedValue));
    if (!changes.length) {
      throw new Error("Reward application preview has no bounded state changes to apply.");
    }
    const input = {
      agentId: normalizedAgentId,
      observationId: normalizedObservationId,
      policy: normalizedPolicy,
      memoryProposals: memoryProposals.map((proposal) => ({
        id: proposal.id,
        memoryId: proposal.memory_id,
        contextKey: proposal.context_key,
        policyVersion: proposal.policy_version,
        rewardValue: proposal.reward_value,
        proposedConsolidationDelta: proposal.proposed_consolidation_delta,
        proposedUtilityDelta: proposal.proposed_utility_delta,
      })),
      pathProposals: pathProposals.map((proposal) => ({
        id: proposal.id,
        memoryCreditProposalId: proposal.memory_credit_proposal_id,
        memoryId: proposal.memory_id,
        edgeId: proposal.edge_id,
        contextKey: proposal.context_key,
        policyVersion: proposal.policy_version,
        eligibilityWeight: proposal.eligibility_weight,
        distanceFromTarget: proposal.distance_from_target,
        proposedUtilityDelta: proposal.proposed_utility_delta,
      })),
      changes,
    };
    return {
      agentId: normalizedAgentId,
      observationId: normalizedObservationId,
      policyVersion: normalizedPolicy.version,
      inputHash: canonicalHash(input),
      changes,
      eligibleMemoryProposalIds: memoryProposals.map((proposal) => proposal.id),
      eligiblePathProposalIds: pathProposals.map((proposal) => proposal.id),
      skippedCount: memoryProposals.length + pathProposals.length
        - new Set(changes.flatMap((change) => change.sourceProposalIds)).size,
      automaticStateMutationAllowed: false,
    };
  },
};
