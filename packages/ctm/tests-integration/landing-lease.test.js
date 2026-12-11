'use strict';
// The runner lease and the on-disk state primitives.
//  two processes racing claim() for 200 rounds -> exactly one holder per round
//  a SIGKILLed holder is reaped on ESRCH; a live holder with a stale heartbeat never is
//   plus heartbeat/release/reap-if-dead edge cases and lib/landing/state.js primitives.

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const lease = require('../lib/landing/lease');
const state = require('../lib/landing/state');

const RACE_ROUNDS = 200;
const MUTEX_ROUNDS = 100;
const RACE_CHILD = path.join(__dirname, 'fixtures', 'landing', 'lease-race-child.js');
const LEASE_MODULE = path.join(__dirname, '..', 'lib', 'landing', 'lease.js');
const STATE_MODULE = path.join(__dirname, '..', 'lib', 'landing', 'state.js');
// What a real `land run --once` process looks like on the command line (pid-reuse probe).
const LAND_COMMAND = `node ${path.join(__dirname, '..', 'bin', 'land.js')} run --once`;

let tmpDirs = [];

function mkRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-lease-'));
  tmpDirs.push(dir);
  state.ensureDirs(dir);
  return dir;
}

function childEnv() {
  const env = sanitizedGitEnv({ ...process.env });
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Staging directories a mutex claim may leave behind (a killed claim, or a missing cleanup).
function stagingDirs(root) {
  return fs.readdirSync(root).filter((name) => name.startsWith(state.MUTEX_STAGE_PREFIX));
}

// Poll for a set of files with a hard bound (never an unbounded watcher).
function waitForFiles(files, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (files.every((file) => fs.existsSync(file))) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    sleepSync(1);
  }
}

