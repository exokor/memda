'use strict';
// @test-inputs: ../lib/worker-outcome-facts.js ../lib/session-edit-paths.js ../lib/landing/queue.js ../lib/landing/queue/

// The outcome facts Memda's labeller consumes
// over GET /api/sessions/:id/outcome-facts. Three obligations, all read-only:
//   - an edit to a TOUCHED path after terminal_at counts as overlap (`redone`); an edit to
//          another path counts after-terminal only; an edit BEFORE terminal_at counts in neither;
//   - a landing job submitted by the worker's lead after terminal_at (within 48 h) is the
//          landing fact; nothing matching yields null;
//   an unterminated worker, or one that never recorded a touch set, reports nulls rather than 0.
//
// A real (isolated temp) sqlite handle for the worker row + the edit store, and a real landing
// jobs dir on disk (the module reads jobs through lib/landing/queue.js, which is a file reader).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const Database = require('better-sqlite3');

const { computeWorkerOutcomeFacts, FACTS_VERSION, LEAD_EDIT_WINDOW_MS, LANDING_WINDOW_MS } = require('../lib/worker-outcome-facts');
const { createSessionEditPathsStore } = require('../lib/storage/session-edit-paths-store');
const recordEditPath = (db, input) => createSessionEditPathsStore({ getCoreDb: () => db }).record(input);
const { ensureSessionEditPathsSchema } = require('../lib/migrations/v62-session-edit-paths');

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

