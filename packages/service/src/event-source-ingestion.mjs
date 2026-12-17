import { appendCompanionEvents } from '@suzu-memory/ingestion';
import { NAME_ADDRESS_REVIEW_SCHEMA_NAME } from '@suzu-memory/extraction';
import { normalizeEventSourceWithDiagnostics, normalizeEventSourceScope, observeEventSourceScope, recordEventSourceConsumption,
  eventSourceEligible, eventSourceError, sourceSnapshot, resolveEventSourceCalendarTime, UNKNOWN_CALENDAR_TIME } from '@suzu-memory/core';
import { validateMemoryTaskOutput } from './model-task-validation.mjs';

export function validateMemoryExtractionOutput(request, output) {
  const isExtraction = ['long-term-memory-extraction-v4', 'long-term-memory-extraction-repair-v5'].includes(request?.schemaName)
    || (request?.schemaName === NAME_ADDRESS_REVIEW_SCHEMA_NAME && request?.reviewStage === 'extraction_person');
  if (!isExtraction) {
    throw eventSourceError('MEMORY_EXTRACTION_SCHEMA_UNKNOWN', 'The extraction validator does not own this task schema.');
  }
  return validateMemoryTaskOutput(request, output);
}

export function appendMemoryEventSources(memory, { scope: value, events = [] } = {}) {
  const scope = normalizeEventSourceScope(value, memory.agentId);
  const identity = memory.companionIdentity();
  const warnings = [];
  const records = sourceSnapshot(events).map(event => {
    const { source, warnings: eventWarnings } = normalizeEventSourceWithDiagnostics(
      event.source,
      memory.agentId,
      { primaryUserId: identity.primaryUserId },
    );
    if (source.owner !== scope.owner) throw eventSourceError('EVENT_SOURCE_INVALID', 'Event owner differs from its consumption scope.');
    if (eventWarnings.length) warnings.push(...eventWarnings);
    const roleFor = sender => sender.kind === 'local-user' && sender.id === identity.primaryUserId ? 'user'
      : sender.kind === 'agent' && sender.id === memory.agentId ? 'companion'
      : ['system', 'world', 'unknown'].includes(sender.kind) ? sender.kind : 'other';
    const role = roleFor(source.sender);
    const participants = (source.topology.participants || []).map(sender => ({ id: sender.id, role: roleFor(sender), name: sender.name || sender.id }));
    const calendar = resolveEventSourceCalendarTime({
      occurredAt: event.occurredAt,
      knownAt: event.knownAt,
      sourceTimeKnown: event.sourceTimeKnown,
      sourceTimePrecision: event.sourceTimePrecision,
    }, message => eventSourceError('EVENT_SOURCE_INVALID', message));
    const rawRecordedAt = event.recordedAt === undefined || event.recordedAt === null ? '' : String(event.recordedAt).trim();
    const recordedDate = rawRecordedAt ? new Date(rawRecordedAt) : new Date();
    if (!Number.isFinite(recordedDate.getTime())) {
      throw eventSourceError('EVENT_SOURCE_INVALID', 'recordedAt must be a valid timestamp.');
    }
    const calendarMetadata = calendar.sourceTimePrecision === 'none'
      ? { sourceTimeKnown: false, sourceTimePrecision: 'none' }
      : calendar.sourceTimePrecision === 'date'
        ? { sourceTimeKnown: true, sourceTimePrecision: 'date' }
        : {};
    return { source, input: {
      protocolVersion: 2, eventId: `${encodeURIComponent(scope.owner)}:${encodeURIComponent(source.eventId)}`, spaceId: source.spaceId, eventType: source.eventType,
      occurredAt: calendar.sourceTimeKnown ? calendar.occurredAt : UNKNOWN_CALENDAR_TIME,
      knownAt: calendar.sourceTimeKnown ? calendar.knownAt : UNKNOWN_CALENDAR_TIME,
      recordedAt: recordedDate.toISOString(),
      actor: { id: source.sender.id, role, name: source.sender.name || source.sender.id }, participants,
      world: event.world || { id: source.spaceId, frame: 'unknown' }, content: event.content,
      source: { kind: 'product-event', locator: `event://${encodeURIComponent(scope.owner)}/${encodeURIComponent(source.eventId)}` },
      metadata: { ...calendarMetadata, eventSource: source,
        ...(eventWarnings.length ? { eventSourceDiagnostics: { warnings: eventWarnings } } : {}),
        host: { id: scope.owner, sessionId: memory.agentId, turnId: source.eventId, messageId: source.eventId, role },
        memoryWindow: { id: `events:${memory.agentId}:${source.spaceId}`, unitId: source.eventId } },
    } };
  });
  return memory.withRepository(repository => repository.transaction(() => {
    observeEventSourceScope(repository, scope, memory.agentId);
    const cleared = records.filter(record => !eventSourceEligible(record.source, scope));
    if (cleared.some(record => scope.version===2 ? record.source.commitSequence>scope.globalEventUpperBound
      || record.source.experienceRef?.experienceSequence>scope.experienceUpperBound : record.source.commitSequence>scope.eventUpperBound)) {
      throw eventSourceError('EVENT_SOURCE_FUTURE','Cannot consume beyond the fixed source upper bound.');
    }
    const selected = records.filter(record => eventSourceEligible(record.source, scope));
    const appended = selected.length ? appendCompanionEvents({ repository, agentId: memory.agentId,
      identity, events: selected.map(record => record.input), maximumEventCharacters: memory.defaults.ingestion.maximumEventCharacters })
      : { accepted: 0, inserted: 0, reused: 0, events: [] };
    const progress = recordEventSourceConsumption(repository, scope);
    return {
      ...appended,
      progress,
      cleared: cleared.map(record => ({ eventId: record.source.eventId, cleared: true })),
      ...(warnings.length ? { warnings } : {}),
    };
  }));
}
