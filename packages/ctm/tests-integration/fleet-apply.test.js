'use strict';

// The box-side apply primitive, end to end against REAL git and a FAKE CTM HTTP surface.
//
//   a bundle A..B that changes ONLY packages/ctm/package-lock.json fast-forwards the
//          box to B with verdict `updated`, and `npm ci`/`npm rebuild` ran ONLY in that package.
//   when /readyz never reports B, the box goes back to A with verdict `rolled_back`, and the
//          rollback's restart carried force=true (the one place force is ever sent).
//   a dirty tree is 409 `dirty` with refs/fleet/incoming untouched; a head the target does not
//          contain is 409 `diverged`; a body over the cap is 413 and leaves no file behind.
//   a busy update-gate parks the apply in state `waiting_idle` with NO restart call; when the
//          gate clears there is exactly one restart call and the URL carries no force.
//   two concurrent bundle POSTs → exactly one 202 and one 409 `in_progress`; a lock holding a
//          DEAD pid is reclaimed.
//
//  adds the
// `--local` mode of the same helper — a move of main the box made ITSELF, so no bundle, no step 3, and
// no step 9:
//
//   busy gate ×3 then idle → exactly one non-force restart, /readyz reports the target → 0 updated
//   /readyz never reports the target → 6 manual_intervention, NO `git reset` anywhere, HEAD intact
//   main advances to a DESCENDANT while the apply waits → `adopted`, one restart, the NEW sha
//   ' main advances right after the restart was accepted → a second idle loop and a second restart
//   HEAD != to at start → 3 head_moved (nothing polled); a non-descendant mid-wait → 3 superseded
//
// Nothing here touches the real repo, real npm, or ports 3456/3457: every repo is a temp clone under
// os.tmpdir(), `runCmd` is a recorder, and the HTTP surface is a fake bound to a leased port. Git
// calls go through execFileSync with sanitizedGitEnv() (a past fixture once wiped a real
// GIT_DIR) and GIT_CONFIG_NOSYSTEM/HOME keep the host's /etc/gitconfig hook chain out of the fixture.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { binDirName } = require('@memda/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { Readable, PassThrough } = require('node:stream');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { pickPortNumber } = require('../tests/helpers/server-fixture');
const fleetUpdate = require('../lib/fleet-update');
const { collectClosureFiles } = require('../lib/host-closure-hash');
const { lockfilesFor, repoLockfiles, governedDirs, isWorkspaceTree } = require('@memda/shared/lockfiles');
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const {
  runFleetApply, gateBlockingCount, parseFleetApplyArgs, MAX_RESTART_LOOPS,
  FLEET_LOCKFILES, FLEET_PROJECTS, INSTALL_STEPS, fleetLockfilesFor, installStepsFor,
} = require('../../../tools/fleet-apply');
// Project directories come from the layout table: tools spells packages/ctm/ and packages/agent/, the OSS
// export packages/ctm/ and packages/agent/, and an expectation string is not a path the export can rewrite.
const { ctm: CTM_DIR, 'memda': AGENT_DIR } = projectDirs();
// The same table's workspace-directory spellings (`packages/ctm`, `packages/agent`): the export's
// `packages/*` layout, which the workspace-shaped fixture below models in EITHER tree, so its package
// directories come from the table's own keys rather than from a written-down path.
const workspaceDir = (project) => [...NAME_TO_PROJECT].find(([name, id]) => id === project && name.includes('/') && !name.startsWith('@'))[0];
const WS_CTM_DIR = workspaceDir(NAME_TO_PROJECT.get('@memda/ctm'));
const WS_AGENT_DIR = workspaceDir(NAME_TO_PROJECT.get('@memda/agent'));
// The lockfile shape comes from the tree too: tools keeps one lockfile per project, the export is an npm
// workspace with ONE root lockfile (packages/shared/lockfiles.js). The hub fixture mirrors this tree's shape, so B
// moves the lockfile that governs CTM here, and the forward installs are the ones that lockfile runs.
const REPO = path.resolve(__dirname, '..', '..', '..');
const WORKSPACE = isWorkspaceTree(REPO);
const CTM_LOCK = WORKSPACE ? 'package-lock.json' : `${CTM_DIR}/package-lock.json`;
const FORWARD_NPM = WORKSPACE
  ? ['.:npm ci --no-audit --no-fund', '.:npm rebuild better-sqlite3 sqlite-vec tree-sitter-bash node-pty --ignore-scripts=false']
  : [`${CTM_DIR}:npm ci --no-audit --no-fund`, `${CTM_DIR}:npm rebuild better-sqlite3 node-pty`];
/** `<dir>:npm <args>` for every npm call, the repo root spelled `.`. */
const npmLines = (calls, root) => calls.filter((call) => call.cmd === 'npm')
  .map((call) => `${path.relative(root, call.cwd) || '.'}:npm ${call.args.join(' ')}`);

/** A pid that cannot be running: asserted dead before any test relies on it. */
const DEAD_PID = 999999;

let tmpRoot = '';
let hubDir = '';
let bundlePath = '';
let shaA = '';
let shaB = '';
/** The verdict the in-process apply returned, filled by the fake spawnHelper (one test at a time). */
let outcome = null;

/** The base env for every fixture git call — identity + HOME pinned to the temp tree. */
function baseGitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'ctm test',
    GIT_AUTHOR_EMAIL: 'ctm-test@invalid',
    GIT_COMMITTER_NAME: 'ctm test',
    GIT_COMMITTER_EMAIL: 'ctm-test@invalid',
    HOME: tmpRoot,
  };
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: sanitizedGitEnv(baseGitEnv()) }).trim();
}

/** The box's `runGit`: argv array, sanitized env, `{ code, stdout, stderr }` — never a throw. */
async function boxGit(args, { cwd } = {}) {
  try {
    const stdout = execFileSync('git', args, { cwd, encoding: 'utf8', env: sanitizedGitEnv(baseGitEnv()) });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      code: Number.isInteger(error.status) ? error.status : 1,
      stdout: String(error.stdout == null ? '' : error.stdout),
      stderr: String(error.stderr == null ? '' : error.stderr),
    };
  }
}

/** A recorder standing in for npm/deps-doctor: nothing is installed, every call is captured. */
function makeRunCmd() {
  const calls = [];
  const run = async (cmd, args, { cwd } = {}) => { calls.push({ cmd, args: args.slice(), cwd }); return { code: 0, stdout: '', stderr: '' }; };
  return { calls, run };
}

/** A fresh clone of the hub, on `main`, reset back to `at`. */
function makeBox(name, { at = shaA } = {}) {
  const dir = path.join(tmpRoot, name);
  git(['clone', '--quiet', hubDir, dir], tmpRoot);
  git(['reset', '--hard', at], dir);
  return dir;
}

/**
 * The fake CTM surface the helper polls. `flipOnRestart` is the whole of vs the box is
 * "up" on the new build only if the restart actually made it so. `onRestart` is seam: a local
 * apply restarts a sha the BOX already moved to, so a test needs to move HEAD (and pick the sha /readyz
 * will report) at exactly the moment the restart is served.
 */
