'use strict';

// Meta-test: RESTART SURVIVAL of a routed lane lead's proxy token,
// driven end to end over the REAL store pair.
//
// WHY THIS FILE EXISTS (the regression): the CREATE transaction writes `session_lead_route` with the
// full binding (profile_fingerprint / facts_revision / process_generation). ~16 ms later
// lib/program/lane-launch.js re-wrote the SAME row knowing only route+model, and the store's upsert
// clobbered the three binding fields to NULL. On the next CTM restart the routed adopt compared the
// clobbered route row with the intact token row, saw a mismatch, and refused SILENTLY — the token was
// never re-registered in the proxy supervisor, so the lead's next request got a fatal `401 token
// missing`. That is the whole production sequence reproduced below (write → lane write → restart).
//
// SCOPE / what is REAL here (no fixture re-declares the schema or the logic):
//   * the SCHEMA is the real one — migrations v45/v46/v49/v51 (all four are leaves: their only
//     dependencies are injected) are RUN against a bare `:memory:` handle, so the columns, their
//     types and the FK are production's, not a hand-rolled copy;
//   * the STORES are the real lib/storage/session-lead-route-store.js pair, over that handle;
//   * the ADOPT is the real routed branch (lib/session-create/lead-route-adopt-routed.js) — the code
//     that re-registers the token through `supervisor.adoptLeadToken` and repairs the row — with a
//     FAKE supervisor that only records the call.
//
// WHY IT DRIVES `adoptRoutedLeadRoute` RATHER THAN THE LAUNCHER ENTRY POINT (test-reach-lint):
// lib/session-create/lead-route-launch.js requires db-owner-client.js (its non-injected store
// fallback), so ANY test file that requires it joins the ~1190-test db.js closure and pushes source
// files sitting exactly at the 25 %-of-tests line over the `hubFilesOver25Pct` ceiling — the ceiling
// may not be raised, and a new test file must not add a hub. The launcher entry point
// (`adoptLeadRouteForSession`) is still driven for real, with an injected fake store, by
// tests/restore-lead-route-adopt-failed.test.js and by
// tests-integration/program-lane-routed-launch.test.js (the full lane launch over a real core.db);
// this file adds the one thing those cannot: the routed branch running against the REAL store pair.
//
// @test-inputs: ../lib/session-create/lead-route-adopt-routed.js ../lib/session-create/lead-route-adopt-failure.js ../lib/storage/session-lead-route-store.js ../lib/migrations/v45-session-lead-route.js ../lib/migrations/v46-session-lead-token.js ../lib/migrations/v49-coding-model-transitions.js ../lib/migrations/v51-native-lead-transport.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { adoptRoutedLeadRoute } = require('../lib/session-create/lead-route-adopt-routed');
const { createRecorder, withAdoptFailure } = require('../lib/session-create/lead-route-adopt-failure');
const { createSessionLeadRouteStore, createSessionLeadTokenStore } = require('../lib/storage/session-lead-route-store');
const { migrateToV45 } = require('../lib/migrations/v45-session-lead-route');
const { migrateToV46 } = require('../lib/migrations/v46-session-lead-token');
const { migrateToV49 } = require('../lib/migrations/v49-coding-model-transitions');
const { migrateToV51 } = require('../lib/migrations/v51-native-lead-transport');

const SESSION_ID = 'routed-meta-0001';
const ROUTE = 'portkey-openai';
const MODEL = 'gpt-5-codex';
const FP = 'a'.repeat(64);
const FACTS = 'b'.repeat(64);
const TOKEN = `ctml_${'7'.repeat(32)}`;
const THREAD = '5e55133b-routed-meta-thread';
const BINDINGS = [{ alias: ROUTE, wireModelId: MODEL, harness: 'claude-code', metadataRevision: FACTS }];
const GENERATION = 26;

