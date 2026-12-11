'use strict';

// On restart, CTM re-adopts a surviving native (mTLS) Claude lead by re-registering its durable token with
// the model proxy. When the proxy REFUSES — `{ok:false, reason:'admin_rejected', error:'lead_token_revoked'}`
// after the tombstone a crashed restart chain leaves behind — `adoptLeadRouteForSession` returns `null`,
// and the restore path used to treat that exactly like "this session never had a lead route" and log
// `[resume] … outcome=adopted`. The Claude process keeps running with a dead certificate and every request
// gets 401 `native_owner_unknown`.
//
// These cases drive the REAL seam with injected services (no proxy, no filesystem, no server boot):
//   * the adoption half — `adoptLeadRouteForSession`'s new out-parameter (`actual.onAdoptFailure`)
//     fires exactly once with the same bounded `{stage, reason, cause}` triple the stderr diagnostic
//     already carries, and it never changes the `null` contract (plus the settings-stage emitter);
//   * the restore half (`lib/session-create/lead-route-adopt-failure.js`): a `null` adoption WITH a
//     fired callback flags the session, records `lead-route-adopt-failed` once and rewrites the resume
//     line; no durable row means no flag and the untouched line.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const routeLaunch = require('../lib/session-create/lead-route-launch');
const adoptFailure = require('../lib/session-create/lead-route-adopt-failure');
const nativeLeadEndpoint = require('../lib/native-lead-endpoint');
const { WORKER_MODEL_ALIAS } = require('../lib/model-proxy/lead-worker-picks');

const FP = 'b'.repeat(64);
const REF = 'c'.repeat(32);
const NATIVE_ENDPOINT = nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 3460 });
const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const RESUME_HEAD = `  [resume] sessionId=${SESSION_ID.slice(0, 8)} outcome=adopted`;

// The durable `session_lead_token` row the adoption path reads, in the store's own shape (snake_case).
function nativeRow(overrides = {}) {
  return {
    ctm_session_id: SESSION_ID, agent: 'claude', route_id: routeLaunch.SUBAGENT_PICK_ROUTE_ID,
    alias: routeLaunch.SUBAGENT_PICK_ALIAS, model: WORKER_MODEL_ALIAS,
    token: 'ctml_synthetic_dead', process_generation: 26, provider_thread_id: 'synthetic-thread',
    bindings: [], profile_fingerprint: null, facts_revision: null, transition_id: null,
    native_transport: 'mtls-v1', native_cert_fingerprint: FP, native_settings_ref: REF,
    ...overrides,
  };
}

// The ACTUAL owner recipe the restore path builds (`actualLeadRouteOwner`): note `isCurrentOwner` is
// deliberately NON-enumerable, exactly as production defines it.
function actualRecipe() {
  const recipe = {
    sessionId: SESSION_ID, processGeneration: 26, harness: 'claude-code',
    providerThreadId: 'synthetic-thread', routeId: null, model: null, wireModelId: null,
    profileFingerprint: null, factsRevision: null, transitionId: null,
  };
  Object.defineProperty(recipe, 'isCurrentOwner', { value: () => true, enumerable: false });
  return recipe;
}

function lease() {
  return {
    fingerprint: FP, settingsRef: REF, endpoint: NATIVE_ENDPOINT,
    commit: () => true, isCommitted: () => true,
    release: async () => ({ ok: true, filesRetained: true }),
  };
}

// The real adoption entry point wired to counting stubs: the settings client COMMITS a lease, then the
// supervisor's proxy replay refuses — the exact dead-token handoff shape.
function harness({ row = nativeRow(), refusal = { ok: false, reason: 'admin_rejected', error: 'lead_token_revoked' } } = {}) {
  const counters = { adopt: 0, replay: 0, rowReads: 0 };
  const store = {
    getSessionLeadToken: () => { counters.rowReads += 1; return row; },
    deleteSessionLeadToken: async () => 1,
  };
  const supervisor = {
    adoptLeadToken: async () => { counters.replay += 1; return refusal; },
    revokeLeadToken: async () => ({ ok: true }),
  };
  const settingsClient = {
    adopt: async () => { counters.adopt += 1; return { ok: true, lease: lease() }; },
  };
  return { counters, deps: { store, supervisor, settingsClient, getNativeBaseUrl: () => NATIVE_ENDPOINT } };
}

