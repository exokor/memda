'use strict';

// The chrome-door HTTP surface — lib/api/chrome-door.js — driven through its OWN handlers.
// Integration (not unit) because every case writes and reads REAL token files in a mkdtemp data dir
// and asserts their modes (test hygiene H-3/H-7: no in-tree writes, no shared data dir). It binds no
// CTM port: the handlers are called directly with synthetic req/res objects, and the response seam is
// injected, exactly as lib/api/hub-bridge.js's own tests do. NEVER 3456/3457/3458, never the owner's
// Chrome. The ONE exception is the last case (`real`), which serves a throwaway page on an
// ephemeral 127.0.0.1:0 socket and runs the real capture runner + CLI against it.
// a HOST-LOCAL call succeeds against a stub executor.
// a BOX call reaches the host over the bridge lane and carries the TOKEN's session id.
// a wrong/missing token is 401 `chrome_token_invalid`; a `session` field in the body is
// IGNORED (identity is the capability file).
// the token file is 0600, the directory 0700, and `revoke` deletes the file.
// `CTM_CHROME_DOOR=0` -> `chrome_door_disabled` on every route.
// the lane error mapping: `hub_grant_required` -> `chrome_grant_required` (keeping
// `pendingId`), an unreachable hub -> `chrome_host_unreachable`, `hub_busy` -> `hub_busy`,
// and an executor code passes through with its `origin`/`arg` riders.
// a NON-loopback peer is refused with 401 `chrome_token_invalid` even holding a valid token.
// the local lane (`capture_page` / `browser_status`) is served by the async CLI runner, so
// the door never requires lib/local-browser/* — stubs here seat `runLocalCapture` /
// `runLocalStatus`, and the last case exercises the real runner end to end.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const chromeDoorApi = require('../lib/api/chrome-door');
const { createTokenStore } = require('../lib/chrome-door/tokens');
const localTools = require('../lib/chrome-door/local-tools');
// The REAL runner — only the last case uses it (every other case seats its own stub).
const localCaptureRunner = require('../lib/chrome-door/local-capture-runner');
// The provenance primitive the door's inner gate reads (a plugin/relay-ingress-marked socket
// is never loopback).
const { isLoopbackRequest } = require('@memda/shared/request-provenance');

const SESSION = 'session-chrome-door-api';
const TOKEN_HEADER = chromeDoorApi.TOKEN_HEADER;
const SERVER = chromeDoorApi.SERVER;

/** The tool names in a door `tools` array, sorted for a stable comparison. */
function namesOf(tools) {
  return (tools || []).map((tool) => tool.name).sort();
}

let dataDir = '';
let tokenStore = null;
let token = '';
// Every seam the module can hold, restored between cases so one test's stub never leaks into another.
let sent = null;

/** A synthetic request: `socket.remoteAddress`, the token header, and an async-iterable body.
 * `pluginMarked` writes the plugin-ingress socket mark that makes the request non-loopback
 * by provenance even though its TCP peer is 127.0.0.1. */