async function startBoxServer({ startSha, target, flipOnRestart = true, blockedPolls = 0, onRestart = null }) {
  const state = { readySha: startSha, gatePolls: 0, readyzProbes: 0, blockedPolls, restarts: [], memdaRestarts: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (status, body) => {
      const payload = JSON.stringify(body);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    };
    if (url.pathname === '/api/instance/update-gate') {
      state.gatePolls += 1;
      // The shape apiInstanceUpdateGate serves (server.js:55042): 409 + active_sessions while a
      // session would be interrupted, 200 + gate:'clear' when the box is idle.
      if (state.gatePolls <= state.blockedPolls) {
        send(409, { ok: false, gate: 'blocked', reason: 'active_sessions_would_be_interrupted', active_sessions: 1 });
        return;
      }
      send(200, { ok: true, gate: 'clear', reason: 'no_blocking_sessions', active_sessions: 0 });
      return;
    }
    if (url.pathname === '/api/restart/ctm') {
      state.restarts.push({ force: url.searchParams.get('force') === 'true', requester: String(req.headers['x-ctm-restart-requester'] || '') });
      if (onRestart) onRestart(state);
      else if (flipOnRestart) state.readySha = target;
      send(200, { ok: true, message: 'CTM server restarting...' });
      return;
    }
    if (url.pathname === '/api/restart/memda') {
      state.memdaRestarts.push({ requester: String(req.headers['x-ctm-restart-requester'] || '') });
      send(200, { ok: true });
      return;
    }
    if (url.pathname === '/readyz') {
      state.readyzProbes += 1;
      // Exactly the shape server.js:52032 serves (and tools/ctm-update:79-99 reads): build.sha.
      send(200, { ok: true, status: 'ready', build: { sha: state.readySha } });
      return;
    }
    send(404, { error: 'not_found' });
  });
  await new Promise((resolve, reject) => { // port 0: a picked number sat idle until listen (EADDRINUSE)
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    state,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * The SAME fake CTM surface as `startBoxServer`, but as an injected `fetchImpl` instead of a listening
 * socket: a sandbox that forbids `listen()` can still exercise the whole apply, and a case that only
 * needs the three routes does not have to own a port. Shapes are identical to the ones above.
 */
function makeFakeCtm({ startSha, target, flipOnRestart = true }) {
  const state = { readySha: startSha, gatePolls: 0, restarts: [] };
  const reply = (status, body) => ({ status, json: async () => body });
  const fetchImpl = async (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/instance/update-gate') {
      state.gatePolls += 1;
      return reply(200, { ok: true, gate: 'clear', reason: 'no_blocking_sessions', active_sessions: 0 });
    }
    if (parsed.pathname === '/api/restart/ctm') {
      state.restarts.push({ force: parsed.searchParams.get('force') === 'true' });
      if (flipOnRestart) state.readySha = target;
      return reply(200, { ok: true, message: 'CTM server restarting...' });
    }
    if (parsed.pathname === '/readyz') return reply(200, { ok: true, status: 'ready', build: { sha: state.readySha } });
    return reply(404, { error: 'not_found' });
  };
  return { state, fetchImpl };
}

/** The apply options every test shares; only the deltas matter per test. */
function applyOpts(boxDir, dataDir, baseUrl, extra = {}) {
  const runCmd = extra.runCmd || makeRunCmd();
  return {
    runCmd,
    opts: {
      to: shaB,
      repoRoot: boxDir,
      dataDir,
      baseUrl,
      runGit: boxGit,
      runCmd: runCmd.run,
      sleepImpl: async () => {},
      // 0 is the DISABLING value for the ready poll, not a shrunken budget (the test-timing lint's own
      // escape: "pass its disabling value"): the fake box flips /readyz the instant it answers the
      // restart, so one probe inside waitForReady() is the whole wait — never a wall-clock delay.
      readyTimeoutMs: 0,
      readyPollMs: 1,
      idlePollMs: 1,
      idleMaxMs: 5000,
      log: () => {},
      ...extra.opts,
    },
  };
}

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fleet-apply-'));
  hubDir = path.join(tmpRoot, 'hub');
  fs.mkdirSync(hubDir);
  git(['init', '--quiet'], hubDir);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main'], hubDir);
  fs.writeFileSync(path.join(hubDir, 'tracked.txt'), 'one\n');
  // The bin-dir probe file: the apply names deps-doctor through packages/shared/repo-root.js binScript().
  fs.mkdirSync(path.join(hubDir, REPO_BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(hubDir, REPO_BIN_DIR, 'bounded.js'), '');
  // The project directories exist from A on, as in every real tree: the fleet derives the lockfiles it
  // watches from the layout (tools/lib-repo-layout.js projectDirs -> packages/shared/lockfiles.js), not a literal list.
  // A workspace tree declares its packages in the root manifest and each carries its own package.json.
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(REPO, rel, 'package.json'), 'utf8'));
  if (WORKSPACE) {
    fs.writeFileSync(path.join(hubDir, 'package.json'), JSON.stringify({ private: true, workspaces: readJson('').workspaces }));
  }
  for (const dir of [CTM_DIR, AGENT_DIR]) {
    fs.mkdirSync(path.join(hubDir, dir), { recursive: true });
    fs.writeFileSync(path.join(hubDir, dir, '.keep'), '');
    if (WORKSPACE) fs.writeFileSync(path.join(hubDir, dir, 'package.json'), JSON.stringify({ name: readJson(dir).name }));
  }
  git(['add', '-A'], hubDir);
  git(['commit', '--quiet', '-m', 'A'], hubDir);
  shaA = git(['rev-parse', 'HEAD'], hubDir);
  // B changes ONLY the lockfile that governs CTM — the lock-diff case exists for.
  fs.writeFileSync(path.join(hubDir, CTM_LOCK), '{"lockfileVersion":3}\n');
  git(['add', '-A'], hubDir);
  git(['commit', '--quiet', '-m', 'B'], hubDir);
  shaB = git(['rev-parse', 'HEAD'], hubDir);
  bundlePath = path.join(tmpRoot, 'A..B.bundle');
  // The hub's own transfer command: the range into a named ref, so the box can fetch it.
  git(['bundle', 'create', bundlePath, `${shaA}..main`], hubDir);
});

test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

test('a bundle that changes only packages/ctm/package-lock.json lands on B, verdict updated', async () => {
  const boxDir = makeBox('box-a');
  const dataDir = path.join(tmpRoot, 'data-a');
  const server = await startBoxServer({ startSha: shaA, target: shaB });
  const runCmd = makeRunCmd();
  try {
    const bundle = fs.readFileSync(bundlePath);
    const response = await fleetUpdate.acceptFleetBundle(Readable.from([bundle]), {
      to: shaB,
      repoRoot: boxDir,
      dataDir,
      port: 0,
      runGit: boxGit,
      spawnHelper: async (sha) => {
        const opts = applyOpts(boxDir, dataDir, server.baseUrl, { runCmd });
        outcome = await runFleetApply({ ...opts.opts, to: sha });
      },
    });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    assert.deepEqual(response.body, { accepted: true, to: shaB });
    assert.equal(git(['rev-parse', 'HEAD'], boxDir), shaB, 'the box fast-forwarded to the pushed target');
    assert.equal(git(['rev-parse', 'refs/fleet/incoming'], boxDir), shaB);

    assert.equal(outcome.verdict, 'updated');
    assert.equal(outcome.code, 0);
    assert.equal(outcome.from, shaA);

    // installs ran ONLY in the package whose lockfile moved — never at the root, never in memda.
    assert.deepEqual(npmLines(runCmd.calls, boxDir), FORWARD_NPM);
    // …and the dependency verification ran for both packages (step 4's second half).
    // (deps-doctor --provision-missing runs first, over the whole tree; the per-package checks follow.)
    const doctors = runCmd.calls.filter((call) => call.cmd === process.execPath && call.args[1] !== '--provision-missing');
    assert.deepEqual(doctors.map((call) => path.relative(boxDir, call.args[1])).sort(), [CTM_DIR, AGENT_DIR].sort());
    assert.ok(runCmd.calls.some((call) => call.cmd === process.execPath && call.args[1] === '--provision-missing' && call.args[2] === boxDir),
      'step 4 provisions any package dir that has a lockfile but no install');

    // The final state is the honest terminal one.
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'fleet', 'state.json'), 'utf8'));
    assert.equal(state.state, 'idle');
    assert.equal(state.last.verdict, 'updated');
    assert.equal(state.last.from, shaA);
    assert.equal(state.last.to, shaB);
    assert.equal(server.state.restarts.length, 1, 'exactly one restart');
    assert.equal(server.state.restarts[0].force, false, 'the forward path never forces');
  } finally {
    await server.close();
  }
});

test('when /readyz never reports B the box rolls back to A, and the rollback restart forces', async () => {
  const boxDir = makeBox('box-b');
  const dataDir = path.join(tmpRoot, 'data-b');
  const server = await startBoxServer({ startSha: shaA, target: shaB, flipOnRestart: false });
  const runCmd = makeRunCmd();
  try {
    const response = await fleetUpdate.acceptFleetBundle(Readable.from([fs.readFileSync(bundlePath)]), {
      to: shaB,
      repoRoot: boxDir,
      dataDir,
      runGit: boxGit,
      spawnHelper: async (sha) => {
        const opts = applyOpts(boxDir, dataDir, server.baseUrl, { runCmd });
        outcome = await runFleetApply({ ...opts.opts, to: sha });
      },
    });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    assert.equal(git(['rev-parse', 'HEAD'], boxDir), shaA, 'the box is back on A');
    assert.equal(outcome.verdict, 'rolled_back');
    assert.equal(outcome.code, 5);
    assert.equal(outcome.reason, 'readyz_timeout');

    assert.equal(server.state.restarts.length, 2, 'the forward restart and the rollback restart');
    assert.equal(server.state.restarts[0].force, false);
    assert.equal(server.state.restarts[1].force, true, 'ONLY the rollback forces');
    assert.match(server.state.restarts[1].requester, /^fleet-apply-rollback pid=\d+$/);

    // the rollback re-installs the SAME lock-diff the forward pass installed. A bare (un-awaited)
    // promise there has no .length, so this pair would silently not run a second time — the box would
    // sit on `from`'s source with `to`'s node_modules.
    assert.deepEqual(npmLines(runCmd.calls, boxDir), [...FORWARD_NPM, ...FORWARD_NPM], 'the apply pass and the rollback pass each installed the changed package exactly once');

    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'fleet', 'state.json'), 'utf8'));
    assert.equal(state.state, 'idle');
    assert.equal(state.last.verdict, 'rolled_back');
  } finally {
    await server.close();
  }
});

