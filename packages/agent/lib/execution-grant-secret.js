'use strict';

const crypto = require('node:crypto');

let portableRollbackWarned = false;

function warnIfPortableGrantsDisabled(env = process.env, logger = console) {
  if (env.MEMDA_EXEC_GRANT_PORTABLE !== '0' || portableRollbackWarned) return false;
  portableRollbackWarned = true;
  logger.warn('[memda-permission] MEMDA_EXEC_GRANT_PORTABLE=0 is rollback-only and will invalidate approvals after the worker hop');
  return true;
}

function ensureExecutionGrantSecret(env = process.env) {
  warnIfPortableGrantsDisabled(env);
  if (!env.MEMDA_EXEC_GRANT_SECRET) {
    env.MEMDA_EXEC_GRANT_SECRET = crypto.randomBytes(32).toString('hex');
  }
  return env.MEMDA_EXEC_GRANT_SECRET;
}

module.exports = { ensureExecutionGrantSecret, warnIfPortableGrantsDisabled };