// One isolated fixture per test: a core-shaped sqlite file (worker_sessions + the lead's edit
// store) and a landing root whose jobs/ dir the module reads. Removed in the `finally`.
// `gitRepo: true` additionally creates a REAL git repo at <dir>/repo and puts the jobs under its
// .git/landing/jobs — the directory the module resolves by default from the worker's launch cwd
// (lib/landing/git.js commonDir).
function buildFixture(dir, { worker = null, jobs = [], gitRepo = false } = {}) {
  let repo = null;
  let jobsDir = path.join(dir, 'landing', 'jobs');
  if (gitRepo) {
    repo = path.join(dir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const init = spawnSync('git', ['init', '-q', repo], { encoding: 'utf8', env: sanitizedGitEnv() });
    assert.equal(init.status, 0, `git init failed: ${init.stderr}`);
    jobsDir = path.join(repo, '.git', 'landing', 'jobs');
  }
  fs.mkdirSync(jobsDir, { recursive: true });
  for (const job of jobs) fs.writeFileSync(path.join(jobsDir, `${job.id}.json`), JSON.stringify(job));
  const db = new Database(path.join(dir, 'core.db'));
  db.exec(`CREATE TABLE worker_sessions (
    ctm_session_id TEXT PRIMARY KEY,
    parent_ctm_session_id TEXT NOT NULL DEFAULT '',
    terminal_at TEXT NOT NULL DEFAULT '',
    terminal_status TEXT NOT NULL DEFAULT '',
    generation INTEGER NOT NULL DEFAULT 1,
    launch_json TEXT NOT NULL DEFAULT '',
    runtime_json TEXT NOT NULL DEFAULT ''
  )`);
  ensureSessionEditPathsSchema({ getDb: () => db });
  if (worker) {
    db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, terminal_at, terminal_status, generation, launch_json, runtime_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(worker.ctm_session_id, worker.parent_ctm_session_id || '', worker.terminal_at || '',
        worker.terminal_status || '', Number.isInteger(worker.generation) ? worker.generation : 1,
        JSON.stringify(worker.launch || {}), JSON.stringify(worker.runtime || {}));
  }
  return { db, dir, jobsDir, repo };
}

function dropFixture(built, dir) {
  try { if (built && built.db) built.db.close(); } catch { /* expected: a fixture handle is closed exactly once */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

function withFixture(fn, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-outcome-facts-'));
  let built = null;
  try {
    built = buildFixture(dir, options);
    return fn(built);
  } finally {
    dropFixture(built, dir);
  }
}

// The same fixture, for a test body that awaits (the route test dispatches through
// lib/api-router.js, whose dispatch is async).
async function withFixtureAsync(fn, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-outcome-facts-'));
  let built = null;
  try {
    built = buildFixture(dir, options);
    return await fn(built);
  } finally {
    dropFixture(built, dir);
  }
}

const TERMINAL_MS = Date.UTC(2026, 0, 1, 12, 0, 0);
const TERMINAL_ISO = new Date(TERMINAL_MS).toISOString();
const TOUCHED = ['lib/a.js', 'lib/b.js'];

function factsFor(db, jobsDir, extra = {}) {
  return computeWorkerOutcomeFacts({
    db, landingDir: jobsDir, ctmSessionId: 'w-1', now: () => TERMINAL_MS + 60 * 60 * 1000, ...extra,
  });
}

function record(db, { ts, filePath, lead = 'lead-1' }) {
  recordEditPath(db, { ctmSessionId: lead, promptId: 'prompt-1', ts, filePath, cwd: '/repo' });
}

test("an edit to a touched path after terminal is an overlap; another path is after-terminal only; a pre-terminal edit is neither", () => {
  withFixture(({ db, jobsDir }) => {
    record(db, { ts: TERMINAL_MS + 1000, filePath: '/repo/lib/a.js' });   // touched -> overlap
    record(db, { ts: TERMINAL_MS + 2000, filePath: '/repo/lib/z.js' });   // untouched, after -> counted, no overlap
    record(db, { ts: TERMINAL_MS - 5000, filePath: '/repo/lib/b.js' });   // before terminal -> neither
    const facts = factsFor(db, jobsDir);
    assert.equal(facts.ok, true);
    assert.equal(facts.worker_id, 'w-1');
    assert.equal(facts.facts_version, FACTS_VERSION);
    assert.equal(facts.terminal_at, TERMINAL_ISO);
    assert.equal(facts.lead_edits_after_terminal_n, 2);
    assert.equal(facts.lead_edits_overlap_n, 1);
    assert.equal(facts.touched_paths_n, 2);
    assert.equal(facts.touched_paths_sha, sha256(TOUCHED.join('\n')));
    assert.equal(facts.landing, null);
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, runtime: { touched_paths: TOUCHED } } });
});

test("an edit to another path after terminal gives overlap 0 and after_terminal 1", () => {
  withFixture(({ db, jobsDir }) => {
    record(db, { ts: TERMINAL_MS + 1000, filePath: '/repo/lib/z.js' });
    const facts = factsFor(db, jobsDir);
    assert.equal(facts.lead_edits_after_terminal_n, 1);
    assert.equal(facts.lead_edits_overlap_n, 0);
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, runtime: { touched_paths: TOUCHED } } });
});

test("a pre-terminal edit alone counts in neither", () => {
  withFixture(({ db, jobsDir }) => {
    record(db, { ts: TERMINAL_MS - 5000, filePath: '/repo/lib/a.js' });
    const facts = factsFor(db, jobsDir);
    assert.equal(facts.lead_edits_after_terminal_n, 0);
    assert.equal(facts.lead_edits_overlap_n, 0);
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, runtime: { touched_paths: TOUCHED } } });
});

test('edits outside the 7-day lead window, and another lead\'s edits, are never counted', () => {
  withFixture(({ db, jobsDir }) => {
    record(db, { ts: TERMINAL_MS + 1000, filePath: '/repo/lib/a.js' });
    record(db, { ts: TERMINAL_MS + LEAD_EDIT_WINDOW_MS + 1000, filePath: '/repo/lib/a.js' }); // past the window
    record(db, { ts: TERMINAL_MS + 1000, filePath: '/repo/lib/a.js', lead: 'other-lead' });
    const facts = factsFor(db, jobsDir, { now: () => TERMINAL_MS + LEAD_EDIT_WINDOW_MS * 2 });
    assert.equal(facts.lead_edits_after_terminal_n, 1);
    assert.equal(facts.lead_edits_overlap_n, 1);
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, runtime: { touched_paths: TOUCHED } } });
});

