/**
 * Session E2E tests — runs against an isolated dev instance.
 *
 * Usage:
 *   node --test tests/session-e2e.test.js
 *
 * This test automatically spins up a dev CTM on a random port with a fresh DB,
 * runs all session lifecycle tests, and tears down the dev instance.
 * It NEVER touches the primary instance (port 3456).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { acquireDevInstanceLock } = require('../tests/dev-instance-lock');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

// Data dir is fixed until startServer() hands back the leased port
// No Math.random() ports — the fixture leases one from
// CTM_TEST_RESERVED_PORTS or a real OS ephemeral port.
const DEV_DIR = `/tmp/memda-e2e-${process.pid}`;

let server = null;
let releaseDevInstanceLock = null;

// --- Helpers ---

function wsConnect(url) {
  return connectTerminalWebSocket(url, 5000);
}

function wsSend(ws, msg) {
  ws.send(JSON.stringify(msg));
}

// The timeout branch never removed its own listener --
// a rejected wait left a dangling `ws.on('message', ...)` handler attached for the
// life of the socket. Both helpers now detach on every exit path (match, timeout, or
// a synchronous predicate throw). Their budget is this file's hang guard, not a
// private literal -- a missing frame still rejects with the label below.
function wsWaitForType(ws, type, timeoutMs = hangGuardMsFor(__filename)) {
  return wsWaitForMessage(ws, (msg) => msg.type === type, `type="${type}"`, timeoutMs);
}

function wsWaitForMessage(ws, predicate, label, timeoutMs = hangGuardMsFor(__filename)) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeListener('message', handler);
      reject(new Error(`Timeout waiting for WS message "${label}"`));
    }, timeoutMs);
    const handler = (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
        if (!predicate(msg)) return;
      } catch (err) {
        clearTimeout(timer);
        ws.removeListener('message', handler);
        reject(err);
        return;
      }
      clearTimeout(timer);
      ws.removeListener('message', handler);
      resolve(msg);
    };
    ws.on('message', handler);
  });
}

async function createSession(ws, label, cmd = 'bash', args = ['-c', 'sleep 3600']) {
  wsSend(ws, { type: 'create', label, cmd, args, cwd: '/tmp' });
  const msg = await wsWaitForType(ws, 'created');
  return msg;
}

async function killSession(ws, id) {
  const exit = wsWaitForMessage(ws, (msg) => msg.type === 'exit' && msg.id === id, `exit:${id}`);
  wsSend(ws, { type: 'kill', id });
  await exit;
}

// Polls `list` until `predicate(sessions)` is true, instead of a fixed sleep
// before a single list snapshot (the list only reflects a create/rename/kill
// once the session-map mutation that backs it has actually landed).
async function waitForListState(ws, predicate, label) {
  let lastList;
  await waitFor(async () => {
    wsSend(ws, { type: 'list' });
    lastList = await wsWaitForType(ws, 'sessions');
    return predicate(lastList.sessions);
  }, { intervalMs: 25, label });
  return lastList;
}

async function fetchJSON(urlPath) {
  const res = await testFetch(`${server.url}${urlPath}`);
  return res.json();
}

// The observable retire. retireExitedSession (lib/session-create/response.js) runs
// _destroySession (map row gone), then sessionDiagnostics.clear(id), then the immediate
// session-list broadcast. A session's diagnostics ring is non-empty from its start, so an empty
// ring after the exit frame is the causal "retire ran" signal -- no wait on the 750 ms timer.
async function sessionDiagnosticsCount(id) {
  const body = await fetchJSON(`/api/sessions/${encodeURIComponent(id)}/diagnostics`);
  return Array.isArray(body.diagnostics) ? body.diagnostics.length : -1;
}

function waitForRetire(id) {
  return waitFor(async () => (await sessionDiagnosticsCount(id)) === 0, { label: `retire of ${id}` });
}

// --- Test lifecycle ---

describe('Session E2E (isolated dev instance)', () => {
  before(async () => {
    releaseDevInstanceLock = await acquireDevInstanceLock({ file: __filename });

    // Create fresh data dir
    fs.rmSync(DEV_DIR, { recursive: true, force: true });
    fs.mkdirSync(DEV_DIR, { recursive: true });

    // startServer() leases a port from CTM_TEST_RESERVED_PORTS (or a real OS
    // ephemeral port), spawns server.js with process.execPath (same node as
    // the test runner, so it shares the pinned ABI), and polls
    // /api/services/status via waitForHttpOk until it's healthy.
    server = await startServer({
      dataDir: DEV_DIR,
      env: { CTM_INSTANCE_TAG: `e2e-${process.pid}` },
    });
  });

  after(async () => {
    if (server) await server.stop();
    // Clean up data dir
    fs.rmSync(DEV_DIR, { recursive: true, force: true });
    if (releaseDevInstanceLock) releaseDevInstanceLock();
  });

  it('server starts and is healthy', async () => {
    const status = await fetchJSON('/api/services/status');
    assert.ok(status.ctm?.running, 'CTM should be running');
    assert.ok(Object.prototype.hasOwnProperty.call(status.memda, 'diagnostics'),
      'service status keeps a stable Memda diagnostics slot when Memda is disabled');
    assert.ok(Object.prototype.hasOwnProperty.call(status.memda, 'mcp_monitor'),
      'service status exposes the continuous MCP readiness monitor');
  });

  it('create session via WebSocket', async () => {
    const ws = await wsConnect(server.url.replace("http", "ws"));
    try {
      const created = await createSession(ws, 'E2E-Create');
      assert.ok(created.id, 'Should return session id');
      assert.strictEqual(created.label, 'E2E-Create');
      assert.ok(created.pid, 'Should have a PID');

      // Verify via list
      wsSend(ws, { type: 'list' });
      const list = await wsWaitForType(ws, 'sessions');
      const found = list.sessions.find(s => s.id === created.id);
      assert.ok(found, 'Created session should appear in list');

      // Cleanup
      await killSession(ws, created.id);
    } finally {
      ws.close();
    }
  });

  it('rename session persists', async () => {
    const ws = await wsConnect(server.url.replace("http", "ws"));
    try {
      const created = await createSession(ws, 'E2E-Rename-Before');
      const newLabel = 'E2E-Rename-After-' + Date.now();

      wsSend(ws, { type: 'rename', id: created.id, label: newLabel });

      // Wait for the rename to actually land in the session map, instead of
      // a fixed sleep before a single list snapshot.
      const list = await waitForListState(
        ws,
        (sessions) => sessions.some((s) => s.id === created.id && s.label === newLabel),
        `session ${created.id} renamed to ${newLabel}`,
      );
      const found = list.sessions.find(s => s.id === created.id);
      assert.strictEqual(found.label, newLabel, 'Label should be updated');

      await killSession(ws, created.id);
    } finally {
      ws.close();
    }
  });

  it('kill session removes it from list', async () => {
    const ws = await wsConnect(server.url.replace("http", "ws"));
    try {
      const created = await createSession(ws, 'E2E-Kill');
      await killSession(ws, created.id);

      // Wait for the killed session to actually drop out of the session map,
      // instead of a fixed sleep before a single list snapshot.
      const list = await waitForListState(
        ws,
        (sessions) => !sessions.some((s) => s.id === created.id),
        `session ${created.id} removed from list`,
      );
      const found = list.sessions.find(s => s.id === created.id);
      assert.ok(!found, 'Killed session should not appear in list');
    } finally {
      ws.close();
    }
  });

  it('rapid create does not lose sessions', async () => {
    const ws = await wsConnect(server.url.replace("http", "ws"));
    const ids = [];
    try {
      // Create 5 sessions rapidly
      for (let i = 0; i < 5; i++) {
        const created = await createSession(ws, `E2E-Rapid-${i}`);
        ids.push(created.id);
      }

      // Verify all appear. The server coalesces `sessions` broadcasts, so the NEXT one after
      // `list` can predate the last create under load (13 flaky-ledger entries before this
      // fix); wait for the first list that names every id, not for the first list.
      wsSend(ws, { type: 'list' });
      const list = await wsWaitForMessage(
        ws,
        (msg) => msg.type === 'sessions' && ids.every((id) => (msg.sessions || []).some((s) => s.id === id)),
        'sessions list naming every rapid-created id',
      );
      for (const id of ids) {
        const found = list.sessions.find(s => s.id === id);
        assert.ok(found, `Session ${id.slice(0, 8)} should appear in list`);
      }
    } finally {
      // Cleanup
      for (const id of ids) {
        try { await killSession(ws, id); } catch {}
      }
      ws.close();
    }
  });

  it('create-then-immediate-kill leaves no orphans', async () => {
    const ws = await wsConnect(server.url.replace("http", "ws"));
    try {
      wsSend(ws, { type: 'list' });
      const before = await wsWaitForType(ws, 'sessions');
      const beforeIds = new Set(before.sessions.map((s) => s.id));

      const created = await createSession(ws, 'E2E-Ephemeral');
      await killSession(ws, created.id);

      // Wait for the killed session to actually drop out of the session map,
      // instead of a fixed sleep before a single list snapshot.
      const after = await waitForListState(
        ws,
        (sessions) => !sessions.some((s) => s.id === created.id),
        `ephemeral session ${created.id} removed from list`,
      );
      const afterIds = new Set(after.sessions.map((s) => s.id));
      assert.ok(!afterIds.has(created.id), 'Ephemeral session should not remain after immediate kill');
      for (const id of afterIds) {
        assert.ok(beforeIds.has(id), `Unexpected orphan session remained after kill: ${id}`);
      }
    } finally {
      ws.close();
    }
  });

  it('session terminal frames flow to subscriber', async () => {
    const ws = await wsConnect(server.url.replace("http", "ws"));
    try {
      // Create session that produces output
      wsSend(ws, { type: 'create', label: 'E2E-Output', cmd: 'bash', args: ['-c', 'sleep 1; echo HELLO_E2E; sleep 3600'], cwd: '/tmp' });
      const created = await wsWaitForType(ws, 'created');

      // Subscribe to output
      wsSend(ws, { type: 'view', ids: [created.id], activeId: created.id, reason: 'e2e' }); // the view message is sent instead of a subscribe

      // Wait for output containing our marker
      function frameText(msg) {
        return msg.type === 'frame'
          ? String(msg.ansiPatch || '')
          : (msg.type === 'snapshot' || msg.type === 'output')
            ? String(msg.data || '')
            : '';
      }
      const terminalUpdate = await wsWaitForMessage(
        ws,
        (msg) => (msg.type === 'frame' || msg.type === 'snapshot' || msg.type === 'output') &&
          msg.id === created.id &&
          frameText(msg).includes('HELLO_E2E'),
        'terminal update containing HELLO_E2E',
      );

      assert.ok(frameText(terminalUpdate).includes('HELLO_E2E'), 'Should receive echo output in terminal payload');

      await killSession(ws, created.id);
    } finally {
      ws.close();
    }
  });

  it('activity heartbeat includes running sessions', async () => {
    const ws = await wsConnect(server.url.replace("http", "ws"));
    try {
      // Create session that produces output. The 200 ms cadence is deliberate: a plain shell
      // session owns no turn of its own, so its `running` verdict IS the shell policy's PROBABLE
      // lease -- 1500 ms, renewed only by agent-class PTY output
      // (lib/session-status-ledger.js PROVIDER_STATUS_POLICY.shell). A 1 s cadence left 500 ms of
      // slack, so one chunk delayed by host load already sampled as `idle:lease-expired`.
      wsSend(ws, { type: 'create', label: 'E2E-Heartbeat', cmd: 'bash', args: ['-c', 'for i in $(seq 1 200); do echo tick; sleep 0.2; done'], cwd: '/tmp' });
      const created = await wsWaitForType(ws, 'created');

      // Wait for activity heartbeat
      // Matching on presence alone could latch onto a
      // session-activity broadcast whose `ts` was already stale by the time this
      // process got scheduled to read it under host load, then fail a recency
      // assert on a value it never controlled. The freshness check is now part of
      // the match predicate itself, so a stale first broadcast just keeps waiting
      // (hang guard) for a fresher one -- which is why the separate
      // `Date.now() - heartbeat.ts < 5000` verdict is gone: the predicate
      // below is the freshness proof, and the status assertion next to it is the
      // liveness proof.
      // Freshness alone is NOT liveness here, and the recorded 'idle' !== 'running'
      // signature is exactly that gap. `ts` is `lastPtyActivity || lastActivity || createdAt`
      // (server/parts/46-heartbeat-token.js _heartbeatProjection), so it is fresh for ANY row of a
      // session created seconds ago -- including one projected in the window between the create frame
      // and the first classified chunk, where a no-agent provider's seeded AGENT_TURN_END reads
      // `idle:no-agent` (lib/session-status-runtime.js ensureLedger). One late chunk under load moves
      // that window to ~1.5 s+ (reproduced on this host: a first output delayed 2.6 s failed the
      // assertion with 'idle' !== 'running' 1/1). The predicate now waits for the verdict this test is
      // about -- the same shape as waitForListState above -- so a pre-output sample is skipped and the
      // next tick (<= 3 s, the heartbeat cadence) carries the live row the assertions below pin down.
      let heartbeatEntry;
      await wsWaitForMessage(
        ws,
        (msg) => {
          if (msg.type !== 'session-activity') return false;
          const entry = msg.sessions.find(s => s.id === created.id);
          if (!entry || !entry.ts || Date.now() - entry.ts >= 5000) return false;
          if (entry.status !== 'running') return false;
          heartbeatEntry = entry;
          return true;
        },
        'session-activity heartbeat naming a running session',
      );
      const heartbeat = heartbeatEntry;

      assert.ok(heartbeat.ts, 'Heartbeat should include timestamp');
      assert.strictEqual(heartbeat.status, 'running', 'Heartbeat should include live status');
      // The row must be evidence-backed, not a lucky status string: `running` for this session means
      // the probable lease is live, i.e. agent output landed inside it, which the projection reports
      // as an open turn (lib/session-status-ledger.js verdict().turnOpen).
      assert.strictEqual(heartbeat.activeTurnOpen, true,
        'Running heartbeat row should carry the evidence-backed open turn');

      await killSession(ws, created.id);
    } finally {
      ws.close();
    }
  });

  // Closing a tab must not be followed by a `sessions` frame that still lists it (create-path exit
  // handler used to broadcast before _destroySession finished), and the exit frame says user close.
  it('every sessions frame after kill omits the closed session', async () => {
    const ws = await connectTerminalWebSocket(server.url.replace('http', 'ws'), 5000);
    const frames = []; // { at, ids } for each sessions frame, in arrival order
    let created = null;
    let exited = false;
    let exitFrame = null;
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (error) { void error; /* expected: non-JSON frames are not under test */ return; }
      if (msg.type === 'created') created = msg;
      if (msg.type === 'exit' && created && msg.id === created.id) { exited = true; exitFrame = msg; }
      if (msg.type === 'sessions') frames.push({ ids: (msg.sessions || []).map(s => s.id) });
    });
    try {
      ws.send(JSON.stringify({ type: 'create', label: 'close-list', cmd: 'bash', args: ['-c', 'sleep 3600'], cwd: '/tmp' }));
      await waitFor(() => !!created, { label: 'created frame' });
      const id = created.id;
      await waitFor(async () => (await sessionDiagnosticsCount(id)) > 0, { label: 'live session diagnostics ring' });

      const before = frames.length;
      ws.send(JSON.stringify({ type: 'kill', id }));
      await waitFor(() => exited, { label: 'exit frame' });
      // Causal barrier: the retire has removed the map row, so no later frame can list the session;
      // its own immediate broadcast follows (a build already in flight was filtered at user close).
      await waitForRetire(id);
      await waitFor(() => frames.length > before, { label: 'sessions frame after kill' });

      const after = frames.slice(before);
      assert.ok(after.length >= 1, 'server must broadcast the session list after the kill');
      const last = after[after.length - 1];
      assert.strictEqual(exitFrame.intentional, true, 'the exit frame from an accepted user close carries intentional:true');
      assert.ok(!last.ids.includes(id), `last sessions frame after kill must not list the closed session ${id}; got ${JSON.stringify(last.ids)}`);
    } finally {
      ws.close();
    }
  });

  it('a list requested right after the exit frame (inside the retire window) omits the closed session', async () => {
    const ws = await connectTerminalWebSocket(server.url.replace('http', 'ws'), 5000);
    const all = []; // every sessions frame in arrival order: { ids, afterExit }
    let created = null;
    let exited = false;
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (error) { void error; /* expected: non-JSON frames are not under test */ return; }
      if (msg.type === 'created') created = msg;
      if (msg.type === 'exit' && created && msg.id === created.id) exited = true;
      if (msg.type === 'sessions') all.push({ ids: (msg.sessions || []).map(s => s.id), afterExit: exited });
    });
    try {
      ws.send(JSON.stringify({ type: 'create', label: 'close-list-2', cmd: 'bash', args: ['-c', 'sleep 3600'], cwd: '/tmp' }));
      await waitFor(() => !!created, { label: 'created frame' });
      const id = created.id;
      await waitFor(async () => (await sessionDiagnosticsCount(id)) > 0, { label: 'live session diagnostics ring' });

      ws.send(JSON.stringify({ type: 'kill', id }));
      await waitFor(() => exited, { label: 'exit frame' });
      // The session object stays in the map until the 750 ms retire timer + destroy finish; ask now.
      const mark = all.length;
      ws.send(JSON.stringify({ type: 'list' }));
      await waitFor(() => all.length > mark, { label: 'sessions reply to list' });
      const reply = all[mark];
      assert.ok(!reply.ids.includes(id), `list reply inside the retire window must not list the closed session ${id}; got ${JSON.stringify(reply.ids)}`);

      // Causal barrier instead of a settle window: once retired, no later frame can list it.
      await waitForRetire(id);
      const late = all.filter(f => f.afterExit && f.ids.includes(id));
      assert.strictEqual(late.length, 0, `no sessions frame after the exit frame may list ${id}`);
    } finally {
      ws.close();
    }
  });

  // The production-port half of this test was a
  // normalised-body duplicate of tests-slow/apply-span-server-ingest.test.js's own "does
  // NOT use production port" case; that invariant now lives once in
  // tests/helpers/server-fixture.js#startServer (throws before either file's before()
  // finishes). The /tmp-data-dir assertion here is unique to this file's own DEV_DIR and
  // stays.
  it('dev data dir is under /tmp', () => {
    assert.ok(DEV_DIR.startsWith('/tmp/'), 'Dev data must be in /tmp');
  });
});

// Seam: the exit -> retire timer is injectable and its production delay is
// unchanged. Pure unit check, no server and no real wait (lives here with its consumer because
// lib/session-create/response.js has no dedicated unit test file).
describe('retire timer seam', () => {
  const { scheduleExitedSessionRetire, RETIRE_EXITED_SESSION_DELAY_MS } = require('../lib/session-create/response');

  it('the production retire delay stays 750 ms', () => {
    assert.strictEqual(RETIRE_EXITED_SESSION_DELAY_MS, 750);
  });

  it('an injected setTimer receives the retire callback and the 750 ms delay; the handle is unref\'d', () => {
    const calls = [];
    let unrefs = 0;
    const retire = () => {};
    scheduleExitedSessionRetire(retire, (fn, ms) => { calls.push([fn, ms]); return { unref() { unrefs += 1; } }; });
    assert.deepStrictEqual(calls, [[retire, 750]]);
    assert.strictEqual(unrefs, 1);
  });
});