async function captureStderr(run) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try { await run(); } finally { process.stderr.write = original; }
  return chunks.join('').split('\n').filter(Boolean);
}

// The restore half, driven exactly as `server/parts/53-restore-task.js` drives it.
function restoreHalf({ adopted, recorder, recordDiagnostic }) {
  const session = { id: SESSION_ID };
  const flag = adoptFailure.markAdoptFailed({ session, sessionId: SESSION_ID, adopted, recorder, recordDiagnostic });
  return { session, flag };
}

test('a revoked native lead is reported once and the session is flagged, while adoption still returns null', async () => {
  const { counters, deps } = harness();
  const leadAdopt = adoptFailure.beginAdoption(actualRecipe());
  const diagnostics = [];
  const resumeLines = [];

  const lines = await captureStderr(async () => {
    const adopted = await routeLaunch.adoptLeadRouteForSession(SESSION_ID, deps, leadAdopt.recipe);
    assert.equal(adopted, null, 'a refused replay is still a refused adoption');

    const { session, flag } = restoreHalf({
      adopted, recorder: leadAdopt.recorder, recordDiagnostic: (...args) => diagnostics.push(args),
    });
    assert.ok(flag, 'a null adoption with a fired callback is a DEAD lead');
    assert.equal(session._leadRouteAdoptFailed.cause, 'lead_token_revoked');
    resumeLines.push(adoptFailure.resumeLine({ sessionId: SESSION_ID, reattachMs: 137, failure: session._leadRouteAdoptFailed }));
  });

  // Exactly one invocation, with the same bounded triple the stderr line carries.
  assert.equal(leadAdopt.recorder.state.calls, 1, 'the out-parameter fires exactly once');
  assert.deepEqual(leadAdopt.recorder.state.failure,
    { stage: 'proxy', reason: 'admin_rejected', cause: 'lead_token_revoked' });

  // The durable row WAS read (so the failure is never merely "no row") and the proxy was replayed once.
  assert.equal(counters.rowReads, 1);
  assert.equal(counters.adopt, 1);
  assert.equal(counters.replay, 1);

  const failureLines = lines.filter((line) => line.includes('[lead-route] native adoption failed'));
  assert.equal(failureLines.length, 1, 'the operator still gets the one bounded stderr diagnostic');
  assert.ok(failureLines[0].includes('stage=proxy reason=admin_rejected cause=lead_token_revoked'), failureLines[0]);

  // The diagnostic is recorded exactly once, with the bounded fields only.
  assert.equal(diagnostics.length, 1, 'lead-route-adopt-failed is recorded exactly once');
  assert.deepEqual(diagnostics[0],
    [SESSION_ID, 'lead-route-adopt-failed', { stage: 'proxy', reason: 'admin_rejected', cause: 'lead_token_revoked' }]);

  // `[resume] … outcome=adopted lead=dead cause=lead_token_revoked reattachMs=137`.
  assert.deepEqual(resumeLines, [`${RESUME_HEAD} lead=dead cause=lead_token_revoked reattachMs=137`]);
  assert.ok(resumeLines[0].includes('lead=dead'));
});

test('the same refusal with NO durable row fires no callback, flags nothing and keeps the unchanged resume line', async () => {
  const { counters, deps } = harness({ row: null });
  const leadAdopt = adoptFailure.beginAdoption(actualRecipe());
  const diagnostics = [];

  const adopted = await routeLaunch.adoptLeadRouteForSession(SESSION_ID, deps, leadAdopt.recipe);
  assert.equal(adopted, null, 'no row is the pre-existing "this session has no lead route" answer');
  assert.equal(counters.rowReads, 1);
  assert.equal(counters.replay, 0, 'with no row there is nothing to replay at the proxy');

  const { session, flag } = restoreHalf({ adopted, recorder: leadAdopt.recorder, recordDiagnostic: (...args) => diagnostics.push(args) });
  assert.equal(flag, null, 'unflagged — the callback never fired');
  assert.equal(leadAdopt.recorder.state.calls, 0);
  assert.equal(leadAdopt.recorder.state.failure, null);
  assert.equal(session._leadRouteAdoptFailed, undefined, 'the session is never flagged without a fired callback');
  assert.equal(diagnostics.length, 0, 'and no diagnostic is recorded');

  // The unchanged resume line, byte for byte.
  assert.equal(adoptFailure.resumeLine({ sessionId: SESSION_ID, reattachMs: 137, failure: session._leadRouteAdoptFailed }),
    `${RESUME_HEAD} reattachMs=137`);
});