test('a worker that never recorded a touch set reports a null touch set (and a null overlap), not a zero', () => {
  withFixture(({ db, jobsDir }) => {
    record(db, { ts: TERMINAL_MS + 1000, filePath: '/repo/lib/a.js' });
    const facts = factsFor(db, jobsDir);
    assert.equal(facts.touched_paths_n, null);
    assert.equal(facts.touched_paths_sha, null);
    assert.equal(facts.lead_edits_overlap_n, null, 'no touch set means overlap is unmeasurable, not 0');
    assert.equal(facts.lead_edits_after_terminal_n, 1, 'the after-terminal count is still measurable');
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, runtime: {} } });
});

test('a worker with no terminal_at yet reports every count null', () => {
  withFixture(({ db, jobsDir }) => {
    record(db, { ts: TERMINAL_MS + 1000, filePath: '/repo/lib/a.js' });
    const facts = factsFor(db, jobsDir);
    assert.equal(facts.ok, true);
    assert.equal(facts.terminal_at, null);
    assert.equal(facts.touched_paths_n, null);
    assert.equal(facts.lead_edits_after_terminal_n, null);
    assert.equal(facts.lead_edits_overlap_n, null);
    assert.equal(facts.landing, null);
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', runtime: { touched_paths: TOUCHED } } });
});

test('an unknown worker (or no db) is worker_unknown, never a throw', () => {
  withFixture(({ db, jobsDir }) => {
    assert.deepEqual(computeWorkerOutcomeFacts({ db, landingDir: jobsDir, ctmSessionId: 'nobody' }), { ok: false, error: 'worker_unknown' });
    assert.deepEqual(computeWorkerOutcomeFacts({ db, landingDir: jobsDir }), { ok: false, error: 'worker_unknown' });
    assert.deepEqual(computeWorkerOutcomeFacts({ landingDir: jobsDir, ctmSessionId: 'w-1' }), { ok: false, error: 'worker_unknown' });
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, runtime: { touched_paths: TOUCHED } } });
});

// memda's delegate close is observation-triggered, so the daily
// refresh closes a still-OPEN row from CTM's own record. It needs BOTH the terminal status (the
// label rule's own vocabulary) and the resume depth (`reworked` vs `accepted`), and neither may be
// invented: an empty status stays null and the row stays open.
test('the reconcile fields ride the same body: terminal_status and the generation depth', () => {
  withFixture(({ db, jobsDir }) => {
    const facts = factsFor(db, jobsDir);
    assert.equal(facts.terminal_status, 'report_ready');
    assert.equal(facts.generation, 1);
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, terminal_status: 'report_ready', runtime: {} } });

  withFixture(({ db, jobsDir }) => {
    const resumed = factsFor(db, jobsDir);
    assert.equal(resumed.terminal_status, 'exited');
    assert.equal(resumed.generation, 3, 'the resume depth is the only source of `reworked`');
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, terminal_status: 'exited', generation: 3, runtime: {} } });

  withFixture(({ db, jobsDir }) => {
    const running = factsFor(db, jobsDir);
    assert.equal(running.terminal_status, null, 'an empty status is null, never a fabricated terminal');
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', runtime: {} } });
});

// --- the landing fact --------------------------------------------------------------

function makeJob({ id, session = 'lead-1', queuedMs, landedMs = null, state = 'landed', verdict = 'landed', tip = 'abc123' }) {
  const timestamps = { queued: new Date(queuedMs).toISOString() };
  if (landedMs != null) timestamps.landed = new Date(landedMs).toISOString();
  return { contract: 1, id, state, verdict, tip, submittedBy: { session }, timestamps };
}

test("a landing job the lead submitted after terminal yields landing.state = 'landed'", () => {
  const job = makeJob({ id: 'j1', queuedMs: TERMINAL_MS + 60_000, landedMs: TERMINAL_MS + 120_000 });
  withFixture(({ db, jobsDir }) => {
    const facts = factsFor(db, jobsDir);
    assert.deepEqual(facts.landing, {
      job_id: 'j1', state: 'landed', verdict: 'landed', tip: 'abc123',
      landed_at: new Date(TERMINAL_MS + 120_000).toISOString(),
    });
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, runtime: { touched_paths: TOUCHED } }, jobs: [job] });
});

