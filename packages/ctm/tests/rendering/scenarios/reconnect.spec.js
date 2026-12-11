// @ts-check
const { test, expect } = require('@playwright/test');
const path = require('path');
const fs = require('fs');
const {
  openCTM, createSession, waitForTerminalOutput,
  switchTab, getTerminalText, collectConsoleErrors,
  restartServer, getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
const { installSessionListObserver } = require('../helpers/session-list-frames');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

// Same pattern as resume-narration.spec.js's resolveServerLogFile —
// the harness sets this env var in the Playwright worker that owns the dev server.
function resolveServerLogFile() {
  return process.env.CTM_RENDER_LOG_FILE || null;
}

async function waitForTransportReady(page, timeout = 30000) {
  await page.waitForFunction(() => (
    window._ctmState?.ws?.readyState === WebSocket.OPEN
      && window._ctmState.ws._ctmHelloReceived === true
      && window._ctmState._transportState === 'READY'
  ), { timeout });
}

test.describe('Server restart and reconnection', () => {

  test('non-modal transport indication clears after server restart without navigation', async ({ page }) => {
    test.setTimeout(120000);
    await openCTM(page);

    // Create a session so we have state to recover
    await createSession(page, 'node', ['-e',
      'process.stdout.write("===BEFORE_RESTART===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===BEFORE_RESTART===');

    await waitForTransportReady(page);
    const beforeHref = page.url();
    // Arm the transient indication witness before restart can complete and clear it.
    await page.evaluate(() => {
      const overlay = document.getElementById('reconnect-overlay');
      if (!overlay) throw new Error('reconnect indication is missing before restart');
      window.__nonModalReconnectSeen = new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          const style = getComputedStyle(overlay);
          const state = window._ctmState?._transportState;
          const active = overlay.classList.contains('active');
          const message = String(document.getElementById('reconnect-msg')?.textContent || '').trim();
          if (state === 'READY' || !active || style.pointerEvents !== 'none' || !message) return;
          observer.disconnect();
          resolve({ state, active, pointerEvents: style.pointerEvents, message, href: location.href });
        });
        observer.observe(overlay, { attributes: true, childList: true, subtree: true, characterData: true });
      });
    });
    await restartServer();
    const seen = await page.evaluate(() => window.__nonModalReconnectSeen);
    expect(seen.state).not.toBe('READY');
    expect(seen.active).toBe(true);
    expect(seen.pointerEvents).toBe('none');
    expect(seen.message.length).toBeGreaterThan(0);
    expect(seen.href).toBe(beforeHref);
    await waitForTransportReady(page);
    const indication = await page.evaluate(() => {
      const overlay = document.getElementById('reconnect-overlay');
      const style = overlay ? getComputedStyle(overlay) : null;
      return {
        href: location.href,
        pointerEvents: style?.pointerEvents || 'none',
        active: overlay?.classList.contains('active') === true,
        message: String(document.getElementById('reconnect-msg')?.textContent || '').trim(),
      };
    });
    expect(indication.href).toBe(beforeHref);
    expect(indication.pointerEvents).toBe('none');
    expect(indication.active).toBe(false);
    expect(indication.message).toBe('');

    try {
      await page.screenshot({ path: test.info().outputPath('reconnect-overlay.png') });
    } catch { /* informational */ }
  });

  test('sessions recover after server restart', async ({ page }) => {
    test.setTimeout(120000);
    await openCTM(page);

    // Create two sessions
    const s1 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===PERSIST_A===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===PERSIST_A===');

    const s2 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===PERSIST_B===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===PERSIST_B===');

    // Restart server
    await restartServer();

    await waitForTransportReady(page);
    expect(await page.evaluate(() => window._ctmState._transportState)).toBe('READY');

    try {
      await page.screenshot({ path: test.info().outputPath('reconnect-sessions.png') });
    } catch { /* informational */ }
  });

  test('can create new session after reconnect', async ({ page }) => {
    test.setTimeout(120000);
    await openCTM(page);

    // Create initial session
    const s1 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===PRE_RESTART===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===PRE_RESTART===');

    // Restart
    await restartServer();

    await waitForTransportReady(page);

    // Create a brand new session — this must work post-restart
    const s2 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===POST_RESTART===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===POST_RESTART===');

    const text = await getTerminalText(page, s2);
    expect(text).toContain('===POST_RESTART===');

    try {
      await page.screenshot({ path: test.info().outputPath('reconnect-new-session.png') });
    } catch { /* informational */ }
  });

  test('tab switching works after reconnect', async ({ page }) => {
    test.setTimeout(120000);
    await openCTM(page);

    // Start with a session
    const s1 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===SWITCH_PRE===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===SWITCH_PRE===');

    // Restart server
    await restartServer();

    await waitForTransportReady(page);

    // Create two new sessions post-restart
    const sA = await createSession(page, 'node', ['-e',
      'process.stdout.write("===AFTER_A===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===AFTER_A===');

    const sB = await createSession(page, 'node', ['-e',
      'process.stdout.write("===AFTER_B===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===AFTER_B===');

    // Switch between them
    await switchTab(page, sA);
    await waitForTerminalOutput(page, '===AFTER_A===', { sessionId: sA });
    const textA = await getTerminalText(page, sA);
    expect(textA).toContain('===AFTER_A===');

    await switchTab(page, sB);
    await waitForTerminalOutput(page, '===AFTER_B===', { sessionId: sB });
    const textB = await getTerminalText(page, sB);
    expect(textB).toContain('===AFTER_B===');

    try {
      await page.screenshot({ path: test.info().outputPath('reconnect-tab-switch.png') });
    } catch { /* informational */ }
  });

  test('deep-linked active terminal self-attaches after restart without a tab click', async ({ page, context }, testInfo) => {
    test.setTimeout(120000);
    // Stamp each restore-wait step so a timeout names the hop
    // instead of just "server-ready never arrived".
    const _restartReturnedAt = { ms: 0 };
    async function timedWait(step, fn) {
      const startedAt = Date.now();
      try {
        const result = await fn();
        testInfo.annotations.push({
          type: 'timing',
          description: `${step}: ${Date.now() - _restartReturnedAt.ms} ms since restart returned (${Date.now() - startedAt} ms this wait)`,
        });
        return result;
      } catch (error) {
        testInfo.annotations.push({
          type: 'timing',
          description: `${step}: TIMED OUT after ${Date.now() - startedAt} ms (${Date.now() - _restartReturnedAt.ms} ms since restart returned)`,
        });
        throw error;
      }
    }
    await openCTM(page);

    const savedSid = await createSession(page, 'node', ['-e',
      'process.stdout.write("RESTORE_SAVED_READY\\n"); setInterval(()=>{},60000)'], { cols: 132, rows: 30 });
    await waitForTerminalOutput(page, 'RESTORE_SAVED_READY', { sessionId: savedSid });

    const targetSid = await createSession(page, 'node', ['-e',
      'process.stdout.write("RESTORE_TARGET_READY\\n"); setInterval(()=>{},60000)'], { cols: 132, rows: 30 });
    await waitForTerminalOutput(page, 'RESTORE_TARGET_READY', { sessionId: targetSid });

    await switchTab(page, savedSid);
    await page.waitForFunction((sid) => window._ctmState.activeTab === sid, savedSid);

    // A graceful restart sends SIGTERM, which server.js treats as
    // shutdown intent — quiesceProviderProcesses exits both node providers cleanly and
    // their startup tasks are retired, so the restarted server has startupTasks=0 and
    // there is nothing to restore. abrupt models an unannounced crash/replacement, which
    // is what this test's restore/self-attach path is actually exercising (see the 22
    // sibling call sites that already use `{ abrupt: true }`).
    await restartServer({ abrupt: true });
    _restartReturnedAt.ms = Date.now();

    const fresh = await context.newPage();
    try {
      // The session list is
      // read through the client's own delta reconstruction. Installed first, so this page's observer
      // cursor is seeded by the same first full list the page's own cursor starts from.
      await installSessionListObserver(fresh);
      await fresh.addInitScript(() => {
        window.__restoreAttachMessages = [];
        window.__restoreWsLog = [];
        window.__ctmSessionListObserver.onFrame((msg) => {
          window.__restoreWsLog.push({
            type: 'sessions',
            at: performance.now(),
            restoring: !!msg.restoring,
            count: Array.isArray(msg.sessions) ? msg.sessions.length : undefined,
          });
        });
        const NativeWebSocket = window.WebSocket;
        window.WebSocket = function(...args) {
          const ws = new NativeWebSocket(...args);
          const originalSend = ws.send.bind(ws);
          ws.send = function(payload) {
            try {
              const parsed = JSON.parse(String(payload));
              if (parsed && (parsed.type === 'attach' || parsed.type === 'snapshot' || parsed.type === 'view' || parsed.type === 'terminal-bootstrap')) {
                window.__restoreAttachMessages.push(parsed);
              }
            } catch {}
            return originalSend(payload);
          };
          ws.addEventListener('message', (event) => {
            try {
              const parsed = JSON.parse(String(event.data));
              if (!parsed || typeof parsed !== 'object') return;
              if (parsed.type === 'hello' || parsed.type === 'server-ready' || parsed.type === 'session-wake-ready') {
                window.__restoreWsLog.push({ type: parsed.type, at: performance.now() });
              } else if ((parsed.type === 'frame-v2' || parsed.type === 'frame') && parsed.id) {
                window.__restoreWsLog.push({ type: parsed.type, id: parsed.id, baseSeq: Number(parsed.baseSeq || 0), at: performance.now() });
              }
            } catch {}
          });
          return ws;
        };
        window.WebSocket.prototype = NativeWebSocket.prototype;
        // Without this, static gates like `WebSocket.OPEN`
        // (index.html:4439) resolve to undefined on the wrapper, so every send
        // gate fails and the terminal handshake never starts.
        Object.setPrototypeOf(window.WebSocket, NativeWebSocket);
      });

      await fresh.goto(`${getBaseURL()}/index.html#session=${targetSid}`, { waitUntil: 'domcontentloaded' });
      await timedWait('ws-open', () => fresh.waitForFunction(() => {
        return window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1;
      }));
      try {
        await timedWait('_serverReady', () => fresh.waitForFunction(
          () => window._ctmState && window._ctmState._serverReady === true));
      } catch (error) {
        const wsLog = await fresh.evaluate(() => window.__restoreWsLog || []).catch(() => []);
        const sessionsSize = await fresh.evaluate(() => window._ctmState?.sessions?.size ?? null).catch(() => null);
        let logTail = '(harness log unavailable)';
        const logFile = resolveServerLogFile();
        if (logFile) {
          try {
            const lines = fs.readFileSync(logFile, 'utf8').split('\n');
            logTail = lines
              .filter((l) => /\[restore\]|\[db-owner|Restoring|restored|server-ready/.test(l))
              .slice(-60)
              .join('\n');
          } catch (e) {
            logTail = `(failed to read ${logFile}: ${e.message})`;
          }
        }
        error.message = `${error.message}\n\n__restoreWsLog=${JSON.stringify(wsLog)}\nsessions.size=${sessionsSize}\n\nharness log tail (filtered):\n${logTail}`;
        throw error;
      }
      await timedWait('activeTab', () => fresh.waitForFunction((sid) => window._ctmState.activeTab === sid, targetSid));
      await timedWait('term-attached', () => fresh.waitForFunction((sid) => {
        const s = window._ctmState.sessions.get(sid);
        return !!(s && s.term && document.querySelector(`[id="term-${sid}"] .xterm-screen`));
      }, targetSid));

      await waitForTerminalOutput(fresh, 'RESTORE_TARGET_READY', { sessionId: targetSid });
      const restoreState = await fresh.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        const render = window._ctmGetTerminalRenderState?.(sid) || {};
        return {
          activeTab: window._ctmState.activeTab,
          hasTerm: !!(s && s.term),
          needsAttach: !!(s && s.needsAttach),
          restorePlaceholder: !!(s && s._restorePlaceholderActive),
          renderFullyReady: !!render.fullyRendered || Number(render.renderedChars || 0) > 0,
          // The self-attach under test is the `view` declaration plus the
          // keyframe push (terminal-delivery-contract-simplification
          // "Gaining view ⇒ the worker emits a keyframe to that socket immediately and
          // unconditionally") — not a client-initiated bootstrap. `_requestTerminalBootstrap`
          // only fires when the surface is still cold/unreusable after that pushed keyframe,
          // which is why a client `terminal-bootstrap` frame need not appear here. The
          // `terminal-bootstrap` capture above stays as evidence but nothing asserts on it.
          keyframes: (window.__restoreWsLog || [])
            .filter((m) => (m.type === 'frame-v2' || m.type === 'frame') && m.id === sid && m.baseSeq === 0).length,
          // The `view` declaration (full set) replaces the deleted per-id subscribe.
          views: (window.__restoreAttachMessages || [])
            .filter((msg) => msg && msg.type === 'view' && Array.isArray(msg.ids) && msg.ids.includes(sid)).length,
        };
      }, targetSid);

      expect(restoreState.activeTab).toBe(targetSid);
      expect(restoreState.hasTerm).toBe(true);
      expect(restoreState.needsAttach).toBe(false);
      expect(restoreState.restorePlaceholder).toBe(false);
      expect(restoreState.renderFullyReady, JSON.stringify(restoreState)).toBe(true);
      expect(restoreState.keyframes, JSON.stringify(restoreState)).toBeGreaterThan(0);
      expect(restoreState.views, JSON.stringify(restoreState)).toBeGreaterThan(0);
    } finally {
      await fresh.close();
    }
  });

  test('queue panel works after reconnect', async ({ page }) => {
    test.setTimeout(120000);
    await openCTM(page);

    const s1 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===QUEUE_RC===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===QUEUE_RC===');

    // Restart
    await restartServer();

    // Wait for recovery: the post-restart transport reaching READY is the state the old
    // 5 s sleep plus its redundant re-check (with an openCTM recovery fallback) stood in
    // for. The client reconnects on its own after a graceful restart -- the same wait the
    // other cases in this file use, with no deadline shorter than the hang guard.
    await waitForTransportReady(page);

    // Create session post-restart
    const s2 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===QUEUE_POST===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===QUEUE_POST===');

    // Toggle queue — should not throw. `toggleQueuePanel` flips `#queue-panel`'s inline
    // `style.display` synchronously (public/index.html:37179), so assert that state directly
    // instead of sleeping for it; the locator matcher is the wait (no explicit deadline).
    await page.evaluate(() => toggleQueuePanel());
    await expect(page.locator('#queue-panel')).toHaveCSS('display', 'flex');

    const queueVisible = await page.evaluate(() => {
      return document.getElementById('queue-panel').style.display === 'flex';
    });
    expect(queueVisible).toBe(true);

    // Close queue
    await page.evaluate(() => toggleQueuePanel());
    await expect(page.locator('#queue-panel')).toBeHidden();

    // Terminal content should still be there
    const text = await getTerminalText(page, s2);
    expect(text).toContain('===QUEUE_POST===');

    try {
      await page.screenshot({ path: test.info().outputPath('reconnect-queue.png') });
    } catch { /* informational */ }
  });
});

