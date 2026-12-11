'use strict';
// @test-inputs: ../tools/host-precondition.js ../tools/fsevents-precondition-lint.js ../tools/fsevents-probe.js ../tools/with-test-slots.js ../lint/fsevents-precondition.allow.json
// The helper a test calls before it waits on a real fs.watch event, and the lint that keeps every
// such test guarded.
//
// An injected degraded probe -> t.skip + exactly one record in $CTM_HOST_PRECONDITION_DIR;
// with the var unset -> the skip only, no record; ok/unsupported -> true, no record.
// The lint on a planted tree -- fs.watch with no guard -> exit 1, with the guard -> 0,
// allowlisted -> 0.
// End to end through tools/with-test-slots.js -> tools/test-process-launcher.js: the env var
// reaches the test process and the record lands in the gate dir (no side channel).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { requireHostFsEvents, whileHostFsEvents, HOST_PRECONDITION_ENV } = require('../tools/host-precondition');
const { run: runLint } = require('../tools/fsevents-precondition-lint');

const { binScript } = require('../packages/shared/repo-root');

const REPO_ROOT = path.join(__dirname, '..');
// The repo's entry-script directory is `tools/` here and `tools/` in the memda-oss
// export, so its NAME comes from the tree's own resolver (tools/repo-root-join-lint.js)
// rather than from a literal this file would have to keep in step.
const LINT = binScript('fsevents-precondition-lint.js', __dirname, { root: REPO_ROOT });
const LAUNCHER = binScript('with-test-slots.js', __dirname, { root: REPO_ROOT });

// The probe result a degraded host produces (2 of 3 attempts miss their 1 s deadline).
const DEGRADED = {
  verdict: 'degraded',
  attempts: [{ deliveredMs: null }, { deliveredMs: null }, { deliveredMs: null }],
  platform: 'darwin',
  at: 0,
  dir: '/tmp/ctm-probe',
};

function makeDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeContext({ filePath = path.join(REPO_ROOT, 'tests', 'planted.test.js'), fullName = 'planted suite > planted case' } = {}) {
  const skips = [];
  return { t: { filePath, fullName, skip: (message) => skips.push(message) }, skips };
}

function recordFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

// The record name is a content address of (file, test), so the gate can de-duplicate two
// runs of the same test without carrying a counter.
function expectedRecordName(file, testName) {
  return `${crypto.createHash('sha1').update(`${file}\0${testName}`).digest('hex').slice(0, 16)}.json`;
}

// A start probe can pass, then the degraded host loses the deliveries
// mid-test and the wait FAILED. whileHostFsEvents re-probes on a failed wait.
test('whileHostFsEvents: a passing wait never probes; a failed wait on a degraded host skips + records', async (t) => {
  const recordDir = path.join(makeDir(t, 'host-precondition-while-'), 'host-preconditions');
  const env = { [HOST_PRECONDITION_ENV]: recordDir };
  let probes = 0;
  const { t: ctx, skips } = fakeContext();

  const passed = await whileHostFsEvents(ctx, async () => {}, { probe: async () => { probes++; return DEGRADED; }, env });
  assert.equal(passed, true);
  assert.equal(probes, 0, 'a delivered wait never re-probes the host');

  const missed = await whileHostFsEvents(ctx, async () => { throw new Error('no event'); }, {
    probe: async () => { probes++; return DEGRADED; },
    env,
  });
  assert.equal(missed, false, 'the host explains the miss: the caller returns');
  assert.equal(probes, 1);
  assert.equal(skips.length, 1);
  assert.match(skips[0], /host-precondition: fsevents degraded/);
  assert.equal(recordFiles(recordDir).length, 1, 'one INCONCLUSIVE record for the gate');
});

test('whileHostFsEvents: a failed wait on a healthy host rethrows the original error', async (t) => {
  const recordDir = path.join(makeDir(t, 'host-precondition-while-ok-'), 'host-preconditions');
  const { t: ctx, skips } = fakeContext();
  const failure = new Error('root watch delivered no event');
  await assert.rejects(
    whileHostFsEvents(ctx, async () => { throw failure; }, {
      probe: async () => ({ verdict: 'ok', attempts: [{ deliveredMs: 12 }], platform: 'darwin', at: 0 }),
      env: { [HOST_PRECONDITION_ENV]: recordDir },
    }),
    (error) => error === failure,
  );
  assert.deepEqual(skips, []);
  assert.deepEqual(recordFiles(recordDir), []);
});

