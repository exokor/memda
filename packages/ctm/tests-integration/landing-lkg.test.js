'use strict';
// (landing-last-known-good): the LAST-KNOWN-GOOD landing code.
//
// A `land` start can throw `repo_not_trusted` after a trust-store change, and the merge of its revert
// then fails the same way — that path runs `land merge --receipt` from MAIN's land.js. These cases
// cover that shape:
//
//   * a scratch repository whose commit A ("good" land.js) is recorded as last-known-good by the
//     runner-side wrapper (`lib/landing/lkg.js#afterTrainLanded`);
//   * main then moves to a commit B whose bin/land.js keeps the `lkg-exec` line and otherwise prints
//     `land: error: repo_not_trusted` and exits 1;
//   * `node B/bin/land.js requeue <job>` and `... merge --receipt <id> --json` run A's CODE from the
//     recorded checkout (asserted by A's own output), while every other verb still runs B — and
//     `LAND_LKG=0`, `LAND_LKG_EXEC=1`, a missing record and a garbled record all fall through to B.
//
// The scratch repository mirrors the real layout (`packages/ctm/bin/land.js`,
// `packages/ctm/lib/landing...`) because lib/landing/lkg.js derives that path from its own
// `__dirname` walk; the committed `lib/landing/lkg-exec.js` is a byte copy of the real file, which is
// itself node-builtins only — that is the property under test.
//
// Hygiene (AGENTS.md): every world lives in os.tmpdir() and is removed in `after()`; the
// fixture git identity and the GIT_* scrub are inline (`tools/git-test-env.js`); no process.env is
// written at module scope; the child processes that record an LKG each get their own env.

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const lkg = require('../lib/landing/lkg');
const lkgExec = require('../lib/landing/lkg-exec');
const { landingCodeRevision } = require('../lib/landing/runner-code');

const CTM_ROOT = path.resolve(__dirname, '..');
const LAND_CLI_SOURCE = require.resolve('../bin/land.js');
const REPO_ROOT = path.resolve(CTM_ROOT, '../..');
// The scratch repositories below mirror THIS tree's layout, and lib/landing/lkg.js derives the same
// names from its own `__dirname` walk, so the layout is read from the tree's own resolvers
// (tools/lib-repo-layout.js, packages/shared/repo-root.js) rather than spelled out here.
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
// The CTM project's OWN bin directory (where lib/landing/lkg.js and runner-code.js look for land.js),
// not the repository root's bin directory: the export renames the root one (bin -> tools) and keeps
// this one, so binDirName(REPO_ROOT) would name a directory the landing code never reads.
const BIN_DIR = path.basename(path.dirname(LAND_CLI_SOURCE));
const CLI_REL = `${CTM_DIR}/${BIN_DIR}/land.js`;
const LKG_PATH = path.join(CTM_ROOT, 'lib', 'landing', 'lkg.js');
const LKG_EXEC_SOURCE = path.join(CTM_ROOT, 'lib', 'landing', 'lkg-exec.js');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Lkg Test',
  GIT_AUTHOR_EMAIL: 'landing-lkg@example.com',
  GIT_COMMITTER_NAME: 'Landing Lkg Test',
  GIT_COMMITTER_EMAIL: 'landing-lkg@example.com',
};

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

// The environment for the node children this file starts (the recording wrapper and the CLI under
// test): the same scrub, so no ambient GIT_* reaches them either.
function childEnv(extra) {
  return sanitizedGitEnv({ ...process.env, ...IDENTITY, ...(extra || {}) });
}

