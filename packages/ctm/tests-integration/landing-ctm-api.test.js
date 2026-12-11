'use strict';
// Acceptance for the three `/api/landing/*` handlers, their typed refusals, and the per-repository
// single-flight probe.
//
// The handler cases inject every dependency (that is the point of `configure()`): the route bodies are
// exercised exactly as `server.js` wires them, but with a counted probe/spawn/submit instead of a real
// child process. ONE case runs the real CLI against a scratch repository — that is the case that
// proves the launch, the `--json` parse and the repository resolution are wired together at all.
//
// Every fixture `git` child passes `sanitizedGitEnv(...)` inline with `GIT_CONFIG_GLOBAL=/dev/null`
// and `GIT_CONFIG_NOSYSTEM=1`, so an ambient GIT_DIR can never redirect a fixture commit into a real
// repository (tools/git-test-env.js).

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');

const { sanitizedGitEnv, GIT_CONTEXT_ENV_KEYS: HARNESS_GIT_ENV_KEYS } = require('../../../tools/git-test-env');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { binDirName } = require('@memda/shared/repo-root');
// The trust fixture — the loopback CTM fake that answers `trusted_repo_roots` for
// the real CLI child this file launches, plus the in-process reader pin for the scratch roots.
const { trustEnv, trustRepos } = require('../tests/helpers/landing-world');
const trustedRepos = require('../lib/trusted-repos');
const landingApi = require('../lib/api/landing');
const { createSessionWorkspaceTrackingRuntime } = require('../lib/session-workspace-tracking-runtime');
const { emptyState, reduceWorkspaceActivity } = require('../lib/session-workspace-activity');

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  // Drop this file's trust reader pin (the scratch roots it trusted no longer exist).
  trustedRepos._reset();
});

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  // Every scratch root this file hands out is trusted — the fixture's loopback CTM
  // answers with these directories, so the CLI child reading `trusted_repo_roots` finds them.
  trustRepos(dir);
  return dir;
}

// --- fixture git ---------------------------------------------------------------------------------

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing CTM Api Test',
  GIT_AUTHOR_EMAIL: 'landing-ctm-api@example.com',
  GIT_COMMITTER_NAME: 'Landing CTM Api Test',
  GIT_COMMITTER_EMAIL: 'landing-ctm-api@example.com',
};

