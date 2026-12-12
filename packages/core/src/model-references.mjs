function mapReferences(value, fields, map, key = '') {
  if (Array.isArray(value)) return value.map(item => mapReferences(item, fields, map, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .map(([name, item]) => [name, mapReferences(item, fields, map, name)]));
  return typeof value === 'string' && value && fields.has(key) ? map(value) : value;
}

const decodedReceipts = new WeakMap();
const decodedModelOutput = Symbol.for('@suzu-memory/decoded-model-output');

export function resolveModelOutput(request, receipt) {
  const decode = request?.decodeOutput;
  if (!receipt || !decode) return receipt?.output;
  if (receipt[decodedModelOutput] === decode) return receipt.output;
  if (!decodedReceipts.has(receipt)) decodedReceipts.set(receipt, new Map());
  const outputs = decodedReceipts.get(receipt);
  if (!outputs.has(decode)) outputs.set(decode, decode(receipt.output, receipt.metadata?.responseFormat));
  return outputs.get(decode);
}

export function markDecodedModelOutput(request, receipt) {
  Object.defineProperty(receipt, decodedModelOutput, { value: request.decodeOutput });
  return receipt;
}

export function truncatedModelReceipt(request, error, { allowEmpty = false } = {}) {
  if (error?.code !== 'MAX_TOKENS') return null;
  const output = error.partialOutput && typeof error.partialOutput === 'object' && !Array.isArray(error.partialOutput)
    ? error.partialOutput : null;
  if (!output && !allowEmpty) return null;
  const receipt = {
    ...(error.model ? { model: error.model, requestId: error.requestId }
      : error.requestId !== undefined ? { requestId: error.requestId } : {}),
    usage: error.usage,
    durationMs: error.durationMs,
    ...(error.costAmount !== undefined && { costAmount: error.costAmount }),
    ...(error.costCurrency !== undefined && { costCurrency: error.costCurrency }),
    ...(error.diagnostics !== undefined && { diagnostics: error.diagnostics }),
    ...(error.message ? { message: error.message } : {}),
    output,
    metadata: { ...error.metadata, outputTruncated: true },
  };
  if (output && request?.decodeOutput && error[decodedModelOutput] === request.decodeOutput) {
    markDecodedModelOutput(request, receipt);
  }
  return receipt;
}

/** Model requests can use local references while callers keep canonical IDs. */
export function withModelReferences(request, { material, fields, ids, referencePrefix = () => 'r', renderInput = JSON.stringify }) {
  const literals = new Set(), visibleIds = new Set(ids);
  const collect = (value, key = '') => {
    if (typeof value === 'string') {
      literals.add(value);
      if (!ids && value && fields.has(key)) visibleIds.add(value);
    } else if (Array.isArray(value)) {
      value.forEach(item => collect(item, key));
    } else if (value && typeof value === 'object') {
      for (const [name, item] of Object.entries(value)) collect(item, name);
    }
  };
  collect(material);
  const references = new Map(), originals = new Map();
  const sequences = new Map();
  for (const id of visibleIds) {
    if (!id) continue;
    const prefix = referencePrefix(id);
    let sequence = sequences.get(prefix) || 0;
    let reference;
    do { reference = prefix + ++sequence; } while (literals.has(reference));
    sequences.set(prefix, sequence);
    references.set(id, reference);
    originals.set(reference, id);
  }
  const encoded = mapReferences(material, fields, id => references.get(id) || id);
  return { ...request, modelInput: renderInput(encoded), encodeReferences: value => mapReferences(value, fields, id => references.get(id) || id),
    decodeOutput: output => {
    // Let the owning task reject unknown IDs without losing valid siblings.
    const decoded = mapReferences(output, fields, id => originals.get(id) || id);
    return request.decodeModelOutput ? request.decodeModelOutput(decoded) : decoded;
  } };
}

const memoryDefaultFields = ['reality', 'worldId', 'worldFrame', 'temporalState', 'layer', 'subjectRole', 'subjectKey', 'evidenceMode'];

export function compactModelMemoryDefaults(memories, { baseline, preferredDefaults } = {}) {
  const sample = Array.isArray(baseline) && baseline.length >= 2 ? baseline : memories;
  const defaults = {};
  for (const field of memoryDefaultFields) {
    if (!memories.every(memory => Object.hasOwn(memory, field))) continue;
    const frequencies = new Map();
    for (const memory of sample) {
      const value = memory[field];
      frequencies.set(value, (frequencies.get(value) || 0) + 1);
    }
    if (preferredDefaults && Object.hasOwn(preferredDefaults, field)
      && (frequencies.get(preferredDefaults[field]) || 0) >= 2) {
      defaults[field] = preferredDefaults[field];
      continue;
    }
    let highest = 1;
    for (const [value, count] of frequencies) {
      if (count <= highest) continue;
      defaults[field] = value;
      highest = count;
    }
  }
  if (!Object.keys(defaults).length) return { memories };
  return { memoryDefaults: defaults, memories: memories.map(memory => Object.fromEntries(Object.entries(memory)
    .filter(([key, value]) => !Object.hasOwn(defaults, key) || defaults[key] !== value))) };
}

const defaultConversationSourceKinds = new Set(['conversation_turn', 'input-event:conversation.turn']);

export function compactModelSourceRecord({ recordedAt, occurredAt, knownAt, sourceKind, ...source }) {
  return {
    ...source,
    ...(occurredAt !== undefined && occurredAt !== null && { occurredAt }),
    ...(knownAt !== undefined && knownAt !== null && knownAt !== occurredAt && { knownAt }),
    ...(sourceKind !== undefined && !defaultConversationSourceKinds.has(sourceKind) && { sourceKind }),
  };
}
