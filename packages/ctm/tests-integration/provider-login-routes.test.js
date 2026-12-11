'use strict';

// acceptance test
// THE CODE RETURN ROUTE.
//
// POST /api/providers/:id/login/code carries a code the user pasted on the Coding Agents card
// back to the flow's OWN sign-in tab as exactly one PTY write of `<code>#<state>\r`. This file
// proves the whole path on a REAL booted CTM (tests/helpers/server-fixture.js, a leased port):
//
//   POST /login opens the tab (fake CLI via CTM_PROVIDER_LOGIN_CLAUDE_CLI), the card's
//          poll sees `codeEntry:'paste'` + the printed example-host authorize URL + its state,
//          then POST /login/code with the address-bar URL form completes the flow (exit 0)
//   a wrong state is refused 400 code_state_mismatch and the tab survives; the right code
//          then completes it
//   no response body ever carries the submitted code
//   Meta  200 concurrent POSTs (garbage, 5 KiB, loopback URLs, wrong states, ONE correct code)
//          -> exactly one line reaches the fake CLI, every refusal is classified, no body leaks a
//          submitted value, the flow completes, and GET /api/services/status stays < 500 ms
//
// NO REAL CLI IS EVER RUN: CTM_PROVIDER_LOGIN_CLAUDE_CLI pins the fixture script, and the login
// probe is gated off a non-primary instance (lib/host-identity-access.js) before it can spawn
// anything. The fixture's hosts are example.test on purpose — lib/login-tripwire.js matches
// `claude.(com/cai|ai)/oauth` and would (correctly) kill a PTY that printed a real vendor URL.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const proxy = require('../lib/remote-machine-proxy');
const providersApi = require('../lib/api/providers');
const { ProviderLoginBroker } = require('../lib/provider-login-broker');
const { dispatchApi } = require('../lib/api-router');
const machineRegistry = require('../lib/machine-registry');

const FIXTURE_CLI = path.join(__dirname, '..', 'tests', 'fixtures', 'provider-login-output', 'fake-claude-login.sh');

// 43 chars of the vendor's URL-safe alphabet each (the observed Claude shapes).
const STATE = 'Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab2';
const CODE = 'fakecode-0123456789';
// The tab runs `$SHELL -l -c 'exec <cli> ...'`: the first login shell this host has (zsh on macOS;
// a default Ubuntu host has none — by design).
const LOGIN_SHELL = ['/bin/zsh', '/bin/bash', '/bin/sh'].find((shell) => fs.existsSync(shell));
const WRONG_STATE = 'wrongstate-0123456789';
// The authorize URL the fixture prints: example hosts, a NON-loopback redirect_uri, so the
// capture adopts it as the card's link and its `state` as the flow's state.
const AUTHORIZE_URL = 'https://claude.example.test/oauth/authorize?code=true'
  + '&client_id=00000000-0000-4000-8000-000000000000&response_type=code'
  + '&redirect_uri=https%3A%2F%2Fplatform.example.test%2Foauth%2Fcode%2Fcallback'
  + `&scope=user%3Aprofile&code_challenge=${STATE}&code_challenge_method=S256&state=${STATE}`;
// What the user copies out of the address bar (second copy source).
const CALLBACK_URL = `https://platform.example.test/oauth/code/callback?code=${CODE}&state=${STATE}`;
const LOOPBACK_URL = `http://localhost:49531/callback?code=${CODE}&state=${STATE}`;

const POLL_MS = 5_000;

let tmpRoot = '';
let home = '';
let dataDir = '';
let stateDir = '';
let server = null;

// A bounded keep-alive pool for the abuse test's burst. `Promise.all` still issues all 200
// requests at once (that is the abuse), but only 64 sockets exist at any instant: 200 fresh
// simultaneous connections wedge the loopback accept path on a loaded host (observed as
// `connect ECONNRESET`), which would be a harness artefact, not a property of the route.
const agent = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 64 });

function api(method, pathname, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, {
      method,
      agent,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON body is asserted on as text */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', (error) => reject(new Error(`${method} ${pathname}: ${error.code || '?'}: ${error.message}`)));
    req.end(payload || undefined);
  });
}

function claudeFlow() {
  return api('GET', '/api/providers/login-state').then((res) => {
    assert.equal(res.status, 200, `GET /api/providers/login-state: ${res.status} ${res.text.slice(0, 200)}`);
    return res.json.providers.claude.flow;
  });
}

// The persisted flow the card polls, waited for by predicate.
function waitForFlow(predicate, label) {
  let last = null;
  return waitFor(async () => {
    last = await claudeFlow();
    return last && predicate(last) ? last : false;
  }, { timeoutMs: POLL_MS, intervalMs: 50, label }).catch((error) => {
    throw new Error(`${error.message} (last flow: ${JSON.stringify(last)})`, { cause: error });
  });
}

async function postCode(code) {
  return api('POST', '/api/providers/claude/login/code', { code });
}

// The line count the fake CLI has read — the ONLY proof that a PTY write happened, and that it
// happened once.
function linesRead() {
  try {
    return fs.readFileSync(path.join(stateDir, 'lines.log'), 'utf8').split('\n').filter((line) => line !== '');
  } catch {
    return [];
  }
}