test("no submitted-after-terminal job for this lead yields landing = null", () => {
  const before = makeJob({ id: 'j-before', queuedMs: TERMINAL_MS - 600_000, landedMs: TERMINAL_MS - 300_000 });
  const otherLead = makeJob({ id: 'j-other', session: 'lead-2', queuedMs: TERMINAL_MS + 60_000 });
  const tooLate = makeJob({ id: 'j-late', queuedMs: TERMINAL_MS + LANDING_WINDOW_MS + 60_000 });
  withFixture(({ db, jobsDir }) => {
    assert.equal(factsFor(db, jobsDir).landing, null);
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, runtime: { touched_paths: TOUCHED } }, jobs: [before, otherLead, tooLate] });
});

test("the NEWEST matching job wins, and a still-queued job reports its own state", () => {
  const older = makeJob({ id: 'j-older', queuedMs: TERMINAL_MS + 60_000, landedMs: TERMINAL_MS + 90_000, tip: 'old' });
  const newer = makeJob({ id: 'j-newer', queuedMs: TERMINAL_MS + 600_000, state: 'queued', verdict: null, tip: 'new' });
  withFixture(({ db, jobsDir }) => {
    const landing = factsFor(db, jobsDir).landing;
    assert.equal(landing.job_id, 'j-newer');
    assert.equal(landing.state, 'queued');
    assert.equal(landing.tip, 'new');
    assert.equal(landing.landed_at, null, 'a queued job has no landed timestamp');
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, runtime: { touched_paths: TOUCHED } }, jobs: [older, newer] });
});

test('a missing / malformed landing queue is no landing fact, never a throw', () => {
  withFixture(({ db, dir }) => {
    assert.equal(factsFor(db, path.join(dir, 'nope', 'jobs')).landing, null);
    assert.equal(factsFor(db, null, { landingDir: null }).landing, null, 'no landingDir and no launch cwd -> no landing fact');
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, launch: {}, runtime: { touched_paths: TOUCHED } } });
});

test('a lead-less worker (no parent_ctm_session_id) never gains a landing fact', () => {
  const job = makeJob({ id: 'j1', session: '', queuedMs: TERMINAL_MS + 60_000 });
  withFixture(({ db, jobsDir }) => {
    const facts = factsFor(db, jobsDir);
    assert.equal(facts.landing, null);
    // No lead id, so there is no key to search the edit store with: zero lead edits, exactly the
    // shape a worker whose lead made no edit produces (the brief's only null rule is per-count
    // "no terminal_at yet" and "touched_paths absent").
    assert.equal(facts.lead_edits_after_terminal_n, 0);
    assert.equal(facts.lead_edits_overlap_n, 0);
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: '', terminal_at: TERMINAL_ISO, runtime: { touched_paths: TOUCHED } }, jobs: [job] });
});

