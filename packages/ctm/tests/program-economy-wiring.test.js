'use strict';

// @test-inputs: ../lib/program/economy-wiring.js ../lib/storage/delegate-pref-mirror-store.js ../lib/worker-admission.js ../lib/program/lane-model.js ../lib/program/lane-model-rules.js ../lib/api/programs.js ../lib/api/programs/parts/03-register.js ../lib/program/escalation.js ../lib/lead-model-switch/ ./helpers/claude-model-truth-harness.js

// The production wiring of the three program deps — the stored WORKER delegate default (the economy
// model), the route health verdict, and the lead-model switch adapter.
//
// Tier: unit. No port, no child process, no process.env write, no fs. The boot scope `S` is a fake:
// a fake delegate mirror (the `fold` row shape lib/storage/delegate-pref-mirror-store.js returns) and
// a fake lead-model service (the `options`/`request` pair lib/lead-model-switch-runtime.js exposes).
// ONE test drives the REAL lib/worker-admission.js, because "use that same source" is the claim.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const workerAdmission = require('../lib/worker-admission');
const { ensureDelegatePrefMirrorSchema } = require('../lib/migrations/v48-delegate-pref-mirror');
const { createDelegatePrefMirrorStore } = require('../lib/storage/delegate-pref-mirror-store');
const { buildEconomyDeps, routeIsServable, switchLeadSessionModel, ROUTING_RECALL_DEADLINE_MS } = require('../lib/program/economy-wiring');
// The tree's own layout, never re-spelled (tools/lib-repo-layout.js#projectDirs): the oss export moves
// `packages/ctm/` -> `packages/ctm/`, so a literal directory name is stale there.
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;

// A real admission hold is process-wide in-memory state; clear it so this file never leaks one.
test.after(() => { workerAdmission._reset(); });

// The mirror row shape: `fold` answers the DEFAULT rung (no session id) with `effective` + `mirrored_at`.
function fakeMirror(rowsByAgent) {
  return {
    folds: [],
    fold({ ctmSessionId, agent } = {}) {
      this.folds.push({ ctmSessionId, agent });
      const row = rowsByAgent[agent];
      if (!row) return null;
      return { effective: { ...row, source: Object.hasOwn(row, 'source') ? row.source : 'default' }, mirrored_at: '2026-11-06T00:00:00.000Z' };
    },
  };
}

function fakeAdmission(held) {
  const heldAliases = new Set(held);
  return { admit: (alias) => (heldAliases.has(alias) ? { ok: false, reason: 'quota_held', until: null } : { ok: true }) };
}

// The canonical owner tuple lib/lead-model-switch-runtime.js publishes as `expected_owner`.
const OWNER = Object.freeze({
  ctmSessionId: 'sess-lead', agentType: 'claude', providerSessionId: 'thread-1', processGeneration: 3,
});

// A fake `S.leadModelSwitch`: the options envelope carries the two switch preconditions, `request`
// records exactly what it was handed.
function fakeLeadModelSwitch({ status = 200, owner = OWNER, intentRevision = 7, requestResult, requestThrows = null, optionsThrows = null } = {}) {
  const calls = [];
  return {
    calls,
    options: async (sessionId) => {
      calls.push({ op: 'options', sessionId });
      if (optionsThrows) throw optionsThrows;
      return { status, body: { ok: true, expected_owner: owner, intent_revision: intentRevision } };
    },
    request: async (sessionId, body) => {
      calls.push({ op: 'request', sessionId, body });
      if (requestThrows) throw requestThrows;
      return requestResult === undefined ? { ok: true, request: { id: 'req-1', state: 'queued' } } : requestResult;
    },
  };
}

function depsFor(S, admission = fakeAdmission([])) {
  return buildEconomyDeps(S, { admission });
}

// --- delegateDefault: the stored per-agent WORKER default -----------------------------------

test('a ROUTED stored default is {model, route, lane}; a NATIVE one is {model, route:null, lane}', () => {
  const mirror = fakeMirror({
    claude: { lane: 'routed', model: 'example-model-flash', route_id: 'routed-example' },
    codex: { lane: 'native', model: 'example-gpt-model', route_id: '' },
  });
  const deps = depsFor({ dbModule: { delegatePrefMirror: mirror } });

  assert.deepEqual(deps.delegateDefault({ harness: 'claude-code' }), { model: 'example-model-flash', route: 'routed-example', lane: 'routed' },
    'the economy model is the stored routed default for this harness');
  assert.deepEqual(deps.delegateDefault({ harness: 'codex-cli' }), { model: 'example-gpt-model', route: null, lane: 'native' },
    'a native stored pick names no provider row, so the rule\'s `economy_route_native` refusal fires (the lane token rides along so the refusal can name the row)');
  // The DEFAULT rung, never a session pick: no session id is ever handed to the mirror.
  assert.deepEqual(mirror.folds, [{ ctmSessionId: undefined, agent: 'claude' }, { ctmSessionId: undefined, agent: 'codex' }]);
});

test('both production call shapes work — a bare harness string and {harness}', () => {
  const mirror = fakeMirror({ claude: { lane: 'routed', model: 'm1', route_id: 'r1' } });
  const deps = depsFor({ dbModule: { delegatePrefMirror: mirror } });
  // lib/program/lane-create.js:260 and lib/program/program-ops.js:338 call it with a bare string.
  assert.deepEqual(deps.delegateDefault('claude-code'), { model: 'm1', route: 'r1', lane: 'routed' });
  assert.deepEqual(deps.delegateDefault({ harness: 'claude-code' }), { model: 'm1', route: 'r1', lane: 'routed' });
});

