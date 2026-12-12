export const MEMORY_DISPUTE_PROVENANCE = 'memory-dispute-v1';

export function isCurrentDisputeAnchor(memory) {
  return memory?.status === 'disputed' && memory.metadata?.memoryDisputeBase === true && !memory.valid_to;
}

export function isCurrentStateVersion(memory) {
  return memory?.status === 'active' || isCurrentDisputeAnchor(memory);
}

export function currentDisputeAnchorSql(table = '') {
  const column = name => table ? `${table}.${name}` : name;
  return `(${column('status')} = 'disputed' AND ${column('valid_to')} IS NULL
    AND json_extract(${column('metadata_json')}, '$.memoryDisputeBase') = 1)`;
}
