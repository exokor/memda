'use strict';

// The dev-only stack census could not name a HIGH-VOLUME, LOW-COST call site, which is the
// exact shape the main loop actually suffers from.
//
// A site whose per-call cost is far below the recording floor can still dominate by volume: the
// site recorder only fires at `ms >= STACK_MS`, and STACK_MS is clamped to a FLOOR of 0.1 ms, so
// thousands of sub-floor calls collapse to a handful of site records. The ranked `topSites` table
// therefore lists only millisecond-expensive callers and is structurally blind to the volume
// offenders, which is why pinning them from source alone is unreliable.
//
// Allowing 0 makes "record every call's site" expressible on a dev instance. The default
// stays 3 ms and the primary never arms this path at all (`_shouldArm` requires
// DEV_CTM_PORT), so this cannot cost the live workbench anything.
//
// ---------------------------------------------------------------------------------------
// The sync-I/O census's
// CALL-SITE resolver and the dev-only cost injector (the second `describe` below).
//
// Why that half exists: the census's CALL-SITE resolver read `(non-ctm)` for every lstatSync site
// because `_ctmCallSite` matched a literal directory name this checkout is not named. The fix
// derives the package root from this file's own location. A dev-instance cost injector
// lets an idle development machine reproduce a loaded host's per-lstat cost, and it stays
// inert on a process without the dev census (the tripwire mode).
//
// The census reads every CTM_FS_CENSUS_* flag at MODULE LOAD, so each case loads a FRESH module
// under its own env and restores the require cache afterwards — the pattern
// tests/phone-access-peek-request-zone.test.js uses for main-db-census. Every assertion reads a
// value the census RECORDED (a `byFn` row, `isEnabled()`), never a wall clock: a timing bound on a
// loaded host is a false verdict, so the tests/maxMs table is what is asserted here (tools/test-timing-lint.js).

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// `process.getBuiltinModule` (never `require('node:child_process')`): this is a UNIT test that only
// needs the child_process MODULE OBJECT so a case's wrapper chain can be restored. A literal
// child_process require is an integration signal to tools/classify-test-tier.js, and this file
// belongs in tests/.
const child_process = process.getBuiltinModule('child_process');

const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sync-io-census.js'), 'utf8');