test('a missing, unknown-harness or inherit default is null (no economy model)', () => {
  const empty = depsFor({ dbModule: { delegatePrefMirror: fakeMirror({}) } });
  assert.equal(empty.delegateDefault({ harness: 'claude-code' }), null, 'no row -> no default');
  assert.equal(empty.delegateDefault({ harness: 'opencode' }), null, 'only the two program harnesses map to an agent');
  assert.equal(empty.delegateDefault(undefined), null);
  assert.equal(empty.delegateDefault({}), null);

  const noStore = depsFor({});
  assert.equal(noStore.delegateDefault('claude-code'), null, 'no mirror at all is the same safe null');

  // `inherit` names no economy model of its own; an empty model is equally unusable.
  for (const lane of ['inherit', 'weird']) {
    const mirror = fakeMirror({ claude: { lane, model: 'whatever', route_id: 'r' } });
    assert.equal(depsFor({ dbModule: { delegatePrefMirror: mirror } }).delegateDefault('claude-code'), null, `lane ${lane}`);
  }
  const blank = fakeMirror({ claude: { lane: 'routed', model: '   ', route_id: 'r' } });
  assert.equal(depsFor({ dbModule: { delegatePrefMirror: blank } }).delegateDefault('claude-code'), null, 'a blank model is no model');
});

test('a mirror read that throws fails SAFE to null (never a thrown lane create)', () => {
  const throwing = { fold() { throw new Error('torn mirror'); } };
  assert.equal(depsFor({ dbModule: { delegatePrefMirror: throwing } }).delegateDefault('claude-code'), null);
  // A dbModule getter that throws is the same safe null.
  const apoplectic = { get dbModule() { throw new Error('no db'); } };
  assert.equal(depsFor(apoplectic).delegateDefault('claude-code'), null);
});

// --- routeHealth: the delegation admission verdict -------------------------------------------------

test('routeHealth mirrors lib/worker-admission#admit — {ok:true} healthy, every hold sick', () => {
  const deps = depsFor({}, fakeAdmission(['held-route']));
  assert.equal(deps.routeHealth('held-route'), false, 'a provider-sourced hold (quota/429) is not servable');
  assert.equal(deps.routeHealth('free-route'), true);
  assert.equal(deps.routeHealth(''), false, 'an unnamed route is never healthy');
  assert.equal(deps.routeHealth(null), false);
  assert.equal(deps.routeHealth(undefined), false);
});

test('a routeHealth read that throws fails CLOSED (false), never open', () => {
  const deps = depsFor({}, { admit() { throw new Error('admission exploded'); } });
  assert.equal(deps.routeHealth('r1'), false);
  assert.equal(routeIsServable({ admit() { throw new Error('x'); } }, 'r1'), false);
  assert.equal(routeIsServable(null, 'r1'), false);
  assert.equal(routeIsServable({ admit: null }, 'r1'), false);
});

test('with no seam injected, routeHealth reads the REAL worker-admission singleton', () => {
  const alias = 'program-economy-wiring-test-route';
  const deps = buildEconomyDeps({}); // production shape: buildEconomyDeps(S), no overrides
  assert.equal(deps.routeHealth(alias), true, 'a route nobody reported a hold for is servable');
  workerAdmission.onWorkerEnd(alias, { class: 'quota', retry_after_ms: 60_000, http_status: 429 });
  assert.equal(deps.routeHealth(alias), false, 'the SAME source a delegation launch refuses on now says no');
  assert.equal(workerAdmission.admit(alias).reason, 'quota_held');
});

// --- switchLeadModel: the park + relaunch entry, with its preconditions ---------------------

test('switchLeadModel forwards the exact argument shape into the switch entry', async () => {
  const service = fakeLeadModelSwitch();
  const deps = depsFor({ leadModelSwitch: service });
  const result = await deps.switchLeadModel({
    sessionId: 'sess-lead', model: 'claude-opus-4-5', route: 'routed-opus', effort: 'high', reason: 'economy_stalled',
  });

  assert.deepEqual(result, { ok: true, request: { id: 'req-1', state: 'queued' } }, 'the entry result is passed through');
  assert.deepEqual(service.calls.map((c) => c.op), ['options', 'request'], 'the preconditions are read, then the switch');
  assert.equal(service.calls[0].sessionId, 'sess-lead');
  const { sessionId, body } = service.calls[1];
  assert.equal(sessionId, 'sess-lead');
  assert.deepEqual(Object.keys(body).sort(), [
    'client_request_id', 'effort', 'expected_intent_revision', 'expected_owner', 'model_id', 'route_id', 'scope',
  ], 'exactly the entry ACTION_KEYS — an extra key would be refused model_preconditions_invalid');
  assert.equal(body.scope, 'session');
  assert.equal(body.model_id, 'claude-opus-4-5');
  assert.equal(body.route_id, 'routed-opus');
  assert.equal(body.effort, 'high');
  assert.deepEqual(body.expected_owner, OWNER, 'the owner the options envelope published, verbatim');
  assert.equal(body.expected_intent_revision, 7);
  // `reason` has no field in the entry's accepted key set: it stays with the caller (the lane row).
  assert.equal(Object.hasOwn(body, 'reason'), false);
});

test('a native switch omits route/effort instead of inventing them', async () => {
  const service = fakeLeadModelSwitch();
  const deps = depsFor({ leadModelSwitch: service });
  await deps.switchLeadModel({ sessionId: 'sess-lead', model: 'claude-opus-4-5', route: null, effort: null, reason: 'x' });
  const body = service.calls[1].body;
  assert.equal(Object.hasOwn(body, 'route_id'), false);
  assert.equal(Object.hasOwn(body, 'effort'), false);
  assert.equal(body.model_id, 'claude-opus-4-5');
});