test('a dirty tree is 409 dirty and refs/fleet/incoming never moves', async () => {
  const boxDir = makeBox('box-dirty');
  const dataDir = path.join(tmpRoot, 'data-dirty');
  fs.appendFileSync(path.join(boxDir, 'tracked.txt'), 'local work\n');
  const response = await fleetUpdate.acceptFleetBundle(Readable.from([fs.readFileSync(bundlePath)]), {
    to: shaB,
    repoRoot: boxDir,
    dataDir,
    runGit: boxGit,
    spawnHelper: () => { throw new Error('a refused bundle must never spawn the helper'); },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(response.body, { error: 'fleet_refused', reason: 'dirty' });
  assert.throws(() => git(['rev-parse', '--verify', 'refs/fleet/incoming'], boxDir), 'no incoming ref was written');
  assert.equal(git(['rev-parse', 'HEAD'], boxDir), shaA);
  // …and no bundle file survives the refusal (never write over local work).
  const incoming = path.join(dataDir, 'fleet', 'incoming');
  assert.deepEqual(fs.existsSync(incoming) ? fs.readdirSync(incoming) : [], []);
});

test('a head the target does not contain is 409 diverged', async () => {
  const boxDir = makeBox('box-diverged');
  const dataDir = path.join(tmpRoot, 'data-diverged');
  // A local commit on main that the hub's main does not contain: the box "diverged".
  fs.writeFileSync(path.join(boxDir, 'local-only.txt'), 'box work\n');
  git(['add', '-A'], boxDir);
  git(['commit', '--quiet', '-m', 'box-local'], boxDir);
  const response = await fleetUpdate.acceptFleetBundle(Readable.from([fs.readFileSync(bundlePath)]), {
    to: shaB,
    repoRoot: boxDir,
    dataDir,
    runGit: boxGit,
    spawnHelper: () => { throw new Error('a diverged box must never spawn the helper'); },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(response.body, { error: 'fleet_refused', reason: 'diverged' });
});

test('a body over the cap is 413 and leaves no file in fleet/incoming', async (t) => {
  const boxDir = makeBox('box-cap');
  const dataDir = path.join(tmpRoot, 'data-cap');
  const bundle = fs.readFileSync(bundlePath);
  assert.ok(bundle.length > 16, 'the fixture bundle is larger than the cap this test sets');
  const targetPath = path.join(dataDir, 'fleet', 'incoming', `${shaB}.bundle`);
  const fsp = require('node:fs/promises');
  const originalCreate = fs.createWriteStream;
  const originalUnlink = fsp.unlink;
  const openRequested = Promise.withResolvers();
  const allowOpen = Promise.withResolvers();
  const destroyed = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const cleanupStarted = Promise.withResolvers();
  const allowCleanup = Promise.withResolvers();
  const cleanupOrder = [];
  let streamClosed = false;
  let cleanupBeforeClose = false;
  t.after(() => allowOpen.resolve());
  t.after(() => allowCleanup.resolve());
  t.mock.method(fs, 'createWriteStream', (file, options) => {
    if (file !== targetPath) return originalCreate(file, options);
    const out = originalCreate(file, { ...options, fs: {
      open(...args) {
        openRequested.resolve();
        allowOpen.promise.then(() => fs.open(...args));
      },
      close: fs.close, write: fs.write, writev: fs.writev,
    } });
    out.once('close', () => { streamClosed = true; closed.resolve(); });
    const destroy = out.destroy;
    out.destroy = function (...args) {
      const result = destroy.apply(this, args);
      destroyed.resolve();
      return result;
    };
    return out;
  });
  t.mock.method(fsp, 'unlink', async (file, ...args) => {
    if (file === targetPath) {
      if (!streamClosed) cleanupBeforeClose = true;
      cleanupOrder.push('bundle');
      cleanupStarted.resolve();
      await allowCleanup.promise;
    } else if (file === fleetUpdate.fleetApplyLockPath(dataDir)) cleanupOrder.push('lock');
    return originalUnlink(file, ...args);
  });
  const responsePending = fleetUpdate.acceptFleetBundle(Readable.from([bundle]), {
    to: shaB,
    repoRoot: boxDir,
    dataDir,
    runGit: boxGit,
    maxBytes: 16,
    spawnHelper: () => { throw new Error('an oversized bundle must never spawn the helper'); },
  });
  await Promise.all([openRequested.promise, destroyed.promise]);
  allowOpen.resolve();
  await cleanupStarted.promise;
  const concurrent = await fleetUpdate.acquireFleetApplyLock(dataDir);
  if (concurrent.ok) await fleetUpdate.releaseFleetApplyLock(concurrent);
  allowCleanup.resolve();
  const response = await responsePending;
  await closed.promise;
  assert.equal(cleanupBeforeClose, false, 'partial-file cleanup must follow the real write-stream close');
  assert.equal(concurrent.ok, false, 'a later same-target upload cannot own the path during cleanup');
  assert.deepEqual(cleanupOrder, ['bundle', 'lock']);
  assert.equal(response.status, 413);
  assert.deepEqual(response.body, { error: 'fleet_bundle_too_large' });
  const incoming = path.join(dataDir, 'fleet', 'incoming');
  assert.deepEqual(fs.existsSync(incoming) ? fs.readdirSync(incoming) : [], [], 'the partial file is unlinked');
  assert.throws(() => git(['rev-parse', '--verify', 'refs/fleet/incoming'], boxDir), 'no ref moved');
});

test('a write-stream open failure closes and refuses without leaving an incoming file', async (t) => {
  const boxDir = makeBox('box-open-error');
  const dataDir = path.join(tmpRoot, 'data-open-error');
  const targetPath = path.join(dataDir, 'fleet', 'incoming', `${shaB}.bundle`);
  const originalCreate = fs.createWriteStream;
  let openFailed = false;
  t.mock.method(fs, 'createWriteStream', (file, options) => {
    if (file !== targetPath) return originalCreate(file, options);
    return originalCreate(file, { ...options, fs: {
      open(...args) {
        const callback = args[args.length - 1];
        queueMicrotask(() => {
          openFailed = true;
          callback(Object.assign(new Error('controlled write-stream open failure'), { code: 'EACCES' }));
        });
      },
      close: fs.close, write: fs.write, writev: fs.writev,
    } });
  });
  const response = await fleetUpdate.acceptFleetBundle(Readable.from([Buffer.alloc(0)]), {
    to: shaB, repoRoot: boxDir, dataDir, runGit: boxGit,
    spawnHelper: () => { throw new Error('a failed upload must never spawn the helper'); },
  });
  assert.equal(openFailed, true);
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { error: 'fleet_bundle_invalid' });
  assert.deepEqual(fs.readdirSync(path.dirname(targetPath)), []);
});

test('a busy gate parks the apply in waiting_idle with no restart; clearing it restarts exactly once, unforced', async () => {
  const boxDir = makeBox('box-idle');
  const dataDir = path.join(tmpRoot, 'data-idle');
  const server = await startBoxServer({ startSha: shaA, target: shaB, blockedPolls: 3 });
  const runCmd = makeRunCmd();
  const observed = [];
  // The route's half of it parks the bundle in refs/fleet/incoming and then starts the helper,
  // so step 3 (`merge --ff-only refs/fleet/incoming`) has something to merge. acceptFleetBundle does
  // this itself; here the helper is driven directly to observe the idle wait.
  git(['fetch', bundlePath, '+refs/heads/main:refs/fleet/incoming'], boxDir);
  assert.equal(git(['rev-parse', 'refs/fleet/incoming'], boxDir), shaB);
  const statePath = path.join(dataDir, 'fleet', 'state.json');
  const readState = () => {
    try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return null; } // expected: not written yet
  };
  try {
    const opts = applyOpts(boxDir, dataDir, server.baseUrl, {
      runCmd,
      // The idle wait is the ONLY place sleepImpl runs before the restart, so this is a deterministic
      // read of "what the box says while it is waiting for the guard".
      opts: {
        sleepImpl: async () => {
          const state = readState();
          if (state && state.state === 'waiting_idle') observed.push({ state: state.state, restarts: server.state.restarts.length });
        },
      },
    });
    const result = await runFleetApply(opts.opts);
    assert.equal(result.verdict, 'updated');
    assert.ok(observed.length >= 1, 'the apply really waited on the gate');
    assert.ok(observed.every((row) => row.state === 'waiting_idle'), 'the state while waiting is waiting_idle');
    assert.ok(observed.every((row) => row.restarts === 0), 'no restart call before the gate cleared');
    assert.equal(server.state.restarts.length, 1, 'exactly one restart call');
    assert.equal(server.state.restarts[0].force, false, 'the URL carries no force');
    assert.equal(git(['rev-parse', 'HEAD'], boxDir), shaB);
  } finally {
    await server.close();
  }
});

test('concurrent lock acquisition never reclaims a live PID being published', async (t) => {
  const dataDir = path.join(tmpRoot, 'data-lock-publication');
  const lockPath = fleetUpdate.fleetApplyLockPath(dataDir);
  const fsp = require('node:fs/promises');
  const originalOpen = fsp.open;
  const acquisitionSettled = Promise.withResolvers();
  let intercepted = false;
  const openMock = t.mock.method(fsp, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (args[0] === lockPath && !intercepted) {
      intercepted = true;
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = async (...values) => {
        await acquisitionSettled.promise;
        return writeFile(...values);
      };
    }
    return handle;
  });
  // Either acquisition releases the write barrier. Atomic publication via a prewritten candidate
  // need not open lockPath directly, so this does not wait for an implementation-specific hook.
  const acquisitions = [fleetUpdate.acquireFleetApplyLock(dataDir), fleetUpdate.acquireFleetApplyLock(dataDir)];
  for (const acquisition of acquisitions) acquisition.then(acquisitionSettled.resolve, acquisitionSettled.resolve);
  try {
    const results = await Promise.all(acquisitions);
    assert.equal(results.filter((result) => result.ok).length, 1, 'exactly one caller owns the lock');
    assert.deepEqual(results.filter((result) => !result.ok), [{ ok: false, live: true, pid: process.pid, path: lockPath }]);
    assert.equal(await fsp.readFile(lockPath, 'utf8'), String(process.pid), 'the published lock contains the live owner PID');
  } finally {
    acquisitionSettled.resolve();
    openMock.mock.restore();
    const finished = await Promise.allSettled(acquisitions);
    await Promise.all(finished.filter((result) => result.status === 'fulfilled' && result.value.ok)
      .map((result) => fleetUpdate.releaseFleetApplyLock(result.value)));
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});

test('two concurrent bundle posts → exactly one 202 and one 409 in_progress', async () => {
  const boxDir = makeBox('box-race');
  const dataDir = path.join(tmpRoot, 'data-race');
  const bundle = fs.readFileSync(bundlePath);
  const heldBody = new PassThrough();
  const holderEntered = Promise.withResolvers();
  let handoffs = 0;
  const call = (req) => fleetUpdate.acceptFleetBundle(req, {
    to: shaB,
    repoRoot: boxDir,
    dataDir,
    runGit: (...args) => { holderEntered.resolve(); return boxGit(...args); },
    spawnHelper: async () => { handoffs += 1; }, // nothing runs the apply here
  });
  const firstPending = call(heldBody);
  firstPending.catch(holderEntered.reject);
  try {
    await holderEntered.promise; // runGit is reached only after the first request owns the lock
    const second = await call(Readable.from([bundle]));
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.deepEqual(second.body, { error: 'fleet_refused', reason: 'in_progress' });
    heldBody.end(bundle);
    const first = await firstPending;
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(handoffs, 1, 'only the holder hands off to the helper');
  } finally {
    try {
      if (!heldBody.writableEnded) heldBody.end(bundle);
      await firstPending;
    } finally { heldBody.destroy(); }
  }
});

test('a slow lock write never lets a concurrent loser reclaim the live lock (exactly one winner)', async () => {
  // Root cause of the recurring flake: the winner's lock file existed EMPTY between open('wx')
  // and its pid write, and a loser read pid 0 as a dead holder and reclaimed it. On a loaded host that
  // window is long. Causal barrier, no timer: a FileHandle write (the old open+write lock path) waits
  // until some caller has READ a lock file, which forces the loser's read into that window (old code:
  // 2+ winners in every round). The lock file must now only ever appear complete.
  const fsp = require('node:fs/promises');
  const handle = await fsp.open(__filename, 'r');
  const proto = Object.getPrototypeOf(handle);
  await handle.close();
  let lockRead = null;
  let signalLockRead = () => {};
  const resetBarrier = () => { lockRead = new Promise((resolve) => { signalLockRead = resolve; }); };
  resetBarrier();
  const origHandleWrite = proto.writeFile;
  const origRead = fsp.readFile;
  proto.writeFile = async function gated(...args) { await lockRead; return origHandleWrite.apply(this, args); };
  fsp.readFile = async (file, ...rest) => {
    try { return await origRead(file, ...rest); } finally { if (String(file).endsWith('apply.lock')) signalLockRead(); }
  };
  try {
    for (let round = 0; round < 5; round += 1) {
      const dataDir = path.join(tmpRoot, `data-slow-lock-${round}`);
      const results = await Promise.all(Array.from({ length: 6 }, () => fleetUpdate.acquireFleetApplyLock(dataDir)));
      assert.equal(results.filter((r) => r.ok).length, 1, `round ${round}: exactly one winner`);
      assert.ok(results.filter((r) => !r.ok).every((r) => r.live === true), 'every loser saw a LIVE holder');
      await fleetUpdate.releaseFleetApplyLock(results.find((r) => r.ok));
      resetBarrier();
    }
  } finally {
    proto.writeFile = origHandleWrite;
    fsp.readFile = origRead;
    signalLockRead();
  }
});

test('a lock holding a DEAD pid is reclaimed', async () => {
  assert.equal(fleetUpdate.isPidAlive(DEAD_PID), false, 'the dead-pid fixture must really be dead on this host');
  const boxDir = makeBox('box-stale');
  const dataDir = path.join(tmpRoot, 'data-stale');
  const fleetDir = path.join(dataDir, 'fleet');
  fs.mkdirSync(fleetDir, { recursive: true });
  fs.writeFileSync(path.join(fleetDir, 'apply.lock'), String(DEAD_PID));
  const response = await fleetUpdate.acceptFleetBundle(Readable.from([fs.readFileSync(bundlePath)]), {
    to: shaB,
    repoRoot: boxDir,
    dataDir,
    runGit: boxGit,
    spawnHelper: async () => {},
  });
  assert.equal(response.status, 202, JSON.stringify(response.body));
  assert.equal(fs.existsSync(path.join(fleetDir, 'apply.lock')), false, 'the stale lock is gone (released on hand-off)');
});

test('acceptFleetBundle refuses a malformed target and a non-sha before touching git', async () => {
  const dataDir = path.join(tmpRoot, 'data-bad');
  const response = await fleetUpdate.acceptFleetBundle(Readable.from([Buffer.alloc(0)]), {
    to: 'main',
    repoRoot: path.join(tmpRoot, 'hopefully-unused'),
    dataDir,
    runGit: async () => { throw new Error('no git call may run for a malformed target'); },
    spawnHelper: () => { throw new Error('never spawns'); },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { error: 'fleet_bad_target' });
});

test('waitForReady polls on the INJECTED clock: a fast-forwarded `now` ends the wait, Date.now never does', async () => {
  const boxDir = makeBox('box-clock');
  const dataDir = path.join(tmpRoot, 'data-clock');
  // readyz never reports the target, so the only way out of step 7 is the deadline — read from `now`.
  const server = await startBoxServer({ startSha: shaA, target: shaB, flipOnRestart: false });
  let clock = 0;
  try {
    git(['fetch', bundlePath, '+refs/heads/main:refs/fleet/incoming'], boxDir);
    const result = await runFleetApply({
      to: shaB,
      repoRoot: boxDir,
      dataDir,
      baseUrl: server.baseUrl,
      runGit: boxGit,
      runCmd: makeRunCmd().run,
      // No readyTimeoutMs: the PRODUCTION default (180 s) is the budget, and the injected clock
      // burns through it 60 s at a time, so this finishes in microseconds. If waitForReady read
      // Date.now() instead, the same call would block for three real minutes and fail the file.
      now: () => clock,
      sleepImpl: async () => { clock += 60000; },
      log: () => {},
    });
    assert.equal(result.verdict, 'rolled_back');
    assert.equal(result.reason, 'readyz_timeout');
    assert.ok(clock >= 180000, `the injected clock really ran past the default budget (clock=${clock})`);
    // The WORK COUNTER, not a time budget: the injected clock went past 180 s in three sleeps, so the
    // forward wait probed four times, the rollback confirm once, and already-running read once
    // before the forward POST. If waitForReady read Date.now() instead, `now()` would never reach the
    // deadline and this loop could not come back this small — it would spin on the injected sleep for
    // three real minutes.
    assert.equal(server.state.readyzProbes, 6, 'one read + four forward probes + one confirming probe, all on the injected clock');
  } finally {
    await server.close();
  }
});

// ── how the helper is launched, per supervisor ────────────────────────────────────────────────
//
// On a systemd host the CTM restart (exit 42) makes systemd stop `ctm.service` and reap its WHOLE
// cgroup (KillMode=control-group), so a `detached: true` child would die in the middle of step 7 —
// the box would sit on `restarting` with nothing to roll it back. The unit's own process is told to
// use a transient user unit instead; every other platform keeps the detached child.

/** The launch-site spies: `execFileImpl` for systemd-run, `spawnImpl` for the fallback child. */
function makeLauncher({ execFileError = null } = {}) {
  const execCalls = [];
  const spawnCalls = [];
  return {
    execCalls,
    spawnCalls,
    execFileImpl: (cmd, argv, opts, cb) => { execCalls.push({ cmd, argv, opts }); cb(execFileError); return { unref() {} }; },
    spawnImpl: (...args) => { spawnCalls.push(args); return { unref() {} }; },
  };
}

test('a systemd service launches the helper as its own transient user unit, never a cgroup child', async () => {
  const dataDir = path.join(tmpRoot, 'data-systemd');
  const repoRoot = path.join(tmpRoot, 'systemd-repo');
  fs.mkdirSync(path.join(repoRoot, REPO_BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, REPO_BIN_DIR, 'bounded.js'), ''); // the bin-dir probe file (packages/shared/repo-root.js resolveBinDir)
  const launcher = makeLauncher();
  await fleetUpdate._spawnFleetApplyDetached(shaB, {
    repoRoot,
    dataDir,
    port: 3456,
    platform: 'linux',
    env: { INVOCATION_ID: 'b7f1', PATH: '/usr/bin' },
    execFileImpl: launcher.execFileImpl,
    spawnImpl: launcher.spawnImpl,
  });
  assert.equal(launcher.spawnCalls.length, 0, 'the systemd path must not ALSO start a bare child');
  assert.equal(launcher.execCalls.length, 1);
  const logPath = path.join(dataDir, 'fleet', `apply-${shaB.slice(0, 12)}.log`);
  assert.equal(launcher.execCalls[0].cmd, 'systemd-run');
  assert.deepEqual(launcher.execCalls[0].argv, [
    '--user',
    '--collect',
    '--quiet',
    `--unit=ctm-fleet-apply-${shaB.slice(0, 12)}`,
    `--working-directory=${repoRoot}`,
    '--setenv=CTM_PORT=3456',
    `--setenv=CTM_DATA_DIR=${dataDir}`,
    '-p', `StandardOutput=append:${logPath}`,
    '-p', `StandardError=append:${logPath}`,
    process.execPath,
    path.join(repoRoot, REPO_BIN_DIR, 'fleet-apply.js'),
    shaB,
  ]);
  assert.equal(launcher.execCalls[0].opts.timeout, 10000, 'systemd-run is a launcher, not the work');
});

test('launchd (and every non-systemd host) keeps the plain detached spawn', async () => {
  const dataDir = path.join(tmpRoot, 'data-launchd');
  const repoRoot = path.join(tmpRoot, 'launchd-repo');
  fs.mkdirSync(path.join(repoRoot, REPO_BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, REPO_BIN_DIR, 'bounded.js'), ''); // the bin-dir probe file (packages/shared/repo-root.js resolveBinDir)
  const launcher = makeLauncher();
  await fleetUpdate._spawnFleetApplyDetached(shaB, {
    repoRoot,
    dataDir,
    port: 3456,
    // INVOCATION_ID is present precisely to prove the PLATFORM gate, not just the env marker.
    platform: 'darwin',
    env: { INVOCATION_ID: 'b7f1' },
    execFileImpl: launcher.execFileImpl,
    spawnImpl: launcher.spawnImpl,
  });
  assert.equal(launcher.execCalls.length, 0, 'systemd-run is never used off Linux');
  assert.equal(launcher.spawnCalls.length, 1);
  const [cmd, argv, opts] = launcher.spawnCalls[0];
  assert.equal(cmd, process.execPath);
  assert.deepEqual(argv, [path.join(repoRoot, REPO_BIN_DIR, 'fleet-apply.js'), shaB]);
  assert.equal(opts.cwd, repoRoot);
  assert.equal(opts.detached, true, 'its own process group is what launchd leaves alone');
  assert.equal(opts.env.CTM_PORT, '3456');
  assert.equal(opts.env.CTM_DATA_DIR, dataDir);
  assert.equal(opts.stdio[0], 'ignore');
  assert.equal(opts.stdio[1], opts.stdio[2], 'stdout and stderr share the per-target log fd');
  assert.equal(typeof opts.stdio[1], 'number');
  assert.equal(fs.existsSync(path.join(dataDir, 'fleet', `apply-${shaB.slice(0, 12)}.log`)), true);
});

test('a systemd-run that cannot start falls back to the detached child and says so in the log', async () => {
  const dataDir = path.join(tmpRoot, 'data-systemd-fail');
  const repoRoot = path.join(tmpRoot, 'systemd-fail-repo');
  fs.mkdirSync(path.join(repoRoot, REPO_BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, REPO_BIN_DIR, 'bounded.js'), ''); // the bin-dir probe file (packages/shared/repo-root.js resolveBinDir)
  const launcher = makeLauncher({ execFileError: Object.assign(new Error('spawn systemd-run ENOENT'), { code: 'ENOENT' }) });
  await fleetUpdate._spawnFleetApplyDetached(shaB, {
    repoRoot,
    dataDir,
    port: 3456,
    platform: 'linux',
    env: { INVOCATION_ID: 'b7f1' },
    execFileImpl: launcher.execFileImpl,
    spawnImpl: launcher.spawnImpl,
  });
  assert.equal(launcher.execCalls.length, 1, 'systemd-run was tried first');
  assert.equal(launcher.spawnCalls.length, 1, 'and the apply still happened');
  const log = fs.readFileSync(path.join(dataDir, 'fleet', `apply-${shaB.slice(0, 12)}.log`), 'utf8');
  assert.match(log, /systemd-run could not start the apply unit \(spawn systemd-run ENOENT\); falling back to a detached child/);
});

// a blocked gate is never read as clear — a create in flight blocks with zero blocking sessions, and
// fleet-apply must stay in waiting_idle for it.
test('gateBlockingCount reads ok:false as busy even with zero active sessions', () => {
  assert.equal(gateBlockingCount({ ok: true, gate: 'clear', active_sessions: 0 }), 0);
  assert.equal(gateBlockingCount({ ok: false, gate: 'blocked', reason: 'create_in_progress', active_sessions: 1, pending_creates: 1 }), 1);
  assert.equal(gateBlockingCount({ ok: false, gate: 'blocked', active_sessions: 0 }), 1);
  assert.equal(gateBlockingCount({ ok: false, active_sessions: 3 }), 3);
  assert.equal(gateBlockingCount({ ok: false }), null);
  assert.equal(gateBlockingCount(null), null);
});

// ── `--local` — a move of main the box made ITSELF ────────────────────────
//
// No bundle is involved: main is already at the target, so the apply is nothing but "install the
// changed lockfiles, wait for the guard, restart without force, confirm the sha" — and NEVER a
// `git reset` (the new tip is already on origin; resetting would re-create the divergence). A newer
// move of main is adopted rather than lost, and only through this same helper.

/** Records every git argv the helper issues, so "no reset" is an assertion and not a promise. */
function makeGitRecorder() {
  const calls = [];
  const run = async (args, opts) => { calls.push(args.slice()); return boxGit(args, opts); };
  return { calls, run };
}

/** The `--local` options: `to` defaults to the box's own HEAD, which is what local mode requires. */
function localOpts(boxDir, dataDir, baseUrl, extra = {}) {
  const runCmd = extra.runCmd || makeRunCmd();
  return {
    runCmd,
    opts: {
      local: true,
      // `--now` by default — a fixture commit is "not quiet", so the coalescing policy would
      // otherwise hold each case below for its full 30 min (its own cases live in
      // tests/fleet-idle-restart.test.js, and they pass `urgent: false` plus their read seams).
      urgent: true,
      to: git(['rev-parse', 'HEAD'], boxDir),
      repoRoot: boxDir,
      dataDir,
      baseUrl,
      runGit: boxGit,
      runCmd: runCmd.run,
      sleepImpl: async () => {},
      // 0 is the DISABLING value for the ready poll, exactly as applyOpts uses it: the fake box
      // flips /readyz the instant it serves the restart, so one probe is the whole wait.
      readyTimeoutMs: 0,
      readyPollMs: 1,
      idlePollMs: 1,
      idleMaxMs: 5000,
      log: () => {},
      ...extra.opts,
    },
  };
}

/** A commit `main` can advance to inside this test — a descendant of the box's current HEAD. */
function commitOnMain(boxDir, message) {
  git(['commit', '--quiet', '--allow-empty', '-m', message], boxDir);
  return git(['rev-parse', 'HEAD'], boxDir);
}

test('--local waits out a busy gate, restarts once without force, and confirms the running sha', async () => {
  const boxDir = makeBox('box-local-a', { at: shaB });
  const dataDir = path.join(tmpRoot, 'data-local-a');
  const server = await startBoxServer({ startSha: shaA, target: shaB, blockedPolls: 3 });
  const runCmd = makeRunCmd();
  const logs = [];
  try {
    const opts = localOpts(boxDir, dataDir, server.baseUrl, { runCmd, opts: { log: (line) => logs.push(line) } });
    const result = await runFleetApply(opts.opts);

    assert.equal(result.code, 0, JSON.stringify(logs));
    assert.equal(result.verdict, 'updated');
    assert.equal(result.to, shaB);
    assert.equal(result.from, shaA, 'from is the RUNNING build /readyz reported, not HEAD');
    assert.ok(
      logs.includes(`local: from=${shaA.slice(0, 12)} (running build, /readyz build.sha)`),
      `the log names where from came from: ${JSON.stringify(logs)}`,
    );

    // Step 3 does not exist here: nothing was merged, and no incoming ref was ever touched.
    // (Checked through boxGit, which captures stderr, so the expected failure stays out of the TAP.)
    const incoming = await boxGit(['rev-parse', '--verify', 'refs/fleet/incoming'], { cwd: boxDir });
    assert.notEqual(incoming.code, 0, 'local mode never merges a bundle');
    assert.equal(git(['rev-parse', 'HEAD'], boxDir), shaB, 'HEAD was already there and is untouched');

    assert.equal(server.state.restarts.length, 1, 'exactly one restart');
    assert.equal(server.state.restarts[0].force, false, 'local mode never forces');
    assert.match(server.state.restarts[0].requester, new RegExp(`^fleet-apply pid=\\d+ to=${shaB.slice(0, 12)}$`));

    // from..to is the lock diff (convention), so exactly the one changed package installed.
    assert.deepEqual(npmLines(runCmd.calls, boxDir), FORWARD_NPM);

    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'fleet', 'state.json'), 'utf8'));
    assert.equal(state.state, 'idle');
    assert.equal(state.last.verdict, 'updated');
    assert.equal(state.last.from, shaA);
    assert.equal(state.last.to, shaB);
  } finally {
    await server.close();
  }
});

