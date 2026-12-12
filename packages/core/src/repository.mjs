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
import { attachRollbackError, rollbackSqliteBoundary, sqliteTransactionActive } from './sqlite-transaction.mjs';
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
import { retrievalTraceMethods } from './repository-retrieval-traces.mjs';
import { retrievalUsageMethods } from './repository-retrieval-usage.mjs';
import { rewardObservationMethods } from './repository-reward-observations.mjs';
import { retrievalStatsMethods } from './repository-retrieval-stats.mjs';
import { learningStateMethods } from './repository-learning-state.mjs';
import { rewardApplicationMethods } from './repository-reward-applications.mjs';
import { plasticityMethods } from './repository-plasticity.mjs';
import { affectiveActivationMethods } from './repository-affective-activation.mjs';
import { retrievalContextAndEmbeddingMethods } from './repository-retrieval-context.mjs';
import { searchIndexMethods } from './repository-search-index.mjs';
import {
  stateMethods,
  canonicalStateMethods,
  stateTransitionMethods,
} from './repository-states.mjs';

export { inputEventContentHash } from './repository-input-events.mjs';

const transactionsByConnection = new WeakMap();

export class MemoryRepository {
  #connectionTransaction;
  #rawDatabase;

  constructor(database, { timeZone = DEFAULT_MEMORY_TIME_ZONE } = {}) {
    // SQLite can unwind all savepoints, including those opened by other
    // repositories on this connection. Share failure state through that stack.
    const transaction = transactionsByConnection.get(database) ?? { frame: null, failure: null };
    this.#connectionTransaction = transaction;
    transactionsByConnection.set(database, transaction);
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
      this.#assertTransactionUsable();
      currentEventSourceExecution()?.signal?.throwIfAborted();
      assertRepositoryWriteCurrent(this);
    }, error => {
      if (!transaction.frame || transaction.failure) return;
      try {
        if (sqliteTransactionActive(database)) return;
      } catch (stateError) {
        attachRollbackError(error, stateError);
      }
      // Record the original error before a callback can catch it and write
      // again on a connection that SQLite has returned to autocommit.
      transaction.failure = { error };
    }, () => {
      const frame = transaction.frame;
      if (!frame) return;
      const epochs = frame.epochs ??= new Map();
      const epoch = this.sourceEpoch;
      if (!epochs.has(epoch)) epochs.set(epoch, epoch.checkpoint());
    });
    this.#rawDatabase = this.sourceEpoch.rawDatabase;
    this.database = this.sourceEpoch.database;
    transactionsByConnection.set(this.database, transaction);
    this.transactionDepth = 0;
  }

  get mutationVersion() {
    const { local, external } = this.database.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version').get();
    return `${local}:${external}`;
  }

  #assertTransactionUsable() {
    const { failure } = this.#connectionTransaction;
    if (failure) throw failure.error;
  }

  runUnfencedLeaseCleanup(callback) {
    this.#assertTransactionUsable();
    return callback(this.#rawDatabase);
  }

  recordResolvedStateAnalysisLease(agentId, requestId, workerId) {
    const frame = this.#connectionTransaction.frame;
    if (!frame || !workerId) return;
    (frame.resolvedLeases ??= new Map()).set(`${agentId}\0${requestId}`, workerId);
  }

  resolvedStateAnalysisLeaseOwner(agentId, requestId) {
    return this.#connectionTransaction.frame?.resolvedLeases?.get(`${agentId}\0${requestId}`) || "";
  }

  // The legacy savepoint option remains accepted; the connection's existing
  // transaction (or a repository parent frame) determines ownership.
  transaction(callback, { rollbackWhen = null } = {}) {
    this.#assertTransactionUsable();
    const transaction = this.#connectionTransaction;
    const depth = this.transactionDepth;
    const parentChanges = this.personProjectionChanges;
    const parentFrame = transaction.frame;
    const savepointDepth = parentFrame?.depth ?? 0;
    const savepoint = parentFrame || sqliteTransactionActive(this.database) ? `memory_nested_${savepointDepth}` : null;
    this.database.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
    const frame = { depth: savepointDepth + 1, epochs: null, resolvedLeases: null };
    transaction.frame = frame;
    this.transactionDepth = depth + 1;
    this.personProjectionChanges = null;
    const declined = {};
    let result, projection, completed = false;
    try {
      result = callback();
      this.#assertTransactionUsable();
      const shouldRollback = rollbackWhen?.(result);
      this.#assertTransactionUsable();
      if (shouldRollback) throw declined;
      projection = this.personProjectionChanges;
      if (projection && !depth) syncPersonProjection(this, { memoryIds: [...projection.facts],
        searchMemoryIds: projection.search, entityChanges: projection.entities });
      this.#assertTransactionUsable();
      this.database.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
      completed = true;
    } catch (caught) {
      const error = transaction.failure ? transaction.failure.error : caught;
      try {
        if (!rollbackSqliteBoundary(this.database, savepoint)) {
          if (error === declined) throw new Error('SQLite transaction ended before conditional rollback.');
          transaction.failure ??= { error };
        }
      } catch (rollbackError) {
        if (error === declined) {
          transaction.failure ??= { error: rollbackError };
          throw rollbackError;
        }
        transaction.failure ??= { error };
        attachRollbackError(error, rollbackError);
      }
      if (error === declined) return result;
      throw error;
    } finally {
      if (frame.epochs) {
        if (!completed) {
          for (const [epoch, observed] of frame.epochs) epoch.restore(observed);
        } else if (parentFrame) {
          // A released savepoint can still be undone by its parent. Retain
          // the first observation per repository at that parent boundary.
          const epochs = parentFrame.epochs ??= new Map();
          for (const [epoch, observed] of frame.epochs) if (!epochs.has(epoch)) epochs.set(epoch, observed);
        }
      }
      if (frame.resolvedLeases && completed && parentFrame) {
        const leases = parentFrame.resolvedLeases ??= new Map();
        for (const [key, owner] of frame.resolvedLeases) leases.set(key, owner);
      }
      this.personProjectionChanges = parentChanges;
      this.transactionDepth = depth;
      transaction.frame = parentFrame;
      if (!parentFrame) transaction.failure = null;
    }
    // A child contributes projection work only after its boundary succeeded.
    if (projection && depth) {
      for (const id of projection.facts) this.queuePersonProjection({ factId: id });
      for (const id of projection.search) this.queuePersonProjection({ searchId: id });
      for (const [agentId, ids] of projection.entities) for (const entityId of ids) this.queuePersonProjection({ agentId, entityId });
    }
    return result;
  }
}

// Preserve prototype order and descriptors when mounting the domain methods.
for (const methods of [
  inputEventMethods,
  memoryMethods,
  stateMethods,
  ingestionDecisionMethods,
  retrievalTraceMethods,
  retrievalUsageMethods,
  rewardObservationMethods,
  retrievalStatsMethods,
  learningStateMethods,
  rewardApplicationMethods,
  plasticityMethods,
  affectiveActivationMethods,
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
