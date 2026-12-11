'use strict';

// tools/bg-task-census.js is a READ-ONLY report. These tests drive its pure
// functions with fixture `ps` text, a temp data dir holding store JSON, and a temp telemetry.db
// created here with the production schema — so M1/M2/M3/M5 are pinned to exact numbers without
// reading the host's own process table or diagnostics.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it, after } = require('node:test');

const {
  parsePsRows, snapshotRows, loadLiveDeclared, readExitRows, computeMetrics, buildReport, renderText, renderJson, parseArgs,
} = require('../tools/bg-task-census');

// better-sqlite3 lives in the agent package's own node_modules in this checkout and is hoisted to
// the repository root by the OSS export's npm workspace: resolve it by NAME from the layout's
// directories rather than from a literal `memda` segment (which the export turns into a directory
// that carries no node_modules).
const { projectDirs } = require('../tools/lib-repo-layout');
const { resolveRepoRoot } = require('../packages/shared/repo-root');

const REPO_ROOT = resolveRepoRoot(__dirname);
const AGENT_DIR = path.join(REPO_ROOT, projectDirs(REPO_ROOT)['memda']);
const Database = require(require.resolve('better-sqlite3', { paths: [AGENT_DIR, REPO_ROOT] }));

const CENSUS_SRC = fs.readFileSync(path.join(__dirname, '..', 'tools', 'bg-task-census.js'), 'utf8');

const HOUR = 3600_000;
// A fixed clock: nothing here reads Date.now().
const NOW = Date.UTC(2026, 9, 27, 0, 0, 0);
const utc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

const tmpDirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-task-census-'));
  tmpDirs.push(dir);
  return dir;
}
after(() => { for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true }); });

// --- fixtures -------------------------------------------------------------------------------------

const LONG_EVAL = `echo ${'x'.repeat(200)}`;

// Three snapshot-signature rows, one orphan, one claude ancestor, one non-claude ancestry.
const PS_TEXT = [
  '  900   800   900  01:02:03   0:00.05 /bin/zsh -c source /Users/example-u/.claude/shell-snapshots/snapshot-zsh-1-abc.sh 2>/dev/null || true && eval \'sleep 9\' < /dev/null && pwd -P',
  `  901     1   901  02:00:00   0:00.01 /bin/zsh -c source /Users/example-u/.claude/shell-snapshots/snapshot-zsh-2-def.sh && eval '${LONG_EVAL}'`,
  '  950   940   950  00:01:00   0:00.00 /bin/zsh -c source /Users/example-u/.claude/shell-snapshots/snapshot-zsh-3-ghi.sh && eval \'echo hi\'',
  '  800   700   800  03:00:00   0:05.00 /Users/example-u/.local/bin/claude --strict-mcp-config',
  '  700     1   700  05:00:00   0:00.00 /usr/bin/login',
  '  940   930   940  00:02:00   0:00.00 /opt/homebrew/bin/node /Users/example-u/other',
  '  930   700   930  00:03:00   0:00.00 /Applications/Other.app',
].join('\n');

const SCHED = ' 2245     1  2245 04-21:23:55   0:00.01 /usr/bin/cat /tmp/x';

