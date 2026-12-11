'use strict';
// A META test that pins where the
// landing code is allowed to spawn `git push`, and what arguments it may carry.
//
// That is the whole point: exactly ONE new push site, and it is a plain fast-forward push
// guarded by the CAS rules in lib/landing/sync.js. Everything else keeps its hands off the remote.
//
// The allow-list is intentionally explicit, and every entry carries the reason it is allowed to exist.
// A new site (or a force/skip flag on an allowed one) fails this test rather than silently shipping.
// A stale entry fails too, so this file cannot decay into a rubber stamp.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fleetUpdate = require('../lib/fleet-update');
const { binDirName } = require('@memda/shared/repo-root');
// Every scheduler call below that is not about the hub opt-out stubs it ON: the checkout is the real
// one, and the hub sets `ctm.fleetSelfRestart false` in it.
const ALLOW_SELF_RESTART = async () => true;

const CTM_ROOT = path.join(__dirname, '..');            // the CTM project directory
// The OSS export moves the project to `packages/ctm/`, so the repository root — the dir that
// holds `packages/` and `tools/`, and the base the ALLOWED paths below are spelled against — is two
// levels up, not one: `path.join(CTM_ROOT, '..')` is `packages/` and makes every scanned rel path
// `ctm/lib/...`, which no allow-list entry can ever match.
const REPO_ROOT = path.join(CTM_ROOT, '../..');            // repository root
// The repo's own entry-script directory, by PROBE ('bin' here, 'tools' in the OSS export — the export
// RENAMES it). Never a hand-spelled literal: lib/fleet-update.js spawns the helper through
// shared/repo-root.binScript(), so this file's scan root and its spawn expectation have to resolve the
// same directory the product code does, in whichever tree the test runs.
const REPO_BIN_DIR = binDirName(__dirname);
// This project's own directory, AS THE REPO ROOT SPELLS IT, and the landing lib paths the assertions
// below name — resolved from `__dirname` rather than written down: the OSS export moves
// `packages/ctm/` to `packages/ctm/`, so a literal path here goes red in the destination
// (layout-literal-lint, rule 1).
const CTM_DIR = path.relative(REPO_ROOT, CTM_ROOT);
const libPath = (...segments) => path.join(CTM_DIR, 'lib', 'landing', ...segments);
const SYNC_JS = libPath('sync.js');
const SYNC_CLI_JS = libPath('sync-cli.js');
const PUBLICATION_PUSH_JS = libPath('publication-push.js');
const DRIFT_BRAKE_JS = libPath('drift-brake.js');