function gitEnv(extra) {
  return {
    ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runGit(cwd, args) {
  return spawnSync('git', args, { cwd, env: sanitizedGitEnv(gitEnv()), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function gitOk(cwd, args) {
  const res = runGit(cwd, args);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

// --- fake http ------------------------------------------------------------------------------------

function fakeRes() {
  const res = { statusCode: null, headers: null, body: '' };
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
  res.end = (body) => { res.body = body; };
  return res;
}

const bodyOf = (res) => JSON.parse(res.body);
const urlFor = (search) => new URL(`http://ctm.invalid/api/landing/status${search}`);

function statusPayload({ order = [], jobs = [], pairs = [], runner = null } = {}) {
  return {
    contract: 1,
    repo: '/repo/.git',
    target: 'main',
    queue: { depth: order.length, order },
    runner,
    jobs,
    radar: { max: 'L1', atLeastL2: 0, unknown: 0, pairs },
  };
}

// `configure()` with counted fakes. Every route test goes through this so the module-level deps are
// never left over from another case.
function configure(overrides = {}) {
  const calls = { probe: [], spawn: [], submit: [] };
  const deps = {
    sendJsonResponse: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody === undefined ? '{}' : req.rawBody),
    probeLanding: async (args) => { calls.probe.push(args); return { ok: true, payload: statusPayload() }; },
    liveSessions: () => [],
    sessionById: () => null,
    worktreePathForSession: (session) => session.worktree_path || session.cwd || null,
    spawnRunner: (args) => { calls.spawn.push(args); return { pid: 4242 }; },
    runLandSubmit: async (args) => { calls.submit.push(args); return { ok: true, payload: { ok: true, jobId: 'sub-1' } }; },
    ...overrides,
  };
  landingApi.configure(deps);
  return calls;
}

// --- GET /api/landing/status ----------------------------------------------------------------

describe('/api/landing/status', () => {
  test('200 carries the repo read model plus a per-session view', async () => {
    const payload = statusPayload({
      order: ['j1'],
      jobs: [{ id: 'j1', branch: 'feat-a', state: 'gating', eta_s: 60, timestamps: { started: '2026-10-26T10:00:00.000Z' } }],
      pairs: [{ a: 'feat-a', b: 'feat-b', level: 'L2', files: [], conflicts: [] }],
      runner: { pid: 9, alive: true },
    });
    const calls = configure({
      probeLanding: async (args) => { calls.probe.push(args); return { ok: true, payload }; },
      liveSessions: () => [
        { id: 'sa', repo: '/repo/.git', branch: 'feat-a', path: '/repo' },
        { id: 'sb', repo: '/repo/.git', branch: 'feat-b', path: '/wt-b' },
        { id: 'sc', repo: '/other/.git', branch: 'feat-a', path: '/other' },
      ],
    });

    const res = fakeRes();
    await landingApi.handleLandingStatus({}, res, urlFor('?repo=%2Frepo%2F.git'));

    assert.strictEqual(res.statusCode, 200);
    const body = bodyOf(res);
    assert.deepStrictEqual(Object.keys(body).sort(), ['forSession', 'jobs', 'ok', 'queue', 'radar', 'repo', 'runner']);
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.repo, '/repo/.git');
    assert.deepStrictEqual(body.queue, { depth: 1, order: ['j1'] });
    assert.deepStrictEqual(body.runner, { pid: 9, alive: true });
    assert.deepStrictEqual(Object.keys(body.forSession).sort(), ['sa', 'sb']);
    assert.deepStrictEqual(body.forSession.sa.radar.with, [{ session: 'sb', branch: 'feat-b', level: 'L2' }]);
    // The probe was asked for the repository's branch set, and the session on another repository
    // never contributed a branch to it.
    assert.deepStrictEqual(calls.probe, [{ repo: '/repo/.git', sessions: [
      { id: 'sa', repo: '/repo/.git', branch: 'feat-a', path: '/repo' },
      { id: 'sb', repo: '/repo/.git', branch: 'feat-b', path: '/wt-b' },
      { id: 'sc', repo: '/other/.git', branch: 'feat-a', path: '/other' },
    ] }]);
  });

  test('the per-session view carries conflictPreview, and a job without one gets an explicit null', async () => {
    // The preview the runner's post-landing sweep wrote on the job record. The
    // view only needs the paths — that is the chip's "merge main now" hint — and a job that has
    // never conflicted must still carry the key as null, never be missing it.
    const payload = statusPayload({
      order: ['j1', 'j2'],
      jobs: [
        { id: 'j1', branch: 'feat-a', state: 'queued', eta_s: null, timestamp: null, timestamps: { queued: '2026-10-26T10:00:00.000Z' }, conflictPreview: null },
        {
          id: 'j2',
          branch: 'feat-b',
          state: 'queued',
          eta_s: null,
          timestamps: { queued: '2026-10-26T10:00:00.000Z' },
          conflictPreview: { base: 'a'.repeat(40), paths: ['count.txt', 'gen/INDEX.txt'], checkedAt: '2026-10-26T10:00:01.000Z' },
        },
      ],
    });
    configure({
      probeLanding: async () => ({ ok: true, payload }),
      liveSessions: () => [
        { id: 'sa', repo: '/repo/.git', branch: 'feat-a', path: '/repo' },
        { id: 'sb', repo: '/repo/.git', branch: 'feat-b', path: '/wt-b' },
      ],
    });

    const res = fakeRes();
    await landingApi.handleLandingStatus({}, res, urlFor('?repo=%2Frepo%2F.git'));
    assert.strictEqual(res.statusCode, 200, res.body);
    const body = bodyOf(res);

    // The job list is passed through untouched — the CLI's own `--json` is the source of truth.
    assert.deepStrictEqual(body.jobs.map((job) => job.conflictPreview), [
      null,
      { base: 'a'.repeat(40), paths: ['count.txt', 'gen/INDEX.txt'], checkedAt: '2026-10-26T10:00:01.000Z' },
    ]);
    // The view exposes the field the chip reads, and nothing but the paths.
    assert.deepStrictEqual(body.forSession.sa.conflictPreview, null);
    assert.deepStrictEqual(body.forSession.sb.conflictPreview, { paths: ['count.txt', 'gen/INDEX.txt'] });
  });

  test('a request with neither repo nor session is 404 repo_unknown and never probes', async () => {
    const calls = configure();
    const res = fakeRes();
    await landingApi.handleLandingStatus({}, res, urlFor(''));
    assert.strictEqual(res.statusCode, 404);
    assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'repo_unknown' });
    assert.deepStrictEqual(calls.probe, []);
  });

  test('?cached=1 answers from the sweep\'s view with no probe; it needs a known session', async () => {
    const view = { jobId: 'j-1', state: 'queued', position: 1, total: 2, eta_s: 60, radar: { max: null, with: [] } };
    const calls = configure({
      cachedLandingForSession: (id) => (id === 's-1' ? { repo: '/repo/.git', view } : (id === 's-2' ? { repo: '/repo/.git', view: null } : null)),
    });
    const res = fakeRes();
    await landingApi.handleLandingStatus({}, res, urlFor('?session=s-1&cached=1'));
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(bodyOf(res), { ok: true, cached: true, repo: '/repo/.git', forSession: { 's-1': view } });

    const quiet = fakeRes();
    await landingApi.handleLandingStatus({}, quiet, urlFor('?session=s-2&cached=1'));
    assert.deepStrictEqual(bodyOf(quiet), { ok: true, cached: true, repo: '/repo/.git', forSession: {} });

    const unknown = fakeRes();
    await landingApi.handleLandingStatus({}, unknown, urlFor('?session=nope&cached=1'));
    assert.strictEqual(unknown.statusCode, 404);
    const none = fakeRes();
    await landingApi.handleLandingStatus({}, none, urlFor('?cached=1'));
    assert.strictEqual(none.statusCode, 400);
    assert.deepStrictEqual(calls.probe, []);
  });

  test('?session= resolves the repository from that session, and an unknown session is 404', async () => {
    const calls = configure({
      liveSessions: () => [{ id: 'sa', repo: '/repo/.git', branch: 'feat-a', path: '/repo' }],
      sessionById: (id) => (id === 'later' ? { id: 'later', worktree_path: '/just-created' } : null),
    });

    const known = fakeRes();
    await landingApi.handleLandingStatus({}, known, urlFor('?session=sa'));
    assert.strictEqual(known.statusCode, 200);
    assert.strictEqual(calls.probe[0].repo, '/repo/.git');

    // A session CTM cannot describe yet still names a worktree the CLI can resolve itself.
    const pending = fakeRes();
    await landingApi.handleLandingStatus({}, pending, urlFor('?session=later'));
    assert.strictEqual(pending.statusCode, 200);
    assert.strictEqual(calls.probe[1].repo, '/just-created');

    const unknown = fakeRes();
    await landingApi.handleLandingStatus({}, unknown, urlFor('?session=nope'));
    assert.strictEqual(unknown.statusCode, 404);
    assert.strictEqual(bodyOf(unknown).error, 'repo_unknown');
    assert.strictEqual(calls.probe.length, 2, 'an unknown session is refused before any probe');
  });

  test('a probe refusal is typed: not_a_repo is 404, anything else is 502', async () => {
    let result = { ok: false, payload: null, error: { code: 'not_a_repo', message: 'not inside a git repository' } };
    configure({ probeLanding: async () => result });
    const missing = fakeRes();
    await landingApi.handleLandingStatus({}, missing, urlFor('?repo=%2Fnope'));
    assert.strictEqual(missing.statusCode, 404);
    assert.strictEqual(bodyOf(missing).error, 'repo_unknown');

    result = { ok: false, payload: null, error: { code: 'cli_timeout', message: 'the land CLI did not finish in time' } };
    const failed = fakeRes();
    await landingApi.handleLandingStatus({}, failed, urlFor('?repo=%2Frepo'));
    assert.strictEqual(failed.statusCode, 502);
    assert.deepStrictEqual(bodyOf(failed), {
      ok: false, error: 'landing_probe_failed', detail: { code: 'cli_timeout', message: 'the land CLI did not finish in time' },
    });
  });
});

// --- POST /api/landing/run ------------------------------------------------------------------

describe('/api/landing/run', () => {
  test('409 runner_live when the lease is held, and nothing is spawned', async () => {
    const calls = configure({
      probeLanding: async () => ({ ok: true, payload: statusPayload({ runner: { pid: 7, alive: true, jobId: 'j9' } }) }),
    });
    const res = fakeRes();
    await landingApi.handleLandingRun({ rawBody: JSON.stringify({ repo: '/repo' }) }, res);
    assert.strictEqual(res.statusCode, 409);
    assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'runner_live', runner: { pid: 7, alive: true, jobId: 'j9' } });
    assert.deepStrictEqual(calls.spawn, []);
  });

  test('202 starts one detached runner in the named repository', async () => {
    const calls = configure();
    const res = fakeRes();
    await landingApi.handleLandingRun({ rawBody: JSON.stringify({ repo: '/repo' }) }, res);
    assert.strictEqual(res.statusCode, 202);
    assert.deepStrictEqual(bodyOf(res), { ok: true, started: true, pid: 4242 });
    assert.deepStrictEqual(calls.spawn, [{ repo: '/repo' }], 'the runner is started in the repository, by the injected launch only');
  });

  test('a session may name the repository, and neither names one -> 404', async () => {
    const calls = configure({
      liveSessions: () => [{ id: 'sa', repo: '/repo/.git', branch: 'feat-a', path: '/repo' }],
    });
    const res = fakeRes();
    await landingApi.handleLandingRun({ rawBody: JSON.stringify({ session: 'sa' }) }, res);
    assert.strictEqual(res.statusCode, 202);
    assert.deepStrictEqual(calls.probe[0].repo, '/repo/.git');
    assert.deepStrictEqual(calls.spawn, [{ repo: '/repo/.git' }]);

    const empty = fakeRes();
    await landingApi.handleLandingRun({ rawBody: '{}' }, empty);
    assert.strictEqual(empty.statusCode, 404);
    assert.strictEqual(bodyOf(empty).error, 'repo_unknown');
    assert.strictEqual(calls.spawn.length, 1);
  });

  test('a body that is not JSON is 400 invalid_json, never a 500', async () => {
    const calls = configure({
      readJsonRequestBody: async () => { throw Object.assign(new Error('bad body'), { code: 'invalid_json' }); },
    });
    const res = fakeRes();
    await landingApi.handleLandingRun({ rawBody: '{' }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'invalid_json' });
    assert.deepStrictEqual(calls.spawn, []);
  });
});

// --- runner lifetime: the run endpoint launches through the pure planner -----
// `land submit` runs inside ctm.service's cgroup, and so does this endpoint: a `detached: true` child
// is reaped by the next CTM restart. The launch decision therefore comes from
// lib/landing/runner-launch.js's pure `planRunnerLaunch`, and these cases drive the REAL
// `spawnDetachedRunner` with a fake child — no unit is ever created and no process is started.

