'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// F10 -- the switch carries each clone's landing IDENTITY. `landing.boxId` and `landing.transport` move
// verbatim; a MIRROR's `landing.integratorMachine` moves only when the value is (or is replaced by) a
// live pool member; `landing.integratorRepo` moves only from `--integrator-repo` and is proven by the
// pool probe in the verify step. Everything runs against temp git repos and a temp pool roster: no real
// service, no real port, and the probe is an injected seam (no CTM is started).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const SW = require('../lib/cutover/switch');
const { CURRENT } = require('../lib/brand');
// The installer reads the pool roster LOCALLY (it is published alone, AC-CLI3), so parity between its
// reader and the ONE ctm definition of membership is pinned here. A test may require ctm; the shipped
// installer may not (see migrate-cli-published-alone.test.js).
const { poolMembers, poolIsMember } = require('../lib/cutover/env-step');
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout.js');
// The ctm project's directory comes from the layout table, never a literal (layout-literal-lint).
const CTM_DIR = projectDirs().ctm;
// eslint-disable-next-line import/no-dynamic-require
const { createMachinePool } = require(path.join(REPO_ROOT, CTM_DIR, 'lib', 'machine-pool'));

const INTEGRATOR = 'bx-000aaa';
const LIVE_MEMBER = 'ctm-hosta-3456';
const DEAD_MEMBER = 'ctm-hosta-3456-abc123';

function tmpHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-landid-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gitGet(dir, key) {
  const res = spawnSync('git', ['-C', dir, 'config', '--local', '--get', key], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : null;
}

function gitSet(dir, key, value) {
  execFileSync('git', ['-C', dir, 'config', '--local', key, value]);
}

function gitKeys(dir) {
  const res = spawnSync('git', ['-C', dir, 'config', '--local', '--get-regexp', '^landing\\.'], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim().split('\n').filter(Boolean).sort() : [];
}

function writePool(home, members) {
  const dir = path.join(home, CURRENT.homeDirName, 'data');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({ token: 'ctmpool1_abcdefghijkl.secret', members }));
}

function initGit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'x'], { cwd: dir });
}

// A new checkout (committed `.ctm.json` naming the integrator) and a legacy clone (local landing.* keys).
function world(t, {
  legacyBoxId = 'bx-mirror1', legacyTransport = null, legacyMachine = null, legacyRepo = null, legacyRemote = null,
  integrator = INTEGRATOR, members = [LIVE_MEMBER],
} = {}) {
  const home = tmpHome(t);
  const checkout = path.join(home, 'new-co');
  fs.mkdirSync(path.join(checkout, 'packages', 'ctm'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'packages', 'ctm', 'server.js'), '// server\n');
  // F11: this world writes a pool roster, so the target must carry the successor re-key module or
  // preflight refuses `successor_module_missing` before any of the F10 behavior under test runs.
  fs.mkdirSync(path.join(checkout, 'packages', 'ctm', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'packages', 'ctm', 'lib', 'machine-successor.js'), 'function successorVerdict() {}\nfunction rekeyMachineRow() {}\nmodule.exports = { successorVerdict, rekeyMachineRow };\n');
  fs.writeFileSync(path.join(checkout, '.ctm.json'), `${JSON.stringify({ landing: { integrator } }, null, 2)}\n`);
  initGit(checkout);

  const legacySource = path.join(home, 'legacy-co');
  fs.mkdirSync(legacySource, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: legacySource });
  fs.writeFileSync(path.join(legacySource, '.env'), 'MEMDA_API_TOKEN=x\n');
  if (legacyBoxId) gitSet(legacySource, 'landing.boxId', legacyBoxId);
  if (legacyTransport) gitSet(legacySource, 'landing.transport', legacyTransport);
  if (legacyMachine) gitSet(legacySource, 'landing.integratorMachine', legacyMachine);
  if (legacyRepo) gitSet(legacySource, 'landing.integratorRepo', legacyRepo);
  if (legacyRemote) gitSet(legacySource, 'landing.integratorRemote', legacyRemote);

  writePool(home, members);
  return { home, checkout, legacySource };
}

const QUIESCED_GO = Object.freeze({
  ok: true, stale: false, switchReady: true, liveEvidence: false, receipt: { go: true, sourceChangedTotal: 0 },
});