afterEach(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

// A clock that advances 1 s per read, so withMutex reaches its default 10 s deadline after a few
// retries without the test waiting on wall time.
function steppingClock() {
  let t = 0;
  return () => (t += 1000);
}

describe('two-process claim race', () => {
  test(`${RACE_ROUNDS} rounds: exactly one holder per round, token verified on disk`, async () => {
    const root = mkRoot();
    const syncDir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-race-sync-'));
    tmpDirs.push(syncDir);
    const ids = ['A', 'B'];
    const children = ids.map((id) => {
      const child = spawn(process.execPath, [RACE_CHILD, root, id, String(RACE_ROUNDS), syncDir, ids.find((other) => other !== id)], {
        env: childEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      const sink = { out: '', err: '' };
      child.stdout.on('data', (chunk) => { sink.out += chunk; });
      child.stderr.on('data', (chunk) => { sink.err += chunk; });
      return { id, child, sink };
    });

    for (let round = 1; round <= RACE_ROUNDS; round += 1) {
      fs.writeFileSync(path.join(syncDir, `r${round}.go`), 'go');
      waitForFiles(ids.map((id) => path.join(syncDir, `r${round}.${id}.done`)), 30000, `round ${round} acks`);
      assert.strictEqual(lease.read(root), null, `round ${round} must leave the lease free`);
    }

    const codes = await Promise.all(children.map(({ child }) => new Promise((resolve) => {
      child.on('exit', (code) => resolve(code));
    })));
    codes.forEach((code, index) => {
      assert.strictEqual(code, 0, `child ${ids[index]} exited ${code}: ${children[index].sink.err}`);
    });

    const reports = children.map(({ id, sink }) => {
      const lines = sink.out.trim().split('\n').filter(Boolean);
      assert.strictEqual(lines.length, 1, `child ${id} must print exactly one report line`);
      return JSON.parse(lines[0]);
    });
    assert.strictEqual(reports[0].length, RACE_ROUNDS);
    assert.strictEqual(reports[1].length, RACE_ROUNDS);

    const byId = new Map(reports.map((report) => [report[0].id, report]));
    for (let round = 1; round <= RACE_ROUNDS; round += 1) {
      const entries = reports.map((report) => report[round - 1]);
      const holders = entries.filter((entry) => entry.claimed);
      const context = `round ${round}: ${JSON.stringify(entries)}`;
      assert.strictEqual(holders.length, 1, `exactly one holder expected — ${context}`);
      assert.deepStrictEqual(holders[0].violations, [], context);
      assert.strictEqual(holders[0].token.length, 32, context);
      // "verified by token on disk": the winner's O_EXCL token file is the round's only holder...
      const published = fs.readFileSync(path.join(syncDir, `r${round}.token`), 'utf8');
      assert.strictEqual(published, holders[0].token, context);
      // ...and the loser, attempting while the winner still held, saw exactly that token.
      const loser = entries.find((entry) => !entry.claimed);
      assert.strictEqual(loser.token, null, context);
      assert.strictEqual(loser.winnerToken, holders[0].token, context);
      assert.deepStrictEqual(loser.violations, [], context);
      assert.strictEqual(holders[0].freeAfterRound, true, context);
    }
    assert.strictEqual(lease.read(root), null, 'the lease must be free after the last round');
    assert.strictEqual(byId.size, 2);
  });
});

describe('dead-holder reaping', () => {
  test('a SIGKILLed holder is reaped by the next claimant', async () => {
    const root = mkRoot();
    const script = [
      `const lease = require(${JSON.stringify(LEASE_MODULE)});`,
      `const record = lease.claim(${JSON.stringify(root)}, { jobId: 'killed' });`,
      'process.stdout.write(JSON.stringify(record) + "\\n");',
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const child = spawn(process.execPath, ['-e', script], { env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8');
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 15000;
      const tick = setInterval(() => {
        if (out.includes('\n')) { clearInterval(tick); resolve(); return; }
        if (Date.now() > deadline) { clearInterval(tick); reject(new Error(`holder never claimed: ${out}`)); }
      }, 5);
    });
    const held = JSON.parse(out.trim());
    assert.strictEqual(held.jobId, 'killed');
    assert.strictEqual(lease.read(root).token, held.token);

    child.kill('SIGKILL');
    const exit = await new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    assert.strictEqual(exit.signal, 'SIGKILL');
    assert.throws(() => process.kill(held.pid, 0), (error) => error.code === 'ESRCH');

    const next = lease.claim(root, { jobId: 'after-kill' });
    assert.ok(next, 'the next claimant must get the lease of the killed holder');
    assert.strictEqual(next.jobId, 'after-kill');
    assert.notStrictEqual(next.token, held.token);
    assert.strictEqual(lease.read(root).token, next.token);
    assert.strictEqual(lease.release(root, next.token), true);
  });

  test('a live holder with a heartbeat older than 3x is never reaped', () => {
    const root = mkRoot();
    const record = lease.claim(root, { jobId: 'live' });
    assert.ok(record);
    const now = Date.now();
    const aged = { ...record, heartbeatAt: new Date(now - 4 * lease.LAND_HEARTBEAT_MS).toISOString() };
    state.writeJsonAtomic(lease.leasePath(root), aged);
    // A live pid running `land` IS the runner, however quiet it has been.
    const processCommand = () => LAND_COMMAND;

    assert.strictEqual(lease.isStale(aged, { now }), true, 'the aged stamp must read as stale');
    assert.strictEqual(lease.isDead(aged, { now, processCommand }), false, 'a live land process is never dead');
    assert.strictEqual(lease.reapIfDead(root, { now, processCommand }), false);
    assert.ok(lease.read(root), 'the live lease must still be there');
    assert.strictEqual(lease.read(root).token, record.token);
    assert.strictEqual(
      lease.claim(root, { jobId: 'challenger', now: () => now, processCommand }),
      null,
      'a live holder is never stolen',
    );
    assert.strictEqual(lease.read(root).token, record.token);
  });

  test('pid reuse: stale + live pid + a foreign command line is dead and reaped', () => {
    const root = mkRoot();
    const record = lease.claim(root, { jobId: 'reused-pid' });
    assert.ok(record);
    const now = Date.now();
    const aged = { ...record, heartbeatAt: new Date(now - 4 * lease.LAND_HEARTBEAT_MS).toISOString() };
    state.writeJsonAtomic(lease.leasePath(root), aged);
    // The runner died and the OS handed its pid to something else: kill(pid, 0) succeeds, so only
    // the command-line probe can tell that this is no longer our runner.
    const seen = [];
    const processCommand = (pid) => { seen.push(pid); return '/usr/bin/unrelated-tool --serve'; };

    assert.strictEqual(lease.isStale(aged, { now }), true);
    assert.strictEqual(lease.isDead(aged, { now, processCommand }), true);
    assert.deepStrictEqual(seen, [record.pid]);
    assert.strictEqual(lease.reapIfDead(root, { now, processCommand }), true);
    assert.strictEqual(lease.read(root), null);
    assert.strictEqual(fs.existsSync(lease.leaseDir(root)), false);
    // ...and the freed lease is claimable by the next submitter.
    const next = lease.claim(root, { jobId: 'next' });
    assert.ok(next);
    assert.notStrictEqual(next.token, record.token);
  });

  test('pid reuse: a heartbeat inside the 3x window is never dead, foreign command or not', () => {
    const root = mkRoot();
    const record = lease.claim(root, { jobId: 'fresh' });
    const processCommand = () => '/usr/bin/unrelated-tool --serve';
    const fresh = { now: Date.parse(record.heartbeatAt) + 2 * lease.LAND_HEARTBEAT_MS, processCommand };
    // A heartbeat inside the 3x window means the runner may still be starting up: never dead.
    assert.strictEqual(lease.isDead(record, fresh), false);
    assert.strictEqual(lease.reapIfDead(root, fresh), false);
    assert.ok(lease.read(root), 'a fresh lease is never reaped');
  });

  test('pid reuse: an unknown command line (probe -> null) is never dead', () => {
    const root = mkRoot();
    const record = lease.claim(root, { jobId: 'unknown' });
    const now = Date.now();
    const aged = { ...record, heartbeatAt: new Date(now - 4 * lease.LAND_HEARTBEAT_MS).toISOString() };
    state.writeJsonAtomic(lease.leasePath(root), aged);
    assert.strictEqual(lease.isDead(aged, { now, processCommand: () => null }), false);
    assert.strictEqual(lease.reapIfDead(root, { now, processCommand: () => null }), false);
    assert.strictEqual(lease.read(root).token, record.token, 'an unknown owner keeps its lease');
  });

  test('the real ps probe reads our own command line and reports nothing for an unused pid', () => {
    const command = lease.processCommand(process.pid);
    assert.strictEqual(typeof command, 'string');
    assert.match(command, /node/);
    // Above every sane pid_max, so `ps` finds no process: null is "unknown", never "dead".
    assert.strictEqual(lease.processCommand(4194304), null);
    assert.strictEqual(lease.LAND_PROCESS_RE.test(LAND_COMMAND), true);
    assert.strictEqual(lease.LAND_PROCESS_RE.test('node /x/lib/landing/lease.js'), false);
  });

  test('an unreadable stamp is never reaped and never reported as a holder', () => {
    const root = mkRoot();
    fs.mkdirSync(lease.leaseDir(root), { recursive: true });
    fs.writeFileSync(lease.leasePath(root), '{ this is not json');
    assert.strictEqual(lease.read(root), null);
    assert.strictEqual(lease.isDead(null), false);
    assert.strictEqual(lease.reapIfDead(root), false);
    assert.strictEqual(lease.claim(root, { jobId: 'nope' }), null);
    assert.strictEqual(fs.existsSync(lease.leaseDir(root)), true, 'the unreadable stamp must survive');
  });

  test('injected kill: ESRCH is dead, EPERM and success are alive', () => {
    const record = { contract: 1, pid: 4242, token: 'x'.repeat(32), heartbeatAt: new Date().toISOString() };
    const esrch = () => { const error = new Error('no such process'); error.code = 'ESRCH'; throw error; };
    const eperm = () => { const error = new Error('operation not permitted'); error.code = 'EPERM'; throw error; };
    assert.strictEqual(lease.isDead(record, { kill: esrch }), true);
    assert.strictEqual(lease.isDead(record, { kill: eperm }), false);
    assert.strictEqual(lease.isDead(record, { kill: () => {} }), false);
    assert.strictEqual(lease.isDead(null, { kill: esrch }), false);
  });
});

describe('heartbeat / release', () => {
  test('heartbeat only succeeds for the on-disk token', () => {
    const root = mkRoot();
    const record = lease.claim(root, { jobId: 'job-1' });
    const later = Date.now() + 5 * lease.LAND_HEARTBEAT_MS;
    const next = lease.heartbeat(root, record.token, { now: () => later, jobId: 'job-2' });
    assert.strictEqual(next.jobId, 'job-2');
    assert.strictEqual(next.token, record.token);
    assert.strictEqual(next.heartbeatAt, new Date(later).toISOString());
    assert.strictEqual(lease.read(root).jobId, 'job-2');
    assert.throws(() => lease.heartbeat(root, 'f'.repeat(32)), (error) => error.code === 'lease_lost');
  });

  test('heartbeat on a free lease throws lease_lost', () => {
    const root = mkRoot();
    assert.strictEqual(lease.read(root), null);
    assert.throws(() => lease.heartbeat(root, 'a'.repeat(32)), (error) => error.code === 'lease_lost');
  });

  test('release is a verified removal: only the holder can free the lease', () => {
    const root = mkRoot();
    const first = lease.claim(root, { jobId: 'first' });
    assert.strictEqual(lease.release(root, 'b'.repeat(32)), false, 'a foreign token must not release');
    assert.strictEqual(lease.read(root).token, first.token);
    assert.strictEqual(lease.release(root, first.token), true);
    assert.strictEqual(lease.read(root), null);
    assert.strictEqual(fs.existsSync(lease.leaseDir(root)), false);
    assert.strictEqual(lease.release(root, first.token), false, 'a second release is a no-op');
    const second = lease.claim(root, { jobId: 'second' });
    assert.notStrictEqual(second.token, first.token);
  });

  test('claim never hands out the same token twice and stamps the host', () => {
    const root = mkRoot();
    const first = lease.claim(root, { jobId: 'first' });
    lease.release(root, first.token);
    const second = lease.claim(root, { jobId: 'second' });
    assert.notStrictEqual(second.token, first.token);
    assert.strictEqual(second.host, os.hostname());
    assert.strictEqual(second.contract, 1);
    assert.strictEqual(second.startedAt, second.heartbeatAt);
  });
});

describe('state primitives', () => {
  test('writeJsonAtomic stamps contract 1 and readJson round-trips', () => {
    const root = mkRoot();
    const file = path.join(root, 'jobs', 'job.json');
    state.writeJsonAtomic(file, { id: 'job' });
    assert.deepStrictEqual(state.readJson(file), { contract: 1, id: 'job' });
    state.writeJsonAtomic(file, { contract: 9, id: 'job' });
    assert.strictEqual(state.readJson(file).contract, 9);
    assert.strictEqual(state.readJson(path.join(root, 'jobs', 'missing.json')), null);
    assert.strictEqual(fs.readdirSync(path.join(root, 'jobs')).filter((name) => name.endsWith('.tmp')).length, 0);
  });

  test('readJson throws state_unreadable on bad JSON, assertContract rejects other contracts', () => {
    const root = mkRoot();
    const file = path.join(root, 'jobs', 'torn.json');
    fs.writeFileSync(file, '{ nope');
    assert.throws(() => state.readJson(file), (error) => error.code === 'state_unreadable');
    assert.strictEqual(state.readJsonSafe(file), null);
    assert.throws(() => state.assertContract({ contract: 2 }), (error) => error.code === 'contract_unsupported');
    assert.strictEqual(state.assertContract({ contract: 1, id: 'x' }).id, 'x');
  });

  test('withMutex serializes and releases, including across an async holder', async () => {
    const root = mkRoot();
    const order = [];
    const value = state.withMutex(root, () => {
      order.push('holder-start');
      assert.strictEqual(fs.existsSync(state.mutexPath(root)), true);
      return 42;
    });
    assert.strictEqual(value, 42);
    assert.strictEqual(fs.existsSync(state.mutexPath(root)), false);
    await state.withMutex(root, async () => {
      order.push('async');
      await new Promise((resolve) => setImmediate(resolve));
    });
    assert.strictEqual(fs.existsSync(state.mutexPath(root)), false);
    assert.deepStrictEqual(order, ['holder-start', 'async']);
  });

  test('withMutex reaps a dead holder stamp and times out on a live one', () => {
    const root = mkRoot();
    const mutexDir = state.mutexPath(root);
    fs.mkdirSync(mutexDir, { recursive: true });
    // Dead holder: pid 2^22 is above the macOS/Linux default pid_max, and the injected kill
    // reports ESRCH regardless, so this is host-independent.
    state.writeJsonAtomic(path.join(mutexDir, 'owner.json'), { pid: 4194304, since: new Date(0).toISOString() });
    const reaped = state.withMutex(root, () => 'ok', { kill: () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error; } });
    assert.strictEqual(reaped, 'ok');
    assert.strictEqual(fs.existsSync(mutexDir), false);
    assert.deepStrictEqual(stagingDirs(root), [], 'the reaped mutex must not leave staging behind');

    // Live holder: the mutex is never stolen, the caller times out with a typed error.
    fs.mkdirSync(mutexDir, { recursive: true });
    state.writeJsonAtomic(path.join(mutexDir, 'owner.json'), { pid: process.pid, since: new Date().toISOString() });
    assert.throws(() => state.withMutex(root, () => 'never', { now: steppingClock() }), (error) => {
      assert.strictEqual(error.code, 'mutex_timeout');
      return true;
    });
    assert.strictEqual(fs.existsSync(mutexDir), true);
    // An unreadable stamp is never reaped either.
    fs.writeFileSync(path.join(mutexDir, 'owner.json'), 'not json');
    assert.throws(() => state.withMutex(root, () => 'never', { now: steppingClock() }), (error) => error.code === 'mutex_timeout');
  });

  test('withMutex replaces an empty .mutex instead of deadlocking on it', () => {
    const root = mkRoot();
    // The old two-step claim (mkdir then write the stamp) could leave exactly this behind when a
    // holder was killed in between; renaming a staged directory onto it clears it in one syscall.
    fs.mkdirSync(state.mutexPath(root));
    assert.strictEqual(state.withMutex(root, () => 'ok'), 'ok');
    assert.strictEqual(fs.existsSync(state.mutexPath(root)), false);
    assert.deepStrictEqual(stagingDirs(root), [], 'no staging directory may survive a claim');
  });

  test('two processes contending on withMutex 100x never overlap', async () => {
    const root = mkRoot();
    const log = path.join(root, 'mutex-race.log');
    const script = (id) => [
      "const fs = require('fs');",
      `const state = require(${JSON.stringify(STATE_MODULE)});`,
      `const root = ${JSON.stringify(root)};`,
      `const log = ${JSON.stringify(log)};`,
      `for (let i = 1; i <= ${MUTEX_ROUNDS}; i += 1) {`,
      '  state.withMutex(root, () => {',
      '    if (!fs.existsSync(state.mutexPath(root))) throw new Error("the mutex path is missing while held");',
      `    fs.appendFileSync(log, 'enter ${id} ' + i + '\\n');`,
      `    fs.appendFileSync(log, 'exit ${id} ' + i + '\\n');`,
      '  });',
      '}',
      `process.stdout.write('done ${id}\\n');`,
    ].join('\n');
    const ids = ['A', 'B'];
    const children = ids.map((id) => spawn(process.execPath, ['-e', script(id)], {
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    }));
    children.forEach((child) => {
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.sink = { out: '', err: '' };
      child.stdout.on('data', (chunk) => { child.sink.out += chunk; });
      child.stderr.on('data', (chunk) => { child.sink.err += chunk; });
    });
    const codes = await Promise.all(children.map((child) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('mutex race child never exited')), 60000);
      child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
    })));
    codes.forEach((code, index) => {
      assert.strictEqual(code, 0, `child ${ids[index]} exited ${code}: ${children[index].sink.err}`);
    });

    const lines = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 2 * ids.length * MUTEX_ROUNDS, 'every critical section wrote both markers');
    let holder = null;
    for (const line of lines) {
      const [kind, id] = line.split(' ');
      if (kind === 'enter') {
        assert.strictEqual(holder, null, `overlap: ${id} entered while ${holder} held the mutex`);
        holder = id;
      } else {
        assert.strictEqual(kind, 'exit');
        assert.strictEqual(holder, id, `overlap: ${id} exited while ${holder} held the mutex`);
        holder = null;
      }
    }
    assert.strictEqual(holder, null, 'the log must end outside the critical section');
    assert.strictEqual(fs.existsSync(state.mutexPath(root)), false);
    assert.deepStrictEqual(stagingDirs(root), []);
  });

  test('landingDir resolves to <git common dir>/landing', () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'landing-statedir-')));
    tmpDirs.push(repo);
    execFileSync('git', ['init', '-q', '-b', 'main', '.'], {
      cwd: repo,
      env: { ...sanitizedGitEnv({ ...process.env }), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      encoding: 'utf8',
    });
    const sub = path.join(repo, 'nested');
    fs.mkdirSync(sub);
    assert.strictEqual(state.landingDir(sub), path.join(fs.realpathSync(path.join(repo, '.git')), 'landing'));
    assert.strictEqual(state.ensureDirs(path.join(repo, 'root')), path.join(repo, 'root'));
    for (const name of state.SUBDIRS) {
      assert.strictEqual(fs.statSync(path.join(repo, 'root', name)).isDirectory(), true, `${name} must be created`);
    }
  });
});

