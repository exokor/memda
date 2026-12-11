'use strict';

// @test-inputs: ../lib/program/lane-launch.js ../lib/migrations/v45-session-lead-route.js ../lib/migrations/v46-session-lead-token.js ../lib/storage/session-lead-route-store.js ../lib/storage/session-create-transaction.js ../lib/session-create/lead-route-owner-rows.js

// Economy lane on a ROUTED model:
// `launchLaneSession`: a routed lane launch against a REAL core.db whose foreign keys are ON.
//
// THE REGRESSION THIS FILE PINS: `session_lead_route` (migration v45) and `session_lead_token`
// (migration v46) both declare `ctm_session_id ... REFERENCES ctm_sessions(id) ON DELETE CASCADE`, and
// a BRAND-NEW session has NO `ctm_sessions` row until its create path's own transaction inserts one —
// which happens AFTER the PTY spawn (lib/session-create/subagent-launch-preparation.js: "A
// BRAND-NEW session has no `ctm_sessions` row until the create transaction below runs (AFTER the
// spawn)"). So the lane's original ordering — write `session_lead_route` for the PRE-ALLOCATED id
// BEFORE the create — could only ever fail `SQLITE_CONSTRAINT_FOREIGNKEY` (the live failure:
// `[db-owner] op=setSessionLeadRoute code=SQLITE_CONSTRAINT_FOREIGNKEY`), and, because that write sat
// OUTSIDE lane-launch's try/catch, the throw escaped as an HTTP `internal_error` and left the lane row
// live-but-sessionless (a retry with the same slug was then refused `lane_slug_taken`).
//
// The fix under test: the route rides the CREATE MESSAGE (`_launchLeadRoute` — the ONE one-shot target
// the lead-model switch already carries, read by
// lib/session-create/provider-process/parts/01-read-codex.js before it consults the stored row) and the
// durable `session_lead_route` row is written AFTER the create, when its FK target exists.
//
// And the SECOND site of the same FK bug, fixed the way the NATIVE carrier already fixed it: the routed
// launch used to persist its OWN owner rows — `session_lead_token` (v46) and `session_lead_route` (v45),
// both FK-bound — at PREPARE time, and to REFUSE the launch (`token_persist_failed`) when that write
// threw. For a BRAND-NEW session it always threw. `prepareLeadRoute` now defers them
// (`deferOwnerRowToSessionCreate`, the SAME condition the native carrier uses) and the create transaction
// writes them after `upsertSession` inserted the row they reference.
//
// Tier: integration. The store is the REAL `../db.js` module over a cloned core.db (foreign keys ON),
// so the FK is the shipped one — never a fixture that re-declares the constraint.

const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { launchLaneSession, laneBriefClientMessageId } = require('../lib/program/lane-launch');

let db;
let tmpDir;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-routed-'));
  process.env.CTM_DATA_DIR = tmpDir;
  delete require.cache[require.resolve('../db.js')];
  db = require('../db.js');
  db.initDb();
});

after(() => {
  try { db.closeDb && db.closeDb(); } catch { /* best-effort teardown */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort teardown */ }
});

const LANE_ID = 'lane-routed-0000-0000-0000-000000000001';
const ROUTE = 'portkey-int-example-dev-modal';
const MODEL = 'deepseek-v4p1-flash';

const BASE = Object.freeze({
  ticketId: 'lane_abc123',
  title: 'oss/lane-economy',
  cwd: '/repo/prog',
  harness: 'claude-code',
  briefText: 'do the thing',
});

/** The create message, captured as the create path would see it. `sessionId` keeps one test's rows out of another's. */
function capturingDeps(over = {}, sessionId = LANE_ID) {
  const calls = { created: [], submitted: [], leadRoutes: [] };
  return {
    calls,
    deps: {
      newSessionId: () => sessionId,
      resolveGitCommonDir: async () => '',
      submitPrompt: async (args) => { calls.submitted.push(args); return { ok: true }; },
      ...over,
    },
  };
}

/**
 * A `createSession` that behaves like the REAL create path's persistence half: the `ctm_sessions` row
 * is inserted through the shipped transaction (`db.createSessionWithStartupTask`, the same call
 * lib/session-create/provider-process/parts/02-create-provider.js makes), and it is the ONLY thing in
 * this file that creates that row.
 */
