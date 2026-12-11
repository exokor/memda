'use strict';
// Acceptance: the
// `POST /api/landing/owner-merge` handler with EVERY dependency injected — no database, no git, no
// child process, and never the primary CTM ports (3456/3457). The submit tests' pattern
// (tests-integration/landing-ctm-api.test.js) is followed: `configure()` with counted fakes, then
// the handler is called in-process exactly as the router calls it.
//
// Adds the one
// group that does NOT inject the facts reader: the production `readOwnerMergeFacts` against a scratch
// repository, so "the worktree's own checkout" is proved end to end (branch → the checked-out name;
// detached HEAD → 409 `detached_head`). The scratch repo comes from tests/helpers/landing-world.js, so
// this file still spawns nothing itself and stays in the unit tier.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const landingApi = require('../lib/api/landing');
const { EM_LANE_WORK_NOTICE, EM_LANE_WORK_HANDOVER_SENTENCE, _resetForTests: resetEmLaneWork } = require('../lib/program/em-lane-work');
const { requestOwnerMerge, cmdOwnerMergeFrontDoor } = require('../lib/landing/owner-merge-client');
const { BINDING_CODES, parseWorktreePorcelain, resolveOwnerMergeWorktree } = require('../lib/landing/owner-merge-worktree');
const { createWorldRegistry } = require('./helpers/landing-world');

const OWNER_ROW = {
  text: 'just merge! proceed with it',
  provenance: 'human',
  at: '2026-11-10T10:00:00.000Z',
  row_ref: 'row-3',
};

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true }); /* expected: best-effort fixture cleanup */
    } catch (error) {
      // REPORT: a fixture directory we could not remove is noise, never a test failure.
      console.warn(`[owner-merge-route-test] temp cleanup failed for ${dir}: ${error.message}`);
    }
  }
});

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function fakeRes() {
  const res = { statusCode: null, body: '' };
  res.writeHead = (status) => { res.statusCode = status; };
  res.end = (body) => { res.body = body; };
  return res;
}

const bodyOf = (res) => JSON.parse(res.body);

// One harness for every route case: counted fakes for all five collaborators.
function configure(overrides = {}) {
  const calls = { receipts: [], merges: [] };
  const deps = {
    sendJsonResponse: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody === undefined ? '{}' : req.rawBody),
    sessionById: (id) => (id === 'sa' ? { id: 'sa', worktree_path: '/wt-a' } : (id === 'bare' ? { id: 'bare' } : null)),
    worktreePathForSession: (session) => session.worktree_path || session.cwd || null,
    // The facts reader also answers the VERIFIED execution checkout; with no `branch`
    // named it is the session's own worktree, which is what the CLI child is spawned in.
    readOwnerMergeFacts: () => ({ common: '/repo/.git', branch: 'feat-a', tip: 'a'.repeat(40), target: 'main', dirty: false, executionCwd: '/wt-a' }),
    ownerEvidence: async () => ({ transcriptRows: [OWNER_ROW], programmaticSubmissions: [] }),
    createReceipt: async (args) => {
      calls.receipts.push(args);
      return { id: 'om-1', path: '/repo/.git/landing/owner-merges/om-1.json', receipt: { id: 'om-1' } };
    },
    spawnLandMerge: async (args) => {
      calls.merges.push(args);
      return { ok: true, exitCode: 0, payload: { ok: true, merged: true, id: 'om-1' } };
    },
    ...overrides,
  };
  landingApi.configure(deps);
  return calls;
}

const post = (rawBody) => ({ rawBody: JSON.stringify(rawBody) });

// lib/api/landing.js registers its route table through lib/api-router.js, and a `tests/` file must
// not `require('../lib/api-router')` — tools/classify-test-tier.js reads that require as an
// integration signal (the same note as tests/program-membership.test.js:374). So the router module is
// stubbed in require.cache for ONE registration and the group's real route table is captured: the
// strongest available check, with the file staying in the unit tier. `lib/api/landing.js` is
// re-required against the stub (its `registerApiRoutes` binding is destructured at load time), and
// both cache entries are restored so no test after this one sees the stub or the second instance.
function captureLandingRoutes() {
  const Module = require('node:module');
  const routerPath = require.resolve('../lib/api-router');
  const landingPath = require.resolve('../lib/api/landing');
  const savedRouter = require.cache[routerPath];
  const savedLanding = require.cache[landingPath];
  const captured = [];
  const stub = new Module(routerPath, null);
  stub.filename = routerPath;
  stub.loaded = true;
  stub.exports = { registerApiRoutes: (group, routes) => { for (const route of routes) captured.push({ group, ...route }); } };
  require.cache[routerPath] = stub;
  delete require.cache[landingPath];
  try {
    require('../lib/api/landing').register();
  } finally {
    if (savedRouter) require.cache[routerPath] = savedRouter; else delete require.cache[routerPath];
    if (savedLanding) require.cache[landingPath] = savedLanding; else delete require.cache[landingPath];
  }
  return captured;
}

