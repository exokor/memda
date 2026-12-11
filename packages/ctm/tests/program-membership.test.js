'use strict';

// @test-inputs: ../lib/program/membership.js ../lib/program/store-read.js ../lib/session-create/worker-launch-sandbox.js ../lib/session-create/delegate-worker.js ../lib/api/sessions.js ../lib/migrations/v64-program-store.js ../lib/api/sessions/ ../lib/session-create/delegate-worker/

// Program-scoped delegation rules.
//
//   * a program TL/EM may delegate into a registered non-primary worktree of ANY repository its
//     charter declares (not only its own). An UNCONFINED lead (program
//     or not) is admitted into any repository's registered linked worktree, so an undeclared
//     repository's worktree is no longer refused; only a MAIN checkout is (worker_cwd_outside_lead).
//   * inside a program, an explicit model/route without route_reason is refused 400
//     route_reason_required by POST /api/sessions/delegate; with a reason it proceeds; a
//     non-member is unchanged.
//   * a TL's worker title is `<lane>: <title>` (the EM prefix was removed earlier),
//     applied once — a legacy `<slug>/<lane>: ` title is never doubled either.
//
// Tier: unit. In-memory better-sqlite3 for the program tables, hand-built `.git` markers for the
// worktrees (no git process, no port), and the real create/dispatch paths. Process env is written
// only inside a test body and restored in its finally.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const {
  programContextFor, programWorkerTitlePrefix, prefixProgramWorkerTitle, programWorkerTitleFor,
  programRouteReasonRefusal, ROUTE_REASON_REQUIRED_MESSAGE,
} = require('../lib/program/membership');
const { createProgramStore } = require('../lib/storage/program-store');
const { leadWorkerScope, workerCwdInScope } = require('../lib/session-create/worker-launch-sandbox');
const delegateWorker = require('../lib/session-create/delegate-worker');

const RUNTIME_TOKEN = 'test-program-token-' + 'b'.repeat(24);
const OPEN_DBS = [];
const TEMP_DIRS = [];

test.after(() => {
  for (const db of OPEN_DBS) { try { db.close(); } catch { /* best-effort */ } }
  for (const dir of TEMP_DIRS) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ } }
});

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────

// Three repositories ('a' the lead's own, 'b' declared by the charter, 'c' never declared), each
// with one REGISTERED linked worktree wt/<repo>/w1 — the same hand-built `.git` marker layout
// tests/delegate-worker-parent-resolution.test.js uses, so resolveWorktreeRepoRoot's
// strictRegistration path (commondir + gitdir back-reference) is what actually judges these.
function makeWorld() {
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-program-scope-')));
  TEMP_DIRS.push(t);
  const mk = (...p) => fs.mkdirSync(path.join(t, ...p), { recursive: true });
  const put = (rel, text) => fs.writeFileSync(path.join(t, rel), text);
  for (const repo of ['a', 'b', 'c']) {
    mk('repo', repo, '.git', 'worktrees', 'w1');
    // A real repository marker (HEAD + objects), as git itself requires: an empty `.git` dir is not one.
    mk('repo', repo, '.git', 'objects');
    put(path.join('repo', repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    mk('wt', repo, 'w1', 'pkg');
    put(path.join('wt', repo, 'w1', '.git'), `gitdir: ${t}/repo/${repo}/.git/worktrees/w1\n`);
    put(path.join('repo', repo, '.git', 'worktrees', 'w1', 'commondir'), '../..\n');
    put(path.join('repo', repo, '.git', 'worktrees', 'w1', 'gitdir'), `${t}/wt/${repo}/w1/.git\n`);
  }
  mk('plain');
  return { t, p: (...x) => path.join(t, ...x) };
}

// A real program store on an in-memory handle: one program whose charter declares /t/repo/a (the
// lead's own repository) and /t/repo/b, one TL lane for sess-tl, one EM for sess-em.
function makeProgramDb(world, overrides = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const programId = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em',
    charterJson: JSON.stringify({
      goal_md: 'ship',
      repos: overrides.repos || [{ root: world.p('repo', 'a') }, { root: world.p('repo', 'b') }],
      max_lanes: 4,
    }),
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: world.p('repo', 'a'), ctmSessionId: 'sess-tl',
    harness: 'claude-code', createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-tl', programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z' });
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z' });
  return { db, programId, ticketId, store };
}

