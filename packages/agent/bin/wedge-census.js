#!/usr/bin/env node
'use strict';

// The READ-ONLY main-thread wedge census.
//
// WHAT IT MEASURES. Every time Memda's daemon main thread misses its heartbeat by 10 s, the
// watchdog worker writes one JSONL record (writer packages/agent/lib/main-thread-wedge-capture.js). This
// command reads those records and classifies each into EXACTLY ONE source by its FIRST APPLICATION
// FRAME, so the fix can be judged against a before/after count.
//
//   node packages/agent/bin/wedge-census.js [--dir <perf-incidents>] [--since <iso>] [--until <iso>]
//                                   [--backup-windows] [--json]
//
// The naive count -- grouping by the TOP frame -- is wrong: the top frame is usually the shared
// write-lock wrapper (`release`, `withSqliteWriteLock`, `stmt.run`) or a Node internal
// (`processTicksAndRejections`), which says nothing about who wrote. So classification skips a
// fixed set of wrapper/internal frames (CENSUS_RULES.wrapperFrames) and matches the first frame
// left against CENSUS_RULES.sources -- ONE exported table, so a source can be added without
// touching the matcher.
//
// READ-ONLY, ALWAYS. Nothing here writes a byte, opens a socket, or touches ports 3456/3457; it
// only reads the JSONL records and (for --backup-windows) the user journal and the daemon crash
// log. An unparsable record is a hard error (exit 2, naming file and line) -- a census that skips
// a line silently would under-count and could not be a gate input.
//
// Output: text by default, the whole report as an object with `--json`.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { journalctlUser } = require('@memda/shared/platform/systemd-user');
const { strFlag } = require('../lib/env-flags');
const { getDataDir } = require('../lib/ctm-data-dir');

const EXIT = { ok: 0, error: 2 };

// The record filename the writer uses: `<data dir>/perf-incidents/memda-wedge-<pid>.jsonl`.
const WEDGE_FILENAME_RE = /^memda-wedge-.*\.jsonl$/;

// The daemon crash log that carries Memda's own `daily-backup` scheduler-perf lines.
const CRASH_LOG_PREFIX = 'crash-primary.log';

// ---------------------------------------------------------------------------------------------
// The ONE rules table. `wrapperFrames` are frames that name the write-lock mechanism or a Node
// internal, never the caller; `sources` map the first application frame (or, for `anywhere`, any
// frame) to a source name. `below` handles a frame like `drain` whose own name is generic but
// whose stack still proves which subsystem it belongs to.
// ---------------------------------------------------------------------------------------------
const CENSUS_RULES = Object.freeze({
  wrapperFrames: Object.freeze([
    'release',
    'withSqliteWriteLock',
    '_acquire',
    '_fence',
    '_writeIdentity',
    'stmt.run',
    'prepareWithWriteLock',
    'isLikelyWriteSql',
    '_stripLeadingSqlComments',
    'processTicksAndRejections',
    'listOnTimeout',
    'processTimers',
    'runNextTicks',
    '(anonymous)',
    'runSync',
    // `apply` is the migration-runner wrapper (packages/shared/db-migration-runner.js:374 `function apply`),
    // the same class of framework frame as `runSync`: the usage-journal schema path reaches it as
    // apply -> ensureUsageJournalSchema -> createUsageJournal -> recoverOrphansInDirectory.
    'apply',
  ]),
  sources: Object.freeze([
    {
      source: 'sync-log-write',
      // `SyncWriteStream._write` or `SyncWriteStream` anywhere in the stack: a synchronous write to
      // a file (console/stdout) blocks the loop whatever sits above it.
      anywhere: Object.freeze(['SyncWriteStream']),
    },
    {
      source: 'gateway-route-sync',
      frames: Object.freeze([
        'syncOneGateway',
        'syncPortkeyGateways',
        'generateRouteGroups',
        'upsertRouteGroup',
        'replaceRouteGroupMembers',
        'validateRouteGroup',
        'modelIsLiveOnRow',
        'listModelsByProvider',
      ]),
    },
    {
      source: 'model-registry-upsert',
      frames: Object.freeze(['upsertLiveModels', 'upsertModelRegistryEntry', 'getModelRegistryEntry']),
    },
    {
      source: 'usage-journal',
      frames: Object.freeze([
        // The current producer name first; the pre-rename name is kept because the recorded
        // event-loop history is classified against the frame names it actually carried.
        'recoverOrphansInDirectory',
        'recoverOrphansWork',
        'createUsageJournal',
        'ensureUsageJournalSchema',
        'enqueueDefaultUsage',
      ]),
      // `drain`/`enqueue` are classified usage-journal only when a usage frame sits below them.
      below: Object.freeze(['drain', 'enqueue']),
    },
  ]),
});

