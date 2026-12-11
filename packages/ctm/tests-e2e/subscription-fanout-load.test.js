'use strict';

// The census (
// "measurement-first" — the full-UI freeze was NOT reproduced by the controller): spawns its
// own isolated dev CTM (mirrors tests-e2e/session-e2e.test.js's spawn pattern), creates real PTY
// sessions with one high-output emitter, and drives two REAL browser pages via Puppeteer, each
// opening an in-page WebSocket against the SAME live dev server and negotiating frame-v2 exactly
// as public/js/state-sync-client.js does (client-info with terminalCapabilities.frameContentV2).
//
// One page subscribes to EVERY session (the base regression's `_desiredSubscribedSessionIds` —
// "every session with a term that is not exited and not Memda"); the other subscribes only to
// the one visible session (the fix — the visible set plus a bounded hot set). Both pages report,
// via a real PerformanceObserver, the count of long frames (`long-animation-frame`, falling back
// to `longtask`) at >= 50ms observed while decoding the live frame-v2 fan-out, plus a per-session
// frame-v2 message/byte census built the same way the production controller counts it: parsing
// the wire text for `"type":"…"` and the first 8 chars of `"id":"…"` rather than JSON.parse-ing
// every frame (the same cheap parse the production controller uses).
//
// The test asserts the claim that matters for correctness (hidden sessions receive ZERO
// frame-v2 traffic once bounded) and prints the full before/after table so a human transcribes it
// into a run summary. It does not itself flip
// the fix on/off (that would require running two server builds); the operator runs it once on
// base and once on this branch's fix.

const { describe, it, before, after } = require('node:test');

// Real-browser e2e (mirrors tests-e2e/managed-browser-continuation-e2e.test.js): opt-in only,
// same as every other Puppeteer-driven test in this suite -- the sandboxed test-gate fixture's
// isolated $HOME has no Chrome install for puppeteer's cache path, so this must not run by
// default inside `tools/test-gate.sh`. Run explicitly with CTM_TEST_REAL_BROWSER=1 (after
// `npx puppeteer browsers install chrome` if needed) to produce the census numbers.
const realBrowserEnabled = process.env.CTM_TEST_REAL_BROWSER === '1';
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const puppeteer = require('puppeteer');
const { acquireDevInstanceLock } = require('../tests/dev-instance-lock');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { startServer } = require('../tests/helpers/server-fixture');
// hangGuardMsFor: every wait in this file --
// including the local wsWaitForType below -- is bounded by the hang guard, never by a literal.
const { waitFor: sharedWaitFor, hangGuardMsFor } = require('../../../tools/wait-for');

// Scaled down to a count this harness can reliably host inside the CI test
// budget; the actual N exercised is printed in the test output, not assumed.
const SESSION_COUNT = Number(process.env.CTM_FANOUT_CENSUS_SESSIONS || 8);
const STORM_MS = Number(process.env.CTM_FANOUT_CENSUS_STORM_MS || 8_000);
const STORM_TARGET_BYTES_PER_SEC = 1024 * 1024; // ~1 MB/s

// Boots via the shared server-fixture on the port the
// scheduler leased for this file (H-3: never Math.random() a port) --
// DEV_CTM_PORT/DEV_DIR/BASE_URL/WS_URL are set in before() once startServer()
// picks the real port.
let DEV_CTM_PORT;
let DEV_DIR;
let BASE_URL;
let WS_URL;

let server = null;
let releaseDevInstanceLock = null;

function wsSend(ws, msg) { ws.send(JSON.stringify(msg)); }

