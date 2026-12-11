'use strict';

/*
 * Of:
 * `createLeadLaunchRecordReconciler` — the rules that make the durable launch record
 * (`session_lead_route` / `session_lead_token`, `session_lead_effort`) follow the LIVE process after
 * every committed `completed-turn` observation.
 *
 * Both collaborators are injected, so the whole contract is testable here with no DB, no runtime and
 * no filesystem: reads are in-memory rows, writes are recorded calls, `diagnostic` is an array.
 * This module also owns the projection (`liveProcessRoute`) and the call-site entry point
 * (`reconcileTurn`), so the runtime's commit branch stays a single statement and the runtime file does
 * not grow past its freeze.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createLeadLaunchRecordReconciler, liveProcessRoute } = require('../lib/lead-launch-record-reconcile');
const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');

const RECONCILED = 'lead-launch-record-reconciled';
const RECONCILE_FAILED = 'lead-launch-record-reconcile-failed';
const SESSION = 'id';

// The observation SHAPE the Claude transcript decoder emits for a completed turn
// (lib/coding-session-model-adapters.js:49-61, :104-118).
function turnOf(value, effort, kind = 'completed-turn') {
  return {
    ctmSessionId: SESSION, agentType: 'claude', providerSessionId: `${SESSION}-provider`,
    processGeneration: 44, kind, value, providerId: null, selectionKind: 'concrete',
    effort, source: 'transcript:turn', observedAtMs: 1000, sourceRevision: null, outcome: 'completed',
  };
}

function inputOf(over = {}) {
  return {
    ctmSessionId: SESSION, agentType: 'claude', processGeneration: 44, processRoute: null,
    // The live process spawned BEFORE the turn below (observedAtMs 1000), so the effort rule has its
    // Proof by default; flips this on purpose.
    processStartedAtMs: 500,
    observation: turnOf('claude-opus-5-5', 'medium'), ...over,
  };
}

// The same turn, observed at another wall-clock time (did THIS process serve it?).
function observedAt(ms) { return { ...turnOf('claude-opus-5-5', 'medium'), observedAtMs: ms }; }

/*
 * The fake durable record + the four writes. `route`/`effort` are the rows the reconciler reads;
 * `writes` is every mutation the reconciler performed (in order), so "no writes happened" is a plain
 * array check rather than an inference from the row state.
 */
function harness({ route = null, effort = null, pending = false, hooks = {} } = {}) {
  const state = {
    route: route ? { ...route } : null,
    effort: effort ? { ...effort } : null,
    writes: [], diagnostics: [],
  };
  const deps = {
    getSessionLeadRoute: () => state.route,
    deleteLeadRoute: (id) => {
      state.writes.push({ op: 'deleteLeadRoute', id });
      state.route = null;
    },
    getSessionLeadEffort: () => state.effort,
    setSessionLeadEffort: (id, agent, value) => {
      state.writes.push({ op: 'setSessionLeadEffort', id, agent, value });
      if (state.effort) state.effort = { ...state.effort, effort: value };
    },
    hasPendingSwitch: () => pending,
    diagnostic: (id, code, detail) => state.diagnostics.push({ id, code, detail }),
    ...hooks,
  };
  return { state, deps, reconciler: createLeadLaunchRecordReconciler(deps) };
}

const codes = (state) => state.diagnostics.map((d) => d.code);
const writesOf = (state, op) => state.writes.filter((w) => w.op === op);

