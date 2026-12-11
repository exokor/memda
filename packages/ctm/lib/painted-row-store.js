'use strict';
// The durable per-session log of painted rows.
//
// The painted-row recorder (lib/painted-row-recorder.js) keeps the rows that left the top of a fullscreen app's screen in memory.
// This module is where they survive a session-host restart and a CTM restart: every row record and every stretch operation is
// appended to a per-session, per-stretch JSONL file with a CRC per line, and the files are read back when the recorder is created.
//
//   <dataDir>/painted-rows/<safeName(sessionId)>/stretch-<n, 6 digits>.jsonl     one file per stretch
//   <dataDir>/painted-rows/<safeName(sessionId)>/meta.json                       { v, nextStretch, nextEpoch, updatedAt }
//
// A stretch file: line 1 is the header { v, sid, stretch, cols, epoch, startedAt, base }. Every following line is a JSON object, a TAB, the
// lowercase hex CRC32 of the JSON's UTF-8 bytes and a newline. The objects:
//   { r, a, d, t, v }                       a row (a revision is a new record for the same r with a higher v; the highest v wins on load)
//   { op: 'seal', hi, top, end, floor, reason, at, ref: { cols, rows[], index[], pinned } }   once: the stretch's last screen, so a later stretch can join it
//   { op: 'rebase', shift, epoch, joinedTo }   every index written BEFORE it is pre-shift: the loader adds `shift` to everything read so far
//   { op: 'supersede', from }               the lowest wins (written into the file of the stretch that is superseded)
//   { op: 'break', at, reason } / { op: 'unbreak' }
//   { op: 'trace', ... }                    one diagnostic sample the recorder took: shapes and row hashes only, no row text. It carries no
//                                           state: the loader folds no op it does not know, so a trace never changes what a later recorder adopts.
// A row whose ANSI is longer than ANSI_CUT_BYTES is stored with `a` cut at the last ESC[ boundary before the limit and "cut": true; `d` is never cut.
//
// Writing never blocks the host: records go through lib/write-coalescer.js (1 s / 500 records), one fs write per flush and stretch, fsync at a seal,
// at flush() and after IDLE_SYNC_MS. Every filesystem call is the asynchronous form. A record the coalescer would drop is counted (`dropped`): that is a defect.
//
// Retention (per session): at most RETAIN_ROWS row records and RETAIN_BYTES on disk (the oldest stretch files are deleted whole, the newest and
// the live one never), at most RETAIN_FILES files, and files older than RETAIN_MS go in sweep().
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { createWriteCoalescer } = require('./write-coalescer');

const FORMAT_VERSION = 1;
const ANSI_CUT_BYTES = 2048;
const FLUSH_MS = 1000;
const BATCH_MAX = 500;
const BUFFER_MAX = 4000;
const IDLE_SYNC_MS = 5000;
const RETAIN_ROWS = 20000;
const RETAIN_BYTES = 8 * 1024 * 1024;
const RETAIN_MS = 14 * 86_400_000;
const RETAIN_FILES = 256;
const SWEEP_MS = 3_600_000;
const FILE_RE = /^stretch-(\d{6,})\.jsonl$/;

function _defaultDir() {
  return path.join(require('./data-dir').getDataDir(), 'painted-rows');
}

// Session ids are uuids/slugs, but guard against path traversal regardless (the same convention as lib/scrollback-archive-store.js).
function _safeName(sessionId) {
  return String(sessionId || '').replace(/[^A-Za-z0-9._-]/g, '_');
}

const fileName = (n) => `stretch-${String(n).padStart(6, '0')}.jsonl`;

// One line: the JSON, a TAB, the CRC32 of the JSON's UTF-8 bytes as lowercase hex, a newline.
function encodeLine(object) {
  const json = JSON.stringify(object);
  return `${json}\t${zlib.crc32(json).toString(16).padStart(8, '0')}\n`;
}

// The ANSI of a row cut for storage: at the last ESC[ boundary before ANSI_CUT_BYTES when the row is longer.
function cutAnsi(ansi) {
  const text = String(ansi === undefined || ansi === null ? '' : ansi);
  if (Buffer.byteLength(text) <= ANSI_CUT_BYTES) return { a: text, cut: false };
  let head = Buffer.from(text).subarray(0, ANSI_CUT_BYTES).toString('utf8');
  if (head.endsWith('�')) head = head.slice(0, -1);   // a multi-byte character cut in half
  const at = head.lastIndexOf('\x1b[');
  return { a: at > 0 ? head.slice(0, at) : head, cut: true };
}

