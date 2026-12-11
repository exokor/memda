'use strict';

// CTM's own one-line-per-boot restart breadcrumb.
//
// The breadcrumb path must never be derived purely from env.HOME: a dev/test CTM
// boot (scratch CTM_DATA_DIR, real HOME) must not write into the default
// ~/.memda/logs/. Nor is "CTM_DATA_DIR unset" the right primary signal — a
// launchd-managed primary sets CTM_DATA_DIR explicitly to the canonical
// ~/.memda/data. These tests cover canonical-path-equality primary detection:
// CTM_DATA_DIR set to that canonical value (a FAKE home's own .memda/data,
// never a real one) is primary; unset (resolving to the same canonical default)
// is primary; any scratch/worktree dir is not; and NODE_TEST_CONTEXT /
// DEV_CTM_PORT are independent non-primary fences even when the data dir
// happens to be canonical. All paths are tmpdir-scoped — never a real ~/.memda.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  resolvePrimaryDataDir,
  resolveEffectiveDataDir,
  isPrimaryInstance,
  ctmLifecycleJournalPath,
  appendCtmBootLine,
  _reportBootEntryOnBoot,
} = require('../lib/ctm-boot-lifecycle');

function canonicalDataDir(fakeHome) {
  return path.join(fakeHome, '.memda', 'data');
}

// The exact message the boot-entry advisory prints.
const BOOT_ENTRY_MESSAGE =
  '[launchd] CTM was started at server.js, so the conversation-storage boot gate did not run; '
  + 're-run tools/install-service.sh or npx create-memda to enter through bin/ctm-service-entry.js';

// Zero-dependency warn recorder — the function takes `warn` injected, so no
// global patching is needed for the unit-level cases.
function recordingWarn() {
  const calls = [];
  return { calls, warn: (...args) => { calls.push(args); } };
}

test('resolvePrimaryDataDir / resolveEffectiveDataDir agree on the canonical default when CTM_DATA_DIR is unset', () => {
  const fakeHome = '/fake/home/for/path-math-only'; // never touched — pure path math, no I/O
  assert.equal(resolvePrimaryDataDir({ HOME: fakeHome }), path.resolve(fakeHome, '.memda', 'data'));
  assert.equal(
    resolveEffectiveDataDir({ env: { HOME: fakeHome } }),
    resolvePrimaryDataDir({ HOME: fakeHome })
  );
});

test('isPrimaryInstance: true for the launchd env shape (CTM_DATA_DIR explicitly set to the canonical ~/.memda/data)', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-lifecycle-plist-shape-'));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const env = { HOME: fakeHome, CTM_DATA_DIR: canonicalDataDir(fakeHome), CTM_PORT: '3456' };
  assert.equal(isPrimaryInstance({ env }), true);
  const p = ctmLifecycleJournalPath({ env, port: 3456 });
  assert.equal(p, path.join(fakeHome, '.memda', 'logs', 'ctm-lifecycle-3456.jsonl'));
});

test('isPrimaryInstance: true when CTM_DATA_DIR is unset entirely (bare `node server.js` default resolves to the same canonical dir)', () => {
  const fakeHome = '/fake/home/for/path-math-only';
  assert.equal(isPrimaryInstance({ env: { HOME: fakeHome } }), true);
});

test('isPrimaryInstance: false for a scratch/worktree CTM_DATA_DIR (a real dev/e2e instance)', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-lifecycle-scratch-home-'));
  const scratchDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-lifecycle-scratch-data-'));
  t.after(() => {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(scratchDataDir, { recursive: true, force: true });
  });
  const env = { HOME: fakeHome, CTM_DATA_DIR: scratchDataDir };
  assert.equal(isPrimaryInstance({ env }), false);
  const p = ctmLifecycleJournalPath({ env, configDir: scratchDataDir, instanceTag: 'dev-4900' });
  assert.equal(p, path.join(scratchDataDir, 'logs', 'ctm-lifecycle-dev-4900.jsonl'));
  assert.ok(!p.startsWith(fakeHome), 'must never land under HOME for a scratch-data-dir instance');
});

test('isPrimaryInstance: false when DEV_CTM_PORT is set, even with a canonical data dir', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-lifecycle-devport-'));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const env = { HOME: fakeHome, CTM_DATA_DIR: canonicalDataDir(fakeHome), DEV_CTM_PORT: '4900' };
  assert.equal(isPrimaryInstance({ env }), false);
});

