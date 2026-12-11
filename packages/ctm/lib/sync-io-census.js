'use strict';

// Synchronous-I/O census — the companion to lib/main-db-census.js for the OTHER half of the
// boot freeze.
//
// THE PROBLEM IT SOLVES: a main-thread block can be pure synchronous I/O — off-CPU, so a CPU
// sampler structurally CANNOT name it (a profile reads it as IDLE). The event-loop blocks that
// remain after the DB-side title hogs are synchronous fs/child_process calls in the restore path
// (readFileSync of cold JSONL, readdirSync/realpathSync tree walks, spawnSync git) that no
// CPU profile will ever attribute. This census monkey-patches those sync syscalls (when armed)
// to time them and name the CALL SITE of every slow one — turning "idle" into a ranked list.
//
// SAFETY: the lightweight tripwire is primary-safe: it records only the sync API name and
// duration in a bounded map. The heavier call-site/stack census remains dev-only. Both modes
// preserve the original function's return/throw behavior.

const fs = require('fs');
const child_process = require('child_process');
const path = require('node:path');
const { performance } = require('perf_hooks');
// The one sanctioned flag reader (tools/flag-lint.js): CTM_FS_CENSUS_INJECT_MS is registered
// there and read here through the shared parser, never as a raw process.env read.
const flags = require('./env-flags');

// Floor is 0, not 0.1: the site recorder fires at `ms >= STACK_MS`, and the calls that
// dominate the main loop by COUNT are far cheaper than a millisecond each, so a 0.1ms floor
// made the volume offenders unnameable while listing only the millisecond-expensive ones.
// Default stays 3ms; the primary never arms this path regardless (see _shouldArm below).
const STACK_MS = clampNum(process.env.CTM_FS_CENSUS_STACK_MS, 3, 0, 60000);
const BUDGET_MS = clampNum(process.env.CTM_FS_CENSUS_BUDGET_MS, 100, 1, 600000);
const MAX_KEYS = clampNum(process.env.CTM_FS_CENSUS_MAX_KEYS, 4000, 16, 100000);
const TRIPWIRE_MAX_KEYS = clampNum(process.env.CTM_SYNC_IO_TRIPWIRE_MAX_KEYS, 256, 16, 256);
// The dev-instance COST INJECTOR.
// Each wrapped sync call (see _wrap) busy-waits this many ms on the calling thread AFTER the
// original returns, reproducing a loaded host's per-syscall cost so `_ctmCallSite`'s stack
// census names real `lib/…` sites under load.
// Clamp 0..50, default 0; read through lib/env-flags.js (the registered flag, not a raw
// process.env read — tools/flag-lint.js) and clamped exactly like STACK_MS above. Inert unless
// the full dev census is armed (`_enabled`) — the primary-safe tripwire/sample modes never
// inject.
const INJECT_MS = clampNum(flags.intFlag('CTM_FS_CENSUS_INJECT_MS', 0), 0, 0, 50);

// The tripwire
// above records aggregate stats (fn x active-op) into an internal map — it never feeds
// the perf-tracker span ring that `main_sync_wait` overlap-matches against, so a slow
// sync fs call on primary still could not be NAMED by the lag detector. This sampling
// mode closes that gap: it arms without DEV_CTM_PORT (the primary env-shape) and records
// only calls >= SAMPLE_MIN_MS as externally-timed perf-tracker spans — no per-call
// logging, no counters, no console output — capped at SAMPLE_MAX_EVENTS_PER_MIN so a
// pathological burst of slow calls can't flood the ring. Escape: CTM_SYNC_IO_SPANS='0'.
const SAMPLE_MIN_MS = clampNum(process.env.CTM_SYNC_IO_SPAN_MIN_MS, 50, 1, 600000);
const SAMPLE_MAX_EVENTS_PER_MIN = clampNum(process.env.CTM_SYNC_IO_SPAN_MAX_PER_MIN, 30, 1, 10000);
const SAMPLE_WINDOW_MS = 60000;

function clampNum(raw, dflt, lo, hi) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

