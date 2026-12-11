'use strict';

// G1/G2: tools/tmp-leak-guard.js records the markers
// that exist in the shared temp dir (and its parent) at run start and fails the run
// when one appeared during it. Every fixture here is a mkdtemp sandbox standing in
// for os.tmpdir() through the module's CTM_TMP_LEAK_GUARD_ROOT seam: nothing is
// created, deleted or even looked at in the real temp root.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  MARKERS,
  GUARD_ROOT_ENV,
  HOST_TMPDIR_ENV,
  GUARD_OWNER_ENV,
  GUARD_LOG_ENV,
  LOG_DIR_PREFIX,
  snapshotTmpMarkers,
  newTmpMarkers,
  formatLeakLine,
  reportTmpLeaks,
  isNestedGuardRun,
  nestedGuardLine,
  beginTmpLeakGuard,
  recordFileWindow,
} = require('../tools/tmp-leak-guard.js');
// The two runner paths are DERIVED, never spelled: the oss export moves
// packages/ctm/ to packages/ctm/ and renames tools/ (tools/layout-literal-lint.js).
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..');
const CTM_DIR = projectDirs().ctm;
const MEMDA_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/agent')];
// The CTM package's own entry-script dir is tools/ in BOTH layouts: the export renames only the ROOT
// bin dir (tools/ -> tools/), never <ctm>/bin, so this file's binDirName (the root's) is the wrong one.
const CTM_BIN_DIR = 'bin';

// A sandbox whose `tmp/` stands in for os.tmpdir(); its parent is the sandbox itself,
// so the guarded "parent" is always inside the sandbox too.
function mkSandbox() {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tmp-leak-guard-')));
  const injected = path.join(sandbox, 'tmp');
  fs.mkdirSync(injected);
  return { sandbox, injected };
}

// The runner children below start from process.env with the broker identity stripped,
// exactly as tests/admission-exit-code.test.js does: an inherited broker context for a
// different dir would be rejected before the run starts.
function strippedEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.CTM_TEST_BROKER_CONTEXT;
  delete env.CTM_TEST_BROKER_DIR;
  delete env.CTM_TEST_BROKER_PROTOCOL_VERSION;
  delete env.CTM_TEST_SLOT_RESERVATION;
 // Run under a canonical runner, this test child inherits that runner's guard ownership;
 // the runners it spawns here must own their own guard, or they would run nested and unchecked.
  delete env[GUARD_OWNER_ENV];
  delete env[GUARD_LOG_ENV];
  return { ...env, ...overrides };
}

test('G1: newTmpMarkers reports a marker created in the root and in its parent, and nothing pre-existing', () => {
  const { sandbox, injected } = mkSandbox();
  try {
    const preExisting = path.join(injected, 'package.json');
    fs.writeFileSync(preExisting, '{}\n');
    const before = snapshotTmpMarkers({ root: injected });
    assert.deepEqual(before.present, [preExisting], 'the snapshot sees only what was already there');
    assert.equal(before.root, injected);

    fs.mkdirSync(path.join(injected, '.git'));
    fs.mkdirSync(path.join(sandbox, '.git'));
    const leaked = newTmpMarkers(before).slice().sort();
    assert.deepEqual(leaked, [path.join(injected, '.git'), path.join(sandbox, '.git')].sort());
    assert.equal(leaked.includes(preExisting), false, 'a marker that pre-existed is never reported');

 // A snapshot taken after the leak reports nothing new.
    assert.deepEqual(newTmpMarkers(snapshotTmpMarkers({ root: injected })), []);
    assert.match(formatLeakLine(path.join(injected, '.git')), /did not exist before this run.*NOT deleted/);
    assert.ok(MARKERS.includes('.ctm.json') && MARKERS.includes('.hg') && MARKERS.includes('.svn'));
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
});

// One runner invocation with a single fixture file that leaks into the INJECTED root.
// The fixture file lives in the same sandbox and only creates the marker under
// $CTM_TMP_LEAK_GUARD_ROOT, so the real temp dir is never written to.
function runFixture({ runner, args, injected, sandbox, extraEnv = {} }) {
  const fixtureDir = path.join(sandbox, 'fixtures');
  fs.mkdirSync(fixtureDir, { recursive: true });
  const fixtureFile = path.join(fixtureDir, 'leak-fixture.test.js');
 // The runner rebuilds a hermetic child env (tools/lib-test-env.js), so the injected
 // root reaches the RUNNER through CTM_TMP_LEAK_GUARD_ROOT and the fixture gets it
 // as a literal -- the child env is the runner's business, not this test's seam.
  fs.writeFileSync(fixtureFile, [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "require('node:test')('fixture: leaks into the injected temp root', () => {",
    `  fs.mkdirSync(${JSON.stringify(path.join(injected, '.git'))}, { recursive: true });`,
    '});',
    '',
  ].join('\n'));
  return spawnSync(process.execPath, [runner, ...args, fixtureFile], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    env: strippedEnv({ [GUARD_ROOT_ENV]: injected, CTM_TEST_BROKER_DIR: path.join(sandbox, 'broker'), ...extraEnv }),
  });
}