describe('/api/landing/owner-merge', () => {
  test('an attested quote writes the receipt and spawns `merge --receipt <id>`', async () => {
    const calls = configure();
    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res);

    assert.strictEqual(res.statusCode, 200, res.body);
    assert.deepStrictEqual(bodyOf(res), { ok: true, merged: true, id: 'om-1' });
    // The receipt carries the attested order, the resolved repro facts, and the stable row ref.
    assert.deepStrictEqual(calls.receipts, [{
      common: '/repo/.git',
      session: 'sa',
      quote: 'just merge!',
      rowRef: 'row-3',
      saidAt: '2026-11-10T10:00:00.000Z',
      branch: 'feat-a',
      tip: 'a'.repeat(40),
      target: 'main',
      dirty: false,
      now: calls.receipts[0].now,
    }]);
    assert.ok(calls.receipts[0].now instanceof Date, 'the receipt gets a clock');
    // ... and the CLI child was asked to act on THAT receipt, in the session's worktree.
    assert.deepStrictEqual(calls.merges, [{ cwd: '/wt-a', receiptId: 'om-1', sessionId: 'sa' }]);
  });

  test('a quote found only in a programmatic submission is 403 with NO receipt and no spawn', async () => {
    const calls = configure({
      ownerEvidence: async () => ({
        transcriptRows: [OWNER_ROW],
        programmaticSubmissions: [{ text: 'just merge! proceed with it' }],
      }),
    });
    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res);
    assert.strictEqual(res.statusCode, 403, res.body);
    assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'programmatic_match' });
    assert.deepStrictEqual(calls.receipts, [], 'a refusal writes no receipt');
    assert.deepStrictEqual(calls.merges, [], 'a refusal spawns nothing');
  });

  test('CTM_OWNER_DIRECTED_MERGE=0 answers 404 and never reads evidence', async () => {
    let evidenceCalls = 0;
    configure({ ownerEvidence: async () => { evidenceCalls += 1; return { transcriptRows: [OWNER_ROW], programmaticSubmissions: [] }; } });
    const previous = process.env.CTM_OWNER_DIRECTED_MERGE;
    process.env.CTM_OWNER_DIRECTED_MERGE = '0';
    try {
      const res = fakeRes();
      await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res);
      assert.strictEqual(res.statusCode, 404, res.body);
      assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'owner_merge_disabled' });
      assert.strictEqual(evidenceCalls, 0);
    } finally {
      if (previous === undefined) delete process.env.CTM_OWNER_DIRECTED_MERGE;
      else process.env.CTM_OWNER_DIRECTED_MERGE = previous;
    }
  });

  test('an evidence reader that throws is 503 evidence_unavailable, nothing spawned', async () => {
    const calls = configure({
      ownerEvidence: async () => { throw Object.assign(new Error('ledger unreadable'), { code: 'evidence_unavailable' }); },
    });
    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res);
    assert.strictEqual(res.statusCode, 503, res.body);
    // The reader is ASYNC (it runs through the read pool) and a rejection is
    // still the fail-closed answer — never an allow. The body now NAMES the fault as `cause`, so a
    // 503 is diagnosable from the response instead of hiding which read failed.
    assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'evidence_unavailable', cause: 'evidence_unavailable' });
    assert.deepStrictEqual(calls.receipts, []);
    assert.deepStrictEqual(calls.merges, []);
  });

  test('a reader that rejects without a code answers cause "unknown" — the field is never absent', async () => {
    const calls = configure({ ownerEvidence: async () => { throw new Error('pool down'); } });
    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res);
    assert.strictEqual(res.statusCode, 503, res.body);
    assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'evidence_unavailable', cause: 'unknown' });
    assert.deepStrictEqual(calls.receipts, []);
    assert.deepStrictEqual(calls.merges, []);
  });

  test('the caller session and its worktree are required before anything else happens', async () => {
    const calls = configure();
    const noSession = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ quote: 'just merge!' }), noSession);
    assert.strictEqual(noSession.statusCode, 400);
    assert.deepStrictEqual(bodyOf(noSession), { ok: false, error: 'session_required' });

    const unknown = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'nope', quote: 'just merge!' }), unknown);
    assert.strictEqual(unknown.statusCode, 404);
    assert.deepStrictEqual(bodyOf(unknown), { ok: false, error: 'session_unknown' });

    const bare = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'bare', quote: 'just merge!' }), bare);
    assert.strictEqual(bare.statusCode, 409);
    assert.deepStrictEqual(bodyOf(bare), { ok: false, error: 'session_has_no_worktree' });

    const noQuote = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa' }), noQuote);
    assert.strictEqual(noQuote.statusCode, 400);
    assert.deepStrictEqual(bodyOf(noQuote), { ok: false, error: 'quote_required' });

    const badBranch = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!', branch: 'bad name' }), badBranch);
    assert.strictEqual(badBranch.statusCode, 400);
    assert.deepStrictEqual(bodyOf(badBranch), { ok: false, error: 'branch_invalid' });

    const tooLong = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: `merge ${'x'.repeat(2100)}` }), tooLong);
    assert.strictEqual(tooLong.statusCode, 400);
    assert.deepStrictEqual(bodyOf(tooLong), { ok: false, error: 'quote_too_long' });

    assert.deepStrictEqual(calls.receipts, [], 'no refusal reaches the receipt writer');
    assert.deepStrictEqual(calls.merges, [], 'no refusal reaches the CLI');
  });

  test('--branch naming another branch demands the quote name it (branch_not_named, no receipt)', async () => {
    const calls = configure();
    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!', branch: 'other' }), res);
    assert.strictEqual(res.statusCode, 403, res.body);
    assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'branch_not_named' });
    assert.deepStrictEqual(calls.receipts, []);

    // The same request with a quote naming the branch goes through, and the named branch is what the
    // receipt records (the worktree fact reader is asked for it).
    const ok = fakeRes();
    const named = configure({
      readOwnerMergeFacts: ({ branch }) => ({ common: '/repo/.git', branch, tip: 'b'.repeat(40), target: 'main', dirty: true, executionCwd: '/wt-b' }),
      ownerEvidence: async () => ({
        transcriptRows: [{ text: 'please merge fix/login now', provenance: 'human', at: '2026-11-10T10:00:00.000Z', row_ref: 'r4' }],
        programmaticSubmissions: [],
      }),
    });
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'merge fix/login', branch: 'fix/login' }), ok);
    assert.strictEqual(ok.statusCode, 200, ok.body);
    assert.strictEqual(named.receipts[0].branch, 'fix/login');
    assert.strictEqual(named.receipts[0].dirty, true);
    // The CLI is spawned in the checkout the facts reader VERIFIED for that branch —
    // never in the session worktree, and never in a cwd the HTTP body named.
    assert.deepStrictEqual(named.merges, [{ cwd: '/wt-b', receiptId: 'om-1', sessionId: 'sa' }]);
  });

  test('the CLI exit codes map onto 0 -> 200, 1 -> 409, 3 -> 409 conflict+files, else 502', async () => {
    let merges = 0;
    configure({
      spawnLandMerge: async () => {
        merges += 1;
        return { ok: false, exitCode: 1, error: { code: 'receipt_invalid', message: 'stale' } };
      },
    });
    const refusedRes = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), refusedRes);
    assert.strictEqual(refusedRes.statusCode, 409);
    assert.deepStrictEqual(bodyOf(refusedRes), { ok: false, error: { code: 'receipt_invalid', message: 'stale' } });
    assert.strictEqual(merges, 1, 'the CLI was reached');

    configure({
      spawnLandMerge: async () => ({ ok: false, exitCode: 3, error: { code: 'conflict', message: 'conflicts', files: ['a.txt', 'b/c.txt'] } }),
    });
    const conflict = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), conflict);
    assert.strictEqual(conflict.statusCode, 409);
    assert.deepStrictEqual(bodyOf(conflict), { ok: false, error: 'conflict', files: ['a.txt', 'b/c.txt'] });

    configure({ spawnLandMerge: async () => ({ ok: false, exitCode: null, error: { code: 'cli_timeout', message: 'took too long' } }) });
    const failed = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), failed);
    assert.strictEqual(failed.statusCode, 502);
    assert.deepStrictEqual(bodyOf(failed), { ok: false, error: { code: 'cli_timeout', message: 'took too long' } });
  });

  test('a repository that cannot answer git facts is 502, never a merge', async () => {
    const calls = configure({ readOwnerMergeFacts: () => { throw Object.assign(new Error('not a git repository'), { code: 'not_a_repo' }); } });
    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res);
    assert.strictEqual(res.statusCode, 502, res.body);
    assert.match(bodyOf(res).error, /repo_facts_failed/);
    assert.deepStrictEqual(calls.receipts, []);
    assert.deepStrictEqual(calls.merges, []);
  });

  // The reader is now async, so its failure arrives as a REJECTION, not a synchronous
  // throw. The route must await it inside the same try (a rejection that escaped the handler would be
  // an unhandled rejection and a hung request, not a 502).
  test('an async facts reader that REJECTS is the same typed 502, never a merge', async () => {
    const calls = configure({
      readOwnerMergeFacts: async () => {
        throw Object.assign(new Error('cannot resolve revision "gone" in /wt-a'), { code: 'git_failed' });
      },
    });
    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res);
    assert.strictEqual(res.statusCode, 502, res.body);
    assert.strictEqual(bodyOf(res).error, 'repo_facts_failed');
    assert.match(bodyOf(res).detail, /cannot resolve revision/);
    assert.deepStrictEqual(calls.receipts, []);
    assert.deepStrictEqual(calls.merges, []);
  });

  test('the auth row is loopback-only and a write, like the other three landing rows', () => {
    // `tests/auth-rules.01.test.js` is the file that owns the loopback-only rows, but it is not in
    // this change's file set, so the row is pinned HERE through the same matcher it uses.
    const { getHttpAuthRule } = require('../lib/auth-rules');
    const rule = getHttpAuthRule('POST', '/api/landing/owner-merge');
    assert.ok(rule, 'auth-rules must carry the owner-merge row');
    assert.equal(rule.loopbackOnly, true);
    assert.equal(rule.scope, 'write');
    for (const path of ['/api/landing/status', '/api/landing/run', '/api/landing/submit']) {
      assert.notEqual(getHttpAuthRule(path === '/api/landing/status' ? 'GET' : 'POST', path), null, `${path} has a row`);
    }
  });

  test('the route is registered on the router beside the other three landing doors', () => {
    // The real row set `register()` hands the router, captured through a stubbed router module: no
    // server boot, no port, and no integration-tier require in this file.
    const rows = captureLandingRoutes()
      .filter((row) => row.group === 'landing')
      .map((row) => `${row.method} ${row.path}`);
    assert.ok(rows.includes('POST /api/landing/owner-merge'), `landing routes: ${rows.join(', ')}`);
    for (const expected of ['GET /api/landing/status', 'POST /api/landing/run', 'POST /api/landing/submit']) {
      assert.ok(rows.includes(expected), `${expected} is still registered: ${rows.join(', ')}`);
    }
    assert.equal(rows.length, 4, `the landing group has exactly its four doors: ${rows.join(', ')}`);
  });
});

