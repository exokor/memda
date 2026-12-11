'use strict';

// tools/slot-occupancy.js replays the broker's grant/release
// ledger and reports how much wall time a VERIFIER holds how many slots and how much session work a
// verifier ceiling would displace.
//
// WHAT THIS PINS.
//   On a synthetic ledger of known shape (3 tenants, scripted times) the replay reproduces
//           the hand-computed mean-held and cap-stretch numbers to ±0.01;
//   The tool opens the broker directory READ-ONLY: running it changes no file's mtime, and it
//           still works when the directory is not writable at all.
//
// Plus the unlisted shapes driven directly below: an empty/missing directory, malformed and foreign
// lines, a release for a lease never granted, a re-grant that widens a lease, rows arriving out of
// order, a lease still open at the end, and the default cap list.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const occupancy = require('../tools/slot-occupancy.js');

const { binScript } = require('../packages/shared/repo-root');
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI = binScript('slot-occupancy.js', __dirname);
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'slot-occupancy');
const FIXTURE_DAY = path.join(FIXTURE_DIR, 'grant-log', '2099-01-01.jsonl');

const scratchDirs = [];
test.after(() => {
  for (const dir of scratchDirs) {
    try { fs.chmodSync(dir, 0o700); } catch { /* expected: a dir already removed or never restrictive */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `slot-occupancy-${prefix}-`));
  scratchDirs.push(dir);
  return dir;
}

// Copy the synthetic fixture ledger into a private broker-like directory: <dir>/grant-log/<day>.jsonl.
function brokerDirWithFixture() {
  const dir = scratch('broker');
  const logDir = path.join(dir, 'grant-log');
  fs.mkdirSync(logDir, { recursive: true });
  fs.copyFileSync(FIXTURE_DAY, path.join(logDir, '2099-01-01.jsonl'));
  return dir;
}

// Every file (recursively) under `root`, with its mtimeMs -- the read-only witness.
function snapshotTree(root) {
  const out = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.set(full, fs.statSync(full).mtimeMs);
    }
  };
  walk(root);
  return out;
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
  });
}

function near(actual, expected, label) {
  assert.ok(Math.abs(actual - expected) <= 0.01, `${label}: expected ${expected} ±0.01, got ${actual}`);
}

// ---------------------------------------------------------------------------
// The pure replay over the synthetic fixture reproduces hand-computed numbers
// ---------------------------------------------------------------------------
//
// The scripted timeline (see tests/fixtures/slot-occupancy/README.md):
//   t=0  grant verifier v1 (4 slots)   t=0  grant session a1 (t-alpha, 2)
//   t=10 grant session b1 (t-beta, 3)  t=20 release a1
//   t=30 release v1                    t=40 release b1
//
// Segments (held slots): [0,10) v=4 s=2 | [10,20) v=4 s=5 | [20,30) v=4 s=3 | [30,40) v=0 s=3
// So: verifier-active 30 s, no-verifier 10 s, ∫verifierHeld = 4*30 = 120 slot-s,
//     ∫sessionHeld (active) = 2*10 + 5*10 + 3*10 = 100 -> mean 3.3333; (idle) = 3*10 = 30 -> mean 3.0.