async function realCreateSession(msg) {
  db.createSessionWithStartupTask({
    sessionId: msg.id,
    label: msg.title,
    cmd: msg.cmd,
    args: msg.args,
    cwd: msg.cwd,
    model_id: msg.model_id,
    sessionData: {
      agentSessionId: `${msg.id}-agent`,
      provider: 'claude',
      cwd: msg.cwd,
      title: msg.title,
      projectPath: msg.cwd,
    },
  });
  return { id: msg.id };
}

/** The real routed-body read, through the shipped store reader (never a raw SELECT). */
function routeRowOf(id) {
  return db.getSessionLeadRoute(id);
}

describe('routed lane launch against a real core.db with foreign keys ON', () => {
  test('REGRESSION PREMISE: both routed row writers are FK-bound to ctm_sessions, so a pre-create write can only fail', () => {
    const core = db.getDomainDb('core');
    assert.equal(core.pragma('foreign_keys', { simple: true }), 1,
      'the shipped core handle enforces foreign keys — this file would be vacuous otherwise');
    const orphan = 'no-such-session-0000-0000-0000-000000000002';
    // The lane's OLD pre-create write (lib/program/lane-launch.js before the fix): session_lead_route
    // for an id no create has inserted yet.
    assert.throws(
      () => db.setSessionLeadRoute({ ctmSessionId: orphan, agent: 'claude', routeId: ROUTE, model: MODEL, display: MODEL }),
      /FOREIGN KEY constraint failed/,
      'the pre-create route write fails the FK — exactly the live SQLITE_CONSTRAINT_FOREIGNKEY',
    );
    // The same FK binds the routed launch OWNER write (session_lead_token + session_lead_route in one
    // transaction). This is the SECOND site of the same bug: lib/session-create/lead-route-launch.js
    // #prepareLeadRoute persists the routed rows at PREPARE time, i.e. before the create transaction —
    // see the KNOWN GAP test at the bottom of this file.
    assert.throws(
      () => db.recordLeadRouteLaunchOwnership({
        ctmSessionId: orphan, agent: 'claude', routeId: ROUTE, alias: ROUTE, model: MODEL, display: MODEL,
        ownership: {
          token: `ctml_${'a'.repeat(32)}`, processGeneration: 1, transitionId: null, staged: false,
          profileFingerprint: 'b'.repeat(64), factsRevision: 'c'.repeat(64), providerThreadId: 'thread-1',
        },
        bindings: [{ alias: ROUTE, wireModelId: MODEL, harness: 'claude-code', metadataRevision: 'c'.repeat(64) }],
      }),
      /FOREIGN KEY constraint failed/,
      'the routed launch owner write is FK-bound too',
    );
  });

  test('a routed lane launches, the route rides the create message and the row lands once ctm_sessions exists', async () => {
    // The create path resolves BEFORE its detached startup_tasks/ctm_sessions write settles (it sends
    // `created` optimistically), so the session it returns carries that pending promise — which is what
    // the lane's durability write waits on.
    let settleCreateRow;
    const pendingCreateRow = new Promise((resolve) => { settleCreateRow = resolve; });
    let wroteBeforeRow = null;
    const { deps, calls } = capturingDeps({
      createSession: async (msg) => { calls.created.push(msg); await realCreateSession(msg); return { id: msg.id, _startupPersistence: pendingCreateRow }; },
      writeLeadRoute: async (row) => { wroteBeforeRow = false; calls.leadRoutes.push(row); return db.setSessionLeadRoute(row); },
    });
    const launchPromise = launchLaneSession({ ...BASE, model: MODEL, route: ROUTE, effort: 'high' }, deps);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(wroteBeforeRow, null, 'the durability write waits on the create row the FK needs');
    settleCreateRow(true);
    const result = await launchPromise;

    assert.equal(result.ok, true, `expected a launched lane, got ${JSON.stringify(result)}`);
    assert.equal(result.ctm_session_id, LANE_ID);
    assert.equal(result.argv_model, MODEL);

    // The spawn path's read side: the route rides the create message for the PRE-ALLOCATED id, so the
    // provider process needs no row yet (01-read-codex.js reads `msg._launchLeadRoute` first).
    const msg = calls.created[0];
    assert.equal(msg.id, LANE_ID);
    assert.deepEqual(msg._launchLeadRoute, { routeId: ROUTE, model: MODEL, display: MODEL });
    // ... and the argv still names the routed model (the lane's model always rides its own argv).
    assert.equal(msg.args[msg.args.indexOf('--model') + 1], MODEL);
    assert.equal(msg._isRestore, false);

    // The durable row, written AFTER the create when its FK target exists.
    assert.deepEqual(calls.leadRoutes, [{ ctmSessionId: LANE_ID, agent: 'claude', routeId: ROUTE, model: MODEL, display: MODEL, preserveBinding: true }]);
    const row = routeRowOf(LANE_ID);
    assert.ok(row, 'session_lead_route row exists');
    assert.equal(row.route_id, ROUTE);
    assert.equal(row.model, MODEL);
    assert.equal(row.agent, 'claude');
    // The FK target itself exists — the fact the pre-create write could not rely on.
    assert.ok(db.getDomainDb('core').prepare('SELECT 1 FROM ctm_sessions WHERE id = ?').get(LANE_ID),
      'ctm_sessions row exists');
    // The brief rides the create argv, never typed.
    assert.deepEqual(calls.submitted, []);
    assert.equal(calls.created[0].args.at(-1), BASE.briefText);
    assert.equal(result.brief_delivery?.message_id, laneBriefClientMessageId(BASE.ticketId));
  });

  test('a non-routed (default-tier) launch is unchanged — no route target, no route write, no route row', async () => {
    const nativeId = 'lane-native-0000-0000-0000-000000000009';
    const { deps, calls } = capturingDeps({
      createSession: async (msg) => { calls.created.push(msg); return realCreateSession(msg); },
      writeLeadRoute: async (row) => { calls.leadRoutes.push(row); return row; },
    }, nativeId);
    const result = await launchLaneSession({ ...BASE, model: 'claude-opus-5-5' }, deps);
    assert.equal(result.ok, true);
    assert.equal(result.ctm_session_id, nativeId);
    const msg = calls.created[0];
    assert.equal(Object.hasOwn(msg, '_launchLeadRoute'), false, 'a native lane never carries a route target');
    assert.equal(Object.keys(msg).some((key) => key.startsWith('_launch')), false, 'no _launch* control key rides a native lane create');
    assert.deepEqual(calls.leadRoutes, [], 'nothing writes a route row for a native lane');
    assert.equal(routeRowOf(nativeId), null, 'no session_lead_route row for a native lane');
  });
});