describe('landing publication control store', () => {
  const controlStoreSentinel = (root) => path.join(root, 'publication-control');
  const controlStoreFile = (root) =>
    path.join(controlStoreSentinel(root), 'control.json');
  const controlStoreStore = () => require('../lib/landing/publication-store');
  const controlStoreRoot = mkRoot;
  function controlStoreValidControl(overrides) {
    return Object.assign({
      contract: 1, controlVersion: 1, revision: 1,
      installationId: 'local', publisherId: 'local', target: 'main',
      remote: 'origin', remoteUrl: 'https://example.com/repo.git',
      remoteBranch: 'main', activeEpochId: null, publication: 'open',
      owner: null, reason: null, promotion: null,
    }, overrides || {});
  }
  function controlStoreSeed(root, control) {
    fs.mkdirSync(controlStoreSentinel(root), { mode: 0o700 });
    fs.writeFileSync(controlStoreFile(root), JSON.stringify(control));
  }
  function controlStoreThrowsCode(fn, code) {
    assert.throws(fn, (err) => err instanceof Error && err.code === code,
      `expected failure code ${code}`);
  }

  test('readControl is null before enrollment and inits at revision 1 open', () => {
    const store = controlStoreStore();
    const root = controlStoreRoot();
    assert.strictEqual(store.readControl(root), null);
    const control = controlStoreValidControl();
    store.initializeControl(root, control);
    assert.deepStrictEqual(store.readControl(root), control);
    assert.strictEqual(fs.statSync(controlStoreSentinel(root)).mode & 0o077, 0);
    const parsed = store.readControl(root);
    parsed.publication = 'mutated';
    assert.notStrictEqual(parsed, store.readControl(root));
    assert.strictEqual(store.readControl(root).publication, 'open');
  });

  test('readControl reports control_missing and control_unreadable', () => {
    const store = controlStoreStore();
    const missing = controlStoreRoot();
    fs.mkdirSync(controlStoreSentinel(missing), { mode: 0o700 });
    controlStoreThrowsCode(() => store.readControl(missing), 'control_missing');
    const corrupt = controlStoreRoot();
    controlStoreSeed(corrupt, controlStoreValidControl());
    fs.writeFileSync(controlStoreFile(corrupt), '{ not json');
    controlStoreThrowsCode(() => store.readControl(corrupt), 'control_unreadable');
  });

  test('readControl reports control_invalid for a schema violation', () => {
    const store = controlStoreStore();
    const root = controlStoreRoot();
    controlStoreSeed(root, controlStoreValidControl({ revision: 0 }));
    controlStoreThrowsCode(() => store.readControl(root), 'control_invalid');
  });

  test('readControl reports control_unreadable for non-regular control paths', () => {
    const store = controlStoreStore();
    const asFile = controlStoreRoot();
    fs.writeFileSync(controlStoreSentinel(asFile), '');
    controlStoreThrowsCode(() => store.readControl(asFile), 'control_unreadable');
    const linked = controlStoreRoot();
    fs.mkdirSync(controlStoreSentinel(linked), { mode: 0o700 });
    const real = path.join(linked, 'real.json');
    fs.writeFileSync(real, JSON.stringify(controlStoreValidControl()));
    fs.symlinkSync(real, controlStoreFile(linked));
    controlStoreThrowsCode(() => store.readControl(linked), 'control_unreadable');
  });

  test('initializeControl refuses an enrolled root, writes nothing on invalid input', () => {
    const store = controlStoreStore();
    const root = controlStoreRoot();
    store.initializeControl(root, controlStoreValidControl());
    const enrolled = store.readControl(root);
    controlStoreThrowsCode(
      () => store.initializeControl(root, controlStoreValidControl()),
      'control_already_initialized');
    assert.deepStrictEqual(store.readControl(root), enrolled);
    const spare = controlStoreRoot();
    for (const bad of [{ revision: 2 }, { publication: 'held' }]) {
      assert.throws(() => store.initializeControl(spare, controlStoreValidControl(bad)));
      assert.strictEqual(fs.existsSync(controlStoreSentinel(spare)), false);
    }
    assert.strictEqual(store.readControl(spare), null);
  });

  test('replaceControl advances the revision without mutating its inputs', () => {
    const store = controlStoreStore();
    const root = controlStoreRoot();
    store.initializeControl(root, controlStoreValidControl());
    const next = controlStoreValidControl({ revision: 2, activeEpochId: 'epoch-1', publication: 'holding', owner: 'owner', reason: 'repair' });
    const frozen = JSON.parse(JSON.stringify(next));
    store.replaceControl(root, 1, next);
    assert.deepStrictEqual(store.readControl(root), frozen);
    assert.deepStrictEqual(next, frozen);
  });

  test('replaceControl refuses stale revision, bad step, identity drift, no enrolment', () => {
    const store = controlStoreStore();
    const root = controlStoreRoot();
    store.initializeControl(root, controlStoreValidControl());
    const enrolled = store.readControl(root);
    controlStoreThrowsCode(() => store.replaceControl(root, 2,
      controlStoreValidControl({ revision: 3 })), 'control_revision_conflict');
    controlStoreThrowsCode(() => store.replaceControl(root, 1,
      controlStoreValidControl({ revision: 2, publisherId: 'other' })),
      'control_identity_mismatch');
    assert.throws(() =>
      store.replaceControl(root, 1, controlStoreValidControl({ revision: 5 })));
    assert.deepStrictEqual(store.readControl(root), enrolled);
    controlStoreThrowsCode(() => store.replaceControl(controlStoreRoot(), 1,
      controlStoreValidControl({ revision: 2 })), 'epoch_not_initialized');
  });
});