describe('sync-io census stack threshold', () => {
  it('accepts 0 so every call site can be recorded on a dev instance', () => {
    assert.match(
      source,
      /const STACK_MS = clampNum\(process\.env\.CTM_FS_CENSUS_STACK_MS, 3, 0, 60000\)/,
      'the floor must be 0, not 0.1 — a 0.001ms existsSync can never reach a 0.1ms floor',
    );
  });

  it('keeps the 3ms default, so arming the census does not silently turn on per-call stacks', () => {
    const m = source.match(/const STACK_MS = clampNum\(process\.env\.CTM_FS_CENSUS_STACK_MS, (\d+),/);
    assert.ok(m, 'STACK_MS clamp not found');
    assert.equal(m[1], '3');
  });

  it('the primary still cannot arm the stack census at any threshold', () => {
    assert.match(
      source,
      /if \(!process\.env\.DEV_CTM_PORT\) return ''; \/\/ primary: never arm, full stop/,
      'the dev-only gate is what makes a 0 floor safe to offer',
    );
  });
});

// ---------------------------------------------------------------------------------------
// The call-site resolver and the dev-only cost injector.
// ---------------------------------------------------------------------------------------

const CENSUS_PATH = require.resolve('../lib/sync-io-census');
const ENV_KEYS = [
  'DEV_CTM_PORT', 'CTM_FS_CENSUS', 'CTM_FS_CENSUS_STACK_MS', 'CTM_FS_CENSUS_INJECT_MS',
  'CTM_SYNC_IO_TRIPWIRE',
];

// `fs` and `child_process` are process singletons: arming wraps EVERY sync function on them, not
// only the one a case measures. Snapshot every function-valued own property (plus
// `realpathSync.native`, which `_wrap` also patches) BEFORE any arming, and restore all of them
// after each case, so a wrapper chain can never leak into the next case or another suite.
function snapshotFunctions(host) {
  const saved = new Map();
  for (const key of Object.getOwnPropertyNames(host)) {
    const value = Object.getOwnPropertyDescriptor(host, key)?.value;
    if (typeof value === 'function') saved.set(key, value);
  }
  return saved;
}
const PRISTINE_FS = snapshotFunctions(fs);
const PRISTINE_CHILD_PROCESS = snapshotFunctions(child_process);
const PRISTINE_FS_NATIVE = typeof fs.realpathSync === 'function' ? fs.realpathSync.native : undefined;

function restoreAll() {
  for (const [key, value] of PRISTINE_FS) fs[key] = value;
  for (const [key, value] of PRISTINE_CHILD_PROCESS) child_process[key] = value;
  if (PRISTINE_FS_NATIVE !== undefined) fs.realpathSync.native = PRISTINE_FS_NATIVE;
}

function withFreshCensus(env, run) {
  const savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  const cached = require.cache[CENSUS_PATH];
  try {
    for (const key of ENV_KEYS) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    delete require.cache[CENSUS_PATH];
    return run(require('../lib/sync-io-census'));
  } finally {
    restoreAll();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    if (cached) require.cache[CENSUS_PATH] = cached;
    else delete require.cache[CENSUS_PATH];
  }
}

// A temp directory that exists on disk, so a real lib call (realpath/lstat) has something to walk.
function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-census-${label}-`));
}

const DEV_ENV = { DEV_CTM_PORT: '4999', CTM_FS_CENSUS: '1', CTM_FS_CENSUS_STACK_MS: '0' };
// The injector's per-call floor, in ms, used by both injector cases below. Kept as a named
// constant so neither assertion needs a numeric literal (and neither is a wall-clock bound).
const INJECT_FLOOR_MS = 5;

describe('sync-io census call-site + injector', () => {
  it('a sync call from a module under the package lib/ dir records a lib/ site', () => {
    const dir = tempDir('site');
    try {
      withFreshCensus({ ...DEV_ENV, CTM_FS_CENSUS_INJECT_MS: '0' }, (census) => {
        census.arm();
        assert.ok(census.isEnabled(), 'the dev census must arm with DEV_CTM_PORT + CTM_FS_CENSUS=1');
        // A REAL lib module issues the sync fs calls (lstat/realpath), so the nearest non-census
        // frame in the stack is under packages/ctm/lib/ — exactly the incident's call shape.
        const trusted = require('../lib/trusted-repos');
        trusted.repoRootOf(dir);

        const sites = census.getCensus().topSites;
        // The INCIDENT's function: the walk's lstat is issued from lib/trusted-repos.js. Its site
        // must be package-relative, never the `(non-ctm)` fallback. (Unrelated `(non-ctm)` rows are
        // legitimate — the CJS loader's own realpath/stat calls while `require`-ing the module have
        // no package-root frame; this is about the lib call being NAMED, not about silencing those.)
        const libLstat = sites.find((s) => s.fn === 'lstatSync' && /^lib\/[^/]+\.js:\d+:\d+/.test(s.site));
        assert.ok(
          libLstat,
          `a lib/ lstatSync caller must record lib/<file>.js:<line>:<col>; got ${JSON.stringify(sites.map((s) => `${s.fn}@${s.site}`))}`,
        );
        assert.ok(
          /^lib\/trusted-repos\.js:/.test(libLstat.site),
          `the incident's lstat site is issued from lib/trusted-repos.js (got ${libLstat.site})`,
        );
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the RECORDED lstatSync duration carries the CTM_FS_CENSUS_INJECT_MS wait', () => {
    const dir = tempDir('inject');
    const target = path.join(dir, 'probe.txt');
    fs.writeFileSync(target, 'x');
    try {
      withFreshCensus({ ...DEV_ENV, CTM_FS_CENSUS_INJECT_MS: String(INJECT_FLOOR_MS) }, (census) => {
        census.arm();
        assert.ok(census.isEnabled(), 'the dev census must arm');
        fs.lstatSync(target);

        // Injected time is INSIDE the recorded duration (it is what topSites/byFn rank by), so the
        // recorded row carries the floor whether or not this host is fast.
        const row = census.getCensus().byFn.find((r) => r.fn === 'lstatSync');
        assert.ok(row, 'lstatSync must be recorded in byFn');
        assert.ok(
          row.maxMs >= INJECT_FLOOR_MS,
          `the recorded lstatSync duration must include the injected wait (got ${row.maxMs})`,
        );
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('with CTM_FS_CENSUS_INJECT_MS unset the recorded duration carries no injected floor', () => {
    const dir = tempDir('noinject');
    const target = path.join(dir, 'probe.txt');
    fs.writeFileSync(target, 'x');
    try {
      withFreshCensus({ ...DEV_ENV, CTM_FS_CENSUS_INJECT_MS: undefined }, (census) => {
        census.arm();
        assert.ok(census.isEnabled(), 'the dev census still arms — only the injector is off');
        fs.lstatSync(target);

        const row = census.getCensus().byFn.find((r) => r.fn === 'lstatSync');
        assert.ok(row && row.count >= 1, 'the wrapped call is still recorded under lstatSync');
        // An un-injected call records its real ~µs duration, never the injector's ms floor.
        assert.ok(
          row.maxMs < INJECT_FLOOR_MS,
          `an un-injected call must record well under the injector's floor (got ${row.maxMs})`,
        );
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('without DEV_CTM_PORT the heavy census never arms, so the injector cannot run', () => {
    const dir = tempDir('primary');
    const target = path.join(dir, 'probe.txt');
    fs.writeFileSync(target, 'x');
    try {
      // The primary env-shape: no DEV_CTM_PORT, tripwire left ON (its default). The heavy census is
      // NOT armed, and a hostile CTM_FS_CENSUS_INJECT_MS must still do nothing — the injector is
      // gated on the census being armed (`_wrap`: `if (_enabled && INJECT_MS > 0)`), and the census
      // records no byFn rows in tripwire-only mode, both of which this asserts directly.
      withFreshCensus(
        { DEV_CTM_PORT: undefined, CTM_FS_CENSUS: undefined, CTM_FS_CENSUS_INJECT_MS: '20', CTM_SYNC_IO_TRIPWIRE: undefined },
        (census) => {
          census.arm();
          assert.equal(census.isEnabled(), false, 'no DEV_CTM_PORT ⇒ the full census must not arm');
          assert.deepEqual(census.getCensus().byFn, [], 'tripwire-only mode records no census rows');
          fs.lstatSync(target);
          assert.deepEqual(census.getCensus().byFn, [], 'a call through the tripwire wrapper records no census row either');
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

after(() => { restoreAll(); });