// A `['push', ...]` array literal passed straight to a git spawner. Deliberately textual: this test's
// job is to notice a new spawn site, and a textual scan cannot be defeated by a helper wrapper. The
// spawner name must be the CALL (with the argv as its argument), so prose that merely contains the
// word "push" — a prompt template's `keywords: ['push', ...]` — is not mistaken for a spawn site.
const PUSH_ARGV = /\[\s*['"]push['"]/;
const GIT_SPAWNER_ARG = /\b(runGitRaw|runGit|execFile|execFileSync|spawn|spawnSync|git)\s*\([^()]*\[\s*['"]push['"]/;
// Nothing in the landing path may force, skip hooks, or rebase — on any argv, anywhere.
const FORBIDDEN = ['--force', '--force-with-lease', '--force-if-includes', '--no-verify', '--no-gpg-sign'];

// file (repo-relative) -> why that one is allowed
const ALLOWED = new Map([
  ['packages/ctm/lib/landing/sync.js',
    'THE one publish site: a plain, non-forced fast-forward push of the landed sha.'],
  ['packages/ctm/lib/landing/sync-cli.js',
    '`land doctor` push-auth probe: `git push --dry-run --porcelain`, which never transfers a ref. Moved verbatim out of bin/land.js with the rest of the sync/doctor CLI half (file-size ceiling); the invariant is unchanged.'],
  ['packages/ctm/git-utils.js',
    'pre-existing feature-branch push in pushAndCreatePR; not part of the landing path.'],
]);

function walk(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    /* expected: an optional scan root that does not exist in this checkout */
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// Print sites: the landing code (the CLI + lib/) plus the project-root scripts, where the landing
// helpers live. Tests and docs are excluded — they may legitimately *mention* a push (this file does).
function scanFiles() {
  const files = [];
  walk(path.join(CTM_ROOT, 'bin'), files);
  walk(path.join(CTM_ROOT, 'lib'), files);
  walk(path.join(CTM_ROOT, 'public'), files);
  walk(path.join(REPO_ROOT, REPO_BIN_DIR), files);
  for (const entry of fs.readdirSync(CTM_ROOT, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.js')) files.push(path.join(CTM_ROOT, entry.name));
  }
  return files;
}

function pushSites() {
  const sites = [];
  for (const file of scanFiles()) {
    const rel = path.relative(REPO_ROOT, file);
    if (rel.includes('node_modules')) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!PUSH_ARGV.test(line)) continue;
      // The call may open on the previous line (`runGit(\n  ['push', …]`), so test the pair.
      if (!GIT_SPAWNER_ARG.test(`${index > 0 ? `${lines[index - 1]}\n` : ''}${line}`)) continue;
      // The call, not just its first line: a continuation line is exactly where a flag would hide.
      sites.push({ file: rel, line: index + 1, text: line.trim(), call: lines.slice(Math.max(0, index - 1), index + 8).join('\n') });
    }
  }
  return sites;
}

describe('push spawn sites', () => {
  test('only the three known sites spawn `git push`', () => {
    const sites = pushSites();
    assert.ok(sites.length > 0, 'the scan must find the push sites it knows about — a zero-result scan is a broken test, not a pass');
    const unexpected = sites.filter((site) => !ALLOWED.has(site.file));
    assert.deepStrictEqual(
      unexpected.map((site) => `${site.file}:${site.line}: ${site.text}`),
      [],
      'a new `git push` spawn site appeared outside lib/landing/sync.js — exactly one is allowed',
    );
    const seen = new Set(sites.map((site) => site.file));
    for (const file of ALLOWED.keys()) {
      assert.ok(seen.has(file), `the allow-listed push site ${file} is gone — update the allow-list instead of leaving a stale entry`);
    }
  });

  test('no push carries a force / hook-skipping flag', () => {
    for (const site of pushSites()) {
      for (const flag of FORBIDDEN) {
        assert.ok(
          !site.call.includes(flag),
          `${site.file}:${site.line} passes ${flag}; the rule forbids it outright`,
        );
      }
    }
  });

  test('the doctor push-auth probe is a --dry-run, never a real push', () => {
    const source = fs.readFileSync(path.join(CTM_ROOT, 'lib', 'landing', 'sync-cli.js'), 'utf8');
    const lines = source.split('\n').filter((line) => PUSH_ARGV.test(line) && GIT_SPAWNER_ARG.test(line));
    assert.strictEqual(lines.length, 1, `expected exactly one push argv in lib/landing/sync-cli.js, found ${lines.length}`);
    assert.match(lines[0], /--dry-run/, 'the only push in lib/landing/sync-cli.js must be the doctor --dry-run probe');
  });

  test('the one publish site goes through the no-prompt env and the CAS-checked state machine', () => {
    const source = fs.readFileSync(path.join(CTM_ROOT, 'lib', 'landing', 'sync.js'), 'utf8');
    assert.match(source, /GIT_TERMINAL_PROMPT: '0'/);
    assert.match(source, /GCM_INTERACTIVE: 'never'/);
    assert.match(source, /GIT_SSH_COMMAND: 'ssh -o BatchMode=yes'/);
    // A rejected push is a CAS miss that re-trains, bounded by publish.maxRetrains.
    assert.match(source, /retrains > maxRetrains/);
    // The restart hook is no longer a no-op — it routes to the fleet launcher, which owns
    // every refusal guard (see the guard tests below). Nothing else here pushes, so this file's
    // allow-list is unchanged by the hook.
    // `urgent` (`land sync --restart-now`) is threaded the same way `noRestart` is — it reaches
    // the launcher, which passes it to the helper as `--now` (see the launch-shape test below).
    assert.match(source, /function scheduleRestartAfterMove\(\{ from, to, syncedRepoRoot = null, noRestart = false, urgent = false \}\)/);
    assert.match(source, /fleetUpdate\.scheduleLocalApply\(\{ to, syncedRepoRoot, urgent, env: liveEnv\(\) \}\)/);
  });
});

// The restart schedule after `land sync` moved this box's own main. Four guards, and the
// probe/spawner injected so every one of them is testable without a server or a process — the whole
// point of the guards is that a scratch repository can NEVER restart a real CTM.
describe('restart guards (injected probe + spawner)', () => {
  const SHA = 'a'.repeat(40);
  const CHECKOUT = path.resolve(CTM_ROOT, '../..');
  const FOREIGN = path.join(os.tmpdir(), 'landing-sync-foreign-repo');
  const tmpDirs = [];
  // The MAIN worktree of the repository that ships lib/fleet-update.js — the only one a restart may
  // ever be scheduled for. This test may itself run from a linked worktree, so resolve it the way
  // guard (c) does. A `git archive` extract — the OSS export gate — has no `.git` at all, so the
  // resolution is null there and the guards below run against a SIMULATED main worktree instead: a
  // tmp dir whose `.git` is a DIRECTORY, which is exactly what lib/fleet-update.js:612-622 calls one.
  // Refusing to run the file at all was the bug — the refusal is about WRITING to or pushing from a
  // checkout, and nothing here writes: the probe, the spawner and the exec are all injected, so a
  // scratch repository still cannot restart a real CTM.
  let MAIN_WORKTREE = null;

  function simulatedMainWorktree() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-main-worktree-'));
    tmpDirs.push(dir);
    fs.mkdirSync(path.join(dir, '.git'));
    return dir;
  }

  before(async () => {
    MAIN_WORKTREE = await fleetUpdate.mainWorktreeOf(CHECKOUT) || simulatedMainWorktree();
  });

  test('mainWorktreeOf: a linked worktree and its main checkout resolve to the same main worktree', async () => {
    const fromCheckout = await fleetUpdate.mainWorktreeOf(CHECKOUT);
    // A main checkout resolves to itself; a `git archive` extract has no checkout to resolve, so
    // both sides are null — the same equality, asserted the same way.
    assert.strictEqual(await fleetUpdate.mainWorktreeOf(fromCheckout || CHECKOUT), fromCheckout);
    assert.strictEqual(await fleetUpdate.mainWorktreeOf(MAIN_WORKTREE), fs.realpathSync(MAIN_WORKTREE));
    assert.strictEqual(await fleetUpdate.mainWorktreeOf(path.join(os.tmpdir(), 'no-such-repo-here')), null);
  });

  function tmpDataDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-local-'));
    tmpDirs.push(dir);
    return dir;
  }

  after(() => {
    for (const dir of tmpDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        /* expected: best-effort cleanup of a scratch dir under os.tmpdir() */
      }
    }
  });

  function recorder() {
    const calls = { probe: [], spawn: [] };
    return {
      calls,
      probe: (port) => { calls.probe.push(port); return { ok: false, body: '' }; },
      spawner: (to) => { calls.spawn.push(to); },
    };
  }

  test('guard (a): CTM_DATA_DIR/CTM_PORT unset ⇒ no_env, and nothing is probed or spawned', async () => {
    const spy = recorder();
    const result = await fleetUpdate.scheduleLocalApply({
      readSelfRestart: ALLOW_SELF_RESTART,
      to: SHA, repoRoot: MAIN_WORKTREE, syncedRepoRoot: MAIN_WORKTREE, env: {}, probe: spy.probe, spawner: spy.spawner,
    });
    assert.deepStrictEqual(result, { spawned: false, reason: 'no_env' });
    assert.deepStrictEqual(spy.calls, { probe: [], spawn: [] });
  });

  test('guard (b): a dev- instance never restarts itself', async () => {
    const spy = recorder();
    const result = await fleetUpdate.scheduleLocalApply({
      readSelfRestart: ALLOW_SELF_RESTART,
      to: SHA,
      repoRoot: MAIN_WORKTREE,
      syncedRepoRoot: MAIN_WORKTREE,
      env: { CTM_DATA_DIR: '/tmp/ctm-data', CTM_PORT: '39999', CTM_INSTANCE_TAG: 'dev-abc123' },
      probe: spy.probe,
      spawner: spy.spawner,
    });
    assert.deepStrictEqual(result, { spawned: false, reason: 'dev_instance' });
    assert.deepStrictEqual(spy.calls, { probe: [], spawn: [] });
  });

  test('guard (c): the safety rule — a repo that is not the one that ships fleet-update.js is foreign_repo', async () => {
    for (const syncedRepoRoot of [FOREIGN, null, undefined]) {
      const spy = recorder();
      const result = await fleetUpdate.scheduleLocalApply({
      readSelfRestart: ALLOW_SELF_RESTART,
        to: SHA,
        syncedRepoRoot,
        env: { CTM_DATA_DIR: '/tmp/ctm-data', CTM_PORT: '39999' },
        probe: spy.probe,
        spawner: spy.spawner,
      });
      assert.deepStrictEqual(result, { spawned: false, reason: 'foreign_repo' }, `for ${String(syncedRepoRoot)}`);
      assert.deepStrictEqual(spy.calls, { probe: [], spawn: [] }, 'a foreign repo is refused before anything is probed');
    }
    // …and the path is compared as a REAL path, so a symlinked spelling of this very repo passes.
    const spy = recorder();
    const result = await fleetUpdate.scheduleLocalApply({
      readSelfRestart: ALLOW_SELF_RESTART,
      to: SHA,
      repoRoot: MAIN_WORKTREE,
      syncedRepoRoot: fs.realpathSync(MAIN_WORKTREE),
      env: { CTM_DATA_DIR: '/tmp/ctm-data', CTM_PORT: '39999' },
      probe: () => ({ ok: false, body: '' }),
      spawner: spy.spawner,
    });
    assert.strictEqual(result.spawned, true);
    assert.deepStrictEqual(spy.calls.spawn, [SHA]);
  });

  test('guard (d): a /readyz already reporting this sha is already_current — and an unreadable readyz spawns', async () => {
    const current = recorder();
    const done = await fleetUpdate.scheduleLocalApply({
      readSelfRestart: ALLOW_SELF_RESTART,
      to: SHA,
      repoRoot: MAIN_WORKTREE,
      syncedRepoRoot: MAIN_WORKTREE,
      env: { CTM_DATA_DIR: '/tmp/ctm-data', CTM_PORT: '39999' },
      probe: () => ({ ok: true, body: JSON.stringify({ ok: true, build: { sha: SHA } }) }),
      spawner: current.spawner,
    });
    assert.deepStrictEqual(done, { spawned: false, reason: 'already_current' });
    assert.deepStrictEqual(current.calls.spawn, []);

    // A 12-char `build.sha` prefix is the same build.
    const shortest = await fleetUpdate.scheduleLocalApply({
      readSelfRestart: ALLOW_SELF_RESTART,
      to: SHA,
      repoRoot: MAIN_WORKTREE,
      syncedRepoRoot: MAIN_WORKTREE,
      env: { CTM_DATA_DIR: '/tmp/ctm-data', CTM_PORT: '39999' },
      probe: () => ({ ok: true, body: JSON.stringify({ build: { sha: SHA.slice(0, 12) } }) }),
      spawner: current.spawner,
    });
    assert.strictEqual(shortest.reason, 'already_current');

    // Unreadable in every way we can think of ⇒ spawn (the helper is the authority on a box that is
    // mid-restart, and refusing here would strand it).
    for (const probe of [
      () => ({ ok: false, body: '' }),
      () => ({ ok: true, body: 'not json' }),
      () => ({ ok: true, body: JSON.stringify({ build: {} }) }),
      () => { throw new Error('ECONNREFUSED'); },
    ]) {
      const spy = recorder();
      const result = await fleetUpdate.scheduleLocalApply({
      readSelfRestart: ALLOW_SELF_RESTART,
        to: SHA,
        repoRoot: MAIN_WORKTREE,
        syncedRepoRoot: MAIN_WORKTREE,
        env: { CTM_DATA_DIR: '/tmp/ctm-data', CTM_PORT: '39999' },
        probe,
        spawner: spy.spawner,
      });
      assert.deepStrictEqual(result, { spawned: true, reason: 'spawned' });
      assert.deepStrictEqual(spy.calls.spawn, [SHA]);
    }
  });

  test('guard (e): a clone whose git config says ctm.fleetSelfRestart=false (the hub) never spawns', async () => {
    const spy = recorder();
    const result = await fleetUpdate.scheduleLocalApply({
      to: SHA,
      repoRoot: MAIN_WORKTREE,
      syncedRepoRoot: MAIN_WORKTREE,
      env: { CTM_DATA_DIR: '/tmp/ctm-data', CTM_PORT: '39999' },
      probe: spy.probe,
      spawner: spy.spawner,
      readSelfRestart: async () => false,
    });
    assert.deepStrictEqual(result, { spawned: false, reason: 'self_restart_off' });
    assert.deepStrictEqual(spy.calls, { probe: [], spawn: [] }, 'refused before readyz is probed');
  });

  test('selfRestartAllowed: unset/true/junk allow, a git-false value refuses; it asks git for a bool', async () => {
    const seen = [];
    const fake = (reply) => async (args, opts) => { seen.push({ args, cwd: opts && opts.cwd }); return reply; };
    // `git config --type=bool --get` prints the CANONICAL bool, so 'no'/'0'/'off' all arrive as 'false'.
    assert.strictEqual(await fleetUpdate.selfRestartAllowed('/repo', { runGit: fake({ code: 1, stdout: '' }) }), true, 'unset');
    assert.strictEqual(await fleetUpdate.selfRestartAllowed('/repo', { runGit: fake({ code: 0, stdout: 'true\n' }) }), true);
    assert.strictEqual(await fleetUpdate.selfRestartAllowed('/repo', { runGit: fake({ code: 0, stdout: 'false\n' }) }), false);
    assert.strictEqual(await fleetUpdate.selfRestartAllowed('/repo', { runGit: fake({ code: 128, stdout: '' }) }), true, 'a value git cannot read as a bool keeps the default');
    assert.deepStrictEqual(seen[0], { args: ['config', '--type=bool', '--get', 'ctm.fleetSelfRestart'], cwd: '/repo' });
  });

  test('a spawn that throws is reported, never rethrown, and every reason is in the frozen set', async () => {
    const result = await fleetUpdate.scheduleLocalApply({
      readSelfRestart: ALLOW_SELF_RESTART,
      to: SHA,
      repoRoot: MAIN_WORKTREE,
      syncedRepoRoot: MAIN_WORKTREE,
      env: { CTM_DATA_DIR: '/tmp/ctm-data', CTM_PORT: '39999' },
      probe: () => ({ ok: false, body: '' }),
      spawner: () => { throw new Error('EPERM'); },
    });
    assert.strictEqual(result.spawned, false);
    assert.match(result.reason, /^spawn_failed: EPERM$/);
    for (const reason of ['no_move', 'no_env', 'dev_instance', 'foreign_repo', 'already_current', 'self_restart_off', 'spawned', 'spawn_failed']) {
      assert.ok(fleetUpdate.FLEET_LOCAL_RESTART_REASONS.includes(reason), `${reason} must be a documented reason`);
    }
  });

  test('the local variant carries --local BEFORE the sha in both launch shapes; the bundle shape does not', async () => {
    const dataDir = tmpDataDir();
    // …in THIS tree's bin directory (probe above): the product spawns
    // `binScript('fleet-apply.js', __dirname, { root: repoRoot })`, which in the OSS export is
    // `<root>/tools/fleet-apply.js`, not `<root>/bin/fleet-apply.js`.
    const script = path.join(MAIN_WORKTREE, REPO_BIN_DIR, 'fleet-apply.js');
    const spawned = [];
    const spawnImpl = (cmd, argv) => { spawned.push([cmd, argv]); return { unref() { /* detached */ } }; };

    await fleetUpdate._spawnFleetApplyDetached(SHA, {
      repoRoot: MAIN_WORKTREE, dataDir, port: '39999', platform: 'darwin', env: {}, spawnImpl,
    });
    assert.deepStrictEqual(spawned[0], [process.execPath, [script, SHA]], 'the bundle shape is unchanged');
    spawned.length = 0;
    await fleetUpdate._spawnFleetApplyDetached(SHA, {
      repoRoot: MAIN_WORKTREE, dataDir, port: '39999', platform: 'darwin', env: {}, spawnImpl, local: true,
    });
    assert.deepStrictEqual(spawned[0], [process.execPath, [script, '--local', SHA]]);
    spawned.length = 0;
    // `--restart-now` (`urgent`) rides in the same slot — after `--local`, still before the sha.
    await fleetUpdate._spawnFleetApplyDetached(SHA, {
      repoRoot: MAIN_WORKTREE, dataDir, port: '39999', platform: 'darwin', env: {}, spawnImpl, local: true, now: true,
    });
    assert.deepStrictEqual(spawned[0], [process.execPath, [script, '--local', '--now', SHA]]);

    const execCalls = [];
    const execFileImpl = (cmd, argv, opts, cb) => { execCalls.push([cmd, argv]); cb(null); };
    const serviceEnv = { INVOCATION_ID: 'unit-1' };
    await fleetUpdate._spawnFleetApplyDetached(SHA, {
      repoRoot: MAIN_WORKTREE, dataDir, port: '39999', platform: 'linux', env: serviceEnv, execFileImpl, spawnImpl,
    });
    assert.strictEqual(execCalls[0][0], 'systemd-run');
    assert.deepStrictEqual(execCalls[0][1].slice(-1), [SHA], 'the bundle shape ends in the sha');
    assert.strictEqual(execCalls[0][1].includes('--local'), false);
    execCalls.length = 0;
    await fleetUpdate._spawnFleetApplyDetached(SHA, {
      repoRoot: MAIN_WORKTREE, dataDir, port: '39999', platform: 'linux', env: serviceEnv, execFileImpl, spawnImpl, local: true,
    });
    assert.deepStrictEqual(execCalls[0][1].slice(-2), ['--local', SHA], '--local goes immediately before the sha');
    execCalls.length = 0;
    await fleetUpdate._spawnFleetApplyDetached(SHA, {
      repoRoot: MAIN_WORKTREE, dataDir, port: '39999', platform: 'linux', env: serviceEnv, execFileImpl, spawnImpl, local: true, now: true,
    });
    assert.deepStrictEqual(execCalls[0][1].slice(-3), ['--local', '--now', SHA], 'the urgent unit gets the same argv tail');
  });

  // The refusal the file used to open with ("the checkout running this test resolves to a main
  // worktree") is only a hazard for a path that WRITES to or pushes from a checkout. The read-only
  // guard census must run with that condition simulated true instead of refusing the whole file: a
  // tmp dir whose `.git` is a directory IS a main worktree as far as mainWorktreeOf is concerned, and
  // every dependency here is injected — nothing is probed, spawned or written.
  test('the read-only guards run with the main-worktree condition simulated true, and write nothing', async () => {
    const simulated = simulatedMainWorktree();
    const spy = recorder();
    const result = await fleetUpdate.scheduleLocalApply({
      readSelfRestart: ALLOW_SELF_RESTART,
      to: SHA,
      repoRoot: simulated,
      syncedRepoRoot: simulated,
      env: { CTM_DATA_DIR: '/tmp/ctm-data', CTM_PORT: '39999' },
      probe: spy.probe,
      spawner: spy.spawner,
    });
    assert.deepStrictEqual(result, { spawned: true, reason: 'spawned' });
    assert.deepStrictEqual(spy.calls.spawn, [SHA], 'the injected spawner is the only thing that was called');
    assert.deepStrictEqual(fs.readdirSync(simulated), ['.git'], 'the simulated checkout is never written to');
  });
});

// --- lib/landing/publication-hooks.js + lib/landing/integration-hook-policy.js — the v2 hook seam ---
//
// The v2
// reference-transaction wrapper is what makes a transaction seen at all: it names its OWN version
// (`hookVersion: 2`) while the protected set stays the CONTROL's (target branch + integration ref +
// validated ref), so a caller can never point the fence at another ref or narrow it with an option.
//
// Every read is injected here (control, writer lease, journal intent, proof-verified runtime pin,
// admission, certificate verdict): the REAL handlers run, but nothing spawns git, opens a socket,
// touches a filesystem or waits on a clock. Installation/enrollment of the wrapper itself, and the
// certificate content validator, are deliberately NOT part of this increment — the seam
// refuses (`certificate_verifier_unavailable`) until a real verifier is supplied.

const V2_TOKEN = 'b'.repeat(64);
const V2_H1 = 'a'.repeat(40);           // intent old oid / promotion.from
const V2_H2 = 'c'.repeat(40);           // intent new oid / promotion.from for the validated move
const V2_H3 = 'd'.repeat(40);           // promotion.sha
const V2_DIGEST = 'e'.repeat(64);
const V2_PROMO_TOKEN = 'f'.repeat(64);
const V2_ENGINE = 'tree-1:cli-1';
const V2_INTENT_ID = 'intent-1';
const V2_MAIN = 'refs/heads/main';
const V2_VALIDATED = 'refs/heads/validated/main';
const V2_INTEGRATION_REF = 'refs/heads/landing/integration';
const v2RefLine = (oldOid, newOid, ref) => `${oldOid} ${newOid} ${ref}`;

const v2IntegrationRecord = (o = {}) => ({ mode: 'optimistic-main', ref: V2_MAIN, validatedRef: V2_VALIDATED,
  generation: 1, intentId: null, expectedFrom: null, expectedTo: null, ...o });
const v2Control = (o = {}) => ({ contract: 1, controlVersion: 2, revision: 1, installationId: 'box-a',
  publisherId: 'box-a', target: 'main', remote: 'origin', remoteUrl: '/tmp/origin.git', remoteBranch: 'main',
  activeEpochId: null, publication: 'open', owner: null, reason: null, promotion: null,
  integration: v2IntegrationRecord(), ...o });
const v2Promotion = (o = {}) => ({ epochId: 'e1', generation: 1, from: V2_H1, sha: V2_H3,
  certificateDigest: V2_DIGEST, token: V2_PROMO_TOKEN, ...o });
const v2HeldControl = (o = {}) => v2Control({ publication: 'held', activeEpochId: 'e1', owner: 'local',
  reason: 'eventual', promotion: null, ...o });
const v2IntentControl = (o = {}) => v2HeldControl({ integration: v2IntegrationRecord({ intentId: V2_INTENT_ID,
  expectedFrom: V2_H1, expectedTo: V2_H2 }), ...o });
// integration-ref mode: main/validated move only with the exact certified promotion, and the local
// integration ref is a separate protected ref.
const v2CertifiedControl = (o = {}) => v2HeldControl({ promotion: v2Promotion(),
  integration: v2IntegrationRecord({ mode: 'integration-ref', ref: V2_INTEGRATION_REF }), ...o });

const v2IntegrationEnv = (o = {}) => ({ LAND_TOKEN: V2_TOKEN,
  LAND_INTEGRATION_AUTH: JSON.stringify({ intentId: V2_INTENT_ID, generation: 1 }), ...o });
const v2PublicationAuth = (o = {}) => ({ epochId: 'e1', generation: 1, certificateDigest: V2_DIGEST,
  promotionToken: V2_PROMO_TOKEN, ...o });
// A protected ref move — certified or not — is still a local ref write, so it owes the same live
// writer proof; the certificate is an ADDITIONAL verdict, never a substitute for the lease.
const v2CertifiedEnv = (o = {}) => ({ LAND_TOKEN: V2_TOKEN,
  LAND_PUBLICATION_AUTH: JSON.stringify(v2PublicationAuth()), ...o });

function v2JournalIntent(intentId, event) {
  return { contract: 1, sequence: 1, previousDigest: null, digest: 'a'.repeat(64), kind: 'intent', intentId,
    event: { installationId: 'box-a', engineRevision: V2_ENGINE, generation: 1, revision: 1, ref: V2_MAIN,
      oldOid: V2_H1, newOid: V2_H2, jobPins: [], debtBatchIds: [], ...event } };
}
function v2JournalRead(o = {}) {
  const { intentId = V2_INTENT_ID, ...event } = o.event || {};
  return { intent: v2JournalIntent(intentId, event), outcomes: o.outcomes || [], latestOutcome: o.latestOutcome || null };
}
const v2Outcome = (status, actualOid) => ({ contract: 1, sequence: 2, previousDigest: 'a'.repeat(64),
  digest: 'b'.repeat(64), kind: 'outcome', intentId: V2_INTENT_ID, event: { status, actualOid } });

function v2Deps(o = {}) {
  return {
    readControl: () => o.control,
    readLease: () => (o.lease === undefined ? { token: V2_TOKEN, pid: 991 } : o.lease),
    kill: () => {},
    readIntent: () => (o.journal === undefined ? v2JournalRead() : o.journal),
    resolveRuntimePin: () => (o.pin === undefined ? { pin: { engineRevision: V2_ENGINE } } : o.pin),
    verifyCertificate: () => true,
    admitPublish: () => ({ admissionId: 'adm-v2' }),
    joinPublish: () => ({ admissionId: 'adm-v2-join' }),
    ...(o.deps || {}),
  };
}

const v2RefArgs = (o = {}) => ({ phase: 'prepared', hookVersion: 2, input: v2RefLine(V2_H1, V2_H2, V2_MAIN),
  targetRef: V2_MAIN, env: v2IntegrationEnv(), resolveOid: () => V2_H1, ...o });
const v2Code = (code) => (error) => !!error && error.code === code;

test.describe('publication hooks v2 — integration auth parsing (pure)', () => {
  test('accepts exactly {intentId, generation} and types every missing or malformed refusal', () => {
    const { parseIntegrationAuth, INTEGRATION_AUTH_INVALID, INTEGRATION_INTENT_REQUIRED } =
      require('../lib/landing/integration-hook-policy');
    assert.deepStrictEqual(parseIntegrationAuth(JSON.stringify({ intentId: V2_INTENT_ID, generation: 3 })),
      { intentId: V2_INTENT_ID, generation: 3 });
    assert.throws(() => parseIntegrationAuth(undefined), v2Code(INTEGRATION_INTENT_REQUIRED), 'missing');
    for (const raw of [null, '', '{not json', '[]', '"intent"', '3',
      JSON.stringify({ intentId: V2_INTENT_ID }),
      JSON.stringify({ intentId: V2_INTENT_ID, generation: 1, extra: 'x' }),
      JSON.stringify({ intentId: '', generation: 1 }),
      JSON.stringify({ intentId: 'a/b', generation: 1 }),
      JSON.stringify({ intentId: 'a\\b', generation: 1 }),
      JSON.stringify({ intentId: 'a..b', generation: 1 }),
      JSON.stringify({ intentId: 'a\tb', generation: 1 }),
      JSON.stringify({ intentId: `a\u0000b`, generation: 1 }),
      JSON.stringify({ intentId: 'x'.repeat(201), generation: 1 }),
      JSON.stringify({ intentId: V2_INTENT_ID, generation: 0 }),
      JSON.stringify({ intentId: V2_INTENT_ID, generation: -1 }),
      JSON.stringify({ intentId: V2_INTENT_ID, generation: 1.5 }),
      JSON.stringify({ intentId: V2_INTENT_ID, generation: '1' }),
      JSON.stringify({ intentId: V2_INTENT_ID, generation: null }),
      // the four publication-auth keys are a DIFFERENT intent and are not accepted here
      JSON.stringify(v2PublicationAuth())]) {
      assert.throws(() => parseIntegrationAuth(raw), v2Code(INTEGRATION_AUTH_INVALID), JSON.stringify(raw));
    }
    const secret = `SECRET-${V2_TOKEN}`;
    try {
      parseIntegrationAuth(`{ bad json ${secret}`);
      assert.fail('a malformed value must be refused');
    } catch (error) {
      assert.strictEqual(error.message.includes(secret), false, 'a refusal must not echo the caller input');
    }
  });

  test('the protected set is derived from the control, never from the caller', () => {
    const { protectedRefs } = require('../lib/landing/integration-hook-policy');
    assert.deepStrictEqual(protectedRefs(v2Control()), [V2_MAIN, V2_VALIDATED], 'optimistic-main dedupes main');
    assert.deepStrictEqual(protectedRefs(v2CertifiedControl()), [V2_MAIN, V2_INTEGRATION_REF, V2_VALIDATED]);
  });
});

test.describe('publication hooks v2 — protected refs and transaction planning', () => {
  test('a transaction that names no protected ref is neither authorized, refused nor resolved', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const calls = [];
    const deps = {
      readControl: () => { calls.push('control'); return v2Control(); },
      readLease: () => { calls.push('lease'); return { token: V2_TOKEN, pid: 991 }; },
      kill: () => calls.push('kill'),
      readIntent: () => calls.push('journal'),
      resolveRuntimePin: () => calls.push('pin'),
      verifyCertificate: () => calls.push('certificate'),
    };
    const out = handleReferenceTransaction('/r', v2RefArgs({
      input: v2RefLine(V2_H1, V2_H2, 'refs/heads/topic'),
      resolveOid: (ref) => { calls.push(`resolve:${ref}`); return V2_H1; },
    }), deps);
    assert.deepStrictEqual(out, { protected: false });
    assert.deepStrictEqual(calls, ['control'], 'an unrelated ref is never resolved, leased or authorized');
  });

  test('identity is proven against the actual ref; a claimed old == new is not proof', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const calls = [];
    const deps = {
      readControl: () => v2Control(),
      readLease: () => { calls.push('lease'); return { token: V2_TOKEN, pid: 991 }; },
      kill: () => calls.push('kill'),
      readIntent: () => calls.push('journal'),
    };
    // the ref already holds newOid ⇒ nothing moves: no lease, no intent, no environment needed
    const identity = v2RefArgs({ input: v2RefLine(V2_H2, V2_H2, V2_MAIN), resolveOid: () => V2_H2, env: {} });
    assert.deepStrictEqual(handleReferenceTransaction('/r', identity, deps), { protected: true });
    assert.deepStrictEqual(calls, [], 'an identity row is not a movement');
    // the same input with the ref actually at another oid is NOT identity — and the lie is refused
    const claimed = v2RefArgs({ input: v2RefLine(V2_H2, V2_H2, V2_MAIN), resolveOid: () => V2_H1, env: {} });
    assert.throws(() => handleReferenceTransaction('/r', claimed, deps), v2Code('hook_input_invalid'));
  });

  test('deletions, duplicate protected rows and a caller-chosen target ref are refused', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const deps = v2Deps({ control: v2IntentControl() });
    const args = (o = {}) => v2RefArgs({ resolveOid: () => V2_H1, ...o });
    assert.throws(() => handleReferenceTransaction('/r',
      args({ input: v2RefLine(V2_H1, '0'.repeat(40), V2_MAIN) }), deps), v2Code('hook_input_invalid'), 'deletion');
    assert.throws(() => handleReferenceTransaction('/r',
      args({ input: [v2RefLine(V2_H1, V2_H2, V2_MAIN), v2RefLine(V2_H2, V2_H3, V2_MAIN)].join('\n') }), deps),
    v2Code('hook_input_invalid'), 'duplicate protected ref');
    for (const targetRef of [V2_VALIDATED, V2_INTEGRATION_REF, 'refs/heads/topic']) {
      assert.throws(() => handleReferenceTransaction('/r', args({ targetRef }), deps),
        v2Code('publication_target_mismatch'), `targetRef ${targetRef}`);
    }
    // an option the v2 wrapper does not take cannot narrow the fence
    assert.deepStrictEqual(handleReferenceTransaction('/r', args({ protectedRefs: [], refs: ['refs/heads/topic'] }), deps),
      { protected: true });
  });

  test('a zero old oid resolves against the real ref, and only the validated ref may be created', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const resolved = [];
    const deps = v2Deps({ control: v2IntentControl() });
    assert.deepStrictEqual(handleReferenceTransaction('/r', v2RefArgs({
      input: v2RefLine('0'.repeat(40), V2_H2, V2_MAIN), env: v2IntegrationEnv(),
      resolveOid: (ref) => { resolved.push(ref); return V2_H1; },
    }), deps), { protected: true });
    assert.deepStrictEqual(resolved, [V2_MAIN], 'the zero old oid was resolved against the real ref');
    // a genuine creation is not an intent match: refused, never guessed
    assert.throws(() => handleReferenceTransaction('/r', v2RefArgs({
      input: v2RefLine('0'.repeat(40), V2_H2, V2_MAIN), resolveOid: () => null,
    }), deps), v2Code('integration_stale'));
    // the validated ref's creation is the ONE exemption, and it still needs the exact promotion
    const certified = v2Deps({ control: v2CertifiedControl() });
    const env = v2CertifiedEnv();
    assert.deepStrictEqual(handleReferenceTransaction('/r', v2RefArgs({
      input: v2RefLine('0'.repeat(40), V2_H3, V2_VALIDATED), env, resolveOid: () => null,
    }), certified), { protected: true });
    // the target branch has no creation exemption at all
    assert.throws(() => handleReferenceTransaction('/r', v2RefArgs({
      input: v2RefLine('0'.repeat(40), V2_H3, V2_MAIN), env, resolveOid: () => null,
    }), certified), v2Code('publication_request_invalid'));
  });
});

