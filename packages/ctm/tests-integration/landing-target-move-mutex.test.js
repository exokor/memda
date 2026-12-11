'use strict';
// Acceptance:
// The TARGET-MOVE mutex, and the lease-free pull that rides on it.
//
//   * `state.withMutex(root, fn, { name })` is one implementation with a named directory — the
//     queue's own `.mutex` is untouched when no name is given (every other move keeps
//     today's behaviour).
//   * the named mutex really is a cross-process mutex: a live holder blocks a second claimer until
//     it times out, a dead holder is reaped, and two processes never overlap ("a
//     train's CAS is actually in progress").
//   * `train.landTrain` — every mover of the ref, from every worktree — runs its read-check-move
//     under that mutex.
//   * `sync.defaultMoveTarget({ intent: 'pull' })` claims NO runner lease, presents `LAND_PULL_FF`
//     and waits `PULL_MOVE_MUTEX_TIMEOUT_MS` for the mutex; a mutex it cannot have is the typed
//     `landing_busy` / `target_move_in_progress` refusal. Every other intent still claims the lease
//     and still passes `LAND_TOKEN`.
//
// Every fixture is a SCRATCH repository under os.tmpdir() with the host's git config switched off
// (tools/git-test-env.js); nothing here touches this repository, its worktrees, or a real lease.

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const state = require('../lib/landing/state');
const train = require('../lib/landing/train');
const sync = require('../lib/landing/sync');
const lease = require('../lib/landing/lease');

const STATE_MODULE = path.join(__dirname, '..', 'lib', 'landing', 'state.js');
const TARGET_MOVE = train.TARGET_MOVE_MUTEX_NAME;
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Target Move Test',
  GIT_AUTHOR_EMAIL: 'landing-target-move@example.invalid',
  GIT_COMMITTER_NAME: 'Landing Target Move Test',
  GIT_COMMITTER_EMAIL: 'landing-target-move@example.invalid',
};

let tmpDirs = [];

afterEach(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

function mkTmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function childEnv() {
  return sanitizedGitEnv({ ...process.env, ...IDENTITY });
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv({ ...process.env, ...IDENTITY }), encoding: 'utf8' });
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// A scratch repository with `main` (checked out), a fast-forwardable `side` branch, and — because
// `landTrain` writes the mutex beside the landing state — a private `<common>/landing` root.
function mkRepo() {
  const dir = mkTmp('target-move-');
  git(dir, ['init', '-q', '-b', 'main', '.']);
  write(path.join(dir, 'f.txt'), 'base\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'base']);
  git(dir, ['checkout', '-qb', 'side']);
  write(path.join(dir, 's.txt'), 'side\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'side']);
  git(dir, ['checkout', '-q', 'main']);
  // The landing state directory a real repository already has (`ensureDirs`): the mutex lives inside
  // it, exactly where `landTrain` writes it.
  const root = state.landingDir(dir);
  state.ensureDirs(root);
  return { dir, root, base: revParse(dir, 'main'), side: revParse(dir, 'side') };
}

function revParse(cwd, rev) {
  return git(cwd, ['rev-parse', rev]).trim();
}

function namedMutexDir(root) {
  return path.join(root, TARGET_MOVE);
}

function stamp(dir, pid) {
  state.writeJsonAtomic(path.join(dir, 'owner.json'), { pid, since: new Date(0).toISOString() });
}

// A clock that advances 1 s per read, so a contended `withMutex` reaches its deadline in a few
// retries without the test waiting on wall time (the same helper landing-lease.test.js uses).
function steppingClock() {
  let t = 0;
  return () => (t += 1000);
}

function stagingDirs(root) {
  return fs.readdirSync(root).filter((name) => name.startsWith(state.MUTEX_STAGE_PREFIX));
}

// A child process that claims the NAMED mutex and holds it until it is killed. Both stdout lines
// are the handshake: "held" means the critical section was entered.
const HOLD_SCRIPT = [
  "const fs = require('fs');",
  `const state = require(${JSON.stringify(STATE_MODULE)});`,
  'const root = process.argv[1];',
  `state.withMutex(root, () => {`,
  "  process.stdout.write('held\\n');",
  '  for (;;) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }',
  `}, { name: ${JSON.stringify(TARGET_MOVE)}, timeoutMs: 5000 });`,
].join('\n');

function waitForLine(child, line, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 30000);
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.split('\n').includes(line)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', () => { clearTimeout(timer); reject(new Error(`the child exited before ${what}: ${out}`)); });
  });
}

