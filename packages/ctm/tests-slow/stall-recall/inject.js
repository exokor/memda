'use strict';

/*
 * inject.js — the stall injector, as a Node `--require` preload.
 *
 * Load it into the dev launcher's processes and it is a strict NO-OP everywhere except the one
 * process that is the dev CTM server main thread. In that process it polls a trigger file; when
 * the file names a stall kind it blocks the main loop for that kind and appends the TRUE measured
 * blocked-ms to a log the runner reads as ground truth.
 *
 *   NODE_OPTIONS="--require=<abs>/inject.js" \
 *   CTM_INJECTOR_TRIGGER=<abs trigger file> \
 *   CTM_INJECTOR_LOG=<abs log file> \
 *   bash tools/dev.sh --fresh
 *
 * SAFETY (belt and braces, not just the runner's own refusal): the injector arms ONLY when the
 * process's data directory is NOT ~/.memda/data AND its port is NOT 3456/3457. On the primary it
 * logs why it stayed inert and installs nothing.
 *
 * Environment:
 *   CTM_INJECTOR_TRIGGER   absolute path of the trigger file (required to arm)
 *   CTM_INJECTOR_LOG       absolute path of the inject log  (required to arm)
 *   CTM_INJECTOR_PORT      optional: the dev port this run expects (must match CTM_PORT)
 *   CTM_INJECTOR_DATA_DIR  optional: the dev data dir this run expects (must match CTM_DATA_DIR)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { isMainThread } = require('worker_threads');

const TRIGGER = process.env.CTM_INJECTOR_TRIGGER || '';
const LOG = process.env.CTM_INJECTOR_LOG || '';
// Declared before install() runs at module scope below: a `const` further down would be in its TDZ
// at that call (install() is invoked from the top-level `if`, and `const` does not hoist a value).
const POLL_MS = 250;
const EXPECT_PORT = process.env.CTM_INJECTOR_PORT || '';
const EXPECT_DIR = process.env.CTM_INJECTOR_DATA_DIR || '';

// The owner's live instance: never touched. Kept as literals here as well as in run.js so the
// preload itself cannot be pointed at the primary by a careless env.
const LIVE_PORTS = new Set(['3456', '3457']);
const LIVE_DATA_DIR = path.join(os.homedir(), '.memda', 'data');

function resolvesToLiveDataDir(dir) {
  if (!dir) return false;
  try {
    return path.resolve(dir) === path.resolve(LIVE_DATA_DIR);
  } catch (e) {
    /* expected: an unparsable data-dir string cannot be the live dir we are guarding against;
       treat it as "not the live dir" rather than throwing out of a require() preload. */
    return false;
  }
}

function decide() {
  const argv = process.argv.join(' ');
  const looksLikeCtmServer = /ctm-service-entry\.js/.test(argv);
  const port = String(process.env.CTM_PORT || '');
  const dataDir = String(process.env.CTM_DATA_DIR || '');
  const portOk = !!port && !LIVE_PORTS.has(port) && (!EXPECT_PORT || port === expectPortString(EXPECT_PORT));
  const dirOk = !!dataDir && !resolvesToLiveDataDir(dataDir)
    && (!EXPECT_DIR || path.resolve(dataDir) === path.resolve(EXPECT_DIR));
  const active = isMainThread && looksLikeCtmServer && portOk && dirOk && !!TRIGGER && !!LOG;
  return {
    active,
    isMainThread,
    looksLikeCtmServer,
    port,
    dataDir,
    trigger: TRIGGER,
    expectPort: String(EXPECT_PORT),
    expectDir: String(EXPECT_DIR),
    refusesLivePort: LIVE_PORTS.has(port),
    refusesLiveDataDir: resolvesToLiveDataDir(dataDir),
    pid: process.pid,
  };
}

function expectPortString(value) {
  return String(value).trim();
}

const decision = decide();

// Every process writes one line saying how it decided, so the log shows why the injector is inert
// in each child process too -- silent inertness is what makes this class of bug un-diagnosable.
logLine({ ev: 'decision', at: Date.now(), ...decision });

