'use strict';

//   1. The stderr line every start() that does NOT adopt must write, and the line every unlink of
//      `instance.json` / `admin-secret` must write, so the next "why is the record gone?" question is
//      answerable from the log alone;
//   2. The adopted-mode half of stop() -- the ONE rule that decides whether this CTM may remove the record
//      and the secret of a proxy it did not spawn.
// State-free by construction: every input is an argument. It lives here rather than in
// lib/oauth-proxy-supervisor.js because that file is at its frozen line ceiling
// (lint/file-size-freeze.json), the same reason the three modules above it were split out.

function _pidOrDash(pid) {
  return Number.isSafeInteger(pid) && pid > 0 ? String(pid) : '-';
}

function _fieldOrDash(value) {
  return value === null || value === undefined || value === '' ? '-' : String(value);
}

/**
 * Exactly one line per start() that did not adopt, naming every field a reader needs to
 * tell "no record" from "a record the ps probe could not confirm" (`ps_error` is `ETIMEDOUT` there).
 * @param {string} reason one of record_missing | record_port_mismatch | record_pid_not_proxy
 */
function logAdoptSkip(reason, { pid = null, port = null, psMs = null, psError = null } = {}) {
  const ms = Number.isFinite(psMs) ? String(psMs) : '-';
  process.stderr.write(`[oauth-proxy-supervisor] adopt skipped reason=${reason} pid=${_pidOrDash(pid)} port=${_pidOrDash(port)} ps_ms=${ms} ps_error=${_fieldOrDash(psError)}\n`);
}

/** One line per unlink EVENT -- the record and the secret together are still one event. */
function logUnlink(by, pid) {
  process.stderr.write(`[oauth-proxy-supervisor] record unlinked by=${by} pid=${_pidOrDash(pid)}\n`);
}

/** The line stop() writes when it kept the files it did not act on. */
function logStopLeftRecord(pid, error) {
  process.stderr.write(`[oauth-proxy-supervisor] stop left record: pid=${_pidOrDash(pid)} alive but ps unproven error=${_fieldOrDash(error)}\n`);
}

/**
 * What this stop may do to the files of an adopted pid. The files may go only
 * for a pid this stop really ended -- ps-proven and signalled, or already gone. A live pid ps could not
 * prove is NOT signalled and NOT unlinked: an unlink with no signal is the one way to strand a live proxy
 * with no record at all, which is what start() then has to make a second proxy over.
 */
function stopCustody({ probe, alive }) {
  const proven = !!(probe && probe.isProxy);
  return { signal: proven, keepFiles: !proven && !!alive };
}

/**
 * The adopted-mode half of stop(): ps-prove the pid, send the ONE SIGTERM this stop is allowed to send,
 * and report the custody of the record/secret that follows from it.
 * @returns {{endOwned:boolean, leftRecord:{pid:number,error:string|null}|null}} `endOwned` is true when
 *   the record and the secret may be removed; `leftRecord` is the line to write when they are kept.
 */
function stopAdopted({ pid, probeProcess, isProcessAlive }) {
  const alive = isProcessAlive(pid);
  const probe = probeProcess(pid);
  const custody = stopCustody({ probe, alive });
  let endOwned = !alive;
  if (custody.signal) {
    try {
      process.kill(pid, 'SIGTERM');
      endOwned = true;
    } catch (err) {
      // REPORT: a pid that vanished between the probe and the signal is already stopped.
      process.stderr.write(`[oauth-proxy-supervisor] stop signal failed: ${String(err && err.code || err).slice(0, 40)}\n`);
      // A pid that died between the probe and the signal left nothing to strand: its files may go.
      endOwned = !isProcessAlive(pid);
    }
  }
  return { endOwned, leftRecord: custody.keepFiles ? { pid, error: probe.error } : null };
}

module.exports = { logAdoptSkip, logUnlink, logStopLeftRecord, stopCustody, stopAdopted };
