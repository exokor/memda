'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {
  createSession,
  getBaseURL,
  getTerminalText,
  installRenderIsolation,
  openCTM,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

const PUBLIC_ORIGIN = 'https://example7-3456.use.devtunnels.ms';
const IPHONE_SAFARI_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const DESKTOP_CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

installRenderIsolation(test);

// A hermetic server has no tunnel probes, so declare the origin the pairing tests use
// (test-diagnostics route; this file owns a fresh server, so nothing needs clearing).
test.beforeAll(async () => {
  const res = await fetch(getBaseURL() + '/api/diagnostics/test/pairable-origins', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ origins: [PUBLIC_ORIGIN] }),
  });
  if (!res.ok) throw new Error('declare pairable origin: ' + res.status);
});

function localRequest(url, options = {}) {
  const target = new URL(url);
  const body = options.body ? Buffer.from(options.body) : null;
  const headers = { ...(options.headers || {}) };
  delete headers['content-length'];
  if (body) headers['content-length'] = String(body.length);

  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: options.method || 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function createClaim(localBase, origin, label = 'Owner iPhone') {
  const res = await fetch(`${localBase}/api/auth/device-claims`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      label,
      scopes: ['read', 'respond'],
      origin,
    }),
  });
  const json = await res.json();
  expect(res.ok, JSON.stringify(json)).toBe(true);
  return json.claim;
}

async function installPublicTunnelProxy(page, { localBase, publicOrigin }) {
  const localUrl = new URL(localBase);

  await page.route(`${publicOrigin}/**`, async (route) => {
    const request = route.request();
    const incoming = new URL(request.url());
    const target = new URL(`${incoming.pathname}${incoming.search}`, localBase);
    const headers = { ...request.headers() };
    let body = request.postDataBuffer();

    headers.host = localUrl.host;
    headers['accept-encoding'] = 'identity';
    headers['x-forwarded-proto'] = 'https';
    delete headers['x-forwarded-host'];
    delete headers['x-original-host'];
    delete headers['x-ms-original-host'];
    delete headers.forwarded;

    if (incoming.pathname === '/api/auth/claim/begin-passkey') {
      delete headers.origin;
      delete headers.referer;
      delete headers.referrer;
    }

    const response = await localRequest(target.toString(), {
      method: request.method(),
      headers,
      body,
    });
    const responseHeaders = {};
    for (const [key, value] of Object.entries(response.headers)) {
      if (value == null) continue;
      if (key.toLowerCase() === 'content-length' || key.toLowerCase() === 'content-encoding') continue;
      responseHeaders[key] = Array.isArray(value) ? value.join('\n') : String(value);
    }
    await route.fulfill({
      status: response.status,
      headers: responseHeaders,
      body: response.body,
    });
  });

  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
  });
}

// The claim page owns exactly one pairing request. These counters let a test assert the
// NEGATIVE — a live identity at a stale claim URL issues no create and no poll at all — instead of
// only the DOM it happens to paint.
function trackClaimRequests(page) {
  const seen = { creates: [], polls: [] };
  page.on('request', (request) => {
    let pathname = '';
    try { pathname = new URL(request.url()).pathname; } catch { return; }
    if (request.method() !== 'POST') return;
    if (pathname === '/api/auth/pairing-requests') seen.creates.push(pathname);
    else if (/^\/api\/auth\/pairing-requests\/[^/]+\/poll$/.test(pathname)) seen.polls.push(pathname);
  });
  return seen;
}

function jsonBody(payload, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(payload) };
}

async function installVirtualPasskeyAuthenticator(page) {
  const session = await page.context().newCDPSession(page);
  await session.send('WebAuthn.enable');
  await session.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

test('devtunnel root chooses mobile shell only for phone browsers', async () => {
  const localBase = getBaseURL();
  const devTunnelHost = new URL(PUBLIC_ORIGIN).host;
  const acceptHtml = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

  const phoneRoot = await localRequest(`${localBase}/`, {
    headers: {
      host: devTunnelHost,
      'user-agent': IPHONE_SAFARI_UA,
      accept: acceptHtml,
    },
  });
  expect(phoneRoot.status).toBe(302);
  expect(phoneRoot.headers.location).toBe('/m/');

  // The fresh test server has no provider, so a desktop `/` answers the first-run setup redirect
  // (lib/api/static.js needsSetup), never the phone shell. The desktop shell itself is entered
  // through /index.html, as the other render specs do.
  const desktopRoot = await localRequest(`${localBase}/`, {
    headers: {
      host: devTunnelHost,
      'user-agent': DESKTOP_CHROME_UA,
      accept: acceptHtml,
    },
  });
  expect(desktopRoot.headers.location).not.toBe('/m/');
  const desktopShell = await localRequest(`${localBase}/index.html`, {
    headers: {
      host: devTunnelHost,
      'user-agent': DESKTOP_CHROME_UA,
      accept: acceptHtml,
    },
  });
  expect(desktopShell.status).toBe(200);
  expect(String(desktopShell.headers['content-type'] || '')).toContain('text/html');

  const localPhoneRoot = await localRequest(`${localBase}/index.html`, {
    headers: {
      host: new URL(localBase).host,
      'user-agent': IPHONE_SAFARI_UA,
      accept: acceptHtml,
    },
  });
  expect(localPhoneRoot.status).toBe(200);
  expect(String(localPhoneRoot.headers['content-type'] || '')).toContain('text/html');
});

test('mobile devtunnel claim and response survive a local host tunnel hop', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const localBase = getBaseURL();
  await installPublicTunnelProxy(page, { localBase, publicOrigin: PUBLIC_ORIGIN });
  await installVirtualPasskeyAuthenticator(page);

  const claim = await createClaim(localBase, PUBLIC_ORIGIN);
  const claimUrl = new URL(claim.claimUrl);
  const publicClaimUrl = `${PUBLIC_ORIGIN}${claimUrl.pathname}${claimUrl.search}`;

  await page.goto(publicClaimUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#claim-status')).toContainText(/Verify your passkey (once|to reconnect)/);
  await page.locator('#claim-action').click();
  await expect(page).toHaveURL(new RegExp(`${PUBLIC_ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/m/#status$`));

  const remoteResult = await page.evaluate(async () => {
    const me = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
    const res = await fetch('/api/remote/messages', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          id: `mobile-test-${Date.now()}`,
          type: 'session.send_message',
          version: 1,
          device_id: me.auth && me.auth.deviceId,
          created_at: new Date().toISOString(),
          body: { session_id: 'missing-session', text: 'Hello from phone' },
        },
      }),
    });
    let json = null;
    try { json = await res.json(); } catch {}
    return { status: res.status, json, auth: me.auth };
  });

  expect(remoteResult.auth?.authenticated).toBe(true);
  expect(remoteResult.auth?.isLoopback).toBe(false);
  expect(remoteResult.auth?.deviceId).toBeTruthy();
  expect(remoteResult.status, JSON.stringify(remoteResult.json)).not.toBe(403);
  expect(remoteResult.json?.error).not.toBe('origin_not_allowed');
});