test.describe('publication hooks v2 — local integration: lease, intent, journal, engine pin', () => {
  test('an exact integration movement is authorized while publication is held, reading lease, journal and pin', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const calls = [];
    const deps = {
      readControl: () => v2IntentControl(),
      readLease: () => { calls.push('lease'); return { token: V2_TOKEN, pid: 991 }; },
      kill: (pid) => calls.push(`kill:${pid}`),
      readIntent: (root, intentId) => { calls.push(`journal:${intentId}`); return v2JournalRead(); },
      resolveRuntimePin: (ctx) => { calls.push(`pin:${ctx.root}`); return { pin: { engineRevision: V2_ENGINE } }; },
    };
    assert.deepStrictEqual(handleReferenceTransaction('/r', v2RefArgs(), deps), { protected: true });
    assert.deepStrictEqual(calls, ['lease', 'kill:991', `journal:${V2_INTENT_ID}`, 'pin:/r'],
      'the live writer is proven first, then the recorded intent, then the proof-verified pin');
  });

  test('the integration auth is required, and a stale intent, generation or ref is refused', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const deps = v2Deps({ control: v2IntentControl() });
    const run = (env) => handleReferenceTransaction('/r', v2RefArgs({ env }), deps);
    assert.throws(() => run({ LAND_TOKEN: V2_TOKEN }), v2Code('integration_intent_required'), 'missing env intent');
    assert.throws(() => run({ LAND_TOKEN: V2_TOKEN, LAND_INTEGRATION_AUTH: '{nope' }), v2Code('integration_auth_invalid'));
    assert.throws(() => run(v2IntegrationEnv({
      LAND_INTEGRATION_AUTH: JSON.stringify({ intentId: V2_INTENT_ID, generation: 2 }),
    })), v2Code('integration_stale'), 'stale generation');
    assert.throws(() => run(v2IntegrationEnv({
      LAND_INTEGRATION_AUTH: JSON.stringify({ intentId: 'other-intent', generation: 1 }),
    })), v2Code('integration_stale'), 'stale intent id');
    // no intent recorded in the control: refused even though the env intent is well formed
    assert.throws(() => handleReferenceTransaction('/r', v2RefArgs(), v2Deps({ control: v2HeldControl() })),
      v2Code('integration_intent_required'));
  });

  test('the journal must record this exact transaction; the engine revision is the proof-verified pin', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const run = (journal, deps = {}) => handleReferenceTransaction('/r', v2RefArgs(),
      v2Deps({ control: v2IntentControl(), journal, ...deps }));
    assert.throws(() => run(null), v2Code('journal_intent_missing'));
    assert.throws(() => run({ intent: null, outcomes: [], latestOutcome: null }), v2Code('journal_intent_missing'));
    for (const event of [
      { intentId: 'other-intent' }, { installationId: 'other' }, { generation: 2 },
      { ref: V2_INTEGRATION_REF }, { oldOid: V2_H3 }, { newOid: V2_H3 },
    ]) {
      assert.throws(() => run(v2JournalRead({ event })), v2Code('journal_stale'), JSON.stringify(event));
    }
    // …while a DIFFERENT engine revision in the journal is its own refusal, never `journal_stale`: the
    // transaction identity match deliberately excludes engineRevision, so a stale engine is reported
    // as `engine_revision_unknown` rather than folded into a stale-intent refusal
    assert.throws(() => run(v2JournalRead({ event: { engineRevision: 'tree-9:cli-9' } })),
      v2Code('engine_revision_unknown'));
    // the pin side is asserted separately: a pin that proves another revision, an empty pin record
    assert.throws(() => run(v2JournalRead(), { pin: { pin: { engineRevision: 'tree-2:cli-2' } } }),
      v2Code('engine_revision_unknown'));
    assert.throws(() => run(v2JournalRead(), { pin: { pin: {} } }), v2Code('engine_revision_unknown'));
    // …non-empty on BOTH sides, never equality alone: `undefined === undefined` must not agree
    for (const engineRevision of [undefined, null, '']) {
      assert.throws(() => run(v2JournalRead({ event: { engineRevision } })), v2Code('engine_revision_unknown'),
        `journal engineRevision ${String(engineRevision)}`);
      assert.throws(() => run(v2JournalRead({ event: { engineRevision } }), { pin: { pin: { engineRevision } } }),
        v2Code('engine_revision_unknown'), `both sides ${String(engineRevision)} must refuse, never agree`);
      assert.throws(() => run(v2JournalRead(), { pin: { pin: { engineRevision } } }), v2Code('engine_revision_unknown'),
        `pin engineRevision ${String(engineRevision)}`);
    }
    // a malformed pin provider (not a record at all) is refused, never read as "no revision"
    assert.throws(() => run(v2JournalRead(), { pin: V2_ENGINE }), v2Code('engine_revision_unknown'));
    const unproven = () => { const error = new Error('no runtime pin is recorded'); error.code = 'runtime_pin_unproven'; throw error; };
    assert.throws(() => run(v2JournalRead(), { deps: { resolveRuntimePin: unproven } }), v2Code('runtime_pin_unproven'));
    // a corrupt/unreadable journal is never swallowed into "no intent": its own typed refusal surfaces
    const corrupt = () => { const error = new Error('broken hash chain'); error.code = 'journal_corrupt'; throw error; };
    assert.throws(() => run(v2JournalRead(), { deps: { readIntent: corrupt } }), v2Code('journal_corrupt'));
    // …and no environment value can stand in for it
    const env = v2IntegrationEnv({ LAND_ENGINE_REVISION: 'env-supplied' });
    assert.throws(() => handleReferenceTransaction('/r', v2RefArgs({ env }),
      v2Deps({ control: v2IntentControl(), journal: v2JournalRead({ event: { engineRevision: 'env-supplied' } }),
        pin: { pin: {} } })), v2Code('engine_revision_unknown'));
  });

  test('a follower installation never integrates: the publisher identity rule is preserved', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    assert.throws(() => handleReferenceTransaction('/r', v2RefArgs(),
      v2Deps({ control: v2IntentControl({ publisherId: 'other-installation' }) })), v2Code('publisher_required'));
  });

  test('a settled journal refuses the movement, a retry of the exact old -> new is allowed', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const run = (latestOutcome) => handleReferenceTransaction('/r', v2RefArgs(),
      v2Deps({ control: v2IntentControl(), journal: v2JournalRead({ latestOutcome }) }));
    assert.throws(() => run(v2Outcome('committed', V2_H2)), v2Code('journal_terminal'));
    assert.throws(() => run(v2Outcome('external_move', V2_H3)), v2Code('journal_terminal'));
    assert.deepStrictEqual(run(v2Outcome('retry', V2_H1)), { protected: true });
    assert.throws(() => run(v2Outcome('retry', V2_H2)), v2Code('journal_stale'));
  });

  test('the live writer lease and LAND_TOKEN are required; a manual env cannot stand in for them', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const run = (env, deps) => () => handleReferenceTransaction('/r', v2RefArgs({ env }), deps);
    const control = () => v2IntentControl();
    assert.throws(run({}, v2Deps({ control: control() })), v2Code('main_writer_required'), 'no LAND_TOKEN');
    assert.throws(run({ LAND_TOKEN: '0'.repeat(64) }, v2Deps({ control: control() })), v2Code('main_writer_required'));
    assert.throws(run(v2IntegrationEnv(), v2Deps({ control: control(), lease: null })), v2Code('main_writer_required'));
    const boom = (code) => () => { const error = new Error(code); error.code = code; throw error; };
    assert.throws(run(v2IntegrationEnv(), v2Deps({ control: control(), deps: { kill: boom('ESRCH') } })),
      v2Code('main_writer_required'));
    assert.throws(run(v2IntegrationEnv(), v2Deps({ control: control(), deps: { kill: boom('EIO') } })),
      v2Code('lease_unverifiable'));
    assert.throws(run(v2IntegrationEnv({ LAND_ALLOW_MANUAL: '1', LAND_TOKEN: '0'.repeat(64) }), v2Deps({ control: control() })),
      v2Code('main_writer_required'), 'no manual bypass exists on this path');
  });

  test('every protected row is checked, and one bad row refuses the whole transaction', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    // optimistic-main integrates locally while the validated ref takes the certified promotion
    const control = v2HeldControl({ promotion: v2Promotion({ from: V2_H2, sha: V2_H3 }),
      integration: v2IntegrationRecord({ intentId: V2_INTENT_ID, expectedFrom: V2_H1, expectedTo: V2_H2 }) });
    const input = [v2RefLine(V2_H1, V2_H2, V2_MAIN), v2RefLine(V2_H2, V2_H3, V2_VALIDATED)].join('\n');
    const actual = (ref) => (ref === V2_MAIN ? V2_H1 : V2_H2);
    const verified = [];
    const deps = (extra = {}) => v2Deps({ control, ...extra });
    // ONE transaction, both permissions: the local integration intent for main, the certified
    // promotion for the validated ref — the env therefore carries both intents.
    const args = (o = {}) => v2RefArgs({ input, resolveOid: actual,
      env: v2IntegrationEnv({ LAND_PUBLICATION_AUTH: JSON.stringify(v2PublicationAuth()), ...o }) });
    const ok = deps({ deps: { verifyCertificate: (request) => { verified.push(request.sha); return true; } } });
    assert.deepStrictEqual(handleReferenceTransaction('/r', args(), ok), { protected: true });
    assert.deepStrictEqual(verified, [V2_H3], 'only the certified row needs a certificate');
    // the certified row is checked even though the integration row already passed
    assert.throws(() => handleReferenceTransaction('/r', args({
      LAND_PUBLICATION_AUTH: JSON.stringify(v2PublicationAuth({ promotionToken: '0'.repeat(64) })),
    }), ok), v2Code('promotion_stale'));
    assert.throws(() => handleReferenceTransaction('/r', args(),
      deps({ deps: { verifyCertificate: () => false } })), v2Code('certificate_refused'));
  });
});

