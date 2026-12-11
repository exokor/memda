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

function writeRunner(label) {
  const runner = path.join(os.tmpdir(), `ctm-session-surface-${label}-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('${label} READY\\r\\n');
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

async function clickSessionTab(page, sessionId) {
  await page.evaluate(() => {
    const updateWizard = document.getElementById('update-wizard');
    if (updateWizard) updateWizard.remove();
  });
  const tab = page.locator(`#tabbar .tab[data-session-id="${sessionId}"]`).first();
  // No explicit deadlines: a page action / page wait with no `timeout` option runs under the
  // file's own test timeout (playwright.config.js:24 `timeout: 60000`; actionTimeout unset = 0).
  await tab.click();
  await page.waitForFunction(
    (sid) => window._ctmState?.activeTab === sid,
    sessionId,
  );
}

test.describe('Session surface switching', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('keeps the selected CLI or Conv surface in the route without rewriting destination preferences', async ({ page }) => {
    const runnerA = writeRunner('SURFACE_A');
    const runnerB = writeRunner('SURFACE_B');

    try {
      const sidA = await createSession(page, runnerA, [], { cols: 100, rows: 18 });
      // `waitForTerminalOutput` defaults to no deadline (helpers/terminal-helpers.js:688
      // `timeout = 0`): the wait ends on the matched output or the test timeout.
      await waitForTerminalOutput(page, 'SURFACE_A READY', { sessionId: sidA });
      const sidB = await createSession(page, runnerB, [], { cols: 100, rows: 18 });
      await waitForTerminalOutput(page, 'SURFACE_B READY', { sessionId: sidB });

      await page.evaluate(({ sidA, sidB }) => {
        const sessionIds = new Set([sidA, sidB]);
        const capabilities = {
          agentType: 'claude',
          structuredTranscript: true,
          surfaces: {
            cli: { available: true },
            conv: { available: true },
          },
        };
        const originalCaps = window._ctmAgentCapsForSession;
        window._ctmAgentCapsForSession = (sessionId) => (
          sessionIds.has(sessionId) ? capabilities : originalCaps?.(sessionId)
        );
        window.__surfacePreferenceMessages = [];
        const ws = window._ctmState.ws;
        const originalSend = ws.send.bind(ws);
        ws.send = (payload) => {
          let message;
          try {
            message = JSON.parse(String(payload));
          } catch {
            return originalSend(payload);
          }
          if (message.type === 'session-surface-preference' && sessionIds.has(message.id)) {
            window.__surfacePreferenceMessages.push(message);
            return;
          }
          return originalSend(payload);
        };
        for (const sid of [sidA, sidB]) {
          const session = window._ctmState.sessions.get(sid);
          session.surfacePreference = 'cli';
          session.surface_preference = 'cli';
          session.meta = {
            ...(session.meta || {}),
            agentType: 'claude',
            cmd: '/usr/local/bin/claude',
            agentCapabilities: capabilities,
            surfacePreference: 'cli',
            surface_preference: 'cli',
          };
          syncSessionViewToggle(sid);
        }
      }, { sidA, sidB });

      const selectedSurface = async (sessionId) => page.locator(
        `.stream-view-btn[data-session-id="${sessionId}"][aria-selected="true"]`,
      ).getAttribute('data-view');
      const storedSurface = async (sessionId) => page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        return session?.meta?.surfacePreference || session?.surfacePreference || '';
      }, sessionId);
      const preferenceWrites = async (sessionId) => page.evaluate((sid) => (
        (window.__surfacePreferenceMessages || [])
          .filter((message) => message.id === sid)
          .map((message) => message.surface)
      ), sessionId);

      const hashView = async () => page.evaluate(() => (location.hash.match(/&view=([^&]+)/) || [, ''])[1]);

      await clickSessionTab(page, sidA);
      await page.locator(`.stream-view-btn[data-session-id="${sidA}"][data-view="conversation"]`).click();
      await expect.poll(() => selectedSurface(sidA)).toBe('conversation');
      await expect.poll(hashView).toBe('conv');
      expect(await storedSurface(sidB)).toBe('cli');
      expect(await preferenceWrites(sidA)).toEqual(['conv']);

      // The page-scoped navigation intent carries across the switch; the
      // destination session's own stored preference is left untouched.
      await clickSessionTab(page, sidB);
      await expect.poll(() => selectedSurface(sidB)).toBe('conversation');
      await expect.poll(hashView).toBe('conv');
      expect(await storedSurface(sidB)).toBe('cli');
      expect(await preferenceWrites(sidB)).toEqual([]);

      await page.locator(`.stream-view-btn[data-session-id="${sidB}"][data-view="terminal"]`).click();
      await expect.poll(() => selectedSurface(sidB)).toBe('terminal');
      await expect.poll(hashView).toBe('');
      expect(await storedSurface(sidA)).toBe('conv');
      expect(await preferenceWrites(sidB)).toEqual(['cli']);

      await clickSessionTab(page, sidA);
      await expect.poll(() => selectedSurface(sidA)).toBe('terminal');
      expect(await storedSurface(sidA)).toBe('conv');
      expect(await preferenceWrites(sidA)).toEqual(['conv']);
    } finally {
      for (const runner of [runnerA, runnerB]) {
        try {
          fs.unlinkSync(runner);
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }
    }
  });
});