// --- The PRODUCTION facts reader on a scratch repository ----------------------------
// The group above injects `readOwnerMergeFacts`; these two cases leave it OUT (`readOwnerMergeFacts:
// undefined` in the override map falls back to the module's own reader, exactly as the handler's
// `_dep` lookup does), so the branch-resolution path is exercised against real git: a worktree on a
// branch answers the checked-out name, and a detached HEAD is refused 409 `detached_head`. Every other
// collaborator (evidence, receipt writer, CLI child) stays a counted fake.
describe('repo facts resolve the worktree checkout', () => {
  const world = createWorldRegistry();

  after(async () => {
    await world.cleanup();
  });

  // A scratch repository with one commit on `main`, so a receipt can name a real tip.
  function mkRepo(prefix) {
    const dir = world.mkTmp(prefix);
    world.initRepo(dir);
    fs.writeFileSync(path.join(dir, 'count.txt'), 'base\n');
    world.runOk(dir, ['add', '-A']);
    world.runOk(dir, ['commit', '-qm', 'base']);
    return dir;
  }

  const sessionIn = (repo) => (id) => (id === 'sa' ? { id: 'sa', worktree_path: repo } : null);

  test('no `branch` on a branch checkout gets past facts naming the checked-out branch', async () => {
    const repo = mkRepo('ctm-owner-merge-facts-');
    world.runOk(repo, ['checkout', '-q', '-b', 'feat/x']);
    const tip = world.runOk(repo, ['rev-parse', 'feat/x']).trim();
    const calls = configure({ sessionById: sessionIn(repo), readOwnerMergeFacts: undefined });

    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res);

    assert.strictEqual(res.statusCode, 200, res.body);
    assert.deepStrictEqual(bodyOf(res), { ok: true, merged: true, id: 'om-1' });
    assert.strictEqual(calls.receipts.length, 1, 'the facts were resolved and the receipt written');
    assert.strictEqual(calls.receipts[0].branch, 'feat/x', 'branch is the checked-out name, not "HEAD"');
    assert.strictEqual(calls.receipts[0].tip, tip, 'tip is that branch tip');
    assert.strictEqual(calls.receipts[0].target, 'main');
    assert.strictEqual(calls.receipts[0].dirty, false);
    assert.deepStrictEqual(calls.merges, [{ cwd: repo, receiptId: 'om-1', sessionId: 'sa' }]);
  });

  test('a detached HEAD is 409 detached_head — no receipt, no CLI', async () => {
    const repo = mkRepo('ctm-owner-merge-detached-');
    world.runOk(repo, ['checkout', '-q', '--detach']);
    const calls = configure({ sessionById: sessionIn(repo), readOwnerMergeFacts: undefined });

    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res);

    assert.strictEqual(res.statusCode, 409, res.body);
    const body = bodyOf(res);
    assert.strictEqual(body.ok, false);
    assert.strictEqual(body.error, 'detached_head');
    assert.match(String(body.detail), /detached/i, `detail names the remedy: ${body.detail}`);
    assert.deepStrictEqual(calls.receipts, [], 'a detached HEAD writes no receipt');
    assert.deepStrictEqual(calls.merges, [], 'a detached HEAD spawns no CLI');
  });
});