test('hub opt-out: --local in a clone with ctm.fleetSelfRestart=false refuses self_restart_off and never restarts', async () => {
  const boxDir = makeBox('box-local-optout', { at: shaB });
  git(['config', 'ctm.fleetSelfRestart', 'false'], boxDir);
  const dataDir = path.join(tmpRoot, 'data-local-optout');
  const server = await startBoxServer({ startSha: shaA, target: shaB });
  try {
    const opts = localOpts(boxDir, dataDir, server.baseUrl);
    const result = await runFleetApply(opts.opts);
    assert.equal(result.code, 3);
    assert.equal(result.verdict, 'refused');
    assert.equal(result.reason, 'self_restart_off');
    assert.equal(server.state.restarts.length, 0, 'no restart was requested');
    assert.equal(git(['rev-parse', 'HEAD'], boxDir), shaB, 'HEAD untouched');
  } finally {
    await server.close();
  }
});

test('--local whose /readyz never reports the target exits 6 and never resets main', async () => {
  const boxDir = makeBox('box-local-b', { at: shaB });
  const dataDir = path.join(tmpRoot, 'data-local-b');
  const server = await startBoxServer({ startSha: shaA, target: shaB, flipOnRestart: false });
  const runCmd = makeRunCmd();
  const recorder = makeGitRecorder();
  try {
    const opts = localOpts(boxDir, dataDir, server.baseUrl, { runCmd, opts: { runGit: recorder.run } });
    const result = await runFleetApply(opts.opts);

    assert.equal(result.code, 6);
    assert.equal(result.verdict, 'manual_intervention');
    assert.equal(result.reason, 'readyz_timeout');
    assert.equal(result.from, shaA);

    // step 9 does not exist in local mode — main is already published, a reset would re-diverge.
    assert.deepEqual(recorder.calls.filter((args) => args[0] === 'reset'), [], 'no git reset was ever run');
    assert.equal(git(['rev-parse', 'HEAD'], boxDir), shaB, 'HEAD is exactly where the move left it');

    assert.equal(server.state.restarts.length, 1, 'the forward restart only — there is no rollback restart');
    assert.equal(server.state.restarts[0].force, false, 'even on the failure path nothing forces');

    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'fleet', 'state.json'), 'utf8'));
    assert.equal(state.state, 'idle');
    assert.equal(state.last.verdict, 'manual_intervention');
    assert.equal(state.last.reason, 'readyz_timeout');
    assert.equal(state.last.to, shaB);
  } finally {
    await server.close();
  }
});

