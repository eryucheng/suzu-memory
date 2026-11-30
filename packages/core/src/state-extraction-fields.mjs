export function stateExtractionFields(candidate, sourceIds) {
  const { importance } = candidate || {};
  const { eventTimeRange, eventTimeSourceId, sourceTimeKnown } = candidate?.metadata || {};
  const anchored = eventTimeSourceId && sourceIds.includes(eventTimeSourceId);
  return {
    importance: Number.isFinite(importance) && importance >= 0 && importance <= 1 ? importance : undefined,
    metadata: {
      ...(sourceTimeKnown === false && { sourceTimeKnown: false }),
      ...(anchored && { eventTimeSourceId, ...(eventTimeRange && { eventTimeRange }) }),
    },
  };
}

export function readStateObservationExtractionFields(repository, observation) {
  const requestId = observation?.payload?.analysisRequest?.id;
  const request = requestId && repository.getStateAnalysisRequest(observation.agent_id, requestId);
  const decision = request && repository.getIngestionDecisionByBatchCandidate(
    request.agent_id, request.batch_id, request.candidate_index,
  );
  return stateExtractionFields(decision?.candidate, observation?.sourceIds || []);
}