test('a degraded probe skips the test and writes exactly one record', async (t) => {
  const dir = makeDir(t, 'host-precondition-records-');
 // The record dir must NOT exist yet: requireHostFsEvents creates it (recursive) on demand.
  const recordDir = path.join(dir, 'host-preconditions');
  const file = path.join(REPO_ROOT, 'tests', 'planted.test.js');
  const testName = 'planted suite > planted case';
  const { t: ctx, skips } = fakeContext({ filePath: file, fullName: testName });

  const ok = await requireHostFsEvents(ctx, {
    probe: async () => DEGRADED,
    env: { [HOST_PRECONDITION_ENV]: recordDir },
  });

  assert.equal(ok, false, 'a degraded host returns false so the caller returns immediately');
  assert.equal(skips.length, 1, 'exactly one t.skip call');
  assert.match(skips[0], /^host-precondition: fsevents degraded \(probe -,-,- ms\); the host fseventsd is unavailable$/);

  const names = recordFiles(recordDir);
  assert.deepEqual(names, [expectedRecordName('tests/planted.test.js', testName)], 'one record, named by sha1(file + NUL + test)');
  const record = JSON.parse(fs.readFileSync(path.join(recordDir, names[0]), 'utf8'));
  assert.deepEqual(record, {
    file: 'tests/planted.test.js',
    test: testName,
    precondition: 'fsevents',
    probe: { verdict: 'degraded', attempts: DEGRADED.attempts },
    at: 0,
  });
});

test('a degraded probe with the env var unset skips, and writes nothing', async (t) => {
  const dir = makeDir(t, 'host-precondition-nodir-');
  const { t: ctx, skips } = fakeContext();

  const ok = await requireHostFsEvents(ctx, { probe: async () => DEGRADED, env: {} });

  assert.equal(ok, false);
  assert.equal(skips.length, 1, 'the skip still happens without a record dir');
 // Nothing was created anywhere: the helper only ever touches $CTM_HOST_PRECONDITION_DIR.
  assert.deepEqual(fs.readdirSync(dir), [], 'no side channel outside the env var');
});

test('ok and unsupported both run the test and write no record', async (t) => {
  const dir = makeDir(t, 'host-precondition-ok-');
  const recordDir = path.join(dir, 'host-preconditions');

  for (const verdict of ['ok', 'unsupported']) {
    const { t: ctx, skips } = fakeContext();
    const ok = await requireHostFsEvents(ctx, {
      probe: async () => ({ ...DEGRADED, verdict, attempts: [{ deliveredMs: 12 }, { deliveredMs: 11 }, { deliveredMs: 13 }] }),
      env: { [HOST_PRECONDITION_ENV]: recordDir },
    });
    assert.equal(ok, true, `${verdict} runs the test`);
    assert.deepEqual(skips, [], `${verdict} never skips`);
  }
  assert.equal(fs.existsSync(recordDir), false, 'a healthy host writes no records at all');
});

test('the helper and the env-var name are exported under the names the gate uses', () => {
 // The gate's export (tools/test-gate.sh) and the six call sites all address the same names,
 // so a rename here would silently stop the records from landing.
  assert.equal(typeof requireHostFsEvents, 'function');
  assert.equal(HOST_PRECONDITION_ENV, 'CTM_HOST_PRECONDITION_DIR');
});

// ── The lint ─────────────────────────────────────────────────────────

function plantTree(t, files) {
  const root = makeDir(t, 'fsevents-precondition-lint-');
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return root;
}