test('a descendant that lands while the apply waits is adopted, and the NEW sha is what restarts', async () => {
  const boxDir = makeBox('box-local-c', { at: shaB });
  const dataDir = path.join(tmpRoot, 'data-local-c');
  const shaC = commitOnMain(boxDir, 'C');
  git(['reset', '--hard', shaB], boxDir); // the apply starts at B; C arrives mid-wait
  // The restart brings CTM up on the ADOPTED sha — proof the restart was issued for C, not B.
  const server = await startBoxServer({ startSha: shaA, target: shaB, blockedPolls: 1, onRestart: (state) => { state.readySha = shaC; } });
  const logs = [];
  let moved = false;
  try {
    const opts = localOpts(boxDir, dataDir, server.baseUrl, {
      opts: {
        log: (line) => logs.push(line),
        // The idle wait is the one place the helper sleeps before a restart, so the move is deterministic.
        sleepImpl: async () => {
          if (moved) return;
          moved = true;
          git(['reset', '--hard', shaC], boxDir);
        },
      },
    });
    const result = await runFleetApply(opts.opts);

    assert.equal(result.code, 0, JSON.stringify(logs));
    assert.equal(result.verdict, 'updated');
    assert.equal(result.to, shaC, 'the result reports the sha that is really running');
    assert.ok(
      logs.includes(`adopted ${shaB.slice(0, 12)} -> ${shaC.slice(0, 12)} (while waiting for idle)`),
      `adoption is logged: ${JSON.stringify(logs)}`,
    );
    assert.equal(server.state.restarts.length, 1, 'one restart — for the adopted sha');
    assert.equal(server.state.restarts[0].force, false);
    assert.match(server.state.restarts[0].requester, new RegExp(`to=${shaC.slice(0, 12)}$`));
    assert.equal(git(['rev-parse', 'HEAD'], boxDir), shaC);

    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'fleet', 'state.json'), 'utf8'));
    assert.equal(state.last.verdict, 'updated');
    assert.equal(state.last.to, shaC);
  } finally {
    await server.close();
  }
});