function makeReq({ address = '127.0.0.1', tokenHeader = token, body, method = 'GET', pluginMarked = false } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
  const socket = { remoteAddress: address };
  if (pluginMarked) socket[Symbol.for('ctm.ingress.plugin')] = { pluginId: 'relay', listenerId: 'relay' };
  return {
    method,
    socket,
    headers: tokenHeader ? { [TOKEN_HEADER]: tokenHeader } : {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

/** The one response capture: `sendJsonResponse` is injected, so the handler writes to this object. */
function capture() {
  sent = { status: 0, payload: null };
  return sent;
}

/** Reset every seam to "no stub" (production lazy defaults are never reached by these tests). */
function configure(overrides) {
  chromeDoorApi._resetForTests();
  chromeDoorApi.configure({
    tokenStore,
    sendJsonResponse: (_res, status, payload) => {
      sent.status = status;
      sent.payload = payload;
      return true;
    },
    ...overrides,
  });
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-chrome-door-api-'));
  tokenStore = createTokenStore({ dataDir, fs: require('node:fs') });
  const ensured = await tokenStore.ensure(SESSION);
  assert.equal(ensured.path, path.join(dataDir, 'chrome-door', 'tokens', SESSION));
  token = fs.readFileSync(ensured.path, 'utf8').trim();
});

after(() => {
  chromeDoorApi._resetForTests();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  capture();
});

// — the capability file itself: 0700 dir, 0600 file, atomic write, revoke deletes.

test('the token dir is 0700, the token file 0600, and revoke deletes it', async () => {
  const ensured = await tokenStore.ensure(SESSION);
  const dirMode = fs.statSync(path.dirname(ensured.path)).mode & 0o777;
  const fileMode = fs.statSync(ensured.path).mode & 0o777;
  assert.equal(dirMode, 0o700, `token dir mode is 0700 (saw ${dirMode.toString(8)})`);
  assert.equal(fileMode, 0o600, `token file mode is 0600 (saw ${fileMode.toString(8)})`);
  assert.equal(Buffer.from(token, 'base64url').length, 32, 'the token is 32 random bytes');
  // `ensure` is idempotent — a resume must not rotate a token a running shim already holds.
  const again = await tokenStore.ensure(SESSION);
  assert.equal(fs.readFileSync(again.path, 'utf8').trim(), token, 'ensure returned the EXISTING token');
  // …and the atomic write left no temp file behind.
  assert.deepEqual(fs.readdirSync(path.dirname(ensured.path)).filter((name) => name.includes('.tmp-')), []);
  assert.equal(await tokenStore.revoke(SESSION), true, 'revoke reports the removal');
  assert.equal(fs.existsSync(ensured.path), false, 'revoke deleted the token file');
  assert.equal(await tokenStore.resolve(token), null, 'a revoked token resolves to no session');
  // Restore the file for the remaining cases.
  const restored = await tokenStore.ensure(SESSION);
  token = fs.readFileSync(restored.path, 'utf8').trim();
});

test('a session id that could escape the directory is refused', async () => {
  for (const bad of ['../escape', 'a/b', '', 'x'.repeat(129)]) {
    await assert.rejects(async () => tokenStore.ensure(bad), /invalid chrome-door session id/);
    assert.throws(() => tokenStore.pathFor(bad), /invalid chrome-door session id/);
  }
});

// — the host-local lane: the executor is driven DIRECTLY with this machine's instance id.

test('a host-local call goes straight to the executor (no bridge frame)', async () => {
  const calls = [];
  let bridged = 0;
  configure({
    isHost: () => true,
    selfInstanceId: () => 'this-machine-instance',
    callBridge: async () => {
      bridged += 1;
      return { ok: false, error: { code: 'hub_unreachable' } };
    },
    executor: {
      listTools: async () => ({ ok: true, tools: [{ name: 'list_pages' }] }),
      call: async (options) => {
        calls.push(options);
        return { ok: true, content: [{ type: 'text', text: 'ok' }], isError: false };
      },
    },
  });

  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'list_pages', arguments: {} } }), {});
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.payload, { ok: true, content: [{ type: 'text', text: 'ok' }], isError: false });
  assert.equal(bridged, 0, 'the host lane never touches the bridge');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].machineId, 'this-machine-instance', 'the door names THIS machine as the caller machine');
  assert.equal(calls[0].callerSessionId, SESSION, 'the executor is told the token-resolved session');
  assert.equal(calls[0].tool, 'list_pages');

  capture();
  await chromeDoorApi.handleTools(makeReq(), {});
  assert.equal(sent.status, 200);
  // the two local tools always lead the list; the owner lane's tools follow, and its verdict
  // rides `ownerLane`.
  assert.deepEqual(namesOf(sent.payload.tools), ['browser_status', 'capture_page', 'list_pages']);
  assert.deepEqual(sent.payload.tools[0], localTools.CAPTURE_PAGE);
  assert.deepEqual(sent.payload.tools[1], localTools.BROWSER_STATUS);
  assert.deepEqual(sent.payload.ownerLane, { ok: true });
  assert.equal(bridged, 0);
});

// — the box lane: `mcp.list` / `mcp.call` through lib/hub-bridge-box.js#call, token session.

test('a box call reaches the host through the bridge lane with the token\'s session id', async () => {
  const frames = [];
  configure({
    isHost: () => false,
    callBridge: async (options) => {
      frames.push(options);
      if (options.op === 'mcp.list') return { ok: true, result: { server: SERVER, tools: [{ name: 'take_snapshot' }] } };
      return { ok: true, result: { content: [{ type: 'text', text: 'from the host' }], isError: false } };
    },
  });

  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'take_snapshot', arguments: { pageId: 3 } } }), {});
  assert.deepEqual(sent.payload, { ok: true, content: [{ type: 'text', text: 'from the host' }], isError: false });
  assert.equal(frames.length, 1);
  assert.equal(frames[0].op, 'mcp.call');
  assert.equal(frames[0].callerSessionId, SESSION, 'the frame carries the TOKEN-resolved session');
  assert.deepEqual(frames[0].args, { server: SERVER, tool: 'take_snapshot', arguments: { pageId: 3 } });

  capture();
  await chromeDoorApi.handleTools(makeReq(), {});
  assert.deepEqual(namesOf(sent.payload.tools), ['browser_status', 'capture_page', 'take_snapshot']);
  assert.deepEqual(sent.payload.ownerLane, { ok: true });
  assert.equal(frames[1].op, 'mcp.list');
  assert.deepEqual(frames[1].args, { server: SERVER });
  assert.equal(frames[1].callerSessionId, SESSION);

  // the status route rides the same lane, as the `chrome.status` read op.
  capture();
  configure({
    isHost: () => false,
    callBridge: async (options) => {
      frames.push(options);
      return { ok: true, result: { userEnabled: true, port: 9222, listening: true, userDataDir: '/tmp/p' } };
    },
  });
  await chromeDoorApi.handleStatus(makeReq(), {});
  assert.equal(frames[2].op, 'chrome.status');
  assert.equal(frames[2].callerSessionId, SESSION, 'the status leg names the token session too');
  assert.deepEqual(sent.payload.status, { userEnabled: true, port: 9222, listening: true, userDataDir: '/tmp/p' });
});

// — the token is the identity; the body's `session` is ignored; a non-loopback peer is out.

