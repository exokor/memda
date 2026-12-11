// @ts-check
//
//
// The page's per-session draft-restore GET (/api/sessions/<id>/image-drafts) used to be a plain
// fetch with no concurrency cap. A burst of them — one per session, on every restore/reconnect
// — held every HTTP/1.1 socket the browser allows for this origin, so the capture's own
// identity read and image load queued behind them and timed out: the hotkey screenshot was
// saved server-side and never opened in the page.
//
// This spec holds a burst of draft-restore GETs unanswered, then delivers a `screenshot-captured`
// frame the way the server does (over the app WebSocket) and requires the annotate overlay to open
// inside 5 s. It is RED before the fix and GREEN after it: before the fix the burst is 8 uncapped plain
// fetches, so nothing is on the bulk lane, and the lane accounting below fails; after the fix the
// whole burst is on the lane, 3 in flight and the rest queued, and the capture still opens.
//
// It does NOT assert wall-clock starvation, because Playwright's `page.route` cannot produce it:
// interception answers or holds a request before Chromium assigns it a connection from the
// per-origin pool, so a held route cannot starve a sibling read. The load assertion (>= 8 attempted)
// keeps the spec from passing vacuously if the route is renamed, and the lane assertion is the
// observable contract — the same numbers the acceptance cases name — so a future background read that bypasses
// CTMNet.bulk reddens it.
const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

// 8: more than the 6 HTTP/1.1 sockets a browser allows per origin (one of them the app WebSocket),
// so an uncapped burst cannot leave a socket for the capture's image load.
const DRAFT_LOAD = 8;
const CAPTURE_FILENAME = 'screenshot-under-load.png';

