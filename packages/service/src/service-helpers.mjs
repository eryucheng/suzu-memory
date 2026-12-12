import { currentEventSourceExecution } from "@suzu-memory/core";

export function clean(value) {
  return String(value ?? "").trim();
}

export function requireMaintenanceScope() {
  const execution = currentEventSourceExecution();
  if (execution?.sourceScoped && !execution.sourceScope) {
    throw Object.assign(
      new Error("Event-backed maintenance requires its fixed sourceScope."),
      { code: "EVENT_SOURCE_SCOPE_REQUIRED" },
    );
  }
}

export function maintenanceFailure(stage, error) {
  return {
    status: "failed",
    stage,
    error: {
      code: clean(error?.code) || "MAINTENANCE_FAILURE",
      name: clean(error?.name) || "Error",
      message: clean(error?.message) || "Unknown maintenance failure.",
    },
  };
}

export function validDate(value, label) {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error(`${label} must be a valid date.`);
    return value;
  }
  if (!clean(value)) return new Date();
  const result = new Date(value);
  if (!Number.isFinite(result.getTime())) throw new Error(`${label} must be a valid date.`);
  return result;
}
