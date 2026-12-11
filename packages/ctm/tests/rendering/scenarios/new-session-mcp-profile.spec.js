// @ts-nocheck
'use strict';

//   The new-session modal's MCP-profile selector exists, defaults to 'core', and the
//          user's choice reaches the WS create payload as mcp_profile.
//   The "fixed context" hint never shows a made-up number -- it reads exactly
//          "fixed context: unmeasured" until a real record exists on disk at
//          recordPathFor({homeDir, cwd, profile}) (lib/context-budget-record.js), then
//          shows the measured tokensEst.

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { getServerInfo } = require('../helpers/dev-server');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { recordPathFor } = require('../../../lib/context-budget-record');

installRenderIsolation(test);

// A real project ROOT dir -- guaranteed to exist on the dev server this
// test's page is talking to, so a 'shell:' session created against it is a harmless,
// real, killable PTY (installRenderIsolation tears it down in afterEach).
const ROOT = path.resolve(__dirname, '..', '..', '..');

test.describe('New-session MCP profile selector', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('selector defaults to core and the choice reaches the create payload', async ({ page }) => {
    await page.evaluate(() => { showNewSessionModal(); });

    const defaultValue = await page.evaluate(() => document.getElementById('ns-mcp-profile').value);
    expect(defaultValue).toBe('core');

    // Harmless real session: 'shell:' agent, real cwd, chosen profile 'full'.
    const createdId = await page.evaluate(async (cwd) => {
      document.getElementById('ns-agent').value = 'shell:';
      document.getElementById('ns-cwd').value = cwd;
      const select = document.getElementById('ns-mcp-profile');
      select.value = 'full';
      select.dispatchEvent(new Event('change'));

      window.__ctmSentCreateMsgs = [];
      const ws = window._ctmState.ws;
      const originalSend = ws.send.bind(ws);
      ws.send = function(payload) {
        try {
          const parsed = JSON.parse(String(payload));
          if (parsed.type === 'create') window.__ctmSentCreateMsgs.push(parsed);
        } catch {}
        return originalSend(payload);
      };

      const created = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('createSession timeout')), 20000);
        function onMessage(ev) {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'created') {
              clearTimeout(timeout);
              ws.removeEventListener('message', onMessage);
              resolve(msg.id);
            } else if (msg.type === 'error') {
              clearTimeout(timeout);
              ws.removeEventListener('message', onMessage);
              reject(new Error(`create failed: ${msg.code || 'error'}: ${msg.message || ''}`));
            }
          } catch {}
        }
        ws.addEventListener('message', onMessage);
      });

      createSession(); // the app's own modal "Create" handler (session-commands.js)
      return created;
    }, ROOT);

    if (!page._ctmTrackedSessions) page._ctmTrackedSessions = [];
    page._ctmTrackedSessions.push(createdId);

    const sentMessages = await page.evaluate(() => window.__ctmSentCreateMsgs || []);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toMatchObject({ mcp_profile: 'full', cwd: ROOT });
  });

  test('hint is exactly "unmeasured" with no record, then shows the measured number', async ({ page }) => {
    const fakeHome = path.join(getServerInfo().dataDir, 'home');
    const fixtureCwd = path.join(os.tmpdir(), `ctm-mcp-profile-fixture-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(fixtureCwd, { recursive: true });

    try {
      await page.evaluate(() => { showNewSessionModal(); });
      await page.evaluate((cwd) => {
        document.getElementById('ns-cwd').value = cwd;
        document.getElementById('ns-mcp-profile').value = 'core';
        _nsScheduleMcpProfileHint();
      }, fixtureCwd);

      // No inner deadline: expect.poll falls back to the config's expect.timeout (60 000,
      // tests/rendering/playwright.config.js:28), no shorter than the 5 s it replaces.
      await expect.poll(
        () => page.evaluate(() => document.getElementById('ns-mcp-profile-hint').textContent),
        { message: 'no record on disk -> hint must be exactly "unmeasured"' }
      ).toBe('fixed context: unmeasured');

      const recordPath = recordPathFor({ homeDir: fakeHome, cwd: fixtureCwd, profile: 'core' });
      fs.mkdirSync(path.dirname(recordPath), { recursive: true });
      fs.writeFileSync(recordPath, JSON.stringify({ tokensEst: 48500, measuredAt: Date.now(), profile: 'core', cwd: fixtureCwd }));

      await page.evaluate(() => { _nsScheduleMcpProfileHint(); });

      await expect.poll(
        () => page.evaluate(() => document.getElementById('ns-mcp-profile-hint').textContent),
        { message: 'a real record on disk must render the measured tokensEst, never a made-up number' }
      ).toContain('48,500 tokens');
    } finally {
      fs.rmSync(fixtureCwd, { recursive: true, force: true });
    }
  });
});
