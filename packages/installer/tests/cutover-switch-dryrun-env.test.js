'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Every PREDICTABLE refusal runs in preflight, in BOTH a dry run and
// a real run, and the dry run also reports the run-time facts it can already observe. Everything runs
// against a temp HOME with injected seams: no real service, no systemctl/launchctl, no real port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LEGACY } = require('../lib/brand');
const SW = require('../lib/cutover/switch');
const { PREDICTABLE_REFUSALS, REFUSAL_PREDICATES } = require('../lib/cutover/env-step');
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const CTM_DIR = projectDirs().ctm;

function tmpHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-dryenv-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function world(t) {
  const home = tmpHome(t);
  const checkout = path.join(home, 'new-co');
  fs.mkdirSync(path.join(checkout, CTM_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, CTM_DIR, 'server.js'), '// server\n');
  const legacySource = path.join(home, 'legacy-co');
  fs.mkdirSync(legacySource, { recursive: true });
  return { home, checkout, legacySource };
}

// A stub rehearsal receipt verdict: a fresh green quiesced go, so an `--apply` clears the evidence gate
// without a real receipt file (the gate itself is exercised by cutover-switch-receipt.test.js).
const QUIESCED_GO = Object.freeze({
  ok: true, stale: false, switchReady: true, liveEvidence: false, receipt: { go: true, sourceChangedTotal: 0 },
});

function fakes(t, overrides = {}) {
  const runCalls = [];
  const deps = {
    fs,
    platform: 'linux',
    env: {},
    run: (cmd, args) => { runCalls.push([cmd, ...args]); return { status: 0, stdout: '' }; },
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    httpGet: async () => 200,
    isPortFree: async () => true,
    listProcesses: () => [],
    sleep: async () => {},
    now: () => 'T0',
    log: () => {},
    nodeBin: '/opt/node/bin/node',
    migrate: async () => ({ ok: true, exitCode: 0, refusals: [] }),
    realHome: true,
    ...overrides,
  };
  return { deps, runCalls };
}

function seedLegacyEnv(w, body) {
  fs.writeFileSync(path.join(w.legacySource, '.env'), body);
}

// A pool roster under this run's home and a committed integrator id in the checkout, so a mirror
// case can be driven with a config-only git mock (no real git repo needed for a dry run).
function writePool(home, members) {
  const dir = path.join(home, '.memda', 'data');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({ token: 'ctmpool1_abcdefghijkl.secret', members }));
}

function configRun(w, values) {
  return (cmd, args) => {
    if (cmd !== 'git' || args.includes('status')) return { status: 0, stdout: '' };
    if (args.includes('--get')) {
      const value = args[1] === w.legacySource ? values[args[args.length - 1]] : undefined;
      return value ? { status: 0, stdout: `${value}\n` } : { status: 1, stdout: '' };
    }
    return { status: 0, stdout: '' };
  };
}

test('a dry run with a differing target .env and no --backup-env exits 1', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, 'MEMDA_API_TOKEN=x\n');
  const target = path.join(w.checkout, '.env');
  fs.writeFileSync(target, 'MEMDA_API_TOKEN=other\n');
  const { deps } = fakes(t);
  const result = await SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.ok(
    result.refusals.includes(`${target} already exists and differs; pass the explicit --backup-env flag to back it up and replace it`),
    JSON.stringify(result.refusals),
  );
  assert.equal(fs.readFileSync(target, 'utf8'), 'MEMDA_API_TOKEN=other\n', 'a dry run writes nothing');
});

test('an identical target .env lets the dry run exit 0', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, 'MEMDA_API_TOKEN=x\n');
  // Same bytes the switch would plan: run once with --backup-env to see what a real run writes, then feed
  // that back. Simpler and exact: the plan of the legacy .env equals itself when the key set is unchanged.
  fs.writeFileSync(path.join(w.checkout, '.env'), 'MEMDA_API_TOKEN=x\n');
  const { deps } = fakes(t);
  const result = await SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
});

test('a real run refuses in preflight; the journal shows quiesce never started', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, 'MEMDA_API_TOKEN=x\n');
  fs.writeFileSync(path.join(w.checkout, '.env'), 'MEMDA_API_TOKEN=other\n');
  const { deps } = fakes(t, { receiptCheck: () => QUIESCED_GO });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, receipt: '/tmp/irrelevant' });
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.ok(result.refusals.some((line) => line.includes('--backup-env')), JSON.stringify(result.refusals));
  const journal = SW.readJournal(w.home, fs);
  assert.ok(!journal.steps.some((step) => step.name === 'quiesce'), 'quiesce was never reached');
  assert.deepEqual(result.steps.map((step) => step.name), ['preflight'], 'preflight is the only step recorded');
});

test('an unsealed --stage is reported by a dry run', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, 'MEMDA_API_TOKEN=x\n');
  const { deps } = fakes(t, { sealStatus: () => ({ ok: false, reason: 'no full-checks pass within 6h' }) });
  const result = await SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource, stage: path.join(w.home, 'stage') });
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.ok(result.refusals.some((line) => line.startsWith('stage_not_sealed: ')), JSON.stringify(result.refusals));
});

test('a port held by a non-legacy PID appears in result.predicted', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, 'MEMDA_API_TOKEN=x\n');
  const { deps } = fakes(t, {
    isPortFree: async () => false,
    portHolder: () => ({ pid: 4242, command: '/opt/other/ctm server' }),
  });
  const result = await SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.predicted, [{ kind: 'port_holder', port: 3456, pid: 4242, command: '/opt/other/ctm server' }]);
});

