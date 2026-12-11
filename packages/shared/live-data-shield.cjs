'use strict';

// The preload for the live-data test-isolation guard.
// It hangs off NODE_OPTIONS (`--require=<this file>`): it wraps
// the destructive `fs` entry points so a Node process started from an agent shell or a
// test runner cannot destroy live CTM/Memda data, no matter how it was started -- a
// raw `node --test`, a plain `node file.js`, or `node --test --test-isolation=none`.
//
// The rule itself lives in ./live-data-guard.js (the marker walk). This file only
// routes the operations that can destroy data through it:
//   * target = argument 0: rm/rmSync, unlink/unlinkSync, rmdir/rmdirSync,
//     truncate/truncateSync;
//   * target = argument 1 (the destination): rename/renameSync, copyFile/copyFileSync,
//     cp/cpSync;
//   * the same split again for fs.promises, where a refusal rejects the promise.
// Callback forms throw synchronously, before the original is scheduled, matching the
// prototype that was measured for this guard.
//
// This module never decides anything from the environment, and never throws at load: a
// missing guard writes exactly one stderr line and leaves fs unwrapped, so a broken
// install degrades to today's behaviour instead of breaking every `node` an agent runs.

const fs = require('node:fs');
const { fileURLToPath } = require('node:url');

// Set on `fs` after wrapping, so two `--require` flags (or a second copy of this file)
// wrap only once. Wrapping twice would still refuse, but the check keeps the flag and
// the wrapper count honest.
const SHIELD_FLAG = Symbol.for('memda.liveDataShield');

const TARGET_FIRST = Object.freeze([
  'rmSync', 'rm', 'unlinkSync', 'unlink', 'rmdirSync', 'rmdir', 'truncateSync', 'truncate',
]);
const TARGET_SECOND = Object.freeze([
  'renameSync', 'rename', 'copyFileSync', 'copyFile', 'cpSync', 'cp',
]);
const PROMISE_TARGET_FIRST = Object.freeze(['rm', 'unlink', 'rmdir', 'truncate']);
const PROMISE_TARGET_SECOND = Object.freeze(['rename', 'copyFile', 'cp']);

let guard = null;
try {
  // Absolute (not relative) so the flag works from any cwd; both files are installed
  // side by side under ~/.memda/bin/live-data-shield/.
  guard = require('./live-data-guard.js');
} catch (error) {
  // One line, always: a MODULE_NOT_FOUND message carries a multi-line require stack,
  // and this runs in every `node` an agent starts.
  const detail = String(error && error.message ? error.message : error).replace(/\s*\r?\n\s*/g, ' ');
  process.stderr.write(`[live-data-shield] guard unavailable: ${detail}\n`);
}

if (guard && !fs[SHIELD_FLAG]) {
  fs[SHIELD_FLAG] = true;
  for (const name of TARGET_FIRST) wrapCall(fs, name, 0, name);
  for (const name of TARGET_SECOND) wrapCall(fs, name, 1, name);
  for (const name of PROMISE_TARGET_FIRST) wrapCall(fs.promises, name, 0, `promises.${name}`, { async: true });
  for (const name of PROMISE_TARGET_SECOND) wrapCall(fs.promises, name, 1, `promises.${name}`, { async: true });
}

/**
 * Replace `owner[name]` with a wrapper that refuses a protected target index, then calls through.
 * `async: true` (fs.promises) makes the refusal a REJECTED promise, never a synchronous throw, so a
 * caller written as `fsp.rm(x).catch(...)` sees it on its promise like any other fs error.
 */
function wrapCall(owner, name, targetIndex, op, { async = false } = {}) {
  const original = owner[name];
  if (typeof original !== 'function') return; // absent on this Node -- nothing to wrap
  owner[name] = async
    ? async function liveDataShieldedAsync(...args) {
      refuse(op, args[targetIndex]);
      return original.apply(this, args);
    }
    : function liveDataShielded(...args) {
      refuse(op, args[targetIndex]);
      return original.apply(this, args);
    };
}

/** Refuse a non-string path-like target; anything else (a flag, a mode, an fd) passes through. */
function refuse(op, rawTarget) {
  let target = null;
  if (typeof rawTarget === 'string') target = rawTarget;
  else if (Buffer.isBuffer(rawTarget)) target = rawTarget.toString();
  else if (rawTarget instanceof URL) {
    try {
      target = fileURLToPath(rawTarget);
    } catch { /* expected: a non-file URL names no filesystem path -- nothing to refuse */ }
  }
  if (target === null) return;
  guard.assertNotLiveData(target, { op });
}
