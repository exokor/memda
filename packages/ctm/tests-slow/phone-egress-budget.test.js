'use strict';

// On-wire harness budgets for the phone scenarios.
// Boots the REAL server, drives an iPhone-13 Chromium through tests-e2e/phone-egress/proxy.js in
// forwarded mode (only that shape admits permessage-deflate), and asserts the on-wire
// budgets over the five scenarios, read from the proxy's /__ctl/snapshot marks:
//   list   90 s : HTTP+WS on-wire ≤ 1.5 MB/h  (≤ 37,500 B)
//   detail 120 s: HTTP+WS on-wire ≤ 12 MB/h   (≤ 400,000 B; sec-websocket-extensions includes permessage-deflate)
//   hidden 60 s : ≤ 0.1 MB/h after a 20 s grace (≤ 1,112 B over the last 40 s of the phase)
//   storm  40 s : HTTP bodies ≤ 20 KB per reconnect (≤ 102,400 B over the phase; 5 × /__ctl/drop-ws)
//   HTTP budgets count response BODIES; the HTTP/1.1 head is printed, not budgeted.
//   self-probe  : the server ledger's `self-probe` class grows ≤ 2 KB for one X-CTM-Self-Probe: 1 request
// Real time, no page.clock. Skips (clean, exit 0) ONLY when Playwright's chromium is not installed.
//
// TIER: this BENCH lives in tests-slow/, outside broad commit/fast/full selection. Run with
// `--slow` / `--tier slow`; the planner also explicitly qualifies a changed slow file once.
// Its verdict is real wall-clock
// egress over ~5.5 minutes of live phases. The printed `[phone-egress]` lines are raw performance
// data for a bench artifact; the byte budgets below stay exactly as they were so the measurement is
// comparable across runs. The helpers it drives (proxy.js / create.js / measure.js) stay in
// tests-e2e/phone-egress/ and are shared with that tier's normal tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startServer, pickPortNumber } = require('../tests/helpers/server-fixture');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

// Every wait below is bounded by this file's hang guard (tier budget x 0.9), never by a short
// literal deadline: a proxy or a phone list that is merely slow under host load is not a failure.
const HANG_GUARD_MS = hangGuardMsFor(__filename);

const PROXY = path.join(__dirname, '..', 'tests-e2e', 'phone-egress', 'proxy.js');
const PROXY_MODE = 'forwarded';

// On-wire budgets, expressed in bytes over each scenario's wall time.
const BUDGETS = {
  list: { ms: 90_000, bytes: 37_500, mbh: 1.5, label: 'list 90s (HTTP+WS on-wire)' },
  detail: { ms: 120_000, bytes: 400_000, mbh: 12, label: 'detail 120s (HTTP+WS on-wire, compressed)' },
  hidden: { ms: 40_000, bytes: 1_112, mbh: 0.1, label: 'hidden 40s tail (≤0.1 MB/h after 20s grace)' },
  storm: { ms: 40_000, bytes: 102_400, mbh: null, label: 'storm 40s (HTTP, 5 reconnects)' },
  selfProbe: { bytes: 2_048, label: 'self-probe (one request)' },
};

// A hermetic test child runs under a fake $HOME (tools/lib-test-env.js), so playwright's default
// browser cache — resolved from $HOME — is empty even though the host has chromium installed.
// tools/lib-test-env.js hands Puppeteer the real cache through PUPPETEER_CACHE_DIR for exactly this
// reason; playwright has no equivalent seam, so resolve it the same way it does (the OS user
// record is not shadowed by $HOME) and export it BEFORE the first require('playwright'). This is
// browser DISCOVERY, not a skip or a flag: the test still skips only when chromium is genuinely
// absent. The assignment is inside a function (this one), so it is not a module-top-level
// process.env mutation (tools/env-mutation-lint.js).
function ensureBrowserCache() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return;
  let home = process.env.CTM_TEST_REAL_HOME;
  if (!home) { try { home = os.userInfo().homedir; } catch { home = ''; } }
  if (!home) return;
  const candidate = process.platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'ms-playwright')
    : process.platform === 'win32' ? path.join(home, 'AppData', 'Local', 'ms-playwright')
      : path.join(home, '.cache', 'ms-playwright');
  if (fs.existsSync(candidate)) process.env.PLAYWRIGHT_BROWSERS_PATH = candidate;
}

