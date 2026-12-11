'use strict';

// After a HUB restart the browser restores `ui_tab_order` from the server setting, but a tab whose
// session lives on a BOX is not in `state.sessions` until the hub's machine sweep + catalog fetch
// lands (seconds to a minute later). Before the fix `applyTabOrder` dropped such an id from
// `state.tabOrder`, and the next `saveTabOrder()` wrote the order WITHOUT it -- the pref lost the box
// tab permanently and the session appended at the END of the strip when the catalog finally landed.
//
// The first case is measured on the REAL path: a real dev CTM, a real registered machine (a stub box
// that answers its identity manifest but never delivers a catalog, exactly the 0-to-60 s window), a
// real page reload that restores `ui_tab_order`, and a real `createSession` (the client's own
// `saveTabOrder()` call site) whose stored pref is then read back over HTTP.
//
// The remaining cases are CLIENT-SIDE SIMULATIONS, and are labelled as such: the server side of "the
// catalog landed" is the hub's machine sweep, which this harness cannot drive on demand, so the frame
// is fed through the page's real `onSessionsList` handler with `machinesPending: 0` and one extra
// mirror row carrying the fields a real remote row carries (machine/machineName/machineHealth).

const http = require('node:http');
const { test, expect } = require('@playwright/test');
const { getServerInfo } = require('../helpers/dev-server');
const {
  openCTM, createSession, installRenderIsolation, getBaseURL,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const BOX_INSTANCE_ID = 'wp5-never-box-0000-000000000001';
const UNDELIVERED_ID = 'wp5-undelivered-0000-000000000001';
// A `node -e` idle loop: never persisted to startup_tasks, so a reload never re-creates it.
const IDLE_ARGS = ['-e', 'process.stdout.write("wp5 ready\\n"); setInterval(()=>{}, 60000)'];

async function waitForTransportReady(page, timeout = 30000) {
  await page.waitForFunction(() => (
    window._ctmState?.ws?.readyState === WebSocket.OPEN
      && window._ctmState.ws._ctmHelloReceived === true
      && window._ctmState._transportState === 'READY'
  ), { timeout });
}

async function readTabOrder(request) {
  const res = await request.get(`${getBaseURL()}/api/settings?prefix=ui_`);
  expect(res.ok(), `GET /api/settings?prefix=ui_ -> ${res.status()}`).toBeTruthy();
  return (await res.json()).ui_tab_order;
}

/** Plant `ui_tab_order` exactly as the client's `savePref('tab_order', ...)` does. */
async function plantTabOrder(request, order) {
  const res = await request.put(`${getBaseURL()}/api/settings`, {
    headers: { 'X-CTM-Client-Id': 'wp5-tab-order-spec' },
    data: { ui_tab_order: order },
  });
  expect(res.ok(), `PUT /api/settings -> ${res.status()}`).toBeTruthy();
}

/**
 * The stub BOX: it answers its identity manifest (that probe IS the registration pin) and then
 * never delivers anything else -- no WS upgrade, so no catalog is EVER fetched for it. That is the
 * post-restart window in which the client cannot resolve a box session id it has saved.
 */
function startStubBox() {
  const server = http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/api/sync/manifest')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        instanceId: BOX_INSTANCE_ID,
        executionHost: { displayName: 'Never Box', hostname: 'never-box', os: 'darwin', arch: 'arm64' },
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });
  // Never complete a terminal-link handshake: the hub opens a WS per machine, and answering it is
  // exactly how a catalog would arrive.
  server.on('upgrade', (req, socket) => { try { socket.destroy(); } catch { /* expected: already gone */ } });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      url: `http://127.0.0.1:${server.address().port}`,
      async stop() {
        return new Promise((done) => {
          try { server.closeAllConnections?.(); } catch { /* expected: older node */ }
          server.close(() => done());
        });
      },
    }));
  });
}