test('replay reproduces hand-computed mean-held, cap-stretch, tenant histogram and CDF', () => {
  const { rows } = occupancy.readRows(path.join(FIXTURE_DIR, 'grant-log'), 4);
  const report = occupancy.replay(rows, { caps: [2, 3, 4, 5] });

  assert.equal(report.window.seconds, 40);
  assert.equal(report.window.since, '2099-01-01T00:00:00.000Z');
  assert.equal(report.window.until, '2099-01-01T00:00:40.000Z');
  assert.deepEqual(report.events.grantsByRole, { verifier: 1, session: 2 });
  assert.equal(report.events.grants, 3);
  assert.equal(report.events.releases, 3);
  assert.equal(report.events.leases, 0, 'every lease was released inside the window');

  assert.equal(report.verifierActiveS, 30);
  assert.equal(report.noVerifierS, 10);
  assert.equal(report.verifierHeldSlotS, 120);

  near(report.meanHeldByRole.verifierActive.verifier, 4, 'mean verifier while verifier active');
  near(report.meanHeldByRole.verifierActive.session, 100 / 30, 'mean session while verifier active');
  near(report.meanHeldByRole.noVerifier.session, 3, 'mean session while no verifier');

  const byCap = Object.fromEntries(report.capStretch.map((row) => [row.cap, row]));
  assert.deepEqual(report.capStretch.map((row) => row.cap), [2, 3, 4, 5]);
  near(byCap[2].displacedSlotS, 60, 'cap 2 displaced');
  near(byCap[2].sharePct, 50, 'cap 2 share');
  near(byCap[2].stretchPct, 100, 'cap 2 stretch');
  near(byCap[3].displacedSlotS, 30, 'cap 3 displaced');
  near(byCap[3].sharePct, 25, 'cap 3 share');
  near(byCap[3].stretchPct, 100 / 3, 'cap 3 stretch');
  near(byCap[4].displacedSlotS, 0, 'cap 4 displaced (never exceeded)');
  near(byCap[5].sharePct, 0, 'cap 5 share');

  assert.deepEqual(report.sessionTenantsHist.map((b) => [b.tenants, b.seconds]), [[1, 20], [2, 10]]);
  near(report.sessionTenantsHist[0].pct, 100 * 20 / 30, 'session histogram 1 tenant');
  near(report.sessionTenantsHist[1].cumulativePct, 100, 'session histogram cumulative');

  assert.deepEqual(report.verifierHeldCdf, [
    { slots: 2, pct: 0 }, { slots: 3, pct: 0 }, { slots: 4, pct: 100 }, { slots: 5, pct: 100 },
  ]);
});

test('the fixture rows are read from disk in ledger order and are all well-formed', () => {
  const { rows, malformed } = occupancy.readRows(path.join(FIXTURE_DIR, 'grant-log'), 4);
  assert.equal(rows.length, 6);
  assert.equal(malformed, 0);
});

// ---------------------------------------------------------------------------
// The CLI opens the broker dir read-only
// ---------------------------------------------------------------------------

test('running the CLI changes no mtime in the broker dir, and its JSON matches the pure replay', () => {
  const dir = brokerDirWithFixture();
  const before = snapshotTree(dir);

  const result = runCli(['--dir', dir, '--days', '4', '--caps', '2,3,4,5', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);

  near(report.meanHeldByRole.verifierActive.verifier, 4, 'cli mean verifier');
  near(report.meanHeldByRole.verifierActive.session, 100 / 30, 'cli mean session');
  near(report.capStretch.find((row) => row.cap === 2).stretchPct, 100, 'cli cap 2 stretch');
  near(report.capStretch.find((row) => row.cap === 3).sharePct, 25, 'cli cap 3 share');
  assert.equal(report.source.dir, dir, '--dir names the broker dir, echoed back');
  assert.equal(report.source.logDir, path.join(dir, 'grant-log'), 'the log dir read is the broker dir + grant-log');
  assert.equal(report.source.days, 4);

  const after = snapshotTree(dir);
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), 'no file was added or removed');
  for (const [file, mtime] of before) {
    assert.equal(after.get(file), mtime, `mtime of ${file} must not change`);
  }
});

