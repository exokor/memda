#!/usr/bin/env node
'use strict';

/*
 * run.js — the stall-recall runner.
 *
 * Drives an ALREADY-RUNNING dev CTM instance (started separately with tests-slow/stall-recall/
 * inject.js preloaded — see README.md). For each stall kind × repetition it writes the trigger
 * file, waits, then collects what every product surface recorded for that window and scores the
 * result with score.js.
 *
 *   node tests-slow/stall-recall/run.js --port 4836 --data-dir /tmp/memda-dev-4836 \
 *        [--kinds S1b,S2] [--reps 1] [--spacing-ms 40000] [--settle-ms 30000] [--json] [--out <path>]
 *
 * SAFETY: refuses to start (exit 2, with a message) when the port is 3456/3457 or the data
 * directory resolves to ~/.memda/data — the owner's live instance. It never starts, restarts or
 * stops a process; it only writes the trigger file and reads the surfaces.
 *
 * Surfaces collected (see score.js for how each is judged):
 *   dev-server-log                     console log `[main-stall] main heartbeat delayed Nms` lines
 *   stall-jsonl.dev-data-dir           <data-dir>/logs/ctm-main-stalls.jsonl
 *   stall-jsonl.home-log               ~/.memda/logs/ctm-main-stalls.jsonl (reported separately)
 *   telemetry.session_diagnostics      `mainloop-stall` rows in <data-dir>/telemetry.db
 *   diagnostics.event-loop-incidents   GET /api/diagnostics/event-loop -> `incidents` ring
 *   services-status.golden_signals.event_loop_p99_ms   GET /api/services/status (a VALUE)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { score, renderMarkdown, STATUS_SURFACE } = require('./score');

const LIVE_PORTS = new Set([3456, 3457]);
const LIVE_DATA_DIR = path.join(os.homedir(), '.memda', 'data');
const STALL_EVENTS_SCORED = ['mainloop-stall'];

function usage() {
  return [
    'usage: node tests-slow/stall-recall/run.js --port <dev port> --data-dir <dev data dir> [options]',
    '',
    '  --port <n>          dev CTM port (refuses 3456/3457)',
    '  --data-dir <path>   dev data directory (refuses ~/.memda/data)',
    '  --kinds <list>      comma-separated kinds to run (default: all of S1a S1b S2 S3 S4 S5 S6 S7 S8)',
    '  --reps <n>          repetitions per kind (default 3)',
    '  --spacing-ms <n>    minimum gap between injections (default 40000)',
    '  --settle-ms <n>     wait after each injection before collecting (default 30000)',
    '  --trigger <path>    trigger file (default <data-dir>/stall-recall-trigger)',
    '  --inject-log <path> injector log (default <data-dir>/stall-recall-inject.log)',
    '  --console-log <path> dev server console log (default <data-dir>/dev.log)',
    '  --json              print the raw evidence JSON instead of the markdown matrix',
    '  --out <path>        write the full result JSON to this path',
  ].join('\n');
}

function parseArgs(argv) {
  const out = {
    port: null,
    dataDir: null,
    kinds: ['S1a', 'S1b', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8'],
    reps: 3,
    spacingMs: 40000,
    settleMs: 30000,
    trigger: null,
    injectLog: null,
    consoleLog: null,
    json: false,
    out: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => argv[++i];
    if (arg === '--port') out.port = Number(take());
    else if (arg === '--data-dir') out.dataDir = take();
    else if (arg === '--kinds') out.kinds = String(take()).split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--reps') out.reps = Number(take());
    else if (arg === '--spacing-ms') out.spacingMs = Number(take());
    else if (arg === '--settle-ms') out.settleMs = Number(take());
    else if (arg === '--trigger') out.trigger = take();
    else if (arg === '--inject-log') out.injectLog = take();
    else if (arg === '--console-log') out.consoleLog = take();
    else if (arg === '--json') out.json = true;
    else if (arg === '--out') out.out = take();
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

// Pure: the refusal decision. Returns null when the target is safe, else a message + a reason
// code. Kept separate from main() so a test can assert the refusal with no process started.
function checkTarget({ port, dataDir }) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { reason: 'bad-port', message: `run.js: --port must be an integer 1..65535, got ${JSON.stringify(port)}` };
  }
  if (LIVE_PORTS.has(port)) {
    return { reason: 'live-port', message: `run.js: refusing port ${port} — that is the owner's live CTM instance (ports 3456/3457 are never contacted)` };
  }
  if (!dataDir) {
    return { reason: 'missing-data-dir', message: 'run.js: --data-dir is required' };
  }
  let resolved;
  try {
    resolved = path.resolve(dataDir);
  } catch (e) {
    /* expected: an unparsable data-dir string cannot be accepted as a target; fall through to refusal below */
    resolved = null;
  }
  if (!resolved) {
    return { reason: 'bad-data-dir', message: `run.js: cannot resolve --data-dir ${JSON.stringify(dataDir)}` };
  }
  if (resolved === path.resolve(LIVE_DATA_DIR)) {
    return { reason: 'live-data-dir', message: `run.js: refusing data dir ${resolved} — that is the owner's live data directory` };
  }
  return null;
}

