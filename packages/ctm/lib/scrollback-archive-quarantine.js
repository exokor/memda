'use strict';

// Archive hygiene -- classify and (optionally) quarantine two known
// contamination signatures inside sealed scrollback-archive shards:
//   - 'compose': rows written by the retired compose seed, identifiable by a
//     narrow SGR vocabulary + low t-diversity, all timestamped before the retirement.
//   - 'blank-burst': runs of rows whose visible text is empty after stripping SGR
//     (an observed failure mode).
// This module is intentionally pure-classifier + file-ops, kept OUT of
// lib/scrollback-archive-store.js (which is at its line ceiling) so the store only
// gains the read()-time gap-merge and the retention-lock check.
//
// Anti-goals: never delete or rewrite a shard in place without an
// atomic tmp+rename; never assume every gap is contamination -- only rows that match
// one of the two signatures above are ever moved.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');

// The compose seed's SGR vocabulary,
// read from lib/codex-history-terminal-renderer.js CLAUDE_TABLE before it was retired.
const COMPOSE_SGR = Object.freeze(['\x1b[0m', '\x1b[1m', '\x1b[1;2m', '\x1b[1;36m', '\x1b[32m', '\x1b[38;5;244m']);
const MIN_RUN = 50;

const SGR_RE = /\x1b\[[0-9;]*m/g;

function _sgrSet(text) {
  const set = new Set();
  const s = String(text || '');
  SGR_RE.lastIndex = 0;
  let m = SGR_RE.exec(s);
  while (m) {
    set.add(m[0]);
    m = SGR_RE.exec(s);
  }
  return set;
}

function _stripSgr(text) {
  return String(text || '').replace(SGR_RE, '');
}

function _isBlank(row) {
  return _stripSgr(row.a).trim() === '';
}

function _isSgrSubset(row, composeSgrSet) {
  const sgrs = _sgrSet(row.a);
  for (const s of sgrs) if (!composeSgrSet.has(s)) return false;
  return true;
}

// Given a maximal candidate run (every row is either blank or SGR-subset-of-compose),
// decide whether it clears the compose and/or blank-burst thresholds. A run clearing
// both is reported as 'blank-burst' -- the narrower, older incident.
function _classifyRun(run, { minRun, composeSgrSet, composeCutoffMs }) {
  if (run.length < minRun) return null;

  const allBlank = run.every((r) => _isBlank(r));
  if (allBlank) return { from: run[0].r, to: run[run.length - 1].r, reason: 'blank-burst' };

  const allSubset = run.every((r) => _isSgrSubset(r, composeSgrSet));
  if (!allSubset) return null;
  const anySgr = run.some((r) => _sgrSet(r.a).size > 0);
  if (!anySgr) return null;
  const allBeforeCutoff = composeCutoffMs == null || run.every((r) => r.t < composeCutoffMs);
  if (!allBeforeCutoff) return null;
  const distinctT = new Set(run.map((r) => r.t)).size;
  const maxAllowedDistinctT = Math.ceil(run.length / 100) * 3;
  if (distinctT > maxAllowedDistinctT) return null;

  return { from: run[0].r, to: run[run.length - 1].r, reason: 'compose' };
}

// rows: [{r,t,c,a,w}], any order -> sorted internally by r.
// Returns [{ from, to, reason: 'compose'|'blank-burst' }], one entry per maximal
// qualifying run, in ascending `from` order.
function classifyRuns(rows, options = {}) {
  const minRun = Number.isFinite(options.minRun) ? options.minRun : MIN_RUN;
  const composeSgrSet = new Set(options.composeSgr || COMPOSE_SGR);
  const composeCutoffMs = options.composeCutoffMs;

  const sorted = rows.slice().sort((a, b) => a.r - b.r);
  const runs = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j < sorted.length) {
      const row = sorted[j];
      const candidate = _isBlank(row) || _isSgrSubset(row, composeSgrSet);
      if (!candidate) break;
      j += 1;
    }
    if (j > i) {
      const classified = _classifyRun(sorted.slice(i, j), { minRun, composeSgrSet, composeCutoffMs });
      if (classified) runs.push(classified);
      i = j;
    } else {
      i += 1;
    }
  }
  return runs;
}

// -- file operations -------------------------------------------------------

function _shardPaths(sdir, base) {
  return {
    plain: path.join(sdir, `${base}.rows.jsonl`),
    gz: path.join(sdir, `${base}.rows.jsonl.gz`),
  };
}

function _indexPath(sdir) { return path.join(sdir, 'index.json'); }
function _lockPath(sdir) { return path.join(sdir, '.quarantine.lock'); }

async function _statOrNull(p) {
  try { return await fs.promises.stat(p); } catch (_e) { return null; }
}