function fakes(overrides = {}) {
  return {
    fs,
    platform: 'linux',
    env: {},
    run: (cmd, args) => {
      const res = spawnSync(cmd, args, { encoding: 'utf8' });
      return { status: res.status === null ? 127 : res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    },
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
    receiptCheck: () => QUIESCED_GO,
    // The verify-step probe: by default it confirms the integrator box id, so a carried key is kept.
    integratorProbe: async () => ({ ok: true, code: null, message: null, role: 'integrator', boxId: INTEGRATOR }),
    ...overrides,
  };
}

async function apply(w, overrides = {}) {
  return SW.runSwitch({ ...fakes(overrides), home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321, receipt: '/tmp/irrelevant' });
}

async function dry(w, overrides = {}) {
  return SW.runSwitch({ ...fakes(overrides), dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
}

test('F10/AC-1: a mirror carries landing.boxId AND landing.transport verbatim', async (t) => {
  const w = world(t, { legacyTransport: 'pool' });
  const result = await apply(w);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(gitGet(w.checkout, 'landing.boxId'), 'bx-mirror1');
  assert.equal(gitGet(w.checkout, 'landing.transport'), 'pool');
  assert.deepEqual(result.gitconfig.map((entry) => [entry.key, entry.value]), [
    ['landing.boxId', 'bx-mirror1'], ['landing.transport', 'pool'],
  ]);
});

test('F10/AC-1: a non-boxId conflict is left in place, not overwritten', async (t) => {
  const w = world(t, { legacyTransport: 'pool' });
  gitSet(w.checkout, 'landing.transport', 'ssh');
  const result = await apply(w);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(gitGet(w.checkout, 'landing.transport'), 'ssh', 'the local value wins');
  assert.ok(result.notes.some((line) => line.includes('left landing.transport')), JSON.stringify(result.notes));
});

test('F10/AC-2b: a live legacy integratorMachine is carried verbatim (no flag)', async (t) => {
  const w = world(t, { legacyMachine: LIVE_MEMBER });
  const result = await apply(w);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(gitGet(w.checkout, 'landing.integratorMachine'), LIVE_MEMBER);
  assert.deepEqual(result.gitconfig.map((entry) => entry.key), ['landing.boxId', 'landing.integratorMachine']);
});

test('F10/AC-2d: a dead legacy integratorMachine is refused in preflight, and the dry run lists it', async (t) => {
  const w = world(t, { legacyMachine: DEAD_MEMBER, members: [LIVE_MEMBER] });
  const result = await dry(w);
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.ok(
    result.refusals.some((line) => line.includes(`landing.integratorMachine ${DEAD_MEMBER} is not a member of this box's pool; re-run with --integrator-machine <successor id>`)),
    JSON.stringify(result.refusals),
  );
  assert.equal(gitGet(w.checkout, 'landing.integratorMachine'), null, 'a dry run writes nothing');
});

test('F10/AC-2a: a dead legacy value plus --integrator-machine <member> is written', async (t) => {
  const w = world(t, { legacyMachine: DEAD_MEMBER, members: [LIVE_MEMBER] });
  const result = await apply(w, { integratorMachine: LIVE_MEMBER });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(gitGet(w.checkout, 'landing.integratorMachine'), LIVE_MEMBER);
  assert.deepEqual(result.gitconfig.map((entry) => entry.key), ['landing.boxId', 'landing.integratorMachine']);
});

test('F10/AC-2a: --integrator-machine naming a non-member is refused', async (t) => {
  const w = world(t, { legacyMachine: DEAD_MEMBER, members: [LIVE_MEMBER] });
  const result = await apply(w, { integratorMachine: 'ctm-hosta-9999' });
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.ok(result.refusals.some((line) => line.includes('--integrator-machine ctm-hosta-9999 is not a member of this box\'s pool')), JSON.stringify(result.refusals));
  assert.equal(gitGet(w.checkout, 'landing.integratorMachine'), null);
});

test('F10/AC-3: a legacy integratorRepo with no flag is refused', async (t) => {
  const w = world(t, { legacyMachine: LIVE_MEMBER, legacyRepo: '/opt/old-integrator' });
  const result = await dry(w);
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.ok(result.refusals.some((line) => line.includes('landing.integratorRepo /opt/old-integrator cannot be proven')), JSON.stringify(result.refusals));
});

test('F10/AC-3: --integrator-repo plus a probe that confirms the integrator keeps the keys', async (t) => {
  const w = world(t, { legacyMachine: DEAD_MEMBER });
  const result = await apply(w, { integratorMachine: LIVE_MEMBER, integratorRepo: '/opt/integrator' });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(gitGet(w.checkout, 'landing.integratorMachine'), LIVE_MEMBER);
  assert.equal(gitGet(w.checkout, 'landing.integratorRepo'), '/opt/integrator');
  assert.equal(result.landing_integrator_unverified, undefined);
  assert.deepEqual(result.gitconfig.map((entry) => entry.key), ['landing.boxId', 'landing.integratorMachine', 'landing.integratorRepo']);
});

test('F10/AC-3: a probe naming the WRONG box unsets the two keys and does not roll the switch back', async (t) => {
  const w = world(t, { legacyMachine: DEAD_MEMBER });
  const result = await apply(w, {
    integratorMachine: LIVE_MEMBER,
    integratorRepo: '/opt/integrator',
    integratorProbe: async () => ({ ok: true, code: null, message: null, role: 'integrator', boxId: 'bx-not-the-integrator' }),
  });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(gitGet(w.checkout, 'landing.integratorMachine'), null, 'the unproven machine key is unset');
  assert.equal(gitGet(w.checkout, 'landing.integratorRepo'), null, 'the unproven repo key is unset');
  assert.equal(gitGet(w.checkout, 'landing.boxId'), 'bx-mirror1', 'the box stays switched');
  assert.ok(result.landing_integrator_unverified, 'the result names the unverified probe');
  assert.equal(result.landing_integrator_unverified.code, 'unverified');
  assert.deepEqual(result.gitconfig.map((entry) => entry.key), ['landing.boxId'], 'only the proven key remains in the result');
});

test('F10/AC-3: an integrator clone needs no integratorMachine/integratorRepo', async (t) => {
  const w = world(t, { legacyBoxId: INTEGRATOR, legacyMachine: DEAD_MEMBER, legacyRepo: '/opt/stale', members: [LIVE_MEMBER] });
  const result = await apply(w);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(gitGet(w.checkout, 'landing.integratorMachine'), null, 'an integrator needs no forward target');
  assert.equal(gitGet(w.checkout, 'landing.integratorRepo'), null);
});

test('F10/AC-1: a legacy landing.integratorRemote is left uncarried, with a note', async (t) => {
  const w = world(t, { legacyMachine: LIVE_MEMBER, legacyRemote: 'git@example.invalid:repo.git' });
  const result = await apply(w);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(gitGet(w.checkout, 'landing.integratorRemote'), null);
  assert.ok(result.notes.some((line) => line.includes('left landing.integratorRemote uncarried')), JSON.stringify(result.notes));
});

test('F10/AC-5d: rollback unsets exactly the keys the switch wrote and leaves other landing.* alone', async (t) => {
  const w = world(t, { legacyTransport: 'pool', legacyMachine: LIVE_MEMBER });
  gitSet(w.checkout, 'landing.otherKey', 'keep-me');
  assert.equal((await apply(w)).exitCode, 0);
  assert.equal(gitGet(w.checkout, 'landing.boxId'), 'bx-mirror1');
  assert.equal(gitGet(w.checkout, 'landing.transport'), 'pool');
  assert.equal(gitGet(w.checkout, 'landing.integratorMachine'), LIVE_MEMBER);
  const back = await SW.runSwitch({ ...fakes({ stabilityWindowMs: 0 }), verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321 });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  assert.equal(gitGet(w.checkout, 'landing.boxId'), null);
  assert.equal(gitGet(w.checkout, 'landing.transport'), null);
  assert.equal(gitGet(w.checkout, 'landing.integratorMachine'), null);
  assert.equal(gitGet(w.checkout, 'landing.otherKey'), 'keep-me');
  assert.deepEqual(gitKeys(w.checkout), ['landing.otherkey keep-me']);
});

// --- F10: the local pool reader's parity with ctm's machine-pool ---------------------------------

// Drive machine-pool's OWN writer, capturing the exact bytes it would persist for `members`.
async function writeThroughMachinePool(members) {
  let written = null;
  const pool = createMachinePool({
    readFile: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    writeFileAtomic: async (file, data) => { written = data; },
    unlinkFile: async () => {},
    randomBytes: () => Buffer.alloc(64, 7),
    now: () => 0,
  });
  await pool.ensurePool();
  await pool.setMembers(members);
  assert.ok(written, 'machine-pool wrote the pool file');
  return { pool, json: written };
}

function putPool(dir, json) {
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), json);
}

test('F10 parity: the local reader agrees with machine-pool isMember, member for member', async (t) => {
  const dir = tmpHome(t);
  // Deliberately messy: a duplicate, surrounding whitespace and an empty/null entry exercise the SAME
  // normalization machine-pool applies (lib/machine-pool-rotation.js normalizeMembers).
  const declared = ['ctm-hosta-3456', ' bx-mirror1 ', '', 'ctm-hosta-3456', null];
  const { pool, json } = await writeThroughMachinePool(declared);
  putPool(dir, json);

  assert.deepEqual(poolMembers(dir), [...pool.members()], 'the reader returns exactly machine-pool members()');
  assert.deepEqual(poolMembers(dir), ['ctm-hosta-3456', 'bx-mirror1'], 'normalization: trimmed, de-duped, non-empty');

  for (const id of ['ctm-hosta-3456', 'bx-mirror1', ' bx-mirror1 ', DEAD_MEMBER, '', null, undefined]) {
    assert.equal(poolIsMember(dir, id), pool.isMember(id) === true, `membership parity for ${JSON.stringify(id)}`);
  }
});

test('F10: a missing, garbled or non-pool file is null ("cannot tell"), never a false pass', (t) => {
  const dir = tmpHome(t);
  assert.equal(poolMembers(dir), null, 'no file -> cannot tell');
  assert.equal(poolIsMember(dir, LIVE_MEMBER), null, 'no file -> cannot tell (not false)');

  putPool(dir, '{ not json');
  assert.equal(poolMembers(dir), null, 'garbled JSON -> cannot tell');

  putPool(dir, JSON.stringify({ token: 'not-a-pool-token', members: [LIVE_MEMBER] }));
  assert.equal(poolMembers(dir), null, 'a non-ctmpool1_ token is "no pool" -> cannot tell');
  assert.equal(poolIsMember(dir, LIVE_MEMBER), null, 'and membership is unprovable, not false');
});

test('F10: a valid pool token with no members array reads as an empty roster (not "cannot tell")', (t) => {
  const dir = tmpHome(t);
  putPool(dir, JSON.stringify({ token: 'ctmpool1_abcdefghijkl.secret', members: undefined }));
  assert.deepEqual(poolMembers(dir), [], 'a valid token with no members is an empty roster');
  assert.equal(poolIsMember(dir, LIVE_MEMBER), false, 'and nobody is a member');
});

test('F10: an UNREADABLE pool refuses a legacy mirror id with pool_unreadable (both flag and no flag)', async (t) => {
  // No pool file at all: membership cannot be told, so the preflight refusal fires rather than a
  // silent pass. Covers the legacy-value case and the operator-flag case.
  const noFlag = world(t, { legacyMachine: LIVE_MEMBER });
  fs.rmSync(path.join(noFlag.home, CURRENT.homeDirName, 'data', 'machine-pool.json'), { force: true });
  const refused = await dry(noFlag);
  assert.equal(refused.exitCode, 1, JSON.stringify(refused.refusals));
  assert.ok(refused.refusals.some((line) => line.includes('pool_unreadable')), JSON.stringify(refused.refusals));

  const withFlag = world(t, { legacyMachine: DEAD_MEMBER });
  fs.rmSync(path.join(withFlag.home, CURRENT.homeDirName, 'data', 'machine-pool.json'), { force: true });
  const flagged = await apply(withFlag, { integratorMachine: LIVE_MEMBER });
  assert.equal(flagged.exitCode, 1, JSON.stringify(flagged.refusals));
  assert.ok(flagged.refusals.some((line) => line.includes('pool_unreadable')), JSON.stringify(flagged.refusals));
  assert.equal(gitGet(withFlag.checkout, 'landing.integratorMachine'), null, 'nothing is written');
});