test('a THROWING out-parameter never changes the adoption result', async () => {
  const { deps } = harness();
  const recipe = actualRecipe();
  let calls = 0;
  recipe.onAdoptFailure = () => { calls += 1; throw new Error('observer exploded ctml_SECRET'); };

  let adopted;
  const lines = await captureStderr(async () => {
    adopted = await routeLaunch.adoptLeadRouteForSession(SESSION_ID, deps, recipe);
  });

  assert.equal(calls, 1, 'the callback was still invoked once');
  assert.equal(adopted, null, 'a throwing observer is caught and the return value is unchanged');
  assert.equal(lines.filter((line) => line.includes('[lead-route] native adoption failed')).length, 1,
    'the bounded diagnostic is still emitted');
  assert.ok(lines.some((line) => line.includes('[lead-route] adopt failure callback threw')), lines.join('\n'));
});

test('the settings-stage emitter also reports through the out-parameter', async () => {
  const leadAdopt = adoptFailure.beginAdoption(actualRecipe());
  const counters = { adopt: 0, replay: 0 };
  const deps = {
    store: { getSessionLeadToken: () => nativeRow(), deleteSessionLeadToken: async () => 1 },
    supervisor: { adoptLeadToken: async () => { counters.replay += 1; return { ok: true }; }, revokeLeadToken: async () => ({ ok: true }) },
    settingsClient: { adopt: async () => { counters.adopt += 1; return { ok: false, code: 'native_settings_stale_owner' }; } },
    getNativeBaseUrl: () => NATIVE_ENDPOINT,
  };

  const lines = await captureStderr(async () => {
    assert.equal(await routeLaunch.adoptLeadRouteForSession(SESSION_ID, deps, leadAdopt.recipe), null);
  });

  assert.equal(counters.adopt, 1);
  assert.equal(counters.replay, 0, 'a refused settings verification never reaches the proxy');
  assert.equal(leadAdopt.recorder.state.calls, 1);
  assert.deepEqual(leadAdopt.recorder.state.failure,
    { stage: 'settings', reason: 'native_settings_stale_owner', cause: 'unknown' });
  assert.ok(lines.some((line) => line.includes('stage=settings')), lines.join('\n'));
  // A settings-stage failure never reached the proxy, so it never flags the session for relaunch.
  const diagnostics = [];
  const session = {};
  const flag = adoptFailure.markAdoptFailed({ session, sessionId: SESSION_ID, adopted: null, recorder: leadAdopt.recorder,
    recordDiagnostic: (...args) => diagnostics.push(args) });
  assert.equal(flag, null);
  assert.equal(session._leadRouteAdoptFailed, undefined);
  assert.equal(diagnostics.length, 0);
});

test('the recipe COPY keeps the non-enumerable isCurrentOwner fence and never mutates the caller object', async () => {
  const { deps } = harness();
  const original = actualRecipe();
  const recorder = adoptFailure.createRecorder();
  const copy = adoptFailure.withAdoptFailure(original, recorder);

  assert.notEqual(copy, original, 'the caller object is copied, never edited in place');
  assert.equal(Object.prototype.hasOwnProperty.call(original, 'onAdoptFailure'), false);
  assert.equal(typeof copy.isCurrentOwner, 'function', 'a spread would have dropped this non-enumerable fence');
  assert.equal(copy.isCurrentOwner(), true);

  // The copy is not merely shaped right: it drives a REAL adoption through the real eligibility fence.
  const adopted = await routeLaunch.adoptLeadRouteForSession(SESSION_ID, deps, copy);
  assert.equal(adopted, null, 'still refused by the proxy — but the fence let the attempt through first');
  assert.equal(recorder.state.calls, 1, 'a dropped fence would have refused earlier, with no callback at all');
  assert.equal(recorder.state.failure.stage, 'proxy');

  // A null/absent recipe passes through untouched (the `committed-target` branch may carry none).
  assert.equal(adoptFailure.withAdoptFailure(null, recorder), null);
});

