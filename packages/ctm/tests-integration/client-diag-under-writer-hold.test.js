'use strict';

// The `client-loaf-burst` evidence row must reach
// session_diagnostics. Its durable path is the batched pipeline in server.js (`_diagBatcher`)
// -> db-owner worker -> SQLite. Two independent loss modes live on that path:
// * the flush is a BEST-EFFORT db-owner op whose rejection is swallowed by `.catch(() => {})`
// (server.js `_diagBatcher.flush`), and
// * a HELD base writer makes that op fail outright — either refused up front by the degraded
// guard (lib/db-owner-worker-client.js) or killed in the isolation recycle that rejects
// every pending request.
// The evidence events therefore get their own ring plus a non-best-effort flush that
// re-queues the batch on rejection (lib/session-diagnostic-evidence.js, lib/kernel/diag-log.js).
// tests/session-diagnostic-evidence.test.js pins that machinery in isolation; THIS file is the
// end-to-end proof, against a real booted server and a real held base writer.
// One held writer, three arms:
// A) EVIDENCE — a `client-diag` `loaf-burst` beacon sent DURING the hold must still land in
// session_diagnostics. Its flush is rejected by the recycle and retried; that retry is the
// fix (without it the row is lost exactly like arm B).
// B) NEGATIVE — non-evidence beacons sent in the same window never land. This pre-existing loss
// is not what the fix addresses (and must not be blamed for): the regular flush is best-effort
// and swallows its rejection.
// C) CONTROL — a non-evidence beacon sent AFTER the writer recovers DOES land, proving arm B is
// the hold's doing and not a broken beacon path/transport.
// THE WRITER HOLD. POST /api/diagnostics/test/db-owner-wedge
// (server.js apiDiagnosticsTestDbOwnerWedge; gated on DEV_CTM_PORT **and**
// CTM_TEST_DB_OWNER_WEDGE=1) dispatches `testHoldWriteLock` = `BEGIN IMMEDIATE` +
// `await setTimeout(durationMs)` (workers/db-owner-worker.js) on the serial worker pump, so every
// later op waits behind it. The worker's own async op deadline fires before the requested hold
// (lib/db-owner-op-deadline.js's bulk floor), so the op is answered OP_DEADLINE after a few
// seconds, which recycles the worker's isolation and REJECTS every pending request (its recycle
// log line names the pending op). That recycle rejection IS the loss mechanism under test, and it
// still far exceeds the 500 ms flush window this test uses.
// WHY THIS FILE TURNS THE DOMAIN SPLIT OFF (CTM_DB_DOMAIN_SPLIT=0) — the one
// place the test deviates from the default configuration:
// This file holds the base writer and asserts the row lands in session_diagnostics (the telemetry
// domain). In a DEFAULT dev/test instance that is two different writers. The split flag is
// default-ON and fast-flips an empty dataDir at boot: settings says
// `domain_routing_flip:telemetry = "flipped"`, session_diagnostics physically exists ONLY in
// telemetry.db, the base file holds `_retired_split__session_diagnostics`, and a wedge on the base
// writer does NOT delay a diagnostics row. lib/dal.js's `resolveDomain('flushSessionDiagnostics')` ->
// 'telemetry' -> telemetry owner-worker client is why.
// The dev fault-injection op cannot hold the telemetry writer: `testHoldWriteLock` carries no
// OP_META domain (lib/db-owner-op-registry.js) so `_runCtmDbWorkerOp` always dispatches it to
// the BASE worker, and no route exposes a domain-targeting wedge (`grep api/diagnostics/test` ->
// block-main, pairable-origins, codex-burst, db-owner-wedge, session-stream-progress).
// So the split is switched off here, which makes the base worker the diagnostics writer — i.e.
// exactly the "base writer + session_diagnostics in one file" topology the requirement describes,
// and the topology db.js's protected lane is written for. With the split on, a base-writer hold is
// simply not the hazard the guards address; the fix itself is routing-independent (its own ring,
// a non-best-effort flush, and a requeue-and-retry on any rejection — the telemetry writer can be
// degraded/recycled the same way).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startServer } = require('../tests/helpers/server-fixture');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

// the only deadline a wait in this file carries is the tier hang guard.
const HANG_GUARD_MS = hangGuardMsFor(__filename);

// The hold we ASK for. The worker's own deadline caps the effective hold below this — see above.
const HOLD_REQUEST_MS = 15_000;
// Generous budget for the evidence row to become durable: the flush is rejected at the
// recycle and the retry lands the row shortly after.
const EVIDENCE_DEADLINE_MS = 90_000;
// The per-`(event, client, session)` client-diag throttle is 1000 ms (lib/client-diag-handler.js),
// so distinct ROW COUNT needs distinct event NAMES — one name each, all in the same flush window.
const NEGATIVE_ROWS = 40;
const NEGATIVE_EVENT_PREFIX = 'regular';
const EVIDENCE_EVENT = 'loaf-burst';            // -> recorded as 'client-loaf-burst'
const RECORDED_EVIDENCE_EVENT = 'client-loaf-burst';
const LOAF_MAX_DUR_MS = 30_000;                 // a main-thread LoAF burst duration, in ms

