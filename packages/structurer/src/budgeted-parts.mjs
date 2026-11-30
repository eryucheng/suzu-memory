import { runCheckpointedModelParts, splitModelRequestItems } from '@suzu-memory/core';

export function memoryBudgetError(message) {
  return Object.assign(new Error(message), { code: "MEMORY_STRUCTURE_INPUT_TOO_LARGE" });
}

export function isMemoryBudgetError(error) {
  return error?.code === "MEMORY_STRUCTURE_INPUT_TOO_LARGE";
}

export function blockedMemoryPartsError(parts, message) {
  const blocked = parts.filter(part => part.status === 'blocked');
  if (!blocked.length) return null;
  return Object.assign(new Error(message), { code: blocked[0].errorCode || 'MEMORY_STRUCTURE_INPUT_TOO_LARGE',
    diagnostics: blocked[0].providerDiagnostics || {} });
}

function partitionMemoryPart(part) {
  const historical = part.historicalIds || [];
  const field = historical.length > part.memoryIds.length ? 'historicalIds' : 'memoryIds';
  const ids = part[field];
  return splitModelRequestItems(ids).map((members, child) => {
    const { result, error, ...base } = part;
    return { ...base, id: `${part.id}.${child}`, [field]: members, status: 'pending' };
  });
}

export function runBudgetedMemoryParts({ partition = partitionMemoryPart, execute, ...options }) {
  return runCheckpointedModelParts({ ...options, partition,
    async execute(part, prepared) {
      part.result = await execute(part, prepared);
      if (part.result?.status === 'partial-failure' && !options.settlePartial) {
        options.checkpoint();
        throw Object.assign(new Error('Organization contains rejected work; it remains pending for retry.'),
          { code: 'MEMORY_STRUCTURE_PARTIAL_FAILURE' });
      }
      if (part.result?.status === 'capacity-reached') throw Object.assign(
        new Error('Organization output reached its proposal capacity; remaining work requires smaller parts.'),
        { code: 'MEMORY_STRUCTURE_OUTPUT_FULL' });
      return part.result;
    },
  });
}