// `pid` is the session's agent pid; it must be present in the fixture ps read for the record's
// entries to count as live (the store outlives its session — see loadLiveDeclared).
function writeStore(dataDir, sessionId, entries, pid = 800) {
  const dir = path.join(dataDir, 'status-background');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sessionId}.json`), JSON.stringify({
    v: 1, pid, declared: true, observedAt: NOW - 60_000, entries,
  }));
}

const EXIT_ROWS = [
  { event: 'status-background-retired', created_at: utc(NOW - HOUR), payload: { id: 'a', type: 'shell', via: 'snapshot', quietForMs: 2 * HOUR, deadlineMs: 5_400_000, nudgeCount: 1, sinceFirstNudgeMs: HOUR } },
  { event: 'status-background-expired', created_at: utc(NOW - 2 * HOUR), payload: { id: 'b', type: 'shell', quietForMs: 5 * HOUR, deadlineMs: null } },
  { event: 'status-background-retired', created_at: utc(NOW - 30 * 60_000), payload: { id: 'c', type: 'shell', via: 'snapshot', nudgeCount: 0, sinceFirstNudgeMs: null } },
  { event: 'status-background-retired', created_at: utc(NOW - 3 * HOUR), payload: { id: 'd', type: 'subagent', via: 'snapshot', quietForMs: 10 * HOUR, deadlineMs: null, nudgeCount: 2, sinceFirstNudgeMs: 10 * 60_000 } },
  { event: 'status-background-retired', created_at: utc(NOW - 4 * HOUR), payload: { id: 'f', type: 'shell', via: 'remove', quietForMs: HOUR, deadlineMs: 5_400_000, nudgeCount: 3, sinceFirstNudgeMs: 2 * HOUR } },
  { event: 'status-background-retired', created_at: utc(NOW - 25 * HOUR), payload: { id: 'old', type: 'shell', via: 'snapshot', quietForMs: 99 * HOUR, deadlineMs: null, nudgeCount: 0, sinceFirstNudgeMs: null } },
];

function writeTelemetryDb(dbPath, rows) {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_diagnostics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        event TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX idx_session_diagnostics_session_created
        ON session_diagnostics(session_id, created_at DESC, id DESC);
    `);
    const ins = db.prepare('insert into session_diagnostics (session_id, event, details_json, created_at) values (?, ?, ?, ?)');
    for (const r of rows) ins.run('s1', r.event, JSON.stringify(r.payload), r.created_at);
  } finally {
    db.close();
  }
}

// A data dir with two live hook shells (one carrying a deadline), a non-shell and a leased entry,
// plus the exit rows above.
function fixtureDataDir() {
  const dir = tempDir();
  writeStore(dir, 's1', [
    { id: 'h1', type: 'shell', label: 'sleep 9', source: 'hook', firstSeenAt: NOW - 3 * HOUR, activeAt: NOW - 3 * HOUR, expiresAt: NOW + HOUR },
    { id: 'h2', type: 'shell', label: 'tools/bounded.js --deadline-ms 600000 -- bash bin/x.sh', source: 'hook', firstSeenAt: NOW - 4 * HOUR, activeAt: NOW - 10 * 60_000, expiresAt: NOW + HOUR },
    { id: 'm1', type: 'monitor', label: 'tail', source: 'hook', firstSeenAt: NOW - HOUR, activeAt: NOW - HOUR },
    { id: 'L1', type: 'shell', label: 'sleep 1', source: 'screen', firstSeenAt: NOW - HOUR, activeAt: NOW - HOUR },
  ]);
  writeTelemetryDb(path.join(dir, 'telemetry.db'), EXIT_ROWS);
  return dir;
}

// --- ps -------------------------------------------------------------------------------------------

describe('ps table', () => {
  it('parses only snapshot-signature rows and resolves each one to its nearest claude ancestor', () => {
    const rows = snapshotRows(PS_TEXT);
    assert.deepEqual(rows.map(r => r.pid), [900, 901, 950]);
    assert.deepEqual(rows[0], {
      pid: 900, ppid: 800, pgid: 900, etime: '01:02:03', cpu: '0:00.05',
      orphan: false, ownerPid: 800, ownerComm: 'claude', argvHead: 'sleep 9',
    });
  });

  it('a ppid-1 row is an orphan and has no owner to name', () => {
    const row = snapshotRows(PS_TEXT).find(r => r.pid === 901);
    assert.equal(row.orphan, true);
    assert.equal(row.ownerPid, 0);
    assert.equal(row.ownerComm, '');
  });

  it('with no claude ancestor the nearest parent is named; argvHead is the eval text, clipped to 120', () => {
    const row = snapshotRows(PS_TEXT).find(r => r.pid === 950);
    assert.equal(row.orphan, false);
    assert.equal(row.ownerPid, 940);
    assert.equal(row.ownerComm, 'node');
    assert.equal(row.argvHead, 'echo hi');
    const long = snapshotRows(PS_TEXT).find(r => r.pid === 901);
    assert.equal(long.argvHead.length, 120);
    assert.ok(LONG_EVAL.startsWith(long.argvHead));
  });

  it('a row ps cannot parse is dropped, never guessed at', () => {
    const rows = parsePsRows(`garbage line\n${PS_TEXT}\n${SCHED}`);
    assert.equal(rows.length, 8);
    assert.equal(rows.filter(r => r.command.includes('snapshot-')).length, 3);
  });
});

