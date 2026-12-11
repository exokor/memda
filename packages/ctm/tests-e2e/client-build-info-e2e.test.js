'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor: sharedWaitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

const ROOT = path.resolve(__dirname, '..');
// Deliberately NOT os.tmpdir(): on macOS that is a ~48-char /var/folders/<hash>/T path, and the
// session host's control socket lives at <dataDir>/session-hosts/<name>.sock. That whole path must
// fit a unix-domain sun_path (104 bytes on macOS, 108 on Linux) -- with os.tmpdir() it measured 113
// and the host child died with `listen EINVAL: invalid argument`. The socket then never appeared,
// the manager's dial timed out and SIGTERM'd the pooled host, and every session it hosted exited
// ~5s after creation. Downstream assertions then failed on a DEAD session, at whichever step
// happened to come after the kill -- which is why this test appeared "flaky" (failing at
// ping-visible on one run and claim-visible on the next) while actually being deterministic.
// SHORT_TMP_ROOT keeps the socket path comfortably inside the limit; the assertion below fails
// loudly rather than silently reintroducing the same overflow.
const SHORT_TMP_ROOT = process.platform === 'win32' ? os.tmpdir() : '/tmp';
const DEV_DIR = path.join(SHORT_TMP_ROOT, `ctm-cbi-${process.pid}`);
{
  // Worst-case socket name the host manager builds under this dir (lib/session-host-manager.js:
  // `${sessionId}-${bootSlug}.sock`, sessionId is this file's `client-build-<base36>-<6>` shape).
  const SUN_PATH_MAX = process.platform === 'linux' ? 108 : 104;
  const worstCase = path.join(DEV_DIR, 'session-hosts', `${'x'.repeat(28)}-${'y'.repeat(8)}.sock`);
  assert.ok(
    Buffer.byteLength(worstCase) < SUN_PATH_MAX,
    `session-host socket path would overflow sun_path (${Buffer.byteLength(worstCase)} >= ${SUN_PATH_MAX}): ${worstCase}`,
  );
}
let server = null;

// waitFor(fn) adapter over the shared tools/wait-for.js poller --
// keeps this file's fn-returns-truthy-value call sites unchanged. No deadline of
// its own: the shared poller's per-file hang guard bounds a stuck wait, so a
// loaded host can no longer turn a slow-but-correct round trip into a red test.
function waitFor(fn) {
  return sharedWaitFor(fn, { intervalMs: 100, label: 'condition' });
}

async function wsConnect() {
  const ws = new WebSocket(server.url.replace('http', 'ws'));
  ws._messages = [];
  ws.on('message', (raw) => {
    try { ws._messages.push(JSON.parse(raw.toString())); } catch {}
  });
  let failure = null;
  ws.once('error', (err) => { failure = failure || err; });
  await sharedWaitFor(() => {
    if (ws.readyState === WebSocket.OPEN) return true;
    if (failure) throw failure;
    return false;
  }, { intervalMs: 25, label: 'websocket connect' });
  return ws;
}

function waitForWsMessage(ws, predicate, label) {
  return waitFor(() => ws._messages.find(predicate)).catch((err) => {
    // name the failing case. The attach-vs-client-info gate race (a same-tick
    // client-info/attach pair whose dispatch chains interleave) drops the attach with a
    // 'terminal-protocol-incompatible' message and never retries it -- this is
    // NOT the recurring "no snapshot" flake (see waitForSnapshot below for that mechanism) but
    // the race is still real, so the dump stays: buffered message types plus that payload, when
    // present, makes a failing run state its own diagnosis instead of a bare 30s timeout.
    const types = ws._messages.map((m) => m.type).join(',');
    const blocked = ws._messages.find((m) => m.type === 'terminal-protocol-incompatible');
    err.message = `${err.message}: ${label} (received types=[${types}]${blocked ? ` blocked=${JSON.stringify(blocked)}` : ''})`;
    throw err;
  });
}

function wsSend(ws, msg) {
  ws.send(JSON.stringify(msg));
}