// --- The named branch executes in ITS verified checkout ------------------------------
// The session worktree is A (on `main`); the owner names a branch that is checked out in a LINKED
// worktree B. Production facts must bind execution to B — reading B's tip, B's policy and B's tracked
// dirty state — while the caller identity, the exact quote and A itself stay exactly as they were.
// RED before the fix: the facts reader answered for A and the handler spawned the CLI in A, which the
// CLI's own receipt branch check (`receiptRefusal`) then refused as `cli_refused`.
describe('named-branch execution binding', () => {
  const world = createWorldRegistry();

  after(async () => {
    await world.cleanup();
  });

  // A on `main` plus a linked worktree B (its directory name carries a SPACE, so the NUL-record path
  // is exercised for real) checked out on `feat/x`, one commit ahead, with a tracked edit left
  // uncommitted — the `dirty` fact, which must be read in B.
  function mkTwoCheckouts() {
    const a = fs.realpathSync(world.mkTmp('ctm-owm-bind-'));
    world.initRepo(a);
    fs.writeFileSync(path.join(a, 'count.txt'), 'base\n');
    world.runOk(a, ['add', '-A']);
    world.runOk(a, ['commit', '-qm', 'base']);
    const b = path.join(fs.realpathSync(world.mkTmp('ctm-owm-bind-b-')), 'wt b');
    world.runOk(a, ['worktree', 'add', '-q', b, '-b', 'feat/x']);
    fs.writeFileSync(path.join(b, 'feat.txt'), 'feat\n');
    world.runOk(b, ['add', '-A']);
    world.runOk(b, ['commit', '-qm', 'feat']);
    const tip = world.runOk(b, ['rev-parse', 'feat/x']).trim();
    fs.writeFileSync(path.join(b, 'count.txt'), 'edited in b\n');
    return { a, b, tip };
  }

  const ownerRow = {
    text: 'please merge feat/x now',
    provenance: 'human',
    at: '2026-11-10T10:00:00.000Z',
    row_ref: 'row-9',
  };

  test('an explicit branch is executed in its own checkout, not the session worktree', async () => {
    const { a, b, tip } = mkTwoCheckouts();
    const aMain = world.runOk(a, ['rev-parse', 'main']).trim();
    const aHead = world.runOk(a, ['rev-parse', 'HEAD']).trim();
    const aStatus = world.runOk(a, ['status', '--porcelain']).trim();
    const calls = configure({
      sessionById: (id) => (id === 'sa' ? { id: 'sa', worktree_path: a } : null),
      readOwnerMergeFacts: undefined,
      ownerEvidence: async () => ({ transcriptRows: [ownerRow], programmaticSubmissions: [] }),
    });

    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'merge feat/x now', branch: 'feat/x' }), res);

    assert.strictEqual(res.statusCode, 200, res.body);
    // The receipt describes B: its branch, its tip, and B's tracked dirty state.
    assert.strictEqual(calls.receipts.length, 1, 'the facts resolved and the receipt was written');
    assert.strictEqual(calls.receipts[0].branch, 'feat/x');
    assert.strictEqual(calls.receipts[0].tip, tip, "the tip is the named branch's, resolved in its own checkout");
    assert.strictEqual(calls.receipts[0].dirty, true, "dirty is read in B, not in the clean worktree A");
    // ... and the CLI child is spawned in B — the update_worktree/`git worktree list` binding.
    assert.deepStrictEqual(calls.merges, [{ cwd: b, receiptId: 'om-1', sessionId: 'sa' }]);
    // The caller identity is the ORIGINAL session and the original quote (never remapped).
    assert.strictEqual(calls.receipts[0].session, 'sa');
    assert.strictEqual(calls.receipts[0].quote, 'merge feat/x now');
    // ... and A is untouched: same HEAD, same branch, still clean.
    assert.strictEqual(world.runOk(a, ['rev-parse', 'HEAD']).trim(), aHead, 'A did not move');
    assert.strictEqual(world.runOk(a, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'main');
    assert.strictEqual(world.runOk(a, ['rev-parse', 'main']).trim(), aMain);
    assert.strictEqual(world.runOk(a, ['status', '--porcelain']).trim(), aStatus, 'A is still clean');
  });

  test('no branch named keeps the original checkout, and the body can never name the cwd', async () => {
    const { a, b } = mkTwoCheckouts();
    const calls = configure({
      sessionById: (id) => (id === 'sa' ? { id: 'sa', worktree_path: a } : null),
      readOwnerMergeFacts: undefined,
    });

    const res = fakeRes();
    // `executionCwd` is not part of the request contract: an attacker-supplied value is ignored.
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!', executionCwd: b }), res);

    assert.strictEqual(res.statusCode, 200, res.body);
    assert.strictEqual(calls.receipts[0].branch, 'main', "the worktree's own checkout answers");
    assert.strictEqual(calls.receipts[0].dirty, false, 'A is clean');
    assert.deepStrictEqual(calls.merges, [{ cwd: a, receiptId: 'om-1', sessionId: 'sa' }]);
  });

  test('an explicit branch the quote does not name still refuses before any receipt', async () => {
    const { a } = mkTwoCheckouts();
    const calls = configure({
      sessionById: (id) => (id === 'sa' ? { id: 'sa', worktree_path: a } : null),
      readOwnerMergeFacts: undefined,
      ownerEvidence: async () => ({ transcriptRows: [ownerRow, OWNER_ROW], programmaticSubmissions: [] }),
    });

    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!', branch: 'feat/x' }), res);

    assert.strictEqual(res.statusCode, 403, res.body);
    assert.deepStrictEqual(bodyOf(res), { ok: false, error: 'branch_not_named' });
    assert.deepStrictEqual(calls.receipts, [], 'a refusal writes no receipt');
    assert.deepStrictEqual(calls.merges, [], 'a refusal spawns no CLI');
  });

  test('facts without a verified executionCwd are 502 repo_facts_failed, never a merge', async () => {
    const calls = configure({ readOwnerMergeFacts: () => ({ common: '/repo/.git', branch: 'feat-a', tip: 'a'.repeat(40), target: 'main', dirty: false }) });
    const res = fakeRes();
    await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res);
    assert.strictEqual(res.statusCode, 502, res.body);
    assert.strictEqual(bodyOf(res).error, 'repo_facts_failed');
    assert.deepStrictEqual(calls.receipts, []);
    assert.deepStrictEqual(calls.merges, []);
  });

  test('the three binding codes are 409 refusals with no receipt; other faults stay 502', async () => {
    for (const code of ['branch_worktree_unavailable', 'branch_worktree_ambiguous', 'branch_worktree_changed']) {
      const calls = configure({ readOwnerMergeFacts: () => { throw Object.assign(new Error(`${code}: no single checkout`), { code }); } });
      const res = fakeRes();
      await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res);
      assert.strictEqual(res.statusCode, 409, `${code}: ${res.body}`);
      assert.strictEqual(bodyOf(res).error, code);
      assert.deepStrictEqual(calls.receipts, [], `${code} writes no receipt`);
      assert.deepStrictEqual(calls.merges, [], `${code} spawns no CLI`);
    }

    // A genuine Git fault is NOT one of the binding codes (and is never read as an empty listing).
    // These are the exact shapes `lib/program/main-divergence.js#createGitRunner` rejects with: a
    // numeric exit code, a spawn failure, a killed/max-buffer child, a timeout.
    for (const faultCode of ['git_failed', 128, 'EACCES', 'ENOMEM', 'ETIMEDOUT']) {
      const faults = configure({ readOwnerMergeFacts: () => { throw Object.assign(new Error(`candidate probe failed (${faultCode})`), { code: faultCode }); } });
      const res = fakeRes();
      await landingApi.handleLandingOwnerMerge(post({ session: 'sa', quote: 'just merge!' }), res);
      assert.strictEqual(res.statusCode, 502, `${faultCode}: ${res.body}`);
      assert.strictEqual(bodyOf(res).error, 'repo_facts_failed');
      assert.match(bodyOf(res).detail, /candidate probe failed/, 'the fault reaches the response detail');
      assert.deepStrictEqual(faults.receipts, [], `${faultCode} writes no receipt`);
      assert.deepStrictEqual(faults.merges, [], `${faultCode} spawns no CLI`);
    }
  });
});

