'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');

// The census only arms on a dev/staging instance (DEV_CTM_PORT set) — never the primary.
// CTM_FS_CENSUS_STACK_MS is read at require-time (module const); DEV_CTM_PORT/CTM_FS_CENSUS are
// read by arm(). Both orderings hold because the env is set at the top of the before() hook,
// before the require and before arm(); after() restores every key exactly.
let census;
let __env;

before(() => {
  __env = {
    DEV_CTM_PORT: process.env.DEV_CTM_PORT,
    CTM_FS_CENSUS: process.env.CTM_FS_CENSUS,
    CTM_FS_CENSUS_STACK_MS: process.env.CTM_FS_CENSUS_STACK_MS,
  };
  process.env.DEV_CTM_PORT = process.env.DEV_CTM_PORT || '4999';
  process.env.CTM_FS_CENSUS = '1';
  process.env.CTM_FS_CENSUS_STACK_MS = '0'; // capture a site for every op in the test
  census = require('../lib/sync-io-census');
  census.arm();
});

after(() => {
  for (const [key, value] of Object.entries(__env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('arm() patches sync fs + records calls by fn, transparently', () => {
  assert.ok(census.isEnabled());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fsio-'));
  const f = path.join(dir, 'x.txt');
  fs.writeFileSync(f, 'hello');
  // exercise several wrapped syscalls
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'hello', 'readFileSync still returns content');
  assert.ok(fs.existsSync(f), 'existsSync still works');
  assert.ok(fs.readdirSync(dir).includes('x.txt'), 'readdirSync still works');
  assert.strictEqual(fs.statSync(f).size, 5, 'statSync still works');
  const trackedStat = require('../lib/perf-tracker').wrap('sync-io-census-test', () => fs.statSync(f));
  assert.strictEqual(trackedStat().size, 5, 'tracked stat still works');
  // realpathSync.native must survive wrapping
  assert.strictEqual(typeof fs.realpathSync.native, 'function');
  assert.ok(fs.realpathSync.native(dir).length > 0);

  const c = census.getCensus({ limit: 20 });
  const fns = new Map(c.byFn.map((r) => [r.fn, r]));
  assert.ok(fns.get('readFileSync')?.count >= 1, 'recorded readFileSync');
  assert.ok(fns.get('readdirSync')?.count >= 1, 'recorded readdirSync');
  assert.ok(fns.get('statSync')?.count >= 1, 'recorded statSync');
  // topSites attributes to a call site (this test file)
  assert.ok(c.topSites.some((s) => s.site.includes('sync-io-census.test.js') || s.site === '(non-ctm)'));
  const tripwire = census.getTripwireTop({ limit: 20 });
  assert.equal(tripwire.enabled, true);
  assert.ok(tripwire.top.some((row) => row.fn === 'readFileSync' && row.count >= 1));
  assert.ok(tripwire.top.some((row) => row.fn === 'statSync' && row.context === 'sync-io-census-test'));
  assert.ok(tripwire.top.every((row) => !('stack' in row) && !('sampleArg' in row)));

  fs.rmSync(dir, { recursive: true, force: true });
});

test('a thrown syscall still throws (timing does not swallow errors)', () => {
  assert.throws(() => fs.readFileSync(path.join(os.tmpdir(), 'ctm-does-not-exist-xyz')), /ENOENT/);
});

// arm() is a one-shot per-process latch (`_patched`), so a second arm() call in THIS file's
// already-armed process can't observe a different `_shouldArm()` outcome — the tests above
// already patched with the env-derived reason. Each scenario below needs a genuinely fresh
// module instance, hence a spawned child process rather than a second in-process `arm()` call.
const CENSUS_MODULE_PATH = path.join(__dirname, '..', 'lib', 'sync-io-census.js');

function armInChildProcess(armArgExpr) {
  const script = `
    delete process.env.DEV_CTM_PORT;
    delete process.env.CTM_FS_CENSUS;
    const census = require(${JSON.stringify(CENSUS_MODULE_PATH)});
    const armed = census.arm(${armArgExpr});
    process.stdout.write(JSON.stringify({
      armed,
      enabled: census.isEnabled(),
      armedReason: census.getCensus().armedReason,
    }));
  `;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, `child process failed: ${result.stderr}`);
  return JSON.parse(result.stdout.trim());
}

test('arm({ census: true }) arms explicitly, with no env vars set, regardless of DEV_CTM_PORT', () => {
  const out = armInChildProcess('{ census: true }');
  assert.strictEqual(out.enabled, true);
  assert.strictEqual(out.armedReason, 'explicit');
});

test('arm() without DEV_CTM_PORT does not enable the census (primary shape: never arm on its own)', () => {
  const out = armInChildProcess('');
  assert.strictEqual(out.enabled, false);
});