describe('lead-launch-record-reconcile: the route rule (2a2/2a3)', () => {
  it('a native process deletes a stale route row and reports one reconciled diagnostic', () => {
    const h = harness({ route: { route_id: 'portkey-int', model: 'deepseek-v4p1-flash', process_generation: 37 } });
    const result = h.reconciler.reconcile(inputOf());

    assert.deepEqual(result, { changed: true, actions: ['route_deleted'] });
    assert.equal(writesOf(h.state, 'deleteLeadRoute').length, 1, 'the route (and its token) row is removed once');
    assert.deepEqual(writesOf(h.state, 'deleteLeadRoute')[0], { op: 'deleteLeadRoute', id: SESSION });
    assert.equal(h.state.route, null);
    // The route rule alone is not an effort write: no effort row exists, so none is created.
    assert.deepEqual(writesOf(h.state, 'setSessionLeadEffort'), []);
    assert.deepEqual(codes(h.state), [RECONCILED]);
    assert.deepEqual(h.state.diagnostics[0].detail.actions, ['route_deleted']);
    assert.equal(h.state.diagnostics[0].detail.processGeneration, 44);
    assert.equal(h.state.diagnostics[0].detail.model, 'claude-opus-5-5');
  });

  it('a stale route row plus an effort drift reports both actions', () => {
    const h = harness({
      route: { route_id: 'portkey-int', model: 'deepseek-v4p1-flash', process_generation: 37 },
      effort: { effort: 'xhigh' },
    });
    const result = h.reconciler.reconcile(inputOf());
    assert.deepEqual(result, { changed: true, actions: ['route_deleted', 'effort_set'] });
    assert.deepEqual(h.state.diagnostics[0].detail.actions, ['route_deleted', 'effort_set']);
  });

  it('a row written for THIS or a NEWER process is never touched', () => {
    for (const process_generation of [44, 45]) {
      const h = harness({ route: { route_id: 'r', model: 'm', process_generation } });
      const result = h.reconciler.reconcile(inputOf());
      assert.deepEqual(result, { changed: false, actions: [], skipped: 'no_drift' }, `generation ${process_generation}`);
      assert.deepEqual(h.state.writes, [], `generation ${process_generation}`);
      assert.deepEqual(codes(h.state), [], `generation ${process_generation}`);
    }
  });

  it('processRoute undefined skips the route rule but still applies the effort rule', () => {
    const h = harness({
      route: { route_id: 'r', model: 'm', process_generation: 1 },
      effort: { effort: 'xhigh' },
    });
    const result = h.reconciler.reconcile(inputOf({ processRoute: undefined }));

    assert.deepEqual(result, { changed: true, actions: ['effort_set'] });
    assert.deepEqual(writesOf(h.state, 'deleteLeadRoute'), [], 'unknown route provenance never deletes a row');
    assert.notEqual(h.state.route, null, 'the route row survives an unknown process route');
    assert.deepEqual(writesOf(h.state, 'setSessionLeadEffort')[0], { op: 'setSessionLeadEffort', id: SESSION, agent: 'claude', value: 'medium' });
  });

  it('a routed process (a non-null projection) never runs the route rule', () => {
    const h = harness({ route: { route_id: 'r', model: 'm', process_generation: 1 } });
    const result = h.reconciler.reconcile(inputOf({ processRoute: { route_id: 'r', model: 'm' } }));
    assert.deepEqual(result, { changed: false, actions: [], skipped: 'no_drift' });
    assert.deepEqual(h.state.writes, []);
  });

  it('a null process_generation is an older, unstamped row and is stale', () => {
    const h = harness({ route: { route_id: 'r', model: 'm', process_generation: null } });
    assert.deepEqual(h.reconciler.reconcile(inputOf()).actions, ['route_deleted']);
  });
});