// --- The binding helper itself -------------------------------------------------------
// `parseWorktreePorcelain` is pinned against the exact byte shapes real Git 2.43 emits for `worktree
// list --porcelain -z`, and `resolveOwnerMergeWorktree` is driven with INJECTED async git responses,
// so every refusal code is deterministic: no child process, no port, no race.
describe('owner-merge-worktree binding', () => {
  // `fields\0…\0` per worktree, a blank NUL record closing it — Git's own framing.
  const record = (...fields) => `${fields.join('\0')}\0\0`;
  const LIST = 'worktree list --porcelain -z';

  // The injected async runner: the exact argv tail maps to a stdout string or to an Error to throw.
  function fakeGit(table) {
    const calls = [];
    const git = async (dir, argv) => {
      calls.push({ dir, argv });
      const entry = table[argv.join(' ')];
      if (entry === undefined) throw new Error(`unexpected git call: ${argv.join(' ')} in ${dir}`);
      if (entry instanceof Error) throw entry;
      return entry;
    };
    return { git, calls };
  }

  test('NUL records keep space/newline/meta paths, exact refs and optional fields', () => {
    const raw = [
      record('worktree /tmp/x/wt one', 'HEAD aaaa', 'branch refs/heads/feat/x', 'locked why here'),
      record('worktree /tmp/x/wt\nnl', 'HEAD bbbb', 'branch refs/heads/nl'),
      record('worktree /tmp/x/gone', 'HEAD cccc', 'branch refs/heads/gone', 'prunable gitdir file points to non-existent location'),
      record('worktree /tmp/x/odd $(rm -rf) `x`', 'HEAD dddd', 'branch refs/heads/odd'),
      record('worktree /tmp/x/bare', 'bare'),
    ].join('');
    const records = parseWorktreePorcelain(raw);
    assert.strictEqual(records.length, 5, JSON.stringify(records));
    assert.strictEqual(records[0].path, '/tmp/x/wt one', 'a space is part of the path, not a separator');
    assert.strictEqual(records[0].branch, 'refs/heads/feat/x', 'the ref is compared exactly, never as a basename');
    assert.strictEqual(records[0].locked, true, 'an optional field Git adds is not fatal');
    assert.strictEqual(records[0].malformed, false);
    assert.strictEqual(records[1].path, '/tmp/x/wt\nnl', 'a newline in the path is not a field break');
    assert.strictEqual(records[2].prunable, true);
    assert.strictEqual(records[3].path, '/tmp/x/odd $(rm -rf) `x`', 'the path is verbatim: no shell, no interpolation');
    assert.strictEqual(records[4].bare, true);
    assert.deepStrictEqual(parseWorktreePorcelain(''), [], 'no worktrees is an empty listing, not an error');
  });

  test('duplicate required labels and incomplete NUL framing are malformed', () => {
    const duplicate = parseWorktreePorcelain(record('worktree /a', 'worktree /b', 'branch refs/heads/main'));
    assert.strictEqual(duplicate.length, 1);
    assert.strictEqual(duplicate[0].malformed, true, 'two `worktree` labels in one record');

    const unterminated = parseWorktreePorcelain('worktree /a\0HEAD aaaa\0branch refs/heads/main');
    assert.strictEqual(unterminated.length, 1);
    assert.strictEqual(unterminated[0].malformed, true, 'the record was never closed by its blank NUL');

    const noPath = parseWorktreePorcelain('HEAD aaaa\0branch refs/heads/main\0\0');
    assert.strictEqual(noPath.length, 1);
    assert.strictEqual(noPath[0].malformed, true, 'a record without the required `worktree` label');
  });

  // Git terminates every FIELD with a NUL and closes a record with an ADDITIONAL blank NUL, so a
  // single trailing NUL is a record whose closing field never arrived: incomplete framing, refused —
  // never silently read as the valid double-NUL form (a split() artifact must not be mistaken for
  // Git's own blank record terminator).
  test('one trailing NUL is incomplete framing; only the blank NUL closes a record', () => {
    const single = parseWorktreePorcelain('worktree /repo/b\0HEAD bbbb\0branch refs/heads/feat/x\0');
    assert.strictEqual(single.length, 1, JSON.stringify(single));
    assert.strictEqual(single[0].malformed, true, 'fields terminated, but the record was never closed');

    const double = parseWorktreePorcelain(record('worktree /repo/b', 'HEAD bbbb', 'branch refs/heads/feat/x'));
    assert.strictEqual(double.length, 1, JSON.stringify(double));
    assert.strictEqual(double[0].malformed, false, 'Git always closes a record with its blank NUL');
    assert.strictEqual(double[0].path, '/repo/b');
    assert.strictEqual(double[0].branch, 'refs/heads/feat/x');

    // A good record followed by a single-NUL fragment makes the WHOLE listing untrustworthy.
    const mixed = parseWorktreePorcelain(`${record('worktree /repo/a', 'HEAD aaaa', 'branch refs/heads/main')}worktree /repo/b\0HEAD bbbb\0branch refs/heads/feat/x\0`);
    assert.strictEqual(mixed.length, 2, JSON.stringify(mixed));
    assert.strictEqual(mixed[0].malformed, false);
    assert.strictEqual(mixed[1].malformed, true, 'the trailing fragment is not a closed record');
  });

  test('a single-NUL listing refuses as unavailable — it never binds a checkout', async () => {
    const { git } = fakeGit({ [LIST]: 'worktree /repo/b\0HEAD bbbb\0branch refs/heads/feat/x\0' });
    await assert.rejects(
      () => resolveOwnerMergeWorktree({ cwd: '/repo/a', branch: 'feat/x', common: '/repo/a/.git', git }),
      (error) => {
        assert.strictEqual(error.code, 'branch_worktree_unavailable', error.message);
        return true;
      },
    );
  });

  test('no named branch returns cwd unchanged and never lists worktrees', async () => {
    const { git, calls } = fakeGit({});
    assert.strictEqual(await resolveOwnerMergeWorktree({ cwd: '/wt-a', branch: null, common: '/repo/.git', git }), '/wt-a');
    assert.strictEqual(await resolveOwnerMergeWorktree({ cwd: '/wt-a', git }), '/wt-a');
    assert.strictEqual(await resolveOwnerMergeWorktree({ cwd: '/wt-a', branch: '', common: '/repo/.git', git }), '/wt-a');
    assert.deepStrictEqual(calls, [], 'no branch means no git child at all');
  });

  test('the named ref binds to its one checkout, verified by common dir and symbolic HEAD', async () => {
    const listing = [
      record('worktree /repo/a', 'HEAD aaaa', 'branch refs/heads/main'),
      record('worktree /repo/b wk', 'HEAD bbbb', 'branch refs/heads/feat/x'),
    ].join('');
    const { git, calls } = fakeGit({
      [LIST]: listing,
      'rev-parse --path-format=absolute --git-common-dir': '/repo/a/.git\n',
      'symbolic-ref -q --short HEAD': 'feat/x\n',
    });
    const found = await resolveOwnerMergeWorktree({ cwd: '/repo/a', branch: 'feat/x', common: '/repo/a/.git', git });
    assert.strictEqual(found, '/repo/b wk', 'the path is returned verbatim, space included');
    assert.deepStrictEqual(calls.map((call) => call.dir), ['/repo/a', '/repo/b wk', '/repo/b wk'], 'listed from the caller, verified in the candidate');
  });

  // Every refusal, with the fixed code the route maps to 409.
  test('missing, ambiguous, bare/detached/prunable-only and malformed bindings refuse', async () => {
    const cases = [
      ['missing', record('worktree /repo/a', 'HEAD aaaa', 'branch refs/heads/main'), 'branch_worktree_unavailable'],
      ['bare-only', record('worktree /repo/bare', 'bare'), 'branch_worktree_unavailable'],
      ['detached-only', record('worktree /repo/d', 'HEAD aaaa', 'detached'), 'branch_worktree_unavailable'],
      ['prunable-only', record('worktree /repo/p', 'HEAD aaaa', 'branch refs/heads/feat/x', 'prunable gitdir file points to non-existent location'), 'branch_worktree_unavailable'],
      ['malformed', `${record('worktree /repo/a', 'branch refs/heads/feat/x')}worktree /repo/b\0HEAD b`, 'branch_worktree_unavailable'],
      ['duplicate', [record('worktree /repo/a', 'HEAD aaaa', 'branch refs/heads/feat/x'), record('worktree /repo/b', 'HEAD bbbb', 'branch refs/heads/feat/x')].join(''), 'branch_worktree_ambiguous'],
    ];
    for (const [name, listing, code] of cases) {
      const { git, calls } = fakeGit({ [LIST]: listing });
      await assert.rejects(
        () => resolveOwnerMergeWorktree({ cwd: '/repo/a', branch: 'feat/x', common: '/repo/a/.git', git }),
        (error) => {
          assert.strictEqual(error.code, code, `${name}: ${error.message}`);
          assert.ok(BINDING_CODES.includes(error.code), `${name} is one of the mapped 409 codes`);
          return true;
        },
      );
      assert.strictEqual(calls.length, 1, `${name}: refused before any candidate re-read`);
    }
  });

  test('a candidate that drifted in repository or branch refuses as changed', async () => {
    const listing = record('worktree /repo/b', 'HEAD bbbb', 'branch refs/heads/feat/x');
    const driftedCommon = fakeGit({
      [LIST]: listing,
      'rev-parse --path-format=absolute --git-common-dir': '/elsewhere/.git\n',
    });
    await assert.rejects(
      () => resolveOwnerMergeWorktree({ cwd: '/repo/a', branch: 'feat/x', common: '/repo/a/.git', git: driftedCommon.git }),
      (error) => error.code === 'branch_worktree_changed',
    );

    const driftedBranch = fakeGit({
      [LIST]: listing,
      'rev-parse --path-format=absolute --git-common-dir': '/repo/a/.git\n',
      'symbolic-ref -q --short HEAD': 'main\n',
    });
    await assert.rejects(
      () => resolveOwnerMergeWorktree({ cwd: '/repo/a', branch: 'feat/x', common: '/repo/a/.git', git: driftedBranch.git }),
      (error) => {
        assert.strictEqual(error.code, 'branch_worktree_changed');
        assert.match(error.message, /"main"/, 'the refusal names the branch that was found');
        return true;
      },
    );

    // A candidate whose HEAD read exits 1 IS detached: that is proof about the checkout, so it is the
    // typed 409 refusal — with the original exit code kept as `cause`.
    const detachedProbe = fakeGit({
      [LIST]: listing,
      'rev-parse --path-format=absolute --git-common-dir': '/repo/a/.git\n',
      'symbolic-ref -q --short HEAD': Object.assign(new Error('git symbolic-ref exited 1'), { code: 1 }),
    });
    await assert.rejects(
      () => resolveOwnerMergeWorktree({ cwd: '/repo/a', branch: 'feat/x', common: '/repo/a/.git', git: detachedProbe.git }),
      (error) => {
        assert.strictEqual(error.code, 'branch_worktree_changed');
        assert.strictEqual(error.cause && error.cause.code, 1, 'the detached-HEAD proof is preserved');
        return true;
      },
    );
  });

  // A candidate probe that FAILS for any other reason is a genuine git fault, not evidence about where
  // the branch lives: it propagates UNCHANGED (the route's 502 `repo_facts_failed`), never a binding
  // refusal and never a silent fallback to the session worktree.
  test('a failing candidate probe propagates its own fault unchanged', async () => {
    const listing = record('worktree /repo/b', 'HEAD bbbb', 'branch refs/heads/feat/x');
    const faults = [
      ['a missing checkout', Object.assign(new Error('cannot change to /repo/b'), { code: 128 })],
      ['a spawn failure', Object.assign(new Error('spawn git EACCES'), { code: 'EACCES' })],
      ['a bounded read', Object.assign(new Error('git rev-parse was killed'), { code: 'ENOMEM', killed: true })],
      ['a timeout', Object.assign(new Error('git rev-parse timed out'), { code: 'ETIMEDOUT' })],
    ];
    for (const [name, fault] of faults) {
      const commonProbe = fakeGit({ [LIST]: listing, 'rev-parse --path-format=absolute --git-common-dir': fault });
      await assert.rejects(
        () => resolveOwnerMergeWorktree({ cwd: '/repo/a', branch: 'feat/x', common: '/repo/a/.git', git: commonProbe.git }),
        (error) => {
          assert.strictEqual(error, fault, `${name}: the fault itself reaches the caller`);
          assert.ok(!BINDING_CODES.includes(error.code), `${name}: it is NOT a binding refusal`);
          return true;
        },
      );
      // The same rule for the HEAD probe: only a numeric exit 1 is detached-HEAD proof.
      const headProbe = fakeGit({
        [LIST]: listing,
        'rev-parse --path-format=absolute --git-common-dir': '/repo/a/.git\n',
        'symbolic-ref -q --short HEAD': fault,
      });
      await assert.rejects(
        () => resolveOwnerMergeWorktree({ cwd: '/repo/a', branch: 'feat/x', common: '/repo/a/.git', git: headProbe.git }),
        (error) => {
          assert.strictEqual(error, fault, `${name} (HEAD probe): the fault itself reaches the caller`);
          assert.ok(!BINDING_CODES.includes(error.code), `${name} (HEAD probe): it is NOT a binding refusal`);
          return true;
        },
      );
    }
  });

  test('a genuine git fault propagates — it is never read as an empty listing', async () => {
    const fault = Object.assign(new Error('git worktree list exited 128'), { code: 128 });
    const { git } = fakeGit({ [LIST]: fault });
    await assert.rejects(
      () => resolveOwnerMergeWorktree({ cwd: '/repo/a', branch: 'feat/x', common: '/repo/a/.git', git }),
      (error) => {
        assert.strictEqual(error, fault, 'the command fault is the error the caller sees');
        assert.ok(!BINDING_CODES.includes(error.code), 'and it is NOT one of the binding refusals');
        return true;
      },
    );
  });
});