test('the CLI still succeeds when the broker dir is not writable at all', (t) => {
  const dir = brokerDirWithFixture();
  // Remove every write bit: a tool that opened anything for writing would now fail (EACCES).
  for (const entry of fs.readdirSync(path.join(dir, 'grant-log'))) fs.chmodSync(path.join(dir, 'grant-log', entry), 0o400);
  fs.chmodSync(path.join(dir, 'grant-log'), 0o500);
  fs.chmodSync(dir, 0o500);
  t.after(() => {
    try { fs.chmodSync(dir, 0o700); } catch { /* expected: the dir may already be gone */ }
    try { fs.chmodSync(path.join(dir, 'grant-log'), 0o700); } catch { /* expected: the dir may already be gone */ }
  });

  const result = runCli(['--dir', dir, '--days', '4', '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).events.grants, 3);
});

// ---------------------------------------------------------------------------
// the unlisted shapes
// ---------------------------------------------------------------------------

test('empty or missing broker dir: the same report shape, all zeroes, never a throw', () => {
  const empty = scratch('empty');
  fs.mkdirSync(path.join(empty, 'grant-log'), { recursive: true });
  const fromEmpty = occupancy.replay(occupancy.readRows(path.join(empty, 'grant-log'), 4).rows, { caps: [2] });
  assert.equal(fromEmpty.window.seconds, 0);
  assert.equal(fromEmpty.window.since, null);
  assert.equal(fromEmpty.events.grants, 0);
  assert.deepEqual(fromEmpty.meanHeldByRole, { verifierActive: {}, noVerifier: {} });
  assert.deepEqual(fromEmpty.capStretch, [{ cap: 2, displacedSlotS: 0, sharePct: 0, stretchPct: 0 }]);
  assert.deepEqual(fromEmpty.sessionTenantsHist, []);
  assert.deepEqual(fromEmpty.verifierHeldCdf, [{ slots: 2, pct: 0 }]);

  const missing = runCli(['--dir', path.join(empty, 'no-such-dir'), '--json']);
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(JSON.parse(missing.stdout).events.rows, 0);
});

test('malformed, foreign and un-leased rows are counted and dropped; real rows still integrate', () => {
  const dir = scratch('junk');
  const logDir = path.join(dir, 'grant-log');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, '2099-02-02.jsonl'), [
    'not json at all',
    '{"at":"2099-02-02T00:00:00.000Z","event":"grant","role":"verifier","tenantId":"t-ver","cpuSlots":2,"leaseId":"v1"}',
    '{"at":"2099-02-02T00:00:00.000Z","event":"grant","tenantId":"t-alpha","cpuSlots":1}', // no leaseId -> ignored
    '[1,2,3]',
    '{"at":"2099-02-02T00:00:09.000Z","event":"release","role":"verifier","tenantId":"t-ver","cpuSlots":2,"leaseId":"v1"}',
    '{"at":"2099-02-02T00:00:00.000Z","event":"release","tenantId":"t-ghost","cpuSlots":9,"leaseId":"never-granted"}', // drop
    '',
  ].join('\n'));

  const parsed = occupancy.readRows(logDir, 4);
  assert.equal(parsed.malformed, 2, 'the two non-JSON / non-object lines are counted as malformed');
  const report = occupancy.replay(parsed.rows, { caps: [1] });
  assert.equal(report.events.ignored, 1, 'the lease-less grant cannot be tracked and is counted as ignored');
  assert.equal(report.verifierActiveS, 9);
  assert.equal(report.verifierHeldSlotS, 18);
  assert.equal(report.events.grants, 1);
  assert.equal(report.events.releases, 2, 'both release ROWS are ledger events');
  assert.equal(report.events.orphanReleases, 1, 'the release of a lease never granted closes nothing');
});

test('a re-grant widens a lease, out-of-order rows are sorted, and an open lease is reported', () => {
  const rows = [
    { at: '2099-03-03T00:00:20.000Z', event: 'release', role: 'verifier', tenantId: 't-ver', cpuSlots: 5, leaseId: 'v1' },
    { at: '2099-03-03T00:00:00.000Z', event: 'grant', role: 'verifier', tenantId: 't-ver', cpuSlots: 2, leaseId: 'v1' },
    { at: '2099-03-03T00:00:10.000Z', event: 'grant', role: 'verifier', tenantId: 't-ver', cpuSlots: 3, leaseId: 'v1' },
    { at: '2099-03-03T00:00:00.000Z', event: 'grant', tenantId: 't-alpha', cpuSlots: 1, leaseId: 'a1' },
  ];
  const report = occupancy.replay(rows, { caps: [1] });
  // v1 is 2 slots over [0,10) then 5 slots over [10,20): ∫ = 20 + 50 = 70.
  assert.equal(report.verifierActiveS, 20);
  assert.equal(report.verifierHeldSlotS, 70);
  assert.equal(report.events.leases, 1, 'the still-open session lease a1 is reported');
  // displaced by cap 1 = 1*10 + 4*10 = 50.
  near(report.capStretch[0].displacedSlotS, 50, 're-grant displaced');
});

