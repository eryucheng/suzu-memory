export function analysisCountLimit(value = Infinity, name = 'maximumAnalyses') {
  if (value !== Infinity && (!Number.isSafeInteger(value) || value < 0)) {
    throw new Error(`${name} must be a non-negative safe integer or Infinity.`);
  }
  return value;
}

// The preference counter returns at most one result per candidate memory.
export function analysisSchemaForCount(schema, count, comparisonCount = count) {
  analysisCountLimit(count);
  analysisCountLimit(comparisonCount);
  if (!Number.isFinite(count) || !Number.isFinite(comparisonCount) || comparisonCount < count) {
    throw new Error("An analysis request requires finite input counts including all comparison memories.");
  }
  return { ...schema, properties: { ...schema.properties,
    analyses: { ...schema.properties.analyses, maxItems: count },
  } };
}
