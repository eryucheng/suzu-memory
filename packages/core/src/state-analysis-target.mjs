import { personRoleCode } from './person-facts.mjs';
import { ENTITY_KINDS } from './entity-identity.mjs';
const SIMPLE_TARGET_FAMILIES = new Set([
  "preference",
  "habit",
  "disposition",
  "value",
  "goal",
  "capability",
  "self_concept",
  "condition",
]);
const OPTIONAL_TARGET_FAMILIES = new Set(["belief"]);
export const STATE_IDENTITY_FIELDS = Object.freeze([
  "name", "alias", "birth_date", "birth_year", "age", "gender", "pronouns",
  "occupation", "employer", "education", "residence", "hometown", "nationality",
  "relationship_status", "biography", "other",
]);
const IDENTITY_FIELDS = new Set(STATE_IDENTITY_FIELDS);
export const RELATIONSHIP_DIMENSIONS = Object.freeze([
  "role", "naming", "trust", "boundary", "permission", "expectation",
  "closeness", "agreement", "support", "other",
]);
export const STATE_IDENTITY_FIELD_CARDINALITIES = Object.freeze(["single", "multi_item", "sequence"]);
export const STATE_TARGET_OBJECT_ROLES = Object.freeze(["user", "agent", "other", "world"]);
const OBJECT_ROLES = new Set(STATE_TARGET_OBJECT_ROLES);
const PERSONAL_ROLES = new Set(["user", "agent", "other"]);

function clean(value) {
  return String(value ?? "").trim();
}

function sourceObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function exactKeys(value, expected) {
  const keys = Object.keys(value).sort();
  const allowed = [...expected].sort();
  return keys.length === allowed.length && keys.every((key, index) => key === allowed[index]);
}

function entityFields(source, prefix) {
  const id = source[`${prefix}EntityId`], kind = source[`${prefix}Kind`];
  if (id === undefined && kind === undefined) return {};
  if (!clean(id) || !ENTITY_KINDS.includes(kind)) throw new Error('State target entity identity is incomplete.');
  return { [`${prefix}EntityId`]: clean(id), [`${prefix}Kind`]: kind };
}

function entityKeys(source, prefix) {
  return [`${prefix}EntityId`, `${prefix}Kind`].filter(key => Object.hasOwn(source, key));
}

function invalid(stateFamily) {
  throw new Error(`State analysis targetSpec is invalid for ${stateFamily || "(empty)"}.`);
}

export function normalizeStateAnalysisTargetSpec(stateFamily, value, { allowEmpty = true } = {}) {
  const family = clean(stateFamily);
  if (value !== undefined && value !== null
    && (typeof value !== "object" || Array.isArray(value))) {
    return invalid(family);
  }
  const source = sourceObject(value);
  if (Object.keys(source).length === 0) {
    if (allowEmpty || SIMPLE_TARGET_FAMILIES.has(family) || OPTIONAL_TARGET_FAMILIES.has(family)) return {};
    return invalid(family);
  }
  if (SIMPLE_TARGET_FAMILIES.has(family)) return invalid(family);
  if (family === "identity") {
    if (!exactKeys(source, ["identityField", "fieldCardinality"])) return invalid(family);
    const identityField = clean(source.identityField);
    const fieldCardinality = clean(source.fieldCardinality);
    if (!IDENTITY_FIELDS.has(identityField) || !STATE_IDENTITY_FIELD_CARDINALITIES.includes(fieldCardinality)) {
      return invalid(family);
    }
    if (identityField === "relationship_status" && fieldCardinality !== "single") return invalid(family);
    return { identityField, fieldCardinality };
  }
  if (family === "belief") {
    if (!exactKeys(source, ["objectRole", "objectKey", "objectLabel", ...entityKeys(source, "object")])) return invalid(family);
    const objectRole = clean(source.objectRole);
    const objectKey = clean(source.objectKey);
    const objectLabel = clean(source.objectLabel);
    if (!OBJECT_ROLES.has(objectRole) || !objectLabel || (objectRole !== "world" && !objectKey)) {
      return invalid(family);
    }
    if (objectRole === "world" && objectKey) return invalid(family);
    return { objectRole, objectKey, objectLabel, ...entityFields(source, "object") };
  }
  if (family === "relationship") {
    if (!exactKeys(source, [
      "counterpartRole", "counterpartKey", "counterpartLabel", "direction", ...entityKeys(source, "counterpart"),
      ...(Object.hasOwn(source, "relationshipDimension") ? ["relationshipDimension"] : []),
      ...(Object.hasOwn(source, "roleCode") ? ["roleCode"] : []),
    ])) return invalid(family);
    const counterpartRole = clean(source.counterpartRole);
    const counterpartKey = clean(source.counterpartKey);
    const counterpartLabel = clean(source.counterpartLabel);
    const direction = clean(source.direction);
    if (!PERSONAL_ROLES.has(counterpartRole) || !counterpartKey || !counterpartLabel
      || direction !== "holder_to_counterpart") return invalid(family);
    const relationshipDimension = clean(source.relationshipDimension);
    if (Object.hasOwn(source, "relationshipDimension") && !RELATIONSHIP_DIMENSIONS.includes(relationshipDimension)) return invalid(family);
    const roleCode = Object.hasOwn(source, 'roleCode') ? personRoleCode(source.roleCode) : '';
    if (Object.hasOwn(source, 'roleCode') && (!roleCode || relationshipDimension !== 'role')) return invalid(family);
    return { counterpartRole, counterpartKey, counterpartLabel, direction, ...entityFields(source, "counterpart"),
      ...(relationshipDimension ? { relationshipDimension } : {}), ...(roleCode && { roleCode }) };
  }
  if (family === "affective_association") {
    if (!exactKeys(source, ["triggerRole", "triggerKey", "triggerLabel", ...entityKeys(source, "trigger")])) return invalid(family);
    const triggerRole = clean(source.triggerRole);
    const triggerKey = clean(source.triggerKey);
    const triggerLabel = clean(source.triggerLabel);
    if (!OBJECT_ROLES.has(triggerRole) || !triggerLabel
      || (triggerRole === "world" ? triggerKey : !triggerKey)) return invalid(family);
    return { triggerRole, triggerKey, triggerLabel, ...entityFields(source, "trigger") };
  }
  return invalid(family);
}

export function isStateAnalysisTargetComplete(stateFamily, value) {
  const family = clean(stateFamily);
  if (SIMPLE_TARGET_FAMILIES.has(family)) return true;
  if (OPTIONAL_TARGET_FAMILIES.has(family)) {
    try {
      normalizeStateAnalysisTargetSpec(family, value, { allowEmpty: true });
      return true;
    } catch {
      return false;
    }
  }
  try {
    return Object.keys(normalizeStateAnalysisTargetSpec(family, value, { allowEmpty: false })).length > 0;
  } catch {
    return false;
  }
}