// Playwright's chromium is optional in this environment. The ONLY skip is its absence.
function chromiumMissingReason() {
  ensureBrowserCache();
  let playwright;
  try { playwright = require('playwright'); } catch (err) { return `require('playwright') threw: ${err.message}`; }
  try {
    const exe = playwright.chromium.executablePath();
    return fs.existsSync(exe) ? null : `chromium executable missing: ${exe}`;
  } catch (err) {
    return `executablePath() threw: ${err.message}`;
  }
}

function rawRequest(port, requestPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: requestPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.once('error', reject);
    req.end();
  });
}

async function fetchSnapshot(port) {
  const res = await rawRequest(port, '/__ctl/snapshot');
  return JSON.parse(res.text);
}

function waitForProxy(port, child) {
  return waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`proxy on :${port} exited with ${child.exitCode} before listening`);
    try { await fetchSnapshot(port); return true; } catch { return false; /* expected: not listening yet */ }
  }, { intervalMs: 100, label: `proxy on :${port} listening` });
}

// Connection health is read DIRECTLY from the server (loopback owner auth), never through the
// proxy — a proxied read would itself be counted egress and pollute the ledger.
async function readHealth(serverPort) {
  const res = await rawRequest(serverPort, '/api/setup/connection-health', { headers: { host: `localhost:${serverPort}` } });
  assert.equal(res.status, 200, res.text.slice(0, 400));
  return JSON.parse(res.text);
}

async function clearHealthCache(serverPort) {
  const res = await rawRequest(serverPort, '/api/diagnostics/test/pairable-origins', { method: 'DELETE', headers: { host: `localhost:${serverPort}` } });
  assert.equal(res.status, 200, `cache reset refused: ${res.status} ${res.text.slice(0, 200)}`);
}

function markSnapshot(ledger, label) {
  const mark = ledger.marks.find((m) => m.label === label);
  assert.ok(mark, `proxy mark "${label}" missing (have ${ledger.marks.map((m) => m.label).join(', ')})`);
  return mark.snapshot;
}

// HTTP budgets compare BODY bytes: the proxy's `bytes` also carries the HTTP/1.1 head, which HTTP/2
// HPACK collapses on a real tunnel — see proxy.js add(). Heads are printed beside each line so the
// artifact stays visible.
const httpBytes = (snap) => Object.values(snap.http).reduce((sum, e) => sum + e.bodyBytes, 0);
const httpHeadBytes = (snap) => Object.values(snap.http).reduce((sum, e) => sum + (e.bytes - e.bodyBytes), 0);
const wsBytes = (snap) => (snap.ws.bytesOut || 0) + (snap.ws.bytesIn || 0);
const mbh = (bytes, ms) => (bytes * 3600) / (ms / 1000) / 1e6;

// Per-route HTTP byte delta between two marks, biggest first — this is the "dominant route" a
// failing budget is asked to name.
function classDelta(from, to) {
  const out = new Map();
  const addAll = (snap, sign) => {
    for (const [cls, e] of Object.entries(snap.http)) {
      const cur = out.get(cls) || { bytes: 0, requests: 0, status: {} };
      cur.bytes += sign * e.bodyBytes; cur.requests += sign * e.requests;
      for (const [code, n] of Object.entries(e.status || {})) cur.status[code] = (cur.status[code] || 0) + sign * n;
      out.set(cls, cur);
    }
  };
  addAll(from, -1); addAll(to, 1);
  return [...out.entries()].filter(([, v]) => v.bytes > 0 || v.requests > 0).sort((a, b) => b[1].bytes - a[1].bytes);
}
function topRoutes(ledger, from, to, n = 5) {
  const rows = classDelta(markSnapshot(ledger, from), markSnapshot(ledger, to)).slice(0, n);
  // Status mix per route (200 vs 304) is what tells a full-body re-read from a conditional hit.
  const mix = (v) => Object.entries(v.status).filter(([, n]) => n > 0).map(([code, n]) => `${code}×${n}`).join(',');
  return rows.length ? rows.map(([cls, v]) => `${cls}=${v.bytes}B/${v.requests}req[${mix(v)}]`).join(' ') : '(none)';
}

