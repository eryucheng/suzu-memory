export { ENTITY_KINDS, personNameTerms, normalizedEntityName, entityNameKey, entityNameKeys, entityLabelKey,
  entityLabelMatches, entityLabelOccurs } from './entity-identity.mjs';
export { KINSHIP_ROLE_ALIASES } from './kinship-roles.mjs';
export { normalizePersonText, createPersonTextAccessor, slicePersonText, personTextEntityIds, isPersonReference,
  joinPersonText, renderPersonText, encodePersonText, decodePersonText } from './person-text.mjs';
export { createPersonModelCodec, createMemoryPersonModel, memoryPersonText, personModelTable,
  mergePersonModelTables, personModelRoleLabel, personModelTextInstruction, PERSON_MODEL_TEXT_INSTRUCTION } from './person-model-codec.mjs';
export { detectTextLanguage, memoryTextLanguage } from './text-language.mjs';
export { personWorldKey, personEntity, storedPersonText, actorEntityId, boundActorEntity, worldActorIdentity } from './person-storage.mjs';
export { projectIndexedParticipantTexts } from './person-storage.mjs';
export { listPersonFacts, personRoleCode } from './person-facts.mjs';
export { createPersonFactView, isDisplayLabel, isObservedName, isReusablePersonName, listObservedPersonNames, visiblePersonRoleLabels } from './person-view.mjs';
export { searchPersonLexical } from './person-search.mjs';
export { deduplicateHistoricalPersonEntities } from './person-entity-dedup.mjs';
export { withRepositoryWriteGuard } from './repository-execution.mjs';
export { readMemoryInput, isCurrentEvidenceSource, reportedStateEvidenceAvailable, evidenceSourceSpeakerIdentity,
  evidenceSourceSpaceKind, evidenceSpeakerMatchesSubject, evidenceUserReportsOtherSubject,
  evidenceSpeakerAuthorizesReportedState } from './memory-input.mjs';
export { withModelReferences, compactModelMemoryDefaults, compactModelSourceRecord, resolveModelOutput,
  markDecodedModelOutput, truncatedModelReceipt } from './model-references.mjs';
export { canonicalJsonValue, canonicalJson, canonicalHash } from './canonical-hash.mjs';
export { validateWireShape, stripJsonObjectTypeEcho } from './model-schema-validation.mjs';
export { MODEL_TOKEN_BUDGETS, countModelTokens, countInputEventTokens, measureModelInputTokens,
  modelRequestTokenBudget, prepareModelRequest, fittingPrefix, fitModelRequestBatch, fitModelRequestContext,
  splitModelRequestItems, modelRequestFailureKind, runModelRequestBatches, runCheckpointedModelParts } from './model-token-budget.mjs';
export { OrganizationCandidateError, OrganizationInputChangedError } from './organization-error.mjs';
export { readOrganizationInput, readOrganizationWorkInput, selectOrganizationInput,
  organizationInputIsCurrent, assertOrganizationInputCurrent, organizationInputMatchesEarlierLinks } from './organization-input.mjs';
export { locateCausalExcerpt, readCausalExcerpt } from './causal-evidence.mjs';
export { buildMemorySearchDocument, conceptSearchText, hasLeadingDialogueReference, memoryIdentitySearchLabels } from './search-index.mjs';
export { MAINTENANCE_LANES, MAINTENANCE_TASK_TYPES, memoryMaintenanceTaskPayload, enqueueMemoryMaintenanceTasks } from './maintenance-tasks.mjs';
export { createStateReadView, isProvisionalMemory, isStructuredStateMemory, STATE_REPRESENTATION_LAYERS } from './state-read.mjs';
export { DEFAULT_MEMORY_TIME_ZONE, UNKNOWN_CALENDAR_TIME, SOURCE_TIME_PRECISIONS, dateKeyInTimeZone, calendarDateKey, isValidCalendarDate,
  isValidZonedTimestamp, normalizeCalendarTimeValue, calendarValuePrecision, calendarWeekdayLabel, timestampInTimeZone, formatCalendarTimestamp,
  calendarAgeDays, resolveSearchReferenceTime, resolveEventSourceCalendarTime, instantForLocalClock, sourceCalendarTimeKnown,
  sourceCalendarTimePrecision, hasExplicitEventTime, eventCalendarTimeTrusted,
  eventSourceCalendarDate, eventCalendarRange, expectedCalendarDate, expectedCalendarRange, deriveEpisodeBoundary, modelCalendarFields, modelTimestampLabel, legacyGoalCalendarDate } from './calendar-time.mjs';
export { resolveCalendarExpression, CALENDAR_DATE_EXCLUSION, addCalendarDays, resolveRelativeCalendarDate,
  normalizeCalendarRange, calendarArgumentFields, resolveCalendarArguments, recentCalendarWindows } from './calendar-expression.mjs';