test('consolidation: logout-local preserves browser storage and unrelated cookies', async ({ page, context }) => {
  const localBase = getBaseURL();
  // This page is about logout-local storage/cookie semantics, not about identity: answer the claim
  // page's identity read as "not paired" so the identity-first entry renders its unpaired state
  // instead of navigating to the dashboard mid-evaluate. The logout endpoint and every cookie
  // assertion below stay real.
  await page.route('**/api/auth/me', (route) => route.fulfill(jsonBody({ error: 'unauthorized', auth_error: 'missing_token' }, 401)));
  const shellResponse = await page.goto(`${localBase}/m/claim?reason=missing_token`, { waitUntil: 'domcontentloaded' });
  expect(shellResponse?.status()).toBe(200);
  await expect(page.locator('#claim-status')).toContainText('not paired with this CTM URL');

  await page.evaluate(async () => {
    localStorage.setItem('ctm-private-fixture', 'private-sentinel-v1');
    localStorage.setItem('foreign-fixture', 'foreign-sentinel-v1');
    localStorage.setItem('install-fixture', 'install-sentinel-v1');
    sessionStorage.setItem('session-fixture', 'session-sentinel-v1');

    await new Promise((resolve, reject) => {
      const request = indexedDB.open('ctm-logout-retention-fixture', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('sentinels', { keyPath: 'id' });
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction('sentinels', 'readwrite');
        transaction.objectStore('sentinels').put({ id: 'private', value: 'idb-sentinel-v1' });
        transaction.oncomplete = () => { db.close(); resolve(); };
        transaction.onerror = () => reject(transaction.error);
      };
    });

    for (const name of ['ctm-private-fixture-owned-shell', 'foreign-fixture-cache']) {
      const cache = await caches.open(name);
      await cache.put(`/fixture/${name}`, new Response(`cache-sentinel:${name}`));
    }
  });

  await context.addCookies([
    { url: `${localBase}/`, name: 'ctm_token', value: 'invalid-fixture-token', sameSite: 'Lax' },
    { url: `${localBase}/`, name: 'ctm_step_up', value: 'invalid-fixture-step-up', sameSite: 'Lax' },
    { url: `${localBase}/`, name: 'unrelated_fixture', value: 'unrelated-cookie-v1', sameSite: 'Lax' },
  ]);

  const logoutResponsePromise = page.waitForResponse((response) => response.url() === `${localBase}/api/auth/logout-local`);
  const logoutResult = await page.evaluate(async () => {
    const response = await fetch('/api/auth/logout-local', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    return {
      status: response.status,
      body: await response.json(),
      clearSiteData: response.headers.get('clear-site-data'),
    };
  });
  const logoutResponse = await logoutResponsePromise;
  const clearedCookies = await logoutResponse.headerValues('set-cookie');

  expect(logoutResult.status).toBe(200);
  expect(logoutResult.body).toEqual({ ok: true });
  // Keep this boundary ahead of storage probes: on the old response, this is the first failure.
  expect(logoutResult.clearSiteData).toBeNull();
  expect(clearedCookies).toHaveLength(2);
  expect(clearedCookies[0]).toMatch(/^ctm_token=; HttpOnly; SameSite=Lax; Path=\/; Max-Age=0$/);
  expect(clearedCookies[1]).toMatch(/^ctm_step_up=; HttpOnly; SameSite=Lax; Path=\/; Max-Age=0$/);
  expect((await context.cookies(localBase)).map(({ name, value }) => [name, value])).toContainEqual([
    'unrelated_fixture', 'unrelated-cookie-v1',
  ]);

  await page.reload({ waitUntil: 'domcontentloaded' });
  const retained = await page.evaluate(async () => {
    const dbValue = await new Promise((resolve, reject) => {
      const request = indexedDB.open('ctm-logout-retention-fixture', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const read = db.transaction('sentinels').objectStore('sentinels').get('private');
        read.onsuccess = () => { resolve(read.result?.value); db.close(); };
        read.onerror = () => reject(read.error);
      };
    });
    const cacheNames = (await caches.keys()).sort();
    const cacheValues = {};
    for (const name of cacheNames) {
      const match = await (await caches.open(name)).match(`/fixture/${name}`);
      if (match) cacheValues[name] = await match.text();
    }
    return {
      local: [
        localStorage.getItem('ctm-private-fixture'),
        localStorage.getItem('foreign-fixture'),
        localStorage.getItem('install-fixture'),
      ],
      session: sessionStorage.getItem('session-fixture'),
      dbValue,
      cacheNames,
      cacheValues,
    };
  });
  expect(retained.local).toEqual(['private-sentinel-v1', 'foreign-sentinel-v1', 'install-sentinel-v1']);
  expect(retained.session).toBe('session-sentinel-v1');
  expect(retained.dbValue).toBe('idb-sentinel-v1');
  expect(retained.cacheNames).toEqual(['ctm-private-fixture-owned-shell', 'foreign-fixture-cache']);
  expect(retained.cacheValues).toEqual({
    'ctm-private-fixture-owned-shell': 'cache-sentinel:ctm-private-fixture-owned-shell',
    'foreign-fixture-cache': 'cache-sentinel:foreign-fixture-cache',
  });
});

test('mobile missing-token page can request pairing and continue after Mac approval', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const localBase = getBaseURL();
  await installPublicTunnelProxy(page, { localBase, publicOrigin: PUBLIC_ORIGIN });
  await installVirtualPasskeyAuthenticator(page);

  await page.goto(`${PUBLIC_ORIGIN}/m/claim?reason=missing_token`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#claim-status')).toContainText('not paired with this CTM URL');
  await expect(page.locator('#claim-action')).toHaveText('Request Pairing');
  await page.locator('#claim-action').click();
  await expect(page.locator('#claim-status')).toContainText('Waiting for approval');
  const codeText = await page.locator('#claim-summary').textContent();
  expect(codeText || '').toMatch(/Approval code: \d{6}/);

  const listRes = await fetch(`${localBase}/api/auth/pairing-requests`);
  const listJson = await listRes.json();
  expect(listRes.ok, JSON.stringify(listJson)).toBe(true);
  expect(listJson.requests.length).toBeGreaterThan(0);
  const pending = listJson.requests[0];
  expect(codeText || '').toContain(pending.code);
  expect(pending.origin).toBe(PUBLIC_ORIGIN);

  const approveRes = await fetch(`${localBase}/api/auth/pairing-requests/${encodeURIComponent(pending.id)}/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'Owner iPhone Missing Token', scopes: ['read', 'respond'] }),
  });
  const approveJson = await approveRes.json();
  expect(approveRes.ok, JSON.stringify(approveJson)).toBe(true);

  await expect(page).toHaveURL(/\/m\/claim\?claim=.*secret=/);
  await expect(page.locator('#claim-status')).toContainText('Verify your passkey once');
  await page.locator('#claim-action').click();
  await expect(page).toHaveURL(new RegExp(`${PUBLIC_ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/m/#status$`));

  const me = await page.evaluate(() => fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json()));
  expect(me.auth?.authenticated).toBe(true);
  expect(me.auth?.isLoopback).toBe(false);
});

test('mobile claim temporary IP lock does not force re-pair', async ({ page }) => {
  await page.setViewportSize({ width: 744, height: 1133 });
  // A real loopback identity would (correctly) win over the reason and open the dashboard; the lock
  // screen is only reachable for a phone with no accepted credential.
  await page.route('**/api/auth/me', (route) => route.fulfill(jsonBody({ error: 'unauthorized', auth_error: 'missing_token' }, 401)));

  await page.goto(`${getBaseURL()}/m/claim?reason=ip_locked`, { waitUntil: 'domcontentloaded' });

  await expect(page.locator('#claim-status')).toContainText('temporarily locked');
  // The lock screen, decided before the entry is known, says the neutral "device"; the noun
  // follows the entry (browser/phone) only on the later claim surfaces.
  await expect(page.locator('#claim-summary')).toContainText('existing device pairing was not removed');
  await expect(page.locator('#claim-action')).toBeEnabled();
  await expect(page.locator('#claim-action')).toHaveText('Open Dashboard');

  await page.locator('#claim-action').click();
  await expect(page).toHaveURL(/\/m\/#status$/);
});

test('remote session message submits terminal input with carriage return', async ({ page }) => {
  await openCTM(page);
  const sessionId = await createSession(page, 'node', ['-e', `
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write('REMOTE_INPUT_READY\\n');
    let pending = [];
    process.stdin.on('data', (chunk) => {
      for (const byte of chunk) pending.push(byte);
      if (Array.from(chunk).some((byte) => byte === 13 || byte === 10)) {
        process.stdout.write('REMOTE_INPUT_CODES:' + pending.join(',') + '\\n');
        pending = [];
      }
    });
    setInterval(() => {}, 60000);
  `], { cols: 100, rows: 20 });
  await waitForTerminalOutput(page, 'REMOTE_INPUT_READY', { sessionId });

  const remoteResult = await page.evaluate(async ({ sessionId }) => {
    const message = {
      id: `remote-terminal-submit-${Date.now()}`,
      type: 'session.send_message',
      version: 1,
      device_id: '',
      created_at: new Date().toISOString(),
      body: { session_id: sessionId, text: 'phone submit' },
    };
    const post = async (candidate) => {
      const response = await fetch('/api/remote/messages', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: candidate }),
      });
      let json = null;
      try { json = await response.json(); } catch {}
      return { status: response.status, json };
    };
    const wrongTarget = await post({ ...message, instance_id: 'wrong-instance' });
    const accepted = await post(message);
    return { wrongTarget, accepted };
  }, { sessionId });

  expect(remoteResult.wrongTarget.status, JSON.stringify(remoteResult.wrongTarget.json)).toBe(400);
  expect(remoteResult.wrongTarget.json?.error).toBe('trusted_target_mismatch');
  expect(remoteResult.accepted.status, JSON.stringify(remoteResult.accepted.json)).toBe(200);
  expect(remoteResult.accepted.json?.result?.delivered).toBe(true);
  // No inner deadline: waitForTerminalOutput's default is 0 = the test lifetime
  // (tests/rendering/helpers/terminal-helpers.js:688), no shorter than the 10 s it replaces.
  await waitForTerminalOutput(
    page,
    'REMOTE_INPUT_CODES:112,104,111,110,101,32,115,117,98,109,105,116,13',
    { sessionId },
  );
});