test.describe('publication hooks v2 — certified publication seam (ref movement + pre-push)', () => {
  test('a certified ref movement needs the proof verifier: absent, refused and asynchronous verdicts refuse', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const args = v2RefArgs({ input: v2RefLine(V2_H1, V2_H3, V2_MAIN), env: v2CertifiedEnv(), resolveOid: () => V2_H1 });
    const deps = (extra) => v2Deps({ control: v2CertifiedControl(), deps: extra });
    assert.throws(() => handleReferenceTransaction('/r', args, deps({ verifyCertificate: undefined })),
      v2Code('certificate_verifier_unavailable'), 'no verifier is installed');
    assert.throws(() => handleReferenceTransaction('/r', args, deps({ verifyCertificate: 'true' })),
      v2Code('certificate_verifier_unavailable'), 'a non-function verifier is not accepted');
    assert.throws(() => handleReferenceTransaction('/r', args, deps({ verifyCertificate: () => false })),
      v2Code('certificate_refused'));
    assert.throws(() => handleReferenceTransaction('/r', args, deps({ verifyCertificate: async () => true })),
      v2Code('certificate_verifier_unavailable'), 'a hook cannot await a verdict');
    // only the boolean `true` is a verdict: every truthy-but-not-true answer refuses
    for (const verdict of [false, undefined, null, 0, 1, '', 'false', 'true', [], {}, { ok: false }, { ok: true }]) {
      assert.throws(() => handleReferenceTransaction('/r', args, deps({ verifyCertificate: () => verdict })),
        v2Code('certificate_refused'), `verdict ${JSON.stringify(verdict)}`);
    }
    // a stale promotion is refused BEFORE the certificate seam is reached
    let verifyCalls = 0;
    assert.throws(() => handleReferenceTransaction('/r', v2RefArgs({
      input: v2RefLine(V2_H1, V2_H3, V2_MAIN), resolveOid: () => V2_H1,
      env: v2CertifiedEnv({ LAND_PUBLICATION_AUTH: JSON.stringify(v2PublicationAuth({ promotionToken: '0'.repeat(64) })) }),
    }), deps({ verifyCertificate: () => { verifyCalls += 1; return true; } })), v2Code('promotion_stale'));
    assert.strictEqual(verifyCalls, 0, 'the certificate content check runs after the promotion binding, never instead of it');
    // the verified route: the exact binding, then one synchronous content verdict
    const seen = [];
    const out = handleReferenceTransaction('/r', args, deps({
      verifyCertificate: (request) => { seen.push(request); return true; },
    }));
    assert.deepStrictEqual(out, { protected: true });
    assert.deepStrictEqual(seen, [{ root: '/r', control: v2CertifiedControl(), sha: V2_H3,
      certificateDigest: V2_DIGEST, generation: 1 }]);
  });

  test('v2 pre-push: an uncertified push never admits, and the certificate verdict lands before admission', () => {
    const { handlePrePush } = require('../lib/landing/publication-hooks');
    const args = (o = {}) => ({ input: `refs/heads/topic ${V2_H3} ${V2_MAIN} ${V2_H1}`, remote: 'origin',
      remoteUrl: '/tmp/origin.git', env: v2CertifiedEnv(), parentPid: 4242, ...o });
    const calls = [];
    const spies = (o = {}) => ({
      readControl: () => v2CertifiedControl(),
      admitPublish: (...a) => { calls.push(['admit', ...a]); return { admissionId: 'adm-v2' }; },
      joinPublish: (...a) => { calls.push(['join', ...a]); return { admissionId: 'adm-v2-join' }; },
      ...o,
    });
    // an open v2 control authorizes no push at all, and nothing is admitted
    assert.throws(() => handlePrePush('/r', args(), spies({ readControl: () => v2Control() })), v2Code('certificate_required'));
    // a matching promotion with no verifier / a refused verdict are both refused before admission
    assert.throws(() => handlePrePush('/r', args(), spies()), v2Code('certificate_verifier_unavailable'));
    assert.throws(() => handlePrePush('/r', args(), spies({ verifyCertificate: () => false })), v2Code('certificate_refused'));
    assert.deepStrictEqual(calls, [], 'no admission may happen before the certificate content verdict');
    // the same table as the ref-movement side: only boolean `true` may reach admission, and for
    // every other verdict (including the truthy non-booleans) admission stays uncalled
    for (const verdict of [false, undefined, null, 0, 1, '', 'false', 'true', [], {}, { ok: false }, { ok: true }]) {
      assert.throws(() => handlePrePush('/r', args(), spies({ verifyCertificate: () => verdict })),
        v2Code('certificate_refused'), `verdict ${JSON.stringify(verdict)}`);
    }
    assert.throws(() => handlePrePush('/r', args(), spies({ verifyCertificate: async () => true })),
      v2Code('certificate_verifier_unavailable'), 'a hook cannot await a verdict');
    assert.deepStrictEqual(calls, [], 'no admission may happen for any verdict other than true');
    // a mismatched promotion is refused before the verifier is consulted
    assert.throws(() => handlePrePush('/r', args({
      env: { LAND_PUBLICATION_AUTH: JSON.stringify(v2PublicationAuth({ certificateDigest: '0'.repeat(64) })) },
    }), spies({ verifyCertificate: () => { throw new Error('must not be consulted'); } })), v2Code('promotion_stale'));
    // the verified route admits: verdict first, then admission
    const order = [];
    const admitted = handlePrePush('/r', args(), spies({
      admitPublish: () => { order.push('admit'); return { admissionId: 'adm-v2' }; },
      verifyCertificate: (request) => { order.push(['verify', request.sha]); return true; },
    }));
    assert.deepStrictEqual(admitted, { protected: true, admission: { admissionId: 'adm-v2' } });
    assert.deepStrictEqual(order, [['verify', V2_H3], 'admit']);
    // …and the join path (LAND_PUBLICATION_TOKEN present) too
    const joinOrder = [];
    const joined = handlePrePush('/r', args({ env: v2CertifiedEnv({ LAND_PUBLICATION_TOKEN: '9'.repeat(64) }) }), {
      readControl: () => v2CertifiedControl(),
      admitPublish: () => { joinOrder.push('admit'); return {}; },
      joinPublish: () => { joinOrder.push('join'); return { admissionId: 'adm-v2-join' }; },
      verifyCertificate: () => { joinOrder.push('verify'); return true; },
    });
    assert.deepStrictEqual(joined, { protected: true, admission: { admissionId: 'adm-v2-join' } });
    assert.deepStrictEqual(joinOrder, ['verify', 'join']);
  });

  test('the seam is v2-only: a v1 control keeps its legacy admission and needs no verifier', () => {
    const { handlePrePush } = require('../lib/landing/publication-hooks');
    const v1Control = { contract: 1, controlVersion: 1, revision: 1, installationId: 'box-a', publisherId: 'box-a',
      target: 'main', remote: 'origin', remoteUrl: '/tmp/origin.git', remoteBranch: 'main',
      activeEpochId: null, publication: 'open', owner: null, reason: null, promotion: null };
    const out = handlePrePush('/r', { input: `refs/heads/topic ${V2_H3} ${V2_MAIN} ${V2_H1}`, remote: 'origin',
      remoteUrl: '/tmp/origin.git', env: {}, parentPid: 11 },
    { readControl: () => v1Control, admitPublish: () => ({ admissionId: 'adm-v1' }) });
    assert.deepStrictEqual(out, { protected: true, admission: { admissionId: 'adm-v1' } });
    // an unversioned reference transaction is still the v1 handler, malformed hook versions refuse
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const calls = [];
    const deps = { readControl: () => { calls.push('control'); return v1Control; },
      readLease: () => ({ token: V2_TOKEN, pid: 991 }), kill: () => {} };
    assert.deepStrictEqual(handleReferenceTransaction('/r', { phase: 'prepared', input: v2RefLine(V2_H1, V2_H2, 'refs/heads/topic'),
      targetRef: V2_MAIN, env: {} }, deps), { protected: false });
    assert.deepStrictEqual(calls, [], 'the v1 fast path is unchanged: an unrelated ref reads nothing');
    assert.throws(() => handleReferenceTransaction('/r', { phase: 'prepared', hookVersion: 3,
      input: v2RefLine(V2_H1, V2_H2, V2_MAIN), targetRef: V2_MAIN, env: {} }, deps), v2Code('hook_input_invalid'));
  });

  test('a v2 control may not be served by the legacy wrapper; the read-free unrelated path is unchanged', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const reads = [];
    const deps = {
      readControl: () => { reads.push('control'); return v2IntentControl(); },
      readLease: () => { reads.push('lease'); return { token: V2_TOKEN, pid: 991 }; },
      kill: () => reads.push('kill'),
    };
    const legacyArgs = (o = {}) => ({ phase: 'prepared', input: v2RefLine(V2_H1, V2_H2, V2_MAIN),
      targetRef: V2_MAIN, env: v2IntegrationEnv(), ...o });
    // an unversioned main movement on an enrolled installation never reaches the v1 route
    assert.throws(() => handleReferenceTransaction('/r', legacyArgs(), deps), v2Code('hook_version_required'));
    assert.deepStrictEqual(reads, ['control'], 'the refusal happens before the lease is read');
    // an explicit legacy version is refused exactly the same way
    assert.throws(() => handleReferenceTransaction('/r', legacyArgs({ hookVersion: 1 }), deps),
      v2Code('hook_version_required'));
    assert.deepStrictEqual(reads, ['control', 'control']);
    // …while a transaction that names no target row stays READ-FREE — which is precisely why the
    // alternate refs (integration.ref, validatedRef) are only protected by an INSTALLED v2 wrapper
    // whose own bytes are version-proofed before enrollment.
    const blind = { readControl: () => { throw new Error('readControl must not run for an unrelated ref'); } };
    assert.deepStrictEqual(handleReferenceTransaction('/r', { phase: 'prepared',
      input: v2RefLine(V2_H1, V2_H2, V2_INTEGRATION_REF), targetRef: V2_MAIN, env: {} }, blind),
    { protected: false });
  });
});