let server = null;
let dataDir = null;
let wsUrl = null;

function awaitMessage(ws, predicate, timeoutMs, describe) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`timed out after ${timeoutMs}ms waiting for ${describe}`));
    }, timeoutMs);
    function onMessage(raw) {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: non-JSON frame */ }
      if (!predicate(msg)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(msg);
    }
    ws.on('message', onMessage);
  });
}

// The app's own durable read surface for this table (server.js apiDiagnosticsSessionDiagnostics ->
// read-pool op 'listSessionDiagnostics', which reads the TELEMETRY-domain handle). Returns [] on a
// non-200 so the caller can decide whether a transient failure is worth polling through.
async function readDurableRows(sessionId) {
  const res = await testFetch(
    `${server.url}/api/diagnostics/session-diagnostics?session=${encodeURIComponent(sessionId)}&hours=24&limit=500`,
  );
  if (res.status !== 200) return null;
  const body = await res.json();
  return Array.isArray(body?.rows) ? body.rows : null;
}

const negativeEventName = (i) => `${NEGATIVE_EVENT_PREFIX}-${String(i).padStart(3, '0')}`;
const recordedNegativeEvents = new Set(
  Array.from({ length: NEGATIVE_ROWS }, (_, i) => `client-${negativeEventName(i)}`),
);

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-diag-writer-hold-'));
  server = await startServer({
    dataDir,
    readyTimeoutMs: HANG_GUARD_MS,
    // `env` may be a function of (port, url): DEV_CTM_PORT must name THIS booted instance for the
    // dev-only fault-injection route to exist at all (apiDiagnosticsTestDbOwnerWedge 404s without
    // it), and CTM_TEST_DB_OWNER_WEDGE=1 is its second, independent gate.
    env: (port) => ({
      DEV_CTM_PORT: String(port),
      CTM_TEST_DB_OWNER_WEDGE: '1',
      // Shrink the flush window so both the first dispatch and the evidence retry land inside the
      // ~10 s hold with room to spare. Read directly by server.js (~:2566).
      CTM_SESSION_DIAGNOSTIC_FLUSH_MS: '500',
      // See "WHY THIS FILE TURNS THE DOMAIN SPLIT OFF" above: with the split on (the default) the
      // diagnostics flush is domain-routed to the telemetry writer, which the base-writer wedge
      // cannot hold. Off, the base writer IS the session_diagnostics writer.
      CTM_DB_DOMAIN_SPLIT: '0',
    }),
  });
  wsUrl = `ws://127.0.0.1:${server.port}`;
});

