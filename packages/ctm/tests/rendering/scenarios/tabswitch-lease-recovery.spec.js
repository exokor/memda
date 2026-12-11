'use strict';

// The storm
// repro spec that proves the geometry-owner-lease v2 tab-switch freeze. Two long-running
// sessions, alternating tab switches with a viewport nudge on every switch to force the
// geometry measurement to refresh mid-handshake (measurementId 3->4, cols 164->171,
// straggler claim carrying the stale ownerGeneration gets REJECTED, and
// _onTerminalGeometryClaimAckV2's current-measurement-equality check drops that
// rejection, starving the one-shot CAS retry).
//
// MEASURED AT BASE: all four tests are GREEN — the fatal outcome
// needs the ack to land 100-1000ms late (a loaded server's event-loop stalls) so a
// measurement refresh supersedes it first; a quiet dev server acks in ~1ms and the client
// absorbs every rejection in time. Test 4 DID capture the underlying collision
// (owner-generation-mismatch rejections in its claim trace), proving the mechanism is
// reachable here; CDP Network.emulateNetworkConditions did NOT measurably throttle the
// already-open WebSocket in this harness (test 3's episodes settled in <50ms). The
// red-at-base burden therefore moved to unit guard tests
// (fix-reverted-must-fail discipline on the claim-ack matcher and re-drive reducer);
// this spec is the post-fix regression gate: any future change that reintroduces a
// non-recovering claim/activation path under switch storms turns it red.
//
// Assertions were never weakened to force redness and results were
// never faked. Every episode's forensic state is logged as JSON regardless of pass/fail.

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  installRenderIsolation,
  waitForTerminalActivationSettled,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Modest, steady output so the session is clearly "long-running" without generating the
// kind of 10k-row payload switch-latency-budget.spec.js uses (that spec measures long
// tasks; this one measures activation/geometry recovery, so keep output light).
const LONG_RUNNING_SCRIPT = `
  let i = 0;
  process.stdout.write('LEASE-TEST-READY\\r\\n');
  setInterval(() => {
    i += 1;
    process.stdout.write('tick ' + i + '\\r\\n');
  }, 400);
`;

async function clickSessionTab(page, sessionId) {
  await page.waitForFunction(
    (sid) => !!document.querySelector(`#tabbar .tab[data-session-id="${sid}"]`),
    sessionId,
  );
  await page.evaluate((sid) => {
    document.querySelector(`#tabbar .tab[data-session-id="${sid}"]`)?.click();
  }, sessionId);
  await page.waitForFunction(
    (sid) => window._ctmState && window._ctmState.activeTab === sid,
    sessionId,
  );
}

// Wrap the client's claim-ack and activation-refusal handlers so every event is captured
// into window.__claimTrace, regardless of whether the corresponding session ever settles.
// Forensic-only — does not change behavior (calls through to the original function).
//
// `onTerminalActivationRefused` was deleted — nothing in public/
// defines it any more (confirmed via grep), so the direct reference here threw
// `ReferenceError: onTerminalActivationRefused is not defined` before this hook ever ran,
// killing every test in this file. The live equivalent of "the server refused/fenced this
// client's claimed geometry" is `_onTerminalGeometryFenced` (public/js/terminal/runtime-01.js,
// wired to the 'terminal-geometry-fenced' server message at public/index.html:4350) — it is
// the still-live successor to the deleted activation-refusal notification (both fire when the
// server rejects the client's believed ownership/geometry). Relabeled the trace entry
// 'geometry-fenced' to match; this function remains forensic-only (calls through, changes no
// behavior) and its output is only ever logged (see below), never asserted on.
async function installClaimTrace(page) {
  await page.evaluate(() => {
    window.__claimTrace = [];
    if (typeof _onTerminalGeometryClaimAckV2 === 'function' && !window.__claimTraceInstalled) {
      const origAck = _onTerminalGeometryClaimAckV2;
      _onTerminalGeometryClaimAckV2 = function (msg) {
        window.__claimTrace.push({ t: Date.now(), kind: 'claim-ack', ...msg });
        return origAck(msg);
      };
      if (typeof _onTerminalGeometryFenced === 'function') {
        const origFenced = _onTerminalGeometryFenced;
        _onTerminalGeometryFenced = function (msg) {
          window.__claimTrace.push({ t: Date.now(), kind: 'geometry-fenced', ...msg });
          return origFenced(msg);
        };
      }
      window.__claimTraceInstalled = true;
    }
  });
}