describe('publication-store writer durability', () => {
  function instrumentFs(hooks = {}) {
    const fds = new Map(), events = [];
    const fsImpl = Object.create(fs);
    const kindOf = (flags) => (String(flags).includes('w') ? 'file' : 'dir');
    fsImpl.openSync = (file, flags, mode) => {
      const fd = fs.openSync(file, flags, mode);
      fds.set(fd, { file, flags, mode });
      events.push({ op: 'open', fd, file, flags, mode, kind: kindOf(flags) });
      return fd;
    };
    fsImpl.closeSync = (fd) => { events.push({ op: 'close', fd, kind: kindOf(fds.get(fd).flags) }); return fs.closeSync(fd); };
    fsImpl.fsyncSync = (fd) => {
      const entry = fds.get(fd) || { file: null, flags: '' }, kind = kindOf(entry.flags);
      events.push({ op: 'fsync', fd, file: entry.file, kind });
      if (hooks.onFsync) hooks.onFsync({ fd, entry, kind, events });
      return fs.fsyncSync(fd);
    };
    fsImpl.renameSync = (from, to) => { events.push({ op: 'rename', from, to }); return fs.renameSync(from, to); };
    fsImpl.unlinkSync = (file) => { events.push({ op: 'unlink', file }); if (hooks.onUnlink) hooks.onUnlink({ file, events }); return fs.unlinkSync(file); };
    const pick = (op, kind) => events.find((e) => e.op === op && (!kind || e.kind === kind));
    return { fsImpl, events, pick };
  }
  const store = () => require('../lib/landing/publication-store');
  const indexOf = (events, op, kind) => events.findIndex((e) => e.op === op && (!kind || e.kind === kind));
  function storeDir(seed) {
    const dir = path.join(mkRoot(), 'control-store');
    fs.mkdirSync(dir, { mode: 0o700 });
    if (seed !== undefined) fs.writeFileSync(path.join(dir, 'control.json'), seed);
    return dir;
  }

  test('writes JSON via an exclusive 0600 same-dir temp then fsyncs the dir', () => {
    const dir = storeDir(), target = path.join(dir, 'control.json');
    const { fsImpl, events, pick } = instrumentFs();
    store().writeDurableJson(target, { a: 1 }, { fsImpl });
    const tempFile = pick('open', 'file'), dirFsync = indexOf(events, 'fsync', 'dir');
    assert.strictEqual(path.dirname(tempFile.file), dir);
    assert.strictEqual(tempFile.flags, 'wx');
    assert.strictEqual(tempFile.mode, 0o600);
    for (const [op, kind] of [['fsync', 'file'], ['rename', null], ['fsync', 'dir']]) assert.ok(indexOf(events, op, kind) >= 0);
    assert.ok(indexOf(events, 'fsync', 'file') < indexOf(events, 'rename') && indexOf(events, 'rename') < dirFsync);
    assert.ok(events.findIndex((e) => e.op === 'close' && e.kind === 'file' && e.fd === tempFile.fd) < indexOf(events, 'rename'));
    assert.ok(events.findIndex((e) => e.op === 'close' && e.kind === 'dir' && e.fd === pick('open', 'dir').fd) > dirFsync);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '{"a":1}\n');
    assert.deepStrictEqual(fs.readdirSync(dir), ['control.json']);
  });

  test('a temp fsync failure keeps the old target, closes the fd, cleans up', () => {
    const dir = storeDir('{"old":true}\n'), target = path.join(dir, 'control.json');
    const boom = new Error('injected-file-fsync');
    const { fsImpl, events, pick } = instrumentFs({ onFsync: ({ kind }) => {
      if (kind === 'file') throw boom;
    } });
    assert.throws(() => store().writeDurableJson(target, { a: 1 }, { fsImpl }), (err) => err === boom);
    assert.strictEqual(events.some((e) => e.op === 'rename'), false);
    assert.ok(events.some((e) => e.op === 'close' && e.fd === pick('open', 'file').fd));
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '{"old":true}\n');
    assert.deepStrictEqual(fs.readdirSync(dir), ['control.json']);
  });

  test('a dir fsync failure throws the injected error after the rename', () => {
    const dir = storeDir('{"old":true}\n'), target = path.join(dir, 'control.json');
    const boom = new Error('injected-dir-fsync');
    const { fsImpl, events } = instrumentFs({ onFsync: ({ kind }) => {
      if (kind === 'dir') throw boom;
    } });
    assert.throws(() => store().writeDurableJson(target, { a: 1 }, { fsImpl }), (err) => err === boom);
    assert.ok(events.some((e) => e.op === 'rename'));
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '{"a":1}\n');
    assert.deepStrictEqual(fs.readdirSync(dir), ['control.json']);
  });

  test('a cleanup failure never replaces the primary failure', () => {
    const target = path.join(storeDir('{"old":true}\n'), 'control.json');
    const primary = new Error('injected-file-fsync');
    const { fsImpl } = instrumentFs({
      onFsync: ({ kind }) => { if (kind === 'file') throw primary; },
      onUnlink: () => { throw new Error('injected-unlink'); },
    });
    assert.throws(() => store().writeDurableJson(target, { a: 1 }, { fsImpl }), (err) => err === primary);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '{"old":true}\n');
  });
});

describe('publication-store fault isolation', () => {
  const controlValidControl = () => ({ contract: 1, controlVersion: 1, revision: 1,
    installationId: 'local', publisherId: 'local', target: 'main', remote: 'origin',
    remoteUrl: 'https://example.com/repo.git', remoteBranch: 'main', activeEpochId: null,
    publication: 'open', owner: null, reason: null, promotion: null });
  function controlFaultFs(hooks = {}) {
    const fds = new Map(), closes = [], fsImpl = Object.create(fs);
    fsImpl.openSync = (file, flags, mode) => {
      const fd = fs.openSync(file, flags, mode);
      fds.set(fd, { file, flags, mode, kind: String(flags).includes('w') ? 'file' : 'dir' });
      return fd;
    };
    fsImpl.closeSync = (fd) => {
      const entry = fds.get(fd);
      closes.push({ fd, kind: entry.kind });
      fs.closeSync(fd);
      if (hooks.onClose) hooks.onClose({ fd, entry });
    };
    fsImpl.fsyncSync = (fd) => {
      const entry = fds.get(fd) || { kind: 'dir' };
      if (hooks.onFsync) hooks.onFsync({ fd, entry, kind: entry.kind });
      return fs.fsyncSync(fd);
    };
    return { fsImpl, fds, closes };
  }
  const controlRoot = () => {
    const dir = path.join(mkRoot(), 'control-store');
    fs.mkdirSync(dir, { mode: 0o700 });
    return dir;
  };

  test('a closeSync that already closed its fd is never retried', () => {
    const store = require('../lib/landing/publication-store');
    const dir = controlRoot(), target = path.join(dir, 'control.json');
    fs.writeFileSync(target, '{"old":true}\n');
    const boom = new Error('injected-close');
    const harness = controlFaultFs({ onClose: ({ entry }) => { if (entry && entry.kind === 'file') throw boom; } });
    assert.throws(() => store.writeDurableJson(target, { a: 1 }, { fsImpl: harness.fsImpl }), (err) => err === boom);
    const tempFd = [...harness.fds.entries()].find(([, e]) => e.kind === 'file')[0];
    assert.strictEqual(harness.closes.filter((entry) => entry.fd === tempFd && entry.kind === 'file').length, 1);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '{"old":true}\n');
    assert.deepStrictEqual(fs.readdirSync(dir), ['control.json']);
  });

  test('a directory fsync failure is not replaced by its own close failure', () => {
    const store = require('../lib/landing/publication-store');
    const dir = controlRoot(), target = path.join(dir, 'control.json');
    const primary = new Error('injected-dir-fsync'), secondary = new Error('injected-dir-close');
    const harness = controlFaultFs({
      onFsync: ({ kind }) => { if (kind === 'dir') throw primary; },
      onClose: ({ entry }) => { if (entry && entry.kind === 'dir') throw secondary; },
    });
    assert.throws(() => store.writeDurableJson(target, { a: 1 }, { fsImpl: harness.fsImpl }), (err) => err === primary);
    const dirFd = [...harness.fds.entries()].find(([, e]) => e.kind === 'dir')[0];
    assert.strictEqual(harness.closes.filter((entry) => entry.fd === dirFd && entry.kind === 'dir').length, 1);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '{"a":1}\n');
  });

  test('initializeControl keeps the sentinel and releases the root lock on a root fsync failure', () => {
    const store = require('../lib/landing/publication-store');
    const root = mkRoot();
    const dir = path.join(root, 'publication-control');
    const boom = new Error('injected-root-fsync');
    const harness = controlFaultFs({ onFsync: () => { throw boom; } });
    assert.throws(() => store.initializeControl(root, controlValidControl(), { fsImpl: harness.fsImpl }), (err) => err === boom);
    assert.strictEqual(fs.existsSync(dir), true);
    assert.strictEqual(fs.existsSync(state.mutexPath(root)), false);
    assert.strictEqual(fs.existsSync(path.join(dir, 'control.json')), false);
    assert.throws(() => store.readControl(root), (err) => err.code === 'control_missing');
    assert.throws(() => store.initializeControl(root, controlValidControl()), (err) => err.code === 'control_already_initialized');
  });
});

