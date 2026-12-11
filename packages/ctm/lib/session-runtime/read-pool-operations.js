'use strict';

const { listRuntimeTasksFromDb } = require('../runtime-task-row-query');
const { readAuthorityReadinessFromDb } = require('./authority-evidence-store');

function runSessionRuntimeReadPoolOperation(op, db, payload = {}) {
  if (op === 'readRuntimeTasks') {
    return {
      rows: listRuntimeTasksFromDb(db, payload.sessionId, {
        includeCompletedSince: payload.includeCompletedSince,
        limit: payload.limit,
      }),
    };
  }
  if (op === 'readSessionRuntimeAuthorityReadiness') {
    return readAuthorityReadinessFromDb(db, {
      candidateBuildSha: payload.candidateBuildSha,
      candidateContracts: payload.candidateContracts,
      now: payload.now,
    });
  }
  throw new Error('unsupported SessionRuntime read-pool operation: ' + String(op || 'missing'));
}

module.exports = { runSessionRuntimeReadPoolOperation };