function fakeChild({ pid = 4242 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unrefCount = 0;
  child.unref = () => { child.unrefCount += 1; };
  return child;
}

function launchingSpawn(next) {
  const calls = [];
  const spawn = (command, argv, options) => {
    calls.push({ command, argv, options });
    return next(calls.length - 1);
  };
  return { calls, spawn };
}

describe('runner lifetime: POST /api/landing/run launches through the pure planner', () => {
  test('a systemd host gets a transient scope, and 202 carries pid null (the launcher is not the runner)', async () => {
    const child = fakeChild();
    const { calls, spawn } = launchingSpawn(() => child);
    const reports = [];
    configure({
      onRunnerError: (why) => reports.push(why),
      spawnRunner: (args) => landingApi.spawnDetachedRunner({ ...args, platform: 'linux', env: { INVOCATION_ID: 'unit-1' }, spawn }),
    });
    const res = fakeRes();
    await landingApi.handleLandingRun({ rawBody: JSON.stringify({ repo: '/repo' }) }, res);

    assert.strictEqual(res.statusCode, 202);
    assert.deepStrictEqual(bodyOf(res), { ok: true, started: true, pid: null }, 'never a launcher pid as the runner');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].command, 'systemd-run');
    assert.deepStrictEqual(calls[0].argv.slice(0, 5),
      ['--user', '--scope', '--collect', '--quiet', '--expand-environment=no']);
    assert.match(calls[0].argv[5], /^--unit=ctm-landing-runner-[A-Za-z0-9_-]+$/);
    assert.strictEqual(calls[0].argv[6], '--', 'the command is fenced off from systemd-run\'s own options');
    assert.deepStrictEqual(calls[0].argv.slice(-4), [process.execPath, landingApi.CLI_PATH, 'run', '--once'],
      'this endpoint starts ONE drain pass');
    assert.strictEqual(calls[0].options.cwd, '/repo');
    assert.strictEqual(calls[0].options.detached, true);
    assert.strictEqual(calls[0].options.stdio, 'ignore', 'the request path writes no log file');
    assert.strictEqual(calls[0].options.env.INVOCATION_ID, 'unit-1', 'the scope inherits the caller env');
    assert.strictEqual(calls[0].argv.some((arg) => String(arg).includes('unit-1')), false, 'no env value reaches argv');
    assert.strictEqual(child.unrefCount, 1, 'unref\'d: the request returns while the scope drains');
    assert.deepStrictEqual(reports, [], 'a launch that started reports nothing');
  });

  test('a launcher that cannot start is 502 runner_launch_failed, never a 202 and never a fallback', async () => {
    const { calls, spawn } = launchingSpawn(() => {
      throw Object.assign(new Error('spawn /usr/bin/systemd-run EACCES'), { code: 'EACCES' });
    });
    const reports = [];
    configure({
      onRunnerError: (why) => reports.push(why),
      spawnRunner: (args) => landingApi.spawnDetachedRunner({ ...args, platform: 'linux', env: { INVOCATION_ID: 'unit-1' }, spawn }),
    });
    const res = fakeRes();
    await landingApi.handleLandingRun({ rawBody: JSON.stringify({ repo: '/repo' }) }, res);

    assert.strictEqual(res.statusCode, 502);
    assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'runner_launch_failed', reason: 'EACCES' },
      'the reason is a safe code, never the message (which quotes argv)');
    assert.strictEqual(calls.length, 1, 'exactly one attempt');
    assert.strictEqual(calls.some((call) => call.command === process.execPath), false, 'no direct child is ever substituted');
    assert.deepStrictEqual(reports, [], 'the caller is told, so nothing is reported out of band');
  });

  test('a non-systemd host keeps the legacy direct pid, and its later failure is reported ONCE', async () => {
    const child = fakeChild({ pid: 777 });
    const { calls, spawn } = launchingSpawn(() => child);
    const reports = [];
    configure({
      onRunnerError: (why) => reports.push(why),
      spawnRunner: (args) => landingApi.spawnDetachedRunner({ ...args, platform: 'darwin', spawn }),
    });
    const res = fakeRes();
    await landingApi.handleLandingRun({ rawBody: JSON.stringify({ repo: '/repo' }) }, res);

    assert.strictEqual(res.statusCode, 202);
    assert.deepStrictEqual(bodyOf(res), { ok: true, started: true, pid: 777 }, 'the legacy contract is unchanged');
    assert.strictEqual(calls[0].command, process.execPath);
    assert.deepStrictEqual(calls[0].argv, [landingApi.CLI_PATH, 'run', '--once']);
    assert.strictEqual(calls[0].options.stdio, 'ignore');
    for (const key of landingApi.GIT_CONTEXT_ENV_KEYS) {
      assert.strictEqual(calls[0].options.env[key], undefined, `${key} must stay scrubbed from the runner's env`);
    }
    // The 202 is already sent, so the only channel left is onRunnerError — and an error followed by a
    // non-zero exit is ONE failure, not two.
    child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    child.emit('exit', 1, null);
    assert.deepStrictEqual(reports, ['ENOENT']);
  });

  test('a clean runner exit is not a failure', async () => {
    const child = fakeChild();
    const { spawn } = launchingSpawn(() => child);
    const reports = [];
    configure({
      onRunnerError: (why) => reports.push(why),
      spawnRunner: (args) => landingApi.spawnDetachedRunner({ ...args, platform: 'darwin', spawn }),
    });
    const res = fakeRes();
    await landingApi.handleLandingRun({ rawBody: JSON.stringify({ repo: '/repo' }) }, res);
    child.emit('exit', 0, null);
    assert.deepStrictEqual(reports, [], 'a runner that finished its pass is not an error');
  });
});

// --- POST /api/landing/submit ---------------------------------------------------------------

describe('/api/landing/submit', () => {
  const sessions = {
    sessionById: (id) => (id === 'sa' ? { id: 'sa', worktree_path: '/wt-a' } : null),
  };

  test('200 runs the CLI in the session worktree with CTM_SESSION_ID in its environment', async () => {
    const calls = configure(sessions);
    const res = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa' }) }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(bodyOf(res), { ok: true, jobId: 'sub-1' }, 'the CLI payload is the response body');
    assert.deepStrictEqual(calls.submit, [{ cwd: '/wt-a', sessionId: 'sa' }]);
  });

  test('the CLI\'s two refusal classes map to 409 and 400, and anything else to 502', async () => {
    configure({
      ...sessions,
      runLandSubmit: async () => ({ ok: false, exitCode: 1, error: { code: 'tip_not_descendant', message: 'sa already submitted' } }),
    });
    const conflict = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa' }) }, conflict);
    assert.strictEqual(conflict.statusCode, 409);
    assert.deepStrictEqual(bodyOf(conflict), { ok: false, error: { code: 'tip_not_descendant', message: 'sa already submitted' } });

    configure({ ...sessions, runLandSubmit: async () => ({ ok: false, exitCode: 2, error: { code: 'usage', message: 'wrong flags' } }) });
    const usage = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa' }) }, usage);
    assert.strictEqual(usage.statusCode, 400);
    assert.strictEqual(bodyOf(usage).error.code, 'usage');

    configure({ ...sessions, runLandSubmit: async () => ({ ok: false, exitCode: null, error: { code: 'cli_timeout', message: 'too slow' } }) });
    const timeout = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa' }) }, timeout);
    assert.strictEqual(timeout.statusCode, 502);
    assert.strictEqual(bodyOf(timeout).error.code, 'cli_timeout');
  });

  test('a re-tip payload (retipped + next_step) is relayed verbatim with HTTP 200', async () => {
    // The relay is a pass-through — the handler must not drop or reshape the new fields,
    // so a caller of `memda_landing_submit` sees the re-tip and its next step unchanged.
    const payload = {
      contract: 1,
      jobId: 'sub-9',
      position: 3,
      queued: 5,
      runner: 'other',
      eta_s: null,
      priority: 'normal',
      preempt: null,
      next_step: 'Job sub-9 is queued at position 3. A newer commit on this branch can be submitted the same way; it joins this job. Claude Code sessions are woken when it finishes.',
      retipped: { from: 'a'.repeat(40), to: 'b'.repeat(40) },
    };
    configure({ ...sessions, runLandSubmit: async () => ({ ok: true, payload }) });
    const res = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa' }) }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(bodyOf(res), payload, 'the CLI payload is relayed verbatim');
  });

  test('missing session / unknown session / no worktree are three distinct refusals', async () => {
    const calls = configure({
      ...sessions,
      sessionById: (id) => (id === 'sa' ? { id: 'sa', worktree_path: '/wt-a' } : (id === 'bare' ? { id: 'bare' } : null)),
    });
    const missing = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: '{}' }, missing);
    assert.strictEqual(missing.statusCode, 400);
    assert.strictEqual(bodyOf(missing).error, 'session_required');

    const unknown = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'nope' }) }, unknown);
    assert.strictEqual(unknown.statusCode, 404);
    assert.strictEqual(bodyOf(unknown).error, 'session_unknown');

    const bare = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'bare' }) }, bare);
    assert.strictEqual(bare.statusCode, 409);
    assert.strictEqual(bodyOf(bare).error, 'session_has_no_worktree');

    assert.deepStrictEqual(calls.submit, [], 'no refusal reaches the CLI');
  });
});

// The priority passthrough ----------------------------------------------------
//  The server carries the two
// optional fields and nothing else: the CLI is the one validator, and its exit 2 is already
// mapped to HTTP 400 by the handler above.