test('remote session message sends Enter as a separate terminal input frame', async ({ page }) => {
  await openCTM(page);
  const sessionId = await createSession(page, 'node', ['-e', `
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write('REMOTE_SPLIT_READY\\n');
    let sawText = false;
    process.stdin.on('data', (chunk) => {
      const codes = Array.from(chunk);
      process.stdout.write('REMOTE_CHUNK:' + codes.join(',') + '\\n');
      const hasEnter = codes.some((byte) => byte === 13 || byte === 10);
      const printable = Buffer.from(codes.filter((byte) => byte !== 13 && byte !== 10)).toString('utf8');
      if (printable.includes('phone split submit')) sawText = true;
      if (hasEnter) {
        if (sawText && codes.length === 1) {
          process.stdout.write('REMOTE_SPLIT_SUBMIT_OK\\n');
        } else {
          process.stdout.write('REMOTE_COALESCED_SUBMIT_BAD\\n');
        }
      }
    });
    setInterval(() => {}, 60000);
  `], { cols: 100, rows: 20 });
  await waitForTerminalOutput(page, 'REMOTE_SPLIT_READY', { sessionId });

  const remoteResult = await page.evaluate(async ({ sessionId }) => {
    const res = await fetch('/api/remote/messages', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          id: `remote-terminal-split-submit-${Date.now()}`,
          type: 'session.send_message',
          version: 1,
          device_id: '',
          created_at: new Date().toISOString(),
          body: { session_id: sessionId, text: 'phone split submit' },
        },
      }),
    });
    let json = null;
    try { json = await res.json(); } catch {}
    return { status: res.status, json };
  }, { sessionId });

  expect(remoteResult.status, JSON.stringify(remoteResult.json)).toBe(200);
  expect(remoteResult.json?.result?.delivered).toBe(true);
  await waitForTerminalOutput(page, 'REMOTE_CHUNK:112,104,111,110,101,32,115,112,108,105,116,32,115,117,98,109,105,116', { sessionId });
  await waitForTerminalOutput(page, 'REMOTE_CHUNK:13', { sessionId });
  await waitForTerminalOutput(page, 'REMOTE_SPLIT_SUBMIT_OK', { sessionId });
});