test('the default cap list is 12,14,16,18 and --caps overrides it', () => {
  const def = runCli(['--dir', brokerDirWithFixture(), '--json']);
  assert.equal(def.status, 0, def.stderr);
  assert.deepEqual(JSON.parse(def.stdout).capStretch.map((row) => row.cap), [12, 14, 16, 18]);

  const custom = runCli(['--dir', brokerDirWithFixture(), '--caps', '1,2', '--json']);
  assert.deepEqual(JSON.parse(custom.stdout).capStretch.map((row) => row.cap), [1, 2]);

  // A malformed --caps value falls back to the default list rather than producing no rows.
  assert.deepEqual(occupancy.parseCaps('nonsense'), [12, 14, 16, 18]);
  assert.deepEqual(occupancy.parseCaps('3, 4 ,5'), [3, 4, 5]);
});

test('only day-named files are read, and --days keeps the newest N of them', () => {
  const dir = scratch('days');
  const logDir = path.join(dir, 'grant-log');
  fs.mkdirSync(logDir, { recursive: true });
  const grant = (at, leaseId) => JSON.stringify({ at, event: 'grant', role: 'verifier', tenantId: 't-ver', cpuSlots: 1, leaseId });
  fs.writeFileSync(path.join(logDir, '2099-05-01.jsonl'), `${grant('2099-05-01T00:00:00.000Z', 'a')}\n`);
  fs.writeFileSync(path.join(logDir, '2099-05-02.jsonl'), `${grant('2099-05-02T00:00:00.000Z', 'b')}\n`);
  fs.writeFileSync(path.join(logDir, '2099-05-03.jsonl'), `${grant('2099-05-03T00:00:00.000Z', 'c')}\n`);
  // Files a reader must ignore: the wrong extension, a non-day name, a directory, a suffix.
  fs.writeFileSync(path.join(logDir, 'notes.txt'), 'not a ledger\n');
  fs.writeFileSync(path.join(logDir, 'grant-log.jsonl'), '{"at":"2099-05-04T00:00:00.000Z","event":"grant","leaseId":"d"}\n');
  fs.writeFileSync(path.join(logDir, '2099-05-05.jsonl.bak'), '{"at":"2099-05-05T00:00:00.000Z","event":"grant","leaseId":"e"}\n');
  fs.mkdirSync(path.join(logDir, '2099-05-06.jsonl'));

  assert.deepEqual(occupancy.selectDayFiles(logDir, 4), ['2099-05-01.jsonl', '2099-05-02.jsonl', '2099-05-03.jsonl']);
  assert.deepEqual(occupancy.selectDayFiles(logDir, 2), ['2099-05-02.jsonl', '2099-05-03.jsonl']);
  assert.equal(occupancy.readRows(logDir, 4).rows.length, 3);
  assert.equal(occupancy.readRows(logDir, 1).rows.length, 1, '--days 1 reads only the newest day file');
});

test('--dir defaults to the broker\'s own directory resolution, never a hardcoded path', () => {
  const prev = process.env.CTM_TEST_HOST_TMPDIR;
  process.env.CTM_TEST_HOST_TMPDIR = '/synthetic/host-tmp';
  try {
    assert.equal(occupancy.resolveDir(''), path.join('/synthetic/host-tmp', 'ctm-memda-test-slots', 'grant-log'));
    assert.equal(occupancy.resolveDir('/explicit/broker'), path.join('/explicit/broker', 'grant-log'));
    assert.equal(occupancy.resolveBrokerDir(''), path.join('/synthetic/host-tmp', 'ctm-memda-test-slots'));
    assert.equal(occupancy.resolveBrokerDir('/explicit/broker'), '/explicit/broker');
  } finally {
    if (prev === undefined) delete process.env.CTM_TEST_HOST_TMPDIR;
    else process.env.CTM_TEST_HOST_TMPDIR = prev;
  }
});

test('the human (non-JSON) output prints the expected numbers', () => {
  const result = runCli(['--dir', brokerDirWithFixture(), '--caps', '2,3']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /window 2099-01-01T00:00:00\.000Z \.\. 2099-01-01T00:00:40\.000Z \(40s\)/);
  assert.match(result.stdout, /mean held while verifier active: .*verifier=4/);
  assert.match(result.stdout, /cap 2: displaced 60 slot-s, share 50%, stretch 100%/);
});
