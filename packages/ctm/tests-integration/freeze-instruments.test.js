'use strict';

// unit coverage for the two freeze instruments this change puts in the repository --
// `bin/freeze-census.js --fleet` and `tests-slow/stall-recall/`.
//
//   `--fleet --json` on a fixture DB returns the expected per-day object
//   the census opens read-only (fixture size + mtime unchanged) and produces the same
//          bytes on the non-fleet path as before the flag existed (asserted structurally: no
//          --fleet flag reaches runCensus, and the CLI writes nothing to the file)
//   run.js refuses the live port and the live data directory (no process started)
//   score.js does not count a bare status value or an unrelated periodic row as a detection
//
// Every fixture DB is a SYNTHETIC temp file (mkdtemp) -- never the real CTM data dir, never a
// bare db.initDb(). Timestamps are made up; nothing here reads a wall clock for an assertion.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

// The CLI under test, resolved through the module system (never a literal layout segment, so the
// tools -> memda-oss export's path map still finds it) -- `layout-literal-lint` owns this rule.
const CLI = require.resolve('../bin/freeze-census.js');
const SCORE = require('../tests-slow/stall-recall/score');
const RUN = require('../tests-slow/stall-recall/run');

const SESSION_DIAGNOSTICS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS session_diagnostics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    event TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now'))
  );
