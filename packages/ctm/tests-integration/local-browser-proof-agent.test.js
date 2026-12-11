'use strict';

// The conditions under test.
// These prove REFUSAL with REAL processes against a REAL in-test http server — a curl spawned from
// this agent session, a detached-headless Chromium, and a curl under a fake "Memda" parent. The
// proof reads the kernel (this test runs on Linux; on other platforms the attribution half is not
// measured here, so each case skips with that reason — attributeLoopbackPeer itself supports darwin).
//
// The residual: an agent that deliberately starts a DETACHED browser with a scrubbed
// environment passes the loopback-attribution check. That is not what these tests do; every child here keeps its real parent
// chain, which is exactly what the check reads.

const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const test = require('node:test');

// A hermetic test child runs under a fake $HOME (tools/lib-test-env.js), so playwright's browser cache
// — resolved from $HOME — is empty even though the host has chromium. Resolve the real cache the way
// the OS user record does and export it BEFORE the first require('playwright') (the same idiom as
// tests-e2e/chrome-door-grant-card.test.js:117-131).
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

const {
  attributeLoopbackPeer,
  localBrowserVerdict,
  ctmProcessPids,
} = require('../lib/local-browser-proof');

const LINUX = process.platform === 'linux';
const LINUX_ONLY = LINUX ? false : `Attribution is proven with real processes on Linux only here (this host is ${process.platform})`;
const REFUSALS = new Set(['agent_marker', 'ctm_process', 'automation_browser', 'not_browser']);

/** A real loopback http server whose handler records attributeLoopbackPeer()/verdict for each hit. */
async function startProbeServer(makeOptions) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let payload;
    try {
      const options = (await makeOptions?.(req)) || {};
      const result = await attributeLoopbackPeer(req, options);
      const verdict = localBrowserVerdict(result.chain || [], options);
      payload = { result, verdict };
      seen.push(payload);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    } catch (error) {
      seen.push({ error: String((error && error.message) || error) });
      res.writeHead(500); res.end('error');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, port: server.address().port, url: `http://127.0.0.1:${server.address().port}/` };
}

async function stopServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

/** A real curl child of THIS process. `scrubbed` reproduces `env -i` (no inherited markers). */
function runCurl(url, { scrubbed = false } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-sS', '-o', '/dev/null', url];
    // The unscrubbed child is given an agent-session marker explicitly rather than relying on the
    // harness today exporting CTM_*: the condition is "a curl an agent session spawned", and pinning
    // the marker here keeps that condition true under any runner (the `env -i` case is the control).
    const child = scrubbed
      ? spawn('/usr/bin/env', ['-i', '/usr/bin/curl', ...args], { stdio: 'ignore' })
      : spawn('curl', args, { stdio: 'ignore', env: { ...process.env, CTM_SESSION_ID: 'lbp-agent-curl' } });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code));
  });
}

test('a real curl spawned from this agent session is refused (marker in its chain)', { skip: LINUX_ONLY }, async () => {
  const { server, seen, url } = await startProbeServer(() => ({ platform: 'linux' }));
  try {
    const code = await runCurl(url);
    assert.equal(code, 0, 'curl reached the server');
    assert.equal(seen.length, 1);
    const { result, verdict } = seen[0];
    assert.equal(result.ok, true, 'the lookup itself resolved a chain');
    assert.equal(result.chain[0].name, 'curl', 'the socket owner really is this curl child');
    assert.equal(result.chain[0].env, 'marker', 'the curl inherited the session markers');
    assert.equal(verdict.ok, false, `an agent curl is never admitted: ${JSON.stringify(verdict)}`);
    assert.ok(REFUSALS.has(verdict.reason), `refusal reason is one of ${[...REFUSALS]}: ${verdict.reason}`);
  } finally {
    await stopServer(server);
  }
});

test('an `env -i` (non-detached) curl is still refused — scrubbing its own env cannot escape the chain', { skip: LINUX_ONLY }, async () => {
  const { server, seen, url } = await startProbeServer(() => ({ platform: 'linux' }));
  try {
    const code = await runCurl(url, { scrubbed: true });
    assert.equal(code, 0, 'curl reached the server');
    assert.equal(seen.length, 1);
    const { result, verdict } = seen[0];
    assert.equal(result.ok, true, 'the lookup resolved a chain');
    // The curl's OWN environment is clean; the refusal comes from its parent chain (this node
    // session), so a scrub alone buys nothing (the detached shape is the only escape).
    assert.equal(result.chain[0].env, 'clean', 'the scrubbed curl itself carries no marker');
    assert.equal(verdict.ok, false, `a scrubbed, non-detached curl is still refused: ${JSON.stringify(verdict)}`);
    assert.ok(REFUSALS.has(verdict.reason), `refusal reason is one of ${[...REFUSALS]}: ${verdict.reason}`);
  } finally {
    await stopServer(server);
  }
});

test('ctmProcessPids wiring turns the agent curl into ctm_process', { skip: LINUX_ONLY }, async () => {
  const { server, seen, url } = await startProbeServer(async () => ({
    platform: 'linux',
    // The real shape: the server's own pid set (here, this process) is what the pid-set rule matches.
    ctmPids: await ctmProcessPids({ selfPid: process.pid, getSessionPids: () => [], getMemdaPid: () => 0 }),
  }));
  try {
    await runCurl(url);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].verdict, { ok: false, reason: 'ctm_process' });
  } finally {
    await stopServer(server);
  }
});