test('a missing or wrong token is 401 chrome_token_invalid', async () => {
  configure({ isHost: () => true, executor: { call: async () => ({ ok: true, content: [] }) } });
  for (const req of [
    makeReq({ tokenHeader: '' }),
    makeReq({ tokenHeader: 'not-a-token' }),
    makeReq({ tokenHeader: `${token}x` }),
  ]) {
    capture();
    await chromeDoorApi.handleTools(req, {});
    assert.equal(sent.status, 401, JSON.stringify(sent.payload));
    assert.equal(sent.payload.ok, false);
    assert.equal(sent.payload.error.code, 'chrome_token_invalid');
  }
});

test('a body `session` field is IGNORED — the token decides', async () => {
  const calls = [];
  configure({
    isHost: () => true,
    executor: {
      call: async (options) => {
        calls.push(options);
        return { ok: true, content: [] };
      },
    },
  });
  await chromeDoorApi.handleCall(makeReq({
    method: 'POST',
    body: { tool: 'list_pages', arguments: {}, session: 'someone-elses-session', callerSessionId: 'someone-elses-session' },
  }), {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].callerSessionId, SESSION, 'the body never overrides the token-resolved session');
});

test('a NON-loopback peer is refused even holding a valid token', async () => {
  let reached = 0;
  configure({
    isHost: () => true,
    executor: { call: async () => { reached += 1; return { ok: true, content: [] }; } },
  });
  // ('localhost' is deliberately NOT in this list: packages/shared/request-provenance.js#isLoopbackAddress is
  // the canonical loopback test and counts the NAME, which a socket's remoteAddress never carries.)
  for (const address of ['10.1.2.3', '::ffff:10.1.2.3', '192.168.1.5', '']) {
    capture();
    await chromeDoorApi.handleCall(makeReq({ address, method: 'POST', body: { tool: 'list_pages' } }), {});
    assert.equal(sent.status, 401, `address ${JSON.stringify(address)} must be refused`);
    assert.equal(sent.payload.error.code, 'chrome_token_invalid');
  }
  assert.equal(reached, 0, 'the executor was never reached from a non-loopback socket');
  // The three loopback spellings do pass the address gate (they miss on a bogus token only).
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    capture();
    await chromeDoorApi.handleTools(makeReq({ address, tokenHeader: 'bogus' }), {});
    assert.equal(sent.status, 401);
    assert.equal(sent.payload.error.code, 'chrome_token_invalid');
  }
});

// ("Relay ingress regression"): the inner gate reads PROVENANCE, not a raw address. A socket
// the plugin/relay ingress listener accepted carries `Symbol.for('ctm.ingress.plugin')`, so
// `isLoopbackRequest()` is false for it even though its TCP peer is 127.0.0.1 — and the door refuses
// it on every route, with a valid token and on the token-optional /need route alike.
test('a ctm.ingress.plugin-marked loopback socket is refused on every chrome-door route', async () => {
  let reached = 0;
  configure({
    isHost: () => true,
    executor: { call: async () => { reached += 1; return { ok: true, content: [] }; } },
    runLocalCapture: async () => ({ ok: true, path: '/x.png', width: 1, height: 1, bytes: 1, png: Buffer.from([1]) }),
  });

  // The fixture really is non-loopback BY PROVENANCE: the TCP peer is 127.0.0.1, the mark is what
  // vetoes it. (This is the relay-ingress-regression assertion, exercised against the primitive.)
  assert.equal(isLoopbackRequest(makeReq()), true, 'fixture: an unmarked loopback request is loopback');
  assert.equal(isLoopbackRequest(makeReq({ pluginMarked: true })), false, 'the plugin-ingress mark vetoes loopback');

  // Every token-gated route refuses the marked socket, even holding the correct token.
  for (const [label, call] of [
    ['call', () => chromeDoorApi.handleCall(makeReq({ pluginMarked: true, method: 'POST', body: { tool: 'list_pages' } }), {})],
    ['tools', () => chromeDoorApi.handleTools(makeReq({ pluginMarked: true }), {})],
    ['status', () => chromeDoorApi.handleStatus(makeReq({ pluginMarked: true }), {})],
  ]) {
    capture();
    await call();
    assert.equal(sent.status, 401, `${label}: a marked socket is refused`);
    assert.equal(sent.payload.error.code, 'chrome_token_invalid', `${label}: refused by the door, not a missing token`);
  }
  // The token-OPTIONAL /need route is loopback-only too.
  capture();
  await chromeDoorApi.handleNeed(makeReq({ pluginMarked: true, tokenHeader: '', method: 'POST', body: { ok: true } }), {});
  assert.equal(sent.status, 401, 'the /need route refuses a marked socket');
  assert.equal(sent.payload.error.code, 'chrome_token_invalid');
  assert.equal(reached, 0, 'the executor was never reached from a marked socket');
});

// — the flag.

