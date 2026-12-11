'use strict';
// `land hold` /
// `land resume` — pause the landing queue without editing the gate policy.
//
// A hold is a QUEUE state, never a gate change. It stops the runner from STARTING a train; a
// train already gating is not interrupted — its verdict is applied and recorded exactly as it would
// be without a hold. The sync lane keeps running unless the hold asked for `--include-sync`, so one
// operator pausing the batch queue can never freeze origin (the sync job is the job that publishes).
//
// The record is `<landing dir>/hold.json` — the same directory, the same tmp+rename atomic writer and
// the same `contract` stamp as every other file the queue owns (`state.js`). Nothing here reads
// git, spawns a process, or knows about a job beyond the one exemption.
//
// `until` is an EXPIRY, not a deletion: expired holds read as "no hold" but stay on disk, so
// `land status`/a reader can still see who paused the queue and for how long. Only `land resume`
// deletes the file.

const fs = require('fs');
const os = require('os');
const path = require('path');

const state = require('./state');
const queue = require('./queue');
// The one truthiness reader (lib/env-flags.js): a raw `process.env.CTM_*` read here would be a new
// flag-lint occurrence outside the module that owns flag parsing.
const { strFlag } = require('../env-flags');

const FILE = 'hold.json';
// `--until 45s | 30m | 4h | 2d`, or a bare number of seconds; anything else is parsed as a timestamp.
const DURATION_RE = /^(\d+)([smhd])?$/;
const UNIT_MS = Object.freeze({ s: 1000, m: 60000, h: 3600000, d: 86400000 });

function holdFile(root) {
  return path.join(root, FILE);
}

// `usage`: land.js's `reportFailure` prints the usage block and exits 2 for this code, exactly as a
// bad flag does — an operator typo must not silently become "a hold that never expires".
function usageError(message) {
  const error = new Error(message);
  error.code = 'usage';
  return error;
}

// The identity a hold is recorded under: the CTM session when there is one, else the OS user.
function defaultBy() {
  const session = strFlag('CTM_SESSION_ID');
  if (session) return session;
  try {
    return os.userInfo().username;
  } catch (error) {
    /* expected: a container with no passwd entry for this uid — the hold is still attributed, to
       whatever the environment names, rather than failing to record at all */
    return strFlag('USER') || 'unknown';
  }
}

// `null` = no expiry. A duration is relative to `nowMs`; a timestamp is taken verbatim. An
// unparseable value throws (exit 2) rather than becoming an open-ended hold by accident.
function normalizeUntil(value, nowMs = Date.now()) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  const duration = DURATION_RE.exec(text);
  if (duration) {
    const ms = Number(duration[1]) * (UNIT_MS[duration[2]] || UNIT_MS.s);
    if (ms > 0) return new Date(nowMs + ms).toISOString();
  }
  const parsed = Date.parse(text);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  throw usageError(`--until ${JSON.stringify(value)} is not an ISO timestamp or a duration like 30m`);
}

// `raw` → the active record, or null. An `until` at or before `nowMs` is no hold at all.
function normalizeRecord(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  // A record this build does not speak is not a hold it may act on — the same refusal every
  // other state file makes. It reads as "no hold" rather than throwing, so a stray or newer file can
  // never wedge the queue; `land resume` removes it.
  if (raw.contract !== state.CONTRACT) return null;
  if (typeof raw.by !== 'string' || !raw.by || typeof raw.since !== 'string') return null;
  const until = raw.until === undefined ? null : raw.until;
  if (until !== null) {
    if (typeof until !== 'string') return null;
    const at = Date.parse(until);
    if (!Number.isFinite(at) || at <= nowMs) return null;
  }
  return {
    contract: raw.contract,
    by: raw.by,
    reason: typeof raw.reason === 'string' && raw.reason ? raw.reason : null,
    since: raw.since,
    until,
    includeSync: raw.includeSync === true,
  };
}

// The active hold record, or null. `nowMs` is injectable so a test can decide the clock rather than
// wait for it. A read error is "no hold" (state.readJsonSafe), never a throw: this runs in
// the runner's drain loop, where an unreadable advisory file must not stop every landing.
function readHold(root, nowMs = Date.now()) {
  return normalizeRecord(state.readJsonSafe(holdFile(root)), nowMs);
}