async function _readShardRows(shardPath, gzip) {
  const rows = [];
  const src = fs.createReadStream(shardPath);
  const stream = gzip ? src.pipe(zlib.createGunzip()) : src;
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  // eslint-disable-next-line no-restricted-syntax -- readline's async iterator is the
  // simplest way to stream a (possibly gzip'd) NDJSON shard without buffering it whole.
  for await (const line of rl) {
    if (!line) continue;
    try { rows.push(JSON.parse(line)); } catch (_e) { /* expected: a malformed line is skipped, same tolerance as the store's own scanner */ }
  }
  return rows;
}

async function _listSealedShards(sdir) {
  let entries = [];
  try { entries = await fs.promises.readdir(sdir); } catch (_e) { return []; }
  const bases = new Set();
  for (const f of entries) {
    const m = /^(.+)\.rows\.jsonl(\.gz)?$/.exec(f);
    if (m) bases.add(m[1]);
  }
  const sealed = [];
  for (const base of Array.from(bases).sort()) {
    const { plain, gz } = _shardPaths(sdir, base);
    // eslint-disable-next-line no-await-in-loop -- shard list is small (bounded by retention)
    const [gzStat, plainStat] = await Promise.all([_statOrNull(gz), _statOrNull(plain)]);
    if (gzStat && !plainStat) sealed.push(base); // sealed == gz-only, per store.js convention
  }
  return sealed;
}

async function _loadIndex(sdir) {
  try {
    const raw = await fs.promises.readFile(_indexPath(sdir), 'utf8');
    const obj = JSON.parse(raw);
    if (obj && obj.shards && typeof obj.shards === 'object') return obj;
  } catch (_e) { /* expected: no index yet, or an unreadable one -- treat as empty */ }
  return { shards: {} };
}

async function _writeIndex(sdir, idx) {
  const p = _indexPath(sdir);
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
  await fs.promises.writeFile(tmp, JSON.stringify(idx), { mode: 0o600 });
  await fs.promises.rename(tmp, p);
}

// Never overwrites a previous quarantined file for this shard -- picks the first
// unused `<base>.quarantined[.N].jsonl.gz` name.
async function _quarantinedFilePath(sdir, base) {
  const first = path.join(sdir, `${base}.quarantined.jsonl.gz`);
  if (!(await _statOrNull(first))) return first;
  let n = 2;
  // eslint-disable-next-line no-await-in-loop -- small, bounded probe for a free suffix
  while (await _statOrNull(path.join(sdir, `${base}.quarantined.${n}.jsonl.gz`))) n += 1;
  return path.join(sdir, `${base}.quarantined.${n}.jsonl.gz`);
}

async function _writeGzLines(destPath, rows) {
  const tmp = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  const data = rows.length ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
  const source = Readable.from([Buffer.from(data, 'utf8')]);
  const output = fs.createWriteStream(tmp, { mode: 0o600 });
  await pipeline(source, zlib.createGzip(), output);
  await fs.promises.rename(tmp, destPath);
}

