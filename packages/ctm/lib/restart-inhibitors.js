'use strict';

// The restart-inhibitor
// registry — the systemd-inhibitor model ("what/who/why", released when the holder dies, a
// `--list`) re-implemented as a plain JSON file registry, because systemd's mechanism covers
// shutdown/sleep only, is Linux only, and can never cover a CTM restart.
//
// An inhibitor is a JSON file:
//   { v:1, id:"inh_<16 hex>", scopes:[…], reason:"…",
//     holder:{ pid, start_token, host, cmd }, session_id, created_at, renewed_at, expires_at }
// It is LIVE iff its holder PID is alive with the SAME start token AND now < expires_at.
// `expires_at` is mandatory, ≤ 24 h, renewable only by the live holder.
//
// The registry lives OUTSIDE the data dir
// so declaring a hold never
// trips the external data-dir readers (the Memda stage loop) whose refusal this whole design exists
// to stop. Nothing here ever writes under the data dir.
//
// Env is a PARAMETER (`registryDir({ env })`), so this module holds no raw `process.env.CTM_*`
// read of its own (tools/flag-lint.js); the CLI passes `process.env` in.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWriteFileSync } = require('../atomic-write');
const { getDataDir } = require('./data-dir');
const procInfo = require('@memda/shared/platform/proc-info');

const SCOPES = Object.freeze(['restart', 'build', 'memda']);
const MAX_HOLD_MS = 24 * 60 * 60 * 1000; // no hold can pin a box for more than 24 h
const DEFAULT_HOLD_MS = 6 * 60 * 60 * 1000; // the `run` default
const RENEW_INTERVAL_MS = 10 * 60 * 1000; // `run` renews the hold every 10 min
const FORMAT_VERSION = 1;
const ID_RE = /^inh_[0-9a-f]{16}$/;

// The registry root for a data dir. `CTM_RESTART_INHIBITOR_DIR` wins when set; otherwise the
// key is the first 12 hex of sha256 of the RESOLVED data dir, so a dev instance (its own
// CTM_DATA_DIR) gets its own registry and two data dirs never share one.
function registryDir({ env = process.env, dataDir = getDataDir() } = {}) {
  const override = env ? env.CTM_RESTART_INHIBITOR_DIR : '';
  const trimmed = override == null ? '' : String(override).trim();
  if (trimmed) return path.resolve(trimmed);
  const stateHome = env && env.XDG_STATE_HOME && String(env.XDG_STATE_HOME).trim()
    ? String(env.XDG_STATE_HOME).trim()
    : path.join(os.homedir(), '.local', 'state');
  const key = crypto.createHash('sha256').update(path.resolve(dataDir)).digest('hex').slice(0, 12);
  return path.join(stateHome, 'ctm-memda', 'restart-inhibitors', key);
}

// The file a given id owns inside a registry dir.
function entryPath(dir, id) {
  return path.join(dir, `${id}.json`);
}

// A holder identity: the process's pid plus its kernel start token, so a REUSED pid (a different
// process lifetime) is not mistaken for the holder. The token comes from the platform seam
// (packages/shared/platform/proc-info.js): `ticks:<n>` on Linux, `lstart:<epoch>` on darwin. `null` means
// "not this platform / unreadable" and is stored as-is.
function selfHolder({ pid = process.pid, cmd = process.argv.join(' ') } = {}) {
  return { pid, start_token: procInfo.readProcessStartTimeSync(pid), host: os.hostname(), cmd };
}

function newId() {
  return `inh_${crypto.randomBytes(8).toString('hex')}`;
}

function normalizeScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) throw new TypeError('scopes must be a non-empty array');
  const out = [];
  for (const scope of scopes) {
    if (!SCOPES.includes(scope)) throw new TypeError(`unknown scope: ${scope}`);
    if (!out.includes(scope)) out.push(scope);
  }
  return out;
}

function normalizeHolder(holder) {
  if (!holder || typeof holder !== 'object') throw new TypeError('holder must be an object');
  const pid = Number(holder.pid);
  if (!Number.isInteger(pid) || pid <= 0) throw new TypeError('holder.pid must be a positive integer');
  return {
    pid,
    start_token: holder.start_token == null ? null : String(holder.start_token),
    host: holder.host == null ? os.hostname() : String(holder.host),
    cmd: holder.cmd == null ? '' : String(holder.cmd),
  };
}