test('remote submit_input sends only Enter for an already typed terminal line', async ({ page }) => {
  await openCTM(page);
  const sessionId = await createSession(page, 'node', ['-e', `
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write('REMOTE_SUBMIT_INPUT_READY\\n');
    // submit_input is refused with composer_empty unless the terminal shows a typed
    // composer row (prompt glyph followed by text), so paint one as an agent TUI would.
    process.stdout.write('> phone typed line\\n');
    process.stdin.on('data', (chunk) => {
      const codes = Array.from(chunk);
      process.stdout.write('REMOTE_SUBMIT_INPUT_CHUNK:' + codes.join(',') + '\\n');
      if (codes.length === 1 && (codes[0] === 13 || codes[0] === 10)) {
        process.stdout.write('REMOTE_SUBMIT_INPUT_OK\\n');
      } else {
        process.stdout.write('REMOTE_SUBMIT_INPUT_RETYPE_BAD\\n');
      }
    });
    setInterval(() => {}, 60000);
  `], { cols: 100, rows: 20 });
  await waitForTerminalOutput(page, 'REMOTE_SUBMIT_INPUT_READY', { sessionId });

  const remoteResult = await page.evaluate(async ({ sessionId }) => {
    const res = await fetch('/api/remote/messages', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          id: `remote-submit-existing-input-${Date.now()}`,
          type: 'session.submit_input',
          version: 1,
          device_id: '',
          created_at: new Date().toISOString(),
          body: { session_id: sessionId },
        },
      }),
    });
    let json = null;
    try { json = await res.json(); } catch {}
    return { status: res.status, json };
  }, { sessionId });

  expect(remoteResult.status, JSON.stringify(remoteResult.json)).toBe(200);
  expect(remoteResult.json?.result?.delivered).toBe(true);
  expect(remoteResult.json?.result?.key).toBe('enter');
  await waitForTerminalOutput(page, 'REMOTE_SUBMIT_INPUT_CHUNK:13', { sessionId });
  await waitForTerminalOutput(page, 'REMOTE_SUBMIT_INPUT_OK', { sessionId });
  const terminalText = await getTerminalText(page, sessionId);
  expect(terminalText).not.toContain('REMOTE_SUBMIT_INPUT_RETYPE_BAD');
});