describe('/api/landing/submit priority passthrough', () => {
  const sessions = {
    sessionById: (id) => (id === 'sa' ? { id: 'sa', worktree_path: '/wt-a' } : null),
  };

  test('a priority body reaches the run dependency; without it the call is exactly as before', async () => {
    const calls = configure(sessions);
    const withPriority = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa', priority: 'high', reason: 'r' }) }, withPriority);
    assert.strictEqual(withPriority.statusCode, 200);
    assert.deepStrictEqual(calls.submit, [{ cwd: '/wt-a', sessionId: 'sa', priority: 'high', reason: 'r' }]);

    const plain = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa' }) }, plain);
    assert.strictEqual(plain.statusCode, 200);
    assert.deepStrictEqual(
      calls.submit[1],
      { cwd: '/wt-a', sessionId: 'sa' },
      'a request without the new fields carries no new keys at all',
    );
  });

  test('landSubmitArgv is the exact CLI argv in both cases', () => {
    assert.deepStrictEqual(landingApi.landSubmitArgv(), ['submit', '--json']);
    assert.deepStrictEqual(landingApi.landSubmitArgv({}), ['submit', '--json']);
    assert.deepStrictEqual(
      landingApi.landSubmitArgv({ priority: 'urgent', reason: 'target branch is red' }),
      ['submit', '--json', '--priority', 'urgent', '--reason', 'target branch is red'],
    );
    // Only non-empty strings count: a null/empty/undefined level or reason contributes no flag.
    assert.deepStrictEqual(landingApi.landSubmitArgv({ priority: '', reason: null }), ['submit', '--json']);
    assert.deepStrictEqual(landingApi.landSubmitArgv({ reason: 'r' }), ['submit', '--json', '--reason', 'r']);
    assert.deepStrictEqual(landingApi.landSubmitArgv({ priority: 'normal' }), ['submit', '--json', '--priority', 'normal']);
  });

  test('the CLI\'s usage refusal for a priority submit is relayed as 400 with the CLI\'s own error body', async () => {
    const calls = configure({
      ...sessions,
      runLandSubmit: async (args) => {
        calls.submit.push(args);
        // The CLI's own answer for `--priority high` with no `--reason`: exit 2, error.code 'usage'.
        return { ok: false, exitCode: 2, error: { code: 'usage', message: '--priority high requires --reason' } };
      },
    });
    const res = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa', priority: 'high' }) }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.deepStrictEqual(bodyOf(res), { ok: false, error: { code: 'usage', message: '--priority high requires --reason' } });
    assert.deepStrictEqual(calls.submit, [{ cwd: '/wt-a', sessionId: 'sa', priority: 'high' }]);
  });

  test('a present non-string priority/reason is refused before any CLI child', async () => {
    const calls = configure(sessions);
    const badPriority = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa', priority: 2 }) }, badPriority);
    assert.strictEqual(badPriority.statusCode, 400);
    assert.deepStrictEqual(bodyOf(badPriority), { ok: false, error: 'priority_invalid' });

    const badReason = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa', priority: 'high', reason: { text: 'r' } }) }, badReason);
    assert.strictEqual(badReason.statusCode, 400);
    assert.deepStrictEqual(bodyOf(badReason), { ok: false, error: 'reason_invalid' });

    assert.deepStrictEqual(calls.submit, [], 'a type refusal never reaches the CLI');
  });

  test('an explicit null is "not sent" (JSON\'s own spelling), not a type error', async () => {
    const calls = configure(sessions);
    const res = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa', priority: null, reason: null }) }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(calls.submit, [{ cwd: '/wt-a', sessionId: 'sa' }]);
  });
});

// --- the `--branch` passthrough --------------------------------------------------------------------
// A caller that names a branch must land THAT ref, not the worktree's checked-out one. The route
// carries the name to the run dependency (which hands it to the CLI), refuses a name the CLI could
// only reject (`git check-ref-format`), and leaves a body without `branch` byte-for-byte as before.

describe('/api/landing/submit branch passthrough (--branch)', () => {
  const sessions = {
    sessionById: (id) => (id === 'sa' ? { id: 'sa', worktree_path: '/wt-a' } : null),
  };

  test('a branch body reaches the run dependency and the CLI argv as `--branch <name>`', async () => {
    const calls = configure(sessions);
    const res = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa', branch: 'feature/x' }) }, res);
    assert.strictEqual(res.statusCode, 200, res.body);
    assert.deepStrictEqual(calls.submit, [{ cwd: '/wt-a', sessionId: 'sa', branch: 'feature/x' }]);
    assert.deepStrictEqual(
      landingApi.landSubmitArgv(calls.submit[0]),
      ['submit', '--json', '--branch', 'feature/x'],
      'the branch name is the flag the CLI resolves instead of the checked-out branch',
    );

    // A name with more than one path segment is a ref name like any other.
    const nested = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa', branch: 'topic/nested-example' }) }, nested);
    assert.strictEqual(nested.statusCode, 200, nested.body);
    assert.deepStrictEqual(calls.submit[1], { cwd: '/wt-a', sessionId: 'sa', branch: 'topic/nested-example' });
  });

  test('landSubmitArgv composes branch with priority/reason and omits an empty one', () => {
    assert.deepStrictEqual(
      landingApi.landSubmitArgv({ branch: 'oss/land', priority: 'high', reason: 'r' }),
      ['submit', '--json', '--priority', 'high', '--reason', 'r', '--branch', 'oss/land'],
    );
    // Absent / null / empty contributes no flag — the historical `['submit', '--json']` stays.
    assert.deepStrictEqual(landingApi.landSubmitArgv({ branch: '' }), ['submit', '--json']);
    assert.deepStrictEqual(landingApi.landSubmitArgv({ branch: null }), ['submit', '--json']);
    assert.deepStrictEqual(landingApi.landSubmitArgv(), ['submit', '--json']);
  });

  test('a body without branch passes no --branch at all', async () => {
    const calls = configure(sessions);
    const res = fakeRes();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa' }) }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(calls.submit, [{ cwd: '/wt-a', sessionId: 'sa' }], 'no branch key, no branch flag');
    assert.equal('branch' in calls.submit[0], false);
  });

  test('a branch that is not a ref name is refused with the route\'s 400 before any CLI child', async () => {
    const calls = configure(sessions);
    for (const bad of ['bad name', 'x..y', '/leading', 'trailing/', 'has~tilde', 'a:b', 'a?b', 'a*b', 'a\\b', 'a//b', 'x.lock', ' a', 2, { name: 'x' }]) {
      const res = fakeRes();
      await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa', branch: bad }) }, res);
      assert.strictEqual(res.statusCode, 400, `branch ${JSON.stringify(bad)} must be refused`);
      assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'branch_invalid' });
    }
    assert.deepStrictEqual(calls.submit, [], 'a branch refusal never reaches the CLI');
  });

  test('an explicit null or empty branch is "not sent", not a type error', async () => {
    const calls = configure(sessions);
    for (const absent of [null, '']) {
      const res = fakeRes();
      await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa', branch: absent }) }, res);
      assert.strictEqual(res.statusCode, 200, `branch ${JSON.stringify(absent)} must be accepted`);
      assert.deepStrictEqual(calls.submit[calls.submit.length - 1], { cwd: '/wt-a', sessionId: 'sa' });
    }
    assert.equal(calls.submit.length, 2);
  });
});

// --- the CLI plumbing -----------------------------------------------------------------------

