'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The switch never finishes with the pool split. Three behaviours, all against a
// temp HOME with every seam injected (no real service, no real port, no real pool):
//   - preflight refuses `successor_module_missing` (and the dry run lists it) when the TARGET checkout
//       has no successor re-key module or one missing a required export, and records the capability set;
//   - the pre-switch instance id is recorded at preflight, the post-switch id in verify, and a CHANGE
//       is either `pending_pool_rekey` (capability present) or a loud `identity_changed_without_rekey`;
//   - the post-start peer report: a peer that did not re-key this box makes the switch exit non-zero
//       with `pool_split`, but the box is NOT rolled back.
//
// The target module is read as TEXT (the installer is published alone), so the fixtures are small files.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const SW = require('../lib/cutover/switch');
const { CURRENT } = require('../lib/brand');
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout.js');
const { successorCheck, capabilitiesOf, classifyPeer, defaultPeerProbe } = require('../lib/cutover/pool-step');

const CTM_DIR = projectDirs().ctm;
const REAL_SUCCESSOR = path.join(REPO_ROOT, CTM_DIR, 'lib', 'machine-successor.js');
const SELF_PRE = 'ctm-hosta-3456';
const SELF_POST = 'ctm-hosta-3456-abc123';
const PEER_OLD = 'ctm-hosta-9999-aaa111';

function tmpHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-pool-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gitSet(dir, key, value) {
  execFileSync('git', ['-C', dir, 'config', '--local', key, value]);
}

function gitGet(dir, key) {
  const res = spawnSync('git', ['-C', dir, 'config', '--local', '--get', key], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : null;
}

function initGit(dir, { commit = true } = {}) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (commit) {
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'x'], { cwd: dir });
  }
}