// --- metrics --------------------------------------------------------------------------------------

describe('metrics', () => {
  it('M1/M2/M3/M5 are exact over fixture ps, store and diagnostics', async () => {
    const report = await buildReport({ dataDir: fixtureDataDir(), now: NOW, psText: PS_TEXT });
    assert.deepEqual(report.sources, { ps: 'ok', store: 'ok', diagnostics: 'ok', staleStore: { expired: 0, ownerGone: 0 } });
    assert.equal(report.rows.length, 3);
    assert.deepEqual(report.live.map(e => e.id), ['h1', 'h2'], 'hook shells only: the monitor and the screen-derived entry are not declared work');

    // M1: exits 2h-30m + 5h-30m + 10h-30m + 1h-30m = 16 h; live 3h-30m = 2.5 h.
    assert.equal(report.metrics.M1.hours, 18.5);
    assert.equal(report.metrics.M1.liveHours, 2.5);
    assert.equal(report.metrics.M1.unmeasured, 1);
    assert.equal(report.metrics.M1.label, 'lower bound: terminal quiet spells only');
    assert.equal(report.metrics.M1.unavailable, '');

    // M2: 10 min, 1 h, 2 h -> median 1 h, nearest-rank p95 2 h.
    assert.deepEqual(report.metrics.M2, { n: 3, medianMs: HOUR, p95Ms: 2 * HOUR, unavailable: '' });

    // M3
    assert.deepEqual(report.metrics.M3, { orphans: 1, unavailable: '' });

    // M5: covered = shell exits a, f + live h2 = 3; total = shell exits a, b, c, f + live h1, h2 = 6.
    assert.deepEqual(report.metrics.M5, { covered: 3, total: 6, pct: 50, unavailable: '' });
  });

  it('a row outside the window is left out; a long spell is clipped to the window', async () => {
    const inWindow = await buildReport({ dataDir: fixtureDataDir(), now: NOW, psText: PS_TEXT, sinceHours: 24 });
    assert.equal(inWindow.metrics.M1.hours, 18.5);
    // the 25 h-old row only appears once the window is wide enough (a 99 h spell clipped to the 26 h window)
    const wide = await buildReport({ dataDir: fixtureDataDir(), now: NOW, psText: PS_TEXT, sinceHours: 26 });
    assert.equal(wide.metrics.M1.hours, inWindow.metrics.M1.hours + (26 * HOUR - 30 * 60_000) / HOUR);

    // clipping: a 48 h spell seen 1 h ago counts 24 h (the window), not 48 h
    const metrics = computeMetrics({
      rows: [], live: [],
      exits: [{ event: 'status-background-retired', payload: { id: 'z', type: 'shell', quietForMs: 48 * HOUR, deadlineMs: null } }],
      sources: { ps: 'ok', store: 'ok', diagnostics: 'ok' },
      now: NOW, windowStart: NOW - 24 * HOUR,
    });
    assert.equal(metrics.M1.hours, (24 * HOUR - 30 * 60_000) / HOUR);
  });

  it('a missing source is reported, never guessed: unavailable lines for the metrics it feeds', async () => {
    const dir = tempDir();
    writeStore(dir, 's1', [{ id: 'h1', type: 'shell', label: 'sleep 9', source: 'hook', firstSeenAt: NOW - 3 * HOUR, activeAt: NOW - 3 * HOUR, expiresAt: NOW + HOUR }]);
    const noDb = await buildReport({ dataDir: dir, now: NOW, psText: PS_TEXT });
    assert.match(noDb.sources.diagnostics, /^unavailable: /);
    assert.equal(noDb.metrics.M1.hours, null, 'M1 is a sum over exit rows it cannot read');
    assert.equal(noDb.metrics.M1.liveHours, 2.5, 'the live half is still measured');
    assert.equal(noDb.metrics.M2.n, 0);
    assert.match(noDb.metrics.M2.unavailable, /^unavailable: /);
    assert.equal(noDb.metrics.M5.unavailable, noDb.sources.diagnostics);
    assert.equal(noDb.metrics.M3.orphans, 1, 'M3 only needs ps');
    const text = renderText(noDb);
    assert.match(text, /^M1 quiet-shell-hours: unavailable: /m);
    assert.match(text, /^M2 nudge->retire latency: unavailable: /m);
    assert.match(text, /^M3 orphan count: 1$/m);
    assert.match(text, /^M5 deadline coverage: unavailable: /m);
  });

  it('an unreadable ps source marks M3 unavailable; a db without the table reads as unavailable', async () => {
    const metrics = computeMetrics({
      rows: [], live: [], exits: [],
      sources: { ps: 'unavailable: spawn ps ENOENT', store: 'ok', diagnostics: 'ok' },
      now: NOW, windowStart: NOW - 24 * HOUR,
    });
    assert.deepEqual(metrics.M3, { orphans: null, unavailable: 'unavailable: spawn ps ENOENT' });

    const dir = tempDir();
    const db = new Database(path.join(dir, 'telemetry.db'));
    db.exec('CREATE TABLE other (x TEXT)');
    db.close();
    const report = await buildReport({ dataDir: dir, now: NOW, psText: PS_TEXT });
    assert.match(report.sources.diagnostics, /^unavailable: .*no such table/);
    assert.equal(report.metrics.M1.hours, null);
  });
});