function frameFn(frame) {
  return String((frame && frame.fn) || '');
}

// The first frame that is not a write-lock wrapper or Node internal; null when every frame is one.
function firstApplicationFrame(frames, wrapperFrames) {
  for (let i = 0; i < frames.length; i += 1) {
    if (!wrapperFrames.has(frameFn(frames[i]))) return { frame: frames[i], index: i };
  }
  return null;
}

// Classify one record's stack into exactly one source. `stack_status !== 'captured'` is `no-stack`
// (the thread was in the kernel); anything left over is `other:<first application frame fn>`.
function classifyStack(frames, stackStatus, rules = CENSUS_RULES) {
  if (stackStatus !== 'captured') return 'no-stack';
  const list = Array.isArray(frames) ? frames : [];
  const fns = list.map(frameFn);
  const wrapperFrames = new Set(rules.wrapperFrames);

  for (const rule of rules.sources) {
    if (rule.anywhere && rule.anywhere.some((needle) => fns.some((fn) => fn.includes(needle)))) {
      return rule.source;
    }
  }

  const first = firstApplicationFrame(list, wrapperFrames);
  const fn = first ? frameFn(first.frame) : (fns[0] || 'unknown');
  const below = first ? fns.slice(first.index + 1) : fns.slice(1);
  for (const rule of rules.sources) {
    if (rule.frames && rule.frames.includes(fn)) return rule.source;
    if (rule.below && rule.below.includes(fn)
      && below.some((candidate) => rule.frames.includes(candidate))) {
      return rule.source;
    }
  }
  return `other:${fn}`;
}

function recordSource(record) {
  return classifyStack(record && record.stack, record && record.stack_status);
}

// The perf-incidents directory the writer resolves (agent.js: packages/agent/lib/env-flags.js's
// MEMDA_DATA_DIR override, else packages/agent/lib/ctm-data-dir.js's getDataDir()), then `perf-incidents`.
function resolveIncidentsDir() {
  const base = strFlag('MEMDA_DATA_DIR', '') || getDataDir();
  return path.resolve(path.join(base, 'perf-incidents'));
}

// Read every `memda-wedge-*.jsonl` record under `dir`. A malformed line throws
// `{ file, line, message }` -- the caller turns that into exit 2, never a silent skip.
function readCensusRecords(dir, fsImpl = fs) {
  const files = fsImpl.readdirSync(dir).filter((name) => WEDGE_FILENAME_RE.test(name)).sort();
  const records = [];
  for (const name of files) {
    const file = path.join(dir, name);
    const text = fsImpl.readFileSync(file, 'utf8');
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch (error) {
        const failure = new Error(`unparsable wedge record: ${(error && error.message) || error}`);
        failure.file = file;
        failure.line = i + 1;
        throw failure;
      }
      records.push(record);
    }
  }
  return { files, records };
}

