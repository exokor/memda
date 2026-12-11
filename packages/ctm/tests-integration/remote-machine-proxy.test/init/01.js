'use strict';
const S = require('../state');
const papi = require('../parts/01-api');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const HUB_TAG = 'ctm-wp4-hub';
const BOX_TAG = 'ctm-wp4-box';
const OBSERVED_AT = 1_731_111_111_000;
const HUB_HIDDEN_REPO_NAME = 'wp1-box-only-repo';
const BOX_HIDDEN_REPO_NAME = 'wp1-hub-only-repo';



// THE REMOTE PICKER PROXY — acceptance test.
//
// The picker asks the HUB for projects/suggestions/status; when a machine is selected the answers
// must come from the BOX, because the box's filesystem is the truth about where a session on the
// box can start. lib/remote-machine-proxy.js is the one entry point:
//
//     maybeProxyMachineRequest(req, res, url, { route }) -> true (answered) | false (fall through)
//
// (hermetic) — the hook driven directly with a fake req/res and an injected registry/fetch.
//    Every refusal branch (404 machine_unknown, 502 machine_unreachable NAMING the machine, 400
//    machine_source_mixed), the "not machine-routed at all" identity of the local path, the
//    `machine == this instance` fall-through with the request body REPLAYED byte-for-byte, and the
//    strip of the routing field from what the box receives.
//
// (live) — TWO REAL CTM instances on leased ports: the hub (its machine registry holds the box
//    through the real POST /api/machines pin, its peer bearer configured) and the box (its own
//    data dir and HOME, the same CTM_SYNC_PEER_TOKENS so it authorises the hub). That is proven
//    against the hub's REAL registry rows and the REAL box HTTP surface: /api/projects and
//    /api/path-suggest and /api/path-status all answer with the BOX's filesystem, the box's own
//    rows are the ones returned, and stopping the box turns the same call into a 502 that names it.
//
// WIRING. The three picker routes are wired in lib/api/misc-ops.js and POST /api/worktrees/create
// in lib/api/worktrees.js; the test drives all four over real hub HTTP, routed by ?machine= (routing
// never reads the body), plus the hook directly for the refusal shapes.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.before = __split_t.before; S.after = __split_t.after; }

