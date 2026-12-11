/**
 * Server fingerprint-frame E2E tests — runs against an isolated dev instance.
 *
 * Usage:
 *   node --test --test-force-exit tests/server-fingerprint-frames.test.js
 *
 * Verifies the fingerprint-frame contract:
 *   (A) the server emits a `heartbeat` frame carrying a non-empty `fp` + `seq`
 *       when output goes quiet,
 *   (B) the proactive 'clean-snapshot' push is gated OFF (never arrives), and
 *   (C) a `reconcile` request returns a fresh `snapshot` frame.
 *
 * The fingerprint heartbeat now rides its own dedicated, provider-independent
 * ~1s quiet timer (FINGERPRINT_QUIET_FLOOR_MS), so it engages for EVERY session
 * type — not just agent types. We use a plain bash stub that prints a marker and
 * sleeps; no provider-specific logic is needed to exercise the heartbeat path.
 *
 * It NEVER touches the primary instance (port 3456).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { acquireDevInstanceLock } = require('../tests/dev-instance-lock');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor: sharedWaitFor } = require('../../../tools/wait-for');

// DEV_DIR/WS_URL are set in before() once startServer() picks a real port
// (Never Math.random() a port).
let DEV_DIR;
let WS_URL;

// Plain bash session — the fingerprint heartbeat is agent-agnostic now, so no
// gemini/claude/codex naming trick is required to engage the ~1s quiet timer.

let server = null;

function wsConnect(url) {
  return connectTerminalWebSocket(url, 15000);
}

function wsSend(ws, msg) {
  ws.send(JSON.stringify(msg));
}

// Session creation can cross the 10s mark while the complete test gate is
// running real-Git and restart stress cases elsewhere on the same host — so the
// awaited frame is the event and the shared poller's per-file hang guard, not a
// literal, is what bounds it.
function wsWaitForType(ws, type) {
  let seen = null;
  const handler = (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === type) seen = msg;
  };
  ws.on('message', handler);
  return sharedWaitFor(() => seen, { label: `ws message type=${type}` })
    .finally(() => ws.removeListener('message', handler));
}

function collectFrames(ws, durationMs) {
  const frames = [];
  return new Promise((resolve) => {
    const handler = (raw) => {
      try { frames.push(JSON.parse(raw.toString())); } catch {}
    };
    ws.on('message', handler);
    setTimeout(() => {
      ws.removeListener('message', handler);
      resolve(frames);
    }, durationMs);
  });
}

async function killSession(ws, id) {
  let exited = false;
  const handler = (raw) => {
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'exit' && msg.id === id) exited = true;
  };
  ws.on('message', handler);
  wsSend(ws, { type: 'kill', id });
  try {
    // A kill of a live PTY session always ends in an exit frame; the hang guard,
    // not a literal, bounds this best-effort cleanup wait.
    await sharedWaitFor(() => exited, { intervalMs: 25, label: `session ${id} exit` });
  } catch { /* expected: not every kill path emits an exit frame -- best-effort cleanup */ }
  ws.removeListener('message', handler);
}