// --- store + diagnostics sources ------------------------------------------------------------------

describe('sources', () => {
  it('a data dir with no store directory is not an error: no declared work', async () => {
    const dir = tempDir();
    writeTelemetryDb(path.join(dir, 'telemetry.db'), []);
    const report = await buildReport({ dataDir: dir, now: NOW, psText: '' });
    assert.deepEqual(report.sources, { ps: 'ok', store: 'ok', diagnostics: 'ok', staleStore: { expired: 0, ownerGone: 0 } });
    assert.deepEqual(report.live, []);
    assert.deepEqual(report.rows, []);
    assert.equal(report.metrics.M5.total, 0);
    assert.equal(report.metrics.M5.pct, null);
  });

  it('readExitRows opens read-only, leaves journal_mode alone and closes the handle', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'telemetry.db');
    writeTelemetryDb(dbPath, EXIT_ROWS);
    const before = fs.statSync(dbPath).size;
    const rows = readExitRows(dbPath, NOW - 24 * HOUR);
    assert.deepEqual(rows.map(r => r.payload.id), ['f', 'd', 'b', 'a', 'c'], 'oldest first, all inside the window');
    assert.equal(fs.statSync(dbPath).size, before, 'a read-only open writes no journal file or page');
    assert.deepEqual(fs.readdirSync(dir), ['telemetry.db'], 'no -wal/-shm sibling was created');
    assert.throws(() => readExitRows(path.join(dir, 'nope.db'), 0), (err) => err.code === 'SQLITE_CANTOPEN');
  });

  it('loadLiveDeclared reads one temp dir of store records and keeps hook shells only', () => {
    const dir = fixtureDataDir();
    const { live, staleStore } = loadLiveDeclared(dir, NOW);
    assert.deepEqual(live.map(e => e.id), ['h1', 'h2']);
    assert.equal(live[0].session, 's1');
    assert.equal(live[0].quietForMs, 3 * HOUR);
    assert.equal(live[0].deadlineMs, null);
    assert.equal(live[1].deadlineMs, 600_000);
    assert.deepEqual(staleStore, { expired: 0, ownerGone: 0 });
  });

  // A status-background record outlives its session (it is written for restart adoption), so its
  // entries are live only while the ledger's own expiry holds AND the session's agent pid is still in
  // the ps read. Both failures are counted, never dropped silently.

  it('an expired store entry is counted, not live: M1 and M5 count it zero', async () => {
    const dir = tempDir();
    writeStore(dir, 's1', [
      { id: 'h1', type: 'shell', label: 'sleep 9', source: 'hook', firstSeenAt: NOW - 3 * HOUR, activeAt: NOW - 3 * HOUR, expiresAt: NOW + HOUR },
      { id: 'x1', type: 'shell', label: 'sleep 8', source: 'hook', firstSeenAt: NOW - 5 * HOUR, activeAt: NOW - 5 * HOUR, expiresAt: NOW - HOUR },
    ]);
    writeTelemetryDb(path.join(dir, 'telemetry.db'), []);
    const report = await buildReport({ dataDir: dir, now: NOW, psText: PS_TEXT });
    assert.deepEqual(report.live.map(e => e.id), ['h1'], 'the expired entry is not live work');
    assert.deepEqual(report.sources.staleStore, { expired: 1, ownerGone: 0 });
    assert.equal(report.metrics.M1.hours, 2.5, 'only h1\'s 3 h -> 2.5 h beyond the 30 min threshold');
    assert.equal(report.metrics.M1.liveHours, 2.5);
    assert.deepEqual(report.metrics.M5, { covered: 0, total: 1, pct: 0, unavailable: '' });
    assert.match(renderText(report), /^store: 1 live hook shells, 1 expired, 0 owner gone$/m);
  });

  it('a record whose pid is absent from the ps read is counted as owner gone, not live', async () => {
    const dir = tempDir();
    // pid 4242 is a session agent that is no longer in the process table.
    writeStore(dir, 's1', [
      { id: 'h1', type: 'shell', label: 'sleep 9', source: 'hook', firstSeenAt: NOW - 3 * HOUR, activeAt: NOW - 3 * HOUR, expiresAt: NOW + HOUR },
    ], 4242);
    writeTelemetryDb(path.join(dir, 'telemetry.db'), []);
    const report = await buildReport({ dataDir: dir, now: NOW, psText: PS_TEXT });
    assert.deepEqual(report.live, [], 'the owning session left the ps read');
    assert.deepEqual(report.sources.staleStore, { expired: 0, ownerGone: 1 });
    assert.equal(report.metrics.M1.hours, 0);
    assert.equal(report.metrics.M1.liveHours, 0);
    assert.deepEqual(report.metrics.M5, { covered: 0, total: 0, pct: null, unavailable: '' });
    assert.match(renderText(report), /^store: 0 live hook shells, 0 expired, 1 owner gone$/m);
  });

  it('with ps unavailable the owner test cannot run: live entries are those still unexpired', async () => {
    const dir = tempDir();
    writeStore(dir, 's1', [
      { id: 'h1', type: 'shell', label: 'sleep 9', source: 'hook', firstSeenAt: NOW - 3 * HOUR, activeAt: NOW - 3 * HOUR, expiresAt: NOW + HOUR },
      { id: 'x1', type: 'shell', label: 'sleep 8', source: 'hook', firstSeenAt: NOW - 5 * HOUR, activeAt: NOW - 5 * HOUR, expiresAt: NOW - HOUR },
    ], 4242);
    writeTelemetryDb(path.join(dir, 'telemetry.db'), []);
    const report = await buildReport({
      dataDir: dir, now: NOW, readPsText: () => Promise.reject(new Error('spawn ps ENOENT')),
    });
    assert.equal(report.sources.ps, 'unavailable: spawn ps ENOENT');
    assert.deepEqual(report.live.map(e => e.id), ['h1'], 'the owner test is skipped, expiry still applies');
    assert.deepEqual(report.sources.staleStore, { expired: 1, ownerGone: 0 });
    assert.deepEqual(report.rows, []);
    assert.equal(report.metrics.M3.orphans, null);
    assert.equal(report.metrics.M1.hours, 2.5);
    assert.equal(report.metrics.M1.liveHours, 2.5);
    assert.deepEqual(report.metrics.M5, { covered: 0, total: 1, pct: 0, unavailable: '' });
    assert.match(renderText(report), /^store: 1 live hook shells, 1 expired, owner check unavailable$/m);
  });
});