test('an empty touch set is a real answer (n = 0, sha = \'\'), an absent one is null', () => {
  withFixture(({ db, jobsDir }) => {
    const facts = factsFor(db, jobsDir);
    assert.equal(facts.touched_paths_n, 0);
    assert.equal(facts.touched_paths_sha, '');
    assert.equal(facts.lead_edits_overlap_n, 0);
  }, { worker: { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-1', terminal_at: TERMINAL_ISO, runtime: { touched_paths: [] } } });
});

// --- the route (lib/api/outcome-facts.js through lib/api-router.js) -------------------------

test('the route serves exactly these facts: 401 without the runtime bearer, 404 unknown, 200 otherwise', async () => {
  const job = makeJob({ id: 'j1', queuedMs: TERMINAL_MS + 60_000, landedMs: TERMINAL_MS + 120_000 });
  // The worker row is inserted here (not by the fixture) because its launch cwd must be the
  // fixture's REAL repo: the route passes no landingDir, so the module resolves
  // <git-common-dir>/landing/jobs from that cwd — the production path.
  await withFixtureAsync(async ({ db, repo }) => {
    db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, terminal_at, launch_json, runtime_json) VALUES (?, ?, ?, ?, ?)')
      .run('w-1', 'lead-1', TERMINAL_ISO, JSON.stringify({ cwd: repo }), JSON.stringify({ touched_paths: TOUCHED }));
    record(db, { ts: TERMINAL_MS + 1000, filePath: '/repo/lib/a.js' });
    const { configure } = require('../lib/api/outcome-facts');
    const { dispatchApi, listRegisteredRoutes } = require('../lib/api-router');

    const responses = [];
    const res = {
      writeHead(status) { this._status = status; },
      end(body) { responses.push([this._status, JSON.parse(body)]); },
    };
    configure({ dbModule: { dbFor: () => db }, sendJsonResponse: (target, status, body) => { target.writeHead(status); target.end(JSON.stringify(body)); return true; } });
    require('../lib/api/outcome-facts').register();

    const routes = listRegisteredRoutes().filter((route) => route.group === 'outcome-facts');
    assert.deepEqual(routes, [
      { group: 'outcome-facts', method: 'GET', kind: 'regex', spec: '^\\/api\\/sessions\\/([^/]+)\\/outcome-facts$' },
      // The worker-addressed alias Memda's client (memory/ctm-context-client.js fetchWorkerOutcomeFacts) calls.
      { group: 'outcome-facts', method: 'GET', kind: 'regex', spec: '^\\/api\\/workers\\/([^/]+)\\/outcome-facts$' },
    ]);

    // The token is set and restored inside the test, never at module top level.
    const saved = process.env.CTM_TOKEN;
    process.env.CTM_TOKEN = 'wp2a-route-token';
    try {
      const call = async (sessionId, auth) => {
        const before = responses.length;
        const handled = await dispatchApi({ method: 'GET', headers: auth ? { authorization: `Bearer ${auth}` } : {} }, res, { pathname: `/api/sessions/${sessionId}/outcome-facts` });
        return { handled, response: responses[before] };
      };

      const noBearer = await call('w-1', null);
      assert.equal(noBearer.handled, true);
      assert.equal(noBearer.response[0], 401);
      assert.equal(noBearer.response[1].error, 'caller_unauthenticated');

      const wrongBearer = await call('w-1', 'not-the-token');
      assert.equal(wrongBearer.response[0], 401);

      const unknown = await call('nobody', 'wp2a-route-token');
      assert.equal(unknown.handled, true);
      assert.deepEqual(unknown.response, [404, { ok: false, error: 'worker_unknown' }]);

      const ok = await call('w-1', 'wp2a-route-token');
      assert.equal(ok.handled, true);
      assert.equal(ok.response[0], 200);
      assert.deepEqual(ok.response[1], computeWorkerOutcomeFacts({ db, ctmSessionId: 'w-1' }),
        'the route body IS computeWorkerOutcomeFacts\' return value, with no landingDir of its own');
      assert.equal(ok.response[1].touched_paths_n, 2);
      assert.equal(ok.response[1].lead_edits_after_terminal_n, 1);
      assert.equal(ok.response[1].lead_edits_overlap_n, 1);
      assert.equal(ok.response[1].landing.job_id, 'j1', 'the default <git-common-dir>/landing/jobs resolution found the job');
      assert.equal(ok.response[1].landing.state, 'landed');

      // The /api/workers/:id alias answers the same body (what Memda's refresh actually asks for).
      const beforeAlias = responses.length;
      const aliasHandled = await dispatchApi({ method: 'GET', headers: { authorization: 'Bearer wp2a-route-token' } }, res, { pathname: '/api/workers/w-1/outcome-facts' });
      assert.equal(aliasHandled, true);
      assert.deepEqual(responses[beforeAlias], ok.response, 'the alias path serves the identical facts body');

      // The regex is anchored: a near-miss path is not this route.
      const nearMiss = await dispatchApi({ method: 'GET', headers: { authorization: 'Bearer wp2a-route-token' } }, res, { pathname: '/api/sessions/w-1/outcome-fact' });
      assert.equal(nearMiss, false);
    } finally {
      if (saved === undefined) delete process.env.CTM_TOKEN;
      else process.env.CTM_TOKEN = saved;
    }
  }, { jobs: [job], gitRepo: true });
});

test('register() is safe to call unconfigured (tools/generate-route-golden.js does exactly that)', () => {
  // A fresh module registry, so this never re-registers the group in the router the test above used.
  const modulePath = require.resolve('../lib/api/outcome-facts');
  delete require.cache[modulePath];
  const fresh = require('../lib/api/outcome-facts');
  assert.doesNotThrow(() => fresh.register());
  assert.equal(typeof fresh.configure, 'function');
});