async function startFreshFlow() {
  const before = linesRead().length;
  const started = await api('POST', '/api/providers/claude/login', {});
  assert.equal(started.status, 200, `POST /api/providers/claude/login: ${started.status} ${started.text.slice(0, 300)}`);
  assert.equal(started.json.ok, true);
  const flow = await waitForFlow(
    (f) => f.sessionId === started.json.sessionId && f.codeEntry === 'paste' && f.verificationUrl !== '',
    'the card sees the printed link and the code box',
  );
  assert.equal(flow.verificationUrl, AUTHORIZE_URL);
  assert.equal(flow.state, STATE);
  assert.equal(flow.status, 'awaiting_user');
  return { flow, sessionId: started.json.sessionId, linesBefore: before };
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-provider-login-routes-'));
  home = path.join(tmpRoot, 'home');
  dataDir = path.join(tmpRoot, 'data');
  stateDir = path.join(tmpRoot, 'fake-state');
  for (const dir of [home, dataDir, stateDir]) fs.mkdirSync(dir, { recursive: true });
  assert.ok(fs.statSync(FIXTURE_CLI).isFile(), 'the fake CLI fixture must exist');
  server = await startServer({
    dataDir,
    env: {
      HOME: home,
      SHELL: LOGIN_SHELL,
      CTM_PROVIDER_LOGIN_CLAUDE_CLI: FIXTURE_CLI,
      FAKE_CLAUDE_STATE_DIR: stateDir,
      FAKE_CLAUDE_STATE: STATE,
      FAKE_CLAUDE_CODE: CODE,
      // Hold the tab open for ~0.8 s after a successful login, so the abuse test's burst is
      // classified while the flow is still open instead of racing the tab's exit. Nothing
      // else in this file depends on it.
      FAKE_CLAUDE_EXIT_DELAY_S: '0.8',
    },
  });
});

