'use strict';

// Preloaded
// via `--require` into a spawned session-host-pool-process.js child so
// tests-integration/pool-threadpool-stall.test.js can prove a stalled-frame arrives
// within 10s WITHOUT needing an actual stuck libuv worker thread. Patches the exact
// three fs entry points that are threadpool-backed and never lets any
// of them settle -- fs.access (what lib/host-threadpool-monitor.js's probe calls
// directly), fs.write, and fs.promises.readFile (representative threadpool-backed
// calls elsewhere in the process). Every other fs function is untouched, so the rest
// of the pool process (control socket, node-pty spawn, etc.) works exactly as normal.
// "Never settle" is the default; `CTM_TEST_HANG_ARM_FILE` defers the
// start of the wedge -- see the ARM GATE note below.
//
// The stale-pty-host evacuation case: this module is
// loaded through NODE_OPTIONS into a POOL host, and a handoff successor is spawned BY that host
// with `env: process.env` (lib/host-handoff.js's spawnSuccessorHost), so the `--require <this
// file>` token would travel into the successor and wedge ITS pool too -- evacuation would relay
// one stalled host into the next forever. Strip our own token from process.env.NODE_OPTIONS on
// load so the successor starts with a healthy fs. Only our own token is removed; every other
// NODE_OPTIONS entry is kept, and an `execArgv`-based caller (tests-integration/
// pool-threadpool-stall.test.js, pool-input-ack.test.js) never sets NODE_OPTIONS at all.
//
// An optional ARM GATE, so a test can decide WHEN the
// wedge starts instead of inheriting "wedged from the first tick". `CTM_TEST_HANG_ARM_FILE`, when
// set, names a sentinel path: a patched entry point forwards to the REAL fs while the file is
// absent and hangs once it exists. Without the variable every patch hangs from load -- bit-for-bit
// the pre-fix behaviour `tests-integration/pool-threadpool-stall.test.js` (which passes this module via
// `execArgv` and sets no gate) depends on.
//
// Why the gate exists: a pool that is wedged from boot flips to 'stalled' at its FIRST probe
// (probeIntervalMs 5 s + probeDeadlineMs 3 s), which can happen before a second manager has
// hello'd its control connection -- lib/host-threadpool-monitor.js emits a frame only on a state
// TRANSITION (or once per 60 s report tick), so the adopter would then wait up to 60 s for any
// frame at all. Gating the wedge to start after adoption makes the transition frame land on the
// adopter's own connection, deterministically.
//
// This module intentionally has NO exports and no side effect beyond patching `fs` and clearing
// its own preload token -- requiring it is the entire contract.

const fs = require('fs');
const path = require('path');

const _selfPath = path.resolve(__filename);

// Read the gate BEFORE clearing it: a handoff successor is spawned with `env: process.env`
// (lib/host-handoff.js's spawnSuccessorHost), so leaving the variable set would hand the successor
// a gate that is already armed -- exactly the relay-one-wedged-host-into-the-next failure the
// NODE_OPTIONS strip below exists to prevent.
const _armFilePath = process.env.CTM_TEST_HANG_ARM_FILE ? path.resolve(process.env.CTM_TEST_HANG_ARM_FILE) : null;
if (process.env.CTM_TEST_HANG_ARM_FILE !== undefined) delete process.env.CTM_TEST_HANG_ARM_FILE;

const _realAccess = fs.access;
const _realWrite = fs.write;
const _realReadFile = fs.promises.readFile;

// true = hang (the un-gated default). fs.existsSync is a synchronous stat: it never enters the
// libuv threadpool, so consulting it cannot itself be stranded by the wedge this module simulates.
function _hangArmed() {
  if (!_armFilePath) return true;
  return fs.existsSync(_armFilePath);
}

// Whitespace-tokenized, because NODE_OPTIONS is a single string. `--require=<file>` and
// `--require <file>` (and `-r`) are both real forms Node accepts.
function _stripSelfFromNodeOptions(raw) {
  const tokens = String(raw || '').trim().split(/\s+/).filter(Boolean);
  const kept = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const inline = /^(?:--require|-r)=(.+)$/.exec(token);
    if (inline) {
      if (path.resolve(inline[1]) === _selfPath) continue;
    } else if ((token === '--require' || token === '-r') && path.resolve(String(tokens[i + 1] || '')) === _selfPath) {
      i += 1; // drop the flag AND its own path token
      continue;
    }
    kept.push(token);
  }
  return kept.join(' ');
}

const _nodeOptionsRemainder = _stripSelfFromNodeOptions(process.env.NODE_OPTIONS);
if (_nodeOptionsRemainder) process.env.NODE_OPTIONS = _nodeOptionsRemainder;
else delete process.env.NODE_OPTIONS;

fs.access = function hangingAccess(_path, _mode, _callback) {
  // Un-armed gate: the real call, so a pool boots with a working fs (the probe succeeds and the
  // monitor stays 'ok') until the test arms the wedge.
  if (!_hangArmed()) return _realAccess(_path, _mode, _callback);
  // Drop the callback entirely -- the caller never hears back, exactly like a
  // request stranded forever in a dead threadpool. Handles both
  // fs.access(path, cb) and fs.access(path, mode, cb) call shapes; neither
  // callback is ever invoked.
  void _path;
  void _mode;
  void _callback;
};

fs.write = function hangingWrite(..._args) {
  if (!_hangArmed()) return _realWrite(..._args);
  // Same contract: never call whichever argument is the callback.
  void _args;
};

fs.promises.readFile = function hangingReadFile(..._args) {
  if (!_hangArmed()) return _realReadFile(..._args);
  void _args;
  return new Promise(() => { /* never settles */ });
};
