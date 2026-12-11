'use strict';

// A boot read the server accepts but never answers must not park the page boot.
//
// Extracted from tests-e2e/session-groups-flow.test.js (see its call site) so that file stays under the
// file-size cap -- the split tools/file-size-lint.js itself prescribes, and the same shape
// tests-e2e/helpers/session-groups-phone.js already uses. The boot barrier and the hang guard stay the
// caller's: this helper owns only the fixture, the page and the held request.
//
// Why this is the failure mode: public/index.html's boot opens its socket only after
// DesktopOwnerAccess.prepareDesktopAccess() resolves (root-private-state-runtime.js#prepareForDesktopAccess
// awaits it before connect()). The page's own barrier -- waitForWs in the caller -- needs that socket
// open AND the sessions list drawn, so ONE boot read the server accepts and never answers parks the boot
// with no socket, no list and no error. public/js/desktop-auth-bootstrap.js now gives these reads the
// deadline private-state-scope.js already gave its own identity read (BOOT_READ_TIMEOUT_MS), so the
// held read is aborted, the module's existing catch falls through to /api/auth/me, and the boot
// proceeds.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The first boot read the page makes, and the one that gates connect(). A request matched here is held
// open and never answered -- the hang itself, not a 5xx (the page already retries a 5xx boot read, so a
// 5xx would prove nothing about this path).
const HELD_BOOT_READ_PATTERN = '**/api/auth/owner/status';

/**
 * Boot the shipping page against a real fixture server with `HELD_BOOT_READ_PATTERN` held open forever,
 * and require it to reach the caller's own boot barrier before `hangGuardMs` runs out.
 *
 * @returns {Promise<{held:number}>} how many held requests the page issued before it recovered.
 */
async function assertBootSurvivesHeldBootRead(t, { startServer, waitForWs, viewport, hangGuardMs }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp253-boot-read-'));
  let server = null;
  let browser = null;
  t.after(async () => {
    if (browser) await browser.close().catch(() => { /* expected: a failed run may already be closed */ });
    if (server) await server.stop().catch(() => { /* expected: stop() is idempotent */ });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  server = await startServer({ dataDir });
  // require()d here, not at module top: the caller has already run its browser-cache probe, which must
  // resolve playwright's browser path before playwright is loaded (tools/lib-test-env.js fakes $HOME).
  const browserType = require('playwright').chromium;
  browser = await browserType.launch({ headless: true });
  const page = await browser.newPage({ viewport });

  let held = 0;
  await page.route(HELD_BOOT_READ_PATTERN, () => {
    held += 1;
    return new Promise(() => { /* the hang under test: accepted, never answered */ });
  });

  await page.goto(server.url, { waitUntil: 'domcontentloaded', timeout: hangGuardMs });
  await waitForWs(page);
  return { held };
}

module.exports = { assertBootSurvivesHeldBootRead, HELD_BOOT_READ_PATTERN };
