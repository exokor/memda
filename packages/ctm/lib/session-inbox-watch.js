'use strict';
// The per-session inbox watcher.
//
// THE PROBLEM IT SOLVES. Every program fact CTM delivers to a Claude session today is a PTY paste
// plus Enter (lib/program/events-wiring.js#localSubmit -> `_sendRemoteTerminalSubmission`), so in the
// transcript it IS a user prompt: an injected session message must never appear as a user
// message. Claude Code's `asyncRewake` hook wakes an idle session with a
// system notice instead, and CTM already ships three watchers of exactly that shape
// (lib/session-create/worker-watch.js, lib/landing/rewake-watch.js, lib/gate-watch.js).
//
// The preset row `{ kind: 'PostToolUse', matcher: '.*', bin: 'claude-hook', route: 'inbox-watch',
// asyncRewake: true, timeoutS: 43200 }` (lib/agent-presets.js) arms ONE watcher per CTM session. The
// watcher takes a lock under the CTM data dir, polls the session's inbox file, prints the text of the
// first unread record to stderr and exits 2 — Claude Code then wakes the session with a system notice
// rather than a typed prompt. The drain writes to the inbox file only while a watcher is live; every
// other case (no watcher, a Codex session, the flag off) keeps today's PTY typing.
//
// THE WATCHER CAN DIE SILENTLY. A CTM restart, a killed process or a hung watcher leaves a lock
// behind, so the lock is never trusted on its own: `inboxWatchLive` answers true only for a lock whose
// pid is still alive AND whose own deadline has not passed. A lock older than its deadline reads as NOT
// live, which is what makes the fallback safe — the worst case of a dead watcher is PTY typing, never
// a fact written into an inbox nobody reads.
//
// Exit codes (the asyncRewake contract, bin/claude-hook.js):
//   2 = the text of every unread record was written to stderr (one wake);
//   0 = nothing to say: a malformed call (no session id / no state dir), another live watcher already
//       holds this session's lock, or the watcher reached its own deadline.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { getDataDir } = require('./data-dir');

// The directory under the CTM data dir that holds every session's inbox, offset and lock — the same
// state root the sibling watchers use (`<dataDir>/worker-watch`, `<dataDir>/session-inbox`).
const STATE_SUBDIR = 'session-inbox';
// The installed preset row's own timeout (lib/agent-presets.js `timeoutS: 43200`); the watcher's
// deadline sits 60 s under it, so the process always exits itself before Claude Code enforces the
// timeout on it. Mirrors worker-watch.js:44-45.
const HOOK_TIMEOUT_S = 43200;
const DEFAULT_POLL_MS = 2000; // "poll <dataDir>/session-inbox/<id>.jsonl every 2000 ms"
const DEFAULT_DEADLINE_MS = (HOOK_TIMEOUT_S - 60) * 1000;
const LOCK_VERSION = 1;
// A record is one JSON line; the text is what a wake prints, so it is bounded like the sibling
// watchers' lines (worker-watch.js MAX_LINE) rather than left to a producer.
const MAX_TEXT = 8000;

// ─── state paths (one directory for every session, one file per session) ──────────────────────

// Ids are opaque; keep each to one path segment so a surprising value can never escape the inbox
// directory (the same guard worker-watch.js#safeSegment applies).
function safeSegment(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, '_');
}

function watchRootFor(stateDir) {
  return path.join(stateDir, STATE_SUBDIR);
}

function inboxPathFor(stateDir, sessionId) {
  return path.join(watchRootFor(stateDir), `${safeSegment(sessionId)}.jsonl`);
}

// The consumed-record count, one file beside the inbox. It is a separate file rather than a
// truncation of the inbox: the drain appends concurrently with the watcher's read, so truncating
// would drop a record written mid-read.
function offsetPathFor(stateDir, sessionId) {
  return path.join(watchRootFor(stateDir), `${safeSegment(sessionId)}.offset`);
}

function lockPathFor(stateDir, sessionId) {
  return path.join(watchRootFor(stateDir), `${safeSegment(sessionId)}.lock`);
}

// ─── reads (async: no synchronous fs call on the server's main thread) ────────────────────────

async function readText(file) {
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch {
    /* expected: a missing/unreadable file is "nothing there yet" — never fatal in a watcher whose
       whole contract is to fall back silently */
    return null;
  }
}