// Splits a file into its verified lines. -> { objects: [], goodEnd: bytes up to the end of the last good line, bad: whether a line failed }.
// A line fails when its CRC or JSON is wrong or when it is the unterminated tail; nothing after the first failure is trusted.
function parseBuffer(buffer) {
  const objects = []; let position = 0; let goodEnd = 0;
  while (position < buffer.length) {
    const newline = buffer.indexOf(10, position);
    if (newline < 0) return { objects, goodEnd, bad: true };                       // a partial last line
    const tab = buffer.lastIndexOf(9, newline - 1);
    if (tab < position) return { objects, goodEnd, bad: true };
    const hex = buffer.toString('latin1', tab + 1, newline);
    if (!/^[0-9a-f]{1,8}$/.test(hex)) return { objects, goodEnd, bad: true };
    const json = buffer.subarray(position, tab);
    if (zlib.crc32(json) !== parseInt(hex, 16)) return { objects, goodEnd, bad: true };
    let object;
    try { object = JSON.parse(json.toString('utf8')); } catch { /* expected: a CRC-valid line that is not JSON is as untrusted as a bad CRC (HANDLE: the file is cut here) */ return { objects, goodEnd, bad: true }; }
    if (object === null || typeof object !== 'object') return { objects, goodEnd, bad: true };
    objects.push(object); position = newline + 1; goodEnd = position;
  }
  return { objects, goodEnd, bad: false };
}

const isInt = (value) => Number.isInteger(value);

// Folds the verified lines of one stretch file into its rows and operations (rebases shift everything read so far). -> null when the header is not one.
function foldStretch(objects) {
  const head = objects[0];
  if (!head || head.op || head.v !== FORMAT_VERSION || !isInt(head.stretch)) return null;
  const fold = {
    header: head, base: isInt(head.base) ? head.base : 0, rows: new Map(), seal: null, supersededFrom: null, joinedTo: null,
    breaks: [], rowRecords: 0, epochSeen: isInt(head.epoch) ? head.epoch : 0,
  };
  const shiftAll = (shift) => {
    if (!shift) return;
    const moved = new Map();
    for (const [index, entry] of fold.rows) moved.set(index + shift, entry);
    fold.rows = moved; fold.base += shift;
    for (const b of fold.breaks) b.at += shift;
    if (fold.supersededFrom !== null) fold.supersededFrom += shift;
    const seal = fold.seal;
    if (seal) {
      seal.hi += shift; seal.top += shift; seal.end += shift;
      if (seal.floor !== null && isInt(seal.floor)) seal.floor += shift;
      seal.ref.index = seal.ref.index.map((i) => (i === null ? null : i + shift));
    }
  };
  for (let i = 1; i < objects.length; i += 1) {
    const o = objects[i];
    if (o.op === undefined) {
      if (!isInt(o.r) || typeof o.d !== 'string') continue;
      fold.rowRecords += 1;
      const was = fold.rows.get(o.r); const v = isInt(o.v) ? o.v : 1;
      if (!was || v >= was.v) fold.rows.set(o.r, { a: typeof o.a === 'string' ? o.a : o.d, d: o.d, t: Number(o.t) || 0, v });
    } else if (o.op === 'seal') {
      const ref = o.ref && typeof o.ref === 'object' ? o.ref : null;
      if (!ref || !Array.isArray(ref.rows) || !Array.isArray(ref.index) || !isInt(o.hi) || !isInt(o.top) || !isInt(o.end)) continue;
      fold.seal = {
        hi: o.hi, top: o.top, end: o.end, floor: isInt(o.floor) ? o.floor : null, reason: typeof o.reason === 'string' ? o.reason : 'restart',
        at: Number(o.at) || 0, ref: { cols: Number(ref.cols) || 0, rows: ref.rows.map(String), index: ref.index.map((x) => (isInt(x) ? x : null)), pinned: Math.max(0, Number(ref.pinned) || 0) },
      };
    } else if (o.op === 'rebase') {
      if (!isInt(o.shift)) continue;
      shiftAll(o.shift);
      if (isInt(o.joinedTo) && fold.joinedTo === null) fold.joinedTo = o.joinedTo;
      if (isInt(o.epoch)) fold.epochSeen = Math.max(fold.epochSeen, o.epoch);
    } else if (o.op === 'supersede') {
      if (isInt(o.from)) fold.supersededFrom = fold.supersededFrom === null ? o.from : Math.min(fold.supersededFrom, o.from);
    } else if (o.op === 'break') {
      if (isInt(o.at)) fold.breaks.push({ n: head.stretch, at: o.at, reason: typeof o.reason === 'string' ? o.reason : 'restart' });
    } else if (o.op === 'unbreak') {
      fold.breaks.length = 0;
    }
  }
  return fold;
}