describe('lead-launch-record-reconcile: the effort rule', () => {
  it('an observed effort that differs from the existing row is written lower-cased', () => {
    const h = harness({ effort: { effort: 'xhigh' } });
    const result = h.reconciler.reconcile(inputOf({ processRoute: null, observation: turnOf('claude-opus-5-5', 'MEDIUM ') }));

    assert.deepEqual(result, { changed: true, actions: ['effort_set'] });
    assert.deepEqual(writesOf(h.state, 'setSessionLeadEffort'), [{ op: 'setSessionLeadEffort', id: SESSION, agent: 'claude', value: 'medium' }]);
    assert.equal(h.state.effort.effort, 'medium');
  });

  it('a matching effort writes nothing and reports no_drift', () => {
    const h = harness({ effort: { effort: 'medium' } });
    assert.deepEqual(h.reconciler.reconcile(inputOf()), { changed: false, actions: [], skipped: 'no_drift' });
    assert.deepEqual(h.state.writes, []);
    assert.deepEqual(codes(h.state), []);
  });

  it('with no effort row nothing is set (the CLI default owns that case)', () => {
    const h = harness({ effort: null });
    assert.deepEqual(h.reconciler.reconcile(inputOf()), { changed: false, actions: [], skipped: 'no_drift' });
    assert.deepEqual(h.state.writes, []);
  });

  it('an unobserved (null / blank / non-string) effort writes nothing', () => {
    for (const effort of [null, '', '   ', 5]) {
      const h = harness({ effort: { effort: 'xhigh' } });
      assert.deepEqual(h.reconciler.reconcile(inputOf({ observation: turnOf('claude-opus-5-5', effort) })),
        { changed: false, actions: [], skipped: 'no_drift' }, `effort ${JSON.stringify(effort)}`);
      assert.deepEqual(h.state.writes, [], `effort ${JSON.stringify(effort)}`);
    }
  });
});

describe('lead-launch-record-reconcile: only THIS process\'s turn speaks for the effort row', () => {
  /*
   * After a relaunch, the transcript's last turn — written by the PREVIOUS process — is committed
   * to the new owner's ledger before the new process has answered anything. That turn must not copy its
   * effort onto the new process (an old turn resolved for one model bound to a different process).
   */
  it('a turn observed BEFORE this process started writes nothing', () => {
    const h = harness({ effort: { effort: 'xhigh' } });
    assert.deepEqual(h.reconciler.reconcile(inputOf({ processStartedAtMs: 1000, observation: observedAt(900) })),
      { changed: false, actions: [], skipped: 'no_drift' });
    assert.deepEqual(h.state.writes, []);
    assert.deepEqual(h.state.effort, { effort: 'xhigh' }, 'the previous process\'s turn left the row alone');
    assert.deepEqual(codes(h.state), [], 'a skipped older turn is not drift, so nothing is reported');
  });

  it('the very same input with a turn observed AFTER the start does write', () => {
    const h = harness({ effort: { effort: 'xhigh' } });
    assert.deepEqual(h.reconciler.reconcile(inputOf({ processStartedAtMs: 1000, observation: observedAt(1100) })),
      { changed: true, actions: ['effort_set'] });
    assert.deepEqual(writesOf(h.state, 'setSessionLeadEffort'),
      [{ op: 'setSessionLeadEffort', id: SESSION, agent: 'claude', value: 'medium' }]);
  });

  it('a turn observed exactly at the start counts as this process\'s own', () => {
    const h = harness({ effort: { effort: 'xhigh' } });
    assert.deepEqual(h.reconciler.reconcile(inputOf({ processStartedAtMs: 1000, observation: observedAt(1000) })),
      { changed: true, actions: ['effort_set'] });
  });

  it('a process that cannot say when it started skips the effort rule but the route rule still deletes', () => {
    for (const unknown of [null, undefined, NaN, '1000']) {
      const h = harness({ effort: { effort: 'xhigh' }, route: { route_id: 'r', model: 'm', process_generation: 37 } });
      assert.deepEqual(h.reconciler.reconcile(inputOf({ processStartedAtMs: unknown })),
        { changed: true, actions: ['route_deleted'] }, `processStartedAtMs ${JSON.stringify(unknown)}`);
      assert.deepEqual(writesOf(h.state, 'setSessionLeadEffort'), [], `no effort write for ${JSON.stringify(unknown)}`);
      assert.equal(h.state.route, null, 'the native route rule is independent of the spawn stamp');
    }
  });

  it('a turn with no usable observedAtMs cannot prove itself either', () => {
    for (const observedAtMs of [undefined, null, 'yesterday', NaN]) {
      const h = harness({ effort: { effort: 'xhigh' } });
      assert.deepEqual(h.reconciler.reconcile(inputOf({ processStartedAtMs: 1000, observation: { ...turnOf('claude-opus-5-5', 'medium'), observedAtMs } })),
        { changed: false, actions: [], skipped: 'no_drift' }, `observedAtMs ${JSON.stringify(observedAtMs)}`);
      assert.deepEqual(h.state.writes, [], `observedAtMs ${JSON.stringify(observedAtMs)}`);
    }
  });
});

