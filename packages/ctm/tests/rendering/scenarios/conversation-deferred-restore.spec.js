'use strict';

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

async function installWsProbe(page) {
  await page.evaluate(() => {
    const ws = window._ctmState && window._ctmState.ws;
    if (!ws || window.__conversationRestoreWsProbeInstalled) return;
    window.__conversationRestoreWsProbeInstalled = true;
    window.__conversationRestoreWsMessages = [];
    window.__conversationRestoreWsOriginalSend = ws.send.bind(ws);
    ws.send = function(payload) {
      try { window.__conversationRestoreWsMessages.push(JSON.parse(payload)); } catch {}
      return window.__conversationRestoreWsOriginalSend(payload);
    };
  });
}

async function resetWsProbe(page) {
  await page.evaluate(() => { window.__conversationRestoreWsMessages = []; });
}

async function readRestoreMessages(page, sessionId) {
  return page.evaluate((sid) => {
    return (window.__conversationRestoreWsMessages || [])
      .filter((m) => m && m.id === sid && ['attach', 'snapshot', 'reflow'].includes(m.type))
      .map((m) => ({ type: m.type, cols: m.cols || 0, rows: m.rows || 0 }));
  }, sessionId);
}

async function clickSessionTab(page, sessionId) {
  await clearTransientOverlays(page);
  const tab = page.locator(`#tabbar .tab[data-session-id="${sessionId}"]`).first();
  await tab.waitFor({ state: 'attached' });
  await tab.click();
  await page.waitForFunction(
    (sid) => window._ctmState && window._ctmState.activeTab === sid,
    sessionId,
  );
}

// Causal barrier for the absence assertion below (`readRestoreMessages` must stay empty) in place
// of the 500 ms sleep. Three ordered facts, no wall clock:
//   1. the producer is unarmed — the Conversation gate is a synchronous predicate
//      (`_shouldDeferTerminalRestoreForConversation` -> `_terminalBootstrapRequired` returns false,
//      public/index.html:19397, via `_sessionConversationViewActive`, public/index.html:16519), so
//      with the view still conversation-active after activation has run, neither the in-flight flag
//      nor either bootstrap timer (`_terminalBootstrapPending` / `_terminalBootstrapRetryTimer` /
//      `_terminalBootstrapAttemptTimer`, armed only in `_requestTerminalBootstrap`, index.html:19451-19529)
//      can be set;
//   2. the double-rAF (the idiom of helpers/terminal-helpers.js:71) lets any frame-scheduled work run;
//   3. an app-level ping/pong round trip is an ordered event on the very socket that would carry an
//      attach/snapshot (lib/ws/misc.js:115), so by the time the pong arrives everything this
//      activation sent is already on the wire and visible to the probe (WebSocket ordering).
async function waitForConversationDeferredRestore(page, sessionId) {
  await page.waitForFunction((sid) => {
    const s = window._ctmState && window._ctmState.sessions.get(sid);
    if (!s) return false;
    if (window._ctmState.activeTab !== sid) return false;
    // _sessionConversationViewActive is a page global (public/index.html:16519).
    if (typeof _sessionConversationViewActive !== 'function' || _sessionConversationViewActive(sid) !== true) return false;
    return s._terminalBootstrapPending !== true
      && !s._terminalBootstrapRetryTimer
      && !s._terminalBootstrapAttemptTimer;
  }, sessionId);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(() => new Promise((resolve) => {
    const ws = window._ctmState.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) { resolve(); return; }
    const nonce = `conversation-defer-barrier-${Date.now()}-${Math.random()}`;
    const onMessage = (event) => {
      let msg;
      // expected: non-text/non-JSON transport frames are simply not our pong
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || msg.type !== 'pong' || msg.nonce !== nonce) return;
      ws.removeEventListener('message', onMessage);
      resolve();
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ type: 'ping', nonce }));
  }));
}

async function clearTransientOverlays(page) {
  await page.evaluate(() => {
    const updateWizard = document.getElementById('update-wizard');
    if (updateWizard) updateWizard.remove();
  }).catch(() => {});
}

function writeRunner(label) {
  const runner = path.join(os.tmpdir(), `claude-conversation-deferred-restore-${label}-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('${label} READY\\r\\n');
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

test.describe('Conversation activation avoids terminal restore work', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('defers attach/snapshot while Conversation is active, then shows the terminal output on Terminal switch', async ({ page }) => {
    const runnerA = writeRunner('A');
    const runnerB = writeRunner('B');

    try {
      const sidA = await createSession(page, runnerA, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'A READY', { sessionId: sidA });
      const sidB = await createSession(page, runnerB, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'B READY', { sessionId: sidB });

      await installWsProbe(page);
      await page.evaluate((sid) => {
        if (typeof setPreferredSessionView === 'function') setPreferredSessionView('conversation');
        const s = window._ctmState && window._ctmState.sessions.get(sid);
        if (s) {
          s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: '/usr/local/bin/claude' };
          s.needsAttach = true;
          s._cachedSnapshot = '';
        }
        if (typeof syncSessionViewToggle === 'function') syncSessionViewToggle(sid);
        window._ctmState.terminalHotOrder = [];
      }, sidA);

      await resetWsProbe(page);
      await clickSessionTab(page, sidA);
      const root = page.locator(`[id="term-${sidA}"]`);
      await expect(root.locator('.conversation-view')).toBeVisible();
      await waitForConversationDeferredRestore(page, sidA);
      await expect.poll(() => readRestoreMessages(page, sidA)).toEqual([]);

      await clearTransientOverlays(page);
      await page.locator(`.stream-view-btn.toggle-terminal[data-session-id="${sidA}"]`).click();
      await expect(root.locator('.xterm')).toBeVisible();
      // State-sync keyframes (not attach/snapshot requests) restore the surface now: the Terminal
      // switch shows the session's output again.
      await waitForTerminalOutput(page, 'A READY', { sessionId: sidA });
    } finally {
      try { fs.unlinkSync(runnerA); } catch {}
      try { fs.unlinkSync(runnerB); } catch {}
    }
  });
});