function assertHoldMs(holdMs) {
  if (!Number.isFinite(holdMs) || holdMs <= 0) throw new TypeError('holdMs must be a positive number');
  if (holdMs > MAX_HOLD_MS) throw new TypeError(`holdMs exceeds the ${MAX_HOLD_MS} ms (24 h) maximum`);
}

function writeEntrySync(dir, inhibitor) {
  fs.mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(entryPath(dir, inhibitor.id), `${JSON.stringify(inhibitor)}\n`);
}

/**
 * Create a hold owned by `holder` (default: this process). Writes `<dir>/<id>.json` atomically.
 * Throws TypeError on an unknown scope, empty reason, holdMs > MAX_HOLD_MS, or an unreadable holder
 * start token.
 * @returns {object} the inhibitor
 */
function acquire({ scopes, reason, holdMs = DEFAULT_HOLD_MS, sessionId = null, holder = selfHolder(), dir = registryDir(), now = Date.now() } = {}) {
  const scopeList = normalizeScopes(scopes);
  if (typeof reason !== 'string' || reason.trim() === '') throw new TypeError('reason must be a non-empty string');
  assertHoldMs(holdMs);
  const normalized = normalizeHolder(holder);
  // A null start token can never equal a live process's token, so an entry written with one could
  // never read `live`: writing it silently would let the caller believe it holds a hold no
  // door can honour. Refuse instead.
  if (normalized.start_token == null) {
    throw new TypeError('holder start token unreadable: a hold that can never read live is refused');
  }
  const stamp = new Date(now).toISOString();
  const inhibitor = {
    v: FORMAT_VERSION,
    id: newId(),
    scopes: scopeList,
    reason: reason.trim(),
    holder: normalized,
    session_id: sessionId == null ? null : String(sessionId),
    created_at: stamp,
    renewed_at: stamp,
    expires_at: new Date(now + holdMs).toISOString(),
  };
  writeEntrySync(dir, inhibitor);
  return inhibitor;
}