test.describe('Screenshot pickup under a draft-restore burst', () => {
  test('a held burst of draft restores cannot starve the capture image load', async ({ page }) => {
    const ownerSessionId = 'screenshot-under-load-owner';
    const ownerGeneration = 301;
    await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
    await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    } }) }));
    await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ csrfToken: 'screenshot-under-load-csrf', sessionId: ownerSessionId,
        expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
    await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ticket: 'screenshot-under-load-ticket' }) }));
    await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, cloneDetected: false, instanceId: 'screenshot-under-load-instance',
        identity: { instanceId: 'screenshot-under-load-instance' } }) }));
    await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
        ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
      }, manifest: { ok: true, cloneDetected: false, instanceId: 'screenshot-under-load-instance',
        identity: { instanceId: 'screenshot-under-load-instance' } } }) }));
    await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }) }));
    await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/settings**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    // The capture's own image load is the interactive read the burst must not starve.
    await page.route(`**/api/images/file/${CAPTURE_FILENAME}**`, route => route.fulfill({
      status: 200, contentType: 'image/png', body: tinyPng,
    }));

    // A terminal session accepts an image path paste only for the providers CTM stages attachments
    // for; the draft-restore GET fires from the terminal-created path (index.html `setTimeout(...,0)`).
    let socket = null;
    await page.routeWebSocket(/.*/, ws => {
      socket = ws;
      ws.send(JSON.stringify({ type: 'hello', clientId: 'screenshot-under-load-client', socketGeneration: 1,
        terminalProtocol: 2, appVersion: { version: 'fixture', terminalProtocol: 2, assetEpoch: 'fixture-assets' } }));
      ws.send(JSON.stringify({ type: 'server-ready' }));
      ws.onMessage(data => {
        let message;
        try { message = JSON.parse(String(data)); } catch { return; }
        if (message && message.type === 'list') ws.send(JSON.stringify({ type: 'sessions', sessions: [] }));
      });
    });

    // ── the load: hold every draft-restore GET open ────────────────────────────────────────────
    const heldRoutes = [];
    const heldUrls = [];
    await page.route('**/api/sessions/*/image-drafts*', route => {
      heldUrls.push(route.request().url());
      heldRoutes.push(route); // never fulfilled — released in the finally below
    });

    await openCTM(page);
    await page.waitForFunction(() => window.__ctmBootReady === true
      && window.CTMRootPrivateAccess?.isCurrent(window.CTMRootPrivateAccess.capture()) === true);

    const releaseHeld = async () => {
      const pending = heldRoutes.splice(0, heldRoutes.length);
      for (const route of pending) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"images":[]}' }).catch(() => {});
      }
    };

    try {
      await page.evaluate(({ count }) => {
        for (let i = 0; i < count; i += 1) {
          const id = `screenshot-load-${i}`;
          window.createTerminal(id, { active: false, meta: { id, label: `Screenshot load ${i}` } });
          // Same call the terminal-created path makes: create/queue the session's draft restore.
          window._terminalRenderAttachmentDraft(id);
        }
      }, { count: DRAFT_LOAD });

      // The page must have ATTEMPTED >= 8 draft reads, and every one of them must be on the
      // bulk lane: held by this spec's route as one of the lane's 3 in-flight, or queued behind it.
      // A future background read that bypasses CTMNet.bulk shows up here as `lane < attempted` —
      // the red this spec exists to produce.
      //
      // Why the lane, and not wall-clock starvation: Playwright's `page.route` interception answers
      // (or holds) a request BEFORE Chromium assigns it a connection from the per-origin pool, so
      // held routes do not starve a sibling read here. The observable, non-vacuous contract of
      // this harness is therefore the lane accounting below — the same numbers the acceptance cases name.
      const readStats = () => page.evaluate(() => {
        const stats = (window.CTMNet && typeof window.CTMNet.stats === 'function') ? window.CTMNet.stats() : {};
        let queued = 0;
        let inflight = 0;
        for (const entry of Object.values(stats)) {
          queued += Number(entry.queued) || 0;
          inflight += Number(entry.inflight) || 0;
        }
        return { queued, inflight, lane: queued + inflight };
      });
      // No explicit deadline here: the config's per-test guard (expect.timeout 60000) is the
      // hang bound, and the load assertion below is what decides.
      await expect.poll(async () => (await readStats()).lane + heldUrls.length, {
        message: 'draft-restore reads attempted (bulk lane + held by this spec)',
      }).toBeGreaterThanOrEqual(DRAFT_LOAD);
      const pageSide = await readStats();
      const attempted = pageSide.lane + heldUrls.length;
      expect(attempted, `draft-restore reads attempted (lane ${pageSide.lane} + held ${heldUrls.length})`)
        .toBeGreaterThanOrEqual(DRAFT_LOAD);
      expect(pageSide.lane, 'draft-restore reads on the CTMNet bulk lane').toBeGreaterThanOrEqual(DRAFT_LOAD);
      // Whatever is on the wire for this origin, the bulk lane never exceeds its reserve.
      expect(pageSide.inflight, 'CTMNet inflight for the origin').toBeLessThanOrEqual(3);

      // ── the capture, delivered the way the server does ──────────────────────────────────────
      expect(socket, 'the app WebSocket is mocked').not.toBeNull();
      socket.send(JSON.stringify({ type: 'screenshot-captured', id: 'under-load-capture', filename: CAPTURE_FILENAME }));

      // The annotate overlay opens. There is deliberately NO wall-clock verdict here —
      // a measured-duration assertion is forbidden, and so is a short deadline under the per-test guard —
      // so the claim is CAUSAL instead: the overlay opens while the whole burst is STILL unanswered
      // (this spec releases it only in the finally below), i.e. the capture's own image load never
      // waited for the draft restores. On base code this test reddens at the lane assertion above,
      // before it ever gets here; the re-read below is what makes the open itself the load proof.
      await expect(page.locator('#screenshot-editor')).toHaveClass(/active/);
      // Still unanswered at the moment of the open: the lane's 3-in-flight share is held by this
      // spec's route and the remaining reads are still queued behind them (the image element load
      // that opens the overlay is its own browser fetch, never a CTMNet job).
      const whileOpen = await readStats();
      expect(whileOpen.lane, 'draft-restore reads still on the lane when the overlay opened')
        .toBeGreaterThanOrEqual(DRAFT_LOAD);
      expect(heldUrls.length, 'the in-flight share of the burst is still held by this spec').toBeGreaterThan(0);
    } finally {
      await releaseHeld();
    }
  });
});
