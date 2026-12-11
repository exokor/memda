'use strict';

// conv-view-sticky: with the Term/Conv toggle on Conv, switching
// sessions (sidebar click, tab click, hash change, reload) must KEEP showing the conversation
// pane. The toggle, the `view=conv` URL and the rendered pane must always agree.
//
// Registered in the `smoke` project of tests/rendering/playwright.config.js (a gated project)
// so it never rises bin/render-ungated-lint.js's baseline.

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// The session ids whose Conv surface this page should offer. sessionStorage survives the reload
// the report is about, so the init script below can keep answering "conv is available" for them
// after the document is recreated (a plain window property would be wiped by the reload).
const CONV_IDS_KEY = '__ctmConvStickyIds';

// Installed BEFORE the first navigation: wraps the app's own capability lookup so the sessions
// this test names expose cli+conv. A property setter captures the app's real implementation when
// index.html assigns it, so nothing about the app's own capability math is lost.
async function persistConvCapabilities(page) {
  await page.addInitScript((key) => {
    const convCaps = {
      agentType: 'claude',
      structuredTranscript: true,
      surfaces: { cli: { available: true }, conv: { available: true } },
    };
    let inner = null;
    Object.defineProperty(window, '_ctmAgentCapsForSession', {
      configurable: true,
      get() {
        return (sessionId) => {
          const base = (inner && inner(sessionId)) || {};
          let ids = [];
          try { ids = JSON.parse(sessionStorage.getItem(key) || '[]'); } catch { /* expected: no stored ids yet on the first pass */ }
          if (!Array.isArray(ids) || !ids.includes(sessionId)) return base;
          return { ...base, ...convCaps, surfaces: convCaps.surfaces };
        };
      },
      set(fn) { inner = fn; },
    });
  }, CONV_IDS_KEY);
}

// Mark the sessions conv-capable for both this pass and every later navigation, then have the app
// mount the Term/Conv toggle in the toolbar it already built.
async function markConvSessions(page, sessionIds) {
  await page.evaluate(({ key, ids }) => {
    sessionStorage.setItem(key, JSON.stringify(ids));
    for (const sid of ids) {
      const session = window._ctmState.sessions.get(sid);
      if (session) {
        session.surfacePreference = 'cli';
        session.surface_preference = 'cli';
        session.meta = {
          ...(session.meta || {}),
          agentType: 'claude',
          cmd: '/usr/local/bin/claude',
          surfacePreference: 'cli',
          surface_preference: 'cli',
        };
      }
      if (typeof syncSessionViewToggle === 'function') syncSessionViewToggle(sid);
    }
  }, { key: CONV_IDS_KEY, ids: sessionIds });
}

// Resolve the click that activates a session from the sidebar list.
async function clickSidebarRow(page, sessionId) {
  const row = page.locator(`#session-list .session-item[data-session-id="${sessionId}"]`).first();
  await row.click();
  await page.waitForFunction((sid) => window._ctmState?.activeTab === sid, sessionId);
}

// Resolve the tab-strip click.
async function clickTab(page, sessionId) {
  const tab = page.locator(`#tabbar .tab[data-session-id="${sessionId}"]`).first();
  await tab.click();
  await page.waitForFunction((sid) => window._ctmState?.activeTab === sid, sessionId);
}

// The selected toggle view for a session. The merged-row layout keeps a second copy of the toggle
// in #tabbar-session-controls, so read the first one rather than trip strict mode.
function selectedToggle(page, sessionId) {
  return page.locator(`.stream-view-btn[data-session-id="${sessionId}"][aria-selected="true"]`)
    .first()
    .getAttribute('data-view');
}

// What the ACTIVE pane actually renders: the conversation surface shown and the xterm hidden. This
// is the assertion the toggle-only tests never made and the one this case is about.
const PANE_TIMEOUT = 20000;
function paneVerdict(page, sessionId) {
  return page.evaluate((sid) => {
    const containers = document.querySelectorAll(`.term-container[data-session-id="${CSS.escape(sid)}"]`);
    const container = containers[containers.length - 1];
    if (!container) return 'no-container';
    const conv = container.querySelector('.conversation-view');
    const xterm = container.querySelector('.xterm');
    if (!xterm) return (conv && getComputedStyle(conv).display !== 'none') ? 'conv' : 'no-xterm';
    if (getComputedStyle(xterm).display !== 'none') return 'terminal';
    return (conv && getComputedStyle(conv).display !== 'none') ? 'conv' : 'blank';
  }, sessionId);
}