let _enabled = false;
let _tripwireEnabled = false;
let _sampleEnabled = false;
let _armedReason = '';
let _patched = false;
let _startedAt = 0;
let _budgetWarnings = 0;
const _byFn = new Map();    // fn → { count, sumMs, maxMs }   (every call, cheap)
const _bySite = new Map();  // `fn @ callsite` → { fn, count, sumMs, maxMs, sampleArg, stack } (slow only)
const _tripwireByContext = new Map();
let _perfTracker = null;
// test-reach hub split: the exact sync-I/O counter moved out of perf-tracker into
// lib/mainloop-block-coverage.js, so the tripwire feeds it directly.
let _blockCoverage = null;
let _sampleWindowStart = 0;
let _sampleWindowCount = 0;
// Count of
// caller-stack owner captures. Incremented ONLY on the admitted slow path (after both the
// duration and per-minute gates), so a test can assert that fast/capped calls capture no
// stack — a mechanism assertion, never a wall-clock one.
let _ownerCaptureCount = 0;

// The
// SAME caller capture reused on the primary-safe tripwire path. Where the sampling path
// captures one owner per ADMITTED slow call (>=50 ms, <=30/min), the tripwire captures one
// per fn × context KEY on its first call and at most once per OWNER_REFRESH_MS after —
// bounded to TRIPWIRE_MAX_KEYS × 1/min stack builds, which is what makes it affordable on
// the primary (one owner capture per tripwire key per minute). Counted by its own counter so a
// test can assert the tripwire's capture cadence without the sampling mode's
// `_ownerCaptureCount` windows interfering; `_captureOwner()` still bumps that shared
// counter for every real capture it performs.
let _tripwireOwnerCaptureCount = 0;
const OWNER_REFRESH_MS = 60 * 1000;
// Test seam: the tripwire capture is indirect so a test can substitute a THROWING
// capture and prove it leaves owner:null and never reaches the wrapped syscall.
// null → the real _captureOwner.
let _tripwireOwnerCapture = null;
// The owner-refresh clock. Injectable for a fake-clock test via _internal.setNow;
// Date.now in production. Deliberately separate from the row `lastAt` wall clock, so a
// test can advance the refresh boundary without fabricating row timestamps.
let _nowFn = Date.now;

// The repository the owner is made relative to. Uses __dirname directly: this file is
// mounted from the same relocation as every other lib/*.js (see tests/main-sync-io-*).
// Bounded at module load; the stack is only ever parsed on the admitted slow path.
const _OWNER_MAX_CHARS = 120;
// The OWNER ROOT is derived from this file's own location — `<root>/lib/sync-io-census.js`
// → `<root>` — never a substring marker. That is what makes `/another/<ctm-dir>/...`
// (a DIFFERENT checkout that merely contains the same words) fail the root check below
// instead of being accepted because the text matches. This module's own frames are skipped
// by their ROOT-RELATIVE path (`lib/sync-io-census.js`) — a rel/file comparison, never a
// substring-anywhere match on the raw line.
const _OWNER_ROOT = path.resolve(__dirname, '..');
const _SELF_REL = 'lib/sync-io-census.js';

// The detailed stack census remains dev-only. The primary may arm the same wrappers only for the
// lightweight function-name timing tripwire; it never captures stacks, arguments, or call sites.
//
// `opts.census === true` is an explicit, non-env arming path for
// callers that want the full census deterministically, without mutating process.env at
// all. It is opt-in per call site — the primary boot path never passes it — so "primary:
// never arm on its own" still holds; only DEV_CTM_PORT + CTM_FS_CENSUS=1 or this explicit
// option can enable it, never ambient env alone from an unrelated caller.
function _shouldArm(opts = {}) {
  if (opts && opts.census === true) return 'explicit';
  if (!process.env.DEV_CTM_PORT) return ''; // primary: never arm, full stop
  if (process.env.CTM_FS_CENSUS === '1') return 'env';
  return '';
}

// Sampling mode arms on the primary env-shape (no DEV_CTM_PORT required),
// default ON in source. This is deliberately independent of `_shouldArm()` above, which
// gates the heavier dev-only stack census.
function _shouldArmSample() {
  return process.env.CTM_SYNC_IO_SPANS !== '0';
}

