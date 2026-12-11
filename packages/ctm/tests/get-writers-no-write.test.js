'use strict';

// @test-inputs: ../lib/create-intent-lease.js ../lib/api/misc-ops.js ../lib/api/landing.js ../lib/feedback-api.js ../lib/mobile-push-api.js ../lib/api-router.js ../lib/transport-security.js ../../shared/request-provenance.js ../../../tools/generate-route-golden.js ../lib/feedback-store.js ../lib/mobile-push-store.js

// Every GET writer this change touched proves here that the GET performs NO write, and that the
// legitimate path (the owner's own same-origin page, a local non-browser caller, or the POST that
// owns the write) still records the state.
//
// Why this is a GET-shaped hazard at all: any website can fire a blind GET at loopback CTM (an
// <img> or a navigation from a `Referrer-Policy: no-referrer` page carries no Origin/Referer), and
// the auth cookies are SameSite=Lax, so a remotely signed-in owner's browser sends them on a
// top-level GET navigation too. A header check cannot stop a GET — only "the handler does not
// write" can.

const assert = require('node:assert/strict');
const path = require('node:path');
const { describe, it } = require('node:test');

const createIntent = require('../lib/create-intent-lease');
const tempDb = require('./helpers/temp-db');

function fakeRes() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || null; },
    end(chunk) { this.body = chunk === undefined || chunk === null ? '' : String(chunk); },
  };
}

function urlFor(spec) {
  return new URL(`http://127.0.0.1:3456${spec}`);
}