// ── The desktop's protected socket classifies its OWN auth close codes ───────────────────────
// `DesktopOwnerAccess.openWebSocket` is the ONE socket creation owner, so the 4001/4004 close is
// classified there (an added `close` listener, never the caller's onclose). The root/mobile
// coordinator still owns retry: this case proves the recovery, not a new ladder.
test.describe('protected socket auth close', () => {
  test('a mocked 4004 close with a valid device identity re-reads identity once and never logs out', async ({ page }) => {
    test.setTimeout(120000);
    const localBase = getBaseURL();
    const posts = [];
    let identityReads = 0;
    page.on('request', (request) => {
      if (request.method() !== 'POST') return;
      try { posts.push(new URL(request.url()).pathname); } catch { /* ignore malformed */ }
    });
    // ONE identity object; `/api/auth/identity` is the JOINED read the private scope requires
    // (principal + manifest in one body, manifest.instanceId === manifest.identity.instanceId —
    // public/js/private-state-scope.js runPreparation) and `/api/auth/me` is the RAW verification read.
    const instanceId = 'ctm_render_fixture';
    const identity = {
      authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'render-device-wp2',
      tokenLabel: 'Render device', scopes: ['read', 'respond'],
    };
    const manifest = { ok: true, instanceId, identity: { instanceId } };
    const body = (payload) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
    // Least specific first: Playwright consults handlers in reverse registration order.
    await page.route('**/api/**', (route) => route.fulfill(body({})));
    await page.route('**/api/auth/me', (route) => { identityReads += 1; return route.fulfill(body({ auth: identity })); });
    await page.route('**/api/auth/identity', (route) => route.fulfill(body({ auth: identity, manifest })));
    await page.route('**/api/instance/manifest', (route) => route.fulfill(body(manifest)));
    await page.route('**/api/auth/ws-ticket', (route) => route.fulfill(body({ ok: true, ticket: 'wp2-render-ticket' })));
    const sockets = [];
    await page.routeWebSocket(/^wss?:\/\//, (socket) => { sockets.push(socket); });

    await page.goto(`${localBase}/index.html`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => sockets.length).toBeGreaterThan(0);
    const readsBeforeClose = identityReads;

    // The server's auth close: 4004 with human text in the reason.
    for (const socket of sockets) await socket.close({ code: 4004, reason: 'Device token revoked' });

    // Causal barrier: the EXISTING coordinator owns the retry, so its replacement socket is up before
    // any verdict assertion (the boot's own normal reads are excluded by the baseline above).
    await expect.poll(() => sockets.length).toBeGreaterThan(1);
    // Exactly ONE fresh raw identity read resolves the close under this fixture.
    expect(identityReads).toBe(readsBeforeClose + 1);
    // A valid identity is never turned into an automatic logout or a re-pair.
    expect(posts.filter((pathname) => pathname === '/api/auth/logout-local')).toEqual([]);
    expect(posts.filter((pathname) => pathname === '/api/auth/pairing-requests')).toEqual([]);
    expect(new URL(page.url()).pathname).toBe('/index.html');
  });
});