test("': a move that lands right after the restart gets its own idle loop and its own restart", async () => {
  const boxDir = makeBox('box-local-c2', { at: shaB });
  const dataDir = path.join(tmpRoot, 'data-local-c2');
  const shaC = commitOnMain(boxDir, 'C');
  git(['reset', '--hard', shaB], boxDir);
  let restarts = 0;
  const server = await startBoxServer({
    startSha: shaA,
    target: shaB,
    onRestart: (state) => {
      restarts += 1;
      if (restarts === 1) {
        // CTM comes up on B; main moves to C the instant afterwards — the move must not be swallowed.
        state.readySha = shaB;
        git(['reset', '--hard', shaC], boxDir);
        return;
      }
      state.readySha = shaC;
    },
  });
  const logs = [];
  try {
    const opts = localOpts(boxDir, dataDir, server.baseUrl, { opts: { log: (line) => logs.push(line) } });
    const result = await runFleetApply(opts.opts);

    assert.equal(result.code, 0, JSON.stringify(logs));
    assert.equal(result.verdict, 'updated');
    assert.equal(result.to, shaC);
    assert.equal(server.state.restarts.length, 2, 'the confirmed build, then the move that landed after it');
    assert.deepEqual(server.state.restarts.map((row) => row.force), [false, false]);
    assert.match(server.state.restarts[1].requester, new RegExp(`to=${shaC.slice(0, 12)}$`));
    assert.ok(
      logs.includes(`adopted ${shaB.slice(0, 12)} -> ${shaC.slice(0, 12)} (after the restart was confirmed)`),
      `the post-restart adoption is logged: ${JSON.stringify(logs)}`,
    );
    assert.equal(git(['rev-parse', 'HEAD'], boxDir), shaC);

    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'fleet', 'state.json'), 'utf8'));
    assert.equal(state.last.verdict, 'updated');
    assert.equal(state.last.to, shaC);
  } finally {
    await server.close();
  }
});

test('--local refuses head_moved when HEAD is not the target — before any install, probe or restart', async () => {
  const boxDir = makeBox('box-local-e1', { at: shaA });
  const dataDir = path.join(tmpRoot, 'data-local-e1');
  const server = await startBoxServer({ startSha: shaA, target: shaB });
  const runCmd = makeRunCmd();
  try {
    const result = await runFleetApply({
      local: true,
      to: shaB,
      repoRoot: boxDir,
      dataDir,
      baseUrl: server.baseUrl,
      runGit: boxGit,
      runCmd: runCmd.run,
      log: () => {},
    });
    assert.equal(result.code, 3);
    assert.equal(result.verdict, 'refused');
    assert.equal(result.reason, 'head_moved');
    assert.equal(result.from, shaA);
    assert.deepEqual(runCmd.calls, [], 'nothing was installed');
    assert.equal(server.state.restarts.length, 0);
    assert.equal(server.state.gatePolls, 0, 'the guard was never polled');
    assert.equal(server.state.readyzProbes, 0, 'readyz is not even read when HEAD is not the target');
    assert.equal(git(['rev-parse', 'HEAD'], boxDir), shaA);
  } finally {
    await server.close();
  }
});

test('a HEAD that moves to a NON-descendant while waiting ends exit 3 superseded with no restart', async () => {
  const boxDir = makeBox('box-local-e2', { at: shaB });
  const dataDir = path.join(tmpRoot, 'data-local-e2');
  // The gate never clears, so only the adoption check can end this wait.
  const server = await startBoxServer({ startSha: shaA, target: shaB, blockedPolls: 1000 });
  const logs = [];
  let moved = false;
  try {
    const opts = localOpts(boxDir, dataDir, server.baseUrl, {
      opts: {
        log: (line) => logs.push(line),
        sleepImpl: async () => {
          if (moved) return;
          moved = true;
          // A history that does NOT contain shaB: back to A, then a fresh commit of its own.
          git(['reset', '--hard', shaA], boxDir);
          fs.writeFileSync(path.join(boxDir, 'rewritten.txt'), 'rewritten\n');
          git(['add', '-A'], boxDir);
          git(['commit', '--quiet', '-m', 'rewritten'], boxDir);
        },
      },
    });
    const result = await runFleetApply(opts.opts);

    assert.equal(result.code, 3);
    assert.equal(result.verdict, 'refused');
    assert.equal(result.reason, 'superseded');
    assert.equal(server.state.restarts.length, 0, 'a superseded apply never restarts');
    assert.ok(logs.some((line) => line.startsWith('superseded: HEAD moved to')), JSON.stringify(logs));
  } finally {
    await server.close();
  }
});

test('an unreadable /readyz falls back to HEAD^ for `from`, and the log says which was used', async () => {
  const boxDir = makeBox('box-local-fallback', { at: shaB });
  const dataDir = path.join(tmpRoot, 'data-local-fallback');
  // A leased port nobody listens on: every /readyz and gate probe is a connection error.
  const baseUrl = `http://127.0.0.1:${await pickPortNumber()}`;
  const logs = [];
  // idleMaxMs 0 is the DISABLING value for the idle wait — the gate can never be read here, so the
  // fallback (`from`) is the only thing this run can report.
  const opts = localOpts(boxDir, dataDir, baseUrl, { opts: { log: (line) => logs.push(line), idleMaxMs: 0 } });
  const result = await runFleetApply(opts.opts);
  assert.equal(result.code, 3);
  assert.equal(result.reason, 'busy_timeout');
  assert.equal(result.from, shaA, 'HEAD^ of the new tip is the honest fallback for the running build');
  assert.ok(
    logs.includes(`local: from=${shaA.slice(0, 12)} (HEAD^ fallback — /readyz unreadable)`),
    `the log names the fallback: ${JSON.stringify(logs)}`,
  );
});