test('the five phone scenarios hold the on-wire budgets', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const listenPort = await pickPortNumber();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-phone-egress-'));
  let server;
  let proxy;
  t.after(async () => {
    // The proxy writes its ledger into dataDir every 5 s: wait for its exit before the rm, or the
    // directory walk can race a late write (ENOTEMPTY). The retry is the backstop for the same race
    // against the server's own late writers once stop() has returned.
    if (proxy && proxy.exitCode === null) {
      await new Promise((resolve) => { proxy.once('exit', resolve); try { proxy.kill('SIGKILL'); } catch { resolve(); } });
    }
    if (server) await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  server = await startServer({
    dataDir,
    env: (port, url) => {
      // A managed-tunnel-shaped host: lib/transport-security.js decides the tunnel egress class
      // from a `*.devtunnels.ms` suffix, so the synthetic origin keeps that public service suffix.
      const tunnelOrigin = `https://example-tunnel-${port}.usw2.devtunnels.ms`;
      return {
        CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
        // The browser thinks it is on localhost:<proxy>; the proxy rewrites Origin to the tunnel.
        CTM_ALLOWED_ORIGINS: `${url},${tunnelOrigin},http://localhost:${listenPort}`,
        CTM_AUTH_TEST_TOKENS: JSON.stringify({ [`phone-token-${port}`]: { label: 'test-phone', scopes: ['read'] } }),
        CTM_TEST_DIAGNOSTICS: '1',
        DEV_CTM_PORT: String(port),
      };
    },
  });
  const token = `phone-token-${server.port}`;

  proxy = spawn(process.execPath, [PROXY,
    '--listen', String(listenPort), '--upstream', String(server.port),
    '--mode', PROXY_MODE, '--bearer', token,
    '--ledger', path.join(dataDir, 'proxy-ledger.json'),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let proxyLog = '';
  proxy.stdout.on('data', (c) => { proxyLog += c.toString(); });
  proxy.stderr.on('data', (c) => { proxyLog += c.toString(); });
  await waitForProxy(listenPort, proxy);

  // --- pre-measurement identity proof: STOP if the bearer identity is refused ----
  const manifest = await rawRequest(listenPort, '/m/manifest.json');
  assert.equal(manifest.status, 200, `GET /m/manifest.json via proxy: ${manifest.status} ${manifest.text.slice(0, 300)}`);

  const { createSession } = require('../tests-e2e/phone-egress/create');
  const { runScenarios, T } = require('../tests-e2e/phone-egress/measure');

  const created = await createSession({ port: server.port, label: 'egress-spinner' });
  assert.equal(created.created, true, 'the spinner session must be created on the desktop socket');

  const playwright = require('playwright');
  const preCheck = await playwright.chromium.launch({ headless: true });
  try {
    const ctx = await preCheck.newContext({ ...playwright.devices['iPhone 13'], serviceWorkers: 'block' });
    const page = await ctx.newPage();
    await page.goto(`http://localhost:${listenPort}/m/`, { waitUntil: 'load' });
    let rendered = true;
    try {
      await page.getByText('egress-spinner').first().waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
    } catch {
      rendered = false;
      await page.screenshot({ path: path.join(dataDir, 'precheck-list.png') }).catch(() => {});
    }
    assert.ok(rendered, 'the phone list must render the egress-spinner session before measuring');
    await ctx.close();
  } finally {
    await preCheck.close();
  }

  // --- the five scenarios ------------------------------------------------------------------
  const measured = await runScenarios({ port: listenPort, outDir: dataDir });
  const ledger = await fetchSnapshot(listenPort);

  const list = { http: httpBytes(markSnapshot(ledger, 'list')) - httpBytes(markSnapshot(ledger, 'settle')), ws: wsBytes(markSnapshot(ledger, 'list')) - wsBytes(markSnapshot(ledger, 'settle')) };
  const detail = { http: httpBytes(markSnapshot(ledger, 'detail')) - httpBytes(markSnapshot(ledger, 'list')), ws: wsBytes(markSnapshot(ledger, 'detail')) - wsBytes(markSnapshot(ledger, 'list')) };
  const hiddenTail = { http: httpBytes(markSnapshot(ledger, 'hidden')) - httpBytes(markSnapshot(ledger, 'hidden-grace')), ws: wsBytes(markSnapshot(ledger, 'hidden')) - wsBytes(markSnapshot(ledger, 'hidden-grace')) };
  const storm = { http: httpBytes(markSnapshot(ledger, 'storm')) - httpBytes(markSnapshot(ledger, 'hidden')), heads: httpHeadBytes(markSnapshot(ledger, 'storm')) - httpHeadBytes(markSnapshot(ledger, 'hidden')) };
  const detailUpgrade = markSnapshot(ledger, 'detail').ws.lastUpgrade || {};

  const listTotal = list.http + list.ws;
  const detailTotal = detail.http + detail.ws;
  const hiddenTotal = hiddenTail.http + hiddenTail.ws;
  const lines = [
    `list    90s  http(bodies)=${list.http}B ws=${list.ws}B total=${listTotal}B  budget=${BUDGETS.list.bytes}B (${mbh(listTotal, BUDGETS.list.ms).toFixed(2)} MB/h ≤ 1.5)`,
    `detail  120s http(bodies)=${detail.http}B ws=${detail.ws}B total=${detailTotal}B budget=${BUDGETS.detail.bytes}B (${mbh(detailTotal, BUDGETS.detail.ms).toFixed(2)} MB/h ≤ 12) deflate=${detailUpgrade.extensions || 'none'}`,
    `hidden  40s  http(bodies)=${hiddenTail.http}B ws=${hiddenTail.ws}B total=${hiddenTotal}B budget=${BUDGETS.hidden.bytes}B (${mbh(hiddenTotal, BUDGETS.hidden.ms).toFixed(3)} MB/h ≤ 0.1, after 20s grace)`,
    `storm   40s  http(bodies)=${storm.http}B budget=${BUDGETS.storm.bytes}B (${(storm.http / 5).toFixed(0)} B/reconnect ≤ 20480); http/1.1 heads=${storm.heads}B (not budgeted: h2 HPACK on the real tunnel)`,
    `frames(top): ${Object.entries(measured.frames).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 5).map(([k, v]) => `${k}=${v.bytes}B×${v.n}`).join(' ')}`,
    `routes list:    ${topRoutes(ledger, 'settle', 'list')}`,
    `routes detail:  ${topRoutes(ledger, 'list', 'detail')}`,
    `routes storm:   ${topRoutes(ledger, 'hidden', 'storm', 8)}`,
  ];

  // --- self-probe: one X-CTM-Self-Probe: 1 request must add ≤ 2 KB to the ledger's class -----
  const selfProbeBytes = async () => {
    await clearHealthCache(server.port);
    const health = await readHealth(server.port);
    return Number(health?.tunnel_egress?.by_class?.['self-probe']?.bytes) || 0;
  };
  const probeBefore = await selfProbeBytes();
  const probeRes = await rawRequest(listenPort, '/m/manifest.json', { headers: { 'x-ctm-self-probe': '1' } });
  assert.equal(probeRes.status, 200, probeRes.text.slice(0, 300));
  const probeAfter = await selfProbeBytes();
  const probeDelta = probeAfter - probeBefore;
  lines.push(`self-probe   delta=${probeDelta}B budget=${BUDGETS.selfProbe.bytes}B (one X-CTM-Self-Probe request)`);

  for (const line of lines) console.log(`[phone-egress] ${line}`);

  assert.ok(listTotal <= BUDGETS.list.bytes, `list on-wire ${listTotal}B > ${BUDGETS.list.bytes}B`);
  assert.match(String(detailUpgrade.extensions || ''), /permessage-deflate/, `detail upgrade must negotiate deflate (got "${detailUpgrade.extensions}")`);
  assert.ok(detailTotal <= BUDGETS.detail.bytes, `detail on-wire ${detailTotal}B > ${BUDGETS.detail.bytes}B`);
  assert.ok(hiddenTotal <= BUDGETS.hidden.bytes, `hidden tail ${hiddenTotal}B > ${BUDGETS.hidden.bytes}B`);
  assert.ok(storm.http <= BUDGETS.storm.bytes, `storm HTTP ${storm.http}B > ${BUDGETS.storm.bytes}B`);
  assert.ok(probeDelta <= BUDGETS.selfProbe.bytes, `self-probe ${probeDelta}B > ${BUDGETS.selfProbe.bytes}B`);
});