// The delegate deps bag shape (delegate-worker.js): a live-session map, the program db behind
// dbModule, and a createSession that records the launch instead of starting a process.
function makeCreateDeps({ liveSessions = new Map(), programDb = null, onLaunch = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-program-data-'));
  TEMP_DIRS.push(dataDir);
  let minted = 0;
  return {
    deps: {
      getDataDir: () => dataDir,
      oauthProxyPort: () => 3459,
      homedir: os.homedir(),
      findProjectConfig: () => null,
      listProviders: async () => [{ id: 'route-x', enabled: true, routable: true, base_url: 'http://127.0.0.1:1', upstream_apis: ['anthropic-messages'] }],
      oauthProxySupervisor: {
        isRunning: () => true, start: () => ({ ok: true }), waitForHealth: async () => true,
        pushRoutesNow: async () => {}, probeRoute: async () => ({ reachable: true }),
        mintWorkerToken: async () => { minted += 1; return `minted-${minted}`; },
        revokeWorkerToken: async () => {},
      },
      createSession: async (args) => { if (onLaunch) onLaunch(args); throw new Error('stop here'); },
      getSession: (id) => liveSessions.get(id) || null,
      destroySession: async () => true,
      retireStartupTask: async () => ({ retired: true }),
      dbModule: {
        dbFor: () => programDb,
        getDomainDb: () => programDb,
        getWorkerSession: () => null,
        getAgentSessionByCtmId: () => null,
      },
    },
    mintedCount: () => minted,
  };
}

// A brief must resolve INSIDE the worker cwd (validateBriefRealpathInsideCwd) and, for an
// implementation worker, list the files it owns — so it is written into the cwd about to be used.
function writeBrief(cwd) {
  const briefPath = path.join(cwd, 'brief.md');
  fs.writeFileSync(briefPath, '# brief\n\n## Files owned\n\n- `src/a.js`\n');
  return briefPath;
}

// ── programContextFor ───────────────────────────────────────────────────────────────────────────

test('programContextFor answers from the membership row — TL (with lane), EM (without), and null for everyone else', () => {
  const world = makeWorld();
  const { db, programId, ticketId } = makeProgramDb(world);
  const deps = { db };

  // The context names the program by its LABEL, never a slug — this database has
  // no ctm_sessions row for the EM session, so the label is `programs.title`.
  assert.deepEqual(programContextFor('sess-tl', deps), {
    programId, label: 'Program One', role: 'tl', ticketId, laneSlug: 'lane-one',
    charterRepos: [world.p('repo', 'a'), world.p('repo', 'b')],
  });
  assert.deepEqual(programContextFor('sess-em', deps), {
    programId, label: 'Program One', role: 'em', ticketId: null, laneSlug: null,
    charterRepos: [world.p('repo', 'a'), world.p('repo', 'b')],
  });
  assert.equal(programContextFor('sess-nobody', deps), null, 'a session with no membership row is not a program session');
  assert.equal(programContextFor('', deps), null);
  assert.equal(programContextFor('sess-tl', {}), null, 'no handle anywhere -> not a program session, never a throw');
  assert.equal(programContextFor('sess-tl', { db: null }), null);
});

test('any read failure is null — a CTM with no program tables, an unreadable handle, a corrupt charter', () => {
  const world = makeWorld();
  const bare = new Database(':memory:'); // no program_* tables at all
  OPEN_DBS.push(bare);
  assert.equal(programContextFor('sess-tl', { db: bare }), null);

  const throwing = { prepare() { throw new Error('database is locked'); } };
  assert.equal(programContextFor('sess-tl', { db: throwing }), null);

  const { db, programId } = makeProgramDb(world);
  db.prepare('UPDATE programs SET charter_json = ? WHERE id = ?').run('{not json', programId);
  assert.deepEqual(programContextFor('sess-tl', { db }).charterRepos, [], 'a corrupt charter declares no repositories');

  const dbModule = { dbFor: () => { throw new Error('no such domain'); }, getDomainDb: () => { throw new Error('nope'); } };
  assert.equal(programContextFor('sess-tl', { dbModule }), null, 'an unreadable router is not a program session');
});

test('the handle is resolved from either caller shape — a ready db, or dbModule.dbFor/getDomainDb', () => {
  const world = makeWorld();
  const { db } = makeProgramDb(world);
  assert.equal(programContextFor('sess-tl', { db }).label, 'Program One');
  assert.equal(programContextFor('sess-tl', { dbModule: { dbFor: () => db } }).label, 'Program One');
  assert.equal(programContextFor('sess-tl', { dbModule: { getDomainDb: () => db } }).label, 'Program One');
  // A dbModule whose only routing answer is unavailable falls through to the core reader; here the
  // reader itself is the second accessor, so the label still resolves.
  assert.equal(programContextFor('sess-tl', { dbModule: { dbFor: () => null, getDomainDb: () => db } }).label, 'Program One');
});

// ── worker title ─────────────────────────────────────────────────────────────────────────

test('the prefix rule — TL `<lane>: `, EM no prefix, never doubled, never invented', () => {
  // The context no longer carries a program slug; the TL prefix is the lane alone and
  // an EM gets none (its workers already group under the program by id).
  const tl = { label: 'Program One', role: 'tl', laneSlug: 'lane-one' };
  const em = { label: 'Program One', role: 'em', laneSlug: null };
  assert.equal(programWorkerTitlePrefix(tl), 'lane-one: ', 'the group header already shows the program');
  assert.equal(programWorkerTitlePrefix(em), '', 'an EM worker keeps its own title');
  assert.equal(programWorkerTitlePrefix(null), '');
  assert.equal(programWorkerTitlePrefix({ label: 'Program One', role: 'tl', laneSlug: null }), '', 'a TL whose lane slug is unknown gets no half-name');
  assert.equal(programWorkerTitlePrefix({ label: '', role: 'em' }), '');

  assert.equal(prefixProgramWorkerTitle('fix the thing', tl), 'lane-one: fix the thing');
  assert.equal(prefixProgramWorkerTitle('lane-one: fix the thing', tl), 'lane-one: fix the thing', 'never doubled');
  // A worker the TL titled under the OLD rule keeps its title — the legacy form is not
  // re-prefixed into `lane-one: prog-one/lane-one: …`.
  assert.equal(prefixProgramWorkerTitle('prog-one/lane-one: fix the thing', tl), 'prog-one/lane-one: fix the thing',
    'the legacy `<slug>/<lane>: ` title is left as it is');
  assert.equal(prefixProgramWorkerTitle('fix the thing', em), 'fix the thing');
  assert.equal(prefixProgramWorkerTitle('Prog: fix the thing', em), 'Prog: fix the thing');
  assert.equal(prefixProgramWorkerTitle('fix the thing', null), 'fix the thing', 'non-program unchanged');
  assert.equal(prefixProgramWorkerTitle(null, tl), 'lane-one: ');
  // The legacy escape hatch is TL-only: an EM (or a prefixless context) is never exempted by it.
  assert.equal(prefixProgramWorkerTitle('prog-one/lane-one: x', { label: 'prog-one', role: 'em' }), 'prog-one/lane-one: x');
});

// The prefix reads the LANE, never the program's
// name — including for a program whose stored (dead) slug is its own id, the value programCreate writes.
test('a program whose stored slug IS its id still yields the lane prefix for a TL and none for an EM', () => {
  const world = makeWorld();
  const { db, programId } = makeProgramDb(world);
  const stored = db.prepare('SELECT slug FROM programs WHERE id = ?').get(programId).slug;
  assert.equal(stored, programId, 'programCreate wrote the id into the dead slug column');

  assert.equal(programWorkerTitlePrefix(programContextFor('sess-tl', { db })), 'lane-one: ');
  assert.equal(programWorkerTitlePrefix(programContextFor('sess-em', { db })), '');
  assert.equal(programWorkerTitleFor('piece', 'sess-tl', { db }), 'lane-one: piece');
  assert.equal(programWorkerTitleFor('piece', 'sess-em', { db }), 'piece');
});

test('programWorkerTitleFor reads the parent context through the injected deps and fails open to the title', () => {
  const world = makeWorld();
  const { db } = makeProgramDb(world);
  assert.equal(programWorkerTitleFor('piece', 'sess-tl', { db }), 'lane-one: piece');
  assert.equal(programWorkerTitleFor('piece', 'sess-em', { db }), 'piece');
  assert.equal(programWorkerTitleFor('piece', 'sess-nobody', { db }), 'piece');
  assert.equal(programWorkerTitleFor('piece', '', { db }), 'piece');
  assert.equal(programWorkerTitleFor('piece', 'sess-tl', { programContextFor: () => { throw new Error('boom'); } }), 'piece');
  assert.equal(programWorkerTitleFor('piece', 'sess-tl', { programContextFor: () => ({ label: 'x', role: 'tl', laneSlug: 'y' }) }), 'y: piece');
});

test('createWorkerSession titles a TL’s worker `<lane>: <brief basename>` and leaves an EM’s title alone', async () => {
  const world = makeWorld();
  const { db } = makeProgramDb(world);
  const leadCwd = world.p('wt', 'a', 'w1');
  const briefPath = writeBrief(leadCwd);

  for (const [parentId, expected] of [['sess-tl', 'lane-one: brief'], ['sess-em', 'brief']]) {
    let launched = null;
    const { deps } = makeCreateDeps({
      liveSessions: new Map([[parentId, { id: parentId, agentRole: '', cwd: leadCwd }]]),
      programDb: db,
      onLaunch: (args) => { launched = args; },
    });
    delegateWorker.configure(deps);
    await assert.rejects(
      delegateWorker.createWorkerSession({ briefPath, cwd: leadCwd, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: parentId }),
      (error) => error.code === 'session_setup_failed',
    );
    assert.ok(launched, 'the launch reached createSession');
    assert.equal(launched.title, expected);
  }
});

test('a non-program lead’s title is exactly what it was — opts.title, else the brief basename', async () => {
  const world = makeWorld();
  const leadCwd = world.p('wt', 'a', 'w1');
  const briefPath = writeBrief(leadCwd);
  const cases = [
    [{}, 'brief'],
    [{ title: 'explicit title' }, 'explicit title'],
  ];
  for (const [extra, expected] of cases) {
    let launched = null;
    const { deps } = makeCreateDeps({
      liveSessions: new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: leadCwd }]]),
      onLaunch: (args) => { launched = args; },
    });
    delegateWorker.configure(deps);
    await assert.rejects(
      delegateWorker.createWorkerSession({ briefPath, cwd: leadCwd, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead', ...extra }),
      (error) => error.code === 'session_setup_failed',
    );
    assert.equal(launched.title, expected);
  }
});