// ================================================================================================
// ONE writer of origin, and the drift brake is not one of them
// ================================================================================================
//
// The publish hop has TWO writers today — the implicit landing-time auto-publish and the
// verifier's own fence-advance publish — and they race the same ref. The change demotes the
// landing-time one to a recorded intent, so exactly ONE call site may reach the publication admission
// funnel (`runAdmittedPush`), from exactly one module, and it must be inside `pushMain`.
//
// The scan is static and textual on purpose: the assertion is about a NEW pusher appearing anywhere in
// the landing code, and a helper or a wrapper name is no defence against that. The two places the
// funnel's name legitimately appears without reaching it (`function runAdmittedPush` and the
// `module.exports` line) are excluded BY NAME, so a copy of either in another file is still not called
// a call site.

const PUBLICATION_PUSH_REQUIRE = /require\(\s*['"][^'"]*publication-push['"]\s*\)/;
const FUNNEL_CALL = /\brunAdmittedPush\s*\(/;
const FUNNEL_DEFINITION = /(?:^|\W)function\s+runAdmittedPush\s*\(/;

function publicationPushCalls(files = scanFiles()) {
  const calls = [];
  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file);
    if (rel.includes('node_modules')) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!FUNNEL_CALL.test(line)) continue;
      if (FUNNEL_DEFINITION.test(line)) continue;
      if (/\bmodule\.exports\b/.test(line)) continue;
      calls.push({ file: rel, line: index + 1, text: line.trim() });
    }
  }
  return calls;
}

