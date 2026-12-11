#!/usr/bin/env node
'use strict';

// The read-only effectiveness census for the background-task termination contract.
//
// Three sources, one table, one line per metric:
//   ps           one `/bin/ps` read; rows whose command carries the vendor's snapshot signature
//                (`shell-snapshots/snapshot-`) are the agent's background shells (M3).
//   store        `<dataDir>/status-background/*.json` — the live hook-declared shell set (M1/M5).
//   diagnostics  `<dataDir>/telemetry.db` `session_diagnostics` — the terminal exit rows the ledger
//                writes for a hook shell that leaves the declared set (M1/M2/M5).
//
// It NEVER signals, never writes, never opens a socket, and exits 0 whatever happens: a source it
// cannot read prints `unavailable: <reason>` for the metrics that source feeds (report by
// default). Orphans are listed, never reaped — that is the point of the census.
//
//   node tools/bg-task-census.js [--json] [--data-dir DIR] [--since-hours H]

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const { projectDirs } = require('./lib-repo-layout.js');
const { resolveRepoRoot } = require('../packages/shared/repo-root.js');

const { getDataDir } = require('../packages/ctm/lib/data-dir');
// The ledger's own label -> deadline parser (the deadline lives in the command line). One
// grammar, so the census can never disagree with the nudge about what a declared deadline is.
const { bgDeadlineMsOf } = require('../packages/ctm/lib/session-status-ledger');

// PS_ARGS: identity triple plus the elapsed/cpu columns the report shows.
const PS_ARGS = Object.freeze(['-axo', 'pid=,ppid=,pgid=,etime=,time=,command=']);
const PS_TIMEOUT_MS = 10_000;
const PS_MAX_BUFFER = 8 * 1024 * 1024;

// The signature every Claude Code background shell's argv carries (M3).
const SNAPSHOT_MARKER = 'shell-snapshots/snapshot-';
const ARGV_HEAD_MAX = 120;
// M1 counts the quiet hours BEYOND the 30 min terminal quiet threshold: the spell below it is the
// grace the contract deliberately allows (BG_QUIET_MS in the ledger).
const QUIET_MS = 30 * 60_000;
const DEFAULT_SINCE_HOURS = 24;
const RETIRED = 'status-background-retired';
const EXPIRED = 'status-background-expired';
const OWNER_COMM = 'claude';

// `12345 35163 11195 04:42 0:00.00 /bin/zsh -c source …`
const PS_ROW_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/;
// The CLI wraps the real command in `eval '<command>'`, single quotes encoded as '"'"'.
const EVAL_RE = /\beval '(.*)'/;

function parsePsRows(text) {
  const rows = [];
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = PS_ROW_RE.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const pgid = Number(m[3]);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgid)) continue;
    rows.push({ pid, ppid, pgid, etime: m[4], cpu: m[5], command: String(m[6] == null ? '' : m[6]).trim() });
  }
  return rows;
}

function commandBase(command) {
  return path.basename(String(command || '').split(/\s+/)[0] || '');
}

// The `eval '…'` command text when the argv carries one, else the argv itself; clipped to 120 chars.
function argvHeadOf(command) {
  const raw = String(command || '');
  const m = EVAL_RE.exec(raw);
  const text = m ? m[1] : raw;
  return text.length > ARGV_HEAD_MAX ? text.slice(0, ARGV_HEAD_MAX) : text;
}

// The nearest ancestor whose command basename is `claude` (the session owner); else the parent. Never
// a name match on the snapshot row itself — identity is the process tree, not a pattern.
function ownerOf(byPid, row) {
  const seen = new Set();
  let cur = Number(row.ppid) || 0;
  while (cur > 0 && !seen.has(cur)) {
    seen.add(cur);
    const r = byPid.get(cur);
    if (!r) break;
    if (commandBase(r.command) === OWNER_COMM) return { ownerPid: r.pid, ownerComm: commandBase(r.command) };
    cur = Number(r.ppid) || 0;
  }
  const parent = byPid.get(Number(row.ppid) || 0);
  if (!parent) return { ownerPid: 0, ownerComm: '' };
  return { ownerPid: parent.pid, ownerComm: commandBase(parent.command) };
}

// Every proc row whose command carries the snapshot signature, as the report's table rows.
function tableRows(all) {
  const byPid = new Map(all.map(r => [r.pid, r]));
  const out = [];
  for (const r of all) {
    if (!r.command.includes(SNAPSHOT_MARKER)) continue;
    const owner = ownerOf(byPid, r);
    out.push({
      pid: r.pid, ppid: r.ppid, pgid: r.pgid, etime: r.etime, cpu: r.cpu,
      orphan: r.ppid === 1, ownerPid: owner.ownerPid, ownerComm: owner.ownerComm, argvHead: argvHeadOf(r.command),
    });
  }
  return out;
}

