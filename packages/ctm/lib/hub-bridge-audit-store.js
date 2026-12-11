'use strict';

// The hub-bridge ACCESS LOG store — the JSONL file, its one-generation size rotation,
// the per-machine in-memory index, the 24 h summary and the audited clear.
//
//   One store module. lib/hub-bridge-access.js owns the row shape and delegates the file to
//        this store; its exported names and signatures are unchanged.
//   Size rotation, one generation. Before an append, a current file at or over `rotateBytes`
//        (AUDIT_ROTATE_BYTES = 4 MiB in production) is renamed to `<file>.1`, replacing any prior
//        `.1`. Rotation, append and clear all run on ONE promise chain, so no append can interleave
//        with a rename or a rewrite. On-disk ceiling: 2 * rotateBytes + one row.
//   Correct per-machine read. There is no byte window any more (the old AUDIT_TAIL_BYTES read
//        lost a quiet machine's rows behind a busy one's volume). The store keeps
//        `Map<machineId, {recent (newest last, cap AUDIT_MAX_LIMIT), hours, retainedRows, oldestAt,
//        lastAt, clearedAt}>`, built lazily by streaming `.1` then the current file (readline over
//        fs.createReadStream), updated on each append, and marked dirty by a rotation or a clear.
//        Hour buckets (Map<hourStartMs,{calls,fails}>) keep the 24 h counts right beyond the 200-row
//        ring; buckets older than the window are dropped when the summary is computed.
//   Summary: {calls24h, fails24h, lastAt, retainedRows, oldestAt, clearedAt, polls24h}.
//   Clear: everything (`all`), or one machine — a filtered rewrite through `<file>.tmp` + rename
//        (the rename is the commit point), then exactly one `audit.cleared` marker row. Markers are
//        never removed by another machine's clear, are excluded from every count, and surface as
//        `clearedAt`.
//   The redacted `label` is built by hub-bridge-access.argsLabel and rides the row in — the
//        store never sees raw args.
//
// Its own decision,
// unrelated to the rotation rule above: the tool-list POLL COUNTER. Every lead session's
// `ctm-chrome` shim polls op `mcp.list` every 30 s, and those polls dominate the audit rows.
// The op now declines its audit row
// (`hub-bridge-ops.js createMcpListOp` `audit: () => false`) and counts here instead, so the volume
// stays visible as ONE number — `summary().polls24h` — never as rows.
//
// All fs here is async (`fs.promises`) — a main-thread lint forbids sync fs in lib/ — and every
// failure carries a named disposition comment. The clock is injected (`deps.now`), never read
// directly, so the 24 h window is testable.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const AUDIT_ROTATE_BYTES = 4 * 1024 * 1024;
const AUDIT_MAX_LIMIT = 200;
const AUDIT_DEFAULT_LIMIT = 20;
const SUMMARY_WINDOW_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const CLEAR_OP = 'audit.cleared';
// The audit JSONL is owner-only. The directory is created 0700 (below) and every write names
// this mode, so a fresh file (under any umask) and a pre-existing one are both 0600 after the write.
const { OWNER_FILE_MODE: AUDIT_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');

/** sha256(JSON(value)) — used only for the marker row's argsDigest (the args are a row count). */
function _digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

// ── the tool-list poll counter ────────────────────────────────────────────────────────────────
// PROCESS-WIDE, not per store instance, and deliberately so: the lane's ONE store is created lazily
// by lib/hub-bridge-access.js `_store()` and is not reachable from the op registry
// (lib/hub-bridge-ops.js `createMcpListOp`) without editing that module — which this module does not own. A
// module-level registry is the same store in production (exactly one store per process), and
// `summary()` reads it, so the number the client renders is the number the op fed.
//
// NOT PERSISTED: these buckets live in memory only, so a CTM restart resets `polls24h` to 0
// while the rows already on disk keep counting in `calls24h`/`fails24h`. That asymmetry is intended:
// the counter is a live rate gauge, the JSONL log is the record.
const POLL_BUCKETS_MAX = 25; // one 24 h window (24 hourly buckets) + the hour the clock just entered
const _pollHours = new Map(); // Map<machineId, Map<hourStartMs, count>>

/** The hour-bucket map for one machine, created on demand (never for a read). */
function _pollHoursFor(machineId) {
  const id = String(machineId || '');
  let hours = _pollHours.get(id);
  if (!hours) {
    hours = new Map();
    _pollHours.set(id, hours);
  }
  return hours;
}

/** Drop all but the newest POLL_BUCKETS_MAX buckets. */
function _trimPollHours(hours) {
  while (hours.size > POLL_BUCKETS_MAX) {
    let oldest = null;
    for (const key of hours.keys()) {
      if (oldest === null || key < oldest) oldest = key;
    }
    if (oldest === null) return;
    hours.delete(oldest);
  }
}

/**
 * Count ONE tool-list poll for `machineId` at `nowMs`. The clock is PASSED IN (never read here),
 * so the caller's injected clock decides the bucket — the same hour-start keying `summary()` uses.
 * At most POLL_BUCKETS_MAX buckets are kept per machine (the oldest hour-start is dropped first), and
 * buckets older than the 24 h window are dropped as `summary()` touches them.
 */
function countPoll(machineId, nowMs) {
  const hour = Math.floor((Number(nowMs) || 0) / HOUR_MS) * HOUR_MS;
  const hours = _pollHoursFor(machineId);
  hours.set(hour, (Number(hours.get(hour)) || 0) + 1);
  _trimPollHours(hours);
}

/** The polls counted for one machine inside the 24 h window ending at `nowMs` (the `polls24h`). */
function _pollsWithin(machineId, nowMs) {
  const hours = _pollHours.get(String(machineId || ''));
  if (!hours) return 0;
  const cutoff = nowMs - SUMMARY_WINDOW_MS;
  let polls = 0;
  for (const key of [...hours.keys()]) {
    if (key < cutoff) hours.delete(key); // the same drop-older-than-the-window rule as summary()
    else polls += Number(hours.get(key)) || 0;
  }
  return polls;
}

/** Tests only: forget every poll bucket (the registry is process-wide — see `countPoll`). */
function _resetPollsForTests() {
  _pollHours.clear();
}

/**
 * One audit file's store. All methods are async (or queue behind the store's single chain); the
 * caller owns construction, so `filePath`/`now`/`rotateBytes`/`fsp`/`createReadStream` are all
 * injectable for tests.
 *
 * @param {{filePath: () => string, now: () => number, rotateBytes?: number,
 *          fsp?: typeof import('fs').promises, createReadStream?: typeof import('fs').createReadStream}} deps
 */
function createAuditStore(deps = {}) {
  const filePath = typeof deps.filePath === 'function' ? deps.filePath : () => '';
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const configuredCap = Number(deps.rotateBytes);
  const rotateBytes = Number.isFinite(configuredCap) && configuredCap > 0 ? configuredCap : AUDIT_ROTATE_BYTES;
  const fsp = deps.fsp || fs.promises;
  const createReadStream = typeof deps.createReadStream === 'function' ? deps.createReadStream : fs.createReadStream;

  // ONE chain: appends, index builds and clears are all serialised on it. `flush()`
  // returns it, so "everything queued so far is on disk" is a single await.
  let chain = Promise.resolve();
  // Map<machineId, record> — null until first built; `dirty` forces a rebuild after a rotation/clear.
  let index = null;
  let dirty = true;

  function _nowMs() {
    return Number(now()) || 0;
  }

  function _record(built, machineId) {
    let rec = built.get(machineId);
    if (!rec) {
      rec = { recent: [], hours: new Map(), retainedRows: 0, oldestAt: null, lastAt: null, clearedAt: null };
      built.set(machineId, rec);
    }
    return rec;
  }

  /** Newest-last ring, capped at AUDIT_MAX_LIMIT. */
  function _pushRecent(rec, row) {
    rec.recent.push(row);
    if (rec.recent.length > AUDIT_MAX_LIMIT) rec.recent.shift();
  }

  /**
   * Fold one parsed row into the index. `audit.cleared` markers are excluded from every COUNT
   * (calls, fails, lastAt, retainedRows, oldestAt, hour buckets) and only move `clearedAt`; they stay
   * in the ring, so the list shows the clear event itself.
   */
  function _absorbRow(built, row) {
    const id = String(row.machineId || '');
    const at = Number(row.at) || 0;
    const rec = _record(built, id);
    if (String(row.op || '') === CLEAR_OP) {
      if (rec.clearedAt === null || at > rec.clearedAt) rec.clearedAt = at;
      _pushRecent(rec, row);
      return;
    }
    rec.retainedRows += 1;
    if (rec.oldestAt === null || at < rec.oldestAt) rec.oldestAt = at;
    if (rec.lastAt === null || at > rec.lastAt) rec.lastAt = at;
    _pushRecent(rec, row);
    const hour = Math.floor(at / HOUR_MS) * HOUR_MS;
    const bucket = rec.hours.get(hour) || { calls: 0, fails: 0 };
    bucket.calls += 1;
    if (row.ok !== true) bucket.fails += 1;
    rec.hours.set(hour, bucket);
  }

  function _absorbLine(built, line) {
    if (!line) return;
    let row = null;
    try {
      row = JSON.parse(line);
    } catch {
      return; // expected: a torn or hand-broken line is skipped, never surfaced as garbage
    }
    if (!row || typeof row !== 'object') return;
    _absorbRow(built, row);
  }

  /** Stream one generation through readline. A missing/unreadable file is an empty generation. */
  function _streamLines(file, onLine) {
    return new Promise((resolve) => {
      let settled = false;
      let rl = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (rl) {
          try { rl.close(); } catch { /* expected: the interface is already closed */ }
        }
        resolve();
      };
      let stream = null;
      try {
        stream = createReadStream(file, { encoding: 'utf8' });
      } catch {
        // expected: an unreadable path is an empty generation — nothing to index
        resolve();
        return;
      }
      stream.on('error', () => {
        // expected: ENOENT/EBUSY on one generation is an empty generation, never a read failure
        finish();
      });
      rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      rl.on('line', (line) => { onLine(line); });
      // readline re-emits the input stream's 'error' on the interface itself; without this second
      // listener a missing generation would surface as an uncaughtException.
      rl.on('error', () => {
        // expected: the same missing/unreadable generation — nothing was read, so nothing is indexed
        finish();
      });
      rl.on('close', finish);
    });
  }

  /** The index, built once from `.1` then the current file, and reused until a rotation/clear. */
  async function _buildIndex() {
    if (index && !dirty) return index;
    const file = filePath();
    const built = new Map();
    await _streamLines(`${file}.1`, (line) => _absorbLine(built, line));
    await _streamLines(file, (line) => _absorbLine(built, line));
    index = built;
    dirty = false;
    return index;
  }

  /**
   * Build through the store's own chain, so no append can interleave with the scan (an append that
   * raced the build would otherwise be missed: it skips the index while `dirty`, and the build would
   * not see its file line). Serialising the build on the chain closes that hole.
   */
  async function _ensureIndex() {
    const build = chain.then(() => _buildIndex());
    chain = build.then(() => undefined).catch(() => {
      // expected: a failed scan leaves the previous index in place — the next read retries
    });
    await chain;
    return index;
  }

  async function _appendOne(row) {
    const file = filePath();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    let stat = null;
    try {
      stat = await fsp.stat(file);
    } catch {
      stat = null; // expected: no audit file yet — the first append creates it
    }
    const existed = stat !== null;
    if (stat && stat.size >= rotateBytes) {
      // Rename replaces any prior `.1` (POSIX rename is atomic over an existing target).
      await fsp.rename(file, `${file}.1`);
      // A generation written before this fix (or by an older build under a permissive umask) can
      // be 0644; the rename carries the mode onto `.1`, so force it owner-only here — the rotated copy
      // is still an audit file and must never stay group/world-readable.
      await fsp.chmod(`${file}.1`, AUDIT_FILE_MODE);
      dirty = true;
    }
    // `mode` only applies when appendFile CREATES the file, so a file that already existed (or
    // the one a rotation just re-created) is re-chmod-ed explicitly — a pre-existing generation must
    // never keep a group/world-readable mode across an append.
    await fsp.appendFile(file, `${JSON.stringify(row)}\n`, { mode: AUDIT_FILE_MODE });
    if (existed) await fsp.chmod(file, AUDIT_FILE_MODE);
    if (index && !dirty) _absorbRow(index, row);
  }

  /**
   * Queue one JSONL row. Never rejects (best-effort: a full disk must not fail the op it
   * describes) and resolves once the row is on disk, in call order.
   */
  function append(row) {
    chain = chain.then(() => _appendOne(row)).catch(() => {
      // expected: best-effort sink — a failed write must never fail the op it describes
    });
    return chain;
  }

  /** Resolves once every queued append, build and clear is done. */
  function flush() {
    return chain;
  }

  /** Newest-first rows for one machine, or (`machineId === ''`) all machines merged by `at`. */
  async function recent({ machineId = '', limit = AUDIT_DEFAULT_LIMIT } = {}) {
    await flush();
    const built = (await _ensureIndex()) || new Map();
    const cap = Math.min(AUDIT_MAX_LIMIT, Math.max(1, Math.trunc(Number(limit) || AUDIT_DEFAULT_LIMIT)));
    const id = String(machineId || '');
    if (id) {
      const rec = built.get(id);
      if (!rec) return [];
      return rec.recent.slice().reverse().slice(0, cap);
    }
    const merged = [];
    for (const rec of built.values()) merged.push(...rec.recent);
    merged.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
    return merged.slice(0, cap);
  }

  /** `clearedAt` is the newest marker for this machine OR the global `'*'` marker. */
  async function summary({ machineId = '' } = {}) {
    await flush();
    const built = (await _ensureIndex()) || new Map();
    const id = String(machineId || '');
    const rec = built.get(id);
    const global = built.get('*');
    const nowMs = _nowMs();
    const cutoff = nowMs - SUMMARY_WINDOW_MS;
    let calls = 0;
    let fails = 0;
    if (rec) {
      // Buckets older than the window are dropped as they are touched. The bucket is the hour
      // start, so the window is hour-granular by design (the counts must stay right beyond the
      // 200-row ring, which per-row precision could not afford).
      for (const key of [...rec.hours.keys()]) {
        if (key < cutoff) rec.hours.delete(key);
      }
      for (const [key, bucket] of rec.hours) {
        if (key < cutoff) continue;
        calls += bucket.calls;
        fails += bucket.fails;
      }
    }
    let clearedAt = rec ? rec.clearedAt : null;
    if (global && global.clearedAt !== null && (clearedAt === null || global.clearedAt > clearedAt)) {
      clearedAt = global.clearedAt;
    }
    return {
      calls24h: calls,
      // Polls are no longer rows, so they never reach `calls24h`/`fails24h` — they are reported
      // here instead (memory-only; 0 after a restart). See `countPoll` above.
      polls24h: _pollsWithin(id, nowMs),
      fails24h: fails,
      lastAt: rec ? rec.lastAt : null,
      retainedRows: rec ? rec.retainedRows : 0,
      oldestAt: rec ? rec.oldestAt : null,
      clearedAt,
    };
  }

  async function _readText(file) {
    try {
      return await fsp.readFile(file, 'utf8');
    } catch {
      return null; // expected: a missing generation is empty — the clear just rewrites what exists
    }
  }

  function _countLines(text) {
    if (!text) return 0;
    return text.split('\n').filter((line) => line.length > 0).length;
  }

  async function _clearNow(machineId, all) {
    const file = filePath();
    const rotated = `${file}.1`;
    let removed = 0;
    if (all) {
      // "rows counted before" — every line, markers included (an all-clear removes them too).
      removed = _countLines(await _readText(file)) + _countLines(await _readText(rotated));
      try {
        await fsp.unlink(rotated);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, '', { mode: AUDIT_FILE_MODE });
      await fsp.chmod(file, AUDIT_FILE_MODE); // A truncated pre-existing file keeps 0600
    } else {
      // Per machine: keep every line of another machine (byte-identical — the raw text is copied, not
      // re-serialised) plus every `audit.cleared` marker, whichever machine wrote it.
      const kept = [];
      for (const generation of [rotated, file]) {
        const text = await _readText(generation);
        if (text === null) continue;
        for (const line of text.split('\n')) {
          if (!line) continue;
          let row = null;
          try {
            row = JSON.parse(line);
          } catch {
            kept.push(line); // expected: an unparseable line is preserved rather than silently dropped
            continue;
          }
          if (row && typeof row === 'object' && String(row.op || '') === CLEAR_OP) {
            kept.push(line);
            continue;
          }
          if (row && typeof row === 'object' && String(row.machineId || '') === machineId) {
            removed += 1;
            continue;
          }
          kept.push(line);
        }
      }
      const tmp = `${file}.tmp`;
      await fsp.mkdir(path.dirname(file), { recursive: true });
      try {
        // The tmp that becomes the new file is 0600 too, so the rename never installs a
        // group/world-readable generation over a 0600 one.
        await fsp.writeFile(tmp, kept.length ? `${kept.join('\n')}\n` : '', { mode: AUDIT_FILE_MODE });
        await fsp.chmod(tmp, AUDIT_FILE_MODE); // a stale 0644 tmp must not be renamed over a 0600 file
        await fsp.rename(tmp, file); // the commit point: until here the original file is untouched
      } catch (error) {
        try {
          await fsp.unlink(tmp);
        } catch {
          // expected: no leftover tmp (already renamed, or never created) — the original failure wins
        }
        throw error;
      }
      try {
        await fsp.unlink(rotated);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    const marker = {
      at: _nowMs(),
      machineId: machineId || '*',
      callerSessionId: '',
      op: CLEAR_OP,
      tier: 'none',
      via: 'user',
      argsDigest: _digest({ removed }),
      ok: true,
      code: '',
      ms: 0,
      label: `${removed} rows`,
    };
    await fsp.appendFile(file, `${JSON.stringify(marker)}\n`, { mode: AUDIT_FILE_MODE });
    dirty = true;
    return { removed };
  }

  /**
   * Exactly one of `machineId` / `all`; anything else rejects `machineId_or_all_required` (the
   * API maps it to 400). Runs INSIDE the append chain, so a racing append is neither lost nor torn.
   * An fs failure rejects (the API maps it to 500) with the original file left intact.
   */
  async function clear({ machineId = '', all = false } = {}) {
    const id = String(machineId || '');
    const wantAll = Boolean(all);
    if (!id === !wantAll) {
      throw Object.assign(new Error('machineId or all required'), { code: 'machineId_or_all_required' });
    }
    const run = chain.then(() => _clearNow(id, wantAll));
    // The shared chain must survive a failed clear (the caller — not the next append — owns the
    // rejection); the caller's promise is the unswallowed `run`.
    chain = run.then(() => undefined).catch(() => {
      // expected: a failed clear must not wedge the append chain — the caller sees `run` reject
    });
    return run;
  }

  function _resetForTests() {
    chain = Promise.resolve();
    index = null;
    dirty = true;
  }

  return { append, flush, recent, summary, clear, _resetForTests };
}

module.exports = {
  createAuditStore,
  AUDIT_ROTATE_BYTES,
  AUDIT_MAX_LIMIT,
  // The tool-list poll counter (process-wide — see the comment above `countPoll`), plus its
  // test-only reset. `summary().polls24h` is the read side.
  countPoll,
  _resetPollsForTests,
};