`;

function ts(epochMs) {
  return new Date(epochMs).toISOString().slice(0, 19).replace('T', ' ');
}

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-instruments-test-'));
  const dbPath = path.join(dir, 'telemetry.db');
  const db = new Database(dbPath);
  db.exec(SESSION_DIAGNOSTICS_SCHEMA_SQL);
  return { dir, dbPath, db };
}

function runCli(args) {
  try {
    const out = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    return { status: 0, stdout: out, stderr: '' };
  } catch (e) {
    return { status: e.status, stdout: e.stdout || '', stderr: e.stderr || '' };
  }
}

// -------------------------------------------------------------------------
// the --fleet census
// -------------------------------------------------------------------------

test('freeze-census --fleet --json reproduces the expected per-day object from a fixture', () => {
  const { db, dbPath } = makeFixture();
  const now = Date.now();
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)');

  // Two rollups on the same UTC day, one of them carrying 0 samples (excluded from percentiles).
  ins.run('s1', 'typing-latency-rollup', JSON.stringify({
    ktpSamples: 10, p50Ms: 50, p95Ms: 200, p99Ms: 300, maxMs: 500,
    mainLoopBlockedMs: 250, mainLoopTopOp: { name: '(unknown)', maxMs: 250, cpuFraction: 0.1 },
  }), ts(now - 3600e3));
  ins.run('s1', 'typing-latency-rollup', JSON.stringify({
    ktpSamples: 20, p50Ms: 60, p95Ms: 400, p99Ms: 900, maxMs: 1500,
    mainLoopBlockedMs: 1200, mainLoopTopOp: { name: 'timer:flush-rollups', maxMs: 1200, cpuFraction: 0.9 },
  }), ts(now - 3500e3));
  ins.run('s1', 'typing-latency-rollup', JSON.stringify({
    ktpSamples: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0,
  }), ts(now - 3400e3));

  // Slow interactions: two with a paint stamp, one without (its ktpMs is key-to-expiry).
  ins.run('s1', 'typing-interaction-slow', JSON.stringify({ ktpMs: 500, paintedMs: 500, lastStage: 'painted' }), ts(now - 3300e3));
  ins.run('s1', 'typing-interaction-slow', JSON.stringify({ ktpMs: 1500, paintedMs: 1500, lastStage: 'painted' }), ts(now - 3200e3));
  ins.run('s1', 'typing-interaction-slow', JSON.stringify({ ktpMs: 80000, paintedMs: null, lastStage: 'mirror-revision' }), ts(now - 3100e3));

  // mainloop-stall rows (event; present here to prove the census reads the shape).
  ins.run('__host__', 'mainloop-stall', JSON.stringify({ class: 'js-sync', op: 'eval-injected-busy-loop', blockedMs: 600, startedAt: now - 3000e3 }), ts(now - 3000e3));
  ins.run('__host__', 'mainloop-stall', JSON.stringify({ class: 'unknown', op: '', blockedMs: 400, startedAt: now - 2900e3 }), ts(now - 2900e3));

  // An unrelated periodic row that must never be counted anywhere.
  ins.run('s2', 'host-threadpool', JSON.stringify({ n: 1 }), ts(now - 2800e3));
  db.close();

  const before = fs.statSync(dbPath);
  const res = runCli(['--fleet', '--db', dbPath, '--days', '7', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);

  assert.equal(parsed.meta.readOnly, true);
  assert.equal(parsed.meta.fleet, true);
  assert.equal(parsed.days.length, 1, 'one UTC day in the fixture');
  const day = parsed.days[0];

  // keystrokes covered = sum of ktpSamples (0 + 10 + 20); samples of 0 excluded from percentiles
  assert.equal(day.keystrokes.covered, 30);
  assert.equal(day.keystrokes.rollupRows, 3);
  assert.equal(day.keystrokes.rowsWithSamples, 2);
  assert.equal(day.keystrokes.rowsWithoutSamples, 1);
  // weighted p50: weights 10 (value 50) and 20 (value 60); target 15 falls in the heavier row.
  assert.equal(day.keystrokes.weightedP50Ms, 60);
  assert.equal(day.keystrokes.weightedP95Ms, 400);
  assert.equal(day.keystrokes.weightedP99Ms, 900);
  assert.equal(day.keystrokes.maxKtpMs, 1500);

  // typing minutes with main-loop blocking
  assert.equal(day.mainLoop.rollupRowsWithBlockData, 2);
  assert.equal(day.mainLoop.minutesBlockedGe200, 2);
  assert.equal(day.mainLoop.minutesBlockedGe1000, 1);
  assert.equal(day.mainLoop.worstMinuteBlockedMs, 1200);
  assert.equal(day.mainLoop.topBlockerNamed, 1);
  assert.equal(day.mainLoop.topBlockerUnknown, 1);

  // slow-interaction paint split + lastStage distribution
  assert.equal(day.slowInteractions.rows, 3);
  assert.equal(day.slowInteractions.hasPaintStamp, 2);
  assert.equal(day.slowInteractions.noPaintStamp, 1);
  assert.deepEqual(day.slowInteractions.lastStageNoPaint, [{ lastStage: 'mirror-revision', rows: 1 }]);
  // >100 ms is never available (no row persists keystrokes below the 300 ms emit threshold);
  // >300 and >1000 are available on a day that has a painted slow row.
  assert.equal(day.keystrokeThresholds.over100Ms.available, false);
  assert.equal(day.keystrokeThresholds.over300Ms.available, true);
  assert.equal(day.keystrokeThresholds.over300Ms.count, 2);
  assert.equal(day.keystrokeThresholds.over1000Ms.count, 1);

  // mainloop-stall: count, named-class share, top class/op by summed blockedMs
  assert.equal(day.mainloopStall.rows, 2);
  assert.equal(day.mainloopStall.namedClassShare, 0.5);
  assert.deepEqual(day.mainloopStall.topClassOp[0], { class: 'js-sync', op: 'eval-injected-busy-loop', blockedMs: 600, rows: 1 });

  // the read-only open left the file exactly as it was
  const after = fs.statSync(dbPath);
  assert.equal(after.size, before.size, 'fixture size unchanged');
  assert.equal(after.mtimeMs, before.mtimeMs, 'fixture mtime unchanged');
});

test('freeze-census --fleet --json reports unavailable keystroke counts honestly on an empty day', () => {
  const { db, dbPath } = makeFixture();
  const now = Date.now();
  db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)')
    .run('s1', 'typing-interaction-slow', JSON.stringify({ ktpMs: 900, paintedMs: null, lastStage: 'frame-posted' }), ts(now - 600e3));
  db.close();

  const res = runCli(['--fleet', '--db', dbPath, '--days', '1', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const day = JSON.parse(res.stdout).days[0];
  assert.equal(day.slowInteractions.noPaintStamp, 1);
  assert.equal(day.keystrokeThresholds.over300Ms.available, false, 'no painted slow row -> count unavailable, not 0');
  assert.match(day.keystrokeThresholds.over300Ms.reason, /paint stamp/);
  assert.equal(day.keystrokes.weightedP95Ms, null);
});

test('freeze-census --fleet never writes to the database it reads', () => {
  const { db, dbPath } = makeFixture();
  db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)')
    .run('s1', 'typing-latency-rollup', JSON.stringify({ ktpSamples: 5, p50Ms: 10, p95Ms: 20, p99Ms: 30, maxMs: 40 }), ts(Date.now() - 60e3));
  db.close();

  const before = fs.statSync(dbPath);
  const res = runCli(['--fleet', '--db', dbPath, '--days', '7']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /freeze-census --fleet/);
  const after = fs.statSync(dbPath);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
});

test('freeze-census --help prints usage and the pre-fleet CLI surface is unchanged', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--fleet/);

  // The non-fleet path still keys off the positional db path + window days, and defaults to 7.
  const args = require('../bin/freeze-census.js').parseArgs(['/tmp/x.db']);
  assert.equal(args.dbPath, '/tmp/x.db');
  assert.equal(args.windowDays, 7);
  assert.equal(args.fleet, false);
  assert.equal(args.json, false);
});

// -------------------------------------------------------------------------
// run.js refuses the live target
// -------------------------------------------------------------------------

test('stall-recall run.js refuses ports 3456/3457 and ~/.memda/data', () => {
  for (const port of RUN.LIVE_PORTS) {
    const refusal = RUN.checkTarget({ port, dataDir: '/tmp/memda-dev-4836' });
    assert.ok(refusal, `port ${port} must be refused`);
    assert.equal(refusal.reason, 'live-port');
    assert.match(refusal.message, new RegExp(String(port)));
  }

  const homeRefusal = RUN.checkTarget({ port: 4836, dataDir: path.join(os.homedir(), '.memda', 'data') });
  assert.ok(homeRefusal, 'the live data dir must be refused');
  assert.equal(homeRefusal.reason, 'live-data-dir');

  // a trailing slash resolves to the same directory and must still be refused
  const slashRefusal = RUN.checkTarget({ port: 4836, dataDir: path.join(os.homedir(), '.memda', 'data') + '/' });
  assert.ok(slashRefusal, 'a trailing-slash live data dir must be refused too');
  assert.equal(slashRefusal.reason, 'live-data-dir');

  // a real dev target is accepted
  assert.equal(RUN.checkTarget({ port: 4836, dataDir: '/tmp/memda-dev-4836' }), null);
});

test('stall-recall run.js exits 2 with a message on a live port, starting nothing', () => {
  const script = path.join(__dirname, '..', 'tests-slow', 'stall-recall', 'run.js');
  let status = 0;
  let stderr = '';
  try {
    execFileSync(process.execPath, [script, '--port', '3456', '--data-dir', '/tmp/memda-dev-4836'], { encoding: 'utf8' });
  } catch (e) {
    status = e.status;
    stderr = e.stderr || '';
  }
  assert.equal(status, 2, 'refusal exit code is 2');
  assert.match(stderr, /refusing port 3456/);

  let statusDir = 0;
  let stderrDir = '';
  try {
    execFileSync(process.execPath, [script, '--port', '4836', '--data-dir', path.join(os.homedir(), '.memda', 'data')], { encoding: 'utf8' });
  } catch (e) {
    statusDir = e.status;
    stderrDir = e.stderr || '';
  }
  assert.equal(statusDir, 2, 'live data dir refusal exit code is 2');
  assert.match(stderrDir, /live data directory/);
});

// -------------------------------------------------------------------------
// score.js detection rule (including the two false-detection traps)
// -------------------------------------------------------------------------

test('score.js does not count a bare status value as a detection', () => {
  const injections = [{ kind: 'S1b', rep: 1, t0: 1_000_000, t1: 1_001_500, truthMs: 1500 }];
  // The status endpoint returned a value inside the window -- 45 ms, far below its alarm.
  const records = [{ surface: SCORE.STATUS_SURFACE, at: 1_000_200, endAt: 1_000_200, valueMs: 45, text: 'golden_signals.event_loop_p99_ms' }];
  const matrix = SCORE.score({ injections, records });
  assert.equal(matrix.perSurface[SCORE.STATUS_SURFACE].detected, 0);
  assert.equal(matrix.anySurfaceRecall, 0);
  assert.equal(isStallFor(records[0]), false);
  // …but a value above the alarm threshold IS a detection
  const alarming = [{ surface: SCORE.STATUS_SURFACE, at: 1_000_200, endAt: 1_000_200, valueMs: 4000 }];
  assert.equal(SCORE.score({ injections, records: alarming }).perSurface[SCORE.STATUS_SURFACE].detected, 1);
});

test('score.js does not count an unrelated periodic row as a detection', () => {
  const injections = [{ kind: 'S2', rep: 1, t0: 2_000_000, t1: 2_000_800, truthMs: 800 }];
  const records = [
    { surface: 'telemetry.session_diagnostics', at: 2_000_100, endAt: 2_000_100, event: 'host-threadpool', text: '{"event":"host-threadpool"}' },
    { surface: 'telemetry.session_diagnostics', at: 2_000_100, endAt: 2_000_100, event: 'server-memory', text: '{"event":"server-memory"}' },
  ];
  const matrix = SCORE.score({ injections, records });
  assert.equal(matrix.perSurface['telemetry.session_diagnostics'].detected, 0);
  assert.equal(matrix.anySurfaceRecall, 0);
});

test('score.js counts a real overlapping stall record, sizes it, and attributes only a named cause', () => {
  const injections = [
    { kind: 'S2', rep: 1, t0: 3_000_000, t1: 3_000_826, truthMs: 826 },
    { kind: 'S4', rep: 1, t0: 3_100_000, t1: 3_102_001, truthMs: 2001 },
  ];
  const records = [
    // S2 detected by the console line (sizes it at 533 ms, no cause named)
    { surface: 'dev-server-log', at: 3_000_300, endAt: 3_000_300, ms: 533, kind: 'main-stall-log', text: '[main-stall] main heartbeat delayed 533ms pid=1 cpu=3%' },
    // S4 detected by the persisted mainloop-stall row, whose text names the injected work
    {
      surface: 'telemetry.session_diagnostics',
      at: 3_100_000,
      endAt: 3_102_001,
      ms: 2001,
      event: 'mainloop-stall',
      text: '{"class":"io-wait","op":"fs.writeFileSync","blockedMs":2001}',
    },
  ];
  const matrix = SCORE.score({ injections, records });
  assert.equal(matrix.perSurface['dev-server-log'].detected, 1);
  assert.equal(matrix.perSurface['telemetry.session_diagnostics'].detected, 1);
  assert.equal(matrix.sizingSamples, 2);
  // |533-826|/826 and |2001-2001|/2001 -> median of {0, 0.3547} = 0.1774
  assert.ok(Math.abs(matrix.sizingErrorMedian - 0.1774) < 0.001, String(matrix.sizingErrorMedian));
  // S2's only text says nothing about exec/sleep; S4's names the injecting work (writeFileSync)
  assert.equal(matrix.perInjection[0].attributed, false);
  assert.equal(matrix.perInjection[1].attributed, true);
});

test('score.js ignores a non-overlapping stall record (a detection needs the window too)', () => {
  const injections = [{ kind: 'S1a', rep: 1, t0: 4_000_000, t1: 4_000_400, truthMs: 400 }];
  const records = [{ surface: 'dev-server-log', at: 4_500_000, endAt: 4_500_000, ms: 501, kind: 'main-stall-log', text: '[main-stall] main heartbeat delayed 501ms pid=1 cpu=2%' }];
  assert.equal(SCORE.score({ injections, records }).anySurfaceRecall, 0);
});

function isStallFor(record) {
  return SCORE.isStallRecord(record);
}