describe('CLI plumbing', () => {
  test('interpretCliResult names every exit path without parsing stdout twice', () => {
    const timeout = landingApi.interpretCliResult(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }), '', '');
    assert.deepStrictEqual(timeout, { ok: false, exitCode: null, error: { code: 'cli_timeout', message: 'the land CLI did not finish in time' } });

    const timeoutCode = landingApi.interpretCliResult(Object.assign(new Error('etimedout'), { code: 'ETIMEDOUT' }), '', 'still running');
    assert.strictEqual(timeoutCode.error.code, 'cli_timeout');

    const refusal = landingApi.interpretCliResult(
      Object.assign(new Error('exit 1'), { code: 1 }),
      JSON.stringify({ ok: false, error: { code: 'not_a_repo', message: 'nope' } }),
      '',
    );
    assert.deepStrictEqual(refusal, { ok: false, exitCode: 1, error: { code: 'not_a_repo', message: 'nope' } });

    const bare = landingApi.interpretCliResult(Object.assign(new Error('exit 1'), { code: 1 }), '', 'boom\n');
    assert.deepStrictEqual(bare, { ok: false, exitCode: 1, error: { code: 'cli_refused', message: 'boom' } });

    const spawnFailed = landingApi.interpretCliResult(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), '', '');
    assert.strictEqual(spawnFailed.error.code, 'cli_spawn_failed');

    const garbage = landingApi.interpretCliResult(null, 'not json', '');
    assert.strictEqual(garbage.error.code, 'cli_output_invalid');

    const okFalse = landingApi.interpretCliResult(null, JSON.stringify({ ok: false, error: { code: 'target_missing' } }), '');
    assert.deepStrictEqual(okFalse, { ok: false, exitCode: 1, error: { code: 'target_missing' } });

    const ok = landingApi.interpretCliResult(null, JSON.stringify({ contract: 1, queue: { depth: 0 } }), '');
    assert.strictEqual(ok.ok, true);
    assert.deepStrictEqual(ok.payload, { contract: 1, queue: { depth: 0 } });
  });

  test('cliEnv scrubs the GIT_* keys and the list still equals the harness\'s own', () => {
    assert.deepStrictEqual([...landingApi.GIT_CONTEXT_ENV_KEYS], [...HARNESS_GIT_ENV_KEYS]);
    const env = landingApi.cliEnv({ CTM_SESSION_ID: 'sa' });
    for (const key of landingApi.GIT_CONTEXT_ENV_KEYS) assert.strictEqual(env[key], undefined, `${key} survived the scrub`);
    assert.strictEqual(env.CTM_SESSION_ID, 'sa');
    assert.strictEqual(typeof process.env.PATH, 'string');
    assert.strictEqual(env.PATH, process.env.PATH, 'the child keeps the rest of the environment');
  });

  test('the resolved CLI path is this project\'s own bin/land.js', () => {
    assert.strictEqual(landingApi.CLI_PATH, path.join(__dirname, '..', 'bin', 'land.js'));
    assert.ok(fs.existsSync(landingApi.CLI_PATH));
  });

  // ONE case against a real repository and the real CLI: the launch, the `--json` parse and the
  // repository resolution, end to end. Covers the `--repo` flag as the server itself uses it.
  test('a real scratch repository answers the status route through the real CLI', async (t) => {
    // The real CLI child is launched by lib/api/landing.js#runCli, which builds its
    // env from THIS process's own (`cliEnv()` copies `process.env`) -- so the trust read the child
    // performs (`GET /api/settings?key=trusted_repo_roots`) can only reach the fixture's loopback CTM
    // if the address is exported here for the duration of the case. Restored by `t.after`, so no
    // other case in this file inherits it. `trustEnv()` is called AFTER the world is built below: it
    // writes the fixture's trust list (this file's `mkTmp` registered the root), and a call before
    // that would publish an empty one.
    const previousCtmApiBaseUrl = process.env.CTM_API_BASE_URL;
    t.after(() => {
      if (previousCtmApiBaseUrl === undefined) delete process.env.CTM_API_BASE_URL;
      else process.env.CTM_API_BASE_URL = previousCtmApiBaseUrl;
    });
    const dir = mkTmp('landing-ctm-api-');
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    gitOk(repo, ['init', '-q', '-b', 'main', '.']);
    gitOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
    gitOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
    fs.writeFileSync(path.join(repo, 'hard.txt'), 'base\n');
    fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({
      landing: { target: 'main', gates: [{ name: 'g', run: 'true' }] },
    }, null, 2)}\n`);
    gitOk(repo, ['add', '-A']);
    gitOk(repo, ['commit', '-qm', 'base']);
    for (const branch of ['feat-a', 'feat-b', 'feat-c']) {
      const worktree = path.join(dir, `wt-${branch}`);
      gitOk(repo, ['worktree', 'add', '-q', '-b', branch, worktree, 'main']);
      fs.writeFileSync(path.join(worktree, 'hard.txt'), `${branch}\n`);
      gitOk(worktree, ['add', '-A']);
      gitOk(worktree, ['commit', '-qm', branch]);
    }
    // The target moves too, so every pair has a file both sides changed.
    fs.writeFileSync(path.join(repo, 'hard.txt'), 'main-side\n');
    gitOk(repo, ['add', '-A']);
    gitOk(repo, ['commit', '-qm', 'main moves hard.txt']);
    // Now that the world exists, publish the fixture's trust list and point every CLI child this case
    // launches at it (see the note at the top of the case).
    process.env.CTM_API_BASE_URL = trustEnv().CTM_API_BASE_URL;

    // 1. The probe itself: full (non-cache-only) sweep restricted to the two named branches.
    const probe = await landingApi.probeRepoWithCli({ repo, branches: ['feat-a', 'feat-b'] });
    assert.strictEqual(probe.ok, true, JSON.stringify(probe.error || {}));
    const repoKey = probe.payload.repo;
    assert.ok(path.isAbsolute(repoKey) && repoKey.endsWith('.git'), `unexpected repo key ${repoKey}`);
    assert.deepStrictEqual(
      probe.payload.radar.pairs.map((pair) => `${pair.a}×${pair.b}`).sort(),
      ['feat-a×feat-b', 'feat-a×main', 'feat-b×main'],
      'exactly a×b, a×target and b×target',
    );
    assert.deepStrictEqual(probe.payload.radar.branches.map((entry) => entry.branch).sort(), ['feat-a', 'feat-b']);
    assert.deepStrictEqual(probe.payload.radar.branches.some((entry) => entry.branch === 'feat-c'), false, 'the un-listed worktree is out of scope');

    // 2. The route, over the same repository, with the probe the server really wires.
    landingApi.configure({
      // The runtime resolves the branch set from the live sessions, and maps a repository's common dir
      // to a work tree before launching (the CLI refuses a bare git directory). That mapping is
      // proven against the real runtime in the block below; here it only has to be applied so
      // this case exercises the route and the CLI together.
      probeLanding: ({ repo: target }) => landingApi.probeRepoWithCli({
        repo: path.basename(target) === '.git' ? path.dirname(target) : target,
        branches: ['feat-a', 'feat-b'],
      }),
      liveSessions: () => [
        { id: 'sa', repo: repoKey, branch: 'feat-a', path: repo },
        { id: 'sb', repo: repoKey, branch: 'feat-b', path: path.join(dir, 'wt-feat-b') },
      ],
      sendJsonResponse: (res, status, payload) => { res.writeHead(status, {}); res.end(JSON.stringify(payload)); },
      readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
    });
    const res = fakeRes();
    await landingApi.handleLandingStatus({}, res, urlFor(`?repo=${encodeURIComponent(repo)}`));
    assert.strictEqual(res.statusCode, 200, res.body);
    const body = bodyOf(res);
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.repo, repoKey);
    assert.deepStrictEqual(Object.keys(body.forSession).sort(), ['sa', 'sb']);
    assert.deepStrictEqual(body.forSession.sa.radar.with.map((entry) => entry.branch), ['feat-b']);
    assert.strictEqual(body.forSession.sa.radar.max, 'L3');

    // 3. The git COMMON DIR is what CTM's session descriptions carry, and the route accepts it —
    //    this is the arm that would otherwise go dark (the CLI refuses a bare git directory).
    const common = gitOk(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    const viaCommon = fakeRes();
    await landingApi.handleLandingStatus({}, viaCommon, urlFor(`?repo=${encodeURIComponent(common)}`));
    assert.strictEqual(viaCommon.statusCode, 200, viaCommon.body);
    assert.strictEqual(bodyOf(viaCommon).repo, repoKey);
  });
});

// --- one probe per repository, single flight ------------------------------------------------

function observationFor(dir, branch, commonDir) {
  return {
    workspace: { key: dir, incarnation: 'one', root: dir, ...(commonDir ? { commonDir } : {}) },
    checkout: { kind: 'branch', branch, ref: `refs/heads/${branch}`, oid: 'd'.repeat(40) },
    tracked: { state: 'known', dirtyPaths: 0 },
    integration: { state: 'known', patchUniqueCommits: 0, rawAhead: 0, mergeEffect: 'unchanged' },
    collectedAt: '2026-10-26T00:00:00.000Z',
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((next) => { resolve = next; });
  return { promise, resolve };
}

// Drain every microtask the runtime scheduled (the probe chain is `then/catch/finally` on top of an
// injected async probe). A macrotask boundary is deterministic where counting `Promise.resolve()`
// ticks is not, and it is not a sleep: nothing here waits on the clock.
function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

function landingHarness(options = {}) {
  // One durable state PER SESSION: the runtime hydrates by session id, and a shared object would let
  // one session inherit another's selection.
  const states = new Map();
  const stateForId = (id) => {
    if (!states.has(id)) states.set(id, emptyState(id, 1));
    return states.get(id);
  };
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: async (id) => stateForId(id),
    applySessionWorkspaceActivity: async (event) => {
      const result = reduceWorkspaceActivity(stateForId(event.sessionId), event);
      states.set(event.sessionId, result.state);
      return result;
    },
    observeWorkspace: async ({ path: dir }) => {
      if (options.failFor && options.failFor.includes(dir)) {
        throw Object.assign(new Error('worker unavailable'), { code: 'WORKER_UNAVAILABLE' });
      }
      return observationFor(
        dir,
        (options.branchFor && options.branchFor[dir]) || path.basename(dir),
        options.commonFor && options.commonFor[dir],
      );
    },
    runLandingProbe: options.probe,
    onLandingChanged: options.onLandingChanged,
    isCurrentSession: () => true,
    now: () => 1000,
  });
  return { runtime };
}

function trackingInput(eventId, dir) {
  return {
    eventId, actorId: 'foreground', actorRole: 'foreground', sourceId: 'source', sourceEpoch: 'one',
    sourceSeq: null, path: dir, evidenceKind: 'executor-cwd', orderingKind: 'completion-observed',
    phase: 'execution-completed',
  };
}

describe('probe single-flight', () => {
  test('one probe per repository per sweep: a repository already in flight is not probed again', async () => {
    const started = deferred();
    const finish = deferred();
    const calls = [];
    const { runtime } = landingHarness({
      // Two worktrees of ONE repository: the same git common dir, two branches (`describeSession`
      // keys on the common dir, so both sessions share a single probe slot).
      branchFor: { '/wt-a': 'feat-a', '/wt-b': 'feat-b' },
      commonFor: { '/wt-a': '/repo/.git', '/wt-b': '/repo/.git' },
      probe: async (args) => {
        calls.push(args);
        started.resolve();
        await finish.promise;
        return { ok: true, payload: statusPayload({ pairs: [{ a: 'feat-a', b: 'feat-b', level: 'L1' }] }) };
      },
    });
    const sessionA = { id: 's1', cwd: '/wt-a' };
    const sessionB = { id: 's2', cwd: '/wt-b' };
    await runtime.observe(sessionA, trackingInput('a', '/wt-a'));
    await runtime.observe(sessionB, trackingInput('b', '/wt-b'));
    assert.strictEqual(runtime.describeSession(sessionA).branch, 'feat-a');
    assert.strictEqual(runtime.describeSession(sessionA).repo, '/repo/.git');
    assert.strictEqual(runtime.describeSession(sessionA).path, '/wt-a');

    runtime.refreshLanding([sessionA, sessionB]);
    await started.promise;
    assert.strictEqual(calls.length, 1, 'both sessions of one repository share one probe');
    assert.deepStrictEqual(calls[0].branches.slice().sort(), ['feat-a', 'feat-b']);
    assert.strictEqual(calls[0].repo, '/wt-a', 'the probe runs in a work tree of the repository');

    // The very next sweep, and a request-path probe, both join the child already running.
    runtime.refreshLanding([sessionA, sessionB]);
    const joined = runtime.probeLanding({ repo: '/repo/.git' });
    await flushMicrotasks();
    assert.strictEqual(calls.length, 1, 'an in-flight repository probe is never started again');

    finish.resolve();
    const result = await joined;
    assert.strictEqual(result.ok, true);
    assert.strictEqual(calls.length, 1);

    // The view is the pure join over the payload that landed.
    const view = runtime.landingView(sessionA);
    assert.deepStrictEqual(view.radar.with, [{ session: 's2', branch: 'feat-b', level: 'L1' }]);

    // A LATER sweep does probe again (the in-flight child is gone), once, for the repository.
    runtime.refreshLanding([sessionA]);
    await flushMicrotasks();
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(calls[1].branches, ['feat-a']);
  });

  test('a probe whose payload changed asks for one more broadcast; an identical payload does not', async () => {
    const changes = [];
    let level = 'L1';
    const { runtime } = landingHarness({
      branchFor: { '/wt-a': 'feat-a', '/wt-b': 'feat-b' },
      commonFor: { '/wt-a': '/repo/.git', '/wt-b': '/repo/.git' },
      probe: async () => ({ ok: true, payload: statusPayload({ pairs: [{ a: 'feat-a', b: 'feat-b', level }] }) }),
      onLandingChanged: (key) => changes.push(key),
    });
    const sessionA = { id: 's1', cwd: '/wt-a' };
    const sessionB = { id: 's2', cwd: '/wt-b' };
    await runtime.observe(sessionA, trackingInput('a', '/wt-a'));
    await runtime.observe(sessionB, trackingInput('b', '/wt-b'));
    await runtime.probeLanding({ repo: '/repo/.git', sessions: [sessionA, sessionB] });
    assert.strictEqual(changes.length, 1, 'the first payload is a change');
    await runtime.probeLanding({ repo: '/repo/.git', sessions: [sessionA, sessionB] });
    assert.strictEqual(changes.length, 1, 'an identical payload is not');
    level = 'L3';
    await runtime.probeLanding({ repo: '/repo/.git', sessions: [sessionA, sessionB] });
    assert.strictEqual(changes.length, 2, 'a changed level is');
  });

  test('a repository with no live session on a branch is never probed', async () => {
    const calls = [];
    const { runtime } = landingHarness({
      branchFor: { '/wt-a': 'feat-a' },
      failFor: ['/wt-broken'],
      probe: async (args) => { calls.push(args); return { ok: true, payload: statusPayload() }; },
    });
    const live = { id: 's1', cwd: '/wt-a' };
    const broken = { id: 's2', cwd: '/wt-broken' };
    await runtime.observe(live, trackingInput('a', '/wt-a'));
    // A session CTM cannot observe has no selection and no snapshot, so it can never name a branch.
    const handled = await runtime.refresh(broken);
    assert.strictEqual(handled.handled, false);
    assert.strictEqual(runtime.gitSnapshot(broken), null);
    assert.strictEqual(runtime.describeSession(broken), null, 'an unobserved session cannot describe a branch');

    runtime.refreshLanding([]);
    await flushMicrotasks();
    assert.deepStrictEqual(calls, [], 'no sessions means no probe at all');

    runtime.refreshLanding([broken]);
    await flushMicrotasks();
    assert.deepStrictEqual(calls, [], 'a session with no provable branch contributes no repository');

    runtime.refreshLanding([live, broken]);
    await flushMicrotasks();
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0], { repo: '/wt-a', branches: ['feat-a'] });
  });

  test('a session-less repository is neither probed nor cached, and an explicit repo probe is refused', async () => {
    const calls = [];
    const { runtime } = landingHarness({
      probe: async (args) => { calls.push(args); return { ok: true, payload: statusPayload() }; },
    });
    runtime.refreshLanding([]);
    await flushMicrotasks();
    assert.deepStrictEqual(calls, []);

    const refused = await runtime.probeLanding({});
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(refused.error.code, 'repo_required');
    assert.deepStrictEqual(calls, []);
  });

  test('the CLI is run in a WORK TREE: a common dir is mapped to its repository root', async () => {
    const calls = [];
    const { runtime } = landingHarness({
      branchFor: { '/wt-a': 'feat-a' },
      commonFor: { '/wt-a': '/repo/.git' },
      probe: async (args) => { calls.push(args); return { ok: true, payload: statusPayload() }; },
    });
    const session = { id: 's1', cwd: '/wt-a' };
    await runtime.observe(session, trackingInput('a', '/wt-a'));

    // The sweep probes with the session's own work tree.
    runtime.refreshLanding([session]);
    await flushMicrotasks();
    assert.deepStrictEqual(calls, [{ repo: '/wt-a', branches: ['feat-a'] }]);

    // A route handed the git common dir (what a session description carries in production) joins the
    // same slot and probes the work tree that slot already knows.
    const result = await runtime.probeLanding({ repo: '/repo/.git' });
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(calls[1], { repo: '/wt-a', branches: ['feat-a'] }, 'the probe runs in a work tree, not inside the git dir');

    // An unknown path is passed through as-is: only a `.git` directory has a work tree beside it.
    const other = await runtime.probeLanding({ repo: '/somewhere/else' });
    assert.strictEqual(other.ok, true);
    assert.deepStrictEqual(calls[2], { repo: '/somewhere/else', branches: [] });
  });
});

// --- the `worktree` body field, end to end through the real CLI -----------------------------------
// The `worktree` field fix: `memda_landing_submit` silently dropped an unknown
// `cwd`, so CTM ran `land submit` in the SESSION's own worktree and queued its branch. The route now
// accepts `worktree` (another checkout of the caller session's repository) and runs the CLI THERE.
// This case is the end-to-end proof: a real temp repository with TWO worktrees, the real CLI, and
// the queue read back -- the job carries the SECOND worktree's branch and tip, and its
// `submittedBy.cwd` names that worktree.

describe('/api/landing/submit worktree (real CLI, temp repository)', () => {
  test('a worktree of the session repository queues THAT worktree\'s branch and tip', async (t) => {
    const previousCtmApiBaseUrl = process.env.CTM_API_BASE_URL;
    t.after(() => {
      if (previousCtmApiBaseUrl === undefined) delete process.env.CTM_API_BASE_URL;
      else process.env.CTM_API_BASE_URL = previousCtmApiBaseUrl;
    });
    const dir = mkTmp('landing-ctm-api-worktree-');
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    gitOk(repo, ['init', '-q', '-b', 'main', '.']);
    gitOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
    gitOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
    fs.writeFileSync(path.join(repo, 'hard.txt'), 'base\n');
    fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main', gates: [{ name: 'g', run: 'true' }] } }, null, 2)}\n`);
    gitOk(repo, ['add', '-A']);
    gitOk(repo, ['commit', '-qm', 'base']);
    const wtA = path.join(dir, 'wt-a');
    const wtB = path.join(dir, 'wt-b');
    gitOk(repo, ['worktree', 'add', '-q', '-b', 'feat-a', wtA, 'main']);
    gitOk(repo, ['worktree', 'add', '-q', '-b', 'feat-b', wtB, 'main']);
    for (const [worktree, name] of [[wtA, 'feat-a'], [wtB, 'feat-b']]) {
      fs.writeFileSync(path.join(worktree, `${name}.txt`), `${name}\n`);
      gitOk(worktree, ['add', '-A']);
      gitOk(worktree, ['commit', '-qm', name]);
    }
    const tipB = gitOk(wtB, ['rev-parse', 'HEAD']).trim();
    // The real `land submit` child reads trusted_repo_roots from CTM; point it at the fixture's
    // loopback fake now that both worktrees (each carrying the repo's .ctm.json) exist.
    process.env.CTM_API_BASE_URL = trustEnv().CTM_API_BASE_URL;

    // The CLI starts a DETACHED runner when no runner holds the lease. This test must not spawn one,
    // so it pre-writes a LIVE lease record (the queue's own shape: a live pid makes the submit a
    // pure producer for a runner that "already exists").
    const leaseDir = path.join(repo, '.git', 'landing', 'runner', 'lease');
    fs.mkdirSync(leaseDir, { recursive: true });
    fs.writeFileSync(path.join(leaseDir, 'owner.json'), JSON.stringify({
      pid: process.pid, token: 'landing-ctm-api-worktree', heartbeatAt: new Date().toISOString(),
    }));

    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = path.join(dir, 'tmp');
    fs.mkdirSync(process.env.TMPDIR, { recursive: true });
    try {
      landingApi.configure({
        sendJsonResponse: (res, status, payload) => { res.writeHead(status, {}); res.end(JSON.stringify(payload)); },
        readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
        sessionById: () => ({ id: 'sa', worktree_path: wtA }),
        worktreePathForSession: (session) => session.worktree_path,
        // No injected run dependency: the REAL `land submit` child runs, exactly as production.
      });
      const res = fakeRes();
      await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa', worktree: wtB }) }, res);
      assert.strictEqual(res.statusCode, 200, res.body);
      const body = bodyOf(res);
      assert.match(body.jobId, /^[0-9a-z]+$/, `the CLI queued a job: ${res.body}`);
      assert.strictEqual(body.runner, 'other', 'the pre-written live lease kept the CLI from spawning a runner');

      const statusRes = spawnSync(process.execPath, [landingApi.CLI_PATH, 'status', '--json'], {
        cwd: repo, env: landingApi.cliEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      });
      assert.strictEqual(statusRes.status, 0, statusRes.stderr);
      const jobs = JSON.parse(statusRes.stdout).jobs || [];
      const job = jobs.find((entry) => entry.id === body.jobId);
      assert.ok(job, `job ${body.jobId} must be queued`);
      assert.strictEqual(job.branch, 'feat-b', 'the SECOND worktree branch is queued, not the session\'s feat-a');
      assert.strictEqual(job.tip, tipB, 'the queued tip is that worktree\'s HEAD');
      assert.strictEqual(job.submittedBy.cwd, fs.realpathSync(wtB), 'submittedBy.cwd names the passed worktree');
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
    }
  });
});