test('isPrimaryInstance: false under NODE_TEST_CONTEXT, even with a canonical data dir', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-lifecycle-testctx-'));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const env = { HOME: fakeHome, CTM_DATA_DIR: canonicalDataDir(fakeHome), NODE_TEST_CONTEXT: 'child-v8' };
  assert.equal(isPrimaryInstance({ env }), false);
});

test('ctmLifecycleJournalPath: instance-scoped filename via instanceTag, CTM_INSTANCE_TAG, or port fallback (primary path)', () => {
  const fakeHome = '/fake/home/for/path-math-only';
  const env = { HOME: fakeHome };
  assert.equal(
    ctmLifecycleJournalPath({ env }),
    path.join(fakeHome, '.memda', 'logs', 'ctm-lifecycle-primary.jsonl')
  );
  assert.equal(
    ctmLifecycleJournalPath({ env, instanceTag: 'primary-explicit' }),
    path.join(fakeHome, '.memda', 'logs', 'ctm-lifecycle-primary-explicit.jsonl')
  );
  assert.equal(
    ctmLifecycleJournalPath({ env: { ...env, CTM_INSTANCE_TAG: 'from-env' } }),
    path.join(fakeHome, '.memda', 'logs', 'ctm-lifecycle-from-env.jsonl')
  );
});

test('appendCtmBootLine: launchd env shape writes one JSON line under <fakehome>/.memda/logs', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-lifecycle-append-primary-'));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const env = { HOME: fakeHome, CTM_DATA_DIR: canonicalDataDir(fakeHome), CTM_PORT: '3456' };

  const ok = appendCtmBootLine({ pid: 4242, env, port: 3456 });
  assert.equal(ok, true);

  const filePath = path.join(fakeHome, '.memda', 'logs', 'ctm-lifecycle-3456.jsonl');
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'ctm-boot');
  assert.equal(lines[0].pid, 4242);
  assert.equal(lines[0].reason, 'unknown');
  assert.ok(!Number.isNaN(Date.parse(lines[0].ts)));
});

test('appendCtmBootLine: a scratch/dev instance writes under configDir, never under HOME, and never interleaves by tag', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-lifecycle-dev-append-home-'));
  const devDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-lifecycle-dev-append-data-'));
  t.after(() => {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(devDataDir, { recursive: true, force: true });
  });
  const env = { HOME: fakeHome, CTM_DATA_DIR: devDataDir };
  appendCtmBootLine({ pid: 7, env, configDir: devDataDir, instanceTag: 'dev-4900' });

  const devPath = path.join(devDataDir, 'logs', 'ctm-lifecycle-dev-4900.jsonl');
  assert.ok(fs.existsSync(devPath));
  assert.equal(fs.existsSync(path.join(fakeHome, '.memda')), false, 'must never even create ~/.memda for a dev instance');

  appendCtmBootLine({ pid: 8, env, configDir: devDataDir, instanceTag: 'dev-4901' });
  assert.ok(fs.existsSync(path.join(devDataDir, 'logs', 'ctm-lifecycle-dev-4901.jsonl')));
  const devLines = fs.readFileSync(devPath, 'utf8').trim().split('\n');
  assert.equal(devLines.length, 1, 'the dev-4900 file must be untouched by the dev-4901 write');
});