// Parse one entry from its raw bytes. Returns `{ entry }` or `{ invalid:true, error }` — never throws.
function parseEntry(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { invalid: true, error: `malformed JSON: ${(error && error.message) || error}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { invalid: true, error: 'not a JSON object' };
  if (parsed.v !== FORMAT_VERSION) return { invalid: true, error: `unsupported version: ${JSON.stringify(parsed.v)}` };
  if (typeof parsed.id !== 'string' || !ID_RE.test(parsed.id)) return { invalid: true, error: 'invalid id' };
  if (!Array.isArray(parsed.scopes) || parsed.scopes.length === 0) return { invalid: true, error: 'invalid scopes' };
  if (!parsed.holder || typeof parsed.holder !== 'object' || !Number.isInteger(parsed.holder.pid) || parsed.holder.pid <= 0) {
    return { invalid: true, error: 'invalid holder' };
  }
  if (typeof parsed.expires_at !== 'string' || Number.isNaN(Date.parse(parsed.expires_at))) {
    return { invalid: true, error: 'invalid expires_at' };
  }
  return { entry: parsed };
}

function readEntrySync(dir, id) {
  let raw;
  try {
    raw = fs.readFileSync(entryPath(dir, id), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { missing: true };
    return { unreadable: true, error: String((error && error.message) || error) };
  }
  return parseEntry(raw);
}

/**
 * Extend expires_at to min(now+holdMs, now+MAX_HOLD_MS). Refuses (returns {ok:false, reason}) unless
 * the caller's pid+start_token equal the stored holder.
 */
function renew(id, { holdMs = DEFAULT_HOLD_MS, holder = selfHolder(), dir = registryDir(), now = Date.now() } = {}) {
  assertHoldMs(holdMs);
  const read = readEntrySync(dir, id);
  if (read.missing) return { ok: false, reason: 'missing' };
  if (read.unreadable) return { ok: false, reason: 'unreadable' };
  if (read.invalid) return { ok: false, reason: 'invalid' };
  const entry = read.entry;
  const caller = normalizeHolder(holder);
  if (entry.holder.pid !== caller.pid || entry.holder.start_token !== caller.start_token) return { ok: false, reason: 'not_holder' };
  const next = {
    ...entry,
    renewed_at: new Date(now).toISOString(),
    expires_at: new Date(now + Math.min(holdMs, MAX_HOLD_MS)).toISOString(),
  };
  writeEntrySync(dir, next);
  return { ok: true, inhibitor: next };
}

/** Remove the file if the caller is the holder (or `force:true` for the CLI's `release --force`). */
function release(id, { holder = selfHolder(), force = false, dir = registryDir() } = {}) {
  const read = readEntrySync(dir, id);
  if (read.missing) return { ok: false, reason: 'missing' };
  if (read.unreadable) return { ok: false, reason: 'unreadable' };
  if (read.invalid) return { ok: false, reason: 'invalid' };
  if (!force) {
    const caller = normalizeHolder(holder);
    if (read.entry.holder.pid !== caller.pid || read.entry.holder.start_token !== caller.start_token) {
      return { ok: false, reason: 'not_holder' };
    }
  }
  try {
    fs.unlinkSync(entryPath(dir, id));
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true };
    return { ok: false, reason: 'unlink_failed', error: String((error && error.message) || error) };
  }
  return { ok: true };
}

// The default liveness reader: the CURRENT start token of `pid`, or null when the pid is gone or
// unreadable. Its comparison against a stored `holder.start_token` is the whole liveness test.
async function defaultIsAlive(pid) {
  return procInfo.readProcessStartTime(pid);
}

// The SYNCHRONOUS twin of `defaultIsAlive`: the same liveness test, read without awaiting
// (packages/shared/platform/proc-info.js#readProcessStartTimeSync). The restart doors are synchronous by
// contract -- server/parts/52-restart-guard.js#restartCtmInProcess is read straight off its return
// value by lib/self-restart-watchdog.js, and lib/api/worktrees.js#apiRestartMemda reaches its
// supervisor in the SAME tick -- so a door must be able to decide a refusal without a promise.
function defaultIsAliveSync(pid) {
  return procInfo.readProcessStartTimeSync(pid);
}

// Classify one parsed entry: live / stale / expired. `currentToken` is the holder pid's CURRENT
// start token (null ⇒ the pid is gone ⇒ holder_exit; a different token ⇒ pid_reused).
function classifyEntry(entry, currentToken, now) {
  if (currentToken == null) return { state: 'stale', stale_reason: 'holder_exit' };
  if (currentToken !== entry.holder.start_token) return { state: 'stale', stale_reason: 'pid_reused' };
  if (now >= Date.parse(entry.expires_at)) return { state: 'expired' };
  return { state: 'live' };
}

/**
 * Read every entry; never throws on a malformed file (reports it as {state:'invalid', file, error}).
 * @returns {Promise<Array<object>>} each entry decorated with `state` (+ `stale_reason`) or `{state:'invalid'}`
 */
async function list({ dir = registryDir(), now = Date.now(), isAlive = defaultIsAlive } = {}) {
  // The FILE reads are synchronous on purpose: the abuse meta-test budgets a tight sub-50 ms
  // window, and an async `Promise.all(fsp.readFile)` over many files spends far longer contending
  // for libuv's 4-thread pool than the same count of readFileSync calls.
  // A registry normally holds a handful of files; this is a bounded door check, not a hot path.
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    // An ABSENT dir is "no holds"; an UNREADABLE one (ENOTDIR/EACCES/…) is a fault, and reading it
    // as "no holds" would silently let a restart through. Report it as one invalid entry.
    return [{ state: 'invalid', file: dir, error: `registry unreadable: ${(error && error.message) || error}` }];
  }
  const readings = names
    .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
    .map((name) => {
      const file = path.join(dir, name);
      let raw;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch (error) {
        return { invalid: true, file, error: `unreadable: ${(error && error.message) || error}` };
      }
      const parsed = parseEntry(raw);
      if (parsed.invalid) return { invalid: true, file, error: parsed.error };
      return { entry: parsed.entry, file };
    });
  return Promise.all(readings.map(async (reading) => {
    if (reading.invalid) return { state: 'invalid', file: reading.file, error: reading.error };
    let currentToken = null;
    try {
      currentToken = await isAlive(reading.entry.holder.pid);
    } catch (error) {
      currentToken = null; // expected: a throwing liveness reader is read as "gone", never propagated
      void error;
    }
    return { ...reading.entry, file: reading.file, ...classifyEntry(reading.entry, currentToken, now) };
  }));
}

/**
 * The SYNCHRONOUS twin of `list`: the same file set (`*.json`, no dotfiles), the same
 * `parseEntry` validation and the same `classifyEntry` classification, returned in the same order --
 * only the per-pid start-token read is synchronous (`defaultIsAliveSync`). There is exactly ONE
 * classifier: `list` and `listSync` share parseEntry/classifyEntry, and `covering` and `coveringSync`
 * share the covering predicate below, so the async and sync readers can never drift.
 *
 * The file reads are synchronous for the reason `list` documents: a BOUNDED door check over a handful
 * of files (each well under 1 KiB), never a hot path -- it runs only inside a restart-door admission
 * or the 30 s-TTL update gate, and is never reached from an ordinary request handler.
 *
 * @returns {Array<object>} the exact array `list` resolves to: each entry decorated with `state`
 *   (+ `stale_reason`) and `file`, or `{state:'invalid', file, error}` for an unreadable entry/registry
 */
function listSync({ dir = registryDir(), now = Date.now(), isAlive = defaultIsAliveSync } = {}) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    // An ABSENT dir is "no holds"; an UNREADABLE one (ENOTDIR/EACCES/…) is a fault, and reading it
    // as "no holds" would silently let a restart through. Report it as one invalid entry.
    return [{ state: 'invalid', file: dir, error: `registry unreadable: ${(error && error.message) || error}` }];
  }
  return names
    .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
    .map((name) => {
      const file = path.join(dir, name);
      let raw;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch (error) {
        return { state: 'invalid', file, error: `unreadable: ${(error && error.message) || error}` };
      }
      const parsed = parseEntry(raw);
      if (parsed.invalid) return { state: 'invalid', file, error: parsed.error };
      let currentToken = null;
      try {
        currentToken = isAlive(parsed.entry.holder.pid);
      } catch (error) {
        currentToken = null; // expected: a throwing liveness reader is read as "gone", never propagated
        void error;
      }
      return { ...parsed.entry, file, ...classifyEntry(parsed.entry, currentToken, now) };
    });
}

/** The scopes a door wants: `restart` for a CTM restart, `memda` for a Memda one, plus `build` when
 * the restart would boot onto a DIFFERENT build, and `true` is `buildChange`. */
function wantedScopes(restart = {}) {
  const wanted = restart.kind === 'ctm' ? ['restart'] : ['memda'];
  if (restart.buildChange) wanted.push('build');
  return wanted;
}

/** The ONE covering predicate, shared by `covering` and `coveringSync` so the two can never disagree
 * about what "covers" means: live, scope-intersecting, and not a session-tied hold whose
 * survival is PROVEN. */
function coversRestart(entry, wanted, survivalProven) {
  if (entry.state !== 'live') return false;
  if (!Array.isArray(entry.scopes) || !entry.scopes.some((scope) => wanted.includes(scope))) return false;
  if (entry.session_id && survivalProven(entry.session_id) === true) return false;
  return true;
}

/**
 * The verdict a door asks. `restart`: {kind:'ctm'|'memda', buildChange:boolean}. Covers = live AND
 * (scopes ∩ wanted) ≠ ∅, where wanted = kind==='ctm' ? ['restart'] : ['memda'], plus 'build' when
 * buildChange. Session-tied entries are dropped when survivalProven(sessionId) === true.
 */
async function covering(restart = {}, { dir = registryDir(), now = Date.now(), survivalProven = () => false, isAlive = defaultIsAlive } = {}) {
  const entries = await list({ dir, now, isAlive });
  return entries.filter((entry) => coversRestart(entry, wantedScopes(restart), survivalProven));
}

/**
 * The SYNCHRONOUS twin of `covering`, for the restart doors (see `defaultIsAliveSync`). Same `restart`
 * argument, same options, same verdict -- it just does not await.
 *
 * @returns {Array<object>} the covering entries, exactly as `covering` resolves them
 */
function coveringSync(restart = {}, { dir = registryDir(), now = Date.now(), survivalProven = () => false, isAlive = defaultIsAliveSync } = {}) {
  const entries = listSync({ dir, now, isAlive });
  return entries.filter((entry) => coversRestart(entry, wantedScopes(restart), survivalProven));
}

module.exports = {
  SCOPES,
  MAX_HOLD_MS,
  DEFAULT_HOLD_MS,
  RENEW_INTERVAL_MS,
  registryDir,
  entryPath,
  selfHolder,
  acquire,
  renew,
  release,
  list,
  listSync,
  covering,
  coveringSync,
};
