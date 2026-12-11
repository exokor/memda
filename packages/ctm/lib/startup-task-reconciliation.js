'use strict';

// Pure decision
// logic behind the startup_tasks reconciliation sweep.
//
// Why this exists: a live incident showed a session can lose its durable startup_tasks
// row (a domain-routing bug in this case; a transient write that exhausted its retries, or
// manual DB surgery in general) while staying alive in memory for the rest of that process's
// lifetime — restore's sole input is listStartupTasks(), so the tab silently doesn't come back
// on the NEXT restart. Design principle: "a session that exists must be restorable."
//
// This module decides WHICH live sessions need their startup_tasks row recreated. It does not
// touch the database or the PTY layer itself — server.js's reconcileMissingStartupTasks() is a
// thin wrapper: call planStartupTaskReconciliation() here to decide, then perform the actual
// dbModule.addStartupTask() + diagnostic + log for each entry in `toRecreate`. Keeping the
// decision pure (no DB, no timers, no console) is what makes it unit-testable without a live
// server, a real sqlite file, or a spawned PTY — see tests/startup-task-reconciliation.test.js.

/**
 * @param {Iterable<[string, object]>} sessionEntries - entries() of the live sessions Map
 *   (or anything shaped like it — id -> session-like object with at least `ptyProcess`,
 *   `title`/`label`, `cmd`, `args`, `cwd`, `model_id`).
 * @param {Object} deps
 * @param {(id: string) => boolean} deps.hasStartupTask - true if a startup_tasks row already
 *   exists for this session id. Callers should treat a LOOKUP FAILURE (e.g. a transient DB
 *   error) as `true` (has a row) rather than `false` — a failed check must never manufacture
 *   spurious recreate attempts; the NEXT sweep tick will simply check again.
 * @param {(session: object) => boolean} deps.isClosing - true if this session is intentionally
 *   tearing down right now (never recreate a row for one of these — it would race the close
 *   flow's own removeStartupTask and could leave a fresh row for a session that no longer
 *   exists a moment later).
 * @returns {{toRecreate: Array<{id:string,label:string,cmd:string,args:string[],cwd:string,modelId:*}>,
 *   skippedClosing: number, skippedNoPty: number, alreadyHasRow: number, checked: number}}
 */
function planStartupTaskReconciliation(sessionEntries, { hasStartupTask, isClosing }) {
  const toRecreate = [];
  let skippedClosing = 0;
  let skippedNoPty = 0;
  let alreadyHasRow = 0;
  for (const [id, session] of sessionEntries) {
    // Only a session with a live PTY needs a startup_tasks row at all — a placeholder /
    // deferred-restore entry that hasn't spawned yet is handled by the restore path itself.
    if (!session || !session.ptyProcess) { skippedNoPty += 1; continue; }
    if (isClosing(session)) { skippedClosing += 1; continue; }
    if (hasStartupTask(id)) { alreadyHasRow += 1; continue; }
    toRecreate.push({
      id,
      label: session.title || session.label || '',
      cmd: session.cmd || '',
      args: Array.isArray(session.args) ? session.args : [],
      cwd: session.cwd || '',
      modelId: session.model_id || null,
    });
  }
  return {
    toRecreate,
    skippedClosing,
    skippedNoPty,
    alreadyHasRow,
    checked: toRecreate.length + alreadyHasRow,
  };
}

module.exports = { planStartupTaskReconciliation };
