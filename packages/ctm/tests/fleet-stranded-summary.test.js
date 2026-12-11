// @test-inputs: ../lib/fleet-update.js ../lib/fleet-hub.js

'use strict';

// The box's stranded SUMMARY on the
// fleet status lane, and its pass-through to the hub's Machines row.
//
//   readFleetStatus reports `stranded: { count, oldestAgeMs }` — the count off a `rev-list
//          --count` over `refs/remotes/<remote>/<target>..refs/heads/<target>`, the age off the
//          first-seen ledger lib/landing/stranded.js writes (`{ <sha>: firstSeenMs }`, read-only).
//          A missing remote-tracking ref reads `stranded: null`; a missing/torn ledger keeps the
//          count and reads `oldestAgeMs: null`. EVERY git call goes through the injected async
//          runner — this runs inside the CTM server, where a sync child process is forbidden — so
//          the file spawns nothing and the module must not either (asserted on its source below).
//   fleetRowFor carries `stranded` verbatim from the box status the last pass cached.
//
// The incident this answers: a gated, tested fix sat on ONE box's local main for hours
// while nothing on that box's card said so (`land status` showed a queue, not the divergence).
//
// No fixture `git` binary is spawned (the tier classifier reads a test file's OWN spawn calls; this
// one has none): every status read is driven by an injected `runGit` dispatch table, and the hub
// pass-through uses a hand-made minimal repository — `.git/HEAD` + `.git/refs/heads/main` + an empty
// objects dir — which is all `git rev-parse --verify refs/heads/main` needs to answer the hub's
// target read. Everything else the reconciler would shell out for is injected too, so the pass makes
// no real git call beyond that one read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fleetUpdate = require('../lib/fleet-update');
const fleetHub = require('../lib/fleet-hub');

const NOW = 1_760_000_000_000;
const HOUR = 60 * 60 * 1000;
const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const SHA_3 = '3'.repeat(40);
const SHA_4 = '4'.repeat(40);
const HEAD_SHA = 'e'.repeat(40);
const RANGE = 'refs/remotes/origin/main..refs/heads/main';

let tmpRoot = '';
let commonDir = '';

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fleet-stranded-'));
  commonDir = path.join(tmpRoot, 'common.git');
  fs.mkdirSync(commonDir, { recursive: true });
});

test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