describe('a routed lane launch that fails is a named failure, never a throw', () => {
  test('a throwing createSession lands as session_create_failed with no route row written', async () => {
    const { deps, calls } = capturingDeps({
      createSession: async () => { throw new Error('spawn refused'); },
      writeLeadRoute: async (row) => { calls.leadRoutes.push(row); return row; },
    });
    const result = await launchLaneSession({ ...BASE, model: MODEL, route: ROUTE }, deps);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'session_create_failed');
    assert.equal(result.message, 'spawn refused');
    assert.deepEqual(calls.leadRoutes, [], 'no route row is written for a session that never existed');
  });

  test('a failing route write lands as lead_route_write_failed (the FK case), never an uncaught internal_error', async () => {
    const { deps } = capturingDeps({
      createSession: async (msg) => realCreateSession(msg),
      // The exact shape the live server produced before the fix.
      writeLeadRoute: async () => { throw new Error('FOREIGN KEY constraint failed'); },
    });
    const result = await launchLaneSession({ ...BASE, model: MODEL, route: ROUTE }, deps);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'lead_route_write_failed');
    assert.equal(result.ctm_session_id, LANE_ID, 'the created session id is reported, so the caller can record it');
    assert.match(result.message, /FOREIGN KEY constraint failed/);
  });

  test('a routed launch without the durability writer is still refused before any create', async () => {
    const { deps, calls } = capturingDeps({ createSession: async (msg) => { calls.created.push(msg); return { id: msg.id }; } });
    const result = await launchLaneSession({ ...BASE, model: MODEL, route: ROUTE }, deps);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'lead_route_writer_missing');
    assert.deepEqual(calls.created, [], 'nothing is launched unrouted');
  });
});