test('CTM_CHROME_DOOR=0 answers chrome_door_disabled on every route', async () => {
  const previous = process.env.CTM_CHROME_DOOR;
  process.env.CTM_CHROME_DOOR = '0';
  let reached = 0;
  configure({
    isHost: () => true,
    executor: { call: async () => { reached += 1; return { ok: true, content: [] }; }, listTools: async () => ({ ok: true, tools: [] }) },
    status: async () => ({ userEnabled: true, port: 1, listening: true, userDataDir: '' }),
  });
  try {
    capture();
    await chromeDoorApi.handleTools(makeReq(), {});
    assert.equal(sent.payload.error.code, 'chrome_door_disabled');
    capture();
    await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'list_pages' } }), {});
    assert.equal(sent.payload.error.code, 'chrome_door_disabled');
    capture();
    await chromeDoorApi.handleStatus(makeReq(), {});
    assert.equal(sent.payload.error.code, 'chrome_door_disabled');
  } finally {
    if (previous === undefined) delete process.env.CTM_CHROME_DOOR;
    else process.env.CTM_CHROME_DOOR = previous;
  }
  assert.equal(reached, 0, 'a disabled door reaches nothing');
  // …and the flag defaults ON: the same token admits once it is cleared.
  capture();
  await chromeDoorApi.handleStatus(makeReq(), {});
  assert.equal(sent.payload.ok, true, JSON.stringify(sent.payload));
});

// — the lane error mapping.

test('the lane maps hub_grant_required to chrome_grant_required, keeping pendingId', async () => {
  configure({
    isHost: () => false,
    callBridge: async () => ({
      ok: false,
      error: { code: 'hub_grant_required', message: 'browser is not granted for box → host', pendingId: 'p-42', tier: 'browser' },
    }),
  });
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'list_pages' } }), {});
  assert.equal(sent.status, 200, 'a door refusal is DATA with HTTP 200');
  assert.equal(sent.payload.error.code, 'chrome_grant_required');
  assert.equal(sent.payload.error.pendingId, 'p-42', 'the approval card needs the pending id');
  assert.equal(sent.payload.error.tier, 'browser');
});

test('no hub / unreachable / timeout becomes chrome_host_unreachable; hub_busy stays', async () => {
  for (const code of ['hub_unreachable', 'machine_unreachable', 'timeout']) {
    configure({ isHost: () => false, callBridge: async () => ({ ok: false, error: { code, message: code } }) });
    capture();
    await chromeDoorApi.handleTools(makeReq(), {});
    // the tools route is ALWAYS ok:true now — the two local tools are served and the lane's
    // own refusal rides `ownerLane` (the tool still appears, the cause rides alongside it).
    assert.equal(sent.payload.ok, true, `${code}: the local tools are still served`);
    assert.deepEqual(namesOf(sent.payload.tools), ['browser_status', 'capture_page']);
    assert.equal(sent.payload.ownerLane.code, 'chrome_host_unreachable', `${code} -> chrome_host_unreachable`);
  }
  configure({ isHost: () => false, callBridge: async () => { throw new Error('socket exploded'); } });
  capture();
  await chromeDoorApi.handleTools(makeReq(), {});
  assert.equal(sent.payload.ownerLane.code, 'chrome_host_unreachable', 'a lane that throws is unreachable');

  configure({ isHost: () => false, callBridge: async () => ({ ok: false, error: { code: 'hub_busy', message: 'busy' } }) });
  capture();
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'list_pages' } }), {});
  assert.equal(sent.payload.error.code, 'hub_busy', 'hub_busy is transient and keeps its own code');
});

test('an executor refusal passes through with its origin/arg riders and fix', async () => {
  configure({
    isHost: () => true,
    executor: {
      call: async () => ({
        ok: false,
        error: { code: 'chrome_origin_required', message: 'origin is not granted', origin: 'https://evil.example', arg: 'filePath' },
      }),
    },
  });
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'click', arguments: { pageId: 1 } } }), {});
  assert.equal(sent.payload.error.code, 'chrome_origin_required');
  assert.equal(sent.payload.error.origin, 'https://evil.example');
  assert.equal(sent.payload.error.arg, 'filePath');

  configure({
    isHost: () => true,
    executor: { call: async () => ({ ok: false, error: { code: 'chrome_remote_debugging_off', message: 'off', fix: 'Open chrome://inspect/#remote-debugging on the Chrome host and turn on remote debugging.' } }) },
  });
  capture();
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'new_page', arguments: { url: 'https://example.com' } } }), {});
  assert.equal(sent.payload.error.code, 'chrome_remote_debugging_off');
  assert.match(sent.payload.error.fix, /^Open chrome:\/\/inspect\/#remote-debugging/);
});

test('a missing tool is chrome_tool_refused and an oversized body is refused', async () => {
  configure({ isHost: () => true, executor: { call: async () => ({ ok: true, content: [] }) } });
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: {} }), {});
  assert.equal(sent.payload.error.code, 'chrome_tool_refused');

  capture();
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: undefined }), {});
  assert.equal(sent.payload.error.code, 'chrome_tool_refused', 'an empty body has no tool');

  capture();
  const huge = { tool: 'evaluate_script', arguments: { function: 'x'.repeat(chromeDoorApi.MAX_BODY_BYTES + 1024) } };
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: huge }), {});
  assert.equal(sent.status, 413, JSON.stringify(sent.payload));
  assert.equal(sent.payload.error.code, 'chrome_arg_refused');
});