test('remote session message is typed into a working Codex terminal (busy is not a refusal)', async ({ page }) => {
  await openCTM(page);
  const runner = path.join(os.tmpdir(), `codex-remote-busy-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write('REMOTE_BUSY_READY\\r\\n');
function busy() {
  process.stdout.write('\\x1b[23;2H\\x1b[0m\\x1b[49m\\x1b[K• Working (12s • esc to interrupt)');
}
busy();
setInterval(busy, 500);
process.stdin.on('data', (chunk) => {
  process.stdout.write('\\r\\nREMOTE_BUSY_INPUT_RECEIVED:' + Array.from(chunk).join(',') + '\\r\\n');
});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);

  try {
    const sessionId = await createSession(page, runner, [], { cols: 100, rows: 30 });
    await waitForTerminalOutput(page, 'REMOTE_BUSY_READY', { sessionId });
    await waitForTerminalOutput(page, 'Working (12s', { sessionId });
    // Wait on the state the sleep stood in for: the client's own status reducer reads this session
    // as busy ('running'), which is exactly the fact "busy is not a refusal" is tested against.
    // A 250 ms sleep only made that fact probable; the reducer state makes it certain.
    await page.waitForFunction((sid) => {
      const s = window._ctmState && window._ctmState.sessions && window._ctmState.sessions.get(sid);
      if (!s || typeof window.getSessionStatus !== 'function') return false;
      return window.getSessionStatus(s).cls === 'running';
    }, sessionId);

    const remoteResult = await page.evaluate(async ({ sessionId }) => {
      const res = await fetch('/api/remote/messages', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: {
            id: `remote-terminal-busy-${Date.now()}`,
            type: 'session.send_message',
            version: 1,
            device_id: '',
            created_at: new Date().toISOString(),
            body: { session_id: sessionId, text: 'should not be typed while busy' },
          },
        }),
      });
      let json = null;
      try { json = await res.json(); } catch {}
      return { status: res.status, json };
    }, { sessionId });

    expect(remoteResult.status, JSON.stringify(remoteResult.json)).toBe(200);
    await waitForTerminalOutput(page, 'REMOTE_BUSY_INPUT_RECEIVED', { sessionId });
    const terminalText = await getTerminalText(page, sessionId);
    expect(terminalText).toContain('REMOTE_BUSY_INPUT_RECEIVED');
  } finally {
    try { fs.unlinkSync(runner); } catch {}
  }
});

test('remote session message submits after a Codex busy status settles idle', async ({ page }) => {
  test.setTimeout(50000);
  await openCTM(page);
  const runner = path.join(os.tmpdir(), `codex-remote-stale-busy-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write('REMOTE_STALE_BUSY_READY\\r\\n');
process.stdout.write('\\x1b[23;2H\\x1b[0m\\x1b[49m\\x1b[K• Working (1s • esc to interrupt)');
let pending = [];
process.stdin.on('data', (chunk) => {
  for (const byte of chunk) pending.push(byte);
  if (Array.from(chunk).some((byte) => byte === 13 || byte === 10)) {
    process.stdout.write('\\r\\nREMOTE_STALE_BUSY_INPUT_CODES:' + pending.join(',') + '\\r\\n');
    pending = [];
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);

  try {
    const sessionId = await createSession(page, runner, [], { cols: 100, rows: 30 });
    await waitForTerminalOutput(page, 'REMOTE_STALE_BUSY_READY', { sessionId });
    await waitForTerminalOutput(page, 'Working (1s', { sessionId });

    // No inner deadline: page.waitForFunction falls back to the test's own guard (actionTimeout
    // unset = 0, here the test.setTimeout(50000) above), no shorter than the 25 s literal.
    await page.waitForFunction((sid) => {
      const s = window._ctmState && window._ctmState.sessions && window._ctmState.sessions.get(sid);
      if (!s || typeof window.getSessionStatus !== 'function') return false;
      const computed = window.getSessionStatus(s).cls;
      const liveStatus = s._serverLiveStatus || (s.meta && s.meta.liveStatus) || '';
      return computed !== 'running' && liveStatus !== 'running';
    }, sessionId);

    const remoteResult = await page.evaluate(async ({ sessionId }) => {
      const res = await fetch('/api/remote/messages', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: {
            id: `remote-terminal-stale-busy-${Date.now()}`,
            type: 'session.send_message',
            version: 1,
            device_id: '',
            created_at: new Date().toISOString(),
            body: { session_id: sessionId, text: 'send after idle' },
          },
        }),
      });
      let json = null;
      try { json = await res.json(); } catch {}
      return { status: res.status, json };
    }, { sessionId });

    expect(remoteResult.status, JSON.stringify(remoteResult.json)).toBe(200);
    expect(remoteResult.json?.result?.delivered).toBe(true);
    await waitForTerminalOutput(
      page,
      'REMOTE_STALE_BUSY_INPUT_CODES:115,101,110,100,32,97,102,116,101,114,32,105,100,108,101,13',
      { sessionId },
    );
  } finally {
    try { fs.unlinkSync(runner); } catch {}
  }
});

