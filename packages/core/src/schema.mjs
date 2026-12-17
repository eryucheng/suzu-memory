import { MIGRATIONS as historical } from './schema-migrations-v49-51.mjs';
import { MIGRATIONS as incremental } from './schema-migrations-v52-74.mjs';

export const MIN_SUPPORTED_SCHEMA_VERSION = 48;
export const BASELINE_VERSION = 51;
export const BASELINE_NAME = 'schema-baseline-v51';
export const SCHEMA_VERSION = 76;
export const MIGRATIONS = Object.freeze([...historical, ...incremental]);

export function migrationsFor(version) {
  return version < BASELINE_VERSION ? MIGRATIONS : incremental;
}

// Ledger identities only. These steps never run on a new or upgraded database.
export const HISTORICAL_NAMES = Object.freeze([
  'initial-memory-graph',
  'memory-meaning-and-lifecycle',
  'manual-memory-mutations',
  'memory-identity-time-and-evidence',
  'memory-ingestion-decisions',
  'memory-ingestion-review-resolution',
  'memory-retrieval-traces',
  'memory-structure-proposals',
  'memory-structure-proposal-operations',
  'memory-plasticity-shadow-state',
  'memory-plasticity-manual-application',
  'memory-relation-proposals',
  'memory-consolidation-plans',
  'memory-preference-state-proposals',
  'generic-state-evidence-ledger',
  'memory-representation-layer',
  'memory-state-family-and-phase',
  'reported-state-review-proposals',
  'scoped-current-state-identity',
  'preference-proposal-state-identity',
  'state-promotion-proposals',
  'state-analysis-requests',
  'state-analysis-target-spec',
  'retrieval-usage-analysis-requests',
  'affective-activation-decisions',
  'legacy-subject-attribution-proposals',
  'versioned-memory-retrieval-contexts',
  'retrieval-reward-credit-shadow',
  'reward-consolidation-path-credit-and-reversible-application',
  'companion-input-events-and-world-frames',
  'memory-recall-reactivation-state',
  'actor-entities-and-relationship-contexts',
  'bounded-memory-maintenance-tasks',
  'leased-memory-input-batches',
  'auditable-input-batch-character-budget',
  'leased-memory-consolidation-runs',
  'append-only-input-event-revisions',
  'provisional-memory-review-links',
  'maintenance-failure-review-and-audit',
  'consolidation-failure-retry-and-review',
  'input-event-processing-disposition',
  'event-source-contract-and-cleanup',
  'agent-experience-source-scope',
  'recall-reactivation-receipts',
  'search-rowids-and-retrieval-revision',
  'inherit-structure-world-scope',
  'inherit-reported-state-world-scope',
  'inherit-structure-information-time',
]);
