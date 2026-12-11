'use strict';
const S = require('../state');
const perrno = require('../parts/02-errno');
const observeSidecar = require('../parts/03-observe-sidecar');
const POLL_MS = 100;
const DB_FILE_NAME = 'client-config.sqlite';



// The ONE client-config owner: a dedicated cooperative
// SQLite mutex, the canonical HOME/lock context every config/discovery/
// snapshot/gateway collaborator shares, reserved-mutex-path admission, and the
// narrow physical-target config capture/replacement used by every real mutator.
//
// WHAT CHANGED FROM THE PREVIOUS LOCK (the old implementation is gone):
//   * an age-only reaper + fail-open `fn()` after 10s is replaced by a
//     FAIL-CLOSED bounded-admission SQLite hold: `fn` runs ONLY while the
//     write transaction is held, and a timeout runs NO callback;
//   * the lock owner no longer runs a callback unlocked, and never reaps,
//     unlinks, renames or fail-opens;
//   * the previous fixed `client-config.lock` leaf is now a REFUSAL marker:
//     its presence refuses without reading, reaping or unlinking it, because an
//     old writer process cannot coordinate with the SQLite mutex;
//   * an alias/symlink config target is resolved ONCE to its physical target
//     and written there, instead of the rename clobbering the alias.
//
// PURITY: requiring this module performs no filesystem/native/parser work. The
// native database module is loaded lazily, on an actual lock call, from
// `require('node:sqlite')` (selected core runtime)
// — never at import time, so the installer's template forwarder can
// require an owner that reaches this file before any installed dependency
// exists.
//
// SQLITE RULES THIS FILE DEPENDS ON (all established by the runtime probes):
//   * one builtin connection per call, `{timeout:0, allowExtension:false}`;
//   * `BEGIN IMMEDIATE` for write ownership without any application table;
//   * BUSY is `code === 'ERR_SQLITE_ERROR'` with a signed-int32 `errcode` whose
//     low byte is 5 (NOT LOCKED6/IOERR10/NOTADB26, never a message match);
//   * no `statement.close()` — Node 24.22 added it and Node 25.2.1 dropped it,
//     so the owned connection finalizes its tracked statements on close;
//   * no independent JS FD is ever opened on the mutex database inode: closing
//     such an FD can cancel this process's POSIX locks (SQLite's own
//     coordination only covers its own connections). Metadata (lstat) only.






{ const __split_t = require('../../mcp-client-config'); S.ClientConfigError = __split_t.ClientConfigError; S.isClientConfigError = __split_t.isClientConfigError; }
{ const __split_t = require('@memda/shared/owner-write-safety'); S.isWritableOnlyByOwner = __split_t.isWritableOnlyByOwner; }

 // admission cadence, never a performance budget
 // admission deadline only


S.SIDECAR_SUFFIXES = Object.freeze(['-journal', '-wal', '-shm']);

// Default owner, created without filesystem/native effects beyond builtins.
S.withClientConfigLock = perrno.createClientConfigLock();

S.__module.exports = {
  POLL_MS,
  DB_FILE_NAME,
  SIDECAR_SUFFIXES: S.SIDECAR_SUFFIXES,
  assertNotReserved: observeSidecar.assertNotReserved,
  atomicWriteFileSync: observeSidecar.atomicWriteFileSync,
  captureClientConfigFile: observeSidecar.captureClientConfigFile,
  createClientConfigLock: perrno.createClientConfigLock,
  isBusyError: perrno.isBusyError,
  resolveHomeDirectory: perrno.resolveHomeDirectory,
  resolveLockDirectory: perrno.resolveLockDirectory,
  withClientConfigLock: S.withClientConfigLock,
};