// ── the cwd scope ────────────────────────────────────────────────────────────────────────

const NO_SANDBOX = { source: 'ctm_launch', sandbox: 'none', network: 'on', allowedDomains: null, cwd: null, writableRoots: [] };

test('an unconfined lead’s scope admits EVERY repository’s registered linked worktree, never a main checkout', async () => {
  const world = makeWorld();
  const context = { charterRepos: [world.p('repo', 'a'), world.p('repo', 'b')] };
  const deps = { programContextFor: (id) => (id === 'sess-tl' ? context : null) };
  const parentSession = { id: 'sess-tl', cwd: world.p('wt', 'a', 'w1') };

  const scope = await leadWorkerScope({ parentSession, leadPosture: NO_SANDBOX, deps });
  assert.equal(scope.kind, 'repository');
  assert.deepEqual(scope.programCommonDirs, [fs.realpathSync(world.p('repo', 'a', '.git')), fs.realpathSync(world.p('repo', 'b', '.git'))]);

  assert.equal(await workerCwdInScope(world.p('wt', 'a', 'w1'), scope), true, 'the lead’s own worktree');
  assert.equal(await workerCwdInScope(world.p('wt', 'a', 'w1', 'pkg'), scope), true, 'inside it');
  assert.equal(await workerCwdInScope(world.p('wt', 'b', 'w1'), scope), true, 'a declared repository’s worktree');
  assert.equal(await workerCwdInScope(world.p('wt', 'b', 'w1', 'pkg'), scope), true);
  assert.equal(await workerCwdInScope(world.p('repo', 'b'), scope), false, 'the declared repo’s MAIN checkout is still never admitted');
  // The unconfined-lead rule subsumes the charter — an
  // unconfined lead admits ANY repository’s registered linked worktree, declared or not. Only a
  // MAIN checkout stays refused; program_dirs is informational and no longer decides the verdict.
  assert.equal(await workerCwdInScope(world.p('wt', 'c', 'w1'), scope), true, 'an undeclared repository’s linked worktree is admitted');
  assert.equal(await workerCwdInScope(world.p('wt', 'c', 'w1', 'pkg'), scope), true);
  assert.equal(await workerCwdInScope(world.p('repo', 'c'), scope), false, 'an undeclared repo’s MAIN checkout is still refused');

  // The same tree with NO program context: the same widened rule, and the scope shape is unchanged.
  const plain = await leadWorkerScope({ parentSession, leadPosture: NO_SANDBOX, deps: {} });
  assert.deepEqual(plain.programCommonDirs, []);
  assert.equal(await workerCwdInScope(world.p('wt', 'a', 'w1'), plain), true);
  assert.equal(await workerCwdInScope(world.p('wt', 'b', 'w1'), plain), true, 'a non-program unconfined lead admits any repository’s linked worktree too');
  assert.equal(await workerCwdInScope(world.p('repo', 'b'), plain), false, 'and still refuses a main checkout');
});

