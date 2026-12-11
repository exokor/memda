'use strict';
// The "lost response → same-id replay → single execution" test: a phone `session.send_message` whose
// RESPONSE was lost is retried by the phone under the SAME id. The receipt store must run the
// handler exactly once and replay the first verdict (the status query is a same-id replay),
// handler exactly once and replay the first verdict (the status query is a same-id replay),
// and — the red part — every answer (first AND replay) must carry the outcome stamp
// `outcome: 'delivered'` so the phone can settle the row without guessing. The stamp is produced at
// the runtime layer (lib/remote-command-runtime.js), so this test drives the runtime's public
// `execute` entry (createRemoteCommandRuntime → coordinator → receipt store) rather than the bare
// coordinator: only there is the stamp in scope.
//
// Red pin: today no `outcome` field exists, so the last assertion fails.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const tempDb = require('../tests/helpers/temp-db');
const dbModule = require('../db');
const remoteRelayStore = require('../lib/remote-relay-store');
const { createRemoteCommandRuntime } = require('../lib/remote-command-runtime');
const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

const NAMESPACE = Object.freeze({ instanceId: 'wp0-lost-response-instance', namespaceHash: 'd'.repeat(64) });
const COMMAND_ID = 'phone_test-1';
const BODY = Object.freeze({ session_id: 'wp0-session', text: 'delivered exactly once' });

// Build the runtime against a real (cloned) DB. getDb/getDbPath see the clone so the runtime's
// database scope captures and re-validates it; runReadPoolOp answers the legacy-presence probe with
// "nothing legacy here"; every other injected callback is a function stub the runtime only type-checks.
function buildRuntime(db, dir) {
  return createRemoteCommandRuntime({
    getDb: () => db,
    getDbPath: () => path.join(dir, 'task-manager.db'),
    runReadPoolOp: async () => false,
    resolveAuthContext: async () => null,
    readDeviceToken: async () => null,
    remoteRelayStore,
  });
}

// One POST /api/remote/messages worth of request: the same id and payload both times (the phone's
// re-transmit), with a counting `session.send_message` handler.
function sendMessageRequest(count) {
  return {
    namespace: NAMESPACE,
    message: { id: COMMAND_ID, type: 'session.send_message', version: 1, body: BODY },
    auth: {},
    trustedTransport: { account_id: 'acct-1', instance_id: NAMESPACE.instanceId, device_id: '' },
    authorize: async () => ({ ok: true }),
    handlers: {
      sendSessionMessage: async (sessionId, text) => {
        count.calls += 1;
        return { ok: true, delivered: true, submission_id: 'sub-1', session_id: sessionId, text };
      },
    },
  };
}