if (!decision.active) {
  module.exports = { active: false, decision };
} else {
  install();
  module.exports = { active: true, decision };
}

function logLine(obj) {
  try {
    if (LOG) fs.appendFileSync(LOG, JSON.stringify(obj) + '\n');
  } catch (e) {
    /* expected: the inject log may be unwritable (full disk, removed dir); evidence logging must
       never break the host process it is instrumenting. */
  }
}

// ---------------------------------------------------------------------------
// The nine stall kinds (S1a, S1b, S2..S8)
// ---------------------------------------------------------------------------

// S1a/S1b (and the S8 body): a pure JS busy loop. Spins on Date.now() so the loop is on-CPU.
function busyLoop(ms) {
  const end = Date.now() + ms;
  let sink = 0;
  while (Date.now() < end) sink += Math.sqrt(sink + 1);
  return sink;
}

// S2: a synchronous child process (execFileSync('sleep')).
function stallS2() {
  cp.execFileSync('sleep', ['0.8']);
}

let _jsonUnit = null;
function jsonUnit() {
  if (!_jsonUnit) {
    _jsonUnit = [];
    for (let i = 0; i < 2000; i += 1) {
      _jsonUnit.push({ i, s: 'x'.repeat(24), f: i * 1.5, b: i % 2 === 0, t: 'row-' + i });
    }
  }
  return _jsonUnit;
}

// S3: JSON.stringify of a large object, grown until it takes >= targetMs.
function stallS3(targetMs) {
  const unit = jsonUnit();
  const rows = [];
  let last = 0;
  for (const mult of [20, 40, 80, 160, 320, 640, 1280, 2560, 5120]) {
    const need = mult * unit.length;
    while (rows.length < need) rows.push(unit[rows.length % unit.length]);
    const t0 = Date.now();
    JSON.stringify({ rows });
    last = Date.now() - t0;
    if (last >= targetMs) break;
  }
  return last;
}

// S4: synchronous file write + read, sized for ~targetMs after a throughput probe.
function stallS4(targetMs, file) {
  const probe = Buffer.alloc(64 * 1024 * 1024, 7);
  let t0 = Date.now();
  fs.writeFileSync(file, probe);
  const writeMs = Math.max(1, Date.now() - t0);
  const mbPerMsWrite = 64 / writeMs;
  const mb = Math.max(64, Math.min(1024, Math.round(mbPerMsWrite * targetMs)));
  const buf = Buffer.alloc(mb * 1024 * 1024, 7);
  t0 = Date.now();
  fs.writeFileSync(file, buf);
  fs.readFileSync(file);
  const total = Date.now() - t0;
  try { fs.unlinkSync(file); } catch (e) { /* expected: best-effort cleanup of the temp probe file; a failed unlink must not fail the injection */ }
  return total;
}

// S5: a synchronous SQLite query (recursive CTE), sized for ~targetMs.
function stallS5(targetMs) {
  // Literal specifiers: `require()` resolves relative to THIS file (the preload), never to the host
  // process's argv, so the dev server's own `node_modules` is reached without a computed path.
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try {
    let n = 200000;
    let last = 0;
    for (let i = 0; i < 10; i += 1) {
      const t0 = Date.now();
      db.prepare('WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x<?) SELECT sum(x) FROM cnt').get(n);
      last = Date.now() - t0;
      if (last >= targetMs) break;
      n = Math.ceil(n * Math.max(1.5, targetMs / Math.max(1, last)));
    }
    return last;
  } finally {
    try { db.close(); } catch (e) { /* expected: closing the throwaway in-memory DB is best-effort on the way out of the injection */ }
  }
}

