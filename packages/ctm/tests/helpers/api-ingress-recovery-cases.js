'use strict';

// Register synchronously at the caller's original point, preserving suite and hook scope.
function registerIngressRepositoryRecoveryCases({ S, test, assert, presponseRecorder }) {
  // ── a FRESH root session has a stored cwd but no canonical descriptor yet ───
  // A fresh session has a stored cwd and a source-backed repository preference, yet the scope answer
  // is still `ok` with
  // `repository_id: null` — so the model answers UNKNOWN. The workspace runtime's canonical descriptor
  // lands ASYNCHRONOUSLY (owner RPC `beginSessionWorkspaceEpoch` + the `runCtm._runWorktreeWorkerOp(
  // 'observeWorktree')` worker op, server/init/11.js:486-509), so the FIRST turn of a fresh session needs
  // exactly ONE bounded wait on the EXISTING `refresh` seam — never a new Git probe, scan or DB read of
  // our own, and never a repository invented from cwd/dirname.
  //
  // Every case below drives the seam through `configureForServer` — the real wiring the server uses — and
  // asserts WORK/STATE/PROTOCOL: how many refreshes were started, which session was handed to the
  // runtime, what the answer says, and how many timers are left armed. No case depends on elapsed time.
  function configureScopeSeam({ getSession, findLiveSessionByAnyId, runtime, clock, diagnostics = [] }) {
    const api = require('../../lib/api/agent-memory');
    const memoryBootstrap = require('../../lib/agent-memory-bootstrap');
    const fakeS = {
      getSession,
      _workspaceTrackingRuntime: runtime,
      telemetryReceiver: { captureMemoryHookIdentity: () => null },
    };
    const fakeBroadcast = { findLiveSessionByAnyId };
    const fakeWsOutbound = { recordSessionDiagnostic: (id, kind, details) => diagnostics.push({ id, kind, details }) };
    const realRegister = api.register;
    api.register = () => {};
    try {
      memoryBootstrap.configureForServer({ S: fakeS, broadcastAnalysis: fakeBroadcast, wsOutbound: fakeWsOutbound, clock });
    } finally {
      api.register = realRegister;
    }
    return api;
  }

  // One GET scope request. `done` is the handler's own promise: the route now waits (bounded) for the
  // preparation seam, so a caller observes BOTH the pre-answer state and the settled answer.
  function scopeCall(api, query) {
    const req = presponseRecorder.request('GET');
    req.headers = S.bearer('tok');
    const res = presponseRecorder.responseRecorder();
    const done = api.handleScope(req, res, new URL(`http://localhost/api/agent-memory/scope?${query}`));
    return { res, done, body: () => JSON.parse(res.body) };
  }

  test('a fresh root session is prepared through the existing runtime refresh, then re-read', async () => {
    const session = presponseRecorder.claudeSession({ id: 'sess-fresh', sessionToken: 'prov-fresh', cwd: '/repo/fresh' });
    const clock = presponseRecorder.fakeClock();
    const refreshed = [];
    const runtime = {
      // BEFORE the refresh there is no canonical descriptor at all — exactly the fresh first turn.
      describeSession: (candidate) => (refreshed.length ? { id: candidate.id, branch: 'main', repo: '/repo/canonical' } : null),
      refresh: (candidate) => { refreshed.push(candidate); return Promise.resolve(); },
    };
    const api = configureScopeSeam({
      getSession: (id) => (id === session.id ? session : null),
      findLiveSessionByAnyId: (id) => (id === session.id ? session : null),
      runtime,
      clock,
    });

    await presponseRecorder.withRuntimeToken('tok', async () => {
      const first = scopeCall(api, 'agent_session_id=sess-fresh');
      assert.equal(first.res.writableEnded, false, 'the fresh turn waits for the bounded preparation');
      await first.done;
      assert.equal(first.res.status, 200, first.res.body);
      // THE GAP: this answer used to carry `repository_id: null` while a source-backed repository
      // preference existed. After the EXISTING refresh it carries the canonical descriptor.
      assert.equal(first.body().repository_id, '/repo/canonical');
      assert.deepEqual(refreshed, [session], 'exactly one refresh, through the runtime handle the seam already had');
      assert.equal(clock.pending(), 0, 'the bounded wait clears its own timer');

      // Memory requests never force a fresh collection — a ready descriptor is REUSED as it is.
      const second = scopeCall(api, 'agent_session_id=sess-fresh');
      await second.done;
      assert.equal(second.res.status, 200, second.res.body);
      assert.equal(second.body().repository_id, '/repo/canonical');
      assert.equal(refreshed.length, 1, 'a ready descriptor is never refreshed again');
      assert.equal(clock.pending(), 0);
    });
  });

  test('no stored cwd, an unknown id, a stale alias or a delegated worker never primes repository work', async () => {
    const bare = presponseRecorder.claudeSession({ id: 'sess-bare', sessionToken: 'prov-bare' }); // no cwd/worktree_path
    const root = presponseRecorder.claudeSession({ id: 'sess-root', sessionToken: 'prov-root', worktree_path: '/repo/wt' });
    const worker = presponseRecorder.claudeSession({ id: 'sess-worker', sessionToken: 'prov-worker', cwd: '/repo/worker', agentRole: 'worker' });
    const sessions = { 'sess-bare': bare, 'sess-root': root, 'prov-root': root, 'old-alias': root, 'sess-worker': worker };
    const refreshed = [];
    const api = configureScopeSeam({
      getSession: (id) => sessions[String(id)] || null,
      findLiveSessionByAnyId: (id) => sessions[String(id)] || null,
      clock: presponseRecorder.fakeClock(),
      runtime: {
        describeSession: () => null, // the runtime never establishes a descriptor in this case
        refresh: (candidate) => { refreshed.push(candidate); return Promise.resolve(); },
      },
    });

    await presponseRecorder.withRuntimeToken('tok', async () => {
      const call = async (query) => { const one = scopeCall(api, query); await one.done; return { status: one.res.status, body: one.body() }; };
      // Nothing to prepare: the answer is still the ordinary (unresolved) session scope.
      const noCwd = await call('agent_session_id=sess-bare');
      assert.equal(noCwd.status, 200, JSON.stringify(noCwd.body));
      assert.equal(noCwd.body.repository_id, null);
      assert.deepEqual(await call('agent_session_id=sess-gone'), { status: 404, body: { ok: false, error: 'session_unknown' } });
      assert.deepEqual(await call('agent_session_id=old-alias'), { status: 409, body: { ok: false, error: 'stale_identity' } });
      assert.deepEqual(await call('agent_session_id=sess-worker'), { status: 409, body: { ok: false, error: 'delegated_worker' } });
      assert.deepEqual(refreshed, [], 'only a qualified root caller primes repository work');

      // The qualified root caller DOES prime it — and its answer still goes out when the runtime adds
      // nothing, because preparation is best-effort and the return value is never the authority.
      const qualified = await call('agent_session_id=sess-root');
      assert.equal(qualified.status, 200, JSON.stringify(qualified.body));
      assert.equal(qualified.body.repository_id, null, 'an unresolved repository stays null, never a guess');
      assert.deepEqual(refreshed, [root]);
    });
  });

  test('a session replaced, or a provider relinked, while the preparation is awaited is refused', async () => {
    const session = presponseRecorder.claudeSession({ id: 'sess-race', sessionToken: 'prov-race', cwd: '/repo/race' });
    const sessions = { 'sess-race': session };
    let race = null;
    const diagnostics = [];
    const api = configureScopeSeam({
      getSession: (id) => sessions[String(id)] || null,
      findLiveSessionByAnyId: (id) => (id === 'sess-race' || id === 'prov-race' ? session : null),
      clock: presponseRecorder.fakeClock(),
      diagnostics,
      runtime: {
        describeSession: () => null,
        // The relink/replacement lands WHILE the caller waits — the exact window the re-read closes.
        refresh: () => Promise.resolve().then(() => { if (race) race(); }),
      },
    });

    await presponseRecorder.withRuntimeToken('tok', async () => {
      const call = async (query) => { const one = scopeCall(api, query); await one.done; return { status: one.res.status, body: one.body() }; };

      race = () => { sessions['sess-race'] = { ...session }; }; // a resumed session: same ids, new object
      assert.deepEqual(await call('agent_session_id=sess-race'), { status: 409, body: { ok: false, error: 'stale_identity' } });

      sessions['sess-race'] = session;
      race = () => { session.sessionToken = 'prov-relinked'; }; // the provider id moved under us
      assert.deepEqual(await call('agent_session_id=sess-race'), { status: 409, body: { ok: false, error: 'stale_identity' } });

      // Both refusals are recorded as the existing stale-identity verdict and nothing else.
      assert.deepEqual(diagnostics.map((row) => row.details), [{ ok: false, reason: 'stale_identity' }, { ok: false, reason: 'stale_identity' }]);
    });
  });

  test('a hung refresh releases every caller at the bounded wait, shares ONE attempt, and leaks no timer', async () => {
    const session = presponseRecorder.claudeSession({ id: 'sess-hung', sessionToken: 'prov-hung', cwd: '/repo/hung' });
    const clock = presponseRecorder.fakeClock();
    const refreshed = [];
    const api = configureScopeSeam({
      getSession: (id) => (id === session.id ? session : null),
      findLiveSessionByAnyId: (id) => (id === session.id ? session : null),
      runtime: {
        describeSession: () => null,
        refresh: (candidate) => { refreshed.push(candidate); return new Promise(() => {}); }, // never settles
      },
      clock,
    });

    await presponseRecorder.withRuntimeToken('tok', async () => {
      const first = scopeCall(api, 'agent_session_id=sess-hung');
      const second = scopeCall(api, 'agent_session_id=sess-hung');
      await S.flush();
      assert.equal(first.res.writableEnded, false, 'the caller waits for the bounded preparation');
      assert.equal(second.res.writableEnded, false);
      assert.equal(refreshed.length, 1, 'two concurrent callers share the SAME single-flight refresh');
      assert.equal(clock.pending(), 1, 'exactly one preparation timer is armed');

      clock.advance(500); // the caller\'s budget: half the Memda CTM scope read\'s 1000 ms
      await first.done;
      await second.done;
      assert.equal(clock.pending(), 0, 'the timer is cleared, never leaked and never re-armed');
      for (const one of [first, second]) {
        assert.equal(one.res.status, 200, one.res.body);
        assert.equal(one.body().repository_id, null, 'fail open: the repository stays unresolved, the answer still goes out');
      }

      // No self-restart: an expired wait must not keep the work (or a timer) alive behind the caller.
      clock.advance(10 * 60 * 1000);
      assert.equal(clock.pending(), 0);
      assert.equal(refreshed.length, 1, 'the bounded wait never restarts the refresh on its own');
    });
  });

  test('the broker path prepares BEFORE the private read, and an invalid claim primes nothing', async () => {
    // The fresh-session path end to end: the trusted hook posts a claim, and the identity the recall and its
    // receipt are built from is the one that exists AFTER the bounded preparation wait.
    const session = presponseRecorder.claudeSession({ id: 'sess-turn', sessionToken: 'prov-turn', cwd: '/repo/turn' });
    const prepared = [];
    let ready = false;
    const deliveries = [];
    const api = require('../../lib/api/agent-memory');
    api.configure({
      clock: presponseRecorder.fakeClock(),
      getSession: (id) => (id === session.id ? session : null),
      // Unresolved until the seam runs — exactly a fresh session whose workspace epoch is still landing.
      getRepositoryIdentity: () => (ready ? '/repo/turn-canonical' : null),
      prepareRepositoryIdentity: (candidate) => { prepared.push(candidate); ready = true; return Promise.resolve(); },
      recordDelivery: (record) => deliveries.push({ repository_id: record.repository_id, outcome: record.outcome }),
      recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: ['k1'] }),
    });
    const post = async (claim) => presponseRecorder.withRuntimeToken('tok', async () => {
      const req = presponseRecorder.jsonRequest(claim, S.bearer('tok'));
      const res = presponseRecorder.socketResponse();
      api.handleContext(req, res);
      req.send();
      await res.ended;
      return { status: res.status, body: JSON.parse(res.body) };
    });

    const ok = await post(presponseRecorder.claim({ ctm_session_id: 'sess-turn', provider_session_id: 'prov-turn' }));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, 'ok');
    assert.deepEqual(deliveries, [{ repository_id: '/repo/turn-canonical', outcome: 'selected' }],
      'the retrieval and its receipt are built from the repository the preparation established');
    assert.deepEqual(prepared, [session], 'prepared once, for the claimed session object');

    // An invalid claim — here another provider id — is refused exactly as before and primes nothing.
    prepared.length = 0;
    ready = false;
    deliveries.length = 0;
    const mismatch = await post(presponseRecorder.claim({ ctm_session_id: 'sess-turn', provider_session_id: 'prov-other' }));
    assert.equal(mismatch.status, 403);
    assert.equal(mismatch.body.reason, 'identity_mismatch');
    assert.deepEqual(prepared, [], 'an unproved claim never primes repository work');
    assert.deepEqual(deliveries, []);
  });

  test('a preparation that throws or rejects leaves the caller on the ordinary path', async () => {
    const session = presponseRecorder.claudeSession({ id: 'sess-bad', sessionToken: 'prov-bad', cwd: '/repo/bad' });
    for (const [name, refresh] of [
      ['synchronous throw', () => { throw new Error('PRIVATE-REFRESH-THROW'); }],
      ['rejected promise', () => Promise.reject(new Error('PRIVATE-REFRESH-REJECTION'))],
    ]) {
      const api = configureScopeSeam({
        getSession: (id) => (id === session.id ? session : null),
        findLiveSessionByAnyId: (id) => (id === session.id ? session : null),
        runtime: { describeSession: () => null, refresh },
        clock: presponseRecorder.fakeClock(),
      });
      await presponseRecorder.withRuntimeToken('tok', async () => {
        const one = scopeCall(api, 'agent_session_id=sess-bad');
        await one.done;
        assert.equal(one.res.status, 200, `${name}: ${one.res.body}`);
        assert.equal(one.body().repository_id, null, name);
        assert.equal(one.body().ok, true, name);
        assert.equal(one.res.body.includes('PRIVATE-REFRESH'), false, 'no private error text reaches the wire');
      });
      // A rejection that nobody handled would be reported by the runner as an unhandled rejection here.
      await S.flush();
      await S.flush();
    }
  });

  test('the helper releases CALLERS at the bounded wait, holds the reservation until the work really settles', async () => {
    const { createRepositoryPreparation, MAX_PENDING_PREPARATIONS, PREPARE_TIMEOUT_MS } = require('../../lib/agent-memory-bootstrap');
    assert.ok(Number.isSafeInteger(MAX_PENDING_PREPARATIONS) && MAX_PENDING_PREPARATIONS > 0);
    assert.ok(PREPARE_TIMEOUT_MS <= 500, 'the wait reserves at least half of the 1000 ms scope-read budget');

    const started = [];
    const clock = presponseRecorder.fakeClock();
    const preparation = createRepositoryPreparation({
      // No descriptor is ever established, so every call is a fresh candidate for preparation.
      runtime: { describeSession: () => null, refresh: (session) => { started.push(session); return new Promise(() => {}); } },
      clock,
    });
    const first = { id: 'sess-a', cwd: '/repo/a' };
    const sharedA = preparation.prepare(first);
    const sharedB = preparation.prepare(first);
    assert.equal(sharedA, sharedB, 'callers sharing one session object await the SAME wait');
    assert.equal(started.length, 1);

    // The bounded wait releases every caller of that session — but the reservation is held, so the SAME
    // session never launches a second refresh behind them.
    clock.advance(PREPARE_TIMEOUT_MS);
    await sharedA;
    await sharedB;
    assert.equal(clock.pending(), 0, 'no timer is left armed');
    assert.equal(preparation.prepare(first), sharedA, 'a later caller joins the same (already released) wait');
    assert.equal(started.length, 1, 'a hung refresh is never restarted, however many callers arrive');

    // The cap counts ACTUAL outstanding work: the hung slot keeps its reservation, so the 129th session
    // is refused while that work is still outstanding.
    for (let i = 0; i < MAX_PENDING_PREPARATIONS + 8; i += 1) {
      preparation.prepare({ id: `sess-${i}`, cwd: `/repo/${i}` });
    }
    assert.equal(started.length, MAX_PENDING_PREPARATIONS, 'never more than the cap of outstanding work');

    // A ready descriptor is never prepared at all, and a session with no stored location is not either.
    let ready = false;
    const noop = createRepositoryPreparation({
      runtime: { describeSession: (session) => (ready ? { repo: '/repo/r' } : null), refresh: () => { started.push('unexpected'); return Promise.resolve(); } },
      clock: presponseRecorder.fakeClock(),
    });
    ready = true;
    await noop.prepare({ id: 'sess-ready', cwd: '/repo/r' });
    await noop.prepare({ id: 'sess-nocwd' });
    await noop.prepare(null);
    assert.equal(started.length, MAX_PENDING_PREPARATIONS, 'a ready descriptor, a missing location and a non-session start no work');
  });

  test('a settled refresh frees its slot, and the bounded wait never outlives it', async () => {
    const { createRepositoryPreparation, MAX_PENDING_PREPARATIONS } = require('../../lib/agent-memory-bootstrap');
    const clock = presponseRecorder.fakeClock();
    const started = [];
    const resolvers = new Map();
    const preparation = createRepositoryPreparation({
      runtime: {
        describeSession: () => null,
        refresh: (session) => {
          started.push(session);
          return new Promise((resolve) => { resolvers.set(session, resolve); });
        },
      },
      clock,
    });
    // Fill the cap with outstanding work, then prove a new session is refused...
    const holders = [];
    for (let i = 0; i < MAX_PENDING_PREPARATIONS; i += 1) holders.push({ id: `sess-hold-${i}`, cwd: `/repo/hold/${i}` });
    for (const session of holders) preparation.prepare(session);
    assert.equal(started.length, MAX_PENDING_PREPARATIONS);
    const extra = { id: 'sess-extra', cwd: '/repo/extra' };
    preparation.prepare(extra);
    assert.equal(started.length, MAX_PENDING_PREPARATIONS, 'at capacity a caller proceeds unresolved instead of queueing more work');

    // ...and once ONE underlying refresh settles, exactly its slot is free again.
    resolvers.get(holders[0])();
    await S.flush();
    preparation.prepare(extra);
    assert.equal(started.length, MAX_PENDING_PREPARATIONS + 1, 'the settled reservation is released');
    assert.equal(started.filter((session) => session === extra).length, 1, 'and the refused caller starts its own work only then');
  });
}

module.exports = { registerIngressRepositoryRecoveryCases };