// the bound counts RESTART re-loops now, not adoptions while waiting (adoptions during a
// coalescing wait are what the wait is FOR).
test('the restart-loop bound stops an apply chasing a churning main, instead of restarting per head', async () => {
  const boxDir = makeBox('box-local-limit', { at: shaB });
  const dataDir = path.join(tmpRoot, 'data-local-limit');
  let restarts = 0;
  const server = await startBoxServer({
    startSha: shaA,
    target: shaB,
    // The box comes up on the build it asked for, and main lands again immediately: only the bound ends this.
    onRestart: (state) => {
      restarts += 1;
      state.readySha = git(['rev-parse', 'HEAD'], boxDir);
      commitOnMain(boxDir, `move-${restarts}`);
    },
  });
  const logs = [];
  try {
    const opts = localOpts(boxDir, dataDir, server.baseUrl, { opts: { log: (line) => logs.push(line) } });
    const result = await runFleetApply(opts.opts);
    assert.equal(result.code, 3, JSON.stringify(logs));
    assert.equal(result.reason, 'adoption_limit');
    assert.equal(server.state.restarts.length, MAX_RESTART_LOOPS, `restarted exactly ${MAX_RESTART_LOOPS} times`);
    assert.ok(logs.some((line) => line.startsWith(`restart-loop limit (${MAX_RESTART_LOOPS}) reached`)), JSON.stringify(logs));
  } finally {
    await server.close();
  }
});

test('a second --local while the lock is held is refused in_progress — the holder adopts instead', async () => {
  const boxDir = makeBox('box-local-lock', { at: shaB });
  const dataDir = path.join(tmpRoot, 'data-local-lock');
  const server = await startBoxServer({ startSha: shaA, target: shaB });
  const runCmd = makeRunCmd();
  const held = await fleetUpdate.acquireFleetApplyLock(dataDir);
  assert.equal(held.ok, true, 'the test itself takes the lock');
  try {
    const opts = localOpts(boxDir, dataDir, server.baseUrl, { runCmd });
    const result = await runFleetApply(opts.opts);
    assert.equal(result.code, 3);
    assert.equal(result.verdict, 'refused');
    assert.equal(result.reason, 'in_progress');
    assert.equal(server.state.restarts.length, 0, 'the loser never restarts');
    assert.deepEqual(runCmd.calls, []);
  } finally {
    await fleetUpdate.releaseFleetApplyLock(held);
    await server.close();
  }
});

test('the CLI takes --local plus a positional target and refuses an option it does not own', () => {
  // adds `--now` (the coalescing policy's urgent override) to this pinned shape.
  assert.deepEqual(parseFleetApplyArgs([shaB]), { local: false, now: false, to: shaB });
  assert.deepEqual(parseFleetApplyArgs(['--local', shaB]), { local: true, now: false, to: shaB });
  assert.deepEqual(parseFleetApplyArgs(['--local', '--now', shaB]), { local: true, now: true, to: shaB });
  assert.deepEqual(parseFleetApplyArgs(['--local', `--to=${shaB}`]), { local: true, now: false, to: shaB });
  assert.deepEqual(parseFleetApplyArgs(['--to', shaB]), { local: false, now: false, to: shaB });
  // `--from` is deliberately not a flag: `from` is read from /readyz, so a caller still
  // passing it must fail loudly rather than apply against a sha it only believes is running.
  assert.deepEqual(parseFleetApplyArgs(['--local', '--from', shaA, shaB]), { error: 'unknown option --from' });
  assert.deepEqual(parseFleetApplyArgs([shaB, shaA]), { error: `unexpected argument ${shaA}` });
});

/**
 * brief: lockfile-resolver — the fleet's lockfile list and install table are DERIVED from the tree
 * being applied to (`packages/shared/lockfiles.js` + `tools/lib-repo-layout.js`), not spelled out per package.
 *
 * The two layouts a box can carry:
 *   * tools — no `workspaces`, one lockfile per project (the root one, plus `<dir>/package-lock.json`
 *     for every first-level package that has one);
 *   * the OSS/Memda export — an npm WORKSPACE with exactly ONE root lockfile, where the per-package
 *     files the tools code used to spell do not exist. A change to
 *     the export's root lockfile therefore used to run `npm ci` alone and never rebuild a native
 *     module, because the diff matched no per-package entry and the natives were keyed by those paths.
 *
 * The watch list is narrower than "every lockfile in the tree" on purpose: the fleet installs for the
 * two runtime projects it restarts (ctm, memda), so a tree that grows another first-level package with
 * its own lockfile must not start installing for it (case (iii)).
 */
test('lockfile-resolver (i): the tools fleet watches exactly the three runtime lockfiles, with today\'s steps', () => {
  const steps = (key) => INSTALL_STEPS[key].map((step) => `${step.cwd}:npm ${step.args.join(' ')}`);
  const table = Object.fromEntries(Object.keys(INSTALL_STEPS).map((key) => [key, steps(key)]));
  // tools: byte-identical to the literal list this replaced — root first, then the two runtime projects
  // in project order, and NOT packages/installer/ or ctm-relay/, which also carry a lockfile in tools. The
  // export (a workspace): the one root lockfile, with one hoisted rebuild of both projects' natives.
  const expected = WORKSPACE
    ? {
      'package-lock.json': [
        '.:npm ci --no-audit --no-fund',
        '.:npm rebuild better-sqlite3 sqlite-vec tree-sitter-bash node-pty --ignore-scripts=false',
      ],
    }
    : {
      'package-lock.json': ['.:npm ci --no-audit --no-fund'],
      [`${CTM_DIR}/package-lock.json`]: ['.:npm ci --no-audit --no-fund', '.:npm rebuild better-sqlite3 node-pty'],
      [`${AGENT_DIR}/package-lock.json`]: [
        '.:npm ci --no-audit --no-fund',
        '.:npm rebuild better-sqlite3 sqlite-vec tree-sitter-bash --ignore-scripts=false',
      ],
    };
  assert.deepEqual([...FLEET_LOCKFILES], Object.keys(expected));
  // Exactly those keys, in that order — no entry for any other package in the tree.
  assert.deepEqual(Object.keys(table), Object.keys(expected));
  assert.deepEqual(table, expected);
  // Every step is frozen, like the literals it replaced.
  assert.equal(Object.isFrozen(INSTALL_STEPS), true);
  assert.equal(Object.values(INSTALL_STEPS).every((list) => list.every(Object.isFrozen)), true);
});

/**
 * The two functions this derivation leans on are covered here at the boundary the fleet cares about:
 * the closure/gateway lists are the same tree-derived ones (the CTM project's lockfile plus the root
 * lockfile for CTM's closure, the agent project's lockfile plus the root lockfile for the gateway) —
 * those two modules' own tests assert their contents, and this pins that the fleet's table and theirs
 * come from the same reader.
 */
test('lockfile-resolver (i): the fleet list is the tree\'s own list, and the closure list still covers CTM\'s lockfile', () => {
  const root = path.resolve(__dirname, '..', '..', '..');
  // One reader, three callers: the fleet's watch list is `lockfilesFor(<this tree>, <runtime project>)`
  // for the two projects it installs for, root lockfile first — the same reader the closure and the
  // gateway use for their own directories. Recomposed here from the layout table, so a change to either
  // the project set or the reader shows up as a diff in this assertion.
  const dirs = projectDirs(root);
  for (const project of FLEET_PROJECTS) assert.ok(dirs[project], `${project} resolves to a directory in this tree`);
  assert.deepEqual([...FLEET_LOCKFILES], fleetLockfilesFor(root));
  assert.deepEqual([...FLEET_LOCKFILES], [
    ...lockfilesFor(root, root),
    ...FLEET_PROJECTS
      .flatMap((project) => lockfilesFor(root, path.join(root, dirs[project])))
      .filter((rel) => !lockfilesFor(root, root).includes(rel)),
  ]);
  // host-closure-hash.js's default list is derived the same way — CTM's package lockfile plus the root
  // one, exactly the two literals it used to spell out (unchanged), and only the ones that exist.
  // In the export (a workspace) the root lockfile is the only one there is, so it is the whole list.
  assert.deepEqual(
    collectClosureFiles({ repoRoot: root, cache: {} }),
    WORKSPACE ? ['package-lock.json'] : [`${CTM_DIR}/package-lock.json`, 'package-lock.json'],
  );
});

test('lockfile-resolver (iii): a first-level package the fleet does not install for is not watched', (t) => {
  // A tools-shaped temp tree with a THIRD package (its own manifest + lockfile) next to the two runtime
  // projects: the fleet's list must not grow to cover it, and no install step may appear for it.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-lockfiles-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (rel, contents) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, contents);
  };
  // A tree with no `workspaces` is classified by DIRECTORY NAME (tools/lib-repo-layout.js resolveLayout):
  // the first unscoped name the layout table maps to each runtime project. Read from the table, not
  // spelled, because the export renames both the names and the project ids.
  const plainDir = (project) => [...NAME_TO_PROJECT].find(([name, id]) => id === project && !name.startsWith('@'))[0];
  const [ctmDir, agentDir] = FLEET_PROJECTS.map(plainDir);
  write('package.json', '{"name":"memda"}');
  write('package-lock.json', '{}');
  for (const dir of [ctmDir, agentDir, 'extra-tool']) {
    write(`${dir}/package.json`, JSON.stringify({ name: dir }));
    write(`${dir}/package-lock.json`, '{}');
  }
  const locks = (dirs) => ['package-lock.json', ...dirs.map((dir) => `${dir}/package-lock.json`)];
  // The tree really does carry a fourth lockfile…
  assert.deepEqual(repoLockfiles(root), locks([ctmDir, agentDir, 'extra-tool'].sort()));
  // …and the fleet still watches only the root lockfile plus its two runtime projects.
  assert.deepEqual(fleetLockfilesFor(root), locks([ctmDir, agentDir]));
  assert.deepEqual(Object.keys(installStepsFor(root)), locks([ctmDir, agentDir]));
  // A tree that carries neither runtime project still watches its root lockfile, and nothing else.
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-lockfiles-bare-'));
  t.after(() => fs.rmSync(bare, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bare, 'package.json'), '{"name":"memda"}');
  fs.writeFileSync(path.join(bare, 'package-lock.json'), '{}');
  assert.deepEqual(fleetLockfilesFor(bare), ['package-lock.json']);
  assert.deepEqual(JSON.parse(JSON.stringify(installStepsFor(bare))), {
    'package-lock.json': [{ cwd: '.', args: ['ci', '--no-audit', '--no-fund'] }],
  });
});