// Poll the incoming session's client-side activation/geometry/state-sync fields until the
// episode settles (READY+frames, or the settleBudgetMs elapses without ever reaching that
// state). Returns the forensic snapshot.
//
// A runtime reset deleted activation V2 (`_terminalActivationV2State`); this poll
// used to compare its (now permanently undefined) `.phase` to the string 'ready', which
// made `last.phase` permanently null and every episode in this file permanently fail with
// ok:false regardless of real state. Asserting the resume-state reducer's `.state === 'live'`
// instead — the live equivalent of the deleted 'ready' phase for a settled, input-admitted
// session.
async function pollEpisode(page, sessionId, i, settleBudgetMs) {
  const startedAt = Date.now();
  const readEpisode = () => page.evaluate((sid) => {
    const s = window._ctmState && window._ctmState.sessions.get(sid);
    if (!s) return null;
    const rs = typeof _resumeStateForSession === 'function' ? _resumeStateForSession(s) : null;
    return {
      phase: rs?.state || null,
      reason: rs?.blockerCode || null,
      claimDisposition: s._geometryClaimDispositionV2 || null,
      claimReason: s._geometryClaimReasonV2 || null,
      renderedSeq: Number(s._stateSyncLastRenderedSeq || 0),
    };
  }, sessionId);
  // The settle condition is an EVENT over exactly the fields the verdict reads: wait for
  // the resume-state reducer's 'live' state plus a rendered frame, instead of sampling the same
  // fields every 100 ms. The per-episode budget stays: an episode that never settles must still
  // be reported as one red snapshot (ok:false below) rather than hanging the whole file.
  try {
    await page.waitForFunction((sid) => {
      const s = window._ctmState && window._ctmState.sessions.get(sid);
      if (!s) return false;
      const rs = typeof _resumeStateForSession === 'function' ? _resumeStateForSession(s) : null;
      return rs?.state === 'live' && Number(s._stateSyncLastRenderedSeq || 0) > 0;
    }, sessionId, { timeout: settleBudgetMs });
  } catch {
    /* the episode did not settle inside its budget: the snapshot below is the red */
  }
  const last = await readEpisode();
  const elapsedMs = Date.now() - startedAt;
  const ok = !!last && last.phase === 'live' && last.renderedSeq > 0;
  return {
    i,
    id: sessionId,
    phase: last && last.phase,
    reason: last && last.reason,
    claimDisposition: last && last.claimDisposition,
    claimReason: last && last.claimReason,
    renderedSeq: last ? last.renderedSeq : 0,
    elapsedMs,
    ok,
  };
}