// The deadline is the file's hang guard, not a verdict -- a missing `created` frame
// fails with this label instead of a private 10 s budget.
function wsWaitForType(ws, type, timeoutMs = hangGuardMsFor(__filename)) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for WS message type="${type}"`)), timeoutMs);
    const handler = (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === type) { clearTimeout(timer); ws.removeListener('message', handler); resolve(msg); }
    };
    ws.on('message', handler);
  });
}

async function createSession(ws, label, cmd, args) {
  wsSend(ws, { type: 'create', label, cmd, args, cwd: '/tmp' });
  return wsWaitForType(ws, 'created');
}

(realBrowserEnabled ? describe : describe.skip)('subscription fan-out census (isolated dev instance)', () => {
  let sessionIds = [];
  let stormSessionId = '';

  before(async () => {
    releaseDevInstanceLock = await acquireDevInstanceLock({ file: __filename });
    DEV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-e2e-fanout-'));

    try {
      server = await startServer({ dataDir: DEV_DIR });
    } catch (e) {
      console.error('[server log]', server ? server.getLog().slice(-2000) : '(no server)');
      throw e;
    }
    DEV_CTM_PORT = server.port;
    BASE_URL = server.url;
    // The in-page socket must carry the SAME host the page was loaded from, or the
    // server's handshake origin check (`authorizeRequestOrigin` -> the Host-derived same-origin
    // entry) refuses it with 4003 origin_not_allowed: an Origin of http://127.0.0.1:<port>
    // against a Host of localhost:<port> is not same-origin. Derive the ws URL from the fixture
    // URL instead of re-spelling the host.
    WS_URL = BASE_URL.replace(/^http/, 'ws');

    // Create SESSION_COUNT real PTY sessions over a control WebSocket: one storm emitter
    // (a steady stream of ANSI-bearing output) and the rest idle shells, scaled to SESSION_COUNT/STORM_MS.
    const control = await connectTerminalWebSocket(WS_URL);
    try {
      const bytesPerLine = 200;
      const linesPerSec = Math.ceil(STORM_TARGET_BYTES_PER_SEC / bytesPerLine);
      const stormScript = `yes '${'x'.repeat(bytesPerLine - 2)}' | pv -q -L ${linesPerSec * bytesPerLine} 2>/dev/null || yes '${'x'.repeat(bytesPerLine - 2)}'`;
      const storm = await createSession(control, 'fanout-storm', 'bash', ['-c', stormScript]);
      stormSessionId = storm.id;
      sessionIds.push(storm.id);
      // The other sessions emit modest continuous output (not idle) -- a truly idle hidden
      // session produces zero frame-v2 traffic regardless of subscription state, which would
      // make the subscribe-all baseline indistinguishable from the bounded fix. A steady trickle
      // is what actually exercises the server's effective-visibility background-frame path.
      for (let i = 1; i < SESSION_COUNT; i += 1) {
        const chatter = await createSession(control, `fanout-chatter-${i}`, 'bash', [
          '-c', 'while true; do date +%s%N; sleep 0.1; done',
        ]);
        sessionIds.push(chatter.id);
      }
    } finally {
      control.close();
    }
    console.log(`[fanout-census] created ${sessionIds.length} sessions (real N), storm=${stormSessionId}`);
  });

  after(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
    fs.rmSync(DEV_DIR, { recursive: true, force: true });
    if (releaseDevInstanceLock) releaseDevInstanceLock();
  });

  // Runs a real browser page that opens its OWN WebSocket (in-page, not the Node `ws` client)
  // against the dev server, negotiates frame-v2 the same way state-sync-client.js does, and
  // subscribes to `subscribeIds` while reporting only `visibleId` as visible. Measures long
  // frames via PerformanceObserver while STORM_MS of real PTY output is in flight.
  async function measureFanout(browser, { subscribeIds, visibleId, label }) {
    const page = await browser.newPage();
    // Navigate to the real dashboard document served BY the dev server -- the server's WS
    // upgrade path enforces an origin check (authorizeRequestOrigin), and a null-origin
    // about:blank socket is refused before hello. Loading the actual page (rather than an
    // intercepted stub) also keeps the origin/referrer headers byte-identical to production.
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    const result = await page.evaluate(async ({ wsUrl, subscribeIds, visibleId, stormMs }) => {
      const longFrames = [];
      let observerKind = 'none';
      try {
        const po = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) if (entry.duration >= 50) longFrames.push(entry.duration);
        });
        po.observe({ type: 'long-animation-frame', buffered: false });
        observerKind = 'long-animation-frame';
      } catch {
        try {
          const po = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) if (entry.duration >= 50) longFrames.push(entry.duration);
          });
          po.observe({ entryTypes: ['longtask'] });
          observerKind = 'longtask';
        } catch { observerKind = 'unsupported'; }
      }

      const perId = new Map();
      const byType = new Map();
      let totalBytes = 0;

      const ws = await new Promise((resolve, reject) => {
        const socket = new WebSocket(wsUrl);
        // A poll-based deadline (real-timers-safe <=250ms tick, comparing
        // against a plain Date.now()-derived deadline value) instead of a
        // raw literal setTimeout(...,8000) watchdog -- this runs inside the
        // browser page, so it can't import the Node-side tools/wait-for.js
        // condition poller, but the shape is the same: poll a condition
        // (here, elapsed time) rather than racing one big literal timer.
        const HANDSHAKE_DEADLINE_MS = 8000;
        const POLL_TICK_MS = 200;
        const deadline = Date.now() + HANDSHAKE_DEADLINE_MS;
        let settled = false;
        const poller = setInterval(() => {
          if (settled) return;
          if (Date.now() > deadline) {
            settled = true;
            clearInterval(poller);
            reject(new Error('handshake timeout'));
          }
        }, POLL_TICK_MS);
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          clearInterval(poller);
          fn(value);
        };
        socket.addEventListener('message', function onHello(ev) {
          let msg;
          try { msg = JSON.parse(ev.data); } catch { return; }
          if (msg.type !== 'hello') return;
          socket.removeEventListener('message', onHello);
          const appVersion = msg.appVersion || {};
          socket.send(JSON.stringify({
            type: 'client-info',
            terminalProtocol: Number(msg.terminalProtocol || appVersion.terminalProtocol || 0),
            assetEpoch: String(appVersion.assetEpoch || ''),
            surface: 'fanout-census',
            terminalCapabilities: { frameContentV2: true },
          }));
          finish(resolve, socket);
        });
        socket.addEventListener('close', (ev) => finish(reject, new Error(`ws closed before hello, code=${ev.code} reason=${ev.reason} wasClean=${ev.wasClean}`)));
      });

      // Same instrumentation shape the production controller uses at hello-time resync: parse
      // the wire text for type/id via a cheap regex rather than JSON.parse-ing every frame.
      ws.addEventListener('message', (ev) => {
        const text = typeof ev.data === 'string' ? ev.data : '';
        totalBytes += text.length;
        const typeMatch = /"type":"([^"]+)"/.exec(text);
        const idMatch = /"id":"([^"]{1,8})/.exec(text);
        const type = typeMatch ? typeMatch[1] : 'unknown';
        byType.set(type, (byType.get(type) || 0) + 1);
        if (type === 'frame-v2' || type === 'frame') {
          const id = idMatch ? idMatch[1] : 'unknown';
          const entry = perId.get(id) || { count: 0, bytes: 0 };
          entry.count += 1;
          entry.bytes += text.length;
          perId.set(id, entry);
        }
      });

      // The REAL wire shape (index.html _declareView): one full-set `view`
      // declaration. A declared id is viewed (frames flow), an undeclared one is not (no
      // frames, no background tier). `subscribeIds` is the declared set for this run.
      ws.send(JSON.stringify({ type: 'view', ids: subscribeIds, activeId: visibleId, reason: 'fanout-census' }));

      await new Promise((resolve) => setTimeout(resolve, stormMs));

      ws.close();
      return {
        observerKind,
        longFrameCount: longFrames.length,
        longFrameMaxMs: longFrames.length ? Math.max(...longFrames) : 0,
        perId: Object.fromEntries(perId),
        byType: Object.fromEntries(byType),
        totalBytes,
      };
    }, { wsUrl: WS_URL, subscribeIds, visibleId, stormMs: STORM_MS });
    await page.close();
    console.log(`[fanout-census] ${label}: observer=${result.observerKind} longFrames>=50ms=${result.longFrameCount} maxMs=${result.longFrameMaxMs} totalBytes=${result.totalBytes} byType=${JSON.stringify(result.byType)}`);
    return result;
  }

  it('a view declaring only the visible session delivers ZERO frames to the others; declaring all delivers to all', async () => {
    const browser = await puppeteer.launch({
      headless: true,
      // --no-sandbox: Playwright's own default (chromiumSandbox: false) for test-owned pages. Ubuntu
      // >= 23.10 restricts unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns=1),
      // where Puppeteer's sandboxed default dies with "No usable sandbox!" (nightly
      // portability).
      args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'],
    });
    try {
      const visibleId = stormSessionId;
      const hiddenIds = sessionIds.filter((id) => id !== visibleId);

      const bounded = await measureFanout(browser, {
        subscribeIds: [visibleId], visibleId, label: `bounded (N=${sessionIds.length}, declared=1)`,
      });
      const subscribeAll = await measureFanout(browser, {
        subscribeIds: sessionIds, visibleId, label: `view-all (N=${sessionIds.length}, declared=${sessionIds.length})`,
      });

      console.log(`[fanout-census] TABLE realN=${sessionIds.length} stormMs=${STORM_MS}`);
      console.log(`[fanout-census] TABLE bounded longFrames=${bounded.longFrameCount} maxMs=${bounded.longFrameMaxMs.toFixed(1)} hiddenFrameV2=${hiddenIds.reduce((sum, id) => sum + (bounded.perId[id.slice(0, 8)]?.count || 0), 0)}`);
      console.log(`[fanout-census] TABLE subscribe-all longFrames=${subscribeAll.longFrameCount} maxMs=${subscribeAll.longFrameMaxMs.toFixed(1)} hiddenFrameV2=${hiddenIds.reduce((sum, id) => sum + (subscribeAll.perId[id.slice(0, 8)]?.count || 0), 0)}`);

      let boundedHiddenFrames = 0;
      for (const id of hiddenIds) boundedHiddenFrames += bounded.perId[id.slice(0, 8)]?.count || 0;
      assert.strictEqual(boundedHiddenFrames, 0,
        `bounded subscription must deliver zero frame-v2 to hidden sessions, got ${boundedHiddenFrames}`);

      let allHiddenFrames = 0;
      for (const id of hiddenIds) allHiddenFrames += subscribeAll.perId[id.slice(0, 8)]?.count || 0;
      assert.ok(allHiddenFrames > 0, 'subscribe-all baseline must actually observe frame-v2 delivery to hidden sessions -- otherwise this row proves nothing about the bounded row above it');
    } catch (error) {
      console.error('[server log]', server.getLog().slice(-4000));
      throw error;
    } finally {
      await browser.close();
    }
  });

  // Confirm a hidden warm surface still gets its catch-up when selected.
  // The catch-up contract: the session leaves this socket's `view` while it keeps
  // producing output, then is declared again (what _declareView('activate') does on a tab switch);
  // gaining view must yield an immediate keyframe over the SAME connection.
  it('catch-up: a session re-declared in view receives a keyframe within 2s, not a stale/empty frame', async () => {
    const target = sessionIds.find((id) => id !== stormSessionId);
    assert.ok(target, 'need a non-storm chatter session to drop from and re-add to the view');
    // One frame in flight per (socket, session) until its ack -- a viewer that never acks
    // gets one frame per 3 s sweep, so these raw sockets ack like the real client does.
    const ackFrame = (socket, msg) => wsSend(socket, {
      type: 'ack', id: msg.id, seq: msg.seq, contentVerified: true,
      gridRevision: Number(msg.gridRevision || 0), surfaceEpoch: Number(msg.surface?.epoch || 0),
    });
    const ws = await connectTerminalWebSocket(WS_URL);
    // A second, permanently subscribed connection observes the chatter session's real
    // emissions: "the session kept producing while `ws` was unsubscribed" becomes a
    // condition (observer saw N more frames) instead of a wall-clock accumulation sleep.
    const observer = await connectTerminalWebSocket(WS_URL);
    try {
      const frames = [];
      ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        if ((msg.type === 'frame' || msg.type === 'frame-v2') && msg.id === target) {
          frames.push(msg);
          ackFrame(ws, msg);
        }
      });
      let observedFrames = 0;
      observer.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        if ((msg.type === 'frame' || msg.type === 'frame-v2') && msg.id === target) {
          observedFrames += 1;
          ackFrame(observer, msg);
        }
      });
      // The observer declares the session in its own view (a second tab viewing it).
      wsSend(observer, { type: 'view', ids: [target], activeId: target, reason: 'observer' });
      await sharedWaitFor(() => observedFrames > 0, { intervalMs: 50, label: 'observer sees the chatter session' });

      wsSend(ws, { type: 'view', ids: [target], activeId: target, reason: 'activate' });
      // Wait for the view to actually be live (a frame arrives) instead
      // of a blind settle sleep before dropping it.
      await sharedWaitFor(() => frames.length > 0, { intervalMs: 50, label: 'first frame after view' });
      wsSend(ws, { type: 'view', ids: [], activeId: '', reason: 'switch-away' });
      // Drain the frame already in flight at the moment the view dropped (by mechanism: the observer
      // sees the chatter session emit once more), then start counting.
      const observedAtDropSent = observedFrames;
      await sharedWaitFor(() => observedFrames > observedAtDropSent, { intervalMs: 50, label: 'one emit after the view dropped' });
      frames.length = 0;
      // Accumulation while not viewed is proved by mechanism: the observer connection must see
      // the chatter session emit at least three more frames while `ws` receives none of them.
      const observedAtDrop = observedFrames;
      await sharedWaitFor(() => observedFrames >= observedAtDrop + 3, { intervalMs: 50, label: 'chatter keeps emitting while ws does not view it' });
      assert.equal(frames.length, 0, 'no frames should arrive for a session this socket does not view');

      wsSend(ws, { type: 'view', ids: [target], activeId: target, reason: 'activate' });
      const catchupArrived = await new Promise((resolve) => {
        const deadline = Date.now() + 2_000;
        const check = () => {
          if (frames.length > 0) return resolve(true);
          if (Date.now() > deadline) return resolve(false);
          setTimeout(check, 50);
        };
        check();
      });
      assert.ok(catchupArrived, 'a session that gains view must receive a catch-up frame within 2s');
      const carrier = frames[0];
      console.log(`[fanout-census] catch-up carrier: type=${carrier.type} kind=${carrier.kind || ''} keyframe=${carrier.keyframe} baseSeq=${carrier.baseSeq} seq=${carrier.seq}`);
      assert.ok(carrier.kind === 'keyframe' || carrier.keyframe === true || Number(carrier.baseSeq || 0) === 0,
        'the gained-view catch-up must be a keyframe (or an equivalent full-authority delta from baseSeq 0), not a bare incremental delta that assumes a client already has the missed content');
    } finally {
      observer.close();
      ws.close();
    }
  });
});
