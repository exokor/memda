'use strict';
// How run_shell turns a user-authored command string into argv, and how it stops a
// foreground process tree. Split out of tools/local-tools.js (a frozen file); behaviour unchanged.
const { userCommandInvocation } = require('@memda/shared/platform/shell');
const { killTree } = require('@memda/shared/platform/process-tree');
const { isWindows } = require('@memda/shared/platform/secure-fs');

// What actually runs a user-authored command string. POSIX keeps today's
// `/bin/bash -c` byte-for-byte; win32 takes the seam's PowerShell invocation. The result is
// spawned directly (kind 'file' below) — no `shell` option, so node never re-parses the string.
function shellCommandInvocation(command, platform = process.platform) {
  if (isWindows(platform)) return userCommandInvocation(command, { platform });
  return { file: '/bin/bash', args: ['-c', command], dialect: 'sh' };
}

// One stop for both platforms, through the seam — POSIX signals the negative pgid
// (the child is a detached group leader, see execWithForceKill) with a pid fallback; win32 runs
// `taskkill.exe /PID <pid> /T /F`. Never throws; a stop that cannot be delivered is not fatal.
function terminateForegroundProcessTree(child, signal = 'SIGTERM', { platform = process.platform, run } = {}) {
  if (!child?.pid) return false;
  killTree(child.pid, { signal, platform, run });
  return true;
}

module.exports = { shellCommandInvocation, terminateForegroundProcessTree };