export { EVENT_SOURCE_VERSION, EVENT_SOURCE_PROTOCOL_VERSION, eventSourceError, sourceSnapshot, sourceHash,
  normalizeEventSource, normalizeEventSourceWithDiagnostics, normalizeEventSourceScope, eventSourceEligible, eventSourceOf,
  eventSourceTemporaryParticipants, isEventSourceSenderTemporary, isEventSourceActorTemporary, isEventSourceActorPersistent,
  isActorTemporaryForEventSources, loadMemoryTemporaryActorChecker,
  INPUT_EVENTS_SOURCE_ORDER_V1_INDEX, INPUT_EVENTS_SOURCE_ORDER_V2_INDEX,
  eventSourceCoordinate, compareEventSourceCoordinates, aggregateComparableSourceOrder, compareSourceOrders } from './event-source-contract.mjs';
export { assertEventSourceScope, observeEventSourceScope, eventSourceState, recordEventSourceConsumption,
  beginEventSourceCleanup, getEventSourceCleanup, advanceEventSourceCleanup } from './event-source-state.mjs';
export { eventContinuityFingerprint, eventGoalEvidenceIsCurrent, recordEventContinuityReview,
  resolveEventContinuityReview, invalidateEventContinuity, eventContradictionIsGrounded,
  bindEventContradictionRationale } from './event-continuity-policy.mjs';
export { isRepeatedReportedStateClosure, isRepeatedReportedStateTransition } from './reported-state-policy.mjs';
export { runImmediateMemoryMaintenance } from './immediate-maintenance.mjs';
export { readRetrievalCacheStamp } from './embedding-cache.mjs';
export { reconcileReportedStateEvidence } from './reported-state-evidence.mjs';
export {
  applyAutomaticReportedState,
  assessReportedStateAutoAcceptance,
  autoAcceptReportedStateProposals,
  recoverPendingAutomaticReportedStates,
} from './automatic-reported-state.mjs';
export {
  databaseInfo,
  openMemoryDatabase,
  sqliteFilePath,
} from "./database.mjs";

export {
  ACCESS_DECAY_MODEL,
  shiftedPowerLawHalfLifeDays,
  shiftedPowerLawRetention,
} from "./access-dynamics.mjs";

export {
  rebuildAssociationGraph,
  updateAssociationGraph,
  STRUCTURE_ASSOCIATION_PROVENANCE,
} from "./association-graph.mjs";

export {
  MemoryRepository,
  inputEventContentHash,
} from "./repository.mjs";
export { normalizeIngestionDecision } from "./repository-input-events.mjs";
export { normalizeMaintenanceTask, normalizeConsolidationRun } from "./repository-maintenance-tasks.mjs";
export { normalizeStructureProposal, normalizeRelationProposal } from "./repository-shared.mjs";
export {
  normalizeReportedStateProposal,
  normalizePreferenceStateProposal,
  normalizeStatePromotionProposal,
} from "./repository-states.mjs";

export {
  PRIMARY_USER_AGENT_RELATIONSHIP_SCOPE,
  ensureCompanionRelationshipStructure,
  primaryRelationshipKey,
} from "./relationship-structure.mjs";

export {
  isStateAnalysisTargetComplete,
  normalizeStateAnalysisTargetSpec,
  STATE_IDENTITY_FIELDS,
  STATE_IDENTITY_FIELD_CARDINALITIES,
  STATE_TARGET_OBJECT_ROLES,
  RELATIONSHIP_DIMENSIONS,
} from "./state-analysis-target.mjs";

export {
  BIG_NEURON_KINDS,
  DIRECT_INGESTION_MEMORY_KINDS,
  EVIDENCE_MODES,
  LEGACY_MEMORY_KINDS,
  MEMORY_ACTOR_ROLES,
  MEMORY_KIND_DEFINITIONS,
  MEMORY_KINDS,
  MEMORY_STATE_FAMILIES,
  MEMORY_STATE_FAMILY_DEFINITIONS,
  MEMORY_STATE_FAMILY_ALLOWED_KINDS,
  MEMORY_STATE_FAMILY_STORAGE_VALUES,
  MEMORY_STATE_PHASES,
  REALITY_STATES,
  REPRESENTATION_LAYERS,
  REPORTED_STATE_ACTIONS_BY_FAMILY,
  REPORTED_STATE_PROPOSAL_ACTIONS,
  RETRIEVAL_FEEDBACK_SIGNALS,
  REVISION_ACTIONS,
  SOURCE_AUTHORITIES,
  SUBJECT_ROLES,
  TEMPORAL_STATES,
  WORLD_FRAMES,
  REAL_WORLD_COMPATIBLE_FRAMES,
  memoryWorldsCompatible,
  memoryWorldScope,
  extractedMemoryWorld,
  commonMemoryWorld,
  isBigNeuronKind,
  isLegacyMemoryKind,
  isMemoryKindAllowedForStateFamily,
  isReportedStateActionAllowedForFamily,
  isStatefulMemoryKind,
  memoryLayerForKind,
} from "./ontology.mjs";

