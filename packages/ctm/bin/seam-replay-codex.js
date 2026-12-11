#!/usr/bin/env node
'use strict';

// bin/seam-replay-codex.js -- the Codex lane of the reader seam replay harness.
//
// Offline and read-only. For every Codex CTM session that still has a painted-row store, replay the
// RECORDED live screen (a store `seal` record's `ref.rows`) against CTM's own render of the session's
// rollouts AS THEY STOOD AT THE SEAL TIME, through the shipped join, and print COUNTS as JSON:
//
//   sessions   Codex sessions (core.db: ctm_sessions.provider = 'codex') with at least one rollout on
//              disk AND a store directory, that contributed at least one taken seal.
//   screens    seals that reached the join: the rollout rendered rows at the seal's cut, and the screen
//              held MIN_LIVE_ROWS non-blank rows.
//   unreplayable  seals whose render threw, produced no rows, or whose screen was too small to be one.
//   byKind     what findJoin decided: proven / overlap / none.
//   why        for a `none`, landingDiag's own refusal (`noknown` / `cover` / `loss` / `cut` / ...).
//   dup3       `none` screens whose live rows repeat >= DUP3_MIN transcript-window rows (the visibly
//              duplicated population this census measures).
//   headerRows screens whose first live row is Codex's own `› ` prompt header (a later change altered what
//              the join does with it; this counts how often it is there).
//   hiddenTextRowsNotOnScreen  proofs whose rows [cut, end) hold an evidence row with a cut word the
//              live screen does not show. Must be 0: it is the join's own safety claim.
//
// The render is the SHIPPED lib/raw-codex-history-window.js `getRawCodexHistoryWindow`, fed every
// rollout of the session with a `fileOps` whose `fstatSync` caps `size` at the seal's cut, so the
// window is what the rollout held at that moment. Nothing is ever written: no file is opened for
// writing, no copy of a rollout is made, and the core.db handle is opened read-only and closed before
// the replay starts.
//
// PRIVACY (hard, the same rule as bin/seam-replay.js): never prints row text, transcript lines, file
// paths, file contents or a full session id. The report is JSON numbers, enums and the fixed key names
// below -- nothing else.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Database = require('better-sqlite3');
const Raw = require('../lib/raw-codex-history-window.js');
const RowJoin = require('../public/js/row-join.js');
// The store's PURE reader only (`parseBuffer` verifies every line's CRC and stops at the first bad
// one). `createPaintedRowStore` is never called from here, so nothing is written, pruned or swept.
const { parseBuffer } = require('../lib/painted-row-store.js');

const DEFAULT_PER = 40; // newest N seals per session (the same default as the Claude lane)
const MAX_ROWS = 400; // rows the renderer may return (400 / 1 MiB)
const MAX_BYTES = 1 << 20;
const SCAN_CHUNK_BYTES = 1 << 24; // 16 MiB: rollouts can be large, so the timestamp scan is chunked
const STAMP_SCAN_BYTES = 120; // the `"timestamp"` field must be inside a line's first 120 bytes
const MIN_LIVE_ROWS = 3; // a screen with fewer non-blank live rows is not a screen
const DUP3_MIN = 3; // `landingDiag().dup >= 3` is the visibly-duplicated population
const SID_PREFIX = 8; // never used for printing a full id; kept for callers that need one
// 46 bytes, well over the 32 the cursor signer demands. Local to this script: a cursor is never
// round-tripped here (each seal starts a fresh `older` read), so the value only has to be constant.
const CURSOR_SECRET = 'seam-replay-codex-offline-replay-cursor-secret';
const STRETCH_FILE_RE = /^stretch-\d+\.jsonl$/; // one stretch of a painted-row store session
const CODEX_PROMPT_HEADER = /^› /u; // Codex's own presentation-only prompt header row
// The Codex sessions and their rollouts. Read-only; `jsonl_path <> ''` skips a session with no file.
const CODEX_SESSIONS_SQL = "select a.ctm_session_id sid, a.jsonl_path p from agent_sessions a "
  + "join ctm_sessions c on c.id = a.ctm_session_id "
  + "where c.provider = 'codex' and a.provider = 'codex' and a.jsonl_path <> '' order by a.jsonl_path";

const defaultStore = () => path.join(os.homedir(), '.memda', 'data', 'painted-rows');
const defaultCoreDb = () => path.join(os.homedir(), '.memda', 'data', 'core.db');

// --- text handling ---------------------------------------------------------

// The Claude lane's `strip` (bin/seam-replay.js), which is byte for byte RowJoin.stripForCompare:
// SGR/CSI removed, U+00A0 folded to a space, trailing blanks trimmed. Delegating to the join's own
// copy keeps one truth (and findJoin strips every row it is handed with it anyway).
function strip(text) {
  return RowJoin.stripForCompare(text);
}