test('register: the four routes are registered in their own group', () => {
  const { listRegisteredRoutes } = require('../lib/api-router');
  chromeDoorApi._resetForTests();
  chromeDoorApi._resetRegistrationForTests();
  chromeDoorApi.register();
  const routes = listRegisteredRoutes().filter((route) => route.group === 'chrome-door');
  assert.deepEqual(
    routes.map((route) => `${route.method} ${route.spec}`).sort(),
    ['GET /api/chrome-door/status', 'GET /api/chrome-door/tools', 'POST /api/chrome-door/call', 'POST /api/chrome-door/need'],
  );
  // Group-scoped idempotence (the shape lib/api/hub-bridge-demand.js#register uses): this group is
  // COMPOSED by lib/api/hub-bridge.js#register(), and tools/generate-route-golden.js#buildTable() calls
  // every lib/api/*.js register() in turn — chrome-door.js first, then hub-bridge.js, which delegates
  // here again. A second evaluation must therefore be a silent no-op, never a duplicate-exact-route
  // throw out of the router.
  assert.doesNotThrow(() => chromeDoorApi.register(), 'a second register() is a no-op, not a throw');
  assert.deepEqual(
    listRegisteredRoutes().filter((route) => route.group === 'chrome-door'),
    routes,
    'the second call added no route',
  );
});

test('register(): lib/api/hub-bridge.js#register() composes this group (no server/init line)', () => {
  const { listRegisteredRoutes } = require('../lib/api-router');
  const hubBridgeApi = require('../lib/api/hub-bridge');
  chromeDoorApi._resetForTests();
  hubBridgeApi.register();
  assert.deepEqual(
    listRegisteredRoutes()
      .filter((route) => route.group === 'chrome-door')
      .map((route) => `${route.method} ${route.spec}`)
      .sort(),
    ['GET /api/chrome-door/status', 'GET /api/chrome-door/tools', 'POST /api/chrome-door/call', 'POST /api/chrome-door/need'],
    'the loopback-local door cluster is reached through the hub-bridge composition entrypoint',
  );
  // The delegation is written as a literal `require('./chrome-door').register()` because
  // tools/generate-route-golden.js#registrationOrder() reads exactly that shape to place the group in
  // the golden. A refactor to an intermediate binding would silently move the golden's order.
  assert.match(
    fs.readFileSync(require.resolve('../lib/api/hub-bridge'), 'utf8'),
    /require\('\.\/chrome-door'\)\.register\(\)/,
    'the hub-bridge composition keeps the delegation in the form the route-golden order rule parses',
  );
});

// — the executor gate the two refusals above rest on, driven through a STUB MCP client (no
// Chrome, no npx, no port). It is here rather than in the executor file because it is rule.

test('the door refuses chrome_remote_debugging_off / chrome_not_running before the client', async () => {
  const { createChromeExecutor } = require('../lib/chrome-door/executor');
  let clientCalls = 0;
  const mcp = {
    listTools: async () => [],
    callToolRaw: async () => {
      clientCalls += 1;
      return { content: [{ type: 'text', text: '1: about:blank' }] };
    },
    closeServer: async () => {},
  };
  const executorWith = (status) => createChromeExecutor({
    mcp,
    // An OBSERVE grant, so `list_pages` clears the policy and the only thing left that could stop it
    // is the status gate under test.
    access: {
      browserGrantFor: () => ({ machineId: 'm', sessionId: SESSION, leadSessionId: null, origins: [], mode: 'observe', developer: false, sharedPageIds: [], expiresAt: Date.now() + 3600_000 }),
      audit: () => {},
      hasLiveBrowserGrant: () => false,
    },
    dataDir: dataDir,
    isHost: () => true,
    status,
  });

  const off = await executorWith(async () => ({ userEnabled: false, port: null, listening: false }))
    .call({ machineId: 'm', callerSessionId: SESSION, tool: 'new_page', args: { url: 'about:blank' } });
  assert.equal(off.ok, false);
  assert.equal(off.error.code, 'chrome_remote_debugging_off');
  assert.equal(off.error.fix, 'Open chrome://inspect/#remote-debugging on the Chrome host and turn on remote debugging.');

  const down = await executorWith(async () => ({ userEnabled: true, port: 9222, listening: false }))
    .call({ machineId: 'm', callerSessionId: SESSION, tool: 'list_console_messages', args: { pageId: 1 } });
  assert.equal(down.ok, false);
  assert.equal(down.error.code, 'chrome_not_running');

  // A probe that faults is NOT a verdict — the call proceeds to the client (which the stub answers).
  const unknown = await executorWith(async () => { throw new Error('probe exploded'); })
    .call({ machineId: 'm', callerSessionId: SESSION, tool: 'list_console_messages', args: { pageId: 1 } });
  assert.equal(clientCalls, 1, 'a faulting probe did not block the call');

  // `list_pages` is exempt from the gate: with remote debugging OFF it still reaches the client.
  await executorWith(async () => ({ userEnabled: false, port: null, listening: false }))
    .call({ machineId: 'm', callerSessionId: SESSION, tool: 'list_pages', args: {} });
  assert.equal(clientCalls, 2, 'list_pages is exempt (tools/list works with no Chrome at all)');
});

// — the LOCAL lane, the owner-lane refusal carrier, and the CLI's /need route.

/**
 * A tiny in-memory "PNG" — the runner's own outcome shape (`lib/chrome-door/local-capture-runner.js`),
 * which the door only base64s. Stubbing the RUNNER (not the capture module) is deliberate: the door
 * never requires lib/local-browser/* any more, so this is the seam it actually has.
 */