describe('lead-launch-record-reconcile: the guards', () => {
  it('a pending switch performs no writes at all', () => {
    const h = harness({
      pending: true,
      route: { route_id: 'r', model: 'm', process_generation: 1 },
      effort: { effort: 'xhigh' },
    });
    const result = h.reconciler.reconcile(inputOf());

    assert.deepEqual(result, { changed: false, actions: [], skipped: 'switch_pending' });
    assert.deepEqual(h.state.writes, []);
    assert.deepEqual(codes(h.state), []);
    assert.notEqual(h.state.route, null);
    assert.equal(h.state.effort.effort, 'xhigh');
  });

  it('a non-Claude owner is skipped before any read', () => {
    for (const agentType of ['codex', 'opencode', 'dsh', 'gemini']) {
      const h = harness({ route: { route_id: 'r', model: 'm', process_generation: 1 } });
      assert.deepEqual(h.reconciler.reconcile(inputOf({ agentType })), { changed: false, actions: [], skipped: 'not_claude' }, agentType);
      assert.deepEqual(h.state.writes, []);
    }
  });

  it('selection and failed-turn observations are skipped', () => {
    for (const kind of ['selection', 'failed-turn', 'resolved', undefined]) {
      const h = harness({ route: { route_id: 'r', model: 'm', process_generation: 1 }, effort: { effort: 'xhigh' } });
      const observation = turnOf('claude-opus-5-5', 'medium', kind);
      if (kind === undefined) delete observation.kind;
      assert.deepEqual(h.reconciler.reconcile(inputOf({ observation })), { changed: false, actions: [], skipped: 'not_completed_turn' }, String(kind));
      assert.deepEqual(h.state.writes, []);
    }
  });

  it('a malformed input is skipped rather than thrown on', () => {
    const h = harness();
    assert.deepEqual(h.reconciler.reconcile(undefined), { changed: false, actions: [], skipped: 'not_claude' });
    assert.deepEqual(h.reconciler.reconcile(null), { changed: false, actions: [], skipped: 'not_claude' });
    assert.deepEqual(h.reconciler.reconcile(inputOf({ observation: null })), { changed: false, actions: [], skipped: 'not_completed_turn' });
  });
});

describe('lead-launch-record-reconcile: a failing store never escapes', () => {
  it('a synchronous throw is reported and reconcile still returns normally', () => {
    const h = harness({
      route: { route_id: 'r', model: 'm', process_generation: 1 },
      hooks: { deleteLeadRoute: () => { throw new Error('route store down'); } },
    });
    let result;
    assert.doesNotThrow(() => { result = h.reconciler.reconcile(inputOf()); });

    assert.deepEqual(result, { changed: false, actions: [], skipped: 'no_drift' }, 'a failed write is not an action');
    assert.deepEqual(codes(h.state), [RECONCILE_FAILED]);
    assert.equal(h.state.diagnostics[0].id, SESSION);
    assert.match(h.state.diagnostics[0].detail.message, /route store down/);
  });

  it('a rejected Promise is caught and reported after a tick', async () => {
    const h = harness({
      effort: { effort: 'xhigh' },
      hooks: { setSessionLeadEffort: () => Promise.reject(new Error('effort store down')) },
    });
    const result = h.reconciler.reconcile(inputOf());
    assert.deepEqual(result, { changed: true, actions: ['effort_set'] }, 'the write was issued; its failure lands later');
    assert.deepEqual(codes(h.state), [RECONCILED], 'nothing is reported synchronously');

    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(codes(h.state), [RECONCILED, RECONCILE_FAILED]);
    assert.match(h.state.diagnostics[1].detail.message, /effort store down/);
  });

  it('a throwing READ is reported and the other rule still runs', () => {
    const h = harness({
      effort: { effort: 'xhigh' },
      hooks: { getSessionLeadRoute: () => { throw new Error('route read failed'); } },
    });
    const result = h.reconciler.reconcile(inputOf());

    assert.deepEqual(result, { changed: true, actions: ['effort_set'] }, 'the effort rule is not abandoned');
    assert.deepEqual(codes(h.state), [RECONCILE_FAILED, RECONCILED]);
  });

  it('a failing hasPendingSwitch query is treated as pending (never write over a live switch)', () => {
    const h = harness({
      route: { route_id: 'r', model: 'm', process_generation: 1 },
      hooks: { hasPendingSwitch: () => { throw new Error('switch controller gone'); } },
    });
    assert.deepEqual(h.reconciler.reconcile(inputOf()), { changed: false, actions: [], skipped: 'switch_pending' });
    assert.deepEqual(h.state.writes, []);
    assert.deepEqual(codes(h.state), [RECONCILE_FAILED]);
  });

  it('a throwing diagnostic sink still does not escape reconcile', () => {
    const h = harness({ hooks: { diagnostic: () => { throw new Error('sink down'); } } });
    assert.doesNotThrow(() => h.reconciler.reconcile(inputOf({ effort: { effort: 'xhigh' } })));
  });
});

