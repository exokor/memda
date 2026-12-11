// @ts-nocheck
'use strict';

const { test, expect } = require('@playwright/test');
const {
  getBaseURL,
  openCTM,
  createSession,
  switchTab,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Active session hash routing', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('initial #session hash wins over saved/first active session during restore', async ({ page, context }) => {
    test.setTimeout(90000);

    const savedSid = await createSession(page, 'node', ['-e',
      'process.stdout.write("SAVED_ACTIVE_READY\\n"); setInterval(()=>{}, 60000)']);
    const targetSid = await createSession(page, 'node', ['-e',
      'process.stdout.write("HASH_TARGET_READY\\n"); setInterval(()=>{}, 60000)']);

    await switchTab(page, savedSid);
    await page.waitForFunction((sid) => window._ctmState.activeTab === sid, savedSid);
    // This used to be a 500 ms sleep standing for "the active_session pref reached the server
    // (savePref → PUT /api/settings, public/index.html:31502) before the deep-linked page boots
    // and has to prefer the hash over it". The pref value itself is that state and is readable
    // (GET /api/settings?key=ui_active_session → {key, value}, api-prompts.js:4927), so poll it
    // instead of guessing at a round trip. Poll default = expect.timeout 60000.
    await expect.poll(
      async () => {
        const token = await page.evaluate(() => window._ctmState?.token || '');
        const response = await page.request.get(
          `${getBaseURL()}/api/settings?key=ui_active_session&token=${encodeURIComponent(token)}`
        );
        if (!response.ok()) return `http ${response.status()}`;
        const body = await response.json();
        return body?.value ?? null;
      },
      { message: 'active session pref is persisted before the deep-linked page opens' }
    ).toBe(savedSid);

    const fresh = await context.newPage();
    try {
      await fresh.addInitScript(() => {
        window.__activeHashSent = [];
        window.__activeHashReceived = [];
        const NativeWebSocket = window.WebSocket;
        window.WebSocket = function(...args) {
          const ws = new NativeWebSocket(...args);
          const originalSend = ws.send.bind(ws);
          ws.send = function(payload) {
            try { window.__activeHashSent.push(JSON.parse(String(payload))); } catch {}
            return originalSend(payload);
          };
          ws.addEventListener('message', (event) => {
            try {
              const message = JSON.parse(String(event.data));
              window.__activeHashReceived.push({
                type: message.type || '',
                terminalProtocol: Number(message.terminalProtocol || message.appVersion?.terminalProtocol || 0),
                assetEpoch: String(message.appVersion?.assetEpoch || ''),
                sessionIds: Array.isArray(message.sessions)
                  ? message.sessions.map(session => session && session.id).filter(Boolean)
                  : [],
              });
            } catch {}
          });
          return ws;
        };
        window.WebSocket.prototype = NativeWebSocket.prototype;
        Object.setPrototypeOf(window.WebSocket, NativeWebSocket);
      });
      await fresh.goto(`${getBaseURL()}/index.html#session=${targetSid}`);
      await fresh.waitForFunction(() => {
        return window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1;
      });
      try {
        await fresh.waitForFunction((sid) => {
          return window._ctmState && window._ctmState.sessions && window._ctmState.sessions.has(sid);
        }, targetSid);
      } catch (error) {
        const diagnostic = await fresh.evaluate(() => ({
          activeTab: window._ctmState?.activeTab || null,
          hash: location.hash,
          pendingHashSession: window._ctmState?.pendingHashSession || null,
          pendingHashType: window._ctmState?.pendingHashType || null,
          serverReady: window._ctmState?._serverReady === true,
          serverReadyOrchestrated: window._ctmState?._serverReadyOrchestrated === true,
          appRuntime: window._ctmState?.appRuntime || null,
          sessionIds: Array.from(window._ctmState?.sessions?.keys?.() || []),
          sent: (window.__activeHashSent || []).slice(-20),
          received: (window.__activeHashReceived || []).slice(-50),
        }));
        throw new Error(`hash restore session list timeout: ${JSON.stringify(diagnostic)}`, { cause: error });
      }

      await expect.poll(
        () => fresh.evaluate(() => window._ctmState.activeTab),
        { message: 'deep-linked active session remains selected' }
      ).toBe(targetSid);
      await expect.poll(
        () => fresh.evaluate(() => location.hash),
        { message: 'URL hash is not rewritten to the saved session' }
      ).toBe(`#session=${targetSid}`);
      // A hash can open a second viewer, which receives the selected terminal through the
      // read-only/state-sync path rather than issuing a bootstrap or geometry claim. The
      // deep-link contract is the selected, rendered target surface; bootstrap/claim routing
      // belongs to the transport and geometry suites.
      await expect.poll(
        () => fresh.evaluate((sid) => {
          const session = window._ctmState.sessions.get(sid);
          const buffer = session?.term?.buffer?.active;
          const text = Array.from({ length: Number(buffer?.length || 0) }, (_unused, row) => (
            buffer?.getLine(row)?.translateToString(true) || ''
          )).join('\n');
          return {
            active: window._ctmState.activeTab === sid,
            hasTerminal: !!session?.term,
            cols: Number(session?.term?.cols || 0),
            rows: Number(session?.term?.rows || 0),
            positiveGrid: Number(session?.term?.cols || 0) > 0 && Number(session?.term?.rows || 0) > 0,
            renderedTarget: text.includes('HASH_TARGET_READY'),
            sentTypes: (window.__activeHashSent || []).filter((m) => m?.id === sid).map((m) => m.type),
          };
        }, targetSid),
        { message: 'initial active hash restore renders the selected terminal' }
      ).toMatchObject({ active: true, hasTerminal: true, positiveGrid: true, renderedTarget: true });
      const unfittedGeometryClaims = await fresh.evaluate((sid) => {
        return (window.__activeHashSent || [])
          .filter((m) => m && m.id === sid && m.type === 'terminal-geometry-claim-v2'
            && (!Number(m.measurement?.cols || 0) || !Number(m.measurement?.rows || 0)))
          .map((m) => ({
            type: m.type,
            cols: Number(m.measurement?.cols || 0),
            rows: Number(m.measurement?.rows || 0),
          }));
      }, targetSid);
      expect(unfittedGeometryClaims).toEqual([]);
    } finally {
      await fresh.close();
    }
  });

  test('review routes use the canonical CTM owner id', async ({ page }) => {
    const result = await page.evaluate(() => {
      const ctmId = 'ctm-review-owner';
      const agentId = 'agent-review-child';
      allRecentSessions = [{
        sessionId: agentId,
        provisionalId: ctmId,
        agentSessionId: agentId,
        agentSessionIds: [agentId],
        project: '/tmp/review-project',
        projectEntry: 'tmp-review-project',
        cwd: '/tmp/review-project',
        firstMessage: 'first provider prompt',
        title: 'provider prompt title',
        aiTitle: 'Owner title',
        userRenamed: true,
        userMsgCount: 2,
        modifiedAt: new Date().toISOString(),
      }];

      const calls = [];
      reviewSession = (sessionId, projectEntry, title, sessionData, opts) => {
        calls.push({ sessionId, projectEntry, title, dataSessionId: sessionData && sessionData.sessionId, background: !!(opts && opts.background) });
        state.reviewingSessionId = sessionId;
        history.replaceState(null, '', location.pathname + location.search + '#review=' + sessionId);
      };

      openSessionReview(agentId);
      const clickCall = calls[calls.length - 1];
      const clickHash = location.hash;

      state._hashRouteInitialized = false;
      state._savedActiveSession = ctmId;
      history.replaceState(null, '', location.pathname + location.search + '#review=' + ctmId);
      handleHashRoute();
      const hashCall = calls[calls.length - 1];
      const savedReviewingSession = state._savedReviewingSession || '';

      const activated = [];
      activateTab = (id) => {
        activated.push(id);
        state.activeTab = id;
        history.replaceState(null, '', location.pathname + location.search + '#session=' + id);
      };
      state.sessions.set('saved-active-review-test', {
        container: document.createElement('div'),
        meta: {},
        writer: {},
      });
      state.pendingHashSession = null;
      state.pendingHashType = null;
      state._savedActiveSession = 'saved-active-review-test';
      state._hashRouteInitialized = true;
      history.replaceState(null, '', location.pathname + location.search + '#review=' + ctmId);
      captureInitialSessionHashIntent();
      onServerReady();
      const pendingReviewHash = location.hash;

      state.pendingHashSession = null;
      state.pendingHashType = null;
      state.reviewingSessionId = ctmId;
      if (!state.tabOrder.includes('review')) state.tabOrder.push('review');
      state.activeTab = 'review';
      history.replaceState(null, '', location.pathname + location.search + '#review=' + ctmId);
      onServerReady();
      const loadedReviewHash = location.hash;

      return { clickCall, clickHash, hashCall, savedReviewingSession, pendingReviewHash, loadedReviewHash, activated };
    });

    expect(result.clickCall).toMatchObject({
      sessionId: 'ctm-review-owner',
      dataSessionId: 'agent-review-child',
      title: 'Owner title',
    });
    expect(result.clickHash).toBe('#review=ctm-review-owner');
    expect(result.hashCall).toMatchObject({
      sessionId: 'ctm-review-owner',
      dataSessionId: 'agent-review-child',
      title: 'Owner title',
    });
    expect(result.savedReviewingSession).toBe('');
    expect(result.pendingReviewHash).toBe('#review=ctm-review-owner');
    expect(result.loadedReviewHash).toBe('#review=ctm-review-owner');
    expect(result.activated).not.toContain('saved-active-review-test');
  });

  test('review hash starts transcript load before recent-session metadata resolves', async ({ page }) => {
    const result = await page.evaluate(() => {
      const reviewId = '5e55cb72-5e55-4ae8-82ef-5e71f57e9b82';
      allRecentSessions = [];
      state.pendingHashSession = null;
      state.pendingHashType = null;
      state.reviewingSessionId = null;
      state.tabOrder = state.tabOrder.filter(id => id !== 'review');
      const calls = [];
      reviewSession = (sessionId, projectEntry, title, sessionData, opts) => {
        calls.push({
          sessionId,
          projectEntry,
          title,
          hasMetadata: !!sessionData,
          deferredMetadata: !!(opts && opts.deferredMetadata),
        });
        state.reviewingSessionId = sessionId;
      };

      history.replaceState(null, '', location.pathname + location.search + '#review=' + reviewId);
      handleHashRoute();

      return {
        calls,
        pendingHashSession: state.pendingHashSession,
        pendingHashType: state.pendingHashType,
        reviewingSessionId: state.reviewingSessionId,
      };
    });

    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toMatchObject({
      sessionId: '5e55cb72-5e55-4ae8-82ef-5e71f57e9b82',
      projectEntry: '',
      title: '5e55cb72',
      hasMetadata: false,
      deferredMetadata: true,
    });
    expect(result.pendingHashSession).toBe('5e55cb72-5e55-4ae8-82ef-5e71f57e9b82');
    expect(result.pendingHashType).toBe('review');
    expect(result.reviewingSessionId).toBe('5e55cb72-5e55-4ae8-82ef-5e71f57e9b82');
  });
});