// ------------------------------------------------------------------------------------------------
// The ROUTED prepare step's own owner rows (the second site of the same FK bug)
//
// `prepareLeadRoute` (lib/session-create/lead-route-launch.js) used to persist the routed owner union —
// `session_lead_token` AND `session_lead_route`, in one `recordLeadRouteLaunchOwnership` call — as soon
// as the token was registered, i.e. BEFORE the create transaction inserts `ctm_sessions`, and to REFUSE
// the launch (`token_persist_failed`) when that write threw. For a BRAND-NEW session it always threw
// (the pre-fix failure was a `[lead-route] token persist failed ... FOREIGN KEY constraint failed`).
//
// The fix is the deferral the NATIVE carrier already used (subagent-launch-preparation.js
// `deferOwnerRowToSessionCreate` -> the create transaction's `leadTokenRow`): the prepare step writes
// nothing, keeps the token LIVE, hands the exact rows back privately, and the create transaction —
// lib/storage/session-create-transaction.js — writes BOTH rows after `upsertSession` inserted the row
// their FK needs, on its own core handle.
// ------------------------------------------------------------------------------------------------

/** The prepare step's injected fakes: no proxy, no network, no live Memda read. */
function routedPrepareDeps() {
  const factsRevision = 'a'.repeat(64);
  const supervisor = {
    DEFAULT_PORT: 3459,
    isRunning: () => true,
    registerLeadToken: async () => ({ ok: true, token: `ctml_${'7'.repeat(32)}` }),
    revokeLeadToken: async () => ({ ok: true }),
  };
  const profile = {
    fingerprint: 'f'.repeat(64), factsRevision, catalogPath: '/tmp/ctm-lane-route-profile.json',
    artifactBytes: 32, effectiveContext: 950000, autoCompactThreshold: 900000, historyKinds: ['text'],
    nativeCompact: 'unsupported', evidenceReceipt: 'test-profile', contextEnv: {},
  };
  const readiness = {
    resolveRoute: async ({ route, model }) => ({
      alias: route, model, baseUrl: 'http://upstream.invalid',
      deployment: {
        version: 1, providerId: route, routeId: route, wireModelId: model, identityId: model,
        factsRevision, protocol: 'openai-responses', contextTokens: 1000000, maxOutputTokens: 65536,
        inputModalities: ['text'], reasoningLevels: ['low'],
      },
    }),
    waitForProxyHealth: async () => true,
    pushRoutesIfNeeded: async () => {},
    probeUpstream: async () => {},
  };
  const store = { setSessionLeadToken: async () => ({ ok: true }), stageSessionLeadToken: async () => 1, deleteSessionLeadToken: async () => 1 };
  return { supervisor, readiness, store, profile };
}

