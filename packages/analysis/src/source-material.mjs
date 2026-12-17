import { currentEventSourceExecution, eventSourceMaterial } from '@suzu-memory/core';
import { normalizeExtractionLanguage } from '@suzu-memory/extraction';

// Keep the archive-window default in the program's source view, outside the serialized evidence.
export const SOURCE_RECORD_OUTPUT_LANGUAGE = Symbol('source record output language');
export const SOURCE_RECORD_ORDER = Symbol('source record order');
export const STATE_ANALYSIS_TIME_ZONE = Symbol('state analysis time zone');

export function analysisEvidenceOutputLanguage(source) {
  if (Object.hasOwn(source, SOURCE_RECORD_OUTPUT_LANGUAGE)) return source[SOURCE_RECORD_OUTPUT_LANGUAGE];
  const recorded = normalizeExtractionLanguage(source.metadata?.outputLanguage);
  if (recorded) return recorded;
  // Event sources may have a legacy per-message guess. Standalone callers can
  // also supply the language of a source explicitly.
  const declared = normalizeExtractionLanguage(source.metadata?.sourceLanguage);
  return !source.metadata?.eventMetadata && declared !== 'unknown' ? declared : '';
}

// Resolve the exact provenance before scheduling generation or applying a judgment.
export function analysisSourceMaterial(snapshot, { includeComparisons = true } = {}) {
  const execution = currentEventSourceExecution();
  if (!execution?.sourceScope) return null;
  return eventSourceMaterial(execution.repository, execution.sourceScope.agentId, [
    ...(snapshot.memories || []).flatMap(memory => [memory.id, ...(memory.episodeIds || [])]),
    ...(snapshot.omitted?.memoriesExcluded || []).map(memory => memory.id),
    ...(includeComparisons && snapshot.currentState ? [snapshot.currentState.id] : []),
    ...(includeComparisons && snapshot.semanticMemory ? [snapshot.semanticMemory.id] : []),
    ...(includeComparisons ? snapshot.stateCandidates || [] : []).map(memory => memory.id),
  ], includeComparisons ? (snapshot.sourceRecords || []).map(source => source.id)
    : (snapshot.memories || []).flatMap(memory => memory.sourceIds));
}