function lintExit(root) {
  const result = spawnSync(process.execPath, [LINT, '--root', root], { encoding: 'utf8' });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

const UNGUARDED_TEST = `'use strict';
const fs = require('node:fs');
const test = require('node:test');
test('waits on a real watch', async () => {
  const w = fs.watch(__dirname, () => {});
  w.close();
});
`;

const GUARDED_TEST = `'use strict';
const fs = require('node:fs');
const test = require('node:test');
const { requireHostFsEvents } = require('../../../bin/host-precondition');
test('waits on a real watch', async (t) => {
  if (!(await requireHostFsEvents(t))) return;
  const w = fs.watch(__dirname, () => {});
  w.close();
});
`;

test('an fs.watch test with no guard fails the lint', (t) => {
  const root = plantTree(t, { 'tests/planted.test.js': UNGUARDED_TEST });
  const { status, out } = lintExit(root);
  assert.equal(status, 1, out);
  assert.match(out, /UNGUARDED tests\/planted\.test\.js/, out);
});

test('a guarded fs.watch test passes the lint', (t) => {
  const root = plantTree(t, { 'tests/planted.test.js': GUARDED_TEST });
  const { status, out } = lintExit(root);
  assert.equal(status, 0, out);
});

test('an allowlisted fs.watch test passes the lint', (t) => {
  const root = plantTree(t, {
    'tests/planted.test.js': UNGUARDED_TEST,
    'lint/fsevents-precondition.allow.json': JSON.stringify({ version: 1, files: { 'tests/planted.test.js': 'planted for this test' } }),
  });
  const { status, out } = lintExit(root);
  assert.equal(status, 0, out);
});

test('an injected fake watch is not a site, and fs.watchFile is not FSEvents', (t) => {
  const root = plantTree(t, {
    'tests/injected.test.js': `'use strict';
const test = require('node:test');
function watch(dir, opts, listener) { return { close() {} }; }
test('injected fake watch', () => { watch('/tmp', {}, () => {}); });
`,
    'tests/polling.test.js': `'use strict';
const fs = require('node:fs');
const test = require('node:test');
test('poll backstop', () => { fs.watchFile(__filename, { interval: 5000 }, () => {}); });
`,
  });
  const { status, out } = lintExit(root);
  assert.equal(status, 0, out);
});

test('the real tree passes the lint (module API and the gate path agree)', () => {
  const direct = runLint({ root: REPO_ROOT, json: false });
  assert.equal(direct, 0, 'tools/fsevents-precondition-lint.js must exit 0 over this checkout');
  const { status, out } = lintExit(REPO_ROOT);
  assert.equal(status, 0, out);
});

// ── End to end through the real launcher ─────────────────────────────

test('the env var reaches the test process and the record lands in the gate dir', { timeout: 120000 }, (t) => {
  const dir = makeDir(t, 'host-precondition-e2e-');
  const recordDir = path.join(dir, 'host-preconditions');
  const testFile = path.join(dir, 'planted-precondition.test.js');
  fs.writeFileSync(testFile, `'use strict';
const test = require('node:test');
const { requireHostFsEvents } = require(${JSON.stringify(binScript('host-precondition.js', __dirname, { root: REPO_ROOT }))});
test('planted: a degraded host skips this test', async (t) => {
  const ok = await requireHostFsEvents(t, {
    probe: async () => ({ verdict: 'degraded', attempts: [{ deliveredMs: null }], platform: 'darwin', at: 0, dir: '' }),
  });
  if (!ok) return;
  throw new Error('the guarded body must not run on a degraded host');
});
`);

  const result = spawnSync(process.execPath, [LAUNCHER, '--', process.execPath, '--test', testFile], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, [HOST_PRECONDITION_ENV]: recordDir },
    timeout: 110000,
  });
  const out = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 0, `the launcher run must pass (a skip is not a failure):\n${out}`);
  assert.match(out, /^ℹ skipped 1$/m, `the guarded test must report SKIP, not PASS:\n${out}`);

  const names = recordFiles(recordDir);
  assert.equal(names.length, 1, `exactly one record must land in ${recordDir}:\n${out}`);
  const record = JSON.parse(fs.readFileSync(path.join(recordDir, names[0]), 'utf8'));
  assert.equal(record.test, 'planted: a degraded host skips this test');
  assert.equal(record.precondition, 'fsevents');
  assert.equal(record.probe.verdict, 'degraded');
  assert.equal(record.file, path.relative(REPO_ROOT, testFile).split(path.sep).join('/'), 'file is the test path relative to the repo root');
});
