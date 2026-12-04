import { assertRepositoryWriteCurrent } from './repository-execution.mjs';
import { stateAnalysisSemanticMemoryMatches } from "./reported-state-policy.mjs";
import { DEFAULT_MEMORY_TIME_ZONE } from './calendar-time.mjs';
import { normalizedSearchDocument } from './search-index.mjs';
import { guardSourceEpoch } from './event-source-state.mjs';
import { currentEventSourceExecution } from './event-source-execution.mjs';
import { eventSourceInputEligible } from './event-source-contract.mjs';
import { syncPersonProjection } from './person-projection.mjs';
import { memoryWorldsCompatible } from "./ontology.mjs";
import { parseJson } from './repository-shared.mjs';
import {
  inputEventMethods,
  ingestionDecisionMethods,
  eventContinuityMethods,
  sourceLinkMethods,
} from './repository-input-events.mjs';
import { maintenanceTaskMethods } from './repository-maintenance-tasks.mjs';
import {
  memoryMethods,
  memoryRecordMethods,
  memoryStatusMethods,
  memoryEdgeMethods,
} from './repository-memories.mjs';
import { personMethods } from './repository-people.mjs';
import {
  retrievalLearningMethods,
  retrievalContextAndEmbeddingMethods,
  searchIndexMethods,
} from './repository-retrieval.mjs';
import {
  stateMethods,
  canonicalStateMethods,
  stateTransitionMethods,
} from './repository-states.mjs';

export { inputEventContentHash } from './repository-input-events.mjs';

export class MemoryRepository {
  constructor(database, { timeZone = DEFAULT_MEMORY_TIME_ZONE } = {}) {
    this.timeZone = timeZone;
    // Restricted read adapters can wrap a connection whose functions are already registered.
    if (typeof database.function === 'function') {
      database.function('memory_search_text', { deterministic: true }, normalizedSearchDocument);
      database.function('memory_input_source_eligible', { deterministic: true },
        (protocol, lifecycle, eventType, actorKey, metadata, scope) => Number(eventSourceInputEligible({
          protocol_version: protocol, lifecycle, event_type: eventType, actor_key: actorKey,
          metadata: parseJson(metadata, {}),
        }, parseJson(scope, {}))));
      database.function('state_analysis_semantic_matches', { deterministic: true },
        (agentId, status, metadata, requestedAgentId, requestId) => Number(stateAnalysisSemanticMemoryMatches(
          { agent_id: agentId, status, metadata: parseJson(metadata, {}) }, { agentId: requestedAgentId, requestId },
        )));
      database.function('memory_worlds_compatible', { deterministic: true },
        (reality, worldId, worldFrame, targetReality, targetWorldId, targetWorldFrame) => Number(memoryWorldsCompatible(
          { reality, worldId, worldFrame }, { reality: targetReality, worldId: targetWorldId, worldFrame: targetWorldFrame },
          { allowRealSpaces: true },
        )));
    }
    this.sourceEpoch = guardSourceEpoch(database, () => {
      currentEventSourceExecution()?.signal?.throwIfAborted();
      assertRepositoryWriteCurrent(this);
    });
    this.database = this.sourceEpoch.database;
    this.transactionDepth = 0;
  }

  get mutationVersion() {
    const { local, external } = this.database.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version').get();
    return `${local}:${external}`;
  }

  transaction(callback, { rollbackWhen = null, savepoint: nestedWrite = false } = {}) {
    const depth = this.transactionDepth;
    let parentChanges = this.personProjectionChanges;
    const nested = depth > 0 || nestedWrite;
    const sourceEpoch = this.sourceEpoch.checkpoint();
    const savepoint = `memory_nested_${depth}`;
    this.database.exec(nested ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
    this.transactionDepth += 1;
    this.personProjectionChanges = null;
    const declined = {};
    let result;
    try {
      result = callback();
      if (rollbackWhen?.(result)) throw declined;
      const projection = this.personProjectionChanges;
      if (projection && !depth) syncPersonProjection(this, { memoryIds: [...projection.facts],
        searchMemoryIds: projection.search, entityChanges: projection.entities });
      this.database.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
      if (projection && depth) {
        this.personProjectionChanges = parentChanges;
        for (const id of projection.facts) this.queuePersonProjection({ factId: id });
        for (const id of projection.search) this.queuePersonProjection({ searchId: id });
        for (const [agentId, ids] of projection.entities) for (const entityId of ids) this.queuePersonProjection({ agentId, entityId });
        parentChanges = this.personProjectionChanges;
      }
      return result;
    } catch (error) {
      if (!nested) {
        this.database.exec("ROLLBACK");
      } else {
        this.database.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.database.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      this.sourceEpoch.restore(sourceEpoch);
      if (error === declined) return result;
      throw error;
    } finally {
      this.personProjectionChanges = parentChanges;
      this.transactionDepth = depth;
    }
  }
}

// Preserve prototype order and descriptors when mounting the domain methods.
for (const methods of [
  inputEventMethods,
  memoryMethods,
  stateMethods,
  ingestionDecisionMethods,
  retrievalLearningMethods,
  memoryRecordMethods,
  canonicalStateMethods,
  eventContinuityMethods,
  memoryStatusMethods,
  stateTransitionMethods,
  retrievalContextAndEmbeddingMethods,
  sourceLinkMethods,
  memoryEdgeMethods,
  searchIndexMethods,
  maintenanceTaskMethods,
  personMethods,
]) {
  for (const [name, method] of Object.entries(methods)) {
    Object.defineProperty(MemoryRepository.prototype, name, {
      value: method,
      configurable: true,
      enumerable: false,
      writable: true,
    });
  }
}