// The REAL migrated core schema on a bare `:memory:` handle, plus the real store pair over it.
// `ctm_sessions` is the FK target the create transaction writes first (v45/v46 reference it), so the
// session row exists exactly as it does in production before either owner row is written.
function realCoreFixture() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY)');
  const migrationDeps = { getDb: () => db, setSchemaVersion: () => {}, log: { log: () => {} } };
  migrateToV45(migrationDeps);
  migrateToV46(migrationDeps);
  migrateToV49(migrationDeps);
  migrateToV51(migrationDeps);
  const tableExists = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(String(name || ''));
  const leadRouteStore = createSessionLeadRouteStore({ getCoreDb: () => db, tableExists });
  const leadTokenStore = createSessionLeadTokenStore({ getCoreDb: () => db, tableExists });
  db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(SESSION_ID);
  return {
    db,
    leadRouteStore,
    leadTokenStore,
    // The injection the adopt receives — the REAL store pair, bound by name.
    store: {
      getSessionLeadToken: (id) => leadTokenStore.get(id),
      deleteSessionLeadToken: (input) => leadTokenStore.remove(input),
      getSessionLeadRoute: (id) => leadRouteStore.get(id),
      setSessionLeadRoute: (row) => leadRouteStore.set(row),
      getCodingModelTransition: () => null,
    },
  };
}

// (1) The CREATE transaction's write: BOTH owner rows with the full binding (routedOwnerRows'
// payload), through the real stores — the same two writes lib/storage/session-create-transaction.js
// performs.
function writeCreateOwnerRows({ leadTokenStore, leadRouteStore }) {
  leadTokenStore.set({
    ctmSessionId: SESSION_ID, agent: 'claude', routeId: ROUTE, alias: ROUTE, model: MODEL,
    token: TOKEN, profileFingerprint: FP, factsRevision: FACTS, processGeneration: GENERATION,
    bindings: BINDINGS, providerThreadId: THREAD,
  });
  leadRouteStore.set({
    ctmSessionId: SESSION_ID, agent: 'claude', routeId: ROUTE, model: MODEL, display: MODEL,
    contextWindow: 200000, profileFingerprint: FP, factsRevision: FACTS, processGeneration: GENERATION,
  });
}

// The `actual` recipe the restore path builds (`actualLeadRouteOwner`) — matching the TOKEN row.
function actualRecipe() {
  const recipe = {
    sessionId: SESSION_ID, processGeneration: GENERATION, harness: 'claude-code',
    providerThreadId: THREAD, routeId: ROUTE, model: MODEL, wireModelId: MODEL,
    profileFingerprint: FP, factsRevision: FACTS, transitionId: null,
  };
  Object.defineProperty(recipe, 'isCurrentOwner', { value: () => true, enumerable: false });
  return recipe;
}

function fakeSupervisor() {
  const adopted = [];
  return {
    adopted,
    supervisor: {
      adoptLeadToken: async (input) => { adopted.push(input); return { ok: true }; },
      revokeLeadToken: async () => ({ ok: true }),
    },
  };
}

async function adopt(fixture, { supervisor, actual = actualRecipe() }) {
  return adoptRoutedLeadRoute({
    sessionId: SESSION_ID,
    row: fixture.leadTokenStore.get(SESSION_ID),
    actual,
    supervisor,
    store: fixture.store,
    revoke: async () => ({ ok: true }),
  });
}

function captureStderr(run) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try { run(); } finally { process.stderr.write = original; }
  return chunks.join('');
}