// S6: allocation / GC pressure, with the largest major-GC pause observed.
function stallS6(targetMs) {
  const { PerformanceObserver } = require('perf_hooks');
  let maxGcMs = 0;
  let gcCount = 0;
  const obs = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.duration > maxGcMs) maxGcMs = entry.duration;
      gcCount += 1;
    }
  });
  try { obs.observe({ entryTypes: ['gc'] }); } catch (e) { /* expected: older Node builds lack the 'gc' entry type; the injection still runs, only the pause measurement is lost */ }
  const hold = [];
  const end = Date.now() + targetMs;
  let i = 0;
  while (Date.now() < end && i < 4000) {
    const arr = new Array(250000);
    for (let k = 0; k < arr.length; k += 32) arr[k] = { k, s: 'y'.repeat(16) };
    hold.push(arr);
    i += 1;
  }
  hold.length = 0;
  try { if (global.gc) global.gc(); } catch (e) { /* expected: global.gc only exists under --expose-gc; a missing forced collection must not fail the injection */ }
  try { obs.disconnect(); } catch (e) { /* expected: disconnecting an observer that failed to arm is best-effort */ }
  return { wall_ms: targetMs, max_gc_ms: Math.round(maxGcMs * 1000) / 1000, gc_count: gcCount, allocations: i };
}

// S7: many concurrent async child processes.
function stallS7(count) {
  return new Promise((resolve) => {
    let done = 0;
    let failed = 0;
    const t0 = Date.now();
    for (let i = 0; i < count; i += 1) {
      cp.execFile('true', [], (err) => {
        if (err) failed += 1;
        done += 1;
        if (done === count) resolve({ wall_ms: Date.now() - t0, count, failed });
      });
    }
  });
}

// S8: a busy loop inside a NAMED op, via the server's own perf-tracker probe.
function stallS8(ms) {
  // The server's own tracker, by literal path: same file the dev server required, so the injection
  // lands on the real singleton (a computed specifier would be a dynamic-require site).
  const tracker = require('../../lib/perf-tracker.js');
  let dur = 0;
  tracker.runSyncProbed('eval-injected-busy-loop', () => {
    const t0 = Date.now();
    busyLoop(ms);
    dur = Date.now() - t0;
  }, { thresholdMs: 200, context: () => ({ kind: 'S8', inject: 'eval' }) });
  return dur;
}

async function runKind(kind) {
  const t0 = Date.now();
  logLine({ ev: 't0', kind, t0_epoch_ms: t0, pid: process.pid });
  let extra = null;
  try {
    if (kind === 'S1a') busyLoop(400);
    else if (kind === 'S1b') busyLoop(1500);
    else if (kind === 'S2') stallS2();
    else if (kind === 'S3') extra = { stringify_ms: stallS3(500) };
    else if (kind === 'S4') extra = { io_ms: stallS4(500, path.join(os.tmpdir(), 'ctm-stall-recall-s4.bin')) };
    else if (kind === 'S5') extra = { cte_ms: stallS5(500) };
    else if (kind === 'S6') extra = stallS6(1500);
    else if (kind === 'S7') extra = await stallS7(25);
    else if (kind === 'S8') extra = { probed_ms: stallS8(600) };
    else {
      logLine({ ev: 'error', kind, message: 'unknown kind' });
      return;
    }
  } catch (err) {
    logLine({ ev: 'error', kind, t0_epoch_ms: t0, message: String((err && err.stack) || err) });
  }
  const t1 = Date.now();
  logLine({ ev: 't1', kind, t0_epoch_ms: t0, t1_epoch_ms: t1, blocked_ms: t1 - t0, extra });
}

function install() {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    let raw;
    try {
      raw = fs.readFileSync(TRIGGER, 'utf8');
    } catch (e) {
      return; // expected: no trigger file pending -- the normal state between injections
    }
    const kind = String(raw).trim().split(/\s+/)[0];
    if (!kind) return;
    try {
      fs.unlinkSync(TRIGGER);
    } catch (e) { /* expected: another writer may have consumed the trigger first; losing the race is fine */ }
    busy = true;
    Promise.resolve()
      .then(() => runKind(kind))
      .catch(() => { /* expected: a failing injection is already logged by runKind; the poll timer must never throw */ })
      .finally(() => { busy = false; });
  }, POLL_MS);
  timer.unref();
  logLine({ ev: 'armed', at: Date.now(), trigger: TRIGGER, poll_ms: POLL_MS, pid: process.pid });
}