describe('liveProcessRoute: the predicate', () => {
  const owner = { ctmSessionId: SESSION, agentType: 'claude', providerSessionId: 'p', processGeneration: 7 };

  it('the projection of the owner generation is returned verbatim', () => {
    assert.equal(liveProcessRoute({ _modelProcessGeneration: 7, lead_route: null }, owner), null);
    const route = { route_id: 'r', model: 'm' };
    assert.deepEqual(liveProcessRoute({ _modelProcessGeneration: 7, lead_route: route }, owner), route);
  });

  it('a generation mismatch is undefined (unknown), never the row of another process', () => {
    assert.equal(liveProcessRoute({ _modelProcessGeneration: 8, lead_route: { route_id: 'r', model: 'm' } }, owner), undefined);
    assert.equal(liveProcessRoute({ _modelProcessGeneration: 6, lead_route: null }, owner), undefined);
    assert.equal(liveProcessRoute({ lead_route: null }, owner), undefined);
    assert.equal(liveProcessRoute(undefined, owner), undefined);
  });

  it('generation 0 is a legitimate generation', () => {
    const zero = { ...owner, processGeneration: 0 };
    assert.equal(liveProcessRoute({ _modelProcessGeneration: 0, lead_route: null }, zero), null);
  });

  it('a missing lead_route field on a matching generation reads native (null)', () => {
    assert.equal(liveProcessRoute({ _modelProcessGeneration: 7 }, owner), null);
  });
});