after(async () => {
  agent.destroy();
  if (server) await server.stop();
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('a pasted callback URL reaches the login tab and completes the flow', async () => {
  const { sessionId, linesBefore } = await startFreshFlow();

  const submitted = await postCode(CALLBACK_URL);
  assert.equal(submitted.status, 200, submitted.text.slice(0, 300));
  assert.equal(submitted.json.ok, true);
  assert.equal(submitted.json.provider, 'claude');
  assert.equal(submitted.json.sessionId, sessionId);
  assert.equal(submitted.json.flow.sessionId, sessionId);
  assert.equal(typeof submitted.json.flow.codeSubmittedAt, 'string');
  assert.ok(submitted.json.flow.codeSubmittedAt, 'the submission is timestamped');
  // the code is never echoed — the response carries the flow record, nothing else.
  assert.equal(submitted.text.includes(CODE), false);
  assert.deepEqual(Object.keys(submitted.json).sort(), ['flow', 'ok', 'provider', 'sessionId', 'status']);

  const completed = await waitForFlow((f) => f.status === 'completed', 'the flow settles completed');
  assert.equal(completed.exitCode, 0);
  assert.equal(completed.sessionId, sessionId);
  // The one PTY line the fake CLI read is exactly what the vendor CLI expects. Read AFTER the
  // tab exited: the 200 above means "posted to the tab", not yet "read by the CLI".
  assert.deepEqual(linesRead().slice(linesBefore), [`${CODE}#${STATE}`]);
});

test('a wrong state is 400 code_state_mismatch, the tab survives, the right code still works', async () => {
  const { sessionId, linesBefore } = await startFreshFlow();

  const wrong = await postCode(`https://platform.example.test/oauth/code/callback?code=${CODE}&state=${WRONG_STATE}`);
  assert.equal(wrong.status, 400, wrong.text.slice(0, 300));
  assert.equal(wrong.json.error, 'code_state_mismatch');
  assert.equal(wrong.json.ok, false);
  // neither the code nor the wrong state comes back.
  assert.equal(wrong.text.includes(CODE), false);
  assert.equal(wrong.text.includes(WRONG_STATE), false);
  assert.deepEqual(linesRead().slice(linesBefore), [], 'a refused code never reaches the tab');

  // The flow is untouched: still open, still on the same tab, still awaiting the user.
  const still = await claudeFlow();
  assert.equal(still.status, 'awaiting_user');
  assert.equal(still.codeEntry, 'paste');
  assert.equal(still.sessionId, sessionId);

  const right = await postCode(`${CODE}#${STATE}`);
  assert.equal(right.status, 200, right.text.slice(0, 300));
  assert.equal(right.text.includes(CODE), false);

  const completed = await waitForFlow((f) => f.status === 'completed', 'the retry settles completed');
  assert.equal(completed.exitCode, 0);
  assert.deepEqual(linesRead().slice(linesBefore), [`${CODE}#${STATE}`]);
});

test('every refusal is classified, none is echoed, and none disturbs the flow', async () => {
  const { sessionId, linesBefore } = await startFreshFlow();

  // No code at all (a POST with no body): the broker refuses it as a format problem.
  const empty = await api('POST', '/api/providers/claude/login/code');
  assert.equal(empty.status, 400, empty.text.slice(0, 200));
  assert.equal(empty.json.error, 'code_format_invalid');

  // A code delivered from a loopback redirect is refused on its own terms: no remote
  // browser can complete that callback, so the card must never forward it.
  const loopback = await api('POST', '/api/providers/claude/login/code', { code: LOOPBACK_URL });
  assert.equal(loopback.status, 400, loopback.text.slice(0, 200));
  assert.equal(loopback.json.error, 'code_from_loopback_redirect');
  assert.equal(loopback.text.includes(CODE), false);

  // An unknown provider id is a 404 — the route never fabricates a flow for it.
  const unknown = await api('POST', '/api/providers/nope/login/code', { code: `${CODE}#${STATE}` });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error, 'provider_not_found');
  assert.equal(unknown.text.includes(CODE), false);

  // ...and a provider with no open flow is a 409, not a write.
  const gws = await api('POST', '/api/providers/gws/login/code', { code: `${CODE}#${STATE}` });
  assert.equal(gws.status, 409);
  assert.equal(gws.json.error, 'provider_login_not_open');
  assert.equal(gws.text.includes(CODE), false);

  // None of the refusals touched the tab, the flow or the line counter.
  assert.deepEqual(linesRead().slice(linesBefore), []);
  const still = await claudeFlow();
  assert.equal(still.status, 'awaiting_user');
  assert.equal(still.codeEntry, 'paste');
  assert.equal(still.sessionId, sessionId);
  assert.equal(still.codeSubmittedAt, '', 'a refusal is not a submission');

  // The flow is still usable: the real code completes it from here.
  const right = await postCode(`${CODE}#${STATE}`);
  assert.equal(right.status, 200, right.text.slice(0, 300));
  const completed = await waitForFlow((f) => f.status === 'completed', 'the flow settles completed');
  assert.equal(completed.exitCode, 0);
  assert.deepEqual(linesRead().slice(linesBefore), [`${CODE}#${STATE}`], 'exactly the one line, after the four refusals');
});

test('meta (abuse): 200 concurrent codes -> exactly one PTY write, every refusal classified, server responsive', async () => {
  const { sessionId, linesBefore } = await startFreshFlow();

  // Deterministic "random" interleaving (no Math.random anywhere in this repo's tests): a
  // fixed-seed LCG shuffle decides where the ONE valid request lands among the 199 refusals.
  const payloads = [];
  for (let i = 0; i < 66; i += 1) payloads.push({ code: `garbage-${i}-not-a-code`, error: 'code_format_invalid' });
  for (let i = 0; i < 66; i += 1) payloads.push({ code: `${CODE}#wrongstate-0123456789`, error: 'code_state_mismatch' });
  for (let i = 0; i < 66; i += 1) payloads.push({ code: LOOPBACK_URL, error: 'code_from_loopback_redirect' });
  payloads.push({ code: 'x'.repeat(5 * 1024), error: 'code_format_invalid' });
  payloads.push({ code: `${CODE}#${STATE}`, error: null });
  assert.equal(payloads.length, 200);

  let seed = 20261025;
  for (let i = payloads.length - 1; i > 0; i -= 1) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const j = seed % (i + 1);
    [payloads[i], payloads[j]] = [payloads[j], payloads[i]];
  }
  assert.equal(payloads.filter((p) => p.error === null).length, 1, 'exactly one valid code in the burst');
  const validAt = payloads.findIndex((p) => p.error === null);

  // All 200 requests are in flight at once; the status probe is issued alongside them, so its
  // latency is measured UNDER the burst ("the server stays responsive").
  const probeStarted = Date.now();
  const statusProbe = api('GET', '/api/services/status').then((res) => ({ res, ms: Date.now() - probeStarted }));
  const responses = await Promise.all(payloads.map((p) => postCode(p.code)));
  const probe = await statusProbe;

  // Exactly one request was accepted, and it is the flow's own tab.
  const accepted = responses.filter((r) => r.status === 200);
  assert.equal(accepted.length, 1, `exactly one code may be accepted, got ${accepted.length}`);
  assert.equal(responses[validAt].status, 200);
  assert.equal(accepted[0].json.sessionId, sessionId);

  // Every other response carries ITS OWN refusal. The flow stays open across the burst on
  // purpose (fixture hold), so a refusal is classified by its payload and never by the race;
  // the two "the sign-in is no longer open" ids are allowed only as a bounded tail, for a host
  // slow enough that the tab exits mid-burst. Never any other id, and never a 5xx.
  const settledIds = new Set(['provider_login_not_open', 'login_tab_gone']);
  const seen = new Map();
  let settled = 0;
  responses.forEach((res, index) => {
    if (payloads[index].error === null) return;
    assert.ok(res.status === 400 || res.status === 409, `unexpected status ${res.status}: ${res.text.slice(0, 200)}`);
    const error = res.json.error;
    if (settledIds.has(error)) { settled += 1; return; }
    assert.equal(error, payloads[index].error, `wrong refusal for ${JSON.stringify(payloads[index].code).slice(0, 40)}`);
    seen.set(error, (seen.get(error) || 0) + 1);
  });
  // Each refusal class is produced by its own payload...
  assert.ok(seen.get('code_format_invalid') >= 1, 'the format refusals were classified');
  assert.ok(seen.get('code_state_mismatch') >= 1, 'the wrong-state refusals were classified');
  assert.ok(seen.get('code_from_loopback_redirect') >= 1, 'the loopback refusals were classified');
  // ...and the tab outlived the burst, so the classified count is the whole burst.
  assert.equal(settled, 0, 'the tab stayed open for the whole burst');

  // No submitted value is ever echoed. The state is the CLI's OWN printed value and normally
  // appears in the flow record the card renders, so only the secret (the code) is absolute.
  for (const res of responses) assert.equal(res.text.includes(CODE), false, `a body echoed the code: ${res.text.slice(0, 200)}`);

  // Exactly ONE line reached the CLI, whatever order the 200 requests were served in. Read
  // after the tab exited, so the log is complete rather than merely "written so far"; the
  // airtight per-request proof (one write, never a replay) is the injected-spy table in
  // tests-integration/provider-login-broker.test.js.
  const completed = await waitForFlow((f) => f.status === 'completed', 'the burst flow settles completed');
  assert.equal(completed.exitCode, 0);
  assert.equal(completed.sessionId, sessionId);

  const written = linesRead().slice(linesBefore);
  assert.deepEqual(written, [`${CODE}#${STATE}`], 'exactly one PTY write of code#state');
  assert.equal(written.length, 1);

  assert.equal(probe.res.status, 200, 'GET /api/services/status answers during the burst');
  assert.ok(probe.ms < 500, `GET /api/services/status took ${probe.ms} ms during the burst`);
});

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// THE HUB LEG.
//
// the three provider routes join the hub's `?machine=<instanceId>` proxy, so a hub page
// (desktop or phone) can read a BOX's sign-in truth and start/complete a sign-in ON that box
// without opening the box's own URL.
//
// below drives the REAL route wiring (lib/api/providers.js + lib/api-router.js) with the
//   proxy's own dependency seam (lib/remote-machine-proxy.js `configure`), the way
//   tests-integration/api-machines.test.js drives lib/api/machines.js. Nothing is bound.
// boots TWO hermetic CTMs (hub + box) — the tests-integration/remote-machine-proxy.test.js
//   shape — and drives the whole sign-in through the HUB's routes with `?machine=`.
// ═══════════════════════════════════════════════════════════════════════════════════════════════

