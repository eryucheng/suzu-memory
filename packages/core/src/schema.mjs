import { MIGRATIONS_V01_29 } from './schema-migrations-v01-29.mjs';
import { MIGRATIONS_V30_48 } from './schema-migrations-v30-48.mjs';
import { MIGRATIONS_V49_74 } from './schema-migrations-v49-74.mjs';

export const SCHEMA_VERSION = 74;

export const MIGRATIONS = Object.freeze([
  ...MIGRATIONS_V01_29,
  ...MIGRATIONS_V30_48,
  ...MIGRATIONS_V49_74,
]);