// How long the submit child may run on a MIRROR -------------------------------------
//
// A mirror's `land submit` FORWARDS (bundle + proofs over the pool link), so the local 60 s bound
// would kill a healthy forward mid-packet. The bound is DERIVED from forward-pool-transport.js's own
// exported ceilings; the integrator keeps 60 s. The role read is asynchronous on purpose
// (`lib/landing/integrator.js#role` shells to git synchronously, and this module is on CTM's main
// thread), so both of its inputs are injected here.

describe('the submit child\'s timeout is role-dependent', () => {
  const forwardPool = require('../lib/landing/forward-pool-transport');
  const CONFIG = JSON.stringify({ landing: { target: 'main', gates: [], integrator: 'box-a' } });
  const readFile = async () => CONFIG;
  const boxId = (value) => async (cmd, args) => {
    if (!args.includes('landing.boxId')) return { stdout: '' };
    if (value === null) { const error = new Error('exit 1'); error.code = 1; throw error; }
    return { stdout: `${value}\n` };
  };

  test('the forwarded bound is PUT + EXEC + grace, summed from the transport\'s own constants', () => {
    assert.strictEqual(
      landingApi.FORWARD_SUBMIT_TIMEOUT_MS,
      forwardPool.PUT_DEADLINE_MS + forwardPool.EXEC_MAX_TIMEOUT_MS + forwardPool.DEADLINE_GRACE_MS,
    );
    assert.ok(landingApi.FORWARD_SUBMIT_TIMEOUT_MS > landingApi.SUBMIT_TIMEOUT_MS, 'a forward may outlast a local submit');
  });

  test('a mirror gets the forwarded bound; the integrator keeps 60000', async () => {
    assert.strictEqual(await landingApi.submitChildTimeoutMs('/repo', { readFile, execFileAsync: boxId('box-b') }), landingApi.FORWARD_SUBMIT_TIMEOUT_MS);
    assert.strictEqual(await landingApi.submitChildTimeoutMs('/repo', { readFile, execFileAsync: boxId('box-a') }), landingApi.SUBMIT_TIMEOUT_MS);
  });

  test('no integrator configured, no box id, or an unreadable config all keep the local bound', async () => {
    const noIntegrator = async () => JSON.stringify({ landing: { target: 'main', gates: [] } });
    assert.strictEqual(await landingApi.submitChildTimeoutMs('/repo', { readFile: noIntegrator }), landingApi.SUBMIT_TIMEOUT_MS);
    // An unset `landing.boxId` is "unidentified" — a mirror — but only when an integrator IS configured.
    assert.strictEqual(await landingApi.submitChildTimeoutMs('/repo', { readFile, execFileAsync: boxId(null) }), landingApi.FORWARD_SUBMIT_TIMEOUT_MS);
    const torn = async () => { throw new Error('ENOENT'); };
    assert.strictEqual(await landingApi.submitChildTimeoutMs('/repo', { readFile: torn }), landingApi.SUBMIT_TIMEOUT_MS);
    const garbage = async () => 'not json';
    assert.strictEqual(await landingApi.submitChildTimeoutMs('/repo', { readFile: garbage }), landingApi.SUBMIT_TIMEOUT_MS);
  });
});