after(async () => {
  if (server) {
    await server.stop();
    server = null;
  }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a wake/freeze evidence row survives a held base writer; non-evidence rows do not', async (t) => {
  // ── one live session (a `/bin/cat` PTY — the beacon needs a real session id) ────────────────
  const ws = await connectTerminalWebSocket(wsUrl);
  t.after(() => { try { ws.close(); } catch { /* expected: best-effort socket teardown */ } });
  const label = `writer-hold-${Date.now()}`;
  // The create is watched for BOTH outcomes on its own socket. A create is the first thing the
  // launch path needs a durable generation for (lib/session-create/provider-process.js refuses a
  // plan without one, and server.js's handleCreatePrepared answers the same refusal with a typed
  // `{type:'error'}` frame), so a cold flag-off boot with no coding_session_launch_generations
  // table refuses create rather than hanging — and a predicate that only watched for `created`
  // reported that typed refusal as a 20 s "session create" timeout. Matching the refusal here
  // turns it into the exact code/message plus the fixture log tail; the assertion below still
  // requires a real `created` frame, because this file's whole point is a LIVE session.
  const createdPromise = awaitMessage(
    ws,
    (m) => (m.type === 'created' && m.label === label) || m.type === 'error',
    HANG_GUARD_MS,
    'session create (created for this label, or a typed refusal)',
  );
  ws.send(JSON.stringify({ type: 'create', label, cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 80, rows: 24 }));
  const created = await createdPromise;
  assert.equal(
    created.type, 'created',
    'session create must succeed against a real durable generation counter; got the refusal '
    + `${JSON.stringify({ code: String(created.code || '').slice(0, 120), message: String(created.message || '').slice(0, 300) })}`
    + `\nserver log tail:\n${server.getLog().slice(-2000)}`,
  );
  const sessionId = created.id;
  assert.ok(sessionId, `session id invented by the server (log tail: ${server.getLog().slice(-1500)})`);
  // The generation this PTY was launched under is the one the durable allocator reserved — a
  // positive safe integer, never a 0/missing fallback (which is a refusal, not a launch).
  assert.ok(
    Number.isSafeInteger(created.processGeneration) && created.processGeneration > 0,
    `created.processGeneration must be a positive safe integer, got ${JSON.stringify(created.processGeneration)}`,
  );

  // ── hold the base writer ────────────────────────────────────────────────────────────────────
  const wedgeRes = await testFetch(`${server.url}/api/diagnostics/test/db-owner-wedge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ durationMs: HOLD_REQUEST_MS }),
  });
  const wedgeBody = await wedgeRes.json().catch(() => null);
  assert.equal(
    wedgeRes.status, 202,
    `db-owner wedge accepted (DEV_CTM_PORT + CTM_TEST_DB_OWNER_WEDGE must both be set on the `
    + `child; got ${wedgeRes.status} ${JSON.stringify(wedgeBody)}; log tail: ${server.getLog().slice(-1500)})`,
  );
  assert.equal(wedgeBody.durationMs, HOLD_REQUEST_MS);

  // ── DURING the hold: one evidence beacon, then NEGATIVE_ROWS non-evidence beacons ───────────
  // Order matters only in that everything must be enqueued inside the first flush window (~500 ms)
  // so ONE evidence batch and ONE regular batch are in flight when the recycle rejects them.
  ws.send(JSON.stringify({
    type: 'client-diag',
    id: sessionId,
    event: EVIDENCE_EVENT,
    details: {
      entries: [{
        fn: '_paintAllTerminals', src: 'public/js/core/render.js:1204', dur: LOAF_MAX_DUR_MS,
        forcedLayoutMs: 10_000, pauseMs: 20_000, blockingMs: 25_000, invoker: 'desktop',
      }],
    },
  }));
  for (let i = 0; i < NEGATIVE_ROWS; i += 1) {
    ws.send(JSON.stringify({
      type: 'client-diag',
      id: sessionId,
      event: negativeEventName(i),
      details: { marker: 'negative', seq: i },
    }));
  }

  // ── arm A: the evidence row MUST reach durable storage, despite the hold ─────────────────────
  let rows = null;
  try {
    rows = await waitFor(async () => {
      const r = await readDurableRows(sessionId);
      if (!r) return null; // transient read failure — keep polling
      return r.some((row) => row.event === RECORDED_EVIDENCE_EVENT) ? r : null;
    }, { timeoutMs: EVIDENCE_DEADLINE_MS, intervalMs: 500, label: 'durable client-loaf-burst row' });
  } catch (error) {
    assert.fail(
      `the evidence row never became durable under the writer hold — is not fixed.\n${error.message}\n`
      + `server log tail:\n${server.getLog().slice(-4000)}`,
    );
  }

  // WHICH WAY the row survived matters: the fix is "rejected -> retained -> retried", not "the
  // hold happened to end first". The batcher says so on the wire (server.js `onEvidenceRetained`),
  // so pin it — this line is the difference between proving the retry and proving nothing.
  assert.match(
    server.getLog(), /\[session-diagnostic\] evidence flush failed; retained \d+ row\(s\)/,
    'the evidence flush must have been REJECTED by the writer hold (and then retained + retried)',
  );

  const evidenceRow = rows.find((row) => row.event === RECORDED_EVIDENCE_EVENT);
  assert.equal(evidenceRow.session_id, sessionId);
  // The row that landed is the beacon we sent, sanitized by routeLoafBurstToMainloopDiag
  // (lib/kernel/diag-log.js) — not some other session's row the read happened to return.
  assert.equal(evidenceRow.payload.maxDurMs, LOAF_MAX_DUR_MS, 'the LoAF burst duration is what landed');
  assert.equal(evidenceRow.payload.count, 1);
  assert.equal(evidenceRow.payload.entries?.[0]?.fn, '_paintAllTerminals');

  // ── arm C: control — a non-evidence row sent AFTER recovery lands normally ──────────────────
  // Without this, arm B could be satisfied by a broken beacon path rather than by the hold. It is
  // also arm B's causal barrier: the control row rides the SAME regular batcher, enqueued after
  // every arm-B beacon, so once it is durable any arm-B row still buffered (merely late, not lost)
  // would have flushed with or before it.
  const controlEvent = 'control';
  ws.send(JSON.stringify({ type: 'client-diag', id: sessionId, event: controlEvent, details: { marker: 'control' } }));
  const controlRow = await waitFor(async () => {
    const r = await readDurableRows(sessionId);
    if (!r) return null;
    return r.find((row) => row.event === `client-${controlEvent}`) || null;
  }, { intervalMs: 500, label: 'durable control row after recovery' });
  assert.equal(controlRow.session_id, sessionId);
  assert.equal(controlRow.payload.marker, 'control');

  // ── arm B: the non-evidence rows enqueued in the SAME window are the pre-existing loss ──────
  const afterRows = await readDurableRows(sessionId);
  assert.ok(afterRows, 'read route still answers after the writer recovered');
  const landedNegative = afterRows.filter((row) => recordedNegativeEvents.has(row.event));
  assert.equal(
    landedNegative.length, 0,
    `the ${NEGATIVE_ROWS} non-evidence rows sent under the same hold must NOT land (pre-existing `
    + `best-effort loss); landed: ${landedNegative.map((r) => r.event).join(', ')}`,
  );
  // …and the evidence row is still there (nothing evicted it while we waited).
  assert.ok(
    afterRows.some((row) => row.event === RECORDED_EVIDENCE_EVENT),
    'the evidence row is still durable after the control row landed',
  );
});

// ── Focused unit tests for the two request-zone mechanisms. The integration test above
// (via its after-hook's baseline comparison) is the end-to-end proof; these pin the MECHANISM in
// isolation so the fix cannot silently regress without re-booting a server. They run in the parent
// process and never touch the booted child (rule H-7: no in-tree writes).

test('focused: the open-question store warms its one map at construction, so openCount never SELECTs', async () => {
  const { createOwnerQuestions } = require('../lib/program/owner-questions');
  // A counting fake core handle: no sqlite, no server — the map's ONE statement is all we watch.
  const statements = [];
  const fakeDb = { prepare: (sql) => { statements.push(sql); return { all: () => [], get: () => null }; } };
  const selects = () => statements.filter((sql) => sql.includes('SELECT asker_session_id, id, question_text')).length;
  const questions = createOwnerQuestions({ store: async () => null, db: () => fakeDb, nowMs: () => 1 });

  // The boot warm is scheduled at construction; one turn later the map exists and the SELECT is done.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(selects(), 1, 'the boot warm builds the map once, before any reader');
  assert.equal(questions.openCount('s-1'), 0);
  assert.deepEqual(questions.openSummary('s-1'), []);
  assert.equal(selects(), 1, 'openCount/openSummary are in-memory reads — they never re-run the SELECT');

  // The injected runner is the seam the boot path uses (production: main-db-census runOutsideRequestZone).
  const runs = [];
  const second = createOwnerQuestions({
    store: async () => null, db: () => fakeDb, nowMs: () => 1,
    outsideRequestZone: (fn) => { runs.push('exit'); return fn(); },
  });
  second.warm();
  assert.deepEqual(runs, ['exit'], 'warm() builds through the injected runner');
  second.warm();
  assert.deepEqual(runs, ['exit'], 'warm() is idempotent — a second call is a Map lookup');
});

test('focused: recordSessionLinkRouted runs the queued INSERT through the outside-request-zone runner', async () => {
  const { recordSessionLinkRouted } = require('../lib/session-links');
  const fakeDb = {
    prepare: () => ({
      run: () => ({ changes: 1 }),
      get: () => ({ caller_ctm_session_id: 'c-1', target_ctm_session_id: 't-1', kind: 'spawn', count: 1 }),
    }),
  };
  // The queue invokes the callback from a microtask (packages/shared/sqlite-owner-write-queue.js#_pump) — the
  // exact place the AsyncLocalStorage zone used to be inherited from the WS frame.
  const dbModule = { enqueueOwnerWrite: (label, fn) => Promise.resolve().then(() => fn(fakeDb)) };
  const runs = [];
  const ok = await recordSessionLinkRouted(
    { callerSessionId: 'c-1', targetSessionId: 't-1', kind: 'spawn', via: 'ws_create' },
    { dbModule, outsideRequestZone: (fn) => { runs.push('exit'); return fn(); } },
  );
  assert.equal(ok.inserted, true);
  assert.deepEqual(runs, ['exit'], 'the queued write runs through the outside-request-zone runner');

  // Failure path: a runner that throws surfaces on the returned promise (the caller reports it), so the
  // escape hatch can never silently swallow a real write fault.
  await assert.rejects(
    recordSessionLinkRouted(
      { callerSessionId: 'c-1', targetSessionId: 't-2', kind: 'spawn', via: 'ws_create' },
      { dbModule, outsideRequestZone: () => { throw new Error('zone-exit-failed'); } },
    ),
    /zone-exit-failed/,
  );

  // The DEFAULT runner (no injection) is the real census hatch and must not throw outside a zone.
  const viaDefault = await recordSessionLinkRouted(
    { callerSessionId: 'c-2', targetSessionId: 't-3', kind: 'spawn', via: 'ws_create' },
    { dbModule },
  );
  assert.equal(viaDefault.inserted, true, 'the production runner is safe with no active request zone');
});