function httpGetJson(port, pathName, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathName, timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(body), error: null });
        } catch (e) {
          /* expected: a non-JSON body (an HTML error page, an empty 502) is reported as an error, not thrown */
          resolve({ status: res.statusCode, json: null, error: 'invalid-json' });
        }
      });
    });
    req.on('error', (e) => resolve({ status: 0, json: null, error: String(e && e.message) }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null, error: 'timeout' }); });
  });
}

function readJsonlRecords(file, surface) {
  const records = [];
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return records; // expected: the stall log file may not exist yet (no stall recorded)
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (e) {
      continue; // expected: a partially written trailing line -- skip it, keep the rest
    }
    const at = Number(obj.at || obj.atMs || obj.endedAt || obj.startedAt || 0);
    const startAt = Number(obj.startedAt || at);
    records.push({
      surface,
      instance: typeof obj.instance === 'string' ? obj.instance : null,
      at: Number.isFinite(startAt) ? startAt : at,
      endAt: Number.isFinite(Number(obj.endedAt)) ? Number(obj.endedAt) : at,
      ms: Number.isFinite(Number(obj.blockedMs)) ? Number(obj.blockedMs)
        : (Number.isFinite(Number(obj.durationMs)) ? Number(obj.durationMs) : null),
      event: 'mainloop-stall',
      text: line.slice(0, 400),
    });
  }
  return records;
}

function readConsoleStallLines(file) {
  const records = [];
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return records; // expected: no console log captured for this run
  }
  for (const line of raw.split('\n')) {
    const m = line.match(/\[(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\]/);
    if (!m) continue;
    const at = Date.parse(m[1]);
    if (!Number.isFinite(at)) continue;
    if (!/\[main-stall\] main heartbeat delayed/i.test(line)) continue;
    const g = line.match(/delayed\s+(\d+(?:\.\d+)?)\s*ms/);
    records.push({
      surface: 'dev-server-log',
      at,
      endAt: at,
      ms: g ? Number(g[1]) : null,
      kind: 'main-stall-log',
      text: line.slice(0, 400),
    });
  }
  return records;
}

