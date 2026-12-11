'use strict';

// A passive census of every
// child process CTM spawns -- WHICH command, and WHICH call site asked for it. The hub spawns
// children constantly (mostly git) through many wrapper files across more than one thread;
// nothing told us which call site produced them.
//
// Built on Node's `diagnostics_channel` 'child_process' channel. On the pinned Node (v25.2.1)
// that channel fires for the async spawn/execFile/exec paths and NOT for the synchronous
// spawnSync/execFileSync pair -- a known, documented gap. Channels are PER THREAD:
// a main-thread subscriber never sees a Worker's spawns, so workers/worktree-worker.js
// installs its own copy and reports it through its existing status().
//
// MEASUREMENT ONLY. Nothing here changes a spawn, its arguments, its environment or its
// lifetime -- the subscriber only attaches `once` listeners and reads what Node already
// publishes. The subscriber runs synchronously INSIDE the caller's spawn call, so a stack
// captured there names the caller. The one exception is a wrapper that QUEUES the call before
// spawning (the git probe semaphore, git-utils.js): the stack then holds only the queue's
// release path, and the site degrades to `queued:<wrapper>` rather than a real call site.

const path = require('node:path');
const diagnosticsChannel = require('node:diagnostics_channel');
const { performance } = require('node:perf_hooks');
const { boolFlag } = require('./env-flags');

const ROOT = path.resolve(__dirname, '..');

// The spawn wrappers themselves. A frame in one of these is not "the call site"; the first
// frame OUTSIDE them is. Keyed by path relative to the packages/ctm root so the same
// list works for the root-level git-utils.js and the lib/ helpers.
const WRAPPER_FILES = new Set([
  'git-utils.js',
  'lib/git-status.js',
  'lib/git-status-v2.js',
  'lib/worktree-git-observation.js',
  'lib/worktree-divergence.js',
  'lib/version-info.js',
  'lib/fleet-update.js',
  'lib/fleet-hub.js',
  'lib/api/landing.js',
  // The spawn broker's server-side half. A call that
  // goes through process-launch.js is still "a spawn by the caller two frames up", so both files
  // are skipped when naming the site.
  'lib/process-launch.js',
  'lib/spawn-broker-client.js',
  // The hermetic test runner preloads this guard, which wraps child_process.spawn/execFile/... so
  // under tests it sits between every caller and node:child_process. Not loaded in production.
  'lib/hermetic-agent-child-process-preload.js',
]);
const SELF_BASENAME = 'spawn-attribution.js';
const PER_MINUTE_WINDOW = 60;
const STACK_LIMIT = 40;
// A native launch whose synchronous
// spawn()/execFile() call blocked the main thread for at least this long is worth a log line;
// repeats from the same site are collapsed for a minute so a burst cannot flood the journal.
const SYNC_LOG_THRESHOLD_MS = 100;
const SYNC_LOG_INTERVAL_MS = 60_000;

const _perfAttributionOn = () => boolFlag('CTM_PERF_ATTRIBUTION', true);

let _installed = false;
let _state = createState(null);
// The synchronous time of a native launch, reported by lib/process-launch.js immediately
// after its spawn()/execFile() call returns. Keyed by the child object the call produced, because
// that is the SAME object the diagnostics-channel subscriber sees -- so the value lands on the one
// row the census already owns instead of a second, double-counted row.
const _pendingSync = new WeakMap();
// The children the channel subscriber has already claimed (it records them on 'close'). A native
// launch that reached node's own child_process is in here; one that did not (a stubbed/absent
// child_process in a test or CLI process) is not, and process-launch records it itself.
const _seenByChannel = new WeakSet();
const _lastSyncLogAt = new Map();

function createState(thread) {
  return {
    thread,
    since: Date.now(),
    total: { count: 0, wallMs: 0, failed: 0, brokered: 0 },
    byKey: new Map(),
    perMinute: new Map(),
  };
}

// `    at fn (file:line:col)` / `    at async file:line:col` / `    at file:line:col`.
function parseFrame(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('at ')) return null;
  let body = trimmed.slice(3).trim();
  if (body.startsWith('async ')) body = body.slice(6).trim();
  const open = body.lastIndexOf('(');
  if (open !== -1 && body.endsWith(')')) body = body.slice(open + 1, -1);
  const match = body.match(/^(.*):(\d+):(\d+)$/);
  if (!match) return null;
  return { file: match[1], line: Number(match[2]) };
}