// The four request provenances that matter. `host` is the loopback Host the CTM page itself uses.
const SAME_ORIGIN = { host: '127.0.0.1:3456', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' };
const CROSS_SITE = { host: '127.0.0.1:3456', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' };
const NAVIGATION = {
  host: '127.0.0.1:3456',
  'sec-fetch-site': 'none',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
};
const SAME_SITE = { host: '127.0.0.1:3456', 'sec-fetch-site': 'same-site' };
const LOCAL_CLI = { host: '127.0.0.1:3456' };

function req(headers, method = 'GET') {
  return { method, headers: headers || {}, url: '/' };
}

// ------------------------------------------------------------------------------------------------
// 1. The create-intent lease GET writers (item 1): GET /api/projects, GET /api/path-suggest,
//    GET /api/worktrees/create-jobs/:id.
// ------------------------------------------------------------------------------------------------

describe('the GET pickers only arm the create-intent lease for a local caller', () => {
  it('refuses a cross-site fetch, a cross-site navigation and another local origin', () => {
    assert.equal(createIntent.isSameOriginOrLocalRequest(req(CROSS_SITE)), false, 'cross-site fetch');
    assert.equal(createIntent.isSameOriginOrLocalRequest(req(NAVIGATION)), false, 'top-level navigation');
    assert.equal(createIntent.isSameOriginOrLocalRequest(req(SAME_SITE)), false, 'another local port');
    assert.equal(createIntent.isSameOriginOrLocalRequest(req({
      host: '127.0.0.1:3456', origin: 'https://evil.example', 'sec-fetch-site': 'same-origin',
    })), false, 'a foreign Origin is refused even when the fetch site claims to be same-origin');
    assert.equal(createIntent.isSameOriginOrLocalRequest(req({ host: '127.0.0.1:3456', origin: 'null' })), false, 'opaque Origin');
    assert.equal(createIntent.isSameOriginOrLocalRequest(req({ host: '127.0.0.1:3456', origin: ['http://127.0.0.1:3456'] })), false, 'a duplicated Origin fails closed');
  });

  it('admits the CTM page\'s own fetch and a local non-browser caller', () => {
    assert.equal(createIntent.isSameOriginOrLocalRequest(req(SAME_ORIGIN)), true, 'the page\'s own fetch');
    assert.equal(createIntent.isSameOriginOrLocalRequest(req({ ...SAME_ORIGIN, origin: 'http://127.0.0.1:3456' })), true, 'own Origin');
    assert.equal(createIntent.isSameOriginOrLocalRequest(req(LOCAL_CLI)), true, 'curl / hooks / agent tools carry no browser evidence');
    assert.equal(createIntent.isSameOriginOrLocalRequest({}), false, 'a request object with no headers is not provably local');
  });

  it('a cross-site GET never arms the process lease; the owner\'s own fetch still does', () => {
    // The lease is process-global, so prime it with a sentinel route: the assertion is then about
    // whether THIS call re-armed it, independent of what any other test left behind.
    createIntent.noteCreateIntent('sentinel', req(LOCAL_CLI));
    assert.equal(createIntent.noteCreateIntentIfLocal('GET /api/projects', req(CROSS_SITE)), false);
    assert.equal(createIntent.activeCreateIntent().route, 'sentinel',
      'a blind cross-site GET must not postpone a restart');

    assert.equal(createIntent.noteCreateIntentIfLocal('GET /api/projects', req(SAME_ORIGIN)), true);
    const armed = createIntent.activeCreateIntent();
    assert.ok(armed, 'the owner\'s own dialog flow still takes the lease');
    assert.equal(armed.route, 'GET /api/projects');
  });
});

// The same claim end to end, through the REAL registered route: the guard must live in the route
// registration, not only in the helper.
describe('the registered GET handlers are guarded', () => {
  it('GET /api/projects: cross-site does not arm the lease, same-origin does, and the read still answers', async () => {
    const apiRouter = require(path.join(__dirname, '..', 'lib', 'api-router.js'));
    // tools/generate-route-golden.js is the repo's own loader for the route registry (it requires
    // every lib/api/*.js and runs its register()); the dynamic sites are declared in
    // tests/dynamic-requires.json, exactly as tests/route-auth-coverage.test.js does.
    require('../../../tools/generate-route-golden.js').buildTable();
    const miscOps = require(path.join(__dirname, '..', 'lib', 'api', 'misc-ops.js'));
    let reads = 0;
    miscOps.configure({
      apiGetProjects: (r, res) => { reads += 1; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('[]'); },
      apiPathSuggest: (r, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); },
    });

    // The lease is process-global: prime it with a sentinel route so the assertion is about whether
    // THIS dispatch re-armed it, not about what another test left behind.
    createIntent.noteCreateIntent('sentinel', req(LOCAL_CLI));

    const crossSiteRes = fakeRes();
    const handled = await apiRouter.dispatchApi(
      { method: 'GET', headers: CROSS_SITE, url: '/api/projects' }, crossSiteRes, urlFor('/api/projects'),
    );
    assert.equal(handled, true, 'the route is registered and dispatched');
    assert.equal(reads, 1, 'the read itself still runs');
    assert.equal(crossSiteRes.statusCode, 200);
    assert.equal(createIntent.activeCreateIntent().route, 'sentinel',
      'a cross-site GET must not arm the create-intent lease');

    const sameOriginRes = fakeRes();
    await apiRouter.dispatchApi(
      { method: 'GET', headers: SAME_ORIGIN, url: '/api/projects' }, sameOriginRes, urlFor('/api/projects'),
    );
    assert.equal(reads, 2, 'the owner\'s own read still runs');
    assert.equal(createIntent.activeCreateIntent().route, 'GET /api/projects',
      'the owner\'s own dialog flow still holds off a restart');
  });
});

// ------------------------------------------------------------------------------------------------
// 2. GET /api/feedback/:id/context-preview (item 2): the preview is a pure read; the write path
//    (triage / create) is what refreshes the context items.
// ------------------------------------------------------------------------------------------------

const feedbackApi = require('../lib/feedback-api');
const feedbackStore = require('../lib/feedback-store');

function feedbackCounts(db, feedbackId) {
  const items = db.prepare('SELECT COUNT(*) AS n FROM feedback_context_items WHERE feedback_id = ?').get(feedbackId).n;
  const events = db.prepare('SELECT COUNT(*) AS n FROM feedback_events WHERE feedback_id = ?').get(feedbackId).n;
  const rows = db.prepare('SELECT id, updated_at FROM feedback_context_items WHERE feedback_id = ? ORDER BY id').all(feedbackId);
  return { items, events, rows };
}

describe('GET /api/feedback/:id/context-preview writes nothing', () => {
  it('the preview returns the stored items and changes no row, no event', async () => {
    await tempDb.withClonedDb(async (db) => {
      const draft = await feedbackStore.createFeedbackDraft(db, {
        source: 'ctm', surface: 'web', type: 'bug', severity: 'medium',
        title: 'preview', description_text: 'the preview must not write',
        // A linked session is what makes `buildContextCandidates` produce its session_metadata
        // candidate, so the write path has something to record (and the old GET-side refresh had
        // something to re-upsert — which is exactly the write this test forbids).
        ctm_session_id: 'sess-preview',
      });
      // The WRITE path: triage computes and stores the context items.
      const triaged = await feedbackStore.triageFeedback(db, draft.id);
      assert.ok(triaged);
      const before = feedbackCounts(db, draft.id);
      assert.ok(before.items > 0, 'triage stored context items (the legitimate write path)');

      const res = fakeRes();
      const handled = await feedbackApi.handleFeedbackApi(
        req({ ...CROSS_SITE }), res, urlFor(`/api/feedback/${encodeURIComponent(draft.id)}/context-preview`), { db },
      );
      assert.equal(handled, true);
      assert.equal(res.statusCode, 200, res.body);
      const body = JSON.parse(res.body);
      assert.equal(body.ok, true);
      assert.equal(body.feedback_id, draft.id);
      assert.equal(body.context_items.length, before.items, 'the preview shows exactly the stored items');

      assert.deepEqual(feedbackCounts(db, draft.id), before,
        'no row changed, no context_refreshed event was appended, no updated_at moved');
    });
  });

  it('the write path still refreshes: triage creates the context items the preview then reads', async () => {
    await tempDb.withClonedDb(async (db) => {
      const draft = await feedbackStore.createFeedbackDraft(db, {
        source: 'ctm', surface: 'web', type: 'bug', severity: 'medium',
        title: 'write path', description_text: 'triage is where the items come from',
        ctm_session_id: 'sess-write',
      });
      assert.equal(feedbackCounts(db, draft.id).items, 0, 'a bare draft has no context items yet');
      await feedbackStore.triageFeedback(db, draft.id);
      const after = feedbackCounts(db, draft.id);
      assert.ok(after.items > 0, 'the write path recorded the context items');
      const events = db.prepare('SELECT event FROM feedback_events WHERE feedback_id = ?').all(draft.id).map((r) => r.event);
      assert.ok(events.includes('feedback.context_refreshed'), events.join(','));
    });
  });
});

// ------------------------------------------------------------------------------------------------
// 3. GET /api/push/vapid-public-key and GET /api/push/settings (item 3): no schema ensure on GET.
// ------------------------------------------------------------------------------------------------

const pushStore = require('../lib/mobile-push-store');
const pushApi = require('../lib/mobile-push-api');

describe('the push GETs run no schema ensure', () => {
  it('GET /api/push/vapid-public-key never calls ensureMobilePushSchema; the PUT path does', async () => {
    const original = pushStore.ensureMobilePushSchema;
    let ensures = 0;
    pushStore.ensureMobilePushSchema = (...args) => { ensures += 1; return original.apply(pushStore, args); };
    try {
      const res = fakeRes();
      const handled = await pushApi.handleMobilePushApi(
        req({ host: '127.0.0.1:3456', 'sec-fetch-site': 'cross-site' }, 'GET'),
        res,
        urlFor('/api/push/vapid-public-key'),
        { db: {}, dispatcher: { getVapidPublicKey: () => 'test-key' } },
      );
      assert.equal(handled, true);
      assert.equal(res.statusCode, 200);
      assert.equal(JSON.parse(res.body).public_key, 'test-key');
      assert.equal(ensures, 0, 'a blind cross-site GET must not run DDL');

      const putRes = fakeRes();
      const putHandled = await pushApi.handleMobilePushApi(
        { method: 'PUT', headers: {}, url: '/api/push/settings', on() {} },
        putRes,
        urlFor('/api/push/settings'),
        {
          db: {},
          auth: { authenticated: true, isLoopback: false, deviceId: 'device-1' },
          dispatcher: { getVapidPublicKey: () => '' },
        },
      );
      // The PUT reaches the write path (its own store call); the ensure counter proves the WRITE
      // branch is where the schema is ensured. The body may fail deeper (the db double has no
      // prepare), which is exactly why only the counter is asserted here.
      assert.equal(putHandled, true);
      assert.ok(ensures >= 1, 'the write path is where the schema is ensured');
    } finally {
      pushStore.ensureMobilePushSchema = original;
    }
  });

  it('GET /api/push/settings answers from a booted schema without running DDL', async () => {
    await tempDb.withClonedDb(async (db) => {
      // The boot ensure (server/init/04.js:860) memoizes per handle; after it, no request — GET
      // included — can run the DDL again.
      pushStore.ensureMobilePushSchema(db);
      const original = pushStore.ensureMobilePushSchema;
      let ensures = 0;
      pushStore.ensureMobilePushSchema = (...args) => { ensures += 1; return original.apply(pushStore, args); };
      const execs = [];
      const realExec = db.exec.bind(db);
      db.exec = (sql) => { execs.push(String(sql).slice(0, 40)); return realExec(sql); };
      try {
        const res = fakeRes();
        const handled = await pushApi.handleMobilePushApi(
          req({ host: '127.0.0.1:3456', 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' }, 'GET'),
          res,
          urlFor('/api/push/settings'),
          { db, auth: { authenticated: true, isLoopback: false, deviceId: 'device-1' }, dispatcher: null },
        );
        assert.equal(handled, true);
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(ensures, 0, 'the API handler does not ensure on a GET');
        assert.deepEqual(execs, [], 'no DDL statement ran on the GET');
      } finally {
        pushStore.ensureMobilePushSchema = original;
        delete db.exec;
      }
    });
  });
});

// ------------------------------------------------------------------------------------------------
// 4. GET /api/landing/status (item 4): the derived radar cache may stay, but one GET must not start
//    one CLI child per call.
// ------------------------------------------------------------------------------------------------

const landingApi = require('../lib/api/landing');

function landingPayload(repo) {
  return {
    repo,
    queue: { depth: 0, order: [] },
    runner: null,
    jobs: [],
    radar: { max: 'L1', atLeastL2: 0, unknown: 0, pairs: [] },
  };
}

describe('GET /api/landing/status bounds its CLI probe rate', () => {
  it('repeated GETs for one repository share one probe; a different repository is never served it', async () => {
    let probes = 0;
    landingApi.configure({
      probeLanding: async ({ repo }) => { probes += 1; return { ok: true, payload: landingPayload(repo) }; },
      liveSessions: () => [],
      sessionById: () => null,
      worktreePathForSession: () => null,
    });

    const first = fakeRes();
    await landingApi.handleLandingStatus(req(CROSS_SITE), first, urlFor('/api/landing/status?repo=%2Frepo'));
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(probes, 1);

    const second = fakeRes();
    await landingApi.handleLandingStatus(req(CROSS_SITE), second, urlFor('/api/landing/status?repo=%2Frepo'));
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(probes, 1, 'a repeated GET inside the coalesce window reuses the probe (no second CLI child)');

    const other = fakeRes();
    await landingApi.handleLandingStatus(req(CROSS_SITE), other, urlFor('/api/landing/status?repo=%2Fother'));
    assert.equal(other.statusCode, 200, other.body);
    assert.equal(probes, 2, 'a different repository is never served another repository\'s payload');
    assert.equal(JSON.parse(other.body).repo, '/other');
  });

  it('the cache-only shape still starts no probe at all', async () => {
    let probes = 0;
    landingApi.configure({
      probeLanding: async () => { probes += 1; return { ok: true, payload: null }; },
      liveSessions: () => [],
      cachedLandingForSession: () => null,
    });
    const res = fakeRes();
    await landingApi.handleLandingStatus(req(CROSS_SITE), res, urlFor('/api/landing/status?session=s-1&cached=1'));
    assert.equal(res.statusCode, 404, 'no cached view for an unknown session');
    assert.equal(probes, 0);
  });
});