test('a curl under a fake "Memda" parent is refused as ctm_process', { skip: LINUX_ONLY }, async () => {
  let memdaPid = 0;
  const { server, seen, url } = await startProbeServer(async () => ({
    platform: 'linux',
    ctmPids: new Set([memdaPid]),
  }));
  try {
    // A real node child stands in for the Memda daemon and spawns the curl itself; its pid is the
    // "Memda" pid. The curl's parent chain therefore names a pid CTM owns.
    const script = "const {execFile}=require('node:child_process');execFile('/usr/bin/curl',['-sS','-o','/dev/null',process.argv[1]],()=>{});";
    const fakeMemda = spawn(process.execPath, ['-e', script, url], { stdio: 'ignore' });
    memdaPid = fakeMemda.pid;
    assert.ok(Number.isInteger(memdaPid) && memdaPid > 0, 'the fake Memda pid exists');
    await once(fakeMemda, 'exit');
    // No sleep: the fake Memda's event loop stays alive on the execFile handle until curl exits, and
    // curl exits only after it has read the response — and the probe server records into `seen` before
    // it writes that response. So the exit event already orders the assertion after the request landed.
    assert.ok(seen.length >= 1, 'the fake Memda curl reached the server');
    assert.deepEqual(seen[0].verdict, { ok: false, reason: 'ctm_process' }, JSON.stringify(seen[0]));
    // And the helper names that pid when it is wired as the Memda pid.
    const pids = await ctmProcessPids({ getSessionPids: () => [], getMemdaPid: () => memdaPid });
    assert.ok(pids.has(memdaPid), 'ctmProcessPids includes the Memda pid');
  } finally {
    await stopServer(server);
    // The server pid is gone but memdaPid was a real, exited child; nothing to clean.
  }
});

test('a process whose exe is named like a browser but whose ancestor is the Memda pid is ctm_process', { skip: LINUX_ONLY }, async () => {
  // The impersonation shape: a COPY of curl (a symlink would not do — /proc/<pid>/exe resolves the
  // symlink, so readlink names /usr/bin/curl) named "chrome" under a tmp dir. It is NOT in the unit
  // test's reach because it depends on the real parent chain, so prove it here.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lbp-chrome-'));
  const fakeChrome = path.join(dir, 'chrome');
  fs.copyFileSync('/usr/bin/curl', fakeChrome);
  fs.chmodSync(fakeChrome, 0o755);
  let memdaPid = 0;
  const { server, seen, url } = await startProbeServer(async () => ({ platform: 'linux', ctmPids: new Set([memdaPid]) }));
  try {
    const script = "const {execFile}=require('node:child_process');execFile(process.argv[2],['-sS','-o','/dev/null',process.argv[1]],()=>{});";
    const fakeMemda = spawn(process.execPath, ['-e', script, url, fakeChrome], { stdio: 'ignore' });
    memdaPid = fakeMemda.pid;
    await once(fakeMemda, 'exit');
    // Same ordering as the fake-Memda curl above: exit implies the response was read, and the server
    // records before it writes the response, so no sleep is needed.
    assert.ok(seen.length >= 1, 'the impersonated browser reached the server');
    assert.equal(seen[0].result.chain[0].name, 'chrome', 'the socket owner is named chrome');
    assert.deepEqual(seen[0].verdict, { ok: false, reason: 'ctm_process' }, JSON.stringify(seen[0]));
  } finally {
    await stopServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a deadline that cannot be met yields timeout, and never admits', async () => {
  // A peer that NEVER answers: the darwin path awaits the injected run forever, so the call can only
  // end at its own deadline. The deadline here is the module's real default (500 ms) rather than a
  // shrunk literal — the timing ratchet forbids a shortened `timeoutMs:` in this tier, and the
  // condition under test (a deadline that cannot be met) is identical either way.
  const result = await attributeLoopbackPeer(
    { headers: { host: '127.0.0.1:3456' }, socket: { remoteAddress: '127.0.0.1', remotePort: 1234, localPort: 3456 } },
    { platform: 'darwin', execFileImpl: () => new Promise(() => {}) },
  );
  assert.deepEqual(result, { ok: false, reason: 'timeout' });
  assert.equal(localBrowserVerdict(result.chain || [], { ctmPids: new Set() }).ok, false, 'the verdict path never admits on a timeout');
});

// ── a real headless Chromium (Playwright bundled) is refused ─────────────────────────────────────
test('a real headless Chromium is refused (automation_browser / agent_marker / ctm_process)', { skip: LINUX_ONLY }, async (t) => {
  let playwright = null;
  ensureBrowserCache();
  try { playwright = require('playwright'); } catch (error) {
    t.skip(`playwright is not installed: ${(error && error.message) || error}`);
    return;
  }
  try {
    if (!fs.existsSync(playwright.chromium.executablePath())) {
      t.skip(`chromium executable missing: ${playwright.chromium.executablePath()}`);
      return;
    }
  } catch (error) {
    t.skip(`playwright executablePath() threw: ${(error && error.message) || error}`);
    return;
  }
  const { server, seen, url } = await startProbeServer(() => ({ platform: 'linux' }));
  let browser = null;
  try {
    browser = await playwright.chromium.launch({ headless: true });
    const page = await browser.newPage();
    // `waitUntil: 'load'` resolves only after the browser has read the response, and the probe server
    // records into `seen` before it writes that response — so there is nothing to sleep for here.
    await page.goto(url, { waitUntil: 'load', timeout: 30_000 }).catch(() => {});
    assert.ok(seen.length >= 1, 'the headless browser reached the server');
    const refused = seen.some(({ verdict }) => verdict.ok === false);
    assert.ok(refused, `every headless-browser hit is refused: ${JSON.stringify(seen.map((s) => s.verdict))}`);
    for (const { verdict } of seen) {
      assert.equal(verdict.ok, false);
      assert.ok(REFUSALS.has(verdict.reason), `refusal reason is one of ${[...REFUSALS]}: ${verdict.reason}`);
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopServer(server);
  }
});
