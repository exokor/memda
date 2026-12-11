/**
 * server-side
 * ingest coverage for the client-diag 'apply-span' event (server.js handleClientDiag).
 *
 * This is also the evidence path: it drives a synthetic client-diag apply-span
 * message through the REAL ws handler on an isolated dev instance and asserts the
 * resulting row is visible via GET /api/sessions/:id/diagnostics (both the in-memory
 * ring and, once the durable batcher flushes, session_diagnostics itself).
 *
 * Usage:
 *   node --test tests/apply-span-server-ingest.test.js
 *
 * NEVER touches the primary instance (port 3456/3457) — random port, fresh /tmp data dir,
 * same isolation pattern as tests/session-e2e.test.js.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { acquireDevInstanceLock } = require('../tests/dev-instance-lock');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

// Hardcoded /tmp/ prefix (not os.tmpdir()) -- the "dev data dir is under /tmp" test below
// asserts dev data lives under /tmp/ as part of the never-touch-primary safety contract.
const DEV_DIR = fs.mkdtempSync('/tmp/memda-apply-span-e2e-');

let server = null;
let BASE_URL;
let WS_URL;
let releaseDevInstanceLock = null;

function wsSend(ws, msg) { ws.send(JSON.stringify(msg)); }

// The awaited frame IS the event — no deadline of its own; the shared poller's
// per-file hang guard bounds a genuinely missing frame.
function wsWaitForType(ws, type) {
  let seen = null;
  const handler = (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === type) seen = msg;
  };
  ws.on('message', handler);
  return waitFor(() => seen, { label: `ws message type=${type}` })
    .finally(() => ws.removeListener('message', handler));
}

async function createSession(ws, label) {
  wsSend(ws, { type: 'create', label, cmd: 'bash', args: ['-c', 'sleep 3600'], cwd: '/tmp' });
  return wsWaitForType(ws, 'created');
}

async function killSession(ws, id) {
  let exited = false;
  const handler = (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'exit' && msg.id === id) exited = true;
  };
  ws.on('message', handler);
  wsSend(ws, { type: 'kill', id });
  try {
    // A kill of a live PTY session always ends in an exit frame (server.js's
    // _destroySession -> onExit path); the hang guard, not a literal, bounds this.
    await waitFor(() => exited, { intervalMs: 50, label: `session ${id} exit` });
  } catch { /* expected: not every kill path emits an exit message -- best-effort wait */ }
  ws.removeListener('message', handler);
}

async function fetchJSON(urlPath) {
  const res = await testFetch(`${BASE_URL}${urlPath}`);
  return res.json();
}

// Was a fixed-250ms poll loop -- replaced with the shared
// waitFor (tools/wait-for.js), which polls every 25ms instead of blocking a fixed 250ms
// between checks, and swallows a timeout into `null` so the call sites' own
// `assert.ok(row, ...)` messages stay the ones a reader sees.
function pollUntil(fn, timeoutMs = 8000) {
  return waitFor(fn, { timeoutMs, intervalMs: 25, label: 'apply-span diagnostics row' }).catch(() => null);
}