function inc(counts, key) {
  counts[key] = (counts[key] || 0) + 1;
}

// --- core.db (read-only) ---------------------------------------------------

// Codex CTM sessions with at least one rollout still on disk: sid -> [rollout path], in path order.
// The DB handle is opened read-only (`fileMustExist`) and closed before anything else runs; a session
// whose rollout file has gone is dropped here rather than counted.
function codexSessions(coreDb) {
  const db = new Database(coreDb, { readonly: true, fileMustExist: true });
  let pairs = [];
  try {
    pairs = db.prepare(CODEX_SESSIONS_SQL).all();
  } finally {
    db.close();
  }
  const bySid = new Map();
  for (const row of pairs) {
    const file = String(row.p == null ? '' : row.p);
    if (!file || !fs.existsSync(file)) continue;
    const sid = String(row.sid == null ? '' : row.sid);
    const list = bySid.get(sid);
    if (list) list.push(file);
    else bySid.set(sid, [file]);
  }
  return bySid;
}

// --- the recorded screens --------------------------------------------------

// Every `seal` record of one session directory, in file order (`stretch-*.jsonl` sorted by name, so
// the oldest stretch first). Each line's CRC is verified by the store's own reader; a file that is
// missing, unreadable or torn past its first bad line contributes only what it verified.
function readSeals(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return []; /* expected: the session directory went away between the store scan and the read */
  }
  const seals = [];
  for (const name of names.filter((n) => STRETCH_FILE_RE.test(n)).sort()) {
    let buffer;
    try {
      buffer = fs.readFileSync(path.join(dir, name));
    } catch {
      continue; /* expected: a stretch file unreadable between the listing and the read */
    }
    for (const object of parseBuffer(buffer).objects) {
      if (object.op !== 'seal' || !object.ref || !Array.isArray(object.ref.rows)) continue;
      if (typeof object.at !== 'number') continue;
      seals.push(object);
    }
  }
  return seals;
}

// The timestamp marks of one rollout: `[parsedMs, byteOffset]` for every line whose first
// STAMP_SCAN_BYTES bytes hold a `"timestamp":"..."` field, in file order, plus the file size. Read in
// SCAN_CHUNK_BYTES chunks with a carry, because a rollout can hold more than one chunk and the scan is
// per line, not per chunk. Read-only: the file is opened 'r' and closed before returning.
function timestampMarks(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const marks = [];
    let carry = Buffer.alloc(0);
    let base = 0;
    for (let offset = 0; offset < size; offset += SCAN_CHUNK_BYTES) {
      const chunk = Buffer.alloc(Math.min(SCAN_CHUNK_BYTES, size - offset));
      fs.readSync(fd, chunk, 0, chunk.length, offset);
      const buffer = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let position = 0;
      for (;;) {
        const newline = buffer.indexOf(10, position);
        if (newline < 0) break;
        const line = buffer.subarray(position, Math.min(newline, position + STAMP_SCAN_BYTES)).toString('utf8');
        const match = line.match(/"timestamp":"([^"]+)"/);
        if (match) marks.push([Date.parse(match[1]), base + position]);
        position = newline + 1;
      }
      carry = buffer.subarray(position);
      base += position;
    }
    return { size, marks };
  } finally {
    fs.closeSync(fd);
  }
}

// The byte offset a seal's view of a rollout ends at: the offset of the FIRST line whose timestamp is
// after the seal, else the whole file (the rollout never went further than the seal).
function cutFor(marks, size, at) {
  for (const [ms, offset] of marks) if (ms > at) return offset;
  return size;
}

// Is `sid` a session the store still has a directory for? A store without one is simply not replayed.
function hasStoreDir(store, sid) {
  try {
    return fs.statSync(path.join(store, sid)).isDirectory();
  } catch {
    return false; /* expected: no store directory for this session (or it is not a directory) */
  }
}

// --- the join --------------------------------------------------------------

// The safety count: does a proof's hidden tail hold an EVIDENCE row with a cut word the
// live screen does not show? Rows, not words; nothing is printed.
function hidesEvidenceRow(rows, kinds, live, cut) {
  const liveWords = new Set();
  for (const row of live) for (const word of RowJoin.cutWordsOf(row)) liveWords.add(word);
  for (let i = Math.max(0, cut); i < rows.length; i += 1) {
    if (kinds && kinds[i] !== 'text' && kinds[i] !== 'prompt') continue;
    if (RowJoin.cutWordsOf(strip(rows[i])).some((word) => !liveWords.has(word))) return true;
  }
  return false;
}