for (const { label, runner, args } of [
  { label: `${CTM_DIR}/${CTM_BIN_DIR}/run-test-suite.js`, runner: path.join(REPO_ROOT, CTM_DIR, CTM_BIN_DIR, 'run-test-suite.js'), args: ['--no-broker', '--no-cache'] },
  { label: `${MEMDA_DIR}/tests/run-hermetic.js`, runner: path.join(REPO_ROOT, MEMDA_DIR, 'tests', 'run-hermetic.js'), args: ['--no-broker', '--no-cache'] },
]) {
  test(`G2: ${label} fails the run when a test leaks a marker into the injected temp dir`, () => {
    const { sandbox, injected } = mkSandbox();
    try {
      const result = runFixture({ runner, args, injected, sandbox });
      const expected = path.join(injected, '.git');
      assert.match(result.stderr, new RegExp(`\\[tmp-leak-guard\\] ${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} did not exist before this run`),
        `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.notEqual(result.status, 0, `expected a non-zero exit, got ${result.status}`);
      assert.ok(fs.existsSync(expected), 'the guard never deletes the leaked entry');
    } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
  });
}

// ---------------------------------------------------------------------------
// The guard's attribution follow-up: only the top-level runner owns
// the guard; the owner also keeps a window log so a detection names the files
// running when the marker appeared instead of blaming the whole run.
// ---------------------------------------------------------------------------

function windowRow(file, startedAt, finishedAt) {
  return { file, startedAt, finishedAt, pid: process.pid };
}

function writeWindowLog(dir, rows) {
  const logPath = path.join(dir, 'windows.jsonl');
  fs.writeFileSync(logPath, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  return logPath;
}

// (a) The one-line nested notice: an inherited owner pid means this run checks nothing.
for (const { label, runner, args } of [
  { label: `${CTM_DIR}/${CTM_BIN_DIR}/run-test-suite.js`, runner: path.join(REPO_ROOT, CTM_DIR, CTM_BIN_DIR, 'run-test-suite.js'), args: ['--no-broker', '--no-cache'] },
  { label: `${MEMDA_DIR}/tests/run-hermetic.js`, runner: path.join(REPO_ROOT, MEMDA_DIR, 'tests', 'run-hermetic.js'), args: ['--no-broker', '--no-cache'] },
]) {
  test(`(a) ${label}: a nested run prints one nested line, checks nothing and does not fail`, () => {
    const { sandbox, injected } = mkSandbox();
    try {
      const result = runFixture({ runner, args, injected, sandbox, extraEnv: { [GUARD_OWNER_ENV]: '1' } });
      const text = `${result.stdout}${result.stderr}`;
      assert.ok(result.stderr.includes(nestedGuardLine(1)), `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal((text.match(/\[tmp-leak-guard\]/g) || []).length, 1, 'exactly one guard line');
      assert.doesNotMatch(text, /did not exist before this run/, 'a nested run never reports a leak');
      assert.equal(result.status, 0, `nested run exited ${result.status}; stderr:\n${result.stderr}`);
      assert.ok(fs.existsSync(path.join(injected, '.git')), 'the fixture really leaked (nested means unchecked, not clean)');
      assert.deepEqual(fs.readdirSync(injected), ['.git'], 'a nested run creates no window-log dir');
    } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
  });
}

test('(b) the owner exports both guard env vars; another pid is nested', () => {
  const { sandbox, injected } = mkSandbox();
  try {
    const env = { [GUARD_ROOT_ENV]: injected };
    const writes = [];
    const guard = beginTmpLeakGuard({ env, pid: 4321, write: (line) => writes.push(line) });
    assert.equal(guard.nested, false);
    assert.equal(env[GUARD_OWNER_ENV], '4321');
    assert.equal(env[GUARD_LOG_ENV], guard.logPath);
    assert.ok(path.resolve(guard.logPath).startsWith(`${path.resolve(injected)}${path.sep}`));
    assert.ok(path.basename(path.dirname(guard.logPath)).startsWith(LOG_DIR_PREFIX));
    assert.ok(fs.existsSync(guard.logPath), 'the owner creates its window log');
    assert.deepEqual(writes, [], 'the owner prints nothing at start');
    assert.equal(isNestedGuardRun(env, 4321), false, 'the owner is not nested in its own process');
    assert.equal(isNestedGuardRun(env, 9999), true);
    assert.equal(isNestedGuardRun({}, 9999), false, 'no owner recorded -> top level');
    fs.rmSync(guard.logDir, { recursive: true, force: true });
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
});

// d1: the guard removes exactly ONE thing -- its own
// window-log dir, whose basename starts with LOG_DIR_PREFIX -- and never a directory it did not create.
// The case that matters: a LIVE export-layout verify root (`/tmp/ctm-export-layout-<rand>/`, owned by
// the export layout suite's runner) sitting beside the guard's own dir. The
// guard REPORTS a leaked marker and never deletes it (formatLeakLine); this pins the other half -- the
// window-log cleanup cannot walk sideways into a sibling that is not its own.
test('d1: the guard deletes only its own window-log dir, never a live ctm-export-layout-* dir', () => {
  const { sandbox, injected } = mkSandbox();
  try {
 // A live export-layout verify dir, with a file inside so a recursive delete would be visible.
    const liveVerify = path.join(injected, 'ctm-export-layout-ab12cd');
    fs.mkdirSync(path.join(liveVerify, 'export', 'packages', 'ctm', CTM_BIN_DIR), { recursive: true });
    const sentinel = path.join(liveVerify, 'export', 'packages', 'ctm', CTM_BIN_DIR, 'run-test-suite.js');
    fs.writeFileSync(sentinel, '// live export\n');

 // The guard's OWN window-log dir, the one thing it is allowed to remove.
    const guardDir = path.join(injected, `${LOG_DIR_PREFIX}owner`);
    fs.mkdirSync(guardDir);
    const guardLog = path.join(guardDir, 'windows.jsonl');
    fs.writeFileSync(guardLog, '');

    const code = reportTmpLeaks({ root: injected, present: [] }, {
      env: { [GUARD_LOG_ENV]: guardLog },
      stat: () => ({ birthtimeMs: 0, ctimeMs: 0 }),
      write: () => {},
    });

    assert.equal(code, 0, 'nothing leaked but the guard’s own dir');
    assert.equal(fs.existsSync(guardDir), false, 'the guard removes its OWN window-log dir');
    assert.equal(fs.existsSync(sentinel), true, 'a live ctm-export-layout-* dir is never entered, let alone deleted');
    assert.equal(fs.existsSync(liveVerify), true, 'and the live verify root itself survives');
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
});

test('d1: the guard’s prefix is disjoint from every live verify / run-root prefix', () => {
  assert.equal(LOG_DIR_PREFIX, 'ctm-tmp-leak-guard-');
  for (const foreign of [
    'ctm-export-layout-ab12cd', // a live export-layout verify root
    `/tmp/ctmruns/1234${path.sep}Nabc123`, // a run root (tools/lib-test-env.js)
    'ctrABC123', // the legacy run root
    'ctm-memda-gate.abc123', // the gate's own tmp dir
    'ctm-dev-1', // ctm-dev-cleanup's dev dirs
  ]) {
    assert.equal(foreign.startsWith(LOG_DIR_PREFIX), false, `${foreign} must not match the guard’s prefix`);
  }
});

test('(c) recordFileWindow appends one line per file, only when the log var is set', () => {
  const { sandbox } = mkSandbox();
  try {
    const logPath = path.join(sandbox, 'windows.jsonl');
    const row = {
      file: 'tests/a.test.js',
      attempts: [
        { attempt: 1, startedAt: '2024-05-06T00:00:01.000Z', finishedAt: '2024-05-06T00:00:02.000Z' },
        { attempt: 2, startedAt: '2024-05-06T00:00:03.000Z', finishedAt: '2024-05-06T00:00:04.000Z' },
      ],
    };
    assert.equal(recordFileWindow(row, {}), false, 'no log var -> nothing recorded');
    assert.equal(fs.existsSync(logPath), false, 'no log var -> no file created');
    assert.equal(recordFileWindow(row, { [GUARD_LOG_ENV]: logPath }), true);
    assert.equal(recordFileWindow({ file: 'tests/b.test.js', attempts: [] }, { [GUARD_LOG_ENV]: logPath }), false, 'no attempts -> nothing to window');
    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), {
      file: 'tests/a.test.js',
      startedAt: '2024-05-06T00:00:01.000Z',
      finishedAt: '2024-05-06T00:00:04.000Z',
      pid: process.pid,
    });
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
});

const CREATED_AT = Date.parse('2024-05-06T10:00:10.000Z');

test('(d) a detection names exactly the files whose window contains the creation (2s widened)', () => {
  const { sandbox, injected } = mkSandbox();
  try {
    fs.mkdirSync(path.join(injected, '.git'));
    const logPath = writeWindowLog(sandbox, [
      windowRow('tests/inside.test.js', '2024-05-06T10:00:05.000Z', '2024-05-06T10:00:15.000Z'),
      windowRow('tests/edge.test.js', '2024-05-06T10:00:07.500Z', '2024-05-06T10:00:09.000Z'),
      windowRow('tests/before.test.js', '2024-05-06T09:59:00.000Z', '2024-05-06T09:59:50.000Z'),
      windowRow('tests/after.test.js', '2024-05-06T10:01:00.000Z', '2024-05-06T10:01:10.000Z'),
    ]);
    const out = [];
    const options = {
      env: { [GUARD_LOG_ENV]: logPath },
      stat: () => ({ birthtimeMs: CREATED_AT, ctimeMs: CREATED_AT }),
      write: (line) => out.push(line),
    };
    const code = reportTmpLeaks({ root: injected, present: [] }, options);
    const text = out.join('');
    assert.equal(code, 1, 'a leak still fails the run');
    assert.match(text, /did not exist before this run/);
    assert.match(text, /created ~2024-05-06T10:00:10\.000Z \(birth\); files running then:/);
    assert.match(text, /tests\/inside\.test\.js 2024-05-06T10:00:05\.000Z\.\.2024-05-06T10:00:15\.000Z/);
    assert.match(text, /tests\/edge\.test\.js/, 'a window ending 1s before the creation is inside the 2s slack');
    assert.doesNotMatch(text, /tests\/before\.test\.js/);
    assert.doesNotMatch(text, /tests\/after\.test\.js/);
    assert.equal(out.filter((line) => line.startsWith('[tmp-leak-guard]     ')).length, 2, 'exactly the overlapping files');

 // A filesystem with no birth time falls back to ctime, and still attributes.
    const ctimeOut = [];
    assert.equal(reportTmpLeaks({ root: injected, present: [] }, {
      ...options,
      stat: () => ({ birthtimeMs: 0, ctimeMs: CREATED_AT }),
      write: (line) => ctimeOut.push(line),
    }), 1);
    assert.match(ctimeOut.join(''), /created ~2024-05-06T10:00:10\.000Z \(ctime\); files running then:/);

 // A marker that vanished between detection and stat is still a failure.
    const goneOut = [];
    assert.equal(reportTmpLeaks({ root: injected, present: [] }, {
      ...options,
      stat: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      write: (line) => goneOut.push(line),
    }), 1);
    assert.match(goneOut.join(''), /\(gone before stat\)/);
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
});

test('(e) no overlapping file prints the concurrent-process line and still exits non-zero', () => {
  const { sandbox, injected } = mkSandbox();
  try {
    fs.mkdirSync(path.join(injected, '.git'));
    const logPath = writeWindowLog(sandbox, [
      windowRow('tests/early.test.js', '2024-05-06T09:00:00.000Z', '2024-05-06T09:00:30.000Z'),
      windowRow('tests/late.test.js', '2024-05-06T11:00:00.000Z', '2024-05-06T11:00:30.000Z'),
    ]);
    const out = [];
    const code = reportTmpLeaks({ root: injected, present: [] }, {
      env: { [GUARD_LOG_ENV]: logPath },
      stat: () => ({ birthtimeMs: CREATED_AT, ctimeMs: CREATED_AT }),
      write: (line) => out.push(line),
    });
    const text = out.join('');
    assert.equal(code, 1, 'attribution never downgrades a leak to a warning');
    assert.match(text, /no test file of THIS run was running then -- a concurrent process \(another phase or another run\) created it/);
    assert.doesNotMatch(text, /tests\/early\.test\.js/);
    assert.doesNotMatch(text, /tests\/late\.test\.js/);
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
});

// (g) The owner's window log is diagnostic scratch, and the owner must not leave it behind
// (a runner that exits before its first test file completes would otherwise strand an
// empty windows.jsonl). reportTmpLeaks() removes it on the ordinary path; this proves the exit
// path a runner that never reaches the report takes, in a REAL child process (never a stub of
// process.exit).
test('(g) the owner removes its own window-log dir at exit even when it never reports', () => {
  const { sandbox, injected } = mkSandbox();
  try {
    const probeFile = path.join(sandbox, 'guard-log-dir.txt');
    const source = [
      `const guard = require(${JSON.stringify(require.resolve('../tools/tmp-leak-guard.js'))});`,
      "const fs = require('node:fs');",
      'const started = guard.beginTmpLeakGuard();',
      'fs.writeFileSync(process.env.PROBE_FILE, String(started.logDir));',
      'process.exitCode = 0;',
    ].join('\n');
    const result = spawnSync(process.execPath, ['-e', source], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
      env: strippedEnv({ [GUARD_ROOT_ENV]: injected, PROBE_FILE: probeFile }),
    });
    assert.equal(result.status, 0, `owner child exited ${result.status}: ${result.stderr}`);
    const logDir = fs.readFileSync(probeFile, 'utf8');
    assert.ok(path.basename(logDir).startsWith(LOG_DIR_PREFIX), `the owner created no window-log dir: ${JSON.stringify(logDir)}`);
    assert.equal(fs.existsSync(logDir), false, 'the owner removed its own window-log dir at exit');
    assert.deepEqual(fs.readdirSync(injected), [], 'the guarded temp dir holds nothing of the guard');
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
});

test('(f) the guard removes its own log dir after reporting and deletes nothing else', () => {
  const { sandbox, injected } = mkSandbox();
  try {
    const env = { [GUARD_ROOT_ENV]: injected };
    const guard = beginTmpLeakGuard({ env, pid: 4321 });
    fs.mkdirSync(path.join(injected, '.git'));
    const out = [];
    assert.equal(reportTmpLeaks(guard.snapshot, { env, write: (line) => out.push(line) }), 1);
    assert.equal(fs.existsSync(guard.logDir), false, 'the owner removed its own log dir');
    assert.ok(fs.existsSync(path.join(injected, '.git')), 'the leaked marker is never deleted');

 // A log path the guard did not create is never removed.
    const foreign = path.join(sandbox, 'not-the-guard');
    fs.mkdirSync(foreign);
    const foreignLog = path.join(foreign, 'windows.jsonl');
    fs.writeFileSync(foreignLog, '');
    reportTmpLeaks({ root: injected, present: [] }, { env: { [GUARD_LOG_ENV]: foreignLog }, write: () => {} });
    assert.ok(fs.existsSync(foreign), "only the guard's own log dir is ever removed");
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
});

// The Codex/bwrap mount-point exemption: `bwrap --tmpfs /tmp/.git` creates an EMPTY
// directory in the host /tmp for every sandboxed command. Only that exact shape -- in the PARENT of
// the guarded root, or directly in it when the guarded root IS the host temp dir (CTM
// exports the host temp dir to every session) -- is not counted; everything else still fails.
function mountPointWorld(t) {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tmp-leak-mountpoint-')));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const root = path.join(sandbox, 'tmp');
  fs.mkdirSync(root);
  const lines = [];
  const report = () => require('../tools/tmp-leak-guard.js').reportTmpLeaks({ root, present: [] }, {
    root, env: {}, write: (line) => lines.push(line),
  });
  return { sandbox, root, lines, report };
}

test('mount point: an EMPTY .git directory in the PARENT is the bwrap shape -- named, not counted', (t) => {
  const w = mountPointWorld(t);
  fs.mkdirSync(path.join(w.sandbox, '.git'));
  assert.equal(w.report(), 0, w.lines.join(''));
  assert.equal(w.lines.length, 1, w.lines.join(''));
  assert.match(w.lines[0], /\.git is an EMPTY \.git directory in the guarded host temp dir \(or its parent\): the Codex\/bwrap sandbox mount-point shape .* not counted\n$/);
  assert.ok(fs.existsSync(path.join(w.sandbox, '.git')), 'the guard never deletes a marker');
});

test('mount point: a NON-EMPTY parent .git dir, or a parent .git FILE, still fails', (t) => {
  const w = mountPointWorld(t);
  fs.mkdirSync(path.join(w.sandbox, '.git'));
  fs.writeFileSync(path.join(w.sandbox, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  assert.equal(w.report(), 1, w.lines.join(''));
  assert.ok(w.lines.some((line) => /did not exist before this run/.test(line)), w.lines.join(''));
  assert.ok(!w.lines.some((line) => /mount-point shape/.test(line)), w.lines.join(''));

  const f = mountPointWorld(t);
  fs.writeFileSync(path.join(f.sandbox, '.git'), 'gitdir: /elsewhere\n');
  assert.equal(f.report(), 1, f.lines.join(''));
  assert.ok(!f.lines.some((line) => /mount-point shape/.test(line)), f.lines.join(''));
});

test('mount point: an EMPTY .git dir in the guarded root ITSELF, or another empty marker dir in the parent, still fails', (t) => {
  const w = mountPointWorld(t);
  fs.mkdirSync(path.join(w.root, '.git'));
  assert.equal(w.report(), 1, w.lines.join(''));
  assert.ok(!w.lines.some((line) => /mount-point shape/.test(line)), w.lines.join(''));

  const h = mountPointWorld(t);
  fs.mkdirSync(path.join(h.sandbox, '.hg'));
  assert.equal(h.report(), 1, h.lines.join(''));
  assert.ok(!h.lines.some((line) => /mount-point shape/.test(line)), h.lines.join(''));
});

// The HOST-ROOT variant: CTM exports the HOST temp dir to every session
// (packages/ctm/lib/worker-tmp-root.js CTM_TEST_HOST_TMPDIR), so the guard's root IS the
// host temp dir and bwrap's mount point lands in the guarded root ITSELF, not in its parent.
// Nothing is passed as `root`: the guard resolves it the way a runner does, from CTM_TEST_HOST_TMPDIR.
function hostTmpWorld(t) {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tmp-leak-hostroot-')));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const hostTmp = path.join(sandbox, 'tmp'); // stands in for the host /tmp
  fs.mkdirSync(hostTmp);
  const lines = [];
  const env = { [HOST_TMPDIR_ENV]: hostTmp };
  const report = () => require('../tools/tmp-leak-guard.js')
    .reportTmpLeaks({ present: [] }, { env, write: (line) => lines.push(line) });
  return { sandbox, hostTmp, lines, report };
}

test('mount point: an EMPTY .git directory directly in the HOST temp dir (the guarded root) is the bwrap shape -- named, not counted', (t) => {
  const w = hostTmpWorld(t);
  fs.mkdirSync(path.join(w.hostTmp, '.git'));
  assert.equal(w.report(), 0, w.lines.join(''));
  assert.equal(w.lines.length, 1, w.lines.join(''));
  assert.match(w.lines[0], /is an EMPTY \.git directory in the guarded host temp dir \(or its parent\): the Codex\/bwrap sandbox mount-point shape .* not counted\n$/);
  assert.ok(fs.existsSync(path.join(w.hostTmp, '.git')), 'the guard never deletes a marker');
});

test('mount point: a NON-EMPTY .git dir, a .git FILE, or another empty marker dir in the HOST temp dir still fails', (t) => {
  const nonEmpty = hostTmpWorld(t);
  fs.mkdirSync(path.join(nonEmpty.hostTmp, '.git'));
  fs.writeFileSync(path.join(nonEmpty.hostTmp, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  assert.equal(nonEmpty.report(), 1, nonEmpty.lines.join(''));
  assert.ok(nonEmpty.lines.some((line) => /did not exist before this run/.test(line)), nonEmpty.lines.join(''));
  assert.ok(!nonEmpty.lines.some((line) => /mount-point shape/.test(line)), nonEmpty.lines.join(''));

  const file = hostTmpWorld(t);
  fs.writeFileSync(path.join(file.hostTmp, '.git'), 'gitdir: /elsewhere\n');
  assert.equal(file.report(), 1, file.lines.join(''));
  assert.ok(!file.lines.some((line) => /mount-point shape/.test(line)), file.lines.join(''));

  const other = hostTmpWorld(t);
  fs.mkdirSync(path.join(other.hostTmp, '.hg'));
  assert.equal(other.report(), 1, other.lines.join(''));
  assert.ok(!other.lines.some((line) => /mount-point shape/.test(line)), other.lines.join(''));
});

test('mount point: an EMPTY .git dir in a per-run root that is NOT the host temp dir still fails', (t) => {
  const w = hostTmpWorld(t);
  const perRun = path.join(w.sandbox, 'per-run'); // a disposable run root, not the host temp dir
  fs.mkdirSync(perRun);
  fs.mkdirSync(path.join(perRun, '.git'));
  const lines = [];
  const code = require('../tools/tmp-leak-guard.js').reportTmpLeaks({ root: perRun, present: [] }, {
    env: { [HOST_TMPDIR_ENV]: w.hostTmp },
    write: (line) => lines.push(line),
  });
  assert.equal(code, 1, lines.join(''));
  assert.ok(lines.some((line) => /did not exist before this run/.test(line)), lines.join(''));
  assert.ok(!lines.some((line) => /mount-point shape/.test(line)), lines.join(''));
});