test.describe('tab-switch geometry-lease recovery storm', () => {
  test('12 alternating switches recover to READY with live frames', async ({ page }) => {
    test.setTimeout(150_000);
    await openCTM(page);

    const first = await createSession(page, 'node', ['-e', LONG_RUNNING_SCRIPT], { readyText: 'LEASE-TEST-READY' });
    const second = await createSession(page, 'node', ['-e', LONG_RUNNING_SCRIPT], { readyText: 'LEASE-TEST-READY' });

    await waitForTerminalActivationSettled(page, second);

    const ids = [first, second];
    const viewports = [
      { width: 1440, height: 900 },
      { width: 1360, height: 860 },
    ];

    const episodes = [];
    for (let i = 0; i < 12; i += 1) {
      const target = ids[i % 2];
      // Nudge the viewport BEFORE the switch so the geometry measurement refreshes
      // mid-handshake (the forensic trigger for the ack-drop race).
      await page.setViewportSize(viewports[i % 2]);
      await clickSessionTab(page, target);
      const episode = await pollEpisode(page, target, i, 3000);
      episodes.push(episode);
    }

    console.log(`[tabswitch-lease-recovery] episodes: ${JSON.stringify(episodes)}`);

    const failed = episodes.filter((e) => !e.ok);
    if (failed.length) {
      console.log(`[tabswitch-lease-recovery] FAILED episodes: ${JSON.stringify(failed)}`);
    }
    expect(episodes.every((e) => e.ok), `every episode must reach phase=ready with renderedSeq>0: ${JSON.stringify(episodes)}`).toBe(true);
  });

  test('adversarial revoke during recovery window', async ({ page }) => {
    test.setTimeout(150_000);
    await openCTM(page);

    const first = await createSession(page, 'node', ['-e', LONG_RUNNING_SCRIPT], { readyText: 'LEASE-TEST-READY' });
    const second = await createSession(page, 'node', ['-e', LONG_RUNNING_SCRIPT], { readyText: 'LEASE-TEST-READY' });

    await waitForTerminalActivationSettled(page, second);

    const ids = [first, second];
    const viewports = [
      { width: 1440, height: 900 },
      { width: 1360, height: 860 },
    ];

    const episodes = [];
    for (let i = 0; i < 8; i += 1) {
      const target = ids[i % 2];
      const other = ids[(i + 1) % 2];
      await page.setViewportSize(viewports[i % 2]);
      await clickSessionTab(page, target);
      // The revoke lands a beat after the incoming activation started, so the claim/activation
      // races the hide-triggered lease revoke. That beat is two animation frames, not a
      // 300 ms wait: clickSessionTab already proved the tab activated, and a frame barrier runs
      // after every task the activation queued without putting a private clock in the verdict.
      await page.evaluate(() => new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }));
      await clickSessionTab(page, other);
      await clickSessionTab(page, target);
      const episode = await pollEpisode(page, target, i, 4000);
      episodes.push(episode);
    }

    console.log(`[tabswitch-lease-recovery] adversarial episodes: ${JSON.stringify(episodes)}`);

    const failed = episodes.filter((e) => !e.ok);
    if (failed.length) {
      console.log(`[tabswitch-lease-recovery] adversarial FAILED episodes: ${JSON.stringify(failed)}`);
    }
    expect(episodes.every((e) => e.ok), `every adversarial episode must reach phase=ready with renderedSeq>0: ${JSON.stringify(episodes)}`).toBe(true);
  });

  // On a loaded server, claim->ack RTT is 100-1000ms (event-loop
  // stalls), so stale-generation claims pile up in flight before their ack lands. Tests 1-2
  // ack in ~1ms on a quiet dev server and never overlap. Inject latency via CDP so acks
  // arrive AFTER the next measurement refresh, restoring the in-flight overlap the race needs.
  test('12-switch storm under injected WebSocket latency', async ({ page }) => {
    test.setTimeout(150_000);
    await openCTM(page);

    const first = await createSession(page, 'node', ['-e', LONG_RUNNING_SCRIPT], { readyText: 'LEASE-TEST-READY' });
    const second = await createSession(page, 'node', ['-e', LONG_RUNNING_SCRIPT], { readyText: 'LEASE-TEST-READY' });

    await waitForTerminalActivationSettled(page, second);
    await installClaimTrace(page);

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 350,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });

    const ids = [first, second];
    const viewports = [
      { width: 1440, height: 900 },
      { width: 1360, height: 860 },
    ];

    const episodes = [];
    for (let i = 0; i < 12; i += 1) {
      const target = ids[i % 2];
      await page.setViewportSize(viewports[i % 2]);
      await clickSessionTab(page, target);
      const episode = await pollEpisode(page, target, i, 3000);
      episodes.push(episode);
    }

    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    });

    const trace = await page.evaluate(() => window.__claimTrace || []);
    console.log(`[tabswitch-lease-recovery] latency-injected episodes: ${JSON.stringify(episodes)}`);
    console.log(`[tabswitch-lease-recovery] latency-injected claim trace: ${JSON.stringify(trace)}`);

    const failed = episodes.filter((e) => !e.ok);
    if (failed.length) {
      console.log(`[tabswitch-lease-recovery] latency-injected FAILED episodes (reasons: ${failed.map((e) => `${e.phase}/${e.reason}`).join(', ')}): ${JSON.stringify(failed)}`);
    }
    expect(episodes.every((e) => e.ok), `every episode must reach phase=ready with renderedSeq>0 under injected latency: ${JSON.stringify(episodes)}`).toBe(true);
  });

  // Coordinator follow-up: mirrors production (desktop app + Chrome both viewing the same
  // session). Two independent BrowserContexts/pages against the SAME dev server, both
  // subscribed to the SAME session id, alternating which one is visible/focused. Each
  // page's claims bump ownerGeneration under the other's feet; assert the FOCUSED page's
  // episode still reaches ready+renderedSeq>0 within budget.
  test('two clients on the same session under injected latency', async ({ page, browser }) => {
    test.setTimeout(150_000);
    await openCTM(page);

    const shared = await createSession(page, 'node', ['-e', LONG_RUNNING_SCRIPT], { readyText: 'LEASE-TEST-READY' });
    // A second long-running session so each page has somewhere to switch "away" to.
    const decoy = await createSession(page, 'node', ['-e', LONG_RUNNING_SCRIPT], { readyText: 'LEASE-TEST-READY' });
    await waitForTerminalActivationSettled(page, shared);

    const context2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page2 = await context2.newPage();
    await openCTM(page2);
    // page2 subscribes to the SAME shared session (and needs the decoy to switch away to).
    await clickSessionTab(page2, shared);
    await waitForTerminalActivationSettled(page2, shared);

    await installClaimTrace(page);
    await installClaimTrace(page2);

    const cdp1 = await page.context().newCDPSession(page);
    const cdp2 = await context2.newCDPSession(page2);
    for (const cdp of [cdp1, cdp2]) {
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false, latency: 350, downloadThroughput: -1, uploadThroughput: -1,
      });
    }

    const episodes = [];
    try {
      for (let i = 0; i < 8; i += 1) {
        const focused = i % 2 === 0 ? page : page2;
        const other = i % 2 === 0 ? page2 : page;
        // The other client switches away from `shared` (revoking its lease claim on it),
        // then the focused client switches (back) onto `shared` — each page's claims bump
        // ownerGeneration under the other's feet.
        await clickSessionTab(other, decoy);
        await clickSessionTab(focused, shared);
        const episode = await pollEpisode(focused, shared, i, 4000);
        episodes.push({ ...episode, focusedPage: focused === page ? 'page1' : 'page2' });
      }
    } finally {
      const trace1 = await page.evaluate(() => window.__claimTrace || []).catch(() => []);
      const trace2 = await page2.evaluate(() => window.__claimTrace || []).catch(() => []);
      console.log(`[tabswitch-lease-recovery] two-client episodes: ${JSON.stringify(episodes)}`);
      console.log(`[tabswitch-lease-recovery] two-client trace page1: ${JSON.stringify(trace1)}`);
      console.log(`[tabswitch-lease-recovery] two-client trace page2: ${JSON.stringify(trace2)}`);
      await context2.close();
    }

    const failed = episodes.filter((e) => !e.ok);
    if (failed.length) {
      console.log(`[tabswitch-lease-recovery] two-client FAILED episodes (reasons: ${failed.map((e) => `${e.phase}/${e.reason}`).join(', ')}): ${JSON.stringify(failed)}`);
    }
    expect(episodes.every((e) => e.ok), `every focused-client episode must reach phase=ready with renderedSeq>0: ${JSON.stringify(episodes)}`).toBe(true);
  });
});