// Replay ONE seal: render the session's rollouts as they stood at `seal.at`, join the recorded screen
// against them, and tally. Mutates `report`; returns nothing. Counts and enums only, ever.
function replaySeal(report, sid, seal, scans) {
  const cutOf = new Map();
  for (const scan of scans) cutOf.set(scan.file, cutFor(scan.marks, scan.size, seal.at));
  const sources = [];
  for (const scan of scans) {
    const cut = cutOf.get(scan.file);
    if (cut > 0) sources.push({ jsonl_path: scan.file, provider: 'codex', size: cut, offset: cut });
  }
  // No rollout held a byte at the seal time: there is no screen to replay and no join to make.
  if (!sources.length) return;
  // The cut is a `fstat` size cap, nothing more: the window reads the real files (read-only) and stops
  // at the sealed size. `fd` -> path is remembered so a copied stat can be capped per source.
  const fdPath = new Map();
  const fileOps = {
    ...fs,
    openSync(file, ...args) {
      const fd = fs.openSync(file, ...args);
      fdPath.set(fd, String(file));
      return fd;
    },
    fstatSync(fd) {
      const stat = fs.fstatSync(fd);
      const cut = cutOf.get(fdPath.get(fd));
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
        size: cut === undefined ? stat.size : Math.min(stat.size, cut),
      });
    },
  };
  let win;
  try {
    win = Raw.getRawCodexHistoryWindow(sources, {
      sessionId: sid, provider: 'codex', cols: seal.ref.cols, maxRows: MAX_ROWS, maxBytes: MAX_BYTES, cursorSecret: CURSOR_SECRET,
    }, fileOps);
  } catch {
    report.unreplayable += 1; /* expected: a rollout shape the renderer refuses (counted, never printed) */
    return;
  }
  const items = win.items || [];
  const rows = win.rows || items.map((item) => item.content);
  if (!rows.length) {
    report.unreplayable += 1; /* expected: a render that produced no rows (counted, never printed) */
    return;
  }
  const kinds = items.length === rows.length ? items.map((item) => item.kind) : undefined;
  const live = seal.ref.rows.slice(seal.ref.pinned || 0).map(strip);
  if (live.filter((row) => row.trim()).length < MIN_LIVE_ROWS) {
    report.unreplayable += 1; /* expected: a screen too small to be one (counted, never printed) */
    return;
  }
  report.screens += 1;
  const found = RowJoin.findJoin({ transcriptRows: rows, transcriptKinds: kinds, painted: { from: 0, rows: [] }, liveRows: live, appBelow: 0 });
  inc(report.byKind, found.kind);
  if (found.kind === 'none') {
    const diag = RowJoin.landingDiag(rows, live, kinds);
    inc(report.why, diag.why);
    if (diag.dup >= DUP3_MIN) report.dup3 += 1;
  }
  if (CODEX_PROMPT_HEADER.test(live[0] || '')) report.headerRows += 1;
  if (found.kind !== 'none' && hidesEvidenceRow(rows, kinds, live, found.cut)) report.hiddenTextRowsNotOnScreen += 1;
}

// --- the run ---------------------------------------------------------------

// The whole `--codex` mode. Returns the report object; the counts are the only thing an
// operator reads, and the caller prints it as JSON. `opts`:
//   per      newest N seals per session (default DEFAULT_PER)
//   until    an ISO time (or epoch ms) -- seals at or after it are not taken; null = no limit
//   store    painted-rows root (default ~/.memda/data/painted-rows)
//   coreDb   CTM core database (default ~/.memda/data/core.db), opened READ-ONLY
function runCodex(opts) {
  const options = opts || {};
  const per = Number(options.per) > 0 ? Math.floor(Number(options.per)) : DEFAULT_PER;
  const until = options.until === null || options.until === undefined || options.until === ''
    ? null
    : (typeof options.until === 'number' ? options.until : Date.parse(String(options.until)));
  if (until !== null && !Number.isFinite(until)) throw new TypeError('--until must be an ISO time');
  const report = {
    mode: 'codex',
    until: until === null ? null : new Date(until).toISOString(),
    per,
    sessions: 0,
    screens: 0,
    unreplayable: 0,
    byKind: { proven: 0, overlap: 0, none: 0 },
    why: {},
    dup3: 0,
    headerRows: 0,
    hiddenTextRowsNotOnScreen: 0,
  };
  const store = options.store ? String(options.store) : defaultStore();
  for (const [sid, paths] of codexSessions(options.coreDb ? String(options.coreDb) : defaultCoreDb())) {
    if (!hasStoreDir(store, sid)) continue;
    const seals = readSeals(path.join(store, sid))
      .filter((seal) => until === null || seal.at <= until)
      .slice(-per);
    if (!seals.length) continue;
    report.sessions += 1;
    const scans = paths.map((file) => Object.assign({ file }, timestampMarks(file)));
    for (const seal of seals) replaySeal(report, sid, seal, scans);
  }
  return report;
}

module.exports = { runCodex, defaultStore, defaultCoreDb, DEFAULT_PER, MAX_ROWS, MAX_BYTES, SID_PREFIX };