describe('Server fingerprint frames (isolated dev instance)', () => {
  let releaseDevInstanceLock = null;

  before(async () => {
    releaseDevInstanceLock = await acquireDevInstanceLock({ file: __filename });
    DEV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-fp-e2e-'));

    // Boots via the shared server-fixture on the port
    // the scheduler leased for this file (never Math.random() a port).
    try {
      server = await startServer({ dataDir: DEV_DIR });
    } catch (e) {
      console.error('[server log]', server ? server.getLog().slice(-2000) : '(no server)');
      throw e;
    }
    WS_URL = `ws://localhost:${server.port}`;
  });

  after(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
    fs.rmSync(DEV_DIR, { recursive: true, force: true });
    if (releaseDevInstanceLock) releaseDevInstanceLock();
  });

  it('emits heartbeat {fp,seq}, gates proactive snapshot, answers reconcile', async () => {
    const ws = await wsConnect(WS_URL);
    let sessionId = null;
    try {
      // Create a plain bash session — heartbeat is agent-agnostic.
      wsSend(ws, {
        type: 'create',
        label: 'FP-Heartbeat',
        cmd: 'bash',
        args: ['-c', 'printf "HELLO_FP_MARKER\\n"; sleep 3600'],
        cwd: '/tmp',
        cols: 80,
        rows: 24,
      });
      const created = await wsWaitForType(ws, 'created');
      sessionId = created.id;
      assert.ok(sessionId, 'Should return session id');

      // Subscribe by attaching.
      wsSend(ws, { type: 'attach', id: sessionId, cols: 80, rows: 24 });

      // Collect all frames for ~6s (fingerprint quiet floor is 1000ms; allow CI headroom).
      const frames = await collectFrames(ws, 6000);

      // (A) at least one heartbeat with a non-empty string fp and a seq field.
      const heartbeats = frames.filter(f => f.type === 'heartbeat' && f.id === sessionId);
      const validHeartbeat = heartbeats.find(
        f => typeof f.fp === 'string' && f.fp.length > 0 && f.seq !== undefined
      );
      assert.ok(
        validHeartbeat,
        `Expected a heartbeat frame with non-empty fp + seq. Heartbeats seen: ${JSON.stringify(heartbeats)}`
      );

      // (B) NO proactive 'clean-snapshot' push.
      const proactive = frames.find(f => f.restoreSource === 'clean-snapshot');
      assert.ok(
        !proactive,
        `Proactive clean-snapshot push must be gated off. Got: ${JSON.stringify(proactive)}`
      );

      // (C) reconcile returns a fresh snapshot frame.
      let reconcileSnapshot = null;
      const reconcileHandler = (raw) => {
        let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (msg.type === 'snapshot' && msg.id === sessionId && msg.restoreReason === 'reconcile') {
          reconcileSnapshot = msg;
        }
      };
      ws.on('message', reconcileHandler);
      const reconcilePromise = sharedWaitFor(() => reconcileSnapshot, {
        intervalMs: 50, label: 'reconcile snapshot',
      }).finally(() => ws.removeListener('message', reconcileHandler));
      wsSend(ws, { type: 'reconcile', id: sessionId, cols: 80, rows: 24 });
      const snap = await reconcilePromise;
      assert.strictEqual(snap.restoreReason, 'reconcile', 'reconcile snapshot reason');
      assert.ok(snap.data, 'reconcile snapshot should carry non-null data');
    } finally {
      if (sessionId) { try { await killSession(ws, sessionId); } catch {} }
      ws.close();
    }
  });

  it('emits exactly ONE confirming re-probe heartbeat per idle quiet episode (no loop)', async () => {
    const ws = await wsConnect(WS_URL);
    let sessionId = null;
    try {
      // Print once, then go fully idle (sleep). One output burst → one quiet episode →
      // first settled heartbeat (+~1s) → ONE confirming re-probe (+~1s more) → silence.
      wsSend(ws, {
        type: 'create',
        label: 'FP-Reprobe',
        cmd: 'bash',
        args: ['-c', 'printf "REPROBE_MARKER\\n"; sleep 3600'],
        cwd: '/tmp',
        cols: 80,
        rows: 24,
      });
      const created = await wsWaitForType(ws, 'created');
      sessionId = created.id;
      wsSend(ws, { type: 'attach', id: sessionId, cols: 80, rows: 24 });

      // Collect ~5s: quiet floor 1s + re-probe 1s + generous headroom. A regression that
      // re-arms the re-probe every episode would stream ~1 heartbeat/sec (≥4 in window).
      const frames = await collectFrames(ws, 5000);
      const heartbeats = frames.filter(f => f.type === 'heartbeat' && f.id === sessionId);

      // The confirming re-probe means the idle session sees a SECOND authoritative
      // heartbeat without any further output — that is the whole fast-confirm guarantee.
      assert.ok(
        heartbeats.length >= 2,
        `Expected the confirming re-probe (>=2 heartbeats) on an idle session, got ${heartbeats.length}: ${JSON.stringify(heartbeats.map(h => h.seq))}`
      );
      // ...but bounded to exactly one re-probe — never a per-second heartbeat loop.
      assert.ok(
        heartbeats.length <= 3,
        `Re-probe must fire AT MOST once per quiet episode (no loop); got ${heartbeats.length} heartbeats: ${JSON.stringify(heartbeats.map(h => h.seq))}`
      );
      // Both heartbeats describe the same idle frame → no NEW OUTPUT between them.
      // The seq marker is `<outputBytes>:<terminalLifecycleCounter>`; a benign lifecycle
      // tick (resize/RIS) can bump the second half with no new output (and under load that
      // can surface a fresh quiet-timer heartbeat), so the no-new-output guarantee is the
      // output-bytes half. The "no loop" bound is already enforced by length <= 3 above.
      const outputMarkers = new Set(heartbeats.map(h => String(h.seq).split(':')[0]));
      const fullSeqs = [...new Set(heartbeats.map(h => String(h.seq)))];
      assert.strictEqual(outputMarkers.size, 1, `idle heartbeats must report no new output (shared output marker), saw ${fullSeqs.join(',')}`);
    } finally {
      if (sessionId) { try { await killSession(ws, sessionId); } catch {} }
      ws.close();
    }
  });
});