test('remote prompt-history action sends typed arrow controls to the live terminal', async ({ page }) => {
  await openCTM(page);
  const sessionId = await createSession(page, 'node', ['-e', `
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write('REMOTE_CONTROL_READY\\n');
    process.stdin.on('data', (chunk) => {
      process.stdout.write('REMOTE_CONTROL_CODES:' + Array.from(chunk).join(',') + '\\n');
    });
    setInterval(() => {}, 60000);
  `], { cols: 100, rows: 20 });
  await waitForTerminalOutput(page, 'REMOTE_CONTROL_READY', { sessionId });

  const sendHistory = async (direction) => page.evaluate(async ({ sessionId, direction }) => {
    const res = await fetch('/api/remote/messages', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          id: `remote-prompt-history-${direction}-${Date.now()}`,
          type: 'session.prompt_history',
          version: 1,
          device_id: '',
          created_at: new Date().toISOString(),
          body: { session_id: sessionId, direction },
        },
      }),
    });
    let json = null;
    try { json = await res.json(); } catch {}
    return { status: res.status, json };
  }, { sessionId, direction });

  const previous = await sendHistory('previous');
  expect(previous.status, JSON.stringify(previous.json)).toBe(200);
  expect(previous.json?.result?.key).toBe('arrow_up');
  await waitForTerminalOutput(page, 'REMOTE_CONTROL_CODES:27,91,65', { sessionId });

  const next = await sendHistory('next');
  expect(next.status, JSON.stringify(next.json)).toBe(200);
  expect(next.json?.result?.key).toBe('arrow_down');
  await waitForTerminalOutput(page, 'REMOTE_CONTROL_CODES:27,91,66', { sessionId });
});

// ── Identity-first claim entry, one saved request, deliberate ceremony ───────────────────────────

test('mobile claim trusts a live identity at a stale claim URL and creates no pairing request', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const localBase = getBaseURL();
  const claimRequests = trackClaimRequests(page);
  await page.route('**/api/auth/me', (route) => route.fulfill(jsonBody({
    auth: {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device-stale-claim',
      tokenLabel: 'Owner iPhone',
      scopes: ['read', 'respond'],
      source: 'device-token',
    },
  })));
  // The dashboard is not this test's subject: stub /m/ so the assertion proves the CLAIM page's own
  // decision (a fixed dashboard navigation) rather than the app's boot traffic.
  await page.route((url) => url.pathname === '/m/', (route) => route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: '<!doctype html><title>dashboard stub</title>',
  }));

  await page.goto(`${localBase}/m/claim?auto=1`, { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(/\/m\/#status$/);

  await page.goto(`${localBase}/m/claim?reason=missing_token`, { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(/\/m\/#status$/);

  expect(claimRequests.creates).toEqual([]);
  expect(claimRequests.polls).toEqual([]);
});

test('mobile claim keeps one saved request across an interrupted poll', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const localBase = getBaseURL();
  const claimRequests = trackClaimRequests(page);
  let polls = 0;
  await page.route('**/api/auth/me', (route) => route.fulfill(jsonBody({ error: 'unauthorized', auth_error: 'missing_token' }, 401)));
  await page.route('**/api/auth/pairing-requests', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await route.fulfill(jsonBody({
      ok: true,
      request: {
        id: 'pair_interrupted_1',
        code: '314159',
        label: 'iPhone Safari',
        scopes: ['read', 'respond'],
        origin: localBase,
        status: 'pending',
        expires_at: Date.now() + 600000,
      },
      secret: 'pair_secret_interrupted_1',
    }));
  });
  // The recovered poll is held on an explicit promise barrier: the test never races the browser's
  // own jitter timer, and the interrupted state is asserted while the recovery is still in flight.
  let releaseRecovery;
  const recoveryHeld = new Promise((resolve) => { releaseRecovery = resolve; });
  // The retry that follows the interruption is held on its own explicit barrier: the second poll is
  // known to have STARTED (so the >= 2 assertion never races the browser's jitter timer), and the
  // recovery response is only released when the test says so.
  let markSecondPollStarted;
  const secondPollStarted = new Promise((resolve) => { markSecondPollStarted = resolve; });
  await page.route('**/api/auth/pairing-requests/*/poll', async (route) => {
    polls += 1;
    if (polls === 1) {
      await route.abort('failed');
      return;
    }
    markSecondPollStarted();
    await recoveryHeld;
    await route.fulfill(jsonBody({
      ok: true,
      status: 'pending',
      request: {
        id: 'pair_interrupted_1',
        code: '314159',
        origin: localBase,
        status: 'pending',
        expires_at: Date.now() + 600000,
      },
    }));
  });

  await page.goto(`${localBase}/m/claim?reason=missing_token`, { waitUntil: 'domcontentloaded' });
  await page.locator('#claim-action').click();
  await expect(page.locator('#claim-summary')).toContainText('314159');
  await expect(page.locator('#claim-status')).toContainText('Connection interrupted. Your approval request is saved.');
  // The approval code survives the interruption: it is the same request, not a new one.
  await expect(page.locator('#claim-summary')).toContainText('314159');
  await expect(page.locator('#claim-summary')).toContainText('Approval code:');
  try {
    await secondPollStarted;
    expect(claimRequests.polls.length).toBeGreaterThanOrEqual(2);
    expect(new Set(claimRequests.polls)).toEqual(new Set(['/api/auth/pairing-requests/pair_interrupted_1/poll']));
  } finally {
    // Never strand the held route, whatever the assertions above did.
    releaseRecovery();
  }
  await expect(page.locator('#claim-status')).toContainText('Waiting for approval');
  await expect(page.locator('#claim-summary')).toContainText('314159');

  expect(claimRequests.creates).toHaveLength(1);
  expect(new Set(claimRequests.polls)).toEqual(new Set(['/api/auth/pairing-requests/pair_interrupted_1/poll']));
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('ctm.mobile.pendingPairingRequest') || 'null'));
  expect(saved && saved.id).toBe('pair_interrupted_1');
});

