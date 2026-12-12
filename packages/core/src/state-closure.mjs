import { readOrganizationInput } from './organization-input.mjs';
import { finishOrganizationInputMutation } from './organization-invalidation.mjs';
import { isCurrentDisputeAnchor } from './memory-dispute-predicates.mjs';

export function recordStateClosure(repository, proposal, current, close) {
  const before = readOrganizationInput(repository, proposal.agent_id, [current.id]);
  const closed = close();
  repository.updateMemoryMetadata({ agentId: proposal.agent_id, memoryId: current.id,
    metadata: { ...closed.metadata, reportedStateTransitionId: proposal.id },
    reason: "Record reported state transition ownership." });
  finishOrganizationInputMutation(repository, { agentId: proposal.agent_id, before });
  const fields = memory => ({
    layer: memory.layer, status: isCurrentDisputeAnchor(memory) ? 'active' : memory.status, state_phase: memory.state_phase,
    temporal_state: memory.temporal_state, valid_to: memory.valid_to,
    transitionId: memory.metadata?.reportedStateTransitionId || '',
  });
  return { memoryId: current.id, before: fields(current), applied: fields(closed) };
}