describe('lead-launch-record-reconcile: 50 interleaved observations', () => {
  /*
   * The abuse harness. Each round re-seeds the durable row an OLDER process left behind (generation
   * n-1) plus an effort row, then reconciles one observation: even indices are a NATIVE process
   * (processRoute null), odd indices a ROUTED one; every 3rd call has a switch pending; the route
   * store throws on every 7th delete call. Nothing here may throw, and no round with a pending switch
   * may write.
   */
  it('never throws, never writes while a switch is pending, and converges on the last real observation', async () => {
    let route = null; let effort = null; let deleteCalls = 0; let pendingNow = false;
    const writes = []; const diagnostics = []; const rounds = [];
    const reconciler = createLeadLaunchRecordReconciler({
      getSessionLeadRoute: () => route,
      deleteLeadRoute: () => {
        deleteCalls += 1;
        if (deleteCalls % 7 === 0) throw new Error(`route store down (call ${deleteCalls})`);
        writes.push({ round: rounds.length, op: 'deleteLeadRoute' });
        route = null;
      },
      getSessionLeadEffort: () => effort,
      setSessionLeadEffort: (id, agent, value) => { writes.push({ round: rounds.length, op: 'setSessionLeadEffort', value }); effort = { effort: value }; },
      hasPendingSwitch: () => pendingNow,
      diagnostic: (id, code, detail) => diagnostics.push({ id, code, detail }),
    });

    for (let i = 0; i < 50; i += 1) {
      const generation = i + 1;
      const pending = i % 3 === 2;
      pendingNow = pending;
      const processRoute = i % 2 === 0 ? { route_id: 'r', model: 'm' } : null;
      // The stale durable record an older process left behind, re-seeded before every round.
      route = { route_id: 'r', model: 'm', process_generation: generation - 1 };
      effort = { effort: 'xhigh' };
      const before = writes.length;
      let result;
      assert.doesNotThrow(() => { result = reconciler.reconcile(inputOf({ processGeneration: generation, processRoute })) }, `round ${i}`);
      if (pending) assert.equal(writes.length, before, `round ${i} wrote while a switch was pending`);
      rounds.push({ i, generation, pending, processRoute, result, rowWasOlder: true });
    }

    await new Promise((resolve) => setImmediate(resolve));

    // Every failure was reported, not swallowed — computed from the interleaving, not hardcoded.
    const native = rounds.filter((r) => !r.pending && r.processRoute === null);
    const settled = rounds.filter((r) => !r.pending);
    const failedDeletes = native.filter((_, k) => (k + 1) % 7 === 0).length;
    assert.ok(native.length === 17 && failedDeletes === 2 && settled.length === 34,
      `interleaving: ${native.length} native / ${failedDeletes} failing deletes / ${settled.length} settled rounds`);
    assert.equal(deleteCalls, native.length, 'one delete call per native, non-pending round');
    assert.equal(diagnostics.filter((d) => d.code === RECONCILE_FAILED).length, failedDeletes);
    assert.equal(diagnostics.filter((d) => d.code === RECONCILED).length, settled.length, 'every settled round changed something');
    assert.equal(writes.length, (native.length - failedDeletes) + settled.length, 'successful route deletes + effort writes');

    // The final state is decided by the last NON-PENDING observation that had a defined processRoute.
    const last = [...rounds].reverse().find((r) => !r.pending && r.processRoute !== undefined);
    assert.equal(last.i, 49, 'the last such round is the final one');
    assert.equal(last.processRoute, null, 'and it is native');
    assert.equal(last.rowWasOlder, true, 'with a row generation older than its process');
    assert.equal(route, null, 'absent, exactly because the last real observation was native and stale');

    // The iff, the other way: a routed process leaves the stale row alone.
    pendingNow = false;
    route = { route_id: 'r', model: 'm', process_generation: 1 };
    const routed = reconciler.reconcile(inputOf({ processGeneration: 50, processRoute: { route_id: 'r', model: 'm' } }));
    assert.deepEqual(routed, { changed: false, actions: [], skipped: 'no_drift' });
    assert.notEqual(route, null, 'a routed process never deletes the route row');
  });
});