// Publication admission owns the complete Git push lifetime.
(() => {
  const admit = () => require('../lib/landing/publication-admission');
  const storeMod = () => require('../lib/landing/publication-store');
  const CONTROL = {contract: 1, controlVersion: 1, revision: 1, installationId: 'local', publisherId: 'local', target: 'main', remote: 'origin', remoteUrl: 'https://example.com/repo.git', remoteBranch: 'main', activeEpochId: null, publication: 'open', owner: null, reason: null, promotion: null};
  const REQ = {remote: 'origin', remoteUrl: 'https://example.com/repo.git', remoteBranch: 'main', sha: 'b'.repeat(40)};
  const eq = (a, b) => assert.deepStrictEqual(a, b);
  const rec = (root, token) => path.join(root, 'publication-admission', 'records', `${token}.json`);
  const ctl = (root) => storeMod().readControl(root);
  const killWith = (live, code = 'ESRCH') => (pid) => { if (!live.has(pid)) throw Object.assign(new Error(`k ${pid}`), {code}); };
  const fails = (code, fn) => { let err = null; try { fn(); } catch (e) { err = e; } assert.ok(err instanceof Error, `expected ${code}`); eq(err.code, code); };
  const hold = (root, expectedRevision, kill) => admit().beginHold(root, {epochId: 'e1', owner: 'alice', reason: 'batch', expectedRevision}, {kill});
  const finish = (root, expectedRevision, kill) => admit().finishHold(root, {epochId: 'e1', owner: 'alice', expectedRevision}, {kill});

  describe('publication admission lease', () => {
    test('legacy admission lives outside publication-control; one owner; idempotent release', () => {
      const root = mkRoot(); const api = admit(); const kill = killWith(new Set([101]));
      const first = api.admitPublish(root, REQ, {pid: 101, kill});
      eq([first.ownerPid, first.legacy], [101, true]);
      assert.match(first.token, /^[0-9a-f]{64}$/);
      assert.ok(fs.existsSync(rec(root, first.token)));
      assert.ok(!fs.existsSync(path.join(root, 'publication-control')), 'no control sentinel');
      fails('publication_busy', () => api.admitPublish(root, REQ, {pid: 202, kill}));
      fails('publication_admission_owner_mismatch', () => api.releasePublish(root, first.token, {pid: 202, kill}));
      eq(api.releasePublish(root, first.token, {pid: 101, kill}), {released: true});
      assert.ok(!fs.existsSync(rec(root, first.token)));
      eq(api.releasePublish(root, first.token, {pid: 101, kill}).released, true);
      eq(api.admitPublish(root, REQ, {kill: killWith(new Set([process.pid]))}).ownerPid, process.pid);
    });

    test('hold drains the admitted publisher; reaps only when every pid is dead', () => {
      const root = mkRoot(); const api = admit(); const live = new Set([101, 202]);
      storeMod().initializeControl(root, {...CONTROL});
      const kill = killWith(live); const t = api.admitPublish(root, REQ, {pid: 101, kill});
      const held = hold(root, 1, kill);
      eq([held.state, held.revision, held.activePublishers], ['holding', 2, 1]);
      const c = ctl(root);
      eq([c.publication, c.activeEpochId, c.owner, c.reason, c.promotion], ['holding', 'e1', 'alice', 'batch', null]);
      fails('publication_held', () => api.admitPublish(root, REQ, {pid: 404, kill}));
      api.joinPublish(root, t.token, REQ, {pid: 202});
      live.delete(101);
      eq(finish(root, 2, kill).state, 'holding');
      fails('publication_busy', () => api.releasePublish(root, t.token, {pid: 101, kill}));
      assert.ok(fs.existsSync(rec(root, t.token)), 'record persists');
      live.delete(202);
      const end = finish(root, 2, kill);
      eq([end.state, end.revision, end.activePublishers], ['held', 3, 0]);
      assert.ok(!fs.existsSync(rec(root, t.token)));
      fails('publication_held', () => api.admitPublish(root, REQ, {pid: 505, kill}));
      eq(finish(root, 3, kill).revision, 3);
      eq(ctl(root).revision, 3);
    });

    test('EPERM from kill counts as alive, so the hold cannot drain', () => {
      const root = mkRoot(); const api = admit(); storeMod().initializeControl(root, {...CONTROL});
      const kill = killWith(new Set([101]), 'EPERM');
      const t = api.admitPublish(root, REQ, {pid: 101, kill});
      api.joinPublish(root, t.token, REQ, {pid: 202});
      eq([hold(root, 1, kill).state, hold(root, 2, kill).state], ['holding', 'holding']);
      fails('publication_busy', () => api.releasePublish(root, t.token, {pid: 101, kill}));
      assert.ok(fs.existsSync(rec(root, t.token)));
    });

    test('join binding mismatches, wrong-owner release, stale expected revision', () => {
      const root = mkRoot(); const api = admit(); storeMod().initializeControl(root, {...CONTROL});
      const kill = killWith(new Set([101])); const t = api.admitPublish(root, REQ, {pid: 101, kill});
      fails('publication_target_mismatch', () => api.joinPublish(root, t.token, {...REQ, sha: 'c'.repeat(40)}, {pid: 202}));
      fails('publication_target_mismatch', () => api.joinPublish(root, t.token, {...REQ, remoteBranch: 'release'}, {pid: 202}));
      fails('promotion_stale', () => api.joinPublish(root, t.token, {...REQ, epochId: 'e-other'}, {pid: 202}));
      fails('publication_admission_owner_mismatch', () => api.releasePublish(root, t.token, {pid: 202, kill}));
      fails('control_revision_conflict', () => hold(root, 99, kill));
      const still = hold(root, 1, kill);
      eq([still.state, still.activePublishers], ['holding', 1]);
    });

    test('no in-flight publisher becomes held in one call', () => {
      const root = mkRoot();
      storeMod().initializeControl(root, {...CONTROL});
      const s = hold(root, 1, killWith(new Set()));
      eq([s.state, s.revision, s.activePublishers], ['held', 3, 0]);
      eq(ctl(root).publication, 'held');
    });
  });
})();