test('switchLeadModel returns {ok:false, error} and never throws', async () => {
  const throwing = depsFor({ leadModelSwitch: fakeLeadModelSwitch({ requestThrows: new Error('park refused') }) });
  assert.deepEqual(await throwing.switchLeadModel({ sessionId: 's', model: 'm' }), { ok: false, error: 'park refused' });

  const badOptions = depsFor({ leadModelSwitch: fakeLeadModelSwitch({ optionsThrows: new Error('options exploded') }) });
  assert.deepEqual(await badOptions.switchLeadModel({ sessionId: 's', model: 'm' }), { ok: false, error: 'options exploded' });

  // A rejection from a real async entry is the same {ok:false}: the caller's report is already committed.
  const rejecting = depsFor({ leadModelSwitch: {
    options: async () => ({ status: 200, body: { expected_owner: OWNER, intent_revision: 0 } }),
    request: () => Promise.reject(new Error('session vanished')),
  } });
  assert.deepEqual(await rejecting.switchLeadModel({ sessionId: 's', model: 'm' }), { ok: false, error: 'session vanished' });
});

test('an unusable input or an owner-less session refuses WITHOUT calling the entry', async () => {
  const service = fakeLeadModelSwitch();
  const deps = depsFor({ leadModelSwitch: service });
  assert.deepEqual(await deps.switchLeadModel({ model: 'm' }), { ok: false, error: 'session_id_required' });
  assert.deepEqual(await deps.switchLeadModel({ sessionId: 's' }), { ok: false, error: 'model_required' });
  assert.deepEqual(await deps.switchLeadModel({ sessionId: 's', model: '   ' }), { ok: false, error: 'model_required' });
  assert.deepEqual(await depsFor({}).switchLeadModel({ sessionId: 's', model: 'm' }), { ok: false, error: 'lead_model_switch_unavailable' });
  assert.deepEqual(await service.calls.filter((c) => c.op === 'request'), []);

  // A published `owner_not_ready` envelope (null owner) is a typed refusal, not a switch attempt.
  const noOwner = depsFor({ leadModelSwitch: fakeLeadModelSwitch({ status: 200, owner: null }) });
  assert.deepEqual(await noOwner.switchLeadModel({ sessionId: 's', model: 'm' }), { ok: false, error: 'model_owner_not_ready' });
  const refused = depsFor({ leadModelSwitch: {
    options: async () => ({ status: 409, body: { ok: false, code: 'model_options_superseded' } }),
    request: async () => { throw new Error('must not be called'); },
  } });
  assert.deepEqual(await refused.switchLeadModel({ sessionId: 's', model: 'm' }), { ok: false, error: 'model_options_superseded' });
});

test('the adapter is exported whole so a caller can bind it directly', async () => {
  const service = fakeLeadModelSwitch();
  const one = await switchLeadSessionModel(service, { sessionId: 'sess-lead', model: 'm' });
  assert.deepEqual(one, { ok: true, request: { id: 'req-1', state: 'queued' } });
  assert.equal(service.calls[0].op, 'options');
});

// --- the REAL mirror store, so the adapter's own reader is pinned, not just its fake ---------------