// The name of the function a 1-indexed line sits in, by the nearest preceding top-level `function NAME(`
// — enough for lib/landing/*.js, which is a file of top-level declarations.
function enclosingFunction(source, line) {
  const lines = source.split('\n').slice(0, line);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(lines[index]);
    if (match) return match[1];
  }
  return null;
}

describe('exactly one writer reaches the publication push', () => {
  test('one call site, one require, and the call site is inside `pushMain`', () => {
    const calls = publicationPushCalls();
    assert.ok(calls.length > 0, 'a zero-result scan is a broken test, not a pass — the funnel call site must be found');
    assert.strictEqual(
      calls.length, 1,
      `exactly one call site may reach the publication admission funnel; found ${JSON.stringify(calls)}`,
    );
    assert.strictEqual(calls[0].file, SYNC_JS, 'the one publish site is sync.js');
    const source = fs.readFileSync(path.join(REPO_ROOT, calls[0].file), 'utf8');
    assert.strictEqual(
      enclosingFunction(source, calls[0].line), 'pushMain',
      'the funnel is reached from `pushMain`, the one publish primitive — not from a second pusher',
    );

    const requirers = [];
    for (const file of scanFiles()) {
      const rel = path.relative(REPO_ROOT, file);
      if (rel.includes('node_modules')) continue;
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        if (PUBLICATION_PUSH_REQUIRE.test(lines[index])) requirers.push({ file: rel, line: index + 1, text: lines[index].trim() });
      }
    }
    assert.ok(requirers.length > 0, 'a zero-result require scan is a broken test, not a pass');
    assert.strictEqual(
      requirers.length, 1,
      `exactly one module may require the publication push funnel; found ${JSON.stringify(requirers)}`,
    );
    assert.strictEqual(requirers[0].file, SYNC_JS, 'that module is sync.js');
  });

  test('the funnel is defined once, in lib/landing/publication-push.js', () => {
    const definitions = [];
    for (const file of scanFiles()) {
      const rel = path.relative(REPO_ROOT, file);
      if (rel.includes('node_modules')) continue;
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        if (FUNNEL_DEFINITION.test(lines[index])) definitions.push(`${rel}:${index + 1}`);
      }
    }
    assert.deepStrictEqual(definitions.map((entry) => entry.split(':')[0]), [PUBLICATION_PUSH_JS],
      'one definition, one admission funnel — a second implementation is the bug this file exists to catch');
  });
});

