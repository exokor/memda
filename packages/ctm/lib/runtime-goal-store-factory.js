'use strict';
function createServerRuntimeGoalStore({ dbModule, pgPool = null, env = process.env, createPgPool = null, inputKeyring = null } = {}) {
  let ownsPool = false;
  if (!pgPool && String(env.CTM_DB_BACKEND || '').trim().toLowerCase() === 'postgres') {
    const url = String(env.CTM_DB_PG_URL || env.STORAGE_PG_URL || '').trim();
    if (!url) throw new Error('CTM_DB_BACKEND=postgres requires CTM_DB_PG_URL');
    const makePool = createPgPool || require('@memda/shared/storage/pg-backend').createPgPool;
    pgPool = makePool(url, { applicationName: 'ctm-runtime-goals' });
    ownsPool = true;
  }
  if (pgPool) {
    const { PostgresRuntimeGoalStore } = require('./runtime-goal-store-postgres');
    return new PostgresRuntimeGoalStore(pgPool, { ownsPool, inputKeyring });
  }
  if (!dbModule || typeof dbModule.dbFor !== 'function') throw new TypeError('flip-aware dbModule.dbFor is required');
  const { RuntimeGoalStore } = require('./runtime-goal-store');
  return new RuntimeGoalStore(dbModule.dbFor('ctm_runtime_goals'), { inputKeyring });
}
module.exports = { createServerRuntimeGoalStore };