// The recorder's sealed-stretch shape from a folded file. A file with no seal op is a stretch the host died inside: it ends where its last row did and has no last screen to join by.
function toSealedStretch(fold) {
  const { header, rows, seal } = fold;
  let min = Infinity; let max = -Infinity;
  for (const index of rows.keys()) { if (index < min) min = index; if (index > max) max = index; }
  const hi = seal ? seal.hi : (rows.size ? max + 1 : fold.base);
  const lo = rows.size ? Math.min(min, hi) : hi;
  const top = seal ? seal.top : hi;
  const end = seal ? seal.end : hi;
  const floor = seal && seal.floor !== null ? seal.floor : -Infinity;
  const sealedAt = seal ? (seal.at || header.startedAt || 0) : (Number(header.startedAt) || 0);
  const shown = seal ? seal.ref : { cols: Number(header.cols) || 0, rows: [], index: [], pinned: 0 };
  const ref = { cols: shown.cols, rows: shown.rows, blank: shown.rows.map((row) => row.trim() === ''), ansi: shown.rows.slice(), index: shown.index, since: shown.rows.map(() => sealedAt), pinned: shown.pinned };
  return {
    n: header.stretch, cols: Number(header.cols) || shown.cols, rows, lo, hi, top, floor, end, ref, reason: seal ? seal.reason : 'restart', sealedAt,
    supersededFrom: fold.supersededFrom, joinedTo: fold.joinedTo,
  };
}

const unrefTimer = (callback, ms) => { const handle = setTimeout(callback, ms); if (handle && typeof handle.unref === 'function') handle.unref(); return handle; };