// The drift alarm MEASURES how much unverified work may be outstanding. It gates nothing (the
// ruling removed the brake's admission pause) and it is not a publish
// gate either, and must never become one: whatever the reading says, a commit the verifier HAS
// validated still publishes. This is the static half — the alarm spawns no push and is imported by no
// publish path; the behavioural half (an over-cap box still publishes the validated tip, over a real
// bare origin) lives in `tests-integration/landing-sync.test/init/02.js`, because a unit-tier file may
// not spawn a child process (`../../tools/tier-placement-lint.js`).
describe('the drift alarm gates nothing, and never publish', () => {
  const PUBLISH_PATHS = [SYNC_JS, SYNC_CLI_JS, PUBLICATION_PUSH_JS];
  const driftBrakeSource = DRIFT_BRAKE_JS;

  test('the alarm module spawns no push and no publish path imports it', () => {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, driftBrakeSource)), 'the alarm module must exist for this assert to mean anything');
    const brakeSites = pushSites().filter((site) => site.file === driftBrakeSource);
    assert.deepStrictEqual(brakeSites, [], 'a measurement may never spawn a push');
    assert.ok(!PUBLICATION_PUSH_REQUIRE.test(fs.readFileSync(path.join(REPO_ROOT, driftBrakeSource), 'utf8')),
      'the alarm is not a publisher either: it must not reach the publication funnel');
    for (const rel of PUBLISH_PATHS) {
      const source = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      assert.ok(
        !/require\(\s*['"][^'"]*drift-brake['"]\s*\)/.test(source),
        `${rel} must not import the drift alarm — a publish is never gated by admission drift`,
      );
    }
  });

});