function parseTime(value) {
  if (value === undefined || value === null || value === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function filterByWindow(records, since, until) {
  const sinceMs = parseTime(since);
  const untilMs = parseTime(until);
  if (sinceMs === null && untilMs === null) return records;
  return records.filter((record) => {
    const t = parseTime(record && record.detected_at);
    if (t === null) return true; // an unreadable timestamp is kept, never dropped silently
    if (sinceMs !== null && t < sinceMs) return false;
    if (untilMs !== null && t > untilMs) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------------------------
// --backup-windows: two readers, both injectable for tests.
// ---------------------------------------------------------------------------------------------

// (a) CTM: the user journal's `backup_in_progress started <iso> deadline <iso>` lines; a window is
// start..deadline. `exec` returns the journal text (`journalctl --user -o cat`) through the platform
// seam, so this file never spells the service-manager program.
function readCtmBackupWindows({ exec = defaultJournalReader } = {}) {
  let text = '';
  try {
    text = exec() || '';
  } catch {
    /* expected: no user journal / journalctl absent -- there are simply no CTM windows to read */
    return [];
  }
  const seen = new Set();
  const windows = [];
  const re = /backup_in_progress started (\S+) deadline (\S+)/g;
  let match = re.exec(text);
  while (match) {
    const start = match[1];
    const end = match[2];
    const key = `${start}|${end}`;
    if (!seen.has(key) && parseTime(start) !== null && parseTime(end) !== null) {
      seen.add(key);
      windows.push({ start, end, source: 'ctm' });
    }
    match = re.exec(text);
  }
  return windows;
}

function defaultJournalReader() {
  // `--grep` filters server-side and is the same line-matching rule the parser applies; without it the
  // whole journal is hundreds of MB and overflows the exec buffer on this host. The program name lives
  // in the platform seam (packages/shared/platform/systemd-user.js), never here.
  const result = journalctlUser(['-o', 'cat', '--grep', 'backup_in_progress']);
  // An unlaunchable journal (absent binary, no bus) throws, so `readCtmBackupWindows` returns [].
  if (result && result.error) throw result.error;
  // A non-zero status is NOT an error: `--grep` exits 1 when nothing matches, i.e. no windows.
  return (result && result.stdout) || '';
}

// (b) Memda: the daemon crash log's `[scheduler-perf] job daily-backup took <n>ms` lines; the
// line's leading `[<iso>]` is the END, so the window is end-n..end.
function readMemdaBackupWindows({ logsDir = path.join(os.homedir(), '.memda', 'logs'), fsImpl = fs } = {}) {
  let files = [];
  try {
    files = fsImpl.readdirSync(logsDir).filter((name) => name.startsWith(CRASH_LOG_PREFIX));
  } catch {
    /* expected: the crash log directory may not exist on a fresh install -- no Memda windows */
    return [];
  }
  const re = /^\[(\S+)\][^\n]*\[scheduler-perf\] job daily-backup took (\d+)ms/;
  const windows = [];
  for (const name of files.sort()) {
    let text = '';
    try {
      text = fsImpl.readFileSync(path.join(logsDir, name), 'utf8');
    } catch {
      /* expected: a rotated/removed crash log between readdir and read -- skip that one file */
      continue;
    }
    for (const line of text.split('\n')) {
      const match = re.exec(line);
      if (!match) continue;
      const endMs = parseTime(match[1]);
      const tookMs = Number(match[2]);
      if (endMs === null || !Number.isFinite(tookMs)) continue;
      windows.push({ start: new Date(endMs - tookMs).toISOString(), end: new Date(endMs).toISOString(), source: 'memda' });
    }
  }
  return windows;
}

function inAnyWindow(iso, windows) {
  const t = parseTime(iso);
  if (t === null) return false;
  return windows.some((window) => {
    const start = parseTime(window.start);
    const end = parseTime(window.end);
    return start !== null && end !== null && t >= start && t <= end;
  });
}

// ---------------------------------------------------------------------------------------------
// Report building and formatting.
// ---------------------------------------------------------------------------------------------

function summarize(records, { dir, files, since, until, backupWindows = null } = {}) {
  const sources = new Map();
  const states = { D: 0, R: 0, other: 0 };
  let withStack = 0;
  for (const record of records) {
    const source = recordSource(record);
    const detectedAt = String((record && record.detected_at) || '');
    const state = String((record && record.linux && record.linux.state) || '');
    if (record && record.stack_status === 'captured') withStack += 1;
    if (state === 'D' || state === 'R') states[state] += 1;
    else states.other += 1;

    let row = sources.get(source);
    if (!row) {
      row = { source, count: 0, first: null, last: null };
      sources.set(source, row);
    }
    row.count += 1;
    if (detectedAt) {
      if (!row.first || detectedAt < row.first) row.first = detectedAt;
      if (!row.last || detectedAt > row.last) row.last = detectedAt;
    }
  }

  const rows = [...sources.values()]
    .map((row) => ({
      source: row.source,
      count: row.count,
      // Share of the records that HAVE a stack; `no-stack` is not one of them.
      pctOfStack: withStack && row.source !== 'no-stack'
        ? Math.round((row.count / withStack) * 1000) / 10
        : null,
      first: row.first,
      last: row.last,
    }))
    // Stable: count DESC, then source name -- so two runs over the same records are byte-identical.
    .sort((a, b) => (b.count - a.count) || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));

  const report = {
    dir: dir || null,
    since: since || null,
    until: until || null,
    files: files ? files.length : null,
    total: records.length,
    withStack,
    linuxStates: states,
    sources: rows,
  };

  if (backupWindows) {
    const inside = records.filter((record) => inAnyWindow(record && record.detected_at, backupWindows)).length;
    report.backupWindows = {
      count: backupWindows.length,
      inside,
      outside: records.length - inside,
      windows: backupWindows,
    };
  }
  return report;
}

function pad(text, width) {
  const value = String(text);
  return value.length >= width ? value : value + ' '.repeat(width - value.length);
}

function formatText(report) {
  const lines = [];
  const range = `${report.since || '-'} .. ${report.until || '-'}`;
  lines.push(`Wedge census — ${report.dir || '(no dir)'}`);
  lines.push(`window: ${range}   records: ${report.total}   with stack: ${report.withStack}   files: ${report.files}`);
  lines.push('');
  const nameWidth = report.sources.reduce((max, row) => Math.max(max, row.source.length), 'source'.length) + 2;
  lines.push(`${pad('source', nameWidth)}${pad('count', 7)}${pad('%stack', 8)}range`);
  for (const row of report.sources) {
    const pct = row.pctOfStack === null ? '—' : `${row.pctOfStack.toFixed(1)}%`;
    const range2 = row.first ? `${row.first} .. ${row.last}` : '—';
    lines.push(`${pad(row.source, nameWidth)}${pad(row.count, 7)}${pad(pct, 8)}${range2}`);
  }
  lines.push('');
  lines.push(`Linux state: D=${report.linuxStates.D} R=${report.linuxStates.R} other=${report.linuxStates.other}`);
  if (report.backupWindows) {
    const bw = report.backupWindows;
    lines.push(`Backup windows: ${bw.count} read; records inside=${bw.inside} outside=${bw.outside}`);
    for (const window of bw.windows) {
      lines.push(`  ${window.source}: ${window.start} .. ${window.end}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------------------------

const USAGE = 'usage: node packages/agent/bin/wedge-census.js [--dir <perf-incidents>] [--since <iso>] '
  + '[--until <iso>] [--backup-windows] [--json]';

function parseArgs(argv) {
  const opts = { dir: null, since: null, until: null, json: false, backupWindows: false, help: false };
  function value(arg, i) {
    const next = argv[i + 1];
    if (next === undefined) throw new Error(`${arg} needs a value\n${USAGE}`);
    return next;
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--backup-windows') opts.backupWindows = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dir') opts.dir = value(arg, i++);
    else if (arg === '--since') opts.since = value(arg, i++);
    else if (arg === '--until') opts.until = value(arg, i++);
    else throw new Error(`unknown argument: ${arg}\n${USAGE}`);
  }
  return opts;
}

// Runs the census and returns an exit code. `io` is injectable for tests; the process streams are
// the defaults.
function runCensus(argv, io = {}) {
  const out = io.out || ((text) => process.stdout.write(text));
  const err = io.err || ((text) => process.stderr.write(text));
  const fsImpl = io.fs || fs;
  const ctmWindows = io.ctmWindows || (() => readCtmBackupWindows());
  const memdaWindows = io.memdaWindows || (() => readMemdaBackupWindows());

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    err(`${(error && error.message) || error}\n`);
    return EXIT.error;
  }
  if (opts.help) {
    out(`${USAGE}\n`);
    return EXIT.ok;
  }

  const dir = opts.dir ? path.resolve(opts.dir) : resolveIncidentsDir();
  let read;
  try {
    read = readCensusRecords(dir, fsImpl);
  } catch (error) {
    if (error && error.file && error.line) {
      err(`${error.file}:${error.line}: ${error.message}\n`);
      return EXIT.error;
    }
    err(`cannot read ${dir}: ${(error && error.message) || error}\n`);
    return EXIT.error;
  }

  const records = filterByWindow(read.records, opts.since, opts.until);
  const backupWindows = opts.backupWindows ? [...ctmWindows(), ...memdaWindows()] : null;
  const report = summarize(records, { dir, files: read.files, since: opts.since, until: opts.until, backupWindows });

  if (opts.json) out(`${JSON.stringify(report, null, 2)}\n`);
  else out(formatText(report));
  return EXIT.ok;
}

function main() {
  process.exitCode = runCensus(process.argv.slice(2));
}

if (require.main === module) main();

module.exports = {
  EXIT,
  CENSUS_RULES,
  classifyStack,
  recordSource,
  resolveIncidentsDir,
  readCensusRecords,
  filterByWindow,
  readCtmBackupWindows,
  readMemdaBackupWindows,
  inAnyWindow,
  summarize,
  formatText,
  runCensus,
};