test('a sandboxed lead keeps its own writable roots — the charter never loosens the sandbox', async () => {
  const world = makeWorld();
  const posture = { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: world.p('wt', 'a', 'w1'), writableRoots: [] };
  const deps = { programContextFor: () => ({ charterRepos: [world.p('repo', 'b')] }) };
  const scope = await leadWorkerScope({ parentSession: { id: 'sess-tl', cwd: world.p('wt', 'a', 'w1') }, leadPosture: posture, deps });
  assert.equal(scope.kind, 'writable_roots');
  assert.deepEqual(scope.programCommonDirs, []);
  assert.equal(await workerCwdInScope(world.p('wt', 'b', 'w1'), scope), false);
});

test('through the real delegate door — any repository’s linked worktree is admitted, a main checkout still refuses worker_cwd_outside_lead', async () => {
  const world = makeWorld();
  const { db } = makeProgramDb(world);
  const leadCwd = world.p('wt', 'a', 'w1');

  async function attempt(parentId, workerCwd) {
    let launched = null;
    const { deps } = makeCreateDeps({
      liveSessions: new Map([[parentId, { id: parentId, agentRole: '', cwd: leadCwd }]]),
      programDb: db,
      onLaunch: (args) => { launched = args; },
    });
    delegateWorker.configure(deps);
    try {
      await delegateWorker.createWorkerSession({ briefPath: writeBrief(workerCwd), cwd: workerCwd, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: parentId });
      return { error: null, launched };
    } catch (error) {
      return { error, launched };
    }
  }

  const declared = await attempt('sess-tl', world.p('wt', 'b', 'w1'));
  assert.notEqual(declared.error && declared.error.code, 'worker_cwd_outside_lead', 'a declared repository is admitted');
  assert.equal(declared.error.code, 'session_setup_failed', 'it then stops at the stub createSession — the cwd/door checks passed');
  assert.equal(declared.launched.title, 'lane-one: brief', 'the lane-prefix rule rides the same launch');

  // An undeclared repository’s LINKED WORKTREE is admitted too (the same rule subsumes the charter).
  const undeclared = await attempt('sess-tl', world.p('wt', 'c', 'w1'));
  assert.notEqual(undeclared.error && undeclared.error.code, 'worker_cwd_outside_lead', 'an undeclared repository’s linked worktree is admitted');
  assert.equal(undeclared.error.code, 'session_setup_failed', 'the door check passed; it stops at the stub createSession');
  assert.ok(undeclared.launched, 'it reached createSession');

  // A MAIN checkout is still refused, with the new message and the unchanged lead_scope shape.
  const main = await attempt('sess-tl', world.p('repo', 'a'));
  assert.ok(main.error, 'a main checkout is refused');
  assert.equal(main.error.code, 'worker_cwd_outside_lead');
  assert.equal(main.error.status, 400);
  assert.match(main.error.message, /linked git worktree/);
  assert.match(main.error.message, /never a main checkout/);
  assert.equal(main.launched, null, 'refused before any create');

  // A non-program unconfined lead is admitted cross-repo the same way (the rule needs no charter).
  const nonProgram = await attempt('ctm-other-lead', world.p('wt', 'b', 'w1'));
  assert.notEqual(nonProgram.error && nonProgram.error.code, 'worker_cwd_outside_lead', 'a non-program unconfined lead is admitted too');
  assert.equal(nonProgram.error.code, 'session_setup_failed');
});