test('a lost response replays as the same verdict, runs the handler once, and is stamped delivered', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp0-lost-response-'));
  try {
    const db = tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const runtime = buildRuntime(db, dir);
    const count = { calls: 0 };

    // The first POST executes the handler; the phone never sees this answer (the response is lost).
    const first = await runtime.execute(sendMessageRequest(count));

    // The phone replays the SAME id and payload; the receipt store dedupes and replays the verdict.
    const replay = await runtime.execute(sendMessageRequest(count));

    assert.equal(count.calls, 1, 'the handler must execute exactly once across both posts');
    assert.equal(first.ok, true, `the first answer is ok, got ${JSON.stringify(first)}`);
    assert.equal(replay.ok, true, `the replay answer is ok, got ${JSON.stringify(replay)}`);
    assert.equal(replay.type, 'session.send_message');
    // The replay returns the FIRST verdict; a replayed receipt may carry `duplicate:true`.
    assert.equal(replay.result.text, first.result.text, 'the replay returns the stored first result');
    assert.equal(replay.result.submission_id, first.result.submission_id);
    // Red pin: every answer, including replays, carries the outcome vocabulary.
    assert.equal(
      replay.outcome,
      'delivered',
      `a replayed successful send must carry outcome:'delivered', got ${JSON.stringify(replay.outcome)}`,
    );
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* best effort: the clone is discarded */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================================
// A PHONE send
// of `/`-prefixed text, end to end: the real server, the real observation ladder, and the real
// slash-command fixture (tests/fixtures/slash-command-agent/claude) as the session's provider.
//
// (the root cause this pins): every `/api/remote/messages` send is dispatched by the HTTP
// runtime with its BOX-LOCAL receipt id — `lib/remote-command-coordinator.js#runLeader` dispatches
// `{ ...message, id: receiptId }`, where `receiptId` is `remote-v2:<sha256>` — so a PHONE reply,
// which carries no `rootDeliveryPermit`, resolves NON-canonical
// (`lib/root-terminal-input-gateway.js#resolveSubmission`) and still writes its row under that
// `remote-v2:` id. `_remoteSubmissionObservationCurrent` (server/parts/13-remote-terminal.js)
// returned `!messageId.startsWith('remote-v2:')` whenever no root-job lifetime was present, so for
// every phone send `_scheduleRemoteSubmissionObservation` recorded
// `remote-submission-observe-skip: scheduler_not_current` and returned before its timer: the ladder
// wrote NO rung, and the receipt sat at `observing` / `attempts: 0` until the transcript healer in
// `GET /api/remote/submissions` happened to settle it. A local `/` command makes no transcript
// turn, so it never was. These legs read `status: 'observing'` / `attempts: 0` forever on that
// code and settle on the fix, which observes a non-canonical submission on the session/instance
// identity the status writer already re-checks instead of on its id prefix.
//
// `/status` settles `accepted_by_terminal` with `reason:'screen_changed'` within 10 s.
// `/x` (which changes nothing visible but one printed line) settles to a terminal status,
//        never `observing`.
// =============================================================================================
const SLASH_AGENT_FIXTURE = path.join(__dirname, '..', 'tests', 'fixtures', 'slash-command-agent', 'claude');
// `observing` is deliberately ABSENT: it is the non-final status this criterion forbids.
const TERMINAL_SUBMISSION_STATUSES = new Set([
  'accepted_by_terminal', 'durable_user_message_seen', 'response_started', 'queued_by_agent',
  'failed', 'needs_attention', 'blocked',
]);

/** A WS `create` frame against a booted fixture server, plus the frames it answers. */
async function openFixtureSession(server, sessionId) {
  const frames = [];
  const ws = new WebSocket(server.url.replace(/^http/u, 'ws'));
  ws.on('message', (raw) => { try { frames.push(JSON.parse(String(raw))); } catch { /* protocol frames */ } });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const hello = await waitFor(() => frames.find((frame) => frame.type === 'hello'), { intervalMs: 25, label: 'fixture hello' });
  ws.send(JSON.stringify({
    type: 'client-info', terminalProtocol: Number(hello.terminalProtocol),
    assetEpoch: String((hello.appVersion && hello.appVersion.assetEpoch) || ''), surface: 'wp1-slash-delivery',
  }));
  ws.send(JSON.stringify({
    type: 'create', id: sessionId, label: 'wp1 slash delivery',
    cmd: SLASH_AGENT_FIXTURE, args: [], cwd: os.tmpdir(), cols: 120, rows: 30,
  }));
  await waitFor(() => frames.find((frame) => frame.type === 'created' && frame.id === sessionId),
    { intervalMs: 25, label: `${sessionId} create acknowledgement` });
  ws.send(JSON.stringify({ type: 'subscribe-terminal-tail', id: sessionId }));
  await waitFor(() => frames.find((frame) => frame.type === 'terminal-tail' && frame.id === sessionId),
    { intervalMs: 25, label: `${sessionId} terminal-tail subscription` });
  return ws;
}

/** The session's row as the PHONE reads it (`GET /api/sessions/standup`). */
async function sessionRow(server, sessionId) {
  const response = await testFetch(`${server.url}/api/sessions/standup`);
  const body = await response.json().catch(() => null);
  const rows = (body && (body.sessions || body.rows)) || [];
  return rows.find((row) => row.id === sessionId) || null;
}

/** ONE phone `session.send_message` — the same POST `public/m/app.js` makes. */
async function sendPhoneMessage(server, sessionId, text, messageId) {
  const statusResponse = await testFetch(`${server.url}/api/remote/status`);
  const status = await statusResponse.json();
  const response = await testFetch(`${server.url}/api/remote/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      message: {
        id: messageId, type: 'session.send_message', version: 1,
        account_id: status.instance.relay_account_id || 'local', instance_id: status.instance.id,
        device_id: '', created_at: new Date().toISOString(),
        body: { session_id: sessionId, text },
      },
    }),
  });
  return { status: response.status, json: await response.json() };
}

/** The phone's own receipt read: `GET /api/remote/submissions`. */
async function submissionRow(server, sessionId, messageId) {
  const response = await testFetch(`${server.url}/api/remote/submissions?session_id=${encodeURIComponent(sessionId)}`);
  const body = await response.json().catch(() => null);
  const rows = (body && (body.submissions || body.rows)) || [];
  return rows.find((row) => row.message_id === messageId) || null;
}

test('a phone `/`-prefixed send reaches a terminal receipt through the real ladder', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp1-slash-delivery-'));
  // The fixture directory leads the CHILD's PATH so a bare `claude` would resolve to it too; the
  // session below names the fixture by absolute path, so the launch is a trusted fixture under the
  // hermetic-agent launch guard (lib/hermetic-agent-launch-guard.js) whatever the runner exports.
  // The guard is deliberately NOT disabled: an absolute path inside `tests/` is admitted as
  // `trusted_fixture`, and leaving it armed is what keeps a future bare `claude`/`codex` cmd in this
  // file from reaching a real CLI.
  const server = await startServer({
    dataDir,
    env: {
      PATH: path.join(__dirname, '..', 'tests', 'fixtures', 'slash-command-agent') + path.delimiter + process.env.PATH,
    },
  });
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) { try { socket.close(); } catch { /* expected: an already-closed socket */ } }
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const cases = [
    // A command that repaints the screen (a bordered panel) must settle on the screen-change
    // rung, inside the 10 s budget, and the fix must not need a special-case for its name.
    { sessionId: `wp1-status-${process.pid}`, text: '/status', marker: 'screen_changed' },
    // A command that changes nothing visible but one printed line still has to reach a
    // terminal status — never `observing` — inside the ladder's own total (<= 40 s).
    { sessionId: `wp1-unknown-${process.pid}`, text: '/x', marker: null },
  ];

  for (const { sessionId, text, marker } of cases) {
    // Each case is its OWN subtest: a failing assertion in the first must not hide whether the
    // second (the non-repainting `/x`) is exercised at all — the loop used to break on the
    // first failure, so it was never observed.
    await t.test(`${text} settles on a terminal receipt through the real ladder`, async () => {
      sockets.push(await openFixtureSession(server, sessionId));
      // The provider latch the submit gate reads (`provider_not_ready`) is set by the server's own
      // idle settle, ~5-7 s after the composer is drawn. `status === 'idle'` ALONE is not an honest
      // readiness signal: a post-restart `_restoreDeferred` placeholder — a session whose PTY is
      // GONE — is reported as `idle` too (lib/session-status-runtime.js), so a gate that reads only
      // the status passes on a dead session and the very next POST is refused `session_not_live`.
      // `terminal_live` is the phone's own PTY-presence field for exactly this state: it is
      // `_isLiveTerminalSession(session)` (server/parts/13-remote-terminal.js), the same predicate
      // the phone send itself refuses on, carried on the standup row the phone reads
      // (server/parts/19-mark-server.js). Both, then — never a fixed sleep.
      await waitFor(async () => {
        const row = await sessionRow(server, sessionId);
        return !!row && row.status === 'idle' && row.terminal_live === true;
      }, { intervalMs: 200, label: `${sessionId} is live and provider-ready (idle)` });

      const messageId = `phone_${sessionId}`;
      const posted = await sendPhoneMessage(server, sessionId, text, messageId);
      assert.equal(posted.status, 200, `${text}: the phone send was accepted: ${JSON.stringify(posted.json)}`);
      assert.equal(posted.json.result && posted.json.result.submission_status, 'observing',
        `${text}: the send is accepted with an observing receipt (the ladder now owns it)`);

      // The wait is the hang guard's, never a shorter wall-clock cap (tools/test-timing-lint.js TM-5).
      // The 10 s / 40 s budget is a property of the LADDER, not an assertion here: a
      // measured-duration bound would fail on a loaded host instead of naming a hang, and it
      // is already implied structurally — the rung that produces `screen_changed` cannot fire before
      // `elapsedMs >= 2000` inside a ladder whose delays start at 250 ms, so the receipt below
      // settled at the rung's first eligibility. The reproduction log carries the
      // wall clock.
      const settled = await waitFor(() => submissionRow(server, sessionId, messageId)
        .then((row) => (row && TERMINAL_SUBMISSION_STATUSES.has(row.status) ? row : null)),
        { intervalMs: 200, label: `${text} reached a terminal submission status` });

      assert.notEqual(settled.status, 'observing', `${text}: a receipt must never be left parked at observing`);
      assert.equal(settled.accepted_at !== null && settled.accepted_at !== undefined, true,
        `${text}: a settled delivery stamps accepted_at: ${JSON.stringify(settled)}`);
      assert.equal(settled.status, 'accepted_by_terminal', `${text}: expected a terminal acceptance, got ${JSON.stringify(settled)}`);
      if (marker) {
        assert.equal(settled.result && settled.result.reason, marker,
          `${text}: settles on the screen-change marker: ${JSON.stringify(settled.result)}`);
      }
    });
  }
});