// Take (or replace) the hold. Written under the queue mutex and tmp+renamed like every other state
// file, so `land status` and the runner's next drain iteration see either the old record or the new
// one, never a half-written file.
function setHold(root, { by, reason = null, until = null, includeSync = false, nowMs = Date.now() } = {}) {
  const record = {
    contract: state.CONTRACT,
    by: typeof by === 'string' && by ? by : defaultBy(),
    reason: reason === null || reason === undefined || reason === '' ? null : String(reason),
    since: new Date(nowMs).toISOString(),
    until: normalizeUntil(until, nowMs),
    includeSync: includeSync === true,
  };
  return state.withMutex(root, () => {
    state.ensureDirs(root);
    state.writeJsonAtomic(holdFile(root), record);
    return record;
  });
}

// `land resume`: the only path that DELETES the record (an expired `until` leaves it in place).
// Returns the record that was there, or null when there was none — so the caller can say which,
// expired or active (`land resume` clears both).
//
// The removal is the ASYNC fs call on purpose: this file lives under lib/, which
// bin/main-thread-lint.js scans for NEW synchronous fs sites (the module is require-able from CTM's
// main thread), and `fs.promises.rm` needs no exemption entry. `state.withMutex` holds its mutex
// until a thenable settles, so the promise is inside the critical section exactly like a sync call.
async function clearHold(root) {
  return state.withMutex(root, async () => {
    const file = holdFile(root);
    const raw = state.readJsonSafe(file);
    await fs.promises.rm(file, { force: true });
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return normalizeRecord(raw) || raw;
  });
}

// Is the NEXT train blocked? `queue.peekRunnable` is the read-only view `takeNextBatch` sorts
// by, so its head is the job a runner would start on. A `kind: 'sync'` job (the job that publishes
// origin — `queue.claimSyncJob`, `sync-cli.js`) is EXEMPT unless the hold was taken with
// `--include-sync`; an empty runnable order is not a block (the runner stops on its own).
function blocksNextJob(root, record, targetTip) {
  const runnable = queue.peekRunnable(root, { targetTip });
  if (!runnable.length) return false;
  const head = queue.readJob(root, runnable[0]);
  return !(head && head.kind === 'sync' && record.includeSync !== true);
}

// The record to ACT on this drain iteration, or null to carry on. `targetTip` is the tip `drain`
// just resolved — the same value it hands `chooseWindow`/`takeNextBatch` — so the decision is made
// on the queue the runner is about to take from, not on a stale one.
function pendingHold(root, targetTip, nowMs = Date.now()) {
  const record = readHold(root, nowMs);
  if (!record) return null;
  return blocksNextJob(root, record, targetTip) ? record : null;
}

// The one log line a stopped drain writes.
function holdLine(record) {
  return `hold active (by ${record.by}, reason ${record.reason === null ? '-' : record.reason}) — not starting a new train`;
}

// `hold: by <by> since <since> until <until|-> (<reason>)`.
function statusLine(record) {
  return `hold: by ${record.by} since ${record.since} until ${record.until === null ? '-' : record.until} (${record.reason === null ? '' : record.reason})`;
}

// `land hold [--until <ISO|30m|2h>] [--reason <text>] [--include-sync]` — one line, exit 0.
// The command bodies live here (like `sync-cli.js`/`resolve-cli.js`) because bin/land.js sits at its
// file-size freeze: it keeps only the dispatch line.
function cmdHold(opts, cwd) {
  const record = setHold(state.landingDir(cwd), {
    reason: opts.values.reason === undefined ? null : opts.values.reason,
    until: opts.values.until === undefined ? null : opts.values.until,
    includeSync: opts.flags.has('include-sync'),
  });
  process.stdout.write(`${statusLine(record)}\n`);
  return 0;
}

// `land resume` — one line, exit 0 whichever way it goes.
async function cmdResume(opts, cwd) {
  const cleared = await clearHold(state.landingDir(cwd));
  process.stdout.write(cleared
    ? `hold cleared: by ${cleared.by} since ${cleared.since}\n`
    : 'hold: none\n');
  return 0;
}

module.exports = {
  FILE,
  holdFile,
  normalizeUntil,
  readHold,
  setHold,
  clearHold,
  blocksNextJob,
  pendingHold,
  holdLine,
  statusLine,
  cmdHold,
  cmdResume,
};
