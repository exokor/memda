'use strict';

// A fresh boot (no .env yet) must survive a CODE directory it cannot write.
//
// packages/ctm/server/init/12.js calls `S.setup.runIfNeeded()` (tools/setup.js). That writes
// <dataDir>/.env and then SEEDS packages/agent/memda-config.json INSIDE the code checkout
// (`MEMDA_CONFIG = <ROOT>/memda/memda-config.json`). A read-only install -- or a sandbox whose
// egress guard refuses the write -- made that seed throw EACCES straight out of runIfNeeded, which
// aborted the rest of init/12.js and init/13/14.js, so `S.rootPromptFlow` (init/14.js) was never
// assigned and init/08.js's setImmediate crashed on `undefined.reconcileMissingMarkers()`. The seed
// is now best-effort: it REPORTS and runIfNeeded still returns true.
//
// Isolation: the seed path is pointed at a TEMP tree through the module's test seam
// (`_setConfigPathForTests`, the same shape as packages/agent/lib/config-backup.js), and the .env target is
// asserted to be the TEMP data dir through the real resolver BEFORE anything writes -- so neither
// the checkout's own .env nor the real ~/.memda/data can be touched by this file.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const setup = require('../tools/setup');
const { resolveEnvFilePath } = require('../packages/ctm/lib/env-file-path');

const REPO_ROOT = path.resolve(__dirname, '..');
const ENV_KEYS = ['HOME', 'MEMDA_DATA_DIR', 'CTM_DATA_DIR', 'CTM_SKIP_DOTENV', 'MEMDA_OWNER_NAME'];

// One throwaway world per case: a temp HOME, a temp data dir and a temp code dir whose
// `packages/agent/memda-config.json` is the seed target. `readOnlyCodeDir` chmods the code dir to 0o555
// (restored in teardown so the temp tree can be removed).
function withSetupWorld(t, { readOnlyCodeDir }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-setup-readonly-'));
  const home = path.join(tmp, 'home');
  const codeDir = path.join(tmp, 'code');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(codeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const configPath = path.join(codeDir, 'memda', 'memda-config.json');

  const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.MEMDA_DATA_DIR = dataDir;
  delete process.env.CTM_DATA_DIR;
  process.env.CTM_SKIP_DOTENV = '1';
  setup._setConfigPathForTests(configPath);

  // Prove the target is the TEMP data dir before anything is written: a run that would resolve
  // <repoRoot>/.env (or ~/.memda/data/.env) instead must fail here, never write.
  const envPath = resolveEnvFilePath({ repoRoot: REPO_ROOT, dataDir });
  assert.equal(
    envPath,
    path.join(fs.realpathSync(dataDir), '.env'),
    'the temp data dir must win the .env resolution (never the checkout .env)',
  );

  if (readOnlyCodeDir) fs.chmodSync(codeDir, 0o555);

  const warnings = [];
  const savedWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));

  t.after(() => {
    console.warn = savedWarn;
    setup._setConfigPathForTests(null);
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    try { fs.chmodSync(codeDir, 0o755); } catch { /* expected: the fixture tree may already be gone */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  return { tmp, codeDir, dataDir, configPath, envPath, warnings };
}

test('a fresh boot whose code dir is not writable reports the seed failure and continues', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root ignores chmod, so a read-only code dir cannot be simulated here');
    return;
  }
  const world = withSetupWorld(t, { readOnlyCodeDir: true });

  let ran;
  assert.doesNotThrow(() => { ran = setup.runIfNeeded(); }, 'a refused memda-config seed must not throw');
  assert.equal(ran, true, 'runIfNeeded still reports that first-run setup ran');
  assert.equal(fs.existsSync(world.envPath), true, '.env lands in the data dir');
  assert.equal(fs.statSync(world.envPath).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(world.configPath), false, 'the unwritable config is not created');
  assert.ok(
    world.warnings.some((line) => line.startsWith(`[setup] could not seed ${world.configPath}:`)),
    `expected a "[setup] could not seed <path>:" report, saw ${JSON.stringify(world.warnings)}`,
  );
  assert.ok(
    world.warnings.some((line) => /EACCES|EPERM/.test(line)),
    `the report names the filesystem refusal, saw ${JSON.stringify(world.warnings)}`,
  );
});

test('a writable code dir still seeds memda-config.json with mode 0600', (t) => {
  const world = withSetupWorld(t, { readOnlyCodeDir: false });

  assert.equal(setup.runIfNeeded(), true);
  assert.equal(fs.existsSync(world.envPath), true);
  assert.equal(fs.statSync(world.configPath).mode & 0o777, 0o600);
  const config = JSON.parse(fs.readFileSync(world.configPath, 'utf8'));
  assert.equal(typeof config.owner.name, 'string');
  assert.equal(config.owner.name.length > 0, true);
  assert.deepEqual(world.warnings, [], 'a successful seed warns about nothing');
});
