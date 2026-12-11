'use strict';
// Acceptance: a MIRROR never runs a full sync, and the integrator nudges its mirrors after a
// publish.
//
//  * "on a mirror, the follower never runs a full sync (spy on the spawn args)". The spy is
//    the injected `runLand`; the assertion is on its `pullOnly` flag AND on the argv it would have
//    produced (`landArgv`), so a resolver policy that says `session` cannot leak a full sync onto a
//    mirror.
//  * The nudge half is unit-tested here with an injected transport (`run`); the end-to-end proof (two
//    clones and a bare origin) lives in tests-integration/landing-mirror-guard.test.js.
//
// Every fixture is a SCRATCH git repository under os.tmpdir() with the host's global/system git
// config switched off (tools/git-test-env.js). Nothing here touches this repository or its worktrees.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const follower = require('../lib/fleet-origin-follower');
const integrator = require('../lib/landing/integrator');
const nudge = require('../lib/landing/nudge');
const state = require('../lib/landing/state');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Mirror Test',
  GIT_AUTHOR_EMAIL: 'landing-mirror-test@example.invalid',
  GIT_COMMITTER_NAME: 'Landing Mirror Test',
  GIT_COMMITTER_EMAIL: 'landing-mirror-test@example.invalid',
};

const tmpDirs = [];
let prevGitConfigEnv = null;