describe('reconcileTurn: the call-site entry point the runtime uses', () => {
  /*
   * The runtime's commit branch is ONE statement (`…observeServed(owner, observation);
   * leadLaunchRecord.reconcileTurn(session, owner, observation);`) and has no try/catch of its own, so
   * the two values it must not compute for itself — the process route and the spawn stamp — are
   * derived here and asserted directly. `liveProcessRoute` is the exported half of that.
   */
  const owner = { ctmSessionId: SESSION, agentType: 'claude', providerSessionId: 'p', processGeneration: 7 };
  const SPAWN_MS = 1_700_000_000_000;
  const live = (over) => ({ _modelProcessGeneration: 7, _ptySpawnedAt: SPAWN_MS, lead_route: null, ...over });
  const turnAt = (ms) => ({ ...turnOf('claude-opus-5-5', 'medium'), observedAtMs: ms });

  it('liveProcessRoute reads the session, never owner.routeId — null native, the object when routed', () => {
    assert.equal(liveProcessRoute(live({ lead_route: null }), owner), null);
    const route = { route_id: 'r', model: 'm' };
    assert.deepEqual(liveProcessRoute(live({ lead_route: route }), owner), route);
    assert.equal(liveProcessRoute(live({}), owner), null, 'a session with no lead_route field at all reads native');
  });

  it('a generation that cannot be tied to this owner is undefined, using the runtime\'s exact rule', () => {
    const route = { route_id: 'r', model: 'm' };
    assert.equal(liveProcessRoute(live({ _modelProcessGeneration: 8, lead_route: route }), owner), undefined);
    assert.equal(liveProcessRoute(live({ _modelProcessGeneration: 6, lead_route: route }), owner), undefined);
    assert.equal(liveProcessRoute(live({ _modelProcessGeneration: undefined, lead_route: route }), owner), undefined);
    assert.equal(liveProcessRoute(live({ _modelProcessGeneration: -1, lead_route: route }), owner), undefined);
    assert.equal(liveProcessRoute(live({ _modelProcessGeneration: 7.5, lead_route: route }), owner), undefined);
    assert.deepEqual(liveProcessRoute(live({ _modelProcessGeneration: '7', lead_route: route }), owner), route,
      'the numeric-string generation the runtime accepts is mirrored');
    assert.equal(liveProcessRoute(live({ _modelProcessGeneration: 0, lead_route: null }), { ...owner, processGeneration: 0 }), null,
      'generation 0 is legitimate');
  });

  it('a native process deletes the stale row, and a foreign generation leaves it alone', () => {
    const native = harness({ route: { route_id: 'r', model: 'm', process_generation: 6 } });
    assert.deepEqual(native.reconciler.reconcileTurn(live(), owner, turnAt(SPAWN_MS + 1000)).actions, ['route_deleted']);
    assert.equal(native.state.route, null);

    const foreign = harness({ route: { route_id: 'r', model: 'm', process_generation: 6 }, effort: { effort: 'xhigh' } });
    assert.deepEqual(foreign.reconciler.reconcileTurn(live({ _modelProcessGeneration: 9 }), owner, turnAt(SPAWN_MS + 1000)),
      { changed: true, actions: ['effort_set'] }, 'the route rule is skipped, so only the effort rule moved');
    assert.notEqual(foreign.state.route, null, 'another process\'s row is never deleted');
  });

  it('processStartedAtMs is the session\'s own _ptySpawnedAt, so an older turn writes nothing', () => {
    const before = harness({ effort: { effort: 'xhigh' } });
    assert.deepEqual(before.reconciler.reconcileTurn(live(), owner, turnAt(SPAWN_MS - 1000)),
      { changed: false, actions: [], skipped: 'no_drift' }, 'the turn predates this process');
    assert.deepEqual(before.state.writes, []);

    const after = harness({ effort: { effort: 'xhigh' } });
    assert.deepEqual(after.reconciler.reconcileTurn(live(), owner, turnAt(SPAWN_MS + 1000)), { changed: true, actions: ['effort_set'] });

    const absent = harness({ effort: { effort: 'xhigh' } });
    assert.deepEqual(absent.reconciler.reconcileTurn(live({ _ptySpawnedAt: undefined }), owner, turnAt(SPAWN_MS + 1000)),
      { changed: false, actions: [], skipped: 'no_drift' }, 'no stamp on the session means unprovable');
  });

  it('a malformed owner is REPORTED, never thrown — the runtime has no try/catch of its own', () => {
    for (const bad of [undefined, null]) {
      const h = harness({ route: { route_id: 'r', model: 'm', process_generation: 6 } });
      let result;
      assert.doesNotThrow(() => { result = h.reconciler.reconcileTurn(live(), bad, turnAt(SPAWN_MS + 1000)); },
        `owner ${JSON.stringify(bad)}`);
      assert.deepEqual(result, { changed: false, actions: [], skipped: 'reconcile_failed' });
      assert.deepEqual(codes(h.state), [RECONCILE_FAILED]);
      assert.deepEqual(h.state.writes, []);
    }
  });
});