function readDiagnosticRows(dbFile) {
  const records = [];
  let Database;
  try {
    Database = require('better-sqlite3'); // literal specifier: resolved from this file, never by cwd
  } catch (e) {
    return records; // expected: better-sqlite3 is not resolvable from here -- the surface is skipped
  }
  let db;
  try {
    db = new Database(dbFile, { readonly: true, fileMustExist: true });
  } catch (e) {
    return records; // expected: no telemetry.db yet on a fresh dev instance
  }
  try {
    const rows = db.prepare(`
      SELECT created_at AS createdAt, event AS event, details_json AS raw
      FROM session_diagnostics
      WHERE event IN (${STALL_EVENTS_SCORED.map(() => '?').join(',')})
      ORDER BY created_at, id
    `).all(...STALL_EVENTS_SCORED);
    for (const row of rows) {
      let json = {};
      try {
        json = JSON.parse(row.raw) || {};
      } catch (e) {
        json = {}; // expected: a malformed details_json on one row -- keep the row, drop its fields
      }
      const at = Number(json.startedAt) || Date.parse(String(row.createdAt).replace(' ', 'T') + 'Z');
      records.push({
        surface: 'telemetry.session_diagnostics',
        at: Number.isFinite(at) ? at : 0,
        endAt: Number(json.endedAt) || (Number.isFinite(at) ? at : 0),
        ms: Number.isFinite(Number(json.blockedMs)) ? Number(json.blockedMs) : null,
        event: String(row.event),
        text: String(row.raw).slice(0, 400),
      });
    }
  } catch (e) {
    return records; // expected: the session_diagnostics table may not exist on an old/blank db
  } finally {
    try { db.close(); } catch (e) { /* expected: best-effort close of the read-only handle */ }
  }
  return records;
}

async function collectSurfaces({ port, dataDir, consoleLog, sinceMs }) {
  const records = [];
  records.push(...readConsoleStallLines(consoleLog));
  // Mirrors the product rule, lib/mainloop-stall-row.js stallLogPath(): only the PRIMARY instance
  // appends to the shared ~/.memda/logs; a dev/test instance keeps its stall JSONL under its own
  // data directory's `logs/` subdirectory. run.js refuses the live port/data-dir, so the dev form
  // is the only one it can ever read (a file at <data-dir>/ctm-main-stalls.jsonl never exists and
  // scored this surface 0/27 on the first real run).
  records.push(...readJsonlRecords(path.join(dataDir, 'logs', 'ctm-main-stalls.jsonl'), 'stall-jsonl.dev-data-dir'));
  // The home log is SHARED with the primary instance, so a line in it is only evidence about THIS
  // run when it falls inside the run's own window -- otherwise every pre-existing primary row would
  // read as "the dev instance wrote into the shared log directory".
  const homeLog = readJsonlRecords(path.join(os.homedir(), '.memda', 'logs', 'ctm-main-stalls.jsonl'), 'stall-jsonl.home-log')
    .filter((r) => Number(r.endAt || r.at) >= Number(sinceMs || 0))
    // The primary writes its own rows here during the run; only a non-primary row is the leak.
    .filter((r) => r.instance !== 'primary');
  records.push(...homeLog);
  records.push(...readDiagnosticRows(path.join(dataDir, 'telemetry.db')));

  const incidents = await httpGetJson(port, '/api/diagnostics/event-loop');
  if (incidents.json && Array.isArray(incidents.json.incidents)) {
    for (const inc of incidents.json.incidents) {
      records.push({
        surface: 'diagnostics.event-loop-incidents',
        at: Number(inc.startedAt) || Number(inc.endedAt) || 0,
        endAt: Number(inc.endedAt) || Number(inc.startedAt) || 0,
        ms: Number.isFinite(Number(inc.blockedMs)) ? Number(inc.blockedMs) : null,
        kind: 'event-loop-incident',
        text: JSON.stringify({ op: inc.op, blockedMs: inc.blockedMs, id: inc.id }).slice(0, 400),
      });
    }
  }

  return {
    records,
    homeLogDuringRun: homeLog.length,
    endpoints: { incidents: incidents.status },
  };
}

// The golden signal is a VALUE with no window of its own, so it is sampled once per injection and
// bound to that injection's window: a reading above the alarm then means "the product's own p99
// alarm was crossed during THIS stall, and the runner saw it". Collected at the end instead, the
// sample would fall outside every injection window and the alarm rule could never fire.
async function sampleStatus(port, at, endAt) {
  const status = await httpGetJson(port, '/api/services/status');
  const gs = status.json && status.json.golden_signals;
  return {
    record: {
      surface: STATUS_SURFACE,
      at,
      endAt,
      ms: null,
      valueMs: gs ? Number(gs.event_loop_p99_ms) : null,
      text: 'golden_signals.event_loop_p99_ms (a value; a detection only above its alarm threshold)',
    },
    httpStatus: status.status,
    valueMs: gs ? Number(gs.event_loop_p99_ms) : null,
  };
}