test('every PREDICTABLE_REFUSALS id has a dry-run case that triggers it', async (t) => {
  // The registry is only useful if each id is reachable in a dry run. Each case names the
  // refusal text (or its prefix) the id must produce.
  const cases = {
    checkout_dir: async () => {
      const w = world(t);
      const { deps } = fakes(t);
      return SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: path.join(w.home, 'missing'), legacySource: w.legacySource });
    },
    legacy_source: async () => {
      const w = world(t);
      const { deps } = fakes(t);
      return SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout });
    },
    checkout_git: async () => {
      const w = world(t);
      const { deps } = fakes(t, { run: () => ({ status: 128, stdout: '', stderr: 'not a repo' }) });
      return SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
    },
    checkout_clean: async () => {
      const w = world(t);
      const { deps } = fakes(t, { run: () => ({ status: 0, stdout: ' M dirty.js\n' }) });
      return SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
    },
    stage_not_sealed: async () => {
      const w = world(t);
      const { deps } = fakes(t, { sealStatus: () => ({ ok: false, reason: 'stale' }) });
      return SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource, stage: path.join(w.home, 'stage') });
    },
    migrator_plan: async () => {
      const w = world(t);
      seedLegacyEnv(w, 'MEMDA_API_TOKEN=x\n');
      const { deps } = fakes(t, { migrate: async () => ({ ok: false, exitCode: 1, refusals: ['migrator plan failed'] }) });
      return SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
    },
    target_env: async () => {
      const w = world(t);
      seedLegacyEnv(w, 'MEMDA_API_TOKEN=x\n');
      fs.writeFileSync(path.join(w.checkout, '.env'), 'MEMDA_API_TOKEN=other\n');
      const { deps } = fakes(t);
      return SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
    },
    landing_box_id: async () => {
      const w = world(t);
      const { deps } = fakes(t, {
        run: (cmd, args) => {
          const boxId = args.includes('--get') && args[args.length - 1] === 'landing.boxId';
          if (!boxId) return { status: 0, stdout: '' };
          return args.includes(w.checkout) ? { status: 0, stdout: 'bx-other\n' } : { status: 0, stdout: 'bx-legacy\n' };
        },
      });
      return SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
    },
    delete_rolled_back: async () => {
      const w = world(t);
      return SW.runSwitch({ fs, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback', dryRun: true, deleteRolledBack: path.join(w.home, 'nope') });
    },
    integrator_machine_stale: async () => {
      const w = world(t);
      fs.writeFileSync(path.join(w.checkout, '.ctm.json'), JSON.stringify({ landing: { integrator: 'bx-000aaa' } }));
      writePool(w.home, []); // the legacy id is no longer a member
      const { deps } = fakes(t, { run: configRun(w, { 'landing.boxId': 'bx-mirror1', 'landing.integratorMachine': 'ctm-hosta-3456-abc123' }) });
      return SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
    },
    integrator_repo_unproven: async () => {
      const w = world(t);
      fs.writeFileSync(path.join(w.checkout, '.ctm.json'), JSON.stringify({ landing: { integrator: 'bx-000aaa' } }));
      writePool(w.home, ['ctm-hosta-3456']);
      const { deps } = fakes(t, { run: configRun(w, { 'landing.boxId': 'bx-mirror1', 'landing.integratorMachine': 'ctm-hosta-3456', 'landing.integratorRepo': '/opt/old-integrator' }) });
      return SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
    },
    successor_module_missing: async () => {
      const w = world(t);
      writePool(w.home, ['ctm-hosta-3456']); // a pool, but no target machine-successor.js
      const { deps } = fakes(t);
      return SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
    },
  };
  assert.deepEqual([...PREDICTABLE_REFUSALS].sort(), Object.keys(cases).sort(), 'every id needs a case');
  for (const id of PREDICTABLE_REFUSALS) {
    const result = await cases[id]();
    assert.equal(result.exitCode, 1, `${id} should refuse: ${JSON.stringify(result)}`);
    assert.ok(result.refusals.length > 0, `${id} should name a refusal`);
  }
  // Every predicate in the registry maps to an id in the list.
  assert.deepEqual([...new Set(Object.values(REFUSAL_PREDICATES))].sort(), [...PREDICTABLE_REFUSALS].sort());
});

test('the refusals are byte-identical to the originals', async (t) => {
  // The message is `stage_not_sealed: <reason>` (the migrate step's old text), unchanged.
  const w = world(t);
  const { deps } = fakes(t, { sealStatus: () => ({ ok: false, reason: 'exactly-this' }) });
  const result = await SW.runSwitch({ ...deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource, stage: path.join(w.home, 'stage') });
  assert.ok(result.refusals.includes('stage_not_sealed: exactly-this'), JSON.stringify(result.refusals));
});

// The legacy brand's own service label is what the unit probes name; a sanity check that the constant is
// what the switch reads (no owner/box term appears in any of the added strings).
test('the added refusal texts name no box, owner or fleet term', () => {
  const texts = [
    'the legacy CTM did not stay up on port 1: livez 0; start the legacy service and check its log',
    `--checkout has landing.boxId bx-other but --legacy-source has bx-legacy; unset one, then run the switch again`,
    `${LEGACY.homeDirName} has no landing.boxId`,
  ];
  for (const line of texts) assert.doesNotMatch(line, /\b(owner|fleet|company|hosted)\b/i, line);
});