describe('the runtime call site: a committed turn reconciles the launch record', () => {
  /*
   * The one IMPURE half: `applyResultLocked`'s committed branch calls `reconcileTurn` next to
   * `launchModelPin.observeServed`. A minimal owner store stands in for the DB-owner worker, so the page
   * really reaches the committed branch and the injected reconciler sees the real arguments.
   */
  const SPAWNED_AT = 1_700_000_000_000; // this process's own `_ptySpawnedAt` (provider-process.js:1209)
  const TURN = {
    value: 'claude-opus-5-5', providerId: null, selectionKind: 'concrete', effort: 'medium',
    // A turn THIS process served: observed a minute after its own spawn.
    source: 'transcript:turn', observedAtMs: SPAWNED_AT + 60_000, sourceRevision: null,
  };
  const stateWith = (revision, lastCompletedTurn) => ({
    ctmSessionId: 's1', agentType: 'claude', providerSessionId: 's1', processGeneration: 1,
    revision, selection: null, resolved: null, lastCompletedTurn,
  });

  async function drive({ leadLaunchRecord, overrides = {} } = {}) {
    const live = { id: 's1', cmd: 'claude', _claudeSessionId: 's1', _modelProcessGeneration: 1, _ptySpawnedAt: SPAWNED_AT, ...overrides };
    const calls = []; const reported = [];
    const runtime = createCodingSessionModelRuntime({
      getSession: () => live,
      requestOwner: async (op) => {
        if (op === 'bindCodingSessionModelState') return { state: stateWith(0, null), revision: 0, changed: false };
        if (op === 'persistCodingSessionModelObservation') return { state: stateWith(1, TURN), revision: 1, changed: true };
        throw new Error(`unexpected owner op ${op}`);
      },
      leadLaunchRecord: leadLaunchRecord || { reconcileTurn: (session, owner, observation) => { calls.push({ session, owner, observation }); } },
      reportDiagnostic: (entry) => reported.push(entry),
    });
    const owner = runtime.snapshot(live, 'claude');
    const observation = { ...owner, kind: 'completed-turn', ...TURN, outcome: 'completed' };
    await runtime.applyResult(live, { id: 's1', owner, observations: [observation] });
    return { calls, reported, owner, observation, live };
  }

  it('calls reconcileTurn once per committed turn, with the live session, the owner and the observation', async () => {
    const { calls, owner, observation, live } = await drive();

    assert.equal(calls.length, 1, 'the committed branch reconciles exactly once');
    assert.equal(calls[0].session, live, 'the live session object, by identity — reconcileTurn derives the route and the stamp from it');
    assert.equal(calls[0].owner, owner, 'the owner tuple, by identity');
    assert.equal(calls[0].observation, observation, 'the committed observation, by identity');
  });

  it('the REAL reconciler wired here reconciles the durable record end to end', async () => {
    const h = harness({
      route: { route_id: 'portkey-int', model: 'deepseek-v4p1-flash', process_generation: 0 },
      effort: { effort: 'xhigh' },
    });
    const { reported } = await drive({ leadLaunchRecord: h.reconciler });

    assert.deepEqual(h.state.writes.map((w) => w.op), ['deleteLeadRoute', 'setSessionLeadEffort']);
    assert.equal(h.state.route, null, 'the stale gateway row the live native process outlived is gone');
    assert.equal(h.state.effort.effort, 'medium');
    assert.deepEqual(codes(h.state), [RECONCILED]);
    assert.deepEqual(reported, [], 'nothing was reported: the reconciliation succeeded');
  });

  it('a failure inside the reconciler is REPORTED and never escapes the apply loop', async () => {
    const h = harness({
      effort: { effort: 'xhigh' },
      hooks: { getSessionLeadRoute: () => { throw new Error('route store down'); } },
    });
    const { reported } = await drive({ leadLaunchRecord: h.reconciler });

    assert.deepEqual(codes(h.state), [RECONCILE_FAILED, RECONCILED],
      'the failure is reported through the reconciler\'s own sink, and the effort rule still ran');
    assert.deepEqual(writesOf(h.state, 'setSessionLeadEffort').map((w) => w.value), ['medium']);
    assert.deepEqual(reported, [], 'the runtime never had to catch anything — applyResult completed normally');
  });
});