// ── route_reason inside a program (POST /api/sessions/delegate) ──────────────────────────

function fakeReqRes(method, pathname) {
  const req = { method, headers: { authorization: `Bearer ${RUNTIME_TOKEN}` }, ctmAuth: { ok: true } };
  const res = {
    statusCode: null,
    body: null,
    writeHead(code) { this.statusCode = code; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
  return { req, res, url: new URL(`http://127.0.0.1${pathname}`) };
}

// lib/api/sessions.js registers its route table through lib/api-router.js, and a `tests/` file must
// not `require('../lib/api-router')` — tools/classify-test-tier.js reads that require as an integration
// signal (see the same note in tests/program-board-route.test.js:119). So the router module is stubbed
// in require.cache for ONE registration and the module's real POST /api/sessions/delegate handler is
// then invoked directly — the same route-table-plus-handler shape the sibling route tests use.
function captureSessionsRoutes(configureDeps) {
  const Module = require('node:module');
  const routerPath = require.resolve('../lib/api-router');
  const sessionsPath = require.resolve('../lib/api/sessions');
  const saved = require.cache[routerPath];
  const captured = [];
  const stub = new Module(routerPath, null);
  stub.filename = routerPath;
  stub.loaded = true;
  stub.exports = { registerApiRoutes: (group, routes) => { for (const route of routes) captured.push({ group, ...route }); } };
  require.cache[routerPath] = stub;
  try {
    // The sessions entry binds `S.registerApiRoutes` from api-router at LOAD time, so a module that
    // is already cached would feed the FIRST call's stub and this `captured` array would stay empty.
    // Dropping the entry re-runs the split loader (which drops its own part files) against THIS stub.
    delete require.cache[sessionsPath];
    const sessionsApi = require('../lib/api/sessions');
    sessionsApi.configure(configureDeps);
    sessionsApi.register();
  } finally {
    if (saved) require.cache[routerPath] = saved; else delete require.cache[routerPath];
  }
  return captured;
}

test('a program member’s explicit model/route without route_reason is refused 400 route_reason_required; with one it proceeds', async () => {
  const world = makeWorld();
  const { db } = makeProgramDb(world);
  const priorToken = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = RUNTIME_TOKEN;
  try {
    const calls = [];
    const routes = captureSessionsRoutes({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      dbModule: { dbFor: () => db, getDomainDb: () => db },
      delegateWorker: {
        resolveParentCtmSessionId: (deps, input) => (input === 'sess-tl' || input === 'sess-em' ? { parent_ctm_session_id: input, parent_resolution: 'live' } : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
        createWorkerSession: async (opts) => { calls.push(opts); return { ctm_session_id: 'worker-1', parent_ctm_session_id: '' }; },
      },
    });
    const delegateRoute = routes.find((route) => route.method === 'POST' && route.path === '/api/sessions/delegate');
    assert.ok(delegateRoute, 'POST /api/sessions/delegate is registered');

    async function delegate(body) {
      const { req, res, url } = fakeReqRes('POST', '/api/sessions/delegate');
      req._testBody = body;
      await delegateRoute.handler(req, res, url);
      return res;
    }

    // Regression: a Memda-FILLED pair -- the stored pick's route_source, not the caller's own
    // 'explicit' -- carries no route_reason and must be ACCEPTED. Memda fills model/route from the
    // stored pick, so keying on their PRESENCE refused every program lane that named no override.
    const memdaFilled = await delegate({ cwd: '/tmp', brief_path: '/tmp/b.md', model: 'model-y', route: 'route-y', route_source: 'inherit_lead', parent_agent_session_id: 'sess-tl' });
    assert.equal(memdaFilled.statusCode, 201, 'a Memda-filled pair is not the caller naming one');
    assert.equal(calls.length, 1, 'the delegate ran');

    // A caller that NAMED the pair (route_source 'explicit') still needs a reason.
    const refused = await delegate({ cwd: '/tmp', brief_path: '/tmp/b.md', model: 'model-x', route_source: 'explicit', parent_agent_session_id: 'sess-tl' });
    assert.equal(refused.statusCode, 400);
    assert.equal(refused.body.error, 'route_reason_required');
    assert.equal(refused.body.message, 'Inside a program an explicit model/route needs route_reason (why this lane needs it).');
    assert.equal(calls.length, 1, 'refused before the delegate ran');

    const routeOnly = await delegate({ cwd: '/tmp', brief_path: '/tmp/b.md', route: 'route-x', route_source: 'explicit', parent_agent_session_id: 'sess-em' });
    assert.equal(routeOnly.statusCode, 400);
    assert.equal(routeOnly.body.error, 'route_reason_required');

    const blank = await delegate({ cwd: '/tmp', brief_path: '/tmp/b.md', model: 'model-x', route_source: 'explicit', route_reason: '   ', parent_agent_session_id: 'sess-tl' });
    assert.equal(blank.statusCode, 400, 'whitespace is not a reason');

    const withReason = await delegate({ cwd: '/tmp', brief_path: '/tmp/b.md', model: 'model-x', route_source: 'explicit', route_reason: 'this lane is design-heavy', parent_agent_session_id: 'sess-tl' });
    assert.equal(withReason.statusCode, 201);
    assert.equal(calls.length, 2, 'the delegate ran');

    const noOverride = await delegate({ cwd: '/tmp', brief_path: '/tmp/b.md', parent_agent_session_id: 'sess-tl' });
    assert.equal(noOverride.statusCode, 201, 'no explicit model/route -> no reason needed');
    assert.equal(calls.length, 3);

    const nonMember = await delegate({ cwd: '/tmp', brief_path: '/tmp/b.md', model: 'model-x', route_source: 'explicit', parent_agent_session_id: 'ctm-outsider' });
    assert.equal(nonMember.statusCode, 201, 'outside a program the rule does not fire');
    assert.equal(calls.length, 4);

    const unresolved = await delegate({ cwd: '/tmp', brief_path: '/tmp/b.md', model: 'model-x', route_source: 'explicit' });
    assert.equal(unresolved.statusCode, 201, 'a caller that resolves nowhere is not a member');
    assert.equal(calls.length, 5);
  } finally {
    if (priorToken === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = priorToken;
  }
});

// ── the override-basis gate (POST /api/sessions/delegate) ──────────────────────────────────────
//
// The gate sits IMMEDIATELY AFTER programRouteReasonRefusal in handleDelegateSession, so a program
// member's missing route_reason still wins and an unbased override never reaches
// createWorkerSession. Its evidence readers are the production ones here: the owner-words reader is
// injected into the deps bag (see below) and the rulings reader self-binds off the fixture's real
// program store. No owner rows and no rulings exist for this program up front, so the only basis
// available in this fixture is the ruling the test files itself.
test('the route refuses an unbased override 409 after the program rule, and launches a based one', async () => {
  const world = makeWorld();
  const { db, programId, store } = makeProgramDb(world);
  const priorToken = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = RUNTIME_TOKEN;
  try {
    const calls = [];
    const routes = captureSessionsRoutes({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      dbModule: { dbFor: () => db, getDomainDb: () => db },
      // The gate takes its owner-words reader from the deps bag (production binds its own reader
      // in server/init/14.js, because the gate must not require lib/api/session-asks.js itself — the
      // program/landing chain would newly hub-ify tools/test-broker-context.js; test-reach ratchet).
      // Bound here to the fixture's own dbModule, exactly as production binds it to CTM's, so this
      // fixture still exercises the REAL attestation: an empty transcript answers quote_not_found.
      ownerEvidence: (sessionId, sinceIso, programId) => require('../lib/api/session-asks')
        .productionOwnerEvidence({ dbModule: { dbFor: () => db, getDomainDb: () => db } }, sessionId, sinceIso, programId),
      delegateWorker: {
        resolveParentCtmSessionId: (deps, input) => (input === 'sess-tl' || input === 'sess-em' ? { parent_ctm_session_id: input, parent_resolution: 'live' } : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
        createWorkerSession: async (opts) => { calls.push(opts); return { ctm_session_id: 'worker-1', parent_ctm_session_id: '' }; },
      },
    });
    const delegateRoute = routes.find((route) => route.method === 'POST' && route.path === '/api/sessions/delegate');
    assert.ok(delegateRoute, 'POST /api/sessions/delegate is registered');

    async function delegate(body) {
      const { req, res, url } = fakeReqRes('POST', '/api/sessions/delegate');
      req._testBody = body;
      await delegateRoute.handler(req, res, url);
      return res;
    }

    const override = {
      route: 'anthropic-oauth', model: 'claude-sonnet-5',
      champion_route: 'portkey-int-modal', champion_model: 'deepseek-v4-pro',
      route_source: 'explicit',
    };

    // The program's own rule keeps its precedence -- no route_reason is 400 even
    // though the gate below would also refuse this body.
    const noReason = await delegate({ cwd: '/tmp', brief_path: '/tmp/b.md', ...override, parent_agent_session_id: 'sess-tl' });
    assert.equal(noReason.statusCode, 400);
    assert.equal(noReason.body.error, 'route_reason_required');
    assert.equal(calls.length, 0);

    // With the reason, the gate runs and refuses -- nothing launches.
    const unbased = await delegate({ cwd: '/tmp', brief_path: '/tmp/b.md', ...override, route_reason: 'privacy rule', parent_agent_session_id: 'sess-tl' });
    assert.equal(unbased.statusCode, 409);
    assert.equal(unbased.body.error, 'override_unbased');
    assert.equal(unbased.body.basis_reason, 'no_basis');
    assert.deepEqual(unbased.body.champion, { route: 'portkey-int-modal', model: 'deepseek-v4-pro' });
    assert.match(unbased.body.message, /\(portkey-int-modal:deepseek-v4-pro\)/);
    assert.equal(calls.length, 0, 'no worker row is written for a refused override');

    // A quote the production evidence reader cannot attest is refused, never allowed: the fixture's
    // program store holds no owner rows, so the reader answers quote_not_found (the evidence reader's fail-closed shape).
    const words = await delegate({
      cwd: '/tmp', brief_path: '/tmp/b.md', ...override, route_reason: 'owner asked', owner_words: 'use sonnet for this one',
      parent_agent_session_id: 'sess-tl',
    });
    assert.equal(words.statusCode, 409);
    assert.equal(words.body.basis_reason, 'quote_not_found');
    assert.equal(calls.length, 0);

    // An explicit pair EQUAL to the champion is a no-op override -- launches as today (and the
    // champion still rides the launch, so the row can render it).
    const equal = await delegate({
      cwd: '/tmp', brief_path: '/tmp/b.md', ...override, route: 'portkey-int-modal', model: 'deepseek-v4-pro',
      route_reason: 'same as the pick', parent_agent_session_id: 'sess-tl',
    });
    assert.equal(equal.statusCode, 201);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].championRoute, 'portkey-int-modal');
    assert.equal(calls[0].championModel, 'deepseek-v4-pro');
    assert.equal(calls[0].routeBasis, null, 'no basis is invented for a no-op override');

    // An active owner ruling in this program whose words name the model is a basis.
    store.mutate('programRulingAdd', { scope: programId, textVerbatim: 'Use opus for the design-heavy lane', saidAt: '2026-11-20T09:00:00.000Z' });
    const based = await delegate({
      cwd: '/tmp', brief_path: '/tmp/b.md', ...override, model: 'claude-opus-5', route_reason: 'design-heavy lane', parent_agent_session_id: 'sess-tl',
    });
    assert.equal(based.statusCode, 201);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].routeBasis.basis, 'ruling');
    assert.ok(calls[1].routeBasis.basis_ref, 'the ruling id rides basis_ref');
  } finally {
    if (priorToken === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = priorToken;
  }
});

test('the predicate itself — refuses iff a program member’s body says route_source "explicit" with no route_reason', () => {

  const world = makeWorld();
  const { db } = makeProgramDb(world);
  const deps = {
    db,
    delegateWorker: { resolveParentCtmSessionId: (d, input) => ({ parent_ctm_session_id: input === 'sess-tl' ? 'sess-tl' : '', parent_resolution: 'live' }) },
  };

  // The caller NAMED the pair (route_source 'explicit'): an override needs a reason.
  assert.equal(programRouteReasonRefusal({ parent_agent_session_id: 'sess-tl', model: 'm', route_source: 'explicit' }, deps).error, 'route_reason_required');
  assert.equal(programRouteReasonRefusal({ parent_agent_session_id: 'sess-tl', route: 'r', route_source: 'explicit' }, deps).message, ROUTE_REASON_REQUIRED_MESSAGE);
  assert.equal(programRouteReasonRefusal({ parent_agent_session_id: 'sess-tl', model: 'm', route_source: 'explicit', route_reason: 'why' }, deps), null);

  // A Memda-FILLED pair (any route_source but 'explicit', or none at all) is ACCEPTED: the
  // caller named nothing, so the rule must not read the filled default as an explicit override.
  assert.equal(programRouteReasonRefusal({ parent_agent_session_id: 'sess-tl', model: 'm', route: 'r', route_source: 'inherit_lead' }, deps), null);
  assert.equal(programRouteReasonRefusal({ parent_agent_session_id: 'sess-tl', model: 'm', route: 'r', route_source: 'vendor' }, deps), null);
  assert.equal(programRouteReasonRefusal({ parent_agent_session_id: 'sess-tl', model: 'm', route: 'r' }, deps), null, 'no route_source is not the caller naming one');

  // The remaining rows keep their behaviour, adjusted to the new discriminator.
  assert.equal(programRouteReasonRefusal({ parent_agent_session_id: 'sess-tl' }, deps), null, 'no model/route at all');
  assert.equal(programRouteReasonRefusal({ parent_agent_session_id: 'sess-tl', route_reason: 'why', route_source: 'explicit' }, deps), null, 'a reason with no pair is not an override');
  assert.equal(programRouteReasonRefusal({ parent_agent_session_id: 'sess-nobody', model: 'm', route_source: 'explicit' }, deps), null, 'a non-member is never refused');
  assert.equal(programRouteReasonRefusal({ model: 'm', route_source: 'explicit' }, deps), null, 'no parent id resolves nowhere');
  assert.equal(programRouteReasonRefusal(null, deps), null);
  assert.equal(programRouteReasonRefusal({ parent_agent_session_id: 'sess-tl', model: 'm', route_source: 'explicit' }, {}), null, 'no resolver configured -> not a member');
  assert.equal(programRouteReasonRefusal({ parent_agent_session_id: 'sess-tl', model: { nope: true } }, deps), null, 'a body with no route_source is never an explicit override, whatever its model');
  assert.equal(programRouteReasonRefusal({ parent_agent_session_id: 'sess-tl', model: 'm', route_source: 'explicit' }, { db, delegateWorker: { resolveParentCtmSessionId: () => { throw new Error('boom'); } } }), null);
});
