export function sqliteTransactionActive(database) {
  const active = database.isTransaction;
  if (typeof active === 'boolean') return active;

  // Older Node versions and adapters lack isTransaction. A deferred BEGIN
  // neither reads data nor takes a write lock; only undo our own empty probe.
  try {
    database.exec('BEGIN');
  } catch (error) {
    if (error?.code === 'ERR_SQLITE_ERROR' && (error.errcode === undefined || error.errcode === 1)
      && error.message === 'cannot start a transaction within a transaction') return true;
    throw error;
  }
  database.exec('ROLLBACK');
  return false;
}

export function rollbackSqliteBoundary(database, savepoint) {
  if (!sqliteTransactionActive(database)) return false;
  if (savepoint) {
    database.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    database.exec(`RELEASE SAVEPOINT ${savepoint}`);
  } else {
    database.exec('ROLLBACK');
  }
  return true;
}

export function attachRollbackError(error, rollbackError) {
  try {
    if (!Object.hasOwn(error, 'rollbackError')) Object.defineProperty(error, 'rollbackError', {
      value: rollbackError,
    });
  } catch {
    // The original thrown value may not accept diagnostics.
  }
}