test('mobile claim keeps connection details behind an accessible disclosure at 320px and 390px', async ({ page }) => {
  const localBase = getBaseURL();
  await page.route('**/api/auth/me', (route) => route.fulfill(jsonBody({ error: 'unauthorized', auth_error: 'missing_token' }, 401)));
  await page.route('**/api/phone/health', (route) => route.fulfill(jsonBody({
    ok: true,
    level: 'ok',
    state: 'ready',
    title: 'Phone ready',
    current_origin: localBase,
    message: 'Ready.',
  })));

  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 720 });
    await page.goto(`${localBase}/m/claim?reason=missing_token`, { waitUntil: 'domcontentloaded' });

    const details = page.locator('#claim-details');
    await expect(details).toBeVisible();
    await expect(details.locator('summary')).toHaveText('Connection details');
    // Secondary information only: a "ready" health row never becomes the sign-in verdict.
    await expect(page.locator('#claim-status')).toContainText('not paired with this CTM URL');
    await expect(page.locator('#claim-status')).not.toContainText('Phone ready');

    await details.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(details).toHaveAttribute('open', '');
    await expect(page.locator('#claim-details-value')).toContainText('Ready.');

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${width}px must not scroll horizontally`).toBeLessThanOrEqual(1);
  }
});

test('mobile claim runs the deliberate passkey ceremony for a complete claim link at 320px', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const localBase = getBaseURL();
  await installPublicTunnelProxy(page, { localBase, publicOrigin: PUBLIC_ORIGIN });
  await installVirtualPasskeyAuthenticator(page);

  // A label no earlier test in this file registered: reusing one makes the server answer mode
  // 'recover', and a browser context with no such credential hangs on navigator.credentials.get.
  const claim = await createClaim(localBase, PUBLIC_ORIGIN, 'Narrow Viewport Phone');
  const claimUrl = new URL(claim.claimUrl);

  await page.goto(`${PUBLIC_ORIGIN}${claimUrl.pathname}${claimUrl.search}`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#claim-status')).toContainText('Verify your passkey once');
  await expect(page.locator('#claim-action')).toHaveText('Verify & Pair');
  await expect(page.locator('#claim-action')).toBeEnabled();
  await page.locator('#claim-action').click();
  await expect(page).toHaveURL(new RegExp(`${PUBLIC_ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/m/#status$`));
});

// ── Shared phone/desktop recovery adapters ───────────────────────────────────────────────────────
// The contract these two cases pin: an ambiguous auth signal (a 4004 socket close, or a 401 action)
// is resolved by ONE fresh raw `/api/auth/me` read, and it never becomes an automatic logout, a
// re-pair or a navigation unless that read says the credential really is refused.
async function installLivePhoneApi(page) {
  const posts = [];
  const instanceId = 'ctm_render_fixture';
  // ONE identity object, shaped like the server's: `/api/auth/identity` is the JOINED read the private
  // scope requires (principal + manifest in one body, manifest.instanceId === manifest.identity.instanceId,
  // see public/js/private-state-scope.js runPreparation), `/api/auth/me` is the RAW verification read.
  const identity = {
    authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'device-wp2',
    tokenLabel: 'Owner iPhone', scopes: ['read', 'respond'],
  };
  const manifest = { ok: true, instanceId, identity: { instanceId } };
  let refusal = '';
  let rawReads = 0;
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    try { posts.push(new URL(request.url()).pathname); } catch { /* ignore malformed */ }
  });
  // Least specific first: Playwright consults handlers in reverse registration order, so the
  // catch-all must be registered before the endpoints whose answer the app's decision depends on.
  await page.route('**/api/**', (route) => route.fulfill(jsonBody({})));
  await page.route('**/api/auth/ws-ticket', (route) => route.fulfill(jsonBody({ ok: true, ticket: 'wp2-ticket' })));
  await page.route('**/api/auth/me', (route) => {           // the RAW verification read only
    rawReads += 1;
    return refusal
      ? route.fulfill(jsonBody({ error: 'unauthorized', auth_error: refusal }, 401))
      : route.fulfill(jsonBody({ auth: identity }));
  });
  await page.route('**/api/auth/identity', (route) => (refusal
    ? route.fulfill(jsonBody({ error: 'unauthorized', auth_error: refusal }, 401))
    : route.fulfill(jsonBody({ auth: identity, manifest }))));
  await page.route('**/api/instance/manifest', (route) => route.fulfill(jsonBody(manifest)));
  return {
    posts,
    identity,
    manifest,
    rawIdentityReadCount: () => rawReads,
    // An EXPLICIT refusal, set by a test only after the socket is connected and before it closes: the
    // startup joined identity is then never refused by accident.
    refuseIdentity: (code = 'device_token_revoked') => { refusal = code; },
  };
}

