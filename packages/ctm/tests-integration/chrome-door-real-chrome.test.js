'use strict';

// The chrome-door
// executor against a REAL Chrome — a disposable profile on this box, driven through the REAL `npx -y
// chrome-devtools-mcp@1.13.0 --autoConnect --userDataDir <dir>` client the door ships with.
//
// It NEVER touches the owner's Chrome or profile: the browser is launched by THIS test with its own
// `--user-data-dir` (a fresh mkdtemp), the test kills only the PID it started, and the temp dir is
// removed. It skips with a printed reason when no Chrome binary is present.
//
//   The live `tools/list` names equal TOOL_TIERS ∪ REFUSED_LIVE;
//          `new_page` on origin A is owned; `take_snapshot` comes back wrapped in the envelope;
//          `take_screenshot` returns an `image` block, jpeg, under 1 MiB; `click` on A is allowed;
//          after the page follows its link to B, `click` is refused `chrome_origin_required` while
//          `take_snapshot` still works; a tab opened directly over CDP (never through the executor)
//          is absent from the session's `list_pages` and refused by id.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { waitFor } = require('../../../tools/wait-for');
const { CHROME_KEYCHAIN_SAFE_ARGS } = require('@memda/shared/chrome-keychain-args');
const access = require('../lib/hub-bridge-access');
const hubBridgeMcp = require('../lib/hub-bridge-mcp');
const policy = require('../lib/chrome-door/policy');
const { createChromeExecutor, STATUS_GATE_EXEMPT } = require('../lib/chrome-door/executor');
const { chromeStatus } = require('../lib/chrome-door/status');

const SERVER = 'chrome-devtools';
const MACHINE = 'real-chrome-host';
const CALLER = 'real-chrome-caller';
const MCP_VERSION = policy.CHROME_DEVTOOLS_MCP_VERSION;

// The door's client is `npx -y chrome-devtools-mcp@<pin>`: on a COLD npm cache the first connect
// resolves and installs the package over the network, which the module's shipped 15 s bound can lose.
// Named rather than inlined because it is an injected dependency of THIS test's own client — it
// raises the shipped bound instead of shrinking a deadline to make an assertion pass.
const CONNECT_BOUND_MS = 60_000;

// A freshly launched Chrome pays a ONE-TIME cost on the first navigation to a real http origin (an
// `about:blank` tab does not pay it); measured on this box under load (~70) it is ~24.5 s — past the
// pinned client's shipped 10 s `new_page` navigation default (`chrome-devtools-mcp`'s optional
// `timeout` arg, `out/Default/gen/src/tools/pages.js`), and level with this door's own 25 s call
// deadline (`lib/chrome-door/policy.js` CALL_DEADLINE_MS). The test therefore pays that cost on a
// throwaway tab FIRST, through the SAME pinned client, so the door's real calls below are not a
// verdict on the host. Named, like CONNECT_BOUND_MS, because it bounds an injected client call
// and is raised deliberately.
const PAGE_WARMUP_BOUND_MS = 60_000;

/**
 * SIGKILL the disposable browser and wait for the process to really EXIT (`waitFor` on the exit
 * status the child reports) — a bare kill would leave the profile dir to be removed under a live
 * process, and an orphan Chrome is the one thing this test must never leave behind.
 */
async function stopChrome(child) {
  if (!child) return;
  if (child.exitCode !== null || child.signalCode !== null) return; // already reaped
  try { child.kill('SIGKILL'); } catch { /* expected: the process is already gone */ }
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, {
    intervalMs: 25, label: 'the disposable Chrome process exits',
  });
}

/**
 * env `CHROME_DOOR_TEST_CHROME`, else the newest `~/.cache/puppeteer/chrome/*\/chrome-*\/*` binary on
 * this box, else null.
 *
 * The runner sandboxes `HOME` (a per-run temp dir), so `os.homedir()` alone finds nothing; the real
 * home comes from `CTM_TEST_REAL_HOME` when the launcher sets it, else `os.userInfo().homedir`
 * (read from the passwd database, not from the environment).
 */
