'use strict';

const { ensureExecutionGrantSecret } = require('./execution-grant-secret');

function runtimeWorkerEnv(env = process.env) {
  const workerEnv = {
    ...env,
    MEMDA_EXEC_GRANT_SECRET: ensureExecutionGrantSecret(process.env),
    MEMDA_PROCESS_ROLE: 'memda-runtime-worker',
    MEMDA_BRAIN_OPEN: 'readonly', // Runtime workers route writes through lib/parent-brain-owner-client.js
  };
  // Runtime workers own Memda work and must not inherit CTM's embedded-DB role.
  delete workerEnv.CTM_PROCESS_ROLE;
  return workerEnv;
}

module.exports = { runtimeWorkerEnv };
