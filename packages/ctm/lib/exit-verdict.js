'use strict';

// THE one
// abnormal-exit verdict. Four sites used to classify an exit with two different rules, so a Codex
// lead killed by SIGHUP (`{exitCode: 0, signal: 1}`) was never auto-restarted while the hub showed
// "This session exited with an error".
//
// It lives in its own module because lib/resume-admission.js sits exactly on its line ratchet
// (lint/file-size-baseline.json: 967) and may not grow; lib/resume-admission.js re-exports this
// name, so the policy surface the rest of the app reads is unchanged.
//
//   - node-pty reports a signal death as `{exitCode: 0, signal: N}` (e.g.
//     codex under SIGHUP -> {"exitCode":0,"signal":1}).
//   - A shell that traps SIGHUP exits 129 with signal 0.
//   - child_process (and node-pty PR #988) may report a null code with a signal NAME.
//   - An unknown exit (a handed-off PTY: `exitSource === 'eof'`, null code) is NOT abnormal:
//     absence of evidence is never a crash verdict.
//
// There is deliberately no clean-signal list: a user/CTM-requested stop is decided by
// `_intentionalKill` BEFORE this predicate is consulted, and the SIGHUP in the incident above came
// from CTM's own host revive, not from the user.
function isAbnormalExit({ exitCode = null, signal = null } = {}) {
  const code = exitCode == null ? NaN : Number(exitCode);
  const signalled = signal != null && signal !== 0 && signal !== '';
  return (Number.isFinite(code) && code !== 0) || signalled;
}

module.exports = { isAbnormalExit };