// Landing repair: publication-admission public API contracts (fail closed).
(() => {
  const api = () => require('../lib/landing/publication-admission');
  const store = () => require('../lib/landing/publication-store');
  const CONTROL = {contract: 1, controlVersion: 1, revision: 1, installationId: 'local', publisherId: 'local', target: 'main', remote: 'origin', remoteUrl: 'https://example.com/repo.git', remoteBranch: 'main', activeEpochId: null, publication: 'open', owner: null, reason: null, promotion: null};
  const REQ = {remote: 'origin', remoteUrl: 'https://example.com/repo.git', remoteBranch: 'main', sha: 'b'.repeat(40)};
  const HOLD = {epochId: 'e1', owner: 'local', reason: 'batch'};
  const eq = (actual, expected, label) => assert.deepStrictEqual(actual, expected, label);
  const is = (actual, expected, label) => assert.strictEqual(actual, expected, label);
  const hex = (ch) => ch.repeat(64);
  const recs = (root) => path.join(root, 'publication-admission', 'records');
  const dir = (root) => { const target = recs(root); fs.mkdirSync(target, {recursive: true}); return target; };
  const put = (root, name, value) => fs.writeFileSync(path.join(dir(root), name), typeof value === 'string' ? value : JSON.stringify(value));
  const kill = (live) => (pid) => { if (!live.has(pid)) throw Object.assign(new Error('dead'), {code: 'ESRCH'}); };
  const fails = (code, fn, label) => { let err = null; try { fn(); } catch (error) { err = error; } assert.ok(err instanceof Error, `${label || 'call'}: expected ${code}`); is(err.code, code, label); };
  const setup = (patch) => { const root = mkRoot(); store().initializeControl(root, {...CONTROL, ...(patch || {})}); return root; };
  const control = (root) => store().readControl(root);
  const record = (token, ownerPid = 101) => ({contract: 1, admissionVersion: 1, token, ownerPid, pids: [ownerPid], legacy: true, request: {...REQ, epochId: null, generation: null, certificateDigest: null, promotionToken: null}});

  test('an enrolled open control admits an ordinary request as non-legacy', () => {
    const root = setup();
    const probe = kill(new Set([101]));
    const receipt = api().admitPublish(root, REQ, {pid: 101, kill: probe});
    eq([receipt.ownerPid, receipt.legacy], [101, false]);
    eq(api().releasePublish(root, receipt.token, {pid: 101, kill: probe}), {released: true});
  });

  test('publisher enrollment gates holds, and a control-less root refuses them', () => {
    const root = setup({installationId: 'inst-a', publisherId: 'inst-b'});
    const probe = kill(new Set());
    fails('publisher_required', () => api().beginHold(root, {...HOLD, expectedRevision: 1}, {kill: probe}), 'begin');
    fails('publisher_required', () => api().finishHold(root, {...HOLD, expectedRevision: 1}, {kill: probe}), 'finish');
    const after = control(root);
    eq([after.publication, after.revision, after.activeEpochId, after.owner, after.promotion], ['open', 1, null, null, null], 'control unchanged');
    fails('epoch_not_initialized', () => api().beginHold(mkRoot(), {...HOLD, expectedRevision: 1}, {kill: probe}), 'unenrolled');
  });

  test('a damaged record directory blocks admission instead of being repaired', () => {
    const token = hex('a');
    const damage = {
      json: (root) => put(root, `${token}.json`, '{'),
      unknown: (root) => put(root, `${token}.json`, {...record(token), extra: 1}),
      wrongtoken: (root) => put(root, `${token}.json`, {...record(token), token: hex('c')}),
      invalidpid: (root) => put(root, `${token}.json`, {...record(token, 0), pids: [0]}),
      extra: (root) => put(root, 'leftover.tmp', 'x'),
      symlink: (root) => {
        const target = path.join(root, 'linked.json');
        fs.writeFileSync(target, JSON.stringify(record(token)));
        fs.symlinkSync(target, path.join(dir(root), `${token}.json`));
      },
    };
    for (const [name, breakIt] of Object.entries(damage)) {
      const root = setup();
      breakIt(root);
      fails('publication_admission_unreadable', () => api().admitPublish(root, REQ, {pid: 101, kill: kill(new Set([101]))}), name);
    }
  });

  test('a corrupt read leaves the control holding and blocks release and join', () => {
    const root = setup();
    put(root, `${hex('a')}.json`, '{');
    const probe = kill(new Set());
    fails('publication_admission_unreadable', () => api().beginHold(root, {...HOLD, expectedRevision: 1}, {kill: probe}), 'begin');
    const after = control(root);
    eq([after.publication, after.revision, after.activeEpochId, after.owner], ['holding', 2, 'e1', 'local'], 'holding persists before the read');
    fails('publication_admission_unreadable', () => api().releasePublish(root, hex('b'), {pid: 101, kill: probe}), 'release');
    fails('publication_admission_unreadable', () => api().joinPublish(root, hex('b'), REQ, {pid: 202}), 'join');
  });

  test('the wrapper runs its callback outside the lock and preserves the result', async () => {
    const root = setup();
    const probe = kill(new Set([101]));
    let open = null;
    const gate = new Promise((resolve) => { open = resolve; });
    const pending = api().withPublishAdmission(root, REQ, async () => { await gate; return 'published'; }, {pid: 101, kill: probe});
    const holding = api().beginHold(root, {...HOLD, expectedRevision: 1}, {kill: probe});
    eq([holding.state, holding.activePublishers], ['holding', 1], 'no lock held across the callback');
    open();
    is(await pending, 'published', 'callback result');
    eq(fs.readdirSync(recs(root)), [], 'own record released');
    eq(api().finishHold(root, {...HOLD, expectedRevision: 2}, {kill: probe}), {state: 'held', revision: 3, activePublishers: 0});
  });

  test('the wrapper releases on rejection and keeps the original failure exact', async () => {
    const root = setup();
    const failure = new Error('callback failed');
    let caught = null;
    try { await api().withPublishAdmission(root, REQ, async () => { throw failure; }, {pid: 101, kill: kill(new Set([101]))}); } catch (error) { caught = error; }
    is(caught, failure, 'error identity');
    eq(fs.readdirSync(recs(root)), [], 'released');
    let primitive = 'unset';
    try { await api().withPublishAdmission(root, REQ, async () => { throw 'nope'; }, {pid: 101, kill: kill(new Set([101]))}); } catch (error) { primitive = error; }
    is(primitive, 'nope', 'primitive preserved');
    eq(fs.readdirSync(recs(root)), [], 'released again');
  });

  test('a borrowed live git pid survives the wrapper and the frozen failure is preserved', async () => {
    const root = setup();
    const live = new Set([101, 202]);
    const probe = kill(live);
    const frozen = Object.freeze(new Error('frozen failure'));
    let token = null;
    let caught = null;
    try {
      await api().withPublishAdmission(root, REQ, async (receipt) => {
        token = receipt.token;
        api().joinPublish(root, receipt.token, REQ, {pid: 202});
        throw frozen;
      }, {pid: 101, kill: probe});
    } catch (error) { caught = error; }
    is(caught, frozen, 'frozen primary preserved');
    is(caught.cleanupError, undefined, 'nothing attached to a frozen error');
    is(fs.readdirSync(recs(root)).length, 1, 'release refused while git lives');
    live.delete(202);
    eq(api().releasePublish(root, token, {pid: 101, kill: probe}), {released: true});
    eq(fs.readdirSync(recs(root)), []);
  });

  test('a held control stays fail-closed busy when a live record is forged back', () => {
    const root = setup();
    const probe = kill(new Set([101]));
    const first = api().admitPublish(root, REQ, {pid: 101, kill: probe});
    const file = path.join(recs(root), `${first.token}.json`);
    const bytes = fs.readFileSync(file, 'utf8');
    api().releasePublish(root, first.token, {pid: 101, kill: probe});
    eq(api().beginHold(root, {...HOLD, expectedRevision: 1}, {kill: probe}), {state: 'held', revision: 3, activePublishers: 0});
    fs.writeFileSync(file, bytes);
    fails('publication_busy', () => api().beginHold(root, {...HOLD, expectedRevision: 3}, {kill: probe}), 'repeated begin');
    fails('publication_busy', () => api().finishHold(root, {...HOLD, expectedRevision: 3}, {kill: probe}), 'repeated finish');
    const after = control(root);
    eq([after.publication, after.revision, after.activeEpochId], ['held', 3, 'e1'], 'control untouched');
  });
})();

describe('managed synchronous push admission cleanup', () => {
  function fixture() {
    const root = mkRoot();
    const request = { root, remote: 'origin', branch: 'main', sha: '1'.repeat(40) };
    const runGit = (args) => {
      assert.deepStrictEqual(args, ['remote', 'get-url', '--push', '--all', 'origin']);
      return { status: 0, stdout: '/tmp/fixture-origin.git\n' };
    };
    const records = () => fs.readdirSync(path.join(root, 'publication-admission', 'records'));
    return { root, request, runGit, records };
  }

  test('throws the original null or frozen callback failure and releases admission', () => {
    const { runAdmittedPush } = require('../lib/landing/publication-push');
    for (const primary of [null, Object.freeze(new Error('push failed'))]) {
      const f = fixture();
      assert.throws(() => runAdmittedPush(f.runGit, f.request, () => { throw primary; }),
        (error) => error === primary);
      assert.deepStrictEqual(f.records(), []);
    }
  });

  test('cleanup failure cannot erase a primary failure, and cannot report success', (t) => {
    const { runAdmittedPush } = require('../lib/landing/publication-push');
    const admission = require('../lib/landing/publication-admission');
    const cleanup = new Error('release refused');
    t.mock.method(admission, 'releasePublish', () => { throw cleanup; });
    const f = fixture();
    assert.throws(() => runAdmittedPush(f.runGit, f.request, () => { throw null; }), (error) => error === null);
    assert.strictEqual(f.records().length, 1);
    const other = fixture();
    assert.throws(() => runAdmittedPush(other.runGit, other.request, () => ({ status: 0 })), (error) => error === cleanup);
    assert.strictEqual(other.records().length, 1);
  });

  test('an unexpected async callback retains admission until explicit recovery', async () => {
    const { runAdmittedPush } = require('../lib/landing/publication-push');
    const admission = require('../lib/landing/publication-admission');
    const f = fixture();
    let finish;
    let token;
    const operation = new Promise((resolve) => { finish = resolve; });
    assert.throws(() => runAdmittedPush(f.runGit, f.request, (receipt) => {
      token = receipt.token;
      return operation;
    }), { code: 'publication_async_callback' });
    assert.strictEqual(f.records().length, 1, 'pending publication still owns admission');
    finish();
    await operation;
    admission.releasePublish(f.root, token);
    assert.deepStrictEqual(f.records(), []);
  });

  test('multiple configured destinations fail before invoking the push callback', () => {
    const { runAdmittedPush } = require('../lib/landing/publication-push');
    const f = fixture();
    assert.throws(() => runAdmittedPush(() => ({ status: 0, stdout: 'first\nsecond\n' }), f.request,
      () => assert.fail('must not publish to ambiguous destinations')), { code: 'publication_target_mismatch' });
  });
});