// --- shape + contract -----------------------------------------------------------------------------

describe('report contract', () => {
  it('--json prints exactly { rows, live, metrics: {M1..M5}, window, sources }', async () => {
    const report = await buildReport({ dataDir: fixtureDataDir(), now: NOW, psText: PS_TEXT });
    const parsed = JSON.parse(renderJson(report));
    assert.deepEqual(Object.keys(parsed), ['rows', 'live', 'metrics', 'window', 'sources']);
    assert.deepEqual(Object.keys(parsed.metrics), ['M1', 'M2', 'M3', 'M5']);
    assert.deepEqual(parsed.window, { sinceHours: 24, start: new Date(NOW - 24 * HOUR).toISOString(), end: new Date(NOW).toISOString() });
    assert.equal(JSON.parse(renderJson(report)).rows.length, 3);
  });

  it('the text report is the table then one line per metric', async () => {
    const report = await buildReport({ dataDir: fixtureDataDir(), now: NOW, psText: PS_TEXT });
    const lines = renderText(report).split('\n');
    assert.match(lines[0], /^bg task census — /);
    assert.match(lines[1], /^3 snapshot-signature row\(s\)$/);
    assert.match(lines[2], /^pid\s+ppid\s+pgid\s+etime\s+cpu\s+orphan\s+ownerPid\s+ownerComm\s+argvHead/);
    assert.equal(lines[6], 'M1 quiet-shell-hours: 18.5 h (lower bound: terminal quiet spells only; unmeasured 1 exit row(s))');
    assert.equal(lines[7], 'M2 nudge->retire latency: median 60.0 min, p95 120.0 min, n=3');
    assert.equal(lines[8], 'M3 orphan count: 1');
    assert.equal(lines[9], 'M5 deadline coverage: 3/6 (50.0%)');
    assert.equal(lines[10], 'sources: ps=ok store=ok diagnostics=ok');
    assert.equal(lines[11], 'store: 2 live hook shells, 0 expired, 0 owner gone');
  });

  it('parseArgs defaults the data dir to getDataDir() and the window to 24 h', () => {
    const { getDataDir } = require('../packages/ctm/lib/data-dir');
    assert.deepEqual(parseArgs([]), { json: false, dataDir: getDataDir(), sinceHours: 24 });
    const opts = parseArgs(['--json', '--data-dir', '/tmp/x', '--since-hours', '6']);
    assert.equal(opts.json, true);
    assert.equal(opts.dataDir, path.resolve('/tmp/x'));
    assert.equal(opts.sinceHours, 6);
  });

  it('the census never signals, never opens a socket and never writes', () => {
    for (const forbidden of ['process.kill', "require('http", 'require("http', "require('https", 'fetch(', 'writeFile', 'appendFile', 'createWriteStream', 'mkdir', 'unlink', 'renameSync', 'execSync', 'spawn(']) {
      assert.equal(CENSUS_SRC.includes(forbidden), false, `census source must not contain ${forbidden}`);
    }
  });
});