// Never set process.env at module top level. These two keys are what keeps the fixture's
// IN-PROCESS git children (lib/landing/integrator.js#selfBoxId uses execFileSync) off the host's
// system/global config, exactly like the integration fixtures.
before(() => {
  prevGitConfigEnv = {
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
});

after(() => {
  for (const [key, value] of Object.entries(prevGitConfigEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function gitEnv(extra) {
  return {
    ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runOk(cwd, args) {
  // `sanitizedGitEnv` inline (tools/git-test-env.js): the harness rule is that every `git` child a test
  // spawns carries it, never the ambient environment.
  const res = spawnSync('git', args, { cwd, env: sanitizedGitEnv(gitEnv()), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

// A scratch repository on `main`, one commit, nothing else. `isOnMain` needs a real work tree whose
// branch is main; `selfBoxId` needs a place to read local config from.
function mkRepo(prefix, boxId) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'f.txt'), 'base\n');
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'base']);
  if (boxId) runOk(dir, ['config', '--local', 'landing.boxId', boxId]);
  return dir;
}

function publishConfig(extra = {}) {
  return {
    target: 'main',
    gates: [{ name: 'ok', run: 'true', timeoutSeconds: 5 }],
    publish: { remote: 'origin', branch: 'main', auto: true, follow: true, followIntervalMs: 900000, maxRetrains: 1 },
    ...extra,
  };
}

// Run exactly ONE tick of the follower through the injected timer.
async function tickOnce(repo, config, onRun) {
  let callback = null;
  const handle = follower.start({
    repoRoot: repo,
    loadConfig: () => config,
    runLand: async (args) => { onRun(args); return { verdict: 'in_sync', code: 0 }; },
    setIntervalImpl: (fn) => { callback = fn; return { unref() {} }; },
    now: () => Date.parse('2026-11-11T00:00:00.000Z'),
    log: () => {},
  });
  assert.strictEqual(handle.started, true, `the follower did not start: ${handle.reason}`);
  await callback();
  handle.stop();
}

describe('integrator role (shared module)', () => {
  test('reads this box id from LOCAL git config and calls a box a mirror when it differs', () => {
    const repo = mkRepo('mirror-role-', 'box-mirror');
    const config = publishConfig({ integrator: 'box-integrator' });
    assert.deepStrictEqual(integrator.role(config, repo), {
      role: 'mirror', integrator: 'box-integrator', boxId: 'box-mirror', configured: true,
    });
  });

  test('no integrator configured => every box integrates (the pre-change default)', () => {
    const repo = mkRepo('mirror-role-none-', 'box-mirror');
    assert.deepStrictEqual(integrator.role(publishConfig(), repo), {
      role: 'integrator', integrator: null, boxId: null, configured: false,
    });
  });

  test('an UNSET box id while an integrator is configured is a mirror, which is the safe default', () => {
    const repo = mkRepo('mirror-role-unset-');
    const role = integrator.role(publishConfig({ integrator: 'box-integrator' }), repo);
    assert.strictEqual(role.role, 'mirror');
    assert.strictEqual(role.boxId, null);
  });

  test('the box named by the integrator value integrates', () => {
    const repo = mkRepo('mirror-role-int-', 'box-integrator');
    const role = integrator.role(publishConfig({ integrator: 'box-integrator' }), repo);
    assert.strictEqual(role.role, 'integrator');
  });
});

describe('mirror follower is pull-only', () => {
  test('a mirror never runs a full sync, even when the publish policy resolves sessions', async () => {
    const repo = mkRepo('mirror-follow-', 'box-mirror');
    const config = publishConfig({ integrator: 'box-integrator' });
    config.publish.resolve = 'session'; // the integrator's full-sync policy
    const seen = [];
    await tickOnce(repo, config, (args) => seen.push(args));
    assert.strictEqual(seen.length, 1, 'exactly one tick ran');
    assert.strictEqual(seen[0].pullOnly, true, 'a mirror must be pull-only');
    assert.deepStrictEqual(follower.landArgv({ pullOnly: seen[0].pullOnly }), ['sync', '--pull-only', '--json']);
    // ... and the full-sync argv is never what a mirror would have run.
    assert.notDeepStrictEqual(follower.landArgv({ pullOnly: true }), follower.landArgv({ pullOnly: false }));
    assert.deepStrictEqual(follower.landArgv({ pullOnly: false }), ['sync', '--json']);
  });

  test('the integrator keeps the full sync when the policy resolves sessions', async () => {
    const repo = mkRepo('mirror-follow-int-', 'box-integrator');
    const config = publishConfig({ integrator: 'box-integrator' });
    config.publish.resolve = 'session';
    const seen = [];
    await tickOnce(repo, config, (args) => seen.push(args));
    assert.strictEqual(seen[0].pullOnly, false, 'the integrator merges and pushes');
    assert.deepStrictEqual(follower.landArgv({ pullOnly: false }), ['sync', '--json']);
  });

  test('a repository with no integrator keeps the pre-change argv', async () => {
    const repo = mkRepo('mirror-follow-plain-', 'box-anything');
    const config = publishConfig();
    config.publish.resolve = 'session';
    const seen = [];
    await tickOnce(repo, config, (args) => seen.push(args));
    assert.strictEqual(seen[0].pullOnly, false, 'unchanged: resolve=session still means a full sync');
  });
});

describe('nudge', () => {
  test('parseMirror splits on the FIRST colon and rejects a malformed entry', () => {
    assert.deepStrictEqual(nudge.parseMirror(' box-a:/srv/repo '), { entry: 'box-a:/srv/repo', sshDest: 'box-a', repoPath: '/srv/repo' });
    assert.deepStrictEqual(nudge.parseMirror('user@box-b:/srv/x:y'), { entry: 'user@box-b:/srv/x:y', sshDest: 'user@box-b', repoPath: '/srv/x:y' });
    assert.strictEqual(nudge.parseMirror('no-colon'), null);
    assert.strictEqual(nudge.parseMirror(':leading'), null);
    assert.strictEqual(nudge.parseMirror('trailing:'), null);
    assert.strictEqual(nudge.parseMirror(''), null);
  });

  test("nudgeCommand ssh's into the mirror and runs the repo's OWN pull-only sync", () => {
    // The command is ONE shell word for the local shell, so it is read back by a real shell rather
    // than by a regex: `set -- <words>` performs the same word-splitting and quote-removal the
    // transport's `/bin/sh -c` would, and executes nothing.
    const argv = shellArgv(nudge.nudgeCommand(nudge.parseMirror('box-a:/srv/repo')));
    assert.deepStrictEqual(argv.slice(0, 3), ['ssh', '-o', 'BatchMode=yes']);
    assert.strictEqual(argv[3], 'box-a', 'the destination is its own argv element');
    // What ssh joins with spaces and hands the REMOTE shell: the mirror's own pull-only sync, with the
    // land entry resolved against the MIRROR's repo path, never this process's layout. The expected
    // path comes from the same `landScriptPath` the production transport uses, so the test cannot
    // hardcode a directory name the OSS export renames.
    const expected = `cd ${nudge.shellWord('/srv/repo')} && ${nudge.shellWord('node')} ${nudge.shellWord(follower.landScriptPath('/srv/repo'))} sync --pull-only --json`;
    assert.strictEqual(argv[4], expected);
    // Two levels of quoting, so a quote in the path cannot break out of either shell.
    const quoted = shellArgv(nudge.nudgeCommand(nudge.parseMirror("box-a:/srv/it's here")));
    assert.strictEqual(quoted[3], 'box-a');
    assert.ok(quoted[4].includes(`/srv/it'\\''s here'`), quoted[4]);
    assert.ok(quoted[4].includes('sync --pull-only --json'), quoted[4]);
  });

  test('a mirror, a repository with no integrator, and an empty mirror list never nudge', async () => {
    const repo = mkRepo('mirror-nudge-skip-', 'box-mirror');
    const config = publishConfig({ integrator: 'box-integrator' });
    const mirror = await nudge.nudgeMirrors({ cwd: repo, root: state.landingDir(repo), config, run: async () => ({ ok: true, code: 0 }) });
    assert.strictEqual(mirror.skipped, 'not_integrator');

    const plain = mkRepo('mirror-nudge-plain-', 'box-a');
    const none = await nudge.nudgeMirrors({ cwd: plain, root: state.landingDir(plain), config: publishConfig(), run: async () => ({ ok: true, code: 0 }) });
    assert.strictEqual(none.skipped, 'not_integrator', 'no configured integrator => nothing to nudge');

    const integratorRepo = mkRepo('mirror-nudge-empty-', 'box-integrator');
    const empty = await nudge.nudgeMirrors({ cwd: integratorRepo, root: state.landingDir(integratorRepo), config: publishConfig({ integrator: 'box-integrator' }), run: async () => ({ ok: true, code: 0 }) });
    assert.strictEqual(empty.skipped, 'no_mirrors');
  });

  test('nudges every configured mirror, one metric row each, and a failure never throws', async () => {
    const repo = mkRepo('mirror-nudge-run-', 'box-integrator');
    runOk(repo, ['config', '--local', '--add', 'landing.mirrors', 'box-a:/srv/a']);
    runOk(repo, ['config', '--local', '--add', 'landing.mirrors', 'box-b:/srv/b']);
    const root = state.landingDir(repo);
    const commands = [];
    const config = publishConfig({ integrator: 'box-integrator' });
    const result = await nudge.nudgeMirrors({
      cwd: repo,
      root,
      config,
      now: () => Date.parse('2026-11-11T01:02:03.000Z'),
      // box-b is unreachable: the ssh child exits 255, which must be ONE failed row, not a throw.
      run: async ({ command, mirror }) => { commands.push(mirror.entry); return mirror.entry === 'box-a:/srv/a' ? { ok: true, code: 0 } : { ok: false, code: 255 }; },
    });
    assert.strictEqual(result.skipped, null);
    assert.deepStrictEqual(result.results, [
      { mirror: 'box-a:/srv/a', ok: true, code: 0 },
      { mirror: 'box-b:/srv/b', ok: false, code: 255 },
    ]);
    assert.deepStrictEqual(commands, ['box-a:/srv/a', 'box-b:/srv/b']);
    const rows = readEventRows(root);
    assert.deepStrictEqual(rows.map((row) => [row.event, row.mirror, row.ok]), [
      ['nudge', 'box-a:/srv/a', true],
      ['nudge', 'box-b:/srv/b', false],
    ]);
    assert.strictEqual(rows[0].contract, 2, 'an event row carries the metrics contract');
  });

  test('a transport that throws is one failed row, and start() never rejects', async () => {
    const repo = mkRepo('mirror-nudge-throw-', 'box-integrator');
    runOk(repo, ['config', '--local', '--add', 'landing.mirrors', 'box-a:/srv/a']);
    const root = state.landingDir(repo);
    const config = publishConfig({ integrator: 'box-integrator' });
    const result = await nudge.nudgeMirrors({ cwd: repo, root, config, run: async () => { throw new Error('ssh: command not found'); } });
    assert.deepStrictEqual(result.results, [{ mirror: 'box-a:/srv/a', ok: false, code: null }]);

    // The publish-path entry point: it returns a promise that resolves, whatever the transport does.
    const fired = nudge.start({ cwd: repo, root, config, run: async () => { throw new Error('boom'); }, log: () => {} });
    assert.ok(fired && typeof fired.then === 'function');
    await fired; // resolves, never rejects
  });

  test('LAND_NUDGE=0 restores "the 15-minute tick is the only trigger"', async () => {
    const repo = mkRepo('mirror-nudge-off-', 'box-integrator');
    runOk(repo, ['config', '--local', '--add', 'landing.mirrors', 'box-a:/srv/a']);
    const config = publishConfig({ integrator: 'box-integrator' });
    const prev = process.env.LAND_NUDGE;
    process.env.LAND_NUDGE = '0';
    try {
      const result = await nudge.nudgeMirrors({ cwd: repo, root: state.landingDir(repo), config, run: async () => ({ ok: true, code: 0 }) });
      assert.strictEqual(result.skipped, 'disabled');
      assert.deepStrictEqual(readEventRows(state.landingDir(repo)), []);
    } finally {
      if (prev === undefined) delete process.env.LAND_NUDGE;
      else process.env.LAND_NUDGE = prev;
    }
  });
});

// Every `event` row `queue.appendMetric` wrote under `<root>/metrics/`, oldest first.
function readEventRows(root) {
  const dir = path.join(root, 'metrics');
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(dir, file), 'utf8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line));
    }
  }
  return rows;
}

// The argv a POSIX shell would hand the first process of `command` — `set --` splits and unquotes
// without executing anything (so no `ssh` is ever spawned by this fixture).
function shellArgv(command) {
  const res = spawnSync('/bin/sh', ['-c', `set -- ${command}; printf '%s\\n' "$@"`], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
  return res.stdout.split('\n').slice(0, -1);
}