test('appendCtmBootLine surfaces CTM_RESTART_REASON when a caller sets it', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-lifecycle-reason-'));
  try {
    const env = { HOME: home, CTM_RESTART_REASON: 'api-restart' };
    appendCtmBootLine({ pid: 7, env, instanceTag: 'primary' });
    const filePath = ctmLifecycleJournalPath({ env, instanceTag: 'primary' });
    const [line] = fs.readFileSync(filePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(line.reason, 'api-restart');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('appendCtmBootLine never throws when the journal write fails', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-lifecycle-fail-'));
  try {
    // Point HOME at a path segment that is a FILE, not a directory, so
    // mkdirSync(recursive) inside appendLifecycleLine fails.
    const blocker = path.join(home, 'blocker-file');
    fs.writeFileSync(blocker, 'not a directory');
    const env = { HOME: path.join(blocker, 'nested') };
    assert.doesNotThrow(() => {
      const ok = appendCtmBootLine({ pid: 1, env, instanceTag: 'primary' });
      assert.equal(ok, false);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// A launchd-managed CTM entered directly at server.js never ran
// bin/ctm-service-entry.js's conversation-storage gate. Report-only, one line
// per boot — the runtime fact the caller passes is `require.main === module`.

test('_reportBootEntryOnBoot: launchd-managed + entered at server.js + darwin warns exactly once with the exact message', () => {
  const { calls, warn } = recordingWarn();
  _reportBootEntryOnBoot(
    { CTM_MANAGED_BY_LAUNCHD: '1' },
    { enteredAtServer: true, platform: 'darwin', warn }
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [BOOT_ENTRY_MESSAGE]);
});

test('_reportBootEntryOnBoot: silent unless enteredAtServer AND CTM_MANAGED_BY_LAUNCHD=1 AND darwin all hold', () => {
  const cases = [
    ['enteredAtServer false', { CTM_MANAGED_BY_LAUNCHD: '1' }, { enteredAtServer: false, platform: 'darwin' }],
    ['CTM_MANAGED_BY_LAUNCHD unset', {}, { enteredAtServer: true, platform: 'darwin' }],
    ["CTM_MANAGED_BY_LAUNCHD '0'", { CTM_MANAGED_BY_LAUNCHD: '0' }, { enteredAtServer: true, platform: 'darwin' }],
    ['platform linux', { CTM_MANAGED_BY_LAUNCHD: '1' }, { enteredAtServer: true, platform: 'linux' }],
  ];
  for (const [name, env, opts] of cases) {
    const { calls, warn } = recordingWarn();
    _reportBootEntryOnBoot(env, { ...opts, warn });
    assert.equal(calls.length, 0, `${name}: expected no warning`);
  }
});

test('_reportBootEntryOnBoot: a warn that throws never propagates — a boot advisory must never block boot', () => {
  assert.doesNotThrow(() => {
    _reportBootEntryOnBoot(
      { CTM_MANAGED_BY_LAUNCHD: '1' },
      {
        enteredAtServer: true,
        platform: 'darwin',
        warn: () => { throw new Error('warn blew up'); },
      }
    );
  });
});

// The default is the load-bearing part — a caller that omits (or
// predates) the option must not warn; only an explicit `enteredAtServer: true`
// does. Both go through the real appendCtmBootLine(), with console.warn stubbed
// per-test (never process.env at module top level, and never the real HOME — the
// fake HOME also carries an Interactive plist so the async ProcessType advisory
// stays silent and cannot land after the test ends).
function withFakeLaunchdHome(t) {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-lifecycle-entry-'));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const plistDir = path.join(fakeHome, 'Library', 'LaunchAgents');
  fs.mkdirSync(plistDir, { recursive: true });
  fs.writeFileSync(
    path.join(plistDir, 'com.memda.server.plist'),
    '<key>ProcessType</key>\n<string>Interactive</string>\n'
  );
  return {
    env: { HOME: fakeHome, CTM_DATA_DIR: canonicalDataDir(fakeHome), CTM_MANAGED_BY_LAUNCHD: '1' },
    fakeHome,
  };
}

test('appendCtmBootLine: enteredAtServer omitted (default false) emits NO boot-entry advisory for a launchd-managed darwin instance', (t) => {
  const { env, fakeHome } = withFakeLaunchdHome(t);
  const seen = [];
  t.mock.method(console, 'warn', (...args) => { seen.push(args); });

  appendCtmBootLine({ pid: 99, env, port: 3456 });

  assert.equal(
    seen.some(([first]) => first === BOOT_ENTRY_MESSAGE),
    false,
    'the default (false) must stay silent'
  );
  // ...and the boot breadcrumb still landed, so the silence is not "boot broke".
  assert.ok(fs.existsSync(path.join(fakeHome, '.memda', 'logs', 'ctm-lifecycle-3456.jsonl')));
});

// appendCtmBootLine() passes the real process.platform, and the advisory is darwin-only by design.
test('appendCtmBootLine: enteredAtServer: true routes to the advisory (proves the option is plumbed, not just declared)', {
  skip: process.platform === 'darwin' ? false : 'the boot-entry advisory is darwin-only (launchd)',
}, (t) => {
  const { env } = withFakeLaunchdHome(t);
  const seen = [];
  t.mock.method(console, 'warn', (...args) => { seen.push(args); });

  appendCtmBootLine({ pid: 99, env, port: 3456, enteredAtServer: true });

  assert.equal(seen.filter(([first]) => first === BOOT_ENTRY_MESSAGE).length, 1);
});
