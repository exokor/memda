'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

const { fullListFrameText } = require('../helpers/session-row-rewrite');
const { createSessionListObserver, loadSessionListDeltaApi } = require('../helpers/session-list-frames');
const chromeWorlds = new WeakMap();

installRenderIsolation(test);

test.describe('stream chrome governance', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    if (testInfo.title.startsWith('coalesces ordering')) {
      const world = { id: require('node:crypto').randomUUID(), enabled: true };
      chromeWorlds.set(page, world);
      await page.routeWebSocket((url) => url.pathname === '/', (socket) => {
        const server = socket.connectToServer();
        const observer = createSessionListObserver(loadSessionListDeltaApi());
        socket.onMessage((message) => server.send(message));
        server.onMessage((message) => {
          const text = fullListFrameText(message, observer);
          if (!world.enabled || typeof text !== 'string' || text.charCodeAt(0) !== 123) {
            socket.send(text);
            return;
          }
          let frame;
          try {
            frame = JSON.parse(text);
          } catch {
            socket.send(text);
            return;
          }
          const active = frame && frame.type === 'sessions' && Array.isArray(frame.sessions)
            && frame.sessions.find((row) => row.id === world.id);
          if (active) {
            for (let index = 0; index < 24; index += 1) {
              frame.sessions.push({ ...active, id: `wp3-synthetic-${index}`,
                label: `Synthetic ${String(index + 1).padStart(2, '0')}`,
                title: `Synthetic ${String(index + 1).padStart(2, '0')}` });
            }
            socket.send(JSON.stringify(frame));
          } else socket.send(text);
        });
      });
    }
    await openCTM(page);
  });

  test('coalesces ordering and preserves tab nodes during a 25-session stream', async ({ page }) => {
    test.setTimeout(50000);
    const world = chromeWorlds.get(page);
    const activeId = await createSession(page, 'node', ['-e', 'process.stdin.resume()'], { id: world.id });
    await page.waitForFunction(() => Array.from({ length: 24 }, (_, index) => `wp3-synthetic-${index}`)
      .every((id) => window._ctmState.sessions.has(id)));

    await page.evaluate((sessionId) => {
      const active = window._ctmState.sessions.get(sessionId);
      if (!active) throw new Error('active session missing');
      // Real inventory hydration owns each background session object; no terminal is shared.
      const addedIds = Array.from({ length: 24 }, (_, index) => `wp3-synthetic-${index}`);
      if (addedIds.some((id) => window._ctmState.sessions.get(id).term === active.term)) throw new Error('fixture shares active terminal');
      currentActiveSort = 'by_activity';
      renderSessionList(true);
      renderTabs(true);

      const initialTabs = new Map(
        Array.from(document.querySelectorAll('#tabbar .tab[data-session-id]'))
          .map(node => [node.dataset.sessionId, node]),
      );
      const probe = {
        activeId: sessionId,
        addedIds,
        orderingRenders: [],
        immediateStatusRefreshes: 0,
        removedTabs: 0,
        initialTabs,
      };
      const originalRefreshSessionStatusTags = refreshSessionStatusTags;
      const originalOrderingProbe = window._ctmOnOutputOrderingRender;
      window._ctmOnOutputOrderingRender = () => probe.orderingRenders.push(performance.now());
      refreshSessionStatusTags = function(options) {
        if (options?.sessionId === sessionId) probe.immediateStatusRefreshes += 1;
        return originalRefreshSessionStatusTags.apply(this, arguments);
      };
      // The 24 tabs above are client-only fixtures the server has never listed, and onSessionsList
      // (index.html:24340-24362) disposes every session missing from the frame's row set -- so one
      // server frame landing inside this ~2 s window deletes all 24 fixtures and rebuilds their tab
      // nodes. That frame is routine, not exotic: a `sessions-delta` is re-shaped into a FULL row set
      // before it reaches this handler (public/js/core/session-list-delta-client.js:348).
      // Measured on main: one frame arrived mid-run and removed exactly the 24
      // `wp3-synthetic-*` tabs -- churn this test (the output-driven coalescer) is not about. Declare
      // the fixtures on the row set the way a real session appears, so the reconcile keeps them; the
      // frames themselves (and the terminal they create) still run normally.
      const originalOnSessionsList = window.onSessionsList;
      window.onSessionsList = function(msg, options) {
        if (msg && Array.isArray(msg.sessions)) {
          const listed = new Set(msg.sessions.map(row => row && row.id));
          for (const id of addedIds) {
            if (listed.has(id)) continue;
            const fixture = window._ctmState.sessions.get(id);
            if (fixture) msg.sessions.push({ ...fixture.meta, id });
          }
        }
        return originalOnSessionsList.call(this, msg, options);
      };
      const observer = new MutationObserver(records => {
        for (const record of records) {
          for (const removed of record.removedNodes) {
            if (removed.nodeType !== Node.ELEMENT_NODE) continue;
            if (removed.matches?.('.tab') || removed.querySelector?.('.tab')) {
              probe.removedTabs += 1;
            }
          }
        }
      });
      observer.observe(document.getElementById('tabbar'), { childList: true, subtree: true });
      probe.restore = () => {
        observer.disconnect();
        window.onSessionsList = originalOnSessionsList;
        window._ctmOnOutputOrderingRender = originalOrderingProbe;
        refreshSessionStatusTags = originalRefreshSessionStatusTags;
        for (const id of addedIds) window._ctmState.sessions.delete(id);
        window._ctmState.tabOrder = window._ctmState.tabOrder.filter(id => !addedIds.includes(id));
        renderSessionList(true);
        renderTabs(true);
      };
      window.__wp3ChromeProbe = probe;
    }, activeId);
    const terminalInput = page.locator(`[id="term-${activeId}"] .xterm-helper-textarea`);
    await terminalInput.focus();
    await terminalInput.evaluate((node) => {
      node.value = 'focus-probe';
      node.setSelectionRange(5, 5);
      window.__wp3ChromeProbe.focusedNode = node;
      window.__wp3ChromeProbe.initialSelection = {
        start: node.selectionStart,
        end: node.selectionEnd,
      };
    });
    await expect(terminalInput).toBeFocused();

    try {
      await page.evaluate(async (sessionId) => {
        const session = window._ctmState.sessions.get(sessionId);
        // Offered load: a fixed 100 output events, one per animation frame (the page's own
        // paint clock, not a fixed cadence). The verdict reads the coalescer's render
        // timestamps below, so the load must not also be the thing it measures.
        let noteCount = 0;
        for (let index = 0; index < 100; index += 1) {
          session._lastOutputAt = Date.now();
          session._lastAgentOutputAt = Date.now();
          window._ctmScheduleOutputDrivenSessionListRender(sessionId);
          renderTabs(true);
          noteCount += 1;
          await new Promise(resolve => requestAnimationFrame(resolve));
        }
        window.__wp3ChromeProbe.noteCount = noteCount;
        window.__wp3ChromeProbe.quietAt = performance.now();
      }, activeId);
      // The trailing coalesced flush after the load goes quiet is the state the removed fixed
      // delay stood in for; wait for it (no explicit deadline).
      await page.waitForFunction(() => {
        const probe = window.__wp3ChromeProbe;
        return !!probe && Number.isFinite(probe.quietAt)
          && probe.orderingRenders.some((at) => at >= probe.quietAt);
      });

      const result = await page.evaluate(() => {
        const probe = window.__wp3ChromeProbe;
        const replacements = Array.from(probe.initialTabs.entries()).filter(([id, node]) => {
          return document.querySelector(`#tabbar .tab[data-session-id="${CSS.escape(id)}"]`) !== node;
        }).length;
        const trailing = probe.orderingRenders.find(at => at >= probe.quietAt);
        return {
          orderingRenders: probe.orderingRenders,
          noteCount: probe.noteCount,
          immediateStatusRefreshes: probe.immediateStatusRefreshes,
          removedTabs: probe.removedTabs,
          replacements,
          trailingDelayMs: trailing == null ? null : trailing - probe.quietAt,
          focusPreserved: document.activeElement === probe.focusedNode,
          terminalNodePreserved: document.querySelector(
            `[id="term-${CSS.escape(probe.activeId)}"] .xterm-helper-textarea`,
          ) === probe.focusedNode,
          selectionStart: probe.focusedNode.selectionStart,
          selectionEnd: probe.focusedNode.selectionEnd,
          initialSelection: probe.initialSelection,
        };
      });

      expect(result.orderingRenders.length).toBeLessThanOrEqual(25);
      for (let index = 1; index < result.orderingRenders.length; index += 1) {
        expect(result.orderingRenders[index] - result.orderingRenders[index - 1]).toBeGreaterThanOrEqual(490);
      }
      expect(result.immediateStatusRefreshes).toBe(result.noteCount);
      expect(result.removedTabs).toBe(0);
      expect(result.replacements).toBe(0);
      expect(result.trailingDelayMs).not.toBeNull();
      expect(result.focusPreserved).toBe(true);
      expect(result.terminalNodePreserved).toBe(true);
      expect(result.selectionStart).toBe(result.initialSelection.start);
      expect(result.selectionEnd).toBe(result.initialSelection.end);
    } finally {
      world.enabled = false;
      await page.evaluate(() => window.__wp3ChromeProbe?.restore?.()).catch(() => {});
    }
  });

  test('hidden sweeps skip idle chrome but preserve writer obligations and wake recovery', async ({ page }) => {
    const activeId = await createSession(page, 'sh', ['-lc', 'printf "$ "; sleep 20']);

    const result = await page.evaluate(async (sessionId) => {
      const session = window._ctmState.sessions.get(sessionId);
      const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
      const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
      let hidden = true;
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => hidden,
      });
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => hidden ? 'hidden' : 'visible',
      });

      const originalRefresh = refreshSessionStatusTags;
      const originalClear = _clearStaleTerminalScrollLock;
      const originalSweep = _runWriterHealthSweep;
      const originalSweepAlias = window._ctmRunWriterHealthSweep;
      let statusRefreshes = 0;
      let writerChecks = 0;
      // Count only the checks a writer-health sweep makes. _clearStaleTerminalScrollLock is also
      // called by paint-settle, the writer flush and ensure-bottom, and the 2 s
      // setInterval(_runWriterHealthSweep) holds the ORIGINAL function, so either could land in the
      // wake tick below (nightly Linux: wakeWriterChecks 2 and 3 land after it). The wake
      // handler and the window alias resolve the sweep at call time, so they reach this wrapper.
      let sweepDepth = 0;
      const countedSweep = function(...args) {
        sweepDepth += 1;
        try { return originalSweep.apply(this, args); } finally { sweepDepth -= 1; }
      };
      _runWriterHealthSweep = countedSweep;
      window._ctmRunWriterHealthSweep = countedSweep;
      refreshSessionStatusTags = function() {
        statusRefreshes += 1;
        return false;
      };
      _clearStaleTerminalScrollLock = function() {
        if (sweepDepth > 0) writerChecks += 1;
        return false;
      };

      const savedWriter = {
        queue: session.writer.queue,
        scheduled: session.writer.scheduled,
        chunking: session.writer._chunking,
        userScrollLocked: session.writer._userScrollLocked,
        followMode: session.writer.followMode,
      };
      session.writer.queue = '';
      session.writer.scheduled = false;
      session.writer._chunking = false;
      session.writer._userScrollLocked = false;
      session.writer.followMode = true;
      session._activationHealPending = 0;
      session._reconcileDivergedSince = 0;
      session._claudeViewportGarbleSince = 0;

      const hiddenStatusRan = window._ctmRunSessionStatusTagSweep();
      const hiddenWriterRan = window._ctmRunWriterHealthSweep();
      const idleWriterChecks = writerChecks;

      session.writer.queue = 'queued-output';
      session.writer.scheduled = true;
      const obligatedWriterRan = window._ctmRunWriterHealthSweep();
      const obligatedWriterChecks = writerChecks;

      session.writer.queue = '';
      session.writer.scheduled = false;
      hidden = false;
      writerChecks = 0;
      const beforeRecovery = Number(session._writerHealthVisibilityRecoveryAt || 0);
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise(resolve => setTimeout(resolve, 0));
      const afterRecovery = Number(session._writerHealthVisibilityRecoveryAt || 0);
      const wakeWriterChecks = writerChecks;

      refreshSessionStatusTags = originalRefresh;
      _clearStaleTerminalScrollLock = originalClear;
      _runWriterHealthSweep = originalSweep;
      window._ctmRunWriterHealthSweep = originalSweepAlias;
      session.writer.queue = savedWriter.queue;
      session.writer.scheduled = savedWriter.scheduled;
      session.writer._chunking = savedWriter.chunking;
      session.writer._userScrollLocked = savedWriter.userScrollLocked;
      session.writer.followMode = savedWriter.followMode;
      if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor);
      else delete document.hidden;
      if (visibilityDescriptor) Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
      else delete document.visibilityState;

      return {
        hiddenStatusRan,
        hiddenWriterRan,
        idleWriterChecks,
        statusRefreshes,
        obligatedWriterRan,
        obligatedWriterChecks,
        wakeWriterChecks,
        beforeRecovery,
        afterRecovery,
      };
    }, activeId);

    expect(result.hiddenStatusRan).toBe(false);
    expect(result.hiddenWriterRan).toBe(false);
    expect(result.idleWriterChecks).toBe(0);
    expect(result.statusRefreshes).toBe(0);
    expect(result.obligatedWriterRan).toBe(true);
    expect(result.obligatedWriterChecks).toBe(1);
    expect(result.wakeWriterChecks).toBe(1);
    expect(result.afterRecovery).toBeGreaterThan(result.beforeRecovery);
  });
});