function relativeToRoot(file) {
  if (file.startsWith('node:')) return null;
  return path.relative(ROOT, file).split(path.sep).join('/');
}

// Called synchronously by the channel publish, i.e. inside the spawn call itself. The
// stack-depth bump is temporary and restored in `finally` so it cannot leak into the caller.
function captureSite() {
  const previousLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = STACK_LIMIT;
  let stack = '';
  try {
    stack = new Error().stack || '';
  } finally {
    Error.stackTraceLimit = previousLimit;
  }
  const lines = stack.split('\n').slice(1);
  let firstWrapper = null;
  for (const line of lines) {
    const frame = parseFrame(line);
    if (!frame) continue;
    if (frame.file.startsWith('node:')) continue;
    if (frame.file.includes(SELF_BASENAME)) continue;
    const rel = relativeToRoot(frame.file);
    if (rel === null) continue;
    if (WRAPPER_FILES.has(rel)) {
      if (firstWrapper === null) firstWrapper = rel;
      continue;
    }
    return `${rel}:${frame.line}`;
  }
  return firstWrapper === null ? 'queued:unknown' : `queued:${path.basename(firstWrapper)}`;
}

// `git --no-optional-locks -C /x status --porcelain` -> `git status`; `-C`/`-c` consume the
// value that follows them, every other `-`-prefixed token is a flag and is skipped.
function gitLabel(args) {
  for (let i = 1; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '-C' || arg === '-c') {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return `git ${arg}`;
  }
  return 'git';
}

// `node /…/bin/land.js status --json` -> `node land.js status`.
function nodeLabel(args) {
  const positional = [];
  for (let i = 1; i < args.length && positional.length < 2; i += 1) {
    const arg = String(args[i]);
    if (arg.startsWith('-')) continue;
    positional.push(arg);
  }
  if (positional.length === 0) return 'node';
  const first = path.basename(positional[0]);
  return positional.length > 1 ? `node ${first} ${positional[1]}` : `node ${first}`;
}

function labelFor(spawnargs) {
  if (!Array.isArray(spawnargs) || spawnargs.length === 0) return 'unknown';
  const base = path.basename(String(spawnargs[0] || ''));
  if (base === 'git') return gitLabel(spawnargs);
  if (/^node/.test(base)) return nodeLabel(spawnargs);
  return base || 'unknown';
}

function record(label, site, wallMs, failed, syncMs = 0, syncMaxMs = 0) {
  const key = `${label}|${site}`;
  let entry = _state.byKey.get(key);
  if (entry === undefined) {
    entry = { label, site, count: 0, wallMs: 0, syncMs: 0, syncMaxMs: 0, failed: 0 };
    _state.byKey.set(key, entry);
  }
  entry.count += 1;
  entry.wallMs += wallMs;
  entry.syncMs += syncMs;
  if (syncMaxMs > entry.syncMaxMs) entry.syncMaxMs = syncMaxMs;
  if (failed) entry.failed += 1;
  _state.total.count += 1;
  _state.total.wallMs += wallMs;
  if (failed) _state.total.failed += 1;
  const minute = Math.floor(Date.now() / 60_000);
  _state.perMinute.set(minute, (_state.perMinute.get(minute) || 0) + 1);
  if (_state.perMinute.size > PER_MINUTE_WINDOW) {
    const cutoff = minute - PER_MINUTE_WINDOW;
    for (const bucket of _state.perMinute.keys()) {
      if (bucket < cutoff) _state.perMinute.delete(bucket);
    }
  }
}

function onChild(message) {
  try {
    const child = message && message.process;
    if (!child || typeof child.once !== 'function') return;
    // Claim this child BEFORE process-launch reports its sync time -- the report is a
    // synchronous continuation of the same call, so the claim is always visible by then.
    _seenByChannel.add(child);
    const site = captureSite();
    const startedAt = performance.now();
    // Each child is counted EXACTLY once, on 'close', which fires for every child, a spawn that
    // never started (ENOENT) included; spawnargs is populated by then. 'spawn' marks success.
    // An 'error' listener is NEVER added: one would silently absorb a spawn error the caller left
    // unhandled (EventEmitter throws on an 'error' with no listener), changing behaviour.
    let spawned = false;
    child.once('spawn', () => { spawned = true; });
    child.once('close', () => {
      let label = 'unknown';
      try {
        label = labelFor(child.spawnargs);
      } catch {
        /* expected: label is best-effort; 'unknown' is still a usable bucket */
      }
      // The sync time process-launch measured for this exact child, if it was a native
      // launch (a brokered call never reaches node's child_process, so it has none -> 0).
      const sync = _pendingSync.get(child);
      record(
        label,
        site,
        spawned ? Math.max(0, performance.now() - startedAt) : 0,
        !spawned,
        sync ? sync.sum : 0,
        sync ? sync.max : 0,
      );
    });
  } catch {
    /* expected: attribution must never break a spawn */
  }
}

