'use strict';

const { test, expect } = require('@playwright/test');
const {
  createSession,
  getBaseURL,
  installRenderIsolation,
  openCTM,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function attachmentRow(page, sessionId) {
  const response = await page.request.get(`${getBaseURL()}/api/diagnostics/session-viewers`);
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  expect(body.attachmentAuthority.authority).toBe('aggregate');
  return body.sessions.find((row) => row.id === sessionId) || null;
}

test('desktop and phone contexts keep aggregate attachment membership exact', async ({ page, browser }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openCTM(page);
  const sessionId = await createSession(page, 'node', [
    '-e', 'console.log("AUTHORITY_MATRIX_READY"); setInterval(()=>{},60000);',
  ], { cols: 120, rows: 40 });
  await waitForTerminalOutput(page, 'AUTHORITY_MATRIX_READY', { sessionId });

  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const phone = await phoneContext.newPage();
  try {
    await openCTM(phone, { hash: `session=${sessionId}` });
    await phone.waitForFunction(
      (id) => !!window._ctmState?.sessions?.get(id)?.term,
      sessionId,
    );
    await expect.poll(() => attachmentRow(page, sessionId)).toMatchObject({
      subscriberCount: 2,
      runtimeSubscriberCount: 2,
      attachmentMatch: true,
    });
  } finally {
    await phoneContext.close();
  }

  await expect.poll(() => attachmentRow(page, sessionId)).toMatchObject({
    subscriberCount: 1,
    runtimeSubscriberCount: 1,
    attachmentMatch: true,
  });
});
