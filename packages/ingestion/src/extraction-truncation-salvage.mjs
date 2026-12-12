import { assertEventSourceExecutionCurrent, resolveModelOutput, truncatedModelReceipt } from '@suzu-memory/core';
import { requestExtractionOutput } from './extraction-repair.mjs';

export async function requestInitialExtractionWithSalvage({ generator, generationRequest, canSplitBatch, built }) {
  let generation;
  let decodeError;
  let truncatedError = null;
  try {
    ({ generation, decodeError } = await requestExtractionOutput(generator, generationRequest));
  } catch (error) {
    assertEventSourceExecutionCurrent();
    if (!built.personModel.isCurrent()) {
      throw Object.assign(new Error('Person evidence changed during extraction.'), { code: 'EVENT_SOURCE_MATERIAL_INELIGIBLE' });
    }
    if (!canSplitBatch && error?.code === 'MAX_TOKENS') {
      const partialReceipt = truncatedModelReceipt(generationRequest, error);
      if (partialReceipt) {
        truncatedError = error;
        generation = { ...partialReceipt, output: resolveModelOutput(generationRequest, partialReceipt) };
      } else if (typeof error.rawOutput === 'string' && error.rawOutput.trim()) {
        truncatedError = error;
        decodeError = error;
        generation = {
          ...(error.model ? { model: error.model, requestId: error.requestId }
            : error.requestId !== undefined ? { requestId: error.requestId } : {}),
          usage: error.usage,
          durationMs: error.durationMs,
          ...(error.costAmount !== undefined && { costAmount: error.costAmount }),
          ...(error.costCurrency !== undefined && { costCurrency: error.costCurrency }),
          ...(error.diagnostics !== undefined && { diagnostics: error.diagnostics }),
          output: error.rawOutput,
          metadata: { ...error.metadata, outputTruncated: true },
        };
      } else {
        throw error;
      }
    } else {
      throw error;
    }
  }
  assertEventSourceExecutionCurrent();
  if (!built.personModel.isCurrent()) {
    throw Object.assign(new Error('Person evidence changed during extraction.'), { code: 'EVENT_SOURCE_MATERIAL_INELIGIBLE' });
  }
  if (generation.metadata?.outputTruncated) {
    const truncation = truncatedError || Object.assign(new Error('Long-term extraction output was truncated at the output token limit.'), {
      ...generation,
      code: 'MAX_TOKENS',
      outputTruncated: true,
      diagnostics: generation.diagnostics || { kind: 'output-limit', outputTruncated: true },
    });
    if (canSplitBatch) throw truncation;
    truncatedError = truncation;
  }
  return { generation, decodeError, truncatedError };
}