describe('the named mutex (state.withMutex opts.name)', () => {
  test('defaults to the queue .mutex, and opts.name claims its own directory instead', () => {
    const root = mkTmp('mutex-named-');
    state.ensureDirs(root);

    // The default path is byte-for-byte today's: the queue's own `.mutex`, and nothing named.
    assert.strictEqual(state.mutexPath(root), path.join(root, state.MUTEX_DIRNAME));
    assert.strictEqual(state.withMutex(root, () => {
      assert.strictEqual(fs.existsSync(state.mutexPath(root)), true);
      assert.strictEqual(fs.existsSync(namedMutexDir(root)), false);
      return 'queue';
    }), 'queue');
    assert.strictEqual(fs.existsSync(state.mutexPath(root)), false);

    assert.strictEqual(state.withMutex(root, () => {
      assert.strictEqual(fs.existsSync(state.mutexPath(root)), false, 'the queue mutex is not taken');
      assert.strictEqual(fs.existsSync(namedMutexDir(root)), true);
      return 'named';
    }, { name: TARGET_MOVE }), 'named');
    assert.strictEqual(fs.existsSync(namedMutexDir(root)), false);
    assert.deepStrictEqual(stagingDirs(root), [], 'no staging directory may survive a claim');
  });

  test('the two mutexes are independent: the queue mutex can be held while a named one is claimed', () => {
    const root = mkTmp('mutex-independent-');
    state.ensureDirs(root);
    state.withMutex(root, () => {
      const inner = state.withMutex(root, () => 'moved', { name: TARGET_MOVE });
      assert.strictEqual(inner, 'moved', 'a named mutex is not blocked by an unrelated holder');
      assert.strictEqual(fs.existsSync(namedMutexDir(root)), false);
    });
  });

  test('a live holder in another process makes the named claimer time out, and never steals it', async () => {
    const root = mkTmp('mutex-live-');
    state.ensureDirs(root);
    const child = spawn(process.execPath, ['-e', HOLD_SCRIPT, root], { env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await waitForLine(child, 'held', 'the child to hold the named mutex');
      assert.strictEqual(fs.existsSync(namedMutexDir(root)), true);
      assert.throws(
        // The default 10 s timeout elapses on the injected stepping clock, never on a shortened real one.
        () => state.withMutex(root, () => 'never', { name: TARGET_MOVE, now: steppingClock() }),
        (error) => {
          assert.strictEqual(error.code, 'mutex_timeout');
          assert.match(error.message, /target-move\.mutex/);
          return true;
        },
      );
      // The holder is untouched: its own stamp is still there and still names its pid.
      assert.strictEqual(state.readJsonSafe(path.join(namedMutexDir(root), 'owner.json')).pid, child.pid);
    } finally {
      const exited = new Promise((resolve) => child.on('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }

    // ... and once that holder is dead (the pid is reaped, so it is really gone), the next claimer
    // reaps the stale stamp and takes the mutex.
    assert.strictEqual(state.withMutex(root, () => 'reaped', { name: TARGET_MOVE }), 'reaped');
    assert.strictEqual(fs.existsSync(namedMutexDir(root)), false);
    assert.deepStrictEqual(stagingDirs(root), []);
  });

  test('a dead holder stamp is reaped on the named path too', () => {
    const root = mkTmp('mutex-dead-');
    state.ensureDirs(root);
    fs.mkdirSync(namedMutexDir(root));
    // pid 2^22 is above the macOS/Linux default pid_max, so the injected kill reports ESRCH
    // host-independently (the same convention landing-lease.test.js uses).
    stamp(namedMutexDir(root), 4194304);
    const claim = (kill) => state.withMutex(root, () => 'ok', { name: TARGET_MOVE, kill, now: steppingClock() });
    const esrch = () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error; };
    assert.strictEqual(claim(esrch), 'ok');
    assert.strictEqual(fs.existsSync(namedMutexDir(root)), false);
    assert.deepStrictEqual(stagingDirs(root), []);

    // A LIVE stamp is never reaped, however long the caller waits.
    fs.mkdirSync(namedMutexDir(root));
    stamp(namedMutexDir(root), process.pid);
    assert.throws(() => claim(), (error) => error.code === 'mutex_timeout');
    assert.strictEqual(fs.existsSync(namedMutexDir(root)), true);
  });
});

// --- the mutex every ref move serialises on -------------------------------------------------------

describe('train.landTrain runs under the target-move mutex', () => {
  test('a held target-move mutex refuses the move with mutex_timeout, and the ref does not move', () => {
    const repo = mkRepo();
    fs.mkdirSync(namedMutexDir(repo.root));
    stamp(namedMutexDir(repo.root), process.pid);

    assert.throws(
      () => train.landTrain(repo.dir, 'main', repo.side, repo.base, { moveMutex: { now: steppingClock() } }),
      (error) => {
        assert.strictEqual(error.code, 'mutex_timeout');
        return true;
      },
    );
    assert.strictEqual(revParse(repo.dir, 'refs/heads/main'), repo.base, 'a refused move leaves the target alone');
    fs.rmSync(namedMutexDir(repo.root), { recursive: true, force: true });
  });

  test('a stale (dead-pid) holder is reaped and the move proceeds', () => {
    const repo = mkRepo();
    fs.mkdirSync(namedMutexDir(repo.root));
    stamp(namedMutexDir(repo.root), 4194304);

    const moved = train.landTrain(repo.dir, 'main', repo.side, repo.base, {
      moveMutex: { kill: () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error; } },
    });
    assert.strictEqual(moved.sha, repo.side);
    assert.strictEqual(revParse(repo.dir, 'refs/heads/main'), repo.side);
    assert.strictEqual(fs.existsSync(namedMutexDir(repo.root)), false, 'the mutex is released after the move');
    assert.deepStrictEqual(stagingDirs(repo.root), []);
  });

  test('the mutex is released even when the move throws (the refusal is not a lockout)', () => {
    const repo = mkRepo();
    assert.throws(() => train.landTrain(repo.dir, 'main', repo.side, 'f'.repeat(40)), (error) => {
      assert.strictEqual(error.code, 'cas_lost');
      return true;
    });
    assert.strictEqual(fs.existsSync(namedMutexDir(repo.root)), false, 'no lock survives a refused move');
    // ... and the next move is not blocked by it.
    assert.strictEqual(train.landTrain(repo.dir, 'main', repo.side, repo.base).sha, repo.side);
  });
});

// --- the lease-free pull --------------------------------------------------

describe('sync.defaultMoveTarget intent handling', () => {
  test('intent "pull" claims no lease, presents LAND_PULL_FF, and waits the pull mutex timeout', (t) => {
    const repo = mkRepo();
    t.mock.method(train, 'landTrain', () => { throw new Error('controlled move failure'); });

    assert.throws(
      () => sync.defaultMoveTarget(repo.dir, { target: 'main', to: repo.side, from: repo.base, intent: 'pull' }),
      /controlled move failure/,
    );
    assert.strictEqual(train.landTrain.mock.calls.length, 1);
    const [cwd, target, to, from, opts] = train.landTrain.mock.calls[0].arguments;
    assert.strictEqual(cwd, repo.dir);
    assert.deepStrictEqual([target, to, from], ['main', repo.side, repo.base]);
    assert.deepStrictEqual(opts.env, { LAND_PULL_FF: '1' }, 'the pull presents the pull flag and no token');
    assert.strictEqual(opts.env.LAND_TOKEN, undefined, 'a pull holds no lease, so it presents no token');
    assert.strictEqual(opts.env.LAND_ALLOW_MANUAL, undefined, 'the pull never uses the manual bypass');
    assert.strictEqual(opts.moveMutex.timeoutMs, sync.PULL_MOVE_MUTEX_TIMEOUT_MS);
    // Nothing was claimed: the repository's own lease is still free for a runner to take.
    assert.strictEqual(lease.read(repo.root), null, 'a pull claims no lease');
  });

  test('intent "pull" maps a mutex it cannot have to landing_busy/target_move_in_progress', (t) => {
    const repo = mkRepo();
    const busy = new Error('timed out after 30000ms waiting for .target-move.mutex');
    busy.code = 'mutex_timeout';
    t.mock.method(train, 'landTrain', () => { throw busy; });

    assert.throws(
      () => sync.defaultMoveTarget(repo.dir, { target: 'main', to: repo.side, from: repo.base, intent: 'pull' }),
      (error) => {
        assert.strictEqual(error.code, 'landing_busy');
        assert.strictEqual(error.reason, 'target_move_in_progress');
        assert.strictEqual(error.target, 'main');
        assert.match(error.message, /a landing train is moving main right now/);
        return true;
      },
    );
    assert.strictEqual(lease.read(repo.root), null, 'a refused pull claims no lease either');
  });

  test('every other intent keeps today\'s lease claim, its token and its refusal', (t) => {
    const repo = mkRepo();
    t.mock.method(train, 'landTrain', () => { throw new Error('controlled move failure'); });

    // A live lease held by this process: the non-pull move is refused exactly as before.
    const owner = lease.claim(repo.root);
    assert.ok(owner);
    try {
      assert.throws(
        () => sync.defaultMoveTarget(repo.dir, { target: 'main', to: repo.side, from: repo.base }),
        (error) => error.code === 'landing_busy',
      );
      assert.throws(
        () => sync.defaultMoveTarget(repo.dir, { target: 'main', to: repo.side, from: repo.base, intent: 'land' }),
        (error) => error.code === 'landing_busy',
      );
      assert.strictEqual(train.landTrain.mock.calls.length, 0, 'a refused move never calls landTrain');
      assert.strictEqual(lease.read(repo.root).token, owner.token, 'the existing owner is unchanged');
    } finally {
      lease.release(repo.root, owner.token);
    }

    // With the lease free, the land intent claims it and presents its token.
    assert.throws(
      () => sync.defaultMoveTarget(repo.dir, { target: 'main', to: repo.side, from: repo.base }),
      /controlled move failure/,
    );
    const opts = train.landTrain.mock.calls[0].arguments[4];
    assert.match(opts.env.LAND_TOKEN, /^[0-9a-f]+$/);
    assert.strictEqual(opts.env.LAND_PULL_FF, undefined, 'only a pull presents LAND_PULL_FF');
    assert.strictEqual(opts.env.LAND_ALLOW_MANUAL, undefined);
    assert.strictEqual(lease.read(repo.root), null, 'the land path releases its own lease');
  });
});