function fakeCapture(overrides = {}) {
  return async (options) => ({
    ok: true,
    path: '/data/screenshots/session/2026-11-22T00-00-00-localhost.png',
    width: 390,
    height: 844,
    deviceScaleFactor: 3,
    bytes: 4,
    png: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    browser: { path: '/usr/bin/chromium', source: 'path' },
    options,
    ...overrides,
  });
}

test('capture_page is served LOCALLY on a box — no bridge frame, image + saved text', async () => {
  let bridged = 0;
  let captured = null;
  configure({
    isHost: () => false,
    resolveHub: async () => ({ ok: true, machine: null }),
    callBridge: async () => {
      bridged += 1;
      return { ok: false, error: { code: 'hub_unreachable', message: 'should never be reached' } };
    },
    runLocalCapture: (options) => {
      captured = options;
      return fakeCapture()(options);
    },
  });

  await chromeDoorApi.handleCall(makeReq({
    method: 'POST',
    body: { tool: 'capture_page', arguments: { url: 'http://127.0.0.1:4011/', viewport: 'phone', full_page: true, wait_for: '#ready' } },
  }), {});

  assert.equal(bridged, 0, 'the local lane never touches the box lane');
  assert.equal(sent.payload.ok, true, JSON.stringify(sent.payload));
  assert.equal(sent.payload.content[0].type, 'image');
  assert.equal(sent.payload.content[0].mimeType, 'image/png');
  assert.equal(sent.payload.content[0].data, Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'));
  assert.equal(sent.payload.content[1].type, 'text');
  assert.match(sent.payload.content[1].text, /^saved: \/data\/screenshots\/.*\(390x844@3, [0-9]+ KB\)$/);
  // argument mapping: snake_case MCP args -> the capture module's camelCase seam + the token session.
  assert.equal(captured.url, 'http://127.0.0.1:4011/');
  assert.equal(captured.viewport, 'phone');
  assert.equal(captured.fullPage, true);
  assert.equal(captured.waitFor, '#ready');
  assert.equal(captured.sessionId, SESSION);
});

test('an oversized image inlines only the text block (the file holds the full image)', async () => {
  configure({
    isHost: () => false,
    resolveHub: async () => ({ ok: true, machine: null }),
    runLocalCapture: (options) => fakeCapture({
      png: Buffer.alloc(chromeDoorApi.MAX_INLINE_BASE64 + 1024, 0x41),
      bytes: chromeDoorApi.MAX_INLINE_BASE64 + 1024,
    })(options),
  });
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'capture_page', arguments: { url: 'http://localhost/' } } }), {});
  assert.equal(sent.payload.content.length, 1, 'no image block when the base64 exceeds the inline cap');
  assert.equal(sent.payload.content[0].type, 'text');
  assert.match(sent.payload.content[0].text, /the file holds the full image/);
});

test('a door call ending chrome_host_unreachable reports a need once; a capture reports success', async () => {
  const needs = [];
  const successes = [];
  configure({
    isHost: () => false,
    resolveHub: async () => ({ ok: true, machine: null }),
    callBridge: async () => ({ ok: false, error: { code: 'hub_unreachable', message: 'the hub is gone' } }),
    needNotify: {
      reportNeed: async (payload) => { needs.push(payload); },
      reportSuccess: async (payload) => { successes.push(payload); },
    },
  });

  // An OWNER tool whose box lane is unreachable -> one need with the door code.
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'new_page', arguments: { url: 'https://example.com' } } }), {});
  assert.equal(sent.payload.error.code, 'chrome_host_unreachable');
  assert.equal(needs.length, 1, 'one need reported');
  assert.equal(needs[0].code, 'chrome_host_unreachable');
  assert.equal(needs[0].source, 'door');
  assert.equal(needs[0].tool, 'new_page');
  assert.equal(needs[0].sessionId, SESSION);
  assert.equal(successes.length, 0);

  // A SUCCESSFUL local capture -> reportSuccess({ code:'local' }), no need.
  capture();
  configure({
    needNotify: {
      reportNeed: async (payload) => { needs.push(payload); },
      reportSuccess: async (payload) => { successes.push(payload); },
    },
    runLocalCapture: fakeCapture(),
  });
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'capture_page', arguments: { url: 'http://localhost:3000/' } } }), {});
  assert.equal(sent.payload.ok, true);
  assert.equal(successes.length, 1, 'one success reported');
  assert.deepEqual(successes[0].code, 'local');
  assert.equal(successes[0].source, 'door');
  assert.equal(needs.length, 1, 'the success added no need');

  // A FAILED local capture -> a need with the local code. `configure()` re-seats every seam, so the
  // runner AND notifier stubs have to be repeated here — otherwise the real runner (which spawns the
  // CLI) and the real notifier would answer, and the assertions below would read the wrong ledger.
  capture();
  configure({
    needNotify: {
      reportNeed: async (payload) => { needs.push(payload); },
      reportSuccess: async (payload) => { successes.push(payload); },
    },
    runLocalCapture: async () => ({ ok: false, code: 'local_browser_missing', message: 'no browser', fix: 'install chromium' }),
  });
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'capture_page', arguments: { url: 'http://localhost:3000/' } } }), {});
  assert.equal(sent.payload.error.code, 'local_browser_missing');
  assert.equal(needs.length, 2);
  assert.equal(needs[1].code, 'local_browser_missing');
  assert.equal(needs[1].fix, 'install chromium');
});

