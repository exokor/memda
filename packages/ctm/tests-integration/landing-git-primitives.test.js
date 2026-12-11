'use strict';
// Acceptance:
// the git probes as assertions over lib/landing/git.js.
//   mergeTree with/without a merge driver
//   casUpdateRef is a compare-and-swap
//   ffCheckedOut refuses an overlapping dirty target without modifying it
//   No GIT_* variable survives into a git.js child env
//   plus snapshotCommit (temp index, real index untouched) and mergeTree/commitTree.

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const { GIT_CONTEXT_ENV_KEYS, sanitizedGitEnv } = require('../../../tools/git-test-env');
const { waitFor } = require('../../../tools/wait-for');
const gitLib = require('../lib/landing/git');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Test',
  GIT_AUTHOR_EMAIL: 'landing-test@example.com',
  GIT_COMMITTER_NAME: 'Landing Test',
  GIT_COMMITTER_EMAIL: 'landing-test@example.com',
};

// Host /etc/gitconfig may install hooks for every repo on the machine,
// and the runner's hermetic env points GIT_CONFIG_GLOBAL at /dev/null, so fixtures carry their
// own identity in the repo-local config and never read system/global config.
function run(cwd, args, opts = {}) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      ...(opts.env || {}),
    },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

let tmpDirs = [];
let savedGvEnv = null;

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