describe('apply-span client-diag server ingest (isolated dev instance)', () => {
  before(async () => {
    releaseDevInstanceLock = await acquireDevInstanceLock({ file: __filename });
    // A fresh isolated server performs the full v0 -> current schema migration (measured just
    // over 18s under the full integration lane); readiness is bounded only by this file's hang
    // guard (tests/helpers/server-fixture.js passes no readyTimeoutMs to waitForHttpOk).
    server = await startServer({ dataDir: DEV_DIR });
    BASE_URL = server.url;
    WS_URL = `ws://127.0.0.1:${server.port}`;
  });

  after(async () => {
    if (server) await server.stop();
    fs.rmSync(DEV_DIR, { recursive: true, force: true });
    if (releaseDevInstanceLock) releaseDevInstanceLock();
  });

  it('a well-formed apply-span beacon lands in the in-memory ring and durable session_diagnostics', async () => {
    const ws = await connectTerminalWebSocket(WS_URL, 5000);
    try {
      const created = await createSession(ws, 'ApplySpan-Ingest');
      wsSend(ws, {
        type: 'client-diag',
        id: created.id,
        event: 'apply-span',
        details: { source: 'restore:snapshot', ms: 123, bytes: 500000 },
      });

      const row = await pollUntil(async () => {
        const diag = await fetchJSON(`/api/sessions/${encodeURIComponent(created.id)}/diagnostics`);
        const ring = (diag.diagnostics || []).find((r) => r.event === 'client-apply-span');
        const durable = (diag.durableDiagnostics || []).find((r) => r.event === 'client-apply-span');
        return ring || durable ? { ring, durable } : null;
      });

      assert.ok(row, 'expected a client-apply-span row in the ring or durable diagnostics');
      const hit = row.ring || row.durable;
      const details = hit.details || hit;
      assert.equal(details.source, 'restore:snapshot');
      assert.equal(details.ms, 123);
      assert.equal(details.bytes, 500000);

      await killSession(ws, created.id);
    } finally {
      ws.close();
    }
  });

  it('malformed ms/bytes are rejected (no row is recorded for the bad beacon)', async () => {
    // handleClientDiag rate-limits by (session, event) to 1/second, so each case below runs
    // against its own fresh session — otherwise the second+ send in the same 1s window would
    // be dropped by the coalescer before ever reaching apply-span's own validation, and this
    // test would be exercising the rate limiter instead of the validator.
    const ws = await connectTerminalWebSocket(WS_URL, 5000);
    try {
      async function sendAndPoll(details) {
        const created = await createSession(ws, 'ApplySpan-Malformed');
        wsSend(ws, { type: 'client-diag', id: created.id, event: 'apply-span', details });
        // The rejected cases prove an ABSENCE, so instead of a bounded settle window
        // trigger a later ordered event on the same channel: a second client-diag for
        // this same session under a DIFFERENT event name (handleClientDiag's throttle
        // key is `${event} ${clientId} ${sessionId}`, so the probe is never the message
        // dropped) and read the absence once that row has landed. Both beacons are
        // validated synchronously by the same handler before it writes the ring, so a
        // row the rejected apply-span would have written is already there when the
        // probe row is.
        wsSend(ws, {
          type: 'client-diag', id: created.id, event: 'apply-span-drain-probe',
          details: { source: 'post-reject-drain-probe' },
        });
        let found = null;
        await waitFor(async () => {
          const diag = await fetchJSON(`/api/sessions/${encodeURIComponent(created.id)}/diagnostics`);
          found = (diag.diagnostics || []).find((r) => r.event === 'client-apply-span') || null;
          return (diag.diagnostics || []).some((r) => r.event === 'client-apply-span-drain-probe');
        }, { label: 'post-reject drain probe recorded' });
        await killSession(ws, created.id);
        return found;
      }

      const negativeMs = await sendAndPoll({ source: 'bad-negative-ms', ms: -5, bytes: 100 });
      assert.equal(negativeMs, null, 'negative ms must be rejected outright');

      const floatBytes = await sendAndPoll({ source: 'bad-float-bytes', ms: 10, bytes: 1.5 });
      assert.equal(floatBytes, null, 'non-integer bytes must be rejected outright');

      const missingSource = await sendAndPoll({ ms: 10, bytes: 100 });
      assert.equal(missingSource, null, 'missing source must be rejected outright');

      const overCapCreated = await createSession(ws, 'ApplySpan-OverCap');
      wsSend(ws, {
        type: 'client-diag', id: overCapCreated.id, event: 'apply-span',
        details: { source: 'over-cap-ms', ms: 999999999, bytes: 100 },
      });
      const capped = await pollUntil(async () => {
        const diag = await fetchJSON(`/api/sessions/${encodeURIComponent(overCapCreated.id)}/diagnostics`);
        return (diag.diagnostics || []).find((r) => r.event === 'client-apply-span') || null;
      });
      assert.ok(capped, 'over-cap ms beacon must still be recorded, clamped (not rejected)');
      assert.equal((capped.details || capped).ms, 600000, 'ms must be clamped to the 600000 cap, not passed through raw');
      await killSession(ws, overCapCreated.id);
    } finally {
      ws.close();
    }
  });

  it('an oversize source is truncated to 40 chars, not rejected', async () => {
    const ws = await connectTerminalWebSocket(WS_URL, 5000);
    try {
      const created = await createSession(ws, 'ApplySpan-LongSource');
      const longSource = 'a'.repeat(200);
      wsSend(ws, {
        type: 'client-diag', id: created.id, event: 'apply-span',
        details: { source: longSource, ms: 200, bytes: 300000 },
      });

      const row = await pollUntil(async () => {
        const diag = await fetchJSON(`/api/sessions/${encodeURIComponent(created.id)}/diagnostics`);
        return (diag.diagnostics || []).find((r) => r.event === 'client-apply-span') || null;
      });

      assert.ok(row, 'expected the truncated-source beacon to land');
      const details = row.details || row;
      assert.equal(details.source.length, 40, 'source must be truncated to 40 chars server-side');
      assert.equal(details.source, longSource.slice(0, 40));

      await killSession(ws, created.id);
    } finally {
      ws.close();
    }
  });

  // The production-port half of this test was a
  // normalised-body duplicate of tests-e2e/session-e2e.test.js's own "does NOT use
  // production port" case; that invariant now lives once in
  // tests/helpers/server-fixture.js#startServer (throws before either file's
  // before() finishes). The /tmp-data-dir assertion here is unique and stays.
  it('dev data dir is under /tmp', () => {
    assert.ok(DEV_DIR.startsWith('/tmp/'), 'dev data must be in /tmp');
  });
});