class FakeRequest extends EventEmitter {
  constructor({ method = 'GET', url = '/', headers = {}, body } = {}) {
    super();
    this.method = method;
    this.url = url;
    this.headers = headers;
    this.body = body;
    this.destroyed = false;
  }
  start() {
    queueMicrotask(() => {
      if (this.body !== undefined && this.body !== null) this.emit('data', Buffer.from(this.body));
      this.emit('end');
    });
    return this;
  }
  destroy() { this.destroyed = true; }
}

class FakeResponse {
  constructor() {
    this.status = null;
    this.headers = null;
    this.chunks = [];
    this.ended = false;
    this.headersSent = false;
  }
  writeHead(status, headers) { this.status = status; this.headers = headers || {}; this.headersSent = true; return this; }
  end(chunk) { if (chunk !== undefined) this.chunks.push(Buffer.from(String(chunk))); this.ended = true; }
  get text() { return Buffer.concat(this.chunks).toString('utf8'); }
  get json() { try { return JSON.parse(this.text); } catch { return null; } }
}

// The box's answer, as a plain fetch Response stand-in (the shape the proxy consumes).
function boxJsonResponse(status, payload) {
  return {
    status,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => JSON.stringify(payload),
  };
}

const BOX_ROW = Object.freeze({
  instanceId: 'wp3-box-1',
  displayName: 'Box',
  url: 'http://127.0.0.1:9',
  enabled: true,
  health: 'reachable',
});

// The hub's own process env, exactly as buildPeerControlHeaders reads it.
const HUB_ENV = Object.freeze({
  CTM_INSTANCE_ID: '',
  CTM_INSTANCE_TAG: 'wp3-hub',
  CTM_SYNC_PEER_TOKEN: 'wp3-hub-peer-token',
});

// The hub's OWN broker: a stub, because "without `?machine=` the hub answers from its own broker"
// is exactly what a call count proves. Nothing here reaches a CLI or a tab.
function stubBroker() {
  const calls = [];
  return {
    calls,
    async getState() {
      calls.push('getState');
      return { ok: true, providers: { claude: { id: 'claude', status: 'signed_out', account: { signedIn: false }, flow: null } } };
    },
    async start(providerId) {
      calls.push('start:' + providerId);
      return { ok: true, status: 200, provider: providerId, sessionId: 'hub-local-session' };
    },
    async submitCode(providerId) {
      calls.push('submitCode:' + providerId);
      return { ok: true, status: 200, provider: providerId, sessionId: 'hub-local-session' };
    },
  };
}

let providersRegistered = false;
function wireProviders(broker) {
  providersApi.configure({ providerLoginBroker: broker, readJsonRequestBody: async () => ({}) });
  if (!providersRegistered) {
    providersApi.register();
    providersRegistered = true;
  }
}