// The records the inbox holds, oldest first, from COMPLETE lines only: a line whose newline has not
// landed yet is a write in progress, so it is left for the next read rather than parsed half-way.
// A line that is not the JSON object this module writes is consumed but contributes no text.
// `bytes` is the length of the complete-line prefix the records were read from, which is what the
// consumed mark below is checked against.
async function readInboxFile(inboxPath) {
  const raw = await readText(inboxPath);
  if (!raw) return { records: [], bytes: 0 };
  const end = raw.lastIndexOf('\n');
  if (end < 0) return { records: [], bytes: 0 };
  const records = [];
  for (const line of raw.slice(0, end).split('\n')) {
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      /* expected: a hand-edited or half-written line is consumed silently — the watcher never
         fails a wake over a record it cannot read */
      parsed = null;
    }
    records.push({ text: parsed && typeof parsed.text === 'string' ? parsed.text : '' });
  }
  return { records, bytes: end + 1 };
}

// The consumed mark: how many complete records the last wake printed, and how long the file was when
// it did. The byte count is what makes the mark self-checking — see consumedCountIn.
async function readOffset(stateDir, sessionId) {
  const raw = await readText(offsetPathFor(stateDir, sessionId));
  if (!raw) return { consumed: 0, bytes: 0 };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* expected: a malformed mark is treated as "nothing consumed", so the worst case is one repeated
       wake rather than a silently skipped fact */
    return { consumed: 0, bytes: 0 };
  }
  const consumed = Number(parsed && parsed.consumed);
  const bytes = Number(parsed && parsed.bytes);
  return {
    consumed: Number.isInteger(consumed) && consumed > 0 ? consumed : 0,
    bytes: Number.isInteger(bytes) && bytes > 0 ? bytes : 0,
  };
}

/**
 * How many of `records` the last wake already printed. A mark whose recorded length is longer than the
 * file that is there now can only mean the inbox was replaced under a surviving mark (deleted and
 * re-appended), so it is IGNORED rather than trusted: reprinting one record is a cosmetic duplicate,
 * while trusting a stale mark silently drops a fact. Pure.
 */
function consumedCountIn(mark, { records, bytes }) {
  if (!mark || mark.bytes > bytes) return 0;
  return Math.min(mark.consumed, records.length);
}

async function writeOffset(stateDir, sessionId, mark) {
  const file = offsetPathFor(stateDir, sessionId);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, `${JSON.stringify({ v: 1, consumed: mark.consumed, bytes: mark.bytes })}\n`, { mode: 0o600 });
}

// ─── the writer side (the drain) ──────────────────────────────────────────────────────────────

/**
 * Append ONE record to a session's inbox. A single `appendFile` call with the 'a' flag is
 * the atomic append: the record is one line, and a concurrent reader sees either none of it or all of
 * it. Returns `{ path, bytes }`.
 */
async function appendInbox(sessionId, text, { stateDir } = {}) {
  if (!sessionId) return null;
  const file = inboxPathFor(stateDir, sessionId);
  const line = `${JSON.stringify({
    v: 1,
    at_ms: Date.now(),
    text: String(text == null ? '' : text).slice(0, MAX_TEXT),
  })}\n`;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.appendFile(file, line, { mode: 0o600 });
  return { path: file, bytes: Buffer.byteLength(line) };
}

// ─── the lock (one watcher per session) ───────────────────────────────────────────────────────

function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    /* expected: ESRCH means the watcher that wrote this lock is gone (or the pid was never a
       process) — exactly the stale-lock case the caller must fall back for */
    return false;
  }
}

/** The lock body this module writes: `{v, pid, started_at_ms, deadline_at_ms}`, or null unreadable. */
async function readLockAt(lockPath) {
  const raw = await readText(lockPath);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    /* expected: an unreadable or malformed lock is treated as stale rather than fatal — the
       alternative is a permanent lock nobody can clear */
    return null;
  }
}

/**
 * Is a watcher live for this session? True only for a lock that exists AND names a pid that is
 * still alive AND has not passed its own deadline. This is the ONE predicate the drain consults
 * (lib/program/events-wiring.js#localSubmit), so a lock left behind by a dead or hung watcher can
 * never make a fact disappear into an inbox nobody is watching.
 */