test('the tools route carries an owner-lane refusal in ownerLane, keeping the local tools', async () => {
  configure({
    isHost: () => false,
    resolveHub: async () => ({ ok: true, machine: null }),
    callBridge: async () => ({ ok: false, error: { code: 'hub_grant_required', message: 'browser is not granted', pendingId: 'p-7' } }),
  });
  await chromeDoorApi.handleTools(makeReq(), {});
  assert.equal(sent.payload.ok, true, 'a refused owner lane still lists the local tools');
  assert.deepEqual(namesOf(sent.payload.tools), ['browser_status', 'capture_page']);
  assert.equal(sent.payload.ownerLane.ok, false);
  assert.equal(sent.payload.ownerLane.code, 'chrome_grant_required');
  assert.match(sent.payload.ownerLane.message, /browser is not granted/);
});

test('browser_status is local, names the browser + owner lane + the CLI, and never refuses', async () => {
  let bridged = 0;
  configure({
    isHost: () => false,
    resolveHub: async () => ({ ok: true, machine: null }),
    callBridge: async () => { bridged += 1; return { ok: false, error: { code: 'hub_unreachable', message: 'down' } }; },
    runLocalStatus: async () => ({ ok: true, path: '/usr/bin/chromium', source: 'path' }),
  });
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'browser_status', arguments: {} } }), {});
  assert.equal(sent.payload.ok, true);
  const text = sent.payload.content[0].text;
  assert.match(text, /local browser: \/usr\/bin\/chromium \(source: path\)/);
  assert.match(text, /owner Chrome lane: chrome_host_unreachable: down/);
  assert.match(text, /node packages\/ctm\/bin\/ctm-screenshot\.js <url> --viewport phone/);

  // A missing local browser is reported as its code + fix, still ok:true.
  capture();
  // `configure()` RE-SEATS every seam, so BOTH the owner lane and the runner need their own stub here:
  // with the production default `isHost()` this machine is a Chrome HOST, and an un-stubbed host lane
  // spawns the real `chrome-devtools-mcp` child (≈4 s, and the child outlives the test — the runner
  // then reports the whole file as EXIT-HANG). `browser_status` reads the owner lane for line 2 and
  // the runner for line 1.
  configure({
    isHost: () => false,
    resolveHub: async () => ({ ok: true, machine: null }),
    callBridge: async () => ({ ok: false, error: { code: 'hub_unreachable', message: 'down' } }),
    runLocalStatus: async () => ({ ok: false, code: 'local_browser_missing', message: 'no chromium', fix: 'run npx playwright install chromium' }),
  });
  await chromeDoorApi.handleCall(makeReq({ method: 'POST', body: { tool: 'browser_status', arguments: {} } }), {});
  assert.equal(sent.payload.ok, true);
  assert.match(sent.payload.content[0].text, /local browser: local_browser_missing: no chromium Fix: run npx playwright install chromium/);
  assert.match(sent.payload.content[0].text, /owner Chrome lane: chrome_host_unreachable: down/);
});

test('POST /api/chrome-door/need forwards a CLI need and success, token optional', async () => {
  const needs = [];
  const successes = [];
  configure({
    needNotify: {
      reportNeed: async (payload) => { needs.push(payload); },
      reportSuccess: async (payload) => { successes.push(payload); },
    },
  });
  // A need (a code) — no token header at all.
  await chromeDoorApi.handleNeed(makeReq({ tokenHeader: '', method: 'POST', body: { code: 'local_browser_missing', message: 'no browser', fix: 'install chromium', source: 'cli', sessionId: 'cli-session' } }), {});
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.payload, { ok: true });
  assert.equal(needs.length, 1);
  assert.equal(needs[0].source, 'cli', 'the route forces source cli; a body field cannot claim door');
  assert.equal(needs[0].code, 'local_browser_missing');
  assert.equal(needs[0].sessionId, 'cli-session');

  // A success (ok:true / no code).
  capture();
  await chromeDoorApi.handleNeed(makeReq({ tokenHeader: '', method: 'POST', body: { ok: true, source: 'cli' } }), {});
  assert.deepEqual(successes.map((s) => s.code), ['local']);
  assert.equal(successes[0].source, 'cli');

  // Not loopback -> refused before anything is forwarded.
  capture();
  await chromeDoorApi.handleNeed(makeReq({ address: '10.1.2.3', tokenHeader: '', method: 'POST', body: { code: 'local_browser_missing' } }), {});
  assert.equal(sent.status, 401);
  assert.equal(sent.payload.error.code, 'chrome_token_invalid');
  assert.equal(needs.length, 1, 'a non-loopback need is never forwarded');

  // Oversized body -> 413.
  capture();
  const huge = 'x'.repeat(chromeDoorApi.NEED_MAX_BODY_BYTES + 64);
  await chromeDoorApi.handleNeed(makeReq({ tokenHeader: '', method: 'POST', body: { code: 'local_browser_missing', message: huge } }), {});
  assert.equal(sent.status, 413);
  assert.equal(sent.payload.error.code, 'chrome_arg_refused');
});