async function dispatchApiRequest(method, url, { body, headers = {} } = {}) {
  const req = new FakeRequest({ method, url, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = new FakeResponse();
  req.start();
  const handled = await dispatchApi(req, res, new URL(url, 'http://127.0.0.1'));
  return { handled, res, req };
}

function installProxyDeps({ fetchImpl, env = HUB_ENV } = {}) {
  proxy.configure({
    env,
    localInstanceId: 'hub-instance',
    registry: { listMachines: () => ({ machines: [BOX_ROW], hubNetworkSuspect: false }) },
    fetchImpl,
  });
}

test('the three provider routes reach the box with the peer bearer and return its status/body verbatim', async (t) => {
  t.after(() => proxy.configure(null));
  const broker = stubBroker();
  wireProviders(broker);

  const seen = [];
  const boxAnswers = {
    '/api/providers/login-state': [200, { ok: true, providers: { claude: { id: 'claude', status: 'signed_out', account: { signedIn: false }, flow: null } }, from: 'box' }],
    '/api/providers/claude/login': [200, { ok: true, provider: 'claude', sessionId: 'box-session-1', from: 'box' }],
    // A non-2xx is returned VERBATIM too — the hub never re-classifies the box's refusal.
    '/api/providers/claude/login/code': [400, { ok: false, status: 400, error: 'code_state_mismatch', from: 'box' }],
  };
  installProxyDeps({
    fetchImpl: (url, options) => {
      seen.push({ url, options });
      const hit = boxAnswers[new URL(url).pathname];
      assert.ok(hit, `the box was dialled at an unexpected path: ${url}`);
      return boxJsonResponse(hit[0], hit[1]);
    },
  });

  // 1. the READ — GET /api/providers/login-state?machine=<id>
  const read = await dispatchApiRequest('GET', `/api/providers/login-state?machine=${BOX_ROW.instanceId}`);
  assert.equal(read.handled, true, 'a machine-routed login-state read is answered by the proxy');
  assert.equal(read.res.status, 200);
  assert.deepEqual(read.res.json, boxAnswers['/api/providers/login-state'][1], 'the box body is returned verbatim');
  assert.equal(seen[0].url, 'http://127.0.0.1:9/api/providers/login-state', 'the routing field is stripped from the forwarded query');
  assert.equal(seen[0].options.headers.Authorization, 'Bearer wp3-hub-peer-token', 'the peer bearer authenticates the forward');
  assert.equal(seen[0].options.headers['X-CTM-Sync-Peer'], 'wp3-hub');
  assert.equal(seen[0].options.method, 'GET');

  // 2. the START — POST /api/providers/claude/login?machine=<id>
  const start = await dispatchApiRequest('POST', `/api/providers/claude/login?machine=${BOX_ROW.instanceId}`, { body: {} });
  assert.equal(start.handled, true);
  assert.equal(start.res.status, 200);
  assert.deepEqual(start.res.json, boxAnswers['/api/providers/claude/login'][1]);
  assert.equal(seen[1].url, 'http://127.0.0.1:9/api/providers/claude/login');
  assert.equal(seen[1].options.headers.Authorization, 'Bearer wp3-hub-peer-token');
  assert.equal(seen[1].options.method, 'POST');
  assert.equal(seen[1].options.body, '{}', 'the body is forwarded as-is (machine was never in it)');

  // 3. the CODE — POST /api/providers/claude/login/code?machine=<id>
  const code = await dispatchApiRequest('POST', `/api/providers/claude/login/code?machine=${BOX_ROW.instanceId}`, { body: { code: 'abc#def' } });
  assert.equal(code.handled, true);
  assert.equal(code.res.status, 400, "the box's refusal status is not rewritten");
  assert.deepEqual(code.res.json, boxAnswers['/api/providers/claude/login/code'][1]);
  assert.equal(seen[2].url, 'http://127.0.0.1:9/api/providers/claude/login/code');
  assert.deepEqual(JSON.parse(seen[2].options.body), { code: 'abc#def' }, 'the code travels to the box, and only there');

  // The hub's OWN broker was never consulted: a machine-routed request is not answered locally.
  assert.deepEqual(broker.calls, []);
});

test('the header routes too, an unknown machine is 404, and no request is ever sent bare', async (t) => {
  t.after(() => proxy.configure(null));
  const broker = stubBroker();
  wireProviders(broker);

  // X-CTM-Machine routes exactly like ?machine= (the two spellings the picker already uses).
  const seen = [];
  installProxyDeps({ fetchImpl: (url, options) => { seen.push({ url, options }); return boxJsonResponse(200, { ok: true }); } });
  const byHeader = await dispatchApiRequest('POST', '/api/providers/claude/login', { body: {}, headers: { 'X-CTM-Machine': BOX_ROW.instanceId } });
  assert.equal(byHeader.handled, true);
  assert.equal(seen[0].url, 'http://127.0.0.1:9/api/providers/claude/login');
  assert.equal(seen[0].options.headers.Authorization, 'Bearer wp3-hub-peer-token');

  // An id the registry does not hold is the proxy's own 404 — never a local sign-in.
  const unknown = await dispatchApiRequest('GET', '/api/providers/login-state?machine=nope');
  assert.equal(unknown.handled, true);
  assert.equal(unknown.res.status, 404);
  assert.equal(unknown.res.json.code, 'machine_unknown');
  assert.deepEqual(broker.calls, []);

  // no peer credential is a 503 CONFIGURATION error, and nothing is dialled.
  proxy.configure({
    env: {},
    localInstanceId: 'hub-instance',
    registry: { listMachines: () => ({ machines: [BOX_ROW], hubNetworkSuspect: false }) },
    buildPeerControlHeaders: () => null,
    fetchImpl: () => { throw new Error('a bare request must never be sent'); },
  });
  for (const [method, path] of [
    ['GET', `/api/providers/login-state?machine=${BOX_ROW.instanceId}`],
    ['POST', `/api/providers/claude/login?machine=${BOX_ROW.instanceId}`],
    ['POST', `/api/providers/claude/login/code?machine=${BOX_ROW.instanceId}`],
  ]) {
    const refused = await dispatchApiRequest(method, path, { body: {} });
    assert.equal(refused.handled, true, `${method} ${path} is answered by the proxy`);
    assert.equal(refused.res.status, 503, `${method} ${path}`);
    assert.equal(refused.res.json.code, 'peer_credential_missing', `${method} ${path}`);
    assert.equal(refused.res.json.machine, BOX_ROW.instanceId);
  }
  assert.deepEqual(broker.calls, [], 'a credential-less request never reaches the local broker either');
});

test('without `?machine=` the hub answers from its OWN broker, byte for byte', async (t) => {
  t.after(() => proxy.configure(null));
  const broker = stubBroker();
  wireProviders(broker);
  // Any forward at all would be a bug: prove it by making the fetch explosive.
  installProxyDeps({ fetchImpl: () => { throw new Error('the local path must never dial a box'); } });

  const read = await dispatchApiRequest('GET', '/api/providers/login-state');
  assert.equal(read.handled, true);
  assert.equal(read.res.status, 200);
  assert.deepEqual(read.res.json, { ok: true, providers: { claude: { id: 'claude', status: 'signed_out', account: { signedIn: false }, flow: null } } },
    'the unchanged local answer');

  const start = await dispatchApiRequest('POST', '/api/providers/claude/login', { body: { cwd: '/tmp' } });
  assert.equal(start.handled, true);
  assert.equal(start.res.status, 200);
  assert.deepEqual(start.res.json, { ok: true, status: 200, provider: 'claude', sessionId: 'hub-local-session' });

  const code = await dispatchApiRequest('POST', '/api/providers/claude/login/code', { body: { code: 'abc#def' } });
  assert.equal(code.handled, true);
  assert.equal(code.res.status, 200);
  assert.deepEqual(code.res.json, { ok: true, status: 200, provider: 'claude', sessionId: 'hub-local-session' });

  assert.deepEqual(broker.calls, ['getState', 'start:claude', 'submitCode:claude'], 'each request reached the hub\'s own broker once');
});

// ── two hermetic CTMs (hub + box) ──
//
// The routes above prove the PROXY leg with an injected fetch. This proves the same three routes
// over a REAL hub→box dial: a box booted with the fixture CLI, a hub that has the box
// registered in its own machine registry, and every request made against the HUB.
//
// NOTE (measured, not assumed): the box's `account.signedIn` is `null` on ANY hermetic/non-primary
// instance — lib/coding-agent-auth.probeAccount() short-circuits to `probe_unavailable` unless
// hostIdentityAccessAllowed() (lib/host-identity-access.js: primary data dir AND not a hermetic
// child) or an in-process spawn/env/now injection says otherwise. There is no env seam for the
// server's own probeAll() call, and forcing one would run the developer's real `claude auth status` — forbidden here. So the hub can only ever read `unknown` from a hermetic box; the
// `signed_in`/`signed_out` half of the mapping is proven against the SAME body shape with the hub's
// own probe seam (test 2 below), and reported as such.
const PEER_TOKEN = 'peer-token-for-the-hub-box-leg';

async function bootCtm(prefix, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(dir, 'home');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const booted = await startServer({ dataDir, env: { HOME: home, SHELL: LOGIN_SHELL, ...env } });
  return { ...booted, dir, home, dataDir };
}

async function jsonApi(base, method, pathname, body) {
  const init = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { 'Content-Type': 'application/json' };
  }
  const res = await fetch(`${base}${pathname}`, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* expected: a non-JSON body is asserted on as text */ }
  return { status: res.status, text, json };
}

test('a hub drives a whole sign-in ON a registered box through `?machine=`, and the BOX\'s own flow completes', async () => {
  const boxStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'box-state-'));
  const box = await bootCtm('box-', {
    CTM_SYNC_PEER_TOKEN: PEER_TOKEN,
    CTM_INSTANCE_TAG: 'box',
    CTM_PROVIDER_LOGIN_CLAUDE_CLI: FIXTURE_CLI,
    FAKE_CLAUDE_STATE_DIR: boxStateDir,
    FAKE_CLAUDE_STATE: STATE,
    FAKE_CLAUDE_CODE: CODE,
  });
  // The hub ticks its machine sweep every second (CTM_SYNC_POLL_INTERVAL_MS, min 1000): that is
  // the loop the next agent-auth tick rides, and it is the hub's own — no test-side
  // timer massages it.
  const hub = await bootCtm('hub-', {
    CTM_SYNC_PEER_TOKEN: PEER_TOKEN,
    CTM_INSTANCE_TAG: 'hub',
    CTM_SYNC_POLL_INTERVAL_MS: '1000',
  });
  try {
    // 1. register the box on the hub, exactly like Settings → Machines does.
    const registered = await jsonApi(hub.url, 'POST', '/api/machines', { url: box.url, displayName: 'box' });
    assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 300)}`);
    assert.equal(registered.json.ok, true, registered.text.slice(0, 300));
    const boxId = registered.json.machine.instanceId;
    assert.ok(boxId, 'the hub pinned the box\'s manifest identity');
    assert.notEqual(boxId, '', 'and it is not blank');

    // 2. THE HUB HAS NO FLOW OF ITS OWN — whatever the next steps read came from the box.
    const hubOwn = await jsonApi(hub.url, 'GET', '/api/providers/login-state');
    assert.equal(hubOwn.status, 200);
    assert.equal(hubOwn.json.providers.claude.flow, null, 'the hub has never opened a local sign-in');
    const remote = (json) => json && json.providers && json.providers.claude;

    // 3. start the sign-in THROUGH THE HUB, scoped to the box.
    const started = await jsonApi(hub.url, 'POST', `/api/providers/claude/login?machine=${encodeURIComponent(boxId)}`, {});
    assert.equal(started.status, 200, `POST /login?machine=: ${started.status} ${started.text.slice(0, 300)}`);
    assert.equal(started.json.ok, true, started.text.slice(0, 300));
    const sessionId = started.json.sessionId;
    assert.ok(sessionId, 'the box\'s own login tab answered with a session id');

    // 4. the HUB's read of that box shows the flow the BOX's fixture CLI printed.
    const flowed = await waitFor(async () => {
      const res = await jsonApi(hub.url, 'GET', `/api/providers/login-state?machine=${encodeURIComponent(boxId)}`);
      const claude = remote(res.json);
      return claude && claude.flow && claude.flow.sessionId === sessionId
        && claude.flow.codeEntry === 'paste' && claude.flow.verificationUrl
        ? claude : false;
    }, { intervalMs: 100, label: 'the hub reads the box\'s printed link and code box' });
    assert.equal(flowed.flow.verificationUrl, AUTHORIZE_URL);
    assert.equal(flowed.flow.state, STATE);
    assert.equal(flowed.flow.status, 'awaiting_user');
    assert.equal(JSON.stringify(flowed).includes('data-show-sign-in-tab'), false);

    // ...and the same flow is the BOX's own: read it straight from the box, no proxy involved.
    const boxOwn = await jsonApi(box.url, 'GET', '/api/providers/login-state');
    assert.equal(boxOwn.status, 200);
    assert.equal(remote(boxOwn.json).flow.sessionId, sessionId, 'the hub was reading the BOX\'s flow, not one of its own');
    assert.equal(remote(boxOwn.json).flow.verificationUrl, AUTHORIZE_URL);
    // The box's account block is the shape the hub mirrors (part 2 uses it verbatim).
    assert.equal(remote(boxOwn.json).account.signedIn, null, 'a hermetic box cannot report a real sign-in verdict (see the file note)');

    // 5. hand the code back THROUGH THE HUB; the box's tab gets it and the box's flow completes.
    const submitted = await jsonApi(hub.url, 'POST', `/api/providers/claude/login/code?machine=${encodeURIComponent(boxId)}`, { code: CALLBACK_URL });
    assert.equal(submitted.status, 200, submitted.text.slice(0, 300));
    assert.equal(submitted.json.ok, true);
    assert.equal(submitted.json.sessionId, sessionId);
    assert.equal(submitted.text.includes(CODE), false, 'the code is never echoed, on the hub or the box');

    const completed = await waitFor(async () => {
      const res = await jsonApi(hub.url, 'GET', `/api/providers/login-state?machine=${encodeURIComponent(boxId)}`);
      const claude = remote(res.json);
      return claude && claude.flow && claude.flow.status === 'completed' ? claude.flow : false;
    }, { intervalMs: 100, label: 'the box\'s flow settles completed, read through the hub' });
    assert.equal(completed.exitCode, 0);
    assert.equal(completed.sessionId, sessionId);
    // The single PTY line the box's fake CLI read is the vendor shape — proof the code travelled
    // all the way to the box's tab and nowhere else.
    const lines = fs.readFileSync(path.join(boxStateDir, 'lines.log'), 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(lines, [`${CODE}#${STATE}`]);

    // 6. the hub's OWN sweep reads that box's verdict into /api/machines (the `agents` column the
    //    Machines page renders). The tick is the hub's; nothing here drives it.
    const machine = await waitFor(async () => {
      const res = await jsonApi(hub.url, 'GET', '/api/machines');
      if (res.status !== 200 || !res.json || !Array.isArray(res.json.machines)) return false;
      const row = res.json.machines.find((m) => m.instanceId === boxId);
      return row && row.agents && row.agents.checkedAt ? row : false;
    }, { intervalMs: 250, label: 'the hub\'s sweep reads the box\'s agent verdict' });
    assert.equal(machine.agents.claude, 'unknown', 'the box is a hermetic instance: its own probe is gated off, so the hub can only read `unknown`');
    assert.equal(machine.agents.codex, 'unknown');
    assert.ok(machine.agents.checkedAt > 0, 'the verdict carries the hub clock of the read');
  } finally {
    await Promise.all([hub.stop(), box.stop()]);
    fs.rmSync(boxStateDir, { recursive: true, force: true });
    fs.rmSync(hub.dir, { recursive: true, force: true });
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

// The `/api/machines` `agents` verdict is `signedIn -> signed_in|signed_out|unknown`
// (lib/machine-registry.js `_agentLoginState`), read from the box's `/api/providers/login-state`
// over the same peer leg the proxy uses. Driven here in-process, with the hub's own registry and an
// injected fetch carrying the SAME body shape the real box answered above.
function fakeRegistryDb(rows) {
  const map = new Map(rows.map((row) => [row.instanceId, { ...row }]));
  return {
    listMachineRows: () => [...map.values()].map((row) => ({ ...row })),
    upsertMachineRow: () => 1,
    recordMachineProbe: () => 1,
    replaceRosterMachines: () => ({ upserted: 0, deleted: 0 }),
    deleteMachineRow: () => 1,
  };
}

test('the hub\'s tick maps the box\'s `account.signedIn` to the three-state `agents` verdict', async () => {
  machineRegistry._resetMachineRegistryStateForTests();
  // The body the REAL hermetic box answered with (test 1), with only `signedIn` varied: the
  // `true`/`false` branches are what a real signed-in/signed-out box would report.
  const boxBody = (signedIn) => ({
    ok: true,
    providers: {
      claude: { id: 'claude', status: 'unknown', account: { agentId: 'claude-code', signedIn, email: '', plan: '', reason: '' }, flow: null },
      codex: { id: 'codex', status: 'unknown', account: { agentId: 'codex', signedIn: false, email: '', plan: '' }, flow: null },
    },
  });
  const verdictFor = async (signedIn) => {
    machineRegistry._resetMachineRegistryStateForTests();
    const fetchImpl = async (url) => (String(url).endsWith('/api/sync/manifest')
      ? { ok: true, status: 200, json: async () => ({ manifest: { instanceId: 'wp3-box-1' } }) }
      : { ok: true, status: 200, json: async () => boxBody(signedIn) });
    await machineRegistry.probeMachinesOnce({ fetchImpl }, {
      db: fakeRegistryDb([{ instanceId: 'wp3-box-1', displayName: 'box', url: 'http://127.0.0.1:9', enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: 0 }]),
      peerHeaders: { Authorization: 'Bearer ' + PEER_TOKEN },
    });
    return machineRegistry.agentAuthFor('wp3-box-1');
  };

  assert.equal((await verdictFor(true)).claude, 'signed_in');
  assert.equal((await verdictFor(false)).claude, 'signed_out');
  assert.equal((await verdictFor(null)).claude, 'unknown', 'the hermetic box\'s value');
  assert.equal((await verdictFor(undefined)).claude, 'unknown');
  assert.equal((await verdictFor('yes')).claude, 'unknown', 'only an explicit boolean is a verdict');
  // A never-probed machine has no verdict at all (the route serves the unknown default).
  machineRegistry._resetMachineRegistryStateForTests();
  assert.equal(machineRegistry.agentAuthFor('wp3-box-1'), null);
  machineRegistry._resetMachineRegistryStateForTests();
});

// The gws provider's credential check follows an INSTALLER instance's own routing map
// with MEMDA_INSTALL_ROOT set, the map is the one
// packages/shared/gws-paths.js resolveGwsPaths names for that install, never the primary's
// own gws-account-map.json; MEMDA_DATA_DIR alone does not move it.
test('gws provider follows MEMDA_INSTALL_ROOT (an install own routing map, not the primary one); MEMDA_DATA_DIR alone does not move it', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-provider-gws-inst-'));
  try {
    const instRoot = path.join(home, 'inst');
    const instData = path.join(instRoot, 'gws');
    fs.mkdirSync(instData, { recursive: true });
    fs.mkdirSync(path.join(home, '.memda', 'data'), { recursive: true });
    fs.writeFileSync(path.join(home, '.memda', 'data', 'gws-account-map.json'), JSON.stringify({ version: 1, accounts: {} }));
    const broker = new ProviderLoginBroker({ env: { HOME: home, MEMDA_INSTALL_ROOT: instRoot, MEMDA_DATA_DIR: path.join(instRoot, 'data') }, configDir: path.join(home, 'ctm') });
    assert.equal((await broker.getState()).providers.gws.status, 'not_authenticated', 'the primary map must not count');
    const migrated = new ProviderLoginBroker({ env: { HOME: home, MEMDA_DATA_DIR: path.join(home, 'migrated') }, configDir: path.join(home, 'ctm2') });
    assert.equal((await migrated.getState()).providers.gws.credential.path, '~/.memda/data/gws-account-map.json');
    fs.writeFileSync(path.join(instData, 'gws-account-map.json'), JSON.stringify({ version: 1, accounts: {} }));
    const state = await broker.getState();
    assert.equal(state.providers.gws.status, 'authenticated');
    assert.equal(state.providers.gws.credential.path, path.join(instData, 'gws-account-map.json'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ─── the HTTP leg ───
// The THREE usage-limit routes on the REAL booted server: the list is served by the boot service and
// starts empty; an unknown episode key answers the service's own 404 (the route adds no decision of
// its own); and each row exists in the auth table, because a route with no row is
// `403 auth_rule_missing` by design: all three are machine-routed, so the hub reaches the box
// that owns the episodes over the peer bearer — the local (no `?machine=`) path is what is exercised
// here, byte for byte.
test('GET /api/usage-limit/episodes is served by the boot service and starts empty', async () => {
  const res = await api('GET', '/api/usage-limit/episodes');
  assert.equal(res.status, 200, res.text.slice(0, 300));
  assert.deepEqual(res.json, { episodes: [] }, 'a box with no limit episode lists none');
});

test('POST resume of an unknown episode key is the service\'s own 404', async () => {
  const res = await api('POST', '/api/usage-limit/episodes/deadbeef/resume', { signal: 'owner' });
  assert.equal(res.status, 404, res.text.slice(0, 300));
  assert.deepEqual(res.json, { ok: false, error: 'episode_not_found' });
});

// The path captures are decoded by the route, so a malformed percent-escape is the
// CALLER's error, answered as a named 400 — never an unhandled URIError surfacing as a 500. Driven over
// the real booted server, i.e. through the real router and the real auth rule for each path.
test('a malformed percent-escape in a path capture is a named 400, never a 500', async () => {
  const resume = await api('POST', '/api/usage-limit/episodes/%zz/resume', { signal: 'owner' });
  assert.equal(resume.status, 400, resume.text.slice(0, 300));
  assert.deepEqual(resume.json, { ok: false, error: 'invalid_key' });

  const label = await api('PUT', '/api/usage-limit/accounts/%zz/label', { label: 'x' });
  assert.equal(label.status, 400, label.text.slice(0, 300));
  assert.deepEqual(label.json, { ok: false, error: 'invalid_identity_ref' });

  // A bare trailing percent is the same class of malformed escape, and a good escape still works.
  const bare = await api('POST', '/api/usage-limit/episodes/deadbeef%/resume', { signal: 'owner' });
  assert.equal(bare.status, 400, bare.text.slice(0, 300));
  assert.deepEqual(bare.json, { ok: false, error: 'invalid_key' });
  const encoded = await api('POST', '/api/usage-limit/episodes/%64eadbeef/resume', { signal: 'owner' });
  assert.equal(encoded.status, 404, encoded.text.slice(0, 300));
  assert.deepEqual(encoded.json, { ok: false, error: 'episode_not_found' });
});

test('the three usage-limit routes each carry an auth row, reach-tagged and peer-control', () => {
  const { getHttpAuthRule } = require('../lib/auth-rules');
  const rows = [
    // [method, a concrete path, scope, mutation, stepUp, reach]
    ['GET', '/api/usage-limit/episodes', 'read', false, 'never', 'read'],
    ['POST', '/api/usage-limit/episodes/abc123/resume', 'respond', true, 'remote', 'drive'],
    ['PUT', '/api/usage-limit/accounts/abc123/label', 'respond', true, 'remote', 'drive'],
  ];
  for (const [method, pathname, scope, mutation, stepUp, reach] of rows) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} has an auth row`);
    assert.equal(rule.scope, scope, `${method} ${pathname} scope`);
    assert.equal(rule.mutation, mutation, `${method} ${pathname} mutation`);
    assert.equal(rule.stepUp, stepUp, `${method} ${pathname} step-up`);
    assert.equal(rule.reach, reach, `${method} ${pathname} reach tag`);
    assert.equal(rule.peerControl, true, `${method} ${pathname} is reachable over the peer bearer`);
  }
});