test('a SUCCESSFUL adoption is never flagged, and markAdoptFailed is inert without a fired callback', () => {
  const diagnostics = [];
  const recorder = adoptFailure.createRecorder();
  const { session, flag } = restoreHalf({
    adopted: { route_id: null, model: null, ownership: {} }, recorder,
    recordDiagnostic: (...args) => diagnostics.push(args),
  });
  assert.equal(flag, null);
  assert.equal(session._leadRouteAdoptFailed, undefined);
  assert.equal(diagnostics.length, 0);
  assert.equal(adoptFailure.resumeLine({ sessionId: SESSION_ID, reattachMs: 5, failure: session._leadRouteAdoptFailed }),
    `${RESUME_HEAD} reattachMs=5`);
  assert.equal(adoptFailure.DIAGNOSTIC_KIND, 'lead-route-adopt-failed');
});

// ---------------------------------------------------------------------------------------------
// The ROUTED adopt branch of `adoptLeadRouteForSession`
// (lib/session-create/lead-route-adopt-routed.js).
//
// An overwritten route row: a routed lane's route row was clobbered to NULL by the pre-fix
// post-create write, while its token row kept the binding. On the restart that deploys this fix the
// token must still be re-registered (its `actual` recipe matches the TOKEN row), and the route row
// must be repaired afterwards — otherwise the lead's next request is a fatal `401 token missing`.
// A genuine mismatch refuses, reports `stage: 'route'`, and marks the session for relaunch.
// ---------------------------------------------------------------------------------------------

const ROUTE = 'portkey-openai';
const ROUTED_MODEL = 'gpt-5-codex';
const ROUTED_GEN = 26;
const ROUTED_FP = 'd'.repeat(64);
const ROUTED_FACTS = 'e'.repeat(64);
const ROUTED_THREAD = 'synthetic-routed-thread';
const ROUTED_BINDINGS = [{ alias: ROUTE, wireModelId: ROUTED_MODEL, harness: 'claude-code', metadataRevision: ROUTED_FACTS }];

function routedRow(overrides = {}) {
  return {
    ctm_session_id: SESSION_ID, agent: 'claude', route_id: ROUTE, alias: ROUTE, model: ROUTED_MODEL,
    token: `ctml_${'1'.repeat(32)}`, process_generation: ROUTED_GEN, provider_thread_id: ROUTED_THREAD,
    bindings: ROUTED_BINDINGS, profile_fingerprint: ROUTED_FP, facts_revision: ROUTED_FACTS,
    transition_id: null, ...overrides,
  };
}

function routedActual(overrides = {}) {
  const recipe = {
    sessionId: SESSION_ID, processGeneration: ROUTED_GEN, harness: 'claude-code',
    providerThreadId: ROUTED_THREAD, routeId: ROUTE, model: ROUTED_MODEL, wireModelId: ROUTED_MODEL,
    profileFingerprint: ROUTED_FP, factsRevision: ROUTED_FACTS, transitionId: null, ...overrides,
  };
  Object.defineProperty(recipe, 'isCurrentOwner', { value: () => true, enumerable: false });
  return recipe;
}

// The route row the pre-fix lane-launch write left behind: same route+model, binding fields NULL.
function clobberedRouteRow(overrides = {}) {
  return {
    ctm_session_id: SESSION_ID, route_id: ROUTE, model: ROUTED_MODEL, display: ROUTED_MODEL,
    context_window: 200000, profile_fingerprint: null, facts_revision: null, process_generation: null,
    transition_id: null, ...overrides,
  };
}

test('an overwritten route row is tolerated, the token is re-registered with the TOKEN row bindings, and the row is repaired', async () => {
  const adopted = [];
  const routeWrites = [];
  const row = routedRow();
  const store = {
    getSessionLeadToken: () => row,
    getSessionLeadRoute: () => clobberedRouteRow(),
    setSessionLeadRoute: (input) => { routeWrites.push(input); return input; },
    getCodingModelTransition: () => null,
  };
  const supervisor = {
    adoptLeadToken: async (input) => { adopted.push(input); return { ok: true }; },
    revokeLeadToken: async () => ({ ok: true }),
  };
  const leadAdopt = adoptFailure.beginAdoption(routedActual());
  const result = await routeLaunch.adoptLeadRouteForSession(SESSION_ID, { supervisor, store }, leadAdopt.recipe);

  assert.equal(result?.route_id, ROUTE, 'the overwritten row is treated as matching — the lead is adopted');
  assert.equal(result?.model, ROUTED_MODEL);
  // The proxy gets the TOKEN row's exact binding — never the clobbered row's nulls.
  assert.deepEqual(adopted, [{ token: row.token, ctmSessionId: SESSION_ID, purpose: 'routed-primary', delegateScope: true,
    aliases: [ROUTE], bindings: ROUTED_BINDINGS, processGeneration: ROUTED_GEN, harness: 'claude-code',
    providerThreadId: ROUTED_THREAD }]);
  assert.equal(leadAdopt.recorder.state.calls, 0, 'a tolerated overwrite is not a refusal');
  // The row is rewritten from the token row, keeping the route row's own display/context_window.
  assert.deepEqual(routeWrites, [{ ctmSessionId: SESSION_ID, agent: 'claude', routeId: ROUTE, model: ROUTED_MODEL,
    display: ROUTED_MODEL, contextWindow: 200000, profileFingerprint: ROUTED_FP, factsRevision: ROUTED_FACTS,
    processGeneration: ROUTED_GEN, transitionId: null }]);
  routeLaunch._internals._leadTokensBySession.delete(SESSION_ID);
});