test('the REAL delegate-pref mirror writes the default rung the adapter reads', () => {
  const db = new Database(':memory:');
  try {
    ensureDelegatePrefMirrorSchema({ getDb: () => db });
    const store = createDelegatePrefMirrorStore({
      getCoreDb: () => db,
      tableExists: (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
    });
    // Memda's ladder, as lib/session-create/subagent-pick.js mirrors it: a per-agent DEFAULT rung.
    store.upsertFromLadder('claude', '', [{ rung: 'default', value: { lane: 'routed', model: 'example-model-flash', route_id: 'routed-example' } }]);
    store.upsertFromLadder('codex', '', [{ rung: 'default', value: { lane: 'native', model: 'example-gpt-model' } }]);
    // A SESSION rung for the same agent must never be what the harness default answers with.
    store.upsertFromLadder('claude', 'sess-someone', [{ rung: 'session', value: { lane: 'routed', model: 'other-model', route_id: 'other-route' } }]);
    assert.deepEqual(db.prepare('SELECT scope_key FROM delegate_pref_mirror ORDER BY scope_key').all().map((r) => r.scope_key),
      ['default:claude', 'default:codex', 'session:sess-someone']);

    const deps = depsFor({ dbModule: { delegatePrefMirror: store } });
    assert.deepEqual(deps.delegateDefault({ harness: 'claude-code' }), { model: 'example-model-flash', route: 'routed-example', lane: 'routed' });
    assert.deepEqual(deps.delegateDefault('codex-cli'), { model: 'example-gpt-model', route: null, lane: 'native' });
    assert.equal(deps.delegateDefault('opencode'), null);
  } finally {
    db.close();
  }
});

// --- one reader of the ladder, no second fold -----------------------------------------------

test('the economy dep reads the rung through the mirror store\'s own fold — storedDelegateDefault is gone', () => {
  // `storedDelegateDefault` was a THIRD reader of the mirrored ladder. It is deleted, so the only fold of
  // the ladder CTM performs is the mirror store's exported one.
  const wiring = require('../lib/program/economy-wiring');
  assert.equal(Object.hasOwn(wiring, 'storedDelegateDefault'), false, 'the third reader of the ladder is deleted');

  const mirror = fakeMirror({ claude: { lane: 'routed', model: 'm1', route_id: 'r1' } });
  const deps = depsFor({ dbModule: { delegatePrefMirror: mirror } });
  assert.deepEqual(deps.delegateDefault('claude-code'), { model: 'm1', route: 'r1', lane: 'routed' });
  // Exactly ONE fold per read, and it is the DEFAULT rung — the dep never folds the ladder itself.
  assert.equal(mirror.folds.length, 1, 'one read of the ladder, through the store');
  assert.deepEqual(mirror.folds, [{ ctmSessionId: undefined, agent: 'claude' }]);
});

// --- the spread the boot line uses ----------------------------------------------------------------

test('buildEconomyDeps(S) is spread-ready — exactly the seven dep names (landing, routing-rule and convergence readers added), no second call', () => {
  const deps = buildEconomyDeps({ dbModule: { delegatePrefMirror: fakeMirror({}) }, leadModelSwitch: fakeLeadModelSwitch() });
  assert.deepEqual(Object.keys(deps).sort(), [
    'delegateDefault', 'fetchRoutingRules', 'leadRunningModel', 'leadSwitchPending', 'readLandingJob', 'routeHealth', 'switchLeadModel',
  ]);
  for (const name of Object.keys(deps)) assert.equal(typeof deps[name], 'function', name);
  // `{ ...deps }` carries all seven by name — the whole wiring is one spread.
  const configured = { ...deps };
  assert.equal(configured.delegateDefault('claude-code'), null);
  assert.equal(configured.routeHealth('r1'), true);
  assert.equal(typeof configured.switchLeadModel, 'function');
  // A missing/odd scope is inert rather than fatal.
  const bare = buildEconomyDeps();
  assert.equal(bare.delegateDefault('claude-code'), null);
  assert.equal(bare.routeHealth('r1'), true);
  assert.equal(bare.leadRunningModel('sess-x'), null, 'no records at all reads as an unknown running model');
  assert.equal(bare.leadSwitchPending('sess-x'), false, 'no switch service reads as "not pending"');
});

// --- the two convergence readers -------------------------------------------------------------

const { createLeadRunningModelReader } = require('../lib/program/economy-wiring');

test('leadRunningModel reads the ROUTED launch record first, then the native pin, then the live session', () => {
  const routed = createLeadRunningModelReader(() => ({
    getSessionLeadRoute: () => ({ route_id: 'route-example', model: 'example-model-flash' }),
    getSessionLeadModel: () => ({ model: 'should-not-win' }),
  }), () => (id) => (id === 'sess-1' ? { model_id: 'also-should-not-win' } : null));
  assert.deepEqual(routed('sess-1'), { model: 'example-model-flash', route: 'route-example' },
    'a route row means the lead runs on that wire model');

  const native = createLeadRunningModelReader(() => ({
    getSessionLeadRoute: () => null,
    getSessionLeadModel: () => ({ model: 'claude-opus-4-5' }),
  }), () => (id) => ({ id, model_id: 'live-model' }));
  assert.deepEqual(native('sess-1'), { model: 'claude-opus-4-5', route: null },
    'no route row: the launch pin is the native model');

  const live = createLeadRunningModelReader(() => ({}), () => (id) => ({ id, model_id: 'live-model' }));
  assert.deepEqual(live('sess-1'), { model: 'live-model', route: null }, 'the live session is the last fallback');

  assert.equal(createLeadRunningModelReader(() => ({}), () => () => null)('sess-1'), null, 'nothing readable is null, never a guess');
  assert.equal(routed(''), null, 'no session id is null');
});

test('a throwing launch-record store reads as an unknown running model, never a throw', () => {
  const reader = createLeadRunningModelReader(() => {
    throw new Error('db gone');
  }, () => {
    throw new Error('session map torn');
  });
  assert.equal(reader('sess-1'), null);
});

test('leadSwitchPending mirrors the switch service\'s hasPendingSwitch, false when absent or throwing', () => {
  const pending = buildEconomyDeps({ leadModelSwitch: { hasPendingSwitch: (id) => id === 'sess-pending' } });
  assert.equal(pending.leadSwitchPending('sess-pending'), true);
  assert.equal(pending.leadSwitchPending('sess-idle'), false);
  assert.equal(pending.leadSwitchPending(''), false);
  const throwing = buildEconomyDeps({ leadModelSwitch: { hasPendingSwitch: () => { throw new Error('registry gone'); } } });
  assert.equal(throwing.leadSwitchPending('sess-x'), false, 'an unreadable registry reads as "not pending"');
});

test('T2 evidence: readLandingJob reads <common dir>/landing for the lane, and fails safe', () => {
  const { buildEconomyDeps } = require('../lib/program/economy-wiring');
  const calls = [];
  const deps = buildEconomyDeps({}, {
    landingGit: { commonDir: (root) => `${root}/.git` },
    landingQueue: { readJob: (dir, id) => { calls.push([dir, id]); return { id, state: 'failed' }; } },
  });
  assert.deepEqual(deps.readLandingJob('job-1', { repoRoot: '/repo' }), { id: 'job-1', state: 'failed' });
  assert.deepEqual(calls, [['/repo/.git/landing', 'job-1']]);
  assert.equal(deps.readLandingJob('job-1', {}), null, 'no repo root -> no job evidence');
  const broken = buildEconomyDeps({}, { landingGit: { commonDir: () => { throw new Error('not a repo'); } }, landingQueue: { readJob: () => null } });
  assert.equal(broken.readLandingJob('job-1', { repoRoot: '/nope' }), null);
});

// --- fetchRoutingRules — the routing-rule read the lane model choice consumes -----------------
//
// The rules reach the production choice, and an unreachable home keeps the legacy answer.
//
// The memory client is the SEAM: production passes none and gets the local Memda read over
// lib/memda-client.js#requestJson with the routing read's OWN ROUTING_RECALL_DEADLINE_MS (the
// lane-create/report caller is not the per-prompt hook, whose 1500 ms DEFAULT_DEADLINE_MS aborts a pool
// fan-out). Driven below with a fake transport. Every id, model and route below is invented, and no port,
// network or store is touched.

const laneModel = require('../lib/program/lane-model');

// The staffing bundle `recommendLaneModel` reads (the same minimal double the rules test uses).
function staffing() {
  return {
    getSetting: (key, def) => (key === 'staffing_defaults'
      ? { v: 1, em: {}, tl: { 'claude-code': { model: 'model-tl-strong', effort: 'high' } }, placement: { prefer_not: [] }, set_by: [] }
      : def),
    listModelOptions: async () => [],
  };
}

// The eligibility inputs a `mechanical` lane gets: Q2..Q5 all satisfiable, so the RULES decide.
function laneArgs(extra = {}) {
  return {
    harness: 'claude-code',
    laneClass: 'mechanical',
    // Q2 refuses a writing lane with no declared scope, so the fixture declares a real,
    // tracked, repo-relative, NON-protected file — otherwise the scope gate, not the routing rule, decides.
    scopePaths: [`${CTM_DIR}/lib/program/report.js`],
    protectedPaths: [],
    rulings: [],
    delegateDefault: { model: 'model-alpha', route: 'portkey-example-route' },
    routeHealth: () => ({ healthy: true }),
    policy: {},
    ticketId: 'ticket-0001',
    needs: [],
    ...extra,
  };
}

// One routing note as the recall answer carries it: an owner-stated global "always delegate" rule.
const DELEGATE_NOTE = Object.freeze({
  id: 'note-1', key: 'routing/stated/abcd1234abcd', origin: 'stated', prefer: 'delegate',
  status: 'active', scope: { kind: 'global' }, summary: 'prefer the delegate model here',
});

test('fetchRoutingRules calls the injected memory client with type:\'routing\' and the EM\'s session', async () => {
  const calls = [];
  const deps = buildEconomyDeps({}, {
    memoryClient: async (args) => { calls.push(args); return { ok: true, notes: [DELEGATE_NOTE] }; },
  });

  const rules = await deps.fetchRoutingRules({
    ticketId: 'ticket-0001', laneClass: 'mechanical', needs: ['web_research'], callerSessionId: 'em-sess-1',
  });

  assert.deepEqual(calls, [{
    type: 'routing', session_id: 'em-sess-1', laneClass: 'mechanical', needs: ['web_research'], limit: 10,
  }], 'the read is the closed routing type, scoped to the EM\'s own session');
  assert.deepEqual(rules, [{
    id: 'note-1', key: 'routing/stated/abcd1234abcd', origin: 'stated', prefer: 'delegate',
    status: 'active', scope: { kind: 'global' }, verdict: null,
  }], 'the rule payload is the note\'s own fields, with an explicit null verdict on a stated rule');
  // The payload's field set is CLOSED: the note's prose never rides along as evidence.
  assert.deepEqual(Object.keys(rules[0]).sort(), ['id', 'key', 'origin', 'prefer', 'scope', 'status', 'verdict']);
  // The brief's other spelling of the same identity is honoured too (lane-model.js passes `session_id`).
  await deps.fetchRoutingRules({ laneClass: 'mechanical', session_id: 'em-sess-2' });
  assert.equal(calls[1].session_id, 'em-sess-2');
  assert.equal(calls[1].type, 'routing');
});

test('one stated prefer:delegate note is DECIDED but auto keeps the TL default', async () => {
  const deps = buildEconomyDeps({}, {
    memoryClient: async () => ({ ok: true, notes: [DELEGATE_NOTE] }),
  });
  // The WHOLE production path: the dep the boot wires -> fetchLaneRoutingRules -> selectLaneModel.
  const choice = await laneModel.recommendLaneModel(laneArgs(), { ...staffing(), fetchRoutingRules: deps.fetchRoutingRules });

  // The stated rule still DECIDES the delegate (its id is cited and the
  // reason is on `auto_economy_declined`), but `auto` runs the TL staffing default — the delegate tier is
  // reached only by an explicit `model_tier:'economy'`.
  assert.equal(choice.tier, 'default', 'auto never lands on economy');
  assert.equal(choice.source, 'rule');
  assert.equal(choice.model, 'model-tl-strong', 'the TL staffing default');
  assert.equal(choice.auto_economy_declined, 'owner_stated', 'the stated rule still decided the delegate');
  assert.equal(choice.rules_unavailable, undefined, 'a successful read marks nothing');
  assert.equal(choice.rules[0].id, 'note-1', 'the cited rule is the note that decided');
  // A flash of the unwired controller for the same lane: no dep, so no read at all.
  const unwired = await laneModel.recommendLaneModel(laneArgs(), staffing());
  assert.equal(unwired.auto_economy_declined, 'lane_class_economy_eligible', 'the class gate is the only cause when unwired');
});

test('a memory-client failure at lane create yields rules_unavailable + the real cause', async () => {
  const deps = buildEconomyDeps({}, {
    memoryClient: async () => { throw new Error('memda unreachable'); },
  });
  const offline = await laneModel.recommendLaneModel(laneArgs(), { ...staffing(), fetchRoutingRules: deps.fetchRoutingRules });

  assert.equal(offline.rules_unavailable, true, 'the outage is visible on the choice, not silent');
  // The read's REAL cause rides beside the marker. The memory client THREW (no `code`), so the
  // dep reports `threw`.
  assert.equal(offline.rules_unavailable_reason, 'threw');
  const { rules_unavailable: marker, rules_unavailable_reason: _cause, ...rest } = offline;
  assert.equal(marker, true);
  const legacy = await laneModel.recommendLaneModel(laneArgs(), staffing());
  assert.deepEqual(rest, legacy, 'the outage answer is today\'s class-gate answer, byte for byte');

  // A typed `{ok:false}` from the client is the same outcome as a throw (no rules, never "no rules apply"),
  // and its own code is kept as the cause.
  const typed = buildEconomyDeps({}, { memoryClient: async () => ({ ok: false, code: 'refused' }) });
  const refused = await laneModel.recommendLaneModel(laneArgs(), { ...staffing(), fetchRoutingRules: typed.fetchRoutingRules });
  assert.equal(refused.rules_unavailable, true);
  assert.equal(refused.rules_unavailable_reason, 'refused', 'the client\'s own code is the cause');
});

test('the routing read uses its OWN budget, and a failed read carries the client\'s error.code', async () => {
  // The lane-create/report caller is NOT the per-prompt hook; it carries its own 5,000 ms budget by
  // design (lib/program/economy-wiring.js:69-70,85-96). The
  // old `ROUTING_RECALL_DEADLINE_MS > DEFAULT_DEADLINE_MS` assertion encoded an older relation (the
  // broker deadline was 2,500 then), not a requirement — it is replaced by a pin of this value alone.
  assert.equal(ROUTING_RECALL_DEADLINE_MS, 5000);

  // The default client's abort signal is armed with that budget (a fake transport inspects the signal).
  const calls = [];
  const requestJson = async (path, options) => {
    calls.push([path, options]);
    return { status: 200, headers: {}, json: { jsonrpc: '2.0', id: options.body.id, result: { structuredContent: { status: 'empty', notes: [] } } } };
  };
  const deps = buildEconomyDeps({}, { requestJson });
  await deps.fetchRoutingRules({ callerSessionId: 's' });
  assert.equal(typeof calls[0][1].signal.addEventListener, 'function');

  // fetchRoutingRulesFromHome sets `error.code` from the client's own failure code.
  const { fetchRoutingRulesFromHome, createRoutingMemoryClient } = require('../lib/program/economy-wiring');
  await assert.rejects(
    () => fetchRoutingRulesFromHome(
      createRoutingMemoryClient({ requestJson: async () => { throw new Error('socket hang up'); } }),
      { callerSessionId: 's' },
    ),
    (error) => {
      assert.equal(error.code, 'transport', 'a transport failure carries the client\'s code');
      assert.match(error.message, /routing rules unavailable/);
      return true;
    },
  );
  await assert.rejects(
    () => fetchRoutingRulesFromHome(async () => ({ ok: false, code: 'caller_unresolved' }), { callerSessionId: 's' }),
    (error) => {
      assert.equal(error.code, 'caller_unresolved', 'a typed refusal carries its own code');
      return true;
    },
  );
});

test('the DEFAULT client reads memda_memory_recall {type:"routing"} over the ONE existing transport', async () => {
  const calls = [];
  const requestJson = async (path, options) => {
    calls.push([path, options]);
    return { status: 200, headers: {}, json: { jsonrpc: '2.0', id: options.body.id, result: { structuredContent: { status: 'ok', notes: [DELEGATE_NOTE] } } } };
  };
  const deps = buildEconomyDeps({}, { requestJson });

  const rules = await deps.fetchRoutingRules({ laneClass: 'mechanical', needs: ['web_research'], callerSessionId: 'em-sess-1' });

  assert.equal(calls.length, 1);
  const [path, options] = calls[0];
  assert.equal(path, '/mcp', 'the local Memda MCP endpoint — the same one the memory hook posts to');
  assert.equal(options.method, 'POST');
  assert.equal(options.body.method, 'tools/call');
  assert.equal(options.body.params.name, 'memda_memory_recall');
  assert.equal(options.body.params.arguments.type, 'routing', 'the closed routing filter rides the wire');
  assert.equal(options.body.params.arguments.parent_agent_session_id, 'em-sess-1', 'the callerSessionId IS the recall session');
  assert.equal(options.body.params.arguments.limit, 10, 'bounded to the tool\'s own maximum');
  assert.match(options.body.params.arguments.query, /mechanical/, 'the lane\'s own facts compose the query');
  assert.equal(typeof options.signal.addEventListener, 'function', 'the read is bounded by an abort signal (the broker budget)');
  assert.deepEqual(rules.map((r) => r.id), ['note-1']);
});

test('the DEFAULT client THROWS on a degraded, refused or unreachable read (never an empty rule list)', async () => {
  const httpStatus = buildEconomyDeps({}, { requestJson: async () => ({ status: 503, headers: {}, json: null }) });
  await assert.rejects(() => httpStatus.fetchRoutingRules({ callerSessionId: 's' }), /routing rules unavailable/);

  const toolError = buildEconomyDeps({}, {
    requestJson: async () => ({ status: 200, headers: {}, json: { jsonrpc: '2.0', id: 1, result: { isError: true } } }),
  });
  await assert.rejects(() => toolError.fetchRoutingRules({ callerSessionId: 's' }), /routing rules unavailable/);

  const refused = buildEconomyDeps({}, {
    requestJson: async () => ({ status: 200, headers: {}, json: { jsonrpc: '2.0', id: 1, result: { structuredContent: { status: 'refused', reason: 'caller_unresolved' } } } }),
  });
  await assert.rejects(() => refused.fetchRoutingRules({ callerSessionId: 's' }), /caller_unresolved/);

  // A transport rejection (the abort/timeout, or a dead socket) is the same throw.
  const aborted = buildEconomyDeps({}, { requestJson: async () => { throw Object.assign(new Error('Cancelled'), { name: 'AbortError' }); } });
  await assert.rejects(() => aborted.fetchRoutingRules({ callerSessionId: 's' }), /routing rules unavailable/);

  // An ANSWER with no rules is not a failure: it is the empty rule list.
  const empty = buildEconomyDeps({}, {
    requestJson: async () => ({ status: 200, headers: {}, json: { jsonrpc: '2.0', id: 1, result: { structuredContent: { status: 'empty', notes: [] } } } }),
  });
  assert.deepEqual(await empty.fetchRoutingRules({ callerSessionId: 's' }), []);
});

test('programsApi.configure forwards fetchRoutingRules into the module dep table', () => {
  // The gate `lib/api/programs/parts/02-handle-post.js` reads its doors' deps from — an UNFORWARDED
  // dep is a silently inert feature, so this pins the allow-list entry itself.
  const programsApi = require('../lib/api/programs');
  const state = require('../lib/api/programs/state');
  const configured = async () => [];
  programsApi.configure({ getSetting: () => undefined, setSetting: () => {}, fetchRoutingRules: configured });

  assert.equal(state._deps.fetchRoutingRules, configured, 'the dep reaches the module table the doors read');
  // A caller that passes none keeps today's null (never an undefined that reads as "wired").
  programsApi.configure({ getSetting: () => undefined, setSetting: () => {} });
  assert.equal(state._deps.fetchRoutingRules, null);
});

test('programsApi.configure forwards the two convergence readers', () => {
  // Same gate, same failure mode as the fetchRoutingRules forwarding test above: `reconcileLaneModel` is inert unless the report door at
  // init/01.js can read these two off `S._deps`, and `buildEconomyDeps(S)` already hands them to
  // `configure` (server/init/14.js). An unfrozen allow-list silently drops them.
  const programsApi = require('../lib/api/programs');
  const state = require('../lib/api/programs/state');
  const leadRunningModel = () => ({ model: 'claude-opus-4-5', route: null });
  const leadSwitchPending = () => false;
  programsApi.configure({ getSetting: () => undefined, setSetting: () => {}, leadRunningModel, leadSwitchPending });

  assert.equal(state._deps.leadRunningModel, leadRunningModel, 'the launch-record reader reaches the module table');
  assert.equal(state._deps.leadSwitchPending, leadSwitchPending, 'the pending-switch reader reaches the module table');
  // A caller that passes none keeps today's null — never a non-function the readers would then call.
  programsApi.configure({ getSetting: () => undefined, setSetting: () => {}, leadRunningModel: 'not-a-function' });
  assert.equal(state._deps.leadRunningModel, null);
  assert.equal(state._deps.leadSwitchPending, null);
});

// --- the ACCEPTED switch's settle observation -------------------------------------------------------
//
// `service.request()` returns as soon as the request is QUEUED; the park + relaunch (and any failure)
// happens later inside the service. The production dep attaches a non-blocking `settled` promise for an
// in-flight request — the durable hook lib/program/escalation.js writes `model_switch_failed` from.

/** A fake switch service that also exposes the runtime's `settled`/`get` pair. */
function fakeSettlingSwitch({ settle = { state: 'applied', reason: null }, terminal = null } = {}) {
  let done = false;
  return {
    calls: [],
    options: async () => ({ status: 200, body: { ok: true, expected_owner: OWNER, intent_revision: 0 } }),
    request: async () => ({ ok: true, request: { id: 'req-1', state: 'queued' } }),
    settled: async () => { done = true; return undefined; },
    get: () => (done ? { id: 'req-1', state: settle.state, reason: settle.reason } : { id: 'req-1', state: 'queued' }),
    terminal,
  };
}

test('an ACCEPTED switch carries a settled promise resolving to the terminal state', async () => {
  const service = fakeSettlingSwitch({ settle: { state: 'failed', reason: 'relaunch_failed' } });
  const result = await depsFor({ leadModelSwitch: service }).switchLeadModel({ sessionId: 'sess-lead', model: 'm' });

  assert.equal(result.ok, true);
  assert.equal(typeof result.settled.then, 'function', 'an in-flight request carries the settle observation');
  assert.deepEqual(await result.settled, { state: 'failed', reason: 'relaunch_failed' });
});

test('a settled request and a refusal carry no settle observation', async () => {
  // A request the service reports as already terminal (applied) has nothing to observe.
  const applied = depsFor({ leadModelSwitch: {
    options: async () => ({ status: 200, body: { ok: true, expected_owner: OWNER, intent_revision: 0 } }),
    request: async () => ({ ok: true, request: { id: 'req-1', state: 'applied' } }),
    settled: async () => undefined,
    get: () => ({ id: 'req-1', state: 'applied' }),
  } });
  const done = await applied.switchLeadModel({ sessionId: 'sess-lead', model: 'm' });
  assert.equal(done.settled, undefined, 'a terminal request has no future settle to observe');

  // A refusal is a synchronous failure: the caller records it directly, no observation.
  const refused = await depsFor({ leadModelSwitch: fakeLeadModelSwitch({ status: 409, owner: null }) })
    .switchLeadModel({ sessionId: 'sess-lead', model: 'm' });
  assert.equal(refused.ok, false);
  assert.equal(refused.settled, undefined);
});

test('the settle observation never rejects and reports unknown on a torn read', async () => {
  const service = depsFor({ leadModelSwitch: {
    options: async () => ({ status: 200, body: { ok: true, expected_owner: OWNER, intent_revision: 0 } }),
    request: async () => ({ ok: true, request: { id: 'req-1', state: 'queued' } }),
    settled: async () => { throw new Error('registry torn'); },
    get: () => { throw new Error('should not be reached'); },
  } });
  const result = await service.switchLeadModel({ sessionId: 'sess-lead', model: 'm' });
  assert.deepEqual(await result.settled, { state: 'unknown' }, 'a torn settle reads as unknown, never a rejection');
});

// --- the observation is a REAL terminal subscription -------------------------------------------------
//
// The defect: the switch was ACCEPTED at a busy lead (`request()` returns `queued`), and this
// dep attached `settled = observeSwitchSettle(service, sessionId)`. That rode the switch service's own
// `settled()`, which awaits only the promises in flight AT CALL TIME — for a queued request they are
// already drained, so it resolved at once, `get()` reported `queued`, escalation's write-back saw no
// failure, and the later terminal `failed` had no observer left. The fix subscribes to the
// service's terminal transition (`awaitSettled`), so the observation resolves exactly when the request
// does — never before, never hanging for a request that is replaced.
//
// These drive the REAL controller (createLeadModelSwitch via the shared harness of
// tests/lead-switch-pivot.test.js) behind the wiring's `options`/`request` envelope.

const { createLeadModelSwitch } = require('../lib/lead-model-switch');
const escalation = require('../lib/program/escalation');
const { createLeadModelSwitchHarness } = require('./helpers/claude-model-truth-harness');

// The harness's own canonical owner derivation (tests/helpers/claude-model-truth-harness.js), repeated
// so `options()` publishes the SAME tuple the switch service expects.
function ownerOfInfo(info) {
  if (!info) return null;
  const providerSessionId = String(info.providerThreadId || info.resumeId || '');
  if (!providerSessionId || !info.agent) return null;
  return { ctmSessionId: 's1', agentType: info.agent, providerSessionId, processGeneration: Number(info.processGeneration ?? info.generation ?? 0) };
}

// A REAL switch service behind the wiring's `options`/`request` envelope. `idle:false` makes the
// request ACCEPTED-but-`queued` (a busy lead).
function realSwitchService({ idle = false } = {}) {
  const harness = createLeadModelSwitchHarness({
    createLeadModelSwitch,
    ownerOfInfo,
    sameOwnerTuple: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  });
  const h = harness({ idle });
  return {
    h,
    service: {
      options: async () => ({ status: 200, body: { ok: true, expected_owner: ownerOfInfo(h.state.info), intent_revision: 0 } }),
      request: (id, body) => h.svc.request(id, body),
      awaitSettled: (id, reqId) => h.svc.awaitSettled(id, reqId),
      get: (id) => h.svc.get(id),
      settled: (id) => h.svc.settled(id),
    },
  };
}

// The armed idle re-check the queued request fires the switch from; the harness's clock
// advances on every read, so the delay is ~15 s, not exactly 15_000 ms.
const armedRecheck = (h) => h.timers.filter((t) => t && !t.cleared && t.ms > 5_000).pop();
const flush = async () => { await new Promise((resolve) => setImmediate(resolve)); await new Promise((resolve) => setImmediate(resolve)); };

test('a queued switch observation never resolves until the request is terminal', async () => {
  const { h, service } = realSwitchService({ idle: false });
  const outcome = await switchLeadSessionModel(service, { sessionId: 's1', model: 'claude-sonnet-5-2' });
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.equal(outcome.request.state, 'queued', 'the busy lead leaves the request queued');
  assert.equal(typeof outcome.settled.then, 'function');

  // FAILS BEFORE THE FIX: `settled()` drains at once for a queued request, so this resolved `queued`.
  let observed;
  void outcome.settled.then((value) => { observed = value; });
  await flush();
  assert.equal(observed, undefined, 'a queued request is not a settled observation');

  // The service later fails the request (a pre-signal park refusal): the observation resolves.
  h.state.parkResult = { ok: false, code: 'session_not_resumable', statusCode: 409, protections: ['not-resumable'] };
  h.state.idle = true;
  armedRecheck(h).fn();
  await h.svc.settled('s1');
  assert.equal(h.svc.get('s1').state, 'failed');
  await flush();
  assert.deepEqual(observed, { state: 'failed', reason: 'relaunch_failed' });
});

test('a queued switch that later fails stamps model_switch_failed exactly once', async () => {
  const { h, service } = realSwitchService({ idle: false });
  const outcome = await switchLeadSessionModel(service, { sessionId: 's1', model: 'claude-sonnet-5-2' });
  const choice = { model: 'claude-sonnet-5-2', route: null, source: 'escalation' };
  const writes = [];
  const deps = { mutate: async (op, args) => { writes.push([op, args]); }, now: () => Date.parse('2026-11-27T00:00:00.000Z'), db: null };
  escalation.observeAcceptedSwitch({ slug: 'lane-x', ticketId: 't1', modelChoice: choice }, choice, { ok: true, result: outcome }, deps);
  await flush();
  assert.equal(writes.length, 0, 'nothing is written while the request is still queued');

  h.state.parkResult = { ok: false, code: 'session_not_resumable', statusCode: 409, protections: ['not-resumable'] };
  h.state.idle = true;
  armedRecheck(h).fn();
  await h.svc.settled('s1');
  await flush();
  assert.equal(writes.length, 1, 'the terminal failure is written back exactly once');
  assert.equal(writes[0][0], 'programLaneUpdate');
  const written = JSON.parse(writes[0][1].modelChoiceJson);
  assert.deepEqual(written[escalation.MODEL_SWITCH_FAILED],
    { reason: 'relaunch_failed', at: '2026-11-27T00:00:00.000Z', attempts: 1 });
});

test('a queued switch that is cancelled writes nothing back', async () => {
  const { h, service } = realSwitchService({ idle: false });
  const outcome = await switchLeadSessionModel(service, { sessionId: 's1', model: 'claude-sonnet-5-2' });
  const choice = { model: 'claude-sonnet-5-2', route: null, source: 'escalation' };
  const writes = [];
  escalation.observeAcceptedSwitch({ slug: 'lane-y', ticketId: 't2', modelChoice: choice }, choice, { ok: true, result: outcome },
    { mutate: async (op, args) => { writes.push([op, args]); }, now: () => 1, db: null });

  h.svc.cancel('s1');
  await h.svc.settled('s1');
  await flush();
  assert.deepEqual(await outcome.settled, { state: 'cancelled', reason: null });
  assert.equal(writes.length, 0, 'a cancelled request is not a failure');
});