function runGit(cwd, args, extraEnv) {
  return spawnSync('git', args, {
    cwd,
    // Inline `sanitizedGitEnv(...)` (tools/git-test-env.js): an ambient GIT_DIR can never redirect a
    // fixture commit into a real repository (the git-spawn lint's rule).
    env: { ...sanitizedGitEnv({ ...process.env, ...IDENTITY }), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...(extraEnv || {}) },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function gitOk(cwd, args) {
  const res = runGit(cwd, args);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout.trim();
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// The CLI at commit A: it SERVES — it prints what it was asked to do and exits 0. Distinctive
// output is the whole assertion ("A ran …"), so a test can never pass on B's error text.
const LAND_A = `#!/usr/bin/env node
'use strict';
const args = process.argv.slice(2);
if (args.includes('--json')) {
  process.stdout.write(JSON.stringify({ ok: true, from: 'A', argv: args }) + '\\n');
} else {
  process.stdout.write('A ran: ' + args.join(' ') + '\\n');
}
`;

// The CLI at commit B: it keeps the re-exec line, then refuses with `repo_not_trusted`.
const LAND_B = `#!/usr/bin/env node
'use strict';
require('../lib/landing/lkg-exec').maybeReexec(process.argv, __filename);
process.stderr.write('land: error: repo_not_trusted: main is not trusted\\n');
process.exit(1);
`;

// A repository shaped like this one, with commit A in place and nothing recorded yet.
function initWorld(prefix = 'landing-lkg-') {
  const repo = path.join(mkTmp(prefix), 'repo');
  fs.mkdirSync(repo, { recursive: true });
  gitOk(repo, ['init', '-q', '-b', 'main']);
  write(path.join(repo, CTM_DIR, 'lib', 'landing', 'marker.js'), "module.exports = 'landing';\n");
  fs.copyFileSync(LKG_EXEC_SOURCE, path.join(repo, CTM_DIR, 'lib', 'landing', 'lkg-exec.js'));
  write(path.join(repo, CTM_DIR, BIN_DIR, 'land.js'), LAND_A);
  gitOk(repo, ['add', '-A']);
  gitOk(repo, ['commit', '-q', '-m', 'A: landing code that serves']);
  return repo;
}

function commitB(repo) {
  write(path.join(repo, CTM_DIR, BIN_DIR, 'land.js'), LAND_B);
  gitOk(repo, ['add', '-A']);
  gitOk(repo, ['commit', '-q', '-m', 'B: landing code that cannot serve']);
  return gitOk(repo, ['rev-parse', 'HEAD']);
}

const lkgDir = (repo) => path.join(repo, '.git', 'landing', 'lkg');
const currentFile = (repo) => path.join(lkgDir(repo), 'current.json');
const recordFor = (repo, commit) => path.join(lkgDir(repo), commit, ...CLI_REL.split('/'));

// Run the runner-side wrapper in its OWN process — `selfRevision` is captured once per process, which
// is exactly the property being exercised: each process records the code it loaded.
function runRecord(repo, extraEnv = {}) {
  const script = [
    `const lkg = require(${JSON.stringify(LKG_PATH)});`,
    "const LANDED_JOB = { id: 'job-1', state: 'landed' };",
    "const inner = async (ctx, jobs) => { process.stdout.write('inner:' + JSON.stringify(jobs) + '\\n'); return { settled: jobs }; };",
    `lkg.afterTrainLanded(inner)({ cwd: ${JSON.stringify(repo)}, root: ${JSON.stringify(path.join(repo, '.git', 'landing'))}, progress: (line) => process.stderr.write(line + '\\n') }, [LANDED_JOB])`,
    "  .then((result) => { process.stdout.write('result:' + JSON.stringify(result) + '\\n'); })",
    "  .catch((error) => { process.stderr.write('threw:' + error.message + '\\n'); process.exit(3); });",
  ].join('\n');
  return spawnSync(process.execPath, ['-e', script], { cwd: repo, env: childEnv(extraEnv), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function runLand(repo, args, extraEnv = {}) {
  return spawnSync(process.execPath, [path.join(repo, CTM_DIR, BIN_DIR, 'land.js'), ...args], {
    cwd: repo,
    // INVOCATION_ID: '' — a scratch world must never ask the host's user manager for a unit.
    env: childEnv({ INVOCATION_ID: '', LAND_WARM: '0', ...extraEnv }),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

// The recovery scenario's shape: commit A recorded, then main moved to B.
function recordedThenBroken(prefix = 'landing-lkg-world-') {
  const repo = initWorld(prefix);
  const shaA = gitOk(repo, ['rev-parse', 'HEAD']);
  const recorded = runRecord(repo, {});
  assert.strictEqual(recorded.status, 0, `the recording wrapper failed: ${recorded.stderr}`);
  const shaB = commitB(repo);
  return { repo, shaA, shaB };
}

describe('the recovery verbs run the last-known-good landing code', () => {
  test('`requeue` runs A\'s CLI from the recorded checkout, not the broken B', () => {
    const { repo, shaA } = recordedThenBroken();
    const res = runLand(repo, ['requeue', 'job-1']);
    assert.strictEqual(res.stderr, '', 'A\'s code served; no repo_not_trusted line was printed');
    assert.match(res.stdout, /^A ran: requeue job-1$/m);
    assert.strictEqual(res.status, 0);
    // …and the code that ran really is the recorded checkout.
    assert.strictEqual(gitOk(path.join(lkgDir(repo), shaA), ['rev-parse', 'HEAD']), shaA);
  });

  test('`merge --receipt ... --json` runs A\'s CLI from the recorded checkout', () => {
    const { repo } = recordedThenBroken();
    const res = runLand(repo, ['merge', '--receipt', 'om-1', '--json']);
    assert.strictEqual(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.strictEqual(payload.from, 'A');
    assert.deepStrictEqual(payload.argv, ['merge', '--receipt', 'om-1', '--json'], 'the verb and its flags are passed through verbatim');
  });

  test('a non-recovery verb still runs the CLI it was started with', () => {
    const { repo } = recordedThenBroken();
    const res = runLand(repo, ['status', '--json']);
    assert.strictEqual(res.status, 1, 'B is what ran');
    assert.match(res.stderr, /repo_not_trusted/);
    assert.strictEqual(res.stdout, '', 'A never ran');
  });

  test('LAND_LKG=0 turns the hop off, for both recovery verbs', () => {
    const { repo } = recordedThenBroken();
    for (const args of [['requeue', 'job-1'], ['merge', '--receipt', 'om-1', '--json']]) {
      const res = runLand(repo, args, { LAND_LKG: '0' });
      assert.strictEqual(res.status, 1, `LAND_LKG=0 must run B for ${args[0]}`);
      assert.match(res.stderr, /repo_not_trusted/);
      assert.strictEqual(res.stdout, '');
    }
  });

  test('LAND_LKG_EXEC=1 is never hopped again (no loop)', () => {
    const { repo } = recordedThenBroken();
    const res = runLand(repo, ['requeue', 'job-1'], { LAND_LKG_EXEC: '1' });
    assert.strictEqual(res.status, 1, 'the already-re-executed process runs itself');
    assert.match(res.stderr, /repo_not_trusted/);
  });

  test('a missing record falls through to B', () => {
    const { repo } = recordedThenBroken();
    fs.rmSync(currentFile(repo));
    const res = runLand(repo, ['requeue', 'job-1']);
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /repo_not_trusted/);
    assert.strictEqual(res.stdout, '');
  });

  test('a garbled record falls through to B', () => {
    const { repo } = recordedThenBroken();
    fs.writeFileSync(currentFile(repo), '{ this is not json');
    const res = runLand(repo, ['merge', '--receipt', 'om-1', '--json']);
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /repo_not_trusted/);
    assert.strictEqual(res.stdout, '');
  });

  test('a record whose checkout is gone falls through to B', () => {
    const { repo, shaA } = recordedThenBroken();
    fs.rmSync(path.join(lkgDir(repo), shaA), { recursive: true, force: true });
    const res = runLand(repo, ['requeue', 'job-1']);
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /repo_not_trusted/);
  });
});

describe('the runner-side record', () => {
  test('the wrapper calls the inner hook first and returns its result unchanged', () => {
    const repo = initWorld('landing-lkg-inner-');
    const res = runRecord(repo, {});
    assert.strictEqual(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split('\n');
    const landed = '[{"id":"job-1","state":"landed"}]';
    assert.strictEqual(lines[0], `inner:${landed}`, 'the inner hook ran first, exactly as before this wrapper');
    assert.strictEqual(lines[1], `result:{"settled":${landed}}`, 'its result is what the runner sees');
  });

  test('a landed train records this process\'s commit, its revision and the CLI inside the checkout', () => {
    const repo = initWorld('landing-lkg-record-');
    const sha = gitOk(repo, ['rev-parse', 'HEAD']);
    const expectedRev = landingCodeRevision(repo);
    assert.ok(expectedRev, 'the fixture repository answers a landing-code revision');

    const res = runRecord(repo, {});
    assert.strictEqual(res.status, 0, res.stderr);

    const record = JSON.parse(fs.readFileSync(currentFile(repo), 'utf8'));
    assert.strictEqual(record.commit, sha);
    assert.strictEqual(record.codeRev, expectedRev, 'the revision is the one computed AT the recorded commit');
    assert.strictEqual(record.cli, CLI_REL, 'derived from the module\'s own __dirname walk');
    assert.strictEqual(record.previous, null, 'nothing was recorded before');
    assert.match(record.at, /^\d{4}-\d{2}-\d{2}T/);
    assert.strictEqual(record.contract, 1, 'the state contract every landing state file carries');

    // The checkout is a real, detached worktree of exactly that commit, and it holds A's CLI.
    assert.strictEqual(gitOk(path.join(lkgDir(repo), sha), ['rev-parse', 'HEAD']), sha);
    assert.strictEqual(fs.readFileSync(recordFor(repo, sha), 'utf8'), LAND_A);
    assert.deepStrictEqual(lkg.readCurrent(path.join(repo, '.git', 'landing')).commit, sha);
  });

  test('a second train on the same commit is a no-op', () => {
    const repo = initWorld('landing-lkg-noop-');
    const first = runRecord(repo, {});
    assert.strictEqual(first.status, 0, first.stderr);
    const before = fs.readFileSync(currentFile(repo), 'utf8');

    const second = runRecord(repo, {});
    assert.strictEqual(second.status, 0, second.stderr);
    assert.strictEqual(second.stderr.trim(), '', 'nothing to report: the record already names this commit');
    assert.strictEqual(fs.readFileSync(currentFile(repo), 'utf8'), before, 'the record is not rewritten');
    assert.deepStrictEqual(fs.readdirSync(lkgDir(repo)).sort(), ['current.json', gitOk(repo, ['rev-parse', 'HEAD'])].sort());
  });

  test('a third distinct commit prunes to the last two checkouts', () => {
    const repo = initWorld('landing-lkg-prune-');
    const shaA = gitOk(repo, ['rev-parse', 'HEAD']);
    assert.strictEqual(runRecord(repo, {}).status, 0);
    gitOk(repo, ['commit', '-q', '--allow-empty', '-m', 'B']);
    const shaB = gitOk(repo, ['rev-parse', 'HEAD']);
    assert.strictEqual(runRecord(repo, {}).status, 0);
    gitOk(repo, ['commit', '-q', '--allow-empty', '-m', 'C']);
    const shaC = gitOk(repo, ['rev-parse', 'HEAD']);
    assert.strictEqual(runRecord(repo, {}).status, 0);

    const record = JSON.parse(fs.readFileSync(currentFile(repo), 'utf8'));
    assert.strictEqual(record.commit, shaC);
    assert.strictEqual(record.previous, shaB, 'the record names the checkout it replaced');
    assert.deepStrictEqual(fs.readdirSync(lkgDir(repo)).sort(), ['current.json', shaB, shaC].sort());
    assert.strictEqual(fs.existsSync(path.join(lkgDir(repo), shaA)), false, 'the oldest checkout is gone');
    assert.strictEqual(gitOk(path.join(lkgDir(repo), shaB), ['rev-parse', 'HEAD']), shaB, 'the previous checkout is still a live worktree');
    assert.strictEqual(gitOk(path.join(lkgDir(repo), shaC), ['rev-parse', 'HEAD']), shaC);
  });

  test('a materialize failure is REPORTed, and the inner hook\'s result is still returned', () => {
    const repo = initWorld('landing-lkg-fail-');
    const sha = gitOk(repo, ['rev-parse', 'HEAD']);
    // A FILE where the checkout must go: `git worktree add` cannot succeed, which is the one way this
    // record can fail after the inner hook has already answered.
    write(path.join(lkgDir(repo), sha), 'not a checkout\n');

    const res = runRecord(repo, {});
    assert.strictEqual(res.status, 0, `the runner must not see this failure: ${res.stderr}`);
    assert.match(res.stderr, /lkg: could not record the last-known-good landing code/);
    assert.strictEqual(res.stdout.includes('result:{"settled":[{"id":"job-1","state":"landed"}]}'), true, 'the inner result is returned unchanged');
    assert.strictEqual(fs.existsSync(currentFile(repo)), false, 'nothing was recorded');

    // The report is durable too: one metrics row, in the landing metrics journal.
    const metricsDir = path.join(repo, '.git', 'landing', 'metrics');
    const rows = fs.readdirSync(metricsDir).flatMap((name) => fs.readFileSync(path.join(metricsDir, name), 'utf8').trim().split('\n').map((line) => JSON.parse(line)));
    const reported = rows.filter((row) => row.kind === 'lkg');
    assert.strictEqual(reported.length, 1);
    assert.strictEqual(reported[0].ok, false);
    assert.strictEqual(reported[0].phase, 'record');
  });
});

describe('the shim\'s own decisions', () => {
  test('only the two recovery verbs are eligible', () => {
    assert.strictEqual(lkgExec.isRecoveryVerb(['node', 'land.js', 'requeue', 'j1']), true);
    assert.strictEqual(lkgExec.isRecoveryVerb(['node', 'land.js', 'merge', '--receipt', 'om-1', '--json']), true);
    assert.strictEqual(lkgExec.isRecoveryVerb(['node', 'land.js', 'merge', '--receipt=om-1']), true);
    for (const argv of [['status'], ['run'], ['merge', '--owner-directed', '--quote', 'x'], ['submit'], []]) {
      assert.strictEqual(lkgExec.isRecoveryVerb(['node', 'land.js', ...argv]), false, `${argv.join(' ') || '(none)'} is not a recovery verb`);
    }
  });

  test('LAND_LKG defaults to ON and reads the shared tokens', () => {
    assert.strictEqual(lkgExec.lkgEnabled({}), true);
    assert.strictEqual(lkgExec.lkgEnabled({ LAND_LKG: '1' }), true);
    assert.strictEqual(lkgExec.lkgEnabled({ LAND_LKG: '0' }), false);
    assert.strictEqual(lkgExec.lkgEnabled({ LAND_LKG: 'off' }), false);
  });

  test('a record can only name a checkout inside `<landing>/lkg/<commit>`', () => {
    const common = '/repo/.git';
    const ok = { commit: 'a'.repeat(40), cli: CLI_REL };
    assert.strictEqual(lkgExec.lkgCliForRecord(common, ok), path.join(common, 'landing', 'lkg', ok.commit, ...CLI_REL.split('/')));
    for (const record of [
      { commit: 'nope', cli: 'bin/land.js' },
      { commit: ok.commit, cli: '/etc/passwd' },
      { commit: ok.commit, cli: '../../../etc/passwd' },
      { commit: ok.commit, cli: 'bin/../..' },
      { commit: ok.commit },
      { cli: 'bin/land.js' },
      null,
      [],
    ]) {
      assert.strictEqual(lkgExec.lkgCliForRecord(common, record), null, `${JSON.stringify(record)} is not a runnable record`);
    }
  });

  test('maybeReexec never blocks a non-recovery verb, whatever the record says', () => {
    const calls = [];
    const spy = (...args) => { calls.push(args); return { status: 0 }; };
    assert.strictEqual(lkgExec.maybeReexec(['node', 'land.js', 'status'], __filename, { spawnSync: spy, env: {} }), null);
    assert.strictEqual(lkgExec.maybeReexec(['node', 'land.js', 'requeue', 'j1'], __filename, { spawnSync: spy, env: { LAND_LKG: '0' } }), null);
    assert.strictEqual(calls.length, 0, 'nothing was spawned');
  });
});
