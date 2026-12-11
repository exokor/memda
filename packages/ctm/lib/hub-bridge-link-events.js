'use strict';

// and the hub-link
// measurement. Each box appends one line per CONTROL-link up/down transition, and this module folds the
// events file's bounded tail into the 24 h census `status()` reports — `{up, down, downMs}`, plus
// additive per-`down` CAUSE (the socket's close `code`, its normalized `reason`, and `side`) and
// the `byCode` top-5 over the same window.
//
// Extracted from lib/hub-bridge-box.js, which reached the 1500-line cap. The measurement itself is
// unchanged: the same events file (its NAME stays in the box — the box is the one WRITE SITE
// packages/installer/lib/migrate/live-writes.js names for `data/hub-link-events.jsonl`), the same rotation, the
// same 256 KiB tail read, the same row shape and the same one-line failure report.
//
// The store is built with a deps GETTER rather than a deps snapshot: lib/hub-bridge-box.js reconfigures
// its deps per process and per test, so `dataDir`, `now`, `fsp`, `logger` and `linkEventsRotateBytes`
// are read at CALL time exactly as the box's own `_d()` did.
//
// Leaf module: node built-ins plus lib/data-dir.js, no box state. The pure helpers below hold no state,
// so they are exported directly and the store is the only stateful part.

const fs = require('node:fs');
const path = require('node:path');
const { getDataDir } = require('./data-dir');

// the events file is rotated past this size, and status() reads at most the tail, so a busy box
// never turns a status call into a full-file scan (the 24 h window is far inside 256 KiB at a handful
// of transitions/day).
const LINK_EVENTS_ROTATE_BYTES = 1024 * 1024;
const LINK_EVENTS_READ_BYTES = 256 * 1024;
const LINK_EVENTS_WINDOW_MS = 24 * 60 * 60 * 1000;

// `down` rows record WHY the link went down — the socket's close code, its
// reason text and the side that owned the socket — so a down is diagnosable later without
// re-deriving the cause.
//
// A close reason is peer-supplied bytes: it is normalized (control characters and newlines become
// single spaces) and capped here, so a hostile or chatty peer cannot grow every status() read.
const LINK_EVENT_REASON_MAX_CHARS = 40;
// The bucket cap for `byCode`. The counts come from the bounded tail read, so this map is bounded twice
// over; the cap is what keeps a pathological peer (one distinct code per close) from turning the map
// into the whole tail's worth of keys. Past it the LEAST-counted code is evicted — the rarest code can
// never be in a top-5 answer, so the reported top 5 is unaffected in practice.
const LINK_EVENT_CODE_BUCKETS_MAX = 64;
// How many codes `byCode` reports: the top five by count over the same 24 h window.
const LINK_EVENT_BY_CODE_TOP = 5;

/** the closes this box could not attribute — normalize a ws close REASON for the events
 * file. The bytes are the peer's, so they are collapsed (control characters and runs of whitespace
 * become one space), trimmed and capped at LINK_EVENT_REASON_MAX_CHARS. A missing reason is ''.
 * `ws` hands the reason as a Buffer on some versions and a string on others, so both are read; anything
 * else is recorded as "no reason" rather than coerced (a Symbol would throw in String()).
 */
function _normalizeCloseReason(reason) {
  let raw = '';
  if (Buffer.isBuffer(reason)) raw = reason.toString('utf8');
  else if (typeof reason === 'string') raw = reason;
  return raw
    // eslint-disable-next-line no-control-regex -- this is the pass that REMOVES control bytes
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, LINK_EVENT_REASON_MAX_CHARS);
}

