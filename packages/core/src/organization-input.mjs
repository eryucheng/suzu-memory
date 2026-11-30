import { createHash } from 'node:crypto';
import { OrganizationInputChangedError } from './organization-error.mjs';
import { readMemoryInput } from './memory-input.mjs';

export function readOrganizationInput(repository, agentId, memoryIds, options) {
  return readMemoryInput(repository, agentId, memoryIds, { ...options, includeStateConfirmations: false });
}

// Reopen organization work when an event link is invalidated while keeping
// the evidence version for unrelated, already applied results.
export function readOrganizationWorkInput(repository, agentId, memoryIds, options) {
  return { ...readOrganizationInput(repository, agentId, memoryIds, { ...options, includeEventContinuityRevision: true }),
    includesEventContinuityRevision: true };
}

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uniqueIds = ids => [...new Set(ids.map(id => String(id || '').trim()).filter(Boolean))].sort();

function snapshot(memories, source) {
  return { version: source?.version ?? 2, memories, hash: hash(memories),
    ...(source?.includesEventContinuityRevision ? { includesEventContinuityRevision: true } : {}) };
}

export function selectOrganizationInput(input, memoryIds) {
  const selected = new Set(uniqueIds(memoryIds));
  const memories = input?.memories.filter(memory => selected.has(memory.id)) || [];
  if (memories.length !== selected.size) throw new OrganizationInputChangedError('Organization dependencies are absent from the captured input.');
  return snapshot(memories, input);
}

export function organizationInputIsCurrent(repository, agentId, input) {
  const read = input?.includesEventContinuityRevision ? readOrganizationWorkInput : readOrganizationInput;
  return Boolean([1, 2].includes(input?.version) && Array.isArray(input.memories)
    && input.memories.every(memory => memory.fingerprint)
    && (input.version !== 1 || input.memories.every(({ id }) => !repository.getMemory(id)?.metadata?.personTextRevision))
    && read(repository, agentId, input.memories.map(memory => memory.id), { version: input.version }).hash === input.hash);
}

/** A legacy checkpoint can prove that only additional links changed. Keep
 * current memory and source contents, then exclude links created afterwards. */
export function organizationInputMatchesEarlierLinks(repository, agentId, input, capturedAt) {
  if (!input || !capturedAt) return false;
  const asOf = Object.create(repository);
  asOf.listMemorySources = id => repository.listMemorySources(id)
    .filter(source => source.evidence_created_at && source.evidence_created_at <= capturedAt);
  asOf.listMemoryEntities = id => repository.listMemoryEntities(id).filter(entity => entity.linked_at <= capturedAt);
  return organizationInputIsCurrent(asOf, agentId, input);
}

export function assertOrganizationInputCurrent(repository, agentId, input) {
  if (!organizationInputIsCurrent(repository, agentId, input)) throw new OrganizationInputChangedError(
    input ? undefined : 'Organization input has no recorded version; regenerate before accepting its result.');
}