// The spawn broker's calls never reach the diagnostics channel (the broker process does the
// spawning), so process-launch.js reports them here. Same counting shape as onChild, plus
// total.brokered; `site` is the stack captured synchronously at the call site, because by the
// time the result arrives the caller's frames are gone from the async continuation.
function noteBrokered({ file, args, wallMs, failed, site } = {}) {
  try {
    const spawnargs = [file, ...(Array.isArray(args) ? args : [])];
    const label = labelFor(spawnargs);
    record(label, typeof site === 'string' && site ? site : captureSite(), wallMs, failed);
    _state.total.brokered += 1;
  } catch {
    /* expected: attribution must never break a spawn */
  }
}

// One `[spawn-sync]` line per site per minute, using the repo's `console.warn`
// convention (lib/process-launch.js's `[spawn-broker]` line). `site` is the rate-limit key.
function maybeLogSync(label, site, syncMs) {
  const now = Date.now();
  const last = _lastSyncLogAt.get(site) || 0;
  if (now - last < SYNC_LOG_INTERVAL_MS) return;
  _lastSyncLogAt.set(site, now);
  console.warn(`[spawn-sync] ${label} site=${site} syncMs=${Math.round(syncMs)}`);
}

// `lib/process-launch.js` reports the synchronous time its native
// spawn()/execFile() call blocked, for the fallback (runNative) and the native path of
// spawnStreaming. `child` is the object that call produced, so when the diagnostics-channel
// subscriber owns the row the value is attached to it (via _pendingSync) instead of starting a
// second row; with no subscriber (a CLI/test process running a stubbed child_process) the row is
// recorded here, so the measurement is never silently lost.
function noteNativeSync({ child, file, args, syncMs } = {}) {
  try {
    const ms = Number.isFinite(syncMs) && syncMs > 0 ? syncMs : 0;
    const spawnargs = [file, ...(Array.isArray(args) ? args : [])];
    const label = labelFor(spawnargs);
    const site = captureSite();
    if (ms >= SYNC_LOG_THRESHOLD_MS) maybeLogSync(label, site, ms);
    if (child && typeof child === 'object') {
      const previous = _pendingSync.get(child);
      _pendingSync.set(child, { sum: (previous ? previous.sum : 0) + ms, max: Math.max(previous ? previous.max : 0, ms) });
      if (_seenByChannel.has(child)) return;
    }
    record(label, site, 0, false, ms, ms);
  } catch {
    /* expected: attribution must never break a spawn */
  }
}

// install({ thread }) -> boolean. Idempotent per thread: the module is loaded once per thread
// (a Worker gets its own copy), so a second call in the same thread is a no-op. Returns false
// when CTM_PERF_ATTRIBUTION is off, in which case nothing is subscribed and nothing records.
function install(options = {}) {
  try {
    if (!_perfAttributionOn()) return false;
    const thread = options && options.thread ? String(options.thread) : 'main';
    _state.thread = thread;
    if (_installed) return true;
    _installed = true;
    _state.since = Date.now();
    diagnosticsChannel.subscribe('child_process', onChild);
    return true;
  } catch {
    /* expected: attribution must never break boot */
    return false;
  }
}

function snapshot() {
  const byKey = {};
  for (const [key, entry] of _state.byKey) byKey[key] = { ...entry };
  const perMinute = [..._state.perMinute.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(-PER_MINUTE_WINDOW)
    .map(([minute, count]) => ({ minute, count }));
  return {
    thread: _state.thread,
    since: _state.since,
    total: { ..._state.total },
    byKey,
    perMinute,
  };
}

function _resetForTests() {
  if (_installed) {
    try {
      diagnosticsChannel.unsubscribe('child_process', onChild);
    } catch {
      /* expected: an already-removed subscriber is not an error */
    }
  }
  _installed = false;
  _state = createState(null);
  _lastSyncLogAt.clear();
}

module.exports = { install, snapshot, captureSite, noteBrokered, noteNativeSync, _resetForTests };