test('restart survival: the post-create lane write keeps the create binding, and the restart re-registers the token with its exact bindings', async () => {
  const fixture = realCoreFixture();
  try {
    writeCreateOwnerRows(fixture);
    // Exactly what lib/program/lane-launch.js now sends.
    fixture.leadRouteStore.set({ ctmSessionId: SESSION_ID, agent: 'claude', routeId: ROUTE, model: MODEL, display: MODEL, preserveBinding: true });

    const route = fixture.leadRouteStore.get(SESSION_ID);
    assert.equal(route.profile_fingerprint, FP, 'the lane write did not clobber the create binding');
    assert.equal(route.facts_revision, FACTS);
    assert.equal(route.process_generation, GENERATION);

    const { supervisor, adopted } = fakeSupervisor();
    const result = await adopt(fixture, { supervisor });

    assert.equal(result?.result.route_id, ROUTE, 'the routed lead is adopted (no silent refusal)');
    assert.equal(result?.result.model, MODEL);
    assert.deepEqual(adopted, [{
      token: TOKEN, ctmSessionId: SESSION_ID, purpose: 'routed-primary', delegateScope: true,
      aliases: [ROUTE], bindings: BINDINGS, processGeneration: GENERATION, harness: 'claude-code',
      providerThreadId: THREAD,
    }], 'the token is re-registered with its EXACT bindings');
    // The row was already correct: no repair write happened, and the token row is untouched.
    assert.deepEqual(fixture.leadRouteStore.get(SESSION_ID), route, 'no repair is needed when the row was never clobbered');
    assert.equal(fixture.leadTokenStore.get(SESSION_ID).token, TOKEN);
  } finally { fixture.db.close(); }
});

test('repair path: a route row clobbered by the PRE-FIX write still adopts (the token is re-registered) and the row is repaired', async () => {
  const fixture = realCoreFixture();
  try {
    writeCreateOwnerRows(fixture);
    // The pre-fix lane-launch write: no option, so the binding fields are upserted to NULL.
    fixture.leadRouteStore.set({ ctmSessionId: SESSION_ID, agent: 'claude', routeId: ROUTE, model: MODEL, display: MODEL });
    const clobbered = fixture.leadRouteStore.get(SESSION_ID);
    assert.equal(clobbered.profile_fingerprint, null, 'REGRESSION PREMISE: the old write clobbered the binding');
    assert.equal(clobbered.facts_revision, null);
    assert.equal(clobbered.process_generation, null);

    const { supervisor, adopted } = fakeSupervisor();
    const result = await adopt(fixture, { supervisor });

    assert.equal(result?.result.route_id, ROUTE, 'the overwrite signature is tolerated — the lead survives the deploying restart');
    assert.deepEqual(adopted.map((call) => call.token), [TOKEN], 'the token is re-registered exactly once');
    assert.deepEqual(adopted[0].bindings, BINDINGS);
    assert.equal(adopted[0].processGeneration, GENERATION);

    const repaired = fixture.leadRouteStore.get(SESSION_ID);
    assert.equal(repaired.profile_fingerprint, FP, 'the route row is repaired from the token row');
    assert.equal(repaired.facts_revision, FACTS);
    assert.equal(repaired.process_generation, GENERATION);
    assert.equal(repaired.display, MODEL, 'the route row keeps its own display');
    // The pre-fix write passed no contextWindow, so the row it left behind has none — and the repair
    // preserves the ROUTE row's own facts rather than inventing the token row's.
    assert.equal(repaired.context_window, null, '... and its own context_window');
  } finally { fixture.db.close(); }
});

test('a genuine mismatch on the real store refuses (null), reports stage=route, and never reaches the proxy', async () => {
  const fixture = realCoreFixture();
  try {
    writeCreateOwnerRows(fixture);
    // A REAL mismatch: the active route row names a different route than the token row.
    fixture.leadRouteStore.set({ ctmSessionId: SESSION_ID, agent: 'claude', routeId: 'other-route', model: MODEL, display: MODEL });

    const { supervisor, adopted } = fakeSupervisor();
    const recorder = createRecorder();
    let result;
    const stderr = captureStderr(() => { result = adoptRoutedLeadRoute({ sessionId: SESSION_ID, row: fixture.leadTokenStore.get(SESSION_ID), actual: withAdoptFailure(actualRecipe(), recorder), supervisor, store: fixture.store, revoke: async () => ({ ok: true }) }); });

    assert.equal(await result, null);
    assert.equal(adopted.length, 0, 'a refused route never reaches the proxy');
    assert.deepEqual(recorder.state.failure, { stage: 'route', reason: 'active_route_mismatch', cause: 'active_route_mismatch' });
    assert.equal(stderr.includes('[lead-route] adopt refused'), true, 'the refusal is reported, never silent');
    assert.equal(stderr.includes(TOKEN), false, 'the token is never printed');
  } finally { fixture.db.close(); }
});