// Turn a raw V8 stack
// into a bounded, sanitized, repository-relative caller — `lib/file.js:line:col` — or null
// when the stack names no in-repo JavaScript callsite. It is invoked ONLY after the sampling
// gates (see _recordSample): fast and over-cap calls never build an Error at all.
//
// Rules: skip node internals (`node:`), skip this module, keep the FIRST frame
// that resolves under the repository as a JavaScript file, drop everything else, and never
// fall back to an absolute path or carry a private transcript name or fs argument (only the
// three location fields are ever returned). Bounded to _OWNER_MAX_CHARS; null means omit.
// V8 renders each stack frame as `    at <fn> (<abs>:<line>:<col>)` or, for a top-level
// frame, `    at <abs>:<line>:<col>` — and `<abs>` may contain spaces and PARENTHESES. The
// only reliable delimiter is the frame's terminal `:line:col`, optionally followed by the
// closing `)`, so the grammar anchors on an ABSOLUTE path ("/..." or "X:\...") ending in
// .js/.cjs/.mjs, then `:line:col`, then an optional `)`. A frame with no terminal absolute
// location is malformed and yields nothing. (An earlier version that matched a marker
// ANYWHERE on the line both skipped the normal parenthesized frame AND could leak an
// unrelated earlier path — e.g. `at fn (/private/outside.js:1:2) /<ctm-dir>/`.)
const _FRAME_RE = /^\s*at\s+(?:.+? \()?((?:\/|[A-Za-z]:[\\/]).+\.(?:c|m)?js):(\d+):(\d+)\)?\s*$/;