// The last-known-good merge CLI, and the `landEnv` allowlist ---------------------------
//
// A `land.js` change made every `land` start throw `repo_not_trusted`, and the owner-directed
// merge of its revert failed with it — `landMergeWithCli` (below) runs MAIN's land.js, which was the
// broken one, and the EM's `LAND_MERGE_PIN_CHECK=0` never reached the CTM-spawned child. Two fixes,
// both asserted here: the merge runs the recorded last-known-good CLI when there is one, and the
// request body may carry a `LAND_*` allowlist that is validated by name and nothing else.

describe('landMergeWithCli and the landEnv allowlist', () => {
  const SHA = 'a'.repeat(40);
  // The layout is read from the tree's own resolvers (tools/lib-repo-layout.js, packages/shared/repo-root.js),
  // never spelled: lib/landing/lkg.js derives the same path from its own `__dirname` walk.
  const API_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
  const CLI_REL = `${projectDirs(API_REPO_ROOT).ctm}/${binDirName(API_REPO_ROOT)}/land.js`;
  // The recorded last-known-good CLI: it answers with the argv and the two environment entries the
  // caller can influence, so "which script ran" and "what was it handed" are the same assertion.
  const STUB_CLI = `#!/usr/bin/env node
'use strict';
process.stdout.write(JSON.stringify({
  ok: true,
  from: 'lkg',
  argv: process.argv.slice(2),
  env: { CTM_SESSION_ID: process.env.CTM_SESSION_ID || null, LAND_MERGE_PIN_CHECK: process.env.LAND_MERGE_PIN_CHECK || null },
}) + '\\n');
`;

  // A repository with a recorded last-known-good CLI: `<common>/landing/lkg/current.json` plus the
  // checkout file it names. No worktree is materialized — the reader only has to find the file.
  function lkgRepo({ record = { contract: 1, commit: SHA, codeRev: 'x:y', cli: CLI_REL, at: '2026-11-15T09:00:00.000Z', previous: null }, cli = STUB_CLI } = {}) {
    const repo = mkTmp('landing-lkg-api-');
    gitOk(repo, ['init', '-q', '-b', 'main']);
    const dir = path.join(repo, '.git', 'landing', 'lkg');
    fs.mkdirSync(dir, { recursive: true });
    if (record !== null) fs.writeFileSync(path.join(dir, 'current.json'), typeof record === 'string' ? record : JSON.stringify(record));
    if (cli !== null) {
      const file = path.join(dir, SHA, ...CLI_REL.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, cli);
    }
    return repo;
  }

  test('the recorded CLI is picked up; anything unreadable answers null', async () => {
    const repo = lkgRepo();
    assert.strictEqual(await landingApi.lkgCliFor(repo), path.join(repo, '.git', 'landing', 'lkg', SHA, ...CLI_REL.split('/')));

    assert.strictEqual(await landingApi.lkgCliFor(lkgRepo({ record: null })), null, 'no record');
    assert.strictEqual(await landingApi.lkgCliFor(lkgRepo({ record: '{ torn' })), null, 'a garbled record');
    assert.strictEqual(await landingApi.lkgCliFor(lkgRepo({ cli: null })), null, 'a record whose checkout is gone');
    assert.strictEqual(await landingApi.lkgCliFor(lkgRepo({ record: { commit: SHA, cli: '/etc/passwd' } })), null, 'an absolute cli is never run');
    assert.strictEqual(await landingApi.lkgCliFor(lkgRepo({ record: { commit: SHA, cli: '../../../../etc/passwd' } })), null, 'a traversal is never run');
    assert.strictEqual(await landingApi.lkgCliFor(path.join(mkTmp('landing-lkg-norepo-'), 'nowhere')), null, 'not a repository');
  });

  test('the merge runs the recorded CLI with the caller\'s LAND_* allowlist and the session id', async () => {
    const repo = lkgRepo();
    const result = await landingApi.landMergeWithCli({ cwd: repo, receiptId: 'om-1', sessionId: 'sa', landEnv: { LAND_MERGE_PIN_CHECK: '0' } });
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.strictEqual(result.payload.from, 'lkg', 'the recorded CLI ran');
    assert.deepStrictEqual(result.payload.argv, ['merge', '--receipt', 'om-1', '--json']);
    assert.strictEqual(result.payload.env.CTM_SESSION_ID, 'sa');
    assert.strictEqual(result.payload.env.LAND_MERGE_PIN_CHECK, '0', 'the allowlist reached the child env');
  });

  test('with no record the merge falls back to this checkout\'s own CLI', async () => {
    const repo = lkgRepo({ record: null });
    assert.strictEqual(await landingApi.lkgCliFor(repo), null);
    const result = await landingApi.landMergeWithCli({ cwd: repo, receiptId: 'om-1', sessionId: 'sa' });
    // The REAL CLI ran: it does not answer the stub's shape, and it refuses the absent receipt.
    assert.notStrictEqual(result.payload && result.payload.from, 'lkg');
    assert.strictEqual(result.ok, false, JSON.stringify(result));
  });

  // --- the allowlist, through the handler's own door ----------------------------------------------

  const OWNER_ROW = { text: 'just merge!', provenance: 'human', at: '2026-11-15T09:00:00.000Z', row_ref: 'row-3' };

  function ownerMerge(overrides = {}) {
    const calls = { merges: [], receipts: [] };
    configure({
      sessionById: (id) => (id === 'sa' ? { id: 'sa', worktree_path: '/wt-a' } : null),
      worktreePathForSession: (session) => session.worktree_path,
      readOwnerMergeFacts: async () => ({ common: '/repo/.git', branch: 'feat-a', tip: 'a'.repeat(40), target: 'main', dirty: false, executionCwd: '/wt-a' }),
      ownerEvidence: async () => ({ transcriptRows: [OWNER_ROW], programmaticSubmissions: [] }),
      createReceipt: async (args) => { calls.receipts.push(args); return { id: 'om-1' }; },
      spawnLandMerge: async (args) => {
        calls.merges.push(args);
        return { ok: true, exitCode: 0, payload: { ok: true, merged: true } };
      },
      ...overrides,
    });
    return calls;
  }

  const post = (body) => ({ rawBody: JSON.stringify(body) });

  test('an allowed land_env is handed to the merge child verbatim; its absence is null', async () => {
    const calls = ownerMerge();
    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!', landEnv: { LAND_MERGE_PIN_CHECK: '0', LAND_LKG: '1' } }), res);
    assert.strictEqual(res.statusCode, 200, res.body);
    assert.deepStrictEqual(calls.merges[0].landEnv, { LAND_MERGE_PIN_CHECK: '0', LAND_LKG: '1' });
    assert.strictEqual(calls.merges[0].sessionId, 'sa');

    const bare = ownerMerge();
    const res2 = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res2);
    assert.strictEqual(res2.statusCode, 200, res2.body);
    assert.deepStrictEqual(Object.keys(bare.merges[0]).sort(), ['cwd', 'receiptId', 'sessionId'], 'no landEnv means the historical call shape, byte for byte');
    assert.strictEqual(bare.merges[0].landEnv, undefined);
  });

  test('every unallowed key and value is refused 400 land_env_invalid, by name, before anything moves', async () => {
    const cases = [
      [{ PATH: '/usr/bin' }, 'PATH'],
      [{ NODE_OPTIONS: '--require /tmp/x.js' }, 'NODE_OPTIONS'],
      [{ CTM_SESSION_ID: 'other' }, 'CTM_SESSION_ID'],
      [{ land_merge_pin_check: '0' }, 'land_merge_pin_check'],
      [{ LAND_: '0' }, 'LAND_'],
      [{ LAND_MERGE_PIN_CHECK: 'a b' }, 'LAND_MERGE_PIN_CHECK'],
      [{ LAND_MERGE_PIN_CHECK: 'x\nY' }, 'LAND_MERGE_PIN_CHECK'],
      [{ LAND_MERGE_PIN_CHECK: 7 }, 'LAND_MERGE_PIN_CHECK'],
      [{ LAND_KEY: 'a'.repeat(300) }, 'LAND_KEY'],
      [{ LAND_OK: '0', PATH: '/usr/bin' }, 'PATH'],
    ];
    for (const [landEnv, key] of cases) {
      const calls = ownerMerge();
      const res = fakeRes();
      await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!', landEnv }), res);
      assert.strictEqual(res.statusCode, 400, `${key}: ${res.body}`);
      assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'land_env_invalid', key });
      assert.deepStrictEqual(calls.receipts, [], 'no receipt was created');
      assert.deepStrictEqual(calls.merges, [], 'no merge child was started');
    }
  });

  test('a landEnv that is not an object of strings is refused too, and nothing else enters the env', async () => {
    for (const landEnv of [['LAND_A'], 'LAND_A=1', 7]) {
      const calls = ownerMerge();
      const res = fakeRes();
      await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!', landEnv }), res);
      assert.strictEqual(res.statusCode, 400, res.body);
      assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'land_env_invalid', key: null });
      assert.deepStrictEqual(calls.merges, []);
    }
    // …and the pure validator is the one the handler used.
    assert.deepStrictEqual(landingApi.landEnvField({ landEnv: { LAND_A: '1' } }), { ok: true, env: { LAND_A: '1' } });
    assert.deepStrictEqual(landingApi.landEnvField({}), { ok: true, env: null });
    assert.deepStrictEqual(landingApi.landEnvField({ landEnv: {} }), { ok: true, env: null });
    assert.deepStrictEqual(landingApi.landEnvField({ landEnv: { NOPE: '1' } }), { ok: false, key: 'NOPE' });
  });
});