// The v2 (eventual) control's durable
// store and its single enrollment path. Real filesystem, real locks, temp roots, no child processes
// and no timing assertions — every claim here is a state transition on disk.
describe('publication control v2 store and enrollment', () => {
  const store = () => require('../lib/landing/publication-store');
  const admit = () => require('../lib/landing/publication-admission');
  const dir = (root) => path.join(root, 'publication-control');
  const file = (root) => path.join(dir(root), 'control.json');
  const integrationV2 = (o = {}) => ({ mode: 'optimistic-main', ref: 'refs/heads/main',
    validatedRef: 'refs/heads/validated/main', generation: 1, intentId: null,
    expectedFrom: null, expectedTo: null, ...o });
  const v1Held = (o = {}) => ({ contract: 1, controlVersion: 1, revision: 3, installationId: 'local',
    publisherId: 'local', target: 'main', remote: 'origin', remoteUrl: 'https://example.com/repo.git',
    remoteBranch: 'main', publication: 'held', activeEpochId: 'e1', owner: 'local', reason: 'eventual',
    promotion: null, ...o });
  const v2Control = (o = {}) => ({ contract: 1, controlVersion: 2, revision: 1, installationId: 'local',
    publisherId: 'local', target: 'main', remote: 'origin', remoteUrl: 'https://example.com/repo.git',
    remoteBranch: 'main', publication: 'held', activeEpochId: 'e1', owner: 'local', reason: 'eventual',
    promotion: null, integration: integrationV2(), ...o });
  const promotion = (o = {}) => ({ epochId: 'e1', generation: 1, from: 'a'.repeat(40), sha: 'b'.repeat(40),
    certificateDigest: 'c'.repeat(64), token: 'd'.repeat(64), ...o });
  const intent = { intentId: 'i1', expectedFrom: 'a'.repeat(40), expectedTo: 'c'.repeat(40) };
  const REQ = { remote: 'origin', remoteUrl: 'https://example.com/repo.git', remoteBranch: 'main', sha: 'b'.repeat(40) };
  const eq = (actual, expected, label) => assert.deepStrictEqual(actual, expected, label);
  const is = (actual, expected, label) => assert.strictEqual(actual, expected, label);
  const fails = (code, fn, label) => {
    let err = null;
    try { fn(); } catch (error) { err = error; }
    assert.ok(err instanceof Error, `${label || 'call'}: expected ${code}`);
    is(err.code, code, label);
  };
  const kill = (live) => (pid) => { if (!live.has(pid)) throw Object.assign(new Error('dead'), {code: 'ESRCH'}); };
  const seed = (root, control) => { fs.mkdirSync(dir(root), {mode: 0o700}); fs.writeFileSync(file(root), JSON.stringify(control)); };
  const bytes = (root) => fs.readFileSync(file(root), 'utf8');
  // Both existing locks must be free again after every refusal: no mutex survives a throw.
  const lockFree = (root) => {
    is(fs.existsSync(state.mutexPath(root)), false, 'root mutex released');
    is(fs.existsSync(path.join(root, 'publication-admission', '.mutex')), false, 'admission mutex released');
    eq(fs.readdirSync(root).filter((name) => name.startsWith(state.MUTEX_STAGE_PREFIX)), [], 'no staging dirs');
  };

  test('initializeEventualControl writes a held revision-1 v2 control behind the sentinel', () => {
    const root = mkRoot();
    is(store().readControl(root), null, 'unenrolled before');
    const control = v2Control();
    eq(store().initializeEventualControl(root, control), control);
    eq(store().readControl(root), control);
    is(fs.statSync(dir(root)).mode & 0o077, 0, 'sentinel is private');
    fails('control_already_initialized', () => store().initializeEventualControl(root, control), 'second call');
    eq(store().readControl(root), control, 'unchanged by the refusal');
    confirmsV1InitializerRefusesV2(root);
    lockFree(root);
  });

  function confirmsV1InitializerRefusesV2(enrolled) {
    is(store().readControl(enrolled).controlVersion, 2, 'the v1 initializer must never write v2');
    const spare = mkRoot();
    fails('control_invalid', () => store().initializeControl(spare, v2Control({ publication: 'open', activeEpochId: null, owner: null, reason: null })), 'v2 through the v1 initializer');
    is(fs.existsSync(dir(spare)), false, 'no sentinel written');
    is(store().readControl(spare), null, 'still unenrolled');
  }

  test('a new eventual control is revision 1, generation 1, held, with no promotion or intent', () => {
    const patches = [
      { equipment: 'open', patch: { publication: 'open', activeEpochId: null, owner: null, reason: null } },
      { equipment: 'holding', patch: { publication: 'holding' } },
      { equipment: 'revision', patch: { revision: 2 } },
      { equipment: 'generation', patch: { integration: integrationV2({ generation: 2 }) } },
      { equipment: 'promotion', patch: { promotion: promotion() } },
      { equipment: 'intent', patch: { integration: integrationV2(intent) } },
    ];
    for (const { equipment, patch } of patches) {
      const root = mkRoot();
      fails('control_invalid', () => store().initializeEventualControl(root, v2Control(patch)), equipment);
      is(fs.existsSync(dir(root)), false, `${equipment}: no sentinel`);
      is(store().readControl(root), null, `${equipment}: still unenrolled`);
    }
    fails('control_invalid', () => store().initializeEventualControl(mkRoot(), v1Held()), 'v1 through the v2 initializer');
  });

  test('a partial, missing, corrupt or symlinked layout fails closed and is never repaired', () => {
    const missing = mkRoot();
    store().initializeEventualControl(missing, v2Control());
    fs.unlinkSync(file(missing));
    fails('control_missing', () => store().readControl(missing), 'file deleted under the sentinel');
    fails('control_already_initialized', () => store().initializeEventualControl(missing, v2Control()), 'sentinel is not reinvented');
    is(fs.existsSync(file(missing)), false, 'no control is written back');

    const corrupt = mkRoot();
    store().initializeEventualControl(corrupt, v2Control());
    fs.writeFileSync(file(corrupt), '{ not json');
    fails('control_unreadable', () => store().readControl(corrupt), 'corrupt control');
    fails('control_already_initialized', () => store().initializeEventualControl(corrupt, v2Control()), 'not overwritten');

    const linked = mkRoot();
    fs.mkdirSync(dir(linked), {mode: 0o700});
    const real = path.join(linked, 'v2.json');
    fs.writeFileSync(real, JSON.stringify(v2Control()));
    fs.symlinkSync(real, file(linked));
    fails('control_unreadable', () => store().readControl(linked), 'symlinked control file');

    const linkedDir = mkRoot();
    const realDir = path.join(linkedDir, 'real-control');
    fs.mkdirSync(realDir, {mode: 0o700});
    fs.writeFileSync(path.join(realDir, 'control.json'), JSON.stringify(v2Control()));
    fs.symlinkSync(realDir, dir(linkedDir));
    fails('control_unreadable', () => store().readControl(linkedDir), 'symlinked sentinel');
    fails('control_already_initialized', () => store().initializeEventualControl(linkedDir, v2Control()), 'symlink is not replaced');

    const enrolled = mkRoot();
    const v1Open = {...v1Held(), revision: 1, publication: 'open', activeEpochId: null, owner: null, reason: null};
    store().initializeControl(enrolled, v1Open);
    fails('control_already_initialized', () => store().initializeEventualControl(enrolled, v2Control()), 'a v1 enrollment is not overwritten');
    eq(store().readControl(enrolled), v1Open, 'the v1 record survives');
  });

  test('a root fsync failure keeps the sentinel and releases the lock', () => {
    const root = mkRoot();
    const boom = new Error('injected-root-fsync');
    const fsImpl = Object.create(fs);
    fsImpl.fsyncSync = () => { throw boom; };
    assert.throws(() => store().initializeEventualControl(root, v2Control(), {fsImpl}), (error) => error === boom);
    is(fs.existsSync(dir(root)), true, 'sentinel stays');
    is(fs.existsSync(file(root)), false, 'no control written');
    fails('control_missing', () => store().readControl(root), 'the sentinel is now damage');
    lockFree(root);
    fails('control_already_initialized', () => store().initializeEventualControl(root, v2Control()), 'no repair later');
  });

  test('migrateControlV2 upgrades a held, promotion-free v1 control by exactly one revision', () => {
    const root = mkRoot();
    const current = v1Held();
    seed(root, current);
    const next = v2Control({revision: 4});
    eq(store().migrateControlV2(root, 3, next), next);
    const after = store().readControl(root);
    eq(after, next);
    for (const field of ['installationId', 'publisherId', 'target', 'remote', 'remoteUrl', 'remoteBranch', 'activeEpochId', 'owner', 'reason']) {
      is(after[field], current[field], `${field} is unchanged by the migration`);
    }
    is(after.promotion, null, 'no promotion is invented');
    is(after.integration.intentId, null, 'no integration intent is invented');
    lockFree(root);
  });

  test('migrateControlV2 refuses every state but a held v1 control and never rewrites it', () => {
    const states = [
      ['publication_held', v1Held({publication: 'open', activeEpochId: null, owner: null, reason: null}), 'v1 open'],
      ['publication_held', v1Held({publication: 'holding'}), 'v1 holding'],
      ['control_invalid', v1Held({promotion: promotion()}), 'v1 held with a promotion'],
    ];
    for (const [code, current, label] of states) {
      const root = mkRoot();
      seed(root, current);
      const before = bytes(root);
      fails(code, () => store().migrateControlV2(root, 3, v2Control({revision: 4})), label);
      is(bytes(root), before, `${label}: original bytes intact`);
      lockFree(root);
    }
    const root = mkRoot();
    seed(root, v1Held());
    fails('control_revision_conflict', () => store().migrateControlV2(root, 3, v2Control({revision: 6})), 'revision jump');
    fails('control_revision_conflict', () => store().migrateControlV2(root, 2, v2Control({revision: 3})), 'stale expectedRevision');
    fails('control_identity_mismatch', () => store().migrateControlV2(root, 3, v2Control({revision: 4, remoteBranch: 'release'})), 'identity drift');
    fails('control_identity_mismatch', () => store().migrateControlV2(root, 3, v2Control({revision: 4, activeEpochId: 'e2'})), 'the epoch cannot be renamed');
    fails('control_identity_mismatch', () => store().migrateControlV2(root, 3, v2Control({revision: 4, owner: 'other'})), 'the hold owner cannot change');
    fails('control_identity_mismatch', () => store().migrateControlV2(root, 3, v2Control({revision: 4, reason: 'other'})), 'the hold reason cannot change');
    fails('control_invalid', () => store().migrateControlV2(root, 3, v2Control({revision: 4, integration: integrationV2(intent)})), 'an intent is not migrated in');
    fails('control_invalid', () => store().migrateControlV2(root, 3, v2Control({revision: 4, integration: integrationV2({generation: 2})})), 'a migration starts at generation 1');
    fails('control_invalid', () => store().migrateControlV2(root, 3, v2Control({revision: 4, publication: 'open', activeEpochId: null, owner: null, reason: null})), 'an open v2 target');
    fails('control_invalid', () => store().migrateControlV2(root, 0, v2Control({revision: 1})), 'bad expectedRevision');
    fails('control_invalid', () => store().migrateControlV2(root, 3, v1Held({revision: 4})), 'a v1 target');
    fails('epoch_not_initialized', () => store().migrateControlV2(mkRoot(), 1, v2Control({revision: 2})), 'unenrolled root');
    const v2root = mkRoot();
    store().initializeEventualControl(v2root, v2Control());
    fails('control_already_initialized', () => store().migrateControlV2(v2root, 1, v2Control({revision: 2})), 'already v2');
    eq(store().readControl(root), v1Held(), 'the v1 control is exactly as seeded');
  });

  test('replaceControl bounds the v2 generation and forbids a version move', () => {
    const root = mkRoot();
    store().initializeEventualControl(root, v2Control());
    is(store().replaceControl(root, 1, v2Control({revision: 2})).integration.generation, 1, 'a generation may stay');
    const advanced = v2Control({revision: 3, integration: integrationV2({generation: 2})});
    eq(store().replaceControl(root, 2, advanced), advanced);
    is(store().readControl(root).promotion, null, 'replaceControl never invents a promotion');
    is(store().readControl(root).integration.intentId, null, 'replaceControl never invents an intent');
    fails('control_revision_conflict', () => store().replaceControl(root, 3, v2Control({revision: 4, integration: integrationV2({generation: 4})})), 'generation jump');
    fails('control_revision_conflict', () => store().replaceControl(root, 3, v2Control({revision: 4, integration: integrationV2({generation: 1})})), 'generation decrease');
    fails('control_identity_mismatch', () => store().replaceControl(root, 3, v2Control({revision: 4, integration: integrationV2({generation: 2, validatedRef: 'refs/heads/validated/other'})})), 'integration.validatedRef');
    // A schema-valid drift target: integration-ref mode may not name the target ref, so it names
    // another one — otherwise validateControl refuses (control_invalid) before the immutability rule.
    fails('control_identity_mismatch', () => store().replaceControl(root, 3, v2Control({revision: 4, integration: integrationV2({generation: 2, mode: 'integration-ref', ref: 'refs/heads/landing/other'})})), 'integration.mode');
    fails('control_invalid', () => store().replaceControl(root, 3, v1Held({revision: 4})), 'downgrade to v1');
    is(store().readControl(root).integration.generation, 2, 'refusals changed nothing');
    // integration.ref drift needs a mode that may name another ref, since optimistic-main is pinned
    // to the control target.
    const refMode = integrationV2({mode: 'integration-ref', ref: 'refs/heads/landing/a', validatedRef: 'refs/heads/validated/main'});
    const refRoot = mkRoot();
    store().initializeEventualControl(refRoot, v2Control({integration: refMode}));
    fails('control_identity_mismatch', () => store().replaceControl(refRoot, 1, v2Control({revision: 2, integration: {...refMode, ref: 'refs/heads/landing/b'}})), 'integration.ref');
    is(store().readControl(refRoot).integration.ref, 'refs/heads/landing/a', 'the ref is unchanged');
    const v1root = mkRoot();
    seed(v1root, v1Held());
    fails('control_invalid', () => store().replaceControl(v1root, 3, v2Control({revision: 4})), 'implicit v1 -> v2');
    is(store().readControl(v1root).controlVersion, 1, 'v1 stays v1');
  });

  test('enrollEventualControl initializes an unenrolled root under the admission lock', () => {
    const root = mkRoot();
    const result = admit().enrollEventualControl(root, v2Control(), {pid: 101, kill: kill(new Set())});
    is(result.action, 'initialized');
    eq(store().readControl(root), v2Control());
    is(result.control.revision, 1);
    lockFree(root);
  });

  test('enrollEventualControl refuses while a push is live and reaps a dead one', () => {
    const live = mkRoot();
    const probe = kill(new Set([101]));
    admit().admitPublish(live, REQ, {pid: 101, kill: probe});
    fails('publication_busy', () => admit().enrollEventualControl(live, v2Control(), {pid: 101, kill: probe}), 'live push');
    is(fs.existsSync(dir(live)), false, 'no control is created');
    is(store().readControl(live), null, 'still unenrolled');
    is(fs.readdirSync(path.join(live, 'publication-admission', 'records')).length, 1, 'the live record is kept');
    lockFree(live);

    const dead = mkRoot();
    const deadProbe = kill(new Set());
    admit().admitPublish(dead, REQ, {pid: 101, kill: deadProbe});
    is(admit().enrollEventualControl(dead, v2Control(), {pid: 101, kill: deadProbe}).action, 'initialized');
    eq(fs.readdirSync(path.join(dead, 'publication-admission', 'records')), [], 'the dead record is reaped');
    lockFree(dead);
  });

  test('enrollEventualControl migrates a drained held v1 control and refuses a live push', () => {
    // A v1 hold cannot be written while a push is live, so the record is admitted first and the
    // hold follows (the real drain flow): the record outlives the transition, which is exactly the
    // state enrollment must refuse to migrate through.
    const heldWithPush = () => {
      const root = mkRoot();
      store().initializeControl(root, {...v1Held(), revision: 1, publication: 'open', activeEpochId: null, owner: null, reason: null});
      admit().admitPublish(root, REQ, {pid: 101, kill: kill(new Set([101]))});
      store().replaceControl(root, 1, v1Held({revision: 2}));
      is(store().readControl(root).publication, 'held', 'held');
      is(fs.readdirSync(path.join(root, 'publication-admission', 'records')).length, 1, 'one admitted record');
      return root;
    };
    const live = heldWithPush();
    fails('publication_busy', () => admit().enrollEventualControl(live, v2Control({revision: 3}), {expectedRevision: 2, pid: 101, kill: kill(new Set([101]))}), 'v1 held with a live push');
    is(store().readControl(live).controlVersion, 1, 'not migrated while a push is live');
    is(fs.readdirSync(path.join(live, 'publication-admission', 'records')).length, 1, 'the live record is kept');
    lockFree(live);

    const drained = heldWithPush();
    is(admit().enrollEventualControl(drained, v2Control({revision: 3}), {expectedRevision: 2, pid: 101, kill: kill(new Set())}).action, 'migrated');
    is(store().readControl(drained).controlVersion, 2);
    is(store().readControl(drained).revision, 3);
    eq(fs.readdirSync(path.join(drained, 'publication-admission', 'records')), [], 'the drained record is reaped');
    lockFree(drained);
  });

  test('enrollEventualControl refuses an open v1 control, an existing v2 control and bad options', () => {
    const open = mkRoot();
    store().initializeControl(open, {...v1Held(), revision: 1, publication: 'open', activeEpochId: null, owner: null, reason: null});
    const before = store().readControl(open);
    fails('publication_held', () => admit().enrollEventualControl(open, v2Control({revision: 2}), {expectedRevision: 1, pid: 101, kill: kill(new Set())}), 'v1 open');
    eq(store().readControl(open), before, 'the control is untouched');
    lockFree(open);

    const enrolled = mkRoot();
    store().initializeEventualControl(enrolled, v2Control());
    const first = store().readControl(enrolled);
    fails('control_already_initialized', () => admit().enrollEventualControl(enrolled, v2Control({revision: 2}), {expectedRevision: 1, pid: 101, kill: kill(new Set())}), 'already v2');
    eq(store().readControl(enrolled), first, 'the v2 control is untouched');
    fails('publication_target_mismatch', () => admit().enrollEventualControl(mkRoot(), v2Control(), {pid: 0, kill: kill(new Set())}), 'bad pid');
    fails('publication_target_mismatch', () => admit().enrollEventualControl(mkRoot(), v2Control(), {pid: 101, kill: null}), 'bad kill');
    lockFree(enrolled);
  });
});