/** A git common dir of its own, so one test's ledger can never be another's fixture. */
function freshCommonDir(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The first-seen ledger `land status` writes, as the box's own copy of it. */
function writeLedger(dir, entries) {
  const landing = path.join(dir, 'landing');
  fs.mkdirSync(landing, { recursive: true });
  const file = path.join(landing, 'stranded-seen.json');
  fs.writeFileSync(file, `${JSON.stringify(entries, null, 2)}\n`);
  return file;
}

/**
 * An injected async git. `table` maps the exact argv to a stdout string, a value, or a thrower (the
 * production runner REJECTS on a non-zero exit — `_git` reads that as its fallback). Any argv the
 * table does not name reads `''`, so a step this test did not expect is visible as a missing value
 * rather than a crash.
 */
function makeGit(table) {
  const calls = [];
  const runGit = async (args, options = {}) => {
    calls.push({ args: Array.from(args), cwd: options.cwd });
    const handler = table[args.join(' ')];
    if (handler === undefined) return '';
    return typeof handler === 'function' ? handler(args, options) : handler;
  };
  return { runGit, calls };
}

/** The status read's own steps, with the stranded ones overridable per test. */
function statusGit({ common = commonDir, ...overrides } = {}) {
  return makeGit({
    'rev-parse --is-inside-work-tree': 'true',
    'rev-parse HEAD': HEAD_SHA,
    'rev-parse --abbrev-ref HEAD': 'main',
    'status --porcelain --untracked-files=no': '',
    // No `landing.publish` block: the target/remote defaults (main/origin) are the ones measured.
    'show HEAD:.ctm.json': '',
    'rev-parse --path-format=absolute --git-common-dir': common,
    'rev-list --left-right --count refs/heads/main...refs/remotes/origin/main': '0\t0',
    [`rev-list --count ${RANGE}`]: '3',
    [`rev-list ${RANGE}`]: `${SHA_1}\n${SHA_3}\n${SHA_4}\n`,
    ...overrides,
  });
}

function readStatus(git, extra = {}) {
  return fleetUpdate.readFleetStatus({
    repoRoot: path.join(tmpRoot, 'box'),
    runGit: git.runGit,
    now: () => NOW,
    guardSnapshot: () => ({ blockingCount: 0, blockers: [] }),
    ...extra,
  });
}

test('the stranded summary is the count on the range plus the oldest first-seen stamp still in it', async () => {
  fleetUpdate._resetFleetUpdateStateForTests();
  const common = freshCommonDir('one');
  const ledgerFile = writeLedger(common, {
    [SHA_1]: NOW - 3 * HOUR,
    // Already reached origin: pruned by the next `land status`, and it must NOT age the card in the
    // window before that run — the oldest STILL-STRANDED stamp is the one this line reports.
    [SHA_2]: NOW - 50 * HOUR,
    [SHA_3]: NOW - HOUR,
    [SHA_4]: NOW - 40 * 60 * 1000,
  });
  const before = fs.readFileSync(ledgerFile, 'utf8');
  const git = statusGit({ common });

  const status = await readStatus(git);

  assert.deepEqual(status.stranded, { count: 3, oldestAgeMs: 3 * HOUR });
  // The ledger is a READ here: `firstSeen` belongs to `land status`, and a status read must never
  // re-stamp it (a rewritten file would reset the very age this field exists to show).
  assert.equal(fs.readFileSync(ledgerFile, 'utf8'), before, 'the ledger is untouched');
  // Every git call went through the injected runner — nothing here spawned anything.
  assert.ok(git.calls.length >= 5, `the read used the injected runner (${git.calls.length} calls)`);
  assert.ok(git.calls.every((call) => call.cwd === path.join(tmpRoot, 'box')),
    'every call ran in the checkout the caller named');
});

test('a missing remote-tracking ref reads stranded null (nothing to measure, never a throw)', async () => {
  fleetUpdate._resetFleetUpdateStateForTests();
  writeLedger(freshCommonDir('two'), { [SHA_1]: NOW - 3 * HOUR });
  const git = statusGit({
    // `git rev-list` on an unknown revision exits 128: the production runner REJECTS, and `_git` reads
    // that as its fallback. An unconfigured / never-synced box is exactly this shape.
    [`rev-list --count ${RANGE}`]: () => {
      throw Object.assign(new Error('fatal: bad revision'), {
        code: 128, stdout: '', stderr: `fatal: ambiguous argument '${RANGE}'\n`,
      });
    },
  });

  const status = await readStatus(git);

  assert.equal(status.stranded, null);
  // …and the rest of the box's status is unaffected: one degraded field, never the whole answer.
  assert.equal(status.channel, 'git');
  assert.equal(status.branch, 'main');
});

test('a missing ledger keeps the count and reads oldestAgeMs null', async () => {
  fleetUpdate._resetFleetUpdateStateForTests();
  const git = statusGit({ common: freshCommonDir('no-ledger') });

  const status = await readStatus(git);

  assert.deepEqual(status.stranded, { count: 3, oldestAgeMs: null });
});

test('a torn ledger is "nothing has aged", never a 500 — the count still reports', async () => {
  fleetUpdate._resetFleetUpdateStateForTests();
  const file = writeLedger(freshCommonDir('torn'), {});
  fs.writeFileSync(file, '{ not json');
  const git = statusGit({ common: path.dirname(path.dirname(file)) });

  const status = await readStatus(git);

  assert.deepEqual(status.stranded, { count: 3, oldestAgeMs: null });
});

test('nothing stranded reads count 0 with no age, and never reads the ledger', async () => {
  fleetUpdate._resetFleetUpdateStateForTests();
  writeLedger(freshCommonDir('nothing-stranded'), { [SHA_1]: NOW - 3 * HOUR });
  const git = statusGit({
    common: freshCommonDir('nothing-stranded-common'),
    [`rev-list --count ${RANGE}`]: '0',
    [`rev-list ${RANGE}`]: '',
  });

  const status = await readStatus(git);

  assert.deepEqual(status.stranded, { count: 0, oldestAgeMs: null });
  assert.equal(git.calls.some((call) => call.args[0] === 'rev-list' && call.args[1] !== '--count'), false,
    'no set is walked when the count is zero');
});

test('the range names the remote/target the checkout\'s own .ctm.json policy declares', async () => {
  fleetUpdate._resetFleetUpdateStateForTests();
  const range = 'refs/remotes/upstream/main..refs/heads/main';
  writeLedger(freshCommonDir('policy'), { [SHA_1]: NOW - 2 * HOUR });
  const git = statusGit({
    common: path.join(tmpRoot, 'policy'),
    'show HEAD:.ctm.json': JSON.stringify({ landing: { target: 'main', publish: { remote: 'upstream', branch: 'main' } } }),
    [`rev-list --count ${range}`]: '1',
    [`rev-list ${range}`]: `${SHA_1}\n`,
  });

  const status = await readStatus(git);

  assert.deepEqual(status.stranded, { count: 1, oldestAgeMs: 2 * HOUR });
  assert.ok(git.calls.some((call) => call.args.join(' ') === `rev-list --count ${range}`),
    'the count is measured against the configured remote, not a hardcoded origin');
});

test('the module spawns nothing — every git call is the injected runner, and no sync API exists', () => {
  // The main-thread lint forbids a sync child process inside the CTM server, and this module runs on
  // the GET /api/fleet/status path. Read the source the way the machines view-model test reads its own
  // (a source assertion, because a caller cannot inject its way out of a baked-in `execFileSync`).
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'fleet-update.js'), 'utf8');
  for (const forbidden of ['execFileSync', 'execSync', 'spawnSync', 'execSync']) {
    assert.equal(source.includes(forbidden), false, `fleet-update.js must not call ${forbidden}`);
  }
});