function sendCompatibleClientInfo(ws, hello, extra = {}) {
  wsSend(ws, {
    type: 'client-info',
    terminalProtocol: Number(hello.terminalProtocol),
    assetEpoch: String(hello.appVersion && hello.appVersion.assetEpoch || ''),
    ...extra,
  });
}

async function createSession(ws, label) {
  const id = `client-build-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  wsSend(ws, {
    type: 'create',
    id,
    label,
    cmd: process.execPath,
    args: ['-e', 'setInterval(() => {}, 60000);'],
    cwd: ROOT,
  });
  const created = await waitForWsMessage(ws, (msg) => msg.type === 'created' && msg.id === id, `created:${id}`);
  return created.id;
}

async function diagnostics(sessionId) {
  const res = await testFetch(`${server.url}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`);
  assert.equal(res.status, 200);
  const payload = await res.json();
  return payload.diagnostics || [];
}

// A missing snapshot must name itself: every failing run so far (before and after the
// receipt-order fix) showed NO terminal-protocol-incompatible frame and no attach
// reply of any kind, so the socket-side message dump alone cannot say whether the attach
// was dropped before handleAttach, stalled inside it, or served to the wrong socket. The
// session's diagnostics (client-attach / attach-snapshot-timeout / attach-fresh-snapshot-send)
// plus the server log lines about the session answer that.
async function waitForSnapshot(ws, sessionId, label) {
  return waitForWsMessage(ws, (msg) => msg.type === 'snapshot' && msg.id === sessionId, label)
    .catch(async (err) => {
      let events = [];
      let rawEvents = [];
      try {
        rawEvents = await diagnostics(sessionId);
        // Confirmed field name: lib/kernel/diag-log.js `record()` stamps `ts` (not `at`/`timestamp`).
        events = rawEvents.map((e) => `${e.event}@${e.ts || ''}`);
      } catch (diagErr) {
        events = [`diagnostics-error:${diagErr.message}`];
      }
      const short = sessionId.slice(0, 8);
      const fullLog = server.getLog().split('\n');
      const logLines = fullLog
        .filter((line) => line.includes(short) || line.includes('[attach]') || line.includes('[runtime-work]'))
        .slice(-40);
      const tailLines = fullLog.slice(-60);
      // Step 1.3: the four events that decide the branch --
      // absent client-attach = never reached handleAttach; present without either
      // send/timeout = stalled inside handleAttach.
      const branchEvents = ['client-attach', 'attach-snapshot-timeout', 'attach-fresh-snapshot-send', 'attach-stale-snapshot-send', 'attach-stale-output-after-request'];
      const branchDump = rawEvents
        .filter((e) => branchEvents.includes(e.event))
        .map((e) => `${e.event}@${e.ts || ''} details=${JSON.stringify(e)}`);
      err.message += `\ndiagnostics=[${events.join(',')}]`
        + `\nbranch-events:\n${branchDump.join('\n')}`
        + `\nserver-log (session-filtered):\n${logLines.join('\n')}`
        + `\nserver-log (last 60, unfiltered):\n${tailLines.join('\n')}`;
      throw err;
    });
}

async function waitForDiagnostic(sessionId, predicate, label) {
  return waitFor(async () => (await diagnostics(sessionId)).find(predicate)).catch((err) => {
    err.message = `${err.message}: ${label}`;
    throw err;
  });
}

describe('client build websocket diagnostics', () => {
  let creator = null;

  before(async () => {
    fs.rmSync(DEV_DIR, { recursive: true, force: true });
    fs.mkdirSync(DEV_DIR, { recursive: true });
    // startServer() leases a port from CTM_TEST_RESERVED_PORTS (or a real OS
    // ephemeral port) and polls /api/services/status via waitForHttpOk until
    // it's healthy, instead of hand-rolling a random port + /api/health poll.
    server = await startServer({
      dataDir: DEV_DIR,
      env: {
        CTM_INSTANCE_TAG: `client-build-info-e2e-${process.pid}`,
        MEMDA_SUPERVISOR_DISABLED: '1',
      },
    });
    creator = await wsConnect();
    const hello = await waitForWsMessage(creator, (msg) => msg.type === 'hello', 'creator hello');
    sendCompatibleClientInfo(creator, hello);
  });

  after(async () => {
    if (creator && creator.readyState === WebSocket.OPEN) creator.close();
    if (server) await server.stop();
    fs.rmSync(DEV_DIR, { recursive: true, force: true });
  });

  it('blocks attach until the exact terminal protocol and boot asset epoch arrive', async () => {
    const sessionId = await createSession(creator, 'Client Build Race');
    const ws = await wsConnect();
    const hello = await waitForWsMessage(ws, (msg) => msg.type === 'hello', 'attach hello');

    wsSend(ws, { type: 'attach', id: sessionId, cols: 120, rows: 30 });
    const blocked = await waitForWsMessage(ws, (msg) => (
      msg.type === 'terminal-protocol-incompatible' && msg.blockedMessage === 'attach'
    ), 'blocked attach');
    assert.equal(blocked.reason, 'client-epoch-missing');

    sendCompatibleClientInfo(ws, hello, {
      loadedVersion: '0.9.test',
      loadedAsset: 'desktop-shell-a',
      webglBundle: 'js/vendor/addon-webgl-0.19.0-ctm.js#tag=addon-webgl-0.19.0-ctm',
      loadedAt: '2026-07-09T00:00:00.000Z',
      surface: 'desktop',
    });
    wsSend(ws, { type: 'attach', id: sessionId, cols: 120, rows: 30 });
    const attachDiag = await waitForDiagnostic(sessionId, (entry) => (
      entry.event === 'client-attach'
      && entry.clientId === hello.clientId
      && /addon-webgl-0\.19\.0-ctm/.test(entry.webglBundle || '')
    ), 'compatible client-attach');
    assert.equal(attachDiag.loadedAsset, 'desktop-shell-a');

    sendCompatibleClientInfo(ws, hello, {
      loadedVersion: '0.9.test',
      loadedAsset: 'desktop-shell-b',
      webglBundle: 'js/vendor/addon-webgl-0.19.0-ctm.js#tag=second',
      loadedAt: '2026-07-09T00:00:01.000Z',
      surface: 'desktop',
    });
    if (ws.readyState === WebSocket.OPEN) ws.close();
  });

  // client-info and attach written back-to-back with NO
  // await between the two sends land in the SAME read/tick, so their dispatch chains start
  // together. The shallower attach-gate check could win that race
  // against client-info's compatibility mark (decided deeper inside its own handler) and
  // drop the attach with 'terminal-protocol-incompatible' even though the client IS
  // compatible -- no retry, no snapshot. The receipt-order invariant this guards is real;
  // a separate recurring "no snapshot" flake showed no
  // 'terminal-protocol-incompatible' frame at all, so it is an unrelated mechanism:
  // the cold-attach stale-marker silence (handleAttach's `_onSnapAsync`, server.js).
  it('delivers a snapshot when client-info and attach land in the same tick', async () => {
    const sessionId = await createSession(creator, 'Same-Tick Client-Info Attach');
    const ws = await wsConnect();
    try {
      const hello = await waitForWsMessage(ws, (msg) => msg.type === 'hello', 'same-tick hello');
      sendCompatibleClientInfo(ws, hello, { surface: 'same-tick-viewer' });
      wsSend(ws, { type: 'attach', id: sessionId, cols: 120, rows: 30 });
      await waitForSnapshot(ws, sessionId, 'same-tick snapshot');
      assert.equal(
        ws._messages.some((msg) => msg.type === 'terminal-protocol-incompatible'),
        false,
        'attach must not be blocked when client-info arrives on the same wire read as attach',
      );
    } finally {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    }
  });

  it('records one enriched attach when client-info arrives before attach', async () => {
    const sessionId = await createSession(creator, 'Client Build Before Attach');
    const ws = await wsConnect();
    const hello = await waitForWsMessage(ws, (msg) => msg.type === 'hello', 'pre-info hello');
    sendCompatibleClientInfo(ws, hello, {
      loadedVersion: '0.9.test',
      loadedAsset: 'desktop-shell-pre',
      webglBundle: 'js/vendor/addon-webgl-0.19.0-ctm.js#tag=pre',
      loadedAt: '2026-07-09T00:00:02.000Z',
      surface: 'desktop',
    });
    // No settle needed before the attach: _wsMessageHandler applies this socket's
    // compatibility mark SYNCHRONOUSLY, pre-await (server.js:30297 ->
    // _applyClientBuildCompatibility), so wire order alone decides it -- pinned by
    // the same-tick case above. The covering assertion is the enriched client-attach
    // diagnostic polled just below (loadedAsset === 'desktop-shell-pre'), which reds
    // if that mark is not in place when the attach is handled.
    wsSend(ws, { type: 'attach', id: sessionId, cols: 120, rows: 30 });

    const attachDiag = await waitForDiagnostic(sessionId, (entry) => (
      entry.event === 'client-attach'
      && entry.clientId === hello.clientId
      && entry.loadedAsset === 'desktop-shell-pre'
      && /#tag=pre/.test(entry.webglBundle || '')
    ), 'enriched client-attach');
    assert.equal(attachDiag.loadedVersion, '0.9.test');

    // Absence assertion (no separate client-build-info diagnostic entry should ever
    // appear for this clientId): causal barrier instead of a blind settle window.
    // Round-trip a ping on this same connection -- 'ping' dispatches through
    // wsRouter.dispatchWs like client-info does, so its pong is produced only after
    // the client-info message that preceded it on this socket has been dispatched
    // (same pattern as the keyframe-routing case below).
    wsSend(ws, { type: 'ping', nonce: 'post-client-info-drain' });
    await waitForWsMessage(ws, (msg) => msg.type === 'pong' && msg.nonce === 'post-client-info-drain', 'client-info drain pong');
    const all = await diagnostics(sessionId);
    assert.equal(all.filter((entry) => entry.event === 'client-build-info' && entry.clientId === hello.clientId).length, 0);
    if (ws.readyState === WebSocket.OPEN) ws.close();
  });

  it('routes a recovery keyframe only to the requesting viewer', async () => {
    const sessionId = await createSession(creator, 'Client Scoped Keyframe');
    const viewerA = await wsConnect();
    const viewerB = await wsConnect();
    try {
      const helloA = await waitForWsMessage(viewerA, (msg) => msg.type === 'hello', 'viewer A hello');
      const helloB = await waitForWsMessage(viewerB, (msg) => msg.type === 'hello', 'viewer B hello');
      sendCompatibleClientInfo(viewerA, helloA, { surface: 'test-viewer-a' });
      sendCompatibleClientInfo(viewerB, helloB, { surface: 'test-viewer-b' });
      wsSend(viewerA, { type: 'attach', id: sessionId, cols: 120, rows: 30 });
      wsSend(viewerB, { type: 'attach', id: sessionId, cols: 120, rows: 30 });
      await waitForSnapshot(viewerA, sessionId, 'viewer A snapshot');
      await waitForSnapshot(viewerB, sessionId, 'viewer B snapshot');
      // Instead of a blind settle wait to drain in-flight post-snapshot traffic
      // before zeroing the buffers, mark the current length: only messages
      // arriving after this point are considered by the assertions below, so
      // pre-existing background traffic can't pollute the absence check without
      // needing to wait it out first.
      const viewerBMark = viewerB._messages.length;

      // The recovery keyframe echoes the request's token on the wire (server.js frame
      // fan-out forwards requestToken); the routing property under test is "the keyframe
      // minted for A's request never reaches B", not "B receives nothing" -- a fresh
      // session's ordinary broadcast frames may legitimately land on B inside the drain
      // window (12 flaky-ledger entries before this fix).
      const requestToken = `scoped-keyframe-${helloA.clientId}`;
      wsSend(viewerA, { type: 'keyframe-req', id: sessionId, requestToken });
      const frameA = await waitForWsMessage(
        viewerA,
        (msg) => msg.type === 'frame' && msg.id === sessionId && msg.requestToken === requestToken,
        'viewer A targeted keyframe',
      );
      assert.equal(frameA.baseSeq, 0);
      // Mechanism-based absence proof (viewer B must never receive the
      // targeted keyframe) instead of a blind settle window: round-trip a
      // ping on viewer B's own connection.: the server does NOT drain
      // a connection's inbound queue in strict receipt order in general --
      // each message dispatches on its own promise chain and different
      // handlers' chains can interleave across awaits. Only the client-info
      // compatibility mark and the terminal-protocol gate are guaranteed to
      // be evaluated in wire receipt order (decided synchronously, before
      // any await, in _wsMessageHandler). This assertion instead relies on
      // 'ping' and 'keyframe-req' both dispatching through wsRouter.dispatchWs
      // on the same single-threaded event loop, so viewer B's pong can only be
      // sent after any frame-fanout work triggered by viewer A's earlier
      // keyframe-req has already been dispatched — at that point it's safe to
      // check viewer B never got one.
      wsSend(viewerB, { type: 'ping', nonce: 'post-keyframe-drain' });
      await waitForWsMessage(viewerB, (msg) => msg.type === 'pong' && msg.nonce === 'post-keyframe-drain', 'viewer B post-keyframe drain pong');
      // Match the SPECIFIC frame planFrameFanout was targeting (same seq as the one viewer
      // A actually received), not "any frame at all" for this session. A targeted keyframe
      // response is the only routing question under test here (planFrameFanout skips every
      // client whose id doesn't match targetClientId); the session's mirror can still emit
      // ordinary, untargeted state-sync broadcast frames (e.g. a settle-emit off real PTY
      // output) to every subscribed viewer including B, and under host load one of those can
      // coincidentally land inside this narrow settle window. That is correct, unrelated
      // traffic -- a same-seq match is what would actually prove a mis-route.
      assert.equal(
        viewerB._messages.slice(viewerBMark).some((msg) => (
          msg.type === 'frame' && msg.id === sessionId && msg.requestToken === requestToken
        )),
        false,
      );
    } finally {
      if (viewerA.readyState === WebSocket.OPEN) viewerA.close();
      if (viewerB.readyState === WebSocket.OPEN) viewerB.close();
    }
  });

  // a socket that declared an EMPTY view and then asks for a keyframe is a client bug the server
  // serves anyway (implied view), and the explicit claimVisible request is served the same way.
  it('serves keyframe-req from a socket whose declared view omits the session (implied view)', async () => {
    const sessionId = await createSession(creator, 'Hidden Viewer Recovery');
    const viewer = await wsConnect();
    try {
      const hello = await waitForWsMessage(viewer, (msg) => msg.type === 'hello', 'hidden viewer hello');
      sendCompatibleClientInfo(viewer, hello, { surface: 'hidden-recovery-viewer' });
      wsSend(viewer, { type: 'attach', id: sessionId, cols: 120, rows: 30 });
      // This is a real end-to-end attach -> full-snapshot round trip (session creation, PTY
      // spawn, session-host dial, initial snapshot build) against a fresh per-file server --
      // no fixed-window poll here to restructure, just a genuine async wait. Its only budget is
      // the wait's own hang guard, so real host contention can no longer red it.
      await waitForSnapshot(viewer, sessionId, 'hidden viewer snapshot');

      wsSend(viewer, { type: 'view', ids: [], activeId: '', reason: 'test-empty-view' });
      viewer._messages.length = 0;
      wsSend(viewer, { type: 'keyframe-req', id: sessionId });
      const impliedRecovered = await waitForWsMessage(
        viewer,
        (msg) => msg.type === 'frame' && msg.id === sessionId,
        'implied-view targeted keyframe',
      );
      assert.equal(impliedRecovered.baseSeq, 0);

      wsSend(viewer, { type: 'view', ids: [], activeId: '', reason: 'test-empty-view-again' });
      viewer._messages.length = 0;
      wsSend(viewer, { type: 'keyframe-req', id: sessionId, claimVisible: true });
      const claimRecovered = await waitForWsMessage(
        viewer,
        (msg) => msg.type === 'frame' && msg.id === sessionId,
        'claim-visible targeted keyframe',
      );
      assert.equal(claimRecovered.baseSeq, 0);
    } finally {
      if (viewer.readyState === WebSocket.OPEN) viewer.close();
    }
  });
});