test('lockfile-resolver (ii): a workspace tree runs one root npm ci + one hoisted native rebuild, then deps-doctor for both projects', async () => {
  const wsRoot = path.join(tmpRoot, 'workspace-box');
  const dataDir = path.join(tmpRoot, 'data-workspace');
  const write = (rel, contents) => {
    const abs = path.join(wsRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, contents);
  };
  // The export's shape: `packages/*` workspaces, ONE root lockfile, no per-package lockfile anywhere.
  write('package.json', JSON.stringify({ name: 'memda', private: true, workspaces: ['packages/*'] }));
  write(`${REPO_BIN_DIR}/bounded.js`, '');
  write(`${WS_CTM_DIR}/package.json`, JSON.stringify({ name: '@memda/ctm', version: '1.0.0' }));
  write(`${WS_AGENT_DIR}/package.json`, JSON.stringify({ name: '@memda/agent', version: '1.0.0' }));
  write('package-lock.json', '{"lockfileVersion":3,"generation":1}\n');
  git(['init', '--quiet'], wsRoot);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main'], wsRoot);
  git(['add', '-A'], wsRoot);
  git(['commit', '--quiet', '-m', 'A'], wsRoot);
  const fromSha = git(['rev-parse', 'HEAD'], wsRoot);
  // B moves the ONE root lockfile — the only lockfile this layout has.
  write('package-lock.json', '{"lockfileVersion":3,"generation":2}\n');
  git(['add', '-A'], wsRoot);
  git(['commit', '--quiet', '-m', 'B'], wsRoot);
  const toSha = git(['rev-parse', 'HEAD'], wsRoot);

  // The tree's own answer, before any apply runs: one lockfile, governing both workspace packages, and
  // ONE hoisted rebuild whose native names are the union of the governed projects'.
  assert.deepEqual(fleetLockfilesFor(wsRoot), ['package-lock.json']);
  assert.deepEqual(repoLockfiles(wsRoot), ['package-lock.json']);
  assert.deepEqual(governedDirs(wsRoot, 'package-lock.json'), [WS_AGENT_DIR, WS_CTM_DIR].sort());
  assert.deepEqual(JSON.parse(JSON.stringify(installStepsFor(wsRoot))), {
    'package-lock.json': [
      { cwd: '.', args: ['ci', '--no-audit', '--no-fund'] },
      { cwd: '.', args: ['rebuild', 'better-sqlite3', 'sqlite-vec', 'tree-sitter-bash', 'node-pty', '--ignore-scripts=false'] },
    ],
  });
  // …and the per-package lockfiles the tools code used to spell out are exactly the ones missing here.
  assert.equal(fs.existsSync(path.join(wsRoot, WS_CTM_DIR, 'package-lock.json')), false);
  assert.equal(fs.existsSync(path.join(wsRoot, WS_AGENT_DIR, 'package-lock.json')), false);

  const runCmd = makeRunCmd();
  const ctm = makeFakeCtm({ startSha: fromSha, target: toSha });
  const outcome = await runFleetApply({
    to: toSha,
    local: true,
    urgent: true, // this case is about the install table, not the coalescing wait
    repoRoot: wsRoot,
    dataDir,
    baseUrl: 'http://ctm.invalid',
    runGit: boxGit,
    runCmd: runCmd.run,
    fetchImpl: ctm.fetchImpl,
    sleepImpl: async () => {},
    readyTimeoutMs: 0,
    readyPollMs: 1,
    idlePollMs: 1,
    idleMaxMs: 5000,
    log: () => {},
  });

  assert.equal(outcome.code, 0, JSON.stringify(outcome));
  assert.equal(outcome.verdict, 'updated');
  assert.deepEqual(
    runCmd.calls.filter((call) => call.cmd === 'npm').map((call) => `${path.relative(wsRoot, call.cwd) || '.'}:npm ${call.args.join(' ')}`),
    [
      '.:npm ci --no-audit --no-fund',
      '.:npm rebuild better-sqlite3 sqlite-vec tree-sitter-bash node-pty --ignore-scripts=false',
    ],
    'one root install, then ONE hoisted rebuild with the union of the governed natives',
  );
  assert.deepEqual(
    runCmd.calls.filter((call) => call.cmd === process.execPath && call.args[1] !== '--provision-missing')
      .map((call) => path.relative(wsRoot, call.args[1])),
    [WS_CTM_DIR, WS_AGENT_DIR],
    'deps-doctor runs for both service projects, by the layout table\'s directories',
  );
  assert.equal(ctm.state.restarts.length, 1);
  assert.equal(ctm.state.restarts[0].force, false, 'the forward path never forces');
});

// ── ──
//
// The hazard: an apply can POST a restart at a CTM that already runs the very build the apply is
// about to "deploy" — a second, pointless restart of a process
// already serving the target. read /readyz immediately before the POST; when it already reports the
// 12-char target, treat the restart as confirmed (and skip it).

test('/readyz already reports the target with the gate clear → NO restart POST, verdict updated', async () => {
  const boxDir = makeBox('box-wp3-a');
  const dataDir = path.join(tmpRoot, 'data-wp3-a');
  // The running build IS the target, and the gate is clear from the first poll.
  const server = await startBoxServer({ startSha: shaB, target: shaB });
  const logs = [];
  try {
    git(['fetch', bundlePath, '+refs/heads/main:refs/fleet/incoming'], boxDir);
    const opts = applyOpts(boxDir, dataDir, server.baseUrl, { opts: { log: (line) => logs.push(line) } });
    const result = await runFleetApply(opts.opts);

    assert.equal(result.code, 0, JSON.stringify(logs));
    assert.equal(result.verdict, 'updated');
    assert.equal(result.to, shaB);
    assert.equal(server.state.restarts.length, 0, 'no restart was POSTed — the box is already on the target');
    assert.ok(
      logs.includes(`already running ${shaB.slice(0, 12)} — no restart needed`),
      `the skipped restart is logged: ${JSON.stringify(logs)}`,
    );

    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'fleet', 'state.json'), 'utf8'));
    assert.equal(state.state, 'idle');
    assert.equal(state.last.verdict, 'updated');
    assert.equal(state.last.to, shaB);
  } finally {
    await server.close();
  }
});

test('/readyz reporting another build still POSTs the restart, exactly as before', async () => {
  const boxDir = makeBox('box-wp3-b');
  const dataDir = path.join(tmpRoot, 'data-wp3-b');
  // /readyz is on A until the restart makes it B (flipOnRestart), so the skip must not trigger.
  const server = await startBoxServer({ startSha: shaA, target: shaB });
  const logs = [];
  try {
    git(['fetch', bundlePath, '+refs/heads/main:refs/fleet/incoming'], boxDir);
    const opts = applyOpts(boxDir, dataDir, server.baseUrl, { opts: { log: (line) => logs.push(line) } });
    const result = await runFleetApply(opts.opts);

    assert.equal(result.code, 0, JSON.stringify(logs));
    assert.equal(result.verdict, 'updated');
    assert.equal(server.state.restarts.length, 1, 'a build that really differs is still restarted');
    assert.equal(server.state.restarts[0].force, false);
    assert.match(server.state.restarts[0].requester, new RegExp(`^fleet-apply pid=\\d+ to=${shaB.slice(0, 12)}$`));
    assert.ok(
      !logs.some((line) => line.startsWith('already running ')),
      `no skip was logged for a build that differs: ${JSON.stringify(logs)}`,
    );
  } finally {
    await server.close();
  }
});

test('(local): a --local apply whose running build IS the target skips the restart too', async () => {
  const boxDir = makeBox('box-wp3-local', { at: shaB });
  const dataDir = path.join(tmpRoot, 'data-wp3-local');
  const server = await startBoxServer({ startSha: shaB, target: shaB });
  const logs = [];
  try {
    const opts = localOpts(boxDir, dataDir, server.baseUrl, { opts: { log: (line) => logs.push(line) } });
    const result = await runFleetApply(opts.opts);

    assert.equal(result.code, 0, JSON.stringify(logs));
    assert.equal(result.verdict, 'updated');
    assert.equal(result.from, shaB, 'from is the RUNNING build, which is already the target');
    assert.equal(server.state.restarts.length, 0, 'nothing to restart — the box already serves the target');
    assert.ok(
      logs.includes(`already running ${shaB.slice(0, 12)} — no restart needed`),
      `the skipped restart is logged: ${JSON.stringify(logs)}`,
    );

    // One gate poll and no waiting: the loop left through the skip, and local mode's post-confirm
    // adopt pass still ran (HEAD is the target and nothing moved) before the terminal `updated` state.
    assert.equal(server.state.gatePolls, 1);
  } finally {
    await server.close();
  }
});
