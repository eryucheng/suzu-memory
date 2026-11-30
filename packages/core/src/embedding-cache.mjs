const entries = new Map();
const MAX_BYTES = 256 * 1024 * 1024;
let bytes = 0;

export function readRetrievalCacheStamp(database, revisionKey = 'retrieval-revision') {
  return database.prepare(`SELECT identity.value AS identity, revision.value AS revision FROM memory_meta identity
    LEFT JOIN memory_meta revision ON revision.key = ? WHERE identity.key = 'retrieval-database-id'`).get(revisionKey);
}

export function decodeEmbeddingVector(blob) {
  return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
}

/** Cache canonical rows only. With copy: false, treat rows and their vectors as read-only. */
export function cachedEmbeddingRows(database, key, read, { maximumBytes = MAX_BYTES, copy = true } = {}) {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0 || maximumBytes > 1024 * 1024 * 1024) {
    throw new RangeError('embeddingCacheMaxBytes must be an integer between 0 and 1073741824.');
  }
  // A caller may reduce the budget after this thread has already cached data.
  while (entries.size && bytes > maximumBytes) {
    const oldest = entries.keys().next().value;
    bytes -= entries.get(oldest).bytes; entries.delete(oldest);
  }
  const stamp = readRetrievalCacheStamp(database);
  if (!stamp?.revision || maximumBytes === 0) return read();
  const identity = `${stamp.identity}:${key}`;
  const { revision } = stamp;
  let entry = entries.get(identity);
  if (!entry || entry.revision !== revision) {
    if (entry) { bytes -= entry.bytes; entries.delete(identity); }
    const rows = read(entry?.rows);
    const current = readRetrievalCacheStamp(database);
    // A writer may commit between the stamp and the load on an unpinned connection.
    if (current?.identity !== stamp.identity || current.revision !== revision) return read();
    const size = rows.reduce((sum, row) => sum + row.vector.byteLength + 512, 0);
    if (size > maximumBytes) return rows;
    while (entries.size && (bytes + size > maximumBytes || entries.size >= 16)) {
      const oldest = entries.keys().next().value;
      bytes -= entries.get(oldest).bytes; entries.delete(oldest);
    }
    rows.forEach(Object.freeze);
    entry = { revision, rows: Object.freeze(rows), bytes: size };
    entries.set(identity, entry); bytes += size;
  } else { entries.delete(identity); entries.set(identity, entry); }
  // Preserve the repository API's independent result values.
  return copy ? entry.rows.map(row => ({ ...row, vector: row.vector.slice() })) : entry.rows;
}