test('a 4004 socket close with a live identity re-reads identity and never logs out or re-pairs', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const localBase = getBaseURL();
  const api = await installLivePhoneApi(page);
  const sockets = [];
  await page.routeWebSocket(/^wss?:\/\//, (socket) => { sockets.push(socket); });

  await page.goto(`${localBase}/m/#status`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#connection-chip')).not.toHaveText('');
  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  const readsBeforeClose = api.rawIdentityReadCount();

  // The server's auth close: code 4004 with human text in the reason (the app understood only 4001).
  for (const socket of sockets) await socket.close({ code: 4004, reason: 'Device token revoked' });

  // Causal barrier: the existing coordinator owns retry, so its replacement socket is up before any
  // verdict assertion is made (a bare counter increment would race the identity response).
  await expect.poll(() => sockets.length).toBeGreaterThan(1);
  // Under this controlled fixture the ambiguous close costs exactly ONE fresh RAW identity read.
  expect(api.rawIdentityReadCount()).toBe(readsBeforeClose + 1);
  // The live identity is never turned into an automatic logout, a re-pair or a navigation.
  expect(api.posts.filter((pathname) => pathname === '/api/auth/logout-local')).toEqual([]);
  expect(api.posts.filter((pathname) => pathname === '/api/auth/pairing-requests')).toEqual([]);
  expect(new URL(page.url()).pathname).toBe('/m/');
  expect(new URL(page.url()).search).toBe('');
});

test('a 4004 close whose raw identity is refused still does not POST logout-local', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const localBase = getBaseURL();
  const api = await installLivePhoneApi(page);
  const sockets = [];
  await page.routeWebSocket(/^wss?:\/\//, (socket) => { sockets.push(socket); });

  await page.goto(`${localBase}/m/#status`, { waitUntil: 'domcontentloaded' });
  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  const readsBeforeClose = api.rawIdentityReadCount();
  // This credential really is revoked: the refusal is armed only now, after the socket is up.
  api.refuseIdentity();

  for (const socket of sockets) await socket.close({ code: 4004, reason: 'Device token revoked' });
  // Barrier: the close is resolved by ONE fresh RAW identity read before anything is asserted.
  await expect.poll(() => api.rawIdentityReadCount()).toBeGreaterThan(readsBeforeClose);
  await expect(page).toHaveURL(/\/m\/claim\?reason=/);
  expect(api.posts.filter((pathname) => pathname === '/api/auth/logout-local')).toEqual([]);
  expect(api.posts.filter((pathname) => pathname === '/api/auth/pairing-requests')).toEqual([]);
});

test('More → Transport details renders the bounded recovery trace as text', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const localBase = getBaseURL();
  // A hostile stored record: the allowlist must drop it, and the renderer must never interpolate HTML.
  await page.addInitScript(() => {
    try {
      window.sessionStorage.setItem('ctm.authRecoveryTrace.v1', JSON.stringify([{
        v: 1, at: Date.now(), event: 'identity', phase: 'dashboard',
        lastKnownInstanceId: '<img src=x onerror="window.__ctmTraceInjected=1">',
        assetVersion: '<script>window.__ctmTraceInjected=1</script>',
      }]));
    } catch { /* storage may be unavailable in this context */ }
  });
  await installLivePhoneApi(page);

  await page.goto(`${localBase}/m/#more`, { waitUntil: 'domcontentloaded' });
  const details = page.locator('#more-auth-trace');
  await expect(details.locator('summary')).toHaveText('Auth recovery trace');
  await details.locator('summary').click();
  await expect(details.locator('#more-auth-trace-body')).not.toBeEmpty();
  const injected = await page.evaluate(() => ({ flag: window.__ctmTraceInjected, html: document.getElementById('more-auth-trace-body')?.innerHTML || '' }));
  expect(injected.flag).toBeUndefined();
  expect(injected.html).not.toContain('<img');
  expect(injected.html).not.toContain('onerror');
});

test('the phone trace keeps the verified WS hello instance and never a health value', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const localBase = getBaseURL();
  const api = await installLivePhoneApi(page);
  // The reachability lane answers with its own instance label: it is NOT identity and must never be
  // accepted as one (the canary below would show up in the trace if it were).
  await page.route('**/api/remote/status', (route) => route.fulfill(jsonBody({
    ok: true, connected: true, instance: { id: 'ctm-health-canary-9f3a' },
  })));
  await page.routeWebSocket(/^wss?:\/\//, (socket) => {
    // The real server hello, matching the manifest instance this page's private scope prepared.
    socket.send(JSON.stringify({
      type: 'hello',
      instance: { instanceId: 'ctm_render_fixture' },
      terminalProtocol: 2,
      appVersion: { version: 'render', terminalProtocol: 2, assetEpoch: 'render-epoch', assets: { mobile: 'render' } },
    }));
  });

  await page.goto(`${localBase}/m/#status`, { waitUntil: 'domcontentloaded' });
  const readTrace = () => page.evaluate(() => {
    try { return JSON.parse(window.sessionStorage.getItem('ctm.authRecoveryTrace.v1') || '[]'); } catch { return []; }
  });
  // The verified hello is the ONLY thing that may put an instance label in the trace…
  await expect.poll(async () => {
    const records = await readTrace();
    return records.filter((record) => record.lastKnownInstanceId === 'ctm_render_fixture').length;
  }).toBeGreaterThan(0);
  const records = await readTrace();
  // …the health canary appears nowhere in it, whatever the app did later.
  expect(JSON.stringify(records)).not.toContain('ctm-health-canary-9f3a');
  expect(api.posts.filter((pathname) => pathname === '/api/auth/logout-local')).toEqual([]);
});