/** the numeric close code, or null when the socket never reported one (a real ws always does). */
function _closeCodeOf(code) {
  const value = Math.trunc(Number(code));
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** which side OPENED the control link that just closed. `'out'` is a link this
 * box dialled (the pool uplink — the same `ws.auth.source === 'pool-uplink'` read `hubLinkKinds`
 * makes in lib/hub-bridge-box.js), `'in'` is a hub that dialled this box. A member's role comes
 * from who opened the link, so this one fact names the side; nothing a peer sends can claim it.
 */
function _linkSide(ws) {
  // narrow: asks WHICH SIDE opened the link (the box's own outgoing uplink), not "is a machine
  // principal" — a direct pool-peer link is 'in', so widening to the machine set would invert it.
  return ws && ws.auth && ws.auth.source === 'pool-uplink' ? 'out' : 'in';
}

/** count one closed link's code into the bounded bucket map (evicting the rarest past the cap). */
function _countCloseCode(counts, code) {
  if (!Number.isFinite(code)) return;
  const key = String(code);
  counts.set(key, (counts.get(key) || 0) + 1);
  if (counts.size <= LINK_EVENT_CODE_BUCKETS_MAX) return;
  let victim = null;
  let victimCount = Infinity;
  for (const [candidate, count] of counts) {
    if (count < victimCount) {
      victimCount = count;
      victim = candidate;
    }
  }
  if (victim !== null) counts.delete(victim);
}

/** the top `LINK_EVENT_BY_CODE_TOP` codes by count, as `{ '<code>': count }` — reads
 * `byCode['1006']`. Ties break on the lower code so the answer is stable across reads.
 */
function _topCloseCodes(counts) {
  const top = {};
  for (const [code, count] of [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || (Number(a[0]) - Number(b[0])))
    .slice(0, LINK_EVENT_BY_CODE_TOP)) {
    top[code] = count;
  }
  return top;
}

/** the link-events store. `deps()` answers the box's dep object (`dataDir`, `now`, `fsp`,
 * `logger`, `linkEventsRotateBytes`); `file` is the events file's base name, so the box stays the one
 * WRITE SITE the installer's live-writes registry names.
 * The returned surface is what the box needs and nothing more: `eventsPath()`, `append()` (fire and
 * forget), `events24h()` (the fold `status()` reports) and `reset()` (test/process state).
 */
function createLinkEventLog({ deps, file } = {}) {
  const readDeps = typeof deps === 'function' ? deps : () => ({});
  // every append and rotation runs on this ONE chain, so no append can interleave with a rename.
  // It never rejects — a failure is REPORTED once and swallowed (never thrown into the link path).
  let chain = Promise.resolve();
  // the "report a link-events failure once" latch (reset by reset()).
  let reported = false;

  /** The injected clock, in ms; a bad/absent dep falls back to the real clock. */
  function _nowMs() {
    const injected = readDeps().now;
    const value = Number(typeof injected === 'function' ? injected() : Date.now());
    return Number.isFinite(value) ? value : Date.now();
  }

  /** this box's data dir — the injected dep (string or function), else lib/data-dir.js's rule. */
  function _dataDir() {
    const injected = readDeps().dataDir;
    let value = '';
    try {
      value = typeof injected === 'function' ? injected() : injected;
    } catch {
      value = ''; // expected: a faulting override falls back to the canonical data dir below
    }
    try {
      return path.resolve(String(value || getDataDir()));
    } catch {
      // expected: an unresolvable data dir still yields a usable absolute path for the default.
      return path.resolve(getDataDir());
    }
  }

  /** the absolute path of the link-events file. */
  function eventsPath() {
    return path.join(_dataDir(), String(file));
  }

  /** REPORT a link-events failure ONCE per process through the box's logger. Never throws — this
   * is called from a promise tail on the link path, where a throw would be an unhandled rejection
   * (and, before that, from noteHello/close, where it must stay invisible to the link).
   */
  function _reportFailure(action, error) {
    if (reported) return;
    reported = true;
    const logger = readDeps().logger;
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`[hub-bridge] hub-link-events ${action} failed: ${error?.message || error}`);
    }
  }

  /** one transition row. `at` comes from the injected clock, never `Date.now()` directly. */
  function _row(kind, entry, extra = null) {
    const row = {
      at: _nowMs(),
      kind,
      hubInstanceId: String((entry && entry.hubInstanceId) || ''),
      hubDisplayName: String((entry && entry.hubDisplayName) || ''),
    };
    // additive — only a `down` row carries the cause, and only the parts that are known. A row
    // with no reported code stays exactly the row every reader parsed (see events24h).
    if (extra && typeof extra === 'object') {
      if (Number.isFinite(extra.code)) row.code = extra.code;
      if (extra.reason) row.reason = String(extra.reason);
      if (extra.side) row.side = String(extra.side);
    }
    return row;
  }

  async function _write(row, target) {
    const fsp = readDeps().fsp || fs.promises;
    await fsp.mkdir(path.dirname(target), { recursive: true });
    let stat = null;
    try {
      stat = await fsp.stat(target);
    } catch {
      stat = null; // expected: no events file yet — the first append creates it
    }
    const cap = Number(readDeps().linkEventsRotateBytes);
    const rotateBytes = Number.isFinite(cap) && cap > 0 ? cap : LINK_EVENTS_ROTATE_BYTES;
    if (stat && stat.size > rotateBytes) {
      // rename replaces any prior `.1` (POSIX rename is atomic over an existing target).
      await fsp.rename(target, `${target}.1`);
    }
    await fsp.appendFile(target, `${JSON.stringify(row)}\n`);
  }

  /** append ONE transition to the events file. Queued on the single chain (fire and forget): the
   * box's noteHello and the socket's 'close' never await it, and a write failure is REPORTED once and
   * dropped — a full disk must never break the hub link itself.
   * `extra` carries a `down` row's `{code, reason, side}` (see _row).
   * The target path is pinned HERE, at the transition, and handed to the queued write. It
   * used to be resolved inside `_write` (i.e. when the microtask ran), so an append whose deps were
   * reconfigured or RESET in between — exactly what `hubBridgeBox._resetForTests()` does (`_deps =
   * null`) — fell through to `getDataDir()` and wrote the row into the REAL `~/.memda/data/
   * hub-link-events.jsonl` instead of the caller's data dir.
   */
  function append(kind, entry, extra = null) {
    const row = _row(kind, entry, extra);
    const target = eventsPath();
    const run = chain.then(() => _write(row, target));
    chain = run.catch((error) => {
      // REPORT: latched and logged once; the link path is already past this point.
      _reportFailure('write', error);
    });
  }

  /** read the events file's tail (at most LINK_EVENTS_READ_BYTES) and return its rows in FILE
   * order — the order they were written, which is what pairs a `down` with the next `up`. A missing
   * file is an empty list (status() then reports zeros).
   */
  async function _readEvents() {
    const fsp = readDeps().fsp || fs.promises;
    const target = eventsPath();
    let stat = null;
    try {
      stat = await fsp.stat(target);
    } catch {
      // expected: no events file (a box that never saw a hub) — status() reports zeros
      return [];
    }
    if (!stat || !(stat.size > 0)) return [];
    const start = Math.max(0, stat.size - LINK_EVENTS_READ_BYTES);
    let text = '';
    let handle = null;
    try {
      handle = await fsp.open(target, 'r');
      const length = stat.size - start;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      text = buffer.toString('utf8', 0, bytesRead);
    } catch (error) {
      // REPORT: a file that exists but cannot be read answers zeros rather than throwing into status().
      _reportFailure('read', error);
      return [];
    } finally {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // expected: the handle is already closed (or the open failed) — nothing left to release
        }
      }
    }
    const events = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      let row = null;
      try {
        row = JSON.parse(line);
      } catch {
        continue; // expected: a tail read can start mid-line — the torn first line is skipped
      }
      if (!row || typeof row !== 'object') continue;
      const at = Number(row.at);
      if (!Number.isFinite(at)) continue;
      // a `down` row (and every `up` row) carries no code/reason/side; it reads as
      // "cause unknown" rather than as a fabricated code, so the counts stay honest across the upgrade.
      events.push({
        at,
        kind: String(row.kind || ''),
        code: _closeCodeOf(row.code),
        reason: _normalizeCloseReason(row.reason),
        side: typeof row.side === 'string' ? row.side : '',
      });
    }
    return events;
  }

  /** `{ up, down, downMs }` over the last 24 h. `downMs` sums each down -> next-up interval,
   * clamped to the window start; an interval still open at `now` counts up to `now`.
   * `byCode` rides along — the top 5 close codes of the `down` events in the
   * SAME window, as `{ '<code>': count }`. It is PRESENT ONLY WHEN a code was recorded, the same
   * additive shape every other new status field uses: a box whose downs carried no code (or a
   * file) answers exactly the body it always did, byte for byte.
   */
  async function events24h() {
    await chain; // every queued append is on disk before the tail read
    const now = _nowMs();
    const windowStart = now - LINK_EVENTS_WINDOW_MS;
    const events = await _readEvents();
    let up = 0;
    let down = 0;
    let downMs = 0;
    // one bucket per distinct close code, capped (see LINK_EVENT_CODE_BUCKETS_MAX).
    const byCode = new Map();
    // null = the link is up; a number = the ms at which the current down interval started.
    let openAt = null;
    for (const event of events) {
      if (event.at < windowStart) {
        // A transition from before the window only decides whether an interval is already open.
        if (event.kind === 'down') openAt = windowStart;
        else if (event.kind === 'up') openAt = null;
        continue;
      }
      if (event.kind === 'down') {
        down += 1;
        openAt = event.at;
        _countCloseCode(byCode, event.code);
      } else if (event.kind === 'up') {
        up += 1;
        if (openAt !== null) {
          downMs += Math.max(0, event.at - openAt);
          openAt = null;
        }
      }
    }
    if (openAt !== null) downMs += Math.max(0, now - openAt);
    return { up, down, downMs, ...(byCode.size ? { byCode: _topCloseCodes(byCode) } : {}) };
  }

  /** the chain and the report latch are process state, so a test reset clears both. Returns the
   * dropped chain's tail: a test awaits it so a previous case's fire-and-forget append lands BEFORE the
   * next case reads the events file, never mid-way through it.
   */
  function reset() {
    const pending = chain;
    chain = Promise.resolve();
    reported = false;
    return pending;
  }

  return { eventsPath, append, events24h, reset };
}

module.exports = {
  LINK_EVENTS_ROTATE_BYTES,
  LINK_EVENTS_READ_BYTES,
  LINK_EVENTS_WINDOW_MS,
  // the close-cause row cap, the bounded bucket cap and `byCode`'s top-N — exported so
  // a unit test pins the numbers instead of re-spelling them.
  LINK_EVENT_REASON_MAX_CHARS,
  LINK_EVENT_CODE_BUCKETS_MAX,
  LINK_EVENT_BY_CODE_TOP,
  // The pure helpers, exported for their unit tests (the bounded eviction is otherwise unobservable
  // through status(), which only ever reports the top 5).
  _normalizeCloseReason,
  _closeCodeOf,
  _linkSide,
  _countCloseCode,
  _topCloseCodes,
  createLinkEventLog,
};