function snapshotRows(psText) {
  return tableRows(parsePsRows(psText));
}

// The vendor's exit cleanup is silent here by construction: the callback form is deliberate (the
// hermetic test runner's execFile wrapper drops util.promisify.custom).
function defaultReadPsText() {
  const binary = process.platform === 'darwin' ? '/bin/ps' : 'ps';
  return new Promise((resolve, reject) => {
    execFile(binary, PS_ARGS, { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER }, (error, out) => {
      if (error) { reject(error); return; }
      resolve(String(out));
    });
  });
}

function reasonOf(err) {
  return err && err.message ? String(err.message) : String(err || 'unknown');
}

// <dataDir>/status-background/*.json, hook-declared shells only (a leased entry is screen-derived),
// and only while the entry is still LIVE. A store record outlives its session (it exists for restart
// adoption), so counting every entry as live would inflate M1 and the M5 denominator with dead
// sessions' shells. Two tests, both from data already in hand — no second ps read and no liveness
// signal to the pid (never a signal call):
//   (a) the ledger's own expiry: `expiresAt` is a number greater than now (_bgExpire's rule);
//   (b) the record's top-level `pid` (the session's agent pid) is present in the SAME ps read the
//       census already made — `psPids` is that read's full pid set, null when ps was unavailable.
// An entry that fails either test is COUNTED, never dropped silently: `staleStore.expired` for (a),
// `staleStore.ownerGone` for (b) — a disjoint partition (an entry that is both counts once, under
// `expired`), so live + expired + ownerGone is the number of hook shells in the store.
// `psPids === null` (ps unavailable) means (b) cannot be checked: every entry passing (a) is live.
function loadLiveDeclared(dataDir, now, psPids = null) {
  const dir = path.join(dataDir, 'status-background');
  const live = [];
  const staleStore = { expired: 0, ownerGone: 0 };
  const names = fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort();
  for (const name of names) {
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch { continue; /* expected: a torn or hand-edited record reads as absent */ }
    if (!rec || !Array.isArray(rec.entries)) continue;
    const session = name.slice(0, -'.json'.length);
    const ownerPid = Number(rec.pid) || 0;
    for (const e of rec.entries) {
      if (!e || String(e.type) !== 'shell' || String(e.source || 'hook') !== 'hook') continue;
      const expiresAt = Number(e.expiresAt) || 0;
      if (!(expiresAt > now)) { staleStore.expired += 1; continue; }
      if (psPids && !psPids.has(ownerPid)) { staleStore.ownerGone += 1; continue; }
      const firstSeenAt = Number(e.firstSeenAt) || 0;
      const activeAt = Number(e.activeAt) || firstSeenAt;
      live.push({
        session, id: String(e.id || ''), type: 'shell', label: String(e.label || ''), source: 'hook',
        firstSeenAt, activeAt, expiresAt,
        quietForMs: Math.max(0, now - activeAt), deadlineMs: bgDeadlineMsOf(e.label),
      });
    }
  }
  return { live, staleStore };
}

// tools/generate-model-identity-golden.js:36-53's read-only open: better-sqlite3 is installed in the
// agent package's own node_modules in this checkout, and hoisted to the repository root by the OSS
// export's npm workspace, so it is resolved by NAME from the layout's directories. A literal
// `memda` segment cannot be right in both trees: the export moves the package to
// `packages/agent/` AND hoists its dependencies, so the old `path.join(__dirname, '..', 'memda',
// 'node_modules', 'better-sqlite3')` names a directory that exists in neither.
function _requireBetterSqlite3() {
  const root = resolveRepoRoot(__dirname);
  const paths = [projectDirs(root)['memda'], root]
    .filter((dir) => typeof dir === 'string' && dir.length > 0)
    .map((dir) => path.join(root, dir));
  return require(require.resolve('better-sqlite3', { paths }));
}

function sqliteUtc(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

// Read-only; never changes journal_mode; the handle is always closed. created_at is SQLite UTC text.
function readExitRows(dbPath, sinceMs) {
  const Database = _requireBetterSqlite3();
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare(
      'select session_id, event, details_json, created_at from session_diagnostics'
      + ' where event in (?, ?) and created_at >= ? order by created_at asc, id asc',
    ).all(RETIRED, EXPIRED, sqliteUtc(sinceMs));
    const out = [];
    for (const r of rows) {
      let payload = null;
      try { payload = JSON.parse(r.details_json); } catch { continue; /* expected: a mangled payload cannot be counted */ }
      if (!payload || typeof payload !== 'object') continue;
      out.push({ session: String(r.session_id || ''), event: String(r.event || ''), createdAt: String(r.created_at || ''), payload });
    }
    return out;
  } finally {
    db.close();
  }
}