function _frameLocation(line) {
  const m = String(line).match(_FRAME_RE);
  if (!m) return null;
  const file = m[1];
  if (file.startsWith('node:')) return null; // node internals are not owners
  // Reject an AMBIGUOUS capture before it ever reaches path.relative(). A malformed frame
  // like `at fn (/root/lib/x.js:1:2) /private/secret.js:3:4)` makes the greedy filename
  // group swallow a SECOND location, so the capture would carry `/private/secret.js`. Two
  // signatures identify that: embedded stack-location syntax (`:\d+:\d+`) and a second
  // frame/absolute-path delimiter (`) /...` or `) (/...`). Neither is ever part of a real
  // filename — treat as unknown (null) and never retain the text. Legitimate spaces and
  // balanced directory parentheses (e.g. `lib/my (dir)/file.js`) carry no `:\d+:\d+` and
  // no `) `+path delimiter, so they stay valid.
  if (/:\d+:\d+/.test(file)) return null;
  if (/\)\s+\(?\//.test(file)) return null;
  return { file, line: m[2], column: m[3] };
}

function _sanitizeOwner(rawStack, root = _OWNER_ROOT) {
  try {
    if (typeof rawStack !== 'string' || !rawStack) return null;
    const resolvedRoot = path.resolve(root);
    for (const line of rawStack.split('\n').slice(1)) {
      const frame = _frameLocation(line);
      if (!frame) continue;
      const rel = path.relative(resolvedRoot, path.resolve(frame.file));
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue; // outside-root
      if (rel.split(path.sep).join('/') === _SELF_REL) continue; // this wrapper's own frame
      if (rel.includes('node_modules')) continue;
      const loc = `${rel.split(path.sep).join('/')}:${frame.line}:${frame.column}`;
      return loc.length > _OWNER_MAX_CHARS ? loc.slice(0, _OWNER_MAX_CHARS) : loc;
    }
    return null;
  } catch {
    // A diagnostic capture must never break the wrapped syscall: unknown owner → omit.
    return null;
  }
}

// Build a fresh stack and sanitize it. Constructing the Error is the ONE expensive step of
// this feature, and it happens only here — after the caller has already decided the sample is
// admitted. Counts the capture so a test can prove fast/capped calls never reach it.
function _captureOwner() {
  _ownerCaptureCount += 1;
  try {
    return _sanitizeOwner(new Error().stack || '');
  } catch {
    return null;
  }
}

// Capture (or refresh) ONE tripwire key's owner. Runs on the primary-safe tripwire
// path, so it must never throw: a failing capture leaves owner:null and still stamps
// ownerAt, so the next call does not re-capture until OWNER_REFRESH_MS has elapsed — a
// permanently-failing capture costs at most one stack build per minute per key, never one
// per call. `capture` is the injectable seam (default `_captureOwner`).
function _captureTripwireOwner(stats, now) {
  _tripwireOwnerCaptureCount += 1;
  const capture = _tripwireOwnerCapture || _captureOwner;
  let owner = null;
  try {
    owner = capture();
  } catch {
    owner = null; // expected: a diagnostic capture must never affect the wrapped syscall
  }
  stats.owner = typeof owner === 'string' && owner ? owner : null;
  stats.ownerAt = now;
}

// Records a slow (>= SAMPLE_MIN_MS) sync call as an externally-timed perf-tracker span,
// so `findRecentSynchronousBlockEvidence`'s overlap match (used by `main_sync_wait`) can
// name a block that happened during it. Rate-limited to SAMPLE_MAX_EVENTS_PER_MIN; no
// logging, no persistent counters — this function's only side effect on the fast/capped
// path is nothing at all.
function _recordSample(fn, ms, epochStart, epochEnd) {
  if (!_sampleEnabled) return;
  if (ms < SAMPLE_MIN_MS) return;
  const now = Date.now();
  if (now - _sampleWindowStart >= SAMPLE_WINDOW_MS) {
    _sampleWindowStart = now;
    _sampleWindowCount = 0;
  }
  if (_sampleWindowCount >= SAMPLE_MAX_EVENTS_PER_MIN) return; // silently drop beyond the cap
  _sampleWindowCount += 1;
  // No require() here — this body runs INSIDE a wrapped syscall; see _loadDiagnosticDeps().
  // A missing dep degrades to "no span", exactly as the old `_perfTracker = {}` fallback did.
  // Owner is captured ONLY here, past both gates. On any failure we still record the span
  // with no owner — the syscall's own return/throw is preserved by the wrapper's finally.
  let owner = null;
  try { owner = _captureOwner(); } catch { owner = null; }
  try {
    _perfTracker?.recordExternalSpan?.(
      `sync-io:${fn}`, epochStart, epochEnd, owner ? { owner } : {},
    );
  } catch { /* expected: recording a diagnostic span must never break the wrapped syscall */ }
}

function _recordTripwire(fn, ms) {
  if (!_tripwireEnabled) return;
  // Dependency objects are resolved ONCE by _loadDiagnosticDeps() in arm() — never require()
  // here. A null dep degrades to "no extra detail", exactly like the old `= {}` fallback.
  const perfTracker = _perfTracker || {};
  const blockCoverage = _blockCoverage || {};
  // Exact cumulative sync-I/O time, differenced across each event-loop block by
  // the evidence builder (`syncIoMsDelta`, now lib/mainloop-reporting.js). Every call counts,
  // with no duration floor — the small ones are exactly the ones the span ring cannot see,
  // and they are what the primary's blocks are actually made of.
  blockCoverage.recordSyncIoCall?.(ms);
  const label = String(fn || 'unknown').slice(0, 120);
  const context = String(perfTracker.getActiveOpName?.() || '(unattributed)').slice(0, 120);
  const key = `${label}\t${context}`;
  let stats = _tripwireByContext.get(key);
  if (!stats) {
    if (_tripwireByContext.size >= TRIPWIRE_MAX_KEYS) {
      const oldest = _tripwireByContext.keys().next().value;
      if (oldest !== undefined) _tripwireByContext.delete(oldest);
    }
    stats = { fn: label, context, count: 0, sumMs: 0, maxMs: 0, lastAt: 0, owner: null, ownerAt: null };
    // First call for this key — name the caller (bounded: once per key).
    _captureTripwireOwner(stats, _nowFn());
  } else {
    _tripwireByContext.delete(key);
    // Re-attribute a long-lived key at most once per OWNER_REFRESH_MS.
    const now = _nowFn();
    if (now - (stats.ownerAt || 0) >= OWNER_REFRESH_MS) _captureTripwireOwner(stats, now);
  }
  stats.count += 1;
  stats.sumMs += ms;
  stats.maxMs = Math.max(stats.maxMs, ms);
  stats.lastAt = Date.now();
  _tripwireByContext.set(key, stats);

  // A per-tick sync-I/O budget row. A single slow
  // call is already visible above (per fn x context, lifetime cumulative); this catches the
  // OTHER shape — many small calls that individually look fine but add up to a real block
  // during one scheduler/timer tick. `getOp().start` is the tick's own start timestamp (stable
  // across every await inside that job, via perf-tracker's AsyncLocalStorage continuation), so
  // a changed `start` for the same context name means a NEW tick began.
  const op = perfTracker.getOp?.();
  if (op && op.name === context && Number.isFinite(op.start)) {
    _accountBudgetTick(context, label, ms, op.start);
  }
}

const BUDGET_TICK_MS = 50;
const BUDGET_THROTTLE_MS = 60 * 1000;
const BUDGET_LOG_MAX = 20;
const _tickAccumByContext = new Map(); // context -> { tickStart, sumMs, maxMs, count, worstFn, worstFnMs }
const _budgetLastReportAt = new Map(); // context -> ms of the last emitted row
const _budgetLog = []; // ring: last BUDGET_LOG_MAX rows, oldest first

function _isTickContext(context) {
  return /^(scheduler|timer):/.test(context);
}

// Pure (given its `nowFn` param) — exposed via _internal for a fake-clock unit test that
// doesn't need to fake perf-tracker's whole ALS machinery.
function _accountBudgetTick(context, fn, ms, tickStart, nowFn = Date.now) {
  if (!_isTickContext(context)) return;
  let accum = _tickAccumByContext.get(context);
  if (!accum || accum.tickStart !== tickStart) {
    accum = { tickStart, sumMs: 0, maxMs: 0, count: 0, worstFn: '', worstFnMs: 0 };
    _tickAccumByContext.set(context, accum);
  }
  accum.sumMs += ms;
  accum.count += 1;
  if (ms > accum.maxMs) accum.maxMs = ms;
  if (ms > accum.worstFnMs) { accum.worstFnMs = ms; accum.worstFn = fn; }
  if (accum.sumMs <= BUDGET_TICK_MS) return;

  const now = nowFn();
  const lastReportAt = _budgetLastReportAt.get(context) || 0;
  if (now - lastReportAt < BUDGET_THROTTLE_MS) return; // 1/min per context
  _budgetLastReportAt.set(context, now);

  const row = {
    job: context,
    fn: accum.worstFn || fn,
    count: accum.count,
    sumMs: +accum.sumMs.toFixed(1),
    maxMs: +accum.maxMs.toFixed(1),
    at: now,
  };
  _budgetLog.push(row);
  if (_budgetLog.length > BUDGET_LOG_MAX) _budgetLog.shift();
  try {
    // Same shape as lib/kernel/diag-log.js's existing `eventloop-block-unattributed` line
    // (`event=... op=... ...`) — sync-io-census.js has no DI path to that gated channel
    // (a leaf module, no server.js wiring budget to add one), so this is a plain structured
    // console line the fallback names explicitly.
    console.warn(`[mainloop-diag] event=main-sync-io-budget-exceeded job=${row.job} fn=${row.fn} count=${row.count} sumMs=${row.sumMs} maxMs=${row.maxMs}`);
  } catch { /* expected: a diagnostic log must never break the wrapped syscall */ }
}

function getBudgetLog() {
  return _budgetLog.slice();
}

function _captureStack() {
  let raw = new Error().stack;
  if (typeof raw !== 'string') raw = ''; /* expected: --report-on-signal can leave stack as CallSite[] */
  return raw
    .split('\n')
    .slice(1)
    .filter((l) => !l.includes('sync-io-census.js') && !l.includes('node:internal'))
    .slice(0, 6)
    .map((l) => l.trim())
    .join(' <- ');
}

// Nearest CTM frame in the stack — the line of our code that issued the syscall.
//
// The running PACKAGE root is
// `<pkg>/`, derived from this file's own location (`<pkg>/lib/sync-io-census.js` → `<pkg>/`) via
// `_OWNER_ROOT`, never a literal directory name. A literal name matched
// nothing on any checkout not named that way, so every call site read
// `(non-ctm)`. The trailing separator makes it a prefix match on the absolute package root, so a
// DIFFERENT checkout whose path merely contains `packages/ctm/` cannot match. `/node_modules/` and
// this module's own frames stay excluded; the site is made package-relative below (unchanged).
function _ctmCallSite() {
  let raw = new Error().stack;
  if (typeof raw !== 'string') raw = ''; /* expected: --report-on-signal can leave stack as CallSite[] */
  const pkgSep = _OWNER_ROOT + path.sep;
  for (const line of raw.split('\n').slice(1)) {
    if (line.includes(pkgSep) && !line.includes('/node_modules/') && !line.includes('sync-io-census.js')) {
      return line.trim().replace(/^at\s+/, '').replace(/.*\/packages\/ctm\//, '');
    }
  }
  return '(non-ctm)';
}

function _argHint(arg) {
  if (typeof arg !== 'string') return '';
  // Keep the tail of the path (most informative) without leaking the full home prefix.
  return arg.length > 80 ? '…' + arg.slice(-80) : arg;
}

function _record(fn, ms, firstArg) {
  _recordTripwire(fn, ms);
  if (!_enabled) return;

  let fnSt = _byFn.get(fn);
  if (!fnSt) { fnSt = { count: 0, sumMs: 0, maxMs: 0 }; _byFn.set(fn, fnSt); }
  fnSt.count += 1; fnSt.sumMs += ms; if (ms > fnSt.maxMs) fnSt.maxMs = ms;

  if (ms >= STACK_MS) {
    const site = _ctmCallSite();
    const key = `${fn} @ ${site}`;
    let st = _bySite.get(key);
    if (!st) {
      if (_bySite.size >= MAX_KEYS) return;
      st = { fn, site, count: 0, sumMs: 0, maxMs: 0, sampleArg: _argHint(firstArg), stack: '' };
      _bySite.set(key, st);
    }
    st.count += 1; st.sumMs += ms; if (ms > st.maxMs) { st.maxMs = ms; st.stack = _captureStack(); st.sampleArg = _argHint(firstArg); }
    if (ms >= BUDGET_MS) {
      _budgetWarnings += 1;
      console.warn(`[fsio-budget] main-thread ${fn}(${st.sampleArg}) blocked ${Math.round(ms)}ms\n           ${st.stack}`);
    }
  }
}

// Resolve the two diagnostic dependencies ONCE, from arm(), i.e. while NO wrapper is installed.
//
// WHY NOT LAZILY WHERE THEY ARE USED: every recording path (_recordTripwire / _recordSample)
// runs INSIDE the wrapper installed on fs.*Sync, and Node's CommonJS loader resolves a RELATIVE
// request through that same fs object — it realpaths and then stats the target file before
// loading it, so both patched calls fire while `require('./lib/x.js')` loads an uncached module.
// A require() issued from the wrapped path
// therefore re-enters _record -> _recordTripwire -> require for the same (parent, request)
// before that resolve is finished, recursing until "Maximum call stack size exceeded". The old
// code swallowed that RangeError with `catch { _blockCoverage = {}; }`, so
// mainloop-block-coverage.recordSyncIoCall was never reached and syncIoMs/syncIoCalls stayed at
// 0 — the exact under-reporting this owner capture exists to fix. Loading here keeps the same modules, the
// same lazy timing for callers, and removes the require from the wrapped path entirely.
function _loadDiagnosticDeps() {
  if (!_perfTracker) { try { _perfTracker = require('./perf-tracker'); } catch { _perfTracker = null; } }
  if (!_blockCoverage) { try { _blockCoverage = require('./mainloop-block-coverage'); } catch { _blockCoverage = null; } }
}

// The cost injector's body. A `performance.now()` SPIN, never `Atomics.wait`/sleep —
// parking the thread would hide the block from a CPU profile instead of reproducing the primary's
// on-thread syscall cost. Called only from _wrap, and only when the full dev census
// is armed and INJECT_MS > 0; the wait is inside the timed region, so it lands in `ms` below.
function _spinWaitMs(ms) {
  const end = performance.now() + ms;
  while (performance.now() < end) { /* busy-wait: emulate the host's per-syscall cost */ }
}

// Wrap one sync function on a host object, timing every call. Transparent: same args, same
// return, same throw behavior — only a timing side effect (plus the dev-only injector above).
function _wrap(host, name, label) {
  const orig = host[name];
  if (typeof orig !== 'function') return;
  const wrapped = function (...args) {
    const t0 = performance.now();
    // Epoch timestamps only, for the sampling mode's span (perf-tracker's ring is
    // Date.now()-based); cheap (one Date.now() call) and only ever read when
    // _sampleEnabled records the span below.
    const epochStart = Date.now();
    try {
      return orig.apply(this, args);
    } finally {
      // After the real call returns, busy-wait the injected cost on THIS thread, so the
      // recorded duration (and therefore the census/`topSites` table) carries it. Gated on
      // `_enabled` (the full dev census), never the primary-safe tripwire/sample modes.
      if (_enabled && INJECT_MS > 0) _spinWaitMs(INJECT_MS);
      const ms = performance.now() - t0;
      _record(label || name, ms, args[0]);
      _recordSample(label || name, ms, epochStart, Date.now());
    }
  };
  // Preserve sub-properties (e.g. fs.realpathSync.native).
  for (const k of Object.keys(orig)) { try { wrapped[k] = orig[k]; } catch {} }
  host[name] = wrapped;
  return orig;
}

function arm(opts = {}) {
  if (_patched) return _enabled || _tripwireEnabled || _sampleEnabled;
  const reason = _shouldArm(opts);
  _tripwireEnabled = process.env.CTM_SYNC_IO_TRIPWIRE !== '0';
  _sampleEnabled = _shouldArmSample();
  _enabled = !!reason;
  _armedReason = reason || (_tripwireEnabled ? 'tripwire' : '');
  if (!_enabled && !_tripwireEnabled && !_sampleEnabled) return false;
  _startedAt = Date.now();
  // Before any wrapper exists (see _loadDiagnosticDeps): requiring a module from inside the
  // wrapped path re-enters it through the CJS loader's own fs.realpathSync/fs.statSync calls.
  _loadDiagnosticDeps();
  if (!_patched) {
    _patched = true;
    // The write and
    // fd side of the main thread. Without these, syncIoMs counts only the read half of a
    // main-thread block — appendFileSync/writeSync/fsyncSync/renameSync/mkdirSync/... were
    // invisible. `_wrap` skips a name this Node's fs does not export.
    for (const n of [
      'readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'realpathSync', 'writeFileSync', 'readlinkSync', 'openSync',
      'appendFileSync', 'writeSync', 'readSync', 'fsyncSync', 'fdatasyncSync', 'renameSync', 'mkdirSync', 'unlinkSync', 'closeSync',
      'ftruncateSync', 'copyFileSync', 'rmSync',
    ]) {
      _wrap(fs, n);
    }
    // realpathSync.native is a hot path (it's its own function on the wrapper now).
    try { if (fs.realpathSync && typeof fs.realpathSync.native === 'function') _wrap(fs.realpathSync, 'native', 'realpathSync.native'); } catch {}
    for (const n of ['spawnSync', 'execSync', 'execFileSync']) { _wrap(child_process, n); }
  }
  if (_enabled) {
    console.warn(`[fsio-census] ARMED (${reason}) — timing synchronous fs/child_process syscalls; `
      + `budget=${BUDGET_MS}ms stackThreshold=${STACK_MS}ms. GET /api/diagnostics/fs-census to read.`);
  }
  return true;
}

// Test/diagnostic helper: whether the sampling mode (deliverable 3, independent of
// DEV_CTM_PORT) is armed.
function isSampleEnabled() { return _sampleEnabled; }

function getTripwireTop({ limit = 100 } = {}) {
  const top = [..._tripwireByContext.values()]
    .map((stats) => ({
      fn: stats.fn,
      context: stats.context,
      count: stats.count,
      sumMs: +stats.sumMs.toFixed(1),
      maxMs: +stats.maxMs.toFixed(1),
      avgMs: stats.count ? +(stats.sumMs / stats.count).toFixed(2) : 0,
      lastAt: stats.lastAt,
      // The caller `file:line:col` for this fn × context key, refreshed at most once
      // per OWNER_REFRESH_MS. null until a capture lands (or when no in-repo frame exists).
      owner: stats.owner ?? null,
      ownerAt: stats.ownerAt ?? null,
    }))
    .sort((a, b) => b.sumMs - a.sumMs)
    .slice(0, Math.max(1, Math.min(TRIPWIRE_MAX_KEYS, Number(limit) || 100)));
  return {
    enabled: _tripwireEnabled,
    censusEnabled: _enabled,
    sinceMs: _startedAt ? Date.now() - _startedAt : 0,
    maxEntries: TRIPWIRE_MAX_KEYS,
    top,
    // Last 20 per-tick sync-I/O budget rows (see _accountBudgetTick) — surfaced
    // regardless of `limit` above (this is a small, separately-capped ring, not the
    // per-(fn,context) tripwire table `top` slices).
    budget: getBudgetLog(),
  };
}

function getCensus({ limit = 60 } = {}) {
  const sites = [..._bySite.values()]
    .map((s) => ({ ...s, sumMs: +s.sumMs.toFixed(1), maxMs: +s.maxMs.toFixed(1) }))
    .sort((a, b) => b.sumMs - a.sumMs)
    .slice(0, Math.max(1, limit));
  const byFn = [..._byFn.entries()]
    .map(([fn, s]) => ({ fn, count: s.count, sumMs: +s.sumMs.toFixed(1), maxMs: +s.maxMs.toFixed(1) }))
    .sort((a, b) => b.sumMs - a.sumMs);
  return {
    enabled: _enabled,
    armedReason: _armedReason,
    sinceMs: _startedAt ? Date.now() - _startedAt : 0,
    budgetMs: BUDGET_MS,
    stackThresholdMs: STACK_MS,
    budgetWarnings: _budgetWarnings,
    byFn,
    topSites: sites,
  };
}

function isEnabled() { return _enabled; }

module.exports = {
  arm, getCensus, getTripwireTop, getBudgetLog, isEnabled, isSampleEnabled, SAMPLE_MIN_MS, SAMPLE_MAX_EVENTS_PER_MIN,
  // Test-only hooks (overhead/cap microbenches) — same pattern as the other
  // lib/*.js `_internal` exports; not part of the public diagnostic surface.
  _internal: {
    recordSample: _recordSample,
    wrap: _wrap,
    // Mechanism seams: a deterministic (no-clock) assertion surface.
    sanitizeOwnerFromStack: _sanitizeOwner,
    ownerCaptureCount: () => _ownerCaptureCount,
    resetOwnerCaptureCount: () => { _ownerCaptureCount = 0; },
    // Test seams: the tripwire's own capture counter, and injectors for its clock and
    // capture function (a test advances the clock; another substitutes a throwing capture).
    tripwireOwnerCaptureCount: () => _tripwireOwnerCaptureCount,
    resetTripwireOwnerCaptureCount: () => { _tripwireOwnerCaptureCount = 0; },
    setNow: (fn) => { _nowFn = typeof fn === 'function' ? fn : Date.now; },
    resetNow: () => { _nowFn = Date.now; },
    setTripwireOwnerCapture: (fn) => { _tripwireOwnerCapture = typeof fn === 'function' ? fn : null; },
    OWNER_REFRESH_MS,
    // The pure arming predicate, exposed so a test can prove the call-site census
    // gate is unchanged (still requires DEV_CTM_PORT + CTM_FS_CENSUS=1) without a child process.
    shouldArm: _shouldArm,
    SAMPLE_WINDOW_MS,
    resetSampleWindow: () => { _sampleWindowStart = 0; _sampleWindowCount = 0; },
    // Budget-tick accounting, exposed for a fake-clock unit test (see
    // tests/sync-io-census-budget.test.js) — pure given its own `nowFn` param.
    accountBudgetTick: _accountBudgetTick,
    BUDGET_TICK_MS,
    BUDGET_THROTTLE_MS,
    resetBudget: () => { _tickAccumByContext.clear(); _budgetLastReportAt.clear(); _budgetLog.length = 0; },
  },
};