function _dedupeQuarantineEntries(entries) {
  const seen = new Set();
  const out = [];
  for (const e of entries.slice().sort((a, b) => (a.shard === b.shard ? a.from - b.from : (a.shard < b.shard ? -1 : 1)))) {
    const key = `${e.shard}:${e.from}:${e.to}:${e.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

// Dry-run (default) or --apply. dry-run never touches disk.
async function quarantineSession(sessionDir, options = {}) {
  const apply = !!options.apply;
  const composeCutoffMs = options.composeCutoffMs;
  const minRun = options.minRun;
  const composeSgr = options.composeSgr;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};

  const sealedBases = await _listSealedShards(sessionDir);
  const report = { runs: [], rowsTotal: 0, rowsQuarantined: 0 };
  if (sealedBases.length === 0) return report;

  let lockAcquired = false;
  if (apply) {
    try {
      await fs.promises.writeFile(_lockPath(sessionDir), String(process.pid), { flag: 'wx', mode: 0o600 });
      lockAcquired = true;
    } catch (_e) {
      const err = new Error(`quarantine lock already held: ${_lockPath(sessionDir)}`);
      err.code = 'CTM_QUARANTINE_LOCKED';
      throw err;
    }
  }

  try {
    const idx = apply ? await _loadIndex(sessionDir) : null;
    for (const base of sealedBases) {
      const { gz } = _shardPaths(sessionDir, base);
      // eslint-disable-next-line no-await-in-loop -- one sealed shard at a time, deterministic order
      const rows = await _readShardRows(gz, true);
      report.rowsTotal += rows.length;
      const runs = classifyRuns(rows, { composeCutoffMs, minRun, composeSgr });
      for (const run of runs) report.runs.push({ shard: base, from: run.from, to: run.to, reason: run.reason, rows: run.to - run.from + 1 });
      if (runs.length === 0) continue;

      const quarantinedRows = [];
      const keptRows = [];
      for (const row of rows) {
        const hit = runs.find((r) => row.r >= r.from && row.r <= r.to);
        if (hit) quarantinedRows.push(row);
        else keptRows.push(row);
      }
      report.rowsQuarantined += quarantinedRows.length;

      if (!apply) continue;

      // eslint-disable-next-line no-await-in-loop -- sequential per-shard mutation, matches store.js's own seal path
      const qPath = await _quarantinedFilePath(sessionDir, base);
      // eslint-disable-next-line no-await-in-loop
      await _writeGzLines(qPath, quarantinedRows);
      // eslint-disable-next-line no-await-in-loop
      await _writeGzLines(gz, keptRows);

      const entry = idx.shards[base] || {};
      if (keptRows.length) {
        entry.firstRow = Math.min(...keptRows.map((r) => r.r));
        entry.lastRow = Math.max(...keptRows.map((r) => r.r));
        // eslint-disable-next-line no-await-in-loop
        entry.bytes = (await _statOrNull(gz))?.size || 0;
        entry.sealed = true;
        idx.shards[base] = entry;
      } else {
        delete idx.shards[base];
        // eslint-disable-next-line no-await-in-loop -- the shard is now empty; remove it rather than keep a 0-row entry
        try { await fs.promises.unlink(gz); } catch (_e) { /* expected: best-effort; an empty shard left on disk is harmless */ }
      }

      const nowMs = now();
      const newEntries = runs.map((r) => ({ from: r.from, to: r.to, reason: r.reason, shard: base, at: nowMs }));
      idx.quarantined = _dedupeQuarantineEntries([...(idx.quarantined || []), ...newEntries]);
      // Written after EVERY shard, not once at the end of the loop: a crash mid-loop
      // must never leave a shard already rewritten (rows moved to .quarantined.jsonl.gz)
      // without the index entry that gives its gap a `reason` -- rows are never lost
      // either way (they're in the quarantined file), but the crash window for a
      // reason-less gap shrinks from "the whole session" to "at most one shard".
      // eslint-disable-next-line no-await-in-loop -- one shard's index write per iteration, by design
      await _writeIndex(sessionDir, idx);
      log(`quarantine: ${base} moved ${quarantinedRows.length} row(s) across ${runs.length} run(s) -> ${path.basename(qPath)}`);
    }
  } finally {
    if (lockAcquired) {
      try { await fs.promises.unlink(_lockPath(sessionDir)); } catch (_e) { /* expected: best-effort lock release */ }
    }
  }

  return report;
}

// index.json's shape -> [{ from, to, reason }] for read()'s gap merge.
function quarantinedGaps(indexJson) {
  const list = (indexJson && Array.isArray(indexJson.quarantined)) ? indexJson.quarantined : [];
  return list
    .filter((e) => e && Number.isFinite(e.from) && Number.isFinite(e.to) && e.reason)
    .map((e) => ({ from: e.from, to: e.to, reason: e.reason }))
    .sort((a, b) => a.from - b.from);
}

// store.js's read() calls this with its already-computed reasonless `gaps` (missing
// rows, per invariant "absent means missing") plus the loaded index and request
// window. Quarantined rows are physically absent from their shard too, so the
// reasonless scan independently reports the same range -- this subtracts each
// quarantined range out of the reasonless gaps before merging, so a range is never
// reported twice (once bare, once with a reason). Reasoned gaps only coalesce with an
// adjacent gap of the SAME reason; a gap without a reason keeps today's coalescing.
function mergeGapsWithQuarantine(gaps, indexJson, reqStart, reqEnd) {
  const quarantineRanges = quarantinedGaps(indexJson)
    .map((g) => ({ from: Math.max(g.from, reqStart), to: Math.min(g.to, reqEnd), reason: g.reason }))
    .filter((g) => g.from <= g.to);
  const reasonless = quarantineRanges.length === 0 ? gaps : gaps.flatMap((g) => {
    let segments = [{ from: g.from, to: g.to }];
    for (const r of quarantineRanges) {
      const next = [];
      for (const seg of segments) {
        if (r.to < seg.from || r.from > seg.to) { next.push(seg); continue; }
        if (r.from > seg.from) next.push({ from: seg.from, to: r.from - 1 });
        if (r.to < seg.to) next.push({ from: r.to + 1, to: seg.to });
      }
      segments = next;
    }
    return segments;
  });
  const all = [...reasonless, ...quarantineRanges].sort((a, c) => a.from - c.from);
  const merged = [];
  for (const g of all) {
    if (g.from > g.to) continue;
    const last = merged[merged.length - 1];
    if (last && g.from <= last.to + 1 && last.reason === g.reason) last.to = Math.max(last.to, g.to);
    else merged.push(g.reason ? { from: g.from, to: g.to, reason: g.reason } : { from: g.from, to: g.to });
  }
  return merged;
}

module.exports = {
  classifyRuns,
  quarantineSession,
  quarantinedGaps,
  mergeGapsWithQuarantine,
  COMPOSE_SGR,
  MIN_RUN,
  _lockPath, // exposed for _enforceRetention's lock check in scrollback-archive-store.js
};