function chromeRoots() {
  const roots = [];
  for (const home of [process.env.CTM_TEST_REAL_HOME, safeUserHome(), os.homedir()]) {
    if (!home) continue;
    const root = path.join(home, '.cache', 'puppeteer', 'chrome');
    if (!roots.includes(root)) roots.push(root);
  }
  return roots;
}

function safeUserHome() {
  try {
    return os.userInfo().homedir;
  } catch {
    return ''; // expected: no passwd entry in a stripped container — the other roots still apply
  }
}

function findChrome() {
  const explicit = process.env.CHROME_DOOR_TEST_CHROME;
  if (explicit) return fs.existsSync(explicit) ? explicit : null;
  const versionKey = (name) => {
    const match = /-(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(name);
    return match ? match.slice(1).map(Number) : [0, 0, 0, 0];
  };
  const candidates = [];
  for (const root of chromeRoots()) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(root);
    } catch {
      continue; // expected: no puppeteer cache under this home
    }
    for (const dir of dirs) {
      let inner = [];
      try {
        inner = fs.readdirSync(path.join(root, dir));
      } catch {
        continue; // expected: a half-removed cache dir
      }
      for (const flavor of inner) {
        const candidate = path.join(root, dir, flavor, 'chrome');
        if (fs.existsSync(candidate)) candidates.push(candidate);
      }
    }
  }
  if (!candidates.length) return null;
  return candidates.sort((a, b) => {
    const va = versionKey(path.basename(path.dirname(path.dirname(a))));
    const vb = versionKey(path.basename(path.dirname(path.dirname(b))));
    for (let i = 0; i < 4; i += 1) if (va[i] !== vb[i]) return va[i] - vb[i];
    return 0;
  }).pop();
}

/** Launch the disposable Chrome and wait for ITS DevToolsActivePort (a stale file is removed). */
async function launchChrome(chrome, userDataDir) {
  const args = [
    ...CHROME_KEYCHAIN_SAFE_ARGS,
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
  ];
  const child = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.resume();
  let stderr = '';
  child.stderr.on('data', (data) => { stderr += data.toString(); });
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const startedAt = Date.now();
  // Poll the ONE fact that says the browser is up, with `waitFor`
  // (bounded by this file's hang guard), instead of a hand-rolled busy-wait over a sleep. A file
  // older than this launch is stale — it is removed and the poll simply carries on.
  let port = 0;
  const ready = () => {
    try {
      if (!fs.existsSync(portFile)) return false;
      if (fs.statSync(portFile).mtimeMs < startedAt - 50) {
        fs.unlinkSync(portFile); // stale: a profile dir reused after a crashed run
        return false;
      }
      port = Number.parseInt(fs.readFileSync(portFile, 'utf8').split('\n')[0].trim(), 10);
      return port > 0;
    } catch {
      return false; // expected: the browser is mid-write — a half-written or vanished file is "not yet"
    }
  };
  try {
    await waitFor(ready, { intervalMs: 100, label: `Chrome writes ${path.basename(portFile)}` });
  } catch (error) {
    await stopChrome(child);
    throw new Error(`DevToolsActivePort never appeared in ${userDataDir}\n${stderr.slice(0, 2000)}`, { cause: error });
  }
  return { child, port };
}

/** A tiny origin serving one page. `body` is the HTML inside <body>. */
async function serveOrigin(body) {
  // Bind 0 and read the port back instead of `pickPort()`. `pickPort()` probed a number out of
  // this fixture's shared leased band and then released the probe that held it, so the number sat idle
  // between being obtained and being used -- exactly the window H-8 forbids. Binding 0 keeps the
  // port ours from the first instant; the page title reads the live server's own address.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>origin ${server.address().port}</title></head><body>${body}</body></html>`);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    async close() {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Page A links to B, so the ONLY way the page reaches B is by following the link (a real click). */
const linkBody = (toOrigin) => `<h1>Origin A</h1><a id="to-b" href="${toOrigin}/">go to B</a>`;

function textOf(outcome) {
  return (outcome.content || [])
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text || '')
    .join('\n');
}