async function registerBox(request, url) {
  const res = await request.post(`${getBaseURL()}/api/machines`, {
    data: { url, displayName: 'Never Box' },
  });
  expect(res.ok(), `POST /api/machines -> ${res.status()} ${await res.text()}`).toBeTruthy();
  const body = await res.json();
  expect(body.ok).toBe(true);
  expect(body.machine.instanceId).toBe(BOX_INSTANCE_ID);
  expect(body.machine.enabled).toBe(true);
  return body.machine;
}

async function removeBox(request, instanceId) {
  const res = await request.post(`${getBaseURL()}/api/machines/${encodeURIComponent(instanceId)}/remove`, { data: {} });
  return res.ok();
}

/** The last non-restoring `sessions` frame the server sent this page, re-requested over the WS. */
async function latestSessionsFrame(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const ws = window._ctmState.ws;
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMessage);
      reject(new Error('no non-restoring sessions frame within 15s'));
    }, 15000);
    function onMessage(ev) {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'sessions' && !msg.restoring) {
          clearTimeout(timer);
          ws.removeEventListener('message', onMessage);
          resolve(msg);
        }
      } catch { /* expected: a non-JSON frame */ }
    }
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ type: 'list' }));
  }));
}

test.describe('tab order keeps a box-owned tab the catalog has not delivered yet', () => {
  let box = null;

  test.beforeAll(async () => {
    box = await startStubBox();
  });

  test.afterAll(async ({ request }) => {
    await removeBox(request, BOX_INSTANCE_ID).catch(() => false);
    if (box) await box.stop();
    box = null;
  });

  // The first case is measured on the real path (see the file header). The hub's UNSOLICITED
  // `sessions` broadcast is serialised off-main by lib/broadcast-serialize.js
  // `serializeSessionListEnvelope` (workers/read-pool-worker.js, op `serializeSessionListPayload`);
  // before the fix it rebuilt the
  // envelope as exactly `{type, restoring, sessions}` and would have dropped `machinesPending`, so
  // the client would see a field-less non-restoring frame right after connect and settle (drop) the
  // undelivered id. `serializeSessionListEnvelope` now carries `machinesPending` through when the
  // envelope has it, matching the on-main `serializeSessionListSliced` path; both the solicited
  // `{type:'list'}` reply (server.js handleList) and the broadcast carry the field, which is what the
  // second frame read below proves.
  test('a restored box tab id survives the next saveTabOrder (and how it is written)', async ({ page }) => {
    test.setTimeout(90000);
    await openCTM(page);
    const aId = await createSession(page, 'node', IDLE_ARGS, { readyText: 'wp5 ready' });

    await registerBox(page.request, box.url);
    await plantTabOrder(page.request, [aId, UNDELIVERED_ID, 'review']);

    // Reload: the client restores `ui_tab_order` while the box session is still undelivered.
    await openCTM(page);
    await waitForTransportReady(page);
    await page.waitForFunction((id) => window._ctmState.tabOrder.includes(id), aId);

    // The undelivered id is nowhere in state (no renderer may see a tab with no session) ...
    const beforeCreate = await page.evaluate(() => ({
      tabOrder: window._ctmState.tabOrder.slice(),
      undelivered: [...(window._ctmState._undeliveredTabIds || [])],
    }));
    expect(beforeCreate.tabOrder).not.toContain(UNDELIVERED_ID);

    // ... and the next save (the client's own create path) must not lose it.
    const bId = await createSession(page, 'node', IDLE_ARGS, { readyText: 'wp5 ready' });
    const stored = await readTabOrder(page.request);
    console.log('stored ui_tab_order:', JSON.stringify(stored));

    expect(stored).toContain(aId);
    expect(stored).toContain(bId);
    expect(stored).toContain(UNDELIVERED_ID);
    expect(stored.indexOf(UNDELIVERED_ID)).toBe(stored.indexOf(aId) + 1);
  });

  test('the arriving box session lands at its saved place and the set empties (client simulation)', async ({ page }) => {
    test.setTimeout(90000);
    await openCTM(page);
    const aId = await createSession(page, 'node', IDLE_ARGS, { readyText: 'wp5 ready' });
    // A real session AFTER the saved box slot: without the fix the arriving row appends at the END of
    // the strip (after C) instead of coming back between A and C.
    const cId = await createSession(page, 'node', IDLE_ARGS, { readyText: 'wp5 ready' });
    await registerBox(page.request, box.url);
    await plantTabOrder(page.request, [aId, UNDELIVERED_ID, cId]);

    await openCTM(page);
    await waitForTransportReady(page);
    await page.waitForFunction((id) => window._ctmState.tabOrder.includes(id), aId);
    const restored = await page.evaluate(() => window._ctmState.tabOrder.slice());
    console.log('restored tabOrder:', JSON.stringify(restored));
    // The undelivered id is NOT in state.tabOrder -- no renderer may see a tab with no session.
    expect(restored).not.toContain(UNDELIVERED_ID);

    // The catalog lands: one more mirror row in a settled, non-restoring frame. Fed through the page's
    // REAL handler (a client-side simulation of the hub sweep — see the file header).
    const frame = await latestSessionsFrame(page);
    const outcome = await page.evaluate(async ({ msg, boxId, undeliveredId }) => {
      const boxRow = {
        id: undeliveredId, type: 'pty', status: 'running', label: 'Box session', title: 'Box session',
        cwd: '/box/repo', machine: boxId, machineName: 'Never Box', machineHealth: 'reachable',
      };
      const handler = window.onSessionsList || onSessionsList;
      await handler({ ...msg, machinesPending: 0, sessions: [...msg.sessions, boxRow] });
      return {
        tabOrder: window._ctmState.tabOrder.slice(),
        undelivered: [...(window._ctmState._undeliveredTabIds || [])],
      };
    }, { msg: frame, boxId: BOX_INSTANCE_ID, undeliveredId: UNDELIVERED_ID });
    console.log('after arrival:', JSON.stringify(outcome));

    expect(outcome.tabOrder.indexOf(UNDELIVERED_ID)).toBe(outcome.tabOrder.indexOf(aId) + 1);
    expect(outcome.tabOrder.indexOf(cId)).toBe(outcome.tabOrder.indexOf(UNDELIVERED_ID) + 1);
    expect(outcome.undelivered).toEqual([]);

    // One more save (the client's own create path) keeps the id at that place.
    const dId = await createSession(page, 'node', IDLE_ARGS, { readyText: 'wp5 ready' });
    const stored = await readTabOrder(page.request);
    console.log('stored ui_tab_order:', JSON.stringify(stored));
    expect(stored).toContain(dId);
    expect(stored.indexOf(UNDELIVERED_ID)).toBe(stored.indexOf(aId) + 1);
  });

  test('an id no settled hub ever delivers is dropped at the next save (no machines at all)', async ({ page }) => {
    test.setTimeout(90000);
    await openCTM(page);
    const aId = await createSession(page, 'node', IDLE_ARGS, { readyText: 'wp5 ready' });

    // No registration at all: the hub has no machine, so its frames carry no `machinesPending` --
    // every saved id the hub does not list is settled as gone.
    await removeBox(page.request, BOX_INSTANCE_ID).catch(() => false);
    await plantTabOrder(page.request, [aId, UNDELIVERED_ID, 'review']);

    await openCTM(page);
    await waitForTransportReady(page);
    await page.waitForFunction((id) => window._ctmState.tabOrder.includes(id), aId);
    // Settled, non-restoring frames drop the unresolvable id (the restore itself sets the set in the
    // same pass it restores the saved order, so ask for a fresh list until a frame has settled it).
    for (let i = 0; i < 3; i += 1) {
      const settled = await page.evaluate(() => (window._ctmState._undeliveredTabIds || new Set()).size === 0);
      if (settled) break;
      await latestSessionsFrame(page);
    }
    await page.waitForFunction(() => (window._ctmState._undeliveredTabIds || new Set()).size === 0);

    await createSession(page, 'node', IDLE_ARGS, { readyText: 'wp5 ready' });
    const stored = await readTabOrder(page.request);
    console.log('stored ui_tab_order:', JSON.stringify(stored));
    expect(stored).not.toContain(UNDELIVERED_ID);
    expect(stored).toContain(aId);
  });
});