function readGroundTruth(injectLog, kind, sinceMs) {
  let raw;
  try {
    raw = fs.readFileSync(injectLog, 'utf8');
  } catch (e) {
    return null; // expected: no inject log yet
  }
  const lines = raw.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch (e) { return null; } // expected: skip a partial line
  }).filter(Boolean);
  const hits = lines.filter((l) => l.ev === 't1' && l.kind === kind && Number(l.t0_epoch_ms) >= sinceMs);
  return hits.length ? hits[hits.length - 1] : null;
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return 0;
  }
  const refusal = checkTarget({ port: args.port, dataDir: args.dataDir });
  if (refusal) {
    process.stderr.write(refusal.message + '\n');
    return 2;
  }

  const dataDir = path.resolve(args.dataDir);
  const trigger = args.trigger || path.join(dataDir, 'stall-recall-trigger');
  const injectLog = args.injectLog || path.join(dataDir, 'stall-recall-inject.log');
  const consoleLog = args.consoleLog || path.join(dataDir, 'dev.log');

  process.stderr.write(`[stall-recall] port=${args.port} data-dir=${dataDir} kinds=${args.kinds.join(',')} reps=${args.reps}\n`);

  const injections = [];
  const statusRecords = [];
  const statusSamples = [];
  let n = 0;
  const startEpoch = Date.now();
  for (let rep = 1; rep <= args.reps; rep += 1) {
    for (const kind of args.kinds) {
      n += 1;
      const due = startEpoch + (n - 1) * args.spacingMs;
      const now = Date.now();
      if (now < due) await sleep(due - now);
      const injectAt = Date.now();
      fs.writeFileSync(trigger, kind + '\n');
      process.stderr.write(`[stall-recall] injected ${kind} (rep ${rep}) at ${new Date(injectAt).toISOString()}\n`);
      await sleep(args.settleMs);
      const truth = readGroundTruth(injectLog, kind, injectAt - 1000);
      const t1 = truth && truth.t1_epoch_ms ? Number(truth.t1_epoch_ms) : injectAt;
      injections.push({
        kind,
        rep,
        t0: injectAt,
        t1,
        truthMs: truth ? Number(truth.blocked_ms) : null,
      });
      const status = await sampleStatus(args.port, injectAt, t1);
      statusRecords.push(status.record);
      statusSamples.push({ kind, rep, httpStatus: status.httpStatus, valueMs: status.valueMs });
    }
  }

  const collected = await collectSurfaces({ port: args.port, dataDir, consoleLog, sinceMs: startEpoch });
  const records = [...collected.records, ...statusRecords];
  const matrix = score({ injections, records });

  const result = {
    meta: {
      generatedAtUtc: new Date().toISOString(),
      port: args.port,
      dataDir,
      kinds: args.kinds,
      reps: args.reps,
      trigger,
      injectLog,
      consoleLog,
      endpoints: collected.endpoints,
      statusSamples,
      homeLogSideEffect: collected.homeLogDuringRun > 0,
    },
    injections,
    records,
    matrix,
  };

  if (args.out) fs.writeFileSync(args.out, JSON.stringify(result, null, 2) + '\n');
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else console.log(renderMarkdown(matrix, { port: args.port, dataDir }));
  if (result.meta.homeLogSideEffect) {
    process.stderr.write('[stall-recall] NOTE: a stall line appeared under ~/.memda/logs/ctm-main-stalls.jsonl — '
      + 'the dev instance wrote into the shared log directory (reported separately, never hidden).\n');
  }
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    process.stderr.write(`[stall-recall] fatal: ${(err && err.stack) || err}\n`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, checkTarget, readJsonlRecords, readConsoleStallLines, readGroundTruth, LIVE_PORTS, LIVE_DATA_DIR };