describe('owner-merge HTTP front door', () => {
  const okResponse = (status, payload) => ({ status, json: async () => payload });

  test('the HTTP statuses map onto exit codes 0 / 1 / 3 / 4', async () => {
    const cases = [
      [okResponse(200, { ok: true, merged: true }), 0],
      [okResponse(403, { ok: false, error: 'programmatic_match' }), 1],
      [okResponse(409, { ok: false, error: 'conflict', files: ['x'] }), 3],
      [okResponse(409, { ok: false, error: { code: 'receipt_invalid' } }), 1],
      // The detached-HEAD 409 is a typed REFUSAL (a string error), not the conflict
      // leg, so the CLI exits 1 and the payload — including `--branch` as the remedy — reaches the user.
      [okResponse(409, { ok: false, error: 'detached_head', detail: 'HEAD is detached; pass --branch <ref>' }), 1],
      [okResponse(404, { ok: false, error: 'owner_merge_disabled' }), 1],
      [okResponse(503, { ok: false, error: 'evidence_unavailable' }), 1],
      [okResponse(502, { ok: false, error: { code: 'cli_failed' } }), 1],
    ];
    for (const [response, exitCode] of cases) {
      const seen = [];
      const result = await requestOwnerMerge({
        quote: 'just merge!', port: 3999, session: 'sa',
        fetchImpl: async (url, init) => { seen.push({ url, init }); return response; },
      });
      assert.strictEqual(result.exitCode, exitCode, `${response.status} -> ${exitCode} (got ${result.exitCode})`);
      assert.strictEqual(seen[0].url, 'http://127.0.0.1:3999/api/landing/owner-merge');
      assert.deepStrictEqual(JSON.parse(seen[0].init.body), { session: 'sa', quote: 'just merge!' });
    }
    // A transport failure is exit 4, and `branch` rides along only when it is a non-empty string.
    const unreachable = await requestOwnerMerge({
      quote: 'just merge!', branch: 'fix/x', port: 3999, session: 'sa',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    assert.strictEqual(unreachable.exitCode, 4);
    assert.strictEqual(unreachable.payload.error.code, 'ctm_unreachable');
    const body = [];
    await requestOwnerMerge({
      quote: 'just merge!', branch: 'fix/x', port: 3999, session: 'sa',
      fetchImpl: async (url, init) => { body.push(JSON.parse(init.body)); return okResponse(200, { ok: true }); },
    });
    assert.deepStrictEqual(body[0], { session: 'sa', quote: 'just merge!', branch: 'fix/x' });
    await requestOwnerMerge({
      quote: 'just merge!', branch: '', port: 3999, session: 'sa',
      fetchImpl: async (url, init) => { body.push(JSON.parse(init.body)); return okResponse(200, { ok: true }); },
    });
    assert.deepStrictEqual(body[1], { session: 'sa', quote: 'just merge!' });
  });

  test('the front door refuses with no session and never opens a socket', async () => {
    const previousSession = process.env.CTM_SESSION_ID;
    const previousPort = process.env.CTM_PORT;
    delete process.env.CTM_SESSION_ID;
    process.env.CTM_PORT = '3999';
    try {
      let called = 0;
      const result = await cmdOwnerMergeFrontDoor({
        quote: 'just merge!',
        fetchImpl: async () => { called += 1; return okResponse(200, { ok: true }); },
      });
      assert.deepStrictEqual(result, { exitCode: 1, payload: { ok: false, error: { code: 'session_required', message: result.payload.error.message } } });
      assert.strictEqual(called, 0);
    } finally {
      if (previousSession === undefined) delete process.env.CTM_SESSION_ID;
      else process.env.CTM_SESSION_ID = previousSession;
      if (previousPort === undefined) delete process.env.CTM_PORT;
      else process.env.CTM_PORT = previousPort;
    }
  });
});

// The temp-directory helper is exercised once so an unused-fixture lint stays honest and the
// cleanup path above is real code, not decoration.
test('fixture helper', () => {
  const dir = mkTmp('ctm-owner-merge-route-');
  assert.ok(fs.existsSync(dir));
});

// ── The landing submit tells a program EM it is doing lane work ─────────────
//
// The MCP tool (packages/agent/lib/landing-mcp-tools.js#executeLandingSubmit -> ctmContextClient.landingSubmit)
// reaches THIS route, so the submitting session is `body.session` — the EM's own id. The signal is
// soft: a successful submit gains ONE extra field, and the CLI's own payload is relayed untouched.
describe('/api/landing/submit em_lane_work', () => {
  const submitOk = (payload) => async () => ({ ok: true, exitCode: 0, payload });

  test('an EM session’s successful submit carries em_lane_work (landings=1), CLI payload intact', async () => {
    resetEmLaneWork();
    configure({
      runLandSubmit: submitOk({ contract: 'land/v1', jobId: 'job-7', position: 3 }),
      programContextFor: () => ({ programId: 'prg_em', label: 'sa-em', role: 'em' }),
    });
    const res = fakeRes();
    await landingApi.handleLandingSubmit(post({ session: 'sa' }), res);

    assert.strictEqual(res.statusCode, 200, res.body);
    assert.deepStrictEqual(bodyOf(res), {
      contract: 'land/v1',
      jobId: 'job-7',
      position: 3,
      em_lane_work: {
        notice: EM_LANE_WORK_NOTICE + EM_LANE_WORK_HANDOVER_SENTENCE,
        delegations: 0, landings: 1,
        item: { key: '/wt-a', acts_today: 1 },
        handover: null,
      },
    });
  });

  test('a non-EM session’s submit is byte-for-byte unchanged', async () => {
    resetEmLaneWork();
    configure({
      runLandSubmit: submitOk({ ok: true, jobId: 'job-8' }),
      programContextFor: () => ({ programId: 'prg_em', label: 'sa-em', role: 'tl' }),
    });
    const res = fakeRes();
    await landingApi.handleLandingSubmit(post({ session: 'sa' }), res);

    assert.strictEqual(res.statusCode, 200, res.body);
    assert.deepStrictEqual(bodyOf(res), { ok: true, jobId: 'job-8' });
  });

  test('a programContextFor that throws leaves the CLI payload exactly as it was', async () => {
    resetEmLaneWork();
    configure({
      runLandSubmit: submitOk({ ok: true, jobId: 'job-9' }),
      programContextFor: () => { throw new Error('program read failed'); },
    });
    const res = fakeRes();
    await landingApi.handleLandingSubmit(post({ session: 'sa' }), res);

    assert.strictEqual(res.statusCode, 200, res.body);
    assert.deepStrictEqual(bodyOf(res), { ok: true, jobId: 'job-9' }, 'fail-open: no notice, nothing else moved');
  });

  test('a refused submit bumps nothing — the EM only counts landings that happened', async () => {
    resetEmLaneWork();
    configure({
      runLandSubmit: async () => ({ ok: false, exitCode: 1, error: { code: 'duplicate_submitter' } }),
      programContextFor: () => ({ programId: 'prg_em', label: 'sa-em', role: 'em' }),
    });
    const res = fakeRes();
    await landingApi.handleLandingSubmit(post({ session: 'sa' }), res);

    assert.strictEqual(res.statusCode, 409, res.body);
    assert.equal('em_lane_work' in bodyOf(res), false);
  });
});