// ── The hub's Machines row ───────────────────────────────────────────────────────────────

const HUB_ID = 'hub-1';
const BOX_ID = 'box-a';

/** Mock physical machine, as the row carries it. */
function machineRow(instanceId) {
  return { instanceId, url: `http://${instanceId}.test`, enabled: true, health: 'reachable' };
}

/**
 * A minimal repository: `.git/HEAD` + `.git/refs/heads/main` + an empty objects dir is everything
 * `git rev-parse --verify refs/heads/main` needs to resolve the hub's target (the ONE real git call
 * this pass makes — the reconciler's own runner is injected below, and nothing here spawns).
 */
function makeFakeHubRepo(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(dir, '.git', 'config'),
    '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n');
  fs.writeFileSync(path.join(dir, '.git', 'refs', 'heads', 'main'), `${SHA_1}\n`);
  return dir;
}

test('fleetRowFor carries the box\'s stranded summary through from the cached status', async () => {
  fleetHub._resetFleetHubStateForTests();
  fleetUpdate._resetFleetUpdateStateForTests();
  const stranded = { count: 3, oldestAgeMs: 3 * HOUR };
  const dataDir = path.join(tmpRoot, 'hub-data');
  const repoRoot = makeFakeHubRepo('hub-repo');
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ method: String(options.method || 'GET').toUpperCase(), url: String(url) });
    assert.equal(String(options.method || 'GET').toUpperCase(), 'GET', 'nothing is POSTed to a self-syncing box');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        channel: 'git',
        branch: 'main',
        head: SHA_2,
        runningSha: SHA_2,
        clean: true,
        guard: { blockingCount: 0 },
        state: 'idle',
        // The self-syncing box (its tree carries `landing.publish`): never bundled to, and the
        // simplest status that still reaches the row. Its `stranded` block is what we assert on.
        originSync: { configured: true, follow: true, ahead: 0, behind: 0, fetchedAt: null, lastSync: null },
        stranded,
      }),
    };
  };
  const result = await fleetHub.reconcileFleetOnce({
    db: null,
    fetchImpl,
    peerHeadersFor: () => ({ authorization: 'Bearer test-peer' }),
    repoRoot,
    dataDir,
    env: {},
    now: () => NOW,
    runGit: async () => ({ code: 0, stdout: '', stderr: '' }),
    selfInstanceId: HUB_ID,
    responsibilities: () => ({
      'memory-home': null,
      'fleet-updates': { name: 'fleet-updates', assigneeInstanceId: HUB_ID, revision: 1, updatedAt: 0 },
    }),
    listMachines: () => ({ machines: [machineRow(BOX_ID)] }),
  });

  assert.equal(result.decisions.get(BOX_ID).reason, 'origin_sync');
  assert.equal(result.send, null);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);

  const row = fleetHub.fleetRowFor(BOX_ID);
  assert.deepEqual(row.stranded, stranded, 'the summary reaches the Machines row verbatim');
  assert.equal(row.stranded.count, 3);
  assert.equal(row.stranded.oldestAgeMs, 3 * HOUR);
});

test('a box that never reported a summary reads stranded null, never a fabricated zero', async () => {
  fleetHub._resetFleetHubStateForTests();
  fleetUpdate._resetFleetUpdateStateForTests();
  const dataDir = path.join(tmpRoot, 'hub-data-legacy');
  const repoRoot = makeFakeHubRepo('hub-repo-legacy');
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      channel: 'git',
      branch: 'main',
      head: SHA_2,
      runningSha: SHA_2,
      clean: true,
      guard: { blockingCount: 0 },
      state: 'idle',
      originSync: { configured: true, follow: true, ahead: 0, behind: 0, fetchedAt: null, lastSync: null },
    }),
  });
  await fleetHub.reconcileFleetOnce({
    db: null,
    fetchImpl,
    peerHeadersFor: () => ({}),
    repoRoot,
    dataDir,
    env: {},
    now: () => NOW,
    runGit: async () => ({ code: 0, stdout: '', stderr: '' }),
    selfInstanceId: HUB_ID,
    responsibilities: () => ({
      'memory-home': null,
      'fleet-updates': { name: 'fleet-updates', assigneeInstanceId: HUB_ID, revision: 1, updatedAt: 0 },
    }),
    listMachines: () => ({ machines: [machineRow(BOX_ID)] }),
  });

  // A box that answered before this field existed (or did not answer at all).
  assert.equal(fleetHub.fleetRowFor(BOX_ID).stranded, null);
  assert.equal(fleetHub.fleetRowFor('box-never-seen'), null);
});