describe('a routed lead’s owner rows, prepared against a real core.db with foreign keys ON', () => {
  test('a BRAND-NEW session defers BOTH rows to the create transaction — no token_persist_failed', async () => {
    const { prepareLeadRoute } = require('../lib/session-create/lead-route-launch');
    const { supervisor, readiness, store, profile } = routedPrepareDeps();
    const sessionId = 'lane-routed-fresh-0000-0000-0000-000000000010';

    const lr = await prepareLeadRoute(
      {
        sessionId, agent: 'claude', routeId: ROUTE, model: MODEL, plannedGeneration: 1,
        providerThreadId: 'thread-fresh',
        // What the spawn path sets for a non-restore create (01-read-codex.js), the SAME condition the
        // native carrier passes (lib/session-create/subagent-launch-preparation.js).
        deferOwnerRowToSessionCreate: true,
      },
      {
        supervisor, readiness, store, profileLoader: async () => profile,
        // The production ownership writer: the very call that used to throw SQLITE_CONSTRAINT_FOREIGNKEY
        // here (it writes both rows, and `session_lead_route`'s FK target does not exist yet).
        recordLeadRouteLaunchOwnership: db.recordLeadRouteLaunchOwnership,
      },
    );

    // (1) NOT refused: before the fix this was `{ ok: false, reason: 'token_persist_failed' }`.
    assert.equal(lr.ok, true, `expected a prepared route, got ${JSON.stringify({ reason: lr.reason, detail: lr.detail })}`);
    // (2) nothing FK-bound is written before the session exists.
    assert.equal(db.getSessionLeadToken(sessionId), null, 'no session_lead_token row at prepare time');
    assert.equal(db.getSessionLeadRoute(sessionId), null, 'no session_lead_route row at prepare time');
    // (3) the token is still LIVE (the PTY-exit revoke and the later adoption both read it) and the exact
    // rows travel back PRIVATELY: non-enumerable, so no spread/JSON copy can carry a live lead token.
    assert.match(lr.token, /^ctml_[0-9a-f]{32}$/);
    const payload = lr.routedOwnerRows;
    assert.ok(payload, 'the deferred payload rides the result');
    assert.equal(Object.keys(lr).includes('routedOwnerRows'), false, 'a spread copy must never carry the token');
    assert.equal(Object.getOwnPropertyDescriptor(lr, 'routedOwnerRows').enumerable, false);
    assert.equal(payload.tokenRow.ctmSessionId, sessionId);
    assert.equal(payload.tokenRow.routeId, ROUTE);
    assert.equal(payload.tokenRow.alias, ROUTE);
    assert.equal(payload.routeRow.ctmSessionId, sessionId);
    assert.equal(payload.routeRow.routeId, ROUTE);
    assert.equal(payload.routeRow.model, MODEL);

    // (4) the CREATE TRANSACTION writes both rows, in the same transaction that inserts `ctm_sessions`
    // (exactly how lib/session-create/provider-process/parts/02-create-provider.js hands the payload over).
    db.createSessionWithStartupTask({
      sessionId, label: BASE.title, cmd: 'claude', args: [], cwd: BASE.cwd, model_id: MODEL,
      sessionData: { agentSessionId: `${sessionId}-agent`, provider: 'claude', cwd: BASE.cwd, title: BASE.title },
      leadTokenRow: payload,
    });
    const tokenRow = db.getSessionLeadToken(sessionId);
    const routeRow = db.getSessionLeadRoute(sessionId);
    assert.ok(tokenRow, 'session_lead_token row exists after the create transaction');
    assert.equal(tokenRow.route_id, ROUTE);
    assert.equal(tokenRow.alias, ROUTE);
    assert.equal(tokenRow.process_generation, 1);
    assert.ok(routeRow, 'session_lead_route row exists after the create transaction');
    assert.equal(routeRow.route_id, ROUTE);
    assert.equal(routeRow.model, MODEL);
    assert.equal(routeRow.agent, 'claude');
    assert.equal(routeRow.process_generation, 1);
    assert.ok(db.getDomainDb('core').prepare('SELECT 1 FROM ctm_sessions WHERE id = ?').get(sessionId),
      'the FK target both rows reference exists');
  });

  test('a RESTORE (an existing session) still writes both rows at prepare time, unchanged', async () => {
    const { prepareLeadRoute } = require('../lib/session-create/lead-route-launch');
    const { supervisor, readiness, store, profile } = routedPrepareDeps();
    const sessionId = 'lane-routed-restore-0000-0000-0000-000000000011';
    // A restore/relaunch: the `ctm_sessions` row already exists (it is what an adoption reads).
    db.createSessionWithStartupTask({
      sessionId, label: BASE.title, cmd: 'claude', args: [], cwd: BASE.cwd, model_id: MODEL,
      sessionData: { agentSessionId: `${sessionId}-agent`, provider: 'claude', cwd: BASE.cwd, title: BASE.title },
    });

    const lr = await prepareLeadRoute(
      {
        sessionId, agent: 'claude', routeId: ROUTE, model: MODEL, plannedGeneration: 2,
        providerThreadId: 'thread-restore',
        // What the spawn path sets for a restore: NOTHING is deferred.
        deferOwnerRowToSessionCreate: false,
      },
      {
        supervisor, readiness, store, profileLoader: async () => profile,
        recordLeadRouteLaunchOwnership: db.recordLeadRouteLaunchOwnership,
      },
    );

    assert.equal(lr.ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(lr, 'routedOwnerRows'), false,
      'a restore writes its rows here — there is nothing to defer');
    const tokenRow = db.getSessionLeadToken(sessionId);
    const routeRow = db.getSessionLeadRoute(sessionId);
    assert.ok(tokenRow, 'the restore writes session_lead_token at prepare time, as before');
    assert.ok(routeRow, 'the restore writes session_lead_route at prepare time, as before');
    assert.equal(routeRow.route_id, ROUTE);
    assert.equal(routeRow.process_generation, 2);
  });

  test('the deferral condition is ONE shared rule, so the routed and native carriers cannot drift', () => {
    const { defersOwnerRowsToSessionCreate } = require('../lib/session-create/lead-route-owner-rows');
    assert.equal(defersOwnerRowsToSessionCreate({}), true, 'a create with no `_isRestore` is brand-new');
    assert.equal(defersOwnerRowsToSessionCreate({ _isRestore: false }), true);
    assert.equal(defersOwnerRowsToSessionCreate({ _isRestore: true }), false, 'a restore keeps its prepare-time write');
  });
});