const hashView = (page) => page.evaluate(() => (location.hash.match(/&view=([^&]+)/) || [, ''])[1]);
const hashSession = (page) => page.evaluate(() => (location.hash.match(/[#&]session=([^&]+)/) || [, ''])[1]);

// A surface is "settled" once its xterm exists and its Term/Conv toggle is mounted -- a causal
// barrier (never a fixed delay), so the screenshot below captures a rendered pane either way.
function waitForSurfaceReady(page, sessionId) {
  return page.waitForFunction((sid) => {
    const containers = document.querySelectorAll(`.term-container[data-session-id="${CSS.escape(sid)}"]`);
    const container = containers[containers.length - 1];
    return !!container && !!container.querySelector('.xterm')
      && !!document.querySelector(`.stream-view-btn[data-session-id="${CSS.escape(sid)}"]`);
  }, sessionId);
}

// Evidence capture: run with CTM_CONV_EVIDENCE_LABEL=before against the
// unfixed tree and =after against the fixed tree; the primary shot lands in
// docs/evidence/conv-view-sticky/<label>.png.
const EVIDENCE_DIR = path.resolve(__dirname, '../../../../../docs/evidence/conv-view-sticky');
const EVIDENCE_LABEL = process.env.CTM_CONV_EVIDENCE_LABEL || '';
async function shot(page, name) {
  if (!EVIDENCE_LABEL) return;
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const file = name ? `${EVIDENCE_LABEL}-${name}.png` : `${EVIDENCE_LABEL}.png`;
  await page.screenshot({ path: path.join(EVIDENCE_DIR, file) });
}

async function expectConvPaneOf(page, sessionId, label) {
  await expect.poll(() => selectedToggle(page, sessionId), { message: `${label}: toggle shows Conv`, timeout: PANE_TIMEOUT }).toBe('conversation');
  await expect.poll(() => hashSession(page), { message: `${label}: hash names the session`, timeout: PANE_TIMEOUT }).toBe(sessionId);
  await expect.poll(() => hashView(page), { message: `${label}: URL carries view=conv`, timeout: PANE_TIMEOUT }).toBe('conv');
  await expect.poll(() => paneVerdict(page, sessionId), { message: `${label}: conversation-view shown, xterm hidden`, timeout: PANE_TIMEOUT }).toBe('conv');
}

test.describe('Conv view stays selected across session switches', () => {
  test.beforeEach(async ({ page }) => {
    await persistConvCapabilities(page);
    await openCTM(page);
  });

  test('keeps the conversation pane rendered across sidebar, tab, hash and reload switches', async ({ page }) => {
    // Five navigations, one of them a full reload that re-boots the dev pair: on a loaded shared
    // host that alone runs past the 60 s default, and none of it is a hang.
    test.slow();
    const runnerA = writeRunner('CONV_STICKY_A');
    const runnerB = writeRunner('CONV_STICKY_B');

    try {
      const sidA = await createSession(page, runnerA, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'CONV_STICKY_A READY', { sessionId: sidA });
      const sidB = await createSession(page, runnerB, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'CONV_STICKY_B READY', { sessionId: sidB });

      await markConvSessions(page, [sidA, sidB]);

      // Select Conv on session A. The pane must switch to the conversation surface.
      await clickTab(page, sidA);
      await page.locator(`.stream-view-btn[data-session-id="${sidA}"][data-view="conversation"]`).first().click();
      await expectConvPaneOf(page, sidA, 'A after selecting Conv');

      // 1) Sidebar click onto B (already rendered: the warm path).
      await clickSidebarRow(page, sidB);
      await expectConvPaneOf(page, sidB, 'B via sidebar click');

      // 2) Tab click back onto A.
      await clickTab(page, sidA);
      await expectConvPaneOf(page, sidA, 'A via tab click');

      // 3) Hash change to B: `#session=B&view=conv`.
      await page.evaluate((sid) => { location.hash = `#session=${sid}&view=conv`; }, sidB);
      await page.waitForFunction((sid) => window._ctmState?.activeTab === sid, sidB);
      await expectConvPaneOf(page, sidB, 'B via hash change');

      // 4) Reload on the conv view: the page-scoped intent survives through the URL, and the
      //    term-container is rebuilt from scratch. This is the exact entry point
      //    (`index.html#session=<id>&view=conv`), where the pane used to come back as the xterm.
      await page.evaluate((sid) => { location.hash = `#session=${sid}&view=conv`; }, sidA);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1);
      await page.waitForFunction(() => window._ctmState && window._ctmState._serverReady === true);
      await page.waitForFunction((sid) => window._ctmState?.activeTab === sid, sidA);
      await waitForSurfaceReady(page, sidA);
      await shot(page);
      await expectConvPaneOf(page, sidA, 'A after reload');

      // 5) The reload left every surface cold and the page intent is the only thing asking for Conv
      //    (B's own saved preference is still 'cli'). Hash-switching onto B is the same
      //    entry point (`#session=<id>&view=conv`) applied live: the intent is recorded while B's
      //    term-container does not exist yet, and createTerminal builds it afterwards.
      await page.evaluate((sid) => { location.hash = `#session=${sid}&view=conv`; }, sidB);
      await page.waitForFunction((sid) => window._ctmState?.activeTab === sid, sidB);
      await waitForSurfaceReady(page, sidB);
      await shot(page, 'hash-after-reload');
      await expectConvPaneOf(page, sidB, 'B via hash after reload');
    } finally {
      for (const runner of [runnerA, runnerB]) {
        try { fs.unlinkSync(runner); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      }
    }
  });

  test('a session whose term-container is created after activation shows Conv', async ({ page }) => {
    // Reach the divergence directly: the view intent is applied while the term-container does not
    // exist yet (setSessionView caches activeView and early-returns), so the xterm shows by default
    // when the container is created later.
    const runner = writeRunner('CONV_STICKY_LATE');
    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'CONV_STICKY_LATE READY', { sessionId: sid });
      await markConvSessions(page, [sid]);
      await clickTab(page, sid);

      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (s && s.container) s.container.remove();
        if (s) { s.container = null; s.term = null; s.fitAddon = null; }
        window.setSessionNavigationView('conv');
        window.setSessionView(sessionId, 'conversation', { remember: false, skipTerminalRestore: true });
        if (typeof window._ctmWriteSessionHash === 'function') window._ctmWriteSessionHash(sessionId);
        window.createTerminal(sessionId, { active: true });
      }, sid);

      await waitForSurfaceReady(page, sid);
      await shot(page, 'late-container');
      await expectConvPaneOf(page, sid, 'late-created container');
    } finally {
      try { fs.unlinkSync(runner); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
  });

  test('re-activating a session whose pane drifted back to the terminal shows Conv again', async ({ page }) => {
    // The intent is the page's single owner: activation must project it onto the DOM every time,
    // not trust the cached activeView. Put the pane into the drifted state the report describes
    // (xterm showing while the toggle and the hash say Conv), activate another session and come
    // back: the activation has to repair the pane.
    const runnerA = writeRunner('CONV_STICKY_DRIFT_A');
    const runnerB = writeRunner('CONV_STICKY_DRIFT_B');
    try {
      const sidA = await createSession(page, runnerA, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'CONV_STICKY_DRIFT_A READY', { sessionId: sidA });
      const sidB = await createSession(page, runnerB, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'CONV_STICKY_DRIFT_B READY', { sessionId: sidB });
      await markConvSessions(page, [sidA, sidB]);

      await clickTab(page, sidA);
      await page.locator(`.stream-view-btn[data-session-id="${sidA}"][data-view="conversation"]`).first().click();
      await expectConvPaneOf(page, sidA, 'A after selecting Conv');

      await page.evaluate((sid) => {
        const containers = document.querySelectorAll(`.term-container[data-session-id="${CSS.escape(sid)}"]`);
        const container = containers[containers.length - 1];
        const xterm = container?.querySelector('.xterm');
        const conv = container?.querySelector('.conversation-view');
        if (xterm) xterm.style.display = '';
        if (conv) conv.style.display = 'none';
      }, sidA);

      await clickTab(page, sidB);
      await clickTab(page, sidA);
      await waitForSurfaceReady(page, sidA);
      await shot(page, 're-activation');
      await expectConvPaneOf(page, sidA, 'A re-activated');
    } finally {
      for (const runner of [runnerA, runnerB]) {
        try { fs.unlinkSync(runner); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      }
    }
  });
});

function writeRunner(label) {
  const runner = path.join(os.tmpdir(), `ctm-conv-sticky-${label}-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('${label} READY\\r\\n');
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}