function createPaintedRowStore(options) {
  const opts = options || {};
  const dir = opts.dir ? path.resolve(String(opts.dir)) : _defaultDir();
  const fsx = opts.fs || fs;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : unrefTimer;
  const clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : clearTimeout;
  const reportFn = typeof opts.report === 'function' ? opts.report : () => {};
  // The injected reporter must never throw into the write path or a timer.
  const report = (where, error, context) => { try { reportFn(where, error, context || {}); } catch { /* expected: a failing reporter must not turn a handled storage error into a second one */ } };
  const hasSession = typeof opts.hasSession === 'function' ? opts.hasSession : () => false;
  const flushMs = Number(opts.flushMs) > 0 ? Number(opts.flushMs) : FLUSH_MS;
  const batchMax = Number(opts.batchMax) > 0 ? Number(opts.batchMax) : BATCH_MAX;
  const maxBuffer = Number(opts.maxBuffer) > 0 ? Number(opts.maxBuffer) : BUFFER_MAX;
  const idleSyncMs = Number(opts.idleSyncMs) > 0 ? Number(opts.idleSyncMs) : IDLE_SYNC_MS;
  const retainRows = Number(opts.retainRows) > 0 ? Number(opts.retainRows) : RETAIN_ROWS;
  const retainBytes = Number(opts.retainBytes) > 0 ? Number(opts.retainBytes) : RETAIN_BYTES;
  const retainMs = Number(opts.retainMs) > 0 ? Number(opts.retainMs) : RETAIN_MS;
  const retainFiles = Number(opts.retainFiles) > 0 ? Number(opts.retainFiles) : RETAIN_FILES;
  const sweepMs = Number(opts.sweepMs) > 0 ? Number(opts.sweepMs) : SWEEP_MS;
  const logs = new Map();        // sessionId -> the open SessionLog
  let sweepTimer = null;
  const sessionDir = (sessionId) => path.join(dir, _safeName(sessionId));

  async function writeAll(handle, buffer) {
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
      offset += bytesWritten;
    }
  }

  // The number of row records in a file (cheap: counts the lines that start with a row object, no JSON parse).
  async function countRowRecords(file) {
    let buffer;
    try { buffer = await fsx.promises.readFile(file); } catch { /* expected: the file went away between the listing and the read (retention or drop); it holds no rows we can count */ return 0; }
    const needle = Buffer.from('{"r":'); let count = 0; let at = buffer.indexOf(needle);
    while (at >= 0) { if (at === 0 || buffer[at - 1] === 10) count += 1; at = buffer.indexOf(needle, at + needle.length); }
    return count;
  }

  // The retention plan for a list of files [{ n, rows, bytes, mtime, keep }] (oldest first): the files to delete. `keep` files are never deleted.
  function retentionPlan(files, { ageProtected }) {
    const doomed = new Set(); const at = now();
    if (!ageProtected) for (const f of files) if (at - f.mtime > retainMs) doomed.add(f.n);     // the age rule takes any file; `keep` protects only against the row/byte/file bounds
    let live = files.filter((f) => !doomed.has(f.n));
    const totals = () => ({ rows: live.reduce((a, f) => a + f.rows, 0), bytes: live.reduce((a, f) => a + f.bytes, 0) });
    for (const f of files) {                                                         // the oldest first
      if (doomed.has(f.n)) continue;
      const t = totals();
      if (t.rows <= retainRows && t.bytes <= retainBytes && live.length <= retainFiles) break;
      if (f.keep) continue;
      doomed.add(f.n); live = live.filter((x) => x.n !== f.n);
    }
    return doomed;
  }

  function createSessionLog(sessionId) {
    const sdir = sessionDir(sessionId);
    const stats = { writes: 0, syncs: 0, rows: 0, records: 0, bytes: 0, dropped: 0, errors: 0, torn: 0, pruned: 0, readOnly: 0, loaded: false, truncated: 0 };
    const writers = new Map();     // n -> { n, info, headerPending, handle, dirty, sealed, readOnly }
    const files = new Map();       // n -> { rows, bytes }: what is on disk (the retention accounting)
    const held = [];               // commands issued before the load resolved; they run with the stretch-number offset the load found
    let loaded = false;
    let loadPromise = null;
    let closed = false;
    let discard = false;
    let disabled = false;          // the directory could not be read: writing into it could corrupt what is there
    let dirMade = false;
    let chain = Promise.resolve();
    let pendingMeta = null;
    let idleTimer = null;
    let lastError = null;

    const reportError = (where, error) => {
      stats.errors += 1; lastError = `${where}: ${String(error && error.message || error).slice(0, 160)}`;
      report(where, error, { sessionId });
    };

    const coalescer = createWriteCoalescer({
      flush: (batch) => schedule(batch),
      flushExit: (batch) => schedule(batch),
      onDrop: (n) => { stats.dropped += n; },
      onError: (error, n) => { stats.dropped += n; reportError('painted-rows:coalescer', error); },
      setTimer, clearTimer, flushMs, batchMax, maxBuffer,
    });

    function schedule(batch) {
      chain = chain.then(() => writeBatch(batch)).catch((error) => { reportError('painted-rows:write', error); });
    }

    const writerFor = (n) => {
      let w = writers.get(n);
      if (!w) { w = { n, info: null, headerPending: false, handle: null, dirty: false, sealed: true, readOnly: false }; writers.set(n, w); }   // a file of an earlier process: ops only
      return w;
    };

    async function writeBatch(batch) {
      if (closed && discard) return;
      if (disabled) return;
      const groups = new Map(); let wantMeta = false;
      for (const item of batch) {
        if (item.meta) { wantMeta = true; continue; }
        let g = groups.get(item.n);
        if (!g) { g = { lines: [], sync: false, seal: false }; groups.set(item.n, g); }
        g.lines.push(item.line); if (item.sync) g.sync = true; if (item.seal) g.seal = true;
      }
      if (groups.size || wantMeta || pendingMeta) {
        if (!dirMade) {
          await fsx.promises.mkdir(sdir, { recursive: true, mode: 0o700 });
          for (const made of [dir, sdir]) { try { await fsx.promises.chmod(made, 0o700); } catch (_e) { /* expected: chmod is defense-in-depth on top of mkdir's own mode; a failure (e.g. read-only parent) must not block the write path */ } }
          dirMade = true;
        }
      }
      let sealedAny = false;
      for (const [n, g] of groups) {
        const w = writerFor(n);
        if (w.readOnly) { stats.readOnly += g.lines.length; continue; }
        if (g.seal) w.sealed = true;
        if (!w.handle) w.handle = await fsx.promises.open(path.join(sdir, fileName(n)), 'a', 0o600);
        let text = g.lines.join('');
        if (w.headerPending) {
          const info = w.info || {};
          text = encodeLine({ v: FORMAT_VERSION, sid: String(sessionId), stretch: n, cols: info.cols || 0, epoch: info.epoch || 0, startedAt: info.startedAt || now(), base: info.base || 0 }) + text;
          w.headerPending = false;
        }
        const buffer = Buffer.from(text);
        try { await writeAll(w.handle, buffer); } catch (error) { w.handle = null; throw error; }
        stats.writes += 1; stats.bytes += buffer.length;
        const rowLines = g.lines.reduce((a, l) => a + (l.startsWith('{"r":') ? 1 : 0), 0);
        stats.rows += rowLines; stats.records += g.lines.length;
        const on = files.get(n) || { rows: 0, bytes: 0 }; on.rows += rowLines; on.bytes += buffer.length; files.set(n, on);
        w.dirty = true;
        if (g.sync || w.sealed) {
          await w.handle.sync(); stats.syncs += 1; w.dirty = false;
          if (w.sealed) { await w.handle.close(); w.handle = null; sealedAny = true; }
        }
      }
      if (wantMeta || pendingMeta) await writeMeta();
      if ([...writers.values()].some((w) => w.dirty)) armIdleFsync();
      if (sealedAny) await prune();
    }

    async function writeMeta() {
      const meta = pendingMeta; pendingMeta = null;
      if (!meta) return;
      const tmp = path.join(sdir, 'meta.json.tmp');
      await fsx.promises.writeFile(tmp, JSON.stringify({ v: FORMAT_VERSION, nextStretch: meta.nextStretch, nextEpoch: meta.nextEpoch, updatedAt: now() }), { mode: 0o600 });
      await fsx.promises.rename(tmp, path.join(sdir, 'meta.json'));
    }

    function armIdleFsync() {
      if (idleTimer || closed) return;
      idleTimer = setTimer(() => {
        idleTimer = null;
        chain = chain.then(syncDirty).catch((error) => { reportError('painted-rows:sync', error); });
      }, idleSyncMs);
    }

    async function syncDirty() {
      for (const w of writers.values()) {
        if (w.handle && w.dirty) { w.dirty = false; await w.handle.sync(); stats.syncs += 1; }
      }
    }

    // Deletes the oldest whole stretch files beyond the retention bounds (never the newest file nor a stretch still being written).
    async function prune() {
      const list = [...files.entries()].sort((a, b) => a[0] - b[0]).map(([n, f]) => ({ n, rows: f.rows, bytes: f.bytes, mtime: now(), keep: false }));
      if (!list.length) return;
      list[list.length - 1].keep = true;
      for (const f of list) { const w = writers.get(f.n); if (w && !w.sealed) f.keep = true; }
      const doomed = retentionPlan(list, { ageProtected: true });
      for (const n of doomed) {
        try { await fsx.promises.unlink(path.join(sdir, fileName(n))); } catch (error) { if (error && error.code !== 'ENOENT') { reportError('painted-rows:prune', error); continue; } /* expected: ENOENT = already gone */ }
        files.delete(n); writers.delete(n); stats.pruned += 1;
      }
    }

    function command(act) {
      if (closed || disabled) return;
      if (!loaded) { held.push(act); return; }
      act(0);
    }

    function enqueue(n, object, flags) {
      coalescer.enqueue({ n, line: encodeLine(object), sync: Boolean(flags && flags.sync), seal: Boolean(flags && flags.seal) });
    }

    async function loadFiles() {
      let names;
      try { names = await fsx.promises.readdir(sdir); } catch (error) {
        if (error && error.code === 'ENOENT') names = [];
        else throw error;
      }
      const stretchNumbers = names.map((name) => FILE_RE.exec(name)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
      let meta = null;
      try { meta = JSON.parse(await fsx.promises.readFile(path.join(sdir, 'meta.json'), 'utf8')); } catch { /* expected: no meta.json yet, or a torn one (the file numbers and headers below give the counters then) */ }
      let nextStretch = meta && isInt(meta.nextStretch) ? Math.max(1, meta.nextStretch) : 1;
      let nextEpoch = meta && isInt(meta.nextEpoch) ? Math.max(1, meta.nextEpoch) : 1;
      if (stretchNumbers.length) nextStretch = Math.max(nextStretch, stretchNumbers[stretchNumbers.length - 1] + 1);
      const folds = []; const newest = stretchNumbers.length ? stretchNumbers[stretchNumbers.length - 1] : -1;
      // bytes first: the oldest files beyond the byte bound are not even read
      const sizes = new Map();
      let totalBytes = 0;
      for (const n of stretchNumbers) {
        try { const st = await fsx.promises.stat(path.join(sdir, fileName(n))); sizes.set(n, st.size); totalBytes += st.size; } catch { /* expected: gone since the listing; it is read as an empty file below */ sizes.set(n, 0); }
      }
      let skipUntil = 0;
      for (let i = 0; i < stretchNumbers.length - 1 && totalBytes > retainBytes; i += 1) { totalBytes -= sizes.get(stretchNumbers[i]); skipUntil = i + 1; }
      for (let i = 0; i < stretchNumbers.length; i += 1) {
        const n = stretchNumbers[i];
        if (i < skipUntil) { try { await fsx.promises.unlink(path.join(sdir, fileName(n))); stats.pruned += 1; } catch (error) { if (!error || error.code !== 'ENOENT') reportError('painted-rows:prune', error); } continue; }
        let buffer;
        try { buffer = await fsx.promises.readFile(path.join(sdir, fileName(n))); } catch (error) { reportError('painted-rows:read', error); continue; }
        const parsed = parseBuffer(buffer);
        const fold = parsed.objects.length ? foldStretch(parsed.objects) : null;
        if (parsed.bad || !fold) {
          if (n === newest) {                                                      // the newest file: the torn tail is cut off, nothing is lost that was ever complete
            try { const handle = await fsx.promises.open(path.join(sdir, fileName(n)), 'r+'); try { await handle.truncate(fold ? parsed.goodEnd : 0); } finally { await handle.close(); } stats.truncated += 1; } catch (error) { reportError('painted-rows:truncate', error); }
            if (!fold) continue;
          } else {
            stats.torn += 1;                                                       // a sealed file with a bad line in the middle: read-only, what is before the line is kept
            if (!fold) continue;
            writerFor(n).readOnly = true;
          }
        }
        files.set(n, { rows: fold.rowRecords, bytes: parsed.goodEnd });
        nextEpoch = Math.max(nextEpoch, fold.epochSeen + 1);
        folds.push(fold);
      }
      // row bound: the oldest files beyond it go (the newest is kept)
      let rowTotal = folds.reduce((a, f) => a + f.rowRecords, 0);
      while (folds.length > 1 && (rowTotal > retainRows || folds.length > retainFiles)) {
        const old = folds.shift(); rowTotal -= old.rowRecords;
        try { await fsx.promises.unlink(path.join(sdir, fileName(old.header.stretch))); stats.pruned += 1; } catch (error) { if (!error || error.code !== 'ENOENT') reportError('painted-rows:prune', error); }
        files.delete(old.header.stretch); writers.delete(old.header.stretch);
      }
      const stretches = folds.map(toSealedStretch);
      const breaks = folds.flatMap((f) => f.breaks);
      return { stretches, breaks, nextStretch, nextEpoch, stretchBase: Math.max(0, nextStretch - 1), torn: stats.torn };
    }

    function load() {
      if (loadPromise) return loadPromise;
      loadPromise = (async () => {
        let result;
        try { result = await loadFiles(); } catch (error) {
          disabled = true;                                                         // HANDLE: without knowing what is on disk nothing is written over it; the recorder runs memory-only
          reportError('painted-rows:load', error);
          result = { stretches: [], breaks: [], nextStretch: 1, nextEpoch: 1, stretchBase: 0, torn: 0, error: String(error && error.message || error) };
        }
        loaded = true; stats.loaded = true;
        const offset = result.stretchBase;
        const commands = held.splice(0);
        for (const act of commands) act(offset);
        return result;
      })();
      return loadPromise;
    }

    const log = {
      load,
      loaded: () => loaded,
      persisting: () => !closed && !disabled,
      // The recorder opened stretch `n` (its first screen is known): the header is written with the stretch's first record.
      openStretch(n, info) {
        command((off) => {
          const w = writerFor(n + off); w.info = { cols: Number(info.cols) || 0, epoch: Number(info.epoch) || 0, startedAt: Number(info.startedAt) || now(), base: Number(info.base) || 0 };
          w.headerPending = true; w.sealed = false; w.readOnly = false;
        });
      },
      row(n, index, entry) {
        const { a, cut } = cutAnsi(entry.a);
        const object = { r: index, a, d: entry.d, t: entry.t, v: entry.v };
        if (cut) object.cut = true;
        command((off) => enqueue(n + off, object));
      },
      seal(n, op) { command((off) => enqueue(n + off, { op: 'seal', ...op }, { sync: true, seal: true })); },
      rebase(n, op) { command((off) => enqueue(n + off, { op: 'rebase', shift: op.shift, epoch: op.epoch, joinedTo: op.joinedTo === null || op.joinedTo === undefined ? null : op.joinedTo + off })); },
      supersede(n, from) { command((off) => enqueue(n + off, { op: 'supersede', from })); },
      breakAt(n, at, reason) { command((off) => enqueue(n + off, { op: 'break', at, reason })); },
      unbreak(n) { command((off) => enqueue(n + off, { op: 'unbreak' })); },
      // A diagnostic sample the recorder took, written as it is. foldStretch ignores unknown ops, so
      // a reader of an older format reads no trace and every other record is untouched.
      trace(n, object) { command((off) => enqueue(n + off, object)); },
      // nextStretch / nextEpoch: written temp + rename with the next flush (never before the load: the recorder numbers its stretches after it).
      meta(values) {
        if (closed || disabled || !loaded) return;
        pendingMeta = { nextStretch: values.nextStretch, nextEpoch: values.nextEpoch };
        coalescer.enqueue({ meta: true });
      },
      // Everything enqueued is written and fsynced when this resolves.
      async flush() {
        if (loadPromise) { try { await loadPromise; } catch { /* expected: load() never rejects; kept so a future change cannot turn a flush into a throw */ } }
        coalescer.flushNow();
        await chain;
        if (idleTimer) { clearTimer(idleTimer); idleTimer = null; }
        chain = chain.then(syncDirty).catch((error) => { reportError('painted-rows:sync', error); });
        await chain;
      },
      // The rows of stretch `n` in [from, to) as the file holds them (one file read), for a stretch the recorder no longer holds in memory.
      async readRows(n, from, to) {
        if (loadPromise) await loadPromise;
        coalescer.flushNow(); await chain;
        const out = new Map();
        let buffer;
        try { buffer = await fsx.promises.readFile(path.join(sdir, fileName(n))); } catch (error) { if (error && error.code !== 'ENOENT') reportError('painted-rows:read', error); return out; /* expected: ENOENT = retention deleted the file; those rows are gone */ }
        const fold = foldStretch(parseBuffer(buffer).objects);
        if (!fold) return out;
        for (const [index, entry] of fold.rows) if (index >= from && index < to) out.set(index, entry);
        return out;
      },
      // flush (unless `discard`), close every fd and stop the timers; later records are ignored.
      async close(closeOptions) {
        if (closed) return;
        discard = Boolean(closeOptions && closeOptions.discard);
        if (!discard) await log.flush();
        closed = true;
        if (idleTimer) { clearTimer(idleTimer); idleTimer = null; }
        coalescer.flushNow();
        await chain;
        for (const w of writers.values()) if (w.handle) { try { await w.handle.close(); } catch (error) { reportError('painted-rows:close', error); } w.handle = null; }
        if (logs.get(sessionId) === log) logs.delete(sessionId);
      },
      stats: () => ({ ...stats, pending: coalescer.pendingCount(), files: files.size, disabled, closed, lastError }),
      _files: () => new Map(files),
      _settled: () => chain,                                                         // test-only: resolves when every batch handed to the writer so far is on disk
      sessionId,
      dir: sdir,
    };
    return log;
  }

  function open(sessionId) {
    const previous = logs.get(sessionId);
    if (previous) previous.close().catch((error) => { report('painted-rows:close', error, { sessionId }); });
    const log = createSessionLog(sessionId);
    logs.set(sessionId, log);
    return log;
  }

  async function flush(sessionId) {
    const log = logs.get(sessionId);
    if (log) await log.flush();
  }

  async function flushAll() {
    await Promise.all([...logs.values()].map((log) => log.flush()));
  }

  // The session is deleted: its pending records are discarded and its directory removed.
  async function drop(sessionId) {
    const log = logs.get(sessionId);
    if (log) await log.close({ discard: true });
    try { await fsx.promises.rm(sessionDir(sessionId), { recursive: true, force: true }); } catch (error) { report('painted-rows:drop', error, { sessionId }); /* REPORT: the directory stays for the next sweep() */ }
  }

  // Retention for every session directory: the 14-day rule (unless the host still has a terminal for the session), the row/byte/file bounds, and the removal of a directory with no stretch file left.
  async function sweep() {
    const result = { sessionsSwept: 0, filesRemoved: 0, bytesReclaimed: 0 };
    let entries;
    try { entries = await fsx.promises.readdir(dir, { withFileTypes: true }); } catch { /* expected: no painted-rows directory yet */ return result; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const sdir = path.join(dir, ent.name);
      const openLog = [...logs.values()].find((l) => _safeName(l.sessionId) === ent.name);
      let names;
      try { names = (await fsx.promises.readdir(sdir)).filter((name) => FILE_RE.test(name)).sort(); } catch (error) { report('painted-rows:sweep', error); continue; }
      const live = Boolean(openLog) || hasSession(ent.name);
      const list = [];
      for (const name of names) {
        const n = Number(FILE_RE.exec(name)[1]);
        let st = null;
        try { st = await fsx.promises.stat(path.join(sdir, name)); } catch { /* expected: gone since the listing */ continue; }
        const known = openLog ? openLog._files().get(n) : null;
        list.push({ n, name, bytes: st.size, mtime: st.mtimeMs, rows: known ? known.rows : -1, keep: false });
      }
      if (list.length) list[list.length - 1].keep = true;
      if (openLog) for (const f of list) { const known = openLog._files().get(f.n); if (!known) f.rows = 0; }
      // the row count is needed only for the newest files that fit the bounds: count from the newest down until the bound is passed
      let counted = 0;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].rows < 0) list[i].rows = counted > retainRows ? 0 : await countRowRecords(path.join(sdir, list[i].name));
        counted += list[i].rows;
      }
      const doomed = retentionPlan(list, { ageProtected: live });
      for (const f of list) {
        if (!doomed.has(f.n)) continue;
        try { await fsx.promises.unlink(path.join(sdir, f.name)); result.filesRemoved += 1; result.bytesReclaimed += f.bytes; } catch (error) { if (!error || error.code !== 'ENOENT') { report('painted-rows:sweep', error); } }
      }
      if (!openLog && doomed.size === list.length && !hasSession(ent.name)) {
        try { await fsx.promises.rm(sdir, { recursive: true, force: true }); } catch (error) { report('painted-rows:sweep', error); }
      }
      if (doomed.size) result.sessionsSwept += 1;
    }
    return result;
  }

  // The host's one hourly sweep (unref'd, so it never keeps a process alive).
  function startSweep() {
    if (sweepTimer) return;
    const tick = () => {
      sweepTimer = setTimer(() => { sweep().catch((error) => { report('painted-rows:sweep', error); }).finally(() => { if (sweepTimer) tick(); }); }, sweepMs);
    };
    tick();
  }

  function stopSweep() { if (sweepTimer) { clearTimer(sweepTimer); sweepTimer = null; } }

  async function close() {
    stopSweep();
    await Promise.all([...logs.values()].map((log) => log.close()));
  }

  function stats() {
    const total = { sessions: logs.size, writes: 0, syncs: 0, rows: 0, bytes: 0, dropped: 0, errors: 0, torn: 0, pruned: 0 };
    for (const log of logs.values()) { const s = log.stats(); for (const key of ['writes', 'syncs', 'rows', 'bytes', 'dropped', 'errors', 'torn', 'pruned']) total[key] += s[key]; }
    return total;
  }

  return { open, flush, flushAll, drop, sweep, startSweep, stopSweep, close, stats, dir, _log: (sessionId) => logs.get(sessionId) || null };
}

// The host process's one store, created at first use (CTM_DATA_DIR is read then, not at require time) with its hourly sweep armed.
// `CTM_PAINTED_ROWS_STORE=0` turns the log off; the flag is read whenever a recorder is created.
let shared = null;
function sharedPaintedRowStore(hooks) {
  if (!shared) { shared = createPaintedRowStore(hooks); shared.startSweep(); }
  return shared;
}
function _setSharedPaintedRowStoreForTests(store) { shared = store; }
const peekSharedPaintedRowStore = () => shared;
const paintedRowStoreEnabled = () => require('./env-flags').boolFlag('CTM_PAINTED_ROWS_STORE', true);

module.exports = {
  createPaintedRowStore, sharedPaintedRowStore, _setSharedPaintedRowStoreForTests, peekSharedPaintedRowStore, paintedRowStoreEnabled, encodeLine, parseBuffer, foldStretch, toSealedStretch, cutAnsi, fileName,
  ANSI_CUT_BYTES, FLUSH_MS, BATCH_MAX, BUFFER_MAX, IDLE_SYNC_MS, RETAIN_ROWS, RETAIN_BYTES, RETAIN_MS, RETAIN_FILES, SWEEP_MS, FORMAT_VERSION,
};