function writeIdentity(file, instanceId) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ instanceId, hostFingerprint: 'fp-1' }, null, 2)}\n`);
}

function writePool(dir, members) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({ token: 'ctmpool1_abcdefghijkl.secret', members }));
}

// The four successor-module shapes the preflight check must tell apart.
//   * the REAL module (packages/ctm/lib/machine-successor.js, copied) -- it advertises the full
//     capability set (CAPABILITIES), so a changed id is marked pending_pool_rekey;
//   * 'caps' -- a minimal module advertising only own-rekey-v1;
//   * 'no-caps' -- both required exports but no CAPABILITIES, i.e. a build predating the re-key
//     capability, so a changed id fails loudly with identity_changed_without_rekey;
//   * 'no-rekey' -- every other expected export, but rekeyMachineRow is missing (a stale build).
function writeSuccessor(checkout, shape) {
  if (!shape) return;
  const file = path.join(checkout, CTM_DIR, 'lib', 'machine-successor.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (shape === 'real') { fs.copyFileSync(REAL_SUCCESSOR, file); return; }
  if (shape === 'caps') {
    fs.writeFileSync(file, "const CAPABILITIES = Object.freeze(['own-rekey-v1']);\nfunction successorVerdict() {}\nfunction rekeyMachineRow() {}\nmodule.exports = { successorVerdict, rekeyMachineRow, CAPABILITIES };\n");
    return;
  }
  if (shape === 'no-caps') {
    fs.writeFileSync(file, 'function successorVerdict() {}\nfunction rekeyMachineRow() {}\nmodule.exports = { successorVerdict, rekeyMachineRow };\n');
    return;
  }
  // 'no-rekey': every other expected export, but rekeyMachineRow is missing (a stale build).
  fs.writeFileSync(file, 'function successorVerdict() {}\nmodule.exports = { successorVerdict, rekeyMachineReference: null };\n');
}

// A pool, both identity files and (optionally) the target successor module. `selfPre`/`selfPost` are the
// box's own ids; a caller that wants a CHANGE passes two different values.
function world(t, {
  members = [PEER_OLD], successor = 'real', selfPre = SELF_PRE, selfPost = SELF_PRE, legacyBoxId = 'bx-mirror1',
} = {}) {
  const home = tmpHome(t);
  const checkout = path.join(home, 'new-co');
  fs.mkdirSync(path.join(checkout, CTM_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, CTM_DIR, 'server.js'), '// server\n');
  fs.writeFileSync(path.join(checkout, '.ctm.json'), `${JSON.stringify({ landing: { integrator: 'bx-000aaa' } }, null, 2)}\n`);
  writeSuccessor(checkout, successor);
  initGit(checkout);

  const legacySource = path.join(home, 'legacy-co');
  fs.mkdirSync(legacySource, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: legacySource });
  fs.writeFileSync(path.join(legacySource, '.env'), 'MEMDA_API_TOKEN=x\n');
  if (legacyBoxId) gitSet(legacySource, 'landing.boxId', legacyBoxId);

  // brand.js spells LEGACY.homeDirName === CURRENT.homeDirName in this tree (the export is what
  // separates `.memda` from `.memda`), so the pre-switch home needs its OWN directory: the switch reads
  // the pre-switch id from `--from`'s own data dir and the post-switch id from `<home>/<current>`'s, and
  // the two must be distinct files for a CHANGE to be expressible.
  const legacyHome = path.join(home, 'legacy-home');
  writeIdentity(path.join(legacyHome, 'data', 'instance-id.json'), selfPre);
  writeIdentity(path.join(home, CURRENT.homeDirName, 'data', 'instance-id.json'), selfPost);
  writePool(path.join(home, CURRENT.homeDirName, 'data'), members);
  return { home, checkout, legacySource, legacyHome };
}

const QUIESCED_GO = Object.freeze({
  ok: true, stale: false, switchReady: true, liveEvidence: false, receipt: { go: true, sourceChangedTotal: 0 },
});

function fakes(overrides = {}) {
  const logs = [];
  const deps = {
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
    log: (line) => logs.push(String(line)),
    nodeBin: '/opt/node/bin/node',
    migrate: async () => ({ ok: true, exitCode: 0, refusals: [] }),
    realHome: true,
    receiptCheck: () => QUIESCED_GO,
    peerProbe: async () => ({ ok: true, status: 200, code: null }),
    ...overrides,
  };
  return { deps, logs };
}

async function apply(w, overrides = {}) {
  const { deps, logs } = fakes(overrides);
  const result = await SW.runSwitch({ ...deps, home: w.home, from: w.legacyHome, checkout: w.checkout, legacySource: w.legacySource, port: 4321, receipt: '/tmp/irrelevant' });
  return { result, logs };
}

async function dry(w, overrides = {}) {
  const { deps } = fakes(overrides);
  return SW.runSwitch({ ...deps, dryRun: true, home: w.home, from: w.legacyHome, checkout: w.checkout, legacySource: w.legacySource });
}

// ---- the successor-module preflight refusal --------------------------------------------------

test('F11/T1: no target successor module refuses, and the dry run lists it', async (t) => {
  const w = world(t, { successor: null });
  const result = await dry(w);
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const refusal = result.refusals.find((line) => line.startsWith('successor_module_missing: '));
  assert.ok(refusal, JSON.stringify(result.refusals));
  assert.match(refusal, /machine-successor\.js is missing/, refusal);
  assert.match(refusal, /update the target checkout to a build that includes the successor re-key, then re-run/, refusal);
});

test('F11/T1: a module without rekeyMachineRow names the missing export', async (t) => {
  const w = world(t, { successor: 'no-rekey' });
  const result = await dry(w);
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const refusal = result.refusals.find((line) => line.startsWith('successor_module_missing: '));
  assert.ok(refusal, JSON.stringify(result.refusals));
  assert.match(refusal, /does not export rekeyMachineRow/, refusal);
});

test('F11/T1: the real module is not refused, and an advertised capability set is recorded', async (t) => {
  const real = await dry(world(t, { successor: 'real' }));
  assert.equal(real.refusals.some((line) => line.startsWith('successor_module_missing: ')), false, JSON.stringify(real.refusals));
  // The real module (packages/ctm/lib/machine-successor.js) advertises the full pool-rekey set; the
  // preflight reads it as TEXT, so this is a drift check on that module's CAPABILITIES constant.
  assert.deepEqual(real.pool.capabilities, ['own-rekey-v1', 'peer-reconcile-v1', 'receive-proof-v1'], 'the real module advertises the pool-rekey capability set');

  const caps = await dry(world(t, { successor: 'caps' }));
  assert.equal(caps.refusals.some((line) => line.startsWith('successor_module_missing: ')), false, JSON.stringify(caps.refusals));
  assert.deepEqual(caps.pool.capabilities, ['own-rekey-v1']);
});

test('F11/T1: a solo box (no pool roster) is not refused over the module', async (t) => {
  const w = world(t, { successor: null });
  fs.rmSync(path.join(w.home, CURRENT.homeDirName, 'data', 'machine-pool.json'), { force: true });
  const result = await dry(w);
  assert.equal(result.refusals.some((line) => line.startsWith('successor_module_missing: ')), false, JSON.stringify(result.refusals));
});

// ---- the identity proof ----------------------------------------------------------------------

test('F11/T2: an unchanged id records fromId/toId and needs no re-key', async (t) => {
  const w = world(t, { successor: 'real', members: [SELF_POST] });
  const { result } = await apply(w);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.pool.identity, { fromId: SELF_PRE, toId: SELF_PRE, changed: false });
  assert.equal(result.pool.rekey, undefined, 'no re-key is recorded when nothing changed');
});

test('F11/T2: a changed id WITH own-rekey-v1 is marked pending_pool_rekey (exit 0)', async (t) => {
  const w = world(t, { successor: 'caps', selfPre: SELF_PRE, selfPost: SELF_POST, members: [SELF_POST] });
  const { result } = await apply(w);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.pool.identity, { fromId: SELF_PRE, toId: SELF_POST, changed: true });
  assert.deepEqual(result.pool.rekey, { op: 'rekeyOwnIdentity', status: 'pending_pool_rekey' });
  assert.ok(result.notes.some((line) => line.includes('rekeyOwnIdentity')), JSON.stringify(result.notes));
  const verify = result.steps.find((step) => step.name === 'verify');
  assert.match(String(verify.postcondition), /pending_pool_rekey/, JSON.stringify(verify));
});

test('F11/T2: a changed id WITHOUT the capability fails loudly, naming both ids', async (t) => {
  // 'no-caps' (not the real module): the real one advertises own-rekey-v1, so only a build with the
  // required exports but NO CAPABILITIES exercises the loud-failure path.
  const w = world(t, { successor: 'no-caps', selfPre: SELF_PRE, selfPost: SELF_POST, members: [SELF_POST] });
  const { result } = await apply(w);
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const refusal = result.refusals.find((line) => line.startsWith('identity_changed_without_rekey: '));
  assert.ok(refusal, JSON.stringify(result.refusals));
  assert.match(refusal, new RegExp(SELF_PRE), refusal);
  assert.match(refusal, new RegExp(SELF_POST), refusal);
});

// ---- the post-start peer report --------------------------------------------------------------

test('F11/T3: a peer that answers ok is reported peer ok and the switch exits 0', async (t) => {
  const w = world(t, { successor: 'real', members: [PEER_OLD] });
  const { result } = await apply(w);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.pool.peers, [{ id: PEER_OLD, status: 'ok', code: null }]);
  assert.equal(result.pool.split, false);
});

test('F11/T3: a 403 / peer_sig_unknown_key peer is peer_not_rekeyed -> exit 4 with pool_split', async (t) => {
  const w = world(t, { successor: 'real', members: [PEER_OLD] });
  const { result, logs } = await apply(w, { peerProbe: async () => ({ ok: false, status: 200, code: 'peer_sig_unknown_key' }) });
  assert.equal(result.exitCode, 4, JSON.stringify(result.refusals));
  assert.deepEqual(result.pool.peers, [{ id: PEER_OLD, status: 'peer_not_rekeyed', code: 'peer_sig_unknown_key' }]);
  assert.equal(result.pool.split, true);
  const refusal = result.refusals.find((line) => line.startsWith('pool_split: '));
  assert.ok(refusal, JSON.stringify(result.refusals));
  assert.match(refusal, new RegExp(PEER_OLD), refusal);
  assert.match(refusal, /the peer must run a build that carries the successor re-key, reach this box over its pinned LAN TLS, and re-probe; or the operator applies the re-key on that peer/, refusal);
  assert.equal(logs.some((line) => line.startsWith('rollback:')), false, 'the box is healthy: no rollback line is printed');
});

test('F11/T3: an HTTP 403 and a machine_identity_mismatch are both peer_not_rekeyed', async (t) => {
  const w = world(t, { successor: 'real', members: [PEER_OLD] });
  const forbidden = await apply(w, { peerProbe: async () => ({ ok: false, status: 403, code: null }) });
  assert.equal(forbidden.result.pool.peers[0].status, 'peer_not_rekeyed');
  assert.equal(forbidden.result.exitCode, 4);

  const mismatch = await apply(world(t, { successor: 'real', members: [PEER_OLD] }), { peerProbe: async () => ({ ok: false, status: 200, code: 'machine_identity_mismatch' }) });
  assert.equal(mismatch.result.pool.peers[0].status, 'peer_not_rekeyed');
  assert.equal(mismatch.result.exitCode, 4);
});

test('F11/T3: an unreachable peer is reported, not fatal', async (t) => {
  const w = world(t, { successor: 'real', members: [PEER_OLD] });
  const { result } = await apply(w, { peerProbe: async () => ({ ok: false, status: 0, code: 'peer_unreachable' }) });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.pool.peers, [{ id: PEER_OLD, status: 'peer_unreachable', code: 'peer_unreachable' }]);
  assert.equal(result.pool.split, false);
});

test('F11/T3: a probe that throws is an unreachable peer, never a crash', async (t) => {
  const w = world(t, { successor: 'real', members: [PEER_OLD] });
  const { result } = await apply(w, { peerProbe: async () => { throw new Error('dial failed'); } });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.pool.peers[0].status, 'peer_unreachable');
});

test('F11/T3: no peers (the roster names only this box) reports an empty list', async (t) => {
  const w = world(t, { successor: 'real', members: [SELF_PRE] });
  const { result } = await apply(w);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.pool.peers, []);
});

// ---- the real case -- this box migrated last, its peers already re-keyed themselves -------------

test('F11/T4: a pool that still names the peers by old ids reports pool_split and does not roll back', async (t) => {
  const w = world(t, {
    successor: 'caps', selfPre: SELF_PRE, selfPost: SELF_POST, members: [PEER_OLD, 'ctm-hosta-8888-bbb222'],
  });
  const { result, logs } = await apply(w, {
    peerProbe: async (ctx, id) => (id === PEER_OLD
      ? { ok: false, status: 200, code: 'machine_identity_mismatch' }
      : { ok: false, status: 0, code: 'peer_unreachable' }),
  });
  assert.equal(result.exitCode, 4, JSON.stringify(result.refusals));
  assert.equal(result.pool.split, true);
  assert.deepEqual(result.pool.peers.map((peer) => peer.status).sort(), ['peer_not_rekeyed', 'peer_unreachable']);
  assert.ok(result.refusals.some((line) => line.startsWith('pool_split: ')), JSON.stringify(result.refusals));
  assert.equal(logs.some((line) => line.startsWith('rollback:')), false, 'no rollback over pool_split');
  assert.equal(gitGet(w.checkout, 'landing.boxId'), 'bx-mirror1', 'the box itself stays switched');
  assert.equal(result.pool.identity.changed, true);
  assert.equal(result.pool.rekey.status, 'pending_pool_rekey');
});

// ---- unlisted shapes of the textual reader + the failure paths (pure, no switch run) --------------

test('F11/pure: the exports parser accepts key:value, a later module.exports block and a frozen CAPABILITIES', (t) => {
  const home = tmpHome(t);
  const co = path.join(home, 'co');
  fs.mkdirSync(path.join(co, CTM_DIR, 'lib'), { recursive: true });
  const file = path.join(co, CTM_DIR, 'lib', 'machine-successor.js');
  const ctx = { checkout: co, fs };

  fs.writeFileSync(file, 'module.exports = { successorVerdict: verdict, rekeyMachineRow: rekey };\n');
  assert.equal(successorCheck(ctx).ok, true, 'key:value exports count');

  fs.writeFileSync(file, 'module.exports = { stale: 1 };\nmodule.exports = {\n  successorVerdict,\n  rekeyMachineRow,\n};\n');
  assert.equal(successorCheck(ctx).ok, true, 'the LAST exports block wins');

  fs.writeFileSync(file, "const CAPABILITIES = Object.freeze(['peer-reconcile-v1', 'own-rekey-v1']);\nfunction successorVerdict() {}\nfunction rekeyMachineRow() {}\nmodule.exports = { successorVerdict, rekeyMachineRow };\n");
  assert.deepEqual(successorCheck(ctx).capabilities, ['peer-reconcile-v1', 'own-rekey-v1']);
  assert.equal(capabilitiesOf('nothing here'), null, 'an absent CAPABILITIES reads as null');

  assert.equal(classifyPeer({ ok: true }), 'ok');
  assert.equal(classifyPeer({ ok: false, status: 401 }), 'peer_not_rekeyed');
  assert.equal(classifyPeer({ ok: false, status: 200, code: 'hub_unreachable' }), 'peer_unreachable');
  assert.equal(classifyPeer(null), 'peer_unreachable');
  assert.equal(classifyPeer(undefined), 'peer_unreachable');
});

test('F11/pure: the production probe against a dead local port is peer_unreachable, never a throw', async (t) => {
  const res = await defaultPeerProbe({ port: 65500 }, PEER_OLD);
  assert.equal(res.ok, false);
  assert.equal(res.status, 0);
  assert.equal(classifyPeer(res), 'peer_unreachable');
});

test('F11/boundary: a valid but EMPTY roster still requires the module (a pool exists)', async (t) => {
  const w = world(t, { successor: null, members: [] });
  const result = await dry(w);
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.ok(result.refusals.some((line) => line.startsWith('successor_module_missing: ')), JSON.stringify(result.refusals));
});

// ---- the added texts name no term ------------------------------------------------------------

test('F11/H-3: the added refusal texts name no box, owner or fleet term', async (t) => {
  const w = world(t, { successor: null });
  const result = await dry(w);
  for (const line of result.refusals) assert.doesNotMatch(line, /\b(owner|fleet|company|hosted)\b/i, line);
});