function unwrap(text) {
  const match = /^<page-content[^>]*>([\s\S]*)<\/page-content>$/.exec(String(text));
  return match ? match[1] : String(text);
}

/** The first link's `uid` in a take_snapshot tree. */
function firstLinkUid(snapshotText) {
  const lines = String(snapshotText).split('\n');
  for (const line of lines) {
    const match = /uid=([A-Za-z0-9_-]+)\s+link\b/.exec(line);
    if (match) return match[1];
  }
  return null;
}

/** Minimal raw CDP over the browser websocket (node >= 22 has a global WebSocket). */
class Cdp {
  static async attach(port) {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`);
    const json = await response.json();
    const cdp = new Cdp(json.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      cdp.ws = new WebSocket(cdp.wsUrl);
      cdp.ws.onopen = () => resolve();
      cdp.ws.onerror = () => reject(new Error('CDP websocket error'));
      cdp.ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        const pending = cdp.pending.get(message.id);
        if (!pending) return;
        cdp.pending.delete(message.id);
        if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
        else pending.resolve(message.result);
      };
    });
    cdp.pending = new Map();
    cdp.seq = 0;
    return cdp;
  }

  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.seq = 0;
    this.pending = new Map();
  }

  send(method, params = {}) {
    const id = (this.seq += 1);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

const CHROME = findChrome();

test('the door drives a real disposable Chrome end to end', {
  skip: CHROME ? false : 'no Chrome binary found — set CHROME_DOOR_TEST_CHROME or install puppeteer\'s Chrome',
  timeout: 300000,
}, async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-chrome-door-real-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-chrome-door-real-data-'));
  // The dev/test profile pin, declared where the profile is launched. The executor
  // built below reads it through its default status probe (lib/chrome-door/status.js), and the probe
  // is what tells the door this profile's remote debugging is ON — without it the door answers
  // `chrome_remote_debugging_off`, which is the correct answer for a profile nobody has enabled.
  const previousUserDataDir = process.env.CTM_CHROME_USER_DATA_DIR;
  process.env.CTM_CHROME_USER_DATA_DIR = userDataDir;
  let chromeChild = null;
  let cdp = null;
  let originA = null;
  let originB = null;
  try {
    originB = await serveOrigin('<h1>Origin B</h1>');
    originA = await serveOrigin(linkBody(originB.origin));
    assert.notEqual(originA.port, originB.port, 'two distinct origins');

    const launched = await launchChrome(CHROME, userDataDir);
    chromeChild = launched.child;

    // The executor's `chrome-devtools` config: the door's own pinned command line.
    hubBridgeMcp.configure({
      connectTimeoutMs: CONNECT_BOUND_MS,
      serverConfigs: () => ({
        [SERVER]: {
          transport: 'stdio',
          command: 'npx',
          args: ['-y', `chrome-devtools-mcp@${MCP_VERSION}`, '--autoConnect', '--userDataDir', userDataDir],
        },
      }),
    });
    access._resetForTests();
    access.configure({ dataDir, now: () => Date.now() });
    const executor = createChromeExecutor({
      mcp: hubBridgeMcp,
      access,
      dataDir,
      isHost: () => true,
      // The REAL status probe, exactly what lib/hub-bridge-ops.js#chromeExecutorFor
      // supplies in production — so this test exercises the gate as shipped, against the disposable
      // Chrome it just launched (the env pin above is what makes the profile read as enabled).
      status: () => chromeStatus({ cache: null }),
    });

    // Pay Chrome's one-time first-http-navigation cost on a throwaway tab, through the SAME
    // pinned client, BEFORE any door call — otherwise the door's first real `new_page` loses to the
    // client's shipped 10 s navigation default on a loaded host and the test reports the host, not the
    // door. The tab is closed again so the page inventory below is exactly what the test expects.
    const warm = await hubBridgeMcp.callToolRaw(SERVER, 'new_page', { url: `${originA.origin}/`, timeout: PAGE_WARMUP_BOUND_MS });
    const warmId = policy.parseNewPageId(textOf(warm));
    if (warmId !== null) await hubBridgeMcp.callToolRaw(SERVER, 'close_page', { pageId: warmId });

    // (1) the live tools/list is exactly the frozen table plus the refused-but-live names.
    const live = await hubBridgeMcp.listTools(SERVER);
    const liveNames = live.map((tool) => tool.name).sort();
    const expected = [...policy.TOOL_TIERS.observe, ...policy.TOOL_TIERS.act, ...policy.TOOL_TIERS.developer, ...policy.REFUSED_LIVE].sort();
    assert.deepEqual(liveNames, expected, 'the live 1.13.0 name set equals TOOL_TIERS ∪ REFUSED_LIVE');

    await access.grantGrants({
      machineId: MACHINE,
      callerSessionId: CALLER,
      tier: 'browser',
      ttlSec: 3600,
      mode: 'act',
      origins: [originA.origin],
    });

    // (2) new_page on A is ours.
    const opened = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: `${originA.origin}/` } });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const pageId = policy.parseNewPageId(unwrap(textOf(opened)));
    assert.equal(Number.isInteger(pageId), true, 'new_page told us which page is ours');

    // (3) take_snapshot is wrapped in the untrusted-content envelope. An observe-tier read is
    // never origin-CHECKED, but the envelope still names the page's real origin: the door reads
    // the page's url with its own `list_pages` before every page-scoped call.
    const snapshot = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_snapshot', args: { pageId } });
    assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
    const wrapped = textOf(snapshot);
    assert.match(wrapped, new RegExp(`^<page-content origin="${originA.origin}" page-id="${pageId}" trust="untrusted">`));
    assert.match(wrapped, /<\/page-content>$/);
    assert.match(wrapped, /Origin A/, 'the page text really is inside the envelope');

    // (4) take_screenshot is a real MCP image block, jpeg, under the 1 MiB lane cap.
    const shot = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_screenshot', args: { pageId } });
    assert.equal(shot.ok, true, JSON.stringify(shot));
    const image = (shot.content || []).find((block) => block.type === 'image');
    assert.ok(image, 'take_screenshot returned an image block');
    assert.equal(image.mimeType, 'image/jpeg');
    const imageBytes = Buffer.from(image.data, 'base64').length;
    assert.ok(imageBytes > 0 && imageBytes < 1024 * 1024, `jpeg ${imageBytes} bytes is under 1 MiB`);

    // (5) click on A is allowed (A is the granted origin). The link navigates the page to B.
    const linkUid = firstLinkUid(unwrap(wrapped));
    assert.ok(linkUid, 'the snapshot named the link uid');
    const clicked = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'click', args: { pageId, uid: linkUid } });
    assert.equal(clicked.ok, true, `click on the granted origin: ${JSON.stringify(clicked)}`);

    // (6) the page is now on B; observe still works, act refuses and names the origin. The wait runs
    // on `waitFor`'s default hang guard — a real deadline here would itself be a timing verdict.
    await waitFor(async () => {
      const listed = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'list_pages', args: {} });
      return unwrap(textOf(listed)).includes(originB.origin);
    }, { intervalMs: 200, label: 'the page followed its link to origin B' });

    const refused = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'click', args: { pageId, uid: linkUid } });
    assert.equal(refused.ok, false, 'click on the drifted origin is refused');
    assert.equal(refused.error.code, 'chrome_origin_required');
    assert.equal(refused.error.origin, originB.origin);

    const stillObserving = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_snapshot', args: { pageId } });
    assert.equal(stillObserving.ok, true, 'observe still works on the drifted page');

    // (7) a tab opened DIRECTLY over CDP (never through the executor) is invisible to the session.
    cdp = await Cdp.attach(launched.port);
    await cdp.send('Target.createTarget', { url: `${originB.origin}/?owner-tab=1` });
    const raw = hubBridgeMcp.callToolRaw(SERVER, 'list_pages', {});
    const allRows = policy.parseListPages(textOf({ content: (await raw).content }));
    assert.ok(allRows.length >= 2, `the owner tab exists on the wire (${allRows.length} pages)`);

    const mine = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'list_pages', args: {} });
    const myRows = policy.parseListPages(unwrap(textOf(mine)));
    assert.deepEqual(myRows.map((row) => row.pageId), [pageId], 'only our own page is listed');

    const stranger = allRows.find((row) => row.pageId !== pageId);
    assert.ok(stranger, 'there is a page we do not own');
    const refusedById = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_snapshot', args: { pageId: stranger.pageId } });
    assert.equal(refusedById.ok, false, "the owner's tab is refused by id");
    assert.equal(refusedById.error.code, 'chrome_page_not_owned');
  } finally {
    if (previousUserDataDir === undefined) delete process.env.CTM_CHROME_USER_DATA_DIR;
    else process.env.CTM_CHROME_USER_DATA_DIR = previousUserDataDir;
    if (cdp) cdp.close();
    await hubBridgeMcp.closeAll();
    if (originA) await originA.close();
    if (originB) await originB.close();
    await stopChrome(chromeChild); // kill AND wait for the exit, before the profile dir is removed
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the status probe sees a real disposable Chrome, and the door refuses once it is gone', {
  skip: CHROME ? false : 'no Chrome binary found — set CHROME_DOOR_TEST_CHROME or install puppeteer\'s Chrome',
  // No per-test `timeout:`: the tier's hang guard owns this test, so a
  // slow host surfaces as a named hang rather than as a load verdict from a cap below the guard.
  // Nothing here waits on a duration — the Chrome launch waits on DevToolsActivePort (launchChrome's
  // own waitFor) and the kill waits on the child's real exit.
}, async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-chrome-door-status-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-chrome-door-status-data-'));
  let chromeChild = null;
  // CTM_CHROME_USER_DATA_DIR is the dev/test profile pin — it is what makes this a profile
  // whose remote debugging is ON by construction, so the probe has no owner toggle to read.
  const env = { CTM_CHROME_USER_DATA_DIR: userDataDir };
  // `cache: null` disables the 5 s memo, so each assertion below is a FRESH probe of the process state
  // the test just changed — never a cached answer from before the kill.
  const probe = () => chromeStatus({ platform: process.platform, env, cache: null });
  try {
    const launched = await launchChrome(CHROME, userDataDir);
    chromeChild = launched.child;

    const up = await probe();
    assert.equal(up.userDataDir, userDataDir, 'the override IS the profile dir');
    assert.equal(up.userEnabled, true, 'a CTM-launched --remote-debugging-port profile is enabled');
    assert.equal(up.port, launched.port, 'the port is line 1 of DevToolsActivePort');
    assert.equal(up.listening, true, 'the real Chrome is listening on that loopback port');

    // The executor reads the SAME probe; `list_pages` is the one tool exempt from its gate (the
    // package lists tools with no Chrome at all, and the door needs the page table before deciding).
    assert.equal(STATUS_GATE_EXEMPT.has('list_pages'), true);

    await stopChrome(chromeChild);
    chromeChild = null;

    // The FILE survives the kill — its port is stale, so only the LISTEN probe can tell the truth.
    assert.equal(fs.existsSync(path.join(userDataDir, 'DevToolsActivePort')), true, 'the stale file remains');
    const down = await probe();
    assert.equal(down.port, launched.port, 'the stale file still names the port');
    assert.equal(down.listening, false, 'nothing is listening once Chrome is gone');

    // …and a door call on the host says so in the door's own vocabulary, without touching the client.
    const executor = createChromeExecutor({
      mcp: hubBridgeMcp,
      access,
      dataDir,
      isHost: () => true,
      status: probe,
    });
    const refused = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: 'about:blank' } });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.error.code, 'chrome_not_running');
  } finally {
    await stopChrome(chromeChild); // kill AND wait for the exit, before the profile dir is removed
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