{ const __split_t = require('node:events'); S.EventEmitter = __split_t.EventEmitter; }
{ const __split_t = require('../../../../../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }




{ const __split_t = require('node:child_process'); S.execFileSync = __split_t.execFileSync; }

{ const __split_t = require('../../../../../tools/wait-for'); S.hangGuardMsFor = __split_t.hangGuardMsFor; S.waitFor = __split_t.waitFor; }
{ const __split_t = require('../../../tests/helpers/server-fixture'); S.startServer = __split_t.startServer; }
S.proxy = require('../../../lib/remote-machine-proxy');
S.gitUtils = require('../../../git-utils');

S.HANG_GUARD_MS = S.hangGuardMsFor(S.__filename);

// The Memda HTTP protocol root: a stable route prefix, not a repository path. Composed from here so
// no test literal spells it as a directory (the oss export re-spells this tree's layout).




// The sync peer bearer is the ONLY credential (one token per host, no new secret).
S.PEER_TOKENS = `${HUB_TAG}=hub-peer-token,${BOX_TAG}=box-peer-token`;
S.KIND_OPTOUT = {
  CTM_SYNC_SETTINGS_ENABLED: '0',
  CTM_SYNC_SESSIONS_ENABLED: '0',
  CTM_SYNC_POLL_INTERVAL_MS: '600000',
};

// ---------------------------------------------------------------------------------------------
// The hook contract, hermetic
// ---------------------------------------------------------------------------------------------

// A minimal IncomingMessage stand-in: the hook only ever needs method/url/headers and the body
// stream events (data/end/error) — the same surface readJsonRequestBody / _worktreeReadJsonBody
// subscribe to.
S.FakeRequest = class FakeRequest extends S.EventEmitter {
  constructor({ method = 'GET', url = '/', headers = {}, body = undefined } = {}) {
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
};

S.FakeResponse = class FakeResponse {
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
};

S.BOX_ROW = Object.freeze({
  instanceId: 'svg-box-1',
  displayName: 'Studio Box',
  url: 'http://127.0.0.1:9',
  enabled: true,
  health: 'reachable',
});

S.proxyLines = (lines) => lines.filter((line) => line.startsWith('[remote-proxy] '));

S.test('a request with no `machine` is not touched at all (the local path is byte-identical)', async () => {
  for (const [method, url] of [['GET', '/api/projects'], ['GET', '/api/path-suggest?q=/tmp/'], ['POST', '/api/path-status']]) {
    const { handled, res } = await papi.callHook({ method, url, body: method === 'POST' ? '{"paths":["/tmp"]}' : undefined });
    assert.equal(handled, false, `${method} ${url} must fall through`);
    assert.equal(res.headersSent, false, 'nothing may be written to the response');
    assert.equal(res.ended, false);
  }
});

S.test('a route the proxy does not own is never proxied even with a machine param', async () => {
  const { handled, res } = await papi.callHook({ url: '/api/sessions?machine=svg-box-1' });
  assert.equal(handled, false);
  assert.equal(res.headersSent, false);
});

S.test('an unknown machine is a 404 machine_unknown', async () => {
  const { handled, res } = await papi.callHook({ url: '/api/projects?machine=nope' });
  assert.equal(handled, true);
  assert.equal(res.status, 404);
  assert.equal(res.json.code, 'machine_unknown');
  assert.equal(res.json.machine, 'nope');
});

S.test('an unreachable machine is a 502 machine_unreachable that NAMES the machine', async () => {
  const cases = [
    ['the forward throws (connection refused)', () => { throw new Error('ECONNREFUSED'); }],
    ['the forward times out', () => new Promise(() => { /* never settles */ })],
  ];
  for (const [what, fetchImpl] of cases) {
    const { handled, res } = await papi.callHook({
      url: '/api/projects?machine=svg-box-1',
      // Injected clock: the timeout timer fires on the next microtask, no real wait.
      deps: papi.hookDeps({ fetchImpl, setTimeoutFn: (fn) => { queueMicrotask(fn); return 0; }, clearTimeoutFn: () => {} }),
    });
    assert.equal(handled, true, what);
    assert.equal(res.status, 502, what);
    assert.equal(res.json.code, 'machine_unreachable', what);
    assert.equal(res.json.machine, 'svg-box-1', what);
    assert.equal(res.json.machineName, 'Studio Box', 'the validation copy can name the machine');
    assert.match(res.json.error, /Studio Box/, what);
  }
});

// ── The failure trace and the "box is restarting" name ──────────────────

S.test('a proxied request against a CLOSED port writes exactly one [remote-proxy] line with status=502', async () => {
  // A real loopback port with nothing bound to it: the forward is a genuine ECONNREFUSED, not a
  // stubbed throw. The hub must leave one attributable line behind — the earlier failure left none.
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const port = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));

  const rows = [{ ...S.BOX_ROW, url: `http://127.0.0.1:${port}` }];
  const { result, lines } = await papi.captureProxyLog(() => papi.callHook({
    method: 'POST',
    url: '/api/worktrees/create?machine=svg-box-1',
    body: JSON.stringify({ name: 'wt-1', cwd: '/tmp/repo' }),
    deps: papi.hookDeps({
      registry: { listMachines: () => ({ machines: rows, hubNetworkSuspect: false }) },
      fetchImpl: globalThis.fetch,
    }),
  }));

  assert.equal(result.handled, true);
  assert.equal(result.res.status, 502);
  assert.equal(result.res.json.code, 'machine_unreachable');
  const trace = S.proxyLines(lines);
  assert.equal(trace.length, 1, `exactly one [remote-proxy] line: ${JSON.stringify(lines)}`);
  assert.match(trace[0], /\[remote-proxy\] POST \/api\/worktrees\/create /);
  assert.match(trace[0], /machine=svg-box-1 /);
  assert.match(trace[0], /status=502 /);
  assert.match(trace[0], /elapsedMs=\d+/);
});

S.test('the timeout path is traced too, and a 503 credential refusal gets its own line', async () => {
  const timing = { setTimeoutFn: (fn) => { queueMicrotask(fn); return 0; }, clearTimeoutFn: () => {} };

  const timedOut = await papi.captureProxyLog(() => papi.callHook({
    url: '/api/projects?machine=svg-box-1',
    deps: papi.hookDeps({ fetchImpl: () => new Promise(() => { /* never settles */ }), ...timing }),
  }));
  assert.equal(timedOut.result.res.status, 502);
  assert.equal(S.proxyLines(timedOut.lines).length, 1);
  assert.match(S.proxyLines(timedOut.lines)[0], /status=502 detail=timeout /);

  const refused = await papi.captureProxyLog(() => papi.callHook({
    url: '/api/projects?machine=svg-box-1',
    deps: papi.hookDeps({ buildPeerControlHeaders: () => null }),
  }));
  assert.equal(refused.result.res.status, 503);
  assert.equal(S.proxyLines(refused.lines).length, 1);
  assert.match(S.proxyLines(refused.lines)[0], /status=503 detail=peer_credential_missing /);
});

S.test('cleanup owner deadline remains armed through a stalled response body', async () => {
  let beginBody;
  const bodyStarted = new Promise(resolve => { beginBody = resolve; });
  let releaseBody;
  const body = new Promise(resolve => { releaseBody = resolve; });
  let fireDeadline;
  let cleared = false;
  let aborted = false;
  const pending = papi.callHook({
    method: 'POST', url: '/api/sessions/cleanup/preview?machine=svg-box-1', body: JSON.stringify({mode:'all',query:'merge'}),
    deps: papi.hookDeps({
      setTimeoutFn: fn => { fireDeadline = fn; return {unref() {}}; },
      clearTimeoutFn: () => { cleared = true; },
      fetchImpl: async (_url, options) => {
        options.signal.addEventListener('abort', () => { aborted = true; });
        return {status:200,headers:{get:()=>'application/json'},text:() => { beginBody(); return body; }};
      },
    }),
  });
  try {
    await bodyStarted;
    assert.equal(cleared,false,'the owner budget must include reading its response body');
    fireDeadline();
    const result = await pending;
    assert.equal(result.res.status,502);
    assert.equal(result.res.json.code,'machine_unreachable');
    assert.equal(aborted,true);
    assert.equal(cleared,true);
  } finally {
    // Even a red assertion releases the deliberately stalled peer body.
    releaseBody('{}');
    await pending;
  }
});

S.test('a body-only local refusal (404 unknown machine) is not a forward failure and is never traced', async () => {
  const { lines } = await papi.captureProxyLog(() => papi.callHook({ url: '/api/projects?machine=nope' }));
  assert.deepEqual(S.proxyLines(lines), []);
});

S.test('a forwarded 400 whose body carries a JSON `code` logs status AND that code', async () => {
  const payload = { ok: false, code: 'cwd_not_a_git_work_tree', error: 'not a git work tree' };
  const { result, lines } = await papi.captureProxyLog(() => papi.callHook({
    method: 'POST',
    url: '/api/path-status?machine=svg-box-1',
    body: JSON.stringify({ paths: ['/tmp/repo'] }),
    deps: papi.hookDeps({ fetchImpl: () => papi.jsonResponse(400, payload) }),
  }));

  assert.equal(result.handled, true);
  assert.equal(result.res.status, 400, 'the box status passes through verbatim');
  assert.equal(result.res.text, JSON.stringify(payload), 'the box body passes through verbatim');
  const trace = S.proxyLines(lines);
  assert.equal(trace.length, 1, `exactly one [remote-proxy] line: ${JSON.stringify(lines)}`);
  assert.match(
    trace[0],
    /^\[remote-proxy\] POST \/api\/path-status machine=svg-box-1 status=400 code=cwd_not_a_git_work_tree detail=upstream elapsedMs=\d+$/,
  );
});

S.test('a non-JSON body, and JSON without a `code`, log status + detail=upstream and NO code', async () => {
  const cases = [
    ['a non-JSON body', '<html>the box is restarting</html>', 'text/html'],
    ['a JSON body with no `code`', JSON.stringify({ ok: false, error: 'nope' }), 'application/json'],
  ];
  for (const [what, body, contentType] of cases) {
    const { result, lines } = await papi.captureProxyLog(() => papi.callHook({
      url: '/api/projects?machine=svg-box-1',
      deps: papi.hookDeps({ fetchImpl: () => papi.boxResponse(400, body, contentType) }),
    }));
    assert.equal(result.handled, true, what);
    assert.equal(result.res.status, 400, what);
    assert.equal(result.res.text, body, `${what}: the box body is returned verbatim`);
    const trace = S.proxyLines(lines);
    assert.equal(trace.length, 1, `${what}: exactly one [remote-proxy] line: ${JSON.stringify(lines)}`);
    assert.match(trace[0], /^\[remote-proxy\] GET \/api\/projects machine=svg-box-1 status=400 detail=upstream elapsedMs=\d+$/, what);
    assert.doesNotMatch(trace[0], /code=/, what);
    assert.ok(!trace[0].includes(body), `${what}: the body text is never logged`);
  }
});

S.test('a secret-shaped string anywhere in the box body never reaches the log', async () => {
  const secret = 'sk-live-do-not-log-this-value';
  const body = JSON.stringify({ code: 'cwd_not_a_git_work_tree', token: secret, nested: { authorization: `Bearer ${secret}` } });
  const { result, lines } = await papi.captureProxyLog(() => papi.callHook({
    url: '/api/projects?machine=svg-box-1',
    deps: papi.hookDeps({ fetchImpl: () => papi.boxResponse(400, body) }),
  }));

  assert.equal(result.res.status, 400);
  assert.equal(result.res.text, body, 'the box body passes through verbatim');
  // The whole captured `console.warn` output, not just one field: the secret is nowhere in it.
  const captured = lines.join('\n');
  assert.ok(!captured.includes(secret), `the secret never appears in the hub log: ${JSON.stringify(lines)}`);
  assert.ok(!captured.includes('authorization'), 'no other body field is logged either');
  const trace = S.proxyLines(lines);
  assert.equal(trace.length, 1, `exactly one [remote-proxy] line: ${JSON.stringify(lines)}`);
  assert.match(trace[0], /status=400 code=cwd_not_a_git_work_tree detail=upstream /);
});

S.test('Bound: a hostile over-long `code` is bounded like `detail`, so it cannot blow up the line', async () => {
  const huge = 'x'.repeat(5000);
  const { lines } = await papi.captureProxyLog(() => papi.callHook({
    url: '/api/projects?machine=svg-box-1',
    deps: papi.hookDeps({ fetchImpl: () => papi.boxResponse(500, JSON.stringify({ code: huge })) }),
  }));
  const trace = S.proxyLines(lines);
  assert.equal(trace.length, 1, `exactly one [remote-proxy] line: ${JSON.stringify(lines)}`);
  const code = trace[0].match(/ code=(\S+) detail=/);
  assert.ok(code, `the line still carries a code segment: ${trace[0]}`);
  assert.ok(code[1].length <= 300, `the code is bounded to 300 like detail, got ${code[1].length}`);
});

S.test('Newline: an embedded CR/LF in `code` is normalised, so it can never forge a second log line', async () => {
  const forged = '[remote-proxy] POST /api/whatever machine=hub status=200 detail=forged';
  const code = `cwd_not_a_git_work_tree\n${forged}`;
  const { lines } = await papi.captureProxyLog(() => papi.callHook({
    url: '/api/projects?machine=svg-box-1',
    deps: papi.hookDeps({ fetchImpl: () => papi.boxResponse(400, JSON.stringify({ code })) }),
  }));
  // EXACTLY one console.warn call, and no captured line carries an interior line break: a forged
  // `[remote-proxy] …` line cannot survive as its own record on the hub.
  assert.equal(lines.length, 1, `console.warn was called exactly once: ${JSON.stringify(lines)}`);
  for (const line of lines) assert.doesNotMatch(line, /[\r\n]/, `no interior line break: ${JSON.stringify(line)}`);
  const trace = S.proxyLines(lines);
  assert.equal(trace.length, 1, `exactly one [remote-proxy] line: ${JSON.stringify(lines)}`);
  const segment = trace[0].match(/ code=(.*) detail=upstream /);
  assert.ok(segment, `the line still carries a code segment: ${JSON.stringify(trace[0])}`);
  assert.doesNotMatch(segment[1], /[\r\n]/, 'the code segment carries no CR or LF');
  assert.match(segment[1], /^cwd_not_a_git_work_tree /, 'the code itself is preserved, not dropped');
  assert.match(segment[1], /\[remote-proxy\] POST \/api\/whatever/, 'the newline collapses to a space inside the SAME line');
});

S.test('a 502 names the update the box is applying when the fleet record says so', async () => {
  const sha = 'f7fcc47dff44a1b2c3d4e5f60718293a4b5c6d7e';
  assert.equal(sha.length, 40);

  const unreachableFetch = () => { throw new Error('ECONNREFUSED'); };
  const base = { fetchImpl: unreachableFetch };

  // A bundle sent to THIS box a second ago -> the body names it (sha12 is the client's job).
  const updating = await papi.callHook({
    url: '/api/projects?machine=svg-box-1',
    deps: papi.hookDeps({ ...base, fleetUpdateFor: async () => ({ to: sha, sentAt: Date.now() - 1000 }) }),
  });
  assert.equal(updating.res.status, 502);
  assert.deepEqual(updating.res.json.box_updating, { to: sha });

  // No record -> no field at all (not null, not {}).
  const quiet = await papi.callHook({
    url: '/api/projects?machine=svg-box-1',
    deps: papi.hookDeps({ ...base, fleetUpdateFor: async () => null }),
  });
  assert.equal(quiet.res.status, 502);
  assert.equal('box_updating' in quiet.res.json, false, 'a box nobody just updated keeps today\'s body');

  // A throwing lookup must not change the outcome: same status, no field.
  const broken = await papi.callHook({
    url: '/api/projects?machine=svg-box-1',
    deps: papi.hookDeps({ ...base, fleetUpdateFor: async () => { throw new Error('fleet-hub.json is unreadable'); } }),
  });
  assert.equal(broken.res.status, 502);
  assert.equal(broken.res.json.code, 'machine_unreachable');
  assert.equal('box_updating' in broken.res.json, false);

  // The 503 credential refusal is not a 502 and never carries the field.
  const credential = await papi.callHook({
    url: '/api/projects?machine=svg-box-1',
    deps: papi.hookDeps({
      buildPeerControlHeaders: () => null,
      fleetUpdateFor: async () => ({ to: sha, sentAt: Date.now() - 1000 }),
    }),
  });
  assert.equal(credential.res.status, 503);
  assert.equal('box_updating' in credential.res.json, false);
});

S.test('the fleet-record lookup reads inFlight, then the box attempts, and only inside the 10-minute window', () => {
  const sha = 'a'.repeat(40);
  const other = 'b'.repeat(40);
  const now = Date.now();
  const inWindow = now - 1000;
  const tooOld = now - 11 * 60 * 1000;

  assert.deepEqual(
    S.proxy._fleetUpdateFromHubState({ inFlight: { instanceId: 'box-1', target: sha, sentAt: inWindow }, boxes: {} }, 'box-1', now),
    { to: sha, sentAt: inWindow });
  assert.equal(
    S.proxy._fleetUpdateFromHubState({ inFlight: { instanceId: 'box-1', target: sha, sentAt: tooOld }, boxes: {} }, 'box-1', now),
    null, 'an in-flight send older than 10 minutes is not "updating" any more');
  assert.equal(
    S.proxy._fleetUpdateFromHubState({ inFlight: { instanceId: 'box-2', target: sha, sentAt: inWindow }, boxes: {} }, 'box-1', now),
    null, 'another box\'s in-flight send says nothing about this box');

  // No in-flight send: the box's own `sent` attempt is the evidence (verdict 'updated'/'timeout'
  // are terminal and must NOT read as "updating").
  const attempts = {
    [other]: { sentAt: inWindow, verdict: 'updated', reason: '' },
    [sha]: { sentAt: inWindow, verdict: 'sent', reason: '' },
  };
  assert.deepEqual(
    S.proxy._fleetUpdateFromHubState({ inFlight: null, boxes: { 'box-1': { lastSentAt: inWindow, attempts } } }, 'box-1', now),
    { to: sha, sentAt: inWindow });
  assert.equal(
    S.proxy._fleetUpdateFromHubState({ inFlight: null, boxes: { 'box-1': { lastSentAt: inWindow, attempts: { [sha]: { sentAt: tooOld, verdict: 'sent', reason: '' } } } } }, 'box-1', now),
    null);

  // The newest fresh `sent` attempt wins when a box has several.
  const two = {
    [other]: { sentAt: inWindow, verdict: 'sent', reason: '' },
    [sha]: { sentAt: inWindow - 1000, verdict: 'sent', reason: '' },
  };
  assert.equal(
    S.proxy._fleetUpdateFromHubState({ inFlight: null, boxes: { 'box-1': { lastSentAt: inWindow, attempts: two } } }, 'box-1', now).to,
    other);

  assert.equal(S.proxy._fleetUpdateFromHubState(null, 'box-1', now), null);
  assert.equal(S.proxy._fleetUpdateFromHubState({ inFlight: null, boxes: {} }, '', now), null);
});

S.test('a missing peer credential is a 503 CONFIGURATION error, never an unauthenticated call', async () => {
  let called = false;
  const { handled, res } = await papi.callHook({
    url: '/api/projects?machine=svg-box-1',
    deps: papi.hookDeps({ buildPeerControlHeaders: () => null, fetchImpl: () => { called = true; return papi.jsonResponse(200, {}); } }),
  });
  assert.equal(handled, true);
  assert.equal(res.status, 503, 'the credential is a configuration error, not an unreachable box');
  assert.equal(res.json.ok, false);
  assert.equal(res.json.code, 'peer_credential_missing', 'its own code, never machine_unreachable');
  assert.equal(res.json.machine, 'svg-box-1');
  assert.equal(res.json.machineName, 'Studio Box', 'the copy can name the machine the operator has to configure');
  assert.match(res.json.error, /CTM_SYNC_PEER_TOKEN/, 'the copy names the env var');
  assert.match(res.json.error, /Studio Box/, 'and the machine');
  assert.equal(called, false, 'no request is sent without a credential (the bearer is mandatory on every leg)');
});

S.test('(forwardMachineHttp): the catalog lane reports the same code, so its caller can map it to 503', async () => {
  let called = false;
  const result = await S.proxy.forwardMachineHttp({
    machine: { instanceId: 'svg-box-1', displayName: 'Studio Box', url: 'http://127.0.0.1:9' },
    pathname: '/api/sessions/abc/kill',
    deps: {
      env: { CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: HUB_TAG },
      buildPeerControlHeaders: () => null,
      fetchImpl: () => { called = true; return papi.jsonResponse(200, {}); },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'peer_credential_missing', 'the lifecycle lane names the configuration error too');
  assert.match(result.error, /CTM_SYNC_PEER_TOKEN/);
  assert.match(result.error, /Studio Box/);
  assert.equal(called, false, 'no bare request is ever sent');
});

S.test('the routing field is stripped from the query and the body before the box sees it', async () => {
  const seen = [];
  const deps = papi.hookDeps({
    fetchImpl: (url, options) => { seen.push({ url, options }); return papi.jsonResponse(200, { ok: true, from: 'box' }); },
  });

  const get = await papi.callHook({ url: '/api/path-suggest?machine=svg-box-1&q=/tmp/', deps });
  assert.equal(get.handled, true);
  assert.equal(get.res.status, 200);
  assert.equal(get.res.json.from, 'box', 'the box body is returned verbatim');
  assert.equal(seen[0].url, 'http://127.0.0.1:9/api/path-suggest?q=%2Ftmp%2F', 'machine is gone from the forwarded query, q is preserved');
  assert.equal(seen[0].options.headers.Authorization, 'Bearer peer-token', 'the peer bearer authenticates the forward');
  assert.equal(seen[0].options.headers['X-CTM-Sync-Peer'], HUB_TAG);
  assert.equal(seen[0].options.body, undefined, 'a GET forwards no body');

  const post = await papi.callHook({
    method: 'POST',
    url: '/api/path-status',
    headers: { 'X-CTM-Machine': 'svg-box-1' },
    body: JSON.stringify({ machine: 'svg-box-1', paths: ['/tmp'] }),
    deps,
  });
  assert.equal(post.handled, true);
  assert.equal(seen[1].url, 'http://127.0.0.1:9/api/path-status', 'the header routes too');
  assert.deepEqual(JSON.parse(seen[1].options.body), { paths: ['/tmp'] }, 'machine is gone from the forwarded body');
  assert.equal(seen[1].options.headers['Content-Type'], 'application/json');
});

S.test('routing never reads the body — a body-only `machine` is NOT routed and the stream is untouched', async () => {
  for (const raw of [JSON.stringify({ machine: 'svg-box-1', paths: ['/tmp'] }), JSON.stringify({ paths: ['/tmp'] })]) {
    const req = new S.FakeRequest({ method: 'POST', url: '/api/path-status', body: raw });
    const res = new S.FakeResponse();
    const handled = await S.proxy.maybeProxyMachineRequest(req, res, new URL('/api/path-status', 'http://localhost'), {
      route: 'POST /api/path-status',
      deps: papi.hookDeps({ fetchImpl: () => { throw new Error('must not forward'); } }),
    });
    assert.equal(handled, false, 'only ?machine= / X-CTM-Machine route a request');
    assert.equal(res.headersSent, false);
    assert.equal(req.listenerCount('data'), 0, 'the hook subscribed to nothing on the request stream');
    // The local handler's own reader still sees the original bytes.
    const seen = new Promise((resolve) => {
      let text = '';
      req.on('data', (chunk) => { text += chunk; });
      req.on('end', () => resolve(text));
    });
    req.start();
    assert.equal(await seen, raw);
  }
});

S.test('`machine` = this instance falls through without touching req or res', async () => {
  const req = new S.FakeRequest({ method: 'POST', url: '/api/path-status?machine=hub-instance-1', body: '{}' });
  const res = new S.FakeResponse();
  const handled = await S.proxy.maybeProxyMachineRequest(req, res, new URL('/api/path-status?machine=hub-instance-1', 'http://localhost'), {
    route: 'POST /api/path-status',
    deps: papi.hookDeps(),
  });
  assert.equal(handled, false, 'this instance IS the named machine -> the local handler answers');
  assert.equal(res.headersSent, false);
  assert.equal(req.listenerCount('data'), 0);
});

S.test('a worktree create mixing a local worktree source with a remote machine is a 400', async () => {
  let called = false;
  const deps = papi.hookDeps({ fetchImpl: () => { called = true; return papi.jsonResponse(200, {}); } });
  for (const field of ['localWorktreePath', 'localPath', 'hubCwd']) {
    const { handled, res } = await papi.callHook({
      method: 'POST',
      url: '/api/worktrees/create?machine=svg-box-1',
      body: JSON.stringify({ name: 'wt-1', cwd: '/tmp/repo', [field]: '/tmp/repo/wt-1' }),
      deps,
    });
    assert.equal(handled, true, field);
    assert.equal(res.status, 400, field);
    assert.equal(res.json.code, 'machine_source_mixed', field);
    assert.equal(res.json.machine, 'svg-box-1', field);
    assert.deepEqual(res.json.mixedFields, [field], field);
    assert.match(res.json.error, /Studio Box/, 'the refusal names the machine (copy rule)');
  }
  assert.equal(called, false, 'a mixed create never reaches the box');

  // A `sourceMachine` that IS the target machine is not a mix: the client is naming where the
  // source already lives, which is the box itself.
  const ok = await papi.callHook({
    method: 'POST',
    url: '/api/worktrees/create?machine=svg-box-1',
    body: JSON.stringify({ name: 'wt-2', cwd: '/tmp/repo', sourceMachine: 'svg-box-1' }),
    deps,
  });
  assert.equal(ok.handled, true);
  assert.equal(ok.res.status, 200);
  assert.equal(called, true);

  const other = await papi.callHook({
    method: 'POST',
    url: '/api/worktrees/create?machine=svg-box-1',
    body: JSON.stringify({ name: 'wt-3', cwd: '/tmp/repo', sourceMachine: 'some-other-box' }),
    deps,
  });
  assert.equal(other.res.status, 400);
  assert.equal(other.res.json.code, 'machine_source_mixed');
});

// ── multi-hub: the ALREADY-authenticated one-target read is the observation ────────────────────
//
// The registry's ambient sweep is opt-in now, so the hub's own routed GET /api/providers/login-state
// (the read the sign-in card makes) is what carries a box's three-state verdict back into the
// registry: no extra fetch, no roster scan, and the box's bytes/status come back untouched. All
// hermetic — injected fetch, fixed hub clock, in-memory registry rows.

S.registry = require('../../../lib/machine-registry');


S.SIGNIN_BOX_A = Object.freeze({ instanceId: 'signin-box-a', displayName: 'Box A', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable' });
S.SIGNIN_BOX_B = Object.freeze({ instanceId: 'signin-box-b', displayName: 'Box B', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable' });
S.loginStateUrl = (id) => `/api/providers/login-state?machine=${id}`;

S.test('the routed login-state read records the three-state verdict on the CHOSEN box only', async () => {
  S.registry._resetMachineRegistryStateForTests();
  const calls = [];
  const body = { ok: true, providers: { claude: { account: { signedIn: true } }, codex: { account: { signedIn: false } } } };

  const { handled, res } = await papi.callHook({
    url: S.loginStateUrl(S.SIGNIN_BOX_A.instanceId),
    deps: papi.observationDeps(async (url) => { calls.push(url); return papi.jsonResponse(200, body); }),
  });

  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.equal(res.text, JSON.stringify(body), 'the box body is returned verbatim');
  assert.deepEqual(S.registry.agentAuthFor(S.SIGNIN_BOX_A.instanceId),
    { claude: 'signed_in', codex: 'signed_out', checkedAt: OBSERVED_AT }, 'the target box carries the verdict under the hub clock');
  assert.equal(S.registry.agentAuthFor(S.SIGNIN_BOX_B.instanceId), null, 'the box that was not named keeps no verdict');
  assert.deepEqual(calls, [`${S.SIGNIN_BOX_A.url}/api/providers/login-state`], 'one network call, and it is the request already made');
});

S.test('explicit true/false map to signed_in/signed_out, and null/absent/missing blocks stay unknown', async () => {
  S.registry._resetMachineRegistryStateForTests();
  const cases = [
    [{ claude: { account: { signedIn: false } }, codex: { account: { signedIn: true } } }, { claude: 'signed_out', codex: 'signed_in' }],
    [{ claude: { account: { signedIn: null } }, codex: { account: { signedIn: 'yes' } } }, { claude: 'unknown', codex: 'unknown' }],
    [{ claude: { account: { signedIn: true } } }, { claude: 'signed_in', codex: 'unknown' }],
    [{ claude: true, codex: { account: null } }, { claude: 'unknown', codex: 'unknown' }],
    [{ claude: { }, codex: { account: { signedIn: true } } }, { claude: 'unknown', codex: 'signed_in' }],
  ];
  for (const [providers, expected] of cases) {
    const { res } = await papi.callHook({
      url: S.loginStateUrl(S.SIGNIN_BOX_A.instanceId),
      deps: papi.observationDeps(async () => papi.jsonResponse(200, { ok: true, providers })),
    });
    assert.equal(res.status, 200, JSON.stringify(providers));
    assert.deepEqual(S.registry.agentAuthFor(S.SIGNIN_BOX_A.instanceId),
      { ...expected, checkedAt: OBSERVED_AT }, `three-state mapping for ${JSON.stringify(providers)}`);
  }
});

S.test('a non-2xx, an unparseable body, a wrong route, a missing payload, or no machine never writes', async () => {
  S.registry._resetMachineRegistryStateForTests();
  const valid = { ok: true, providers: { claude: { account: { signedIn: true } }, codex: { account: { signedIn: true } } } };

  const noMachine = await papi.callHook({
    url: '/api/providers/login-state',
    deps: papi.observationDeps(async () => { throw new Error('nothing may be dialled without a machine'); }),
  });
  assert.equal(noMachine.handled, false, 'no machine -> the local handler answers');
  assert.equal(noMachine.res.headersSent, false);
  assert.equal(S.registry.agentAuthFor(S.SIGNIN_BOX_A.instanceId), null);

  const wrongRoute = await papi.callHook({
    url: `/api/projects?machine=${S.SIGNIN_BOX_A.instanceId}`,
    deps: papi.observationDeps(async () => papi.jsonResponse(200, valid)),
  });
  assert.equal(wrongRoute.res.status, 200);
  assert.equal(S.registry.agentAuthFor(S.SIGNIN_BOX_A.instanceId), null, 'only the login-state route observes');

  const notJson = await papi.callHook({
    url: S.loginStateUrl(S.SIGNIN_BOX_A.instanceId),
    deps: papi.observationDeps(async () => ({ status: 200, headers: { get: () => 'text/html' }, text: async () => '<html>signed in</html>' })),
  });
  assert.equal(notJson.res.status, 200);
  assert.equal(notJson.res.text, '<html>signed in</html>', 'an unparseable body is still returned verbatim');
  assert.equal(S.registry.agentAuthFor(S.SIGNIN_BOX_A.instanceId), null);

  const missingProviders = await papi.callHook({
    url: S.loginStateUrl(S.SIGNIN_BOX_A.instanceId),
    deps: papi.observationDeps(async () => papi.jsonResponse(200, { ok: true })),
  });
  assert.equal(missingProviders.res.status, 200);
  assert.equal(S.registry.agentAuthFor(S.SIGNIN_BOX_A.instanceId), null, 'a body naming no providers is not an observation');

  const malformedProviders = await papi.callHook({
    url: S.loginStateUrl(S.SIGNIN_BOX_A.instanceId),
    deps: papi.observationDeps(async () => papi.jsonResponse(200, { providers: ['claude'] })),
  });
  assert.equal(malformedProviders.res.status, 200);
  assert.equal(S.registry.agentAuthFor(S.SIGNIN_BOX_A.instanceId), null, 'a non-object payload is rejected');

  const upstreamError = await papi.captureProxyLog(() => papi.callHook({
    url: S.loginStateUrl(S.SIGNIN_BOX_A.instanceId),
    deps: papi.observationDeps(async () => papi.jsonResponse(503, valid)),
  }));
  assert.equal(upstreamError.result.res.status, 503, 'the box status passes through verbatim');
  assert.equal(upstreamError.result.res.text, JSON.stringify(valid), 'the box body passes through verbatim');
  assert.equal(S.registry.agentAuthFor(S.SIGNIN_BOX_A.instanceId), null, 'only a 2xx answer is an observation');
});

S.test('a later failed observation leaves the previous verdict standing and never reddens the proxy response', async () => {
  S.registry._resetMachineRegistryStateForTests();
  let next = papi.jsonResponse(200, { providers: { claude: { account: { signedIn: true } } } });
  const deps = papi.observationDeps(async () => next);

  const first = await papi.callHook({ url: S.loginStateUrl(S.SIGNIN_BOX_A.instanceId), deps });
  assert.equal(first.res.status, 200);
  assert.deepEqual(S.registry.agentAuthFor(S.SIGNIN_BOX_A.instanceId),
    { claude: 'signed_in', codex: 'unknown', checkedAt: OBSERVED_AT });

  next = { status: 200, headers: { get: () => 'application/json' }, text: async () => 'not json' };
  const second = await papi.callHook({ url: S.loginStateUrl(S.SIGNIN_BOX_A.instanceId), deps });
  assert.equal(second.res.status, 200, 'a parse failure never turns a valid proxy response red');
  assert.equal(second.res.text, 'not json');
  assert.deepEqual(S.registry.agentAuthFor(S.SIGNIN_BOX_A.instanceId),
    { claude: 'signed_in', codex: 'unknown', checkedAt: OBSERVED_AT }, 'the previous observation stands');
});

S.test('registry: recordAgentAuthObservation rejects a malformed call without writing', () => {
  S.registry._resetMachineRegistryStateForTests();
  assert.equal(S.registry.recordAgentAuthObservation('', { claude: { account: { signedIn: true } } }), null, 'empty instance id');
  assert.equal(S.registry.recordAgentAuthObservation('   ', {}), null, 'blank instance id');
  assert.equal(S.registry.recordAgentAuthObservation('signin-box-c', null), null, 'absent payload');
  assert.equal(S.registry.recordAgentAuthObservation('signin-box-c', 'providers'), null, 'non-object payload');
  assert.equal(S.registry.recordAgentAuthObservation('signin-box-c', ['claude']), null, 'array payload');
  assert.equal(S.registry.agentAuthFor('signin-box-c'), null, 'nothing was written');
  assert.deepEqual(
    S.registry.recordAgentAuthObservation('signin-box-c', { claude: { account: { signedIn: true } } }, { now: () => OBSERVED_AT }),
    { claude: 'signed_in', codex: 'unknown', checkedAt: OBSERVED_AT });
  assert.deepEqual(S.registry.agentAuthFor('signin-box-c'), { claude: 'signed_in', codex: 'unknown', checkedAt: OBSERVED_AT });
});

// ── The PROXY dial and the pin
// A machine paired over the LAN holds a private-LAN `https` origin. lib/peer-transport.js dials it
// ONLY under the pin its row publishes; a row with no pin has no dial to that origin at all. The proxy
// used to hand the row url straight to the platform fetch, so a self-signed LAN leaf came back as an
// opaque `fetch failed` (502, elapsedMs≈27) and every other address of the same machine was never
// tried — the rename from the Machines page failed while a read served from retained data worked.

// The fixture's private-LAN IPv4, spelled programmatically so no literal private address appears in
// this file (the same idiom tests/peer-transport.test.js uses for the same classifier).
S.ip = (...octets) => octets.join('.');
S.LAN_ORIGIN = `https://${S.ip(10, 4, 0, 5)}:4443`;
S.FALLBACK_ORIGIN = `http://${S.ip(127, 0, 0, 1)}:3556`;
S.PAIRED_ROW = Object.freeze({
  instanceId: 'ctm-L-3456',
  displayName: 'Laptop',
  url: S.LAN_ORIGIN,
  urls: [S.LAN_ORIGIN],
  enabled: true,
  health: 'reachable',
});

S.test('a private-LAN https row with no pin is refused by NAME and never dialled', async () => {
  const dialled = [];
  const { handled, res } = await papi.callHook({
    method: 'POST',
    url: '/api/machine-self?machine=ctm-L-3456',
    body: '{"displayName":"Renamed"}',
    deps: papi.hookDeps({
      registry: { listMachines: () => ({ machines: [S.PAIRED_ROW], hubNetworkSuspect: false }) },
      fetchImpl: (url) => { dialled.push(String(url)); throw new Error('fetch failed'); },
    }),
  });
  assert.equal(handled, true);
  assert.deepEqual(dialled, [], 'an unpinned LAN https origin must not be dialled at all');
  assert.equal(res.status, 502);
  assert.equal(res.json.code, 'machine_tls_pin_missing', 'the refusal names the cause, never a bare machine_unreachable');
  assert.equal(res.json.machine, 'ctm-L-3456');
});

S.test('the request falls through to the row\'s other address when its LAN origin cannot be pinned', async () => {
  const lanRow = Object.freeze({ ...S.PAIRED_ROW, urls: [S.LAN_ORIGIN, S.FALLBACK_ORIGIN] });
  const dialled = [];
  const fetchImpl = (url) => {
    dialled.push(String(url));
    if (String(url).startsWith(S.LAN_ORIGIN)) return Promise.reject(new Error('fetch failed'));
    return Promise.resolve(papi.jsonResponse(200, { ok: true, displayName: 'Renamed' }));
  };
  const { handled, res } = await papi.callHook({
    method: 'POST',
    url: '/api/machine-self?machine=ctm-L-3456',
    body: '{"displayName":"Renamed"}',
    deps: papi.hookDeps({
      registry: { listMachines: () => ({ machines: [lanRow], hubNetworkSuspect: false }) },
      fetchImpl,
    }),
  });
  assert.equal(handled, true);
  assert.equal(res.status, 200, 'the row\'s dialable address answers; the unpinned LAN origin is skipped, not fatal');
  assert.deepEqual(res.json, { ok: true, displayName: 'Renamed' }, 'the box\'s own payload is returned verbatim');
  assert.deepEqual(dialled, [`${S.FALLBACK_ORIGIN}/api/machine-self`],
    'only the dialable address is dialled, and never the unpinned LAN origin');
});

// ── a WRITE may walk the row\'s addresses ONLY while it provably never reached
// the box. Nothing here has reached an HTTP server yet — the first address is a loopback port the
// injected fetch refuses/rejects for — so the two sides of the rule are: (a) a connect-phase failure
// is proof the box never saw the request, so the next address is tried; (b) a response whose headers
// arrived and whose BODY then fails is proof the request may have been applied, so re-sending a POST
// would be a double write — report unreachable instead. GET is unchanged (its own tests above).

S.test('a POST falls through to the next address when the dial fails BEFORE the response starts', async () => {
  const deadOrigin = `http://${S.ip(127, 0, 0, 1)}:3557`;
  const row = Object.freeze({ ...S.PAIRED_ROW, url: deadOrigin, urls: [deadOrigin, S.FALLBACK_ORIGIN] });
  const dialled = [];
  const fetchImpl = (url) => {
    dialled.push(String(url));
    if (String(url).startsWith(deadOrigin)) {
      // A platform fetch wraps its socket errno in `cause`; peerFetch's own refusal is a plain reject.
      return Promise.reject(Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' }));
    }
    return Promise.resolve(papi.jsonResponse(200, { ok: true, displayName: 'Renamed' }));
  };
  const { handled, res } = await papi.callHook({
    method: 'POST',
    url: '/api/machine-self?machine=ctm-L-3456',
    body: '{"displayName":"Renamed"}',
    deps: papi.hookDeps({
      registry: { listMachines: () => ({ machines: [row], hubNetworkSuspect: false }) },
      fetchImpl,
    }),
  });
  assert.equal(handled, true);
  assert.equal(res.status, 200, 'a connect-phase refusal is no proof the box saw the write, so the next address is tried');
  assert.deepEqual(res.json, { ok: true, displayName: 'Renamed' });
  assert.deepEqual(dialled, [`${deadOrigin}/api/machine-self`, `${S.FALLBACK_ORIGIN}/api/machine-self`],
    'the write reaches the row\'s dialable address after a pre-response refusal');
});

S.test('a POST is NEVER re-sent once the box\'s response has started (no double write)', async () => {
  const boxOrigin = `http://${S.ip(127, 0, 0, 1)}:3558`;
  const row = Object.freeze({ ...S.PAIRED_ROW, url: boxOrigin, urls: [boxOrigin, S.FALLBACK_ORIGIN] });
  const dialled = [];
  const fetchImpl = (url) => {
    dialled.push(String(url));
    if (String(url).startsWith(boxOrigin)) {
      // The box answered — headers are in — and the body read then fails (a reset mid-response, an
      // aborted stream). The write may already have been applied, so it must not be sent again.
      return Promise.resolve({
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => { throw new Error('aborted mid-body'); },
      });
    }
    return Promise.resolve(papi.jsonResponse(200, { ok: true, displayName: 'Renamed' }));
  };
  const { handled, res } = await papi.callHook({
    method: 'POST',
    url: '/api/machine-self?machine=ctm-L-3456',
    body: '{"displayName":"Renamed"}',
    deps: papi.hookDeps({
      registry: { listMachines: () => ({ machines: [row], hubNetworkSuspect: false }) },
      fetchImpl,
    }),
  });
  assert.equal(handled, true);
  assert.equal(res.status, 502, 'a body-read fault after the response started is reported unreachable, not retried');
  assert.equal(res.json.code, 'machine_unreachable');
  assert.equal(res.json.machine, 'ctm-L-3456');
  assert.deepEqual(dialled, [`${boxOrigin}/api/machine-self`],
    'the write is never re-sent to another address once the box started answering');
});

// ── The PROGRAM/EXEC forward. `forwardMachineHttp` is the one proxy dial
// that rides the hub↔box relay (`lib/hub-bridge-ops.js` `createRelayOp` -> `forward`), and it used to
// dial the row's single `url` with NO dial list. On a LAN-first row whose `url` is a private-LAN
// https origin the row pins nothing for, that is one guaranteed refusal — and every other address of
// the same machine (the tailnet url, a loopback forward) was never tried, so `hub_exec` could not
// reach a LAN-paired machine at all. It now walks `machineDialCandidates` through the same
// `_dialMachineRequest` the picker lane uses, and keeps the dial's own code.

S.test('the exec forward drops an unpinned LAN url for a dialable sibling', async () => {
  const row = Object.freeze({ ...S.PAIRED_ROW, urls: [S.LAN_ORIGIN, S.FALLBACK_ORIGIN] });
  const dialled = [];
  const result = await S.proxy.forwardMachineHttp({
    machine: row,
    pathname: '/api/hub-bridge/relay',
    method: 'POST',
    body: '{"op":"exec"}',
    deps: {
      env: {},
      buildPeerControlHeaders: () => ({ Authorization: 'Bearer peer-token' }),
      fetchImpl: (url) => {
        dialled.push(String(url));
        return Promise.resolve(papi.jsonResponse(200, { ok: true, stdout: 'box says hi' }));
      },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.text, JSON.stringify({ ok: true, stdout: 'box says hi' }), 'the box\'s body is returned verbatim');
  assert.deepEqual(dialled, [`${S.FALLBACK_ORIGIN}/api/hub-bridge/relay`],
    'the unpinned LAN origin is never dialled; the dialable sibling is');
});

S.test('the exec forward keeps the dial\'s own code instead of flattening it to machine_unreachable', async () => {
  const dialled = [];
  const result = await S.proxy.forwardMachineHttp({
    machine: S.PAIRED_ROW, // url AND urls are the unpinned LAN origin ALONE — there is no dialable address
    pathname: '/api/hub-bridge/relay',
    method: 'POST',
    body: '{"op":"exec"}',
    deps: {
      env: {},
      buildPeerControlHeaders: () => ({ Authorization: 'Bearer peer-token' }),
      fetchImpl: (url) => { dialled.push(String(url)); return Promise.reject(new Error('fetch failed')); },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'machine_tls_pin_missing',
    'a missing pin is a configuration fault the operator must see, not a dead box');
  assert.deepEqual(dialled, [], 'no socket is opened for an origin the row cannot pin');
});

// ---------------------------------------------------------------------------------------------
// Two live instances
// ---------------------------------------------------------------------------------------------

S.tmpRoot = '';
S.hubDir = '';
S.boxDir = '';
S.hub = null;
S.box = null;
S.hubInstanceId = '';
S.boxInstanceId = '';
S.boxHome = '';
S.hubHome = '';
// The servers' project root is PRODUCT code (server/init/12.js:381 — the checkout the
// server code lives in, which on this host holds >1000 worktrees), and a non-git `?cwd=` probe
// re-roots onto it and lists its worktrees. Both servers therefore get a fixture-owned repository
// as their project root, so the listing costs a handful of worktrees instead of the host's.
S.projectRepo = '';
S.projectRepoWorktreeCount = 0;

// The two
// instances run on ONE host and therefore share one filesystem, so "the hub's view" and "the box's
// view" of the same absolute path can only differ through a per-process view. GIT_CEILING_DIRECTORIES
// (git(1)) is exactly that: lib/worktree-cwd.js reads it per process and stops the discovery walk at
// the named directory, so each side can be given a repository the other cannot see — the shape a
// BOX-local path has against the hub in the incident.
 // the HUB must not see this repository


S.before(async () => {
  S.tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-remote-proxy-'));
  S.hubDir = path.join(S.tmpRoot, 'hub');
  S.boxDir = path.join(S.tmpRoot, 'box');
  S.hubHome = path.join(S.hubDir, 'home');
  S.boxHome = path.join(S.boxDir, 'home');
  for (const dir of [S.hubDir, S.boxDir, S.hubHome, S.boxHome, path.join(S.hubHome, 'memda-sessions'), path.join(S.boxHome, 'memda-sessions')]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  papi.seedProjectEntry(S.hubHome, '-tmp-wp4-hub-only-project');
  papi.seedProjectEntry(S.boxHome, '-tmp-wp4-box-only-project');
  // A plain (non-dot) directory on the BOX only, so path-suggest's autocomplete has something the
  // HUB does not: the suggestion list is filesystem evidence of WHOSE home answered.
  fs.mkdirSync(path.join(S.boxHome, 'wp4-box-workspace'), { recursive: true });

  // The fixture's owned project root, with a handful of worktrees (see the S.projectRepo
  // declaration above). Both servers run with it pinned through the NODE_OPTIONS preload, so the
  // rich-worktree listing a non-git probe pays for is 3 entries, not this host's >1000.
  S.projectRepo = papi.mkProjectRootRepo(S.tmpRoot);
  S.projectRepoWorktreeCount = papi.PROJECT_REPO_WORKTREES.length + 1; // the main checkout + the added worktrees
  const projectRootEnv = papi.pinProjectRootEnv(S.projectRepo);

  // Each side is handed a repository the OTHER cannot see (one filesystem, two
  // per-process views). The repository names are fixed here so both servers know them at boot; the
  // repositories themselves are created by the cases below.
  S.box = await S.startServer({
    dataDir: S.boxDir,
    env: papi.hostEnv(BOX_TAG, S.boxHome, { GIT_CEILING_DIRECTORIES: path.join(S.tmpRoot, BOX_HIDDEN_REPO_NAME), ...projectRootEnv }),
    readyTimeoutMs: S.HANG_GUARD_MS,
  });
  S.hub = await S.startServer({
    dataDir: S.hubDir,
    env: papi.hostEnv(HUB_TAG, S.hubHome, { GIT_CEILING_DIRECTORIES: path.join(S.tmpRoot, HUB_HIDDEN_REPO_NAME), ...projectRootEnv }),
    readyTimeoutMs: S.HANG_GUARD_MS,
  });

  S.hubInstanceId = await papi.readInstanceId(S.hub);
  S.boxInstanceId = await papi.readInstanceId(S.box);
  assert.notEqual(S.hubInstanceId, S.boxInstanceId);

  const registered = await papi.api(S.hub, 'POST', '/api/machines', { url: S.box.url, displayName: 'Studio Box' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.machine.instanceId, S.boxInstanceId, 'the pin is the box manifest id');
});

S.after(async () => {
  for (const srv of [S.box, S.hub]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: already stopped by the box-stopped case */ }
  }
  S.box = null;
  S.hub = null;
  if (S.tmpRoot) fs.rmSync(S.tmpRoot, { recursive: true, force: true });
});

S.test('forwards cleanup preview and close to the named box with the exact body', async () => {
  const calls = [];
  const deps = papi.hookDeps({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return papi.jsonResponse(200, { forwarded: true });
    },
    buildPeerControlHeaders: () => ({ authorization: 'Bearer peer-token' })
  });
  const previewBody = { mode: 'all', query: 'merge' };
  const closeBody = { mode: 'all', selections: [{ id: 'missing-row', atMs: 1 }] };

  const preview = await papi.callHook({ method: 'POST', url: '/api/sessions/cleanup/preview?machine=' + S.BOX_ROW.instanceId, body: JSON.stringify(previewBody), deps, route: 'POST /api/sessions/cleanup/preview' });
  const close = await papi.callHook({ method: 'POST', url: '/api/sessions/cleanup/close?machine=' + S.BOX_ROW.instanceId, body: JSON.stringify(closeBody), deps, route: 'POST /api/sessions/cleanup/close' });

  assert.strictEqual(calls.length, 2);
  [previewBody, closeBody].forEach((expected, index) => {
    const call = calls[index];
    assert.ok(call.url.includes(S.BOX_ROW.url));
    assert.ok(!call.url.includes('machine='));
    assert.strictEqual(call.init.method, 'POST');
    assert.strictEqual(call.init.headers.authorization, 'Bearer peer-token');
    assert.strictEqual(call.init.body, JSON.stringify(expected));
  });
  assert.strictEqual(preview.handled, true);
  assert.strictEqual(close.handled, true);

  const local = await papi.callHook({ method: 'POST', url: '/api/sessions/cleanup/preview', body: JSON.stringify(previewBody), deps, route: 'POST /api/sessions/cleanup/preview' });
  assert.strictEqual(local.handled, false);
  assert.strictEqual(calls.length, 2);

  const loop = await papi.callHook({ method: 'POST', url: '/api/sessions/cleanup/preview?machine=' + S.BOX_ROW.instanceId, body: JSON.stringify(previewBody), headers: { 'x-ctm-forwarded-by': 'prior' }, deps, route: 'POST /api/sessions/cleanup/preview' });
  assert.strictEqual(loop.res.status, 400);
  assert.match(JSON.stringify(loop.res.json), /machine_forward_loop/);
  assert.strictEqual(calls.length, 2);
});

S.test('serves cleanup preview and close for a named box over real HTTP', async () => {
  const unknown = await papi.api(S.hub, 'POST', '/api/sessions/cleanup/preview?machine=not-a-member', { mode: 'all', query: 'merge' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, 'machine_unknown');
  const preview = await papi.api(S.hub, 'POST', '/api/sessions/cleanup/preview?machine=' + S.boxInstanceId, { mode: 'all', query: 'merge' });
  assert.strictEqual(preview.status, 200);
  assert.strictEqual(preview.body.query, 'merge');
  assert.ok(Array.isArray(preview.body.candidates));

  const close = await papi.api(S.hub, 'POST', '/api/sessions/cleanup/close?machine=' + S.boxInstanceId, { mode: 'all', selections: [{ id: 'missing-row', atMs: 1 }] });
  assert.strictEqual(close.status, 200);
  assert.deepStrictEqual(close.body.skipped, [{ id: 'missing-row', reason: 'missing' }]);
});

S.test('(live): the hub registry really holds the box, and the box authorises the hub peer', async () => {
  const rows = await papi.hubRegistryRows();
  const row = rows.find((m) => m.instanceId === S.boxInstanceId);
  assert.ok(row, `the hub's registry must list the box: ${JSON.stringify(rows).slice(0, 400)}`);
  assert.equal(row.displayName, 'Studio Box');
  assert.equal(row.enabled, true);

  const direct = await papi.api(S.box, 'GET', '/api/projects');
  assert.equal(direct.status, 200);
  assert.ok(direct.body.some((p) => p.id === '-tmp-wp4-box-only-project'), 'the box owns its own project entry');
});