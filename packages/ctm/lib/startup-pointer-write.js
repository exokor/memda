'use strict';
// The
// startup pointer is written ONLY through db.updateStartupTaskAgentSession, whose
// `resumesCandidateFork` guard (lib/lead-model-transition-store.js) keeps the
// source pointer while a lead-model transition is still active. session-integrity.js used to
// re-point it with a raw `UPDATE startup_tasks SET args …` that bypassed the guard: the 30-min pass
// picks the newest transcript row — exactly the uncommitted fork of a half-switched Codex session.
//
// Callers hand this the raw better-sqlite3 core handle (workers/db-owner-worker.js
// 'recoverSessionIntegrity' → db.getDomainDb('core')) or the db module; either way the write goes
// through the module's guarded writer against the same core table. The writer returns nothing, so
// `args` is compared before/after to keep the fixed/skipped accounting a raw UPDATE's `.changes` gave.

function readStartupPointerArgs(handle, sessionId) {
  try {
    return handle.prepare('SELECT args FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId)?.args;
  } catch {
    /* expected: no startup_tasks/args column in a partial fixture schema — the write below reports the real failure */
    return undefined;
  }
}

// Lazy require: db.js is loaded by the owner process already; nothing in its graph requires this file.
function startupPointerWriter(handle) {
  if (handle && typeof handle.updateStartupTaskAgentSession === 'function') {
    return handle.updateStartupTaskAgentSession.bind(handle);
  }
  const dbModule = require('../db.js');
  if (typeof dbModule.updateStartupTaskAgentSession !== 'function') {
    throw new Error('db.updateStartupTaskAgentSession is unavailable; refusing a raw startup_tasks pointer write');
  }
  return dbModule.updateStartupTaskAgentSession;
}

// The `agent_project_dir`/`claude_project_dir` value currently on the row — the guarded writer
// rewrites BOTH columns from one argument, so a caller that only means to move `args` hands back
// what is already stored instead of clearing the dirs.
function readStartupTaskProjectDir(handle, sessionId) {
  for (const column of ['agent_project_dir', 'claude_project_dir']) {
    try {
      return handle.prepare(`SELECT ${column} AS dir FROM startup_tasks WHERE ctm_session_id = ?`).get(sessionId)?.dir || '';
    } catch {
      /* expected: column absent on this schema — try the sibling column */
    }
  }
  return '';
}

// Move the startup pointer through the guarded writer; returns 1 when the row changed, else 0.
function writeStartupPointerGuarded(handle, sessionId, resumeArgs, projectDir) {
  const write = startupPointerWriter(handle);
  const before = readStartupPointerArgs(handle, sessionId);
  write(sessionId, Array.isArray(resumeArgs) ? resumeArgs[1] : '', projectDir, resumeArgs);
  return readStartupPointerArgs(handle, sessionId) === before ? 0 : 1;
}

module.exports = { writeStartupPointerGuarded, readStartupTaskProjectDir };