// A scratch repo: `main` + two branches that append different lines to count.txt.
function mkRepo() {
  const dir = mkTmp('landing-git-');
  run(dir, ['init', '-q', '-b', 'main', '.']);
  run(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  run(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  fs.writeFileSync(path.join(dir, 'count.txt'), '10\n');
  fs.writeFileSync(path.join(dir, 'code.js'), 'base\n');
  run(dir, ['add', '-A']);
  run(dir, ['commit', '-qm', 'base']);
  run(dir, ['checkout', '-qb', 'a']);
  fs.writeFileSync(path.join(dir, 'count.txt'), '10\n12\n');
  run(dir, ['commit', '-qam', 'a: append 12']);
  run(dir, ['checkout', '-q', 'main']);
  run(dir, ['checkout', '-qb', 'b']);
  fs.writeFileSync(path.join(dir, 'count.txt'), '10\n15\n');
  run(dir, ['commit', '-qam', 'b: append 15']);
  run(dir, ['checkout', '-q', 'main']);
  return dir;
}

before(() => {
  // Export every scrubbed name in THIS process, so "the child env has none of them" is a
  // real property and not an accident of the runner having already stripped them.
  savedGvEnv = {};
  for (const key of GIT_CONTEXT_ENV_KEYS) savedGvEnv[key] = process.env[key];
  for (const key of GIT_CONTEXT_ENV_KEYS) process.env[key] = `/tmp/leaked-${key}`;
});

after(() => {
  for (const [key, value] of Object.entries(savedGvEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedGvEnv = null;
});

afterEach(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

describe('mergeTree', () => {
  test('without a merge driver the conflicting path is reported', () => {
    const dir = mkRepo();
    const result = gitLib.mergeTree(dir, 'a', 'b');
    assert.match(result.tree, /^[0-9a-f]{40}$/);
    assert.deepStrictEqual(result.conflicts, ['count.txt']);
  });

  test('with a domain merge driver the merge is clean and deterministic', () => {
    const dir = mkRepo();
    // Repo-local driver registration: git does not read merge.*.driver from the tree.
    run(dir, ['config', 'merge.sum.name', 'sum']);
    run(dir, ['config', 'merge.sum.driver', 'cp %B %A']);
    fs.writeFileSync(path.join(dir, '.gitattributes'), 'count.txt merge=sum\n');
    run(dir, ['add', '.gitattributes']);
    run(dir, ['commit', '-qm', 'count.txt uses the sum driver']);
    const base = run(dir, ['rev-parse', 'HEAD']).trim();
    const result = gitLib.mergeTree(dir, 'a', 'b');
    assert.deepStrictEqual(result.conflicts, []);
    assert.match(result.tree, /^[0-9a-f]{40}$/);
    // `cp %B %A` resolves to ours-side content, proving the driver really ran.
    const content = run(dir, ['cat-file', '-p', `${result.tree}:count.txt`]);
    assert.strictEqual(content, '10\n15\n');
    // The driver also runs through merge-tree on top of the driver commit.
    const other = gitLib.mergeTree(dir, base, 'a');
    assert.deepStrictEqual(other.conflicts, []);
  });

  test('commitTree builds the documented train commit from the merge-tree output', () => {
    const dir = mkRepo();
    const base = run(dir, ['rev-parse', 'main']).trim();
    const tip = run(dir, ['rev-parse', 'b']).trim();
    const { tree } = gitLib.mergeTree(dir, 'a', base);
    const sha = gitLib.commitTree(dir, tree, [base, tip], 'land(b): test');
    const parents = run(dir, ['rev-list', '--parents', '-n', '1', sha]).trim().split(' ');
    assert.deepStrictEqual(parents, [sha, base, tip]);
    assert.strictEqual(run(dir, ['rev-parse', `${sha}^{tree}`]).trim(), tree);
  });
});

// --- merge-tree never runs IN a worktree ---------------------------------------------------
//
// git's external merge driver (`ll-merge.c`'s `ll_ext_merge`) writes its three inputs -- %O, %A, %B
// -- as RELATIVE `.merge_file_XXXXXX` names and unlinks them only after the driver returns. Relative
// means "in the git process's cwd", and git chdir's to the WORKTREE TOP LEVEL before forking the
// driver, so a `merge-tree` whose git dies mid-driver leaves all three files in that worktree's
// root. That is the `gate_dirtied_tree` shape this file pins.
//
// Both halves of the fix are pinned here: the driver must still RUN (the scratch cwd is paired with
// `--git-dir` + the worktree's top-level attributes file), and nothing may land in a worktree.
describe('mergeTree leaves no driver temp files in a worktree', () => {
  const leakFiles = (dir) => {
    try {
      return fs.readdirSync(dir).filter((name) => name.startsWith('.merge_file_')).sort();
    } catch (error) {
      return [`<unreadable: ${error.code}>`];
    }
  };

  // A repo whose `ledger.json` is routed to a custom driver, with `a` and `b` both editing it --
  // the shape of the real `.gitattributes` + `merge.ledger-*.driver` arrangement.
  function mkDriverRepo(driverSource) {
    const driverDir = mkTmp('landing-git-driver-bin-');
    const driver = path.join(driverDir, 'driver.js');
    fs.writeFileSync(driver, driverSource);
    const dir = mkTmp('landing-git-driver-repo-');
    run(dir, ['init', '-q', '-b', 'main', '.']);
    run(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
    run(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
    run(dir, ['config', 'merge.ledger.name', 'ledger (test)']);
    run(dir, ['config', 'merge.ledger.driver', `node "${driver}" %O %A %B`]);
    fs.writeFileSync(path.join(dir, '.gitattributes'), 'ledger.json merge=ledger\n');
    fs.writeFileSync(path.join(dir, 'ledger.json'), '{"a":1}\n');
    run(dir, ['add', '-A']);
    run(dir, ['commit', '-qm', 'base']);
    run(dir, ['checkout', '-qb', 'a']);
    fs.writeFileSync(path.join(dir, 'ledger.json'), '{"a":1,"b":2}\n');
    run(dir, ['commit', '-qam', 'a: add b']);
    run(dir, ['checkout', '-q', 'main']);
    run(dir, ['checkout', '-qb', 'b']);
    fs.writeFileSync(path.join(dir, 'ledger.json'), '{"a":1,"c":3}\n');
    run(dir, ['commit', '-qam', 'b: add c']);
    run(dir, ['checkout', '-q', 'main']);
    return { dir, driver };
  }

  const COMPOSING_DRIVER = [
    "'use strict';",
    "const fs = require('fs');",
    "fs.writeFileSync(process.argv[3], '{\"a\":1,\"b\":2,\"c\":3}\\n');",
    '',
  ].join('\n');

  // The driver records the cwd git handed it: that cwd IS where git creates `.merge_file_*`, so it
  // is the assertion that a merge-tree ran outside a worktree -- no kill needed.
  function cwdRecordingDriver(cwdLog) {
    return [
      "'use strict';",
      "const fs = require('fs');",
      `fs.appendFileSync(${JSON.stringify(cwdLog)}, process.cwd() + '\\n');`,
      "fs.writeFileSync(process.argv[3], '{\"a\":1,\"b\":2,\"c\":3}\\n');",
      '',
    ].join('\n');
  }

  function assertDriverRanOutside(root, cwdLog) {
    const seen = fs.readFileSync(cwdLog, 'utf8').split('\n').filter(Boolean);
    assert.ok(seen.length > 0, 'the merge driver should have run');
    const real = fs.realpathSync(root);
    for (const cwd of seen) {
      assert.ok(!(cwd === real || cwd.startsWith(`${real}${path.sep}`)), `the driver ran inside the worktree: ${cwd}`);
    }
  }

  function sleepingDriver(marker) {
    return [
      "'use strict';",
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(marker)}, 'started\\n');`,
      "setTimeout(() => { fs.writeFileSync(process.argv[3], '{\"a\":1,\"b\":2,\"c\":3}\\n'); }, 60000);",
      '',
    ].join('\n');
  }

  test('a driver-backed merge still runs the driver and writes nothing into the worktree', () => {
    const cwdLog = path.join(mkTmp('landing-git-driver-cwd-'), 'driver-cwd.txt');
    const { dir } = mkDriverRepo(cwdRecordingDriver(cwdLog));
    const result = gitLib.mergeTree(dir, 'a', 'b');
    assert.match(result.tree, /^[0-9a-f]{40}$/);
    assert.deepStrictEqual(result.conflicts, []);
    // The driver really ran: its output is what the merged tree carries. (Dropping the attributes
    // would silently turn every ledger merge into a textual conflict.)
    assert.strictEqual(run(dir, ['cat-file', '-p', `${result.tree}:ledger.json`]), '{"a":1,"b":2,"c":3}\n');
    assertDriverRanOutside(dir, cwdLog);
    assert.deepStrictEqual(leakFiles(dir), []);
    assert.deepStrictEqual(leakFiles(process.cwd()), []);
  });

  test('a git killed while its driver runs leaves nothing in the worktree root', async () => {
    const scriptDir = mkTmp('landing-git-killer-');
    const marker = path.join(scriptDir, 'driver-started');
    const { dir } = mkDriverRepo(sleepingDriver(marker));
    // The killed process must be the one that SPAWNS git (mergeTree is synchronous), so the real
    // helper is driven through a child that the test kills mid-merge -- exactly what a CTM restart
    // or a runner death does to the landing runner.
    const script = path.join(scriptDir, 'merge-tree-under-test.js');
    fs.writeFileSync(script, [
      "'use strict';",
      `const gitLib = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'landing', 'git.js'))});`,
      'gitLib.mergeTree(process.argv[2], process.argv[3], process.argv[4]);',
      '',
    ].join('\n'));

    const child = spawn(process.execPath, [script, dir, 'a', 'b'], { detached: true, stdio: 'ignore' });
    try {
      await waitFor(() => fs.existsSync(marker), { timeoutMs: 30000, label: 'the ledger driver to start' });
      // Mid-merge: git has written %O/%A/%B and is waiting for the driver to return.
      assert.deepStrictEqual(leakFiles(dir), [], 'a live merge-tree must not write into the worktree');
    } finally {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        /* expected: the child exited on its own before the kill (only then is there nothing to kill) */
      }
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => child.once('exit', resolve));
      }
    }
    // The incident shape: the process group died mid-driver, so git never unlinked its temp files.
    assert.deepStrictEqual(leakFiles(dir), [], 'a killed merge-tree must not leave .merge_file_* in the worktree');
  });
});

describe('casUpdateRef', () => {
  test('a stale old value throws cas_lost and leaves the ref unchanged', () => {
    const dir = mkRepo();
    const current = run(dir, ['rev-parse', 'refs/heads/main']).trim();
    const target = run(dir, ['rev-parse', 'refs/heads/a']).trim();
    const stale = run(dir, ['rev-parse', 'refs/heads/b']).trim();
    assert.throws(() => gitLib.casUpdateRef(dir, 'refs/heads/main', target, stale), (error) => {
      assert.strictEqual(error.code, 'cas_lost');
      assert.strictEqual(error.expected, stale);
      assert.strictEqual(error.current, current);
      return true;
    });
    assert.strictEqual(run(dir, ['rev-parse', 'refs/heads/main']).trim(), current);
  });

  test('the current value succeeds (the CAS wins)', () => {
    const dir = mkRepo();
    const current = run(dir, ['rev-parse', 'refs/heads/main']).trim();
    const target = run(dir, ['rev-parse', 'refs/heads/a']).trim();
    assert.strictEqual(gitLib.casUpdateRef(dir, 'refs/heads/main', target, current), true);
    assert.strictEqual(run(dir, ['rev-parse', 'refs/heads/main']).trim(), target);
  });
});

describe('ffCheckedOut', () => {
  test('an overlapping dirty file blocks and nothing is modified', () => {
    const dir = mkRepo();
    // Detach the scratch repo's own worktree so `main` is checked out exactly once — in the
    // linked worktree, which is the situation the queue lands into (the target is checked
    // out in a worktree W).
    run(dir, ['checkout', '-q', '--detach']);
    const checkout = mkTmp('landing-wt-');
    run(dir, ['worktree', 'add', '-q', checkout, 'main']);
    fs.writeFileSync(path.join(checkout, 'code.js'), 'dirty local edit\n');
    const statusBefore = run(checkout, ['status', '--porcelain=v1']);
    const bytesBefore = fs.readFileSync(path.join(checkout, 'code.js'));
    const mainSha = run(dir, ['rev-parse', 'refs/heads/main']).trim();

    run(dir, ['checkout', '-q', '-b', 'touches-code', 'a']);
    fs.writeFileSync(path.join(dir, 'code.js'), 'from the branch\n');
    run(dir, ['commit', '-qam', 'edit code.js']);
    const tip = run(dir, ['rev-parse', 'touches-code']).trim();
    assert.notStrictEqual(mainSha, tip);
    assert.strictEqual(gitLib.isAncestor(dir, mainSha, tip), true, 'the incoming commit must be a valid ff');

    assert.throws(() => gitLib.ffCheckedOut(checkout, tip), (error) => {
      assert.strictEqual(error.code, 'target_dirty');
      assert.deepStrictEqual(error.paths, ['code.js']);
      return true;
    });
    assert.strictEqual(run(checkout, ['status', '--porcelain=v1']), statusBefore);
    assert.deepStrictEqual(fs.readFileSync(path.join(checkout, 'code.js')), bytesBefore);
    assert.strictEqual(run(checkout, ['rev-parse', 'HEAD']).trim(), mainSha);
  });

  test('an unrelated dirty file does not block the fast-forward and is preserved', () => {
    const dir = mkRepo();
    run(dir, ['checkout', '-q', '--detach']);
    const checkout = mkTmp('landing-wt-');
    run(dir, ['worktree', 'add', '-q', checkout, 'main']);
    fs.writeFileSync(path.join(checkout, 'code.js'), 'unrelated dirty edit\n');
    run(dir, ['checkout', '-q', '-b', 'dirty-unrelated', 'a']);
    fs.writeFileSync(path.join(dir, 'count.txt'), '10\n12\nplus\n');
    run(dir, ['commit', '-qam', 'edit count.txt']);
    const tip = run(dir, ['rev-parse', 'dirty-unrelated']).trim();

    const result = gitLib.ffCheckedOut(checkout, tip);
    assert.strictEqual(result.sha, tip);
    assert.strictEqual(run(checkout, ['rev-parse', 'HEAD']).trim(), tip);
    assert.strictEqual(fs.readFileSync(path.join(checkout, 'code.js'), 'utf8'), 'unrelated dirty edit\n');
    assert.match(run(checkout, ['status', '--porcelain=v1']), /^ M code\.js$/m);
  });
});

describe('scrubbed child env', () => {
  test('SCRUBBED_ENV equals tools/git-test-env.js GIT_CONTEXT_ENV_KEYS', () => {
    assert.deepStrictEqual([...gitLib.SCRUBBED_ENV], [...GIT_CONTEXT_ENV_KEYS]);
  });

  test('childEnv() carries none of the exported GIT_* variables', () => {
    for (const key of GIT_CONTEXT_ENV_KEYS) {
      assert.strictEqual(process.env[key], `/tmp/leaked-${key}`, `${key} must be exported by the test process`);
    }
    const env = gitLib.childEnv();
    const dumped = execFileSync('env', [], { env, encoding: 'utf8' });
    for (const key of GIT_CONTEXT_ENV_KEYS) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(env, key), false, `${key} leaked into childEnv()`);
      assert.strictEqual(new RegExp(`^${key}=`, 'm').test(dumped), false, `${key} leaked into the spawned child`);
    }
    // ...and the scrub is per-call, not a mutation of process.env.
    assert.strictEqual(process.env.GIT_DIR, '/tmp/leaked-GIT_DIR');
  });

  test('a git child spawned through git.js ignores a leaked GIT_DIR', () => {
    const dir = mkRepo();
    // A leaked GIT_DIR pointing at a nonexistent repo would make every plain git call fail.
    assert.strictEqual(process.env.GIT_DIR, '/tmp/leaked-GIT_DIR');
    assert.strictEqual(gitLib.revParse(dir, 'HEAD'), run(dir, ['rev-parse', 'HEAD']).trim());
    assert.strictEqual(gitLib.commonDir(dir), fs.realpathSync(path.join(dir, '.git')));
  });
});

describe('commonDir memoization', () => {
  test('a linked worktree resolves to the main repo common dir, and repeat calls agree', () => {
    const dir = mkRepo();
    const linked = path.join(mkTmp('landing-git-linked-'), 'wt');
    run(dir, ['worktree', 'add', '-q', linked, 'a']);
    const expected = fs.realpathSync(path.join(dir, '.git'));
    assert.strictEqual(gitLib.commonDir(linked), expected);
    assert.strictEqual(gitLib.commonDir(linked), expected, 'the memoized answer is the same answer');
    assert.strictEqual(gitLib.commonDir(dir), expected);
  });

  test('a failed lookup is not cached: a directory that becomes a repo resolves afterwards', () => {
    const dir = mkTmp('landing-git-not-yet-');
    assert.throws(() => gitLib.commonDir(dir), (error) => error.code === 'git_failed');
    run(dir, ['init', '-q', '-b', 'main', '.']);
    assert.strictEqual(gitLib.commonDir(dir), fs.realpathSync(path.join(dir, '.git')));
  });
});

describe('snapshotCommit', () => {
  test('captures tracked edits and untracked-not-ignored files without touching the real index', () => {
    const dir = mkRepo();
    fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\n');
    run(dir, ['add', '.gitignore']);
    run(dir, ['commit', '-qm', 'ignore ignored.txt']);
    fs.writeFileSync(path.join(dir, 'count.txt'), '10\nmodified\n');
    fs.writeFileSync(path.join(dir, 'untracked-new.txt'), 'new\n');
    fs.writeFileSync(path.join(dir, 'ignored.txt'), 'must not be snapshotted\n');

    const indexFile = path.join(dir, '.git', 'index');
    const indexBefore = fs.readFileSync(indexFile);
    const statBefore = fs.statSync(indexFile);

    const sha = gitLib.snapshotCommit(dir, { message: 'snapshot for test' });

    assert.strictEqual(fs.existsSync(path.join(dir, '.git', 'index.lock')), false, 'no index.lock may be created');
    assert.deepStrictEqual(fs.readFileSync(indexFile), indexBefore, 'the real index bytes must not change');
    assert.strictEqual(fs.statSync(indexFile).mtimeMs, statBefore.mtimeMs, 'the real index mtime must not change');

    const tree = run(dir, ['ls-tree', '-r', '--name-only', sha]);
    assert.match(tree, /^count\.txt$/m);
    assert.match(tree, /^untracked-new\.txt$/m);
    assert.strictEqual(/^ignored\.txt$/m.test(tree), false);
    assert.strictEqual(run(dir, ['rev-parse', `${sha}^`]).trim(), run(dir, ['rev-parse', 'HEAD']).trim());
    assert.strictEqual(run(dir, ['cat-file', '-p', `${sha}:count.txt`]), '10\nmodified\n');
    // The worktree is untouched: the same dirty state is still there.
    assert.match(run(dir, ['status', '--porcelain=v1']), /^ M count\.txt$/m);
  });
});

describe('read-only helpers', () => {
  test('isAncestor and revParseOrNull behave as documented', () => {
    const dir = mkRepo();
    const base = run(dir, ['rev-parse', 'main']).trim();
    const tip = run(dir, ['rev-parse', 'a']).trim();
    assert.strictEqual(gitLib.isAncestor(dir, base, tip), true);
    assert.strictEqual(gitLib.isAncestor(dir, tip, base), false);
    assert.strictEqual(gitLib.revParseOrNull(dir, 'refs/heads/nope'), null);
    assert.strictEqual(gitLib.revParse(dir, 'refs/heads/main'), base);
    assert.throws(() => gitLib.revParse(dir, 'refs/heads/nope'), (error) => error.code === 'git_failed');
  });

  test('a failing git command raises git_failed with the argv attached', () => {
    const dir = mkRepo();
    assert.throws(() => gitLib.git(dir, ['cat-file', '-p', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef']), (error) => {
      assert.strictEqual(error.code, 'git_failed');
      assert.deepStrictEqual(error.args, ['cat-file', '-p', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef']);
      return true;
    });
  });

  test('toplevel resolves the worktree root and refuses outside a repository', () => {
    const dir = mkRepo();
    assert.strictEqual(gitLib.toplevel(dir), fs.realpathSync(dir));
    const outside = mkTmp('landing-norepo-');
    assert.strictEqual(gitLib.isGitRepo(outside), false);
    assert.throws(() => gitLib.toplevel(outside), (error) => {
      assert.strictEqual(error.code, 'not_a_repo');
      return true;
    });
  });
});