export {
  applyMemoryCandidate,
  assessMemoryCandidate,
  normalizeMemoryCandidate,
  resolveMemoryIngestionReview,
} from "./policy.mjs";

export {
  materializeMemoryStructureProposal,
  materializePendingMemoryStructureProposals,
  proposeMemoryStructure,
  resolveMemoryStructureProposal,
  validateStructureMembership,
} from "./structure-policy.mjs";

export {
  MEMORY_EXPLANATORY_RELATIONS,
  proposeMemoryRelation,
  materializeMemoryRelationProposal,
  relationProposalOwnsEdge,
  resolveMemoryRelationProposal,
  revokeMemoryRelationProposal,
} from "./relation-policy.mjs";
export { materializePendingMemoryRelationProposals } from './relation-recovery.mjs';
export { expectedStructureSummary, structureSummaryMatches, structureSummaryNeedsRefresh, readStructureSummaryMaterial,
  resolveStructureExpansion, readStructureAvailability, unavailableStructureSummaryIds, structureSummaryMembersMatch, isFixedScopeMaterial, MAX_SUMMARY_SCOPE_MEMBERS,
  selectBoundedSummaryMemberIds } from './structure-provenance.mjs';
export { isCurrentDisputeAnchor, readVisibleMemoryDisputes, MEMORY_DISPUTE_PROVENANCE } from './memory-disputes.mjs';
export { preferenceEvidenceContext, isPreferenceBehaviorObservation, currentPreferenceBehavior, preferenceObservationProof,
  preferenceProofCounts, satisfiesPreferenceProof } from './preference-behavior-proof.mjs';

export {
  PREFERENCE_STATE_LEVELS,
  PreferenceStateValidationError,
  materializePreferenceStateProposal,
  recoverPreferenceStateProposal,
  appliedPreferenceStateMemory,
  preferenceEvidenceSnapshot,
  preferenceProposalWorld,
  preferenceInferenceWasWithdrawn,
  invalidatePreferenceStateEvidence,
  proposePreferenceState,
  resolvePreferenceStateProposal,
} from "./preference-state-policy.mjs";
export { materializeStateEvidenceMemory, materializePreferenceEvidenceMemory, preferenceEvidenceKind, PREFERENCE_SCOPE_KINDS,
  PREFERENCE_BEHAVIOR_SIGNALS } from './state-evidence-memory.mjs';

export {
  PREFERENCE_ESTABLISHED_PROMOTION_POLICY_FIELDS,
  proposePreferenceEstablishedPromotion,
  resolveStatePromotionProposal,
  revokeStatePromotionProposal,
  DEFAULT_PREFERENCE_ESTABLISHED_POLICY,
  currentEstablishedPreference,
  recoverEndedPreferencePromotion,
  reconcilePreferenceEstablishedPromotion,
  appliedStatePromotionMemory,
} from "./state-promotion-policy.mjs";

export {
  readReportedStateDraft,
  relationshipComparisonVersion,
  readStateAnalysisSemanticMemory,
  applyReportedStateProposal,
  appliedReportedStateMemory,
  withdrawableReportedStateMemory,
  recoverAutomaticallyReviewedStates,
  resolveReportedStateProposal,
  materializeReportedStateProposal,
  materializePendingReportedStateProposals,
  isReportedPreferenceReinforcement,
  appliedReportedPreferenceMemory,
  suspendedReportedPreferenceMemory,
  withdrawnReportedPreferenceSources,
} from "./reported-state-policy.mjs";

export {
  NON_STATE_SCOPE_KEY,
  ROOT_STATE_SCOPE_KEY,
  isValidStateScopeKey,
  normalizeStateScope,
  reportedStateScopeFromDraft,
  reportedStateScopeKeyFromDraft,
  stateScopeKeyFromScope,
} from "./state-scope.mjs";

export {
  previewEdgePlasticity,
  previewMemoryPlasticity,
} from "./plasticity-policy.mjs";

export {
  SCHEMA_VERSION,
} from "./schema.mjs";

export {
  UTTERANCE_EMBEDDING_MINIMUM_WEIGHT,
  buildMemoryRetrievalContextSource,
  memoryRetrievalContextSourceHash,
  buildMemoryEmbeddingDocument,
  memoryEmbeddingContentHash,
  prepareMemoryEmbeddingDocument,
  resolveEmbeddingModel,
} from "./retrieval-context.mjs";
export { createEventSourceView } from './event-source-view.mjs';
export { cleanEventSourceDatabase } from './event-source-cleanup.mjs';
export { withEventSourceExecution, currentEventSourceExecution, executionEventSourceView,
  assertEventSourceExecutionCurrent, eventSourceMaterial, mergeEventSourceMaterials } from './event-source-execution.mjs';