async function inboxWatchLive(sessionId, { stateDir, now = Date.now, isPidAlive = defaultIsPidAlive } = {}) {
  if (!sessionId || !stateDir) return false;
  const lock = await readLockAt(lockPathFor(stateDir, sessionId));
  if (!lock) return false;
  const deadlineAt = Number(lock.deadline_at_ms);
  if (!Number.isFinite(deadlineAt) || now() >= deadlineAt) return false; // younger than its deadline
  const pid = Number(lock.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return isPidAlive(pid) === true;
}

// The lock file has to appear ATOMICALLY with its body: `open('wx')` + a later write leaves a window
// in which a second arm reads an empty file, calls it stale and takes the lock — two watchers on one
// session, which is exactly the race. So the body is written to a unique temp file in the same
// directory first and the lock is created with `link(tmp, lockPath)`: still one atomic test-and-set
// (exactly one concurrent arm links; every other one sees EEXIST), but a reader can never observe the
// lock without its body. Mirrors lib/landing/rewake-watch.js#acquireLock.
async function acquireLock({ lockPath, now, deadlineMs, isPidAlive }) {
  await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
  const body = JSON.stringify({
    v: LOCK_VERSION, pid: process.pid, started_at_ms: now(), deadline_at_ms: now() + deadlineMs,
  });
  const tmpPath = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tmpPath, body, { mode: 0o600 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await fs.promises.link(tmpPath, lockPath);
        return true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const holder = await readLockAt(lockPath);
        if (holder && isPidAlive(Number(holder.pid)) === true
          && now() < Number(holder.deadline_at_ms)) return false;
        try {
          await fs.promises.unlink(lockPath);
        } catch {
          /* expected: another arm may have replaced the stale lock between the read and this unlink;
             the retry below re-tests the file rather than trusting this removal */
        }
      }
    }
    return false;
  } finally {
    try {
      await fs.promises.unlink(tmpPath);
    } catch {
      /* expected: the only unresolvable case is a temp file we already failed to create; both
         outcomes above are decided by `lockPath`, and a leftover `.tmp` is inert (nothing ever reads
         a `.tmp` as a lock), so a failed cleanup must not turn a held lock into a throw */
    }
  }
}

async function releaseLock(lockPath) {
  try {
    await fs.promises.unlink(lockPath);
  } catch {
    /* expected: the lock is already gone (a crash-recovery path replaced it, or a double release) —
       there is nothing left to remove and no outcome depends on it */
  }
}

// ─── the watch ────────────────────────────────────────────────────────────────────────────────

function defaultSleep(ms) {
  /* deadline-exempt: the poll interval between inbox reads; runInboxWatch bounds the loop by its own deadlineMs and Claude Code enforces the hook's 43200 s timeout */
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * The watch itself. Exit codes: 2 = the unread records' text was written to stderr;
 * 0 = nothing to say. Every dependency of the decision is injectable (`io.stderr`, `io.isPidAlive`,
 * `now`, `sleep`), so the tests never sleep on a real clock and never touch a real session.
 */
async function runInboxWatch({
  sessionId,
  stateDir,
  io = {},
  now = Date.now,
  sleep = defaultSleep,
  pollMs = DEFAULT_POLL_MS,
  deadlineMs = DEFAULT_DEADLINE_MS,
  isPidAlive = defaultIsPidAlive,
} = {}) {
  const stderr = io.stderr || process.stderr;
  const pidAlive = typeof io.isPidAlive === 'function' ? io.isPidAlive : isPidAlive;
  const root = stateDir || getDataDir();
  if (!sessionId || !root) return 0;
  const lockPath = lockPathFor(root, sessionId);
  let locked = false;
  try {
    // The lock is the whole concurrency control. A second arm that finds a live lock exits 0
    // at once — one watcher per session, so a fact is never printed twice.
    locked = await acquireLock({ lockPath, now, deadlineMs, isPidAlive: pidAlive });
    if (!locked) return 0;
    const deadlineAt = now() + deadlineMs;
    for (;;) {
      const { records, bytes } = await readInboxFile(inboxPathFor(root, sessionId));
      const consumed = consumedCountIn(await readOffset(root, sessionId), { records, bytes });
      const unread = records.slice(consumed);
      if (unread.length) {
        // The consumed mark is advanced FIRST, so a re-arm (the next PostToolUse of this session)
        // can never print the same fact a second time; the text then goes to stderr, which is what
        // Claude Code hands the model as a system notice.
        await writeOffset(root, sessionId, { consumed: records.length, bytes });
        stderr.write(`${unread.map((record) => record.text).join('\n')}\n`);
        return 2;
      }
      if (now() >= deadlineAt) return 0; // the watch outlived its own deadline
      await sleep(pollMs);
    }
  } finally {
    if (locked) await releaseLock(lockPath);
  }
}

module.exports = {
  runInboxWatch,
  consumedCountIn,
  inboxWatchLive,
  appendInbox,
  inboxPathFor,
  offsetPathFor,
  lockPathFor,
  watchRootFor,
  acquireLock,
  releaseLock,
  safeSegment,
  STATE_SUBDIR,
  DEFAULT_POLL_MS,
  DEFAULT_DEADLINE_MS,
  HOOK_TIMEOUT_S,
  MAX_TEXT,
};