test('the need route is rate-limited to 30/minute per process (429 beyond)', async () => {
  let now = 1_000_000;
  const successes = [];
  configure({
    now: () => now,
    needNotify: { reportNeed: async () => {}, reportSuccess: async (payload) => { successes.push(payload); } },
  });
  for (let i = 0; i < chromeDoorApi.NEED_RATE_MAX; i += 1) {
    capture();
    await chromeDoorApi.handleNeed(makeReq({ tokenHeader: '', method: 'POST', body: { ok: true } }), {});
    assert.equal(sent.status, 200, `request ${i + 1} is within the cap`);
  }
  capture();
  await chromeDoorApi.handleNeed(makeReq({ tokenHeader: '', method: 'POST', body: { ok: true } }), {});
  assert.equal(sent.status, 429);
  assert.equal(sent.payload.error.code, 'chrome_need_rate_limited');
  // A new minute resets the counter.
  now += 60_000;
  capture();
  await chromeDoorApi.handleNeed(makeReq({ tokenHeader: '', method: 'POST', body: { ok: true } }), {});
  assert.equal(sent.status, 200);
});

// — the ONE real end-to-end run: the door's production runner, the production CLI, and a real
// browser. Everything above stubs the runner; this case proves the seam actually works, i.e. that
// the door's `capture_page` still answers an image block after the lead decision moved capture out
// of the process and into an async child.

test('E2E: the real runner + real CLI capture a 127.0.0.1 page at phone width (1170 px)', async (t) => {
  localCaptureRunner._resetForTests();
  // The runner runs the CLI with a HERMETIC HOME (a scratch dir), which hides the browser caches
  // under the login home (`~/.cache/ms-playwright`). Probe/pass the login home instead; when no
  // browser resolves there either, skip with the runner's own reason rather than fail.
  const home = process.env.CTM_TEST_REAL_HOME || os.userInfo().homedir;
  const status = await localCaptureRunner.runLocalStatus({ env: { HOME: home } });
  if (!status.ok) {
    t.skip(`no local browser to capture with: ${status.code}: ${status.message}`);
    return;
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>chrome-door e2e</title></head><body><h1>door</h1></body></html>');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  // The CLI writes its own default path (the door no longer forwards `--out`), so the child's data
  // dir is the temp dir the assertion below requires: lib/data-dir.js#getDataDir() reads CTM_DATA_DIR
  // (then MEMDA_DATA_DIR) before ~/.memda — injecting it keeps the capture out of the real home.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-chrome-door-e2e-'));
  // CTM_TEST_CHILD_DATA_DIR is the harness opt-in (packages/ctm/tests/env-guard.js): the
  // NODE_OPTIONS preload re-runs in the CLI grandchild and forces CTM_DATA_DIR back to it, so a
  // CTM_DATA_DIR alone would be silently undone. Both are set so the capture lands in THIS temp dir.
  const childEnv = { HOME: home, CTM_DATA_DIR: dataDir, CTM_TEST_CHILD_DATA_DIR: dataDir };
  try {
    const { port } = server.address();
    configure({
      isHost: () => false,
      resolveHub: async () => ({ ok: true, machine: null }),
      callBridge: async () => ({ ok: false, error: { code: 'hub_unreachable', message: 'the local lane must not bridge' } }),
      // The PRODUCTION runner, with the login home + a temp data dir injected for the child (above).
      runLocalCapture: (options) => localCaptureRunner.runLocalCapture({ ...options, env: childEnv }),
    });

    await chromeDoorApi.handleCall(makeReq({
      method: 'POST',
      body: {
        tool: 'capture_page',
        // No `out_path`: the door dropped it, so the CLI writes its own default under the data dir.
        arguments: { url: `http://127.0.0.1:${port}/`, viewport: 'phone' },
      },
    }), {});

    // `handleCall`'s wire payload is `{ ok, content, isError }` — the local/owner lane is internal.
    assert.equal(sent.payload.ok, true, JSON.stringify(sent.payload));
    assert.equal(sent.payload.content[0].type, 'image');
    assert.equal(sent.payload.content[0].mimeType, 'image/png');
    // The CLI reports DEVICE pixels (`width`/`height` come from the PNG's IHDR, not the CSS viewport):
    // the phone preset is 390x844 CSS px at DPR 3, so the saved line reads 1170x2532@3. The path comes
    // FROM that `saved:` text — with no `out_path` it is the only place the test can learn it.
    const savedMatch = sent.payload.content[1].text.match(/^saved: (.*) \(1170x2532@3, \d+ KB\)$/);
    assert.ok(savedMatch, `the saved line names the PNG path: ${sent.payload.content[1].text}`);
    const savedPath = savedMatch[1];
    // …and it landed under the CHILD's temp data dir, never an out_path the caller chose.
    assert.ok(savedPath.startsWith(dataDir), `the PNG landed under the child's temp data dir: ${savedPath}`);
    // The PNG the runner read back — and the file the CLI wrote — are 1170 px wide. IHDR's width is the
    // first u32 after the 8-byte signature + 8-byte chunk header, i.e. offset 16.
    const inline = Buffer.from(sent.payload.content[0].data, 'base64');
    assert.equal(inline.readUInt32BE(16), 1170, 'the inline PNG is 1170 px wide');
    const saved = fs.readFileSync(savedPath);
    assert.equal(saved.readUInt32BE(16), 1170, `the saved PNG at ${savedPath} is 1170 px wide`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