// A spell longer than the window counts only for the part of it the window holds.
function clipToWindow(ms, now, windowStart) {
  return Math.max(0, Math.min(Number(ms) || 0, now - windowStart));
}

function median(sorted) {
  const n = sorted.length;
  if (!n) return null;
  const mid = Math.floor(n / 2);
  return n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Nearest-rank p95: the smallest value whose rank covers 95 % of the sample.
function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

// Pure: rows (from ps), live (from the store) and exit rows (from diagnostics) -> M1/M2/M3/M5.
// `sources` names what could not be read; a metric fed by a missing source reports unavailable.
function computeMetrics({ rows, live, exits, sources, now, windowStart }) {
  const diagMissing = sources.diagnostics === 'ok' ? '' : sources.diagnostics;
  const psMissing = sources.ps === 'ok' ? '' : sources.ps;
  const storeMissing = sources.store === 'ok' ? '' : sources.store;

  // M1: quiet-shell-hours in the window, beyond the 30 min terminal quiet threshold.
  let unmeasured = 0;
  let exitQuietMs = 0;
  for (const r of exits) {
    const q = r.payload.quietForMs;
    if (!Number.isFinite(Number(q))) { unmeasured += 1; continue; }
    exitQuietMs += Math.max(0, clipToWindow(q, now, windowStart) - QUIET_MS);
  }
  let liveQuietMs = 0;
  for (const e of live) liveQuietMs += Math.max(0, clipToWindow(e.quietForMs, now, windowStart) - QUIET_MS);
  const quietMs = exitQuietMs + liveQuietMs;
  const M1 = {
    hours: diagMissing ? null : quietMs / 3600_000,
    liveHours: liveQuietMs / 3600_000,
    unmeasured,
    label: 'lower bound: terminal quiet spells only',
    unavailable: diagMissing,
  };

  // M2: nudge -> retire latency over retired rows whose first nudge landed inside the window.
  const lats = exits
    .filter(r => r.event === RETIRED && Number(r.payload.nudgeCount) > 0 && Number.isFinite(Number(r.payload.sinceFirstNudgeMs)))
    .map(r => Number(r.payload.sinceFirstNudgeMs))
    .sort((a, b) => a - b);
  const M2 = {
    n: lats.length, medianMs: median(lats), p95Ms: percentile(lats, 0.95), unavailable: diagMissing,
  };

  // M3: snapshot-signature rows whose parent is gone (report only; never reaped).
  const orphanCount = rows.filter(r => r.orphan).length;
  const M3 = { orphans: psMissing ? null : orphanCount, unavailable: psMissing };

  // M5: deadline coverage over shell exit rows and live hook shells alike.
  const shellExits = exits.filter(r => r.payload.type === 'shell');
  const covered = shellExits.filter(r => r.payload.deadlineMs != null).length + live.filter(e => e.deadlineMs != null).length;
  const total = shellExits.length + live.length;
  const M5 = {
    covered, total, pct: total ? (covered / total) * 100 : null,
    unavailable: diagMissing || storeMissing,
  };

  return { M1, M2, M3, M5 };
}

async function buildReport({ dataDir, sinceHours = DEFAULT_SINCE_HOURS, now = Date.now(), psText = null, readPsText = defaultReadPsText } = {}) {
  const windowStart = now - sinceHours * 3600_000;
  const sources = { ps: 'ok', store: 'ok', diagnostics: 'ok', staleStore: { expired: 0, ownerGone: 0 } };

  // ONE ps read; its full pid set is the liveness test for store records (see loadLiveDeclared).
  let ps = '';
  if (psText === null) {
    try { ps = await readPsText(); } catch (err) { sources.ps = `unavailable: ${reasonOf(err)}`; }
  } else {
    ps = String(psText);
  }
  const all = sources.ps === 'ok' ? parsePsRows(ps) : [];
  const rows = tableRows(all);
  const psPids = sources.ps === 'ok' ? new Set(all.map(r => r.pid)) : null;

  let live = [];
  try {
    const declared = loadLiveDeclared(dataDir, now, psPids);
    live = declared.live;
    sources.staleStore = declared.staleStore;
  } catch (err) {
    if (!(err && err.code === 'ENOENT')) sources.store = `unavailable: ${reasonOf(err)}`;
  }

  let exits = [];
  try {
    exits = readExitRows(path.join(dataDir, 'telemetry.db'), windowStart);
  } catch (err) {
    sources.diagnostics = `unavailable: ${reasonOf(err)}`;
  }

  return {
    rows,
    live,
    metrics: computeMetrics({ rows, live, exits, sources, now, windowStart }),
    window: { sinceHours, start: new Date(windowStart).toISOString(), end: new Date(now).toISOString() },
    sources,
  };
}

function fmtMs(ms) {
  if (ms == null) return 'n/a';
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`;
}

function renderTable(rows) {
  const head = ['pid', 'ppid', 'pgid', 'etime', 'cpu', 'orphan', 'ownerPid', 'ownerComm', 'argvHead'];
  const body = rows.map(r => [
    r.pid, r.ppid, r.pgid, r.etime, r.cpu, r.orphan ? 'yes' : 'no', r.ownerPid, r.ownerComm || '-', r.argvHead,
  ]);
  const cells = [head, ...body];
  const widths = head.map((_, i) => Math.max(...cells.map(c => String(c[i]).length)));
  const last = head.length - 1;
  return cells.map((c, i) => c.map((v, j) => (i === 0 || j === last ? String(v).padEnd(widths[j]) : String(v).padStart(widths[j]))).join('  ')).join('\n');
}

function renderText(report) {
  const { rows, metrics, window: win, sources } = report;
  const lines = [];
  lines.push(`bg task census — ${win.end} — window ${win.sinceHours} h (since ${win.start})`);
  lines.push(`${rows.length} snapshot-signature row(s)`);
  lines.push(renderTable(rows));
  const m = metrics;
  lines.push(m.M1.unavailable
    ? `M1 quiet-shell-hours: unavailable: ${m.M1.unavailable}`
    : `M1 quiet-shell-hours: ${m.M1.hours.toFixed(1)} h (${m.M1.label}${m.M1.unmeasured ? `; unmeasured ${m.M1.unmeasured} exit row(s)` : ''})`);
  lines.push(m.M2.unavailable
    ? `M2 nudge->retire latency: unavailable: ${m.M2.unavailable}`
    : (m.M2.n === 0
      ? 'M2 nudge->retire latency: n=0'
      : `M2 nudge->retire latency: median ${fmtMs(m.M2.medianMs)}, p95 ${fmtMs(m.M2.p95Ms)}, n=${m.M2.n}`));
  lines.push(m.M3.unavailable
    ? `M3 orphan count: unavailable: ${m.M3.unavailable}`
    : `M3 orphan count: ${m.M3.orphans}`);
  lines.push(m.M5.unavailable
    ? `M5 deadline coverage: unavailable: ${m.M5.unavailable}`
    : (m.M5.pct == null
      ? `M5 deadline coverage: ${m.M5.covered}/${m.M5.total} (n/a)`
      : `M5 deadline coverage: ${m.M5.covered}/${m.M5.total} (${m.M5.pct.toFixed(1)}%)`));
  lines.push(`sources: ps=${sources.ps} store=${sources.store} diagnostics=${sources.diagnostics}`);
  // Store liveness is reported even when it is 0/0: a record outlives its session, so "how many of
  // its shells were stale" is exactly the number that keeps M1 and M5 honest.
  const stale = sources.staleStore || { expired: 0, ownerGone: 0 };
  lines.push(sources.ps === 'ok'
    ? `store: ${report.live.length} live hook shells, ${stale.expired} expired, ${stale.ownerGone} owner gone`
    : `store: ${report.live.length} live hook shells, ${stale.expired} expired, owner check unavailable`);
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = { json: false, dataDir: getDataDir(), sinceHours: DEFAULT_SINCE_HOURS };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--data-dir') { opts.dataDir = path.resolve(String(argv[i + 1] || '')); i += 1; }
    else if (arg === '--since-hours') { const n = Number(argv[i + 1]); opts.sinceHours = Number.isFinite(n) && n > 0 ? n : DEFAULT_SINCE_HOURS; i += 1; }
  }
  return opts;
}

function renderJson(report) {
  return JSON.stringify({ rows: report.rows, live: report.live, metrics: report.metrics, window: report.window, sources: report.sources });
}

async function main(argv) {
  const opts = parseArgs(argv);
  const report = await buildReport({ dataDir: opts.dataDir, sinceHours: opts.sinceHours });
  process.stdout.write(`${opts.json ? renderJson(report) : renderText(report)}\n`);
}

if (require.main === module) {
  main(process.argv.slice(2)).then(() => { process.exitCode = 0; }, (err) => {
    process.stderr.write(`bg-task-census: ${reasonOf(err)}\n`);
    process.exitCode = 0;
  });
}

module.exports = {
  PS_ARGS, SNAPSHOT_MARKER, ARGV_HEAD_MAX, QUIET_MS, DEFAULT_SINCE_HOURS,
  parsePsRows, snapshotRows, ownerOf, argvHeadOf, loadLiveDeclared, readExitRows,
  computeMetrics, buildReport, renderText, renderJson, parseArgs, main,
};