test('a genuine route-row mismatch refuses with stage=route, never reaches the proxy, and flags the session', async () => {
  let adoptedCalls = 0;
  const store = {
    getSessionLeadToken: () => routedRow(),
    // Same route+model, no transition, but a DIFFERENT process generation: not the overwrite signature.
    getSessionLeadRoute: () => clobberedRouteRow({ profile_fingerprint: ROUTED_FP, facts_revision: ROUTED_FACTS, process_generation: 99 }),
    setSessionLeadRoute: () => { throw new Error('a refused adopt must never repair the row'); },
    getCodingModelTransition: () => null,
  };
  const supervisor = { adoptLeadToken: async () => { adoptedCalls += 1; return { ok: true }; }, revokeLeadToken: async () => ({ ok: true }) };
  const leadAdopt = adoptFailure.beginAdoption(routedActual());

  let adopted;
  const lines = await captureStderr(async () => {
    adopted = await routeLaunch.adoptLeadRouteForSession(SESSION_ID, { supervisor, store }, leadAdopt.recipe);
  });

  assert.equal(adopted, null, 'a genuine mismatch still refuses');
  assert.equal(adoptedCalls, 0, 'a refused route never replays the token at the proxy');
  // Exactly one bounded stderr line, naming the reason and never the token.
  const refusal = lines.filter((line) => line.includes('[lead-route] adopt refused'));
  assert.equal(refusal.length, 1, lines.join('\n'));
  assert.ok(refusal[0].endsWith('active_route_mismatch'), refusal[0]);
  assert.equal(refusal.join('').includes(routedRow().token), false, 'the token is never printed');
  // The out-parameter fires with the bounded route-stage triple.
  assert.deepEqual(leadAdopt.recorder.state.failure, { stage: 'route', reason: 'active_route_mismatch', cause: 'active_route_mismatch' });

  // A route-stage refusal is a DEAD lead (401 token missing next), so the session is flagged.
  const diagnostics = [];
  const session = { id: SESSION_ID };
  const flag = adoptFailure.markAdoptFailed({ session, sessionId: SESSION_ID, adopted, recorder: leadAdopt.recorder,
    recordDiagnostic: (...args) => diagnostics.push(args) });
  assert.ok(flag, 'a route-stage refusal flags for relaunch');
  assert.equal(session._leadRouteAdoptFailed.stage, 'route');
  assert.equal(diagnostics.length, 1, 'lead-route-adopt-failed recorded exactly once');
  assert.deepEqual(diagnostics[0], [SESSION_ID, 'lead-route-adopt-failed', { stage: 'route', reason: 'active_route_mismatch', cause: 'active_route_mismatch' }]);
});

test('an ABSENT route row still refuses as a mismatch (never assumed to be the overwrite signature)', async () => {
  const store = {
    getSessionLeadToken: () => routedRow(),
    getSessionLeadRoute: () => null,
    getCodingModelTransition: () => null,
  };
  const supervisor = { adoptLeadToken: async () => { throw new Error('never reached'); }, revokeLeadToken: async () => ({ ok: true }) };
  const leadAdopt = adoptFailure.beginAdoption(routedActual());
  const lines = await captureStderr(async () => {
    assert.equal(await routeLaunch.adoptLeadRouteForSession(SESSION_ID, { supervisor, store }, leadAdopt.recipe), null);
  });
  assert.ok(lines.some((line) => line.includes('active_route_mismatch')), lines.join('\n'));
  assert.equal(leadAdopt.recorder.state.failure.stage, 'route');
});
